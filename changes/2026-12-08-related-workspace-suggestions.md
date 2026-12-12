### Features

- Suggest an existing workspace when a new chat covers work you already started. As the draft takes shape, the new workspace screen offers the workspaces already on that subject, with the project, branch, last activity and a line naming the overlap; continuing opens a chat there with the draft, attachments, model and goal intact. Sending with a strong match asks once, Continue there or Create a new workspace instead, and never waits on the model. The daemon ranks its own workspaces and chat titles locally, then asks the model chosen for title and summary generation which of them is the same work; a workspace in another project needs high confidence, and archived, background, system, factory and pull-request workspaces are never offered. Settings > New workspace > Suggest an existing workspace turns it off, which stops the request entirely.

## Maintenance review

This adds the related-workspace suggestion to the Projects, devices and interface inventory as source awaiting publication, with its capability gate, exclusions, word-matching fallback and off switch. It adds a README Power Tools entry for the new behavior. No existing inventory claim changed: the suggestion reuses the existing metadata generation model and adds no second model configuration. Rendered acceptance on a real installation remains open, since this installation cannot install local source.
