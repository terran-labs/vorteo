# Graph engine

The graph engine runs a saved graph of steps: agents, commands, questions for you and other graphs, arranged with Choose, Repeat, Together and For each. It is the planned base for the third Factory and for Vorteo's own delivery.

**Status: built, off, and not yet run for real.** The daemon opens the engine only when the Host's configuration sets `daemon.graphRuns` to `true`. It is off unless set, and with it off nothing here runs and no tool is offered. Every part is tested with stand-ins for threads and questions. No run has yet used a real thread on an installed daemon; that is what the [drills](#drills-still-to-run) are for. Planned work is listed under [Build order](#build-order).

Ideas set aside for later live in [graph engine ideas](graph-engine-ideas.md). Add to that list whenever you defer something while building.

## What exists

All of it is under `packages/server/src/server/runs/`.

| Part                     | File                                               | What it does                                                                                 |
| ------------------------ | -------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Saved-graph format       | `graph/schema.ts`                                  | The versioned format of a saved graph: steps, ends and the four shapes                       |
| Save checks              | `graph/checks.ts`                                  | Refuses a graph that breaks a rule, before it can be saved or run                            |
| Saved-graph store        | `graph/store.ts`                                   | `$PASEO_HOME/graphs/<graphId>/v<N>.json`. Checks a graph, then saves it as the next version  |
| Record format            | `record/moves.ts`                                  | The start of a run and every kind of move a run can make                                     |
| Record store             | `record/store.ts`                                  | One directory per run under `$PASEO_HOME/runs/`, with an append-only list of moves           |
| Engine core              | `engine/decide.ts`                                 | Reads a graph and a record, and returns what to do next. No input or output of its own       |
| Run driver               | `engine/driver.ts`                                 | Writes each move, then makes it through ports for threads, commands and questions.           |
| Port router              | `ports/router.ts`                                  | Sends each step to the port for its doer, and names the steps of a graph nothing can do yet  |
| Thread labels            | `daemon/labels.ts`                                 | The two labels that tie a thread to one start of one step                                    |
| Run service              | `service.ts`                                       | Puts the stores, the driver and the ports together for the daemon and the agent tools        |
| Command checks           | `ports/command-check.ts`                           | Runs a check command, keeps its output, and runs it again after a daemon restart             |
| Agent steps              | `ports/agent-step.ts`                              | Starts a thread for a step through delegation, sends its brief, reminds it, and times it out |
| Your steps and questions | `ports/owner-questions.ts`                         | Asks you through the thread that started the run, and turns your answer into a move          |
| Daemon adapters          | `daemon/thread-host.ts`, `daemon/question-host.ts` | The two ports' view of the daemon's threads and questions                                    |
| Agent tools              | `daemon/tools.ts`                                  | `save_graph`, `start_graph_run`, `get_graph_run`, `stop_graph_run` and `finish_step`         |
| Opening                  | `daemon/open.ts`                                   | Builds all of the above for the daemon, or nothing when the setting is off                   |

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
- **A graph with a step nothing can do yet is refused at the start**, not at that step. Today that is a step done by an existing thread or by another graph, and every command except a check.
- **A run gets no more than the thread that starts it already has.** A graph with a command step starts only for a thread whose current mode already runs any command without asking, with no tools taken away on the thread, its account, or the provider that account is made from. The run's directory must be inside that thread's own, after links are followed, and the run keeps the path the disk gave. The path is not looked at again before each step. The fuller answer, where you approve a graph's commands yourself, waits for the graph editor.
- **A run names the graph version it runs.** Saved graphs are shared by every thread on the Host, so "the latest" could be one another thread saved a moment ago.
- **These checks trust the thread id a tool call declares**, as every Vorteo agent tool does today. An agent that lied about its id could act as another thread here as elsewhere.
- **A thread finishes only its own step.** The run and ticket come from the thread's labels, which only the daemon sets, and the record must agree once it knows the thread.
- **Only the thread that started a run can stop it.** That thread, and the threads doing its steps, can look at it.
- **What could not be made is made again**, after five seconds, then at longer waits, five times in a row. Once it is made, the next failure starts from five seconds again. A stop that failed after a step ran out of time is made again the same way. A question that could not be asked would otherwise leave a run waiting for an answer nobody was asked for.
- **After a daemon start, `recover` carries on every run that has not ended.** A run that ended within the last day is closed again, in case the daemon stopped before it finished closing. Damaged runs are reported, not passed over.
- **Before a shutdown, `close` stops the ports watching.** A thread that closes because the daemon is stopping is not a failed step.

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
- **The brief is sent with an id made from the ticket**, carried in the message text, so a brief sent twice is dropped.
- **A thread that ends its turn without finishing is reminded twice, then the step fails.** It is not reminded while it is held for a usage limit, waits on a permission or a question, has work in the background, or was stopped by somebody.
- **A thread finishes its step with `finish_step`.** The tool is offered to every thread when the setting is on, and refuses a thread that does no step.
- **A check command runs in the run's directory** with a small fixed environment plus the named values. Its whole output is kept as `output.log` in the step's directory. After a daemon restart a leftover process is ended only when its process id and start time both match what was written down, and the check runs again under the same ticket.
- **Your questions arrive on the thread that started the run**, asked by the daemon. Every question also offers "Stop the run". A question you or the thread withdraws is asked again, up to five times. An answer given while the daemon was down is read at the next start.
- **Waiting for room ends** after the step's time limit, or 60 minutes when it has none. A brief still on its way then is not given, a turn it began just then is stopped, and nothing more is tried. The step fails with the last refusal, and you are asked.
- **A step told to use a different account from another step fails when that cannot be made certain.**
- **A check's output is cut off at about 100 MB** and the check fails. Nothing watches the size while the daemon is down.
- **A thread somebody stopped is reminded again after a daemon restart**, unless it runs under a quota reserve. The daemon keeps no record of a manual stop for other threads.
- **A step's time limit starts again from zero after a daemon restart.**
- **The command check reads the account's settings as they are now**, not as they were when the starting thread's session began. A thread whose tools were taken away, then given back in settings without the thread being started again, counts as free to run commands while its session may still be narrowed. For the drills, start from a fresh thread.
- **A shutdown in the middle of a stop leaves that stop to the next daemon.** The start it waits for never answers once the ports are closed, so the stop is made again from the record after the restart.

