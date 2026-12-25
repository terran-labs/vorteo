### Maintenance

- Practice mode still knows after a restart that it missed some of an issue's work, so that issue is never counted as a match.

## Maintenance review

The last gap from the independent review of practice mode. What was missed of an issue was only kept in memory, so after a restart the issue could still count as a match, also when nothing was overloaded and only one reading had failed. A sighting that is dropped now takes its place in the queue like any other, and in its turn the open run of its issue is written down as not compared. A failure does the same at once, and needs nothing but the log. The numbers that the commit before gave to everything seen are gone, since the order of the queue says the same. When the log cannot be written, the next turn tries once more. Tests reopen the log after a drop, after a failure and after neither, and each new line was seen to fail one of them when taken out. Sightings still waiting when the daemon stops remain unknown afterwards, which the graph engine guide now says. The inventory was reviewed and no entry changes, since practice mode does what its entry says. No stored format, wire message or setting changes. README is unchanged because no screen shows practice mode.
