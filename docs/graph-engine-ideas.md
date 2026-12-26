# Graph engine ideas

Good ideas that are not in the first release of the [graph engine](graph-engine.md). Add to this list whenever you set something aside while building. Remove an idea when it ships or is rejected, and say which in the commit.

Each idea says why it waits and what should bring it back.

## Set aside by the owner

1. **Start a run from an outside event.** A GitHub event or a webhook starts a run directly, with no Factory watching for it. _Why later:_ out of scope for the first release. _Revisit when:_ something other than Factory needs to react to events.
2. **A command step that runs on a Node.** A check or build with no thread runs on a Node. The Node transport already takes an idempotency key, which a step's ticket fits. _Why later:_ agent steps already reach Nodes through their profile, so most of this would duplicate delegation. _Revisit when:_ Factory's heavy checks should leave the Host. A Node runs commands as an ordinary user, not in a container, which needs a look first.

## From comparing with Lean Factory

3. **Any enrolled Host owns whole issues.** Whichever Host claims an issue finishes it, merge included. The claim carries signed proof of review and acceptance so the releasing Host can check it. _Why later:_ one Home Host per repository was chosen for now, with locking built so this stays possible. _Revisit when:_ a second person's Host must keep delivering while the first is offline, or one Host cannot keep up with triage.
4. **Claims for scheduled jobs and pull requests.** Two Hosts never both run the same report. _Why later:_ named job claims exist, but nothing outside the engine asks for one. _Revisit when:_ the first graph that is not an issue runs on a repository with more than one Host.
5. **Retire Factory's own account choosers.** Factory has two account choosers beside the daemon's. One chooser that accepts "avoid these accounts" would replace all three. _Why later:_ the engine uses the daemon's chooser from the start. Removing Factory's happens when Factory moves onto graphs.

## From reviewing the specification

6. **A goal that lands whole.** Pieces of a goal merge into a branch for that goal, and the goal merges once at the end. Today each piece merges to the main branch by itself, so a dropped piece leaves half a feature there. _Why later:_ needs a merge target on the run, which no first-release graph requires.
7. **A vote counted by Vorteo.** Two of three reviewers approve, and Vorteo counts, not an agent. _Why later:_ an agent step can tally for now.
8. **A fresh thread for each try.** A setting on a step so that each try starts clean. Reusing one thread can fill its context over many tries. _Why later:_ reuse is the right default for a builder. The need shows up only on long nested Repeats.
9. **Named values for ordinary workers.** Any delegated worker, not only a step's thread, hands back named values that its starter can rely on. _Why later:_ it changes delegation, and the first release leaves delegation alone.
10. **Priority between runs.** Runs share the working-thread limit and the heavy slot first come, first served. Factory work, your own runs and scheduled runs could be ranked. _Why later:_ no evidence yet that runs will compete.
11. **Saved graphs kept in the repository.** A Factory graph lives beside the Factory policy file and changes by reviewed pull request, not only in the app. _Why later:_ where saved graphs are stored is not yet decided.
12. **Approving an agent-built graph without you.** A one-off graph that only arranges saved graphs and holds no commands could run without approval, so goals can start overnight. _Why later:_ agents building graphs is not in the build order yet.

## From the first decisions

