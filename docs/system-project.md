# Vorteo System project

Every Vorteo daemon keeps one protected project named **Vorteo System**. It is where you evolve your own Vorteo installation: its root is the checkout the installation was built from, so new workspaces branch from the code that is running. It also holds the installation's standing upkeep workspaces, Vorteo :: Mechanic and Vorteo :: Builds. The daemon creates it at startup, so existing installations get it with their next update and new installations get it on first start.

In the sidebar it is an ordinary project. It shows the Vorteo mark until you pick another icon, sorts and drags with your other projects, and offers new workspaces like any other. Its menu keeps **Remove project** disabled and says why, and its settings explain what it is.

## Layout

The Home Host daemon owns the Vorteo System project (and any legacy Dev daemon keeps a separate registry until migrated to Workers). Everything lives under `$PASEO_HOME/system`:

| Path              | Purpose                                                                                               |
| ----------------- | ----------------------------------------------------------------------------------------------------- |
| `vorteo/`         | Project root when `source.checkout` is unset. Empty until you set up Vorteo source, then a git clone. |
| `runners/<role>/` | Working folder of each system-managed workspace.                                                      |
| `system.json`     | Optional install-local settings, described below.                                                     |
| `state.json`      | Daemon-owned record of the Optimizer and Builds agents and the Optimizer heartbeat. Do not edit it.   |

On the Host, `$PASEO_HOME` is outside every guest-writable mount, as the [execution installation](execution-installation.md) rules require.

## What the daemon manages

The startup step in [`ensure-system-project.ts`](../packages/server/src/server/system-project/ensure-system-project.ts) runs after the registries load and before reconciliation. It creates the folders, finds the project by its daemon-owned marker (record IDs stay random), and creates any missing workspace from the role list in [`manifest.ts`](../packages/server/src/server/system-project/manifest.ts). Running it again changes nothing. A fault is logged and never stops the daemon.

| Role                  | Environments                 | Notes                                                                                                      |
| --------------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `optimization-runner` | Host, single-daemon installs | Title **Vorteo :: Mechanic**. Runs on the Home Host and covers installation upkeep and connected Workers.  |
| `builds-runner`       | Host, single-daemon installs | Title **Vorteo :: Builds**. Uses configured `source.checkout` when present, else `runners/builds-runner/`. |

When a role leaves the list, its workspace keeps its history and becomes an ordinary workspace you can archive. Nothing is deleted. If more than one System project exists, the daemon keeps the oldest and logs the others for review.

System-managed workspaces are always protected. The registries refuse to archive, remove, move, rename or unprotect them, and refuse to rename, archive or remove the project, whichever client or tool asks. A finished thread in a system workspace can be archived on its own, which keeps its history retrievable; the workspace stays protected. A running thread, one a standing schedule still targets, or one bound to Factory is refused until that clears. Deleting a thread in a system workspace stays refused, so its maintenance history is never removed. Pinning, labels and unread state still work.

The project keeps its own key, `system:<serverId>`, whatever checkout backs it, so it never merges into another project's group. Its root follows `source.checkout` on every start, so a renamed or newly configured checkout takes effect after a restart.

## The Optimizer

The Vorteo :: Mechanic workspace holds one agent, the Optimizer (titled **Mechanic** when the daemon creates it), that keeps the installation healthy and efficient. It establishes a browser-to-Host network baseline on every installation and checks it at least daily through the existing heartbeat, distinguishing direct LAN paths from Tailscale relay fallback. See [installation network checks](network-connectivity.md) for diagnosis, privacy and acceptance. It reviews Host daemon and Worker health and logs (plus any legacy Dev container until retired), disk use of Vorteo state, stale workspaces and archived ones that still take space, failing provider connections, quota pressure, available Vorteo updates and settings that need attention. It reports each finding as a checklist item set to review, asks with open questions when you must choose, and ends each review with a journal entry. It never changes, restarts, updates, deletes or archives anything on its own: it acts only on an action you approve in its thread. Its standing instructions ship in [`optimizer-charter.ts`](../packages/server/src/server/system-project/optimizer-charter.ts) and become the agent's system prompt. When Factory is turned on for this project, its Mechanic role adopts this agent and replaces those instructions with the Mechanic charter; see [Factory](factory.md).

The Host daemon, or a single-daemon install, creates the agent once a provider is usable: at startup when one already is, otherwise when the provider list or settings change, for example after you connect your first account. Usable means enabled and ready on that daemon, with a working sign in when the daemon reads usage for the provider, as it does for Claude and Codex. Signed-in connections come first, and the installation's default provider leads. The agent launches with that account's default workflow, or the default local profile for the provider, or the provider's own defaults when neither exists or the profile cannot launch. It starts in the provider's default permission mode, so any command that needs approval asks you first. Without a usable provider the daemon does nothing and raises nothing. Legacy Dev containers create no Optimizer.

Creating the agent also runs the first review. The daemon then adds a heartbeat named **Optimizer review** that sends the agent a review prompt daily at 09:00 in the daemon's time zone. Each review is a turn in the Optimizer thread, so its usage shows there, and the heartbeat appears in Schedules, where you can change its cadence, pause it or delete it.

The daemon records the agent and heartbeat in `system/state.json` before the first prompt runs and labels the agent `vorteo.system-agent`, so restarts never create a second one. An agent you archive or delete stays that way, and the heartbeat ends with it. A damaged `state.json` stops the daemon from creating anything until you fix or remove it; removing it lets the daemon look for the labelled agent before it creates one.

