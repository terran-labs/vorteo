### Fixes

- A workspace made without a prompt takes the name of its first thread again, and its folder in the sidebar takes the same name. A name you typed for either one stays, and so does a name that came from a prompt.

## Maintenance review

Scope: Server only; no wire or stored-data shape changes. `packages/server/src/server/workspace-title-suggestions.ts` names an untitled workspace that has no other thread from the name it already generates for the thread, without a second model call. `SidebarStateStore.renameSpaceFolder` renames the folder the set-up made for that workspace only while it still has a name the set-up derives.

Known limitation: a folder made for a workspace of a daemon that does not keep the sidebar keeps its first name. Messages of up to five words name neither, as before.

The naming suite covers the named, renamed and later-thread cases; the sidebar store has one case for a folder a person named, and the agent manager one for threads without a message. The naming inventory entry and the public metadata guide are updated. README overview and onboarding are unchanged.
