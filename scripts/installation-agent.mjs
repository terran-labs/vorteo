#!/usr/bin/env node
import { readFileSync, mkdtempSync, rmSync, statSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

// Reply capabilities advertised by the standalone installation client.
export const restartReplyCapabilities = Object.freeze({
  engineRestart: "1",
  engineRecovery: "1",
  hostLauncherUpdate: "1",
  bootEntrySwitch: "1",
});

// Same check as scripts/lib/builds-guard.mjs, kept inline because this client is copied and run
// on its own (Dev guest, standalone coordinator CLI).
function assertBuildsCoordinator(action) {
  if (process.env.VORTEO_BUILDS === "1") return;
  throw new Error(
    `${action} is reserved for the Vorteo :: Builds thread, the only writer of shared state. ` +
      "Finish on your task branch and hand it to Builds instead (AGENTS.md, Builds coordinator).",
  );
}

/** Reviewed plan options and the request field each binds, in request order. */
const PLAN_OPTIONS = [
  ["supervisor-plan", "supervisorPlanSha256"],
  ["factory-runtime-plan", "factoryRuntimePlanSha256"],
  ["factory-runtime-recovery-of", "factoryRuntimeRecoveryOf"],
  ["engine-restart-plan", "engineRestartPlanSha256"],
  ["engine-recovery-plan", "engineRecoveryPlanSha256"],
  ["host-launcher-plan", "hostLauncherPlanSha256"],
  ["boot-entry-switch-plan", "bootEntrySwitchPlanSha256"],
];

function planBindings(values) {
  return Object.fromEntries(
    PLAN_OPTIONS.filter(([option]) => values[option]).map(([option, field]) => [
      field,
      values[option],
    ]),
  );
}

/** Delegated Dev creation must outlast Dev's settings admission timeout so Dev's reported cause
 * arrives first; the coordinator e2e suite asserts the margin. */
export const REQUEST_TIMEOUT_MS = 60_000;

/** This client is copied alone into Dev. Use built-ins, not an undeclared
 * dispatcher dependency, to avoid fetch's shorter independent headers timeout.
 * One deadline covers connection, headers and body; failure never retries. */
/**
 * Plain HTTP is allowed only where nothing crosses an untrusted network: Host loopback, and
 * a gate-mode Dev's route to the coordinator. `host.docker.internal` resolves only inside
 * the gate, so that request travels Dev's private network to the gate and on to the Host.
 */
export function plainHttpAllowed(hostname, env = process.env) {
  return (
    ["127.0.0.1", "localhost"].includes(hostname) ||
    (hostname === "host.docker.internal" && env.PASEO_NETWORK_MODE === "gate")
  );
}

export async function postCoordinatorRequest(url, options, timers = { setTimeout, clearTimeout }) {
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  if (
    url.username ||
    url.password ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && plainHttpAllowed(url.hostname)))
  )
    throw new Error("TLS without URL credentials is required");
  const controller = new AbortController();
  const timer = timers.setTimeout(() => controller.abort(), 16 * 60_000);
  let request;
  try {
    const incoming = await new Promise((resolve, reject) => {
      request = send(
        url,
        {
          method: "POST",
          headers: options.headers,
          agent: false,
          signal: controller.signal,
        },
        resolve,
      );
      request.once("error", reject);
      request.end(options.body);
    });
    // Never forward scoped credentials or a preparation to a redirect target.
    if (incoming.statusCode >= 300 && incoming.statusCode < 400)
      throw new Error(
        "Coordinator preparation redirected; inspect the retained request before retrying",
      );
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    return new Response(bytes.length ? bytes : null, { status: incoming.statusCode });
  } finally {
    timers.clearTimeout(timer);
    request?.destroy();
  }
}

