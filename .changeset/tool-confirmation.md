---
'two-layer-cake': minor
---

`onConfirmation` receives the validated tool parameters instead of an empty object. A tool that requires confirmation is denied when no `onConfirmation` handler is configured; it used to run.
