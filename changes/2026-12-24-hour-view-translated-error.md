### Fixes

- The Quotas Hour view's lost-connection error uses the translated text the rest of the app uses.

## Maintenance review

Scope: `use-recent-history.ts`, the Hour view's query. Its disconnected-host error used fixed English text, which the translation guard in `resources.test.ts` refuses; it now uses the existing `workspace.terminal.hostDisconnected` text. The query runs only while a host is connected, and the view does not show the error, so nothing visible changes. No new strings, no wire change and no inventory entry affected. README is unchanged.
