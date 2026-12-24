### Fixes

- State marks inside the frame around the open Space match the frame's fill, and pointing at a thread there shows.

## Maintenance review

Scope: the frame around the open Space in the folder sidebar, docked look only. Each row's piece of the frame is a word, so a list update redraws only pieces that change. Thread rows take the frame's shades through two CSS variables that only the frame sets; outside a frame, and in every other list, their shades are unchanged. README overview and onboarding are unchanged.
