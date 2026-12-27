import type { Plan, Subtask } from './plan.js';
import type { SubtaskResult, AggregatedResult } from './result.js';
import type { ErrorDetail, ErrorStrategy } from './error.js';

export interface BeforePlanContext {
  objective: string;
  constraints?: string[];
}

export interface ErrorContext {
  plan: Plan;
  subtask?: Subtask;
  retryCount: number;
}

// A hook may observe without returning a replacement value.
type HookResult<T, NoOverride = void> = T | null | NoOverride | Promise<T | null | NoOverride>;

export interface HookMap {
  beforePlan?: (context: BeforePlanContext) => HookResult<BeforePlanContext>;

  afterPlan?: (plan: Plan) => HookResult<Plan>;

  beforeAgentExecute?: (subtask: Subtask, plan: Plan) => HookResult<Subtask>;

  afterAgentExecute?: (
    subtask: Subtask,
    result: SubtaskResult<unknown>,
  ) => HookResult<SubtaskResult<unknown>>;

  onError?: (error: ErrorDetail, context: ErrorContext) => HookResult<ErrorStrategy>;

  onPlanComplete?: (
    plan: Plan,
    results: Map<string, SubtaskResult<unknown>>,
  ) => HookResult<AggregatedResult>;
}
