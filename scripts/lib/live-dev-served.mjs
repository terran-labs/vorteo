// Ask the live dev server whether it serves the files on disk. See docs/live-dev-mode.md.
//
// Metro learns of an edit from a file event and remembers each file's content hash until the
// next one. An event the operating system drops under load therefore leaves the old module
// served indefinitely, to every tab, until the file changes again. Metro offers no rescan.
//
// The check requests one module twice: as Metro believes it to be, and with a transform option
// derived from the file's content, which misses the transform cache and so is compiled from
// disk. Different answers mean the served module is out of date. Touching the file sends
// another event.
//
// A new file whose event was lost is worse: Metro does not know it exists, so every module that
// imports it, and the whole page, fails to resolve. Metro's error names the import; when that
// file is on disk, it is unseen and a touch announces it.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, utimesSync } from "node:fs";
import path from "node:path";
import { resolveMetroLog } from "./live-dev-console-errors.mjs";

const REQUEST_TIMEOUT_MS = 20_000;
/** How long Metro gets to notice each touch in turn. A new file has taken 8 seconds. */
const REFRESH_SETTLES_MS = [1_500, 3_000, 6_000];
const RECENT_EDIT_SETTLE_MS = REFRESH_SETTLES_MS[0];
/** Metro names one unresolved import at a time; no real edit adds this many unseen files. */
const MAX_UNSEEN_PER_FILE = 20;
const IMPORT_SUFFIXES = ["", "/index"].flatMap((base) =>
  ["", ".web", ".native"].flatMap((platform) =>
    [".tsx", ".ts", ".jsx", ".js", ".mjs", ".cjs", ".json"].map((ext) => base + platform + ext),
  ),
);
const RECENT_EDIT_MS = 10_000;
/** What the web bundle can contain. Tests and end-to-end helpers are never bundled. */
const SERVED_SOURCE = /^(?:packages\/app\/(?:src\/|index\.ts$)|plugins\/).*\.(?:tsx?|jsx?)$/;
const NEVER_SERVED = /(?:\.(?:test|spec)\.[jt]sx?$|\/__tests__\/|\.d\.ts$)/;

