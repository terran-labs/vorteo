import {
  THREAD_FOLDER_ID_LABEL,
  THREAD_FOLDER_ID_MAX_LENGTH,
  getThreadFolderLabel,
} from "@getpaseo/protocol/agent-labels";
import {
  SidebarStatePatchSchema,
  type SidebarStateChange,
  type SidebarStatePatch,
} from "@getpaseo/protocol/sidebar-state";
import {
  classifySidebarPatch,
  isDerivedTreeFolderId,
  type SidebarStructuralKind,
} from "@getpaseo/protocol/sidebar-tree";
import { assertNoReservedLabels, isOwnerAppClient } from "./lead-launch/fence.js";

/*
 * Who may file a thread in a sidebar folder, and who may say where threads start. Anything not
 * allowed here is refused. A folder grants nothing: it only says where a thread is listed.
 *
 * | #   | Caller and request                                                    | Result  | Where |
 * | --- | --------------------------------------------------------------------- | ------- | ----- |
 * | F1  | The owner's app, as the owner, sets or clears the folder label        | Allow   | session, reserved-label check |
 * | F2  | A command line, service, plugin or hub client sends the folder label, | Refuse  | session, reserved-label check and assertMayWriteFolderLabel |
 * |     | or a session of the app's kind that is not the owner principal        |         |       |
 * | F3  | An agent sends the folder label in `labels` on a tool call            | Refuse  | agent tools, reserved-label check |
 * | F4  | An agent creates a thread and names no folder                         | The new thread takes the caller's folder, or none | folderLabelForNewThread |
 * | F5  | An agent creates a thread and names a folder                          | Allow   | folderLabelForNewThread |
 * | F6  | An agent files a thread that already exists                           | Not offered: `update_agent` has no `folderId` (the tool catalog's size limit), and F3 refuses the label | — |
 * | F9  | The folder id is not a string, or is longer than 200 characters       | Refuse; an empty string is the top level | parseFolderIdArgument |
 * | F10 | The folder id names no folder (removed, or its Host is off)           | Stored as given; readers follow forwards, and an id nobody knows leaves the thread filed by rule | not checked here |
 * | F11 | The owner files an archived or stored thread                          | Allow, as F1; the label reaches the stored record and survives restore | session |
 * | F12 | Anyone but the owner's app, as the owner, sets a place, runs the      | Those keys are dropped; the rest of the change applies | admitSidebarChange |
 * |     | folder sidebar's set-up, marks it run, archives a folder or brings a  |         |       |
 * |     | removed folder back                                                   |         |       |
 * | F15 | Any client, the owner's app included, writes a removed folder's       | That key is dropped; only the Host's repair writes forwards | admitSidebarChange |
 * |     | forward                                                               |         |       |
 * | F17 | Anyone but the owner's app, as the owner, writes a whole folder       | That record is dropped; the rest applies. Such a folder is renamed or | admitSidebarChange |
 * |     | record at an id the set-up derives from a workspace or a project      | moved with `treeFolderEdits`, and removed as any other |       |
 * | F16 | An agent names a folder for a thread it starts on another daemon      | Refuse, plainly; the thread is filed by rule there | assertFolderIdStaysLocal |
 * | F13 | An agent removes, renames or archives a folder                        | Not offered as a tool | — |
 * | F14 | A tool call with no calling agent names a folder                      | Allow, as for every reserved label | agent tools |
 *
 * Every agent row rests on `callerAgentId`, which the caller declares itself (#525).
 */

export class ThreadFolderRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ThreadFolderRefusal";
  }
}

/** Row F9. Returns the trimmed id, where an empty string is the top level. */
export function parseFolderIdArgument(folderId: unknown): string {
  if (typeof folderId !== "string") throw new ThreadFolderRefusal("folderId must be a string.");
  if (folderId.length > THREAD_FOLDER_ID_MAX_LENGTH)
    throw new ThreadFolderRefusal(
      `folderId must be ${THREAD_FOLDER_ID_MAX_LENGTH} characters or fewer.`,
    );
  return folderId.trim();
}

/**
 * Row F16. The other daemon's create request has no folder field, and the folder label is
 * reserved there, so a folder named for a thread started elsewhere could not be honoured.
 */
// KNOWN-LIMITATION(folder-across-daemons): a thread an agent starts on another daemon is not filed in the agent's folder and cannot be given one at creation; accepted because it still shows in the folder made for its workspace and the owner can file it; to close: add an optional, capability-gated folder field to the forwarded create request.
export function assertFolderIdStaysLocal(folderId: unknown): void {
  if (folderId !== undefined)
    throw new ThreadFolderRefusal(
      "folderId applies only on this daemon. Leave it out to start a thread on another daemon.",
    );
}

/**
 * Row F4. A live thread's labels change in memory before they are saved, and a save can fail.
 * A subagent takes the folder its starter was last saved in, so a rejected filing is not handed on.
 * A starter with no saved record yet has only its live labels.
 */
export async function savedLabelsForFiling(
  storage: {
    get(agentId: string): Promise<{ labels?: Record<string, string> } | null | undefined>;
  },
  caller: { id: string; labels: Record<string, string> },
): Promise<Record<string, string>> {
  return (await storage.get(caller.id))?.labels ?? caller.labels;
}

/**
 * Rows F4 and F5, for both create paths. Returns the label to record, where `""` is the top
 * level by choice, or `undefined` to leave `labels` as sent: a folder label that reached here
 * came from the owner's app, because every other sender was refused earlier (F1 to F3). A
 * caller the owner put at the top level hands that on, so its subagent shows beside it.
 */
