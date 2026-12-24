import { memo, useCallback, type ReactNode } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  ArrowRight,
  Brain,
  Calendar,
  ChevronRight,
  Clock,
  Coins,
  Timer,
} from "lucide-react-native";
import { FadeText } from "@/components/ui/fade-text";
import { PressHighlight } from "@/components/ui/press-highlight";
import { groupHoverStyle, hoverGroup, hoverStyle } from "@/styles/hover";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import type { Theme } from "@/styles/theme";
import type {
  AccountMultiLimit,
  ModelCapReading,
  MultiLimitTone,
  ProfileRouteNext,
  ProfileRouteSummary,
  WindowReading,
} from "./multi-limit";

const ThemedTimer = withUnistyles(Timer);
const ThemedCalendar = withUnistyles(Calendar);
const ThemedBrain = withUnistyles(Brain);
const ThemedCoins = withUnistyles(Coins);
const ThemedClock = withUnistyles(Clock);
const ThemedArrowRight = withUnistyles(ArrowRight);
const ThemedChevronRight = withUnistyles(ChevronRight);

function iconColorFor(tone: MultiLimitTone) {
  return function iconColor(theme: Theme) {
    if (tone === "danger") return { color: theme.colors.destructive };
    if (tone === "warning") return { color: theme.colors.statusWarning };
    return { color: theme.colors.foregroundMuted };
  };
}

const ICON_DEFAULT = iconColorFor("default");
const ICON_WARNING = iconColorFor("warning");
const ICON_DANGER = iconColorFor("danger");
const ICON_MUTED = iconColorFor("muted");

function iconUniProps(tone: MultiLimitTone) {
  if (tone === "danger") return ICON_DANGER;
  if (tone === "warning") return ICON_WARNING;
  if (tone === "muted") return ICON_MUTED;
  return ICON_DEFAULT;
}

function textToneStyle(tone: MultiLimitTone) {
  if (tone === "danger") return styles.danger;
  if (tone === "warning") return styles.warning;
  if (tone === "muted") return styles.muted;
  return styles.defaultText;
}

function WindowToken({
  kind,
  reading,
  testID,
}: {
  kind: "burst" | "weekly";
  reading: WindowReading;
  testID?: string;
}) {
  const Icon = kind === "burst" ? ThemedTimer : ThemedCalendar;
  return (
    <View style={styles.token} testID={testID}>
      <Icon size={11} strokeWidth={2} uniProps={iconUniProps(reading.tone)} />
      <Text style={[styles.valueText, textToneStyle(reading.tone)]}>{reading.pctText}</Text>
    </View>
  );
}

function ModelCapToken({ cap, testID }: { cap: ModelCapReading; testID?: string }) {
  return (
    <View style={[styles.token, styles.modelToken]} testID={testID}>
      <View testID={testID ? `${testID}-icon-brain` : undefined}>
        <ThemedBrain size={10} strokeWidth={2} uniProps={iconUniProps(cap.tone)} />
      </View>
      <FadeText style={[styles.modelText, textToneStyle(cap.tone)]}>{cap.valueText}</FadeText>
    </View>
  );
}

function CreditsToken({
  text,
  tone,
  testID,
}: {
  text: string;
  tone: MultiLimitTone;
  testID?: string;
}) {
  return (
    <View style={styles.token} testID={testID}>
      <ThemedCoins size={11} strokeWidth={2} uniProps={iconUniProps(tone)} />
      <Text style={[styles.valueText, textToneStyle(tone)]}>{text}</Text>
    </View>
  );
}

function OutToken({
  reading,
  showReturn,
  testID,
}: {
  reading: AccountMultiLimit;
  showReturn: boolean;
  testID?: string;
}) {
  return (
    <View style={styles.token} testID={testID}>
      <ThemedClock size={11} strokeWidth={2} uniProps={ICON_DANGER} />
      <Text style={[styles.valueText, styles.danger]}>
        {showReturn && reading.outUntil ? `Back ${reading.outUntil}` : "Out"}
      </Text>
    </View>
  );
}

/**
 * Compact multi-limit readout rendered across both Quotas account rows and the Composer Profile
 * route strip using intuitive glyphs (Timer 5h, Calendar 7d, Brain model cap, Coins credits,
 * Clock out). Wraps in a hover/touch-hold tooltip that spells out every window in full.
 */
