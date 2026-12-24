### Fixes

- The page no longer keeps the computer busy in the background after you switch between threads. With two or more earlier chats kept open but hidden, it could redo invisible work without a pause.

## Maintenance review

A hidden chat on the web is suspended so that it does not draw. `react-freeze` does that by throwing an object that never answers. In React 19.2.3 and 19.3.1, two suspended trees that each get an update of their own then retry each other forever: after a commit React forgets that the other tree was already found waiting. Waiting through `use` takes React's own path for waiting and comes to rest. `retained-chat-content.web.tsx` now does that itself; `react-freeze` stays in the manifest for now, because removing it changes the lockfile. One browser test counts React's passes after two hidden chats took an update. Native is unaffected: it keeps hidden chats live. No wire, stored or visible change. README and onboarding are unaffected.
