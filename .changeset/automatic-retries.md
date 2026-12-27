---
'two-layer-cake': minor
---

Retry errors marked `retryable` with exponential backoff before asking the planner LLM, as documented. The rule-based step never ran before. An `onError` hook can now hand a subtask to another agent with `reassign` and `reassignTo`, and a retry delay ends when the plan is cancelled.
