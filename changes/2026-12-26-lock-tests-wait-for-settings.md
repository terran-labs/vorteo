### Maintenance

- Four installation tests end owner access at the moment a save is sent, so a slow computer no longer makes them fail.
- The update review test checks the message that stays in the Restart Host window, not the short notice.

## Maintenance review

Tests only. The app checks every few seconds whether settings are still unlocked and hides its controls once they are not. A test that locked settings first could therefore lose the control it was about to press, or the message it was about to read. The page's background reads now wait until the refused save has been checked. The real server still refuses each save. The plugin test also checks that its draft is still there after unlocking. The same test now allows its last settings delivery a minute, like its other two. The update review test looked for a notice that leaves after about three seconds. It now requires the lasting message in the window, in a region screen readers announce. The app is unchanged. README overview and onboarding are unchanged.
