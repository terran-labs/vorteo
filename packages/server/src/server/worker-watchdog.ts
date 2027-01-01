import { Worker } from "node:worker_threads";

/**
 * Runs on its own thread with its own event loop. A worker whose main thread is
 * blocked (a synchronous call that never returns, a native hang, or a hang inside
 * process.exit) still dies: timers, signal handlers and the IPC liveness guard on
 * the main thread cannot run in that state, but this thread can.
 * Plain CommonJS so it runs unchanged from source and from the built package.
 */
const WATCHDOG_SOURCE = String.raw`
const { workerData, parentPort } = require("node:worker_threads");
const { appendFileSync } = require("node:fs");
const deadline = new BigInt64Array(workerData.deadline);
const pulse = workerData.pulse;
let lastPulse = Atomics.load(pulse, 0);
let lastPoll = Date.now();
let lastChange = lastPoll;
let reported = false;
let recording = false;
let remaining = 3;

// Workspace symlinks resolve to packages/<name> in both source and releases.
// Only infer a release root from a known server layout.
const releaseRoot = workerData.serverRoot.match(/^(.*\/)packages\/server\/(?:dist\/server|src)\/$/)?.[1];
const workspaceFile = /^packages\/(?:app|cli|client|desktop|expo-two-way-audio|highlight|nova-bridge|plugin|protocol|relay|server|website)\/(?:dist|src|build)\//;
function summarizeStack(sites) {
  const frames = [];
  let dependencies = 0;
  let node = 0;
  for (const { scriptName, functionName, lineNumber } of sites) {
    if (!scriptName) continue;
    if (scriptName.startsWith("node:")) { node++; continue; }
    const root = releaseRoot ?? workerData.serverRoot;
    const local = scriptName.startsWith(root);
    const file = local ? scriptName.slice(root.length) : scriptName;
    if (/(^|\/)node_modules\//.test(file)) { dependencies++; continue; }
    if (!local || (releaseRoot && !workspaceFile.test(file))) continue;
    if (!/^(?:[\w-]+\/)*[\w.-]+\.[cm]?[jt]s$/.test(file)) continue;
    if (!Number.isSafeInteger(lineNumber) || lineNumber < 1) continue;
    const name = /^[a-zA-Z_$][\w$]{0,79}$/.test(functionName) ? functionName : null;
    frames.push({ file, name, line: lineNumber });
    if (frames.length === 12) break;
  }
  return frames.length ? { frames } : { frames, frameCounts: { total: sites.length, dependencies, node } };
}

async function captureStall(time, stalledMs) {
  let session, timer;
  let stack = { frames: [], capture: "unavailable" };
  try {
    // The inspector stays unloaded during normal operation. Never pause the
    // isolate or open a port. A regexp can defer this interrupt until it exits,
    // while its caller is still on the stack. Bound the wait on this thread.
    const { Session } = require("node:inspector/promises");
    session = new Session();
    session.connectToMainThread();
    const reply = await Promise.race([
      session.post("Runtime.evaluate", {
        expression: 'process.getBuiltinModule("node:util").getCallSites(64)',
        returnByValue: true,
        silent: true,
      }),
      new Promise(resolve => { timer = setTimeout(resolve, 240_000); }),
    ]);
    if (!reply) stack.capture = "timeout";
    else if (Array.isArray(reply.result?.value)) stack = summarizeStack(reply.result.value);
  } catch {
    // Inspector errors may contain source text. Only write allowlisted fields.
  } finally {
    clearTimeout(timer);
    try { session?.disconnect(); } catch {}
  }
  const entry = {
    level: 40, time, pid: process.pid, module: "worker-watchdog",
    reason: "main_thread_stall", stalledMs, captureMs: Date.now() - time, ...stack,
    msg: "Worker main thread stopped responding",
  };
  await require("node:fs/promises").appendFile(workerData.logPath, JSON.stringify(entry) + "\n");
}

function checkPulse(now) {
  const current = Atomics.load(pulse, 0);
  // A sleeping computer stops both threads. Require independent watchdog ticks.
  if (current !== lastPulse || now < lastPoll || now - lastPoll > 3 * workerData.pollMs) {
    if (current !== lastPulse) reported = false;
    lastChange = now;
    lastPulse = current;
  }
  lastPoll = now;
  if (reported || recording || now - lastChange < workerData.stallMs) return;
  reported = recording = true;
  remaining--;
  captureStall(now, now - lastChange)
    .catch(() => {})
    .finally(() => { recording = false; });
}

let step = "running";
parentPort.on("message", (message) => {
  if (typeof message === "string") step = message;
});
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error && error.code === "EPERM";
  }
}
// The deadline set by supervisor loss, so the record names what actually expired.
let lossDeadline = 0n;
function shorten(next) {
  for (;;) {
    const current = Atomics.load(deadline, 0);
    if (current !== 0n && next >= current) return;
    if (Atomics.compareExchange(deadline, 0, current, next) === current) {
      lossDeadline = next;
      return;
    }
  }
}
function record(reason, now) {
  try {
    appendFileSync(
      workerData.logPath,
      JSON.stringify({
        level: 50,
        time: now,
        pid: process.pid,
        module: "worker-watchdog",
        reason,
        step,
        msg: "Worker watchdog is killing a worker that did not exit in time",
      }) + "\n",
    );
  } catch {}
}
setInterval(() => {
  const now = Date.now();
  const supervisorLost =
    process.ppid !== workerData.supervisorPid || !alive(workerData.supervisorPid);
  if (supervisorLost && lossDeadline === 0n) {
    shorten(BigInt(now + workerData.supervisorLossGraceMs));
  }
  const armed = Atomics.load(deadline, 0);
  if (armed !== 0n && BigInt(now) >= armed) {
    record(armed === lossDeadline ? "supervisor_lost" : "shutdown_deadline_expired", now);
    process.kill(process.pid, "SIGKILL");
  }
  if (armed === 0n && remaining > 0) checkPulse(now);
}, workerData.pollMs);
`;

