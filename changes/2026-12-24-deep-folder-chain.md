### Fixes

- The folder sidebar draws a very deep chain of folders without a long pause. The time to work out where each folder is now grows with the number of folders, not with its square.

## Maintenance review

App only; no behaviour, protocol, daemon or storage change. `drawnFolderParents` (`folders-view/model/tree-wire.ts`) looked for loops by walking from every folder to the top, so a chain cost the square of its depth. A walk now stops at a folder an earlier one passed, and a loop is still cut at whichever of its folders comes first. The old and new functions gave the same map, in the same order, for 200,000 random trees with loops, missing parents and archived folders. At a depth of 6000 the function took 1.5 s of processor time before and 0.01 s after. The existing M10 case in `rows.test.ts` covers it, with its time limit unchanged. README and the customizations inventory are unchanged.
