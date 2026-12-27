import type {
  Plan,
  Subtask,
  SubtaskResult,
  LimitsConfig,
  PermissionsConfig,
  LLMAdapter,
} from '../types/index.js';
import type { AgentRegistry } from '../agents/agent-registry.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import type { HookRunner } from '../hooks/hook-runner.js';
import type { ErrorHandler } from '../errors/error-handler.js';
import { sleep } from '../errors/retry.js';
import type { EventBus } from '../observability/event-bus.js';
import type { TokenBudgetTracker } from '../llm/token-budget.js';
import { ConcurrencyPool } from './concurrency-pool.js';
import { AgentRunner } from '../agents/agent-runner.js';
import { errorToErrorDetail } from '../agents/agent-runner.js';
import { validateDAG } from './dag-validator.js';

export interface DAGExecutorConfig {
  plan: Plan;
  agentRegistry: AgentRegistry;
  toolRegistry: ToolRegistry;
  hookRunner: HookRunner;
  errorHandler: ErrorHandler;
  eventBus: EventBus;
  budgetTracker: TokenBudgetTracker;
  defaultLLM: LLMAdapter;
  limits: LimitsConfig;
  permissions: PermissionsConfig;
  maxConcurrency: number;
  createSubPlan?: (objective: string, signal?: AbortSignal) => Promise<Plan>;
  replan?: (plan: Plan, results: Map<string, SubtaskResult<unknown>>, trigger: string) => Promise<Plan>;
  signal: AbortSignal;
}

export class DAGExecutor {
  private readonly pool: ConcurrencyPool;
  private readonly results = new Map<string, SubtaskResult<unknown>>();
  /** Failed subtasks, and those skipped because something they need failed. */
  private readonly unavailable = new Set<string>();
  private replansInProgress = 0;
  private readonly plan: Plan;
  private readonly agentRunner: AgentRunner;

  constructor(private readonly config: DAGExecutorConfig) {
    this.pool = new ConcurrencyPool(config.maxConcurrency);
    this.plan = config.plan;
    this.agentRunner = new AgentRunner({
      toolRegistry: config.toolRegistry,
      defaultLLM: config.defaultLLM,
      eventBus: config.eventBus,
      budgetTracker: config.budgetTracker,
      permissions: config.permissions,
      subtaskTimeout: config.limits.subtaskTimeout,
      createSubPlan: config.createSubPlan,
    });
  }

