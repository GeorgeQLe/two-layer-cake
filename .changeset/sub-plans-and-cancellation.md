---
'two-layer-cake': minor
---

`context.createSubPlan()` now executes the sub-plan, within the parent's token budget and cancellation, and resolves with a plan whose subtasks have results. It used to return an unexecuted plan. `maxPlanDepth` now applies to nested sub-plans.

Cancelling a plan emits `plan:cancelled` and stores the status `CANCELLED`, and can be done from a `plan:created` listener. A plan that exceeds `planTimeout` reports `plan:failed` with the code `PLAN_TIMEOUT`.
