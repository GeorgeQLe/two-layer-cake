---
'two-layer-cake': minor
---

Correct how the executor runs a plan:

- A plan with an unknown dependency or a duplicate subtask id is rejected with `PlanValidationError`. It used to finish normally with the affected subtasks never run.
- Everything downstream of a failed subtask is skipped, not only its direct dependents.
- An agent that returns `status: 'failed'` marks its subtask as failed.
- Dependents always receive the results of the subtasks they depend on.
- A subtask starts as soon as its own dependencies finish.
- Re-planning keeps running subtasks, updates the plan returned by `run()`, and emits `replan:triggered`.
- When a plan is cancelled, unfinished subtasks are reported as skipped, and late agent results are ignored.
