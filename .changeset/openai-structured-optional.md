---
'@two-layer-cake/adapter-openai': patch
---

Support `.optional()` and `.default()` fields in `completeStructured()` with the OpenAI SDK 6, which rejects them locally. This restores planning with the OpenAI adapter. Declares the `zod` `^3.25.0` peer that the OpenAI SDK's Zod helper needs.