export const MultiLimitBadges = memo(function MultiLimitBadges({
  reading,
  testIDPrefix,
  showModelCap = true,
  showAccountLimit = true,
  compact = false,
  showReturn = false,
}: {
  reading: AccountMultiLimit;
  testIDPrefix?: string;
  showModelCap?: boolean;
  showAccountLimit?: boolean;
  compact?: boolean;
  /** Names when a used-up account is back, where nothing beside the badge says so. */
  showReturn?: boolean;
}) {
  if (reading.kind === "unknown") return null;

  const accountKind = showAccountLimit ? reading.kind : null;

  const prefix = (suffix: string) => (testIDPrefix ? `${testIDPrefix}-${suffix}` : undefined);

  const content = (
    <View style={styles.badgeRow} testID={prefix("multi-limit")}>
      {accountKind === "quiet" && reading.quietText ? (
        <Text
          style={[styles.quietText, textToneStyle(reading.quietTone ?? "default")]}
          numberOfLines={compact ? 2 : 1}
          testID={prefix("quiet")}
        >
          {reading.quietText}
        </Text>
      ) : null}
      {accountKind === "dual" && reading.burst && reading.weekly ? (
        <>
          <WindowToken kind="burst" reading={reading.burst} testID={prefix("burst")} />
          <WindowToken kind="weekly" reading={reading.weekly} testID={prefix("weekly")} />
        </>
      ) : null}
      {accountKind === "credits" && reading.creditsText ? (
        <CreditsToken
          text={reading.creditsText}
          tone={reading.creditsTone ?? "muted"}
          testID={prefix("credits")}
        />
      ) : null}
      {accountKind === "out" ? (
        <OutToken reading={reading} showReturn={showReturn} testID={prefix("out")} />
      ) : null}
      {showModelCap && reading.modelCap ? (
        <ModelCapToken cap={reading.modelCap} testID={prefix(`model-${reading.modelCap.family}`)} />
      ) : null}
    </View>
  );

  return (
    <Tooltip delayDuration={200} enabledOnDesktop enabledOnMobile>
      <TooltipTrigger asChild>{content}</TooltipTrigger>
      <TooltipContent maxWidth={280}>
        <TooltipText label={reading.tooltipTitle} description={reading.tooltipDescription} />
      </TooltipContent>
    </Tooltip>
  );
});

/** Compact "→ Account" token shared between Profile Route Strip and BestNow. */
export const NextAccountBadge = memo(function NextAccountBadge({
  name,
  detail,
  testID,
}: {
  name: string;
  detail?: string;
  testID?: string;
}) {
  const body = (
    <View style={styles.nextWrap} testID={testID}>
      <ThemedArrowRight size={11} strokeWidth={2} uniProps={ICON_MUTED} />
      <FadeText style={styles.nextName}>{name}</FadeText>
    </View>
  );
  if (!detail) return body;
  return (
    <Tooltip delayDuration={200} enabledOnDesktop enabledOnMobile>
      <TooltipTrigger asChild>{body}</TooltipTrigger>
      <TooltipContent maxWidth={260}>
        <TooltipText label={`Next: ${name}`} description={detail} />
      </TooltipContent>
    </Tooltip>
  );
});

function RouteNextSlot({ next }: { next: ProfileRouteNext }) {
  if (next.kind === "account") {
    return <NextAccountBadge name={next.name} detail={next.detail} testID="profile-route-next" />;
  }
  const waiting = next.kind === "waiting";
  let text = waiting ? "Waiting" : "Stays on account";
  if (next.until) text = waiting ? `Wait · ${next.until}` : `Back ${next.until}`;
  return (
    <View style={styles.nextWrap} testID="profile-route-next">
      <ThemedClock size={11} strokeWidth={2} uniProps={waiting ? ICON_WARNING : ICON_MUTED} />
      <Text style={[styles.nextStatus, waiting && styles.warning]} numberOfLines={1}>
        {text}
      </Text>
    </View>
  );
}

/** Whether the slot beside the badge already says when this account is back. */
function nextNamesReturn(next: ProfileRouteNext | null): boolean {
  return next !== null && next.kind !== "account" && next.until !== null;
}

/**
 * Active Profile Route Strip rendered at the top of the Composer's Profile dropdown: shows this
 * profile's live account + multi-limit headroom, what account takes over next if rollover is on,
 * and a compact jump to Settings › Accounts.
 */
