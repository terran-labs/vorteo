### Features

- The conversation row that launched a provider helper shows whether the helper is still working or failed, and pressing it opens the helper's activity.

## Maintenance review

Maintenance review (2026-12-23): App only, no wire change. `useToolCallHelper` (`subagents/tool-call-helper.ts`) matches a `sub_agent` launch row to the provider helper the Host already lists, by the helper's `toolCallId` or the row's `childSessionId`, and requests that list through the existing deduplicated refresh. `ToolCall` takes the match as an optional `helper`: the row then follows the helper's state, which can outlive the launching call, and pressing it opens the helper's activity through the pane's existing open preference for sub-agents. A row with no listed helper, a row outside a pane, a row inside a tool call group and a launch row inside a helper's own activity are unchanged. `useOptionalPaneContext` lets the row render outside a pane. Extended the "Threads nest under the thread that started them" inventory entry. No new test: matching is a lookup in the existing store, and opening reuses the tested open path. Not yet checked in a browser. README overview and onboarding are unchanged.
