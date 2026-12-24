#!/usr/bin/env node
// Preview continuity.
//
// Evidence about one managed preview service, kept by the review proxy that
// fronts it. A healthy listener or an open live-reload socket says nothing
// about which code a tab is showing, so four revisions are tracked apart and
// anything not proven is reported as unknown:
//
//   source   the checkout the service actually runs in (cwd, HEAD, dirty files)
//   client   what the app says it is serving          (project evidence hook)
//   backend  what the app's backend process loaded    (project evidence hook)
//   tab      what each open tab says it applied       (browser acknowledgement)
//
// The platform owns identity, bookkeeping, deferral and persistence. The
// project owns the meaning of its revisions, how sibling work is integrated
// and how occupied backend state is kept; it supplies those as hooks. See
// docs/preview-gallery.md for the contract.
//
// Agent CLI (reads the state file, then talks to the proxy on loopback):
//   node preview-continuity.mjs status|integrate|backend-update|owner \
//     --workspace ID [--service NAME] [--state-dir DIR] [--force] [--agent ID] [--title TEXT]

import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream, realpathSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readlink,
  realpath,
  rename,
  writeFile,
} from "node:fs/promises";
import { once } from "node:events";
import http from "node:http";
import os from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);

export const CONTINUITY_PREFIX = "/__vorteo_preview/";
export const TAB_MARKER = "data-vorteo-preview-tab";
const MAX_TABS = 50;
const MAX_LIST = 50;
const MAX_TEXT = 200;
const MAX_HOOK_OUTPUT = 64 * 1024;

/**
 * Fingerprints the checkout a preview runs in. Call it with the service's own
 * working directory, never a path taken from a ledger or a status file: the
 * point is to learn where the command really runs. Nothing is staged, stashed
 * or written.
 */
export async function readPreviewSource(directory = process.cwd()) {
  const cwd = await realpath(directory);
  const git = async (...args) =>
    (
      await execute("git", ["--no-optional-locks", ...args], {
        cwd,
        timeout: 15_000,
        maxBuffer: 4 * 1024 * 1024,
      })
    ).stdout;
  const root = (await git("rev-parse", "--show-toplevel")).trimEnd();
  const head = (await git("rev-parse", "--verify", "HEAD")).trim();
  const changed = (
    await git("status", "--porcelain=v1", "--no-renames", "--untracked-files=all", "-z")
  )
    .split("\0")
    .filter(Boolean);
  if (changed.length === 0) return { cwd, head, dirty: 0, revision: head };
  // A second edit to an already dirty file changes neither HEAD nor the status
  // listing, so the contents themselves go into the fingerprint.
  const digest = createHash("sha256").update(head);
  for (const entry of changed.sort()) {
    const path = join(root, entry.slice(3));
    digest.update(JSON.stringify(entry));
    const stat = await lstat(path).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!stat) continue;
    digest.update(String(stat.mode));
    if (stat.isSymbolicLink()) digest.update(await readlink(path));
    else if (stat.isFile()) {
      const file = createHash("sha256");
      for await (const chunk of createReadStream(path)) file.update(chunk);
      digest.update(file.digest());
    } else {
      // A nested repository or other non-file: its identity is its listing.
      digest.update("other");
    }
  }
  return {
    cwd,
    head,
    dirty: changed.length,
    revision: `${head}.${digest.digest("hex").slice(0, 16)}`,
  };
}

function text(value, max = MAX_TEXT) {
  return typeof value === "string" && value.trim() !== "" ? value.trim().slice(0, max) : null;
}

function textList(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => text(entry))
    .filter(Boolean)
    .slice(0, MAX_LIST);
}

/** Keeps only the fields the evidence contract names, bounded in size. */
export function normalizeEvidence(raw) {
  if (!raw || typeof raw !== "object") return null;
  const occupied =
    Number.isInteger(raw.occupied) && raw.occupied >= 0 ? Math.min(raw.occupied, 1e6) : null;
  return { client: text(raw.client), backend: text(raw.backend), occupied };
}

