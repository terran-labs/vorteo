### Fixes

- Flattened the `update_questions` and `update_checklist` MCP input schemas so Antigravity and other providers with strict function-declaration schemas load both tools cleanly while preserving strict Zod validation inside both handlers.
- Added concise phase-transition progress narration guidance to daemon-owned launch instructions and a mandatory live MCP verification gate for provider integrations in `AGENTS.md` and `docs/providers.md`.

## Maintenance review

Verified with focused MCP schema, checklist, and authority unit tests, `agent-questions.e2e.test.ts`, `scripts/agent-instructions.test.mjs`, and a live real-`agy` ACP test that creates a checklist item and opens a typed `confirm` question end-to-end. Updated the Open questions entry in `docs/vorteo-customizations.md` (covering both `update_questions` and `update_checklist`); README overview and onboarding are unchanged and no protocol wire schema changed.
