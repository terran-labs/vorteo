### Fixes

- In the web app, the full-screen message editor starts below the camera or status strip instead of under it.

## Maintenance review

The editor removes the page header, which was the part that made room at the top. A spacer of the same top safe area now takes its place on the web, in a thread and on the New workspace page. It is zero in an ordinary browser window, and the native apps are unchanged. An installed iPhone or iPad web app gets the same room where the status strip covers the page. An independent reader found it ready. Checked in a desktop browser posing as an installed Android app with a simulated camera; not on a real phone. README overview and onboarding are unchanged.
