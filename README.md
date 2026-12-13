# <img src="packages/app/assets/brand/vorteo-color.png" width="48" height="48" alt="Vorteo icon" /> Vorteo (Vorton + Paseo)

- [Vorton](https://github.com/terran-labs/vorton) is an elegant visual control plane for AI operating systems and software factories.
- Vorteo extends [Paseo](https://github.com/getpaseo/paseo) for seamless Vorton integration. It also adds multiple Codex accounts, usage visibility, reusable profiles, task goals, cross-device message queuing, and a smoother ux. I've used it to build massive open-source projects such as [Freed](https://freed.wtf). I'm sharing it as open source to empower other OS devs with max agentic leverage and efficiency. Let's steer the course of history, together.

## Intelligent Frontier Account Pooling

Connect multiple Codex and Claude accounts and distribute tasks across them. See usage and reset windows beside reusable profiles that keep your model, reasoning, permissions and instructions together. When an account hits its limit, switch the thread to another account, even another provider, without leaving it; a marker shows where the model changed. See [launch presets](docs/agent-presets.md#quota-stops-and-explicit-successors).

<img width="800" alt="Vorteo environment and profile switcher" src="https://github.com/user-attachments/assets/b2489333-cb9a-4f2f-9d0b-8ee1c319923c" />

To add a device, open your installation's address on it and enter the owner password on the welcome page. Vorteo connects every environment for you.

After sign-in, the setup guide helps you choose an appearance, choose one detected Host provider, add projects from your Projects folder, including folders under it where agents have already worked, and review agent tools and skills. You can skip it and reopen it from **More > Show setup again** in the sidebar. Sign-in uses the existing installation connection controls, with supported Host-owned sharing to Dev. Use records the verified connection as primary on supported hosts; older hosts keep the choice only in the guide. You can skip provider selection and add more providers later in Settings. Finishing the guide does not verify account readiness. Device help includes the installation address and a QR code for opening the Vorteo PWA.

## Enhanced Security

- **Give agents room to work without handing them your whole machine.** The installer can build and start a local Dev container for your agents. This limits the damage an accidental destructive command can do to your host: agents can modify the container home and mounted projects, while unmounted personal files stay outside their filesystem access. Keep backups of mounted projects; the container does not protect those files from deletion. See the [security boundaries](docs/container-tailscale.md).

<img width="400" alt="Vorteo host versus dev container permissions authorization." src="https://github.com/user-attachments/assets/2429afbe-65fb-41d5-9899-b7c7aea20d04" />

## Power Tools to Manage Your Fleet

- **Open Dashboard above All Factories.** See each project's headline metric and its collected history across connected environments. Filter by project, environment, workspace, thread or time range, or review newsletter issues and audience growth.

- **Use less data on slow connections.** Vorteo saves data automatically when your browser asks it to, using system fonts and keeping diagrams as readable source until requested. To force it on or off, use Enable data saver on the startup screen; Follow browser in Settings > Interface > Fonts returns to automatic. Remote work still requires a reachable Host. See [data saving](docs/vorteo-customizations.md#projects-devices-and-interface).

- **Try a workspace before connecting.** Choose Demo on the browser welcome page to explore simulated projects, tasks, conversations, files and changes. Try Vorton's six themes from the sidebar menu, with Dark Star as the default. The adjacent zoom slider, also driven by Cmd or Ctrl with plus and minus, scales the whole browser interface and remembers your preferred size. Demo edits stay in the current browser tab and Reset restores the samples. See [appearance and demo behavior](docs/vorteo-customizations.md#projects-devices-and-interface).

- **Stop starting the same workspace twice.** New workspace suggests related work and lets you continue there with your message, attachments and model. Suggestions are on by default. An updated Host can send unsent draft text, project names, workspace and chat titles, labels and days since last activity to a metadata model with tools disabled. If the model cannot run without tools, the Host checks for shared words locally. Turn suggestions off in Settings > New workspace. See [related-workspace suggestions](docs/vorteo-customizations.md#projects-devices-and-interface).

- **Keep your sidebar across devices.** Project and workspace order, nested folders, expanded sections, grouping and filters follow you between connected devices. Folders group projects, or a project's workspaces, without touching disk, and you can focus the sidebar on one project or folder with a breadcrumb back out. Offline edits sync after reconnection. Requires the updated Host daemon.

- **Find any setting.** Settings is one scrolling page in two groups, This device and Vorteo. System opens with a Health list of everything that needs you, each with a Fix button that jumps to the control. Search forgives typos, jumps to the exact row and shows whether a value belongs to this device, every environment or one environment. Accounts show their remaining quota, and every provider's profiles share one list. See [settings navigation and search](docs/vorteo-customizations.md#projects-devices-and-interface).

- **Track a build across threads.** Each thread keeps its checklist beside the conversation when space allows, or below it in narrower layouts. The workspace flower combines task progress across its active threads, and planning instructions carry accepted checklist items into implementation. Updated daemons and clients also support agent tools and manual editing with dependencies and completion criteria. Blocked tasks explain their blocker, and eligible idle threads periodically check whether they can proceed. See [checklists and workspace progress](docs/vorteo-customizations.md#goals-queues-and-supervised-workers).

- **Review what agents build.** Agents publish pages, slide decks, images and PDFs to a Previews card as frozen versions. Rate them, pick between options, then open one in your browser to point at an element and comment; the comment goes back to the agent that made it. Requires an updated daemon. See the [previews gallery guide](docs/preview-gallery.md).

- **Keep a decision journal.** Agents can record critical decisions and verified progress in a timestamped journal card. Entries are append-only and stay in their original order. Requires an updated daemon. See [thread journals](docs/vorteo-customizations.md#goals-queues-and-supervised-workers).

- **Answer agents from anywhere.** When an agent is blocked on your decision, it asks an open question with a recommended answer. On the web, play audio and video clips directly in a conversation or beside a question choice. View image links inline and browse adjacent images in a thumbnail carousel. The left sidebar collects every thread's waiting questions across projects, labeled with their thread and project, so you can answer without opening each one. A Quota card beside them lists every account's remaining usage, with accounts that are failing or nearly out first. See [open questions](docs/vorteo-customizations.md#goals-queues-and-supervised-workers).

- **Cross-device, server-managed message queuing.** Line up your task messages with files or images - then edit, reorder, pause, and send them from any connected device. The daemon in each environment will continue executing queued work even if your client is offline.

<img width="400" alt="Server managed cross-device message queuing." src="https://github.com/user-attachments/assets/59dfdb03-e1ec-40d2-b66e-9683134e3811" />

- **Reviewed updates and queued restarts.** On a configured installation, Dev agents can submit source for the Host or Dev daemon and return an exact approval link. Host updates also publish the shared interface. Plain restarts can wait for active work to finish with your browser closed. With a compatible coordinator, an owner-unlocked preference can approve routine Host and Dev updates and restarts through the same tracked controls. Coordinator and supervisor maintenance retain separate approval unless the owner explicitly delegates supported maintenance to trusted Host requests. A separate management grant lets trusted Host agents cancel pending or queued installation work with exact request checks and receipts. Exact plans and revocation remain enforced. Host-prepared Dev supervisor repairs use the same visible review and cancellation controls. Coordinator updates can include automatic restoration of the verified previous release if replacement fails or stalls. [Setup and limits](docs/execution-installation.md#reviewed-source-updates).

<img width="400" alt="Queued daemon upgrades" src="https://github.com/user-attachments/assets/3a1c344d-42ac-4da7-8fb0-b5059b3c280f" />

- **Stay current on your channel.** Choose stable or beta releases and whether to install them yourself or automatically, per installation. Each release appears once in the sidebar with a summary and a security marker when applicable. The install stays visible when you open Settings. Choose **View status** to follow each step. During a safe pause, cancel the remaining steps or defer Dev. Set a wait limit in Settings to get a retry notice if progress stops. A safety snapshot comes first, so you can roll back from Installation controls. [Release updates](docs/execution-installation.md#release-updates).

- **Pick up after usage limits.** When a Claude or Codex account hits its limit, stopped threads wait for the reset and then continue one at a time, checking what they already finished first. One card above the message box names the account, shows when the thread will resume and offers the available recovery actions. History groups repeated stops into expandable lines. Each account has a switch to turn it off. See [quota behavior](docs/agent-presets.md#quota-stops-and-explicit-successors).
- **Put local workers to work.** Choose a worker account and profile on each supervisor, including accounts from another provider or Pi models on local or private endpoints. Set a finite concurrency limit or choose Uncapped on an updated installation, and follow each worker beneath its originating task, even when it uses a separate worktree. Provider and quota limits still apply.

<img width="400" alt="Frontier delegation to local workers" src="https://github.com/user-attachments/assets/fb255faa-8e19-4f28-8ec8-55a8b253ed2a" />

- **Inspect what survives compaction.** Expand a compaction marker to read, copy or export the saved summary and inspect available token counts. Providers that do not expose readable summaries say so. New summary capture requires the updated daemon; older saved events may have no summary.

- **Give Codex a goal.** Set an objective with an optional token budget. Follow status, elapsed time and token usage, then pause or resume when you need to intervene. Vorteo also adds thread-scoped tools for agents to revise their own objective and resume authorized work, even when the provider’s native agent tools cannot edit or resume an existing goal. Goal editing requires the updated daemon and preserves usage, budgets and restart holds. Accounting updates do not invalidate an edit, while changed goal revisions require a fresh read.

<img width="400" alt="Server authoritative goal direction for the Codex integration" src="https://github.com/user-attachments/assets/ed51f89f-077f-43c3-90b6-768ad8a4538d" />

- **Run a per-project Factory.** Factory works a project's GitHub repository in one of two modes. Crew, the default for a project's first Factory, creates or adopts Triage, Foreman, Builds, Releases and Mechanic agents in a Factory folder: set role instructions and models, follow status, send a thread to Triage, and pause or turn Factory off from the project menu. Lean starts issue Builders under a repository policy you review and merge, on the machine that policy places them on, which is the installation's Host in a managed installation. `vorteo factory setup` registers a checkout and names the next step; you turn Lean on from the project's menu in the app. See [Factory](docs/factory.md).

- **Enclaves for streamlined factory operations.** Workspaces with schedules or archive protection appear in Standing. Paused schedules keep their workspace there and show Paused. Protection and non-ended schedules both block archival until you remove them. Manage workspace schedules and custom labels from Tag As. Sidebar badges share compact padding with room above and below their text, and fade beneath the overlaid workspace menu using the current row background.

<img width="400" alt="Protected and scheduled workspaces" src="https://github.com/user-attachments/assets/757352aa-a2e7-457d-b95f-7ded601444f7" />

- **Tailor your own installation.** Every daemon keeps a Vorteo System project that sits with your other projects under the Vorteo mark. Point it at the checkout your installation was built from, and new workspaces branch from the code that is running; changes go live through your reviewed source update. It also holds standing upkeep such as the Vorteo :: Mechanic workspace, and it can't be removed. Requires the updated daemon. See [Vorteo System project](docs/system-project.md).

- **Run tasks in either environment within one workspace.** Choose Host or Dev container in a new task while retaining draft text and uploaded files. Task tabs identify their environment; mapped directories and remembered folder choices keep later tasks in the same visible workspace. Updated daemons are required.

- **Let agents use a browser.** Enable the Host or Dev daemon's headless Chromium, or run `vorteo browser host`, so agents can open pages, read them, click and take screenshots. Dev's browser runs inside the container. It starts with an empty profile and never touches your logged-in browser state. It cannot reach this machine, your private networks or your tailnet unless you allow a specific address or preview port range, and it always refuses origins you deny, such as the protected interface. See [browser tools for Host agents](docs/execution-installation.md#browser-tools-for-host-agents).

See the [Vorteo customizations](docs/vorteo-customizations.md) for the full feature inventory and the [Vorteo changelog](VORTEO_CHANGELOG.md) for changes by version.

## Install

Run this on the Mac or Linux computer that will host Vorteo, or give it to your agent:

```sh
curl -fsSL https://github.com/terran-labs/vorteo/releases/latest/download/install.sh | bash
```

Preview the complete setup without installing anything:

```sh
curl -fsSL https://github.com/terran-labs/vorteo/releases/latest/download/install.sh | bash -s -- --demo
```

Demo mode asks the setup questions, shows the plan, animates builds for five minutes and displays simulated completion. It uses an existing Node.js runtime and changes no files, services, credentials or settings. Press Ctrl+C to leave early. Add `--yes` to use the default answers.

Use `vorteo` for installation and CLI commands, such as `vorteo factory project list` or `vorteo agent ls`. `vorteo status` shows installation state; `vorteo daemon status` shows daemon state. Run `vorteo help` for installation help, `vorteo agent --help` for command help, or `vorteo --json --help` for root CLI help. The `paseo` compatibility command remains available.

After installation or repair, the terminal shows the connection address, password-file location and a QR code when space allows. The owner password is copied to the clipboard when available. Rerunning the installer also shows these details for an existing installation.

Allow about 15 to 60 minutes with a Dev container, or 5 to 20 minutes for Host only. These are planning estimates; cached builds can finish faster and slow machines or downloads can take longer. The installer shows elapsed time and live build activity. On interactive terminals, a green Matrix animation runs during builds and pauses for questions; redirected output stays plain text.

Authenticated provider connections receive a Default profile automatically, so you can create a workspace immediately. Later connections receive the same setup; your existing profiles and deliberate deletions are preserved.

It creates:

- `~/vorteo`, the installation folder. Your owner password is in `~/vorteo/host/owner-password`.
- your Projects folder, `~/dev` by default.
- an optional Dev container where agents work, which needs Docker.
- optional Tailscale access from your other devices. Without it, open `http://localhost` on this computer.

On Windows, the installer probably won't work yet, even inside WSL. Full WSL support is planned in [#35](https://github.com/terran-labs/vorteo/issues/35).

Every later change happens in the interface, from connecting accounts to updating Vorteo. Rerunning the command on an existing installation shows its version and the latest one and offers to upgrade it in place, keeping its identity, agents and data. An older installation, including a container-only one, upgrades with the same command and keeps its Dev environment, agents and files. The upgrade also runs while Docker is stopped: it leaves Dev alone, and Dev updates once it is back and idle. Custom Compose overrides require review before conversion to the network gate; the installer stops before changing such a deployment. See [host and container execution](docs/execution-installation.md) for what it installs.

On Linux, Host and Dev share the selected Projects folder through explicit file permissions while preserving ownership. The installer checks access in both directions and retains permission backups. See [Projects folder](docs/execution-installation.md#projects-folder) for filesystem requirements and recovery.

### Instructions for installation agents

Run the command. If it exits with status 3, it has printed the questions it needs answered: ask the owner each one, then rerun it with the flags it printed. When it finishes, give the owner the address it printed. Leave provider sign-in for the interface.

## Optional: your own domain with private access

Use an address such as `https://vorteo.example.com` while keeping the application accessible only through Tailscale. Give the user their working installation address first; configure a custom domain afterward when requested.

The custom-domain gateway runs separately from the application. It consists of two containers: Tailscale provides private connectivity, and Caddy provides trusted HTTPS and forwards requests to the application. They share a network namespace and publish no host ports.

**Instructions for agents:**

1. Confirm the user’s hostname, DNS provider, and intended users. Follow the [custom-domain setup guide](docs/private-domain.md) and supplied templates through an authorized operator session.
2. Preserve the existing installation and working address. Keep Tailscale Funnel disabled, retain application authentication, and configure the exact custom hostname and origin.
3. Configure automatic certificate renewal through DNS validation. Keep credentials outside Git and logs, restrict them to the required DNS zone, and provide them only to Caddy. Persist certificate and Tailscale identity storage.
4. Verify the gateway before pointing the hostname to its private Tailscale address. For Cloudflare, use **DNS only**.
5. Verify the final address from an authorized device, including login and live connectivity. Confirm access is denied outside the authorized network. Fix failures before declaring success, then give the user the clickable address.

Keep updates brief. Request only the specific user or administrator action needed to complete a blocked check. DNS records are public; access to the application remains private.

## Further Reading

- [Vorteo customizations beyond upstream Paseo](docs/vorteo-customizations.md)
- [Roadmap](docs/roadmap.md)
- [Accounts and presets](docs/agent-presets.md)
- [Development inside the container](docs/development.md)

For browser testing, the [Chromium setup and check commands](docs/development.md#chromium-in-the-development-container) support Debian 12 containers, including existing installations that need browser libraries without a restart.
