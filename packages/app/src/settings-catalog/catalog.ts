/**
 * The settings catalog: every settings section, the panes each section stacks,
 * and a searchable entry for every setting a pane renders.
 *
 * Each pane reuses an existing settings component. The catalog decides order, grouping,
 * availability and search. Keep it free of React so search and coverage tests
 * run in plain Node.
 *
 * Adding a setting row to a pane means adding its entry here. The coverage test
 * in `catalog.test.ts` scans each pane's source for row labels and fails when a
 * label has no entry.
 */

/**
 * Maintainer's call: Metadata generation decides who names every thread, so it shows open, last
 * in Tools & Skills, with its description as text as well as in its (i). True puts it back in the
 * collapsed Advanced group. Changing it also changes the "Open Settings → Tools & Skills" sentence in
 * public-docs/metadata-generation.md, which would need "Show advanced".
 */
export const METADATA_SETTING_UNDER_ADVANCED = false;

// Retired sections (General, Interface, Providers, Agents, Environments, Workers, Notifications
// & Privacy) keep working through legacySlugs and resolveSettingsTarget.
export const SETTINGS_SECTION_IDS = [
  "profiles",
  "accounts",
  "voice",
  "nodes",
  "projects",
  "sharing",
  "tools",
  "appearance",
  "chat",
  "connection",
  "about",
  "system",
  "development",
] as const;

export type SettingsSectionId = (typeof SETTINGS_SECTION_IDS)[number];

/** Where a setting's value lives, shown so owners know what a change affects. */
export type SettingScope = "device" | "installation" | "environment";

export interface SettingsAvailability {
  /** Electron desktop app only. */
  desktopOnly?: boolean;
  hardwareKeyboardOnly?: boolean;
  /** Browser and Electron only. */
  webOnly?: boolean;
  /** A browser tab or installed web app, not Electron. */
  browserOnly?: boolean;
  /** iOS and Android only. */
  nativeOnly?: boolean;
  /** Needs at least one connected environment. */
  requiresHost?: boolean;
  /** Needs a configured execution installation. */
  requiresInstallation?: boolean;
  /** Lab installations only: the tools for developing Vorteo itself. */
  labOnly?: boolean;
  /** Replaced by an installation-wide page when an installation exists. */
  withoutInstallation?: boolean;
  /** Only while a connected host advertises `features.sharing`: its owner switched sharing on. */
  sharingOnly?: boolean;
}

export const SETTINGS_GROUPS = ["AI", "Work", "This Device", "System"] as const;
export type SettingsGroupName = (typeof SETTINGS_GROUPS)[number];

/** i18n keys for the top-level groups; the English names stay the catalog's identifiers. */
export const SETTINGS_GROUP_LABEL_KEYS: Record<SettingsGroupName, string> = {
  AI: "settings.groups.ai",
  Work: "settings.groups.work",
  "This Device": "settings.groups.thisDevice",
  System: "settings.groups.system",
};

export interface SettingsSectionDefinition {
  id: SettingsSectionId;
  group: SettingsGroupName;
  label: string;
  /** Short 1-line subtitle shown on the compact Settings menu list. */
  subtitle: string;
  /** Extra words people use for this whole section. */
  keywords: readonly string[];
}

export interface SettingsPaneDefinition extends SettingsAvailability {
  id: string;
  section: SettingsSectionId;
  label: string;
  /** Old `/settings/<slug>` routes that now open this pane. */
  legacySlugs?: readonly string[];
  /** A subgroup within the section. */
  group?: string;
  keywords?: readonly string[];
}

export interface SettingsEntryDefinition extends SettingsAvailability {
  id: string;
  pane: string;
  /** Text shown on the row, used to find and highlight it after a jump. */
  label: string;
  /** i18n key for `label`, so search matches the translated row title. */
  labelKey?: string;
  hint?: string;
  hintKey?: string;
  keywords?: readonly string[];
  scope: SettingScope;
}

export const SETTINGS_SECTIONS: readonly SettingsSectionDefinition[] = [
  {
    id: "profiles",
    group: "AI",
    label: "Profiles",
    subtitle: "Models · Effort · Instructions · Nodes",
    keywords: ["profiles", "presets", "workflows", "models", "effort", "fallback", "node access"],
  },
  {
    id: "accounts",
    group: "AI",
    label: "Accounts",
    subtitle: "Logins · Gateways · Rollover · Spending",
    keywords: [
      "accounts",
      "providers",
      "logins",
      "gateways",
      "litellm",
      "rollover",
      "spending",
      "usage",
      "quota",
      "sign in",
    ],
  },
  {
    id: "voice",
    group: "AI",
    label: "Voice",
    subtitle: "Dictation · Voice mode · Speech models",
    keywords: ["voice", "dictation", "speech", "transcription", "speaking", "listening", "tts"],
  },
  {
    id: "nodes",
    group: "Work",
    label: "Nodes",
    subtitle: "Main host · Linked nodes · Access",
    keywords: [
      "nodes",
      "execution nodes",
      "workers",
      "environments",
      "hosts",
      "daemons",
      "machines",
      "servers",
      "dev",
      "migrate",
    ],
  },
  {
    // The id and its routes keep "projects"; folders stand in for projects on screen.
    id: "projects",
    group: "Work",
    label: "Threads",
    subtitle: "New thread · Import chats · Archive",
    keywords: [
      "projects",
      "repositories",
      "worktrees",
      "workspaces",
      "import",
      "conversations",
      "archive",
    ],
  },
  {
    // Listed only while a host advertises sharing; see `sharingOnly` on its pane.
    id: "sharing",
    group: "Work",
    label: "Sharing",
    subtitle: "People · Invitations · Private workspaces",
    keywords: ["sharing", "share", "invite", "guests", "people", "google", "access", "private"],
  },
  {
    id: "tools",
    group: "Work",
    label: "Tools & Skills",
    subtitle: "Skills · Plugins · Prompts · Terminals",
    keywords: [
      "tools",
      "skills",
      "plugins",
      "extensions",
      "agents",
      "system prompt",
      "metadata",
      "auto-name",
      "browser",
      "terminal profiles",
      "hooks",
      "integrations",
      "cli",
    ],
  },
  {
    id: "appearance",
    group: "This Device",
    label: "Appearance",
    subtitle: "Theme · Fonts · Sidebar · Language",
    keywords: ["appearance", "interface", "theme", "fonts", "layout", "sidebar", "language"],
  },
  {
    id: "chat",
    group: "This Device",
    label: "Chat & Input",
    subtitle: "Chat display · Files · Terminal · Shortcuts",
    keywords: [
      "chat",
      "input",
      "reasoning",
      "outline",
      "files",
      "terminal",
      "editor",
      "vim",
      "sending",
      "shortcuts",
      "notifications",
      "privacy",
      "permissions",
    ],
  },
  {
    id: "connection",
    group: "This Device",
    label: "Host Connection",
    subtitle: "Saved host · Connection check · Versions",
    keywords: [
      "connection",
      "connections",
      "host",
      "tailscale",
      "ssh",
      "relay",
      "reconnect",
      "pair",
      "version",
    ],
  },
  {
    id: "about",
    group: "System",
    label: "Help & About",
    subtitle: "Version · What's new · Shortcuts · Diagnostics",
    keywords: [
      "about",
      "help",
      "version",
      "what's new",
      "support",
      "shortcuts",
      "feedback",
      "diagnostics",
    ],
  },
  {
    id: "system",
    group: "System",
    label: "Host & Updates",
    subtitle: "Health · Updates · Restarts · Storage",
    keywords: [
      "system",
      "host",
      "updates",
      "health",
      "restart",
      "installation",
      "name",
      "time zone",
      "maintenance",
      "storage",
      "worktrees",
      "cleanup",
      "advanced",
    ],
  },
  {
    // Shown only on a Lab installation, whose owner develops Vorteo on it.
    id: "development",
    group: "System",
    label: "Development",
    subtitle: "Live development · Upstream merges · System project",
    keywords: ["development", "lab", "live development", "upstream", "merge", "system project"],
  },
];

