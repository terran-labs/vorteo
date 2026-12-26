### Maintenance

- The browser test for clicking the file editor beside a chat opens the file beside the chat again.

## Maintenance review

Scope: browser test only. The test that clicks the file editor beside a chat now opens the file from its link in the chat, with "Clicking a file in a thread" set to open beside it. The Files test repair earlier today moved it to file search, which always opens in the focused pane, so there was no second pane and the test failed before reaching the click. Clicking the editor does focus its pane. No product change. README overview and onboarding are unaffected.
