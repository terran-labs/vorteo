### Maintenance

- Three tests for the conversation cards follow the current tiles, headers and folded finished threads.

## Maintenance review

Scope: the scrolling agent cards browser tests. A narrow tile shows its name where it fits and its count otherwise, so the test expects one of them and checks the hint of every card that hides its name. A name that is cut off does not count as shown. A narrow header keeps its time after its name gives way, finished threads open from their fold, and the queue lines up with the Threads card. The background work test taps at phone width before any mouse use, because a phone has none. The app fix that keeps a tapped explanation open while the chat scrolls came separately. No app code changed. README overview and onboarding are unchanged.
