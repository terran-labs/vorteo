### Features

- Vorteo now times how long the shell takes to open on every linked node and on the Host. When a start-up file makes it slow, Settings and System needs attention show the time and name the line to look at. Agents open a shell for every command, so one slow line there slows all their work.
- While a shell is slow, each node opens it again every five minutes, and so does the Host when something reads its status, so the warning goes away soon after you fix the file. A quick shell is timed again every six hours.
- Installing a node ends with the same check, so a slow shell on a new computer is found on the first day.

## Maintenance review

Refs #1202. New `shellstart.go` in the node software and `shell-start.ts` in the server hold the same check: the quickest of three `<shell> -l -c "exit 0"` starts against the same shell without start-up files, a warning from 500 ms added, a 15 second limit per start, and a list of known slow loaders. Reported by file, line number and tool, never by content. The daemon's worker starts the Host check after it is ready, in the background; telemetry only reads the latest result. A daemon that is busy when the shell exits does not count its own delay. Optional `shellStart` on the node summary and Host telemetry; older apps and daemons ignore it. The Nodes page now reads `listNodesSnapshot` so it can show the Host's time. The node part ships with the next `node-*` release. Updated `docs/nodes.md` and the Workers inventory entry. README overview and onboarding are unchanged.

Merged with main after beta 26.12.2402; only inventory review lines clashed, and both sides are kept.

Merged with the beta after 26.12.2404; the Nodes page keeps the new update line and this warning, and both sides of the inventory are kept. The Host check now also reads `~/.config/fish/conf.d/*.fish`, as the node check does.

After an independent review: the Host's check no longer passes the daemon's own secrets or runtime settings to start-up files, both checks skip start-up files that are not regular files, and a daemon that was busy past the limit no longer reports a shell that opened in time as one that did not. A pause of the daemon's own is now left out of the measured time in every case tried; before, most pauses were counted as the shell's.