export const SETTINGS_PANES: readonly SettingsPaneDefinition[] = [
  // AI
  {
    id: "accounts.profiles",
    section: "profiles",
    label: "Profiles",
    legacySlugs: ["accounts.profiles", "profiles"],
    requiresHost: true,
  },
  {
    id: "accounts.providers",
    section: "accounts",
    label: "Accounts",
    legacySlugs: ["accounts.providers", "providers", "accounts"],
    requiresHost: true,
  },
  {
    id: "accounts.newThread",
    section: "accounts",
    label: "New threads",
    legacySlugs: ["accounts.newThread"],
    keywords: ["new threads", "open on", "subscription", "gateway"],
  },
  {
    id: "accounts.usage",
    section: "accounts",
    label: "Usage",
    legacySlugs: ["accounts.usage", "usage"],
    requiresHost: true,
    // Usage sits on each connection in a provider's details when an installation exists.
    withoutInstallation: true,
  },
  {
    id: "voice.voice",
    section: "voice",
    label: "Voice",
    legacySlugs: ["voice.voice", "voice"],
    requiresHost: true,
  },

  // Work
  {
    // Nodes replaces the colliding Workers / legacy Environments labels; old addresses open it.
    id: "environments.environments",
    section: "nodes",
    label: "Nodes",
    legacySlugs: [
      "environments.environments",
      "environments",
      "execution-nodes",
      "workers",
      "nodes",
    ],
    keywords: [
      "nodes",
      "execution nodes",
      "workers",
      "environments",
      "hosts",
      "daemons",
      "machines",
      "servers",
      "dev",
      "migrate",
    ],
    requiresHost: true,
  },
  {
    // Opens the Bring in conversations sheet; conversations land in projects, so it sits by them.
    id: "workspaces.importConversations",
    section: "projects",
    label: "Bring in conversations",
    legacySlugs: ["workspaces.importConversations"],
    requiresHost: true,
    keywords: ["import", "sessions", "threads", "claude code", "codex", "migrate", "move"],
  },
  {
    id: "workspaces.newWorkspace",
    section: "projects",
    label: "New thread",
    legacySlugs: ["workspaces.newWorkspace"],
    keywords: ["default", "new chat", "suggest", "existing thread"],
  },
  {
    id: "workspaces.workspaces",
    section: "projects",
    label: "Threads",
    legacySlugs: ["workspaces.workspaces", "workspaces"],
    requiresHost: true,
  },
  {
    id: "workspaces.moveProjects",
    section: "projects",
    label: "Projects without a folder",
    // The Projects list and the project screens' switch were here; their links still lead here.
    legacySlugs: ["workspaces.projects", "projects", "workspaces.projectScreens"],
    requiresHost: true,
    keywords: ["projects", "repositories", "folders", "move", "migrate"],
  },
  {
    id: "sharing.people",
    section: "sharing",
    label: "Sharing",
    keywords: ["invite", "invitation", "guest", "revoke", "read-only", "private"],
    requiresHost: true,
    sharingOnly: true,
  },
  {
    // Libraries hub (Skills library › & Plugins › drill-ins) sits at the top of Tools & Skills.
    id: "agents.skills",
    section: "tools",
    label: "Skills library",
    legacySlugs: ["agents.skills", "skills"],
    keywords: ["skills", "library", "orchestration", "install skill", "github"],
  },
  {
    id: "plugins.plugins",
    section: "tools",
    label: "Plugins",
    legacySlugs: ["plugins.plugins", "plugins"],
    keywords: ["plugins", "extensions", "library"],
    requiresHost: true,
  },
  {
    id: "agents.tools",
    section: "tools",
    label: "Agent tools",
    legacySlugs: ["agents.tools", "agents"],
    requiresHost: true,
  },
  {
    id: "agents.metadata",
    section: "tools",
    label: "Auto-name threads",
    legacySlugs: ["agents.metadata", "metadata"],
    keywords: ["metadata", "generation", "titles", "branches", "pull requests"],
    requiresHost: true,
  },
  {
    id: "terminal.profiles",
    section: "tools",
    label: "Terminal profiles",
    legacySlugs: ["terminal.profiles", "terminals"],
    requiresHost: true,
  },
  {
    id: "plugins.integrations",
    section: "tools",
    label: "Integrations",
    legacySlugs: ["plugins.integrations", "integrations"],
    desktopOnly: true,
  },

  // This Device
  {
    id: "appearance.appearance",
    section: "appearance",
    label: "Appearance",
    legacySlugs: ["appearance.appearance", "appearance", "interface"],
  },
  {
    // Which sidebar rows show and in what order, per device. The old Sidebar page's address
    // opens it.
    id: "appearance.sidebar",
    section: "appearance",
    label: "Sidebar",
    legacySlugs: ["appearance.sidebar", "sidebar"],
    keywords: ["sidebar items", "navigation", "plugins", "order", "reorder", "hide", "show"],
  },
  {
    id: "appearance.language",
    legacySlugs: ["appearance.language", "language"],
    section: "appearance",
    label: "Language",
  },
  {
    id: "general.notifications",
    section: "chat",
    label: "Notifications",
    // The retired Notifications & privacy section's address lands here, in Chat & Input.
    legacySlugs: ["general.notifications", "privacy.dataSaver", "notifications", "privacy"],
    keywords: ["privacy", "alerts"],
    // Desktop app notifications in Electron; Web Push in a browser or an installed web app.
    webOnly: true,
  },
  { id: "chat.chat", section: "chat", label: "Chat", legacySlugs: ["chat.chat", "chat"] },
  {
    id: "chat.files",
    section: "chat",
    label: "Files",
    legacySlugs: ["chat.files", "files"],
    keywords: ["file", "panel", "associations", "open with"],
  },
  {
    id: "terminal.terminal",
    section: "chat",
    label: "Terminal",
    legacySlugs: ["terminal.terminal", "terminal"],
  },
  {
    id: "chat.sending",
    legacySlugs: ["chat.sending"],
    section: "chat",
    label: "Sending",
    hardwareKeyboardOnly: true,
    webOnly: true,
  },
  {
    id: "chat.editor",
    section: "chat",
    label: "Editor",
    legacySlugs: ["chat.editor", "editor"],
    webOnly: true,
  },
  {
    id: "chat.shortcuts",
    section: "chat",
    label: "Keyboard shortcuts",
    legacySlugs: ["chat.shortcuts", "shortcuts"],
    hardwareKeyboardOnly: true,
  },
  {
    id: "chat.openLocation",
    legacySlugs: ["chat.openLocation"],
    section: "chat",
    label: "Open location",
    desktopOnly: true,
  },
  {
    id: "agents.browserData",
    section: "chat",
    label: "Browser data",
    legacySlugs: ["agents.browserData", "browser"],
    keywords: ["privacy"],
    desktopOnly: true,
  },
  {
    id: "agents.permissions",
    section: "chat",
    label: "Permissions",
    legacySlugs: ["agents.permissions", "permissions"],
    keywords: ["privacy", "microphone"],
    desktopOnly: true,
  },
  {
    id: "environments.connections",
    section: "connection",
    label: "Host Connection",
    // Device pairing was retired in favor of authenticated direct connections.
    legacySlugs: ["environments.connections", "connections", "pair-device"],
    keywords: ["connections", "environments", "pair", "devices", "tailscale", "ssh", "relay"],
  },
  {
    id: "general.hosts",
    section: "connection",
    label: "Connected hosts",
    legacySlugs: ["general.hosts"],
    keywords: ["connection check", "versions", "daemon version"],
  },

  // System
  {
    // Everything that needs the owner, each with a Fix that jumps to its control. Always first
    // in Host & Updates; "System needs attention" and the old General status row lead here.
    id: "system.health",
    section: "system",
    label: "Health",
    legacySlugs: ["system.health", "health", "general.attention", "attention"],
    keywords: ["needs attention", "problems", "issues", "fix", "status"],
  },
  {
    // Home status, one action each, restarts, updates and technical details.
    id: "system.overview",
    section: "system",
    label: "Host & Updates",
    legacySlugs: ["system.overview", "maintenance.updates", "maintenance.upstream", "host-updates"],
    keywords: ["status", "health", "restart", "update", "daemon", "host", "dev", "upstream"],
  },
  {
    // On-demand worktree storage report and owner-selected cleanup. Never automatic.
    id: "system.storage",
    section: "system",
    label: "Storage",
    legacySlugs: ["system.storage", "storage"],
    requiresHost: true,
    keywords: [
      "storage",
      "disk",
      "worktrees",
      "cleanup",
      "prune",
      "reclaim",
      "conversations",
      "space",
    ],
  },
  {
    id: "general.installation",
    legacySlugs: ["general.installation"],
    section: "system",
    label: "Host Identity",
    requiresInstallation: true,
    keywords: [
      "installation",
      "name",
      "title",
      "rename",
      "type",
      "lab",
      "stable",
      "time zone",
      "timezone",
    ],
  },
  {
    id: "general.about",
    section: "about",
    label: "About",
    legacySlugs: ["general.about", "about"],
  },
  {
    id: "maintenance.installation",
    section: "system",
    label: "Automation and domain",
    // Automation and the custom domain, drawn in line at the end of Host & Updates.
    legacySlugs: ["maintenance.installation", "maintenance"],
    requiresInstallation: true,
    keywords: ["installation controls", "owner", "advanced"],
  },
  {
    // This device's troubleshooting tools, beside Help, which links to them.
    id: "about.diagnostics",
    section: "about",
    label: "Diagnostics",
    legacySlugs: ["diagnostics"],
    keywords: ["diagnostics", "audio", "logs", "script access", "troubleshoot"],
  },
  {
    // Live development, upstream merges and the system project: only for developing Vorteo.
    id: "development.development",
    section: "development",
    label: "Development",
    requiresInstallation: true,
    labOnly: true,
    keywords: ["live development", "lab", "upstream", "merge", "system project"],
  },
];

