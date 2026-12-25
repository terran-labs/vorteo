### Features

- A Host with browser push sends one reminder when a question has waited 30 minutes for the owner. The wait starts when the question reached the owner, so a question a supervisor reviewed first is counted from when it was passed up.
- The reminder alerts again on a device still showing the first notice, and replaces a first notice that was never delivered.
- `questionReminder.enabled` in the daemon configuration switches reminders off. They are on by default.
- When more than three reminders are due at once, such as after the Host was off or asleep, they arrive as one notice that says how many questions are waiting and names the first two threads.

### Known limitations

- Questions already waiting when this is installed, or when reminders are switched back on, are not reminded.
- A question whose default time has passed is not reminded: its thread may go on without the owner, so nothing is waiting.
- A reminder is lost, and not sent later, if the Host restarts or cannot reach the push service at the moment it is due. The mark is saved before the notice is sent so that a question is never reminded twice.
- Paused threads and paused Factory projects are reminded like any other, as they are for the first notice.
- A provider's own question prompts are not stored and are not reminded.
- There is no switch in Settings yet; the configuration key is ready for one.
- Tapping the combined notice opens the question that has waited longest, not a list: no notification target opens the list of questions yet.

## Maintenance review

Scope: one optional question field (`ownerRemindedAt`), one optional daemon configuration key (`questionReminder`) stored in its own file beside config.json, a one-minute check in the websocket server that runs only when browser push is loaded, and a storage claim that saves the mark before the notice is sent. Older clients ignore both additions; older daemons omit them and never read the file, so config.json stays readable by a daemon from before the change. Tests extend three existing files: the rule for when a reminder is due, one pass that waits while the thread is on screen and then reminds once even when sending fails, the claim across a storage reopen and on an archived thread, and the configuration key staying out of config.json. Not checked: delivery to a real browser or phone. The inventory gains "One reminder for a question that keeps waiting" and the compatibility guide a subsection under Browser push. README overview and onboarding are unchanged. Rollback: revert this commit; `question-reminder.json` and the stored field are then ignored. Delete `question-reminder.json` from the Host's home folder as part of the rollback: an older daemon drops `ownerRemindedAt` when it next saves a thread, and the file keeps its old start time, so reinstalling later without deleting it could remind a question a second time and remind questions asked during the rollback.

Second commit, after an independent read. Scope: the notes now say when a reminder is lost and that paused threads are reminded, the rollback note says to delete the settings file, a pass that is still running when the daemon closes stops before its next question, a question whose default time has passed is no longer due (the coordinator's provisional decision, reported to the owner), and the configuration test asserts that the first start and switching on save the start time. Not changed: a pass still sends its reminders one after another when the push service is unreachable; stopping the pass there is follow-up work.

Third commit, kept separate so it can be read and dropped alone. Scope: a pass with more than three reminders due marks them all and sends one notice per device ("N questions are waiting", the first two thread names and how many more), with the fixed tag `question:reminders` and the longest-waiting question as the tap target. No wire field and no setting is added. This is the coordinator's provisional decision, reported to the owner. One test case covers the grouped pass; a pass whose claims fall back to three or fewer sends them one by one and has no test of its own. Rollback: revert this commit alone.
