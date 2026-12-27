import type {
  OrchestratorConfig,
  Plan,
  AggregatedResult,
  StructuredEvent,
  ToolDefinition,
} from '../types/index.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import { AgentRegistry } from '../agents/agent-registry.js';
import { EventBus } from '../observability/event-bus.js';
import { HookRunner } from '../hooks/hook-runner.js';
import { TokenBudgetTracker } from '../llm/token-budget.js';
import { InMemoryPlanStore } from '../state/in-memory-store.js';
import { ErrorHandler } from '../errors/error-handler.js';
import { OrchestratorConfigSchema } from '../types/config-schema.js';
import { PlanValidationError } from '../errors/sdk-errors.js';
import { Planner } from '../planner/planner.js';
import { DAGExecutor } from '../executor/dag-executor.js';
import { validateDAG } from '../executor/dag-validator.js';
import { aggregateResults } from '../agents/built-in/answer-generator.js';
import { httpFetchTool } from '../tools/built-in/http-fetch.js';
import { textExtractionTool } from '../tools/built-in/text-extraction.js';
import { researcherAgent } from '../agents/built-in/researcher.js';
import { analyzerAgent } from '../agents/built-in/analyzer.js';
import { answerGeneratorAgent } from '../agents/built-in/answer-generator.js';

export class Orchestrator {
  private readonly toolRegistry: ToolRegistry;
  private readonly agentRegistry: AgentRegistry;
  private readonly eventBus: EventBus;
  private readonly hookRunner: HookRunner;
  private readonly errorHandler: ErrorHandler;
  private readonly planner: Planner;
  private readonly store;
  private readonly config: OrchestratorConfig;
  private readonly abortControllers = new Map<string, AbortController>();

  constructor(config: OrchestratorConfig) {
    const parseResult = OrchestratorConfigSchema.safeParse(config);
    if (!parseResult.success) {
      throw new PlanValidationError(
        parseResult.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      );
    }

    this.config = config;

    // Event bus
    this.eventBus = new EventBus();

    // Hook runner
    this.hookRunner = new HookRunner(config.hooks ?? {});

    // Store
    this.store = config.store ?? new InMemoryPlanStore();

    // Tool registry
    this.toolRegistry = new ToolRegistry();
    this.toolRegistry.register(httpFetchTool);
    this.toolRegistry.register(textExtractionTool);
    if (config.tools) {
      for (const tool of config.tools) {
        this.toolRegistry.register(tool as ToolDefinition);
      }
    }

    // Agent registry
    this.agentRegistry = new AgentRegistry();
    this.agentRegistry.register(researcherAgent);
    this.agentRegistry.register(analyzerAgent);
    this.agentRegistry.register(answerGeneratorAgent);
    if (config.agents) {
      for (const agent of config.agents) {
        this.agentRegistry.register(agent);
      }
    }

    // Error handler
    this.errorHandler = new ErrorHandler({
      hookRunner: this.hookRunner,
      llm: config.planner.llm,
      eventBus: this.eventBus,
    });

    // Planner
    this.planner = new Planner(
      config.planner,
      this.agentRegistry,
      this.toolRegistry,
      this.hookRunner,
    );
  }