const device = "device" as const;
const installation = "installation" as const;
const environment = "environment" as const;

export const SETTINGS_ENTRIES: readonly SettingsEntryDefinition[] = [
  {
    id: "system.health.list",
    pane: "system.health",
    label: "Health",
    keywords: ["needs attention", "problems", "issues", "fix", "all good"],
    scope: installation,
  },
  {
    id: "general.installation.name",
    pane: "general.installation",
    label: "Installation name",
    hint: "Shown in the browser tab, the welcome page and the sidebar.",
    keywords: ["name", "title", "rename"],
    scope: installation,
    requiresInstallation: true,
  },
  {
    id: "general.installation.timeZone",
    pane: "general.installation",
    label: "Time zone",
    hint: "Agents give owner-facing times in this zone. Automatic follows the owner's browser.",
    keywords: ["timezone", "time zone", "clock", "local time", "locale", "utc", "dst"],
    scope: installation,
    requiresInstallation: true,
  },
  {
    id: "general.installation.type",
    pane: "general.installation",
    label: "Installation type",
    hint: "Stable installs tagged releases; Lab evolves itself from its live checkout.",
    keywords: ["lab", "stable", "self-update", "release channel"],
    scope: installation,
    requiresInstallation: true,
  },
  {
    id: "general.help.shortcuts",
    pane: "general.about",
    label: "Keyboard shortcuts",
    labelKey: "sidebar.help.shortcuts",
    keywords: ["help", "keyboard", "keys"],
    scope: device,
    hardwareKeyboardOnly: true,
  },
  {
    id: "general.help.diagnostics",
    pane: "general.about",
    label: "Run diagnostics",
    labelKey: "sidebar.help.diagnostics",
    keywords: ["help", "debug", "support", "logs"],
    scope: device,
  },
  {
    id: "general.help.discord",
    pane: "general.about",
    label: "Discord",
    labelKey: "sidebar.help.discord",
    keywords: ["help", "support", "report issue", "community"],
    scope: device,
  },
  {
    id: "general.help.github",
    pane: "general.about",
    label: "Create GitHub issue",
    labelKey: "sidebar.help.github",
    keywords: ["help", "support", "report bug", "issue"],
    scope: device,
  },
  // General
  {
    id: "general.notifications.permission",
    pane: "general.notifications",
    label: "Notification permission",
    labelKey: "settings.notifications.permission",
    keywords: ["alerts", "allow"],
    scope: device,
    desktopOnly: true,
  },
  {
    id: "general.notifications.sound",
    pane: "general.notifications",
    label: "Play sound",
    labelKey: "settings.notifications.playSound",
    keywords: ["audio", "chime", "alert"],
    scope: device,
    desktopOnly: true,
  },
  {
    id: "general.notifications.test",
    pane: "general.notifications",
    label: "Test notification",
    labelKey: "settings.notifications.test",
    scope: device,
    desktopOnly: true,
  },
  {
    id: "general.notifications.webPush",
    pane: "general.notifications",
    label: "Question notifications",
    keywords: ["push", "phone", "android", "alerts", "open questions", "pwa"],
    scope: device,
    browserOnly: true,
  },
  {
    id: "general.about.version",
    pane: "general.about",
    label: "App version",
    labelKey: "settings.about.appVersion",
    keywords: ["build", "version number"],
    scope: device,
  },
  {
    id: "general.about.whatsNew",
    pane: "general.about",
    label: "What's new",
    labelKey: "changelog.title",
    keywords: ["changelog", "release notes"],
    scope: device,
  },
  {
    id: "general.about.github",
    pane: "general.about",
    label: "GitHub",
    labelKey: "settings.about.github",
    keywords: ["source code", "repository", "issues", "community"],
    scope: device,
  },
  {
    id: "general.about.releaseChannel",
    pane: "system.overview",
    label: "Release channel",
    labelKey: "settings.about.releaseChannel.label",
    keywords: ["beta", "stable"],
    desktopOnly: true,
    scope: device,
  },
  {
    id: "general.about.appUpdates",
    pane: "system.overview",
    label: "App updates",
    labelKey: "settings.about.updates.label",
    keywords: ["desktop update", "install update"],
    desktopOnly: true,
    scope: device,
  },
  {
    id: "general.hosts.versions",
    pane: "general.hosts",
    label: "Connected hosts",
    labelKey: "settings.about.connectedHosts",
    keywords: ["daemon version", "version mismatch"],
    scope: environment,
  },
  {
    id: "general.hosts.connectionCheck",
    pane: "general.hosts",
    label: "Connection check",
    keywords: ["connection check", "host", "dev", "dns", "tailscale", "latency", "reachability"],
    scope: device,
  },
  {
    id: "general.hosts.legacyTerminalRenderer",
    pane: "terminal.terminal",
    label: "Use legacy terminal renderer",
    labelKey: "settings.diagnostics.legacyTerminalRenderer.label",
    keywords: ["webview", "terminal"],
    nativeOnly: true,
    scope: device,
  },
  {
    id: "general.hosts.app",
    pane: "about.diagnostics",
    label: "App diagnostic",
    labelKey: "settings.diagnostics.app.rowTitle",
    keywords: ["logs", "debug", "troubleshoot", "support"],
    scope: device,
  },
  {
    id: "general.hosts.audio",
    pane: "about.diagnostics",
    label: "Test audio",
    labelKey: "settings.diagnostics.testAudio",
    keywords: ["sound", "speaker", "voice"],
    scope: device,
  },

  // Accounts & profiles
  {
    id: "accounts.providers.list",
    pane: "accounts.providers",
    label: "Providers",
    keywords: [
      "accounts",
      "connections",
      "claude",
      "codex",
      "copilot",
      "opencode",
      "pi",
      "google",
      "litellm",
      "gateways",
      "connect",
      "sign in",
      "profiles",
      "default profile",
      "model defaults",
      "usage",
      "plan usage",
      "environment access",
    ],
    scope: environment,
  },
  {
    id: "accounts.providers.order",
    pane: "accounts.providers",
    label: "Provider order",
    keywords: ["reorder", "drag", "priority"],
    scope: installation,
  },
  {
    id: "accounts.providers.rollover",
    pane: "accounts.providers",
    label: "Switch account",
    labelKey: "settings.rollover.moves",
    keywords: ["account order", "rollover", "usage limit", "move threads"],
    scope: installation,
    requiresInstallation: true,
  },
  {
    id: "accounts.providers.next",
    pane: "accounts.providers",
    label: "Switch model",
    labelKey: "settings.rollover.next",
    keywords: ["model fallback", "rollover", "usage limit", "provider", "next model"],
    scope: environment,
    requiresInstallation: true,
  },
  {
    id: "accounts.providers.strictMoves",
    pane: "accounts.providers",
    label: "Only when extra usage is reported off",
    labelKey: "settings.rollover.strict",
    keywords: ["extra usage", "strict", "rollover", "billing", "account order"],
    scope: environment,
    requiresInstallation: true,
  },
  {
    id: "accounts.providers.gateways",
    pane: "accounts.providers",
    label: "Pay-per-use gateways",
    labelKey: "settings.rollover.gateways",
    keywords: ["gateway", "pay per use", "rollover", "billing"],
    scope: environment,
    requiresInstallation: true,
  },
  {
    id: "accounts.providers.paidUsage",
    pane: "accounts.providers",
    label: "Pay to keep going",
    hint: "Choose whether accounts wait for reset or spend credits / extra usage.",
    keywords: [
      "spending",
      "credits",
      "extra usage",
      "paid usage",
      "keep going",
      "wait",
      "plan runs out",
    ],
    scope: installation,
    requiresInstallation: true,
  },
  // No "Default profile" here: it led to the per-account default profiles in New workspace.
  {
    id: "accounts.profiles.list",
    pane: "accounts.profiles",
    label: "Profiles",
    keywords: [
      "presets",
      "workflows",
      "model",
      "models",
      "fallback",
      "order",
      "reasoning",
      "instructions",
      "workers",
    ],
    scope: installation,
  },
  {
    id: "accounts.profiles.launchDefaults",
    pane: "accounts.profiles",
    label: "Edit defaults",
    keywords: ["provider defaults", "launch defaults", "model picker"],
    scope: installation,
    // On an installation these rows are in each provider's Model defaults (Settings › Providers);
    // the Profiles pane there is the shared list, which has no such rows.
    withoutInstallation: true,
  },
  {
    id: "accounts.profiles.olderCopies",
    pane: "accounts.profiles",
    label: "Older copies",
    keywords: ["duplicate profiles", "legacy profiles", "migrated profiles"],
    scope: installation,
    // On an installation these rows are in each provider's Model defaults (Settings › Providers);
    // the Profiles pane there is the shared list, which has no such rows.
    withoutInstallation: true,
  },
  {
    id: "accounts.profiles.preferredModels",
    pane: "accounts.profiles",
    label: "Preferred models and reasoning",
    keywords: ["model picker", "favorites"],
    scope: installation,
    // On an installation these rows are in each provider's Model defaults (Settings › Providers);
    // the Profiles pane there is the shared list, which has no such rows.
    withoutInstallation: true,
  },
  {
    id: "accounts.profiles.preferredReasoning",
    pane: "accounts.profiles",
    label: "Preferred reasoning",
    keywords: ["thinking", "effort"],
    scope: installation,
    // On an installation these rows are in each provider's Model defaults (Settings › Providers);
    // the Profiles pane there is the shared list, which has no such rows.
    withoutInstallation: true,
  },
  {
    id: "accounts.usage.plan",
    pane: "accounts.usage",
    label: "Plan usage",
    hint: "Each account also shows its quota beside its status.",
    keywords: ["quota", "limits", "credits", "reset", "weekly", "session"],
    scope: environment,
  },

  // Agent behavior
  {
    id: "agents.tools.vorteoTools",
    pane: "agents.tools",
    label: "Enable Vorteo tools",
    keywords: ["mcp", "worktrees", "schedules", "orchestration"],
    scope: installation,
  },
  {
    id: "agents.tools.browserTools",
    pane: "agents.tools",
    label: "Browser tools",
    keywords: ["browser automation", "tabs", "screenshots", "playwright"],
    scope: installation,
  },
  {
    id: "agents.tools.systemPrompt",
    pane: "agents.tools",
    label: "System prompt",
    keywords: ["instructions", "custom prompt"],
    scope: installation,
  },
  {
    id: "agents.tools.orchestrationSkills",
    pane: "agents.skills",
    label: "Orchestration skills",
    keywords: ["skill library"],
    scope: environment,
  },
  {
    id: "voice.voice.dictation",
    pane: "voice.voice",
    label: "Dictation",
    labelKey: "settings.voice.dictation.enabled",
    hint: "Speak into the message box instead of typing.",
    keywords: ["dictate", "speech to text", "microphone"],
    scope: environment,
  },
  {
    id: "voice.voice.mode",
    pane: "voice.voice",
    label: "Voice mode",
    labelKey: "settings.voice.voiceMode.enabled",
    hint: "Talk with your agents hands-free.",
    keywords: ["hands-free", "read aloud", "conversation"],
    scope: environment,
  },
  {
    id: "voice.voice.models",
    pane: "voice.voice",
    label: "Speech models",
    keywords: [
      "speech-to-text",
      "listening",
      "speaking",
      "whisper",
      "openai",
      "local model",
      "download",
    ],
    scope: environment,
  },
  {
    id: "agents.skills.open",
    pane: "agents.skills",
    label: "Skills library",
    hint: "Search, orchestration skills, discovery paths & GitHub install",
    keywords: ["skills", "library", "install skill", "github", "discovery paths"],
    scope: environment,
  },
  {
    id: "agents.skills.library",
    pane: "agents.skills",
    label: "Filter skills",
    keywords: ["skills", "install skill", "github", "discovery paths", "inventory"],
    scope: environment,
  },
  {
    id: "agents.metadata.model",
    pane: "agents.metadata",
    label: "Model selection",
    labelKey: "settings.metadataGeneration.selection",
    keywords: [
      "thread names",
      "tab names",
      "rename suggestions",
      "titles",
      "branch names",
      "commit messages",
      "pull request drafts",
    ],
    scope: installation,
  },
  {
    id: "agents.browserData.clear",
    pane: "agents.browserData",
    label: "Cookies and site data",
    labelKey: "settings.general.browserData.siteData",
    keywords: ["clear browser data", "sign-ins"],
    scope: device,
  },
  {
    id: "agents.permissions.microphone",
    pane: "agents.permissions",
    label: "Microphone",
    labelKey: "settings.permissions.microphone",
    keywords: ["voice", "dictation", "audio"],
    scope: device,
  },

  // Chat & editor
  {
    id: "chat.sending.shortcut",
    pane: "chat.sending",
    hardwareKeyboardOnly: true,
    webOnly: true,
    label: "Send shortcut",
    labelKey: "settings.general.sendShortcut.label",
    keywords: ["enter", "command", "control", "keyboard"],
    scope: device,
  },
  {
    id: "chat.files.associations",
    pane: "chat.files",
    label: "Files",
    labelKey: "settings.files.title",
    keywords: ["file types", "open with", "panel associations", "ask again", "plugins"],
    scope: device,
  },
  {
    id: "chat.chat.reasoning",
    pane: "chat.chat",
    label: "Always expand reasoning",
    labelKey: "settings.general.autoExpandReasoning.label",
    keywords: ["thinking", "chain of thought"],
    scope: device,
  },
  {
    id: "chat.chat.toolCalls",
    pane: "chat.chat",
    label: "Chat display",
    labelKey: "settings.general.chatDisplay.label",
    keywords: ["summary", "full detail", "timeline", "tool calls", "collapse turns"],
    scope: device,
  },
  {
    id: "chat.chat.outline",
    pane: "chat.chat",
    label: "Chat outline",
    labelKey: "settings.appearance.chatOutline.title",
    keywords: ["jump between prompts", "navigation"],
    scope: device,
  },

  {
    id: "chat.openLocation.destinations",
    pane: "chat.openLocation",
    label: "Open location",
    labelKey: "settings.layout.openInSidePane.title",
    keywords: ["side pane", "split", "explorer", "diffs", "service urls"],
    scope: device,
  },
  {
    id: "chat.editor.vim",
    pane: "chat.editor",
    label: "Vim keybindings",
    labelKey: "settings.editor.vimKeybindings",
    keywords: ["vi", "modal editing", "keyboard"],
    scope: device,
  },
  {
    id: "chat.shortcuts.list",
    pane: "chat.shortcuts",
    label: "Keyboard shortcuts",
    keywords: ["keyboard shortcuts", "hotkeys", "keybindings", "rebind"],
    scope: device,
  },

  // Terminal
  {
    id: "terminal.terminal.scrollback",
    pane: "terminal.terminal",
    label: "Terminal scrollback",
    labelKey: "settings.general.terminalScrollback.label",
    keywords: ["buffer", "lines", "history"],
    scope: device,
  },
  {
    id: "terminal.profiles.hooks",
    // Renders in Tools & Skills' single Advanced group, which the metadata pane hosts.
    pane: "agents.metadata",
    label: "Enable terminal agent hooks",
    keywords: ["notifications", "status", "terminal agents"],
    scope: environment,
  },
  {
    id: "terminal.profiles.list",
    pane: "terminal.profiles",
    label: "Terminal profiles",
    labelKey: "settings.host.terminalProfiles.sectionTitle",
    keywords: ["claude code", "codex", "opencode", "commands", "launch"],
    scope: installation,
  },

  // Sidebar
  {
    id: "appearance.sidebar.header",
    pane: "appearance.sidebar",
    label: "Header",
    labelKey: "settings.appearance.sidebar.header.title",
    hint: "Show, hide and reorder plugin items at the top of the sidebar",
    keywords: ["sidebar items", "sidebar header", "plugin items", "reorder", "hide"],
    scope: device,
  },
  {
    id: "appearance.sidebar.footer",
    pane: "appearance.sidebar",
    label: "Footer",
    labelKey: "settings.appearance.sidebar.footer.title",
    hint: "Show, hide and reorder plugin rows at the bottom of the sidebar",
    keywords: ["sidebar items", "sidebar footer", "plugin rows", "reorder", "hide"],
    scope: device,
  },
  // Appearance
  {
    id: "appearance.theme",
    pane: "appearance.appearance",
    label: "Theme",
    labelKey: "settings.appearance.theme.title",
    keywords: ["dark", "light", "midnight", "claude", "ghostty", "pure black", "colors"],
    scope: device,
  },
  {
    id: "appearance.interfaceFont",
    pane: "appearance.appearance",
    label: "Interface font",
    labelKey: "settings.appearance.fonts.interfaceFont",
    keywords: ["typeface", "font family"],
    scope: device,
  },
  {
    id: "appearance.interfaceSize",
    pane: "appearance.appearance",
    label: "Interface size",
    labelKey: "settings.appearance.fonts.interfaceSize",
    keywords: ["font size", "zoom", "text size"],
    scope: device,
  },
  {
    id: "appearance.contentSize",
    pane: "appearance.appearance",
    label: "Content size",
    labelKey: "settings.appearance.fonts.contentSize",
    keywords: ["font size", "markdown", "chat text"],
    scope: device,
  },
  {
    id: "appearance.codeFont",
    pane: "appearance.appearance",
    label: "Code font",
    labelKey: "settings.appearance.fonts.codeFont",
    keywords: ["monospace", "terminal font"],
    scope: device,
  },
  {
    id: "appearance.codeSize",
    pane: "appearance.appearance",
    label: "Code size",
    labelKey: "settings.appearance.fonts.codeSize",
    keywords: ["monospace", "font size"],
    scope: device,
  },
  {
    id: "appearance.contentWidth",
    pane: "appearance.appearance",
    label: "Content width",
    labelKey: "settings.appearance.layout.contentWidth",
    keywords: ["max width", "column", "wide screens"],
    scope: device,
  },
  {
    id: "appearance.browserTitleBar",
    pane: "appearance.appearance",
    label: "Browser title bar",
    labelKey: "settings.appearance.layout.browserTitleBar",
    keywords: ["window controls", "traffic lights", "installed app", "hide title bar", "Brave"],
    scope: device,
    webOnly: true,
  },
  {
    id: "appearance.homeLinks",
    pane: "appearance.appearance",
    label: "Dashboard, History and Schedules",
    labelKey: "settings.appearance.layoutSettings.homeLinks.label",
    hintKey: "settings.appearance.layoutSettings.homeLinks.hint",
    keywords: ["layout", "dashboard", "history", "schedules", "sidebar", "home", "icons"],
    scope: device,
  },
  {
    id: "appearance.sidebarRows",
    pane: "appearance.appearance",
    label: "Thread rows",
    labelKey: "settings.appearance.layoutSettings.sidebarRows.label",
    hintKey: "settings.appearance.layoutSettings.sidebarRows.hint",
    keywords: ["layout", "threads", "rows", "status", "mark", "tree line", "subagents", "outline"],
    scope: device,
  },
  {
    id: "appearance.threadOrder",
    pane: "appearance.appearance",
    label: "Thread order",
    labelKey: "settings.appearance.layoutSettings.threadOrder.label",
    hintKey: "settings.appearance.layoutSettings.threadOrder.hint",
    keywords: ["layout", "threads", "order", "sort", "newest", "recent"],
    scope: device,
  },
  {
    id: "appearance.rowDrag",
    pane: "appearance.appearance",
    label: "Dragging rows",
    labelKey: "settings.appearance.layoutSettings.rowDrag.label",
    hintKey: "settings.appearance.layoutSettings.rowDrag.hint",
    keywords: ["layout", "drag", "hold", "reorder", "sidebar"],
    scope: device,
  },
  {
    id: "appearance.composer",
    pane: "appearance.appearance",
    label: "Composer on small screens",
    labelKey: "settings.appearance.layoutSettings.composer.label",
    hintKey: "settings.appearance.layoutSettings.composer.hint",
    keywords: ["layout", "composer", "small screen", "phone", "floating", "docked", "cards"],
    scope: device,
  },
  {
    id: "appearance.accountsShownBy",
    pane: "appearance.appearance",
    label: "Usage tile letters",
    labelKey: "settings.appearance.layout.accountsShownBy",
    hintKey: "settings.appearance.layout.accountsShownByHint",
    keywords: [
      "accounts shown by",
      "provider",
      "lab",
      "company",
      "app",
      "initial",
      "letter",
      "usage",
      "Anthropic",
      "OpenAI",
      "Google",
    ],
    scope: device,
  },
  {
    id: "appearance.workspaceStatusLine",
    pane: "appearance.appearance",
    label: "Thread status line",
    labelKey: "settings.appearance.statusLine.label",
    hintKey: "settings.appearance.statusLine.hint",
    keywords: ["sidebar", "factory", "status", "second line", "hover"],
    scope: device,
  },
  {
    id: "appearance.highlightTheme",
    pane: "appearance.appearance",
    label: "Highlight theme",
    labelKey: "settings.appearance.syntax.highlightTheme",
    keywords: ["syntax", "code colors"],
    scope: device,
  },
  {
    id: "appearance.language",
    pane: "appearance.language",
    label: "Language",
    labelKey: "settings.general.language.label",
    keywords: ["locale", "translation", "english", "spanish", "japanese"],
    scope: device,
  },

  // Workspaces & projects
  // No "Default environment": sessions always live on Home (stored value stays untouched
  // on disk for rollback).
  // No "Default account": a workspace default account is no longer offered.
  {
    id: "workspaces.newWorkspace.newThreadProvider",
    pane: "accounts.newThread",
    label: "New threads open on",
    keywords: ["new chat", "last used", "subscription", "gateway", "account"],
    scope: device,
  },
  {
    id: "workspaces.newWorkspace.relatedSuggestions",
    pane: "workspaces.newWorkspace",
    label: "Suggest an existing thread",
    keywords: ["duplicate", "related", "new chat", "same subject", "merge"],
    scope: installation,
  },
  // No per-account "Default profile" rows.
  {
    id: "workspaces.moveProjects.move",
    pane: "workspaces.moveProjects",
    label: "Move projects into folders",
    keywords: ["projects", "repositories", "folders", "migrate"],
    scope: installation,
  },
  {
    id: "workspaces.importConversations.open",
    pane: "workspaces.importConversations",
    label: "Conversations started outside Vorteo",
    labelKey: "settings.importConversations.label",
    keywords: ["import", "bring in", "sessions", "threads", "claude code", "codex"],
    scope: installation,
  },
  {
    id: "workspaces.archiveMerged",
    pane: "workspaces.workspaces",
    label: "Archive merged PR threads",
    keywords: ["auto archive", "pull request", "cleanup"],
    scope: environment,
  },
  {
    id: "sharing.people.invite",
    pane: "sharing.people",
    label: "Google address to invite",
    hint: "Give one Google account read-only access to a workspace and get the link to send.",
    keywords: ["invite", "invitation", "link", "guest", "share", "google", "read-only"],
    scope: environment,
  },
  {
    id: "sharing.people.private",
    pane: "sharing.people",
    label: "Private",
    hint: "Keep a workspace out of a shared folder's audience.",
    keywords: ["private", "hide", "stop sharing", "shared folder"],
    scope: environment,
  },

  // Environments
  {
    id: "environments.name",
    pane: "environments.environments",
    label: "Name",
    labelKey: "settings.host.appearance.name.label",
    keywords: ["rename host", "label"],
    scope: device,
  },
  {
    id: "environments.color",
    pane: "environments.environments",
    label: "Color",
    labelKey: "settings.host.appearance.color.label",
    keywords: ["host color"],
    scope: device,
  },
  {
    id: "environments.badge",
    pane: "environments.environments",
    label: "Sidebar badge",
    labelKey: "settings.host.appearance.badge.label",
    keywords: ["host badge"],
    scope: device,
  },
  {
    id: "environments.restart",
    pane: "environments.environments",
    label: "Restart daemon",
    labelKey: "settings.host.daemon.restart.title",
    keywords: ["reboot", "reload host"],
    scope: environment,
  },
  {
    id: "environments.update",
    pane: "environments.environments",
    label: "Update daemon",
    labelKey: "settings.host.daemon.update.title",
    keywords: ["upgrade host"],
    scope: environment,
  },
  {
    id: "environments.remove",
    pane: "environments.environments",
    label: "Remove host",
    labelKey: "settings.host.daemon.remove.title",
    keywords: ["delete host", "disconnect", "danger zone"],
    scope: device,
  },
  {
    id: "environments.exceptions",
    pane: "environments.environments",
    label: "Node exceptions",
    keywords: ["environment exceptions", "exclusions", "excluded profiles", "availability"],
    scope: installation,
  },
  {
    id: "environments.connections.list",
    pane: "environments.connections",
    label: "Connections",
    labelKey: "settings.host.connections.title",
    keywords: ["add connection", "ssh", "relay", "tcp", "remote host", "pair device", "phone"],
    scope: device,
  },

  // Plugins & integrations
  {
    id: "plugins.plugins.open",
    pane: "plugins.plugins",
    label: "Plugins",
    hint: "Enable plugins, install extensions & open plugin screens",
    keywords: ["plugins", "extensions", "library", "plugin screens"],
    scope: installation,
  },
  {
    id: "plugins.enable",
    pane: "plugins.plugins",
    label: "Enable plugins",
    labelKey: "settings.plugins.globalTitle",
    keywords: ["extensions", "install plugin", "trusted plugins"],
    scope: installation,
  },
  {
    id: "plugins.integrations.cli",
    pane: "plugins.integrations",
    label: "Command line",
    labelKey: "settings.integrations.commandLine.title",
    keywords: ["cli", "install", "terminal command"],
    scope: device,
  },

  // Maintenance
  {
    id: "system.overview.customDomain",
    pane: "system.overview",
    label: "Custom domain",
    keywords: ["advanced", "https", "dns", "tls", "installation address"],
    requiresInstallation: true,
    scope: installation,
  },
  {
    id: "system.overview.domain",
    pane: "system.overview",
    label: "Domain",
    keywords: ["custom domain", "advanced", "https", "installation address"],
    requiresInstallation: true,
    scope: installation,
  },
  {
    id: "system.overview.resumeOnStartup",
    pane: "system.overview",
    label: "Resume threads after restart",
    labelKey: "settings.host.agents.resumeOnStartup.title",
    hint: "Continue interrupted work automatically.",
    keywords: ["restart", "crash", "resume prompt", "interrupted"],
    scope: environment,
  },
  {
    id: "system.overview.idleRuntimeCleanup",
    pane: "system.overview",
    label: "Release idle agents",
    labelKey: "settings.host.agents.idleRuntimeCleanup.title",
    hint: "Free up memory after an hour of inactivity.",
    keywords: ["memory", "idle", "stop process"],
    scope: environment,
  },
  {
    id: "system.overview.blockedWorkReview",
    pane: "system.overview",
    label: "Review blocked work",
    labelKey: "settings.host.agents.blockedWorkReview.title",
    hint: "Off by default. A short review after a thread stops with unfinished work.",
    keywords: [
      "blocked",
      "stuck",
      "stalled",
      "in progress",
      "usage",
      "weekly limit",
      "tokens",
      "review",
    ],
    scope: environment,
  },
  {
    id: "system.overview.typedQuestions",
    pane: "system.overview",
    label: "Find questions typed in a reply",
    labelKey: "settings.host.agents.typedQuestions.title",
    hint: "Off by default. Adds them to your open questions.",
    keywords: ["open questions", "missed questions", "ask", "prose", "tokens"],
    scope: environment,
  },
  {
    id: "system.overview.bypassApprovals",
    pane: "system.overview",
    label: "Approve harmless commands in Bypass mode",
    labelKey: "settings.host.agents.bypassApprovals.title",
    hint: "On by default. Commands that delete still ask you.",
    keywords: ["permission", "approval", "prompt", "bypass", "shell", "delete", "rm"],
    scope: environment,
  },
  {
    id: "maintenance.installation.access",
    pane: "maintenance.installation",
    label: "Installation owner",
    keywords: ["owner password", "unlock", "lock controls"],
    requiresInstallation: true,
    scope: installation,
  },
  {
    id: "maintenance.installation.owner",
    pane: "maintenance.installation",
    label: "Owner password",
    keywords: ["unlock", "owner access", "lock controls"],
    requiresInstallation: true,
    scope: installation,
  },
  {
    id: "maintenance.installation.restarts",
    pane: "maintenance.installation",
    label: "Host and container",
    keywords: ["restart approvals", "approve restart", "restart history", "daemon"],
    requiresInstallation: true,
    scope: installation,
  },
  {
    id: "maintenance.installation.automatic",
    pane: "maintenance.installation",
    label: "Automatic updates and restarts",
    keywords: ["auto update", "idle restart"],
    requiresInstallation: true,
    scope: installation,
  },
  {
    id: "maintenance.installation.authorization",
    pane: "maintenance.installation",
    label: "Full maintenance delegation",
    keywords: [
      "automatic maintenance authorization",
      "auto approve",
      "maintain the host",
      "maintain system services",
    ],
    requiresInstallation: true,
    scope: installation,
  },
  {
    id: "maintenance.installation.requestReadiness",
    pane: "maintenance.installation",
    label: "Request readiness",
    keywords: ["automatic", "manual", "needs approval"],
    requiresInstallation: true,
    scope: installation,
  },
  {
    id: "maintenance.installation.instructions",
    pane: "maintenance.installation",
    label: "Agent instruction changes",
    keywords: ["system prompt", "instruction request", "approve instructions"],
    requiresInstallation: true,
    scope: installation,
  },
  {
    id: "maintenance.installation.deliveryMode",
    pane: "development.development",
    label: "Live development",
    keywords: ["live dev", "delivery mode", "fast refresh", "hot reload", "lab", "live checkout"],
    requiresInstallation: true,
    scope: installation,
  },
  {
    id: "maintenance.installation.sessionHost",
    pane: "maintenance.installation",
    label: "Session host",
    keywords: ["durable sessions", "session host install"],
    requiresInstallation: true,
    scope: installation,
  },
  {
    id: "maintenance.updates.status",
    pane: "system.overview",
    label: "Installation status",
    keywords: ["install progress", "installation steps"],
    requiresInstallation: true,
    scope: installation,
  },
  {
    id: "maintenance.updates.vorteo",
    pane: "system.overview",
    label: "Interface version",
    keywords: ["Vorteo updates", "check for updates", "new commits", "host update task"],
    requiresInstallation: true,
    scope: installation,
  },
  {
    id: "maintenance.upstream.merge",
    pane: "development.development",
    label: "Paseo upstream updates",
    labelKey: "settings.about.upstreamUpdates.title",
    keywords: ["upstream merge", "host merge task", "copy host prompt"],
    requiresInstallation: true,
    scope: installation,
  },
  {
    id: "system.storage.cleanup",
    pane: "system.storage",
    label: "Worktree storage",
    keywords: ["storage", "worktrees", "disk", "cleanup", "delete", "prune", "reclaim"],
    requiresHost: true,
    scope: environment,
  },
];

