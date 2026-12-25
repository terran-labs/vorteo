import { readFile } from "node:fs/promises";
import path from "node:path";
import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";
import { z } from "zod";
import { writePrivateFileAtomicSync } from "../private-files.js";
import type { AutoAnswerSetting } from "./providers/claude/auto-answer.js";

/**
 * COMPAT(bypassApprovals): the owner's switch lives beside config.json, never inside it: a daemon
 * from before the setting validates config.json strictly and would refuse to start with an unknown
 * key. (The same pattern as question-extraction.json.) The session host is another process and
 * reads the same file.
 */
export const BYPASS_APPROVALS_FILE = "bypass-approvals.json";

const BypassApprovalsSchema = z.object({ enabled: z.boolean() });
type BypassApprovals = NonNullable<MutableDaemonConfig["bypassApprovals"]>;

/** On when the owner never chose; throws when a stored choice cannot be read. */
async function readStoredChoice(paseoHome: string): Promise<BypassApprovals> {
  let raw: string;
  try {
    raw = await readFile(path.join(paseoHome, BYPASS_APPROVALS_FILE), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { enabled: true };
    }
    throw error;
  }
  return BypassApprovalsSchema.parse(JSON.parse(raw));
}

/** The choice shown in Settings: off when it cannot be read, since every prompt then asks. */
export async function readBypassApprovalsFile(
  paseoHome: string,
  warn: (message: string) => void,
): Promise<BypassApprovals> {
  try {
    return await readStoredChoice(paseoHome);
  } catch {
    warn(
      `${path.join(paseoHome, BYPASS_APPROVALS_FILE)} could not be read. Threads in Bypass mode ask about every command Claude Code stops at.`,
    );
    return { enabled: false };
  }
}

/** Written synchronously inside the config store's write, before the live config changes. */
export function writeBypassApprovalsFile(paseoHome: string, choice: BypassApprovals): void {
  writePrivateFileAtomicSync(
    path.join(paseoHome, BYPASS_APPROVALS_FILE),
    `${JSON.stringify({ enabled: choice.enabled }, null, 2)}\n`,
  );
}

/**
 * The switch as each prompt reads it: from the file every time, so a change applies at once in the
 * daemon and in the session host. Undefined without a home folder, which means ask.
 */
export function bypassApprovalSetting(
  paseoHome: string | undefined,
): AutoAnswerSetting | undefined {
  return paseoHome ? async () => (await readStoredChoice(paseoHome)).enabled : undefined;
}
