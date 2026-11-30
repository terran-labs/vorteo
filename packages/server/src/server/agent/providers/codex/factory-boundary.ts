import { createHash } from "node:crypto";
import { access, lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ProviderRuntimeSettings } from "@getpaseo/protocol/provider-config";
import { z } from "zod";

export type FactoryCodexBoundary = "checkout-write" | "no-tool-effects";
const builderProfile = "vorteo-factory-builder-v1";

/** Fresh, non-secret provenance from the trusted installation registry for one provider opening. */
export interface FactoryManagedCodexAccount {
  providerId: string;
  accountKey: string;
  codexHome: string;
  codexBinary: string;
}

export interface FactoryCodexOpening {
  identity: string;
  home: string;
  binary: string;
  environment: Record<string, string>;
  builder?: { cwd: string; gitRepository: string | null; identity: string };
}

async function builderPaths(cwd: string, binary: string) {
  if (
    !isAbsolute(cwd) ||
    (await realpath(cwd)) !== cwd ||
    contains("/private/tmp", cwd) ||
    contains("/private/var/folders", cwd)
  )
    throw new Error(
      "Factory Builder requires a canonical managed checkout outside system temporary roots.",
    );
  const dotGit = join(cwd, ".git");
  const [checkout, executable, git] = await Promise.all([lstat(cwd), lstat(binary), lstat(dotGit)]);
  if (!checkout.isDirectory() || !executable.isFile() || (await realpath(dotGit)) !== dotGit)
    throw new Error("Factory Builder could not verify its checkout and Git metadata.");
  let gitRepository: string | null = null;
  let linkedIdentity: number[] = [];
  if (git.isFile()) {
    const linked = /^gitdir: (\/[^\r\n]+)\r?\n?$/u.exec(await readFile(dotGit, "utf8"))?.[1];
    const repository = join(dirname(cwd), "repository.git");
    if (
      !linked ||
      !contains(join(repository, "worktrees"), linked) ||
      dirname(linked) !== join(repository, "worktrees") ||
      (await realpath(linked)) !== linked ||
      (await realpath(repository)) !== repository ||
      (await readFile(join(linked, "gitdir"), "utf8")).trim() !== dotGit ||
      resolve(linked, (await readFile(join(linked, "commondir"), "utf8")).trim()) !== repository
    )
      throw new Error("Factory Builder could not verify its original managed Git repository.");
    gitRepository = repository;
    const [common, worktree] = await Promise.all([lstat(repository), lstat(linked)]);
    if (!common.isDirectory() || !worktree.isDirectory())
      throw new Error("Factory Builder requires managed Git metadata directories.");
    linkedIdentity = [common.dev, common.ino, worktree.dev, worktree.ino];
  } else if (!git.isDirectory()) {
    throw new Error("Factory Builder requires ordinary or managed linked Git metadata.");
  }
  const identity = createHash("sha256")
    .update(
      JSON.stringify([
        builderProfile,
        cwd,
        gitRepository,
        checkout.dev,
        checkout.ino,
        git.dev,
        git.ino,
        linkedIdentity,
        executable.dev,
        executable.ino,
        executable.size,
        executable.mtimeMs,
      ]),
    )
    .digest("hex");
  return { cwd, gitRepository, identity };
}

function builderFilesystem(opening: FactoryCodexOpening) {
  if (!opening.builder) throw new Error("Factory Builder has no verified workspace profile.");
  const { cwd, gitRepository } = opening.builder;
  return {
    ":root": "deny",
    ":minimal": "read",
    ":tmpdir": "deny",
    ":slash_tmp": "deny",
    "/bin": "read",
    "/usr/bin": "read",
    [opening.binary]: "read",
    [cwd]: { ".": "write", ".codex": "deny", ".git": "read" },
    ...(gitRepository ? { [gitRepository]: "read" } : {}),
  };
}

function tomlTable(values: Record<string, unknown>): string {
  return (
    "{" +
    Object.entries(values)
      .map(([key, value]) => {
        const encoded =
          value && typeof value === "object" && !Array.isArray(value)
            ? tomlTable(Object.fromEntries(Object.entries(value)))
            : JSON.stringify(value);
        return `${JSON.stringify(key)}=${encoded}`;
      })
      .join(",") +
    "}"
  );
}

function contains(root: string, candidate: string): boolean {
  const child = relative(root, candidate);
  return child !== ".." && !child.startsWith(".." + sep) && !isAbsolute(child);
}

