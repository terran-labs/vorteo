export type AgentAttachRefusalCode =
  | "not-found"
  | "archived"
  | "self"
  | "loop"
  | "remote-parent"
  | "already-attached"
  | "not-creator"
  | "changed";

/** An attach that was not made. The thread and the parent are exactly as they were. */
export class AgentAttachRefusal extends Error {
  constructor(
    readonly code: AgentAttachRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = "AgentAttachRefusal";
  }
}