function normalizeIntegration(raw) {
  const value = raw && typeof raw === "object" ? raw : {};
  return {
    integrated: textList(value.integrated),
    pending: textList(value.pending),
    excluded: textList(value.excluded),
    conflicts: textList(value.conflicts),
  };
}

/** A served revision matches the source when it names the same commit or fingerprint. */
function sameRevision(source, served) {
  if (!source?.revision || !served) return null;
  if (served === source.revision) return true;
  if (source.dirty > 0) return false;
  return served.length >= 7 && source.head.startsWith(served);
}

function lastJsonLine(output) {
  const lines = output.split("\n").filter((line) => line.trim() !== "");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      return JSON.parse(lines[index]);
    } catch {
      // Keep looking: hooks may log after their result.
    }
  }
  return null;
}

/**
 * Runs a project hook command in the service checkout and captures bounded
 * output. The command gets its own process group, so a timeout stops whatever
 * it started too, not only the shell.
 */
export async function runHookCommand(
  command,
  { cwd, env = {}, timeoutMs = 10 * 60_000, killGraceMs = 5_000 } = {},
) {
  const child = spawn("sh", ["-c", command], {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let stdout = "";
  let stderr = "";
  let failure = null;
  let timedOut = false;
  let grace = null;
  const keep = (current, chunk) => (current + chunk).slice(-MAX_HOOK_OUTPUT);
  child.stdout.on("data", (chunk) => (stdout = keep(stdout, chunk)));
  child.stderr.on("data", (chunk) => (stderr = keep(stderr, chunk)));
  child.on("error", (error) => {
    failure = error;
  });
  const signalGroup = (signal) => {
    try {
      process.kill(-child.pid, signal);
    } catch {
      child.kill(signal);
    }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    signalGroup("SIGTERM");
    grace = setTimeout(() => {
      signalGroup("SIGKILL");
      // A process that left the group may still hold the pipes open.
      child.stdout.destroy();
      child.stderr.destroy();
    }, killGraceMs);
    grace.unref?.();
  }, timeoutMs);
  timer.unref?.();
  // A command that cannot start still closes, after reporting its error.
  const [code, signal] = await once(child, "close");
  clearTimeout(timer);
  clearTimeout(grace);
  if (failure) return { code: 127, stdout, stderr: String(failure.message) };
  if (timedOut) return { code: 124, stdout, stderr: `${stderr}\ntimed out after ${timeoutMs} ms` };
  return { code: code ?? (signal ? 143 : 1), stdout, stderr };
}

/** Evidence hook over HTTP: the app answers a JSON object on its own listener. */
export function createHttpEvidence(target, path, { timeoutMs = 1_000 } = {}) {
  return () =>
    new Promise((resolve) => {
      const req = http.get(
        { host: target.host, port: target.port, path, agent: false, timeout: timeoutMs },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            resolve(null);
            return;
          }
          const chunks = [];
          let size = 0;
          res.on("data", (chunk) => {
            size += chunk.length;
            if (size > 16 * 1024) req.destroy();
            else chunks.push(chunk);
          });
          res.on("end", () => {
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            } catch {
              resolve(null);
            }
          });
          res.on("error", () => resolve(null));
        },
      );
      req.on("timeout", () => req.destroy());
      req.on("error", () => resolve(null));
    });
}

export function continuityStateFile({ stateDir, workspaceId, service }) {
  const safe = (value) =>
    String(value)
      .replace(/[^A-Za-z0-9._-]/g, "_")
      .slice(0, 120);
  return join(stateDir, safe(workspaceId), `${safe(service)}.json`);
}

export function defaultStateDir(env = process.env) {
  return join(env.PASEO_HOME || join(os.homedir(), ".paseo"), "preview-continuity");
}