## Builds

The **Vorteo :: Builds** workspace (`builds-runner`) holds the installation's sole serialized lifecycle owner, alongside **Vorteo :: Mechanic** under **Vorteo System**. Like Mechanic, it is protected, cannot be archived, renamed, moved or unprotected, and supports `system.json` adoption (`"adopt": { "builds-runner": "<workspaceId>" }`) so an existing Builds workspace keeps its history, checklists and threads. When Factory already runs a Builds workspace in **Vorteo System**, the daemon leaves it alone: it neither adopts it nor creates a second one, and logs that once per start. A workspace named under `adopt` in `system.json` is still adopted. After Factory is turned off for the project, the next start adopts a workspace titled **Vorteo :: Builds** if exactly one exists, and otherwise creates a new one. When `source.checkout` names a valid git checkout, its working folder follows `source.checkout` on startup; otherwise it falls back to `$PASEO_HOME/system/runners/builds-runner/`.

To avoid unasked token spend outside Factory, the daemon never schedules a cron heartbeat for Builds and never sends an initial prompt on bootstrap. It creates one idle top-level **Builds** agent (`vorteo.system-agent: builds-runner`, with no parent agent) only when `source.checkout` is configured and a primary connection is usable, with standing instructions from [`builds-charter.ts`](../packages/server/src/server/system-project/builds-charter.ts) referencing `AGENTS.md` and `docs/task-delivery.md`. The created agent is recorded in `system/state.json` (serialized with Mechanic's writes) so restarts never create duplicates. When Project Factory is turned on for **Vorteo System**, `factory-builds` adopts this standing Builds agent and workspace (or reuses the standing workspace if no system agent was created yet) while keeping its system membership intact.

## Your own workspaces

Workspaces you create in the project are ordinary: rename, move and archive them freely. Use them to tailor your installation. A change reaches the running daemon only through the reviewed source update for your installation, which builds a new release and needs your restart approval. Never edit a running release folder.

## Set up Vorteo source

When `source.checkout` names the installation's checkout, there is nothing to set up, and the daemon refuses to clone. Otherwise the Maintenance settings card offers **Set up Vorteo source** when the host advertises `systemProjectSource`. The daemon clones the repository named in `system.json` into `vorteo/`, checks out a `local` branch at the configured ref, and adds a **Vorteo source** workspace you can branch from. It clones only from `system.json`; a request cannot name another repository. It refuses a folder that already has files and clears a failed clone so you can try again.

Point `ref` at the commit your installation was built from, so your changes apply cleanly to its next source update. On a Host, that commit is in the current release's activation record.

## Settings file

`system.json` is optional and read only by daemons that support the System project. It stays out of `config.json` because that file's schema is strict, and an older daemon would refuse to start with an unknown key after a rollback.

```json
{
  "adopt": { "optimization-runner": "wks_0123456789abcdef" },
  "source": { "checkout": "/path/to/vorteo" },
  "absorb": {
    "projects": ["prj_0123456789abcdef"],
    "workspaces": ["wks_0123456789abcdef"]
  }
}
```

- `adopt` moves an existing workspace into a role, by exact ID, the first time that role has no member. The workspace keeps its ID, threads, journal, checklist and schedules. Existing threads keep their own working folder; new threads start in the role's folder. Archived, Factory and already-assigned workspaces are refused, and a fresh workspace is created instead.
- `source.checkout` is the working checkout the installation was built from. When it is a git checkout, it becomes the project root and new workspaces are its worktrees. Otherwise `source.repository` and the optional `ref` name what source setup clones.
- `absorb` folds existing projects and workspaces into the System project, by exact ID. Every workspace of a listed project moves, archived ones too, keeping its ID, folder, threads and history. A listed project left empty is archived. Factory and system workspaces are skipped. Moved workspaces stay ordinary, and later starts find nothing left to move.

An invalid file is logged and ignored.

Installers write `source.checkout` for you. The Host installer records the checkout it runs from, with the installed commit as `ref`. `configure-dev-updates` records the same checkout for the Dev daemon, translated to the path the container sees through its bind mounts, and skips with a reason when no mount shares it. For an existing installation, or after the checkout moves, run `node scripts/install-execution-host.mjs configure-system-source --root <installation-root> [--checkout <path>]` from the checkout. It updates both files, keeps every other key, refuses a damaged file, and takes effect at each daemon's next start.

## Compatibility and tests

Workspace descriptors carry optional `projectSystem` and `systemMembership` fields, behind the `systemProject` and `systemProjectSource` capabilities ([compatibility rules](protocol-compatibility.md)). Older clients see an ordinary protected workspace.

Test daemons start without the project so fixture counts stay exact. Server tests opt in with `systemProjectEnabled: true`. Browser specs pass `PASEO_SYSTEM_PROJECT=1` in their daemon environment. Coverage lives in [`packages/server/src/server/system-project/`](../packages/server/src/server/system-project/).

## Limitations

- Single-daemon installs have no installer, so they keep the `vorteo/` folder unless you set `source.checkout` yourself.
- Because the checkout lives in a folder the Dev container may share, the container can write to the Host System project's files. Source still reaches the running daemon only through a reviewed update.
- The Vorteo source clone does not follow later updates yet. After an update, move its `local` branch to the newly installed commit yourself.
- The Dev container's project has no system-managed workspace until monitoring ships its collector.
- The Optimizer reports and recommends only. Threshold alerts and cheap collectors belong to a Monitoring role that has not shipped yet.