async function canonical(path: string): Promise<string> {
  if (!isAbsolute(path)) throw new Error("Factory Codex requires an absolute native path.");
  return realpath(path);
}

async function verifyNativeCommand(
  command: ProviderRuntimeSettings["command"],
  binary: string,
): Promise<void> {
  if (!command || command.mode === "default") return;
  if (command.mode === "append" && !command.args?.length) return;
  if (
    command.mode === "replace" &&
    command.argv.length === 1 &&
    (await canonical(command.argv[0])) === binary
  )
    return;
  throw new Error("The selected Factory Codex provider has an unverified native command.");
}

async function verifyManagedPaths(home: string, binary: string, cwd: string): Promise<void> {
  const [homeInfo, binaryInfo, checkout] = await Promise.all([
    stat(home),
    stat(binary),
    canonical(cwd),
  ]);
  if (
    !homeInfo.isDirectory() ||
    homeInfo.uid !== process.getuid?.() ||
    (homeInfo.mode & 0o022) !== 0 ||
    !binaryInfo.isFile() ||
    (binaryInfo.mode & 0o022) !== 0 ||
    (binaryInfo.uid !== 0 && binaryInfo.uid !== process.getuid?.())
  ) {
    throw new Error("The selected Factory Codex provider has unverified native paths.");
  }
  if (contains(home, checkout) || contains(checkout, home) || contains(checkout, binary)) {
    throw new Error("Factory requires a native Codex home and binary outside the runner checkout.");
  }
  await access(binary, constants.X_OK);
}

export async function openManagedFactoryCodex(input: {
  account: FactoryManagedCodexAccount | null | undefined;
  providerId: string;
  runtime: ProviderRuntimeSettings | undefined;
  cwd: string;
  boundary: FactoryCodexBoundary;
  previous?: { identity: unknown };
}): Promise<FactoryCodexOpening> {
  const { account, providerId, runtime, cwd, boundary, previous } = input;
  if (!account?.accountKey || account.providerId !== providerId) {
    throw new Error("The selected Factory Codex provider has no verified managed account.");
  }
  const { codexHome, codexBinary, accountKey } = account;
  const configuredHome = runtime?.env?.CODEX_HOME;
  if (!configuredHome || runtime?.env?.OPENAI_BASE_URL?.trim()) {
    throw new Error(
      "Factory Codex requires an explicit managed home and the native OpenAI provider.",
    );
  }
  const [home, binary, providerHome] = await Promise.all([
    canonical(codexHome),
    canonical(codexBinary),
    canonical(configuredHome),
  ]);
  if (home !== providerHome)
    throw new Error("The selected Factory Codex home differs from its provider binding.");
  const builder = boundary === "checkout-write" ? await builderPaths(cwd, binary) : undefined;
  const identity = createHash("sha256")
    .update(
      JSON.stringify([
        providerId,
        accountKey,
        home,
        binary,
        ...(builder ? [builder.identity] : []),
      ]),
    )
    .digest("hex");
  if (previous && previous.identity !== identity) {
    throw new Error(
      builder
        ? "The saved Builder has no matching isolation receipt. Preserve the saved thread and start only from a verified checkout."
        : "The selected Factory Codex account changed before resume.",
    );
  }
  await verifyNativeCommand(runtime?.command, binary);
  await verifyManagedPaths(home, binary, cwd);
  return {
    identity,
    home,
    binary,
    ...(builder ? { builder } : {}),
    environment: { HOME: home, CODEX_HOME: home, PATH: "/usr/bin:/bin", SHELL: "/bin/sh" },
  };
}

const commonDisabled = [
  "apps",
  "plugins",
  "plugin_sharing",
  "remote_plugin",
  "recommended_plugins",
  "tool_suggest",
  "browser_use",
  "browser_use_external",
  "browser_use_full_cdp_access",
  "in_app_browser",
  "computer_use",
  "hooks",
  "shell_snapshot",
  "goals",
  "multi_agent",
  "multi_agent_v2",
  "skill_search",
  "skill_mcp_dependency_install",
  "default_mode_request_user_input",
] as const;

function disabled(boundary: FactoryCodexBoundary): readonly string[] {
  return boundary === "checkout-write"
    ? commonDisabled
    : [...commonDisabled, "shell_tool", "unified_exec", "view_image"];
}

