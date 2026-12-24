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
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, utimesSync } from "node:fs";
import path from "node:path";
import { resolveMetroLog } from "./live-dev-console-errors.mjs";

const REQUEST_TIMEOUT_MS = 20_000;
const REFRESH_ATTEMPTS = 3;
const REFRESH_SETTLE_MS = 1_500;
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

async function get(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  const text = await response.text();
  return response.ok ? text : null;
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

/** True when stale, false when current, null when the dev server could not say. */
async function isStale(origin, query, checkout, file) {
  const disk = path.join(checkout, file);
  if (!existsSync(disk)) return null;
  const probe = createHash("sha1").update(readFileSync(disk)).digest("hex").slice(0, 16);
  const one = `${origin}/${file.split("/").map(encodeURIComponent).join("/")}.bundle?${query}&modulesOnly=true&runModule=false&shallow=true`;
  try {
    const believed = await get(one);
    const fresh = await get(`${one}&transform.vorteoProbe=${probe}`);
    if (believed === null || fresh === null) return null;
    return moduleCode(believed) !== moduleCode(fresh);
  } catch {
    return null;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Compares what the dev server serves with the checkout for each file. With `refresh`, touches
 * a stale file so Metro reads it again, and reports it stale only if that did not help. Never
 * throws and never changes a file's content: an unreachable dev server reports `unavailable`.
 */
export async function checkServed(paths, files, { refresh = false, skip = () => false } = {}) {
  const result = { checked: 0, stale: [], refreshed: [], skipped: [], unknown: [] };
  const wanted = [...new Set(files)].filter(isServedSource);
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
  for (const file of wanted) {
    let stale = await isStale(origin, query, paths.checkout, file);
    // An edit made a moment ago may still be on its way to Metro.
    if (stale && Date.now() - statSync(path.join(paths.checkout, file)).mtimeMs < RECENT_EDIT_MS) {
      await sleep(REFRESH_SETTLE_MS);
      stale = await isStale(origin, query, paths.checkout, file);
    }
    if (stale === null) {
      result.unknown.push(file);
      continue;
    }
    result.checked += 1;
    if (!stale) continue;
    if (!refresh) {
      result.stale.push(file);
      continue;
    }
    if (skip(file)) {
      result.skipped.push(file);
      continue;
    }
    for (let attempt = 0; stale && attempt < REFRESH_ATTEMPTS; attempt += 1) {
      const now = new Date();
      utimesSync(path.join(paths.checkout, file), now, now);
      await sleep(REFRESH_SETTLE_MS);
      stale = (await isStale(origin, query, paths.checkout, file)) !== false;
    }
    (stale ? result.stale : result.refreshed).push(file);
  }
  return result;
}
