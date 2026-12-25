---
name: paseo
description: "Operate Vorteo via MCP or CLI: projects, workspaces, scripts, agents, checklists, schedules, heartbeats, media attachments, and plans."
---

Vorteo is a remote daemon that manages coding agents and terminals. Control it through MCP tools or the CLI.

In this fork, daemon commands, provider credentials and project paths belong to the container. Use the checkout's `docs/docker.md` for installation and lifecycle operations. Host Docker administration belongs to the operator; never mount the Docker socket into the agent environment.

## Reference guides (read only what matches the task)

- [Plans, handoffs, and installation delivery](references/plans-and-delivery.md) — formal planning, carrying approved plans into new threads, and Lab, Host, and Worker installation updates.
- [Media previews and question attachments](references/media-and-questions.md) — inline audio/video Markdown links and `update_questions` option `media` payloads.
- [Connected hosts, projects, and CLI semantics](references/hosts-and-cli.md) — remote `serverId` orchestration, CLI project registry, and `paseo` CLI equivalents.

## Workspaces

**`create_workspace`** — create a workspace independently of any agent. Required: `isolation` (`local` or `worktree`). Worktree isolation supports `mode: "branch-off" | "checkout-branch" | "checkout-pr"`: use `branchName`/`baseBranch` for a new branch, `branch` for an existing branch, or `prNumber` plus optional `forge` for a change request. Use `path` for a local directory or source checkout and `projectId` for the owning project; when no path is supplied, a worktree may resolve its source from `projectId`. Without `projectId`, a local folder joins the deepest registered project that contains it; a checkout of your project's own repository and a folder inside one of your project's worktrees stay in your project, and a git repository root inside a plain directory project becomes its own project, as does any folder no project contains. Set `newProject: true` to register a local folder on this host as its own project explicitly. An archived project's root is refused; pass `projectId` instead. `worktreeSlug` controls the managed path. Returns the workspace descriptor centered on `workspaceId`.

`background: true` hides a workspace from default lists and the sidebar while its contents remain durable and accessible; omit `background` to inherit your current workspace’s value (false without a caller), and override it only when the user explicitly asks.

Choose `baseBranch` explicitly: `origin/main` selects the remote-tracking branch; `refs/heads/main` selects local main. Bare `main` prefers local main when it exists, otherwise origin/main. Vorteo retains the resolved ref for workspace comparisons, even after rebasing the branch or changing its PR target.

**`list_workspaces`** — list active workspaces, excluding background workspaces unless `includeBackground: true`.

**`archive_workspace`** — `{ workspaceId, discardFiles? }`. Archives the workspace, its agents, and its terminals. Local directories remain; Vorteo removes an owned worktree only after its final active workspace reference is archived. It refuses, and names the files, when that would delete something that exists nowhere else, such as a `.env` file Git ignores. Ask the user before you retry with `discardFiles: true`.

- Never declare a code task ready to archive until all changes are committed, merged into the intended integration branch (`main` unless specified), and verified pushed to `origin` (report committed, integrated, published, and deployed status separately; an explicit archive of unfinished work preserves incomplete work without claiming completion).
- Before archiving, inspect staged, unstaged, and untracked changes, branch tip, and integration ancestry; preserve commits on a named branch and uncommitted files in a verified recovery artifact outside the removed worktree, recording recovery paths privately. Archive permission does not authorize publication.
- After archive, verify navigation returns to the empty New workspace page rather than a missing-workspace route.

**`rename_workspace`** — `{ workspaceId, name }`. Rename workspace.

## Workspace scripts

Configured `vorteo.json` or `paseo.json` scripts use the same supervised lifecycle from tools and the CLI (`paseo script ls|start|stop <name> [--cwd <path> | --workspace <workspace-id>]`):

- **`list_workspace_scripts`** — `{ workspaceId }`. Lists configured scripts with lifecycle, service port, proxy URLs, health, exit code, and terminal ID.
- **`start_workspace_script`** — `{ workspaceId, scriptName }`. Starts one configured script through Vorteo's managed launcher and returns its status metadata.
- **`stop_workspace_script`** — `{ workspaceId, scriptName }`. Stops a running script through its supervised terminal and returns the stopped status metadata.

Script proxy URLs and ports are local routing details. To show a running app to the owner or anyone else, load the **paseo-preview** skill and share only the verified Tailscale HTTPS URL its managed broker returns.

## Browser tools

`browser_*` tools (`browser_new_tab`, `browser_navigate`, `browser_snapshot`, `browser_click`, `browser_screenshot` and others) drive a browser through a host connected to your daemon. Tabs belong to your workspace; use the `browserId` that `browser_new_tab` or `browser_list_tabs` returns. Take a `browser_snapshot` before clicking or typing, because refs expire when the page changes.

