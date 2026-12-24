# Previews gallery and review toolbar

Agents publish what they build to a Previews gallery. You rate it, pick between options and comment on it, and the feedback goes back to the agent that made it. This guide covers how it works, what protects your feedback from forgery, and how to run it. For starting a private preview link, see [private workspace previews](../docker/tailscale/AGENT-INSTRUCTIONS.md).

## Publish from an agent

Every agent has two tools when the daemon advertises `features.previews`:

- `publish_preview` takes a `title`, a `kind` (`web`, `deck`, `image`, `pdf` or `url`), a `lineage` key and a `path` or `url`. Publishing again with the same lineage adds a version to the same gallery entry. `variantSet` groups several options so you can pick a winner with a reason.
- `get_preview_feedback` returns ratings, approvals, variant picks and comments, filtered by lineage or version.

Publish built output, not a project directory. A directory is copied up to 300 MB or 10,000 files by a separate short-lived process that walks the tree one directory at a time and never follows a link, so a tree that changes during the copy cannot redirect it elsewhere on disk. Symlinks, hard-linked files, `node_modules` and `.git` are left out, along with the most common credential files (`.env*`, `.npmrc`, `.netrc`, `.ssh`, key and certificate files). That list is a convenience, not a secret scanner: anyone with a snapshot's link can read it, so publish only output meant to be seen.

## Open an artifact from the conversation

On a direct connection, neighboring image publications share a gallery beside the text that explains them. A message, another tool or a new turn starts a new group. When the same image is revised within a group, the gallery shows its newest revision. Earlier versions stay in Artifacts.

Select an image to zoom in place. Swipe at fit size or use the arrows to change images. When zoomed in, drag to pan. **Download** saves the selected file, and **Open in browser** opens it separately. On native devices, use the system share sheet to save or share the image. To see version history and feedback, open the image from Artifacts and choose **Versions and feedback**.

Publishing returns a link such as `vorteo-artifact:<version id>` and a ready-made Markdown link for the reply. Clicking one checks the exact version against the current workspace gallery. Removed versions and versions outside this workspace stay unavailable, even if the tile is still visible.

On a direct web or desktop connection, clicking a saved web page or slide deck opens it in the full window. The page handles its own scrolling and touch gestures. The floating strip has **Open in browser**, **More** and **Close**. Under **More**, choose a corner to move the strip away from page controls. You can also compare versions, rate the page, read comments or remove a version. Opening and closing this panel keeps the current page in place.

Links to a running private service always open in your browser, from the conversation and from Live previews. A managed preview is a whole application with its own sign-in, storage and full-screen layout, and the in-app viewer's sandbox restricts all three. Only saved pages, slide decks and images open inside Vorteo.

`vorteo-artifact:` links also open from an Open question, a checklist task's details and a journal entry. These surfaces load the thread's gallery only when a link is first opened.

Opening the browser viewer needs a direct connection to the daemon. Over a relay the tile says so, and Enlarge and links show what that connection can: the title, kind and versions. An app without this support treats the link as one it cannot open and ignores the click.

## Previews belong to a workspace

A preview is visible only in the workspace it was published in. The Previews card opens on **This thread**, the previews this thread published; **This workspace** shows every thread's previews in the same workspace. The daemon applies this, not only the card: it sends a card nothing from another workspace, the owner's actions from one workspace cannot reach another's preview, and `get_preview_feedback` returns only the calling agent's workspace. A thread with no workspace sees only its own previews. The same lineage key in two workspaces is two separate entries with their own version numbers. After a daemon restart, saved thread records supply the workspace before the thread has loaded.

An open card updates when any thread in its workspace publishes, rates, or removes a preview. The daemon sends a `previews.changed` notice; an app that uses owned subscriptions receives it after subscribing to that session event while a gallery or live preview list is mounted, only on daemons advertising `previewsChangedEvents`. Older daemons broadcast the notice to clients without owned subscriptions.

## New versions wait for review

A tile in the Artifacts card shows a green Ready to review dot when its newest version is waiting for review. Opening the artifact clears the dot in every thread of the workspace. If the viewer receives a new version while open, it also counts as reviewed. Each device remembers its own review state. Opening an artifact from a loaded gallery also records the review while offline. The first gallery this device loads for a workspace sets the baseline. Its existing versions stay unmarked.

