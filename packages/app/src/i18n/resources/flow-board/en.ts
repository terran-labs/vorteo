/**
 * The words on a flow's Work and Statistics sections, one file per language. The other eight are
 * machine-written translations, not yet reviewed by native speakers.
 */
export const flowBoard = {
  title: "Board",
  work: "Work",
  openFlow: "Open flow",
  tasksFrom: "Tasks from",
  columns: {
    needsInput: "Needs input",
    waiting: "Waiting",
    elsewhere: "Not in this flow",
    finished: "Finished",
  },
  fixedOrder:
    "Factory still runs these in its own fixed order. This flow is a drawing of that order; changing it does not change Factory yet.",
  sampleNotice: "Sample data. These issues and threads are made up, so nothing here opens.",
  noTasks: "No tasks yet. Runs of this flow appear here after the next install.",
  noReason: "No reason was given. Open the issue to find out.",
  reviewReason: "Waiting for your review.",
  factoryOff: "Factory is off for this project.",
  notRead: "Factory's issues could not be read.",
  notKnown: "Not known until the queue is read",
  notFound: "This flow is not saved on this device.",
  statistics: {
    title: "Statistics",
    notYet: "Statistics for this flow arrive with the next install.",
    finished: "Finished, 7 days",
    finishedDetail: "Counted when they ship in a beta",
    waiting: "Waiting",
    waitingDetail: "Needs input: {{number}}",
    inProgress: "In progress",
    inProgressDetail: "At a step of this flow",
    perIssue: "Time per issue",
    notRecorded: "Factory does not record this yet",
    repairing: "Being repaired",
    repairingDetail: "How often is not recorded yet",
    perDay: "Finished per day",
    perDayLabel: "Issues finished in {{days}} days: {{total}}",
  },
};
export type FlowBoardStrings = typeof flowBoard;