- `browser_no_host` means no browser host is connected. On a Host or Dev daemon the host is a headless Chromium the daemon starts on demand when the owner enables it; elsewhere it is the desktop app. Report the gap; do not start a host yourself.
- `browser_denied` means the browser policy refused the destination. The headless host blocks this machine, private networks, tailnet names and the protected installation interface. Do not work around it.
- To check a local preview, run the workspace script and ask the owner to allow that exact `host:port` or the managed preview port range, or use a managed preview URL. Never point the browser at the protected installation interface or daemon ports.
- The headless browser starts with an empty profile and keeps no logins between restarts.

## Agents

**`create_agent`** — required: `title`, `initialPrompt`. Preferred: a saved `profileId` with `provider` left out, to follow the profile's model and account order. Optional: `provider` (`claude/opus`, `codex/gpt-5.4`, … when the job needs a manual model or account), `workspaceId`, `notifyOnFinish`, `settings` (`modeId`, `thinkingOptionId`, provider-specific `features`, e.g., `{ "fast_mode": true }` for Codex), `labels`. Returns `{ agentId, workspaceId, … }`.

Agent-scoped creation always creates your subagent (`notifyOnFinish` defaults to `true`; set `false` for explicit reporting or no callback). Omit `workspaceId` on your own host to reuse your workspace; on another host, list or create a workspace with that `serverId` first and pass both `workspaceId` and `serverId`. Placement never changes parentage; detach is a user UI action, and cross-workspace children remain your subagent.

**`send_agent_prompt`** — `{ agentId, prompt, activeTurnBehavior? }`. Follow-ups to an existing agent. Agent-scoped calls default to `steer` (falls back to `interrupt`), return a queued receipt immediately (delivering after two quiet seconds per recipient), and default `notifyOnFinish` to `true`. Top-level calls default to `interrupt`, return after dispatch acknowledgement, and have no parent callback. CLI accepts `--behavior steer|interrupt`.

**`update_agent`** — `{ agentId, name?, labels?, settings? }`. Runtime changes (`modeId`, `model`, `thinkingOptionId`, `features`).

**`list_agents`** — filter by `cwd`, `statuses`, `sinceHours`, `includeArchived`; set `includeBackground: true` to include agents in background workspaces.

**`archive_agent`** — `{ agentId }`. Interrupts if running, removes from active list.

## Agent profiles and provider discovery

**`list_profiles`** — named launch bundles configured by the human. Call this before launching a delegated agent and read every profile's `notes`. Launch a saved preset with `create_agent.profileId` set to its `id`, with `provider` left out so the profile's model and account order apply (set `provider` to an explicit `provider/model` pair only for a manual choice); the daemon freezes the preset's model, reasoning, features, instructions, and worker config for this task.

Start helpers from a saved profile by default: pass `profileId` and omit `provider`. A manual `provider/model` is always allowed when the job needs it; say why in the brief. With neither, `create_agent` uses the installation's default profile when the owner has set one in Settings → Profiles. If your launch instructions name a configured worker preset, use that exact `profileId` and `provider/model` pair — never substitute another profile or omit `profileId`. When a profile disables delegation, provider-native subagent helpers are also turned off so delegated work stays visible in Vorteo threads. If the installed `create_agent` schema lacks `profileId`, a preset launch requires a host update; do not flatten the preset into individual fields.

- **`list_providers`** — compact provider availability and modes.
- **`list_models`** — full model list for one provider (can be large; call only when needed).
- **`inspect_provider`** — compact capability/feature inspection (`provider`; pass `cwd` outside an agent-scoped session; optional draft `settings`). Only set feature IDs returned by `inspect_provider`.

## Schedules and heartbeats

- **`create_schedule`** — starts a new agent on a cron cadence. Pass `prompt` and `cron`. In an agent-scoped session, `provider` defaults to the caller's provider. Other calls require it. Pass an optional saved `profileId` to resolve the profile when each run starts. Other optional fields include `timezone`, `name`, `cwd`, `maxRuns` and `expiresIn`. Full list/inspect/update/pause/resume/run-once/log/delete surface.
- **`create_heartbeat`** — sends you a prompt on a cron cadence (`prompt`, `cron`; optional `timezone`, `name`, `maxRuns`, `expiresIn`) for reminders and babysitting in this thread. **`delete_heartbeat`** stops it; there is intentionally no update tool (delete and recreate to change).

## Waiting

When you create or prompt a subagent, `notifyOnFinish` defaults to `true` and reports completion, errors, or permission requests, including across hosts. Finish your turn and wait for that notification instead of polling. If you want an explicit reply with `send_agent_prompt`, have the sender check `list_hosts` for the recipient’s server before setting `notifyOnFinish: false`.

## Checklists, journals, and help

Follow the thread's system-prompt rules for `get_checklist`/`update_checklist` and `get_journal`/`append_journal`, and read [Plans, handoffs, and installation delivery](references/plans-and-delivery.md) for formal planning or Lab/Host delivery. For product questions, setup, logs, version problems, or troubleshooting, use the **paseo-help** skill.
