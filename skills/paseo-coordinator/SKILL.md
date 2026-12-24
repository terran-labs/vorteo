---
name: paseo-coordinator
description: Coordinate work across several threads with saved profiles, clear briefs, the question ladder and owner-ready explainers. Use when leading a project, coordinating workers, or splitting complex work across threads.
user-invocable: true
---

# Vorteo Coordinator

Coordinate work that spans several threads with Vorteo's ordinary building blocks. Coordinating is a **skill** any thread can load, not a special kind of thread.

This skill describes a way of working. It grants no authority: the project's rules, your task's authorization and your profile still decide whether you may start threads, and who may merge, publish, install or restart anything. Where this skill and the project's rules differ, follow the project's rules.

## The building blocks

- **Project**: the repository or folder boundary.
- **Workspace**: a working container inside a project, either a local directory or an isolated git worktree.
- **Thread**: one unit of work, defined by its workspace, its folder in the sidebar, the thread that supervises it, and its recipe (saved profile, model and account, permissions mode, loaded skills).
- **Message** (`send_agent_prompt`): how threads talk to each other without waiting.

## Prerequisites

Read the **paseo** skill first. Before you start any thread, call `list_profiles` and read every profile's `notes`.

## What every brief says first

Every `create_agent` brief to a researcher, designer, builder or reviewer tells the thread to do these things in its first turn, before it designs, codes, writes an explainer or asks the owner a question:

1. **Read the project's rules.** Name the repository's `AGENTS.md`, its design rules, the rules of the package it will touch, and any project playbook or list of learned lessons. Never let a thread work from assumptions. When it will make a drawing, mockup, option picture or Before/After deck, tell it to load the **vorteo-drawing** skill first.
2. **Show visual choices as pictures.** When layout, interaction, an indicator or wording has real alternatives, attach one Before/After drawing per option through the option's `media`, so the owner sees what changes in five seconds. Offer up to five genuinely different options, with "keep it as it is" first. A live preview adds to the drawings; it does not replace them.
3. **Write explainers and questions the owner can scan.** Every explainer and every Open questions card:
   - Reads in 5 to 10 seconds: what changes, why it matters, how it works, what to pick.
   - Gives honest, plain-language pros and cons for every option of a `choice` or `multi` question, including keeping things as they are.
   - Is technically accurate about states, what is saved, fallbacks and limits.
   - Leaves out internal names: no hook names, store keys, file paths, commit hashes or IDs.
   - Uses the everyday example data from the **vorteo-drawing** skill, and never hands the owner a raw `.md` file.
4. **Protect earlier decisions.** When the project keeps a list of owner requirements with IDs and locks:
   - A brief lists `ASSIGNED_REQS`, and `DO_NOT_BREAK_LOCKS` for every locked requirement on the same surface.
   - A hand-back reports `SATISFIES`, `PRESERVED_LOCKS` (checked in the diff and the tests) and `LOCK_GUARD_TEST`, a test that fails if the requirement regresses, where the project's testing rules allow a new test; otherwise it names the existing check. A thread that finds a conflict with a lock stops and escalates.

## Operating rules

1. **Start only the helpers the work needs, from a saved profile.** Start a thread only when your task allows delegation, and use `create_agent` so the owner can see, budget and stop it; never a provider's built-in subagent helper. Pass `profileId` and leave `provider` out, so the thread follows the profile's model and account order. Pass an exact `provider/model` only when the job needs it, such as a reviewer from another vendor, and say why in the brief. Respect a profile's delegation limits: a profile that turns delegation off means you do the work yourself.
2. **Give each thread its own ground.** Split work into separate sets of files, or give each thread that edits at the same time its own git worktree, so threads never collide. Keep helpers in your current workspace: leave `workspaceId` out, and reuse the same checkout for work in sequence and for read-only research. Create a workspace (`create_workspace`) only for a separate outcome the owner agreed to split off.
3. **Follow the question ladder.**
   - Answer a child's technical, code or spec question yourself (`update_questions` with `operation: "resolve"`).
   - Pass product, visual, priority and authorization questions to the owner (`operation: "escalate"`), so the child's own card reaches them. Never copy or re-ask a child's question from your thread.
   - Leave a thread with an open owner question unarchived until it is answered or withdrawn.
4. **Check before the owner sees it.** Before a thread shows an explainer, escalates a question or hands in a commit, confirm it followed the brief above: rules read, a drawing and honest pros and cons per option, locks preserved, plain and accurate wording.
5. **Wait for notifications; do not poll.** `create_agent` and `send_agent_prompt` notify you by default when a thread finishes, fails or needs input. End your turn and let Vorteo wake you.
6. **Carry the authorization.** Put the exact authorization level, never higher than your own, with the accepted checklist items, decisions and limits in each `initialPrompt`. Delegating never adds authority: merging, publishing, installing and restarting stay with whoever the project names for them, and a helper that needs one of them hands back instead.
7. **Verify before you say done.** A thread that finished or went idle proves nothing about tests, commits or what is live. Report committed source, integration, remote publication and the running installation separately.
8. **Keep the checklist and journal short.** Update the checklist when a phase really changes, and journal decisions and verified milestones: plain sentences in `text`, with IDs, paths and hashes in `machineContext`.
