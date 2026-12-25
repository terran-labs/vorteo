### Maintenance

- While graph runs are switched on for a Host, your own app can list its saved graphs, read any version, check a draft and save it as the next version. A draft is refused when somebody saved a newer version after it was started. Each problem names the item it is about.
- The app can also ask how the runs of a graph have gone, and hears when a graph gets a new version. Nothing in the app uses this yet.

## Maintenance review

Scope: five new requests and one event for saved graphs, and the `savedGraphs` capability that gates them. The saved-graph format moved from the server to the protocol package with its content unchanged; the server's old path passes it on. No stored format changed, and older apps and daemons behave as before. The graph engine inventory entry, guide and compatibility notes are updated. README overview and onboarding are unchanged.
