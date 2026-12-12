### Features

- Switching a thread between two Claude accounts carries the whole native session to the target account and resumes it, so the model keeps its full history, tool results and compaction summaries. Other switches, and sessions that cannot be carried, keep the recorded-context behavior.

## Maintenance review

Revised the "Account switching within a thread" inventory entry and the switch paragraphs in `agent-presets.md` for the native carry, the cases that fall back and why Codex is excluded. Server: two optional `AgentClient` hooks (`locateNativeSession`, `carryNativeSession`) implemented for Claude, the manager's carry-then-fallback path, and reloads that take a carried session's history from the session and place its switch markers by time. Carried switches retain no segment; the segment chain links only switches that started a new session. Protocol: one optional `nativeSession` field on the switch marker; older clients ignore it and show zero carried characters. App: the marker detail and the English switch warning. The existing switch suite gains the carried and fallback cases, the Claude project directory suite gains one copy case, and the Claude config directory daemon suite gains one sandboxed switch case that needs no account. README overview and onboarding are unchanged.