export function isServedSource(file) {
  return SERVED_SOURCE.test(file) && !NEVER_SERVED.test(file);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The coordinator's dev server, from its pidfile and the port its log last announced. */
export function resolveDevServer(paths, env = process.env) {
  const log = resolveMetroLog(paths, env);
  const pidFile = path.join(path.dirname(log), "metro.pid");
  if (!existsSync(pidFile) || !existsSync(log)) return { running: false };
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  if (!Number.isInteger(pid) || !alive(pid)) return { running: false };
  const announced = [
    ...readFileSync(log, "utf8").matchAll(/^Waiting on http:\/\/localhost:(\d+)/gm),
  ];
  return {
    running: true,
    pid,
    port: announced.length ? Number(announced.at(-1)[1]) : null,
    startedAt: statSync(pidFile).mtime.toISOString(),
    lastOutputAt: statSync(log).mtime.toISOString(),
  };
}

async function request(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  return { ok: response.ok, text: await response.text() };
}

async function get(url) {
  const { ok, text } = await request(url);
  return ok ? text : null;
}

/** The transform options the owner's tab uses, read from the page the dev server serves. */
async function servedQuery(origin) {
  const page = await get(`${origin}/`);
  const source = page?.match(/src="[^"?]*\.bundle\?([^"]+)"/)?.[1];
  return source ? source.replaceAll("&amp;", "&") : null;
}

/**
 * The source map address and the addresses of lazily imported modules repeat the request's own
 * options, so the probe is removed before the two answers are compared.
 */
function moduleCode(text) {
  return text
    .split("\n")
    .filter((line) => !line.startsWith("//# "))
    .join("\n")
    .replaceAll(/&transform\.vorteoProbe=[0-9a-f]+/g, "");
}

function isFile(file) {
  return statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
}

/** The checkout file an import names, or null when no such file is on disk. */
function importedFile(checkout, origin, target) {
  let base;
  if (target.startsWith("@/")) base = path.join(checkout, "packages/app/src", target.slice(2));
  else if (/^\.\.?(?:\/|$)/.test(target)) base = path.resolve(path.dirname(origin), target);
  else return null;
  const found = ["", ...IMPORT_SUFFIXES].map((suffix) => base + suffix).find(isFile);
  const relative = found && path.relative(checkout, found);
  return relative && !relative.startsWith("..") ? relative : null;
}

/**
 * Reads Metro's error: an import it could not resolve, or anything else. Asked for a file it does
 * not know, Metro reports that file as an import of the server root.
 */
function explainFailure(text, checkout) {
  let error;
  try {
    error = JSON.parse(text);
  } catch {
    return { state: "unknown" };
  }
  if (error?.type !== "UnableToResolveError" || typeof error.targetModuleName !== "string")
    return { state: "unknown" };
  const origin = String(error.originModulePath ?? "");
  const unseen = importedFile(checkout, origin, error.targetModuleName);
  if (unseen) return { state: "unseen", unseen };
  // The server root is not a module: Metro lacks something of its own, and no edit is at fault.
  if (path.basename(origin) === ".") return { state: "unknown" };
  return {
    state: "unresolved",
    unresolved: { file: path.relative(checkout, origin), imports: error.targetModuleName },
  };
}

/**
 * How Metro serves `file`: `current`, `stale`, `unseen` with the file on disk it does not know,
 * `unresolved` with an import that is not on disk either, or `unknown` when it could not say.
 */
async function inspect(origin, query, checkout, file) {
  const disk = path.join(checkout, file);
  const one = `${origin}/${file.split("/").map(encodeURIComponent).join("/")}.bundle?${query}&modulesOnly=true&runModule=false&shallow=true`;
  try {
    const probe = createHash("sha1").update(readFileSync(disk)).digest("hex").slice(0, 16);
    const believed = await request(one);
    // An older version can fail to resolve what the file on disk no longer imports.
    const fresh = await request(`${one}&transform.vorteoProbe=${probe}`);
    if (!fresh.ok) return explainFailure(fresh.text, checkout);
    if (!believed.ok) {
      const failure = explainFailure(believed.text, checkout);
      return failure.state === "unknown" ? failure : { state: "stale" };
    }
    return { state: moduleCode(believed.text) === moduleCode(fresh.text) ? "current" : "stale" };
  } catch {
    return { state: "unknown" };
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** An edit made a moment ago may still be on its way to Metro, so a bad answer gets a second look. */
async function lookSettled(disk, look) {
  const found = await look();
  if (found.state !== "stale" && found.state !== "unseen") return found;
  if (Date.now() - statSync(disk).mtimeMs >= RECENT_EDIT_MS) return found;
  await sleep(RECENT_EDIT_SETTLE_MS);
  return look();
}

/** Touches `target` until `settled` accepts how Metro serves `file`; returns the last answer. */
async function nudge(target, look, settled) {
  let found;
  for (const settle of REFRESH_SETTLES_MS) {
    const now = new Date();
    utimesSync(target, now, now);
    await sleep(settle);
    found = await look();
    if (settled(found)) break;
  }
  return found;
}

/**
 * Compares what the dev server serves with the checkout for each file. With `refresh`, touches
 * a stale file, or a file on disk that Metro has not seen, so Metro reads it, and reports it
 * only if that did not help. `unseen` can name a file that was not asked about, when one that
 * was imports it. Never throws and never changes a file's content: an unreachable dev server
 * reports `unavailable`.
 */
export async function checkServed(paths, files, { refresh = false, skip = () => false } = {}) {
  const result = {
    checked: 0,
    stale: [],
    unseen: [],
    unresolved: [],
    refreshed: [],
    skipped: [],
    unknown: [],
  };
  const wanted = [...new Set(files)].filter(
    (file) => isServedSource(file) && isFile(path.join(paths.checkout, file)),
  );
  if (wanted.length === 0) return result;
  const server = resolveDevServer(paths);
  if (!server.running || !server.port) return { ...result, unavailable: "not running" };
  const origin = `http://127.0.0.1:${server.port}`;
  let query;
  try {
    query = await servedQuery(origin);
  } catch {
    query = null;
  }
  if (!query) return { ...result, unavailable: "not answering" };
  const add = (list, file) => {
    if (!list.includes(file)) list.push(file);
  };
  /** Whether to touch `file`; otherwise it is reported as it is. */
  const mayTouch = (file, problem) => {
    if (!refresh) add(problem, file);
    else if (skip(file)) {
      add(problem, file);
      add(result.skipped, file);
    } else return true;
    return false;
  };
  for (const file of wanted) {
    const disk = path.join(paths.checkout, file);
    const look = () => inspect(origin, query, paths.checkout, file);
    let found = await lookSettled(disk, look);
    // Each file announced can reveal the next one Metro has not seen.
    for (let round = 0; found.state === "unseen" && round < MAX_UNSEEN_PER_FILE; round += 1) {
      const { unseen } = found;
      if (result.unseen.includes(unseen) || !mayTouch(unseen, result.unseen)) break;
      // No answer is not proof that Metro has seen the file.
      const noticed = (next) => next.state !== "unknown" && next.unseen !== unseen;
      found = await nudge(path.join(paths.checkout, unseen), look, noticed);
      if (noticed(found)) {
        add(result.refreshed, unseen);
        // It can import other new files, which its importer's answer does not mention.
        add(wanted, unseen);
      } else add(result.unseen, unseen);
    }
    if (found.state === "stale" && mayTouch(file, result.stale)) {
      found = await nudge(disk, look, (next) => next.state === "current");
      add(found.state === "current" ? result.refreshed : result.stale, file);
    }
    if (found.state === "unknown") result.unknown.push(file);
    else result.checked += 1;
    if (found.state === "unresolved") result.unresolved.push(found.unresolved);
  }
  return result;
}
