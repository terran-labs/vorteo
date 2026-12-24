### Improvements

- In Strata, each job in the Build queue and each question in All open questions carries its project's badge: the logo, or the letter on the project's colour. The queue names the project on hover, and its bars are neutral there, so colour means the project and nothing else.

## Maintenance review

App only. `projects/thread-project-badge.tsx` is one part for both lists, drawn with the existing `ProjectIconView` and `resolveWorkspaceProjectBadge`. It is mounted only for rows of an open list and changes only when the thread's Space does. Themes that keep project icons grey draw no badge and keep a colour for each thread in the queue, so they look as before. The Build queue card and Project colours entries of the inventory say so. README unaffected.