export interface WorkerWatchdog {
  /** Kill the process at this time unless it has exited. Only ever shortens. */
  armDeadline(at: number): void;
  /** Names the shutdown step in progress, recorded if the watchdog fires. */
  step(name: string): void;
}

export interface WorkerWatchdogOptions {
  supervisorPid: number;
  logPath: string;
  /** How long a worker may outlive its supervisor before it is killed. */
  supervisorLossGraceMs: number;
  pollMs?: number;
  stallMs?: number;
}

export function startWorkerWatchdog(options: WorkerWatchdogOptions): WorkerWatchdog {
  const shared = new SharedArrayBuffer(BigInt64Array.BYTES_PER_ELEMENT);
  const deadline = new BigInt64Array(shared);
  const pulse = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const stallMs = options.stallMs ?? 10_000;
  const thread = new Worker(WATCHDOG_SOURCE, {
    eval: true,
    // Never inherit loader or module-type flags; the source is plain CommonJS.
    execArgv: [],
    workerData: {
      deadline: shared,
      pulse,
      stallMs,
      serverRoot: new URL("../", import.meta.url).href,
      supervisorPid: options.supervisorPid,
      logPath: options.logPath,
      supervisorLossGraceMs: options.supervisorLossGraceMs,
      pollMs: options.pollMs ?? 500,
    },
  });
  // The watchdog never keeps a healthy process alive on its own.
  thread.unref();
  const heartbeat = setInterval(() => Atomics.add(pulse, 0, 1), Math.min(1000, stallMs / 2));
  heartbeat.unref();
  thread.once("exit", () => clearInterval(heartbeat));
  return {
    armDeadline(at) {
      const next = BigInt(Math.floor(at));
      for (;;) {
        const current = Atomics.load(deadline, 0);
        if (current !== 0n && next >= current) return;
        if (Atomics.compareExchange(deadline, 0, current, next) === current) return;
      }
    },
    step(name) {
      // Node worker thread, not a browser window: there is no target origin.
      // eslint-disable-next-line unicorn/require-post-message-target-origin
      thread.postMessage(name);
    },
  };
}