13. **A saved snapshot beside each run's list of moves.** Keep the current state of a run in a small file, so opening a long run does not mean reading every move. _Why later:_ reading the list is fast enough for short runs, and a snapshot is a second copy that can disagree with the list. _Revisit when:_ a run passes a few thousand moves, or the daemon is slow to start with many live runs.
14. **How long finished run records are kept.** A rule for moving or deleting old run directories after a set time. _Why later:_ records are small and nothing reads old ones yet. _Revisit when:_ the runs directory grows past what a backup handles comfortably.
15. **A test-change review for work outside Factory.** An independent reviewer checks changes to existing tests in Factory work. The same step could guard any graph that merges. _Why later:_ the first use is Factory, where the reviewer and its evidence already exist. _Revisit when:_ a graph outside Factory merges code.
16. **Delivery with no agent unless something fails.** Vorteo's own delivery runs mechanically, and Builds wakes only when a step fails. _Why later:_ integration and batching need judgment on ordinary days too. _Revisit when:_ the delivery graph has run for a few weeks and Builds' judgment steps mostly pass unchanged.
17. **Sharing issues fairly between Hosts.** When several Hosts triage, each reaches for different issues first, so they do not race for the same one. _Why later:_ with one Home Host nothing is contested. The claim already picks a single winner, so this is about fairness and wasted effort, not safety. _Revisit when:_ a second Host starts triaging.
18. **Planned files written on the claim.** Each claim carries the files its work plans to change, so every Host can see an overlap before starting. _Why later:_ the overlap check reads only this Host's own records, which is correct while one Host owns every issue. _Revisit when:_ a second Host can own issues on the same repository.
19. **One-at-a-time jobs contested between Hosts.** Merge, release and intake are asked for by name through the claim, so whichever Host holds one does it and the others wait. _Why later:_ the Home Host always wins today. _Revisit when:_ idea 3 is taken up.

## From building the foundations

20. **A lock on the runs directory.** The record store orders appends inside one daemon. A lock file would refuse a second daemon opened on the same home. _Why later:_ one daemon per home is already the rule everywhere else. _Revisit when:_ any tool other than the daemon writes a run's record.
21. **Shorter step directories for deep graphs.** A step's directory is named after its place, which grows with nesting. _Why later:_ the save checks cap nesting depth, so names stay short. _Revisit when:_ that cap is raised.
22. **A checksum on each move.** A line that parses but was altered on disk is accepted today. A checksum chained from the previous line would catch it. _Why later:_ the record sits in the daemon's own home, behind the same trust as every other state file. _Revisit when:_ records are copied between machines.
23. **One list gathered from every entry of a For each.** Each entry gives a value under the same name, and the step below receives all of them as one list. Today the last entry to give the name wins. _Why later:_ no first-release graph gathers results this way, and the step below can read every result from the record. _Revisit when:_ a graph needs to fan out and then join on what each entry found.
24. **Show a step that is waiting for room.** A step that waits for a worker place or a free account says so in the run's view, with how long it has waited, and can time out. _Why later:_ the first drills use one account with room. _Revisit when:_ the run row is built, or a reviewer step needs a second account.
25. **Refuse a profile that cannot finish.** A profile with Vorteo's tools turned off can never call `finish_step`, so its step fails after two reminders. Checking the profile when the run starts would say so at once. _Why later:_ the failure is visible and safe. _Revisit when:_ graphs are started by people who did not write them.
26. **Pause a run that cannot reach its owner.** When the starting thread is archived, the run keeps the open question in its record, says why it waits, and asks again when the thread is restored. _Why later:_ run rows move questions off the starting thread, which removes the cause. _Revisit when:_ run rows slip.
27. **A spawner that cannot lose a process.** A daemon crash between starting a check and writing down its process id leaves a process nothing can name. A child that waits for an acknowledgement before it begins would close that. _Why later:_ the window is a few milliseconds and a check changes nothing outside the worktree. _Revisit when:_ commands that change things outside the worktree are built.

## From building more kinds of steps

37. **A wait for something an earlier step made.** A wait's target is fixed text, so a saved graph cannot wait for the pull request its own step opened. The target could name a value given by an earlier step, checked at save like any other value. _Why later:_ it adds to the format, and a graph saved for one pull request can name its number. _Revisit when:_ a graph that opens a pull request must wait for its merge without Vorteo's own merge step.
38. **One look at GitHub for many waits.** Each wait asks GitHub by itself once a minute. The checklist's monitor already shares its looks and slows down near GitHub's limit, but it cannot tell a pass from a failure. _Why later:_ a few waits cost little of the limit. _Revisit when:_ dozens of runs wait at once.

