### Features

- One set of status words: a workspace, a sub-agent and a Factory role are each described as Needs input, Failed, Ready to review, Working, Waiting or Idle. The sidebar's quiet group is now Idle where it said Done, and a Factory role reads Working or Failed where it said Starting, Running or Error.
- Pointing at a status mark in the sidebar, or at a sub-agent in the Subagents card, also shows the key to every status mark, with the current one picked out.

## Maintenance review

Added the One set of status words entry under Projects, devices and interface. Interface only; no server or protocol changes. The marks, their colours and which mark a state draws are unchanged; only words and the hover key change. The words come from one function with unit tests for the mapping, and a test keeps the six words distinct in every language. The key was checked on a workspace row and a sub-agent row in a temporary browser scenario against an isolated test daemon that is not committed. Removed the unused `subagents.rowStatus` strings and five unused Factory status strings. The Korean and Russian words for Waiting and the Russian word for Idle need a native reader's check. Left alone: the Attention badge on the Sessions list, whose red tone belongs with the marks. README overview and onboarding are unchanged.
