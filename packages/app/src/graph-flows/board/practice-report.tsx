import type {
  GraphPracticeIssue,
  GraphPracticeProject,
  GraphPracticeReport,
} from "@getpaseo/protocol/graph-practice";
import { Check, CircleDashed } from "lucide-react-native";
import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { ExternalLink } from "@/components/ui/external-link";
import { StatusBadge } from "@/components/ui/status-badge";
import { useTimeAgo } from "@/hooks/use-time-ago";
import { Panel } from "@/screens/factory/overview-kit";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { issueUrl, streakDots } from "./practice-model";
import { issueDetails, pathWords, resultWords } from "./practice-words";

/** The Host sends up to 200 issues. */
const SHOWN_AT_FIRST = 5;
const SHOWN_MORE = 20;

const Seen = withUnistyles(Check, (theme: Theme) => ({ color: theme.colors.statusSuccess }));
const NotSeen = withUnistyles(CircleDashed, (theme: Theme) => ({
  color: theme.colors.foregroundExtraMuted,
}));

/** How practicing went for one project: the count, what it has proven, and the issues behind it. */
export function PracticeReport({ project }: { project: GraphPracticeProject }) {
  const { t } = useTranslation();
  const { projectId, repository, graph, report, reportError } = project;
  return (
    <Panel title={repository} testID={`flow-practice-report-${projectId}`}>
      {report ? (
        <>
          <Streak report={report} />
          {report.paths.length ? <Paths paths={report.paths} /> : null}
          <Issues issues={report.issues} repository={repository} version={graph?.version} />
        </>
      ) : (
        <Text style={styles.error} accessibilityRole="alert">
          {t("flowBoard.practice.reportError", { reason: reportError })}
        </Text>
      )}
    </Panel>
  );
}

function Streak({ report }: { report: GraphPracticeReport }) {
  const { t } = useTranslation();
  const { matchedInARow: matched, matchesNeeded: needed } = report;
  const dots = streakDots(report);
  const enough = dots.length > 0 && matched >= needed;
  return (
    <View style={styles.streak}>
      {dots.length ? (
        // The words below say the same.
        <View style={styles.dots} aria-hidden testID="flow-practice-dots">
          {dots.map((filled, index) => (
            // eslint-disable-next-line react/no-array-index-key
            <View key={index} style={[styles.dot, filled && styles.dotFilled]} />
          ))}
        </View>
      ) : null}
      <Text style={styles.count}>
        {enough
          ? t("flowBoard.practice.matchedAll", { needed })
          : t("flowBoard.practice.matched", { matched, needed })}
      </Text>
      <Text style={styles.note}>{t("flowBoard.practice.matchedNote")}</Text>
    </View>
  );
}

function Paths({ paths }: { paths: GraphPracticeReport["paths"] }) {
  const { t } = useTranslation();
  return (
    <View style={styles.part}>
      <Text style={styles.heading}>{t("flowBoard.practice.paths")}</Text>
      <View style={styles.paths}>
        {paths.map(({ path, issues }) => {
          const Icon = issues > 0 ? Seen : NotSeen;
          return (
            <View key={path} style={styles.path}>
              <Icon size={ICON_SIZE.sm} style={styles.icon} />
              <View style={styles.words}>
                <Text style={[styles.name, issues === 0 && styles.nameNotSeen]}>
                  {pathWords(path, t)}
                </Text>
                <Text style={styles.note}>
                  {issues > 0
                    ? t("flowBoard.practice.pathSeen", { number: issues })
                    : t("flowBoard.practice.pathNotSeen")}
                </Text>
              </View>
            </View>
          );
        })}
      </View>
    </View>
  );
}