const shellPolicy = { inherit: "none", set: { PATH: "/usr/bin:/bin" } } as const;
const builderShellPolicy = {
  inherit: "none",
  set: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
} as const;
const unset = z.null().optional();
const resolvedBuilderProfile = z.strictObject({
  description: unset,
  extends: unset,
  workspace_roots: unset,
  filesystem: z.record(z.string(), z.unknown()),
  network: z.strictObject({
    enabled: z.literal(false),
    proxy_url: unset,
    enable_socks5: unset,
    socks_url: unset,
    enable_socks5_udp: unset,
    allow_upstream_proxy: unset,
    dangerously_allow_non_loopback_proxy: unset,
    dangerously_allow_all_unix_sockets: unset,
    mode: unset,
    domains: unset,
    unix_sockets: unset,
    allow_local_binding: unset,
    mitm: unset,
  }),
});
const builderConfig = z.object({
  config: z.object({
    default_permissions: z.literal(builderProfile),
    sandbox_mode: unset,
    permissions: z.record(z.string(), z.unknown()),
    project_doc_max_bytes: z.literal(0),
  }),
  layers: z
    .array(
      z.object({
        name: z.discriminatedUnion("type", [
          z.object({ type: z.literal("sessionFlags") }),
          z.object({ type: z.literal("system"), file: z.string() }),
          z.object({ type: z.literal("user"), file: z.string() }),
          z.object({ type: z.literal("project"), dotCodexFolder: z.string() }),
        ]),
      }),
    )
    .min(1),
});

async function verifyBuilderConfig(opening: FactoryCodexOpening, result: unknown) {
  const parsed = builderConfig.safeParse(result);
  if (!parsed.success || !opening.builder)
    throw new Error("Codex did not report the resolved Builder isolation profile.");
  const effective = resolvedBuilderProfile.safeParse(
    parsed.data.config.permissions[builderProfile],
  );
  if (!effective.success)
    throw new Error("Codex resolved an unexpected Builder isolation profile.");
  const filesystem = { ...effective.data.filesystem };
  if (filesystem.glob_scan_max_depth === null) delete filesystem.glob_scan_max_depth;
  if (!isDeepStrictEqual(filesystem, builderFilesystem(opening)))
    throw new Error("Codex resolved broader or different Builder filesystem permissions.");
  const current = await builderPaths(opening.builder.cwd, opening.binary);
  if (current.identity !== opening.builder.identity)
    throw new Error("The Factory Builder checkout or binary changed.");
  for (const { name } of parsed.data.layers) {
    if (name.type === "sessionFlags") continue;
    const root = name.type === "project" ? name.dotCodexFolder : dirname(name.file);
    const rules = await readdir(join(root, "rules")).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    if (rules.length)
      throw new Error("Factory Builder requires an empty Codex command rules directory.");
  }
}
const codexConfig = z.object({
  config: z.object({
    features: z.record(z.string(), z.unknown()),
    mcp_servers: z.record(z.string(), z.unknown()),
    plugins: z.record(z.string(), z.unknown()),
    notify: z.null().optional(),
    allow_login_shell: z.literal(false),
    web_search: z.literal("disabled"),
    model_provider: z.string(),
    openai_base_url: z.null().optional(),
    chatgpt_base_url: z.union([z.literal("https://chatgpt.com/backend-api/"), z.null()]).optional(),
    shell_environment_policy: z.object({
      inherit: z.literal(shellPolicy.inherit),
      set: z.record(z.string(), z.string()),
      experimental_use_profile: z.union([z.literal(false), z.null()]).optional(),
    }),
  }),
});

export function factoryCodexConfig(boundary: FactoryCodexBoundary): Record<string, unknown> {
  return {
    features: Object.fromEntries(disabled(boundary).map((feature) => [feature, false])),
    mcp_servers: {},
    plugins: {},
    allow_login_shell: false,
    shell_environment_policy: boundary === "checkout-write" ? builderShellPolicy : shellPolicy,
    web_search: "disabled",
  };
}

