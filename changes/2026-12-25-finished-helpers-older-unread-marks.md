### Fixes

- A finished helper you marked unread before this update stays in the sidebar until you read it.

## Maintenance review

Server only. Marks made by earlier betas have no `markedUnread` field, so `resultHandled` also counts an unread time later than the handling, as it did before. A failed save of a result summary no longer leaves that summary in memory. One service test covers an older record. No wire or stored-data change. The inventory and the README are unchanged.
