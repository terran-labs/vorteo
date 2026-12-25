/**
 * The words of the chat on a flow's page. English is the source; the other eight languages in this
 * folder are machine-written translations, not yet reviewed by native speakers. Retranslate a line
 * whenever its English changes.
 */
export const flowChat = {
  loading: "Looking for this flow's chat…",
  unreachable: "The Host did not answer. The chat opens when it does.",
  disconnected: "The Host is not connected. Try again when it is.",
  intro:
    "Talk with an agent about this flow. It sees the flow as you have it now, says what it would change, and saves only when you agree.",
  lost: "The earlier chat about this flow can't be used here any more. Your message starts a new one.",
  unsent:
    "Your last message may not have reached the agent. Sending it again will not start a second chat.",
  stillStarting: "The Host is still working on your last message. Try again in a few minutes.",
  placeholder: "For example: add a second review by another account before the merge.",
  message: "Your message",
  agent: "Agent",
  noAgents: "No saved profiles",
  send: "Send",
  back: "Back to the chat",
  startNew: "Start over",
  openThread: "Open the full thread",
  threadTitle: "Flow: {{name}}",
  attachment: "The flow",
  proposed: "The agent proposes a changed flow",
  saved: "The agent saved this flow as version {{version}}",
  savedNotListed: "It is on the Host. This page cannot show the Host's versions by itself yet.",
  draftKept:
    "Your unsaved changes are still on this page. Opening this version replaces them, and Undo brings them back.",
  sameAsPage: "It is the same as the flow on this page.",
  added: "Adds {{names}}.",
  changed: "Changes {{names}}.",
  removed: "Removes {{names}}.",
  reordered: "The same steps, arranged differently.",
  otherAgent:
    "Another agent has also written in this chat, so check the changes before you use them.",
  openInEditor: "Open this in the editor",
  unreadable: "This proposal could not be read. Ask the agent to send the flow again.",
  pageChanged: "The agent has not seen the flow as it is on this page.",
  sendFlow: "Send it",
  updateMessage: "This is the flow as I have it now.",
};

export type FlowChatWords = { [Key in keyof typeof flowChat]: string };
