### Maintenance

- Six browser tests no longer depend on timing or on the computer that runs them. The startup screen test holds back the app's scripts on the development server too, the phone menu test taps outside the menu's real box, and the review recipients test waits for the linked thread before it opens the diff. The add project and model search tests wait for their lists, and each test for clearing finished sub-agents uses its own workspace.

## Maintenance review

Tests only; every existing check still runs and the app is unchanged. README overview and onboarding are unchanged.
