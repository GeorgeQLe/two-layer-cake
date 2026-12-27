import { describe, it, expect, vi } from 'vitest';
import { DAGExecutor, type DAGExecutorConfig } from '../../src/executor/dag-executor.js';
import { AgentRegistry } from '../../src/agents/agent-registry.js';
import { ToolRegistry } from '../../src/tools/tool-registry.js';
import { HookRunner } from '../../src/hooks/hook-runner.js';
import { ErrorHandler } from '../../src/errors/error-handler.js';
import { EventBus } from '../../src/observability/event-bus.js';
import { TokenBudgetTracker } from '../../src/llm/token-budget.js';
import { MockLLMAdapter } from '../helpers/mock-llm.js';
import { defineAgent } from '../../src/agents/define-agent.js';
import type { Plan, Subtask, SubtaskResult } from '../../src/types/index.js';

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

describe('DAGExecutor', () => {
  it('executes a linear plan in order', async () => {
    const executionOrder: string[] = [];

    const agentA = defineAgent({
      name: 'agent-a',
      description: 'A',
      capabilities: ['work'],
      execute: async (subtask) => {
        executionOrder.push(subtask.id);
        return { status: 'success', data: `result-${subtask.id}`, metadata: { durationMs: 1 } };
      },
    });

    const plan: Plan = {
      id: 'plan-1',
      interpretation: 'linear plan',
      subtasks: [makeSubtask('s1', 'agent-a'), makeSubtask('s2', 'agent-a', ['s1'])],
      depth: 0,
    };

    const config = createConfig(plan);
    config.agentRegistry.register(agentA);

    const executor = new DAGExecutor(config);
    const results = await executor.execute();

    expect(executionOrder).toEqual(['s1', 's2']);
    expect(results.size).toBe(2);
    expect(results.get('s1')!.status).toBe('success');
    expect(results.get('s2')!.status).toBe('success');
  });

  it('executes parallel fan-out subtasks concurrently', async () => {
    const running = new Set<string>();
    let maxConcurrent = 0;

    const agent = defineAgent({
      name: 'parallel-agent',
      description: 'P',
      capabilities: ['work'],
      execute: async (subtask) => {
        running.add(subtask.id);
        maxConcurrent = Math.max(maxConcurrent, running.size);
        await new Promise((r) => setTimeout(r, 20));
        running.delete(subtask.id);
        return { status: 'success', data: subtask.id, metadata: { durationMs: 1 } };
      },
    });

    const plan: Plan = {
      id: 'plan-2',
      interpretation: 'parallel plan',
      subtasks: [
        makeSubtask('a', 'parallel-agent'),
        makeSubtask('b', 'parallel-agent'),
        makeSubtask('c', 'parallel-agent'),
      ],
      depth: 0,
    };

    const config = createConfig(plan);
    config.agentRegistry.register(agent);

    const executor = new DAGExecutor(config);
    const results = await executor.execute();

    expect(results.size).toBe(3);
    expect(maxConcurrent).toBeGreaterThan(1);
  });

  it('handles agent error with skip strategy', async () => {
    const failAgent = defineAgent({
      name: 'fail-agent',
      description: 'F',
      capabilities: ['work'],
      execute: async () => {
        throw new Error('boom');
      },
    });

    const plan: Plan = {
      id: 'plan-3',
      interpretation: 'error plan',
      subtasks: [makeSubtask('s1', 'fail-agent')],
      depth: 0,
    };

    // Error handler that returns skip
    const hookRunner = new HookRunner({
      onError: async () => ({ strategy: 'skip' as const, reason: 'skip it' }),
    });
    const llm = new MockLLMAdapter();
    const errorHandler = new ErrorHandler({ hookRunner, llm });

    const config = createConfig(plan, { hookRunner, errorHandler });
    config.agentRegistry.register(failAgent);

    const executor = new DAGExecutor(config);
    await executor.execute();

    const subtask = plan.subtasks[0];
    expect(subtask.status).toBe('SKIPPED');
  });

  it('handles agent error with fail strategy', async () => {
    const failAgent = defineAgent({
      name: 'fail-agent',
      description: 'F',
      capabilities: ['work'],
      execute: async () => {
        throw new Error('fatal');
      },
    });

    const plan: Plan = {
      id: 'plan-4',
      interpretation: 'fail plan',
      subtasks: [makeSubtask('s1', 'fail-agent')],
      depth: 0,
    };

    // Error handler returns fail
    const hookRunner = new HookRunner({
      onError: async () => ({ strategy: 'fail' as const, reason: 'abort' }),
    });
    const llm = new MockLLMAdapter();
    const errorHandler = new ErrorHandler({ hookRunner, llm });

    const config = createConfig(plan, { hookRunner, errorHandler });
    config.agentRegistry.register(failAgent);

    const executor = new DAGExecutor(config);
    const results = await executor.execute();

    expect(plan.subtasks[0].status).toBe('FAILED');
    expect(results.get('s1')!.status).toBe('failed');
  });

  it('abort signal cancels pending subtasks', async () => {
    const controller = new AbortController();

    const slowAgent = defineAgent({
      name: 'slow-agent',
      description: 'S',
      capabilities: ['work'],
      execute: async () => {
        await new Promise((r) => setTimeout(r, 500));
        return { status: 'success' as const, data: null, metadata: { durationMs: 500 } };
      },
    });

    const plan: Plan = {
      id: 'plan-5',
      interpretation: 'abort plan',
      subtasks: [
        makeSubtask('s1', 'slow-agent'),
        // s2 depends on s1, so it stays BLOCKED while s1 runs its 500ms sleep
        makeSubtask('s2', 'slow-agent', ['s1']),
      ],
      depth: 0,
    };

    const config = createConfig(plan, { signal: controller.signal });
    config.agentRegistry.register(slowAgent);

    // Abort after a short delay — s1 is still running, s2 is still BLOCKED
    setTimeout(() => controller.abort(), 30);

    const executor = new DAGExecutor(config);
    await executor.execute();

    // s2 should have been cancelled (SKIPPED) since it was still BLOCKED when abort fired
    const skipped = plan.subtasks.filter((s) => s.status === 'SKIPPED');
    const failed = plan.subtasks.filter((s) => s.status === 'FAILED');
    expect(skipped.length + failed.length).toBeGreaterThan(0);
  });

  it('skips subtask when dependency failed', async () => {
    const failAgent = defineAgent({
      name: 'fail-dep',
      description: 'F',
      capabilities: ['work'],
      execute: async () => {
        throw new Error('dep error');
      },
    });

    const okAgent = defineAgent({
      name: 'ok-dep',
      description: 'O',
      capabilities: ['work'],
      execute: async () => ({
        status: 'success' as const,
        data: 'ok',
        metadata: { durationMs: 1 },
      }),
    });

    const plan: Plan = {
      id: 'plan-6',
      interpretation: 'dep fail plan',
      subtasks: [makeSubtask('s1', 'fail-dep'), makeSubtask('s2', 'ok-dep', ['s1'])],
      depth: 0,
    };

    const hookRunner = new HookRunner({
      onError: async () => ({ strategy: 'fail' as const, reason: 'fail it' }),
    });
    const llm = new MockLLMAdapter();
    const errorHandler = new ErrorHandler({ hookRunner, llm });

    const config = createConfig(plan, { hookRunner, errorHandler });
    config.agentRegistry.register(failAgent);
    config.agentRegistry.register(okAgent);

    const executor = new DAGExecutor(config);
    await executor.execute();

    expect(plan.subtasks[0].status).toBe('FAILED');
    expect(plan.subtasks[1].status).toBe('SKIPPED');
  });

  describe('DAG dependency ordering', () => {
    it('diamond dependency: D runs after both B and C', async () => {
      const executionOrder: string[] = [];

      const agent = defineAgent({
        name: 'diamond-agent',
        description: 'Diamond',
        capabilities: ['work'],
        execute: async (subtask) => {
          executionOrder.push(subtask.id);
          return {
            status: 'success' as const,
            data: `result-${subtask.id}`,
            metadata: { durationMs: 1 },
          };
        },
      });

      const plan: Plan = {
        id: 'plan-diamond',
        interpretation: 'diamond dag',
        subtasks: [
          makeSubtask('A', 'diamond-agent'),
          makeSubtask('B', 'diamond-agent', ['A']),
          makeSubtask('C', 'diamond-agent', ['A']),
          makeSubtask('D', 'diamond-agent', ['B', 'C']),
        ],
        depth: 0,
      };

      const config = createConfig(plan);
      config.agentRegistry.register(agent);

      const executor = new DAGExecutor(config);
      const results = await executor.execute();

      expect(results.size).toBe(4);
      // A must be first
      expect(executionOrder[0]).toBe('A');
      // D must be last (after both B and C)
      expect(executionOrder[3]).toBe('D');
      // B and C are in between (order doesn't matter)
      expect(executionOrder.slice(1, 3).sort()).toEqual(['B', 'C']);
    });

    it('fan-in: multiple deps must all complete before dependent starts', async () => {
      const completedBefore: Record<string, string[]> = {};

      const agent = defineAgent({
        name: 'fanin-agent',
        description: 'Fan-in',
        capabilities: ['work'],
        execute: async (subtask) => {
          completedBefore[subtask.id] = [...Object.keys(completedBefore)];
          await new Promise((r) => setTimeout(r, 10));
          return { status: 'success' as const, data: subtask.id, metadata: { durationMs: 1 } };
        },
      });

      const plan: Plan = {
        id: 'plan-fanin',
        interpretation: 'fan-in',
        subtasks: [
          makeSubtask('x1', 'fanin-agent'),
          makeSubtask('x2', 'fanin-agent'),
          makeSubtask('x3', 'fanin-agent', ['x1', 'x2']),
        ],
        depth: 0,
      };

      const config = createConfig(plan);
      config.agentRegistry.register(agent);

      const executor = new DAGExecutor(config);
      await executor.execute();

      // x3 should have seen both x1 and x2 completed before it started
      expect(completedBefore['x3']).toContain('x1');
      expect(completedBefore['x3']).toContain('x2');
    });
  });

  describe('budget limit enforcement', () => {
    it('budget exhaustion causes subtask failure', async () => {
      const llm = new MockLLMAdapter();
      llm.completeHandler = () => ({
        content: 'result',
        tokensUsed: { input: 500, output: 500 }, // 1000 tokens, exceeds budget of 100
        finishReason: 'stop',
      });

      const agent = defineAgent({
        name: 'expensive-agent',
        description: 'Expensive',
        capabilities: ['work'],
        execute: async (_subtask, context) => {
          await context.llm.complete([{ role: 'user', content: 'hi' }]);
          return { status: 'success' as const, data: 'ok', metadata: { durationMs: 1 } };
        },
      });

      const plan: Plan = {
        id: 'plan-budget',
        interpretation: 'budget plan',
        subtasks: [makeSubtask('b1', 'expensive-agent')],
        depth: 0,
      };

      const budgetTracker = new TokenBudgetTracker(100);
      const config = createConfig(plan, { budgetTracker, defaultLLM: llm });
      config.agentRegistry.register(agent);

      const executor = new DAGExecutor(config);
      const results = await executor.execute();

      expect(results.get('b1')!.status).toBe('failed');
      expect(plan.subtasks[0]!.status).toBe('FAILED');
    });
  });

  describe('contextFromPrevious', () => {
    it('populates contextFromPrevious from parent result when subtask has existing contextFromPrevious', async () => {
      let receivedContext = '';

      const parentAgent = defineAgent({
        name: 'parent-agent',
        description: 'Parent',
        capabilities: ['work'],
        execute: async () => ({
          status: 'success' as const,
          data: 'parent-data',
          metadata: { durationMs: 1 },
        }),
      });

      const childAgent = defineAgent({
        name: 'child-agent',
        description: 'Child',
        capabilities: ['work'],
        execute: async (subtask) => {
          receivedContext = subtask.contextFromPrevious ?? '';
          return { status: 'success' as const, data: 'child-data', metadata: { durationMs: 1 } };
        },
      });

      const childSubtask = makeSubtask('child', 'child-agent', ['parent']);
      childSubtask.contextFromPrevious = 'Initial context';

      const plan: Plan = {
        id: 'plan-context',
        interpretation: 'context plan',
        subtasks: [makeSubtask('parent', 'parent-agent'), childSubtask],
        depth: 0,
      };

      const config = createConfig(plan);
      config.agentRegistry.register(parentAgent);
      config.agentRegistry.register(childAgent);

      const executor = new DAGExecutor(config);
      await executor.execute();

      expect(receivedContext).toContain('Initial context');
      expect(receivedContext).toContain('[parent]: parent-data');
    });
  });

  describe('outcomes and scheduling', () => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    function planOf(...subtasks: Subtask[]): Plan {
      return { id: 'plan-outcomes', interpretation: 'outcomes', subtasks, depth: 0 };
    }

    function statuses(plan: Plan): Record<string, string> {
      return Object.fromEntries(plan.subtasks.map((s) => [s.id, s.status]));
    }

    /** Runs a plan with one agent, whose behaviour is chosen per subtask id. */
    function run(
      plan: Plan,
      behaviour: (subtask: Subtask) => Promise<unknown> | unknown,
      overrides?: Partial<DAGExecutorConfig>,
    ) {
      const config = createConfig(plan, overrides);
      config.agentRegistry.register(
        defineAgent({
          name: 'worker',
          description: 'W',
          capabilities: ['work'],
          execute: async (subtask) => {
            const outcome = await behaviour(subtask);
            return outcome !== null && typeof outcome === 'object' && 'status' in outcome
              ? (outcome as SubtaskResult<unknown>)
              : { status: 'success' as const, data: outcome };
          },
        }),
      );
      return { config, done: new DAGExecutor(config).execute() };
    }

    it('rejects a plan that depends on an unknown subtask', async () => {
      const { done } = run(planOf(makeSubtask('a', 'worker', ['missing'])), () => 'ok');
      await expect(done).rejects.toThrow('depends on unknown "missing"');
    });

    it('skips every descendant of a failed subtask, whatever the plan order', async () => {
      const ran: string[] = [];
      const plan = planOf(
        makeSubtask('d', 'worker', ['c']),
        makeSubtask('c', 'worker', ['b']),
        makeSubtask('b', 'worker', ['a']),
        makeSubtask('a', 'worker'),
        makeSubtask('other', 'worker'),
      );
      await run(plan, (s) => {
        ran.push(s.id);
        if (s.id === 'a') throw new Error('boom');
        return 'ok';
      }).done;

      expect(statuses(plan)).toEqual({
        a: 'FAILED',
        b: 'SKIPPED',
        c: 'SKIPPED',
        d: 'SKIPPED',
        other: 'COMPLETED',
      });
      expect(ran.sort()).toEqual(['a', 'other']);
    });

    it('still runs the dependents of a subtask skipped by the error strategy', async () => {
      const hookRunner = new HookRunner({ onError: () => ({ strategy: 'skip' as const }) });
      const errorHandler = new ErrorHandler({ hookRunner, llm: new MockLLMAdapter() });
      const plan = planOf(makeSubtask('a', 'worker'), makeSubtask('b', 'worker', ['a']));
      await run(
        plan,
        (s) => {
          if (s.id === 'a') throw new Error('optional');
          return 'ok';
        },
        { hookRunner, errorHandler },
      ).done;
      expect(statuses(plan)).toEqual({ a: 'SKIPPED', b: 'COMPLETED' });
    });

    it('records a returned failed result as a failure', async () => {
      const plan = planOf(makeSubtask('a', 'worker'), makeSubtask('b', 'worker', ['a']));
      const error = {
        code: 'NO_DATA',
        message: 'nothing found',
        retryable: false,
        source: 'agent',
      };
      const events: string[] = [];
      const eventBus = new EventBus();
      eventBus.onStructured((e) => events.push(e.type));
      const results = await run(
        plan,
        () => ({ status: 'failed', data: 'partial notes', errors: [error] }),
        {
          eventBus,
        },
      ).done;

      expect(statuses(plan)).toEqual({ a: 'FAILED', b: 'SKIPPED' });
      expect(plan.subtasks[0]!.error).toEqual(error);
      expect(results.get('a')!.data).toBe('partial notes');
      expect(events).toContain('subtask:failed');
      expect(events).not.toContain('subtask:completed');
    });

    it('gives dependents the upstream results when the planner set no context', async () => {
      const seen: Record<string, string | undefined> = {};
      await run(
        planOf(
          makeSubtask('a', 'worker'),
          makeSubtask('b', 'worker'),
          makeSubtask('c', 'worker', ['a', 'b']),
        ),
        (s) => {
          seen[s.id] = s.contextFromPrevious;
          return s.id === 'a' ? 'text' : { n: 1 };
        },
      ).done;
      expect(seen).toEqual({ a: undefined, b: undefined, c: '[a]: text\n\n[b]: {"n":1}' });
    });

    it('starts a subtask when its own dependencies finish, not when the whole batch does', async () => {
      const finished: string[] = [];
      await run(
        planOf(
          makeSubtask('slow', 'worker'),
          makeSubtask('fast', 'worker'),
          makeSubtask('after-fast', 'worker', ['fast']),
        ),
        async (s) => {
          if (s.id === 'slow') await sleep(150);
          finished.push(s.id);
          return 'ok';
        },
      ).done;
      expect(finished).toEqual(['fast', 'after-fast', 'slow']);
    });

    it('keeps running subtasks and updates the original plan when it is re-planned', async () => {
      const ran: string[] = [];
      const plan = planOf(
        makeSubtask('slow', 'worker'),
        makeSubtask('scout', 'worker'),
        makeSubtask('old', 'worker', ['scout']),
      );
      const events: string[] = [];
      const eventBus = new EventBus();
      eventBus.onStructured((e) => events.push(e.type));
      const results = await run(
        plan,
        async (s) => {
          ran.push(s.id);
          if (s.id === 'slow') await sleep(60);
          return { status: 'success', data: s.id, replanNeeded: s.id === 'scout' };
        },
        {
          eventBus,
          // The planner takes longer than "slow", so "old" could start meanwhile.
          replan: async () => {
            await sleep(100);
            return { ...planOf(makeSubtask('new', 'worker', ['scout', 'slow'])), id: 'other' };
          },
        },
      ).done;

      expect(ran).toEqual(['slow', 'scout', 'new']);
      expect(statuses(plan)).toEqual({ slow: 'COMPLETED', scout: 'COMPLETED', new: 'COMPLETED' });
      expect([...results.keys()].sort()).toEqual(['new', 'scout', 'slow']);
      expect(events).toContain('replan:triggered');
    });

    it('replaces independent ready work that still needs a concurrency slot', async () => {
      const ran: string[] = [];
      const plan = planOf(makeSubtask('scout', 'worker'), makeSubtask('old', 'worker'));
      const results = await run(
        plan,
        (s) => {
          ran.push(s.id);
          return { status: 'success', data: s.id, replanNeeded: s.id === 'scout' };
        },
        {
          maxConcurrency: 1,
          replan: async () => planOf(makeSubtask('new', 'worker')),
        },
      ).done;

      expect(ran).toEqual(['scout', 'new']);
      expect(statuses(plan)).toEqual({ scout: 'COMPLETED', new: 'COMPLETED' });
      expect([...results.keys()]).toEqual(['scout', 'new']);
    });

    it('does not start another attempt if cancelled during a hook retry delay', async () => {
      vi.useFakeTimers();
      try {
        const controller = new AbortController();
        const hookRunner = new HookRunner({
          onError: () => ({ strategy: 'retry' as const, delay: 100 }),
        });
        const errorHandler = new ErrorHandler({ hookRunner, llm: new MockLLMAdapter() });
        const plan = planOf(makeSubtask('a', 'worker'));
        const attempt = vi.fn(() => {
          throw new Error('retry me');
        });
        const { done } = run(plan, attempt, { hookRunner, errorHandler, signal: controller.signal });

        await vi.advanceTimersByTimeAsync(50);
        expect(attempt).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(1);
        controller.abort();
        await done;
        await vi.advanceTimersByTimeAsync(100);
        expect(attempt).toHaveBeenCalledTimes(1);
        expect(statuses(plan)).toEqual({ a: 'SKIPPED' });
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not change a cancelled plan when a pending replan resolves', async () => {
      const controller = new AbortController();
      let finish!: (plan: Plan) => void;
      const replacement = new Promise<Plan>((resolve) => {
        finish = resolve;
      });
      const plan = planOf(makeSubtask('a', 'worker'), makeSubtask('old', 'worker', ['a']));
      const { done } = run(
        plan,
        () => ({ status: 'success', data: 'a', replanNeeded: true }),
        {
          signal: controller.signal,
          replan: () => {
            controller.abort();
            return replacement;
          },
        },
      );

      await done;
      expect(statuses(plan)).toEqual({ a: 'COMPLETED', old: 'SKIPPED' });
      finish({ ...planOf(makeSubtask('new', 'worker')), interpretation: 'late' });
      await sleep(0);
      expect(plan.interpretation).toBe('outcomes');
      expect(statuses(plan)).toEqual({ a: 'COMPLETED', old: 'SKIPPED' });
    });

    it('does not start an agent after a pending beforeAgentExecute hook is cancelled', async () => {
      const controller = new AbortController();
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const hookRunner = new HookRunner({
        beforeAgentExecute: async () => {
          controller.abort();
          await pending;
        },
      });
      const plan = planOf(makeSubtask('a', 'worker'));
      const ran: string[] = [];
      const { done } = run(plan, (s) => ran.push(s.id), {
        signal: controller.signal,
        hookRunner,
      });

      await done;
      finish();
      await sleep(0);
      expect(ran).toEqual([]);
      expect(statuses(plan)).toEqual({ a: 'SKIPPED' });
    });

    it('stops at once when cancelled and ignores agents that finish later', async () => {
      const controller = new AbortController();
      const llm = new MockLLMAdapter();
      const hookRunner = new HookRunner({});
      const eventBus = new EventBus();
      const events: string[] = [];
      const plan = planOf(
        makeSubtask('ignores-abort', 'worker'),
        makeSubtask('throws', 'worker'),
        makeSubtask('next', 'worker', ['throws']),
      );
      const { done } = run(
        plan,
        async (s) => {
          await sleep(80);
          if (s.id === 'throws') throw new Error('late');
          return 'late';
        },
        {
          signal: controller.signal,
          hookRunner,
          eventBus,
          errorHandler: new ErrorHandler({ hookRunner, llm }),
        },
      );
      setTimeout(() => controller.abort(), 10);
      const results = await done;
      const expected = { 'ignores-abort': 'SKIPPED', throws: 'SKIPPED', next: 'SKIPPED' };
      expect(statuses(plan)).toEqual(expected);

      eventBus.onStructured((e) => events.push(e.type));
      await sleep(120);
      expect(statuses(plan)).toEqual(expected);
      expect(results.size).toBe(0);
      expect(events.filter((e) => e.startsWith('subtask:'))).toEqual([]);
      expect(llm.calls).toHaveLength(0);
    });
  });
});
