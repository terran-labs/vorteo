import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, View, type LayoutChangeEvent } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useIsDockedChrome } from "@/appearance/shape";
import {
  ArrowRight,
  Check,
  ChevronDown,
  ChevronUp,
  Globe,
  ListTodo,
  Plus,
  Shield,
  ShieldAlert,
  ShieldCheck,
  ShieldQuestionMark,
  Zap,
} from "lucide-react-native";
import type {
  AgentFeature,
  AgentMode,
  ProviderSnapshotEntry,
} from "@getpaseo/protocol/agent-types";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import { profileModels } from "@getpaseo/protocol/agent-profile";
import { resolveProviderType } from "@getpaseo/protocol/provider-preferences";
import type { AgentProfileSeed } from "@/agent-profiles/internal/profile-form-model";
import type {
  AgentProfilePicker,
  ProfileApplyChoices,
} from "@/agent-profiles/internal/use-agent-profile-picker";
import { AgentProfileGlyph } from "@/agent-profiles/internal/agent-profile-glyph";
import { resolveAgentProfileIconKey } from "@/agent-profiles/internal/profile-appearance";
import { useAgentProfiles } from "@/agent-profiles/internal/use-agent-profiles";
import { sharedChoiceState } from "@/agent-profiles/shared-choices";
import { usePresetData } from "@/agent-profiles/use-preset-data";
import { BrowserAccessCard } from "@/agent-profiles/browser-access-card";
import { ComposerExecutionNodesSection } from "@/agent-profiles/execution-nodes-section";
import { quotaAccounts } from "@/provider-usage/global-quota";
import { deriveProfileRouteSummary } from "@/provider-usage/multi-limit";
import { ProfileRouteStrip } from "@/provider-usage/multi-limit-badges";
import { quotaReading } from "@/provider-usage/quota-reading";
import { RemainingRing, useRingDetail } from "@/provider-usage/remaining-ring";
import {
  ringReadingFromQuota,
  ringSpokenLabel,
  type RingReading,
} from "@/provider-usage/ring-reading";
import { useVortonTouch } from "@/vorton-touch";
import { AccountDisconnectedIcon } from "@/provider-usage/reconnect-control";
import type { ProviderUsageView } from "@/provider-usage/types";
import { useAccountOrderStatus } from "@/provider-usage/use-account-order";
import { Combobox, type ComboboxDesktopPlacement } from "@/components/ui/combobox";
import { ComboboxTrigger } from "@/components/ui/combobox-trigger";
import { FadingSingleLineText } from "@/components/ui/fading-single-line-text";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { PressHighlight } from "@/components/ui/press-highlight";
import { BottomSheetScrollView, ScrollView } from "@/components/ui/scroll-view";
import { EditingTextInput as TextInput } from "@/components/ui/text-input";
import { useProviderIcon } from "@/components/provider-icons";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useWindowDimensions } from "@/appearance/interface-geometry";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useReportActionError } from "@/hooks/use-action-error";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useSessionStore } from "@/stores/session-store";
import { getAgentFeatureIcon } from "@/agent-controls/icons";
import type { AgentModeEntry } from "./delete-check-entry";
import { formatAgentModeLabel } from "@/agent-controls/labels";
import { groupHoverStyle, hoverGroup, hoverStyle } from "@/styles/hover";
import type { ProviderSelectorProvider } from "@/provider-selection/provider-selection";
import { findThreadChromeFeature, THREAD_CHROME_FEATURE_ID } from "./thread-chrome-switch";
import {
  buildUnifiedProfileRows,
  formatManualEffortLabel,
  formatManualModelLabel,
  resolveActiveManualFeatureGlyphs,
  resolveCanonicalSelectedProfileId,
  resolveManualModeVisual,
  resolveSelectedMode,
  resolveSelectorWidthTier,
  resolveSemanticToneColor,
  type ActiveManualFeatureGlyph,
  type ManualModeVisual,
  type SelectorWidthTier,
  type SemanticTone,
  type UnifiedProfileRow,
} from "./unified-selector-model";

const EMPTY_OPTIONS: { id: string; label: string }[] = [];
const SHEET_SNAP_POINTS = ["75%"];
const POPOVER_MAX_HEIGHT = 480;
const POPOVER_TWO_COLUMN_MIN_WINDOW_WIDTH = 640;
const POPOVER_MARGIN = 16;
const NOOP_SELECT = () => undefined;

const PendingSpinner = withUnistyles(LoadingSpinner, (theme) => ({
  color: theme.colors.foregroundMuted,
}));
const MutedChevronDown = withUnistyles(ChevronDown, (theme) => ({
  color: theme.colors.foregroundMuted,
}));
const MutedChevronUp = withUnistyles(ChevronUp, (theme) => ({
  color: theme.colors.foregroundMuted,
}));
const SuccessCheck = withUnistyles(Check, (theme) => ({
  color: theme.appearance ? theme.colors.accentText : theme.colors.statusDotSuccess,
}));
const MutedArrowRight = withUnistyles(ArrowRight, (theme) => ({
  color: theme.colors.foregroundMuted,
}));
const MutedPlus = withUnistyles(Plus, (theme) => ({
  color: theme.colors.foregroundMuted,
}));

function RawModeGlyphIcon({
  visual,
  size = 13,
  dangerColor,
  warningColor,
  infoColor,
  successColor,
  accentColor,
  mutedColor,
}: {
  visual: ManualModeVisual;
  size?: number;
  dangerColor: string;
  warningColor: string;
  infoColor: string;
  successColor: string;
  accentColor: string;
  mutedColor: string;
}) {
  const color = resolveSemanticToneColor(visual.tone, {
    statusDotDanger: dangerColor,
    statusDotWarning: warningColor,
    statusDotRunning: infoColor,
    statusDotSuccess: successColor,
    accentText: accentColor,
    foregroundMuted: mutedColor,
  });
  switch (visual.kind) {
    case "shield-alert":
      return <ShieldAlert size={size} color={color} />;
    case "plan":
      return <ListTodo size={size} color={color} />;
    case "shield-check":
      return <ShieldCheck size={size} color={color} />;
    case "shield-question":
      return <ShieldQuestionMark size={size} color={color} />;
    case "shield":
      return <Shield size={size} color={color} />;
  }
}

const ThemedModeGlyphIcon = withUnistyles(RawModeGlyphIcon, (theme) => ({
  dangerColor: theme.colors.statusDotDanger,
  warningColor: theme.colors.statusDotWarning,
  infoColor: theme.colors.statusDotRunning,
  successColor: theme.colors.statusDotSuccess,
  accentColor: theme.colors.accentText,
  mutedColor: theme.colors.foregroundMuted,
}));

function RawFeatureGlyphIcon({
  glyph,
  size = 12,
  dangerColor,
  warningColor,
  infoColor,
  successColor,
  accentColor,
  mutedColor,
}: {
  glyph: ActiveManualFeatureGlyph;
  size?: number;
  dangerColor: string;
  warningColor: string;
  infoColor: string;
  successColor: string;
  accentColor: string;
  mutedColor: string;
}) {
  const color = resolveSemanticToneColor(glyph.tone, {
    statusDotDanger: dangerColor,
    statusDotWarning: warningColor,
    statusDotRunning: infoColor,
    statusDotSuccess: successColor,
    accentText: accentColor,
    foregroundMuted: mutedColor,
  });
  if (glyph.kind === "speed") return <Zap size={size} color={color} fill={color} />;
  if (glyph.kind === "chrome") return <Globe size={size} color={color} />;
  const Icon = getAgentFeatureIcon(glyph.icon);
  return <Icon size={size} color={color} />;
}

const ThemedFeatureGlyphIcon = withUnistyles(RawFeatureGlyphIcon, (theme) => ({
  dangerColor: theme.colors.statusDotDanger,
  warningColor: theme.colors.statusDotWarning,
  infoColor: theme.colors.statusDotRunning,
  successColor: theme.colors.statusDotSuccess,
  accentColor: theme.colors.accentText,
  mutedColor: theme.colors.foregroundMuted,
}));

function RawProviderBadgeIcon({
  providerId,
  serverId,
  size,
  tone = "muted",
  successColor,
  mutedColor,
}: {
  providerId: string;
  serverId: string | null;
  size: number;
  tone?: Extract<SemanticTone, "success" | "muted">;
  successColor: string;
  mutedColor: string;
}) {
  const ProviderIcon = useProviderIcon(providerId, serverId);
  return <ProviderIcon size={size} color={tone === "success" ? successColor : mutedColor} />;
}

const ThemedProviderBadgeIcon = withUnistyles(RawProviderBadgeIcon, (theme) => ({
  successColor: theme.colors.statusDotSuccess,
  mutedColor: theme.colors.foregroundMuted,
}));

const ThemedSearchInput = withUnistyles(TextInput, (theme) => ({
  placeholderTextColor: theme.colors.foregroundExtraMuted,
}));

export interface UnifiedSelectorOption {
  id: string;
  label: string;
}

export interface UnifiedComposerSelectorProps {
  serverId: string | null;
  /** Present when mounted on an active conversation so node toggles persist live. */
  activeAgentId?: string;
  onSelectEnvironment?: (serverId: string) => void;
  existingConversation?: boolean;
  profiles: AgentProfilePicker | null;
  selectedProfileId?: string;
  selectedProfileCanonicalId?: string;
  selectedProfileName?: string;
  currentProvider?: string | null;
  currentModelId?: string | null;
  currentModelLabel?: string | null;
  modelOptions?: UnifiedSelectorOption[];
  modelSelectorProviders?: ProviderSelectorProvider[];
  isModelLoading?: boolean;
  onSelectModel?: (modelId: string) => void;
  onSelectProviderAndModel?: (provider: string, modelId: string) => void;
  onModelSelectorOpen?: () => void;
  thinkingOptions?: UnifiedSelectorOption[];
  selectedThinkingOptionId?: string | null;
  displayThinkingLabel?: string | null;
  onSelectThinkingOption?: (thinkingOptionId: string) => void;
  modeOptions?: AgentMode[];
  selectedModeId?: string | null;
  onSelectMode?: (modeId: string) => void;
  features?: AgentFeature[];
  onSetFeature?: (featureId: string, value: unknown) => void;
  accountChosenByOwner?: boolean;
  onSelectAccountOverride?: (provider: string | null) => void;
  onUseAccountDefaults?: () => void;
  standingAccountNote?: string | null;
  isProtectedProfile?: boolean;
  quotaPaused?: boolean;
  onEditProfiles?: () => void;
  onOpenAccountOrder?: (familyId: string) => void;
  onSaveOwnSettings?: (seed: AgentProfileSeed) => void;
  saveOwnSettingsSeed?: AgentProfileSeed;
  openRequested?: boolean;
  onOpenRequestHandled?: () => void;
  onDropdownClose?: () => void;
  desktopPlacement?: ComboboxDesktopPlacement | "fit";
  disabled?: boolean;
  isCompactLayout?: boolean;
}

function ComposerUsageCapsule({
  waiting,
  showWarning,
  showRing,
  ring,
  usageStatus,
  detailOpen,
  onDetailOpenChange,
  providerId,
  serverId,
}: {
  waiting: boolean;
  showWarning: boolean;
  showRing: boolean;
  ring: RingReading;
  /** Why the reading may not be current, such as "Last known usage"; null while it is. */
  usageStatus: string | null;
  detailOpen: boolean;
  onDetailOpenChange: (open: boolean) => void;
  providerId?: string | null;
  serverId: string | null;
}) {
  if (waiting) return <PendingSpinner size="small" style={styles.pendingRing} />;
  if (showWarning) return <AccountDisconnectedIcon />;
  if (showRing && providerId) {
    return (
      <View style={styles.usageCapsule} testID="composer-usage-capsule">
        <RemainingRing
          ring={ring}
          stale={Boolean(usageStatus)}
          status={usageStatus}
          detailOpen={detailOpen}
          onDetailOpenChange={onDetailOpenChange}
        />
        <ThemedProviderBadgeIcon providerId={providerId} serverId={serverId} size={13} />
      </View>
    );
  }
  if (providerId) {
    return <ThemedProviderBadgeIcon providerId={providerId} serverId={serverId} size={14} />;
  }
  return null;
}

