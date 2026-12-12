/**
 * Related-workspace suggestions: the existing workspace a new chat belongs to, offered before a
 * new one is created. Requires the host's `workspaceMatchSuggestions` feature; without it the
 * card renders nothing.
 */
export { RelatedWorkspacesCard, type RelatedWorkspaceTarget } from "./related-workspaces-card";
export { RELATED_WORKSPACE_MIN_DRAFT_LENGTH, shouldAskBeforeCreating } from "./matches";
