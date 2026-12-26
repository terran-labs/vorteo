### Fixes

- Closing a project's settings returns to where you opened them, as a folder's settings already do.
- New thread's full-screen editor no longer shows the "Starts in" line above it.

### Internal

- The browser tests follow the removed project list and project picker: project settings open from the sidebar, and New thread's directory decides the project.

## Maintenance review

Scope: the return address of project settings, one line hidden while the editor fills the screen, and the browser tests that used the removed screens. Tests that covered only the removed picker or list are deleted. The customizations inventory entry "Folders stand in for projects (interface)" already describes the removal.
