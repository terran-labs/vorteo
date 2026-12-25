### Maintenance

- A graph run writes to an existing thread only when the thread that started the run may send messages. A stopped step's message is never delivered later, a thread somebody stopped is not reminded, and a message that cannot be delivered fails the step instead of leaving the run waiting.
- An existing thread names the step it finishes, so a late or repeated call never finishes the next one. A profile or thread that one step at a time may use stays with its step through a daemon restart, and a run paused at the last moment takes no turn and sends nothing. Graph runs stay off unless a Host turns them on.

## Maintenance review

An independent review of the graph engine's newer steps found six serious faults and one smaller one around existing threads and turns, fixed here with a test for each. The "Graph engine, first step" inventory entry names the messaging rule and the step id. `finish_step` gained an optional `step`, which only existing threads need. The agent manager gained a way to read the tool policy of a thread that is not loaded; it uses the same policy and settings as before. No saved format, wire message or setting changed, and nothing about the message queue changed. Not tried on an installed daemon. README is unchanged because the feature stays off unless a Host turns it on.
