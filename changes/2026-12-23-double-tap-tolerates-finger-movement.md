### Fixes

- Double tap on an enlarged picture works when the finger moves a little during a tap: up to 8 pixels on touch. The mouse keeps its limit of 3 pixels.

## Maintenance review

`ZoomableViewport` on the web counted any movement above 3 pixels as a drag, which cancels the tap. The limit now depends on the pointer, as in the earlier version. Pinch, pan, swipe and the time and distance between the two taps are unchanged.

Tests: `tap.browser.test.tsx` taps twice with a moving finger, with too much movement, and with a mouse. The image paragraph of the inventory names the limit. README unaffected.
