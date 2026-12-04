### Documentation

- Agent instructions and docs describe delivery through a dedicated build role instead of naming a specific coordinator thread, so they stay correct as Factories assign that role.
- The task delivery guide states each rule once and is about a quarter shorter.

## Maintenance review

AGENTS.md replaces the Builds coordinator section with a Build role section, which defines the role and names the installed installation-maintenance skill as the record of who holds it, and stays within its size budget. docs/task-delivery.md merges overlapping delegation, authority and delivery sections, moves no rules and keeps every linked anchor except the two renamed sections, whose links are updated. Current-rule wording in development, execution installation, release, Factory, live dev and other docs, the release skills and the installation maintenance skill template now say the build role. Factory role names, code identifiers, `VORTEO_BUILDS`, quoted program text and dated maintenance reviews are unchanged. Documentation only; no behavior change. README overview and onboarding are unchanged.