  async execute(): Promise<Map<string, SubtaskResult<unknown>>> {
    const { eventBus, signal } = this.config;

    validateDAG(this.plan.subtasks);
    eventBus.emit('plan:executing', this.plan);

    let onAbort: () => void = () => {};
    const aborted = new Promise<void>((resolve) => {
      onAbort = resolve;
    });
    signal.addEventListener('abort', onAbort, { once: true });

    // A subtask starts as soon as its own dependencies are done; it does not
    // wait for unrelated subtasks that became ready at the same time.
    const running = new Set<Promise<void>>();

    try {
      while (!signal.aborted) {
        for (const subtask of this.getReadySubtasks()) {
          // Keep ready work pending until a slot opens so a replan can replace it.
          if (signal.aborted || running.size >= this.config.maxConcurrency) break;
          const dispatch: Promise<void> = this.dispatchSubtask(subtask).finally(() =>
            running.delete(dispatch),
          );
          running.add(dispatch);
        }

        if (running.size === 0) break;
        await Promise.race([...running, aborted]);
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
    }

    if (signal.aborted) {
      this.cancelUnfinished();
    }

    return this.results;
  }

  private getReadySubtasks(): Subtask[] {
    // A re-plan in progress may replace the subtasks that have not started yet.
    if (this.replansInProgress > 0) return [];

    this.skipSubtasksWithFailedDependencies();

    const byId = new Map(this.plan.subtasks.map((s) => [s.id, s]));
    return this.plan.subtasks.filter(
      (s) =>
        isWaiting(s) &&
        s.dependsOn.every((depId) => {
          const status = byId.get(depId)?.status;
          return status === 'COMPLETED' || status === 'SKIPPED';
        }),
    );
  }

  /**
   * Skips everything downstream of a failure. A subtask skipped on purpose (by
   * a hook or by the error strategy) does not block the subtasks after it.
   */
  private skipSubtasksWithFailedDependencies(): void {
    for (const subtask of this.plan.subtasks) {
      if (subtask.status === 'FAILED') this.unavailable.add(subtask.id);
    }

    let changed = true;
    while (changed) {
      changed = false;
      for (const subtask of this.plan.subtasks) {
        if (!isWaiting(subtask)) continue;
        if (!subtask.dependsOn.some((depId) => this.unavailable.has(depId))) continue;

        subtask.status = 'SKIPPED';
        this.unavailable.add(subtask.id);
        this.config.eventBus.emit('subtask:skipped', subtask, 'Dependency failed');
        changed = true;
      }
    }
  }

  private async dispatchSubtask(subtask: Subtask): Promise<void> {
    const { hookRunner, errorHandler, eventBus, signal } = this.config;

    subtask.status = 'RUNNING';
    eventBus.emit('subtask:started', subtask);

    try {
      await this.pool.run(async () => {
        if (signal.aborted) return;
        // beforeAgentExecute hook
        let effectiveSubtask = subtask;
        if (hookRunner.hasHook('beforeAgentExecute')) {
          const hookSubtask = await hookRunner.run('beforeAgentExecute', subtask, this.plan);
          if (signal.aborted) return;
          if (hookSubtask === null) {
            // Hook signaled to skip
            subtask.status = 'SKIPPED';
            eventBus.emit('subtask:skipped', subtask, 'Skipped by beforeAgentExecute hook');
            return;
          }
          if (hookSubtask) {
            effectiveSubtask = hookSubtask;
          }
        }

        // Resolve agent
        let agent = this.config.agentRegistry.resolve(effectiveSubtask.agentType);
        if (!agent) {
          throw new Error(`Unknown agent type: ${effectiveSubtask.agentType}`);
        }

        // Give the agent the results of the subtasks it depends on
        const upstream: string[] = [];
        for (const depId of effectiveSubtask.dependsOn) {
          const depResult = this.results.get(depId);
          if (depResult) {
            upstream.push(
              `[${depId}]: ${typeof depResult.data === 'string' ? depResult.data : JSON.stringify(depResult.data)}`,
            );
          }
        }
        if (upstream.length > 0) {
          effectiveSubtask.contextFromPrevious = [effectiveSubtask.contextFromPrevious, ...upstream]
            .filter(Boolean)
            .join('\n\n');
        }

        // Execute
        let result: SubtaskResult<unknown>;
        let automaticRetries = 0;
        let recoveryAttempts = 0;
        const maxRecoveryAttempts = 3;

        while (true) {
          try {
            // Cancellation may have arrived during a retry delay.
            if (signal.aborted) return;
            result = await this.agentRunner.run(agent, effectiveSubtask, signal);
            break;
          } catch (error) {
            if (signal.aborted) return;
            const errorDetail = errorToErrorDetail(error);

            const strategy = await errorHandler.handle(
              errorDetail,
              this.plan,
              effectiveSubtask,
              automaticRetries + recoveryAttempts,
              automaticRetries,
            );
            if (signal.aborted) return;

            if (
              strategy.strategy === 'retry' &&
              (strategy.automatic || recoveryAttempts < maxRecoveryAttempts)
            ) {
              if (strategy.automatic) automaticRetries++;
              else recoveryAttempts++;
              if (strategy.delay) {
                await sleep(strategy.delay, signal);
              }
              continue;
            }

            if (strategy.strategy === 'skip') {
              subtask.status = 'SKIPPED';
              eventBus.emit('subtask:skipped', subtask, strategy.reason ?? 'Error handler decided to skip');
              return;
            }

            if (strategy.strategy === 'fail') {
              subtask.status = 'FAILED';
              subtask.error = errorDetail;
              eventBus.emit('subtask:failed', subtask, errorDetail);
              this.results.set(subtask.id, {
                status: 'failed',
                data: null,
                errors: [errorDetail],
                metadata: { durationMs: 0 },
              });
              return;
            }

            if (
              strategy.strategy === 'reassign' &&
              strategy.reassignTo &&
              recoveryAttempts < maxRecoveryAttempts
            ) {
              const replacement = this.config.agentRegistry.resolve(strategy.reassignTo);
              if (replacement) {
                recoveryAttempts++;
                agent = replacement;
                effectiveSubtask = { ...effectiveSubtask, agentType: replacement.name };
                subtask.agentType = replacement.name;
                continue;
              }
            }

            // Out of attempts, or no such agent to reassign to: treat as failure
            subtask.status = 'FAILED';
            subtask.error = errorDetail;
            eventBus.emit('subtask:failed', subtask, errorDetail);
            this.results.set(subtask.id, {
              status: 'failed',
              data: null,
              errors: [errorDetail],
              metadata: { durationMs: 0 },
            });
            return;
          }
        }

        if (signal.aborted) return;
        // afterAgentExecute hook
        const hookResult = await hookRunner.run('afterAgentExecute', effectiveSubtask, result);
        const finalResult = hookResult || result;

        // A cancelled plan has already recorded this subtask as skipped
        if (signal.aborted) return;

        subtask.result = finalResult;
        this.results.set(subtask.id, finalResult);

        if (finalResult.status === 'failed') {
          subtask.status = 'FAILED';
          subtask.error = finalResult.errors?.[0] ?? {
            code: 'AGENT_FAILURE',
            message: `Agent ${agent.name} reported a failed result`,
            retryable: false,
            source: 'agent',
          };
          eventBus.emit('subtask:failed', subtask, subtask.error);
        } else {
          subtask.status = 'COMPLETED';
          eventBus.emit('subtask:completed', subtask, finalResult);
        }

        // Check if replan is needed
        if (!signal.aborted && finalResult.replanNeeded && this.config.replan) {
          const reason = `Agent ${agent.name} flagged result for re-planning`;
          this.replansInProgress++;
          try {
            eventBus.emit('replan:triggered', reason, this.plan);
            if (signal.aborted) return;
            const replacement = await this.config.replan(this.plan, this.results, reason);
            // Cancellation finalizes the plan even if the planner is still working.
            if (!signal.aborted) this.mergePlan(replacement);
          } catch {
            // Replan failed, continue with current plan
          } finally {
            this.replansInProgress--;
          }
        }
      }, signal);
    } catch (error) {
      if (subtask.status === 'RUNNING' && !signal.aborted) {
        const errorDetail = errorToErrorDetail(error);
        subtask.status = 'FAILED';
        subtask.error = errorDetail;
        eventBus.emit('subtask:failed', subtask, errorDetail);
        this.results.set(subtask.id, {
          status: 'failed',
          data: null,
          errors: [errorDetail],
          metadata: { durationMs: 0 },
        });
      }
    }
  }

  /** Keeps every subtask that has started and replaces the ones still waiting. */
  private mergePlan(newPlan: Plan): void {
    const kept = this.plan.subtasks.filter((s) => !isWaiting(s));
    const keptIds = new Set(kept.map((s) => s.id));
    const subtasks = [...kept, ...newPlan.subtasks.filter((s) => !keptIds.has(s.id))];
    validateDAG(subtasks);

    // Update in place: the orchestrator reports on this same plan object.
    this.plan.subtasks = subtasks;
    this.plan.interpretation = newPlan.interpretation;
    this.plan.reasoning = newPlan.reasoning;
  }

  private cancelUnfinished(): void {
    for (const subtask of this.plan.subtasks) {
      if (isWaiting(subtask) || subtask.status === 'RUNNING') {
        subtask.status = 'SKIPPED';
        this.config.eventBus.emit('subtask:skipped', subtask, 'Plan cancelled');
      }
    }
  }
}

function isWaiting(subtask: Subtask): boolean {
  return subtask.status === 'PENDING' || subtask.status === 'BLOCKED';
}