export interface SettingsTarget {
  section: SettingsSectionId;
  /** The pane to scroll to, or null for the top of the section. */
  pane: string | null;
}

export function isSettingsSectionId(value: string): value is SettingsSectionId {
  return (SETTINGS_SECTION_IDS as readonly string[]).includes(value);
}

/**
 * Resolves a `/settings/<slug>` route to where it now lives. New section ids
 * open the section; slugs from the previous layout open the pane that absorbed
 * them, so bookmarks and agent-provided links keep working.
 */
export function resolveSettingsTarget(slug: string): SettingsTarget {
  // The old About address opens the pane, which now has a section of its own.
  if (slug === "about") return { section: "about", pane: "general.about" };
  if (isSettingsSectionId(slug)) return { section: slug, pane: null };
  if (slug === "host-updates") return { section: "system", pane: null };
  if (slug === "general") return { section: "profiles", pane: null };
  const pane = SETTINGS_PANES.find(
    (candidate) => candidate.id === slug || candidate.legacySlugs?.includes(slug),
  );
  if (pane) return { section: pane.section, pane: pane.id };
  return { section: "profiles", pane: null };
}

export interface SettingsAvailabilityContext {
  hardwareKeyboardPresent?: boolean;
  isDesktopApp: boolean;
  isWeb: boolean;
  isNative: boolean;
  hasHosts: boolean;
  hasInstallation: boolean;
  /** Absent means not a Lab. */
  isLab?: boolean;
  /** Whether a connected host advertises `features.sharing`. Absent means none does. */
  sharing?: boolean;
}

