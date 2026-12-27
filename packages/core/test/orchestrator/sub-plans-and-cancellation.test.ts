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
  function slow(config?: Partial<OrchestratorConfig>) {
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
    const agent = defineAgent({
      name: 'slow',
      description: 'Slow',
      capabilities: ['work'],
      execute: async (subtask) => {
        started.push(subtask.id);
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
    return { orchestrator, bus, store, outcomes, started };
  }

  it('reports a cancelled plan as cancelled', async () => {
    const { orchestrator, bus, store, outcomes, started } = slow();
    bus.on('subtask:started', () => {
      setTimeout(() => orchestrator.cancel(planId), 10);
    });
    let planId = '';
    bus.on('plan:created', (plan) => {
      planId = plan.id;
    });
    await orchestrator.run('x');
    expect(outcomes).toEqual(['cancelled']);
    expect(started).toEqual(['a']);
    expect((await store.load(planId))!.status).toBe('CANCELLED');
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