function tokenMatches(expected, given) {
  if (typeof given !== "string") return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * True only for a request a page of this preview made to its own origin.
 * Browsers attach these headers themselves, so another site cannot forge them.
 */
function fromSamePage(req) {
  const site = req.headers["sec-fetch-site"];
  if (typeof site === "string") return site === "same-origin";
  const origin = req.headers.origin;
  if (typeof origin !== "string") return false;
  try {
    const host = new URL(origin).host;
    return host === req.headers.host || host === req.headers["x-forwarded-host"];
  } catch {
    return false;
  }
}

/** A checkout as shown to a request without the control token: no full path, no error text. */
function publicSource(source) {
  if (!source) return source;
  const { error, ...rest } = source;
  return {
    ...rest,
    cwd: typeof source.cwd === "string" ? basename(source.cwd) : null,
    ...(error ? { error: "unreadable" } : {}),
  };
}

/**
 * Status for anyone who can open the preview, including scripts running in
 * it. Hook error output can quote tokens and URLs, so only its presence shows.
 */
function publicStatus(full) {
  return {
    ...full,
    source: {
      ...full.source,
      actual: publicSource(full.source.actual),
      intended: publicSource(full.source.intended),
    },
    integration: { ...full.integration, error: null },
    backend: { ...full.backend, error: null },
  };
}

const TAB_SCRIPT = `(() => {
  if (window.__vorteoPreviewTab) return;
  window.__vorteoPreviewTab = true;
  const key = "vorteo-preview-tab";
  let id = null;
  try { id = sessionStorage.getItem(key); } catch {}
  if (!id) {
    id = (crypto.randomUUID ? crypto.randomUUID() : Date.now() + "-" + Math.random()).toString();
    try { sessionStorage.setItem(key, id); } catch {}
  }
  const applied = () => {
    if (typeof window.__VORTEO_PREVIEW_APPLIED__ === "string") return window.__VORTEO_PREVIEW_APPLIED__;
    const meta = document.querySelector('meta[name="vorteo-preview-revision"]');
    return meta ? meta.getAttribute("content") : null;
  };
  const url = "${CONTINUITY_PREFIX}ack";
  const send = (closed) => {
    const body = JSON.stringify({ tabId: id, applied: applied(), closed: closed === true });
    if (closed && navigator.sendBeacon) { navigator.sendBeacon(url, body); return; }
    fetch(url, { method: "POST", body, keepalive: true, headers: { "content-type": "text/plain" } }).catch(() => {});
  };
  send(false);
  setInterval(() => send(false), 15000);
  addEventListener("pagehide", () => send(true));
  window.__vorteoPreviewAck = () => send(false);
})();
`;

const STATUS_PAGE = `<!doctype html><meta charset="utf-8"><title>Preview status</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font:14px/1.5 system-ui,sans-serif;margin:24px;max-width:760px;color-scheme:light dark}
h1{font-size:18px}dt{font-weight:600;margin-top:12px}dd{margin:0;overflow-wrap:anywhere}
.unknown{opacity:.6}</style><h1>Preview status</h1><dl id="out">Loading…</dl>
<script>
const show = (v) => v === null || v === undefined ? '<span class="unknown">unknown</span>' : String(v).replace(/[&<>]/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;"}[c]));
const row = (k, v) => "<dt>" + k + "</dt><dd>" + v + "</dd>";
async function load() {
  const s = await (await fetch("status", { cache: "no-store" })).json();
  const tabs = s.tabs.map((t) => show(t.applied) + (t.connected ? (t.fresh ? " (current)" : " (connected)") : " (disconnected)")).join("<br>") || show(null);
  document.getElementById("out").innerHTML =
    row("Service", show(s.identity.workspaceId) + " · " + show(s.identity.service)) +
    row("Owner", show(s.owner && (s.owner.title || s.owner.agentId))) +
    row("Freshness", show(s.freshness)) +
    row("Source checkout", show(s.source.actual && s.source.actual.cwd)) +
    row("Source revision", show(s.source.actual && s.source.actual.revision) + (s.source.actual && s.source.actual.dirty ? " · " + s.source.actual.dirty + " uncommitted" : "")) +
    row("Intended checkout", show(s.source.intended && s.source.intended.cwd) + (s.source.sameCheckout === false ? " · different from where the service runs" : "")) +
    row("Served client", show(s.served.client)) +
    row("Backend", show(s.served.backend) + (s.backend.pendingUpdate ? " · update waiting" : "")) +
    row("Occupied", show(s.backend.occupied)) +
    row("Tabs", tabs) +
    row("Pending work", s.integration.pending.map(show).join("<br>") || "none") +
    row("Conflicts", s.integration.conflicts.map(show).join("<br>") || "none") +
    row("Excluded", s.integration.excluded.map(show).join("<br>") || "none") +
    row("Last integration", show(s.integration.state) + (s.integration.hasError ? " · failed, details through the agent command" : "")) +
    row("Last working page served", show(s.stalePages.count ? s.stalePages.count + " times" : "never"));
}
load(); setInterval(load, 5000);
</script>`;

/**
 * Creates the continuity record for one service. Every hook is optional;
 * without one, the matching evidence stays unknown.
 */
export function createContinuity({
  cwd = process.cwd(),
  intendedSource = null,
  identity = {},
  stateFile = null,
  fetchEvidence = null,
  integrate = null,
  updateBackend = null,
  readSource = readPreviewSource,
  now = Date.now,
  tabTimeoutMs = 75_000,
  recheckMs = 5_000,
  sourceTtlMs = 2_000,
  port = null,
} = {}) {
  const tabs = new Map();
  const state = {
    version: 1,
    identity: {
      workspaceId: text(identity.workspaceId),
      service: text(identity.service) ?? "preview",
      origin: text(identity.origin, 300),
    },
    owner: null,
    controlToken: randomBytes(24).toString("hex"),
    integration: {
      state: "never",
      ranAt: null,
      source: null,
      error: null,
      ...normalizeIntegration(null),
    },
    backend: { pendingUpdate: false, deferredSince: null, updatedAt: null, error: null },
    stalePages: { count: 0, lastAt: null },
  };
  let integrating = null;
  let updating = null;
  let recheck = null;
  let saving = Promise.resolve();
  let reading = null;
  const sources = new Map();

  /**
   * Reading a checkout runs git and hashes every changed file. Anyone who can
   * open the preview can ask for status, so callers share one read per
   * directory and its answer for a short while.
   */
  const cachedSource = (directory) => {
    const hit = sources.get(directory);
    if (hit && (hit.pending || now() - hit.at < sourceTtlMs)) return hit.promise;
    const entry = { pending: true, at: 0, promise: null };
    entry.promise = readSource(directory).finally(() => {
      entry.pending = false;
      entry.at = now();
    });
    sources.set(directory, entry);
    return entry.promise;
  };

  const save = () => {
    if (!stateFile) return saving;
    const body = JSON.stringify(
      { ...state, port, pid: process.pid, cwd, savedAt: new Date(now()).toISOString() },
      null,
      2,
    );
    saving = saving
      .then(async () => {
        await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 });
        const temporary = `${stateFile}.${process.pid}.tmp`;
        await writeFile(temporary, body, { mode: 0o600 });
        await chmod(temporary, 0o600);
        await rename(temporary, stateFile);
        return true;
      })
      .catch(() => {});
    return saving;
  };

  /** Restores what must outlive a service restart or a change of owning thread. */
  const load = async () => {
    if (!stateFile) return;
    let saved = null;
    try {
      saved = JSON.parse(await readFile(stateFile, "utf8"));
    } catch {
      saved = null;
    }
    if (saved && saved.version === 1 && typeof saved === "object") {
      if (saved.owner && typeof saved.owner === "object") {
        state.owner = {
          agentId: text(saved.owner.agentId),
          title: text(saved.owner.title),
          since: text(saved.owner.since),
        };
      }
      if (saved.integration && typeof saved.integration === "object") {
        state.integration = {
          state: text(saved.integration.state) ?? "never",
          ranAt: text(saved.integration.ranAt),
          source: text(saved.integration.source),
          error: text(saved.integration.error, 2000),
          ...normalizeIntegration(saved.integration),
        };
      }
      if (saved.backend?.pendingUpdate === true) {
        state.backend.pendingUpdate = true;
        state.backend.deferredSince = text(saved.backend.deferredSince);
      }
    }
    await save();
    if (state.backend.pendingUpdate) scheduleRecheck();
  };

  const readEvidence = async () => {
    try {
      return normalizeEvidence(await fetchEvidence());
    } catch {
      return null;
    }
  };
  /** Concurrent callers share one request to the app. */
  const evidence = () => {
    if (!fetchEvidence) return Promise.resolve(null);
    reading ??= readEvidence().finally(() => {
      reading = null;
    });
    return reading;
  };

  const ack = ({ tabId, applied, closed } = {}) => {
    const id = text(tabId, 80);
    if (!id) return false;
    if (closed === true) {
      tabs.delete(id);
      return true;
    }
    if (!tabs.has(id) && tabs.size >= MAX_TABS) {
      const oldest = [...tabs.entries()].sort((a, b) => a[1].seenAt - b[1].seenAt)[0];
      tabs.delete(oldest[0]);
    }
    tabs.set(id, { applied: text(applied), seenAt: now() });
    return true;
  };

  const status = async () => {
    const [actual, intended, reported] = await Promise.all([
      cachedSource(cwd).catch((error) => ({ cwd, error: String(error.message).slice(0, 300) })),
      intendedSource ? cachedSource(intendedSource).catch(() => null) : null,
      evidence(),
    ]);
    const served = { client: reported?.client ?? null, backend: reported?.backend ?? null };
    const current = now();
    for (const [id, tab] of tabs) {
      if (current - tab.seenAt > 10 * 60_000) tabs.delete(id);
    }
    const tabList = [...tabs.entries()].map(([id, tab]) => {
      const connected = current - tab.seenAt <= tabTimeoutMs;
      return {
        id,
        applied: tab.applied,
        connected,
        // A tab that stopped answering proves nothing about what is on screen now.
        fresh: connected && served.client !== null && tab.applied === served.client,
        lastSeenAt: new Date(tab.seenAt).toISOString(),
      };
    });
    const connected = tabList.filter((tab) => tab.connected);
    let freshness = "unknown";
    if (served.client !== null && connected.length > 0) {
      freshness = connected.every((tab) => tab.fresh) ? "current" : "stale";
    }
    return {
      identity: state.identity,
      owner: state.owner,
      source: {
        actual,
        intended,
        sameCheckout: intended && actual.revision ? intended.cwd === actual.cwd : null,
        sameRevision: intended && actual.revision ? intended.revision === actual.revision : null,
      },
      served: {
        ...served,
        clientMatchesSource: sameRevision(actual, served.client),
        backendMatchesSource: sameRevision(actual, served.backend),
      },
      tabs: tabList,
      freshness,
      integration: { ...state.integration, hasError: state.integration.error !== null },
      backend: {
        ...state.backend,
        hasError: state.backend.error !== null,
        occupied: reported?.occupied ?? null,
      },
      stalePages: state.stalePages,
    };
  };

  /** Runs the project's integration hook once; concurrent requests share the run. */
  const runIntegration = () => {
    if (!integrate) return Promise.resolve({ ok: false, reason: "no-hook" });
    integrating ??= (async () => {
      const source = await readSource(cwd).catch(() => null);
      const ranAt = new Date(now()).toISOString();
      try {
        const result = normalizeIntegration(await integrate({ source }));
        const after = await readSource(cwd).catch(() => null);
        state.integration = {
          state: result.conflicts.length > 0 ? "conflicts" : "ok",
          ranAt,
          source: after?.revision ?? null,
          error: null,
          ...result,
        };
      } catch (error) {
        // A failed integration changes nothing else: the app keeps serving what worked.
        state.integration = {
          ...state.integration,
          state: "failed",
          ranAt,
          error: String(error?.message ?? error).slice(-2000),
        };
      }
      sources.clear();
      await save();
      return { ok: state.integration.state === "ok", integration: state.integration };
    })().finally(() => {
      integrating = null;
    });
    return integrating;
  };

  function scheduleRecheck() {
    if (recheck || !updateBackend) return;
    recheck = setTimeout(() => {
      recheck = null;
      void requestBackendUpdate({});
    }, recheckMs);
    recheck.unref?.();
  }

  const applyBackendUpdate = async (force) => {
    const reported = fetchEvidence ? await readEvidence() : null;
    const occupied = reported?.occupied ?? null;
    if (!force && occupied !== 0) {
      if (!state.backend.pendingUpdate) {
        state.backend.pendingUpdate = true;
        state.backend.deferredSince = new Date(now()).toISOString();
        await save();
      }
      scheduleRecheck();
      return { ok: false, reason: occupied === null ? "occupancy-unknown" : "occupied", occupied };
    }
    try {
      await updateBackend({ occupied });
      state.backend = {
        pendingUpdate: false,
        deferredSince: null,
        updatedAt: new Date(now()).toISOString(),
        error: null,
      };
      await save();
      return { ok: true };
    } catch (error) {
      state.backend.pendingUpdate = true;
      state.backend.deferredSince ??= new Date(now()).toISOString();
      state.backend.error = String(error?.message ?? error).slice(-2000);
      await save();
      return { ok: false, reason: "failed", error: state.backend.error };
    }
  };

  /**
   * Applies a backend update only when the app reports no occupants. Otherwise
   * the update is recorded as waiting and retried; unknown occupancy counts as
   * occupied, because in-memory state cannot be restored after the fact.
   * The in-flight request is claimed before anything is awaited, so callers
   * that arrive together share one run and the hook never runs twice at once.
   */
  function requestBackendUpdate({ force = false } = {}) {
    if (!updateBackend) return Promise.resolve({ ok: false, reason: "no-hook" });
    updating ??= applyBackendUpdate(force).finally(() => {
      updating = null;
    });
    return updating;
  }

  const setOwner = async ({ agentId, title } = {}) => {
    const id = text(agentId);
    if (!id) return false;
    state.owner = { agentId: id, title: text(title), since: new Date(now()).toISOString() };
    await save();
    return true;
  };

  const recordStalePage = () => {
    state.stalePages = { count: state.stalePages.count + 1, lastAt: new Date(now()).toISOString() };
    void save();
  };

  const readBody = (req, limit = 4096) =>
    new Promise((resolve) => {
      const chunks = [];
      let size = 0;
      req.on("data", (chunk) => {
        size += chunk.length;
        if (size <= limit) chunks.push(chunk);
      });
      req.on("end", () => {
        let parsed = null;
        if (size === 0) parsed = {};
        else if (size <= limit) {
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            parsed = null;
          }
        }
        resolve(parsed);
      });
    });

  const send = (res, code, body, type = "application/json; charset=utf-8") => {
    const payload = typeof body === "string" ? body : JSON.stringify(body);
    res.writeHead(code, {
      "content-type": type,
      "content-length": Buffer.byteLength(payload),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    res.end(payload);
  };

  /** Answers requests under CONTINUITY_PREFIX. Returns false for any other path. */
  const handle = (req, res) => {
    const path = (req.url ?? "").split("?")[0];
    if (!path.startsWith(CONTINUITY_PREFIX)) return false;
    const name = path.slice(CONTINUITY_PREFIX.length);
    void (async () => {
      if (req.method === "GET" && name === "")
        return send(res, 200, STATUS_PAGE, "text/html; charset=utf-8");
      if (req.method === "GET" && name === "tab.js") {
        return send(res, 200, TAB_SCRIPT, "text/javascript; charset=utf-8");
      }
      const trusted = tokenMatches(state.controlToken, req.headers["x-vorteo-preview-token"]);
      if (req.method === "GET" && name === "status") {
        const full = await status();
        return send(res, 200, trusted ? full : publicStatus(full));
      }
      if (req.method !== "POST") return send(res, 404, { error: "not found" });
      const body = await readBody(req);
      if (body === null) return send(res, 400, { error: "bad request" });
      if (name === "ack") {
        // Another site open in the same browser must not be able to forge tabs.
        if (!fromSamePage(req)) return send(res, 403, { error: "forbidden" });
        return send(res, ack(body) ? 200 : 400, { ok: true });
      }
      // Everything below changes the service, so a page inside the preview must not reach it.
      if (!trusted) return send(res, 403, { error: "forbidden" });
      if (name === "integrate") return send(res, 200, await runIntegration());
      if (name === "backend-update") {
        return send(res, 200, await requestBackendUpdate({ force: body.force === true }));
      }
      if (name === "owner") return send(res, (await setOwner(body)) ? 200 : 400, { ok: true });
      return send(res, 404, { error: "not found" });
    })().catch(() => {
      if (!res.headersSent) send(res, 500, { error: "internal error" });
      else res.destroy();
    });
    return true;
  };

  const close = () => {
    if (recheck) clearTimeout(recheck);
    recheck = null;
  };

  return {
    ack,
    close,
    handle,
    load,
    recordStalePage,
    requestBackendUpdate,
    runIntegration,
    setOwner,
    status,
    tabScriptTag: (nonce) => {
      const attribute = nonce ? ` nonce="${nonce.replace(/[^A-Za-z0-9+/=_-]/g, "")}"` : "";
      return `<script src="${CONTINUITY_PREFIX}tab.js" ${TAB_MARKER}${attribute} async></script>`;
    },
    get controlToken() {
      return state.controlToken;
    },
  };
}

/** Wraps hook commands from the proxy command line into continuity hooks. */
export function commandHooks({ cwd, integrateCommand, backendUpdateCommand }) {
  const check = (result, label) => {
    if (result.code !== 0) {
      throw new Error(`${label} exited ${result.code}: ${result.stderr.trim().slice(-1500)}`);
    }
    return result;
  };
  return {
    integrate: integrateCommand
      ? async ({ source }) =>
          lastJsonLine(
            check(
              await runHookCommand(integrateCommand, {
                cwd,
                env: { VORTEO_PREVIEW_SOURCE_REVISION: source?.revision ?? "" },
              }),
              "integration hook",
            ).stdout,
          )
      : null,
    updateBackend: backendUpdateCommand
      ? async () => {
          check(await runHookCommand(backendUpdateCommand, { cwd }), "backend update hook");
        }
      : null,
  };
}

function cliRequest({ port, token, method, name, body }) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : "";
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: `${CONTINUITY_PREFIX}${name}`,
        agent: false,
        timeout: 15 * 60_000,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
          ...(token ? { "x-vorteo-preview-token": token } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ code: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

async function main(argv) {
  const [action, ...rest] = argv;
  const options = { service: "preview", stateDir: defaultStateDir(), force: false };
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index];
    if (flag === "--force") options.force = true;
    else if (["--workspace", "--service", "--state-dir", "--agent", "--title"].includes(flag)) {
      const key =
        { "--state-dir": "stateDir", "--workspace": "workspaceId" }[flag] ?? flag.slice(2);
      options[key] = rest[index + 1];
      index += 1;
    } else throw new Error(`Unknown option: ${flag}`);
  }
  if (
    !["status", "integrate", "backend-update", "owner"].includes(action) ||
    !options.workspaceId
  ) {
    throw new Error(
      "Usage: preview-continuity.mjs status|integrate|backend-update|owner --workspace ID [--service NAME]",
    );
  }
  const file = continuityStateFile(options);
  let saved;
  try {
    saved = JSON.parse(await readFile(file, "utf8"));
  } catch {
    throw new Error(
      "No continuity record for that workspace and service. Start it behind the review proxy with --continuity.",
    );
  }
  const request = { port: saved.port, token: saved.controlToken };
  try {
    // If the proxy is gone, another program may have taken its port: keep the token.
    if (!processAlive(saved.pid)) throw new Error("not running");
    let answer;
    if (action === "status")
      answer = await cliRequest({ ...request, method: "GET", name: "status" });
    else if (action === "owner") {
      answer = await cliRequest({
        ...request,
        method: "POST",
        name: "owner",
        body: { agentId: options.agent, title: options.title },
      });
    } else {
      answer = await cliRequest({
        ...request,
        method: "POST",
        name: action,
        body: { force: options.force },
      });
    }
    process.stdout.write(`${answer.text}\n`);
    if (answer.code !== 200) process.exitCode = 1;
  } catch {
    // The service is down: report what was saved, without the control token.
    const { controlToken: _hidden, ...record } = saved;
    process.stdout.write(`${JSON.stringify({ running: false, saved: record })}\n`);
    if (action !== "status") process.exitCode = 1;
  }
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`preview-continuity: ${error.message}\n`);
    process.exit(2);
  });
}
