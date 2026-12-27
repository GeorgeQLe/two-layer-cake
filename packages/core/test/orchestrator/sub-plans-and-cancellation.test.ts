import { describe, it, expect } from 'vitest';
import { Orchestrator } from '../../src/orchestrator/orchestrator.js';
import { MockLLMAdapter } from '../helpers/mock-llm.js';
import { defineAgent } from '../../src/agents/define-agent.js';
import { InMemoryPlanStore } from '../../src/state/in-memory-store.js';
import type { OrchestratorConfig, Plan } from '../../src/types/index.js';

describe('sub-plans', () => {
  /**
   * Every plan has one subtask per level. The agent opens a sub-plan until
   * createSubPlan refuses, and counts one LLM call per subtask.
   */
  function nested(config?: Partial<OrchestratorConfig>, leaf?: () => Promise<void>) {
    const llm = new MockLLMAdapter();
    let level = 0;
    llm.structuredHandler = () => ({
      interpretation: 'nested',
      subtasks: [{ id: `level-${level++}`, description: 'Work', agentType: 'nester' }].map((s) => ({
        ...s,
        dependsOn: [],
        priority: 'medium',
      })),
    });
    const subPlans: Plan[] = [];
    const refusals: string[] = [];
    const nester = defineAgent({
      name: 'nester',
      description: 'Opens sub-plans',
      capabilities: ['work'],
      execute: async (subtask, context) => {
        await context.llm.complete([{ role: 'user', content: 'hi' }]);
        try {
          subPlans.push(await context.createSubPlan!('deeper'));
        } catch (error) {
          refusals.push((error as Error).message);
          await leaf?.();
        }
        return { status: 'success' as const, data: `result of ${subtask.id}` };
      },
    });
    const orchestrator = new Orchestrator({ planner: { llm }, agents: [nester], ...config });
    return { orchestrator, subPlans, refusals };
  }

  it('executes the sub-plan and returns its results', async () => {
    const { orchestrator, subPlans } = nested({ maxPlanDepth: 1 });
    const result = await orchestrator.run('nest');

    expect(subPlans).toHaveLength(1);
    expect(subPlans[0]).toMatchObject({ depth: 1, parentPlanId: result.plan.id });
    expect(subPlans[0]!.subtasks[0]).toMatchObject({
      status: 'COMPLETED',
      result: { data: 'result of level-1' },
    });
    // Two agents, 20 tokens each, on the one budget
    expect(result.totalTokensUsed).toBe(40);
  });

  it('applies maxPlanDepth to nested sub-plans', async () => {
    const { orchestrator, subPlans, refusals } = nested();
    await orchestrator.run('nest');
    expect(subPlans.map((p) => p.depth).sort()).toEqual([1, 2]);
    expect(refusals).toEqual(['Max plan depth (2) exceeded']);
  });

  it('keeps the root identity and depth when afterPlan mutates and replaces the plan', async () => {
    const store = new InMemoryPlanStore();
    let rootId = '';
    const { orchestrator, subPlans, refusals } = nested({
      store,
      maxPlanDepth: 1,
      hooks: {
        afterPlan: (plan) => {
          if (rootId) return plan;
          rootId = plan.id;
          plan.id = 'mutated';
          plan.depth = -1;
          plan.parentPlanId = 'other';
          return { ...plan, id: 'replacement', interpretation: 'edited' };
        },
      },
    });

    const { plan } = await orchestrator.run('nest');

    expect(plan).toMatchObject({ id: rootId, depth: 0, interpretation: 'edited' });
    expect(plan).not.toHaveProperty('parentPlanId');
    expect(subPlans).toHaveLength(1);
    expect(subPlans[0]).toMatchObject({ depth: 1, parentPlanId: rootId });
    expect(refusals).toEqual(['Max plan depth (1) exceeded']);
    expect(await store.load(rootId)).toMatchObject({ status: 'COMPLETED', plan: { id: rootId } });
    expect(await store.load('replacement')).toBeNull();
  });

  it('preserves ancestry when a hook returns a child with a different depth', async () => {
    let changed = false;
    const { orchestrator, subPlans, refusals } = nested({
      maxPlanDepth: 1,
      hooks: {
        afterPlan: (plan) => {
          if (plan.depth === 1 && !changed) {
            changed = true;
            return { ...plan, parentPlanId: 'other', depth: 0 };
          }
          return plan;
        },
      },
    });

    const result = await orchestrator.run('nest');

    expect(changed).toBe(true);
    expect(subPlans).toHaveLength(1);
    expect(subPlans[0]).toMatchObject({ depth: 1, parentPlanId: result.plan.id });
    expect(refusals).toEqual(['Max plan depth (1) exceeded']);
  });

  it('returns the executed replacement tasks when a child replans', async () => {
    const llm = new MockLLMAdapter();
    const task = (id: string, dependsOn: string[] = []) => ({
      id,
      description: id,
      agentType: 'worker',
      dependsOn,
      priority: 'medium',
    });
    const plans = [
      [task('parent')],
      [task('scout'), task('discarded', ['scout'])],
      [task('replacement', ['scout'])],
    ];
    llm.structuredHandler = () => ({ interpretation: 'plan', subtasks: plans.shift() });
    let child: Plan | undefined;
    const worker = defineAgent({
      name: 'worker',
      description: 'Worker',
      capabilities: ['work'],
      execute: async ({ id }, context) => {
        if (id === 'parent') child = await context.createSubPlan!('child');
        return { status: 'success' as const, data: id, replanNeeded: id === 'scout' };
      },
    });
    const orchestrator = new Orchestrator({ planner: { llm }, agents: [worker] });

    await orchestrator.run('top');

    expect(child?.subtasks).toMatchObject([
      { id: 'scout', status: 'COMPLETED', result: { data: 'scout' } },
      { id: 'replacement', status: 'COMPLETED', result: { data: 'replacement' } },
    ]);
  });

  it("counts sub-plan tokens against the parent's budget", async () => {
    const { orchestrator, subPlans } = nested({
      maxPlanDepth: 1,
      limits: { maxTokensPerPlan: 30 },
    });
    await orchestrator.run('nest');
    expect(subPlans[0]!.subtasks[0]).toMatchObject({
      status: 'FAILED',
      error: { code: 'BUDGET_EXCEEDED' },
    });
  });

  it('stops the sub-plan when the subtask that opened it times out', async () => {
    const { orchestrator, subPlans } = nested(
      {
        maxPlanDepth: 1,
        limits: { subtaskTimeout: 30 },
        hooks: { onError: () => ({ strategy: 'fail' }) },
      },
      () => new Promise((r) => setTimeout(r, 300)),
    );
    const started = Date.now();
    const result = await orchestrator.run('nest');
    expect(result.plan.subtasks[0]!.status).toBe('FAILED');
    expect(Date.now() - started).toBeLessThan(250);
    expect(subPlans).toHaveLength(1);
    expect(subPlans[0]!.subtasks[0]!.status).not.toBe('COMPLETED');
  });
});

