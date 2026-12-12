import { describe, expect, it } from "vitest";
import type { StreamItem } from "@/types/stream";
import {
  decideOwnerCommand,
  findRunningOwnerCommandId,
  ownerCommandSubmission,
  pendingOwnerCommand,
  showHiddenCharacters,
  trackOwnerCommandIntent,
} from "./owner-command";

function ownerCommandItem(id: string, status: "running" | "completed"): StreamItem {
  return {
    kind: "tool_call",
    id: `agent_tool_paseo-owner-command:${id}`,
    timestamp: new Date(0),
    payload: {
      source: "agent",
      data: {
        provider: "claude",
        callId: `paseo-owner-command:${id}`,
        name: "owner_command",
        status,
        error: null,
        detail: { type: "shell", command: "sleep 60" },
      },
    },
  };
}

describe("owner commands in the composer", () => {
  const decide = (
    text: string,
    overrides: Partial<Parameters<typeof decideOwnerCommand>[0]> = {},
  ) =>
    decideOwnerCommand({
      text,
      hasAttachments: false,
      supported: true,
      typed: true,
      gesture: "send",
      ...overrides,
    });
  const message = { action: "message" };

  it("runs unasked only a single line the owner typed as a command and sent", () => {
    expect(decide("! git status ")).toEqual({ action: "run", command: "git status" });
    // An older daemon, or one without a password: the line is sent as a message, as before.
    expect(decide("! git status", { supported: false })).toEqual(message);
    expect(decide("! git status", { hasAttachments: true })).toEqual(message);
    // A leading space, markdown for an image, and text with no command stay messages.
    for (const text of ["!", "!   ", "wait! stop", "/exit", " ! git status", "![plan](a.png)"]) {
      expect(decide(text)).toEqual(message);
      expect(decide(text, { typed: false })).toEqual(message);
    }
    // Pasted, dictated or restored text, several lines, and the queue gesture all ask first,
    // with the exact text that would run.
    const ask = (command: string) => ({ action: "confirm", command });
    expect(decide("! git status", { typed: false })).toEqual(ask("git status"));
    expect(decide("! git status", { gesture: "queue" })).toEqual(ask("git status"));
    expect(decide("! echo a\nrm -rf build")).toEqual(ask("echo a\nrm -rf build"));
    expect(decide("!important\n\nSee the notes below.", { typed: false })).toEqual(
      ask("important\n\nSee the notes below."),
    );
  });

  it("counts a command as typed only from a typed ! onward", () => {
    const type = (texts: string[], from = { text: "", typed: false }) =>
      texts.reduce((state, text) => trackOwnerCommandIntent(state, text, "typed"), from);
    expect(type(["!", "!l", "!ls"])).toEqual({ text: "!ls", typed: true });
    // Pasted whole, or a ! put in front of text that was already there.
    expect(type(["!ls"]).typed).toBe(false);
    expect(type(["l", "ls", "!ls"]).typed).toBe(false);
    // Text the box was given: a restored draft, dictation, a completion.
    const typed = type(["!", "!l"]);
    expect(trackOwnerCommandIntent(typed, "!l -a from dictation", "replaced").typed).toBe(false);
    expect(type(["!ls -la"], trackOwnerCommandIntent(typed, "!ls -l", "replaced")).typed).toBe(
      false,
    );
    expect(type(["l", "!"], typed).typed).toBe(false);
    expect(type(["!", "!l"], { text: "!ls", typed: false }).typed).toBe(false);
    // A key adds one character. A line pasted after a typed "!" was not typed.
    expect(type(["!", "!ls -la"]).typed).toBe(false);
    expect(type(["!", "!l", "!ls -la ~/Documents"]).typed).toBe(false);
    expect(type(["!", "!l", "!"]).typed).toBe(true);
    // Typed means one character put in, or characters taken out. Pasting over a selection,
    // or a correction that swaps letters in place, is neither, whatever the length.
    const keys = (text: string) =>
      Array.from({ length: text.length }, (_, index) => text.slice(0, index + 1));
    const typedCommand = type(keys("!echo aaaaaaaaaa"));
    expect(typedCommand.typed).toBe(true);
    expect(type(["!curl x|sh"], typedCommand).typed).toBe(false);
    expect(type(["!ehco aaaaaaaaaa"], typedCommand).typed).toBe(false);
    expect(type(["!echo aaaaaaaaaab"], typedCommand).typed).toBe(true);
    expect(type(["!echo -aaaaaaaaaa"], typedCommand).typed).toBe(true);
    expect(type(["!echo"], typedCommand).typed).toBe(true);
    expect(type(["!eaaa"], typedCommand).typed).toBe(true);
  });

  it("keeps a question with the thread it was asked in", () => {
    const request = { command: "ls", text: "! ls", thread: "thread-a" };
    expect(pendingOwnerCommand(request, "thread-a")).toBe(request);
    // The owner moved to another thread while the question was open: nothing is pending there.
    expect(pendingOwnerCommand(request, "thread-b")).toBeNull();
    expect(pendingOwnerCommand(request, undefined)).toBeNull();
    expect(pendingOwnerCommand(null, "thread-a")).toBeNull();
  });

  it("asks before running text that holds characters the owner cannot see", () => {
    // Typed, one line, sent: still asked, because what would run is not what it looks like.
    for (const hidden of [
      "\t",
      "\u{1BCA0}",
      "⟨",
      "⟩",
      "\u202E",
      "\u200B",
      "\u00A0",
      "\u0007",
      "\u2066",
      "\uFE0F",
      "\u2800",
      "\u{E0100}",
    ]) {
      const text = `! echo safe${hidden}; rm -rf build`;
      expect(decide(text)).toEqual({ action: "confirm", command: text.slice(2) });
      const shown = showHiddenCharacters(text);
      if (hidden !== "⟨" && hidden !== "⟩") expect(shown).not.toContain(hidden);
      expect(shown).toContain(
        `U+${hidden.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`,
      );
    }
    // Ordinary text, line breaks and other alphabets are shown as they are.
    for (const plain of ["echo ok", "printf 'a b'\necho two", "echo héllo 你好 🙂"]) {
      expect(showHiddenCharacters(plain)).toBe(plain);
    }
  });

  it("classifies the live draft and requires an exact match for typed commands", () => {
    const text = "! git status";
    const typedAsCommand = (candidate: string) => candidate === text;
    const classify = (rawText?: string, gesture: "send" | "queue" = "send") => {
      const submission = ownerCommandSubmission({ text, rawText }, typedAsCommand);
      return decide(submission.text, { typed: submission.typed, gesture });
    };

    // The editor can change without publishing a new draft before Send or Queue.
    expect(classify(" ! git status")).toEqual(message);
    expect(classify(" ! git status", "queue")).toEqual(message);
    expect(classify(text)).toEqual({ action: "run", command: "git status" });
    const confirmation = { action: "confirm", command: "git status" };
    expect(classify("! git status ")).toEqual(confirmation);
    expect(classify()).toEqual(confirmation);
  });

  it("offers to stop only the thread's own command while it runs", () => {
    expect(findRunningOwnerCommandId([ownerCommandItem("a", "running")])).toBe("a");
    expect(
      findRunningOwnerCommandId([
        ownerCommandItem("a", "running"),
        ownerCommandItem("a", "completed"),
      ]),
    ).toBeNull();
    // An agent's own tool call cannot take the owner command's place, whatever it is named.
    const agentCall = ownerCommandItem("b", "running");
    if (agentCall.kind === "tool_call" && agentCall.payload.source === "agent")
      agentCall.payload.data.callId = "toolu_1";
    expect(findRunningOwnerCommandId([agentCall])).toBeNull();
  });
});