## Versions are frozen

Each published version is copied into `$PASEO_HOME/previews/versions/<id>/` and never changes, so a rating always refers to what you saw. A `url` version is the exception: it points at a live page, such as a running preview, and is labeled live.

Retention keeps the newest version of every artifact and the eight most recent untouched versions. A version you rated, approved or commented on is never pruned, and neither is an option in a set you have not picked from, or the winner of a set.

## Review in the browser

The gallery card opens a version in your normal browser through a pairing link. The link carries a single-use ticket that expires after two minutes. The pairing page exchanges it for a review key and stores the key in that browser for the daemon's address.

- A frozen version opens in the viewer at `/api/previews/view/<id>` on the daemon. The snapshot runs in a sandboxed frame beside the comment panel.
- A live preview shows a floating comment frame when the preview service runs behind the injecting proxy described below. Pressing Send there opens a confirmation tab on the daemon's address that shows exactly what will be sent; the comment goes out only when you confirm in that tab. The comment is tied to the version you were looking at. If the agent publishes that address again before you confirm, the send is refused and you are asked to reload.

In both, you pick an element, select a region or comment on the whole page. Each comment records the page address, the version, the element selector and text, the viewport size and the scroll position. It arrives in the authoring thread headed "Preview feedback from the owner" through the same durable queue as Open question answers: once, now or when the agent's turn ends.

## What stops a page from forging your feedback

Previewed pages are agent-authored and untrusted. These rules hold the boundary:

- **Comment entry lives on the daemon's origin.** The comment box, stars and Send button are in a document the daemon serves. The page only reports what was picked.
- **The review key is in origin-scoped storage, not a cookie.** Browser storage is isolated per port. Cookies ignore ports, so a cookie would be sent to every preview backend on the same hostname.
- **Snapshots get an opaque origin.** Snapshot responses carry `Content-Security-Policy: sandbox`, so their scripts cannot read the daemon origin's storage or call it as the same origin. PDFs are served without the sandbox because browsers refuse to render a sandboxed PDF.
- **Posts must come from the daemon's own origin.** The annotation and pairing routes check the `Origin` header before the key.
- **Location data is fenced.** The message to the agent marks the selector and element text as untrusted data reported by the page.

- **An embedded frame never sends.** A live page can cover, move or hide the comment frame it embeds, so a click or keystroke there proves nothing. The frame hands a draft to a confirmation page that cannot be framed, and only that page posts. The viewer for frozen versions is itself unframeable, so it sends directly.
- **Thumbnails load only their own snapshot.** The renderer runs in a separate sandboxed Chromium process whose every request is checked against that one version's snapshot route. A live link is never rendered, because it is an address the agent chose.

## Run a live preview behind the injecting proxy

`docker/tailscale/preview-review-proxy.mjs` wraps a service command. It listens on `$PASEO_PORT`, starts your app on another loopback port and adds one script tag to HTML documents. WebSocket upgrades, including live reload, pass through byte for byte.

```json
{
  "scripts": {
    "preview": {
      "type": "service",
      "command": "node /path/to/vorteo/docker/tailscale/preview-review-proxy.mjs --review-origin https://HOST:DAEMON_PORT -- npm run dev -- --host 127.0.0.1 --port $PASEO_PORT --strictPort"
    }
  }
}
```

Without a review origin the proxy passes everything through unchanged. It rewrites `Content-Security-Policy` response headers to allow the review origin for scripts and frames; a policy set in a `<meta>` tag is not rewritten. The preview broker needs no change, because the proxy is the managed terminal's single loopback listener.

Publish the running preview with `kind: "url"` so comments on it route to your thread.

## Know what a live preview is really running

A reachable preview, or an open live-reload socket, does not prove which code a tab is showing. Add `--continuity` to the proxy and it keeps evidence for that workspace and service, never keyed by port:

```sh
node /path/to/vorteo/docker/tailscale/preview-review-proxy.mjs --continuity \
  --evidence-path /__preview/evidence \
  --integrate "node scripts/integrate-preview.mjs" \
  --backend-update "node scripts/restart-rooms.mjs" \
  -- npm run dev -- --host 127.0.0.1 --port $PASEO_PORT --strictPort
```

