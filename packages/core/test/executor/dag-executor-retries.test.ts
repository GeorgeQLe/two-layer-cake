import { describe, it, expect } from 'vitest';
import { DAGExecutor, type DAGExecutorConfig } from '../../src/executor/dag-executor.js';
import { AgentRegistry } from '../../src/agents/agent-registry.js';
import { ToolRegistry } from '../../src/tools/tool-registry.js';
import { HookRunner } from '../../src/hooks/hook-runner.js';
import { ErrorHandler } from '../../src/errors/error-handler.js';
import { EventBus } from '../../src/observability/event-bus.js';
import { TokenBudgetTracker } from '../../src/llm/token-budget.js';
import { MockLLMAdapter } from '../helpers/mock-llm.js';
import { defineAgent } from '../../src/agents/define-agent.js';
import type { HookMap, Plan, Subtask } from '../../src/types/index.js';

function makeSubtask(id: string, agentType: string, dependsOn: string[] = []): Subtask {
  return {
    id,
    description: `Task ${id}`,
    agentType,
    dependsOn,
    priority: 'medium',
    status: dependsOn.length > 0 ? 'BLOCKED' : 'PENDING',
  };
}

function createConfig(plan: Plan, overrides?: Partial<DAGExecutorConfig>): DAGExecutorConfig {
  const llm = new MockLLMAdapter();
  const agentRegistry = new AgentRegistry();
  const toolRegistry = new ToolRegistry();
  const hookRunner = new HookRunner({});
  const eventBus = new EventBus();
  const budgetTracker = new TokenBudgetTracker(100_000);
  const errorHandler = new ErrorHandler({ hookRunner, llm });

  return {
    plan,
    agentRegistry,
    toolRegistry,
    hookRunner,
    errorHandler,
    eventBus,
    budgetTracker,
    defaultLLM: llm,
    limits: {},
    permissions: { autoApprove: ['read-only', 'write', 'execute', 'network'] },
    maxConcurrency: 3,
    signal: new AbortController().signal,
    ...overrides,
  };
}

describe('DAGExecutor retries', () => {
  function setup(errorsBeforeSuccess: Error[], onError?: HookMap['onError']) {
    const attempts: string[] = [];
    const work = (name: string) =>
      defineAgent({
        name,
        description: name,
        capabilities: ['work'],
        execute: async () => {
          attempts.push(name);
          const error = errorsBeforeSuccess.shift();
          if (error) throw error;
          return { status: 'success' as const, data: `done by ${name}` };
        },
      });
    const llm = new MockLLMAdapter();
    const hookRunner = new HookRunner({ onError });
    const plan: Plan = {
      id: 'plan-retry',
      interpretation: 'retry',
      subtasks: [makeSubtask('s1', 'first')],
      depth: 0,
    };
    const config = createConfig(plan, {
      hookRunner,
      errorHandler: new ErrorHandler({ hookRunner, llm, baseDelayMs: 1 }),
    });
    config.agentRegistry.register(work('first'));
    config.agentRegistry.register(work('second'));
    return { attempts, llm, plan, execute: () => new DAGExecutor(config).execute() };
  }

  const transient = () => Object.assign(new Error('try again'), { retryable: true });

  it('retries a retryable error without asking the LLM', async () => {
    const { attempts, llm, plan, execute } = setup([transient(), transient()]);
    const results = await execute();
    expect(attempts).toHaveLength(3);
    expect(plan.subtasks[0]!.status).toBe('COMPLETED');
    expect(results.get('s1')!.data).toBe('done by first');
    expect(llm.calls).toHaveLength(0);
  });

  it('asks the LLM once after three retries', async () => {
    const { attempts, llm, plan, execute } = setup(Array.from({ length: 10 }, transient));
    await execute();
    expect(attempts).toHaveLength(4);
    expect(llm.calls).toHaveLength(1);
    expect(plan.subtasks[0]!.status).toBe('FAILED');
  });

  it('honors a retry from the planner after all three automatic retries', async () => {
    const { attempts, llm, plan, execute } = setup(Array.from({ length: 4 }, transient));
    llm.completeHandler = () => ({
      content: JSON.stringify({ strategy: 'retry' }),
      tokensUsed: { input: 10, output: 10 },
      finishReason: 'stop',
    });

    await execute();

    expect(attempts).toHaveLength(5);
    expect(llm.calls).toHaveLength(1);
    expect(plan.subtasks[0]!.status).toBe('COMPLETED');
  });

  it('bounds planner retries independently of the automatic backoff', async () => {
    const { attempts, llm, plan, execute } = setup(Array.from({ length: 10 }, transient));
    llm.completeHandler = () => ({
      content: JSON.stringify({ strategy: 'retry' }),
      tokensUsed: { input: 10, output: 10 },
      finishReason: 'stop',
    });

    await execute();

    expect(attempts).toHaveLength(7);
    expect(plan.subtasks[0]!.status).toBe('FAILED');
  });

  it('identifies the current agent to error hooks after reassignment', async () => {
    const seen: Array<[string | undefined, number]> = [];
    const { attempts, plan, execute } = setup(
      [new Error('first failed'), new Error('second failed')],
      (_error, { subtask, retryCount }) => {
        seen.push([subtask?.agentType, retryCount]);
        return subtask?.agentType === 'first'
          ? { strategy: 'reassign', reassignTo: 'second' }
          : { strategy: 'fail' };
      },
    );

    await execute();

    expect(attempts).toEqual(['first', 'second']);
    expect(seen).toEqual([
      ['first', 0],
      ['second', 1],
    ]);
    expect(plan.subtasks[0]).toMatchObject({ status: 'FAILED', agentType: 'second' });
  });

  it('does not retry an error that is not retryable', async () => {
    const { attempts, execute } = setup([new Error('permanent')]);
    await execute();
    expect(attempts).toHaveLength(1);
  });

  it('hands the subtask to the agent named by a reassign strategy', async () => {
    const { attempts, plan, execute } = setup([new Error('not my job')], () => ({
      strategy: 'reassign',
      reassignTo: 'second',
    }));
    const results = await execute();
    expect(attempts).toEqual(['first', 'second']);
    expect(plan.subtasks[0]!.status).toBe('COMPLETED');
    expect(results.get('s1')!.data).toBe('done by second');
  });

  it('fails when a reassign strategy names an unknown agent', async () => {
    const { attempts, plan, execute } = setup([new Error('not my job')], () => ({
      strategy: 'reassign',
      reassignTo: 'nobody',
    }));
    await execute();
    expect(attempts).toEqual(['first']);
    expect(plan.subtasks[0]!.status).toBe('FAILED');
  });
});
