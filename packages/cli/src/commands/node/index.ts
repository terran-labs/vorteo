import { readFileSync } from "node:fs";
import { Command } from "commander";
import type {
  NodeAuditEntry,
  NodeDirection,
  NodeExecutionProfile,
  NodePairingOffer,
  NodeSummary,
  NodeUpdateResult,
} from "@getpaseo/client";
import {
  withOutput,
  type CommandOptions,
  type CommandResult,
  type OutputSchema,
} from "../../output/index.js";
import { addJsonAndDaemonHostOptions } from "../../utils/command-options.js";
import { connectToDaemon } from "../../utils/client.js";

const nodeSchema: OutputSchema<NodeSummary> = {
  idField: "nodeId",
  columns: [
    { header: "ID", field: "nodeId" },
    { header: "LABEL", field: "label" },
    { header: "PROFILE", field: "profile" },
    { header: "STATUS", field: "status" },
    { header: "OS/ARCH", field: (row) => `${row.os}/${row.arch}` },
    { header: "ENDPOINT", field: "endpoint" },
    { header: "AUDIT_SEQ", field: "auditHeadSeq" },
  ],
};

const auditSchema: OutputSchema<NodeAuditEntry> = {
  idField: "seq",
  columns: [
    { header: "SEQ", field: "seq" },
    { header: "ACTION", field: "action" },
    { header: "DECISION", field: "decision" },
    { header: "TENANT", field: (r) => r.tenant ?? "-" },
    { header: "PATH_OR_CMD", field: (r) => r.commandSummary ?? r.path ?? "-" },
  ],
};

interface NodeCliOptions extends CommandOptions {
  label?: string;
  endpoint?: string;
  certFile?: string;
  nodeId?: string;
  profile?: NodeExecutionProfile;
  direction?: NodeDirection;
  hostEndpoint?: string;
  ttl?: string;
  limit?: string;
  tag?: string;
  channel?: "beta" | "stable";
  dryRun?: boolean;
  replace?: boolean;
}