export function folderLabelForNewThread(input: {
  folderId?: string;
  labels?: Record<string, string>;
  callerLabels?: Record<string, unknown> | null;
}): string | undefined {
  if (input.folderId !== undefined) return parseFolderIdArgument(input.folderId);
  if (input.labels && Object.hasOwn(input.labels, THREAD_FOLDER_ID_LABEL)) return undefined;
  return getThreadFolderLabel(input.callerLabels);
}

/**
 * Row F12. The sidebar keys only the owner's app, as the owner, may write: a place decides where
 * agents start, the set-up adds folders for everything the installation holds, and an archive
 * puts threads away.
 */
const OWNER_ONLY_SIDEBAR_KEYS = [
  "folderPlaces",
  // COMPAT(folderPlacesPerMachine): added 2026-12-23. A place on any machine is a place.
  "folderPlacesByServer",
  "startingPlaces",
  "treeArchived",
  "treeSetup",
  "createIfAbsent",
  "restoreFolders",
] as const;

/** Row F12: the one owner check for sidebar writes. */
export function mayWriteOwnerOnlySidebarKeys(session: {
  clientType: string | undefined;
  principalId: string | null | undefined;
}): boolean {
  return isOwnerAppClient(session.clientType) && session.principalId === "owner";
}

/** The change's body without the named keys, checked again so it keeps its type. */
function withoutKeys(body: SidebarStatePatch, keys: readonly string[]): SidebarStatePatch {
  return SidebarStatePatchSchema.parse(
    Object.fromEntries(Object.entries(body).filter(([key]) => !keys.includes(key))),
  );
}

/**
 * Rows F1 and F2. The reserved-label check looks at the kind of client alone. The folder label
 * also needs the owner principal, the same as a place, so a session that only claims to be the
 * app cannot file threads.
 */
export function assertMayWriteFolderLabel(
  labels: Record<string, unknown> | null | undefined,
  ownerApp: boolean,
): void {
  if (!ownerApp && labels && Object.hasOwn(labels, THREAD_FOLDER_ID_LABEL))
    assertNoReservedLabels(labels);
}

/**
 * Row F15. Written only by the Host: a removed folder's forward by its repair, and the ids of
 * the structural edits it applied, which make a repeat change nothing.
 */
const HOST_ONLY_SIDEBAR_KEYS = ["folderForward", "appliedEdits"] as const;

/** Structural kinds only the owner's app, as the owner, may send (row F12). */
const OWNER_ONLY_STRUCTURAL_KINDS: ReadonlySet<SidebarStructuralKind> = new Set([
  "set-up",
  "restore",
]);

/**
 * Rows F12 and F15: what of a client's sidebar change the Host takes. Host-only keys are dropped
 * from every change, owner-only keys from a change the owner's app did not send as the owner.
 * The rest applies. A patch is judged as the client sent it: a mixed structural patch, or one
 * without an `editId`, is refused whole here with `SidebarStructuralPatchError`, and a structural
 * patch from anyone but the owner keeps its kind or goes whole.
 */
export function admitSidebarChange(
  change: SidebarStateChange,
  sender: { ownerApp: boolean },
): SidebarStateChange {
  if (change.type === "initialize")
    return { type: "initialize", state: admittedBody(change.state, sender) };
  const sent = withoutKeys(change.patch, HOST_ONLY_SIDEBAR_KEYS);
  const structural = classifySidebarPatch(sent);
  if (!structural || sender.ownerApp)
    return { type: "patch", patch: admittedBody(change.patch, sender) };
  return { type: "patch", patch: admittedStructural(sent, structural.kind) };
}

function admittedBody(body: SidebarStatePatch, sender: { ownerApp: boolean }): SidebarStatePatch {
  const dropped: readonly string[] = sender.ownerApp
    ? HOST_ONLY_SIDEBAR_KEYS
    : [...HOST_ONLY_SIDEBAR_KEYS, ...OWNER_ONLY_SIDEBAR_KEYS];
  const kept = withoutKeys(body, dropped);
  return sender.ownerApp ? kept : withoutDerivedFolderRecords(kept);
}

/**
 * A structural patch from anyone but the owner's app, as the owner. An owner-only kind goes
 * whole, with its position hint and everything it carried, so it never becomes another kind, a
 * refusal or an arrangement. A create loses its records at derived ids (F17) and goes whole when
 * none is left. Removals and moves are anyone's.
 */
function admittedStructural(
  sent: SidebarStatePatch,
  kind: SidebarStructuralKind,
): SidebarStatePatch {
  if (OWNER_ONLY_STRUCTURAL_KINDS.has(kind)) return {};
  if (kind !== "create") return sent;
  const kept = withoutDerivedFolderRecords(sent);
  return Object.keys(kept.treeFolders ?? {}).length > 0 ? kept : {};
}

/**
 * Row F17. The set-up makes a folder only where none exists, and gives it its preferred place.
 * A folder planted first at an id the set-up derives would make the set-up pass it by, so only
 * the owner's app writes a whole record there. Removals and field edits are not affected.
 */
function withoutDerivedFolderRecords(body: SidebarStatePatch): SidebarStatePatch {
  if (!body.treeFolders) return body;
  const treeFolders = Object.fromEntries(
    Object.entries(body.treeFolders).filter(
      ([id, folder]) => folder === null || !isDerivedTreeFolderId(id),
    ),
  );
  return { ...body, treeFolders };
}
