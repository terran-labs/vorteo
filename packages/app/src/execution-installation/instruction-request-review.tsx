import { useCallback, useMemo, useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { InstructionRequestQuery } from "@getpaseo/protocol/instruction-requests";
import { SettingsExpansion } from "@/components/settings/settings-expansion";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { settingsStyles } from "@/styles/settings";
import {
  foldInstructionLines,
  reviewInstructionRequest,
  type InstructionEffect,
  type InstructionRequestReview,
  type InstructionReviewLine,
} from "./instruction-diff";

export type InstructionRequest = InstructionRequestQuery["requests"][number];

type Effect = InstructionEffect;
type Counts = Pick<InstructionRequestReview, "added" | "removed" | "kept">;

const HEADLINE: Record<Effect, string> = {
  add: "wants to add instructions for all agents",
  change: "wants to change the instructions for all agents",
  remove: "wants to remove the instructions for all agents",
  none: "sent a request that changes nothing",
  stale: "asked to change the instructions for all agents",
};

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function changeSummary(effect: Effect, counts: Counts): string {
  if (effect === "stale")
    return counts.added
      ? "It was written for instructions that have since changed. This is the text it proposed."
      : "It was written for instructions that have since changed. It asked to remove them all.";
  if (effect === "none")
    return counts.kept
      ? "This text matches the instructions in effect now."
      : "No shared instructions are in effect, and this request proposes none.";
  if (effect === "add")
    return "No shared instructions are in effect today. Applying this adds the text below.";
  if (effect === "remove")
    return `Applying this removes all ${plural(counts.removed, "line")} below. No shared instructions would remain.`;
  const parts = [
    counts.added ? `adds ${plural(counts.added, "line")}` : null,
    counts.removed ? `removes ${plural(counts.removed, "line")}` : null,
  ].filter(Boolean);
  const kept = counts.kept === 1 ? "1 line stays" : `${counts.kept} lines stay`;
  return `Applying this ${parts.join(" and ")}. ${kept} the same.`;
}

const DOCUMENT: Record<Effect, { title: string; badge: string; quiet: boolean }> = {
  add: { title: "Proposed instructions", badge: "Not in effect", quiet: false },
  change: { title: "Instructions after this change", badge: "Not in effect", quiet: false },
  remove: { title: "Current instructions", badge: "In effect now", quiet: true },
  none: { title: "Current instructions", badge: "In effect now", quiet: true },
  stale: { title: "Proposed instructions", badge: "Cannot be applied", quiet: true },
};

/** What Apply saves in the System prompt setting. Removed lines are named only when shown. */
function outcome(effect: Effect, counts: Counts): string {
  if (effect === "none") return "Nothing changes for any agent.";
  if (effect === "remove") return "The System prompt setting is cleared.";
  return counts.removed
    ? "The System prompt setting saves the proposed instructions without the removed lines."
    : "The proposed instructions become the System prompt setting.";
}

function sentAt(createdAt: string): string | null {
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/**
 * One agent-proposed change to the shared agent instructions, laid out in the order the owner
 * decides: what is asked, who asks, why, what changes, and what applying does. Vorteo's own
 * statements are plain text; everything the agent wrote sits behind a rule or in the document
 * block, so the agent's words never read as the app's.
 */
export function InstructionRequestReview({
  request,
  current,
  stale,
  divided = false,
  children,
}: {
  request: InstructionRequest;
  current: string;
  /** Written against older instructions: the coordinator would refuse to apply it. */
  stale: boolean;
  /** Follows another request in the same card. */
  divided?: boolean;
  /** The request's actions, which belong to the panel that can decide it. */
  children: ReactNode;
}) {
  const review = useMemo(
    () => reviewInstructionRequest(request, current, stale),
    [request, current, stale],
  );
  const { effect, lines } = review;
  // The source comes from the submitting credential, never from agent-written text.
  const fromDev = review.untrusted;
  const sent = sentAt(request.createdAt);
  return (
    <View testID={`instruction-${request.id}`} style={[styles.review, divided && styles.divided]}>
      <View style={styles.lead}>
        <View style={styles.headline}>
          <Text
            style={[settingsStyles.rowTitle, styles.headlineText]}
            accessibilityRole="header"
            testID={`instruction-${request.id}-headline`}
          >
            {`A ${fromDev ? "Dev" : "Host"} agent ${HEADLINE[effect]}`}
          </Text>
          {stale ? <StatusBadge label="Stale" variant="muted" /> : null}
        </View>
        <Text style={styles.text}>
          This is the System prompt setting under Agent tools: text that every agent is given.
          {stale ? "" : " Nothing changes until you apply this request."}
        </Text>
      </View>
      {stale ? (
        <Alert
          size="sm"
          variant="warning"
          testID={`instruction-${request.id}-stale`}
          description="Instructions changed after this request, so it can no longer be applied. Reject it; the agent can send a new one."
        />
      ) : null}
      {fromDev && !stale ? (
        <Alert
          size="sm"
          variant="error"
          title="Sent from Dev, which is not trusted"
          description="Dev agents can be misled by the code and pages they read. Check every line before you apply this."
        />
      ) : null}

      {review.hidden ? (
        <Alert
          size="sm"
          variant="error"
          testID={`instruction-${request.id}-hidden`}
          title="This request contains hidden characters"
          description={`${plural(review.hidden, "character")} that would not show on screen ${review.hidden === 1 ? "is" : "are"} written out below in brackets, such as [U+200B]. Reject the request unless you expect them.`}
        />
      ) : null}

      <Section title="Who is asking">
        <Fact
          label="Sent from"
          testID={`instruction-${request.id}-source`}
          value={fromDev ? "Dev" : "Host"}
          note={fromDev ? "Confirmed by Vorteo. Not trusted." : "Confirmed by Vorteo"}
        />
        <Fact
          label="Calls itself"
          value={review.requester}
          note="Typed by the agent. Vorteo cannot confirm it."
          testID={`instruction-${request.id}-requester`}
        />
        {sent ? <Fact label="Sent" value={sent} /> : null}
      </Section>

      <Section title="Why, in the agent's words">
        <View style={styles.quote}>
          <Text selectable style={styles.quoteText} testID={`instruction-${request.id}-reason`}>
            {review.reason}
          </Text>
        </View>
      </Section>

      <Section title={stale ? "What it asked for" : "What it changes"}>
        <Text style={styles.text}>{changeSummary(effect, review)}</Text>
        {lines.length ? (
          <InstructionDocument
            requestId={request.id}
            effect={effect}
            lines={lines}
            marked={review.marked}
            showWhitespaceKey={review.showWhitespaceKey}
          />
        ) : null}
      </Section>

      {effect === "stale" ? null : (
        <Section title="If you apply it">
          <Bullet>{outcome(effect, review)}</Bullet>
          {effect === "none" ? null : (
            <>
              <Bullet>
                New sessions use the updated setting. The daemon trims surrounding whitespace when
                composing the prompt. Running sessions keep their instructions until a reload or
                daemon restart.
              </Bullet>
              <Bullet>
                Cursor, Copilot, Kimi, Kiro and other ACP sessions always keep the instructions they
                started with.
              </Bullet>
              <Bullet>
                {effect === "remove"
                  ? "You can add instructions again later in Agent tools, under System prompt."
                  : "You can edit or clear it later in Agent tools, under System prompt."}
              </Bullet>
            </>
          )}
        </Section>
      )}
      {children}
    </View>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <View style={styles.section}>
      <Text style={styles.sectionTitle} accessibilityRole="header">
        {title}
      </Text>
      {children}
    </View>
  );
}

function Fact({
  label,
  value,
  note,
  testID,
}: {
  label: string;
  value: string;
  note?: string;
  /** Names the value alone, so a test can tell it from the label and note beside it. */
  testID?: string;
}) {
  return (
    <View style={styles.fact}>
      <Text style={styles.factLabel}>{label}</Text>
      <View style={styles.factBody}>
        <Text selectable style={styles.factValue} testID={testID}>
          {value}
        </Text>
        {note ? <Text style={styles.text}>{note}</Text> : null}
      </View>
    </View>
  );
}

function Bullet({ children }: { children: ReactNode }) {
  return (
    <View style={styles.bullet}>
      <Text style={styles.text}>•</Text>
      <Text style={[styles.text, styles.bulletText]}>{children}</Text>
    </View>
  );
}

/** The instructions as one document, read once, with any changes marked where they fall. */
function InstructionDocument({
  requestId,
  effect,
  lines,
  marked,
  showWhitespaceKey,
}: {
  requestId: string;
  effect: Effect;
  lines: InstructionReviewLine[];
  marked: boolean;
  showWhitespaceKey: boolean;
}) {
  const [showAll, setShowAll] = useState(false);
  const toggle = useCallback(() => setShowAll((value) => !value), []);
  // Only a marked document folds: elsewhere every line is the change, or none is.
  const rows = useMemo(
    () => foldInstructionLines(lines, showAll || !marked),
    [lines, marked, showAll],
  );
  const foldable = useMemo(
    () => marked && (showAll || rows.some((row) => "folded" in row)),
    [marked, rows, showAll],
  );
  return (
    <SettingsExpansion testID={`instruction-${requestId}-proposed`}>
      <View style={styles.document}>
        <View style={styles.documentHeader}>
          <Text style={styles.documentTitle}>{DOCUMENT[effect].title}</Text>
          <StatusBadge
            size="xs"
            label={DOCUMENT[effect].badge}
            variant={DOCUMENT[effect].quiet ? "muted" : "warning"}
          />
        </View>
        {marked ? (
          <View style={styles.legend} testID={`instruction-${requestId}-legend`}>
            <Text style={[styles.legendItem, styles.added]}>+ Added</Text>
            <Text style={[styles.legendItem, styles.removed]}>− Removed</Text>
            <Text style={styles.text}>Unmarked lines stay the same</Text>
          </View>
        ) : null}
        {showWhitespaceKey ? (
          <Text style={styles.text}>
            In multiline reviews, ¶ starts each line. Wrapped text has no new ¶. A dot (·) marks a
            word space. [space] marks other spaces, [blank] an empty line, [tab] a tab and [CR] a
            carriage return.
          </Text>
        ) : null}
        <View testID={`instruction-${requestId}-changes`}>
          {rows.map((row) =>
            "folded" in row ? (
              <View key={row.key} style={[styles.line, styles.lineMarked, styles.folded]}>
                <Text style={styles.mark} />
                <Text style={[styles.text, styles.lineText]}>
                  {`${plural(row.folded, "unchanged line")} not shown`}
                </Text>
              </View>
            ) : (
              <DocumentLine
                key={row.key}
                line={row.line}
                marked={marked}
                multiline={lines.length > 1}
              />
            ),
          )}
        </View>
        {foldable ? (
          <View style={styles.documentFooter}>
            <Button variant="ghost" size="sm" onPress={toggle}>
              {showAll ? "Show changes only" : "Show all lines"}
            </Button>
          </View>
        ) : null}
      </View>
    </SettingsExpansion>
  );
}

const MARK = { added: "+", removed: "−", same: "" } as const;
const SPOKEN = { added: "Added: ", removed: "Removed: ", same: "" } as const;

function DocumentLine({
  line,
  marked,
  multiline,
}: {
  line: InstructionReviewLine;
  marked: boolean;
  multiline: boolean;
}) {
  const changed = marked && line.kind !== "same";
  const tone = changed && (line.kind === "added" ? styles.added : styles.removed);
  return (
    <View
      style={[
        styles.line,
        marked && styles.lineMarked,
        changed && (line.kind === "added" ? styles.lineAdded : styles.lineRemoved),
      ]}
      accessible={changed}
      accessibilityLabel={changed ? `${SPOKEN[line.kind]}${line.text}` : undefined}
    >
      {marked ? <Text style={[styles.mark, tone]}>{MARK[line.kind]}</Text> : null}
      {multiline ? <Text style={styles.text}>¶</Text> : null}
      <Text selectable style={[styles.lineText, tone]}>
        {line.text}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  review: { gap: theme.spacing[4] },
  divided: {
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
    paddingTop: theme.spacing[4],
  },
  lead: { gap: theme.spacing[1] },
  headline: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  headlineText: { flexShrink: 1 },
  text: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  section: { gap: theme.spacing[2] },
  sectionTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  documentTitle: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  fact: { flexDirection: "row", alignItems: "baseline", gap: theme.spacing[3] },
  factLabel: {
    width: theme.spacing[24],
    flexShrink: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  factBody: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "baseline",
    columnGap: theme.spacing[2],
  },
  factValue: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  quote: {
    borderLeftWidth: 2,
    borderLeftColor: theme.colors.border,
    marginLeft: theme.spacing[2],
    paddingLeft: theme.spacing[3],
  },
  quoteText: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  bullet: { flexDirection: "row", gap: theme.spacing[2] },
  bulletText: { flex: 1, minWidth: 0 },
  document: { gap: theme.spacing[2] },
  documentHeader: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  documentFooter: { flexDirection: "row" },
  legend: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: theme.spacing[3],
    rowGap: theme.spacing[1],
  },
  legendItem: { fontSize: theme.fontSize.sm },
  line: { flexDirection: "row", gap: theme.spacing[2] },
  // The tint reaches past the text so marks and text keep the header's rail.
  lineMarked: {
    paddingHorizontal: theme.spacing[1],
    marginHorizontal: -theme.spacing[1],
    borderRadius: theme.borderRadius.sm,
  },
  lineAdded: { backgroundColor: theme.colors.statusSuccessTint },
  lineRemoved: { backgroundColor: theme.colors.statusDangerTint },
  mark: {
    width: theme.spacing[2],
    flexShrink: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  lineText: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
  folded: { paddingVertical: theme.spacing[1] },
  added: { color: theme.colors.diffAddition },
  removed: { color: theme.colors.diffDeletion },
}));
