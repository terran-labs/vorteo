### Fixes

- Pressing the mouse on a message while the window or the chat changes size no longer stops the chat from following new output.

## Maintenance review

Scope: how the web chat tells a reader's scroll from a change of layout. Since text selection crosses messages, any press on a message counted as scrolling up, so a resize at that moment stopped the chat from following. A press now counts only once the drag has selected text, because browsers scroll near the chat's edges during such a drag. A chat still holds still while its text is selected, and follows again once the selection is cleared. The browser test for this pressed wherever the middle of the chat happened to be and could select text on the way out, so it now presses inside one line and drops that selection. It also waits for the chat to draw the taller window, which a slow machine could skip. Web and desktop only; no wire or stored data change. The feature inventory and README overview are unaffected.