export const ProfileRouteStrip = memo(function ProfileRouteStrip({
  summary,
  providerIcon,
  onOpenOrder,
}: {
  summary: ProfileRouteSummary;
  providerIcon?: ReactNode;
  onOpenOrder?: (familyId: string) => void;
}) {
  const familyId = summary.orderFamilyId;
  const canOpenOrder = Boolean(familyId && onOpenOrder);
  const handleOpenOrder = useCallback(() => {
    if (familyId && onOpenOrder) onOpenOrder(familyId);
  }, [familyId, onOpenOrder]);
  return (
    <View style={styles.routeStrip} testID="unified-profile-route-strip">
      <View style={styles.routeRow}>
        <View style={styles.routeActive}>
          {providerIcon ? <View style={styles.routeIconWrap}>{providerIcon}</View> : null}
          <FadeText style={styles.routeActiveName} testID="profile-route-active-name">
            {summary.activeAccountName}
          </FadeText>
          {summary.multiLimit ? (
            <MultiLimitBadges
              reading={summary.multiLimit}
              showReturn={!nextNamesReturn(summary.next)}
              testIDPrefix="profile-route"
            />
          ) : null}
        </View>
        {summary.next || canOpenOrder ? (
          <View style={styles.routeTrailing}>
            {summary.next ? <RouteNextSlot next={summary.next} /> : null}
            {canOpenOrder ? (
              <PressHighlight
                style={[styles.orderLink, styles.orderLinkHoverable]}
                onPress={handleOpenOrder}
                accessibilityRole="button"
                accessibilityLabel="Open account order in Settings"
                testID="profile-route-order-link"
              >
                <Text style={[styles.orderLinkText, styles.orderLinkTextHoverable]}>Order</Text>
                <ThemedChevronRight size={11} strokeWidth={2} uniProps={ICON_MUTED} />
              </PressHighlight>
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );
});

const styles = StyleSheet.create((theme) => ({
  badgeRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    alignItems: "center",
    columnGap: 5,
    rowGap: 2,
    flexShrink: 0,
    maxWidth: "100%",
  },
  token: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2.5,
    flexShrink: 0,
  },
  modelToken: {
    flexShrink: 1,
    minWidth: 0,
    maxWidth: 112,
  },
  valueText: {
    fontSize: theme.fontSize.sm - 1,
    fontWeight: theme.fontWeight.semibold,
    fontVariant: ["tabular-nums"],
  },
  modelText: {
    fontSize: theme.fontSize.sm - 1,
    fontWeight: theme.fontWeight.medium,
    fontVariant: ["tabular-nums"],
    flexShrink: 1,
    minWidth: 0,
  },
  quietText: {
    fontSize: theme.fontSize.sm - 1,
    fontWeight: theme.fontWeight.medium,
    fontVariant: ["tabular-nums"],
  },
  defaultText: { color: theme.colors.foreground },
  muted: { color: theme.colors.foregroundMuted },
  warning: { color: theme.colors.statusWarning },
  danger: { color: theme.colors.destructive },

  nextWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    flexShrink: 0,
    maxWidth: "100%",
  },
  nextName: {
    fontSize: theme.fontSize.sm - 1,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foregroundMuted,
    flexShrink: 1,
    minWidth: 0,
  },
  nextStatus: {
    fontSize: theme.fontSize.sm - 1,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foregroundMuted,
    fontVariant: ["tabular-nums"],
  },

  routeStrip: {
    paddingHorizontal: theme.spacing[2] + 2,
    paddingVertical: theme.spacing[2] - 1,
    marginBottom: theme.spacing[1],
    borderRadius: theme.borderRadius.md,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.appearance ? "transparent" : theme.colors.divider,
    backgroundColor: theme.colors.surface1,
  },
  routeRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    rowGap: 4,
    columnGap: theme.spacing[2],
  },
  routeActive: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flexShrink: 1,
    minWidth: 0,
  },
  routeIconWrap: {
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  routeActiveName: {
    fontSize: theme.fontSize.sm - 1,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foreground,
    flexShrink: 1,
    minWidth: 0,
    maxWidth: 128,
  },
  routeTrailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginLeft: "auto",
    flexShrink: 1,
    minWidth: 0,
  },
  orderLink: {
    flexDirection: "row",
    alignItems: "center",
    gap: 1,
    paddingHorizontal: 5,
    paddingVertical: 2,
    borderRadius: theme.borderRadius.sm,
    flexShrink: 0,
  },
  orderLinkHoverable: hoverGroup(
    "profile-route-order",
    hoverStyle({ backgroundColor: theme.colors.interactionHighlight })._web,
  ),
  orderLinkText: {
    fontSize: 11,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foregroundMuted,
  },
  orderLinkTextHoverable: groupHoverStyle("profile-route-order", {
    color: theme.colors.foreground,
  }),
}));
