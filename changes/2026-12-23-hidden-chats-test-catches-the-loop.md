### Fixes

- No visible change: the test for hidden chats that keep working without end now fails when that fault comes back.

## Maintenance review

`panels/retained-chat-content.browser.test.tsx` only. The first version sent the two updates in separate tasks, which never started the endless retries, so it also passed with the old freezing. README unaffected.
