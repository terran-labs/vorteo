### Fixes

- On a phone, an explanation you tap open stays open while the agent writes. It still closes when you scroll its row away.

## Maintenance review

Scope: when an open tooltip closes on scroll. It closed whenever anything around its trigger scrolled. On a phone the cards sit inside the chat, which scrolls with every piece of new text, so a tapped explanation closed within milliseconds although its row stayed in place. It now closes only when that scroll has moved the trigger more than 2 px from where the tooltip was placed. Web and desktop only; no wire or stored data change. The feature inventory and README overview are unaffected.
