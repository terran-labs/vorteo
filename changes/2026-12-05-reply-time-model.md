### Features

- Show the send time on every message, and each reply's arrival time, turn duration and the model that wrote it in the reply footer.

## Maintenance review

Adds "Message times and reply models" to the interface inventory and a Reply models section to the protocol compatibility guide. The daemon records the model Claude reports for each reply as an optional timeline field behind the `agentReplyModel` capability; other providers show no model until they report one. The app's local timeline cache keeps the model, and app, stream coalescer and history merges never join replies that report different models. Focused tests fail before the change and pass after; protocol, server and app typechecks pass. README overview and onboarding are unchanged.