Open `/__vorteo_preview/` on the preview's own address for the status page, or read `/__vorteo_preview/status` as JSON. Four revisions are shown separately, and anything not proven reads as unknown:

- **Source** is the checkout the command actually runs in: its directory, commit and a fingerprint of uncommitted files. `--intended-source DIR` names the checkout the service was supposed to run from, and a mismatch is flagged.
- **Served client** and **backend** come from the app, through the evidence path.
- **Tab** is what each open tab says it applied. A tab that stops answering is listed as disconnected and no longer counts.

Freshness is `current` only when every connected tab applied the served client revision.

Anyone who can open the preview, and any script running in it, can read the status. They see the checkout's folder name, commit and count of uncommitted files, and whether a hook failed. The full checkout path and the hook's error output are shown only to the agent commands below, because build and merge tools can print tokens there.

### What Vorteo does

- Files the record under the workspace and service, with the owning thread, and keeps it across service restarts and a change of owner.
- Runs your integration hook on request and records what was integrated, what is pending, what was excluded and what conflicted. A failed run changes nothing else.
- Serves the last copy of a page that loaded when the app answers a document request with a server error or stops listening. The copy goes out with the headers the page first had, including its content security policy. A page is kept only when it was not made for one visitor: the request carried no cookie or authorization, and the response set no cookie and was not marked private, `no-store` or varying by cookie.
- Applies a backend update only when the app reports no occupants. Otherwise the update waits and is retried. Unknown occupancy counts as occupied.

### What your project provides

- **Evidence**: a JSON object at the evidence path, `{ "client": "...", "backend": "...", "occupied": 0 }`. Each field is optional.
- **Applied revision in the page**: set `window.__VORTEO_PREVIEW_APPLIED__` whenever the page applies an update, or serve `<meta name="vorteo-preview-revision" content="...">`.
- **Integration hook**: a command that brings runnable sibling work into the served checkout and prints a JSON object on its last line, `{ "integrated": [], "pending": [], "excluded": [], "conflicts": [] }`. A non-zero exit is a failure. A hook that runs longer than ten minutes is stopped along with everything it started.
- **Backend update hook**: a command that reloads or migrates the backend. Keeping room state across that reload is the project's job; Vorteo only decides when it may run.

### Commands for agents

```sh
node docker/tailscale/preview-continuity.mjs status --workspace WORKSPACE_ID
node docker/tailscale/preview-continuity.mjs integrate --workspace WORKSPACE_ID
node docker/tailscale/preview-continuity.mjs backend-update --workspace WORKSPACE_ID [--force]
node docker/tailscale/preview-continuity.mjs owner --workspace WORKSPACE_ID --agent AGENT_ID --title "Thread title"
```

`status` still answers from the saved record when the service is down, so a thread taking over sees the owner and the pending work. Pages inside the preview can acknowledge a revision but cannot run a hook, and another site cannot acknowledge for them. The commands check that the proxy is still running before they send its control token.

### Gaps

- The Live previews card does not show this evidence yet; use the status page.
- Integration runs when asked. Nothing watches sibling checkouts and runs it for you.
- Only document requests fall back to the last working page. A module that fails to compile still fails.
- Signed-in pages are never kept, so an app that sets a cookie on every page has no last working page.
- A page whose policy allows scripts by nonce gets the tab script through that nonce. A policy that allows scripts only by hash blocks it, and its tabs read as unknown.
- Kept pages are held in memory, up to 32 documents of 2 MB each, and are lost when the proxy restarts.

## Limits

- Thumbnails need the optional `playwright-core` package and a Chromium build that can run sandboxed (`npm run browser:setup`). Without them the gallery shows a placeholder. Chromium usually cannot run sandboxed inside a container, so an installation's Dev environment normally shows placeholders; the sandbox is not turned off to work around that, because the renderer loads agent-authored pages. Live links and PDFs always show a placeholder, and a snapshot that loads assets by absolute path renders without them.
- A PDF has no element or region picker; comment on the whole document.
- Each daemon keeps its own previews. Host and Dev agents publish to their own daemon.
- A relay connection has no HTTP route to the daemon, so thumbnails, zoom and Open in browser need a direct connection.
- Guest access outside the tailnet is not supported.
