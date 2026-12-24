const titles: Record<string, string> = {
  workspaces: "Active threads",
  projects: "Active projects",
  projectRegistrations: "Active project registrations",
  tokens: "Latest reported token counts",
  // Each thread's last reported cost, summed: a lifetime total, not a per-range figure.
  apiUsd: "Modeled API-equivalent cost, all recorded threads",
  intervalTokens: "Observed tokens since last hourly sample",
  intervalApiUsd: "Modeled API-equivalent cost since last hourly sample",
  reporting: "Threads reporting token usage",
  threads: "Recorded threads",
  subscribers: "Newsletter subscribers",
  newsletterEligible: "Eligible newsletter subscribers",
  synPlayers: "Mira active players today",
  synSessions: "Mira sessions today",
  synMinutes: "Mira active minutes today",
  synCrashes: "Mira crashes today",
  synReturning: "Returning Mira players today",
  synD7: "Day-seven return rate (%) · today so far",
  synCohort: "Players first seen seven days ago",
  synPlayMinutes: "Mira play minutes today",
  synRejoins: "Mira rejoins today",
  synRoomFull: "Mira full-room events today",
  synPeak: "Mira peak concurrent players today",
};
const campaignTitles: Record<string, string> = {
  newsletterCampaignSent: "Newsletter sent",
  newsletterCampaignDelivered: "Newsletter delivered",
  newsletterCampaignUniqueClicks: "Unique campaign clicks",
  newsletterCampaignClickers: "Total campaign clicks",
  newsletterCampaignComplaints: "Newsletter complaints",
  newsletterCampaignUnsubscribes: "Newsletter unsubscribes",
  newsletterCampaignHardBounces: "Newsletter hard bounces",
  newsletterCampaignSoftBounces: "Newsletter soft bounces",
  newsletterCampaignUniqueOpens: "Newsletter unique opens",
};
const repositoryLabels: Record<string, string> = {
  releases: "GitHub release records",
  closed: "Factory closures today",
  arrivals: "Factory arrivals today",
  oldest: "Oldest open Factory ticket (days)",
  open: "Open Factory tickets",
  qualifiedMerges: "Factory merges today (UTC)",
  firstAdmissions: "First Factory label admissions today (UTC)",
  oldestOpenDays: "Oldest open Factory issue (days since creation)",
  issueClosures: "Issues closed after a Factory merge today (UTC)",
};

export function metricTitle(key: string, at?: string) {
  if (titles[key]) return titles[key];
  const separator = key.indexOf(":");
  if (separator === -1) return key;
  const kind = key.slice(0, separator);
  const subject = key.slice(separator + 1);
  if (!subject) return key;
  if (kind === "newsletterSource") return "Eligible subscribers from " + subject;
  const utcDay = at ? at.slice(0, 10) + " UTC" : "UTC day";
  if (kind === "miraCampaignJoins") return "Mira joined sessions · " + subject + " · " + utcDay;
  if (kind === "miraCampaignPlayers")
    return "Distinct tagged player IDs · " + subject + " · " + utcDay;
  if (campaignTitles[kind]) return campaignTitles[kind] + " · Campaign " + subject;
  if (kind.startsWith("factory-")) {
    const stage = kind.slice("factory-".length).replaceAll("-", " ");
    return "Factory items in " + stage + " · " + subject;
  }
  return repositoryLabels[kind] ? repositoryLabels[kind] + " · " + subject : key;
}

export function metricValue(key: string, value: number) {
  return key === "apiUsd" || key === "intervalApiUsd"
    ? value.toLocaleString(undefined, { style: "currency", currency: "USD" })
    : value.toLocaleString(undefined, { maximumFractionDigits: 1 });
}

const UTC_DAY_KINDS = new Set([
  "closed",
  "arrivals",
  "qualifiedMerges",
  "firstAdmissions",
  "issueClosures",
]);

/**
 * Counters that reset at midnight UTC and are titled "today". A value from an earlier UTC day
 * must not be shown as today's.
 */
export function isUtcDayMetric(key: string) {
  return key.startsWith("syn") || UTC_DAY_KINDS.has(key.slice(0, key.indexOf(":")));
}