function Issues({
  issues,
  repository,
  version,
}: {
  issues: readonly GraphPracticeIssue[];
  repository: string;
  /** The version the project practices with. Issues followed on another no longer count. */
  version: number | undefined;
}) {
  const { t } = useTranslation();
  const [shown, setShown] = useState(SHOWN_AT_FIRST);
  const showMore = useCallback(() => setShown((before) => before + SHOWN_MORE), []);
  return (
    <View style={styles.part}>
      <Text style={styles.heading}>{t("flowBoard.practice.issues")}</Text>
      {issues.length === 0 ? (
        <Text style={styles.note}>{t("flowBoard.practice.noIssues")}</Text>
      ) : null}
      {issues.slice(0, shown).map((issue) => (
        <IssueRow
          key={issue.runId}
          issue={issue}
          repository={repository}
          counts={version === undefined || issue.graphVersion === version}
        />
      ))}
      {issues.length > shown ? (
        <Button
          variant="ghost"
          size="sm"
          onPress={showMore}
          style={styles.more}
          testID="flow-practice-older"
        >
          {t("flowBoard.practice.showOlder")}
        </Button>
      ) : null}
    </View>
  );
}

function IssueRow({
  issue,
  repository,
  counts,
}: {
  issue: GraphPracticeIssue;
  repository: string;
  counts: boolean;
}) {
  const { t } = useTranslation();
  const { issue: number, graphVersion: version, beganAt, endedAt } = issue;
  const at = Date.parse(endedAt ?? beganAt);
  const time = useTimeAgo(useMemo(() => (Number.isFinite(at) ? new Date(at) : null), [at]));
  const url = issueUrl(repository, number);
  const { label, variant } = resultWords(issue, t);
  return (
    <View style={styles.issue} testID={`flow-practice-issue-${issue.runId}`}>
      <View style={styles.facts}>
        {url ? (
          <ExternalLink
            href={url}
            label={`#${number}`}
            accessibilityLabel={t("flowBoard.practice.openIssue", { number })}
          />
        ) : (
          <Text style={styles.note}>{`#${number}`}</Text>
        )}
        <StatusBadge size="xs" label={label} variant={counts ? variant : "muted"} />
        <Text style={styles.note}>
          {t(counts ? "graphFlows.version" : "flowBoard.practice.oldVersion", { version })}
        </Text>
        {time ? (
          <Text style={styles.note}>
            {t(endedAt ? "graphRuns.endedAt" : "graphRuns.startedAt", { time })}
          </Text>
        ) : null}
      </View>
      {issueDetails(issue, t).map((line) => (
        <Text key={line} style={styles.detail}>
          {line}
        </Text>
      ))}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  error: { color: theme.colors.statusDanger, fontSize: theme.fontSize.base },
  streak: { gap: theme.spacing[1] },
  dots: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[1.5],
    paddingVertical: theme.spacing[1],
  },
  dot: {
    width: 10,
    height: 10,
    borderWidth: 1,
    borderColor: theme.colors.foregroundExtraMuted,
    borderRadius: theme.borderRadius.full,
  },
  dotFilled: {
    borderColor: theme.colors.statusDotSuccess,
    backgroundColor: theme.colors.statusDotSuccess,
  },
  count: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    fontVariant: ["tabular-nums"],
  },
  note: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  part: { gap: theme.spacing[2] },
  heading: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  paths: {
    flexDirection: "row",
    flexWrap: "wrap",
    columnGap: theme.spacing[4],
    rowGap: theme.spacing[2],
  },
  // One width for all, so the last line keeps the columns of those above it.
  path: { flexDirection: "row", gap: theme.spacing[2], width: 240, maxWidth: "100%" },
  icon: { flexShrink: 0, marginTop: theme.spacing[1] },
  words: { flexShrink: 1 },
  name: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  nameNotSeen: { color: theme.colors.foregroundMuted },
  issue: {
    gap: theme.spacing[1],
    paddingTop: theme.spacing[2],
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
  },
  facts: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: theme.spacing[2],
    rowGap: theme.spacing[1],
  },
  detail: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  more: { alignSelf: "flex-start" },
}));
