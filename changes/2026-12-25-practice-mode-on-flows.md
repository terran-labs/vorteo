### Features

- A flow's page and its task board now have a Practice mode section. It lists the Factory projects of the Host, turns practice mode on or off for each, and asks first when that replaces another flow or starts the count again.
- For each project that practices with the flow, it shows how many issues matched in a row, which ways an issue can go were proven, and what Factory and the flow did differently.

## Maintenance review

Eighth step of practice mode: its screen. App files only. The section shows when the Host advertises `features.graphPractice`, reads `graph.practice.get.request`, sends `graph.practice.set.request` and asks again after `graph.practice.changed`, once for changes that come together. It says nothing of its own about a state, result or path it does not know: a project in an unknown state cannot be changed, an unknown result is named as such, and an unknown path keeps the Host's word. An app the Host refuses is shown the reason and nothing it had read before. All nine languages have the words. Tests cover turning practice mode on and off, both questions, the three refusals, a damaged report, unknown words, the count and changes that come together. README is unchanged because flows are not announced there yet.
