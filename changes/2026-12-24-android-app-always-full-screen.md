### Features

- Installed on Android, Vorteo now always opens full screen. The clock strip and navigation area are hidden until you swipe from the edge of the screen. An app you already pinned changes when Chrome next refreshes it, or at once if you remove it and pin it again.

### Fixes

- On a wide screen with a camera cutout, the thread's tabs and buttons and the Settings page start below the camera. On an iPad, the Settings page starts lower too, in line with the sidebar.
- The icon generator no longer stops when a logo's pixels exceed the default output limit.

## Maintenance review

Replaces the optional "Full screen when installed" switch merged as 332feb946: the owner decided an installed app is always full screen. The switch, its search entry and its stored choice are gone, and the page picks the full-screen file for every Android browser. A touch-screen Linux computer also gets the full-screen file, which Chrome opens as a normal window. Other computers, iPhones and iPads keep the normal file. The wide thread layout and the wide Settings page now add the top safe area, which is zero on a computer. Checked in a desktop browser posing as Android with a simulated cutout, not on a real phone. README overview and onboarding are unchanged.