## Drills still to run

None of these has run on an installed daemon. Each needs `daemon.graphRuns` on and a restart.

1. Interrupt a step's thread in the middle of its work.
2. Restart the daemon in the middle of a step.
3. Finish a step whose work fails its check.
4. Finish the same step twice.
5. Press Stop, then restart the daemon.

Also unverified: creating, briefing, stopping and watching a real thread; whether every provider keeps the brief's id through a restart; `otherAccountThan` against real accounts; an archived starting thread; Windows.

## The setting

`daemon.graphRuns` in the Host's configuration file. Absent or `false` means off. It is read at startup, has no switch in the app and is not advertised to clients.

- **Remove the key before installing an older daemon.** The daemon's configuration refuses keys it does not know, so a daemon from before this setting may not start with it present. Not tested; check it before the first rollback plan that depends on it.

## Known gaps in the formats

- **Spending limits are recorded and not enforced.** A run carries its limit, and nothing adds up what its threads spend.
- **A heavy check is not queued.** It runs at once, like any other check.
- **A run whose starting thread is archived cannot reach you.** The problem is logged and the run waits.

- **Expected files.** A run, or a step done by a graph, cannot yet carry the files it plans to change, and a step cannot yet supply that list to a later one. The save check for it is therefore missing. Add the field with the locks, which are its first reader.
- **A step done by a graph names the graph without a version.** Which version an inner run uses is not decided. Settle it before graphs inside graphs are built.
- **A For each entry is bound by name only.** No structured field reads it yet, so the save checks have nothing to verify.

