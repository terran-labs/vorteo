### Fixes

- Preserved synchronous write completion in `sendBoundedPhysicalFrameOrWait` and `VoiceAssistantWebSocketServer.sendSocketFrame` so `OutboundFrameQueue` does not defer synchronous control or mock-socket sends by a microtask while keeping priority queuing for async drain-backed sockets.

## Maintenance review

Internal outbound frame scheduling fix only; preserves wire protocol, authorization checks, high-water bounds, and `ChunkedTransport` chunk atomicity.
