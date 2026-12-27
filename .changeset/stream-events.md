---
'two-layer-cake': minor
---

`stream()` now yields the event that ends the plan (`plan:completed`, `plan:failed` or `plan:cancelled`), so the result or the error reaches the consumer. Structured events have `subtaskId` and `agentId` where they apply. Finished streams no longer leave listeners on the event bus.