export function isAvailable(
  item: SettingsAvailability,
  context: SettingsAvailabilityContext,
): boolean {
  if (item.hardwareKeyboardOnly && !context.hardwareKeyboardPresent) return false;
  if (item.desktopOnly && !context.isDesktopApp) return false;
  if (item.webOnly && !context.isWeb) return false;
  if (item.browserOnly && (!context.isWeb || context.isDesktopApp)) return false;
  if (item.nativeOnly && !context.isNative) return false;
  if (item.requiresHost && !context.hasHosts) return false;
  if (item.requiresInstallation && !context.hasInstallation) return false;
  if (item.withoutInstallation && context.hasInstallation) return false;
  return isOptedIn(item, context);
}

/** Screens shown only where the installation or the device has asked for them. */
function isOptedIn(item: SettingsAvailability, context: SettingsAvailabilityContext): boolean {
  if (item.labOnly && !context.isLab) return false;
  if (item.sharingOnly && !context.sharing) return false;
  return true;
}

export function getSection(id: SettingsSectionId): SettingsSectionDefinition {
  const section = SETTINGS_SECTIONS.find((candidate) => candidate.id === id);
  if (!section) throw new Error(`Unknown settings section: ${id}`);
  return section;
}

export function getPane(id: string): SettingsPaneDefinition | undefined {
  return SETTINGS_PANES.find((pane) => pane.id === id);
}

export function panesForSection(
  section: SettingsSectionId,
  context: SettingsAvailabilityContext,
): SettingsPaneDefinition[] {
  return SETTINGS_PANES.filter((pane) => pane.section === section && isAvailable(pane, context));
}
