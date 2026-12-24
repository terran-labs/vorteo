### Maintenance

- The Questions card's browser tests load again after the card began listing sub-thread questions. Test setup only; nothing in the app changes.

## Maintenance review

Scope: the `@/previews/use-previews` mocks in `forge-links.browser.test.tsx` and `open-questions-selection.browser.test.tsx`. The card renders sub-thread questions inside `ArtifactLinkProvider`, so their links resolve against the thread that asked, and that provider needs preview hooks the mocks left out. Both mocks now stub the four hooks it imports; loading the real module inside the mock hangs the browser runner. Tests only: no app, wire or stored-data change. README overview and onboarding are unchanged.
