### Features

- While graph runs are switched on for a Host, each run has a row in the sidebar under the thread that started it. Open it to see every step, who does it and how it stands, answer an open question, or stop the run. Graph runs stay off unless the Host's configuration sets them.

## Maintenance review

Scope: the app's side of graph runs: a row in the existing sidebar tree, a page that draws a run, and Stop. Hidden unless the Host advertises `graphRuns`. No wire message, stored tab layout or dependency changed; the device keeps a short list of failed runs already looked at. The graph engine inventory entry, guide and the route list are updated. README overview and onboarding are unchanged.