export function createNodeCommand(): Command {
  const node = new Command("node")
    .alias("worker")
    .description("Manage remote Vorteo Nodes (vorteo-node daemons) connected to this Vorteo Host");

  addJsonAndDaemonHostOptions(
    node.command("ls").description("List connected Nodes and their health"),
  ).action(
    withOutput(
      async (options: NodeCliOptions, _command: Command): Promise<CommandResult<NodeSummary>> => {
        const client = await connectToDaemon({ target: options.daemonTarget });
        try {
          const nodes = await client.listNodes();
          return { type: "list", data: nodes, schema: nodeSchema };
        } finally {
          await client.close();
        }
      },
    ),
  );

  addJsonAndDaemonHostOptions(
    node
      .command("pair")
      .description("Mint a short-lived pairing token and link command for a remote node")
      .option(
        "--host-endpoint <addr>",
        "Optional Host Tailscale endpoint for outbound reverse-dial",
      )
      .option("--direction <dir>", "inbound | outbound | both", "inbound")
      .option("--ttl <minutes>", "Token validity in minutes", "15"),
  ).action(
    withOutput(
      async (
        options: NodeCliOptions,
        _command: Command,
      ): Promise<CommandResult<NodePairingOffer>> => {
        const client = await connectToDaemon({ target: options.daemonTarget });
        try {
          const offer = await client.createNodePairingOffer({
            hostEndpoint: options.hostEndpoint,
            direction: options.direction,
            ttlMinutes: options.ttl ? Number(options.ttl) : undefined,
          });
          return {
            type: "single",
            data: offer,
            schema: {
              idField: "hostId",
              columns: [
                { header: "HOST", field: "hostId" },
                { header: "EXPIRES", field: "expiresAt" },
                { header: "COMMAND", field: "command" },
              ],
              renderHuman: () =>
                [
                  `Host:        ${offer.hostLabel} (${offer.hostId})`,
                  `Fingerprint: ${offer.hostFingerprint}`,
                  `Expires:     ${offer.expiresAt}`,
                  "",
                  "Run on the target machine:",
                  `  ${offer.command}`,
                ].join("\n"),
            },
          };
        } finally {
          await client.close();
        }
      },
    ),
  );

  addJsonAndDaemonHostOptions(
    node
      .command("register")
      .description("Pin and register a linked Node certificate and endpoint")
      .requiredOption("--label <name>", "Display label for the Node")
      .requiredOption("--endpoint <host:port>", "Tailscale address and port of the Node")
      .requiredOption("--cert-file <path>", "Path to the Node's PEM certificate (node.crt)")
      .option("--node-id <id>", "Explicit node ID from `vorteo-node link` output")
      .option("--profile <profile>", "full-user | scoped-user", "full-user")
      .option("--direction <dir>", "inbound | outbound | both", "inbound")
      .option("--replace", "Explicitly replace an existing registered node's certificate"),
  ).action(
    withOutput(
      async (options: NodeCliOptions, _command: Command): Promise<CommandResult<NodeSummary>> => {
        const client = await connectToDaemon({ target: options.daemonTarget });
        try {
          const nodeCertPem = readFileSync(options.certFile!, "utf8");
          const registered = await client.registerNode({
            nodeId: options.nodeId,
            label: options.label!,
            endpoint: options.endpoint!,
            nodeCertPem,
            profile: options.profile,
            direction: options.direction,
            ...(options.replace ? { replaceExisting: true } : {}),
          });
          return { type: "single", data: registered, schema: nodeSchema };
        } finally {
          await client.close();
        }
      },
    ),
  );

  addJsonAndDaemonHostOptions(
    node
      .command("refresh")
      .argument("[nodeId]", "Optional node ID to poll; omits to refresh all")
      .description("Poll live telemetry, toolchains, and audit receipts from linked nodes"),
  ).action(
    withOutput(
      async (
        nodeId: string | undefined,
        options: NodeCliOptions,
        _command: Command,
      ): Promise<CommandResult<NodeSummary>> => {
        const client = await connectToDaemon({ target: options.daemonTarget });
        try {
          const nodes = await client.refreshNodes(nodeId);
          return { type: "list", data: nodes, schema: nodeSchema };
        } finally {
          await client.close();
        }
      },
    ),
  );

  addJsonAndDaemonHostOptions(
    node
      .command("audit")
      .argument("<nodeId>", "Execution Node ID")
      .option("--limit <count>", "Maximum entries to display", "50")
      .description("Sync, cryptographically verify, and print the witnessed audit log for a node"),
  ).action(
    withOutput(
      async (
        nodeId: string,
        options: NodeCliOptions,
        _command: Command,
      ): Promise<CommandResult<NodeAuditEntry>> => {
        const client = await connectToDaemon({ target: options.daemonTarget });
        try {
          const res = await client.listNodeAudit(
            nodeId,
            options.limit ? Number(options.limit) : 50,
          );
          if (!res.verified) {
            throw { code: "audit_unverified", message: res.error ?? "Audit verification failed" };
          }
          return { type: "list", data: res.entries, schema: auditSchema };
        } finally {
          await client.close();
        }
      },
    ),
  );

  addJsonAndDaemonHostOptions(
    node
      .command("drain")
      .argument("<nodeId>", "Execution Node ID")
      .description("Mark a node as draining so no new jobs are admitted"),
  ).action(
    withOutput(
      async (
        nodeId: string,
        options: NodeCliOptions,
        _command: Command,
      ): Promise<CommandResult<NodeSummary>> => {
        const client = await connectToDaemon({ target: options.daemonTarget });
        try {
          const updated = await client.setNodeDrain(nodeId, true);
          return { type: "single", data: updated, schema: nodeSchema };
        } finally {
          await client.close();
        }
      },
    ),
  );

  addJsonAndDaemonHostOptions(
    node
      .command("resume")
      .argument("<nodeId>", "Execution Node ID")
      .description("Clear drain mode on a node so it accepts new jobs"),
  ).action(
    withOutput(
      async (
        nodeId: string,
        options: NodeCliOptions,
        _command: Command,
      ): Promise<CommandResult<NodeSummary>> => {
        const client = await connectToDaemon({ target: options.daemonTarget });
        try {
          const updated = await client.setNodeDrain(nodeId, false);
          return { type: "single", data: updated, schema: nodeSchema };
        } finally {
          await client.close();
        }
      },
    ),
  );

  addJsonAndDaemonHostOptions(
    node
      .command("rename")
      .argument("<nodeId>", "Node ID")
      .argument("<name>", "New display name")
      .description("Change the name this Host shows for a Node (its ID and fingerprint stay)"),
  ).action(
    withOutput(
      async (
        nodeId: string,
        name: string,
        options: NodeCliOptions,
        _command: Command,
      ): Promise<CommandResult<NodeSummary>> => {
        const client = await connectToDaemon({ target: options.daemonTarget });
        try {
          const updated = await client.renameNode(nodeId, name);
          return { type: "single", data: updated, schema: nodeSchema };
        } finally {
          await client.close();
        }
      },
    ),
  );

  addJsonAndDaemonHostOptions(
    node
      .command("update")
      .argument("<nodeId>", "Node ID")
      .option("--tag <tag>", "Specific published node-* release tag")
      .option("--channel <channel>", "Release channel: beta | stable")
      .option("--dry-run", "Verify signed manifest availability without restarting the Node")
      .description("Trigger a signed, drain-safe self-update on a linked Node"),
  ).action(
    withOutput(
      async (
        nodeId: string,
        options: NodeCliOptions,
        _command: Command,
      ): Promise<CommandResult<NodeUpdateResult & { nodeId: string }>> => {
        const client = await connectToDaemon({ target: options.daemonTarget });
        try {
          const { result } = await client.updateNode(nodeId, {
            tag: options.tag,
            channel: options.channel,
            dryRun: options.dryRun,
          });
          return {
            type: "single",
            data: { nodeId, ...result },
            schema: {
              idField: "nodeId",
              columns: [
                { header: "ID", field: "nodeId" },
                { header: "STATUS", field: "status" },
                { header: "CURRENT", field: "currentVersion" },
                { header: "TARGET", field: (r) => r.targetVersion ?? "-" },
                { header: "MESSAGE", field: (r) => r.message ?? "-" },
              ],
            },
          };
        } finally {
          await client.close();
        }
      },
    ),
  );

  addJsonAndDaemonHostOptions(
    node
      .command("rm")
      .argument("<nodeId>", "Execution Node ID")
      .description("Remove an Execution Node registration from this Host"),
  ).action(
    withOutput(
      async (
        nodeId: string,
        options: NodeCliOptions,
        _command: Command,
      ): Promise<CommandResult<{ nodeId: string; removed: boolean }>> => {
        const client = await connectToDaemon({ target: options.daemonTarget });
        try {
          await client.removeNode(nodeId);
          return {
            type: "single",
            data: { nodeId, removed: true },
            schema: {
              idField: "nodeId",
              columns: [
                { header: "ID", field: "nodeId" },
                { header: "REMOVED", field: "removed" },
              ],
            },
          };
        } finally {
          await client.close();
        }
      },
    ),
  );

  return node;
}