const ProfileButtonFace = memo(function ProfileButtonFace({
  waiting,
  showWarning,
  quotaPaused,
  showRing,
  ring,
  usageStatus,
  detailOpen,
  onDetailOpenChange,
  profileIcon,
  providerId,
  serverId,
  profileName,
}: {
  waiting: boolean;
  showWarning: boolean;
  quotaPaused?: boolean;
  showRing: boolean;
  ring: RingReading;
  /** Why the reading may not be current, such as "Last known usage"; null while it is. */
  usageStatus: string | null;
  detailOpen: boolean;
  onDetailOpenChange: (open: boolean) => void;
  profileIcon: string | null;
  providerId?: string | null;
  serverId: string | null;
  profileName: string;
}) {
  return (
    <View style={styles.faceRow} testID="unified-face-profile">
      <ComposerUsageCapsule
        waiting={waiting}
        showWarning={showWarning}
        showRing={showRing}
        ring={ring}
        usageStatus={usageStatus}
        detailOpen={detailOpen}
        onDetailOpenChange={onDetailOpenChange}
        providerId={providerId}
        serverId={serverId}
      />
      {profileIcon ? (
        <View style={styles.profileGlyphWrap} testID="unified-profile-icon">
          <AgentProfileGlyph icon={profileIcon} color="none" size={14} />
        </View>
      ) : null}
      <FadingSingleLineText style={styles.profileNameText} testID="unified-profile-name">
        {profileName}
      </FadingSingleLineText>
      {quotaPaused ? (
        <View style={styles.quotaPausedDot} testID="unified-quota-paused-dot" />
      ) : null}
    </View>
  );
});

const ManualButtonFace = memo(function ManualButtonFace({
  waiting,
  showWarning,
  quotaPaused,
  showRing,
  ring,
  usageStatus,
  detailOpen,
  onDetailOpenChange,
  providerId,
  serverId,
  modelFaceText,
  effortFaceText,
  activeFeatureGlyphs,
  modeVisual,
  widthTier,
}: {
  waiting: boolean;
  showWarning: boolean;
  quotaPaused?: boolean;
  showRing: boolean;
  ring: RingReading;
  /** Why the reading may not be current, such as "Last known usage"; null while it is. */
  usageStatus: string | null;
  detailOpen: boolean;
  onDetailOpenChange: (open: boolean) => void;
  providerId?: string | null;
  serverId: string | null;
  modelFaceText: string;
  effortFaceText: string | null;
  activeFeatureGlyphs: readonly ActiveManualFeatureGlyph[];
  modeVisual: ManualModeVisual | null;
  widthTier: SelectorWidthTier;
}) {
  return (
    <View style={styles.faceRow} testID="unified-face-manual">
      <ComposerUsageCapsule
        waiting={waiting}
        showWarning={showWarning}
        showRing={showRing}
        ring={ring}
        usageStatus={usageStatus}
        detailOpen={detailOpen}
        onDetailOpenChange={onDetailOpenChange}
        providerId={providerId}
        serverId={serverId}
      />
      <FadingSingleLineText style={styles.manualModelText} testID="unified-manual-model">
        {modelFaceText}
      </FadingSingleLineText>
      {effortFaceText ? (
        <>
          <Text style={styles.faceSep}>·</Text>
          <Text style={styles.manualEffortText} numberOfLines={1} testID="unified-manual-effort">
            {effortFaceText}
          </Text>
        </>
      ) : null}
      {activeFeatureGlyphs.length > 0 ? (
        <View style={styles.glyphGroup}>
          {widthTier === "wide" ? <Text style={styles.faceSep}>·</Text> : null}
          {activeFeatureGlyphs.map((glyph) => (
            <View
              key={glyph.id}
              testID={`unified-manual-glyph-${glyph.id}`}
              accessibilityLabel={glyph.label}
              style={styles.glyphWrap}
            >
              <ThemedFeatureGlyphIcon glyph={glyph} size={12} />
            </View>
          ))}
        </View>
      ) : null}
      {modeVisual ? (
        <View style={styles.glyphGroup} testID="unified-manual-mode-glyph">
          {widthTier === "wide" ? <Text style={styles.faceSep}>·</Text> : null}
          <ThemedModeGlyphIcon visual={modeVisual} size={13} />
          {widthTier === "wide" ? (
            <Text
              style={styles.manualModeWord}
              numberOfLines={1}
              testID="unified-manual-mode-label"
            >
              {modeVisual.shortLabel}
            </Text>
          ) : null}
        </View>
      ) : null}
      {quotaPaused ? (
        <View style={styles.quotaPausedDot} testID="unified-quota-paused-dot" />
      ) : null}
    </View>
  );
});

const PopoverTabs = memo(function PopoverTabs({
  activeTab,
  onSelectProfiles,
  onSelectManual,
}: {
  activeTab: "profiles" | "manual";
  onSelectProfiles: () => void;
  onSelectManual: () => void;
}) {
  const profilesState = useMemo(() => ({ selected: activeTab === "profiles" }), [activeTab]);
  const manualState = useMemo(() => ({ selected: activeTab === "manual" }), [activeTab]);
  return (
    <View style={styles.tabBar} testID="unified-composer-tabs" accessibilityRole="tablist">
      <PressHighlight
        style={[
          styles.tabButton,
          activeTab === "profiles" ? styles.tabButtonActive : styles.tabButtonHoverable,
        ]}
        onPress={onSelectProfiles}
        accessibilityRole="tab"
        accessibilityState={profilesState}
        testID="unified-tab-profiles"
      >
        <Text
          style={[
            styles.tabLabel,
            activeTab === "profiles" ? styles.tabLabelActive : styles.tabLabelHoverable,
          ]}
        >
          Profiles
        </Text>
      </PressHighlight>
      <PressHighlight
        style={[
          styles.tabButton,
          activeTab === "manual" ? styles.tabButtonActive : styles.tabButtonHoverable,
        ]}
        onPress={onSelectManual}
        accessibilityRole="tab"
        accessibilityState={manualState}
        testID="unified-tab-manual"
      >
        <Text
          style={[
            styles.tabLabel,
            activeTab === "manual" ? styles.tabLabelActive : styles.tabLabelHoverable,
          ]}
        >
          Manual
        </Text>
      </PressHighlight>
    </View>
  );
});

const ProfileRowItem = memo(function ProfileRowItem({
  row,
  disabled,
  onApply,
}: {
  row: UnifiedProfileRow;
  disabled: boolean;
  onApply: (profileId: string) => void;
}) {
  const iconKey = resolveAgentProfileIconKey(row.icon);
  const handlePress = useCallback(() => onApply(row.id), [onApply, row.id]);
  const accessibilityState = useMemo(
    () => ({ selected: row.active, disabled: disabled || row.unavailable }),
    [disabled, row.active, row.unavailable],
  );
  return (
    <PressHighlight
      style={[
        styles.profileRow,
        row.active && styles.profileRowActive,
        !row.active && !disabled && !row.unavailable && styles.profileRowHoverable,
        row.unavailable && styles.profileRowUnavailable,
      ]}
      onPress={handlePress}
      disabled={disabled || row.unavailable}
      accessibilityRole="button"
      accessibilityState={accessibilityState}
      testID={`unified-profile-row-${row.id}`}
    >
      <View style={styles.profileRowLeft}>
        <View style={styles.profileRowTitleLine}>
          {iconKey ? <AgentProfileGlyph icon={iconKey} color="none" size={14} /> : null}
          <FadingSingleLineText
            style={[styles.profileRowName, row.active && styles.profileRowNameActive]}
          >
            {row.name}
          </FadingSingleLineText>
        </View>
        <FadingSingleLineText style={styles.profileRowSubtitle}>
          {row.subtitle}
        </FadingSingleLineText>
      </View>
      {row.active ? (
        <View testID="unified-profile-active-check">
          <SuccessCheck size={15} />
        </View>
      ) : null}
    </PressHighlight>
  );
});

/** Why nothing in the menu can be chosen while the Host is unreachable. */
function OfflineNotice() {
  const { t } = useTranslation();
  return (
    <Text style={styles.offlineNotice} accessibilityRole="alert" testID="unified-offline-notice">
      {t("agentControls.offline")}
    </Text>
  );
}

const ProfilesPanel = memo(function ProfilesPanel({
  rows,
  disabled,
  onApply,
  onManage,
}: {
  rows: readonly UnifiedProfileRow[];
  disabled: boolean;
  onApply: (profileId: string) => void;
  onManage?: () => void;
}) {
  return (
    <View style={styles.sectionList} testID="unified-panel-profiles">
      {rows.map((row) => (
        <ProfileRowItem key={row.id} row={row} disabled={disabled} onApply={onApply} />
      ))}
      {rows.length === 0 ? <Text style={styles.emptyText}>No saved profiles yet.</Text> : null}
      {onManage ? (
        <PressHighlight
          style={[styles.actionFooterRow, styles.actionFooterRowHoverable]}
          onPress={onManage}
          accessibilityRole="button"
          testID="preset-manage-profiles"
        >
          <Text style={[styles.actionFooterText, styles.actionFooterTextHoverable]}>
            Manage profiles…
          </Text>
          <MutedArrowRight size={14} />
        </PressHighlight>
      ) : null}
    </View>
  );
});

interface ModelGroup {
  providerId: string;
  label: string;
  models: UnifiedSelectorOption[];
}

const ModelOptionRow = memo(function ModelOptionRow({
  providerId,
  option,
  selected,
  onSelect,
}: {
  providerId: string;
  option: UnifiedSelectorOption;
  selected: boolean;
  onSelect: (providerId: string | null, modelId: string) => void;
}) {
  const handlePress = useCallback(
    () => onSelect(providerId || null, option.id),
    [onSelect, option.id, providerId],
  );
  return (
    <PressHighlight
      style={[
        styles.inlineOptionRow,
        selected ? styles.inlineOptionRowSelected : styles.inlineOptionRowHoverable,
      ]}
      onPress={handlePress}
      testID={`unified-manual-model-option-${option.id}`}
    >
      <Text
        style={[styles.inlineOptionText, selected && styles.inlineOptionTextSelected]}
        numberOfLines={1}
      >
        {option.label}
      </Text>
      {selected ? <SuccessCheck size={14} /> : null}
    </PressHighlight>
  );
});

