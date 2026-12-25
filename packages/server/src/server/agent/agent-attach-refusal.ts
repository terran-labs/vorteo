export type AgentAttachRefusalCode =
  | "not-found"
  | "archived"
  | "self"
  | "loop"
  | "remote-parent"
  | "already-attached"
  | "not-creator"
  | "changed";

/**
 * An attach that was not made. The thread has no new parent; `changed` after the parent was
 * archived mid-attach may leave it detached again, with its open-tab labels cleared as a detach
 * clears them.
 */
export class AgentAttachRefusal extends Error {
  constructor(
    readonly code: AgentAttachRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = "AgentAttachRefusal";
  }
}