describe('cancellation and timeout outcome', () => {
  function slow(config?: Partial<OrchestratorConfig>, onInit?: () => Promise<void>) {
    const llm = new MockLLMAdapter();
    llm.structuredHandler = () => ({
      interpretation: 'slow',
      subtasks: ['a', 'b'].map((id) => ({
        id,
        description: id,
        agentType: 'slow',
        dependsOn: id === 'b' ? ['a'] : [],
        priority: 'medium',
      })),
    });
    const started: string[] = [];
    const signals: AbortSignal[] = [];
    let entered!: () => void;
    const running = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const agent = defineAgent({
      name: 'slow',
      description: 'Slow',
      capabilities: ['work'],
      onInit,
      execute: async (subtask, context) => {
        signals.push(context.abortSignal);
        started.push(subtask.id);
        entered();
        await new Promise((r) => setTimeout(r, 300));
        return { status: 'success' as const, data: subtask.id };
      },
    });
    const store = new InMemoryPlanStore();
    const orchestrator = new Orchestrator({ planner: { llm }, agents: [agent], store, ...config });
    const outcomes: string[] = [];
    const bus = orchestrator.getEventBus();
    bus.on('plan:completed', () => outcomes.push('completed'));
    bus.on('plan:cancelled', () => outcomes.push('cancelled'));
    bus.on('plan:failed', (_plan, error) => outcomes.push(error.code));
    return { orchestrator, bus, store, outcomes, started, signals, running };
  }

  it('reports a cancelled plan as cancelled', async () => {
    const { orchestrator, bus, store, outcomes, started, signals, running } = slow();
    let planId = '';
    bus.on('plan:created', (plan) => {
      planId = plan.id;
    });
    const done = orchestrator.run('x');
    await running;
    orchestrator.cancel(planId);
    const result = await done;
    expect(outcomes).toEqual(['cancelled']);
    expect(started).toEqual(['a']);
    expect(signals[0]?.aborted).toBe(true);
    expect(result.plan.subtasks.find((task) => task.id === 'b')?.status).toBe('SKIPPED');
    expect((await store.load(planId))!.status).toBe('CANCELLED');
  });

  it('skips execution when an agent:started listener cancels synchronously', async () => {
    const { orchestrator, bus, outcomes, started } = slow();
    let planId = '';
    bus.on('plan:created', (plan) => {
      planId = plan.id;
    });
    bus.on('agent:started', () => orchestrator.cancel(planId));

    await orchestrator.run('x');

    expect(outcomes).toEqual(['cancelled']);
    expect(started).toEqual([]);
  });

  it('skips execution when cancelled during agent initialization', async () => {
    let entered!: () => void;
    const initializing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let finish!: () => void;
    const ready = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const { orchestrator, bus, outcomes, started } = slow(undefined, () => {
      entered();
      return ready;
    });
    let planId = '';
    bus.on('plan:created', (plan) => {
      planId = plan.id;
    });

    const done = orchestrator.run('x');
    await initializing;
    orchestrator.cancel(planId);
    finish();
    await done;

    expect(outcomes).toEqual(['cancelled']);
    expect(started).toEqual([]);
  });

  it('cancels a replacement plan through the ID published at execution', async () => {
    const { orchestrator, bus, store, outcomes, started } = slow({
      hooks: { afterPlan: (plan) => ({ ...plan, id: 'replacement' }) },
    });
    bus.on('plan:executing', (plan) => orchestrator.cancel(plan.id));

    const { plan } = await orchestrator.run('x');

    expect(outcomes).toEqual(['cancelled']);
    expect(started).toEqual([]);
    expect((await store.load(plan.id))?.status).toBe('CANCELLED');
  });

  it('can be cancelled from a plan:created listener', async () => {
    const { orchestrator, bus, outcomes, started } = slow();
    bus.on('plan:created', (plan) => orchestrator.cancel(plan.id));
    await orchestrator.run('x');
    expect(outcomes).toEqual(['cancelled']);
    expect(started).toEqual([]);
  });

  it('reports a plan that exceeds planTimeout as failed', async () => {
    const { orchestrator, store, outcomes, started } = slow({ limits: { planTimeout: 30 } });
    const result = await orchestrator.run('x');
    expect(outcomes).toEqual(['PLAN_TIMEOUT']);
    expect(started).toEqual(['a']);
    expect((await store.load(result.plan.id))!.status).toBe('FAILED');
  });

  it('ignores cancel for a plan that has finished', async () => {
    const { orchestrator } = slow();
    const { plan } = await orchestrator.run('x');
    expect(() => orchestrator.cancel(plan.id)).not.toThrow();
  });
});