  async run(objective: string): Promise<AggregatedResult> {
    const startTime = Date.now();
    const maxBudget = this.config.limits?.maxTokensPerPlan ?? 100_000;
    const budgetTracker = new TokenBudgetTracker(maxBudget);

    const abortController = new AbortController();

    // Plan timeout
    const planTimeout = this.config.limits?.planTimeout;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    if (planTimeout) {
      timeoutId = setTimeout(() => {
        if (abortController.signal.aborted) return;
        timedOut = true;
        abortController.abort();
      }, planTimeout);
    }

    // Planning may fail before this run has an ID. Never reuse a previous run's ID.
    this.eventBus.setPlanId('');
    let currentPlan: Plan | undefined;
    let planId: string | undefined;
    try {
      // Step 1: Plan
      const plan = await this.planner.plan(objective);
      currentPlan = plan;
      planId = plan.id;
      // Registered first, so that a plan:created listener can cancel the plan
      this.abortControllers.set(plan.id, abortController);
      this.eventBus.setPlanId(plan.id);
      this.eventBus.emit('plan:created', plan);

      // Step 2: Validate DAG
      validateDAG(plan.subtasks);

      // Step 3: afterPlan hook
      const hookPlan = await this.hookRunner.run('afterPlan', plan);
      // A hook can change the work, but the run owns the root identity and depth.
      const effectivePlan: Plan = { ...(hookPlan || plan), id: planId, depth: 0 };
      delete effectivePlan.parentPlanId;

      currentPlan = effectivePlan;
      // Step 4: Re-validate DAG after hook modifications
      validateDAG(effectivePlan.subtasks);

      // Step 5: Save task
      await this.store.save({
        id: planId,
        objective,
        plan: effectivePlan,
        status: 'EXECUTING',
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      // Step 6: Execute
      const results = await this.executePlan(
        effectivePlan,
        objective,
        budgetTracker,
        abortController.signal,
      );

      // A cancel or timeout that arrives from here on no longer affects the run
      const aborted = abortController.signal.aborted;
      if (timeoutId) clearTimeout(timeoutId);
      this.abortControllers.delete(planId);

      // Step 7: Aggregate results
      const onPlanCompleteResult = await this.hookRunner.run(
        'onPlanComplete',
        effectivePlan,
        results,
      );

      let aggregatedResult: AggregatedResult;

      if (onPlanCompleteResult) {
        aggregatedResult = onPlanCompleteResult;
      } else {
        // Use answer generator or simple aggregation
        const aggregatedOutput = aggregateResults(results);

        aggregatedResult = {
          plan: effectivePlan,
          results,
          aggregatedOutput,
          totalDurationMs: Date.now() - startTime,
          totalTokensUsed: budgetTracker.used(),
        };
      }

      // Step 8: Record and report the outcome
      const failedCount = effectivePlan.subtasks.filter((s) => s.status === 'FAILED').length;
      const status =
        aborted && !timedOut ? 'CANCELLED' : timedOut || failedCount > 0 ? 'FAILED' : 'COMPLETED';

      // A terminal event closes the stream, so persist the outcome first.
      await this.store.update(effectivePlan.id, { status, plan: effectivePlan });

      if (status === 'CANCELLED') {
        this.eventBus.emit('plan:cancelled', effectivePlan);
      } else if (timedOut) {
        this.eventBus.emit('plan:failed', effectivePlan, {
          code: 'PLAN_TIMEOUT',
          message: `Plan timed out after ${planTimeout}ms`,
          retryable: true,
          source: 'system',
        });
      } else if (status === 'FAILED') {
        this.eventBus.emit('plan:failed', effectivePlan, {
          code: 'PLAN_PARTIAL_FAILURE',
          message: `${failedCount} subtask(s) failed`,
          retryable: false,
          source: 'system',
        });
      } else {
        this.eventBus.emit('plan:completed', effectivePlan, aggregatedResult);
      }

      return aggregatedResult;
    } catch (error) {
      // Emit plan:failed
      const errorDetail = {
        code: 'PLAN_ERROR',
        message: error instanceof Error ? error.message : String(error),
        retryable: false,
        source: 'system' as const,
        original: error,
      };

      this.eventBus.emit(
        'plan:failed',
        currentPlan ?? { id: '', interpretation: '', subtasks: [], depth: 0 },
        errorDetail,
      );
      throw error;
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      if (planId) this.abortControllers.delete(planId);
    }
  }

  private executePlan(
    plan: Plan,
    objective: string,
    budgetTracker: TokenBudgetTracker,
    signal: AbortSignal,
  ): Promise<AggregatedResult['results']> {
    const parent = { id: plan.id, depth: plan.depth };
    return new DAGExecutor({
      plan,
      agentRegistry: this.agentRegistry,
      toolRegistry: this.toolRegistry,
      hookRunner: this.hookRunner,
      errorHandler: this.errorHandler,
      eventBus: this.eventBus,
      budgetTracker,
      defaultLLM: this.config.planner.llm,
      limits: this.config.limits ?? {},
      permissions: this.config.permissions ?? {},
      maxConcurrency: this.config.maxConcurrency ?? 5,
      createSubPlan: (subObjective, agentSignal) =>
        this.runSubPlan(parent, subObjective, budgetTracker, agentSignal ?? signal),
      replan: async (p, r, trigger) => this.planner.replan(p, r, trigger, objective),
      signal,
    }).execute();
  }

  /** Plans and executes a nested objective; each subtask of the returned plan has its result. */
  private async runSubPlan(
    parent: Pick<Plan, 'id' | 'depth'>,
    objective: string,
    budgetTracker: TokenBudgetTracker,
    signal: AbortSignal,
  ): Promise<Plan> {
    const maxDepth = this.config.maxPlanDepth ?? 2;
    if (parent.depth >= maxDepth) {
      throw new Error(`Max plan depth (${maxDepth}) exceeded`);
    }

    signal.throwIfAborted();
    const depth = parent.depth + 1;
    const planned = await this.planner.plan(objective, parent.id, depth);
    signal.throwIfAborted();
    validateDAG(planned.subtasks);
    const replacement = await this.hookRunner.run('afterPlan', planned);
    signal.throwIfAborted();
    // The hook can replace the work, but the execution tree determines its depth.
    const subPlan = { ...(replacement || planned), parentPlanId: parent.id, depth };
    validateDAG(subPlan.subtasks);

    // The sub-plan uses the parent's own tracker, so both draw on one budget
    await this.executePlan(subPlan, objective, budgetTracker, signal);
    return subPlan;
  }

  stream(objective: string, options?: { maxQueueSize?: number }): AsyncIterable<StructuredEvent> {
    const iterable = this.eventBus.toAsyncIterable({
      maxQueueSize: options?.maxQueueSize,
    });

    // Start run in background. A failure arrives as a plan:failed event; closing
    // the iterable afterwards makes sure that the consumer never waits forever.
    void this.run(objective)
      .catch(() => {})
      .finally(() => iterable[Symbol.asyncIterator]().return?.());

    return iterable;
  }

  cancel(planId: string): void {
    const controller = this.abortControllers.get(planId);
    if (controller) {
      controller.abort();
      this.abortControllers.delete(planId);
    }
  }

  getEventBus(): EventBus {
    return this.eventBus;
  }

  getToolRegistry(): ToolRegistry {
    return this.toolRegistry;
  }

  getAgentRegistry(): AgentRegistry {
    return this.agentRegistry;
  }
}