## Decisions

Owner-confirmed on 2026-12-23 unless marked otherwise.

- **The record is a new daemon store**, not part of Factory's project file. Factory becomes a customer of the engine. The release executor moves onto it last.
- **One Home Host per repository** owns every issue from claim to merge. Other machines are Nodes. A run never moves between machines. The locking must still allow more Hosts later: see [Locks](#locks).
- **The engine starts threads only through delegation.** It does not place work on accounts or machines itself. Worker limits and account spread stay where they are.
- **Beyond the three shapes**, the format includes named values a step gives to later steps, For each, retrying one command step, best of several, and stopping the other sides early. Steps placed on other machines and runs started by outside events are not included.
- **A change to an existing test** in Factory work goes to an independent reviewer on another account. You are asked only when that review cannot run.
- **Cleanup is on from the start at 24 hours.** This replaces the rule in [Factory follow-on updates](factory-future-updates.md). Change that document in the same commit as the behavior.
- **Before run rows exist, a thread must start every run**, and the run's questions reach you through that thread.
- **Vorteo's own delivery becomes a graph with Builds as its judge**, in stages: unchanged at first, then the waits, then the merge through Lean's merge gate, and the install request last. Each stage must match Builds' evidence on real deliveries before the old path is retired.
- **Release jobs split as follows**: preparing a release is a step, the check that `main` did not move is a guard, writing release records and publishing tags are built-in action steps, and adding to the release list stays Factory bookkeeping.

Provisional, not yet confirmed by the owner:

- A command step may retry by itself only when it is a check, an action or a wait. A command that changes files never retries.
- The built-in Merge action calls Lean's merge gate. It does not add a third way to merge.

## Locks

Provisional design. The Lean Factory claim becomes the engine's lock between machines. Seven rules keep it ready for more Hosts:

1. A claim is keyed by a work item, not an issue number.
2. The engine takes, renews and releases the claim. A graph cannot skip it.
3. Every effect outside the machine, such as a push, a merge or a comment, is tied to the claim. A push goes out in one atomic Git push together with the claim ref, the way Lean's `compareAndSwapWork` does it today, so a Host that lost the claim cannot land it. Checking the holder and then acting is not enough: the claim can change between the two. An effect that cannot share a Git push, such as a comment or an API merge, checks the holder first and must be safe to repeat.
4. Taking over an expired claim starts a new run from the pushed commit. It never resumes another machine's run.
5. One-at-a-time jobs such as merge and release are claims by name.
6. The check for two pieces of work touching the same files sits behind an interface, so it can later read other Hosts' plans.
7. Limits that concern one machine stay in delegation.

Build this by lifting the take, renew, release and takeover logic out of `factory/lean/machines/claims.ts` into a part both Lean and the engine use. Do not write a second claim beside it. Lean's claim is tied to an issue number and its work branch in three places that need generalizing: the ref name, the signed payload and `prepare`. A run that loses its claim closes its open steps and ends. It never carries on without the claim.

## Differences from the Threads and Graphs specification

The specification this work started from is a reference, not a contract. These are the places the engine departs from it on purpose:

- The record lives in its own store. The specification suggested generalizing Factory's release record.
- Runs do not cross machines, and no step is placed on another machine.
- For each, `stopOthers`, named values and command retries are additions.
- A place is a path of positions. The specification names steps.
- Merge reuses Lean's merge gate.
- After a restart, a start that was never made is started again under the same ticket. The specification uses the next attempt, which leaves the first ticket open with nothing to close it.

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
| 6         | Factory's issue path live on graphs                                | 20–30 hours |
| 7         | Vorteo's delivery graph                                            | 30–45 hours |
| 8         | Releases on the engine                                             | 40–60 hours |

Not planned yet: goals, graphs inside graphs, agents starting runs, the board and the graph editor.