export function factoryCodexArgs(
  boundary: FactoryCodexBoundary,
  opening?: FactoryCodexOpening,
): string[] {
  const args = [
    ...disabled(boundary).flatMap((feature) => ["--disable", feature]),
    "-c",
    "mcp_servers={}",
    "-c",
    "plugins={}",
    "-c",
    "allow_login_shell=false",
    "-c",
    'shell_environment_policy.inherit="none"',
    "-c",
    `shell_environment_policy.set=${tomlTable(
      boundary === "checkout-write" ? builderShellPolicy.set : shellPolicy.set,
    )}`,
    "-c",
    'web_search="disabled"',
    "-c",
    'model_provider="openai"',
  ];
  if (boundary === "checkout-write") {
    if (!opening) throw new Error("Factory Builder has no verified workspace profile.");
    const profile = tomlTable({
      filesystem: builderFilesystem(opening),
      network: { enabled: false },
    });
    args.push(
      "-c",
      `default_permissions="${builderProfile}"`,
      "-c",
      `permissions.${builderProfile}=${profile}`,
      "-c",
      "project_doc_max_bytes=0",
    );
  }
  return args;
}

export async function verifyFactoryCodexConfig(
  boundary: FactoryCodexBoundary,
  cwd: string,
  result: unknown,
  opening?: FactoryCodexOpening,
): Promise<void> {
  const parsed = codexConfig.safeParse(result);
  const config = parsed.success ? parsed.data.config : null;
  if (
    process.platform !== "darwin" ||
    !isAbsolute(cwd) ||
    (await realpath(cwd)) !== cwd ||
    !config ||
    config.model_provider !== "openai" ||
    !isDeepStrictEqual(
      config.shell_environment_policy.set,
      boundary === "checkout-write" ? builderShellPolicy.set : shellPolicy.set,
    ) ||
    Object.keys(config.mcp_servers).length ||
    Object.keys(config.plugins).length ||
    disabled(boundary).some((feature) => config.features[feature] !== false)
  )
    throw new Error("Codex did not verify the Factory tool and shell boundary.");
  if (boundary === "checkout-write") {
    if (!opening) throw new Error("Factory Builder has no verified workspace profile.");
    await verifyBuilderConfig(opening, result);
  }
}

export function factoryCodexThread(boundary: FactoryCodexBoundary, cwd: string) {
  return {
    cwd,
    runtimeWorkspaceRoots: [cwd],
    approvalPolicy: "never",
    approvalsReviewer: "user",
    ...(boundary === "checkout-write" ? { permissions: builderProfile } : { sandbox: "read-only" }),
    config: factoryCodexConfig(boundary),
  };
}

export function factoryCodexTurn(boundary: FactoryCodexBoundary, cwd: string) {
  const thread = factoryCodexThread(boundary, cwd);
  return {
    cwd,
    approvalPolicy: thread.approvalPolicy,
    approvalsReviewer: thread.approvalsReviewer,
    config: thread.config,
    ...(boundary === "no-tool-effects"
      ? { sandboxPolicy: { type: "readOnly", networkAccess: false } }
      : {}),
  };
}

const thread = z.object({
  approvalPolicy: z.literal("never"),
  approvalsReviewer: z.literal("user"),
  cwd: z.string(),
  runtimeWorkspaceRoots: z.tuple([z.string()]),
  activePermissionProfile: z.object({ id: z.string(), extends: z.string().nullable() }).nullish(),
  instructionSources: z.array(z.string()).optional(),
  thread: z.object({ id: z.string().min(1) }),
  sandbox: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("readOnly"), networkAccess: z.literal(false) }),
    z.strictObject({
      type: z.literal("workspaceWrite"),
      writableRoots: z.array(z.string()).max(1),
      networkAccess: z.literal(false),
      excludeSlashTmp: z.literal(true),
      excludeTmpdirEnvVar: z.literal(true),
    }),
  ]),
});

export function verifyFactoryCodexThread(
  boundary: FactoryCodexBoundary,
  cwd: string,
  result: unknown,
  expectedThread?: string,
): string {
  const parsed = thread.safeParse(result);
  const scope = boundary === "checkout-write" ? "workspaceWrite" : "readOnly";
  if (
    !parsed.success ||
    parsed.data.cwd !== cwd ||
    parsed.data.runtimeWorkspaceRoots[0] !== cwd ||
    parsed.data.sandbox.type !== scope ||
    (boundary === "checkout-write" &&
      (parsed.data.activePermissionProfile?.id !== builderProfile ||
        parsed.data.activePermissionProfile.extends !== null ||
        parsed.data.instructionSources?.length !== 0 ||
        (parsed.data.sandbox.type === "workspaceWrite" &&
          parsed.data.sandbox.writableRoots.some((path) => path !== cwd)))) ||
    (expectedThread && parsed.data.thread.id !== expectedThread)
  )
    throw new Error("Codex did not verify the Factory thread sandbox.");
  return parsed.data.thread.id;
}
