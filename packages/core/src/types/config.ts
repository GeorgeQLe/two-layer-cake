import type { LLMAdapter } from './llm.js';
import type { HookMap } from './hooks.js';
import type { Task, TaskFilter } from './task.js';
import type { RiskLevel, ToolDefinition } from './tool.js';
import type { AgentDefinition } from './agent.js';

export interface PlannerConfig {
  llm: LLMAdapter;
  mode?: 'single-shot' | 'stepwise';
  promptOverrides?: Partial<PromptSections>;
}

export interface PromptSections {
  preamble: string;
  guidelines: string;
  outputFormat: string;
}

export interface LimitsConfig {
  maxTokensPerPlan?: number;
  maxTokensPerAgent?: number;
  planTimeout?: number;
  subtaskTimeout?: number;
}

export interface PermissionsConfig {
  autoApprove?: RiskLevel[];
  requireConfirmation?: RiskLevel[];
  onConfirmation?: (
    toolName: string,
    params: unknown,
    context: { riskLevel: RiskLevel },
  ) => Promise<boolean>;
}

export interface PlanStoreAdapter {
  save(task: Task): Promise<void>;
  load(taskId: string): Promise<Task | null>;
  update(taskId: string, changes: Partial<Task>): Promise<void>;
  delete(taskId: string): Promise<void>;
  list(filter?: TaskFilter): Promise<Task[]>;
}

export interface OrchestratorConfig {
  planner: PlannerConfig;
  agents?: AgentDefinition[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tools?: ToolDefinition<any, any>[];
  hooks?: HookMap;
  limits?: LimitsConfig;
  permissions?: PermissionsConfig;
  store?: PlanStoreAdapter;
  maxConcurrency?: number;
  maxPlanDepth?: number;
}
