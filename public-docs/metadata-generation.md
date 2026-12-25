---
title: Metadata generation
description: How Vorteo uses providers to generate branch names, commit messages, and pull request text, and how to configure them.
nav: Metadata generation
order: 42
category: Configuration
---

# Metadata generation

Vorteo asks a language model to write short pieces of text for you so you don't have to. This is separate from the agent you're talking to: it's a small, one-shot call made in the background.

Vorteo generates these kinds of metadata:

- **Thread names** — a 2 to 5 word name for a thread you start, made from your first message. Its tab takes the first of three names; Rename offers all three. A workspace with no name and no other thread, such as a new empty workspace, takes the same name.
- **Workspace titles** — a short, task-shaped label for a workspace created together with its first prompt, shown in the sidebar.
- **Worktree branch names** — a slug for a new worktree-isolated workspace's branch.
- **Commit messages** — a concise message for the changes you're committing.
- **Pull request title and body** — drafted from the diff when you open a PR.

A workspace title and its branch name are produced together from the same prompt, but you configure their wording independently (see below).

## Thread names

Automatic thread naming skips a single line of up to five words and 40 characters. The tab keeps that line. A longer message can also name an untitled workspace that has no other thread. A generated thread name replaces only the provisional title it started with.

Thread and workspace Rename use up to the first 1,500 characters of the message for suggestions. The one-minute deadline includes time spent waiting for a generation slot.

- In **Automatic** mode, suggestions use Haiku on the current Claude account of the thread that received the message. Other threads keep their first-line title.
- In **Manual** mode, suggestions use the configured models in order, regardless of the thread's account.

Each time you open Rename, the host checks which suggestions it can reuse. **Regenerate** asks for alternatives. Reopening Rename or choosing **Retry** after an error can reuse the latest available suggestions. When available, the dialog shows the account and model that wrote them. Choose **Change** to open Auto-name threads.

A workspace created with a prompt has a separate request for its title and worktree branch name. In Automatic mode the candidates below are limited to the first thread's account, with its selected model as a fallback. Without a known first thread, Automatic skips that request. Manual uses the configured list.

Background thread naming uses only providers that can run without tools. Currently that means Claude accounts whose launch commands do not add arguments. In Manual mode, background naming keeps the configured order among those accounts. If none can run without tools, the thread keeps its provisional title. You can still request suggestions from the configured models in Rename. Claude suggestions use a shorter system prompt when the account supports a lean launch.

## How a model is chosen

Vorteo has two modes. **Automatic** is the default and needs no configuration. **Manual** uses only the models you choose.

Automatic thread naming and both Rename dialogs use the Haiku rule above. For other metadata, Vorteo tries the following candidates in order. Workspace creation limits this list to the first thread’s account.

1. **Built-in defaults**, matched against the models of the providers you have enabled:
   1. a `haiku` model
   2. `gpt-5.6-luna` (low reasoning)
   3. `gpt-5.4-mini` (low reasoning)
   4. `minimax-m3`
   5. `nemotron-3-super`
2. **The model currently selected** for that agent or draft, as a last resort.

Each default is a match on the model id or name, so the first enabled provider that ships a matching model wins. Defaults with no match are skipped. Duplicates are removed, then generation tries the list top to bottom. The default order prefers small, fast, cheap models for these short tasks before falling back to whatever you have selected.

In Manual mode, Vorteo tries only your configured models, in your order. It never adds the built-in defaults or the selected model, so your prompts and diffs only go to providers you chose. If every configured model fails, generation fails: workspace titles and branch names are not generated, and commits and pull requests get placeholder text. Pick a model that works for these tasks.

Every failure is written to `$PASEO_HOME/daemon.log` (`~/.paseo/daemon.log` by default) with the provider, the model and the error. Look there when a manual model doesn't produce titles, branch names, commit messages or pull request text.

## Choose a model

Open **Settings → Tools & Skills** and find **Auto-name threads**, or press **Change** under the suggested names in any Rename dialog. Select **Automatic** or **Manual**. In Manual mode, pick the model Vorteo uses. Choosing a model replaces the first entry in `agents.metadataGeneration.providers` and preserves the rest of the list. Switching back to Automatic clears the list.

## Configure a custom fallback order

To use more than one model in Manual mode, list them in `agents.metadataGeneration.providers` in `~/.paseo/config.json`. Vorteo tries your entries in order and nothing else. An empty list means Automatic.

```json
{
  "agents": {
    "metadataGeneration": {
      "providers": [
        { "provider": "claude", "model": "claude-haiku-4-5-20251001", "thinkingOptionId": "low" },
        { "provider": "opencode" }
      ]
    }
  }
}
```

Each entry accepts:

- `provider` (required) — the provider id. Built-in ids are `claude`, `codex`, `copilot`, `opencode`, and `pi`; custom providers use the id you gave them.
- `model` (optional) — a specific model id. Omit it to use that provider's default model.
- `thinkingOptionId` (optional) — a reasoning/thinking level for models that support one. Falls back to the model's default if the value isn't valid for that model.

The Settings screen replaces only the first entry and preserves the rest of a custom list. Restart the daemon after editing the file directly.

## Per-project instructions

You can steer the wording of each kind of metadata per repository with a `vorteo.json` file at your repo root. Vorteo reads it from the committed version of the base branch, the same way it reads worktree config.

```json
{
  "metadataGeneration": {
    "title": { "instructions": "Keep titles to a few words, no leading verb." },
    "branchName": { "instructions": "Use the format <type>/<scope>-<short-desc>." },
    "commitMessage": { "instructions": "Follow Conventional Commits." },
    "pullRequest": { "instructions": "Include a Testing section in the body." }
  }
}
```

Each key is optional; only the ones you set are affected. Your instructions **replace** the default style for that metadata type — they are not appended to it — so your wording never competes with Vorteo's defaults. The functional requirements (what to produce and the output format) always apply and cannot be overridden.
