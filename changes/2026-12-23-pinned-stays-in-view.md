### Fixes

- Pressing a pinned thread no longer scrolls Pinned out of view.
- The grip under a sidebar section follows a finger in Chrome on a touch screen. Before, the row beside it took the press and scrolled the list.

## Maintenance review

Both fixes apply to every theme. On the web, where Pinned scrolls with the list, the thread's folder still opens; the list scrolls to its row only when its pin is not in view. The native apps' list still scrolls to the row. Chrome moves a finger's press to the nearest element that answers a click, and the shared card grip had no click handler, so the neighbouring row's scrolling cancelled the drag; the grip now has an empty one on the web. Mouse and native drags are unchanged. Browser tests press a pin whose row is out of view and drag the grip with a real touch. README overview and onboarding are unchanged.
