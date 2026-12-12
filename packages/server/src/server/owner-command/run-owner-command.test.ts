import { execFileSync } from "node:child_process";
import { expect, test } from "vitest";
import { runOwnerCommand } from "./run-owner-command.js";

function quoteShellWord(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function isLiveProcess(pid: number): boolean {
  try {
    const status = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], {
      encoding: "utf8",
    }).trim();
    return status !== "" && !status.startsWith("Z");
  } catch (error) {
    if ((error as NodeJS.ErrnoException & { status?: number }).status === 1) return false;
    throw error;
  }
}

test.skipIf(process.platform === "win32")(
  "stops a foreground child that ignores TERM after its shell exits",
  async () => {
    const abort = new AbortController();
    const script = [
      'process.on("SIGTERM", () => {});',
      'console.log("ready:" + process.pid);',
      "setInterval(() => {}, 100);",
      "setTimeout(() => process.exit(0), 6000);",
    ].join("\n");
    let pid: number | undefined;
    const result = await runOwnerCommand({
      // The trailing command prevents the shell from replacing itself with Node.
      command: `${quoteShellWord(process.execPath)} -e ${quoteShellWord(script)}; :`,
      cwd: process.cwd(),
      env: { ...process.env, SHELL: "/bin/sh" },
      signal: abort.signal,
      timeoutMs: 4000,
      onOutput: (output) => {
        const match = /ready:(\d+)/.exec(output);
        if (match && pid === undefined) {
          pid = Number(match[1]);
          abort.abort();
        }
      },
    });

    expect(result.outcome).toBe("canceled");
    expect(pid).toBeDefined();
    await expect.poll(() => isLiveProcess(pid!), { timeout: 500 }).toBe(false);
  },
);
