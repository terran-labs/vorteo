### Fixes

- A graph step that is finished a second time with another outcome is now told that the first outcome stands and the new one was not recorded.

## Maintenance review

Only the reply of `finish_step` changed. The record already kept the first outcome. One case was added to the tool's test. The "Graph engine, first step" inventory entry names the reply. README is unchanged because the feature stays off unless a Host turns it on.