39. **Ask before giving up on a borrowed thread.** When its time runs out, you could choose "Wait longer" or "Release anyway". _Why later:_ the step ends as "timed out", nothing is interrupted, and the next brief still waits for the present turn to end. _Revisit when:_ a borrowed thread is timed out while it was doing the right thing.
40. **Name a borrowed thread by its role.** A graph names a thread by its id, so it must be saved again when that thread is replaced. _Why later:_ titles are not unique and anybody can change them. _Revisit when:_ a thread that graphs name, such as the one that installs, is replaced.

## From building the locks

28. **Keep a claim that ran out when nobody took it.** After a long sleep, a Host renews its own expired claim if it is unchanged. The swap still picks one winner, so no two holders could both have it. _Why later:_ Lean's claim is stricter, and the shared lock was not to change its behavior. _Revisit when:_ runs end because the Host slept for more than two hours.
29. **Remember how long a claim has been unchanged across a restart.** The two-hour wait before a takeover is kept in memory, so a restart starts it again. _Why later:_ it only makes a takeover slower, never unsafe. _Revisit when:_ a Host that restarts often is the one meant to take over.
30. **A merge through GitHub that a lost claim stops.** GitHub's merge call cannot check a claim ref. A merge made as a Git push, together with the merge claim, could. _Why later:_ Lean's merge gate merges through GitHub, and the Home Host is alone. _Revisit when:_ two Hosts may merge to one repository.
31. **Remove the refs of finished job claims.** A released job claim stays as one small ref per name. _Why later:_ there are only a few names, and each is reused. _Revisit when:_ names are made from data, such as one per pull request.
32. **Give Lean's issue claims the elapsed-time rule.** Job claims are taken over after they were seen unchanged for as long as they last, by a clock nobody can set. Issue claims still go by their date and the time of day. So one dated years ahead blocks its issue until it is released or deleted, and a Host whose clock jumps forward can take a live one early. _Why later:_ it changes how live Factory claims behave, and Hosts of different versions would follow different rules for a while. _Revisit when:_ a second Host may take over issues, or an issue is found blocked this way.
33. **Tie a stop to one turn, not to the thread.** A stop today reaches whatever the step's thread is doing. _Why later:_ a step's thread is made for the step and does nothing else, and a borrowed thread is never stopped. _Revisit when:_ people give other work to the threads of a run.
34. **Judge command authority by the running session.** The check reads the account's settings as they are now. A session started under narrower settings keeps them. _Why later:_ it can only be wrong toward allowing a thread whose settings the owner has since widened. _Revisit when:_ runs are started by threads the owner did not just create.
35. **Look at a run's directory again before each step.** The run keeps the path the disk gave at the start. A part of that path replaced later is not noticed. _Why later:_ only the daemon's own user can replace it. _Revisit when:_ runs work in directories other users can write.

## From building Pause and Resume

Added 2026-12-24.

36. **Enforce a run's spending limit.** At the limit a run pauses itself and asks you to raise the limit or stop. Pause and Resume are ready for it. The count is not, and three pieces are missing:
    - **Claude's running total.** The Claude adapter reads only the context window size from `modelUsage`, the running total the SDK recommends for accounting. It covers helpers inside the thread. It starts again from zero when a session is cleared. After a resume it may do either: the SDK's notes say it starts fresh, and the program the SDK ships saves the total with the session and can restore it. Counting every resume as a new start could count the same tokens twice, so compare each reading with the one before.
    - **One saved total per thread.** The daemon keeps only the last reading. The total must go on counting when a session is resumed, cleared or replaced, and be saved at the end of each turn.
    - **An open choice: does re-read cached input count?** It can be most of a long thread's tokens. Codex includes it in its input count and Claude reports it apart, so without one rule the same limit means different things on each.

    _Why later:_ the work is in the agent manager and the Claude adapter, and the dashboard would use it too, so it gets its own task. _Revisit when:_ that total exists, or a run spends more than its owner expected.
