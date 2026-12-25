/** The query parameter that names whose tasks a flow page shows. */
export const BOARD_PROJECT_PARAM = "project";

/** The value of that parameter for the Sample Factory. No project id has this form. */
export const SAMPLE_PROJECT = "sample";

/** The tasks of one flow. `project` picks a Factory project, or `SAMPLE_PROJECT`. */
export function flowBoardRoute(serverId: string, flowId: string, project?: string) {
  return {
    pathname: "/h/[serverId]/flows/[flowId]/board" as const,
    params: { serverId, flowId, ...(project ? { [BOARD_PROJECT_PARAM]: project } : {}) },
  };
}
