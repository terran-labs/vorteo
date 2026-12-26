# Graph engine

The graph engine runs a saved graph of steps: agents, commands, questions for you and other graphs, arranged with Choose, Repeat, Together and For each. It is the planned base for the third Factory and for Vorteo's own delivery.

**Status: built, and off unless a Host turns it on.** The daemon opens the engine only when the Host's configuration sets `daemon.graphRuns` to `true`. With it off nothing here runs and no tool is offered. On 24 December 2026 all five [drills](#drills) passed on an installed daemon on the Lab Host, with real threads and a real check command. Planned work is listed under [Build order](#build-order).

Ideas set aside for later live in [graph engine ideas](graph-engine-ideas.md). Add to that list whenever you defer something while building.

## What exists

All of it is under `packages/server/src/server/runs/`.

| Part                       | File                                                         | What it does                                                                                         |
| -------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| Saved-graph format         | `graph/schema.ts`                                            | The versioned format of a saved graph: steps, ends and the four shapes                               |
| Save checks                | `graph/checks.ts`                                            | Refuses a graph that breaks a rule, before it can be saved or run                                    |
| Saved-graph store          | `graph/store.ts`                                             | `$PASEO_HOME/graphs/<graphId>/v<N>.json`. Checks a graph, then saves it as the next version          |
| Record format              | `record/moves.ts`                                            | The start of a run and every kind of move a run can make                                             |
| Record store               | `record/store.ts`                                            | One directory per run under `$PASEO_HOME/runs/`, with an append-only list of moves                   |
| Engine core                | `engine/decide.ts`                                           | Reads a graph and a record, and returns what to do next. No input or output of its own               |
| Run driver                 | `engine/driver.ts`                                           | Writes each move, then makes it through ports for threads, commands and questions.                   |
| Port router                | `ports/router.ts`                                            | Sends each step to the port for its doer, and names the steps of a graph nothing can do yet          |
| Thread labels              | `daemon/labels.ts`                                           | The two labels that tie a thread to one start of one step                                            |
| Run service                | `service.ts`                                                 | Puts the stores, the driver and the ports together for the daemon and the agent tools                |
| Command checks             | `ports/command-check.ts`                                     | Runs a check command, keeps its output, and runs it again after a daemon restart                     |
| Waits                      | `ports/signal-wait.ts`, `daemon/signal-host.ts`              | Waits for a time or something on GitHub, across a daemon restart                                     |
| Agent steps                | `ports/agent-step.ts`                                        | Starts a thread for a step through delegation, sends its brief, reminds it, and times it out         |
| Steps by a thread you have | `ports/borrowed-thread.ts`, `daemon/borrowed-thread-host.ts` | Puts a step's brief in the queue of an existing thread, reminds it, and takes the brief back on Stop |
| Your steps and questions   | `ports/owner-questions.ts`                                   | Asks you through the thread that started the run, and turns your answer into a move                  |
| Daemon adapters            | `daemon/thread-host.ts`, `daemon/question-host.ts`           | The two ports' view of the daemon's threads and questions                                            |
| Pausable timers            | `ports/run-clock.ts`                                         | Timers for a step that stand still while its run is paused                                           |
| Agent tools                | `daemon/tools.ts`                                            | `save_graph`, `start_graph_run`, `get_graph_run`, `control_graph_run` and `finish_step`              |
| Locks                      | `locks/`                                                     | The claim on a work item, shared with Lean Factory. No run uses it yet: see [Locks](#locks)          |
| Run view                   | `view/run-view.ts`                                           | Works out what an app shows of a run from its graph and record                                       |
| Run changes                | `view/run-feed.ts`                                           | Tells apps that a run changed, once for the moves of one moment                                      |
| Opening                    | `daemon/open.ts`                                             | Builds all of the above for the daemon, or nothing when the setting is off                           |

## How a run works

A run never stores where it stands. `decide(graph, moves)` walks the graph against the record and works the position out again each time. This is what makes a restart safe: after a restart the daemon reads the record, calls `decide`, and gets the same answer as before.

- **The record comes first.** The driver writes a move, waits until it is on disk, and only then acts on it. A crash between the two leaves a move with no effect, which the driver can see and repair. The other order would leave an effect with no move.
- **A ticket names one start of one step.** It holds the place in the graph, the try of the nearest Repeat and a count of every start at that place. A finish is accepted only for the ticket that is open. A late finish from an earlier try is refused, and a repeated finish gets the first answer back.
- **A place is a path of item positions**, joined with dots. Paths of a Choose, sides of a Together and entries of a For each add `p:`, `s:` and `e:` segments. Places never contain names, so renaming a step in a new graph version does not move it.
- **A stop that was made is written down.** After a restart only a stop still owed is made. A thread stopped long ago may be doing other work by then, and must not be stopped again.
- **Stop wins after a restart.** When Stop was pressed before the daemon went down, nothing is started, looked at or asked again; what is open is closed.
- **Starting a Repeat again makes its earlier moves stale.** Moves inside the Repeat from before the `again` move no longer count. Nothing is deleted.
- **A run uses the graph version it started with.** `run.json` records the graph id and version. A saved version is written once and never changed.

- **Named values travel with the walk, not with the run.** A step sees the values given by the steps the walk passed on the way to it. A side never sees a value its neighbour gave, and a new try of a Repeat never sees a value from the try before. A For each over a list nobody gave runs no entry, and the record says so.
- **An answer the question did not offer changes nothing.** The run goes on waiting. The driver refuses such an answer before it reaches the record.

`decide` returns actions: start a step, stop a step, ask you, or write a move. It never starts a thread or runs a command.

## The driver and its ports

`createRunDriver` carries out what `decide` returns. It writes each move, waits for it to reach the disk, then calls a port: start a step, stop a step, ask you, look at a step after a restart, or close what an ended run left open.

- **Every port must be safe to call twice with the same ticket.** After a restart, `recover` makes again every effect whose move is in the record. A start that was written but never made is started again under the same ticket. The port looks for a thread, question or inner run that carries the ticket before it makes a new one.
- **A step that cannot start is trouble.** The driver writes "failed" for it, so the graph or you decide what happens next.
- **A command that changes something outside the worktree is never cut off half way.** The stop port receives the step, lets such a command end and drops its result.
- **One reader-then-writer per run at a time.** Two finishes that arrive together cannot both decide from the same record.
- **One start and one stop per ticket at a time.** A start is set down in the same turn that finds it is owed, and two recoveries that overlap share it. A finish for the ticket waits until that start has written what the step is tied to.
- **No step begins after its stop.** Once Stop is in the record no start is made, though the tickets stay open until each is closed. The last look at the record and the call to the start port happen in one turn. A stop written afterwards asks the port to give the start up, waits for it, and stops again with the link when the start got through, also when it got through while the first stop was being made. Only then is the stop written down. The run's end may be written before that.
- **A start port must not wait for `finish` on its own ticket.** That finish waits for the start, so each would wait for the other.
- **A call returns once its own move is on disk.** Starting, finishing, answering and stopping do not wait for what follows. The thread that finishes a step still holds its place under the worker limit until its call returns, so waiting inside the call for the next step to start could wait for ever. `settled` waits for what follows, and a failure there goes to `onError`.

## The run service

`createRunService` is the one thing the daemon and the agent tools talk to. It opens both stores, builds the driver, and hands the ports a way to report back.

- **The same thread and key always name the same run.** A start call that is repeated starts nothing new.
- **A graph with a step nothing can do yet is refused at the start**, not at that step. Today that is a step done by another graph, a built-in action, and a [change command](#change-commands).
- **A run gets no more than the thread that starts it already has.** A graph with a command step starts only for a thread whose current mode already runs any command without asking, with no tools taken away on the thread, its account, or the provider that account is made from. The run's directory must be inside that thread's own, after links are followed, and the run keeps the path the disk gave. The path is not looked at again before each step. The fuller answer, where you approve a graph's commands yourself, waits for the graph editor.
- **A run names the graph version it runs.** Saved graphs are shared by every thread on the Host, so "the latest" could be one another thread saved a moment ago.
- **These checks trust the thread id a tool call declares**, as every Vorteo agent tool does today. An agent that lied about its id could act as another thread here as elsewhere.
- **A thread finishes only its own step.** The run and ticket come from the thread's labels, which only the daemon sets, and the record must agree once it knows the thread. An existing thread has no such labels, so it gives [the step id from its brief](#a-step-done-by-an-existing-thread), and the record must say that this thread was asked to do that step.
- **Among threads, only the one that started a run can pause, resume or stop it.** That thread, and the threads doing its steps, can look at it. Internal daemon services can also start threadless runs through `startServiceRun` (not offered to agent tools) with explicit command authority; only that owning service or the owner in the app can pause, resume or stop such a run. A threadless run routes owner questions to an optional configured thread, or stops cleanly if no question thread exists. The record keeps who pressed Stop, Pause or Resume.
- **What could not be made is made again**, after five seconds, then at longer waits, five times in a row. Once it is made, the next failure starts from five seconds again. A stop that failed after a step ran out of time is made again the same way. A question that could not be asked would otherwise leave a run waiting for an answer nobody was asked for.
- **After a daemon start, `recover` carries on every run that has not ended.** A run that ended within the last day is closed again, in case the daemon stopped before it finished closing. Damaged runs are reported, not passed over.
- **Before a shutdown, `close` stops the ports watching.** A thread that closes because the daemon is stopping is not a failed step.

## Pause and Resume

A paused run stays where it is until Resume. `control_graph_run` pauses, resumes and stops a run, and `get_graph_run` says that a run is paused.

- **Nothing new begins and nothing follows.** While a run is paused `decide` returns no action: no step starts, no new try begins, no new question is asked and the run does not end.
- **Steps at work are left to finish.** Their results are written down. What follows from them waits for Resume.
- **Open questions stay open.** An answer given while paused is written down and acted on at Resume.
- **Stop works on a paused run.** The run keeps its lock while paused and keeps renewing it.
- **A start that was written and not yet made waits too.** Resume makes it under the same ticket.
- **An agent step's time stands still.** While paused its time limit does not run, the wait for room does not run out, no try for room is made and no reminder is sent. Each carries on at Resume with the time it had left. A thread that ends its turn without finishing therefore rests until Resume. A reminder on its way when Pause comes is held back and given after Resume, unless the daemon has already handed it to the thread.
- **A check keeps its own time limit**, because a pause does not hold back a command that is running. A check cut off by a daemon restart runs again at once, also while the run is paused: it is a step at work.
- **A step whose thread was just being made when Pause came still gets its brief.**
- **A step by an existing thread goes on when its brief is in that thread's queue.** The brief stays there, and the thread may take it. Its time limit and reminders stand still, as for an agent step. A brief or a reminder not yet in the queue is held back until Resume, up to the moment the queue writes it down.
- **A wait goes on looking**, because it only watches. Time spent paused does not count toward its time limit, also across a daemon restart. A wait for a number of minutes, or until a moment, goes by real time and passes when that comes.
- **A paused run is passed over for a turn.** A step that waits to be the only one with a profile or a thread lets others go before it, and has its place back at Resume. A step that already has the turn keeps it.
- **The record says who did it.** The moves are `paused` and `resumed`, each with `by`: `{ "kind": "thread", "agentId": "…" }` for the thread that started the run, `{ "kind": "service", "service": "…" }` for the daemon service that started a threadless run, or `{ "kind": "owner" }` for the owner in the app. The last of the two moves says whether the run is paused. No screen offers the buttons yet; `pauseRun` and `resumeRun` on the run service take any of the three.
- **Pausing a paused run, or resuming one that is not paused, changes nothing** and the reply says so. A run that has ended or is being stopped refuses both.

## What an app can see

A run is shown from its graph and its record, worked out each time with the walk `decide` uses. Nothing is stored for it, and nothing is decided from it.

- **Only your own app may ask.** That is a browser or mobile app signed in with the Host's password, on any network and through the relay. Everything else is refused, and is not told that the Host has graph runs: the command-line tool, a connection on the Host's local credential (which the desktop app uses for a daemon it manages), a service, a plugin, a connection passed on by another Host, and every connection to a daemon without a password. Threads use their own `get_graph_run`.
- **Settling a run's question takes the same connection as Stop**, because an answer can stop the run and the record says you decided. This covers answering and deleting it. Other questions are answered as before.
- **`graph.run.list.request`** returns the newest runs first, 100 unless asked for another number and never more than 200. Runs cannot be archived yet, so every run counts. A damaged run is listed as damaged, with what is wrong.
- **`graph.run.get.request`** returns one run with its items in the order they are drawn. Each item names the group that holds it, so the shapes come through as a tree: the path a Choose took, which try a Repeat is on, the sides of a Together and the entries of a For each.
- **`graph.run.changed`** carries the new summary of a run to apps that asked for the event. An app with a run open asks for that run again.
- **`graph.run.stop.request`** is your act. A connection that is not your own app is refused with `owner_only` before anything about the run is said. It calls the same service as the thread's Stop.
- **Waiting for room and the open question's id come from the ports**, because the record holds neither. After a restart a step says "at work" until its port has looked again.
- **What a step said is cut to its last 4,000 characters.**
- **Only the spending limit is known.** Nothing adds up what a run used, so no use is shown.

### Saved graphs

An app lists, checks and saves graphs with requests of their own. They need `features.savedGraphs`, which the daemon advertises whenever it advertises `features.graphRuns`. Every one of them is answered only for a connection that may see graph runs: your own app, signed in with the Host's password. Any other gets the code `owner_only`, is not told of the capability and does not hear the event.

- **`graph.list.request`** returns the newest version of every graph, with its name and when it was saved. "When saved" is the time of its file. A graph that cannot be read is listed as damaged and does not spoil the list. Its version is 0 when not even its versions can be read, for example because a link stands in place of its directory.
- **`graph.get.request`** returns one version, or the newest, and the numbers of all versions.
- **`graph.check.request`** checks a draft as a save would and saves nothing.
- **`graph.save.request`** saves a draft as the next version when every check passes. It names the version the draft was started from, and is refused with `newer_version` when a later one exists, so nobody's change is lost. A version this Host never had is refused with `refused`. The agent tool `save_graph` has no such guard.
- **`graph.get_statistics.request`** counts how the runs of a graph have gone, in every version, from their records each time.
- **`graph.changed`** tells apps that asked for the event about every new version, whoever saved it.

A graph and a draft travel as plain JSON. The format is `graphSchema` in `packages/protocol/src/saved-graph.ts`, and the app and the daemon both read graphs with it. A typed draft would be refused by the app's own validator before the daemon could say what is wrong.

**A graph has a largest size**: 200,000 characters of JSON and 64 levels of nesting, where a Repeat is two levels and a Choose four. The format, the save checks and a run all follow the items down, and a deeper graph would overflow them. A larger draft is refused with one `format` problem about the graph itself, and a larger file counts as damaged. `whyGraphTooLarge` beside the format decides it, and an app can ask it before it sends a draft.

**A save is all or nothing.** Saves run one at a time across all graphs, because the checks read the graphs a draft calls. A version is written in full under another name and then given its own, so a full disk or a crash leaves no version behind and the save can be made again.

**A graph called from many steps is checked once** for each chain of graphs that leads to it. Its problems are told at the first of those steps.

**Problems have one shape**: the `rule` that failed, a `reason`, and the `place`. The place is written as in a run's record, `1.p:0.2` for item 2 of path 0 of item 1, and is null for the graph itself. A draft has no entries, so an item in a For each is `3.0` and not `3.e:0.0`. A problem with the format has the rule `format` and names the `field`. Those come alone, because the save checks need a graph that can be read. A problem inside a graph that a step calls is placed at that step, with the other graph named in `inGraph`.

**What the statistics cannot say**, because the record does not hold it:

- How long a step really worked. Its time runs from when it began until it finished, by the clock, so a pause and a daemon that was down both count. The wait for room before it began does not.
- Which questions a step's thread asked by itself. Only your own steps and questions about trouble are counted.
- What a run spent.
- Which of two steps with the same name is which. They are counted together.
- To which graph a run belongs when its `run.json` is damaged. It is left out of every count.
- Anything about a run with a time that cannot be read. It is counted as damaged.

### In the app

A run is a row in the sidebar's one tree, under the thread that started it, and the threads doing its steps are rows under the run. `packages/app/src/folders-view/state/folder-view-runs.ts` places them; nesting, folds, counts and the most urgent state are the tree's own. The row's menu holds Stop and nothing else.

- **Opening the row shows the run on a page of its own**, `/h/[serverId]/run/[runId]`, and not in a workspace tab. A run belongs to no single workspace, and an older app refuses a saved tab layout that holds a kind of tab it does not know.
- **The page draws the steps from top to bottom**, with the four shapes as nested groups. A thread's step opens that thread, your step opens its question, and a check command shows the output it kept.
- **A run that failed or is damaged shows "Failed" in the sidebar until you open it** on that device. Runs cannot be archived, so it would otherwise mark its folder for good.
- **A run whose starting thread is not in the sidebar stands on its own** while it is going or damaged, and leaves the sidebar once it has ended.
- **A run that is going, or that went wrong and was not looked at, is never folded away.** It does not go behind the "Done" line or the line that shows more of a group, and it does not count towards that group's limit. The choices above a long list still narrow it, as they do for threads. A run that ended well or was stopped folds behind "Done" like a thread.
- **A run and the thread doing its step count as one** in the numbers on the starting thread. A question a step's thread asks counts there too.
- **Archive on the "Done" line leaves runs and the threads under them alone.** The "Done" line under a run has no Archive. Archiving the starting thread still covers those threads.

The app's part is `packages/app/src/graph-runs/`.

### Where it lives

The session part is `packages/server/src/server/session/graph-runs/graph-run-session.ts`, and the messages are in `packages/protocol/src/graph-runs.ts`. Everything is gated on `features.graphRuns`, which the daemon advertises only while the setting is on.

## The record on disk

```
$PASEO_HOME/runs/<runId>/run.json      written once when the run starts
$PASEO_HOME/runs/<runId>/moves.jsonl   one line per move, flushed before the move takes effect
$PASEO_HOME/runs/<runId>/steps/<place>/<attempt>/   files a step leaves behind
```

- Moves are numbered from 1 with no gaps. A gap, a bad line in the middle or an unknown format is reported as damage and stops that run only.
- A last line with no end was cut short by a crash and is dropped on the next append. The move it held was never acknowledged, so nothing acted on it. A last line that has its end and still cannot be read is damage: that move may have been acted on.
- A record file or run directory that is a link is refused. A new run never takes over a directory that already holds files.
- The store reads and checks the whole record again before an append whenever the file is not the one it last wrote.
- Open one store per home. The store orders appends inside one process and does not guard against a second daemon on the same home.
- `list()` returns the runs that open and, separately, the runs whose start is damaged or missing. Report the damaged ones to the owner when the driver is wired in. It does not read the moves.
- Removing `moves.jsonl` whole makes a run look new. Nothing detects that yet.
- There is no snapshot file. Reading the list of moves is the only way to learn a run's state.

## How a step is done

- **An agent step is a worker of the thread that started the run.** It starts through the same call as `create_agent`, so worker limits, account choice and restart holds apply unchanged. The thread carries two labels only the daemon may set, naming the run and the ticket. A restart finds the thread by those labels.
- **Waiting for room is not failing.** A worker limit, a full account or a restart hold makes the start wait and try again. Anything else fails the step. A start that waits is not shown anywhere yet and has no time limit.
- **A step marked "one at a time" waits for its turn.** Only one open step on this Host uses that profile with that mark, whichever run it belongs to. The others wait in the order they were started, and `get_graph_run` says how many are ahead.
- **The queue is read from the records each time.** Nothing about it is stored, so a restart finds the same order, and a stopped run is no longer in it. A daemon that stopped just after it gave a turn may not have written down which thread the step got. The next one looks for that thread, or for the brief in the existing thread's queue, before it gives anybody the turn. A step whose thread is still to be stopped keeps the turn until that stop is made.
- **Waiting for a turn has no limit.** The step's time limit, and the 60 minutes a step may wait for room, start once it has the turn.
- **A step that waits for another run with the same mark waits for ever.** Its own turn is what the other run needs. Nothing detects that.
- **The brief is sent with an id made from the ticket**, carried in the message text, so a brief sent twice is dropped.
- **A thread that ends its turn without finishing is reminded twice, then the step fails.** It is not reminded while it is held for a usage limit, waits on a permission or a question, has work in the background, or was stopped by somebody.
- **A thread finishes its step with `finish_step`.** The tool is offered to every thread when the setting is on, and refuses a thread that does no step. A step finished again with another outcome is told that the first one stands and the new one was not recorded.
- **A check command runs in the run's directory** with a small fixed environment plus the named values. Its whole output is kept as `output.log` in the step's directory. After a daemon restart a leftover process is ended only when its process id and start time both match what was written down, and the check runs again under the same ticket.
- **A command step can start again by itself.** `retries` gives the number of extra starts after "failed" before that outcome counts. Each start has its own ticket and its own directory. "timed out" is never retried.
- **A wait looks once a minute until its signal arrives.** It writes down when it began, and the repository and commit it is about, so a daemon restart carries on the same wait. Its time limit is real time, and time the daemon was down counts, but [time the run was paused](#pause-and-resume) does not. Without a limit it can wait for good.
- **Your questions arrive on the thread that started the run** (or on `questionAgentId` for a service-owned run; a threadless run without one stops cleanly instead of asking), asked by the daemon. Every question also offers "Stop the run". A question you or the thread withdraws is asked again, up to five times. An answer given while the daemon was down is read at the next start.
- **Waiting for room ends** after the step's time limit, or 60 minutes when it has none. A brief still on its way then is not given, a turn it began just then is stopped, and nothing more is tried. The step fails with the last refusal, and you are asked.
- **A step told to use a different account from another step fails when that cannot be made certain.**
- **A check's output is cut off at about 100 MB** and the check fails. Nothing watches the size while the daemon is down.
- **A thread somebody stopped rests until it gets another message**, also after a daemon restart. Nothing reminds it meanwhile, so a step without a time limit stays open until then.
- **A step's time limit starts again from zero after a daemon restart**, or at Resume when the run was paused then.
- **A stop reaches the step's thread, not one turn of it.** A step's thread is made for the step, so this is the step's own work unless somebody gave the thread other work meanwhile. For the drills, leave step threads alone.
- **The command check reads the account's settings as they are now**, not as they were when the starting thread's session began. A thread whose tools were taken away, then given back in settings without the thread being started again, counts as free to run commands while its session may still be narrowed. For the drills, start from a fresh thread.
- **A shutdown in the middle of a stop leaves that stop to the next daemon.** The start it waits for never answers once the ports are closed, so the stop is made again from the record after the restart.

### A step done by an existing thread

The step names a thread by its id. The run borrows that thread and never owns it: nothing archives, interrupts or re-labels it.

- **The brief waits in the thread's own message queue**, behind its present turn and everything already there. That queue is on disk, so a restart neither loses the brief nor sends it twice. It arrives as a message from the thread that started the run, never as your words, and counts as automatic for an account's usage floor.
- **A thread does one step at a time.** The steps of other runs wait in the order they were started, as for "one at a time".
- **The thread says which step it finishes.** The brief holds a step id that names the run and the ticket, and `finish_step` takes it as `step`. A call without it is refused. A late or repeated call finishes the step it names or nothing, never the next one.
- **The time limit starts when the thread takes the brief.** `get_graph_run` says while a brief still waits. At the limit the step ends as "timed out", and the thread is told, not stopped.
- **Stop takes back a brief that still waits.** A thread that has it is told to bring the work to a safe point, steering into its running turn only when that turn takes it, and otherwise waiting once in the thread's queue. Before sending or queueing a stop notice, the daemon checks the thread's complete timeline even when the thread is idle or unloaded (hydrating partial retained history when needed, and leaving Stop unrecorded to retry if history cannot be read), so a notice already steered into a turn is not sent again after a restart; a thread placed under an import hold is neither steered nor queued. A brief on its way at that moment can still come back to the queue, so the stop is not made until the thread has it or it is out of the queue. When Vorteo cannot tell whether it arrived, the thread is told and the brief is taken out.
- **A thread that somebody stopped is not reminded** until it has had another message and ended that turn, also after a daemon restart; any reminder already waiting in its queue is taken back (and queue delivery itself drops one before starting a turn, even before recovery runs) while ordinary queued messages stay.
- **The step fails, with the reason,** when the thread is archived, is not on this Host, is held after being brought in from outside Vorteo, or was itself made for a step. It also fails when the brief or a reminder could not be delivered, when somebody removes the brief from the queue, or when the thread ends its turn without finishing after two reminders.
- **A run may borrow a thread only when the thread that started the run could send it a message.** The rules are those of `send_agent_prompt` without a mode change, and a starter whose tools leave that one out may borrow none. This is checked when the run starts, and again when the step begins, also after a wait or a restart.

Limits: a thread whose queue is paused never gets the brief, and the step waits with it. A thread that starts a run and borrows itself must end its turn first. The step's commit is not asked for, because the thread works in its own directory.

### What a wait can wait for

The target of a wait can be fixed text or reference named values given by earlier steps (or an enclosing For each entry alias) with `{name}`. The save checks refuse unknown value references (`C15`) and targets or templates that cannot be looked up (`T6`).

| Signal                | Target                                                                                                 | Passes when               | Fails when                        |
| --------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------- | --------------------------------- |
| `time`                | Minutes from the start of the step, such as `30`, a moment such as `2026-12-25T09:00:00Z`, or `{name}` | The time comes            | Never                             |
| `pull-request-merged` | `12`, `#12`, `owner/name#12`, the address on github.com, or a template such as `{pr}` or `#{pr}`       | It is merged              | It is closed without a merge      |
| `pull-request-closed` | As above                                                                                               | It is closed or merged    | Never                             |
| `workflow-run`        | A workflow's file name such as `ci.yml`, optionally pinned to a commit with `@<sha>` or `@{name}`      | The newest run succeeds   | The newest run ends any other way |
| `named-checks`        | Names of checks, one on each line (or `{list}`), optionally with an `@<sha>` or `@{name}` commit line  | Every one passes or skips | One finishes without passing      |

- **A workflow and named checks are read for one commit**: either the commit named with `@<sha>` / `@{name}` or the one the run's directory stands at when the wait starts. A commit that GitHub does not have yet is waited for.
- **A pull request without a repository is one of the run's own.** That is the repository `origin` named when the wait started, on github.com only. A later change of `origin` does not move the wait. A repository resolved from a named value must match the run's own repository; an empty, malformed or out-of-repo runtime value fails the step cleanly before anything is polled.
- **The resolved target is written down once when the wait starts**, beside the start time, repository and commit, so a daemon restart waits on the exact same pull request, workflow or commit.
- **A time and a limit that have both passed go by which came first**, also when nobody looked in between, as after a daemon restart. A signal on GitHub that arrived while nobody looked counts, even when the limit has ended as well.
- **Something that is not on GitHub fails the step.** GitHub not answering does not, until it has lasted an hour.
- **A wait reads GitHub with the Host's own sign-in.** It is a command step, so the thread that starts the run must run commands freely, as for a check.

### Change commands

A change command changes something outside the run's directory, such as a deploy. **None can run yet.** A graph that holds one can be saved, and no run of it starts.

What is missing is who may allow one. A thread that runs any command freely may start a run with checks. That is not enough here, and no stricter rule exists: the rule needs you to approve the graph itself, and nothing asks for that yet.

Two more things to settle when it is built, because such a command must never be started twice for one ticket:

- **The start must be on disk before the command begins.** The driver writes "about to start", asks the port, and only then writes what the step is tied to. After a crash between the last two it starts the step again under the same ticket. That is right for every other step. For this one the port must first write its own mark in the step's directory, and give "failed" when it finds the mark.
- **A command at work at a restart is "failed", never run again.** You then decide whether to redo it. The save checks already refuse `retries` and a "failed" marked "again" on such a step.

## Practice mode for Factory

**Status: built and off. No real issue has been followed yet.** Practice mode follows Lean Factory's real issues through a saved graph, and shows whether the graph would have taken the same steps. It starts no thread, claims nothing and opens no pull request. Only once 20 issues in a row match does Factory's issue path move onto the engine.

| Part            | File                                  | What it does                                                                     |
| --------------- | ------------------------------------- | -------------------------------------------------------------------------------- |
| One-issue graph | `factory/lean/practice/one-issue.ts`  | `factory-one-issue`: Factory's path for one issue, from its plan to its merge    |
| Sighting        | `factory/lean/practice/sighting.ts`   | Copies what Factory had in front of it at one moment                             |
| Evidence        | `factory/lean/practice/evidence.ts`   | Tells from plans, commits, verdicts and merges which steps Factory did           |
| Test files      | `factory/lean/practice/test-files.ts` | Finds the existing test files that a pull request edits, removes or renames      |
| Position        | `factory/lean/practice/position.ts`   | Says which steps the graph may be at while Factory has the issue at a stage      |
| Following       | `runs/practice/follow.ts`             | Takes each step into a run's record, or says where the graph wanted another step |
| Binding         | `factory/lean/practice/binding.ts`    | Reads which graph a project practices with, and refuses anything unclear         |
| Observer        | `factory/lean/practice/observer.ts`   | What Factory calls: it copies what a pass or a merge shows, and returns          |
| Control         | `factory/lean/practice/control.ts`    | Shows the report of each project to your app, and turns practice mode on or off  |
| Rules           | `factory/lean/practice/rules.ts`      | Everything the recorder has to know about Factory, with a version of its own     |
| Recorder        | `runs/practice/recorder.ts`           | Takes sightings one after another and follows each issue in a run of its own     |
| Practice log    | `runs/practice/log.ts`                | What was seen and concluded, one line per entry                                  |
| Report          | `runs/practice/report.ts`             | Counts matches in a row, and which ways the matched issues went                  |

- **The graph can be saved and not started.** The daemon knows its six action names, so the save checks accept them. No run has a doer for an action, so starting one is refused and names the steps. See [Factory's own steps](#factorys-own-steps).
- **One Repeat holds every reason to go back** from Build to Merge. A Repeat inside another counts afresh when the outer one starts again, while Factory counts send-backs over the whole life of an issue. "Sent back too often" is therefore an outcome that Factory reports.
- **Factory's own stage is never evidence.** What was done is read from what it left behind. The stage is used once, for a second comparison: is the graph waiting for the same thing as Factory?
- **What cannot be seen is marked.** Factory writes down no result for its complete set of checks, so a pass is inferred from the step that needs it. The review of changed tests exists only in the graph, which passes that step by itself.
- **Factory has no limit on repairs that we found.** The graph asks you after 30 rounds, and that difference is intended.
- **A new test file is no change to an existing test.** GitHub says of each file whether it was added, edited, removed or renamed, and Factory now keeps that word. A change GitHub does not name counts as an edit.

### Turning it on

Open the flow under **Graphs**, or its task board, and find **Practice mode**. It lists every project that Lean Factory works on here, paused or not, with a switch for each. Your app sends `graph.practice.set.request`, and only your own app is answered. The daemon keeps the choice in `$PASEO_HOME/factory/graph-bindings.json`, which is this Host's own and no part of Factory's policy in Git:

```json
{
  "version": 1,
  "projects": {
    "<projectId>": {
      "repository": "owner/name",
      "graph": { "id": "factory-one-issue", "version": 1 },
      "mode": "practice",
      "setAt": "2026-12-24T00:00:00.000Z"
    }
  }
}
```

- **`practice` is the only mode.** Any other mode, an unknown field, another repository, a version nobody saved or a graph that lacks a step or an outcome Factory has leaves practice mode off, with the reason.
- **The graph may be changed and must keep Factory's step names and outcomes**, since they are how Factory's work is recognized in it.

- **It needs the graph engine** (`daemon.graphRuns`), which holds the saved graphs, and is looked up when a project's Factory starts. Turned on or off through the app, it takes effect at Factory's next pass, with no restart. A binding written into the file by hand takes effect at the next start of that Factory, or once your app asks for the report. One taken away by hand takes effect at once.
- **Switching the graph engine off and on again is not noticed.** An issue that was under way the whole time may be compared although nobody looked on in between. Turn practice mode off first.
- **Turning it on again with the same version changes nothing.** Another version or another graph is a new choice, and the issues under way are not compared.
- **A file that is damaged is never written over.** What is chosen for other projects stays as it is, even in words this Vorteo does not know. A change that would make the file larger than 1 MB is refused, since the file could not be read afterwards.
- **`setAt` tells one choice from the next.** An issue that began under another choice is not compared, even when the same graph was chosen again, or while the daemon was down. Whoever edits the file by hand must write a new time.
- **Factory's start never waits for it.** The binding and the graph are read beside the start, for at most one second. When they are not read by then, practice mode stays off until the next start, a new choice or a report that finds them, and issues under way are not compared. A choice made meanwhile counts, whatever the older reading says. The file is read only when it is a plain file of at most 1 MB.
- **A page that is out of date replaces nothing.** The app says in `expected` which graph and version it showed as chosen, or `null` for none. When something else is chosen by now, nothing is changed, and the answer has the code `changed`, a sentence and the project as it is, so the app can ask again with what is true. This holds for turning practice mode off as well. A request without `expected` is not compared. When it cannot be read what is chosen, the answer is `refused`.
- **A report is always about the choice shown with it.** When another version is chosen while a report is made, both are read again.

### Where Factory calls it

- **After each pass has decided what to do** (`service.ts`), and after a merge is written down (`runtime.ts`). Neither call is waited for, and both go on the same when it throws. Once practice mode is known to be off for the project, nothing is copied.
- **It gets a copy, made in Factory's own code.** The actions a pass is about to do share their plans with what the pass read, so the observer is never handed those objects.
- **It is given nothing it could act with:** no GitHub client, no way to start or prompt a thread and no way to write Factory's record.
- **A daemon that stops right after a merge was written down never tells of it.** That issue stays "under way" and is not counted.
- **The report stands below the switches.** For each project that practices with the flow it shows the matches in a row, which ways an issue can go were proven, and each issue with its difference. `graph.practice.get.request` gives it to your own app for every project of Lean Factory here. `graph.practice.changed` says that it changed, and the app asks again.

### What it writes

```
$PASEO_HOME/graph-practice/<projectId>/comparisons.jsonl   what was seen and concluded, one line per entry
$PASEO_HOME/graph-practice/<projectId>/runs/<runId>/       one run for each issue, as any run is recorded
```

- **The log is written first** and the run's record is filled up from it, so a restart between the two repeats nothing and loses nothing. These runs lie apart from `$PASEO_HOME/runs/`, so the engine never picks one up and they stay out of a graph's statistics.
- **A damaged log is not believed in part.** A run that has a second result, goes on after its end or has an identifier that is no run's makes the report fail, and nothing is written, mended or deleted. The same goes for a link in place of any of these directories or of the log, also one that takes its place later.
- **A log that something else changed is read again from its first line** before anything is counted or written, so what the daemon remembers never outlives the file.
- **An issue has one of four results:** matched, different, not compared with the reason, or left early. An issue is followed up to its first difference.
- **The count is of different issues that matched in a row.** An issue that was followed and matched twice counts once. A match counts only while its steps are on record and lead to the end of the graph once more. A difference starts it again, and so does another graph version or another version of the rules. An issue that was not compared or left early neither counts nor starts it again. Neither does a difference that is intended, which is a list in `rules.ts`.
- **An issue Factory was already building when practice mode began is not compared**, since its earlier steps were not seen.
- **What tells the recorder something never waits for it.** Sightings are taken one after another behind the caller. At most 50 may wait. An issue with a sighting dropped beyond that, or one that could not be written, is not compared. That is written into the log as soon as everything seen before it is, so a restart does not hide it. What was missed before the issue was claimed does not matter. When the log cannot be written, it is tried again the next time anything is seen or a report is asked for. Two things are not known after a restart: what was still waiting when the daemon stopped, and what could not be written until then.
- **200 issues are kept for each project.** Those with the oldest results make room. The last difference that speaks against a graph always stays, or the matches before it would count again.

## Factory's own steps

**Status: built and tested with made-up issues, and connected to nothing.** `factory/lean/graph-live/` can do the six action steps of `factory-one-issue`. No run uses it, Factory works as before, and `start_graph_run` still refuses the graph.

| Step                | What it asks Factory                                                                                                      |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Clear to build      | The plan is the one handed on, touches no protected file, was judged if it must be, and overlaps no build                 |
| Checks              | A Reviewer may read the commit                                                                                            |
| Checks after review | Every check of the commit passed, with the owner's own commands and the heavy checks                                      |
| Sensitive files     | Which changed files the owner's `sensitivePaths` cover                                                                    |
| Existing tests      | Which existing tests the pull request edits, removes or renames, by the same rule as practice mode                        |
| Merge               | Factory's merge gate evaluates and merges. The step says "merged" only for a merge that the gate confirmed for its commit |

- **No rule is written twice.** The rules that were private to Factory's runtime are now functions that both use (`plan-rules.ts`, `pull-checks.ts`), and the merge gate is passed in.
- **Every step after Build is about one commit:** the one that last passed "Checks". The doer reads it from the run's record, where only the doer writes it, so nothing an agent says moves it. When the pull request stands at another commit, the step is "out of date".
- **A step waits where Factory would wait:** while the issue is on hold or blocked, a check is at work, another issue builds the same files or GitHub's merge queue has it. It looks again every minute. After an hour without any answer from GitHub or Factory the step has failed, also when a question was never answered at all. The clock decides that, so an answer that arrives later is not taken even when the computer slept and no timer ran.
- **A step's time limit is checked before each look, during it, and once more right before a merge.** After that no merge is begun, even when the gate approves one just then. A pause moves the limit, so the run is asked for it each time, and the answer to the newest question counts, whichever comes last. An answer from GitHub or Factory that comes after the time is not taken, unless the run says then that there is time left. When the run cannot say, the last limit it gave still counts, and the step looks again after a minute. When the end of the time cannot be written down, only that is tried again.
- **A merge the gate refuses is never "merged".** The step fails with the gate's own words, or waits while GitHub is not done. After a restart it asks the gate to confirm a merge that is already there and never makes it twice.
- **Stop and shutdown give up every open question, and wait only for a merge.** Nothing is begun or reported after them, and an answer that comes late is dropped. A merge that was handed to the gate goes on to its end, also past the step's time limit, and every stop or shutdown waits for it.

What the live path still needs:

- **"Clear" reserves nothing.** Whoever starts the build must write Factory's go, and check for overlap again in the same change.
- **The gate believes only Factory's record.** The plan, its approval, the review, the security review and the acceptance must be written there, as Factory's own passes do.
- **"Sensitive files" and "Existing tests" have no "out of date"** in version 1 of the graph. A commit that arrives just then asks you. A second version should send both back to Build.
- **A merge conflict asks you.** The gate refuses it, the step fails, and version 1 has no way back to Build from there.
- **A clean rebase is "out of date".** Factory carries the approvals over to the new commit; the graph builds and reviews again.
- **One of the owner's commands that failed looks like one still at work**, as it does to Factory's passes, so the step waits. Give the step a time limit, or let the runtime tell the two apart.

## Drills

All five passed on 24 December 2026, on an installed daemon on the Lab Host.

1. Interrupt a step's thread in the middle of its work.
2. Restart the daemon in the middle of a step.
3. Finish a step whose work fails its check.
4. Finish the same step twice.
5. Press Stop, then restart the daemon.

What the restart drill did not show:

- **An agent's turn cut off hard by a restart.** The step's thread ended its turn when the install asked it to, and carried on afterwards. The check command was cut off hard, and ran again under the same ticket.
- **The engine's own reminder after a restart.** The general message the daemon sends after a restart woke the thread first.

Still unverified: `otherAccountThan` against real accounts; an archived starting thread; Windows; a rollback to an older daemon with the setting present.

## The setting

`daemon.graphRuns` in the Host's configuration file. Absent or `false` means off. It is read at startup and has no switch in the app. While it is on, the daemon advertises `features.graphRuns`; an app that does not see it shows nothing about runs.

- **Remove the key before installing an older daemon.** The daemon's configuration refuses keys it does not know, so a daemon from before this setting may not start with it present. Not tested; check it before the first rollback plan that depends on it.

## Finished helpers leave the live list

Status: in the beta since 26.12.2502. The release after 26.12.2503 counts from when the starting thread handled the result. Hiding is on by default and does not need `daemon.graphRuns`.

A helper is a thread that another thread started. Once it is finished, the thread that started it has handled its result, and 24 quiet hours have passed since, the sidebar no longer lists it. It stays in History, marked as a finished helper, and opens from there as before. **Nothing about the thread changes.** Hiding does not archive it and writes no record, session, queue, schedule, label or tab. The daemon works the answer out again from current facts, so there is nothing to undo. The code is in `packages/server/src/server/finished-helpers/`, and `rule.ts` decides.

A helper stays listed when any of these is true, or when the daemon cannot tell:

1. No thread on this machine started it, or only a label says so. The creator the daemon recorded must be the parent.
2. You took part in it: you wrote to it, changed its queue, answered a question or an approval, or set a goal. An approval counts when any client gave it, the command line included, and not when an agent's tool did. Questions you dismissed, checklist edits, setting changes, new names and approvals from before this was stored are not known as yours, so the rule cannot see them.
3. Its last turn did not run to its end, or a question or permission is open.
4. The thread that started it has not handled its result, or nothing says that it has. Reading the result does not count. Marking the helper unread keeps it until it is read again, whatever the computer's clock said at the time.
5. An item on its checklist or its provider's own checklist is open, or its goal is not complete.
6. Something may wake it: a schedule, a queued message, a finish notice, a resume after a restart, a usage limit, an account reserve, a live preview it published, a question it reviews for another thread, or a graph run that has not ended.
7. It is pinned, or was open in a tab before it could be hidden.
8. It has a lasting role, its workspace is protected or runs in the background, or a graph names it. History leaves out background workspaces, so a thread hidden there would be nowhere.
9. A thread it started is not ready to leave too, or it started one on another machine. The daemon writes that down in `finished-helpers-remote/` before the other thread is created, also while hiding is off. When it cannot, the other thread is not created and the agent is told why.
10. It is the last listed thread in its workspace.

- **Only the sidebar's rows leave it out.** The daemon adds one optional field, `finishedHelperSince`, to the thread it sends. The thread stays in every directory, count, tab and agent tool, and keeps its draft. No daemon decision reads the field.
- **It comes back by itself.** A message, a turn, a new child, a pin, a schedule, a question, a permission or a graph run it starts ends the rule, and the thread is listed again within seconds. Its 24 hours then start again. They also start again for a thread that is still listed, even when the pin, message or schedule was gone before the next look. A graph saved with its name brings it back at the next look, up to 15 minutes later.
- **Opening it does not bring it back.** The app marks its tab like any helper's, on the server that runs the thread, so archiving its parent leaves the thread alone with a daemon of any version. A second label says that this tab does not list the thread, and the app takes it off once something else does. If the parent is archived before the server heard of the tab, the thread goes along to History and the app keeps what you had typed.
- **The 24 hours start when the starting thread handled the result.** That is the stored `stopHandledByParentAt`: the thread that started the helper was told that it stopped, and then ended a turn normally. It proves that turn, not that the starter acted on the result. `resultHandled` in `facts.ts` is the only place that reads it, and never takes `stopSeenByParentAt` alone for an answer. The hours start at the first look after that time, never before it, and a new turn of the helper clears it. When the clearing cannot be saved, the daemon forgets the time anyway, and the next save of the thread removes it from the file.
- **Without that time a helper stays for good.** This is so when its starter reads results by asking instead of waiting for the report, when a graph run started it, when the starter's turn failed or was stopped and no normal one followed, and when it finished before the daemon kept these times. The full list is in [sub-thread list facts](protocol-compatibility.md#sub-thread-list-facts). On 2026-12-24 the owner had decided that such helpers keep the older rule, which counted from when the result was read. Since 2026-12-25 they stay listed, because a missing time says nothing. Clear finished handles those.
- **Only time this daemon watched counts.** It looks every 15 minutes and adds what a timer that nobody can set says went by. The sum is kept in `finished-helpers.json`, the daemon's own notes. The time around a restart does not count, so the wait can be longer than 24 hours and never shorter. After a crash every thread's wait starts again, because nobody can say what happened last.
- **Threads from before the install stay.** How their last turn ended was never stored, and nobody can say whether they started a thread elsewhere. Clear finished handles those.
- **When anything cannot be read, nothing is hidden.** This covers schedules, saved graphs, runs, previews, receipts of your messages and every thread's record. The log says so at each look.

The setting is `daemon.hideFinishedHelpers` in the Host's configuration file, read at startup, with no switch in the app:

```json
{ "daemon": { "hideFinishedHelpers": { "enabled": true, "quietHours": 24 } } }
```

`quietHours` is 1 or more. As with `graphRuns`, remove the key before rolling back to a daemon from before this setting.

## Known gaps in the formats

- **A run's spending limit is stored and not enforced.** The daemon has no token total per thread that can be trusted. It keeps each thread's last usage reading, and what that means differs by provider: for Codex it is a running total for the session, for Claude it is the last turn alone, without helpers inside the thread or cache writes. What must exist first is in [graph engine ideas](graph-engine-ideas.md#from-building-pause-and-resume).
- **A heavy check is not queued.** It runs at once, like any other check.
- **A run whose starting thread is archived cannot reach you.** The problem is logged and the run waits.

- **Expected files.** A run can carry the files it plans to change, given when it starts. A step done by a graph cannot, and a step cannot yet supply that list to a later one, so the save check for it is still missing. Nothing writes the list where another Host could read it.
- **An older daemon cannot read a run that names a work item, one that lost its claim, or one that was ever paused.** A run that names none is stored exactly as before. The record's format refuses fields and moves it does not know, so such a run is reported as damaged after a rollback. No run can name a work item until a Host supplies claims.
- **An older daemon reports a run you or a thread stopped as damaged.** Stop now records who pressed it, and the older format refuses the field. Nothing in it is started again. If the daemon was replaced after Stop was recorded and before the run's threads were stopped, the older daemon does not stop them either, so let every Stop finish before a rollback. A run stopped before this change reads as before.
- **A step done by a graph names the graph without a version.** Which version an inner run uses is not decided. Settle it before graphs inside graphs are built.
- **A For each entry is read by dynamic signal waits and save-checked there.** No other structured step field reads it yet.

## Decisions

Owner-confirmed on 2026-12-23 unless marked otherwise.

- **The record is a new daemon store**, not part of Factory's project file. Factory becomes a customer of the engine. The release executor moves onto it last.
- **One Home Host per repository** owns every issue from claim to merge. Other machines are Nodes. A run never moves between machines. The locking must still allow more Hosts later: see [Locks](#locks).
- **The engine starts threads only through delegation.** It does not place work on accounts or machines itself. Worker limits and account spread stay where they are.
- **Beyond the three shapes**, the format includes named values a step gives to later steps, For each, retrying one command step, best of several, and stopping the other sides early. Steps placed on other machines and runs started by outside events are not included.
- **A change to an existing test** in Factory work goes to an independent reviewer on another account. You are asked only when that review cannot run.
- **Cleanup is on from the start at 24 hours.** On 2026-12-24 its form changed: a finished helper is hidden from the live list and never archived. On 2026-12-25 the start of the hours changed from reading the result to the starting thread handling it, and a helper without a record of that stays. See [Finished helpers leave the live list](#finished-helpers-leave-the-live-list).
- **Before run rows exist, a thread must start every run**, and the run's questions reach you through that thread.
- **Vorteo's own delivery becomes a graph with Builds as its judge**, in stages: unchanged at first, then the waits, then the merge through Lean's merge gate, and the install request last. Each stage must match Builds' evidence on real deliveries before the old path is retired.
- **Release jobs split as follows**: preparing a release is a step, the check that `main` did not move is a guard, writing release records and publishing tags are built-in action steps, and adding to the release list stays Factory bookkeeping.

Provisional, not yet confirmed by the owner:

- A command step may retry by itself only when it is a check, an action or a wait. A command that changes files never retries.
- The built-in Merge action calls Lean's merge gate. It does not add a third way to merge.

## Locks

A claim lets one holder work on an item at a time, across every Host of a repository. It is a Git ref on the project's remote, changed only by a push that names the value it replaces. It lapses two hours after it was taken or last renewed.

**Status: built, tested and wired into the run service, with no Host able to supply a claim yet.** Lean Factory's issue claims run on the shared part. A run can name a work item; the run service then takes the claim before the run starts, keeps it across restarts, gives it back when the run ends, and ends the run when the claim is lost. The daemon supplies no claims (`claimsFor` answers null), so a run that names a work item is refused today. No two real Hosts have contested a job claim, and none has been written to GitHub.

### What exists

All of it is under `packages/server/src/server/runs/locks/`, except the issue claims.

| File                                         | What it does                                                                                   |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `work-item.ts`                               | A work item is an issue or a named job. Gives each its ref                                     |
| `claim-lock.ts`                              | Take, renew, release, take over, and push with the claim. Knows nothing about issues or jobs   |
| `claim-signature.ts`                         | Signs a claim, checks a signature, and reads the list of keys once for each claim              |
| `git-refs.ts`                                | Claims as Git refs, and the one push that moves a claim and a branch together                  |
| `job-claims.ts`                              | Claims on jobs such as merge, release and intake, under `refs/vorteo/jobs/<name>`              |
| `lean-guard.ts`                              | Says when Lean Factory and a run would share an issue on one Host                              |
| `host-claims.ts`                             | Caches per-repository claim stores and serializes `lean-guard` with claim holds on this Host   |
| `work-claims.ts`                             | What a run needs from any kind of claim                                                        |
| `elapsed-clock.ts`                           | The clock that nobody can set and that counts sleep. Which one that is depends on the system   |
| `run-locks.ts`                               | Holds the claims of this daemon's runs, renews them on a timer, and says when one is lost      |
| `overlap.ts`                                 | The question "does other work touch these files?". Its only answer today is that none is known |
| `factory/lean/machines/claims.ts`            | The issue claim: its bytes, its trust checks and its work branch. Uses `claim-lock.ts`         |
| `factory/lean/machines/issue-work-claims.ts` | Lets a run hold Lean's issue claim                                                             |

### The rules

1. **A claim is keyed by a work item**, not an issue number. An issue keeps the ref and bytes it had, so live claims hold through an upgrade and a rollback. `issue-claim-format.test.ts` pins them.
2. **The engine takes, renews and releases the claim.** A graph cannot skip it: the work item is named when the run starts, and the run service does the rest.
3. **Every effect outside the machine is tied to the claim.** `push` sends a branch and the claim in one atomic Git push, so a Host that lost the claim cannot land it. An effect that cannot share a push, such as a comment or an API merge, goes through `actWhileHeld`. That reads the claim and then acts, which is weaker: the claim can change between the two. Such an effect must be safe to repeat, and do no harm when another holder makes it too.
4. **Taking over an expired claim starts a new run from the pushed commit.** It never resumes another machine's run. `take` names the branch to continue from.
5. **One-at-a-time jobs are claims by name.**
6. **The check for work touching the same files sits behind `OverlapCheck`.** A real one needs runs to carry their planned files, and claims that lead other Hosts to that list. _Planned._
7. **Limits that concern one machine stay in delegation.**

### How a run holds a claim

- **A job claim is taken over by waiting, not by its date.** Another Host may take it once it has seen the claim unchanged for as long as the claim says it lasts, which is two hours today. It counts with a clock that nobody can set. So a wrong clock can neither keep a job from everyone nor take a live claim, also when it is set right halfway. A daemon restart starts the wait again.
- **A holder stops believing first.** A hold starts with a claim that this daemon wrote itself, and ends two hours after that write began, counted with the same kind of clock. A run that was at work before a restart therefore writes its claim anew before it carries on, which costs one write to GitHub.
- **That clock counts sleep.** On Linux it is the system's uptime, since Node's `performance.now` stands still there during sleep. On macOS and Windows it is `performance.now`. On macOS the uptime would be wrong, since it follows the time of day.
- **No step begins on a hold that has run out**, also in the first moments after a sleep, before any timer has fired.
- **After a gap the claim is written anew before the next step begins.** This daemon looks at both clocks every minute. A gap is more than two minutes between two looks, by either clock, or the two clocks moving apart by more than two minutes. It covers a paused virtual machine, whose clocks may both stop and be put right later, forward or back. The run goes on by itself once the claim is renewed.
- **A slow connection is no gap.** The looks go on while GitHub is asked, so an answer that takes minutes stops no run and causes no extra writes.
- **Renewals after a gap come quickly at first:** at once, then after 15, 30, 60 and 120 seconds, then every five minutes. A network that comes back a little after the computer woke does not hold a run up for long.
- **A hold also ends when the claim's own date passes**, as a second guard for a paused machine. So a Host whose time is set forward past that date loses its claims within a minute. That normally takes more than an hour, since a claim is renewed with an hour left. Setting the time back loses nothing.
- **Two cases are not covered:** a machine that is paused while neither clock ever shows it, and pauses that come to less than two minutes. The Host then believes in its claim for that much too long. A push still cannot land, and any other effect reads the claim first.
- **An issue claim still goes by dates and the computer's time**, as Lean Factory has always done. It may be taken over once it has expired and been seen unchanged for two hours by the reader's own time. One dated years ahead keeps its issue from every other Host until its own Host gives it back or a person deletes it. A Host whose time is set forward by hours can take a live one too early; the run that held it learns so at its next renewal, push or other effect.
- **A holding is one run's, not the whole Host's.** Each claim carries an id worked out from the run, the item and the step. Two runs on one Host exclude each other, and a run knows its own claim after a crash. Lean's own calls do not name a holding, so for them any claim of this Host counts, as before.
- **A claim that ran out is lost, even when nobody took it.** `resume` then says so and the run must end. A Host that sleeps for more than two hours loses the claims of all its runs.
- **"Could not find out" is neither held nor lost.** Renewal starts an hour before the end and tries again every five minutes. Only when the claim runs out is it reported lost. `resume` throws when the claim cannot be renewed; ask again.
- **A run that loses its claim closes its open steps and ends** with "Lost the claim". It never carries on without the claim. The record gets a `claim-lost` move, which stops the run exactly as Stop does.
- **A run starts only once it holds its claim.** "Could not find out" is a refusal here: nothing starts on a claim that may be somebody else's. A repeated start call for a run that already exists takes nothing.
- **After a restart a run finds out about its claim before it carries on.** Until this daemon knows the run holds its claim, the run begins no step and looks at none, since looking at a command step runs it again. Threads already at work are left alone. Held: it is renewed at once, and from then on. Lost: the run ends. Not known: the question is asked again every five minutes, and after two hours of not knowing the run ends, since nothing can have renewed the claim in that time. The two hours start again if the daemon restarts.
- **The same start call made twice at once is one start**, so only one of them takes the claim. An ended run always gives its claim back, also when closing its questions failed.
- **A crash between taking a claim and writing the run down leaves a claim with no run.** The same start call made again takes it up. Otherwise it runs out after two hours.
- **A daemon shutdown gives nothing back**, so the next daemon finds its claims still held. It waits five seconds at most for a lock call that is under way.
- **A run hears that its claim is lost at the latest when the claim runs out**, even if a renewal or a push is still waiting for an answer.
- **A push has three outcomes:** it landed; the claim was lost and nothing was sent or landed; or it could not be confirmed. In the last case, look at the branch before trying again.
- **An effect outside Git starts only with at least ten minutes left on the claim.** The claim is renewed first if needed. Once the run was told that its claim is lost, no such effect starts, even if the claim still looks live on GitHub.
- **A job claim states how long it lasts**, and every Host waits that long before it takes the claim over.
- **New facts go into a job claim's `extensions`**, which older Hosts ignore. The version is raised only for a change an older Host must not ignore; it then leaves the claim alone.
- **Renaming a repository makes its job claims invalid.** The repair function clears them.
- **A job claim this Host cannot read is never taken over.** A person can remove it with the repair function, after making sure its holder has stopped. Nothing calls the repair function yet.
- **The repair only reports, until three things hold.** This Host understands the claim and refuses it. This daemon has seen it unchanged for as long as it says it lasts, which no live holder allows, since it renews every hour. And a person confirmed that very claim. Until then it says in words what it found and what is missing. The wait protects a live holder whose key is not yet on this Host's list, or who writes unsigned claims.
- **The repair leaves alone what it could not check:** when Git or the list of keys fails, when this Host has no keys and the claim is signed, and when this Vorteo does not understand the claim. Only an updated Vorteo or a person with Git can clear a claim nobody understands.
- **All checks on one claim use one reading of the keys.** A reading that does not have this Host's own key is refused first, so an empty list never judges a claim.
- **A run may name at most 200 planned files, and 16 KB of them together.** More is refused when the run starts, before it takes a claim. Git output is read up to 64 KB, and Windows takes a command of up to 32 KB, so a claim that carries them stays well inside both. The limit applies only with a work item, since planned files are kept only then.

### Before a Host supplies claims

No Host supplies claims today, so none of this can go wrong yet. Each must be settled first.

- **Lean and a run must not share an issue on one Host.** Lean treats any claim of its own Host as its own, so it would push on, renew and release a run's claim. `host-claims.ts` now wires `lean-guard.ts` into `runs/service.ts`, `runs/daemon/open.ts`, `bootstrap.ts` and `factory/project/service.ts` under one Host guard turn: `claimsFor` caches one store per repository and kind, checks `whyRunMayNotClaim` on take, renew (including restart recovery), check and push while always allowing release, tracks held and recorded issue claims, and `guardLeanTurnOn` checks `whyLeanMayNotTurnOn` before Lean records itself enabled. Remaining before live Host claims supply Git refs:
  - `claimsFor` must refuse with the first one's reason when a claim is taken. It must still answer for claims a run already holds, or the run could not give them back.
  - The first must also be asked at daemon start, when the configuration changes and when a run is resumed. Lean may have come on in between.
  - Turning Lean on for a repository must ask the second and be refused with its reason.
  - Lean is off only once the last claims it gives back are given back. Paused, rehearsing and dry-run modes count as on.
  - Each question and what follows from it must happen in one turn, or a run and Lean could start at the same moment.
  - Something must list the issues runs hold on this Host. A claim counts from before it is asked for until it is known to be given back or has run out, also when its run has ended.
  - A crash can leave a claim that no run lists. Only GitHub shows it, so the list must be checked against the claims there.
  - A renamed repository does not match its old name, so the names on both sides must be brought up to date first.
  - Lean on another Host also reads the claims that runs hold here, as another installation's. Whether it does the right thing with every one of them is not checked.
- **What threads at work do while the claim is unknown is not decided.** After a restart with GitHub down, threads already at work carry on for up to two hours, and every further restart begins those two hours again. Another Host may hold the job by then. Their pushes are refused if they go through the claim, and nothing else they do is. Decide before job claims are supplied: let them carry on, pause them, or stop them, and whether the two hours should survive a restart.
- **Keep one claims object for each repository, and one repair object, for as long as the daemon runs.** Each remembers how long it has seen a claim unchanged. A new one starts that wait again, so `claimsFor` must not make one on each call. A daemon restart starts it again too: a waiting Host that restarts every 110 minutes never gets a dead job ([idea 29](graph-engine-ideas.md)).
- **Whoever supplies the keys must give one reading of the list, and throw when it cannot be loaded.** An empty list is refused in any case. A list that is out of date but has this Host's own key is not noticed: it makes this Host refuse the claims of a Host that joined later.
- **Issue claims keep Lean's date rule.** One dated years ahead blocks its issue until it is given back or deleted, and a Host whose time jumps forward can take a live one early. Changing that changes live Factory behaviour ([idea 32](graph-engine-ideas.md)).
- **Not tried:** real GitHub, including whether it accepts refs under `refs/vorteo/jobs/`; two real Hosts; a real sleep while a run holds a claim; a paused virtual machine; and any of this on Linux or Windows.
- **A run can name the files it plans to change.** They are kept in the run's record only when it also names a work item, and `OverlapCheck` is asked about them before the claim is taken. The only check today answers that nothing is known to overlap.
- **A job's push never drops commits.** It is refused unless the new commit contains the branch's current one. An issue's push leaves that check to its caller, as before.
- **Without machine keys, claims are unsigned.** Anyone who can push to the repository could then write one. A Host with keys refuses unsigned job claims.

## Differences from the Threads and Graphs specification

The specification this work started from is a reference, not a contract. These are the places the engine departs from it on purpose:

- The record lives in its own store. The specification suggested generalizing Factory's release record.
- Runs do not cross machines, and no step is placed on another machine.
- For each, `stopOthers`, named values and command retries are additions.
- GitHub not answering fails a wait only after an hour. The specification fails it at once.
- A borrowed thread that runs out of time, or goes quiet, ends its step as "timed out" or "failed". The specification asks you first, with "Wait longer" and "Release anyway".
- A place is a path of positions. The specification names steps.
- Merge reuses Lean's merge gate.
- After a restart, a start that was never made is started again under the same ticket. The specification uses the next attempt, which leaves the first ticket open with nothing to close it.
- A check's time limit runs on while its run is paused. The specification stops every step's time.

## Build order

Planned. Estimates are the author's, not measured.

| Milestone | Result                                                             | Estimate    |
| --------- | ------------------------------------------------------------------ | ----------- |
| 0         | Record, formats, save checks and engine core. Source only          | 5–8 hours   |
| 1         | One real step runs end to end, started from a thread               | 15–25 hours |
| 2         | Locks: the claim as the engine's lock, with fenced outside effects | 12–18 hours |
| 3         | A whole saved graph runs, including questions, Stop and Pause      | 50–70 hours |
| 4         | Cleanup at 24 hours                                                | 6–10 hours  |
| 5         | Factory's issue path on graphs in practice mode                    | 40–60 hours |
| 6         | Factory's issue path live on graphs. Its own steps are built       | 20–30 hours |
| 7         | Vorteo's delivery graph                                            | 30–45 hours |
| 8         | Releases on the engine                                             | 40–60 hours |

Not planned yet: goals, graphs inside graphs, agents starting runs, the board and the graph editor.
