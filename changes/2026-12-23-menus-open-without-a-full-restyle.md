### Improvements

- Right-click menus and other menus open and close faster when the sidebar is long.

## Maintenance review

`menu-item.tsx`: menu rows, fields, separators and the menu page took their phone and desktop sizes from Unistyles breakpoint values, which become `@media` rules on the web. Those rules came with each menu that opened and went when it closed, and Chromium then restyles every element on the page. The phone sizes are styles of their own now, chosen by the same width, `md` at 600. That width now has one home, `styles/breakpoints.ts`, which the Unistyles setup reads too. The sizes and where they change are the same as before. No test: the app tests replace Unistyles, so this shows only on the real page, where it was timed. README unaffected.
