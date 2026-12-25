# Task delivery

How a task goes from a branch to `main` and to an installation. Only the [build role](../AGENTS.md#build-role) integrates, publishes and installs. Host threads [deliver Lab interface changes directly](#deliver-in-live-dev-mode) at Level 4 and hand off GitHub integration. Other threads hand over their validated branch. The [authorization levels](../AGENTS.md#authorization-levels) decide how far a task may go.

The scripts below print what they checked and refuse rather than guess. These rules are operating instructions; the scripts do not enforce every boundary. Tests live in [`scripts/agent-lifecycle.test.mjs`](../scripts/agent-lifecycle.test.mjs) and run in CI.

## Start in a task worktree

```sh
node scripts/task-worktree.mjs <slug> [--branch fix/<slug>] [--base origin/main] [--root <dir>] [--no-install]
```

The script fetches with pruning and creates `../<repo>-<slug>` on a new `feat/<slug>` branch from the fetched base, with its own dependency install. `PASEO_TASK_WORKTREE_ROOT` or `--root` picks another parent directory; `--no-install` skips the install but still fetches with pruning. Branch names start with `feat/`, `fix/`, `chore/`, `docs/`, `refactor/`, `perf/` or `test/`. A Factory issue claim uses `factory/` with `--base origin/factory/issue-<n>`.

- Edit only in a task checkout, and reuse it for sequential work. Add separate worktrees only when concurrent edits need isolation; read-only review needs none.
- A worktree is filesystem isolation, not a new outcome or workspace.
- When refs must be preserved or pruning is not allowed, skip the helper: run `git fetch --no-prune origin` and `git worktree add -b <branch> <path> <base>` from the authorized base, and install dependencies only if the task needs and permits it.
- Never edit the primary checkout, overwrite another task's changes or clean up refs as a side effect.

<a id="coordinate-delivery"></a>
<a id="builds-delivery-details"></a>

## Build role duties

These rules are mandatory for delivery preparation and handoff.

The build role owns build and release validation, integration, publication, installation and installation recovery. It serializes writes to `main`, interface publication and installation lifecycle state.

- **Source defects stay with their owners.** Feature and CI owners keep implementation and unrelated CI triage. Send them exact evidence and acceptance checks, keep only a linked delivery dependency naming the defect, its owner and the condition for resuming, then verify the returned fix. The delivery queue never becomes broad implementation or a general make-CI-green project.
- **Batch and reuse.** Batch compatible deliveries. Reuse verified evidence while the source and relevant inputs are unchanged; rerun affected checks when they change or a failure is unresolved. Never skip, disable or weaken a required check.
- **Keep independent work moving.** Unrelated server CI, daemon or recovery work does not hold ready interface delivery unless an exact applicable gate requires it. Record that gate and what clears it.
- **Report three revisions separately:** published source, served interface and installed daemon. `main` can move before installation, and a static interface can publish without a daemon restart. Preserve deployed ancestry and every existing CI, restart and approval gate.

### Standing delivery authority

An instruction to ship authorizes the routine implementation, validation, integration, publication and installation steps its level covers. The build role chooses scheduling, batching, evidence reuse and ordinary recovery within that scope. Carry recorded authorization across phases and handoffs; do not ask the owner again because work reached a new phase or a different worker took it over.

- Settle technical uncertainty with source, evidence and proportionate validation. A review finds defects, unmet acceptance checks and applicable existing gates; it does not create a new permission requirement. Keep technical checks, owner decisions and the lifecycle workflow's recorded approvals distinct.
- Ask the owner only when existing authorization leaves a consequential decision open: a material change of outcome, an irreversible action outside scope, or an exception to an explicit restriction. Prepare the concrete action and its consequences first, name the exact decision, combine related questions and never repeat one that is awaiting an answer.
- Explicit holds, access boundaries, resource limits and tracked approvals stay binding. A general instruction to proceed does not remove them.
- The build role has a standing responsibility to advance authorized deliveries, each with a finite goal and acceptance checks. A blocked dependency pauses only the work that depends on it; continue other authorized work and resume when evidence clears it. An empty queue is idle, not permission to invent work, and an owner pause stays a pause. Record blockers with what clears them, and report verified delivery, not repeated preparation summaries.

### Install the moment work is ready

Once review is complete and failing checks are classified, the build role proceeds immediately within the [authorized delivery order](#delivery-order). Waiving or deferring a non-required or pre-existing CI failure, and choosing when to install, are its calls, not owner questions. A time window from another thread, such as a renewal guard, excludes only that window: never defer ready work to after it, to a later date or to the next batch. Before ending a turn, list green but unmerged pull requests, ready but unsubmitted installs and queued work whose owner has gone quiet; act on each or record the rule that forbids acting now. A lead that schedules its next step for another day is stalling; ask it to start now unless a named external event blocks it.

### Keep progress visible

Before any wait longer than a few minutes, say what is being watched, when it started, how long it usually takes and what ends it, and report when it overruns. Complete delivered checklist items after each install receipt. Mark an item blocked only when it is stuck, with the reason and what clears it; work waiting on another owner names that owner and stays in Review.

Preview from the task checkout with a dev server or the managed preview helper, never a web export or release build. Run heavy validation through the [heavy-job queue](development.md#heavy-job-queue) and follow [Check your work](../AGENTS.md#check-your-work); do not run a full suite just for a handoff.

## Bounded delegation and workspace ownership

A workspace is an outcome and its ownership, not a worker slot or a checkout.

- When delegation is authorized, choose bounded subagents for implementation and independent review within existing permissions, presets, budgets and enforced capacity. There is no fixed lane count. Reuse suitable available agents, and give each an exact scope, file ownership, acceptance checks and return conditions. Reviewers are independent of the author. Choose each worker's provider, model and reasoning level with the [model and role guidance](model-roles.md), and record what you learn there.
- Children stay in the builder's workspace: omit `workspaceId` when creating them. Concurrent editing worktrees need no extra workspace tabs, and read-only reviewers need neither a workspace nor a worktree.
- Agent capacity is not build capacity. Run heavy builds through the [heavy-job queue](development.md#heavy-job-queue).
- Route work to its existing owner workspace. A new workspace needs a distinct outcome with no existing owner and an explicitly authorized split.
- Delegation never grants integration, publication, installation or lifecycle authority.

## Keep work bounded and recommend splits early

Reassess scope at the first substantial expansion or handoff, and at least once per working day. Propose a split or optimization early when outcomes need different owners or dependencies, two checkpoints in a row add prerequisites without closing acceptance, or a day passes without a reviewable result.

- Route work to an existing feature or CI owner before proposing a new thread or workspace. Ask the owner only about consequential tradeoffs, scope changes or workspace placement that authorization does not settle, with a recommended choice and its effect, and keep working on independent tasks meanwhile.
- A proposal states what is prepared versus installed, the smallest complete path, concrete blockers, a finish line and acceptance checks. It does not authorize new agents or workspaces.
- An approved split carries source, evidence, failed attempts, decisions, checklist state, file ownership and delivery constraints. A handoff is not implementation completion.
- Keep one authoritative task per outcome. Reconcile duplicates against source, evidence and ownership, and keep links to transferred dependencies and unfinished acceptance.
- Record deferrable debt in one deduplicated GitHub issue at Level 3 or higher, or list it in your report otherwise, and return to the task without widening the delivery to fix it.
- An owner's report of successful everyday use is acceptance for that behavior. Do not hold it open for an extra synthetic test or monitoring, and do not widen acceptance or add infrastructure without showing it is needed.
- Archive only explicitly authorized threads, after reconciling their outputs and remaining ownership. An idle or finished worker is not permission to archive. See [Archive requests](../AGENTS.md#archive-requests).

## Handoff contract

A handoff names the receiving owner and keeps that owner's workspace. Send the build role the branch, head commit, checkout path, checks and evidence, intended outcome and authorization level (3 or 4). Use the installation’s assigned coordinator and check the installed `installation-maintenance` skill for request permissions. A container agent that cannot reach it puts the same details in its Host handoff. Include these fields in a private handoff or task metadata, with no secrets:

| Field                       | Required content                                                                                                                                                     |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Outcome and owner           | Requested result, current owner, receiving owner, existing workspace and exact file ownership.                                                                       |
| Source                      | Repository, branch, base and head commits, worktree location, exact patch and any uncommitted or untracked work.                                                     |
| Evidence                    | Checks run, results, source and input bindings, retained log or receipt locations, and what remains unverified. Identify unchanged evidence suitable for reuse.      |
| Failed attempts             | What was attempted, exact failure evidence, conclusions and exhausted approaches so the receiver does not repeat them blindly.                                       |
| Holds and authority         | Current authorization, owner decisions, approval and restart holds, cancellations, access limits and unresolved questions. A handoff grants no additional authority. |
| Acceptance and dependencies | Passed and remaining checks, upstream defect links and owners, concrete blockers, resumption conditions and the next bounded action.                                 |

The receiver reconciles the handoff with current source and evidence before continuing. Worker completion or transfer does not complete integration, publication, installation or unfinished acceptance.

<a id="while-builds-owns-delivery"></a>

### While the build role owns delivery

Keep the wait on your checklist: hold an item such as "Build role merges and publishes the change" in Review, owned by the build role, with what you are waiting for. Mirror the steps it reports as checks and update them after each report. Complete the item only after you have verified `main` and any authorized publication or installation yourself, and keep a separate pending item for that verification.

## Shared dependency installs

`node scripts/install-dependencies.mjs` installs a checkout's dependencies; task worktrees and `paseo.json` workspace setup use it, and web builds use its library with `--mode build`.

- **macOS** keeps one complete install per lockfile under `~/.cache/vorteo-dependencies` and clones it into each checkout with APFS copy-on-write (`cp -c`). Each checkout gets its own `node_modules`, so workspace links resolve inside it and edits never reach another checkout. The cache keeps the four most recent installs.
- **Linux, including Dev,** runs `npm ci` without the cache: copying a 5.6 GB cache onto Dev's shared folder was no faster (measured 2026-11-08). Installs preload `scripts/lib/cp-sync-js.cjs`, because Node's native `fs.cpSync` directory copy fails with EACCES on Dev's virtiofs mount and `@shopify/react-native-skia`'s postinstall uses it.
- The cache key covers the lockfile, every workspace `package.json`, `.npmrc`, the Node and npm versions, the platform and the install mode; worktree mode also covers dependency patches. A miss runs `npm ci` and saves the result; a failed clone falls back to `npm ci`. Other platforms and `VORTEO_DEPENDENCY_CACHE=0` always run `npm ci`.
- With `--queue` (task worktrees and workspace setup), a full `npm ci` waits for the [heavy-job slot](development.md#heavy-job-queue) unless it already runs in a heavy job or as the build role (`VORTEO_BUILDS=1`). Installer, coordinator, web build and live dev installs never queue, because they can run while the build role's gate holds the slot.
- Do not replace this with one symlinked `node_modules`: Node resolves symlinks to real paths, so every workspace import would load from one checkout.

<a id="publish-to-main"></a>

## Deliver to `main` through a pull request

Every change reaches `main` through a pull request, including the build role's integrations and upstream Paseo merges. The pre-push hook refuses direct pushes to `main` for everyone, and the [GitHub rulesets](release.md#github-rulesets) enforce it once applied.

```sh
node scripts/publish-main.mjs [--no-merge] [--pr <number>] [--delete-branch] [--title <text>] [--body-file <path>] [--dry-run]
```

The build role runs it from a clean integration checkout on a named branch. It refuses local changes, `main`, a detached HEAD, a missing Gitleaks binary and a ruleset without required checks; a branch behind `origin/main` is fine. It then:

1. Pushes without force and opens the pull request, or reuses the open one. Every call names the repository, because `gh` in this fork otherwise targets upstream Paseo.
2. Refuses a pull request GitHub reports as conflicting (`CONFLICTING` or `DIRTY`): merge `origin/main` into the branch, resolve, commit with a change fragment and run it again. It checks [who may merge](#who-merges) and waits for the required checks in [`.github/rulesets/main.json`](../.github/rulesets/main.json) on the exact head commit. Only success passes; a failed or neutral run stops it, and a cancelled run gets a few polls for its replacement. A skipped `format`, `lint` or `typecheck` counts only when `changes`, whose path filter decides those jobs, passed on the same commit, and is reported as skipped, not as validation. Any other skip fails.
3. Rechecks review and conflicts, then merges with a merge commit pinned to that head (`--match-head-commit`). Without a merge queue it refuses a pull request that is behind `main`: merge `origin/main` into the branch and run it again. When the checked-in ruleset has a merge queue, it instead enqueues the pull request with `enqueuePullRequest`, `expectedHeadOid` pinned to that head. It waits up to six hours for the merge, printing queue position; `--pr <number>` resumes waiting without enqueueing twice. It refuses if the pull request closes, its head moves or it leaves the queue unmerged, and finally proves `main` contains the merge commit and the head.

The branch is kept by default, so recovery branches and preservation holds survive delivery. `--delete-branch` deletes it after a verified merge if it did not move; a failed deletion is reported without undoing the merge. `--no-merge` opens the pull request and stops. `--pr <number>` merges an existing pull request.

**Why merge commits.** An installation installs its own commit before it is pushed. A merge commit keeps that exact commit in `main`, so ancestry proves the installed source is published; squash or rebase would not. The merge queue tests a merge group of `main` and the queued pull requests, then fast-forwards `main`, so a branch never needs `main` merged in just because `main` moved. Only release preparation changes the version, so two concurrent preparations conflict at the top of the changelog; change fragments are separate files, so clean merges keep them all.

Required checks are a floor. They never replace the build role's integration and release checks, independent review, rollback plans or installation acceptance, and a merge is not an installation. A rollback plan that installs an older daemon names its preparation; for model gateway accounts that is removing them first (see [removal and rollback](execution-installation.md#removal-and-rollback)).

### Delivery order

- **Level 3** merges source to `main` without installing it.
- **Level 4 on an installation used to develop Vorteo:** integrate, validate, install, accept the install, then merge the same day. Host threads [deliver Lab interfaces directly](#deliver-in-live-dev-mode). The build role uses guarded static publication for Reliable interfaces. Neither requires a restart. Daemon and protocol changes use the tracked lifecycle workflow and its approval. If `main` moved meanwhile, deliver the installed commit as is; merge `main` into the branch only when GitHub reports a conflict.
- **An installation that follows a release channel**, such as production, installs only [tagged releases](release.md#vorteo-releases) through the same tracked approval.

### Who merges

- **This installation's own work:** a same-repository pull request authored by the GitHub account the build role runs as merges once required checks pass and no change request blocks it, when that account is the personal repository owner, a verified active owner of the organization or a delegated approver. GitHub does not let an account approve its own pull request, so no approving review is required.
- **Everything else,** including fork pull requests and branches pushed by other accounts, waits for the owner or an explicitly delegated approver to approve its exact head while still holding write access, confirmed through GitHub's permission API. Delegates are listed in [`.github/delivery-approvers.json`](../.github/delivery-approvers.json), read from the base branch; add one only at the owner's explicit request. Write access alone never delegates approval. Approvals from the account the build role runs as do not count, because agents share its token. While that account is the owner's, the owner merges contributors' pull requests or a delegate with a separate account approves them.
- **Change requests** from a reviewer with write access block every merge until that reviewer approves or the review is dismissed; each reviewer's latest decision counts. The check runs again just before merging, but GitHub enforces no review gate, so a review submitted seconds before the merge can be missed.

### Parallel branches and change fragments

Ordinary commits change neither the [Vorteo version](release.md#vorteo-versions) nor the top of the changelog or inventory; each adds a [change fragment](release.md#change-fragments). Branches therefore conflict only where they change the same code or around a release preparation. Deliver without merging `origin/main` first; when GitHub reports a conflict, merge it, resolve, keep every fragment and commit. The build role integrates a contributor's branch, on its own branch, only after the owner approves that pull request, as above or by an explicit request in the owner's own words naming it. That keeps the contributor's commits, and GitHub marks their pull request merged.

## Deliver to the Host

The Host updater installs only source that descends from the installed release and folds in published interface records. Build the update from the installed source, then merge `main`:

```sh
node scripts/prepare-host-delivery.mjs --checkout <delivery-dir> \
  --source-repo <installation source repository> --installed <installed commit>
```

Read the installed commit from the current release's activation record and the source repository from the installation's update request, and keep these paths out of Git. Each run takes one step: reset a new checkout to the installed commit, or start the next merge of a newer installed release, a published record or `main`. Release-note conflicts keep both sides, and manifest conflicts that differ only in Vorteo version strings keep the installed side; resolve anything else yourself. Finish each merge with `npm run version:vorton`, a change fragment if the merge brings none, and a commit, then run the script again until it reports ready. Install with the installation client, then deliver the same commit to `main` the same day: a Host that runs ahead of GitHub blocks the next update from `main`.

## Restart control path

The build role submits and follows restart and installation requests; other threads hand their work to it. The non-negotiable rules are in the [agent guide](../AGENTS.md#required-restart-control-path).

- **Approval.** With the owner's full maintenance delegation active, a fresh Host-credential request is approved after its thirty-second cancellation window unless its exclusion list names the operation (today: agent instruction and guardrail edits, snapshot restore and source upgrade rollback, and accounts and credentials); each capability's `ownerApprovalRequired` reports this. Otherwise, a target with saved automatic maintenance permission and `ownerApprovalRequired: false` approves Host-credential restart and source-update requests for Host and Dev. Dev-credential requests and batches with a Dev contribution still need the owner's button. Observe the recorded decision instead of asking for a click or chat approval. Never enable the policy yourself, impersonate a Host requester, move Host credentials or treat automatic approval as coordinator or supervisor maintenance authority.
- **Submitting.** Prepare and submit required requests for authorized work without asking in chat. Give the exact review link and a short description of the target and interruption to whoever decides: the installation lead when the owner has delegated approvals, otherwise the owner. That decision in Installation controls is the approval; continue when it is recorded. Only the delegated installation lead approves for the owner, within its recorded grant. A changed source, plan or request revision needs its own approval.

### Front doors

Every new installation lifecycle or settings operation ships, in the same change, with an agent request command in `scripts/installation-agent.mjs`, delegated admission under the full maintenance grant through the shared exclusion list in `delegated-admission.ts`, and live status with Cancel in Installation controls. Never ship an owner-only operation to convert later. The front-door test fails when an owner route in `front-door.ts` lacks an agent command, an exclusion or a pinned entry. Read-only views, owner sessions, grant management and release upgrades are pinned exemptions. The pinned gap list of existing owner-only operations only shrinks; a new route never joins it.

Operations that change the installation get a pending request with the thirty-second window and Cancel. Read-only or non-disruptive actions, such as a safety snapshot or helper recovery verification, get an immediate door: the grant is checked at the call and the receipt appears under **Agent actions** in Installation controls. The test refuses an immediate door for any handler that restarts, installs or changes configuration.

Every Host or Dev daemon restart, supervisor replacement and preparatory finish-turns hold uses the coordinator's tracked lifecycle workflow, visible in the sidebar and Installation controls with live status and owner cancellation before dispatch. Never call drain or restart RPCs directly, use launchctl, supervisorctl, Docker restart, kill or a private polling loop, or create an invisible hold. Chat approval, a plain daemon request or an untracked service operation never substitutes. When the workflow cannot represent an operation, including coordinator or supervisor maintenance, report the gap and build and validate the managed workflow first; never substitute a worker restart or fabricate a receipt. Instruction changes alone do not add coordinator reload support.

### Source updates

For daemon or protocol deployment, check the maintenance client's `capabilities` and submit `request-restart --target host|container-daemon --update` for each affected target: Host installs its daemon and shared interface, Dev its daemon in the existing container. Validate before submitting, keep contribution receipts and wait for the recorded approval. Prefer guarded static publication for interface-only changes; if that is unavailable here, use the Host source updater before calling delivery blocked, and explain that approval installs the Host daemon, restarts the Host and publishes the interface. A plain restart does not install code. Hand off only when both routes are unavailable or concretely refused, with the observed failure. Preview-only requests stop at preview delivery.

## Deliver in live dev mode

When an installation's Delivery mode is Live dev, the owner's browser runs the Host's live checkout (`live/main`), so interface delivery changes that checkout instead of publishing. Use `node scripts/live-dev.mjs`; see [live dev mode](live-dev-mode.md).

- **One-off tweaks:** `claim --by <thread> <files>`, edit in the live checkout, check the browser, then `commit --by <thread> -m <message>`. Commits run the hooks and write the change fragment from `--note` or the message. `release` drops an abandoned claim.
- **Task branches:** validate in your worktree, then `promote <branch> --by <thread>`. It refuses while the live checkout has uncommitted edits and aborts on conflicts without changing anything.
- **Main:** the build role publishes `live/main` to `main` through a pull request the same day, then runs `sync` to merge `main` back.
- **Daemon and protocol changes** still use the tracked lifecycle workflow. Gate interface work on daemon capabilities, because the live interface can run ahead of the installed daemon.
- **Status and self-healing.** `status` shows the branch, how far it is ahead of `main`, claims, uncommitted edits and unread browser `consoleErrors` from Metro's live-dev log. Check it before and after you edit. Whenever `consoleErrors.unreadCount > 0`, run `node scripts/live-dev.mjs console-errors`, claim and fix every reproducible error, verify tests and Fast Refresh, and acknowledge with `--ack`; see [live console errors and self-healing](live-dev-mode.md#live-console-errors-and-self-healing).

## Archive a task

```sh
node scripts/archive-readiness.mjs [worktree] [--installed <commit>]
```

It passes when the worktree has no uncommitted or untracked files and every commit is on `origin/main`, including commits that arrived by cherry-pick, rebase or squash. Pass `--installed` for work that must be running. Exit 0 is ready, 1 is blocked with reasons, 2 means the check could not run. When it passes and the completion criteria hold, end your report by offering to archive, and archive only when the owner asks. The check does not grant permission or replace inspecting the workspace's threads and preserving unrelated work.

## Clean up worktrees

```sh
node scripts/worktree-cleanup.mjs [--apply] [--idle-hours 24] [--prune-missing]
```

Without `--apply` it only reports. It removes a worktree only when the archive check passes and its index has been idle for the window, then deletes the branch if all its work is on `origin/main`. It keeps dirty, unpublished, recently used and protected-branch worktrees, and those locked for any reason other than Vorteo's own task lock, which it lifts only to remove the worktree and restores if Git refuses. Worktrees from other environments, such as Dev, look missing from here and stay unless you pass `--prune-missing`; a locked worktree whose directory is missing stays even then. Run `--apply` only on worktrees your task owns or with the owner's approval.

To see what could be freed, run the storage report. It removes and changes nothing, has Git write nothing and does not fetch, so "merged" means merged as this machine last fetched it:

```sh
npx tsx --conditions=source packages/server/scripts/storage-report.ts [--measure] [--minutes 10] [--idle-days 7] [--repo <dir>] [--home <dir>] [--json]
```

For each worktree of the Host's projects it says whether it is clean and merged, when it was last used, which threads worked in it and the one reason it must stay. It reads saved records, so it cannot see open terminals, or a thread that works in a worktree from another folder unless that thread made the worktree.

The report is stricter than the cleanup script, because it also decides what the Host may remove without asking anybody:

- **Merged** means that every commit is on the remote main branch. Work that arrived by squash or cherry-pick stays here; the cleanup script still recognises it.
- **Clean** also means no build output (`build`, `dist`) and no logs, because people keep files of their own there. Installed packages and tool caches do not count. A folder with a `CACHEDIR.TAG` does not count either.
- **Made by Vorteo** needs a record from when the worktree was made: Vorteo's marker with the server ID of this installation, or the ID of one of its threads, which `scripts/task-worktree.mjs` writes. Vorteo's lock is no proof, because `scripts/worktree-locks.mjs` also puts it on worktrees made by hand. A marker without this installation's ID is none either, because every installation that shares the repository can read it. Worktrees made before both IDs were written, on 2026-12-24, stay.

`--measure` also counts files and adds up sizes, with `node_modules` apart, and totals conversation files and saved step output of runs. That walks the disk, so nothing runs it by itself. It runs at low priority, two walks at a time. The whole report ends after `--minutes` or on Ctrl-C with what it has by then, and names what it did not look at. Worktrees with the same installed packages share one walk. Their file count is real, because every copy has all its files. Their size is an upper bound: Vorteo clones installs on macOS, so several worktrees can use the same disk blocks, and local Time Machine snapshots hold deleted files until they expire.

The Host can remove merged worktrees by itself. This is off unless its configuration file says so, and is read at startup:

```json
{ "daemon": { "removeMergedWorktrees": { "enabled": true, "idleDays": 7 } } }
```

Once an hour it removes the worktrees the report lists as removable, and keeps their branches. It also keeps a worktree with an open terminal or a loaded thread in it, or with a terminal that was closed within the idle days. It knows only of terminals it saw while the setting was on. A thread that is only hidden still counts as listed; archive it to release its worktree. It removes nothing while its list of projects or workspaces, or its terminals, could not be read.

A removal holds the lifecycle lock of every workspace that was opened on the folder. The folder first moves to `<folder>.vorteo-removing`, where everything is checked again from the start, twice, and Git deletes it right after the second time. If anything speaks against it, or Git refuses, the folder moves back. Vorteo's lock stays on until the folder is gone.

If the Host stops in between, it brings the worktree back when it starts again, from its notes in `worktree-removals/` in its home. Nothing is deleted by that; the next look decides anew, with every check. If the deletion had begun, missing tracked files are restored first, and only with the setting on. With the setting off that folder stays as it is and the log names it; turning the setting on brings it back at the next start. Before it changes anything, the Host checks that the folder is the one it set aside and that Git still has it there. If anything does not fit, for example because another folder or a link is in either place or Git no longer knows the worktree, the folders, Git's entry and the note all stay as they are and the log names them.

The Host's log names each removed worktree with its branch, commit and what was checked. To bring one back, run `git worktree add <dir> <branch>`.

An older daemon does not start with this setting in its configuration, so remove it before going back to an earlier version. If a `.vorteo-removing` folder is left then, move it back and run `git worktree repair <folder>`.