const ManualModelSection = memo(function ManualModelSection({
  displayLabel,
  expanded,
  disabled,
  search,
  onSearchChange,
  onToggle,
  groups,
  currentModelId,
  currentProvider,
  onSelect,
  topDivider = false,
}: {
  displayLabel: string;
  expanded: boolean;
  disabled: boolean;
  search: string;
  onSearchChange: (text: string) => void;
  onToggle: () => void;
  groups: readonly ModelGroup[];
  currentModelId?: string | null;
  currentProvider?: string | null;
  onSelect: (providerId: string | null, modelId: string) => void;
  topDivider?: boolean;
}) {
  return (
    <View
      style={topDivider ? styles.manualRowTopDivider : undefined}
      testID="unified-manual-row-model"
    >
      <PressHighlight
        style={[styles.manualRow, !disabled && styles.manualRowHoverable]}
        onPress={onToggle}
        disabled={disabled}
        accessibilityRole="button"
        testID="unified-manual-model-trigger"
      >
        <Text style={styles.manualRowLabel}>Model</Text>
        <View style={styles.manualRowValueWrap}>
          <Text style={styles.manualRowValue} numberOfLines={1}>
            {displayLabel}
          </Text>
          {expanded ? <MutedChevronUp size={14} /> : <MutedChevronDown size={14} />}
        </View>
      </PressHighlight>
      {expanded ? (
        <View style={styles.inlineDropdown} testID="unified-manual-model-list">
          <ThemedSearchInput
            initialValue={search}
            onChangeText={onSearchChange}
            placeholder="Search models…"
            style={styles.searchInput}
            testID="unified-manual-model-search"
          />
          {groups.map((group) => (
            <View key={group.providerId || "default"} style={styles.modelGroup}>
              {group.label && groups.length > 1 ? (
                <Text style={styles.modelGroupHeading}>{group.label}</Text>
              ) : null}
              {group.models.map((option) => (
                <ModelOptionRow
                  key={`${group.providerId}:${option.id}`}
                  providerId={group.providerId}
                  option={option}
                  selected={
                    option.id === currentModelId &&
                    (!group.providerId || !currentProvider || group.providerId === currentProvider)
                  }
                  onSelect={onSelect}
                />
              ))}
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
});

const SegmentButton = memo(function SegmentButton({
  id,
  label,
  selected,
  disabled,
  testID,
  onSelect,
}: {
  id: string;
  label: string;
  selected: boolean;
  disabled: boolean;
  testID: string;
  onSelect: (id: string) => void;
}) {
  const handlePress = useCallback(() => onSelect(id), [id, onSelect]);
  const accessibilityState = useMemo(() => ({ selected }), [selected]);
  return (
    <PressHighlight
      style={[
        styles.segmentItem,
        selected && styles.segmentItemSelected,
        !selected && !disabled && styles.segmentItemHoverable,
      ]}
      onPress={handlePress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityState={accessibilityState}
      testID={testID}
    >
      <Text
        style={[
          styles.segmentText,
          selected && styles.segmentTextSelected,
          !selected && !disabled && styles.segmentTextHoverable,
        ]}
        numberOfLines={1}
      >
        {label}
      </Text>
    </PressHighlight>
  );
});

const ManualEffortRow = memo(function ManualEffortRow({
  options,
  selectedId,
  disabled,
  onSelect,
}: {
  options: readonly UnifiedSelectorOption[];
  selectedId?: string | null;
  disabled: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <View style={[styles.manualRow, styles.manualRowTopDivider]} testID="unified-manual-row-effort">
      <Text style={styles.manualRowLabel}>Effort</Text>
      <View style={styles.segmentedControl}>
        {options.map((option) => (
          <SegmentButton
            key={option.id}
            id={option.id}
            label={formatManualEffortLabel(option.label, "narrow") ?? option.label}
            selected={option.id === selectedId}
            disabled={disabled}
            testID={`unified-manual-effort-option-${option.id}`}
            onSelect={onSelect}
          />
        ))}
      </View>
    </View>
  );
});

const ManualFeatureRow = memo(function ManualFeatureRow({
  feature,
  disabled,
  onSetFeature,
}: {
  feature: AgentFeature;
  disabled: boolean;
  onSetFeature: (featureId: string, value: unknown) => void;
}) {
  const handleSelectOption = useCallback(
    (optionId: string) => onSetFeature(feature.id, optionId),
    [feature.id, onSetFeature],
  );
  const toggleActive = feature.type === "toggle" && feature.value === true;
  const handleToggle = useCallback(
    () => onSetFeature(feature.id, !toggleActive),
    [feature.id, onSetFeature, toggleActive],
  );
  const switchState = useMemo(() => ({ checked: toggleActive }), [toggleActive]);

  if (feature.type === "select") {
    return (
      <View
        style={[styles.manualRow, styles.manualRowTopDivider]}
        testID={`unified-manual-row-feature-${feature.id}`}
      >
        <Text style={styles.manualRowLabel}>{feature.label}</Text>
        <View style={styles.segmentedControl}>
          {feature.options.map((opt) => (
            <SegmentButton
              key={opt.id}
              id={opt.id}
              label={opt.label}
              selected={opt.id === feature.value}
              disabled={disabled}
              testID={`unified-manual-feature-option-${feature.id}-${opt.id}`}
              onSelect={handleSelectOption}
            />
          ))}
        </View>
      </View>
    );
  }
  return (
    <PressHighlight
      style={[styles.manualRow, styles.manualRowTopDivider, !disabled && styles.manualRowHoverable]}
      onPress={handleToggle}
      disabled={disabled}
      accessibilityRole="switch"
      accessibilityState={switchState}
      testID={`unified-manual-feature-toggle-${feature.id}`}
    >
      <Text style={styles.manualRowLabel}>{feature.label}</Text>
      <View style={[styles.toggleTrack, toggleActive && styles.toggleTrackActive]}>
        <View style={[styles.toggleThumb, toggleActive && styles.toggleThumbActive]} />
      </View>
    </PressHighlight>
  );
});

const ModeOptionRow = memo(function ModeOptionRow({
  mode,
  selected,
  onSelect,
}: {
  mode: AgentModeEntry;
  selected: boolean;
  onSelect: (modeId: string) => void;
}) {
  const handlePress = useCallback(() => onSelect(mode.id), [mode.id, onSelect]);
  const visual = useMemo(
    () =>
      resolveManualModeVisual({
        id: mode.id,
        label: formatAgentModeLabel(mode),
        colorTier: mode.colorTier,
      }),
    [mode],
  );
  return (
    <PressHighlight
      style={[
        styles.inlineOptionRow,
        selected ? styles.inlineOptionRowSelected : styles.inlineOptionRowHoverable,
      ]}
      onPress={handlePress}
      testID={`unified-manual-mode-option-${mode.id}`}
    >
      <View style={styles.inlineOptionLeft}>
        {visual ? <ThemedModeGlyphIcon visual={visual} size={14} /> : null}
        <View style={styles.inlineOptionTexts}>
          <Text style={[styles.inlineOptionText, selected && styles.inlineOptionTextSelected]}>
            {formatAgentModeLabel(mode)}
          </Text>
          {mode.showDescription ? (
            <Text style={styles.inlineOptionDescription}>{mode.description}</Text>
          ) : null}
        </View>
      </View>
      {selected ? <SuccessCheck size={14} /> : null}
    </PressHighlight>
  );
});

const ManualModeSection = memo(function ManualModeSection({
  modes,
  selectedModeId,
  modeVisual,
  expanded,
  disabled,
  onToggle,
  onSelect,
}: {
  modes: readonly AgentMode[];
  selectedModeId?: string | null;
  modeVisual: ManualModeVisual | null;
  expanded: boolean;
  disabled: boolean;
  onToggle: () => void;
  onSelect: (modeId: string) => void;
}) {
  return (
    <View style={styles.manualRowTopDivider} testID="unified-manual-row-mode">
      <PressHighlight
        style={[styles.manualRow, !disabled && styles.manualRowHoverable]}
        onPress={onToggle}
        disabled={disabled}
        accessibilityRole="button"
        testID="unified-manual-mode-trigger"
      >
        <Text style={styles.manualRowLabel}>Permissions</Text>
        <View style={styles.manualRowValueWrap}>
          {modeVisual ? <ThemedModeGlyphIcon visual={modeVisual} size={13} /> : null}
          <Text style={styles.manualRowValue} numberOfLines={1}>
            {modeVisual?.fullLabel ?? "Default"}
          </Text>
          {expanded ? <MutedChevronUp size={14} /> : <MutedChevronDown size={14} />}
        </View>
      </PressHighlight>
      {expanded ? (
        <View style={styles.inlineDropdown} testID="unified-manual-mode-list">
          {modes.map((mode) => (
            <ModeOptionRow
              key={mode.id}
              mode={mode}
              selected={mode.id === selectedModeId}
              onSelect={onSelect}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
});

const AccountOptionRow = memo(function AccountOptionRow({
  provider,
  label,
  selected,
  testID,
  onSelect,
}: {
  provider: string | null;
  label: string;
  selected: boolean;
  testID: string;
  onSelect: (provider: string | null) => void;
}) {
  const handlePress = useCallback(() => onSelect(provider), [onSelect, provider]);
  return (
    <PressHighlight
      style={[
        styles.inlineOptionRow,
        selected ? styles.inlineOptionRowSelected : styles.inlineOptionRowHoverable,
      ]}
      onPress={handlePress}
      testID={testID}
    >
      <Text style={styles.inlineOptionText} numberOfLines={1}>
        {label}
      </Text>
      {selected ? <SuccessCheck size={14} /> : null}
    </PressHighlight>
  );
});

const ManualAccountSection = memo(function ManualAccountSection({
  existingConversation,
  isProfileMode,
  accountChosenByOwner,
  currentProvider,
  currentAccountLabel,
  readyAccounts,
  expanded,
  disabled,
  onToggle,
  onSelect,
  onUseAccountDefaults,
  noCompatibleProfiles,
}: {
  existingConversation: boolean;
  isProfileMode: boolean;
  accountChosenByOwner: boolean;
  currentProvider?: string | null;
  currentAccountLabel: string;
  readyAccounts: readonly ProviderSnapshotEntry[];
  expanded: boolean;
  disabled: boolean;
  onToggle: () => void;
  onSelect: (provider: string | null) => void;
  onUseAccountDefaults?: () => void;
  noCompatibleProfiles?: boolean;
}) {
  return (
    <View testID="unified-manual-row-account">
      <PressHighlight
        style={[styles.manualRow, !disabled && styles.manualRowHoverable]}
        onPress={onToggle}
        disabled={disabled}
        accessibilityRole="button"
        testID="unified-manual-account-trigger"
      >
        <Text style={styles.manualRowLabel}>Account override</Text>
        <View style={styles.manualRowValueWrap}>
          <Text style={styles.manualRowValue} numberOfLines={1}>
            {currentAccountLabel}
          </Text>
          {expanded ? <MutedChevronUp size={14} /> : <MutedChevronDown size={14} />}
        </View>
      </PressHighlight>
      {expanded ? (
        <View style={styles.inlineDropdown} testID="unified-manual-account-list">
          {isProfileMode ? (
            <AccountOptionRow
              provider={null}
              label="Auto (order)"
              selected={!existingConversation && !accountChosenByOwner}
              testID="unified-manual-account-auto"
              onSelect={onSelect}
            />
          ) : null}
          {readyAccounts.map((entry) => (
            <AccountOptionRow
              key={entry.provider}
              provider={entry.provider}
              label={entry.label || entry.provider}
              selected={
                entry.provider === currentProvider && (existingConversation || accountChosenByOwner)
              }
              testID={`unified-manual-account-option-${entry.provider}`}
              onSelect={onSelect}
            />
          ))}
          {!existingConversation && onUseAccountDefaults ? (
            <PressHighlight
              style={[styles.inlineOptionRow, styles.inlineOptionRowHoverable]}
              onPress={onUseAccountDefaults}
              testID="preset-account-defaults"
            >
              <Text style={styles.inlineOptionText}>Use account defaults</Text>
            </PressHighlight>
          ) : null}
        </View>
      ) : null}
      {!existingConversation && noCompatibleProfiles ? (
        <Text style={styles.manualHint} testID="preset-no-compatible-profiles">
          This account has no matching profiles; it starts with the account default model and
          settings.
        </Text>
      ) : null}
    </View>
  );
});

function useFilteredModelGroups(input: {
  modelSearch: string;
  modelSelectorProviders?: ProviderSelectorProvider[];
  modelOptions?: UnifiedSelectorOption[];
  currentProvider?: string | null;
}): ModelGroup[] {
  const { modelSearch, modelSelectorProviders, modelOptions, currentProvider } = input;
  return useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    if (modelSelectorProviders && modelSelectorProviders.length > 0) {
      return modelSelectorProviders
        .map((group) => {
          const rows = group.modelSelection?.kind === "models" ? group.modelSelection.rows : [];
          return {
            providerId: group.id,
            label: group.label,
            models: rows
              .filter(
                (m) =>
                  !q ||
                  m.modelLabel.toLowerCase().includes(q) ||
                  m.modelId.toLowerCase().includes(q) ||
                  group.label.toLowerCase().includes(q),
              )
              .map((m) => ({ id: m.modelId, label: m.modelLabel })),
          };
        })
        .filter((group) => group.models.length > 0);
    }
    const flat = (modelOptions ?? []).filter(
      (m) => !q || m.label.toLowerCase().includes(q) || m.id.toLowerCase().includes(q),
    );
    return flat.length > 0 ? [{ providerId: currentProvider ?? "", label: "", models: flat }] : [];
  }, [currentProvider, modelOptions, modelSearch, modelSelectorProviders]);
}

function buildSelectorAccessibilityLabel(input: {
  isProfileMode: boolean;
  profileDisplayName: string;
  rawModelDisplay: string;
  effortFaceText: string | null;
  modeVisual: ManualModeVisual | null;
  activeFeatureGlyphs: readonly ActiveManualFeatureGlyph[];
}): string {
  if (input.isProfileMode) return `Profile: ${input.profileDisplayName}`;
  const parts = [
    `Model: ${input.rawModelDisplay}`,
    input.effortFaceText ? `Effort: ${input.effortFaceText}` : null,
    input.modeVisual ? `Permissions: ${input.modeVisual.fullLabel}` : null,
    ...input.activeFeatureGlyphs.map((glyph) => glyph.label),
  ].filter(Boolean);
  return `Manual settings: ${parts.join(", ")}`;
}

function computeFittedPopover(
  y: number,
  h: number,
  windowHeight: number,
): {
  placement: ComboboxDesktopPlacement;
  height: number;
} {
  const below = windowHeight - (y + h) - POPOVER_MARGIN;
  const above = y - POPOVER_MARGIN;
  if (above >= POPOVER_MAX_HEIGHT) return { placement: "top-start", height: POPOVER_MAX_HEIGHT };
  if (below >= POPOVER_MAX_HEIGHT) return { placement: "bottom-start", height: POPOVER_MAX_HEIGHT };
  return {
    placement: above >= below ? "top-start" : "bottom-start",
    height: Math.max(240, Math.max(below, above)),
  };
}

function hasCompatibleProfileForAccount(input: {
  currentProvider?: string | null;
  providers?: Record<string, { extends?: string }>;
  entries?: readonly ProviderSnapshotEntry[];
  unifiedRows: readonly UnifiedProfileRow[];
  definitions?: readonly AgentProfile[] | null;
}): boolean {
  if (!input.currentProvider) return true;
  const currentProvider = input.currentProvider;
  const providerType = resolveProviderType(currentProvider, input.providers ?? {});
  const entry = input.entries?.find((item) => item.provider === currentProvider);
  return input.unifiedRows.some((row) => {
    const def = input.definitions?.find((item) => item.id === row.id);
    if (!def) {
      return row.provider === currentProvider || row.provider === providerType;
    }
    const matchingChoice = profileModels(def).find((choice) => {
      const target = choice.provider ?? def.provider;
      return target === currentProvider || target === providerType;
    });
    const matchesDirect =
      row.provider === currentProvider ||
      row.provider === providerType ||
      def.provider === currentProvider ||
      def.provider === providerType;
    if (!matchesDirect && !matchingChoice) return false;
    return !sharedChoiceState({
      profile: def,
      choices: matchingChoice?.model ? { model: matchingChoice.model } : {},
      entry,
    }).unavailable;
  });
}

function resolveAccountDisplayName(input: {
  currentProvider?: string | null;
  entries?: readonly ProviderSnapshotEntry[];
  providers?: Record<string, Record<string, unknown>>;
}): string | null {
  if (!input.currentProvider) return null;
  const entryLabel = input.entries?.find(
    (entry) => entry.provider === input.currentProvider,
  )?.label;
  const configLabel = input.providers?.[input.currentProvider]?.label;
  return (
    entryLabel || (typeof configLabel === "string" ? configLabel : "") || input.currentProvider
  );
}

function resolveUnifiedProfileDisplayName(input: {
  isProtectedModified: boolean;
  selectedProfileName: string | undefined;
  activeProfileRow: UnifiedProfileRow | undefined;
  activeProfileDef: AgentProfile | undefined;
}): string {
  if (input.isProtectedModified && input.selectedProfileName) {
    return input.selectedProfileName;
  }
  return (
    input.activeProfileRow?.name ??
    input.activeProfileDef?.name ??
    input.selectedProfileName ??
    "Profile"
  );
}

function isTeamProtectedProfile(
  isProtectedProfileProp: boolean,
  isProtectedModified: boolean,
  activeProfileDef: AgentProfile | undefined,
): boolean {
  if (isProtectedProfileProp || isProtectedModified) return true;
  if (!activeProfileDef) return false;
  return Boolean(activeProfileDef.workerProfileId || activeProfileDef.workerProfileIds?.length);
}

function deriveUnifiedProfileMeta(input: {
  profiles: AgentProfilePicker | null;
  unifiedRows: UnifiedProfileRow[];
  activeProfileRow: UnifiedProfileRow | undefined;
  activeProfileDef: AgentProfile | undefined;
  canonicalId: string | undefined;
  selectedProfileId: string | undefined;
  selectedProfileName: string | undefined;
  isProtectedProfileProp: boolean;
}) {
  const hasProfiles =
    input.profiles !== null && (input.unifiedRows.length > 0 || Boolean(input.selectedProfileId));
  const isProtectedModified = Boolean(input.selectedProfileName?.endsWith(" (modified)"));
  const isProfileMode =
    Boolean(input.canonicalId || input.selectedProfileId) && !isProtectedModified;
  const isProtectedProfile = isTeamProtectedProfile(
    input.isProtectedProfileProp,
    isProtectedModified,
    input.activeProfileDef,
  );
  const profileDisplayName = resolveUnifiedProfileDisplayName({
    isProtectedModified,
    selectedProfileName: input.selectedProfileName,
    activeProfileRow: input.activeProfileRow,
    activeProfileDef: input.activeProfileDef,
  });
  const profileIconKey = resolveAgentProfileIconKey(
    input.activeProfileRow?.icon || input.activeProfileDef?.icon,
  );
  return {
    hasProfiles,
    isProfileMode,
    isProtectedModified,
    isProtectedProfile,
    profileDisplayName,
    profileIconKey,
  };
}

function useUnifiedProfileSummary(props: {
  serverId: string | null;
  profiles: AgentProfilePicker | null;
  selectedProfileId?: string;
  selectedProfileCanonicalId?: string;
  selectedProfileName?: string;
  currentProvider?: string | null;
  accountChosenByOwner: boolean;
  existingConversation: boolean;
  isProtectedProfile: boolean;
}) {
  const { profiles: definitions, accountIndependent } = useAgentProfiles(props.serverId);
  const { config } = useDaemonConfig(props.serverId);
  const { entries } = useProvidersSnapshot(props.serverId, { cwd: null });
  const supportsNodeAccess = useHostFeature(props.serverId, "agentProfileNodeAccess");

  const canonicalId = resolveCanonicalSelectedProfileId({
    storedProfileId: props.selectedProfileId,
    canonicalProfileId: props.selectedProfileCanonicalId,
    preferences: config?.sharedProviderPreferences,
    providers: config?.providers,
    accountIndependent,
  });

  const unifiedRows = useMemo(
    () =>
      buildUnifiedProfileRows({
        rows: props.profiles?.rows ?? [],
        definitions,
        entries,
        providers: config?.providers,
        selectedProfileId: props.selectedProfileId,
        canonicalProfileId: canonicalId,
        supportsNodeAccess,
      }),
    [
      props.profiles?.rows,
      definitions,
      entries,
      config?.providers,
      props.selectedProfileId,
      canonicalId,
      supportsNodeAccess,
    ],
  );

  const activeProfileRow = useMemo(() => unifiedRows.find((row) => row.active), [unifiedRows]);
  const activeProfileDef = useMemo(
    () =>
      definitions?.find((item) => item.id === canonicalId || item.id === props.selectedProfileId),
    [definitions, canonicalId, props.selectedProfileId],
  );

  const meta = deriveUnifiedProfileMeta({
    profiles: props.profiles,
    unifiedRows,
    activeProfileRow,
    activeProfileDef,
    canonicalId,
    selectedProfileId: props.selectedProfileId,
    selectedProfileName: props.selectedProfileName,
    isProtectedProfileProp: props.isProtectedProfile,
  });
  const readyAccounts = useMemo<ProviderSnapshotEntry[]>(
    () => (entries ?? []).filter((entry) => entry.enabled && entry.status === "ready"),
    [entries],
  );
  const hasCompatibleProfileForCurrentAccount = useMemo(
    () =>
      hasCompatibleProfileForAccount({
        currentProvider: props.currentProvider,
        providers: config?.providers,
        entries,
        unifiedRows,
        definitions,
      }),
    [config?.providers, definitions, entries, props.currentProvider, unifiedRows],
  );
  const accountDisplayName = useMemo(
    () =>
      resolveAccountDisplayName({
        currentProvider: props.currentProvider,
        entries,
        providers: config?.providers,
      }),
    [config?.providers, props.currentProvider, entries],
  );
  const fixedAccount = props.existingConversation || props.accountChosenByOwner;
  const currentAccountLabel = (fixedAccount && accountDisplayName) || "Auto (order)";
  const activePickerRow = props.profiles?.rows.find(
    (row) => row.id === canonicalId || row.id === props.selectedProfileId,
  );
  const activeProfileModelId = activePickerRow?.modelId ?? activeProfileDef?.model ?? null;

  return {
    canonicalId,
    unifiedRows,
    ...meta,
    hasCompatibleProfileForCurrentAccount,
    providersConfig: config?.providers,
    readyAccounts,
    currentAccountLabel,
    accountDisplayName,
    activeProfileDef,
    activeProfileModelId,
  };
}

const ManualPanel = memo(function ManualPanel({
  rawModelDisplay,
  expandedSection,
  selectionDisabled,
  modelSearch,
  onSearchChange,
  onToggleModel,
  filteredProviderGroups,
  currentModelId,
  currentProvider,
  onSelectModelOption,
  thinkingOptions,
  selectedThinkingOptionId,
  onSelectThinkingOption,
  features,
  onSetFeature,
  modeOptions,
  selectedModeId,
  modeVisual,
  onToggleMode,
  onSelectModeOption,
  existingConversation,
  accountChosenByOwner,
  currentAccountLabel,
  readyAccounts,
  onToggleAccount,
  onSelectAccountOption,
  onUseAccountDefaults,
  noCompatibleProfiles,
  showAccountOverride,
  onSaveOwn,
  isProfileMode,
  isProtectedProfile: _isProtectedProfile,
}: {
  rawModelDisplay: string;
  expandedSection: "model" | "mode" | "account" | null;
  selectionDisabled: boolean;
  modelSearch: string;
  onSearchChange: (text: string) => void;
  onToggleModel: () => void;
  filteredProviderGroups: readonly ModelGroup[];
  currentModelId?: string | null;
  currentProvider?: string | null;
  onSelectModelOption: (providerId: string | null, modelId: string) => void;
  thinkingOptions?: readonly UnifiedSelectorOption[];
  selectedThinkingOptionId?: string | null;
  onSelectThinkingOption?: (id: string) => void;
  features?: readonly AgentFeature[];
  onSetFeature?: (featureId: string, value: unknown) => void;
  modeOptions?: readonly AgentMode[];
  selectedModeId?: string | null;
  modeVisual: ManualModeVisual | null;
  onToggleMode: () => void;
  onSelectModeOption: (modeId: string) => void;
  existingConversation: boolean;
  accountChosenByOwner: boolean;
  currentAccountLabel: string;
  readyAccounts: readonly ProviderSnapshotEntry[];
  onToggleAccount: () => void;
  onSelectAccountOption: (provider: string | null) => void;
  onUseAccountDefaults?: () => void;
  noCompatibleProfiles?: boolean;
  showAccountOverride: boolean;
  onSaveOwn?: () => void;
  isProfileMode: boolean;
  isProtectedProfile: boolean;
}) {
  return (
    <View style={styles.sectionList} testID="unified-panel-manual">
      {showAccountOverride ? (
        <ManualAccountSection
          existingConversation={existingConversation}
          isProfileMode={isProfileMode}
          accountChosenByOwner={accountChosenByOwner}
          currentProvider={currentProvider}
          currentAccountLabel={currentAccountLabel}
          readyAccounts={readyAccounts}
          expanded={expandedSection === "account"}
          disabled={selectionDisabled}
          onToggle={onToggleAccount}
          onSelect={onSelectAccountOption}
          onUseAccountDefaults={onUseAccountDefaults}
          noCompatibleProfiles={noCompatibleProfiles}
        />
      ) : null}

      <ManualModelSection
        displayLabel={rawModelDisplay}
        expanded={expandedSection === "model"}
        disabled={selectionDisabled}
        search={modelSearch}
        onSearchChange={onSearchChange}
        onToggle={onToggleModel}
        groups={filteredProviderGroups}
        currentModelId={currentModelId}
        currentProvider={currentProvider}
        onSelect={onSelectModelOption}
        topDivider={showAccountOverride}
      />

      {thinkingOptions && thinkingOptions.length > 0 && onSelectThinkingOption ? (
        <ManualEffortRow
          options={thinkingOptions}
          selectedId={selectedThinkingOptionId}
          disabled={selectionDisabled}
          onSelect={onSelectThinkingOption}
        />
      ) : null}

      {onSetFeature
        ? (features ?? []).map((feature) => (
            <ManualFeatureRow
              key={feature.id}
              feature={feature}
              disabled={selectionDisabled}
              onSetFeature={onSetFeature}
            />
          ))
        : null}

      {modeOptions && modeOptions.length > 0 ? (
        <ManualModeSection
          modes={modeOptions}
          selectedModeId={selectedModeId}
          modeVisual={modeVisual}
          expanded={expandedSection === "mode"}
          disabled={selectionDisabled}
          onToggle={onToggleMode}
          onSelect={onSelectModeOption}
        />
      ) : null}

      {onSaveOwn ? (
        <PressHighlight
          style={[styles.actionFooterRow, styles.actionFooterRowHoverable]}
          onPress={onSaveOwn}
          accessibilityRole="button"
          testID="preset-save-own-settings"
        >
          <Text style={[styles.actionFooterText, styles.actionFooterTextHoverable]}>
            Save as profile…
          </Text>
          <MutedPlus size={14} />
        </PressHighlight>
      ) : null}

      {isProfileMode ? (
        <Text style={styles.manualHint} testID="unified-manual-profile-hint">
          Changing any setting switches this thread to Manual.
        </Text>
      ) : null}
    </View>
  );
});

function useManualDisplayModel(input: {
  currentModelLabel?: string | null;
  currentModelId?: string | null;
  modelOptions?: UnifiedSelectorOption[];
  thinkingOptions?: UnifiedSelectorOption[];
  selectedThinkingOptionId?: string | null;
  displayThinkingLabel?: string | null;
  modeOptions?: AgentMode[];
  selectedModeId?: string | null;
  features?: AgentFeature[];
  widthTier: SelectorWidthTier;
}) {
  const rawModelDisplay =
    input.currentModelLabel?.trim() ||
    input.modelOptions?.find((opt) => opt.id === input.currentModelId)?.label ||
    input.currentModelId ||
    "Model";
  const modelFaceText = formatManualModelLabel(rawModelDisplay, input.widthTier);
  const rawEffortDisplay =
    input.displayThinkingLabel?.trim() ||
    input.thinkingOptions?.find((opt) => opt.id === input.selectedThinkingOptionId)?.label ||
    null;
  const effortFaceText =
    input.thinkingOptions && input.thinkingOptions.length > 0
      ? formatManualEffortLabel(rawEffortDisplay, input.widthTier)
      : null;
  const selectedMode = resolveSelectedMode(input.modeOptions, input.selectedModeId);
  const modeVisual = selectedMode
    ? resolveManualModeVisual({
        id: selectedMode.id,
        label: formatAgentModeLabel(selectedMode),
        colorTier: selectedMode.colorTier,
      })
    : null;
  const activeFeatureGlyphs = useMemo(
    () => resolveActiveManualFeatureGlyphs(input.features),
    [input.features],
  );
  return {
    rawModelDisplay,
    modelFaceText,
    effortFaceText,
    selectedMode,
    modeVisual,
    activeFeatureGlyphs,
  };
}

function usePopoverState(input: {
  isProfileMode: boolean;
  hasProfiles: boolean;
  openRequested: boolean;
  onOpenRequestHandled?: () => void;
  onDropdownClose?: () => void;
  panelActive: boolean;
  desktopPlacement: ComboboxDesktopPlacement | "fit";
  windowHeight: number;
  anchorRef: React.RefObject<View | null>;
}) {
  const {
    isProfileMode,
    hasProfiles,
    openRequested,
    onOpenRequestHandled,
    onDropdownClose,
    panelActive,
    desktopPlacement,
    windowHeight,
    anchorRef,
  } = input;
  const [openedHere, setOpenedHere] = useState(false);
  const open = openedHere || openRequested;
  const [activeTab, setActiveTab] = useState<"profiles" | "manual">(
    isProfileMode ? "profiles" : "manual",
  );
  const [expandedSection, setExpandedSection] = useState<"model" | "mode" | "account" | null>(null);
  const [modelSearch, setModelSearch] = useState("");
  const [fittedHeight, setFittedHeight] = useState(POPOVER_MAX_HEIGHT);
  const [fittedPlacement, setFittedPlacement] = useState<ComboboxDesktopPlacement>(
    desktopPlacement === "fit" ? "top-start" : desktopPlacement,
  );
  // The picker waits until its side is known. Changing sides once it is on screen makes it jump,
  // and in a short window its height flickers between the room on the two sides.
  const [sideKnown, setSideKnown] = useState(false);

  const setOpen = useCallback(
    (next: boolean) => {
      setOpenedHere(next);
      setExpandedSection(null);
      setModelSearch("");
      if (next) {
        setActiveTab(isProfileMode && hasProfiles ? "profiles" : "manual");
      } else {
        if (openRequested) onOpenRequestHandled?.();
        onDropdownClose?.();
      }
    },
    [hasProfiles, isProfileMode, onDropdownClose, onOpenRequestHandled, openRequested],
  );

  const wasOpenRef = useRef(false);
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setActiveTab(isProfileMode && hasProfiles ? "profiles" : "manual");
      setExpandedSection(null);
      setModelSearch("");
      if (desktopPlacement === "fit" && anchorRef.current) {
        anchorRef.current.measureInWindow((_x, y, _w, h) => {
          if (!wasOpenRef.current) return;
          const fitted = computeFittedPopover(y, h, windowHeight);
          setFittedPlacement(fitted.placement);
          setFittedHeight(fitted.height);
          setSideKnown(true);
        });
      } else {
        setSideKnown(true);
      }
    } else if (!open) {
      setSideKnown(false);
    }
    wasOpenRef.current = open;
  }, [anchorRef, desktopPlacement, hasProfiles, isProfileMode, open, windowHeight]);

  useEffect(() => {
    if (!panelActive && openedHere) setOpenedHere(false);
  }, [openedHere, panelActive]);

  const handleOpenPress = useCallback(() => setOpen(!open), [open, setOpen]);

  return {
    open,
    shown: open && sideKnown,
    setOpen,
    activeTab,
    setActiveTab,
    expandedSection,
    setExpandedSection,
    modelSearch,
    setModelSearch,
    fittedHeight,
    fittedPlacement,
    handleOpenPress,
  };
}

function useSelectorCallbacks(params: {
  profiles?: AgentProfilePicker | null;
  unifiedRows: readonly UnifiedProfileRow[];
  providersConfig?: Record<string, { extends?: string }>;
  existingConversation: boolean;
  accountChosenByOwner: boolean;
  currentProvider?: string | null;
  selectionDisabled: boolean;
  setOpen: (next: boolean) => void;
  setActiveTab: (tab: "profiles" | "manual") => void;
  setExpandedSection: React.Dispatch<React.SetStateAction<"model" | "mode" | "account" | null>>;
  onSelectModel?: (modelId: string) => void;
  onSelectProviderAndModel?: (provider: string, modelId: string) => void;
  onModelSelectorOpen?: () => void;
  onSelectMode?: (modeId: string) => void;
  onSelectAccountOverride?: (provider: string | null) => void;
  onUseAccountDefaults?: () => void;
  onSaveOwnSettings?: (seed: AgentProfileSeed) => void;
  saveOwnSettingsSeed?: AgentProfileSeed;
  onEditProfiles?: () => void;
}) {
  const {
    profiles,
    unifiedRows,
    providersConfig,
    existingConversation,
    accountChosenByOwner,
    currentProvider,
    selectionDisabled,
    setOpen,
    setActiveTab,
    setExpandedSection,
    onSelectModel,
    onSelectProviderAndModel,
    onModelSelectorOpen,
    onSelectMode,
    onSelectAccountOverride,
    onUseAccountDefaults,
    onSaveOwnSettings,
    saveOwnSettingsSeed,
    onEditProfiles,
  } = params;

  const handleApplyProfile = useCallback(
    (profileId: string, choices?: ProfileApplyChoices) => {
      if (!profiles || selectionDisabled) return;
      let nextChoices = choices;
      if (!nextChoices && !existingConversation && accountChosenByOwner && currentProvider) {
        const row = unifiedRows.find((entry) => entry.id === profileId);
        const type = resolveProviderType(currentProvider, providersConfig ?? {});
        if (row && (row.provider === currentProvider || row.provider === type)) {
          nextChoices = { provider: currentProvider, chosenByOwner: true };
        }
      }
      profiles.applyProfile(profileId, nextChoices);
      setOpen(false);
    },
    [
      accountChosenByOwner,
      currentProvider,
      existingConversation,
      profiles,
      providersConfig,
      selectionDisabled,
      setOpen,
      unifiedRows,
    ],
  );
  const handleSelectModelOption = useCallback(
    (providerId: string | null, modelId: string) => {
      if (providerId && onSelectProviderAndModel) onSelectProviderAndModel(providerId, modelId);
      else onSelectModel?.(modelId);
      setExpandedSection(null);
    },
    [onSelectModel, onSelectProviderAndModel, setExpandedSection],
  );
  const handleSelectModeOption = useCallback(
    (modeId: string) => {
      onSelectMode?.(modeId);
      setExpandedSection(null);
    },
    [onSelectMode, setExpandedSection],
  );
  const handleSelectAccountOption = useCallback(
    (provider: string | null) => {
      onSelectAccountOverride?.(provider);
      setExpandedSection(null);
      if (existingConversation) setOpen(false);
    },
    [existingConversation, onSelectAccountOverride, setExpandedSection, setOpen],
  );
  const handleUseAccountDefaults = useCallback(() => {
    onUseAccountDefaults?.();
    setExpandedSection(null);
  }, [onUseAccountDefaults, setExpandedSection]);
  const selectProfilesTab = useCallback(() => setActiveTab("profiles"), [setActiveTab]);
  const selectManualTab = useCallback(() => setActiveTab("manual"), [setActiveTab]);
  const toggleModelSection = useCallback(() => {
    setExpandedSection((prev) => {
      const next = prev === "model" ? null : "model";
      if (next === "model") onModelSelectorOpen?.();
      return next;
    });
  }, [onModelSelectorOpen, setExpandedSection]);
  const toggleModeSection = useCallback(
    () => setExpandedSection((prev) => (prev === "mode" ? null : "mode")),
    [setExpandedSection],
  );
  const toggleAccountSection = useCallback(
    () => setExpandedSection((prev) => (prev === "account" ? null : "account")),
    [setExpandedSection],
  );
  const handleSaveOwn = useCallback(() => {
    if (!onSaveOwnSettings || !saveOwnSettingsSeed) return;
    setOpen(false);
    onSaveOwnSettings(saveOwnSettingsSeed);
  }, [onSaveOwnSettings, saveOwnSettingsSeed, setOpen]);
  const handleManageProfiles = useCallback(() => {
    setOpen(false);
    onEditProfiles?.();
  }, [onEditProfiles, setOpen]);

  return {
    handleApplyProfile,
    handleSelectModelOption,
    handleSelectModeOption,
    handleSelectAccountOption,
    handleUseAccountDefaults,
    selectProfilesTab,
    selectManualTab,
    toggleModelSection,
    toggleModeSection,
    toggleAccountSection,
    handleSaveOwn,
    handleManageProfiles,
  };
}

function usePeriodicNow(active: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/** Only the open Profiles tab reads account order. */
function ActiveProfileRouteStrip({
  serverId,
  view,
  now,
  providerId,
  accountName,
  modelId,
  quotaPaused,
  onOpenOrder,
}: {
  serverId: string | null;
  view: ProviderUsageView;
  now: number;
  providerId: string;
  accountName: string | null;
  modelId?: string | null;
  quotaPaused?: boolean;
  onOpenOrder?: (familyId: string) => void;
}) {
  const { status: orderStatus } = useAccountOrderStatus(serverId, { poll: false });
  const summary = useMemo(
    () =>
      deriveProfileRouteSummary({
        accounts: quotaAccounts(view, now),
        currentProviderId: providerId,
        currentAccountName: accountName,
        activeModelId: modelId,
        orderStatus,
        quotaPaused,
        now,
      }),
    [view, now, providerId, accountName, modelId, orderStatus, quotaPaused],
  );
  const providerIcon = useMemo(
    () => <ThemedProviderBadgeIcon providerId={providerId} serverId={serverId} size={13} />,
    [providerId, serverId],
  );
  if (!summary) return null;
  return (
    <ProfileRouteStrip summary={summary} providerIcon={providerIcon} onOpenOrder={onOpenOrder} />
  );
}

function useUnifiedBrowserAccess(input: {
  serverId: string | null;
  activeAgentId?: string;
  features?: AgentFeature[];
  onSetFeature?: (featureId: string, value: unknown) => void;
}) {
  const { serverId, activeAgentId, features, onSetFeature } = input;
  const hostClient = useHostRuntimeClient(serverId ?? "");
  const reportError = useReportActionError();
  const sessionFeature = useSessionStore((state) => {
    if (!serverId || !activeAgentId) return null;
    const session = state.sessions[serverId];
    const agent = session?.agentDetails.get(activeAgentId) ?? session?.agents.get(activeAgentId);
    return findThreadChromeFeature(agent?.features);
  });
  const feature = useMemo(
    () => findThreadChromeFeature(features) ?? sessionFeature,
    [features, sessionFeature],
  );
  const applied = feature?.value === true;
  const [pendingValue, setPendingValue] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (pendingValue !== null && applied === pendingValue) {
      setPendingValue(null);
    }
  }, [applied, pendingValue]);

  const currentValue = pendingValue ?? applied;
  const setEnabled = useCallback(
    (enabled: boolean) => {
      if (!feature || enabled === currentValue) return;
      if (activeAgentId && hostClient?.setAgentFeature) {
        setPendingValue(enabled);
        setBusy(true);
        void hostClient
          .setAgentFeature(activeAgentId, THREAD_CHROME_FEATURE_ID, enabled)
          .catch((error) => {
            setPendingValue(null);
            reportError(error);
          })
          .finally(() => {
            setBusy(false);
          });
        return;
      }
      onSetFeature?.(THREAD_CHROME_FEATURE_ID, enabled);
    },
    [activeAgentId, currentValue, feature, hostClient, onSetFeature, reportError],
  );

  return {
    available: feature !== null,
    enabled: currentValue,
    busy,
    setEnabled,
  };
}

function UnifiedPopoverMainContent(props: {
  showProfilesTab: boolean;
  open: boolean;
  summary: ReturnType<typeof useUnifiedProfileSummary>;
  popover: ReturnType<typeof usePopoverState>;
  manual: ReturnType<typeof useManualDisplayModel>;
  callbacks: ReturnType<typeof useSelectorCallbacks>;
  filteredProviderGroups: ModelGroup[];
  manualFeatures: AgentFeature[] | undefined;
  selectionDisabled: boolean;
  showAccountOverride: boolean;
  onSaveOwn: (() => void) | undefined;
  onOpenOrder: ((familyId: string) => void) | undefined;
  selectorProps: UnifiedComposerSelectorProps;
  view: ProviderUsageView;
  now: number;
}) {
  const {
    showProfilesTab,
    open,
    summary,
    popover,
    manual,
    callbacks,
    filteredProviderGroups,
    manualFeatures,
    selectionDisabled,
    showAccountOverride,
    onSaveOwn,
    onOpenOrder,
    selectorProps,
  } = props;
  if (showProfilesTab) {
    return (
      <>
        {open && selectorProps.currentProvider ? (
          <ActiveProfileRouteStrip
            serverId={selectorProps.serverId}
            view={props.view}
            now={props.now}
            providerId={selectorProps.currentProvider}
            accountName={summary.accountDisplayName}
            modelId={selectorProps.currentModelId ?? summary.activeProfileModelId}
            quotaPaused={selectorProps.quotaPaused}
            onOpenOrder={onOpenOrder}
          />
        ) : null}
        <ProfilesPanel
          rows={summary.unifiedRows}
          disabled={selectionDisabled}
          onApply={callbacks.handleApplyProfile}
          onManage={selectorProps.onEditProfiles ? callbacks.handleManageProfiles : undefined}
        />
      </>
    );
  }
  return (
    <ManualPanel
      rawModelDisplay={manual.rawModelDisplay}
      expandedSection={popover.expandedSection}
      selectionDisabled={selectionDisabled}
      modelSearch={popover.modelSearch}
      onSearchChange={popover.setModelSearch}
      onToggleModel={callbacks.toggleModelSection}
      filteredProviderGroups={filteredProviderGroups}
      currentModelId={selectorProps.currentModelId}
      currentProvider={selectorProps.currentProvider}
      onSelectModelOption={callbacks.handleSelectModelOption}
      thinkingOptions={selectorProps.thinkingOptions}
      selectedThinkingOptionId={selectorProps.selectedThinkingOptionId}
      onSelectThinkingOption={selectorProps.onSelectThinkingOption}
      features={manualFeatures}
      onSetFeature={selectorProps.onSetFeature}
      modeOptions={selectorProps.onSelectMode ? selectorProps.modeOptions : undefined}
      selectedModeId={manual.selectedMode?.id}
      modeVisual={manual.modeVisual}
      onToggleMode={callbacks.toggleModeSection}
      onSelectModeOption={callbacks.handleSelectModeOption}
      existingConversation={Boolean(selectorProps.existingConversation)}
      accountChosenByOwner={Boolean(selectorProps.accountChosenByOwner)}
      currentAccountLabel={summary.currentAccountLabel}
      readyAccounts={summary.readyAccounts}
      onToggleAccount={callbacks.toggleAccountSection}
      onSelectAccountOption={callbacks.handleSelectAccountOption}
      onUseAccountDefaults={
        selectorProps.onUseAccountDefaults ? callbacks.handleUseAccountDefaults : undefined
      }
      noCompatibleProfiles={!summary.hasCompatibleProfileForCurrentAccount}
      showAccountOverride={showAccountOverride}
      onSaveOwn={onSaveOwn}
      isProfileMode={summary.isProfileMode}
      isProtectedProfile={summary.isProtectedProfile}
    />
  );
}

function UnifiedSelectorPopover(props: {
  summary: ReturnType<typeof useUnifiedProfileSummary>;
  popover: ReturnType<typeof usePopoverState>;
  manual: ReturnType<typeof useManualDisplayModel>;
  callbacks: ReturnType<typeof useSelectorCallbacks>;
  filteredProviderGroups: ModelGroup[];
  anchorRef: React.RefObject<View | null>;
  /** The Combobox presents a bottom sheet (window form factor), not the pane-width layout. */
  usesBottomSheet: boolean;
  useTwoColumns: boolean;
  popoverWidth: number;
  maxPopoverHeight: number;
  isOffline: boolean;
  selectionDisabled: boolean;
  selectorProps: UnifiedComposerSelectorProps;
  view: ProviderUsageView;
  now: number;
}) {
  const {
    summary,
    popover,
    manual,
    callbacks,
    filteredProviderGroups,
    anchorRef,
    usesBottomSheet,
    useTwoColumns,
    popoverWidth,
    maxPopoverHeight,
    isOffline,
    selectionDisabled,
    selectorProps,
  } = props;
  const PanelScrollView = usesBottomSheet ? BottomSheetScrollView : ScrollView;
  const showProfilesTab = popover.activeTab === "profiles" && summary.hasProfiles;
  const { onOpenAccountOrder } = selectorProps;
  const { setOpen } = popover;
  const handleOpenOrder = useCallback(
    (familyId: string) => {
      setOpen(false);
      onOpenAccountOrder?.(familyId);
    },
    [onOpenAccountOrder, setOpen],
  );
  const browserAccess = useUnifiedBrowserAccess({
    serverId: selectorProps.serverId,
    activeAgentId: selectorProps.activeAgentId,
    features: selectorProps.features,
    onSetFeature: selectorProps.onSetFeature,
  });
  const manualFeatures = useMemo(() => {
    if (!browserAccess.available) return selectorProps.features;
    return selectorProps.features?.filter((entry) => entry.id !== THREAD_CHROME_FEATURE_ID);
  }, [browserAccess.available, selectorProps.features]);
  const showAccountOverride = Boolean(
    selectorProps.onSelectAccountOverride && summary.readyAccounts.length > 1,
  );
  const onSaveOwn =
    selectorProps.onSaveOwnSettings && selectorProps.saveOwnSettingsSeed
      ? callbacks.handleSaveOwn
      : undefined;
  const popoverStyle = useMemo(
    () => [
      styles.popoverRoot,
      !usesBottomSheet && { maxHeight: Math.min(maxPopoverHeight, popover.fittedHeight) },
    ],
    [usesBottomSheet, maxPopoverHeight, popover.fittedHeight],
  );

  return (
    <Combobox
      options={EMPTY_OPTIONS}
      value={summary.canonicalId ?? ""}
      onSelect={NOOP_SELECT}
      open={popover.shown}
      onOpenChange={popover.setOpen}
      anchorRef={anchorRef}
      title=""
      mobileSnapPoints={SHEET_SNAP_POINTS}
      desktopPlacement={popover.fittedPlacement}
      desktopMinWidth={popoverWidth}
      desktopPreventInitialFlash
      desktopLockWidth
      desktopChildrenScrollEnabled={false}
      mobileChildrenScrollEnabled={false}
      keepOpenOnSelect
    >
      <View style={popoverStyle} testID="unified-composer-popover">
        {useTwoColumns ? (
          <View style={styles.popoverSplit}>
            <View style={styles.nodesColumn} testID="unified-nodes-column">
              {popover.open ? (
                <ComposerExecutionNodesSection
                  serverId={selectorProps.serverId}
                  activeAgentId={selectorProps.activeAgentId}
                  profile={summary.activeProfileDef}
                  onSelectEnvironment={selectorProps.onSelectEnvironment}
                  layout="column"
                />
              ) : null}
            </View>
            <View style={styles.mainColumn} testID="unified-main-column">
              {summary.hasProfiles ? (
                <PopoverTabs
                  activeTab={popover.activeTab}
                  onSelectProfiles={callbacks.selectProfilesTab}
                  onSelectManual={callbacks.selectManualTab}
                />
              ) : null}
              <PanelScrollView
                style={styles.panelScroll}
                contentContainerStyle={styles.panelContent}
                keyboardShouldPersistTaps="handled"
                showsVerticalScrollIndicator={false}
              >
                {isOffline ? <OfflineNotice /> : null}
                <UnifiedPopoverMainContent
                  showProfilesTab={showProfilesTab}
                  open={popover.open}
                  summary={summary}
                  popover={popover}
                  manual={manual}
                  callbacks={callbacks}
                  filteredProviderGroups={filteredProviderGroups}
                  manualFeatures={manualFeatures}
                  selectionDisabled={selectionDisabled}
                  showAccountOverride={showAccountOverride}
                  onSaveOwn={onSaveOwn}
                  onOpenOrder={onOpenAccountOrder ? handleOpenOrder : undefined}
                  selectorProps={selectorProps}
                  view={props.view}
                  now={props.now}
                />
              </PanelScrollView>
              {browserAccess.available ? (
                <BrowserAccessCard
                  enabled={browserAccess.enabled}
                  disabled={selectionDisabled || browserAccess.busy}
                  onChange={browserAccess.setEnabled}
                />
              ) : null}
            </View>
          </View>
        ) : (
          <>
            {summary.hasProfiles ? (
              <PopoverTabs
                activeTab={popover.activeTab}
                onSelectProfiles={callbacks.selectProfilesTab}
                onSelectManual={callbacks.selectManualTab}
              />
            ) : null}
            <PanelScrollView
              style={styles.panelScroll}
              contentContainerStyle={styles.panelContent}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
            >
              {isOffline ? <OfflineNotice /> : null}
              <UnifiedPopoverMainContent
                showProfilesTab={showProfilesTab}
                open={popover.open}
                summary={summary}
                popover={popover}
                manual={manual}
                callbacks={callbacks}
                filteredProviderGroups={filteredProviderGroups}
                manualFeatures={manualFeatures}
                selectionDisabled={selectionDisabled}
                showAccountOverride={showAccountOverride}
                onSaveOwn={onSaveOwn}
                onOpenOrder={onOpenAccountOrder ? handleOpenOrder : undefined}
                selectorProps={selectorProps}
                view={props.view}
                now={props.now}
              />
              {browserAccess.available ? (
                <View style={styles.compactBrowserWrap}>
                  <BrowserAccessCard
                    enabled={browserAccess.enabled}
                    disabled={selectionDisabled || browserAccess.busy}
                    onChange={browserAccess.setEnabled}
                  />
                </View>
              ) : null}
              {popover.open ? (
                <ComposerExecutionNodesSection
                  serverId={selectorProps.serverId}
                  activeAgentId={selectorProps.activeAgentId}
                  profile={summary.activeProfileDef}
                  onSelectEnvironment={selectorProps.onSelectEnvironment}
                  layout="collapsible"
                />
              ) : null}
            </PanelScrollView>
          </>
        )}
      </View>
    </Combobox>
  );
}

function resolvePopoverGeometry(input: {
  isCompactFormFactor: boolean;
  serverId: string | null;
  width: number;
  windowHeight: number;
}): {
  useTwoColumns: boolean;
  popoverWidth: number;
  maxPopoverHeight: number;
} {
  const useTwoColumns =
    !input.isCompactFormFactor &&
    Boolean(input.serverId) &&
    input.width >= POPOVER_TWO_COLUMN_MIN_WINDOW_WIDTH;
  const popoverWidth = useTwoColumns
    ? Math.min(688, Math.max(608, input.width - 32))
    : Math.min(380, Math.max(280, input.width - 32));
  const maxPopoverHeight = Math.min(POPOVER_MAX_HEIGHT, Math.max(240, input.windowHeight - 120));
  return { useTwoColumns, popoverWidth, maxPopoverHeight };
}

/** The menu still opens while its Host is offline, to say why nothing in it can be chosen. */
function useSelectorAvailability(input: { serverId: string | null; disabled: boolean }) {
  const isConnected = useHostRuntimeIsConnected(input.serverId ?? "");
  const isOffline = Boolean(input.serverId) && !isConnected;
  return {
    isOffline,
    triggerDisabled: input.disabled,
    selectionDisabled: input.disabled || isOffline,
  };
}

export function UnifiedComposerSelector(props: UnifiedComposerSelectorProps) {
  const { width, height: windowHeight } = useWindowDimensions();
  const isCompactFormFactor = useIsCompactFormFactor();
  const isCompact = props.isCompactLayout ?? isCompactFormFactor;
  const [containerWidth, setContainerWidth] = useState<number | null>(null);
  const handleRootLayout = useCallback((event: LayoutChangeEvent) => {
    const measured = Math.round(event.nativeEvent.layout.width);
    if (measured > 0) setContainerWidth(measured);
  }, []);
  const widthTier =
    containerWidth !== null
      ? resolveSelectorWidthTier(containerWidth, isCompact, "container")
      : resolveSelectorWidthTier(width, isCompact, "window");
  const panelActive = useRetainedPanelActive();
  const { view } = usePresetData(props.serverId, panelActive);
  const now = usePeriodicNow(panelActive);

  const summary = useUnifiedProfileSummary({
    serverId: props.serverId,
    profiles: props.profiles,
    selectedProfileId: props.selectedProfileId,
    selectedProfileCanonicalId: props.selectedProfileCanonicalId,
    selectedProfileName: props.selectedProfileName,
    currentProvider: props.currentProvider,
    accountChosenByOwner: Boolean(props.accountChosenByOwner),
    existingConversation: Boolean(props.existingConversation),
    isProtectedProfile: Boolean(props.isProtectedProfile),
  });

  const anchorRef = useRef<View>(null);
  const popover = usePopoverState({
    isProfileMode: summary.isProfileMode,
    hasProfiles: summary.hasProfiles,
    openRequested: Boolean(props.openRequested),
    onOpenRequestHandled: props.onOpenRequestHandled,
    onDropdownClose: props.onDropdownClose,
    panelActive,
    desktopPlacement: props.desktopPlacement ?? "fit",
    windowHeight,
    anchorRef,
  });

  const touch = useVortonTouch();
  const reading = quotaReading(view, props.currentProvider ?? undefined, now, {
    model: props.currentModelId ?? summary.activeProfileModelId ?? undefined,
  });
  const ring = useMemo(
    () => ringReadingFromQuota(reading, summary.accountDisplayName),
    [reading, summary.accountDisplayName],
  );
  const manual = useManualDisplayModel({
    currentModelLabel: props.currentModelLabel,
    currentModelId: props.currentModelId,
    modelOptions: props.modelOptions,
    thinkingOptions: props.thinkingOptions,
    selectedThinkingOptionId: props.selectedThinkingOptionId,
    displayThinkingLabel: props.displayThinkingLabel,
    modeOptions: props.modeOptions,
    selectedModeId: props.selectedModeId,
    features: props.features,
    widthTier,
  });

  const isApplying = Boolean(props.profiles?.isApplying);
  const { isOffline, triggerDisabled, selectionDisabled } = useSelectorAvailability({
    serverId: props.serverId,
    disabled: Boolean(props.disabled) || isApplying,
  });
  const showWarning = Boolean(props.currentProvider && reading.authRecovery);
  const showRing = Boolean(props.currentProvider && reading.window);
  const faceWaiting = isApplying || (!summary.isProfileMode && Boolean(props.isModelLoading));
  const hasUsageCapsule = Boolean(
    props.currentProvider && showRing && !faceWaiting && !showWarning,
  );
  const ringDetail = useRingDetail({ showRing, waiting: faceWaiting, showWarning, touch });
  const triggerAccessibilityState = useMemo(
    () => ({ expanded: popover.open, busy: isApplying }),
    [isApplying, popover.open],
  );
  // A docked frame keeps a tinted, framed pill; elsewhere it is quiet until hovered.
  const docked = useIsDockedChrome();
  const triggerStyle = useMemo(
    () => [
      styles.triggerPill,
      hasUsageCapsule && styles.triggerPillWithCapsule,
      summary.isProfileMode ? styles.pillProfile : styles.pillManual,
      !triggerDisabled && !docked && styles.triggerPillHoverable,
    ],
    [docked, hasUsageCapsule, triggerDisabled, summary.isProfileMode],
  );
  const accessibilityLabel = useMemo(() => {
    let label = buildSelectorAccessibilityLabel({
      isProfileMode: summary.isProfileMode,
      profileDisplayName: summary.profileDisplayName,
      rawModelDisplay: manual.rawModelDisplay,
      effortFaceText: manual.effortFaceText,
      modeVisual: manual.modeVisual,
      activeFeatureGlyphs: manual.activeFeatureGlyphs,
    });
    if (showWarning) label += ", account disconnected";
    if (showRing) label += ringSpokenLabel(ring, reading.statusLabel);
    return label;
  }, [
    manual,
    reading.statusLabel,
    ring,
    showRing,
    showWarning,
    summary.isProfileMode,
    summary.profileDisplayName,
  ]);

  const callbacks = useSelectorCallbacks({
    profiles: props.profiles,
    unifiedRows: summary.unifiedRows,
    providersConfig: summary.providersConfig,
    existingConversation: Boolean(props.existingConversation),
    accountChosenByOwner: Boolean(props.accountChosenByOwner),
    currentProvider: props.currentProvider,
    selectionDisabled,
    setOpen: popover.setOpen,
    setActiveTab: popover.setActiveTab,
    setExpandedSection: popover.setExpandedSection,
    onSelectModel: props.onSelectModel,
    onSelectProviderAndModel: props.onSelectProviderAndModel,
    onModelSelectorOpen: props.onModelSelectorOpen,
    onSelectMode: props.onSelectMode,
    onSelectAccountOverride: props.onSelectAccountOverride,
    onUseAccountDefaults: props.onUseAccountDefaults,
    onSaveOwnSettings: props.onSaveOwnSettings,
    saveOwnSettingsSeed: props.saveOwnSettingsSeed,
    onEditProfiles: props.onEditProfiles,
  });
  const filteredProviderGroups = useFilteredModelGroups({
    modelSearch: popover.modelSearch,
    modelSelectorProviders: props.modelSelectorProviders,
    modelOptions: props.modelOptions,
    currentProvider: props.currentProvider,
  });

  const { useTwoColumns, popoverWidth, maxPopoverHeight } = resolvePopoverGeometry({
    isCompactFormFactor,
    serverId: props.serverId,
    width,
    windowHeight,
  });

  return (
    <View style={styles.root} onLayout={handleRootLayout} testID="unified-composer-selector">
      <View ref={anchorRef} collapsable={false} style={styles.triggerWrap}>
        <ComboboxTrigger
          style={triggerStyle}
          touchMinHeight={docked ? undefined : 36}
          accessibilityRole="button"
          accessibilityState={triggerAccessibilityState}
          accessibilityLabel={accessibilityLabel}
          disabled={triggerDisabled}
          onPress={popover.handleOpenPress}
          // A held press shows the ring's detail instead of opening the menu; a tap still opens it.
          onLongPress={ringDetail.hold}
          testID="agent-preset-selector"
        >
          {summary.isProfileMode ? (
            <ProfileButtonFace
              waiting={isApplying}
              showWarning={showWarning}
              quotaPaused={props.quotaPaused}
              showRing={showRing}
              ring={ring}
              usageStatus={reading.statusLabel}
              detailOpen={ringDetail.open}
              onDetailOpenChange={ringDetail.setOpen}
              profileIcon={summary.profileIconKey}
              providerId={props.currentProvider}
              serverId={props.serverId}
              profileName={summary.profileDisplayName}
            />
          ) : (
            <ManualButtonFace
              waiting={isApplying || Boolean(props.isModelLoading)}
              showWarning={showWarning}
              quotaPaused={props.quotaPaused}
              showRing={showRing}
              ring={ring}
              usageStatus={reading.statusLabel}
              detailOpen={ringDetail.open}
              onDetailOpenChange={ringDetail.setOpen}
              providerId={props.currentProvider}
              serverId={props.serverId}
              modelFaceText={manual.modelFaceText}
              effortFaceText={manual.effortFaceText}
              activeFeatureGlyphs={manual.activeFeatureGlyphs}
              modeVisual={manual.modeVisual}
              widthTier={widthTier}
            />
          )}
        </ComboboxTrigger>
      </View>

      {props.standingAccountNote ? (
        <View style={styles.standingNoteWrap}>
          <FadingSingleLineText style={styles.standingNoteText} testID="preset-account-note">
            {props.standingAccountNote}
          </FadingSingleLineText>
        </View>
      ) : null}

      <UnifiedSelectorPopover
        summary={summary}
        popover={popover}
        manual={manual}
        callbacks={callbacks}
        filteredProviderGroups={filteredProviderGroups}
        anchorRef={anchorRef}
        usesBottomSheet={isCompactFormFactor}
        useTwoColumns={useTwoColumns}
        popoverWidth={popoverWidth}
        maxPopoverHeight={maxPopoverHeight}
        isOffline={isOffline}
        selectionDisabled={selectionDisabled}
        selectorProps={props}
        view={view}
        now={now}
      />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  root: {
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  standingNoteWrap: {
    flexShrink: 1,
    minWidth: 0,
  },
  standingNoteText: {
    fontSize: 11,
    color: theme.colors.statusWarning,
  },
  quotaPausedDot: {
    width: 6,
    height: 6,
    borderRadius: 999,
    backgroundColor: theme.colors.statusDotWarning,
    flexShrink: 0,
  },
  triggerWrap: {
    minWidth: 0,
    maxWidth: "100%",
    flexShrink: 1,
  },
  triggerPill: {
    height: 32,
    minHeight: 32,
    paddingLeft: 10,
    paddingRight: 10,
    borderRadius: theme.borderRadius.full,
    borderWidth: 1,
    justifyContent: "center",
    maxWidth: "100%",
  },
  triggerPillWithCapsule: {
    paddingLeft: 2,
  },
  usageCapsule: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 28,
    paddingLeft: 1,
    paddingRight: 7,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface0,
    flexShrink: 0,
  },
  profileGlyphWrap: {
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  pillProfile: {
    backgroundColor: theme.docked ? theme.colors.statusSuccessTint : "transparent",
    borderColor: theme.docked ? theme.colors.statusSuccess : "transparent",
  },
  pillManual: {
    backgroundColor: theme.docked ? theme.colors.accentSubtle : "transparent",
    borderColor: theme.docked ? theme.colors.accentBorder : "transparent",
  },
  triggerPillHoverable: hoverStyle({
    backgroundColor: theme.colors.interactionHighlight,
  }),
  faceRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
    flexShrink: 1,
  },
  profileNameText: {
    color: theme.appearance ? theme.colors.foregroundMuted : theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
    flexShrink: 1,
    minWidth: 0,
  },
  manualModelText: {
    color: theme.appearance ? theme.colors.foregroundMuted : theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
    flexShrink: 1,
    minWidth: 0,
  },
  manualEffortText: {
    color: theme.appearance ? theme.colors.foregroundMuted : theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    flexShrink: 0,
  },
  manualModeWord: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    flexShrink: 0,
  },
  faceSep: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: 11,
    flexShrink: 0,
  },
  glyphGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 0,
  },
  glyphWrap: {
    alignItems: "center",
    justifyContent: "center",
  },
  pendingRing: {
    width: 18,
    height: 18,
  },
  popoverRoot: {
    flex: 1,
    minHeight: 0,
    padding: theme.spacing[3],
    gap: 10,
  },
  popoverSplit: {
    flex: 1,
    minHeight: 0,
    flexDirection: "row",
    gap: theme.spacing[3],
  },
  nodesColumn: {
    flex: 0.86,
    minWidth: 272,
    minHeight: 0,
    borderRightWidth: 1,
    borderRightColor: theme.colors.border,
    paddingRight: theme.spacing[3],
  },
  mainColumn: {
    flex: 1.14,
    minWidth: 300,
    minHeight: 0,
    gap: 10,
  },
  compactBrowserWrap: {
    marginTop: theme.spacing[2],
  },
  tabBar: {
    flexDirection: "row",
    backgroundColor: theme.colors.surface0,
    borderWidth: 1,
    borderColor: theme.colors.controlBorder,
    borderRadius: theme.borderRadius.lg,
    padding: 3,
    gap: 4,
  },
  tabButton: {
    flex: 1,
    paddingVertical: 6,
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
  },
  tabButtonHoverable: hoverGroup(
    "unified-tab",
    hoverStyle({ backgroundColor: theme.colors.interactionHighlight })._web,
  ),
  tabButtonActive: {
    backgroundColor: theme.colors.surface2,
  },
  tabLabel: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foregroundMuted,
  },
  tabLabelHoverable: groupHoverStyle("unified-tab", { color: theme.colors.foreground }),
  tabLabelActive: {
    color: theme.colors.foreground,
    fontWeight: theme.fontWeight.semibold,
  },
  panelScroll: {
    flex: 1,
    minHeight: 0,
  },
  panelContent: {
    paddingBottom: theme.spacing[1],
  },
  sectionList: {
    gap: 2,
  },
  profileRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[2],
    paddingHorizontal: 10,
    borderRadius: theme.borderRadius.lg,
  },
  profileRowHoverable: hoverStyle({
    backgroundColor: theme.colors.interactionHighlight,
  }),
  profileRowActive: {
    backgroundColor: theme.colors.surface2,
  },
  profileRowUnavailable: { opacity: 0.5 },
  profileRowLeft: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  profileRowTitleLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  profileRowName: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
    flexShrink: 1,
  },
  profileRowNameActive: {
    fontWeight: theme.fontWeight.semibold,
  },
  profileRowSubtitle: {
    fontSize: 11,
    color: theme.colors.foregroundMuted,
  },
  offlineNotice: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.statusWarning,
    paddingHorizontal: theme.spacing[1.5],
    paddingVertical: theme.spacing[2],
  },
  emptyText: {
    fontSize: 11,
    color: theme.colors.foregroundMuted,
    paddingVertical: theme.spacing[3],
    textAlign: "center",
  },
  manualRowTopDivider: {
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
  },
  manualRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[1.5],
    minHeight: 38,
    borderRadius: theme.borderRadius.md,
  },
  manualRowHoverable: hoverStyle({
    backgroundColor: theme.colors.interactionHighlight,
  }),
  manualRowLabel: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foreground,
    fontWeight: theme.fontWeight.medium,
  },
  manualRowValueWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
    maxWidth: "62%",
  },
  manualRowValue: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    flexShrink: 1,
  },
  segmentedControl: {
    flexDirection: "row",
    flexWrap: "wrap",
    flexShrink: 1,
    justifyContent: "flex-end",
    alignItems: "center",
    borderWidth: 1,
    borderColor: theme.colors.controlBorder,
    borderRadius: theme.borderRadius.md,
    overflow: "hidden",
    backgroundColor: theme.colors.surface0,
  },
  segmentItem: {
    paddingVertical: 4,
    paddingHorizontal: 8,
    borderRightWidth: 1,
    borderRightColor: theme.colors.border,
  },
  segmentItemHoverable: hoverGroup(
    "unified-segment",
    hoverStyle({ backgroundColor: theme.colors.interactionHighlight })._web,
  ),
  segmentItemSelected: {
    backgroundColor: theme.colors.accent,
  },
  segmentText: {
    fontSize: 11,
    color: theme.colors.foregroundMuted,
    fontWeight: theme.fontWeight.medium,
  },
  segmentTextHoverable: groupHoverStyle("unified-segment", { color: theme.colors.foreground }),
  segmentTextSelected: {
    color: theme.colors.accentForeground,
    fontWeight: theme.fontWeight.semibold,
  },
  toggleTrack: {
    width: 34,
    height: 20,
    borderRadius: 999,
    backgroundColor: theme.colors.surface2,
    borderWidth: 1,
    borderColor: theme.colors.controlBorder,
    padding: 2,
    justifyContent: "center",
  },
  toggleTrackActive: {
    backgroundColor: theme.appearance ? theme.colors.accent : theme.colors.statusDotSuccess,
    borderColor: theme.appearance ? theme.colors.accent : theme.colors.statusDotSuccess,
  },
  toggleThumb: {
    width: 14,
    height: 14,
    borderRadius: 999,
    backgroundColor: theme.colors.surface0,
  },
  toggleThumbActive: {
    alignSelf: "flex-end",
  },
  inlineDropdown: {
    backgroundColor: theme.colors.surface0,
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors.controlBorder,
    padding: theme.spacing[1.5],
    marginBottom: theme.spacing[2],
    gap: 2,
  },
  searchInput: {
    height: 32,
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    paddingHorizontal: theme.spacing[2],
    marginBottom: theme.spacing[1],
    fontSize: theme.fontSize.sm,
    color: theme.colors.foreground,
    backgroundColor: theme.colors.surface1,
  },
  modelGroup: {
    gap: 2,
  },
  modelGroupHeading: {
    fontSize: 10,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foregroundExtraMuted,
    textTransform: "uppercase",
    paddingHorizontal: theme.spacing[2],
    paddingTop: theme.spacing[1],
  },
  inlineOptionRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: 7,
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
    gap: theme.spacing[2],
  },
  inlineOptionRowHoverable: hoverStyle({
    backgroundColor: theme.colors.interactionHighlight,
  }),
  inlineOptionRowSelected: {
    backgroundColor: theme.colors.surface2,
  },
  inlineOptionLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  inlineOptionText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foreground,
    flexShrink: 1,
  },
  inlineOptionTexts: {
    flexShrink: 1,
    gap: 2,
  },
  inlineOptionDescription: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  inlineOptionTextSelected: {
    fontWeight: theme.fontWeight.semibold,
  },
  actionFooterRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    marginTop: theme.spacing[1],
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
    borderRadius: theme.borderRadius.md,
  },
  actionFooterRowHoverable: hoverGroup(
    "unified-footer-action",
    hoverStyle({ backgroundColor: theme.colors.interactionHighlight })._web,
  ),
  actionFooterText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    fontWeight: theme.fontWeight.medium,
  },
  actionFooterTextHoverable: groupHoverStyle("unified-footer-action", {
    color: theme.colors.foreground,
  }),
  manualHint: {
    fontSize: 11,
    color: theme.colors.foregroundExtraMuted,
    paddingHorizontal: theme.spacing[1.5],
    paddingTop: theme.spacing[2],
  },
}));
