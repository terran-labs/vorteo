### Maintenance

- A reusable stand-in for the Anthropic Messages service lets local tests script replies, read what the real Claude Code binary sent, and refuse requests. Two profile-switch cases record what a switch without a native carry hands to the new session today.

## Maintenance review

Tests and a test helper only; no shipped behavior changes. `test-utils/claude-messages-fixture.ts` records each Messages request with the key that sent it, replies with scripted text, and can refuse matching requests with a 400 until told otherwise, because Claude Code re-sends a refused request several times before failing the turn. One local end-to-end case drives the real binary through two turns and a refused third turn and asserts on the bodies the service received. In `profile-switch/switch.test.ts`, one case pins the recorded handoff for a provider without carry hooks (user and assistant text, no tool output) and a `test.fails` case states the tool output it should carry. No inventory entry changes. README overview and onboarding are unchanged.
