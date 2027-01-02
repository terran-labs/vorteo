### Fixes

- Scrolling with the wheel or trackpad in the empty space on either side of a conversation now scrolls the conversation. Expanded cards and the message field keep their own scrolling.

## Maintenance review

Scope: web only. On wide panes the scroller is as wide as the text column, so its margins had nothing to scroll. `useMarginWheelScroll` in `packages/app/src/agent-stream/columns/margin-wheel.web.ts` listens on the whole stream region and passes vertical wheel input to the scroller. The composer and the cards column opt out. Layout is unchanged. Covered by a real wheel test in `agent-scroll-return.spec.ts`.
