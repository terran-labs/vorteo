### Fixes

- "Add to chat" is back in a Diff or Files tab opened from the `+` menu over a chat, and attaches to that chat. Closing the tab returns to the chat.

## Maintenance review

Diff and Files opened over a chat in the same pane recorded no parent tab, so `resolveFocusedChatTarget` found neither a visible chat nor an origin. The layout store's `openTab` now links Files, Diff and New tab pages to the chat they cover, or to that chat through another such view. Closing the chat ends the link, and it is always a tab of the same workspace layout. Sending a draft chat moves its links to the new agent tab instead of dropping them. Closing a linked tab returns to its chat rather than the neighbouring tab, as other linked tabs already did. Updated `docs/explorer-sidebar.md`. README overview and onboarding are unchanged.