/** Session host job commands need a coordinator that advertises them to this token. */
async function requireSessionHostJob(base, config, operation) {
  const response = await fetch(new URL("/api/installation/capabilities", base), {
    headers: { Authorization: `Bearer ${config.token}` },
    redirect: "error",
    signal: AbortSignal.timeout(60_000),
  });
  const sessionHostJob = response.ok ? (await response.json()).sessionHostJob : undefined;
  if (sessionHostJob?.available !== true)
    throw new Error(
      "The coordinator does not advertise session host jobs to this client. No request submitted.",
    );
  // COMPAT(sessionHostRestart): older coordinators reject the restart operation outright.
  if (operation === "session-host-restart" && sessionHostJob.restart !== true)
    throw new Error(
      "The installed coordinator does not support session host restarts. Update the Host first; no request submitted.",
    );
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: "string" },
      label: { type: "string" },
      target: { type: "string" },
      update: { type: "boolean" },
      "require-owner-approval": { type: "boolean" },
      "supervisor-plan": { type: "string" },
      "factory-runtime-plan": { type: "string" },
      "engine-restart-plan": { type: "string" },
      "engine-recovery-plan": { type: "string" },
      "host-launcher-plan": { type: "string" },
      "boot-entry-switch-plan": { type: "string" },
      "factory-runtime-recovery-of": { type: "string" },
      repository: { type: "string" },
      "contribution-id": { type: "string" },
      replaces: { type: "string" },
      requester: { type: "string" },
      "reason-file": { type: "string" },
      "request-file": { type: "string" },
      file: { type: "string" },
      install: { type: "boolean" },
      remove: { type: "boolean" },
      restart: { type: "boolean" },
      reason: { type: "string" },
      "instructions-file": { type: "string" },
      "base-revision": { type: "string" },
      "rollback-of": { type: "string" },
      next: { type: "string" },
      action: { type: "string" },
      commit: { type: "string" },
    },
  });
  // Host threads can propose text. Only an owner decision can apply it.
  const instructionProposal = positionals[0] === "request-instructions";
  const guardedRequest = positionals[0]?.startsWith("request-") && !instructionProposal;
  if (guardedRequest || positionals[0] === "management-cancel")
    assertBuildsCoordinator(`installation-agent ${positionals[0]}`);
  if (
    values["supervisor-plan"] &&
    (values.update || values.target !== "container-daemon" || positionals[0] !== "request-restart")
  )
    throw new Error("--supervisor-plan requires a Dev maintenance request, not a source update");
  if (!values.config) throw new Error("An installed client config is required");
  if (values["factory-runtime-recovery-of"] && !values["factory-runtime-plan"])
    throw new Error("Factory recovery requires --factory-runtime-plan");
  const config = JSON.parse(readFileSync(values.config, "utf8"));
  if (instructionProposal && config.kind !== "host-agent")
    assertBuildsCoordinator("installation-agent request-instructions");
  const base = new URL(config.origin);
  if (base.protocol !== "https:" && !(base.protocol === "http:" && plainHttpAllowed(base.hostname)))
    throw new Error("TLS is required");
  if (values["require-owner-approval"]) {
    if (
      config.kind !== "host-agent" ||
      !["request-restart", "request-coordinator"].includes(positionals[0]) ||
      values["factory-runtime-plan"] ||
      (positionals[0] === "request-restart" &&
        !["host", "container-daemon"].includes(values.target))
    )
      throw new Error(
        "--require-owner-approval requires a trusted Host restart, source update, supervisor or coordinator request",
      );
    const response = await fetch(new URL("/api/installation/capabilities", base), {
      headers: { Authorization: `Bearer ${config.token}` },
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok || (await response.json()).requireOwnerApproval !== true)
      throw new Error(
        "Coordinator does not advertise explicit owner approval. No request or upload submitted.",
      );
  }
  if (values["factory-runtime-plan"]) {
    if (
      config.kind !== "host-agent" ||
      values.update ||
      values["supervisor-plan"] ||
      values.target !== "container-daemon" ||
      positionals[0] !== "request-restart"
    )
      throw new Error(
        "--factory-runtime-plan requires a separate trusted Host Dev adoption request",
      );
    const response = await fetch(new URL("/api/installation/capabilities", base), {
      headers: { Authorization: `Bearer ${config.token}` },
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok)
      throw new Error("Coordinator cannot advertise Factory adoption. No request submitted.");
    const capability = (await response.json()).factoryRuntimeAdoption;
    if (!capability?.available || capability.sha256 !== values["factory-runtime-plan"])
      throw new Error(
        "Reviewed Factory adoption plan is unavailable or changed. No request submitted.",
      );
  }
  if (values["host-launcher-plan"]) {
    if (
      config.kind !== "host-agent" ||
      values.update ||
      values["supervisor-plan"] ||
      values["factory-runtime-plan"] ||
      values["engine-restart-plan"] ||
      values["require-owner-approval"] ||
      values.target !== "host" ||
      positionals[0] !== "request-restart"
    )
      throw new Error("--host-launcher-plan requires a separate trusted Host restart request");
    const response = await fetch(new URL("/api/installation/capabilities", base), {
      headers: { Authorization: `Bearer ${config.token}` },
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok)
      throw new Error(
        "Coordinator cannot advertise the Host launcher update. No request submitted.",
      );
    const capability = (await response.json()).hostLauncherUpdate;
    if (!capability?.available || capability.sha256 !== values["host-launcher-plan"])
      throw new Error(
        "Reviewed Host launcher update plan is unavailable or changed. No request submitted.",
      );
  }
  if (values["engine-restart-plan"]) {
    if (
      config.kind !== "host-agent" ||
      values.update ||
      values["supervisor-plan"] ||
      values["factory-runtime-plan"] ||
      values["require-owner-approval"] ||
      values.target !== "container-daemon" ||
      positionals[0] !== "request-restart"
    )
      throw new Error("--engine-restart-plan requires a separate trusted Host Dev request");
    const response = await fetch(new URL("/api/installation/capabilities", base), {
      headers: { Authorization: `Bearer ${config.token}` },
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok)
      throw new Error("Coordinator cannot advertise a Docker restart. No request submitted.");
    const capability = (await response.json()).engineRestart;
    if (!capability?.available || capability.sha256 !== values["engine-restart-plan"])
      throw new Error(
        "Reviewed Docker restart plan is unavailable or changed. No request submitted.",
      );
  }
  if (values["engine-recovery-plan"]) {
    if (
      config.kind !== "host-agent" ||
      values.update ||
      values["engine-restart-plan"] ||
      values["host-launcher-plan"] ||
      values["supervisor-plan"] ||
      values["factory-runtime-plan"] ||
      values["require-owner-approval"] ||
      values.target !== "container-daemon" ||
      positionals[0] !== "request-restart"
    )
      throw new Error("--engine-recovery-plan requires a separate trusted Host Dev request");
    const response = await fetch(new URL("/api/installation/capabilities", base), {
      headers: { Authorization: `Bearer ${config.token}` },
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok)
      throw new Error(
        "Coordinator cannot advertise a degraded Docker recovery. No request submitted.",
      );
    const capability = (await response.json()).engineRecovery;
    if (!capability?.available || capability.sha256 !== values["engine-recovery-plan"])
      throw new Error(
        "Reviewed degraded Docker recovery plan is unavailable or changed. No request submitted.",
      );
  }
  if (values["boot-entry-switch-plan"]) {
    if (
      config.kind !== "host-agent" ||
      values.update ||
      values["supervisor-plan"] ||
      values["factory-runtime-plan"] ||
      values["engine-restart-plan"] ||
      values["engine-recovery-plan"] ||
      values["host-launcher-plan"] ||
      values["require-owner-approval"] ||
      values.target !== "container-daemon" ||
      positionals[0] !== "request-restart"
    )
      throw new Error("--boot-entry-switch-plan requires a separate trusted Host Dev request");
    const response = await fetch(new URL("/api/installation/capabilities", base), {
      headers: { Authorization: `Bearer ${config.token}` },
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok)
      throw new Error(
        "Coordinator cannot advertise the Dev boot-entry switch. No request submitted.",
      );
    const capability = (await response.json()).bootEntrySwitch;
    if (!capability?.available || capability.sha256 !== values["boot-entry-switch-plan"])
      throw new Error(
        "Reviewed Dev boot-entry switch plan is unavailable or changed. No request submitted.",
      );
  }
  if (values["supervisor-plan"]) {
    if (config.kind !== "host-agent")
      throw new Error("Supervisor maintenance requires the trusted Host client");
    const response = await fetch(new URL("/api/installation/capabilities", base), {
      headers: { Authorization: `Bearer ${config.token}` },
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok)
      throw new Error("Coordinator cannot advertise supervisor maintenance. No restart requested.");
    const capability = (await response.json()).supervisorMaintenance;
    if (!capability?.available || capability.sha256 !== values["supervisor-plan"])
      throw new Error("Reviewed supervisor plan is unavailable or changed. No restart requested.");
  }
  let resource;
  let body;
  switch (positionals[0]) {
    case "capabilities":
      resource = "/api/installation/capabilities";
      break;
    case "monitor-inspect":
      if (config.kind !== "host-agent")
        throw new Error("Monitor inspection requires trusted Host client");
      resource = "/api/installation/monitor-selection";
      break;
    case "request-broker-consumer-deployment": {
      if (config.kind !== "host-agent")
        throw new Error("Preview broker consumer deployment requires the trusted Host client");
      if (!values["request-file"])
        throw new Error("Use --request-file with the exact prepared broker plan and request ID");
      const capabilityResponse = await fetch(new URL("/api/installation/capabilities", base), {
        headers: { Authorization: `Bearer ${config.token}` },
        redirect: "error",
        signal: AbortSignal.timeout(60_000),
      });
      if (
        !capabilityResponse.ok ||
        !(await capabilityResponse.json()).previewBrokerDeployment?.available
      )
        throw new Error(
          "Preview broker consumer deployment is unavailable. No installation requested.",
        );
      resource = "/api/installation/broker-deployment-requests";
      body = JSON.parse(readFileSync(values["request-file"], "utf8"));
      break;
    }
    case "request-broker-channel-rebind": {
      if (config.kind !== "host-agent")
        throw new Error("Preview broker maintenance requires the trusted Host client");
      if (!values["request-file"])
        throw new Error("Use --request-file with the exact prepared broker plan and request ID");
      const capabilityResponse = await fetch(new URL("/api/installation/capabilities", base), {
        headers: { Authorization: `Bearer ${config.token}` },
        redirect: "error",
        signal: AbortSignal.timeout(60_000),
      });
      if (!capabilityResponse.ok || !(await capabilityResponse.json()).previewBroker?.available)
        throw new Error("Preview broker maintenance is unavailable. No installation requested.");
      resource = "/api/installation/broker-rebind-requests";
      body = JSON.parse(readFileSync(values["request-file"], "utf8"));
      break;
    }
    case "request-monitor": {
      if (config.kind !== "host-agent")
        throw new Error("Preview monitor maintenance requires the trusted Host client");
      if (!values["request-file"])
        throw new Error("Use --request-file with the exact prepared monitor plan and request ID");
      const capabilityResponse = await fetch(new URL("/api/installation/capabilities", base), {
        headers: { Authorization: `Bearer ${config.token}` },
        redirect: "error",
        signal: AbortSignal.timeout(60_000),
      });
      if (!capabilityResponse.ok || !(await capabilityResponse.json()).previewMonitor?.available)
        throw new Error("Preview monitor maintenance is unavailable. No installation requested.");
      resource = "/api/installation/monitor-requests";
      body = JSON.parse(readFileSync(values["request-file"], "utf8"));
      break;
    }
    case "request-helper": {
      if (config.kind !== "host-agent")
        throw new Error("Native helper maintenance requires the trusted Host client");
      if (!values["request-file"])
        throw new Error("Use --request-file with the exact prepared helper plan and request ID");
      const capabilityResponse = await fetch(new URL("/api/installation/capabilities", base), {
        headers: { Authorization: `Bearer ${config.token}` },
        redirect: "error",
        signal: AbortSignal.timeout(60_000),
      });
      if (!capabilityResponse.ok || !(await capabilityResponse.json()).nativeHelper?.available)
        throw new Error("Native helper maintenance is unavailable. No installation requested.");
      resource = "/api/installation/helper-requests";
      body = JSON.parse(readFileSync(values["request-file"], "utf8"));
      break;
    }
    case "request-session-host": {
      if (config.kind !== "host-agent")
        throw new Error("Session host job requests require the trusted Host client");
      if ([values.install, values.remove, values.restart].filter(Boolean).length !== 1)
        throw new Error("Use exactly one of --install, --remove or --restart");
      let operation = "session-host-restart";
      if (values.install) operation = "session-host-install";
      if (values.remove) operation = "session-host-remove";
      await requireSessionHostJob(base, config, operation);
      resource = "/api/installation/session-host-requests";
      // The coordinator derives the plan itself; the request names only the operation.
      body = {
        id: randomUUID(),
        operation,
        reason:
          values.reason?.trim() || "Requested by a Host agent through the installation client.",
      };
      break;
    }
    case "session-host-status":
      await requireSessionHostJob(base, config);
      resource = "/api/installation/session-host";
      break;
    case "broker-deployment-status":
      if (config.kind !== "host-agent")
        throw new Error("Preview broker inspection requires the trusted Host client");
      if (!/^[a-f0-9-]{36}$/.test(positionals[1] ?? ""))
        throw new Error("A request ID is required");
      resource = `/api/installation/broker-deployment-requests/${positionals[1]}`;
      break;
    case "broker-rebind-status":
      if (config.kind !== "host-agent")
        throw new Error("Preview broker inspection requires the trusted Host client");
      if (!/^[a-f0-9-]{36}$/.test(positionals[1] ?? ""))
        throw new Error("A request ID is required");
      resource = `/api/installation/broker-rebind-requests/${positionals[1]}`;
      break;
    case "monitor-status":
      if (config.kind !== "host-agent")
        throw new Error("Preview monitor inspection requires the trusted Host client");
      if (!/^[a-f0-9-]{36}$/.test(positionals[1] ?? ""))
        throw new Error("A request ID is required");
      resource = `/api/installation/monitor-requests/${positionals[1]}`;
      break;
    case "helper-status":
      if (config.kind !== "host-agent")
        throw new Error("Native helper inspection requires the trusted Host client");
      if (!/^[a-f0-9-]{36}$/.test(positionals[1] ?? ""))
        throw new Error("A request ID is required");
      resource = `/api/installation/helper-requests/${positionals[1]}`;
      break;
    case "request-coordinator": {
      if (!values["request-file"])
        throw new Error(
          "Use --request-file with the exact coordinator preparation and retained request ID",
        );
      if (
        values.target ||
        values.update ||
        values["supervisor-plan"] ||
        values["factory-runtime-plan"]
      )
        throw new Error("Coordinator maintenance requires a separate preparation request");
      const preparation = JSON.parse(readFileSync(values["request-file"], "utf8"));
      if (!/^[a-f0-9-]{36}$/.test(preparation.id ?? ""))
        throw new Error("The coordinator preparation must contain a retained request ID");
      const capabilityResponse = await fetch(new URL("/api/installation/capabilities", base), {
        headers: { Authorization: `Bearer ${config.token}` },
        redirect: "error",
        signal: AbortSignal.timeout(60_000),
      });
      if (!capabilityResponse.ok)
        throw new Error("Coordinator capability is unavailable. No preparation submitted.");
      const capability = (await capabilityResponse.json()).coordinatorMaintenance;
      if (!capability?.available)
        throw new Error(
          "Coordinator preparation is unavailable. Inspect retained requests; no preparation submitted.",
        );
      if (
        capability.ownerApprovalRequired === false &&
        !capability.automaticAvailable &&
        !values["require-owner-approval"]
      )
        throw new Error(
          "Automatic coordinator preparation is unavailable. Update the Host or request explicit owner review; no preparation submitted.",
        );
      resource = "/api/installation/coordinator-requests";
      body = {
        preparation,
        ...(values["require-owner-approval"] ? { requireOwnerApproval: true } : {}),
      };
      process.stderr.write(`Coordinator request: ${preparation.id}\n`);
      break;
    }
    case "management-status":
    case "management-receipt":
    case "management-cancel": {
      if (config.kind !== "host-agent")
        throw new Error("Installation management requires Host access");
      const response = await fetch(new URL("/api/installation/capabilities", base), {
        headers: { Authorization: `Bearer ${config.token}` },
        redirect: "error",
        signal: AbortSignal.timeout(60_000),
      });
      const capability = response.ok ? (await response.json()).installationManagement : null;
      if (!capability?.available || !capability.enabled || !capability.cancellation)
        throw new Error(
          "Installation management is unavailable, or full maintenance delegation is off. No decision sent.",
        );
      resource = "/api/installation/management/requests";
      if (positionals[0] === "management-receipt") {
        if (!/^[a-f0-9-]{36}$/.test(positionals[1] ?? ""))
          throw new Error("A receipt ID is required");
        resource = `/api/installation/management/receipts/${positionals[1]}`;
      }
      if (positionals[0] === "management-cancel") {
        if (!values["request-file"])
          throw new Error("Use --request-file with the exact management cancellation");
        body = JSON.parse(readFileSync(values["request-file"], "utf8"));
        resource = "/api/installation/management/cancel";
      }
      break;
    }
    case "coordinator-status":
      if (!/^[a-f0-9-]{36}$/.test(positionals[1] ?? ""))
        throw new Error("A request ID is required");
      resource = `/api/installation/coordinator-requests/${positionals[1]}`;
      break;
    case "request-worker-launch": {
      if (config.kind !== "container-agent" || !values["request-file"] || !values["reason-file"])
        throw new Error("Use the Dev requester with --request-file hints and --reason-file");
      const response = await fetch(new URL("/api/installation/capabilities", base), {
        headers: { Authorization: `Bearer ${config.token}` },
        redirect: "error",
      });
      const capabilities = response.ok ? await response.json() : null;
      if (capabilities?.workerLaunch?.available !== true)
        throw new Error(
          "Protected Linux worker launch capability is unavailable; no launch requested",
        );
      resource = "/api/installation/restart-requests?workerLaunch=1";
      body = {
        target: "container-daemon",
        reason: readFileSync(values["reason-file"], "utf8"),
        workerLaunchRequest: JSON.parse(readFileSync(values["request-file"], "utf8")),
        ...(values.requester ? { requester: values.requester } : {}),
      };
      break;
    }
    case "worker-launch-status":
      if (!/^[a-f0-9-]{36}$/.test(positionals[1] ?? ""))
        throw new Error("A request ID is required");
      resource = `/api/installation/restart-requests/${positionals[1]}?workerLaunch=1`;
      break;
    case "request-restart":
      if (!values["reason-file"])
        throw new Error("Use --reason-file with the disruption and restart reason");
      resource = "/api/installation/restart-requests";
      body = {
        target: values.target,
        ...(values["require-owner-approval"] ? { requireOwnerApproval: true } : {}),
        ...planBindings(values),
        reason: readFileSync(values["reason-file"], "utf8"),
        ...(values.requester ? { requester: values.requester } : {}),
      };
      break;
    case "contribution-status":
      if (!/^[a-f0-9-]{36}$/.test(positionals[1] ?? ""))
        throw new Error("A contribution ID is required");
      resource = `/api/installation/source-contributions/${positionals[1]}`;
      break;
    case "restart-status":
      if (!/^[a-f0-9-]{36}$/.test(positionals[1] ?? ""))
        throw new Error("A request ID is required");
      // Batch details include each contribution's merge result, such as a conflict.
      resource = `/api/installation/restart-requests/${positionals[1]}?sourceBatches=1`;
      break;
    case "update-status":
      // Read-only: update policy, the last release check and the upgrade waiting or running.
      resource = "/api/installation/update-status";
      break;
    case "request-coordinator-settings": {
      // The owner approves in Installation controls. The base hash binds the reviewed file.
      if (config.kind !== "host-agent")
        throw new Error("Coordinator settings changes require the trusted Host client");
      if (!values.file) throw new Error("Use --file with the patch of registered settings");
      const patch = JSON.parse(readFileSync(values.file, "utf8"));
      const baseResponse = await fetch(new URL("/api/installation/coordinator-settings", base), {
        headers: { Authorization: `Bearer ${config.token}` },
        redirect: "error",
        signal: AbortSignal.timeout(60_000),
      });
      if (!baseResponse.ok)
        throw new Error(
          `Coordinator settings changes are unavailable (${baseResponse.status}). Nothing was requested.`,
        );
      resource = "/api/installation/coordinator-settings-requests";
      body = {
        patch,
        baseSha256: (await baseResponse.json()).sha256,
        ...(values.requester?.trim() ? { requester: values.requester.trim() } : {}),
      };
      break;
    }
    case "coordinator-settings-status":
      if (config.kind !== "host-agent")
        throw new Error("Coordinator settings inspection requires the trusted Host client");
      if (!/^[a-f0-9-]{36}$/.test(positionals[1] ?? ""))
        throw new Error("A coordinator settings change ID is required");
      resource = `/api/installation/coordinator-settings-requests/${positionals[1]}`;
      break;
    case "request-coordinator-follow": {
      // Moves the coordinator onto the Host release. The full maintenance grant approves it
      // after the cancellation window; otherwise the owner decides in Installation controls.
      if (config.kind !== "host-agent")
        throw new Error("Coordinator updates require the trusted Host client");
      let next = values.next;
      if (!next) {
        const statusResponse = await fetch(new URL("/api/installation/update-status", base), {
          headers: { Authorization: `Bearer ${config.token}` },
          redirect: "error",
          signal: AbortSignal.timeout(60_000),
        });
        const follow = statusResponse.ok ? (await statusResponse.json()).coordinatorFollow : null;
        if (!follow?.available || !follow.current?.hostRelease)
          throw new Error(
            `Coordinator update unavailable: ${follow?.detail ?? `status ${statusResponse.status}`}. Nothing was requested.`,
          );
        next = follow.current.hostRelease;
      }
      resource = "/api/installation/coordinator-follow";
      body = {
        next,
        ...(values.requester?.trim() ? { requester: values.requester.trim() } : {}),
      };
      break;
    }
    case "coordinator-follow-status":
      if (config.kind !== "host-agent")
        throw new Error("Coordinator update inspection requires the trusted Host client");
      if (!/^[a-f0-9-]{36}$/.test(positionals[1] ?? ""))
        throw new Error("A coordinator update ID is required");
      resource = `/api/installation/coordinator-follow/${positionals[1]}`;
      break;
    case "request-snapshot":
      // Immediate under the full maintenance grant: a non-disruptive copy with a receipt in
      // Installation controls. Without the grant it is refused and the owner takes it.
      if (config.kind !== "host-agent")
        throw new Error("Safety snapshots require the trusted Host client");
      resource = "/api/installation/snapshots";
      body = values.requester?.trim() ? { requester: values.requester.trim() } : {};
      break;
    case "request-helper-verification":
      // Immediate under the full maintenance grant: read-only verification of a failed helper's
      // installed receipts. It never installs; the receipt appears in Installation controls.
      if (config.kind !== "host-agent")
        throw new Error("Helper recovery verification requires the trusted Host client");
      if (!values["request-file"])
        throw new Error(
          "Use --request-file with the exact helper id, revision and planSha256 from helper-status",
        );
      resource = "/api/installation/helpers/verify-installed";
      body = {
        ...JSON.parse(readFileSync(values["request-file"], "utf8")),
        operation: "native-helper-verify-installed",
        ...(values.requester?.trim() ? { requester: values.requester.trim() } : {}),
      };
      break;
    case "request-dev-repair":
      // Immediate under the full maintenance grant: captures the installed Host source for a
      // pending Dev source conflict. It restarts nothing; the repaired restart follows the
      // delegated Dev restart queue (restart-status shows it, with its window and Cancel).
      if (config.kind !== "host-agent")
        throw new Error("Dev repair preparation requires the trusted Host client");
      if (
        !/^[a-f0-9-]{36}$/.test(positionals[1] ?? "") ||
        !/^[a-f0-9-]{36}$/.test(positionals[2] ?? "")
      )
        throw new Error("Usage: request-dev-repair RESTART_ID REVISION");
      resource = "/api/installation/dev-repair/prepare";
      body = {
        id: positionals[1],
        revision: positionals[2],
        ...(values.requester?.trim() ? { requester: values.requester.trim() } : {}),
      };
      break;
    case "request-installation-change":
      // One reviewed installation change: installation-name, live-dev, installation-type,
      // installation-settings (ordinary fields only), custom-domain or account-order-floor (one
      // connection's floor: {connection, percent}). It waits pending and
      // cancellable; the full maintenance grant approves it after thirty seconds, otherwise the
      // owner does in Installation controls. --file holds the request, as the owner route takes it.
      if (config.kind !== "host-agent")
        throw new Error("Installation changes require the trusted Host client");
      if (!values.action || !values.file)
        throw new Error("Usage: request-installation-change --action NAME --file request.json");
      resource = "/api/installation/installation-changes";
      body = {
        action: values.action,
        request: JSON.parse(readFileSync(values.file, "utf8")),
        ...(values.requester?.trim() ? { requester: values.requester.trim() } : {}),
      };
      break;
    case "installation-change-status":
      if (config.kind !== "host-agent")
        throw new Error("Installation change inspection requires the trusted Host client");
      if (!/^[a-f0-9-]{36}$/.test(positionals[1] ?? ""))
        throw new Error("An installation change ID is required");
      resource = `/api/installation/installation-changes/${positionals[1]}`;
      break;
    case "request-source-upgrade":
      // Installs one reviewed commit on main on a Stable installation. Admission repeats at
      // approval (on main, no downgrade, required checks). The full maintenance grant starts it
      // after thirty seconds; otherwise the owner approves it in Installation controls.
      if (config.kind !== "host-agent")
        throw new Error("Source upgrades require the trusted Host client");
      if (!/^[a-f0-9]{40}$/.test(values.commit ?? "") || !values.reason?.trim())
        throw new Error("Usage: request-source-upgrade --commit SHA --reason TEXT");
      resource = "/api/installation/source-upgrades";
      body = {
        commit: values.commit,
        reason: values.reason.trim(),
        ...(values.requester?.trim() ? { requester: values.requester.trim() } : {}),
      };
      break;
    case "source-upgrade-status":
      if (config.kind !== "host-agent")
        throw new Error("Source upgrade inspection requires the trusted Host client");
      if (!/^[a-f0-9-]{36}$/.test(positionals[1] ?? ""))
        throw new Error("A source upgrade ID is required");
      resource = `/api/installation/source-upgrades/${positionals[1]}`;
      break;
    case "request-lab-update":
      // Approved by the Lab installation type; a Stable installation refuses it.
      if (config.kind !== "host-agent")
        throw new Error("Lab self-updates require the trusted Host client");
      if (values["rollback-of"] && !/^[a-f0-9-]{36}$/.test(values["rollback-of"]))
        throw new Error("--rollback-of needs the lab update ID to roll back");
      resource = "/api/installation/lab-update-requests";
      body = {
        ...(values.reason?.trim() ? { reason: values.reason.trim() } : {}),
        ...(values.requester?.trim() ? { requester: values.requester.trim() } : {}),
        ...(values["rollback-of"] ? { rollbackOf: values["rollback-of"] } : {}),
      };
      break;
    case "lab-update-status":
      if (config.kind !== "host-agent")
        throw new Error("Lab self-update inspection requires the trusted Host client");
      if (!/^[a-f0-9-]{36}$/.test(positionals[1] ?? ""))
        throw new Error("A lab update ID is required");
      resource = `/api/installation/lab-update-requests/${positionals[1]}`;
      break;
    case "read-instructions":
      // Prints the shared agent instructions and the revision a change must be based on.
      resource = "/api/installation/settings/admission";
      break;
    case "request-instructions": {
      if (!values["instructions-file"] || !values["base-revision"] || !values.reason?.trim())
        throw new Error(
          "Use --instructions-file with the complete new instructions, --base-revision from read-instructions, and --reason",
        );
      if (!/^\d+$/.test(values["base-revision"]))
        throw new Error("--base-revision must be the revision printed by read-instructions");
      resource = "/api/installation/instruction-requests";
      body = {
        appendSystemPrompt: readFileSync(values["instructions-file"], "utf8"),
        baseRevision: Number(values["base-revision"]),
        reason: values.reason.trim(),
        requester: values.requester?.trim() || `${config.kind} through the installation client`,
      };
      break;
    }
    case "instructions-status":
      if (!/^[a-f0-9-]{36}$/.test(positionals[1] ?? ""))
        throw new Error("A request ID is required");
      resource = `/api/installation/instruction-requests/${positionals[1]}`;
      break;
    case "container-agents":
      if (config.kind !== "host-agent")
        throw new Error("Container agents cannot address another environment");
      if (!values["request-file"])
        throw new Error("Use --request-file with the explicit container operation");
      resource = "/api/installation/container-agents";
      body = JSON.parse(readFileSync(values["request-file"], "utf8"));
      if (body?.operation === "create" || body?.operation === "send")
        throw new Error(
          "New container work is retired. Start a Host thread or migrate existing work in Settings > System > Nodes.",
        );
      break;
    case "overview":
      resource = "/api/installation/overview";
      break;
    case "overview-observers": {
      // Observer tokens authorize only the read-only overview route.
      if (config.kind !== "host-agent")
        throw new Error("Overview observers require the Host client");
      const action = positionals[1] ?? "list";
      if (action === "list") resource = "/api/installation/overview/observers";
      else if (action === "create") {
        if (!values.label?.trim()) throw new Error("Use --label to name the observer");
        resource = "/api/installation/overview/observers";
        body = { label: values.label.trim() };
      } else if (action === "revoke" && /^[0-9a-f]{16}$/.test(positionals[2] ?? "")) {
        resource = `/api/installation/overview/observers/${positionals[2]}/revoke`;
        body = {};
      } else throw new Error("Use overview-observers list, create --label NAME, or revoke ID");
      break;
    }
    default:
      throw new Error(
        "Commands: overview, overview-observers list|create --label|revoke ID (Host only), request-broker-consumer-deployment --request-file, broker-deployment-status ID, request-broker-channel-rebind --request-file, broker-rebind-status ID, capabilities, request-worker-launch, worker-launch-status, request-restart, restart-status, contribution-status, request-coordinator, coordinator-status, request-helper, helper-status, request-session-host --install|--remove, session-host-status, read-instructions, request-instructions, instructions-status, request-lab-update [--reason] [--rollback-of ID], lab-update-status ID, request-coordinator-settings --file, coordinator-settings-status ID, request-coordinator-follow [--next RELEASE], coordinator-follow-status ID, request-snapshot, request-helper-verification --request-file, request-dev-repair ID REVISION, request-installation-change --action NAME --file, installation-change-status ID, request-source-upgrade --commit SHA --reason TEXT, source-upgrade-status ID",
      );
  }
  let upload;
  let metadata;
  const contributionId = values["contribution-id"] ?? randomUUID();
  if (values.update) {
    if (
      positionals[0] !== "request-restart" ||
      !["host", "container-daemon"].includes(values.target)
    )
      throw new Error("--update requires request-restart --target host or container-daemon");
    const sourceUrl = new URL("/api/installation/update-source", base);
    // COMPAT(containerSourceUpdates): legacy Host coordinators use the unqualified route.
    if (values.target === "container-daemon") sourceUrl.searchParams.set("target", values.target);
    const sourceResponse = await fetch(sourceUrl, {
      headers: { Authorization: `Bearer ${config.token}` },
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });
    if (!sourceResponse.ok)
      throw new Error(
        `${values.target} update capability unavailable (${sourceResponse.status}). Inspect capabilities and repair or bootstrap the scoped installation updater on Host. No plain restart was requested.`,
      );
    const source = await sourceResponse.json();
    if (values.target === "container-daemon" && source.target !== values.target)
      throw new Error(
        "The coordinator does not advertise Dev source updates. Bootstrap it on Host; no upload or restart was requested.",
      );
    if (
      !/^[a-f0-9]{40}$/.test(source.baseCommit) ||
      !/^refs\/heads\/[a-zA-Z0-9_./-]+$/.test(source.integrationRef) ||
      !Number.isSafeInteger(source.maxBytes)
    )
      throw new Error("Invalid update source descriptor");
    const repository = path.resolve(values.repository ?? process.cwd());
    const git = (args) =>
      execFileSync("git", args, {
        cwd: repository,
        encoding: "utf8",
        maxBuffer: 8192,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    if (git(["status", "--porcelain"]))
      throw new Error("Commit changes in a clean integration checkout before requesting an update");
    const sourceCommit = git(["rev-parse", "HEAD"]);
    if (sourceCommit !== git(["rev-parse", source.integrationRef]))
      throw new Error("Checkout must match the installation integration branch");
    if (sourceCommit === source.baseCommit)
      throw new Error("This source revision is already installed");
    let baseCommit = source.baseCommit;
    if (source.sourceBatches && Array.isArray(source.baseCandidates)) {
      const known = source.baseCandidates.find((candidate) => {
        if (typeof candidate !== "string" || !/^[a-f0-9]{40}$/.test(candidate)) return false;
        try {
          git(["merge-base", "--is-ancestor", candidate, sourceCommit]);
          return true;
        } catch {
          return false;
        }
      });
      if (!known)
        throw new Error("Checkout must contain a known installed source base before upload");
      baseCommit = known;
    } else git(["merge-base", "--is-ancestor", baseCommit, sourceCommit]);
    const temporary = mkdtempSync(path.join(tmpdir(), "vorteo-source-update-"));
    try {
      const file = path.join(temporary, "source.bundle");
      git(["bundle", "create", file, `${baseCommit}..${source.integrationRef}`]);
      if (statSync(file).size > Math.min(source.maxBytes, 128 * 1024 * 1024))
        throw new Error("Source bundle exceeds the upload limit");
      upload = readFileSync(file);
      metadata = Buffer.from(
        JSON.stringify({
          request: body,
          ...(source.sourceBatches
            ? {
                contributionId: contributionId,
                ...(values.replaces ? { replaces: values.replaces } : {}),
              }
            : {}),
          update: {
            sourceCommit,
            baseCommit,
            sha256: createHash("sha256").update(upload).digest("hex"),
            bytes: upload.length,
          },
        }),
      ).toString("base64");
      if ((values.replaces || values["contribution-id"]) && !source.sourceBatches)
        throw new Error("Coordinator does not support source contributions");
      if (source.sourceBatches) process.stderr.write(`Contribution receipt: ${contributionId}\n`);
      resource = `/api/installation/source-update-requests?target=${values.target}${source.sourceBatches ? "&sourceBatches=1" : ""}`;
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  }
  let requestBody;
  if (upload) requestBody = upload;
  else if (body) requestBody = JSON.stringify(body);
  const requestUrl = new URL(resource, base);
  if (["request-restart", "restart-status", "contribution-status"].includes(positionals[0])) {
    requestUrl.searchParams.set("requireOwnerApproval", "1");
    for (const [name, value] of Object.entries(restartReplyCapabilities)) {
      requestUrl.searchParams.set(name, value);
    }
  }
  const requestOptions = {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${config.token}`,
      "Content-Type": upload ? "application/octet-stream" : "application/json",
      ...(metadata ? { "x-vorteo-update": metadata } : {}),
    },
    body: requestBody,
  };
  const response =
    positionals[0] === "request-coordinator"
      ? await postCoordinatorRequest(requestUrl, requestOptions)
      : await fetch(requestUrl, {
          ...requestOptions,
          redirect: "error",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
  if (!response.ok) {
    const failure = await response.json().catch(() => null);
    const detail = typeof failure?.error === "string" ? `: ${failure.error}` : "";
    if (failure?.outcome === "recorded_uncertain" && typeof failure.requestId === "string") {
      throw new Error(
        `Deployment ${failure.requestId} was recorded; persistence of its preparation outcome is uncertain (${failure.code}). ` +
          `Read broker-deployment-status ${failure.requestId} before another submission. ` +
          `Preparation: ${failure.preparationReason}. Persistence: ${failure.persistenceReason}`,
      );
    }
    throw new Error(`Installation rejected the request (${response.status})${detail}`);
  }
  let result = await response.json();
  if (
    positionals[0] === "request-broker-consumer-deployment" ||
    positionals[0] === "broker-deployment-status" ||
    positionals[0] === "request-broker-channel-rebind" ||
    positionals[0] === "broker-rebind-status" ||
    positionals[0] === "request-monitor" ||
    positionals[0] === "monitor-status" ||
    positionals[0] === "request-helper" ||
    positionals[0] === "helper-status" ||
    positionals[0] === "request-restart" ||
    positionals[0] === "restart-status" ||
    positionals[0] === "contribution-status"
  ) {
    const publicOrigin = config.publicOrigin ?? config.origin;
    const approval = new URL("/settings/general", new URL(publicOrigin).origin);
    approval.searchParams.set("installation", "1");
    approval.searchParams.set("restart", result.batch?.id ?? result.id);
    result.approvalUrl = approval.href;
  }
  if (["request-restart", "restart-status"].includes(positionals[0])) reportBatchConflicts(result);
  if (positionals[0] === "request-session-host") {
    // The link opens Installation controls, where the owner reviews the plan and presses Approve.
    const review = new URL(
      "/settings/general",
      new URL(config.publicOrigin ?? config.origin).origin,
    );
    review.searchParams.set("installation", "1");
    review.searchParams.set("sessionHost", result.id);
    result = {
      id: result.id,
      operation: result.operation,
      status: result.status,
      stage: result.stage,
      planSha256: result.planSha256,
      approvalUrl: review.href,
    };
  }
  if (positionals[0] === "read-instructions") {
    result = { revision: result.revision, appendSystemPrompt: result.settings?.appendSystemPrompt };
  }
  if (["request-instructions", "instructions-status"].includes(positionals[0])) {
    // The owner reviews the full text in Installation controls and presses Approve.
    const review = new URL(
      "/settings/general",
      new URL(config.publicOrigin ?? config.origin).origin,
    );
    review.searchParams.set("installation", "1");
    review.searchParams.set("instructions", result.id);
    const { appendSystemPrompt: _text, ...summary } = result;
    result = { ...summary, approvalUrl: review.href };
  }
  if (
    [
      "request-coordinator-settings",
      "coordinator-settings-status",
      "request-coordinator-follow",
      "coordinator-follow-status",
    ].includes(positionals[0])
  ) {
    const review = new URL(
      "/settings/general",
      new URL(config.publicOrigin ?? config.origin).origin,
    );
    review.searchParams.set("installation", "1");
    result.approvalUrl = review.href;
  }
  if (["request-coordinator", "coordinator-status"].includes(positionals[0])) {
    const approval = new URL(
      "/settings/general",
      new URL(config.publicOrigin ?? config.origin).origin,
    );
    approval.searchParams.set("installation", "1");
    approval.searchParams.set("bootstrap", result.id);
    result.approvalUrl = approval.href;
  }
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}

/**
 * A batch with a conflicting or invalid contribution stays pending and is never approved,
 * automatically or by the owner, until that contribution is corrected. Say so plainly instead of
 * leaving it to the JSON.
 */
function reportBatchConflicts(result) {
  const batch = result.batch?.sourceBatch ?? result.sourceBatch;
  if (batch?.status !== "conflict" || !Array.isArray(batch.contributions)) return;
  for (const contribution of batch.contributions) {
    const status = contribution?.status;
    if (status !== "conflict" && status !== "invalid") continue;
    const detail = String(contribution.detail ?? "")
      .split("\n")[0]
      .trim();
    const problem =
      status === "conflict"
        ? `conflicts in ${detail || "the current source"}`
        : `was rejected: ${detail || "it failed validation"}`;
    const owner = contribution.requester ? ` from "${contribution.requester}"` : "";
    process.stderr.write(
      `Source batch blocked: contribution ${contribution.id}${owner} ${problem}. ` +
        `Correct it and resubmit with --replaces ${contribution.id}.\n`,
    );
  }
}
