### Features

- The owner can let an agent read ahead in one thread's queue. During a long turn the agent sees short excerpts of waiting messages and can take one that bears on the work in hand, giving a reason the owner sees. Every other message keeps its place.
- It is off until turned on in the Queue card, and applies only to the account running at that time. Any message can be kept private, and messages with files, messages being edited and messages from other sources are never shown.

## Maintenance review

Queue items and snapshots gain optional review fields and two owner-only operations behind `features.messageQueueReview`; older clients and daemons are unaffected. Two thread tools, `review_queued_messages` and `accept_queued_message`, refuse unless review is on for the calling thread and account. Store tests cover 36 and 100 messages, the excerpt bound, privacy, edits since review, pause, a waiting switch, another account, an idle thread, refusals, uncertain delivery elsewhere in the queue and restart. The Queue card controls were typechecked and the existing card test passes, but they were not viewed in a browser. `admit.test.ts` "every agent tool is classified for the hold" already fails on main for three computer-use tools and is unchanged by this work. README overview is unchanged: the feature is off by default.
