### Features

- Switching a thread between two Codex accounts carries its native thread when it holds no encrypted content beyond reasoning, and choosing another profile on the same account now keeps the session for Claude and Codex.

## Maintenance review

Revised the "Account switching within a thread" inventory entry and the switch paragraphs in `agent-presets.md` for the Codex carry, its exclusions and the same-account case. Server: the Codex client implements `locateNativeSession` and `carryNativeSession` with a rollout copy that leaves out reasoning records, appends on a switch back and declines threads holding other encrypted records; the manager offers the carry for the same account as well as for sibling accounts. App: the English switch warning. The Codex carry has its own test, the local Codex suite gains one case that runs the real binary against a service refusing another account's encrypted reasoning, and the switch suite gains the same-account outcome. It has not been run between two real Codex accounts. README overview and onboarding are unchanged.
