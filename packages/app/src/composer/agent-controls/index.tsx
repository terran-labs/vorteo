import { UnifiedComposerSelector } from "./unified-composer-selector";
import { useHostFeature } from "@/runtime/host-features";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import { useAccountOrderStatus } from "@/provider-usage/use-account-order";
import {
  chooseNewThreadStart,
  missingProfileNote,
} from "@/agent-profiles/library/new-thread-start";
import { newThreadStartFor } from "./new-thread-start-wiring";
import {
  profileFitsAccount,
  standingAccount,
  standingAccountNote,
  startTarget,
  type StandingAccount,
  type StandingReason,
} from "./standing-account";
import {
  lastUsedProfileFor,
  rememberedAccountFor,
  useLastUsedProfile,
} from "@/create-agent-preferences/last-used-profile";
import { useAppSettings } from "@/hooks/use-settings";
import { localInstallationProvider } from "@getpaseo/protocol/installation-settings";
import { resolveProviderType } from "@getpaseo/protocol/provider-preferences";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { libraryStartProfile } from "@/agent-profiles/internal/default-profile";
import { useLibraryStartState, type LibraryStart } from "@/execution-installation/library-start";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type RefObject,
} from "react";
import { useTranslation } from "react-i18next";
import { router } from "expo-router";
import {
  View,
  Text,
  Pressable,
  Keyboard,
  type LayoutChangeEvent,
  type PressableStateCallbackType,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { useWindowDimensions } from "@/appearance/interface-geometry";
import { StyleSheet, useUnistyles } from "react-native-unistyles";
import { useShallow } from "zustand/shallow";
import { Settings2 } from "lucide-react-native";
import { getAgentFeatureIcon, ThinkingIcon } from "@/agent-controls/icons";
import { formatThinkingOptionLabel } from "@/agent-controls/labels";
import { ComboboxTrigger } from "@/components/ui/combobox-trigger";
import { CombinedModelSelector } from "@/components/combined-model-selector";
import {
  buildProviderSelectorProviders,
  buildSelectableProviderSelectorProviders,
  type ProviderSelectorProvider,
} from "@/provider-selection/provider-selection";
import { filterSelectableModels } from "@/provider-selection/model-catalog";
import { useSessionStore } from "@/stores/session-store";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { resolveProviderDefinition } from "@/utils/provider-definitions";
import { mergeProviderPreferences, useFormPreferences } from "@/hooks/use-form-preferences";
import { Combobox, ComboboxItem, type ComboboxOption } from "@/components/ui/combobox";
import {
  AgentModeControl,
  useLiveAgentModeControl,
  type AgentModeControlValue,
} from "@/composer/agent-controls/mode-control";
import { useDeleteCheckEntry } from "@/composer/agent-controls/delete-check";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type {
  AgentFeature,
  AgentMode,
  AgentModelDefinition,
  AgentProvider,
} from "@getpaseo/protocol/agent-types";
import type { AgentProviderDefinition } from "@getpaseo/protocol/provider-manifest";
import {
  getFeatureHighlightColor,
  isFeatureActive,
  getFeatureTooltip,
  getAgentControlHintKey,
  resolveAgentModelSelection,
  resolveSettingDefaults,
} from "@/composer/agent-controls/utils";
import { useIsCompactFormFactor } from "@/constants/layout";
import { readMeasuredWidth } from "@/hooks/use-container-width";
import { useToast } from "@/contexts/toast-context";
import { toErrorMessage } from "@/utils/error-messages";
import { showProviderNoticeToast } from "@/utils/provider-notice-toast";
import {
  useAgentControlCommandCenterActions,
  type AgentControlCommandCenterSource,
} from "@/command-center/agent-control-registration";
import { useComposerKeyboardScope } from "@/composer/keyboard-scope";
import { isNative } from "@/constants/platform";
import {
  resolveComposerControlDensity,
  resolveComposerControlPresentation,
  resolveComposerToolbarGlyphSize,
  type ComposerControlDensity,
  type ComposerControlPresentation,
} from "@/composer/agent-controls/layout";
import { ComposerControlLayoutProvider } from "@/composer/agent-controls/layout-context";
import { ComposerToolbarGlyph } from "@/composer/agent-controls/glyph";
import { AgentControlTrigger } from "@/composer/agent-controls/control";
import { CompactModelSheet } from "@/composer/agent-controls/model-sheet";
import {
  useAgentProfileEditor,
  useAgentProfilePicker,
  type AgentProfileApplyTarget,
  type AgentProfileEditorControls,
  type AgentProfilePicker,
  type AgentProfilePickerRow,
  type AgentProfileSeed,
  type DraftAgentProfileControls,
} from "@/agent-profiles";
import {
  buildProviderSettingsRoute,
  buildSettingsHostSectionRoute,
  buildSettingsSectionRoute,
} from "@/utils/host-routes";
import { readExecutionInstallation } from "@/execution-installation/policy";
import { PresetControls, activePresetPicker } from "@/agent-profiles/preset-controls";
import { hoverStyle } from "@/styles/hover";
import {
  clearProfilePickerRequest,
  useIsProfilePickerRequested,
} from "@/profile-switch/picker-request";
import { useAgentProfiles } from "@/agent-profiles/internal/use-agent-profiles";

interface AgentControlOption {
  id: string;
  label: string;
}

type AgentControlSelector = "provider" | "mode" | "model" | "thinking" | `feature-${string}`;

const EMPTY_AGENT_PROVIDER_DEFINITIONS: AgentProviderDefinition[] = [];

interface ControlledAgentControlsProps {
  provider: string;
  providerOptions?: AgentControlOption[];
  selectedProviderId?: string;
  onSelectProvider?: (providerId: string) => void;
  modelOptions?: AgentControlOption[];
  selectedModelId?: string;
  onSelectModel?: (modelId: string) => void;
  onSelectProviderAndModel?: (provider: string, modelId: string) => void;
  thinkingOptions?: AgentControlOption[];
  selectedThinkingOptionId?: string;
  onSelectThinkingOption?: (thinkingOptionId: string) => void;
  disabled?: boolean;
  isModelLoading?: boolean;
  modelSelectorProviders?: ProviderSelectorProvider[];
  agentProfiles?: AgentProfilePicker | null;
  onApplyAgentProfile?: (profileId: string) => void;
  onEditAgentProfiles?: () => void;
  onCreateAgentProfile?: (seed: AgentProfileSeed) => void;
  onEditAgentProfile?: (profileId: string) => void;
  features?: AgentFeature[];
  onSetFeature?: (featureId: string, value: unknown) => void;
  onDropdownClose?: () => void;
  onModelSelectorOpen?: () => void;
  onRetryModelProvider?: (provider: AgentProvider) => void;
  isRetryingModelProvider?: boolean;
  modeControl?: AgentModeControlValue | null;
  modelSelectorServerId?: string | null;
  isCompactLayout?: boolean;
}

export interface DraftAgentControlsProps {
  project?: DraftAgentProfileControls["project"];
  selectedProfileId?: string;
  /** The owner chose this draft's account (a press in the menu); start effects stand aside. */
  accountChosenByOwner?: boolean;
  settingsChanged?: boolean;
  readyProviders?: readonly string[];
  loadingProviders?: readonly string[];
  providerDefinitions: AgentProviderDefinition[];
  selectedProvider: AgentProvider | null;
  modeOptions: AgentMode[];
  selectedMode: string;
  onSelectMode: (modeId: string) => void;
  models: AgentModelDefinition[];
  selectedModel: string;
  onSelectModel: (modelId: string) => void;
  isModelLoading: boolean;
  modelSelectorProviders: ProviderSelectorProvider[];
  isAllModelsLoading: boolean;
  onSelectProviderAndModel: (provider: AgentProvider, modelId: string) => void;
  thinkingOptions: NonNullable<AgentModelDefinition["thinkingOptions"]>;
  selectedThinkingOptionId: string;
  onSelectThinkingOption: (thinkingOptionId: string) => void;
  onApplyAgentProfile: DraftAgentProfileControls["applyProfile"];
  onSelectEnvironment?: DraftAgentProfileControls["selectEnvironment"];
  features?: AgentFeature[];
  onSetFeature?: (featureId: string, value: unknown) => void;
  onDropdownClose?: () => void;
  onModelSelectorOpen?: () => void;
  onRetryModelProvider?: (provider: AgentProvider) => void;
  isRetryingModelProvider?: boolean;
  disabled?: boolean;
  modelSelectorServerId?: string | null;
  workingDir?: string;
  isCompactLayout?: boolean;
}

interface AgentControlsProps {
  agentId: string;
  serverId: string;
  onDropdownClose?: () => void;
  isCompactLayout?: boolean;
}

function AgentControlCommandCenterRegistration({
  sourceId,
  enabled,
  controls,
}: {
  sourceId: string;
  enabled: boolean;
  controls: AgentControlCommandCenterSource;
}) {
  const { isActiveComposer } = useComposerKeyboardScope();
  useAgentControlCommandCenterActions({
    sourceId,
    enabled: enabled && isActiveComposer,
    controls,
  });
  return null;
}

function findOptionLabel(
  options: AgentControlOption[] | undefined,
  selectedId: string | undefined,
  fallback: string,
) {
  if (!options || options.length === 0) {
    return fallback;
  }
  const selected = options.find((option) => option.id === selectedId);
  return selected?.label ?? fallback;
}

function getModeProviderDefinitions(modeControl: AgentModeControlValue | null) {
  return modeControl?.providerDefinitions ?? EMPTY_AGENT_PROVIDER_DEFINITIONS;
}

function getFeatureIconColor(
  feature: AgentFeature,
  palette: {
    blue: { 400: string };
    green: { 400: string };
    yellow: { 400: string };
  },
  foregroundMuted: string,
): string {
  if (!isFeatureActive(feature)) {
    return foregroundMuted;
  }

  switch (getFeatureHighlightColor(feature.id)) {
    case "blue":
      return palette.blue[400];
    case "green":
      return palette.green[400];
    case "yellow":
      return palette.yellow[400];
    default:
      return foregroundMuted;
  }
}

type ActiveSheet = "thinking" | "features" | null;

function resolveHasAnyControl({
  providerOptions,
  canSelectModel,
  thinkingOptions,
  features,
  hasMode,
}: {
  providerOptions: AgentControlOption[] | undefined;
  canSelectModel: boolean;
  thinkingOptions: AgentControlOption[] | undefined;
  features: AgentFeature[] | undefined;
  hasMode: boolean;
}) {
  return (
    Boolean(providerOptions?.length) ||
    canSelectModel ||
    Boolean(thinkingOptions?.length) ||
    Boolean(features?.length) ||
    hasMode
  );
}

function toComboboxOptions(options: AgentControlOption[] | undefined): ComboboxOption[] {
  return (options ?? []).map((o) => ({ id: o.id, label: o.label }));
}

function toThinkingControlOptions(options: AgentControlOption[] | undefined): AgentControlOption[] {
  return (options ?? []).map((option) => ({
    id: option.id,
    label: formatThinkingOptionLabel(option),
  }));
}

/**
 * The picker's edit shortcut. Agent profiles are host config, so it lands on the
 * host settings section that owns the list.
 */
function useEditAgentProfilesNavigation(
  serverId: string | null,
  isSupported: boolean,
): (() => void) | undefined {
  const handleEdit = useCallback(() => {
    if (!serverId) return;
    // On an installation, profiles have one home: Settings › Profiles, the shared list.
    router.push(
      readExecutionInstallation()
        ? buildSettingsSectionRoute("profiles")
        : buildSettingsHostSectionRoute(serverId, "providers"),
    );
  }, [serverId]);
  return serverId && isSupported ? handleEdit : undefined;
}

function resolveAgentProfileEditorActions(
  isSupported: boolean,
  editor: AgentProfileEditorControls,
): {
  create?: (seed: AgentProfileSeed) => void;
  edit?: (profileId: string) => void;
} {
  if (!isSupported) {
    return {};
  }
  return {
    create: editor.openCreateFromModel,
    edit: editor.openEdit,
  };
}

function openAccountOrderSettings(familyId: string) {
  router.push(buildProviderSettingsRoute(familyId));
}

function buildFallbackModelSelectorProviders(
  provider: string,
  modelOptions: AgentControlOption[] | undefined,
): ProviderSelectorProvider[] {
  if (!modelOptions || modelOptions.length === 0) {
    return [];
  }
  return [
    {
      id: provider,
      label: provider,
      modelSelection: {
        kind: "models",
        rows: modelOptions.map((option) => ({
          favoriteKey: `${provider}:${option.id}`,
          provider,
          providerLabel: provider,
          modelId: option.id,
          modelLabel: option.label,
        })),
      },
    },
  ];
}

function makeBadgePressableStyle(
  baseStyle: StyleProp<ViewStyle>,
  disabledStyle: StyleProp<ViewStyle>,
  disabled: boolean,
  isOpen: boolean,
) {
  return ({ pressed }: PressableStateCallbackType) => [
    baseStyle,
    // CSS hover outranks the pressed and open fills, so leave it out while either shows.
    !pressed && !isOpen && !disabled && styles.modeBadgeHoverable,
    (pressed || isOpen) && styles.modeBadgePressed,
    disabled && disabledStyle,
  ];
}

function pickSheetModel({
  nextProviderId,
  modelId,
  currentProvider,
  onSelectProviderAndModel,
  onSelectProvider,
  onSelectModel,
}: {
  nextProviderId: string;
  modelId: string;
  currentProvider: string;
  onSelectProviderAndModel?: (provider: string, modelId: string) => void;
  onSelectProvider?: (providerId: string) => void;
  onSelectModel?: (modelId: string) => void;
}) {
  if (onSelectProviderAndModel) {
    onSelectProviderAndModel(nextProviderId, modelId);
    return;
  }
  if (nextProviderId !== currentProvider) {
    onSelectProvider?.(nextProviderId);
  }
  onSelectModel?.(modelId);
}

function pickDesktopModel({
  nextProviderId,
  modelId,
  currentProvider,
  onSelectModel,
  onSelectProviderAndModel,
}: {
  nextProviderId: string;
  modelId: string;
  currentProvider: string;
  onSelectModel?: (modelId: string) => void;
  onSelectProviderAndModel?: (provider: string, modelId: string) => void;
}) {
  if (onSelectProviderAndModel) {
    onSelectProviderAndModel(nextProviderId, modelId);
    return;
  }
  if (nextProviderId === currentProvider) {
    onSelectModel?.(modelId);
  }
}

type AgentControlsSlice = {
  provider: string;
  cwd: string | null;
  currentModeId: string | null;
  runtimeModelId: string | null;
  model: string | null | undefined;
  features: AgentFeature[] | undefined;
  runtimeThinkingOptionId: string | null;
  thinkingOptionId: string | null | undefined;
  defaultModelId: string | undefined;
  supportsDefaultModel: boolean;
  lastUsage: unknown;
} | null;

/** Which of the thread's settings the caption marks as defaults. */
function agentSettingDefaults(
  agent: AgentControlsSlice,
  activeModelId: string | null,
  models: readonly AgentModelDefinition[] | null,
) {
  if (!agent) return { modelIsDefault: false, reasoningIsDefault: false };
  const catalogDefaultModelId = models?.find((model) => model.isDefault)?.id ?? null;
  return resolveSettingDefaults({ ...agent, activeModelId, catalogDefaultModelId });
}

function selectAgentControlsSlice(
  state: ReturnType<typeof useSessionStore.getState>,
  serverId: string,
  agentId: string,
): AgentControlsSlice {
  const currentAgent = state.sessions[serverId]?.agents?.get(agentId) ?? null;
  if (!currentAgent) {
    return null;
  }
  return {
    provider: currentAgent.provider,
    cwd: currentAgent.cwd,
    currentModeId: currentAgent.currentModeId,
    runtimeModelId: currentAgent.runtimeInfo?.model ?? null,
    model: currentAgent.model,
    features: currentAgent.features,
    runtimeThinkingOptionId: currentAgent.runtimeInfo?.thinkingOptionId ?? null,
    thinkingOptionId: currentAgent.thinkingOptionId,
    defaultModelId: currentAgent.defaultModelId,
    supportsDefaultModel:
      state.sessions[serverId]?.serverInfo?.features?.agentDefaultModel === true,
    lastUsage: currentAgent.lastUsage,
  };
}

function resolveSnapshotSelectedEntry(
  snapshotEntries: ReturnType<typeof useProvidersSnapshot>["entries"],
  agentProvider: string | undefined,
) {
  if (!snapshotEntries || !agentProvider) {
    return null;
  }
  return snapshotEntries.find((e) => e.provider === agentProvider) ?? null;
}

function threadProfileSettings(
  agent: NonNullable<AgentControlsSlice>,
  entry: ReturnType<typeof resolveSnapshotSelectedEntry>,
) {
  return {
    entry,
    model: agent.runtimeModelId ?? agent.model,
    thinkingOptionId: agent.runtimeThinkingOptionId ?? agent.thinkingOptionId,
    configuredModel: agent.model,
    configuredThinkingOptionId: agent.thinkingOptionId,
    features: agent.features,
  };
}

function resolveSnapshotModeIds(
  entry: ReturnType<typeof resolveSnapshotSelectedEntry>,
): string[] | null {
  if (entry?.status !== "ready" || !entry.modes) {
    return null;
  }
  return entry.modes.map((mode) => mode.id);
}

function buildAgentProviderDefinitions(
  agentProvider: string | undefined,
  snapshotEntries: ReturnType<typeof useProvidersSnapshot>["entries"],
): AgentProviderDefinition[] {
  const definition = agentProvider
    ? resolveProviderDefinition(agentProvider, snapshotEntries)
    : undefined;
  return definition ? [definition] : [];
}

function buildAgentProviderModels(
  agentProvider: string | undefined,
  models: AgentModelDefinition[] | null,
): Map<string, AgentModelDefinition[]> {
  const map = new Map<string, AgentModelDefinition[]>();
  if (agentProvider && models) {
    map.set(agentProvider, models);
  }
  return map;
}

function buildOpenChangeHandler(
  selector: AgentControlSelector,
  setOpenSelector: (next: AgentControlSelector | null) => void,
  onDropdownClose?: () => void,
) {
  return (nextOpen: boolean) => {
    setOpenSelector(nextOpen ? selector : null);
    if (!nextOpen) {
      onDropdownClose?.();
    }
  };
}

function ControlledAgentControls({
  provider,
  providerOptions,
  selectedProviderId,
  onSelectProvider,
  modelOptions,
  selectedModelId,
  onSelectModel,
  onSelectProviderAndModel,
  thinkingOptions,
  selectedThinkingOptionId,
  onSelectThinkingOption,
  disabled = false,
  isModelLoading = false,
  modelSelectorProviders,
  agentProfiles = null,
  onApplyAgentProfile,
  onEditAgentProfiles,
  onCreateAgentProfile,
  onEditAgentProfile,
  features,
  onSetFeature,
  onDropdownClose,
  onModelSelectorOpen,
  onRetryModelProvider,
  isRetryingModelProvider = false,
  modeControl,
  modelSelectorServerId = null,
  isCompactLayout,
}: ControlledAgentControlsProps) {
  const { theme } = useUnistyles();
  const { t } = useTranslation();
  const isCompactFormFactor = useIsCompactFormFactor();
  const isCompact = isCompactLayout ?? isCompactFormFactor;
  const { fontScale } = useWindowDimensions();
  const [activeSheet, setActiveSheet] = useState<ActiveSheet>(null);
  const [openSelector, setOpenSelector] = useState<AgentControlSelector | null>(null);
  const initialDensity: ComposerControlDensity = isCompact ? "tight" : "full";
  const [density, setDensity] = useState<ComposerControlDensity>(initialDensity);
  const densityRef = useRef<ComposerControlDensity>(initialDensity);
  const availableWidthRef = useRef(0);

  const providerAnchorRef = useRef<View>(null);
  const _modelAnchorRef = useRef<View>(null);
  const thinkingAnchorRef = useRef<View>(null);

  const canSelectProvider = Boolean(
    onSelectProvider && providerOptions && providerOptions.length > 0,
  );
  const canSelectModel = Boolean(onSelectModel);
  const canSelectThinking = Boolean(
    onSelectThinkingOption && thinkingOptions && thinkingOptions.length > 0,
  );

  const displayProvider = findOptionLabel(
    providerOptions,
    selectedProviderId,
    t("agentControls.provider.fallback"),
  );
  const formattedThinkingOptions = useMemo(
    () => toThinkingControlOptions(thinkingOptions),
    [thinkingOptions],
  );
  const displayThinking = findOptionLabel(
    formattedThinkingOptions,
    selectedThinkingOptionId,
    formattedThinkingOptions[0]?.label ?? t("agentControls.thinking.unknown"),
  );

  const hasAnyControl = resolveHasAnyControl({
    providerOptions,
    canSelectModel,
    thinkingOptions,
    features,
    hasMode: modeControl !== null && modeControl !== undefined,
  });
  const featureControls = useMemo(
    () =>
      (features ?? []).map((feature) => {
        if (feature.type === "toggle") return { type: "toggle" as const };
        const selectedOption = feature.options.find((option) => option.id === feature.value);
        return {
          type: "select" as const,
          label: selectedOption?.label ?? feature.label,
        };
      }),
    [features],
  );
  const controlPresence = useMemo(
    () => ({
      hasModel: canSelectModel,
      hasThinking: canSelectThinking,
      hasMode: modeControl !== null && modeControl !== undefined,
      features: featureControls,
      fontScale,
    }),
    [canSelectModel, canSelectThinking, featureControls, fontScale, modeControl],
  );
  const presentation = useMemo(() => resolveComposerControlPresentation(density), [density]);
  const layoutContextValue = useMemo(
    () => ({
      glyphSize: resolveComposerToolbarGlyphSize(isNative ? "native" : "web"),
      presentation,
    }),
    [presentation],
  );

  const updateDensityForWidth = useCallback(
    (availableWidth: number) => {
      const nextDensity = resolveComposerControlDensity({
        availableWidth,
        currentDensity: densityRef.current,
        controls: controlPresence,
      });
      if (nextDensity === densityRef.current) return;
      densityRef.current = nextDensity;
      setDensity(nextDensity);
    },
    [controlPresence],
  );

  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const availableWidth = readMeasuredWidth(event);
      if (availableWidth === null) return;
      availableWidthRef.current = availableWidth;
      updateDensityForWidth(availableWidth);
    },
    [updateDensityForWidth],
  );

  useEffect(() => {
    if (availableWidthRef.current > 0) {
      updateDensityForWidth(availableWidthRef.current);
    }
  }, [updateDensityForWidth]);

  const modelDisabled = disabled;

  const comboboxProviderOptions = useMemo<ComboboxOption[]>(
    () => toComboboxOptions(providerOptions),
    [providerOptions],
  );
  const fallbackModelSelectorProviders = useMemo(
    () => buildFallbackModelSelectorProviders(provider, modelOptions),
    [modelOptions, provider],
  );
  const effectiveModelSelectorProviders = modelSelectorProviders ?? fallbackModelSelectorProviders;
  const comboboxThinkingOptions = useMemo<ComboboxOption[]>(
    () => toComboboxOptions(formattedThinkingOptions),
    [formattedThinkingOptions],
  );

  const renderThinkingOption = useCallback(
    (args: { option: ComboboxOption; selected: boolean; active: boolean; onPress: () => void }) => (
      <ThinkingComboboxOption
        option={args.option}
        selected={args.selected}
        active={args.active}
        onPress={args.onPress}
        iconColor={theme.colors.foreground}
      />
    ),
    [theme.colors.foreground],
  );

  const handleOpenChange = useCallback(
    (selector: AgentControlSelector) =>
      buildOpenChangeHandler(selector, setOpenSelector, onDropdownClose),
    [onDropdownClose],
  );
  const handleSheetOpenChange = useCallback(
    (selector: AgentControlSelector) => (nextOpen: boolean) => {
      setOpenSelector(nextOpen ? selector : null);
    },
    [],
  );

  const handleProviderPress = useCallback(() => {
    handleOpenChange("provider")(openSelector !== "provider");
  }, [handleOpenChange, openSelector]);

  const handleThinkingPress = useCallback(() => {
    handleOpenChange("thinking")(openSelector !== "thinking");
  }, [handleOpenChange, openSelector]);

  const handleProviderOpenChange = useMemo(() => handleOpenChange("provider"), [handleOpenChange]);
  const handleThinkingOpenChange = useMemo(() => handleOpenChange("thinking"), [handleOpenChange]);

  const handleProviderSelect = useCallback(
    (id: string) => onSelectProvider?.(id),
    [onSelectProvider],
  );
  const handleThinkingSelect = useCallback(
    (id: string) => onSelectThinkingOption?.(id),
    [onSelectThinkingOption],
  );

  const handleDesktopModelSelect = useCallback(
    (nextProviderId: string, modelId: string) => {
      pickDesktopModel({
        nextProviderId,
        modelId,
        currentProvider: provider,
        onSelectModel,
        onSelectProviderAndModel,
      });
    },
    [onSelectModel, onSelectProviderAndModel, provider],
  );

  const providerPressableStyle = useMemo(
    () =>
      makeBadgePressableStyle(
        styles.modeBadge,
        styles.disabledBadge,
        disabled || !canSelectProvider,
        openSelector === "provider",
      ),
    [canSelectProvider, disabled, openSelector],
  );

  const handleOpenSheet = useCallback((sheet: Exclude<ActiveSheet, null>) => {
    Keyboard.dismiss();
    setActiveSheet(sheet);
  }, []);

  const handleCloseSheet = useCallback(() => {
    setActiveSheet(null);
    if (!isCompact) onDropdownClose?.();
  }, [isCompact, onDropdownClose]);

  const handleSelectThinkingAndClose = useCallback(
    (thinkingOptionId: string) => {
      onSelectThinkingOption?.(thinkingOptionId);
      setActiveSheet(null);
    },
    [onSelectThinkingOption],
  );

  const handleSheetModelSelect = useCallback(
    (nextProviderId: string, modelId: string) => {
      pickSheetModel({
        nextProviderId,
        modelId,
        currentProvider: provider,
        onSelectProviderAndModel,
        onSelectProvider,
        onSelectModel,
      });
    },
    [onSelectModel, onSelectProvider, onSelectProviderAndModel, provider],
  );

  if (!hasAnyControl) {
    return null;
  }

  return (
    <ComposerControlLayoutProvider value={layoutContextValue}>
      <View style={styles.container} onLayout={handleLayout}>
        {!isCompact ? (
          <DesktopAgentControlsContent
            provider={provider}
            providerOptions={providerOptions}
            selectedProviderId={selectedProviderId}
            modelOptions={modelOptions}
            selectedModelId={selectedModelId}
            thinkingOptions={formattedThinkingOptions}
            selectedThinkingOptionId={selectedThinkingOptionId}
            features={features}
            onSetFeature={onSetFeature}
            onApplyAgentProfile={onApplyAgentProfile}
            onEditAgentProfiles={onEditAgentProfiles}
            onCreateAgentProfile={onCreateAgentProfile}
            onEditAgentProfile={onEditAgentProfile}
            onDropdownClose={onDropdownClose}
            onModelSelectorOpen={onModelSelectorOpen}
            onRetryModelProvider={onRetryModelProvider}
            isRetryingModelProvider={isRetryingModelProvider}
            agentProfiles={agentProfiles}
            disabled={disabled}
            isModelLoading={isModelLoading}
            canSelectProvider={canSelectProvider}
            canSelectModel={canSelectModel}
            canSelectThinking={canSelectThinking}
            modelSelectorProviders={effectiveModelSelectorProviders}
            modelDisabled={modelDisabled}
            comboboxProviderOptions={comboboxProviderOptions}
            comboboxThinkingOptions={comboboxThinkingOptions}
            displayProvider={displayProvider}
            displayThinking={displayThinking}
            openSelector={openSelector}
            providerAnchorRef={providerAnchorRef}
            thinkingAnchorRef={thinkingAnchorRef}
            providerPressableStyle={providerPressableStyle}
            handleProviderPress={handleProviderPress}
            handleThinkingPress={handleThinkingPress}
            handleProviderSelect={handleProviderSelect}
            handleThinkingSelect={handleThinkingSelect}
            handleDesktopModelSelect={handleDesktopModelSelect}
            handleProviderOpenChange={handleProviderOpenChange}
            handleThinkingOpenChange={handleThinkingOpenChange}
            handleOpenChange={handleOpenChange}
            handleNestedOpenChange={handleSheetOpenChange}
            renderThinkingOption={renderThinkingOption}
            modeControl={modeControl}
            presentation={presentation}
            glyphSize={layoutContextValue.glyphSize}
            activeSheet={activeSheet}
            handleOpenSheet={handleOpenSheet}
            handleCloseSheet={handleCloseSheet}
            modelSelectorServerId={modelSelectorServerId}
          />
        ) : (
          <SheetAgentControlsContent
            provider={provider}
            selectedModelId={selectedModelId}
            selectedThinkingOptionId={selectedThinkingOptionId}
            features={features}
            onSetFeature={onSetFeature}
            onApplyAgentProfile={onApplyAgentProfile}
            onEditAgentProfiles={onEditAgentProfiles}
            onCreateAgentProfile={onCreateAgentProfile}
            onEditAgentProfile={onEditAgentProfile}
            onDropdownClose={onDropdownClose}
            onModelSelectorOpen={onModelSelectorOpen}
            onRetryModelProvider={onRetryModelProvider}
            isRetryingModelProvider={isRetryingModelProvider}
            agentProfiles={agentProfiles}
            disabled={disabled}
            isModelLoading={isModelLoading}
            canSelectModel={canSelectModel}
            canSelectThinking={canSelectThinking}
            modelSelectorProviders={effectiveModelSelectorProviders}
            modelDisabled={modelDisabled}
            comboboxThinkingOptions={comboboxThinkingOptions}
            openSelector={openSelector}
            displayThinking={displayThinking}
            activeSheet={activeSheet}
            handleOpenSheet={handleOpenSheet}
            handleCloseSheet={handleCloseSheet}
            handleSheetModelSelect={handleSheetModelSelect}
            handleSelectThinkingAndClose={handleSelectThinkingAndClose}
            handleOpenChange={handleSheetOpenChange}
            renderThinkingOption={renderThinkingOption}
            modeControl={modeControl}
            glyphSize={layoutContextValue.glyphSize}
            modelSelectorServerId={modelSelectorServerId}
            canSwitchProvider={Boolean(onSelectProviderAndModel)}
          />
        )}
      </View>
    </ComposerControlLayoutProvider>
  );
}

interface DesktopAgentControlsContentProps {
  provider: string;
  providerOptions?: AgentControlOption[];
  selectedProviderId?: string;
  modelOptions?: AgentControlOption[];
  selectedModelId?: string;
  thinkingOptions?: AgentControlOption[];
  selectedThinkingOptionId?: string;
  features?: AgentFeature[];
  onSetFeature?: (featureId: string, value: unknown) => void;
  onApplyAgentProfile?: (profileId: string) => void;
  onEditAgentProfiles?: () => void;
  onCreateAgentProfile?: (seed: AgentProfileSeed) => void;
  onEditAgentProfile?: (profileId: string) => void;
  onDropdownClose?: () => void;
  onModelSelectorOpen?: () => void;
  onRetryModelProvider?: (provider: AgentProvider) => void;
  isRetryingModelProvider: boolean;
  agentProfiles: AgentProfilePicker | null;
  disabled: boolean;
  isModelLoading: boolean;
  canSelectProvider: boolean;
  canSelectModel: boolean;
  canSelectThinking: boolean;
  modelSelectorProviders: ProviderSelectorProvider[];
  modelDisabled: boolean;
  comboboxProviderOptions: ComboboxOption[];
  comboboxThinkingOptions: ComboboxOption[];
  displayProvider: string;
  displayThinking: string;
  openSelector: AgentControlSelector | null;
  providerAnchorRef: RefObject<View | null>;
  thinkingAnchorRef: RefObject<View | null>;
  providerPressableStyle: (state: PressableStateCallbackType) => StyleProp<ViewStyle>;
  handleProviderPress: () => void;
  handleThinkingPress: () => void;
  handleProviderSelect: (id: string) => void;
  handleThinkingSelect: (id: string) => void;
  handleDesktopModelSelect: (providerId: string, modelId: string) => void;
  handleProviderOpenChange: (open: boolean) => void;
  handleThinkingOpenChange: (open: boolean) => void;
  handleOpenChange: (selector: AgentControlSelector) => (nextOpen: boolean) => void;
  handleNestedOpenChange: (selector: AgentControlSelector) => (nextOpen: boolean) => void;
  renderThinkingOption: (args: {
    option: ComboboxOption;
    selected: boolean;
    active: boolean;
    onPress: () => void;
  }) => ReactElement;
  modeControl?: AgentModeControlValue | null;
  presentation: ComposerControlPresentation;
  glyphSize: number;
  activeSheet: ActiveSheet;
  handleOpenSheet: (sheet: Exclude<ActiveSheet, null>) => void;
  handleCloseSheet: () => void;
  modelSelectorServerId: string | null;
}

const DESKTOP_SEARCH_THRESHOLD = 6;

function DesktopAgentControlsContent(props: DesktopAgentControlsContentProps) {
  const { theme } = useUnistyles();
  const { t } = useTranslation();
  const {
    provider,
    providerOptions,
    selectedProviderId,
    selectedModelId,
    thinkingOptions,
    selectedThinkingOptionId,
    features,
    onSetFeature,
    onApplyAgentProfile,
    onEditAgentProfiles,
    onCreateAgentProfile,
    onEditAgentProfile,
    onDropdownClose,
    onModelSelectorOpen,
    onRetryModelProvider,
    isRetryingModelProvider,
    agentProfiles,
    disabled,
    isModelLoading,
    canSelectProvider,
    canSelectModel,
    canSelectThinking,
    modelSelectorProviders,
    modelDisabled,
    comboboxProviderOptions,
    comboboxThinkingOptions,
    displayProvider,
    displayThinking,
    openSelector,
    providerAnchorRef,
    thinkingAnchorRef,
    providerPressableStyle,
    handleProviderPress,
    handleThinkingPress,
    handleProviderSelect,
    handleThinkingSelect,
    handleDesktopModelSelect,
    handleProviderOpenChange,
    handleThinkingOpenChange,
    handleOpenChange,
    handleNestedOpenChange,
    renderThinkingOption,
    modeControl,
    presentation,
    glyphSize,
    activeSheet,
    handleOpenSheet,
    handleCloseSheet,
    modelSelectorServerId,
  } = props;
  const modelToolbar = useMemo(
    () => ({ glyphSize, showCaret: presentation.showCarets }),
    [glyphSize, presentation.showCarets],
  );
  const featuresSheetHeader = useMemo<SheetHeader>(
    () => ({ title: t("agentControls.features.title") }),
    [t],
  );
  const handleOpenFeatures = useCallback(() => handleOpenSheet("features"), [handleOpenSheet]);
  return (
    <>
      {providerOptions && providerOptions.length > 0 ? (
        <>
          <ComboboxTrigger
            ref={providerAnchorRef}
            collapsable={false}
            disabled={disabled || !canSelectProvider}
            onPress={handleProviderPress}
            style={providerPressableStyle}
            accessibilityRole="button"
            accessibilityLabel={t("agentControls.provider.select")}
            testID="agent-provider-selector"
          >
            <Text style={styles.modeBadgeText}>{displayProvider}</Text>
          </ComboboxTrigger>
          <Combobox
            options={comboboxProviderOptions}
            value={selectedProviderId ?? ""}
            onSelect={handleProviderSelect}
            searchable={comboboxProviderOptions.length > DESKTOP_SEARCH_THRESHOLD}
            open={openSelector === "provider"}
            onOpenChange={handleProviderOpenChange}
            anchorRef={providerAnchorRef}
            desktopPlacement="top-start"
          />
        </>
      ) : null}

      {canSelectModel ? (
        <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
          <TooltipTrigger asChild triggerRefProp="ref">
            <View style={styles.modelControl}>
              <CombinedModelSelector
                providers={modelSelectorProviders}
                selectedProvider={provider}
                selectedModel={selectedModelId ?? ""}
                onSelect={handleDesktopModelSelect}
                profiles={agentProfiles}
                onApplyProfile={onApplyAgentProfile}
                onEditProfiles={onEditAgentProfiles}
                onCreateProfile={onCreateAgentProfile}
                onEditProfile={onEditAgentProfile}
                isLoading={isModelLoading}
                disabled={modelDisabled}
                onOpen={onModelSelectorOpen}
                onClose={onDropdownClose}
                onRetryProvider={onRetryModelProvider}
                isRetryingProvider={isRetryingModelProvider}
                serverId={modelSelectorServerId}
                desktopPlacement="top-start"
                desktopMinWidth={360}
                toolbar={modelToolbar}
              />
            </View>
          </TooltipTrigger>
          <TooltipContent side="top" align="center" offset={8}>
            <Text style={styles.tooltipText}>{t(getAgentControlHintKey("model"))}</Text>
          </TooltipContent>
        </Tooltip>
      ) : null}

      {thinkingOptions && thinkingOptions.length > 0 ? (
        <>
          <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
            <TooltipTrigger asChild triggerRefProp="ref">
              <AgentControlTrigger
                ref={thinkingAnchorRef}
                icon={ThinkingIcon}
                surface="toolbar"
                label={t("agentControls.thinking.title")}
                value={displayThinking}
                showToolbarLabel={presentation.showThinkingLabel}
                showCaret={presentation.showCarets}
                open={openSelector === "thinking"}
                disabled={disabled || !canSelectThinking}
                onPress={handleThinkingPress}
                accessibilityLabel={t("agentControls.thinking.selectWithValue", {
                  value: displayThinking,
                })}
                testID="agent-thinking-selector"
              />
            </TooltipTrigger>
            <TooltipContent side="top" align="center" offset={8}>
              <Text style={styles.tooltipText}>{t(getAgentControlHintKey("thinking"))}</Text>
            </TooltipContent>
          </Tooltip>
          <Combobox
            options={comboboxThinkingOptions}
            value={selectedThinkingOptionId ?? ""}
            onSelect={handleThinkingSelect}
            searchable={comboboxThinkingOptions.length > DESKTOP_SEARCH_THRESHOLD}
            open={openSelector === "thinking"}
            onOpenChange={handleThinkingOpenChange}
            anchorRef={thinkingAnchorRef}
            desktopPlacement="top-start"
            desktopMinWidth={200}
            renderOption={renderThinkingOption}
          />
        </>
      ) : null}

      {modeControl ? <AgentModeControl {...modeControl} onClose={onDropdownClose} /> : null}

      {presentation.aggregateFeatures && features?.length ? (
        <>
          <Pressable
            onPress={handleOpenFeatures}
            disabled={disabled}
            style={styles.modeIconBadge}
            accessibilityRole="button"
            accessibilityLabel={t("agentControls.features.open")}
            testID="agent-controls-features"
          >
            <ComposerToolbarGlyph size={glyphSize}>
              <Settings2 size={glyphSize} color={theme.colors.foregroundMuted} />
            </ComposerToolbarGlyph>
          </Pressable>
          <AdaptiveModalSheet
            header={featuresSheetHeader}
            visible={activeSheet === "features"}
            onClose={handleCloseSheet}
            testID="agent-features-sheet"
          >
            {features.map((feature) => (
              <SheetFeatureItem
                key={`feature-${feature.id}`}
                feature={feature}
                disabled={disabled}
                openSelector={openSelector}
                handleOpenChange={handleNestedOpenChange}
                onSetFeature={onSetFeature}
              />
            ))}
          </AdaptiveModalSheet>
        </>
      ) : (
        features?.map((feature) => (
          <DesktopFeatureItem
            key={`feature-${feature.id}`}
            feature={feature}
            disabled={disabled}
            openSelector={openSelector}
            handleOpenChange={handleOpenChange}
            onSetFeature={onSetFeature}
            onActionComplete={onDropdownClose}
          />
        ))
      )}
    </>
  );
}

interface SheetAgentControlsContentProps {
  provider: string;
  selectedModelId?: string;
  selectedThinkingOptionId?: string;
  features?: AgentFeature[];
  onSetFeature?: (featureId: string, value: unknown) => void;
  onApplyAgentProfile?: (profileId: string) => void;
  onEditAgentProfiles?: () => void;
  onCreateAgentProfile?: (seed: AgentProfileSeed) => void;
  onEditAgentProfile?: (profileId: string) => void;
  onDropdownClose?: () => void;
  onModelSelectorOpen?: () => void;
  onRetryModelProvider?: (provider: AgentProvider) => void;
  isRetryingModelProvider: boolean;
  agentProfiles: AgentProfilePicker | null;
  disabled: boolean;
  isModelLoading: boolean;
  canSelectModel: boolean;
  canSelectThinking: boolean;
  modelSelectorProviders: ProviderSelectorProvider[];
  modelDisabled: boolean;
  comboboxThinkingOptions: ComboboxOption[];
  openSelector: AgentControlSelector | null;
  displayThinking: string;
  activeSheet: ActiveSheet;
  handleOpenSheet: (sheet: Exclude<ActiveSheet, null>) => void;
  handleCloseSheet: () => void;
  handleSheetModelSelect: (providerId: string, modelId: string) => void;
  handleSelectThinkingAndClose: (thinkingOptionId: string) => void;
  handleOpenChange: (selector: AgentControlSelector) => (nextOpen: boolean) => void;
  renderThinkingOption: (args: {
    option: ComboboxOption;
    selected: boolean;
    active: boolean;
    onPress: () => void;
  }) => ReactElement;
  modeControl?: AgentModeControlValue | null;
  glyphSize: number;
  modelSelectorServerId: string | null;
  canSwitchProvider: boolean;
}

function SheetAgentControlsContent(props: SheetAgentControlsContentProps) {
  const { t } = useTranslation();
  const {
    provider,
    selectedModelId,
    selectedThinkingOptionId,
    features,
    onSetFeature,
    onApplyAgentProfile,
    onEditAgentProfiles,
    onCreateAgentProfile,
    onEditAgentProfile,
    onDropdownClose,
    onModelSelectorOpen,
    onRetryModelProvider,
    isRetryingModelProvider,
    agentProfiles,
    disabled,
    isModelLoading,
    canSelectModel,
    canSelectThinking,
    modelSelectorProviders,
    modelDisabled,
    comboboxThinkingOptions,
    openSelector,
    displayThinking,
    activeSheet,
    handleOpenSheet,
    handleCloseSheet,
    handleSheetModelSelect,
    handleSelectThinkingAndClose,
    handleOpenChange,
    renderThinkingOption,
    modeControl,
    glyphSize,
    modelSelectorServerId,
    canSwitchProvider,
  } = props;

  const thinkingAnchorRef = useRef<View | null>(null);

  const hasThinking = comboboxThinkingOptions.length > 0;

  const handleOpenThinking = useCallback(() => handleOpenSheet("thinking"), [handleOpenSheet]);
  const handleThinkingSheetOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen) {
        handleOpenSheet("thinking");
      } else {
        handleCloseSheet();
      }
    },
    [handleCloseSheet, handleOpenSheet],
  );

  const sheetControls = (
    <View style={styles.combinedSheetControls} testID="agent-controls-combined-sheet-controls">
      {hasThinking ? (
        <>
          <AgentControlTrigger
            ref={thinkingAnchorRef}
            icon={ThinkingIcon}
            surface="sheet"
            label={t("agentControls.thinking.title")}
            value={displayThinking}
            open={activeSheet === "thinking"}
            onPress={handleOpenThinking}
            disabled={disabled || !canSelectThinking}
            accessibilityLabel={t("agentControls.thinking.selectWithValue", {
              value: displayThinking,
            })}
            testID="agent-controls-thinking"
          />
          <Combobox
            options={comboboxThinkingOptions}
            value={selectedThinkingOptionId ?? ""}
            onSelect={handleSelectThinkingAndClose}
            searchable={false}
            title={t("agentControls.thinking.title")}
            open={activeSheet === "thinking"}
            onOpenChange={handleThinkingSheetOpenChange}
            anchorRef={thinkingAnchorRef}
            renderOption={renderThinkingOption}
            presentation="push"
          />
        </>
      ) : null}

      {modeControl ? <AgentModeControl {...modeControl} surface="sheet" /> : null}

      {(features ?? []).map((feature) => (
        <SheetFeatureItem
          key={`feature-${feature.id}`}
          feature={feature}
          disabled={disabled}
          openSelector={openSelector}
          handleOpenChange={handleOpenChange}
          onSetFeature={onSetFeature}
        />
      ))}
    </View>
  );

  return canSelectModel ? (
    <CompactModelSheet
      providers={modelSelectorProviders}
      selectedProvider={provider}
      selectedModel={selectedModelId ?? ""}
      thinkingLabel={hasThinking ? displayThinking : null}
      onSelect={handleSheetModelSelect}
      profiles={agentProfiles}
      onApplyProfile={onApplyAgentProfile}
      onEditProfiles={onEditAgentProfiles}
      onCreateProfile={onCreateAgentProfile}
      onEditProfile={onEditAgentProfile}
      isLoading={isModelLoading}
      disabled={modelDisabled}
      onOpen={onModelSelectorOpen}
      onClose={onDropdownClose}
      onRetryProvider={onRetryModelProvider}
      isRetryingProvider={isRetryingModelProvider}
      serverId={modelSelectorServerId}
      glyphSize={glyphSize}
      canSwitchProvider={canSwitchProvider}
    >
      {sheetControls}
    </CompactModelSheet>
  ) : null;
}

function DesktopFeatureItem({
  feature,
  disabled,
  openSelector,
  handleOpenChange,
  onSetFeature,
  onActionComplete,
}: {
  feature: AgentFeature;
  disabled: boolean;
  openSelector: AgentControlSelector | null;
  handleOpenChange: (selector: AgentControlSelector) => (nextOpen: boolean) => void;
  onSetFeature?: (featureId: string, value: unknown) => void;
  onActionComplete?: () => void;
}) {
  const { theme } = useUnistyles();
  const featureSelector: AgentControlSelector = `feature-${feature.id}`;
  const featureAnchorRef = useRef<View>(null);

  const handleFeatureOpenChange = useMemo(
    () => handleOpenChange(featureSelector),
    [handleOpenChange, featureSelector],
  );
  const handleSelectPress = useCallback(
    () => handleFeatureOpenChange(openSelector !== featureSelector),
    [featureSelector, handleFeatureOpenChange, openSelector],
  );

  const handleTogglePress = useCallback(() => {
    if (feature.type === "toggle") {
      onSetFeature?.(feature.id, !feature.value);
      onActionComplete?.();
    }
  }, [feature, onActionComplete, onSetFeature]);

  const handleSelectOption = useCallback(
    (optionId: string) => {
      onSetFeature?.(feature.id, optionId);
    },
    [feature.id, onSetFeature],
  );
  const comboboxOptions = useMemo<ComboboxOption[]>(
    () =>
      feature.type === "select"
        ? feature.options.map((option) => ({ id: option.id, label: option.label }))
        : [],
    [feature],
  );

  if (feature.type === "toggle") {
    const FeatureIcon = getAgentFeatureIcon(feature.icon);
    return (
      <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
        <TooltipTrigger asChild triggerRefProp="ref">
          <AgentControlTrigger
            icon={FeatureIcon}
            iconColor={getFeatureIconColor(
              feature,
              theme.colors.palette,
              theme.colors.foregroundMuted,
            )}
            surface="toolbar"
            label={feature.label}
            showToolbarLabel={false}
            disabled={disabled}
            onPress={handleTogglePress}
            accessibilityLabel={getFeatureTooltip(feature)}
            testID={`agent-feature-${feature.id}`}
          />
        </TooltipTrigger>
        <TooltipContent side="top" align="center" offset={8}>
          <Text style={styles.tooltipText}>{getFeatureTooltip(feature)}</Text>
        </TooltipContent>
      </Tooltip>
    );
  }

  if (feature.type === "select") {
    const FeatureIcon = getAgentFeatureIcon(feature.icon);
    const selectedOption = feature.options.find((o) => o.id === feature.value);
    const iconOnly = feature.desktopTrigger === "icon";
    const tooltip = iconOnly
      ? `${feature.label}: ${selectedOption?.label ?? feature.label}`
      : getFeatureTooltip(feature);
    return (
      <>
        <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
          <TooltipTrigger asChild triggerRefProp="ref">
            <AgentControlTrigger
              ref={featureAnchorRef}
              icon={FeatureIcon}
              iconColor={getFeatureIconColor(
                feature,
                theme.colors.palette,
                theme.colors.foregroundMuted,
              )}
              surface="toolbar"
              label={feature.label}
              value={selectedOption?.label ?? feature.label}
              showToolbarLabel={!iconOnly}
              open={openSelector === featureSelector}
              disabled={disabled}
              onPress={handleSelectPress}
              accessibilityLabel={tooltip}
              testID={`agent-feature-${feature.id}`}
            />
          </TooltipTrigger>
          <TooltipContent side="top" align="center" offset={8}>
            <Text style={styles.tooltipText}>{tooltip}</Text>
          </TooltipContent>
        </Tooltip>
        <Combobox
          options={comboboxOptions}
          value={String(feature.value)}
          onSelect={handleSelectOption}
          open={openSelector === featureSelector}
          onOpenChange={handleFeatureOpenChange}
          anchorRef={featureAnchorRef}
          desktopPlacement="top-start"
        />
      </>
    );
  }

  return null;
}

function SheetFeatureItem({
  feature,
  disabled,
  openSelector,
  handleOpenChange,
  onSetFeature,
}: {
  feature: AgentFeature;
  disabled: boolean;
  openSelector: AgentControlSelector | null;
  handleOpenChange: (selector: AgentControlSelector) => (nextOpen: boolean) => void;
  onSetFeature?: (featureId: string, value: unknown) => void;
}) {
  const { theme } = useUnistyles();
  const { t } = useTranslation();
  const featureSelector: AgentControlSelector = `feature-${feature.id}`;
  const featureAnchorRef = useRef<View>(null);

  const handleFeatureOpenChange = useMemo(
    () => handleOpenChange(featureSelector),
    [handleOpenChange, featureSelector],
  );
  const handleSelectPress = useCallback(
    () => handleFeatureOpenChange(openSelector !== featureSelector),
    [featureSelector, handleFeatureOpenChange, openSelector],
  );
  const sheetHeader = useMemo<SheetHeader>(() => ({ title: feature.label }), [feature.label]);

  const handleSelectOption = useCallback(
    (optionId: string) => {
      onSetFeature?.(feature.id, feature.type === "toggle" ? optionId === "true" : optionId);
    },
    [feature.id, feature.type, onSetFeature],
  );
  const comboboxOptions = useMemo<ComboboxOption[]>(() => {
    if (feature.type === "select") {
      return feature.options.map((option) => ({ id: option.id, label: option.label }));
    }
    return [
      { id: "true", label: t("agentControls.features.on") },
      { id: "false", label: t("agentControls.features.off") },
    ];
  }, [feature, t]);

  if (feature.type === "toggle") {
    const FeatureIcon = getAgentFeatureIcon(feature.icon);
    return (
      <>
        <AgentControlTrigger
          ref={featureAnchorRef}
          icon={FeatureIcon}
          iconColor={getFeatureIconColor(
            feature,
            theme.colors.palette,
            theme.colors.foregroundMuted,
          )}
          surface="sheet"
          label={feature.label}
          value={feature.value ? t("agentControls.features.on") : t("agentControls.features.off")}
          open={openSelector === featureSelector}
          disabled={disabled}
          onPress={handleSelectPress}
          accessibilityLabel={getFeatureTooltip(feature)}
          testID={`agent-feature-${feature.id}`}
        />
        <Combobox
          options={comboboxOptions}
          value={String(feature.value)}
          onSelect={handleSelectOption}
          open={openSelector === featureSelector}
          onOpenChange={handleFeatureOpenChange}
          anchorRef={featureAnchorRef}
          presentation="push"
          searchable={false}
          header={sheetHeader}
        />
      </>
    );
  }

  if (feature.type === "select") {
    const FeatureIcon = getAgentFeatureIcon(feature.icon);
    const selectedOption = feature.options.find((o) => o.id === feature.value);
    return (
      <>
        <AgentControlTrigger
          ref={featureAnchorRef}
          icon={FeatureIcon}
          iconColor={getFeatureIconColor(
            feature,
            theme.colors.palette,
            theme.colors.foregroundMuted,
          )}
          surface="sheet"
          label={feature.label}
          value={selectedOption?.label ?? feature.label}
          open={openSelector === featureSelector}
          disabled={disabled}
          onPress={handleSelectPress}
          accessibilityLabel={getFeatureTooltip(feature)}
          testID={`agent-feature-${feature.id}`}
        />
        <Combobox
          options={comboboxOptions}
          value={String(feature.value)}
          onSelect={handleSelectOption}
          open={openSelector === featureSelector}
          onOpenChange={handleFeatureOpenChange}
          anchorRef={featureAnchorRef}
          presentation="push"
          header={sheetHeader}
        />
      </>
    );
  }

  return null;
}

function ThinkingComboboxOption({
  option,
  selected,
  active,
  onPress,
  iconColor,
}: {
  option: ComboboxOption;
  selected: boolean;
  active: boolean;
  onPress: () => void;
  iconColor: string;
}) {
  const leadingSlot = useMemo(() => <ThinkingIcon size={16} color={iconColor} />, [iconColor]);
  return (
    <ComboboxItem
      label={option.label}
      selected={selected}
      active={active}
      onPress={onPress}
      leadingSlot={leadingSlot}
    />
  );
}

function AgentProfileOverlays({
  editor,
  picker,
}: {
  editor: ReturnType<typeof useAgentProfileEditor>;
  picker: AgentProfilePicker | null;
}) {
  return (
    <>
      {editor.element}
      {picker?.handoffElement}
    </>
  );
}

function visibleThinkingOptions<T>(options: T[]): T[] | undefined {
  return options.length > 0 ? options : undefined;
}

export const AgentControls = memo(function AgentControls({
  agentId,
  serverId,
  onDropdownClose,
  isCompactLayout,
}: AgentControlsProps) {
  const { updatePreferences } = useFormPreferences();
  const useUnifiedSelector = useHostFeature(serverId, "agentProfileSwitchRoute");
  const { supportsLaunch } = useAgentProfiles(serverId);
  const selectedProfileId = useSessionStore(
    (state) => state.sessions[serverId]?.agents.get(agentId)?.profile?.id,
  );
  const selectedProfileName = useSessionStore(
    (state) => state.sessions[serverId]?.agents.get(agentId)?.profile?.name,
  );
  const isWorkerProfile = useSessionStore((state) =>
    Boolean(state.sessions[serverId]?.agents.get(agentId)?.createdByAgentId),
  );
  const quotaPausedAt = useSessionStore(
    (state) => state.sessions[serverId]?.agents.get(agentId)?.quotaPausedAt,
  );
  const pickerRequested = useIsProfilePickerRequested({ serverId, agentId });
  const agent = useSessionStore(
    useShallow((state) => selectAgentControlsSlice(state, serverId, agentId)),
  );
  const client = useSessionStore((state) => state.sessions[serverId]?.client ?? null);
  const toast = useToast();
  const { control: modeControl, sheet: deleteCheckSheet } = useDeleteCheckEntry(
    serverId,
    agentId,
    useLiveAgentModeControl(serverId, agentId),
  );
  const commandCenterModes = undefined;
  const modeProviderDefinitions = getModeProviderDefinitions(modeControl);

  const {
    entries: snapshotEntries,
    isLoading: snapshotIsLoading,
    isRefreshing: snapshotIsRefreshing,
    refresh: refreshSnapshot,
    refetchIfStale: refetchSnapshotIfStale,
  } = useProvidersSnapshot(serverId, { cwd: agent?.cwd });

  const snapshotSelectedEntry = useMemo(
    () => resolveSnapshotSelectedEntry(snapshotEntries, agent?.provider),
    [snapshotEntries, agent?.provider],
  );

  const models = filterSelectableModels(snapshotSelectedEntry?.models ?? null);
  const selectedProviderIsLoading = snapshotSelectedEntry?.status === "loading";

  const agentProviderDefinitions = useMemo(
    () => buildAgentProviderDefinitions(agent?.provider, snapshotEntries),
    [agent?.provider, snapshotEntries],
  );

  const agentProviderModels = useMemo(
    () => buildAgentProviderModels(agent?.provider, models),
    [agent?.provider, models],
  );
  const agentModelSelectorProviders = useMemo(() => {
    if (snapshotSelectedEntry) {
      return buildSelectableProviderSelectorProviders([snapshotSelectedEntry]);
    }
    return buildProviderSelectorProviders({
      providerDefinitions: agentProviderDefinitions,
      modelsByProvider: agentProviderModels,
    });
  }, [agentProviderDefinitions, agentProviderModels, snapshotSelectedEntry]);

  const modelSelection = resolveAgentModelSelection({
    models,
    runtimeModelId: agent?.runtimeModelId,
    configuredModelId: agent?.model,
    runtimeThinkingOptionId: agent?.runtimeThinkingOptionId,
    explicitThinkingOptionId: agent?.thinkingOptionId,
  });
  const settingDefaults = agentSettingDefaults(agent, modelSelection.activeModelId, models);

  const modelOptions = useMemo<AgentControlOption[]>(() => {
    return (models ?? []).map((model) => ({ id: model.id, label: model.label }));
  }, [models]);

  const thinkingOptions = useMemo<AgentControlOption[]>(() => {
    return (modelSelection.thinkingOptions ?? []).map((option) => ({
      id: option.id,
      label: formatThinkingOptionLabel(option),
    }));
  }, [modelSelection.thinkingOptions]);

  const agentProvider = agent?.provider;
  const activeModelId = modelSelection.activeModelId;

  const handleSelectModel = useCallback(
    async (modelId: string) => {
      if (!client || !agentProvider) {
        return;
      }
      try {
        await client.setAgentModel(agentId, modelId);
        await updatePreferences((current) =>
          mergeProviderPreferences({
            preferences: current,
            provider: agentProvider,
            updates: { model: modelId },
          }),
        );
      } catch (error) {
        console.warn("[AgentControls] setAgentModel or persist preference failed", error);
        toast.error(toErrorMessage(error));
      }
    },
    [agentId, agentProvider, client, toast, updatePreferences],
  );
  const handleSelectCommandCenterModel = useCallback(
    (_provider: AgentProvider, modelId: string) => handleSelectModel(modelId),
    [handleSelectModel],
  );

  // New hosts create explicit successors; legacy hosts can only update the current provider.
  const profileProviders = useMemo(() => {
    if (supportsLaunch) {
      return (snapshotEntries ?? [])
        .filter((entry) => entry.enabled && entry.status === "ready")
        .map((entry) => entry.provider);
    }
    return agentProvider ? [agentProvider] : [];
  }, [agentProvider, snapshotEntries, supportsLaunch]);
  const profileModeIds = useMemo(
    () => resolveSnapshotModeIds(snapshotSelectedEntry),
    [snapshotSelectedEntry],
  );
  const profileTarget = useMemo<AgentProfileApplyTarget>(
    () => ({ kind: "agent", agentId, availableModeIds: profileModeIds }),
    [agentId, profileModeIds],
  );
  const agentProfiles = useAgentProfilePicker({
    serverId,
    availableProviders: profileProviders,
    target: profileTarget,
    useAccountOrderForSwitch: useUnifiedSelector,
  });
  const handleEditAgentProfiles = useEditAgentProfilesNavigation(serverId, agentProfiles !== null);
  const presetPicker = activePresetPicker({
    enabled: true,
    supported: supportsLaunch,
    picker: agentProfiles,
  });
  const profileEditor = useAgentProfileEditor(serverId);
  const profileActions = resolveAgentProfileEditorActions(agentProfiles !== null, profileEditor);

  const handleSelectThinkingOption = useCallback(
    (thinkingOptionId: string) => {
      if (!client || !agentProvider) {
        return;
      }
      if (activeModelId) {
        void updatePreferences((current) =>
          mergeProviderPreferences({
            preferences: current,
            provider: agentProvider,
            updates: {
              model: activeModelId,
              thinkingByModel: {
                [activeModelId]: thinkingOptionId,
              },
            },
          }),
        ).catch((error) => {
          console.warn("[AgentControls] persist thinking preference failed", error);
        });
      }
      void client
        .setAgentThinkingOption(agentId, thinkingOptionId)
        .then((notice) => showProviderNoticeToast(toast, notice))
        .catch((error) => {
          console.warn("[AgentControls] setAgentThinkingOption failed", error);
          toast.error(toErrorMessage(error));
        });
    },
    [activeModelId, agentId, agentProvider, client, toast, updatePreferences],
  );

  const handleSetFeature = useCallback(
    (featureId: string, value: unknown) => {
      if (!client || !agentProvider) {
        return;
      }
      void updatePreferences((current) =>
        mergeProviderPreferences({
          preferences: current,
          provider: agentProvider,
          updates: {
            featureValues: {
              [featureId]: value,
            },
          },
        }),
      ).catch((error) => {
        console.warn("[AgentControls] persist feature preference failed", error);
      });
      void client.setAgentFeature(agentId, featureId, value).catch((error) => {
        console.warn("[AgentControls] setAgentFeature failed", error);
        toast.error(toErrorMessage(error));
      });
    },
    [agentId, agentProvider, client, toast, updatePreferences],
  );

  const commandCenterControls = useMemo<AgentControlCommandCenterSource>(
    () => ({
      serverId,
      ownerKey: agentId,
      provider: agentProvider,
      providerDefinitions: modeProviderDefinitions,
      models: {
        providers: agentModelSelectorProviders,
        selectedProvider: agentProvider,
        selectedModelId: activeModelId,
        select: handleSelectCommandCenterModel,
      },
      thinking: {
        options: modelSelection.thinkingOptions,
        selectedId: modelSelection.selectedThinkingId,
        select: handleSelectThinkingOption,
      },
      modes: commandCenterModes,
      features: {
        list: agent?.features,
        set: handleSetFeature,
      },
    }),
    [
      activeModelId,
      agent?.features,
      agentId,
      agentModelSelectorProviders,
      agentProvider,
      commandCenterModes,
      handleSelectCommandCenterModel,
      handleSelectThinkingOption,
      handleSetFeature,
      modeProviderDefinitions,
      modelSelection.selectedThinkingId,
      modelSelection.thinkingOptions,
      serverId,
    ],
  );

  const commandCenterRegistration = (
    <AgentControlCommandCenterRegistration
      sourceId={`agent:${serverId}:${agentId}`}
      enabled={Boolean(client)}
      controls={commandCenterControls}
    />
  );

  const handleModelSelectorOpen = useCallback(() => {
    refetchSnapshotIfStale(agentProvider);
  }, [agentProvider, refetchSnapshotIfStale]);

  const handleRetryModelProvider = useCallback(
    (provider: AgentProvider) => {
      void refreshSnapshot([provider]);
    },
    [refreshSnapshot],
  );

  const selectAccountOverride = useCallback(
    (provider: string | null) => {
      if (provider) {
        agentProfiles?.requestAccountSwitch?.(
          provider,
          modelSelection.activeModelId ?? undefined,
          modelSelection.selectedThinkingId ?? undefined,
        );
      } else if (selectedProfileId) {
        agentProfiles?.applyProfile(selectedProfileId);
      }
    },
    [
      agentProfiles,
      modelSelection.activeModelId,
      modelSelection.selectedThinkingId,
      selectedProfileId,
    ],
  );

  const saveSeed = useMemo<AgentProfileSeed | undefined>(() => {
    if (!agent || selectedProfileId) return undefined;
    return {
      provider: agent.provider,
      modelId: modelSelection.activeModelId ?? undefined,
      thinkingOptionId: modelSelection.selectedThinkingId ?? undefined,
      modeId: agent.currentModeId ?? undefined,
    };
  }, [agent, modelSelection.activeModelId, modelSelection.selectedThinkingId, selectedProfileId]);

  if (!agent) return null;
  const renderUnified = () => {
    return (
      <UnifiedComposerSelector
        serverId={serverId}
        activeAgentId={agentId}
        existingConversation
        profiles={presetPicker}
        selectedProfileId={selectedProfileId}
        selectedProfileName={selectedProfileName}
        isProtectedProfile={isWorkerProfile}
        quotaPaused={Boolean(quotaPausedAt)}
        currentProvider={agent.provider}
        currentModelId={modelSelection.activeModelId}
        currentModelLabel={modelSelection.displayModel}
        modelOptions={modelOptions}
        modelSelectorProviders={agentModelSelectorProviders}
        isModelLoading={snapshotIsLoading || selectedProviderIsLoading}
        onSelectModel={handleSelectModel}
        onModelSelectorOpen={handleModelSelectorOpen}
        thinkingOptions={visibleThinkingOptions(thinkingOptions)}
        selectedThinkingOptionId={modelSelection.selectedThinkingId}
        displayThinkingLabel={modelSelection.displayThinking}
        onSelectThinkingOption={handleSelectThinkingOption}
        modeOptions={modeControl?.modeOptions}
        selectedModeId={modeControl?.selectedModeId ?? agent.currentModeId}
        onSelectMode={modeControl?.onSelectMode}
        features={agent.features}
        onSetFeature={handleSetFeature}
        onSelectAccountOverride={
          agentProfiles?.requestAccountSwitch ? selectAccountOverride : undefined
        }
        onEditProfiles={handleEditAgentProfiles}
        onOpenAccountOrder={openAccountOrderSettings}
        onSaveOwnSettings={profileEditor.openCreateFromModel}
        saveOwnSettingsSeed={saveSeed}
        openRequested={pickerRequested}
        onOpenRequestHandled={clearProfilePickerRequest}
        onDropdownClose={onDropdownClose}
        disabled={!client}
        isCompactLayout={isCompactLayout}
      />
    );
  };
  const renderPreset = (picker: NonNullable<typeof presetPicker>) => (
    <PresetControls
      serverId={serverId}
      profiles={picker}
      existingConversation
      selectedProfileId={selectedProfileId}
      selectedProfileName={selectedProfileName}
      activeProfileId={selectedProfileId}
      quotaPausedAt={quotaPausedAt}
      openRequested={pickerRequested}
      onOpenRequestHandled={clearProfilePickerRequest}
      currentProvider={agent.provider}
      currentModel={modelSelection.activeModelId}
      currentModeId={agent.currentModeId}
      currentThinkingOptionId={modelSelection.selectedThinkingId}
      currentModelIsDefault={settingDefaults.modelIsDefault}
      currentThinkingIsDefault={settingDefaults.reasoningIsDefault}
      threadSettings={threadProfileSettings(agent, snapshotSelectedEntry)}
      onEdit={handleEditAgentProfiles}
      onSaveOwnSettings={profileEditor.openCreateFromModel}
      disabled={!client}
    />
  );
  const renderOriginal = () => (
    <ControlledAgentControls
      provider={agent.provider}
      modelSelectorProviders={agentModelSelectorProviders}
      modelOptions={modelOptions}
      selectedModelId={modelSelection.activeModelId ?? undefined}
      onSelectModel={handleSelectModel}
      agentProfiles={agentProfiles}
      onApplyAgentProfile={agentProfiles?.applyProfile}
      onEditAgentProfiles={handleEditAgentProfiles}
      onCreateAgentProfile={profileActions.create}
      onEditAgentProfile={profileActions.edit}
      thinkingOptions={visibleThinkingOptions(thinkingOptions)}
      selectedThinkingOptionId={modelSelection.selectedThinkingId ?? undefined}
      onSelectThinkingOption={handleSelectThinkingOption}
      features={agent.features}
      onSetFeature={handleSetFeature}
      isModelLoading={snapshotIsLoading || selectedProviderIsLoading}
      onModelSelectorOpen={handleModelSelectorOpen}
      onRetryModelProvider={handleRetryModelProvider}
      isRetryingModelProvider={snapshotIsRefreshing}
      onDropdownClose={onDropdownClose}
      disabled={!client}
      modeControl={modeControl}
      modelSelectorServerId={serverId}
      isCompactLayout={isCompactLayout}
    />
  );
  let controls: ReactElement;
  if (useUnifiedSelector) controls = renderUnified();
  else if (presetPicker) controls = renderPreset(presetPicker);
  else controls = renderOriginal();

  return (
    <>
      {commandCenterRegistration}
      <AgentProfileOverlays editor={profileEditor} picker={agentProfiles} />
      {deleteCheckSheet}
      {controls}
    </>
  );
});

export function DraftAgentControls({
  selectedProfileId,
  accountChosenByOwner,
  settingsChanged = false,
  readyProviders,
  loadingProviders,
  providerDefinitions,
  selectedProvider,
  modeOptions,
  selectedMode,
  onSelectMode,
  models,
  selectedModel,
  onSelectModel,
  isModelLoading,
  modelSelectorProviders,
  isAllModelsLoading,
  onSelectProviderAndModel,
  thinkingOptions,
  selectedThinkingOptionId,
  onSelectThinkingOption,
  onApplyAgentProfile,
  onSelectEnvironment,
  project,
  features,
  onSetFeature,
  onDropdownClose,
  onModelSelectorOpen,
  onRetryModelProvider,
  isRetryingModelProvider = false,
  disabled = false,
  modelSelectorServerId = null,
  workingDir,
  isCompactLayout,
}: DraftAgentControlsProps) {
  const useUnifiedSelector = useHostFeature(modelSelectorServerId, "agentProfileSwitchRoute");
  const manualServer = useRef<string | null | undefined>(undefined);
  const [profileFallback, setProfileFallback] = useState<{
    serverId: string | null;
    profileId: string;
  } | null>(null);
  const { supportsLaunch, profiles: savedProfiles } = useAgentProfiles(modelSelectorServerId);
  const { config: profileConfig } = useDaemonConfig(modelSelectorServerId);
  const mappedThinkingOptions = useMemo<AgentControlOption[]>(() => {
    return toThinkingControlOptions(thinkingOptions);
  }, [thinkingOptions]);

  const effectiveSelectedThinkingOption =
    selectedThinkingOptionId || mappedThinkingOptions[0]?.id || undefined;

  const modelOptions = useMemo<AgentControlOption[]>(
    () =>
      models.map((model) => ({
        id: model.id,
        label: model.label,
      })),
    [models],
  );

  // The draft form is the one surface that can switch provider, so every profile
  // the host can actually run is offered here.
  const profileProviders = useMemo(
    () => modelSelectorProviders.map((entry) => entry.id),
    [modelSelectorProviders],
  );
  const profileTarget = useMemo<AgentProfileApplyTarget>(
    () => ({
      kind: "draft",
      controls: {
        applyProfile: onApplyAgentProfile,
        selectEnvironment: onSelectEnvironment,
        project,
      },
    }),
    [onApplyAgentProfile, onSelectEnvironment, project],
  );
  const agentProfiles = useAgentProfilePicker({
    serverId: modelSelectorServerId,
    availableProviders: profileProviders,
    target: profileTarget,
    draftWorkingDir: workingDir,
    readyProviders,
  });
  const handleEditAgentProfiles = useEditAgentProfilesNavigation(
    modelSelectorServerId,
    agentProfiles !== null,
  );
  const profileEditor = useAgentProfileEditor(modelSelectorServerId);
  const presetPicker = activePresetPicker({
    enabled: true,
    supported: supportsLaunch,
    picker: agentProfiles,
  });
  const { settings, isLoading: settingsLoading } = useAppSettings();
  // Only query the host's account order as a one-shot read when a brand-new draft has nothing
  // selected yet; never keep a 60s background poll alive on open drafts.
  const accountOrder = useAccountOrderStatus(
    accountOrderServerId({
      serverId: modelSelectorServerId,
      presetPicker,
      selectedProvider,
      selectedProfileId,
      settingsLoading,
    }),
    { poll: false },
  );
  const { lastUsed, isLoading: lastUsedLoading } = useLastUsedProfile();
  const { preferences: newThreadPreferences } = useFormPreferences();
  const newThreadSetting = newThreadPreferences.newThreadProvider;
  const appliedDefaultRef = useRef<string | null>(null);
  // The server and account this draft started on through the first-account rule, if it did.
  const firstAccountStartRef = useRef<string | null>(null);
  // The shared list's one default and order, when the list can be read (see useLibraryStartState).
  const { library: libraryStart, isLoading: libraryLoading } = useLibraryStartState();
  // The owner's standing choice this draft started on (the remembered pay-per-use account), kept
  // here only: the form state carries the one flag. It goes once the draft has been on that
  // account and leaves it, by any path, and on any press in the menu.
  const [standing, setStanding] = useState<{
    key: string;
    provider: string;
    reason: StandingReason;
    seen: boolean;
  } | null>(null);
  const selectManualSetting = useCallback(() => {
    manualServer.current = modelSelectorServerId;
    setStanding(null);
    setProfileFallback(null);
  }, [modelSelectorServerId]);
  const keepManualSetting = useCallback(
    () => useUnifiedSelector && manualServer.current === modelSelectorServerId,
    [useUnifiedSelector, modelSelectorServerId],
  );
  const rememberedAccount = rememberedAccountFor(lastUsed, newThreadSetting);
  const currentStanding = useCallback(
    () => standingAccount({ rememberedAccount, offered: profileProviders }),
    [rememberedAccount, profileProviders],
  );
  const fitsAccount = useCallback(
    (profileId: string, account: string) =>
      profileFitsAccount(
        presetPicker?.rows.find((row) => row.id === profileId),
        account,
        profileConfig?.providers ?? {},
      ),
    [presetPicker, profileConfig],
  );
  /** The remembered pay-per-use account, when this profile can run there. */
  const pinnedAccountFor = useCallback(
    (profileId: string) => {
      const choice = currentStanding();
      return choice?.pinned && fitsAccount(profileId, choice.provider) ? choice : undefined;
    },
    [currentStanding, fitsAccount],
  );
  const noteStanding = useCallback(
    (choice: StandingAccount) =>
      setStanding({
        key: `${modelSelectorServerId}:${choice.provider}`,
        provider: choice.provider,
        reason: choice.reason,
        seen: false,
      }),
    [modelSelectorServerId],
  );
  useEffect(() => {
    const here = `${modelSelectorServerId}:${selectedProvider}`;
    setStanding((current) => {
      if (!current) return current;
      if (current.key === here) return current.seen ? current : { ...current, seen: true };
      return current.seen ? null : current;
    });
    // Also when a choice is recorded: the draft may already be on that account (the last-used
    // account fills it in before the start effect applies the remembered profile there).
  }, [modelSelectorServerId, selectedProvider, standing?.key]);
  const lastProfileId = lastUsedProfileFor(lastUsed, newThreadSetting);
  const libraryAliases = libraryStart?.aliases;
  const waitingForProfileAliases = Boolean(lastProfileId && libraryLoading);
  const draftRows = presetPicker?.rows;
  const rememberedStart = useMemo(
    () =>
      draftStartProfile({
        useUnifiedSelector,
        lastProfileId,
        rows: draftRows,
        profiles: savedProfiles,
        libraryLoading,
        aliases: libraryAliases,
      }),
    [useUnifiedSelector, lastProfileId, draftRows, savedProfiles, libraryLoading, libraryAliases],
  );
  const showDraftFallback = useCallback(() => {
    if (rememberedStart.fallbackId) {
      const next = { serverId: modelSelectorServerId, profileId: rememberedStart.fallbackId };
      setProfileFallback((current) =>
        current?.serverId === next.serverId && current.profileId === next.profileId
          ? current
          : next,
      );
    }
  }, [modelSelectorServerId, rememberedStart.fallbackId]);
  // The server where a start is waiting for its account to be ready.
  const waitingStartRef = useRef<string | null>(null);
  /**
   * Whether to apply the start profile now. It waits while no account can take it, and gives way
   * to settings the owner changed meanwhile, which can happen outside this menu.
   */
  const claimStart = useCallback(
    (key: string, profileId: string, account: string | undefined) => {
      if (!profileCanStart(presetPicker?.rows ?? [], profileId, account)) {
        waitingStartRef.current = modelSelectorServerId;
        return false;
      }
      appliedDefaultRef.current = key;
      const waited = waitingStartRef.current === modelSelectorServerId;
      waitingStartRef.current = null;
      return !(waited && settingsChanged);
    },
    [presetPicker, modelSelectorServerId, settingsChanged],
  );
  // The first account in the owner's order keeps its place while it is still being checked.
  const claimFirstAccount = useCallback(
    (key: string, provider: string) => {
      if (loadingProviders?.includes(provider)) {
        waitingStartRef.current = modelSelectorServerId;
        return false;
      }
      waitingStartRef.current = null;
      appliedDefaultRef.current = key;
      showDraftFallback();
      firstAccountStartRef.current = `${modelSelectorServerId}:${provider}`;
      return true;
    },
    [loadingProviders, modelSelectorServerId, showDraftFallback],
  );
  // Nothing used yet on this device: the first account in the owner's order, on its defaults.
  useEffect(() => {
    if (keepManualSetting()) return;
    if (!presetPicker?.applyAccountDefaults || selectedProvider || selectedProfileId) return;
    if (isModelLoading || settingsLoading || lastUsedLoading || waitingForProfileAliases) return;
    const start = newThreadStartFor(accountOrder, {
      lastUsedProfileId: rememberedStart.id,
      availableProfileIds: rememberedStart.availableIds,
      availableProviders: startableAccounts({ profileProviders, readyProviders, loadingProviders }),
    });
    if (start.kind !== "profile" && start.kind !== "first-account") return;
    const key = `${modelSelectorServerId}:${start.kind}:${start.kind === "profile" ? start.profileId : start.provider}`;
    if (appliedDefaultRef.current === key) return;
    if (start.kind === "first-account") {
      if (!claimFirstAccount(key, start.provider)) return;
      presetPicker.applyAccountDefaults(start.provider);
      return;
    }
    const pin = pinnedAccountFor(start.profileId);
    showDraftFallback();
    if (!claimStart(key, start.profileId, pin?.provider)) return;
    presetPicker.applyProfile(
      start.profileId,
      pin ? { provider: pin.provider, chosenByOwner: true } : {},
    );
    if (pin) noteStanding(pin);
  }, [
    accountOrder,
    isModelLoading,
    lastUsed,
    lastUsedLoading,
    waitingForProfileAliases,
    newThreadSetting,
    modelSelectorServerId,
    presetPicker,
    profileConfig,
    profileProviders,
    readyProviders,
    loadingProviders,
    selectedProfileId,
    selectedProvider,
    settings,
    settingsLoading,
    pinnedAccountFor,
    claimFirstAccount,
    claimStart,
    noteStanding,
    rememberedStart,
    keepManualSetting,
    showDraftFallback,
  ]);
  useEffect(() => {
    if (keepManualSetting()) return;
    if (!presetPicker || selectedProfileId || isModelLoading || settingsLoading) return;
    if (lastUsedLoading) return;
    // The owner chose this account (an account press, perhaps on its own defaults because no
    // saved profile fits it): a default profile here would replace that choice and drop the flag.
    if (accountChosenByOwner) return;
    const defaults = withoutWorkspaceAccount(settings.workspaceDefaults);
    if (!selectedProvider) return;
    // A first session started on the first account's own defaults (option C); a profile here
    // would replace them. Once the owner changes account, that account's default applies.
    if (firstAccountStartRef.current === `${modelSelectorServerId}:${selectedProvider}`) return;
    const remembered = rememberedProfileId(rememberedStart.id, presetPicker.rows);
    // The remembered pay-per-use account: the remembered profile runs there when it fits, else
    // the library's default profile for that account, or the first that fits. Wait while the
    // shared library query is still in flight before falling back to the first fitting profile.
    const start = startTarget({
      remembered,
      choice: currentStanding(),
      fits: fitsAccount,
      fallback: () =>
        libraryLoading
          ? undefined
          : providerDefaultProfile({
              defaults,
              providers: profileConfig?.providers ?? {},
              profileProviders,
              selectedProvider,
              savedProfiles,
              rows: presetPicker.rows,
              library: libraryStart,
            }),
    });
    if (!start) return;
    const key = `${modelSelectorServerId}:${start.target.id}`;
    if (appliedDefaultRef.current === key) return;
    showDraftFallback();
    if (!claimStart(key, start.target.id, start.target.provider)) return;
    presetPicker.applyProfile(start.target.id, {
      provider: start.target.provider,
      ...(start.pin ? { chosenByOwner: true } : {}),
    });
    if (start.pin) noteStanding(start.pin);
  }, [
    settings,
    settingsLoading,
    profileProviders,
    modelSelectorServerId,
    presetPicker,
    savedProfiles,
    profileConfig,
    selectedProfileId,
    selectedProvider,
    isModelLoading,
    lastUsed,
    lastUsedLoading,
    newThreadSetting,
    accountChosenByOwner,
    currentStanding,
    fitsAccount,
    claimStart,
    noteStanding,
    libraryStart,
    libraryLoading,
    keepManualSetting,
    rememberedStart.id,
    showDraftFallback,
  ]);
  // Any press in the menu replaces a standing choice with the owner's press.
  const menuPicker = useMemo(
    () =>
      presetPicker && {
        ...presetPicker,
        applyProfile: (...args: Parameters<typeof presetPicker.applyProfile>) => {
          setStanding(null);
          setProfileFallback(null);
          presetPicker.applyProfile(...args);
        },
        ...(presetPicker.applyAccountDefaults
          ? {
              applyAccountDefaults: (
                ...args: Parameters<NonNullable<typeof presetPicker.applyAccountDefaults>>
              ) => {
                setStanding(null);
                presetPicker.applyAccountDefaults?.(...args);
              },
            }
          : {}),
      },
    [presetPicker],
  );
  const accountNote =
    standing?.seen && standing.key === `${modelSelectorServerId}:${selectedProvider}`
      ? standingAccountNote(standing)
      : undefined;
  const profileNote =
    profileFallback?.serverId === modelSelectorServerId
      ? missingProfileNote({
          profileId: profileFallback.profileId,
          savedProfiles,
          currentProfileId: selectedProfileId,
        })
      : undefined;
  const profileActions = resolveAgentProfileEditorActions(agentProfiles !== null, profileEditor);

  const modeControl = useMemo<AgentModeControlValue | null>(
    () =>
      selectedProvider && modeOptions.length > 0
        ? {
            provider: selectedProvider,
            providerDefinitions,
            modeOptions,
            selectedModeId: selectedMode,
            onSelectMode,
            disabled,
          }
        : null,
    [selectedProvider, providerDefinitions, modeOptions, selectedMode, onSelectMode, disabled],
  );

  const saveSeed = useMemo<AgentProfileSeed | undefined>(() => {
    if (!selectedProvider || selectedProfileId) return undefined;
    return {
      provider: selectedProvider,
      modelId: selectedModel || undefined,
      thinkingOptionId: effectiveSelectedThinkingOption,
      modeId: selectedMode || undefined,
    };
  }, [
    selectedProvider,
    selectedProfileId,
    selectedModel,
    effectiveSelectedThinkingOption,
    selectedMode,
  ]);
  const selectManualModel = useCallback(
    (model: string) => {
      selectManualSetting();
      onSelectModel(model);
    },
    [selectManualSetting, onSelectModel],
  );
  const selectManualProviderAndModel = useCallback(
    (provider: string, model: string) => {
      selectManualSetting();
      onSelectProviderAndModel(provider, model);
    },
    [selectManualSetting, onSelectProviderAndModel],
  );
  const selectManualThinking = useCallback(
    (option: string) => {
      selectManualSetting();
      onSelectThinkingOption(option);
    },
    [selectManualSetting, onSelectThinkingOption],
  );
  const selectManualMode = useCallback(
    (mode: string) => {
      selectManualSetting();
      onSelectMode(mode);
    },
    [selectManualSetting, onSelectMode],
  );
  const setManualFeature = useCallback(
    (feature: string, value: unknown) => {
      selectManualSetting();
      onSetFeature?.(feature, value);
    },
    [selectManualSetting, onSetFeature],
  );
  const selectManualAccount = useCallback(
    (provider: string | null) => {
      if (!presetPicker) return;
      selectManualSetting();
      if (provider) presetPicker.applyAccountDefaults?.(provider, { chosenByOwner: true });
      else if (selectedProfileId) presetPicker.applyProfile(selectedProfileId);
    },
    [selectManualSetting, presetPicker, selectedProfileId],
  );
  const useCurrentAccountDefaults = useCallback(() => {
    if (!selectedProvider) return;
    selectManualSetting();
    presetPicker?.applyAccountDefaults?.(selectedProvider, { chosenByOwner: true });
  }, [selectManualSetting, presetPicker, selectedProvider]);
  const renderUnified = () => {
    return (
      <UnifiedComposerSelector
        serverId={modelSelectorServerId}
        profiles={menuPicker ?? presetPicker}
        onSelectEnvironment={onSelectEnvironment}
        selectedProfileId={selectedProfileId}
        currentProvider={selectedProvider}
        currentModelId={selectedModel}
        modelOptions={modelOptions}
        modelSelectorProviders={modelSelectorProviders}
        isModelLoading={isModelLoading || isAllModelsLoading}
        onSelectModel={selectManualModel}
        onSelectProviderAndModel={selectManualProviderAndModel}
        onModelSelectorOpen={onModelSelectorOpen}
        thinkingOptions={mappedThinkingOptions}
        selectedThinkingOptionId={effectiveSelectedThinkingOption}
        onSelectThinkingOption={selectManualThinking}
        modeOptions={modeOptions}
        selectedModeId={selectedMode}
        onSelectMode={selectManualMode}
        features={features}
        onSetFeature={onSetFeature ? setManualFeature : undefined}
        accountChosenByOwner={accountChosenByOwner}
        onSelectAccountOverride={
          presetPicker?.applyAccountDefaults ? selectManualAccount : undefined
        }
        onUseAccountDefaults={
          presetPicker?.applyAccountDefaults && selectedProvider
            ? useCurrentAccountDefaults
            : undefined
        }
        standingAccountNote={profileNote ?? accountNote}
        onEditProfiles={handleEditAgentProfiles}
        onOpenAccountOrder={openAccountOrderSettings}
        onSaveOwnSettings={profileEditor.openCreateFromModel}
        saveOwnSettingsSeed={saveSeed}
        onDropdownClose={onDropdownClose}
        disabled={disabled}
        isCompactLayout={isCompactLayout}
      />
    );
  };
  const renderPreset = (picker: NonNullable<typeof presetPicker>) => (
    <PresetControls
      inline
      serverId={modelSelectorServerId}
      currentProvider={selectedProvider ?? undefined}
      currentModel={selectedModel}
      currentThinkingOptionId={effectiveSelectedThinkingOption}
      profiles={menuPicker ?? picker}
      accountNote={accountNote}
      selectedProfileId={selectedProfileId}
      onEdit={handleEditAgentProfiles}
      disabled={disabled}
    />
  );
  const renderOriginal = () => (
    <ControlledAgentControls
      provider={selectedProvider ?? ""}
      modelSelectorProviders={modelSelectorProviders}
      modelOptions={modelOptions}
      selectedModelId={selectedModel}
      onSelectModel={onSelectModel}
      onSelectProviderAndModel={onSelectProviderAndModel}
      isModelLoading={isAllModelsLoading}
      agentProfiles={agentProfiles}
      onApplyAgentProfile={agentProfiles?.applyProfile}
      onEditAgentProfiles={handleEditAgentProfiles}
      onCreateAgentProfile={profileActions.create}
      onEditAgentProfile={profileActions.edit}
      thinkingOptions={mappedThinkingOptions.length > 0 ? mappedThinkingOptions : undefined}
      selectedThinkingOptionId={effectiveSelectedThinkingOption}
      onSelectThinkingOption={onSelectThinkingOption}
      features={features}
      onSetFeature={onSetFeature}
      onDropdownClose={onDropdownClose}
      onModelSelectorOpen={onModelSelectorOpen}
      onRetryModelProvider={onRetryModelProvider}
      isRetryingModelProvider={isRetryingModelProvider}
      disabled={disabled}
      modeControl={modeControl}
      modelSelectorServerId={modelSelectorServerId}
      isCompactLayout={isCompactLayout}
    />
  );
  let controls: ReactElement;
  if (useUnifiedSelector) controls = renderUnified();
  else if (presetPicker) controls = renderPreset(presetPicker);
  else controls = renderOriginal();

  return (
    <>
      <AgentProfileOverlays editor={profileEditor} picker={agentProfiles} />
      {controls}
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    overflow: "hidden",
  },
  modeBadge: {
    height: 28,
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "transparent",
    gap: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius["2xl"],
  },
  modelControl: {
    minWidth: 0,
    flexShrink: 1,
  },
  toolbarCaret: {
    width: 14,
    height: 14,
    flexShrink: 0,
  },
  modeIconBadge: {
    width: 28,
    height: 28,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 0,
    flexShrink: 0,
    backgroundColor: "transparent",
    borderRadius: theme.borderRadius.full,
  },
  modeBadgeHoverable: hoverStyle({ backgroundColor: theme.colors.hoverFill }),
  modeBadgePressed: {
    backgroundColor: theme.colors.surface0,
  },
  disabledBadge: {
    opacity: 0.5,
  },
  modeBadgeText: {
    minWidth: 0,
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
  },
  tooltipText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    lineHeight: theme.fontSize.base * 1.4,
  },
  combinedSheetControls: {
    gap: theme.spacing[1],
  },
}));

/** Only query the host's account order while a brand-new draft still needs first-account resolution. */
function accountOrderServerId(input: {
  serverId: string | null;
  presetPicker: { applyAccountDefaults?: unknown } | null;
  selectedProvider: string | null | undefined;
  selectedProfileId: string | undefined;
  settingsLoading: boolean;
}): string | null {
  if (!input.presetPicker?.applyAccountDefaults) return null;
  if (input.selectedProvider || input.selectedProfileId) return null;
  if (input.settingsLoading) return null;
  return input.serverId;
}

/** The remembered last-used profile when a new thread here can still start on it. */
function draftStartProfile(input: {
  useUnifiedSelector: boolean;
  lastProfileId: string | undefined;
  rows: readonly { id: string; unavailable?: boolean }[] | undefined;
  profiles: readonly AgentProfile[] | null;
  libraryLoading: boolean;
  aliases?: Readonly<Record<string, string>>;
}) {
  const { lastProfileId, rows = [], profiles } = input;
  const profileId = lastProfileId ? (input.aliases?.[lastProfileId] ?? lastProfileId) : undefined;
  if (!input.useUnifiedSelector) return { id: profileId, availableIds: rows.map(({ id }) => id) };
  const availableRows = rows.filter(({ unavailable }) => !unavailable);
  const availableIds = availableRows.map(({ id }) => id);
  const canonicalId = profiles?.find((profile) => profile.legacyIds?.includes(profileId ?? ""))?.id;
  const rememberedId = rememberedProfileId(profileId, availableRows);
  const id =
    rememberedId ?? (canonicalId && availableIds.includes(canonicalId) ? canonicalId : undefined);
  return { id, availableIds, fallbackId: !id && !input.libraryLoading ? profileId : undefined };
}

/**
 * The accounts a first thread may start on. The draft ignores an account that is not ready, so
 * one that failed its check is passed over. One still being checked stays, to keep the order.
 */
function startableAccounts(input: {
  profileProviders: readonly string[];
  readyProviders: readonly string[] | undefined;
  loadingProviders: readonly string[] | undefined;
}): readonly string[] {
  const { readyProviders, loadingProviders = [] } = input;
  if (!readyProviders) return input.profileProviders;
  return input.profileProviders.filter(
    (provider) => readyProviders.includes(provider) || loadingProviders.includes(provider),
  );
}

/**
 * Whether the draft would keep this profile now. The start effects wait until it would, so a
 * profile whose account is still connecting is applied when the account is ready.
 */
function profileCanStart(
  rows: readonly Pick<AgentProfilePickerRow, "id" | "readyAccounts">[],
  profileId: string,
  account: string | undefined,
): boolean {
  const ready = rows.find((row) => row.id === profileId)?.readyAccounts;
  if (!ready) return true;
  return account ? ready.includes(account) : ready.length > 0;
}

function rememberedProfileId(
  lastUsedProfileId: string | undefined,
  rows: readonly { id: string }[],
): string | undefined {
  const start = chooseNewThreadStart({
    lastUsedProfileId,
    availableProfileIds: rows.map((row) => row.id),
    orderedProviders: [],
    availableProviders: [],
  });
  return start.kind === "profile" ? start.profileId : undefined;
}

/**
 * The workspace defaults a new thread uses: never the default account (dropped as vestigial);
 * account order and "New threads open on" decide.
 * KNOWN-LIMITATION(workspace-default-account-ignored): a stored workspace default account stays in
 * the app settings, untouched, and this build ignores it; accepted because an older build after a
 * rollback still reads and uses it, and nothing new is written; to close: a later settings
 * cleanup removes the stored `workspaceDefaults.account`.
 */
function withoutWorkspaceAccount<T extends { account?: string | null }>(defaults: T): T {
  return { ...defaults, account: null };
}

/**
 * The profile a draft on the selected account starts on when the owner chose none and no
 * remembered profile applies: the library's one default profile when it fits that account, else
 * the first that fits in the list's order (libraryStartProfile). A per-provider group default is
 * never used; the stored group defaults stay as they are, for older builds.
 *
 * KNOWN-LIMITATION(account-default-profiles-ignored): a default profile per account stored
 * (`workspaceDefaults.profilesByAccount`) stays in the app settings, untouched, and this build
 * ignores it, here and on an account press (agent-profiles/environment-preset-menu.tsx); accepted
 * because the owner dropped them and an older build after a rollback still reads and uses them; to
 * close: a later settings cleanup removes the stored `workspaceDefaults.profilesByAccount`.
 */
function providerDefaultProfile(input: {
  defaults: { account?: string | null };
  providers: Parameters<typeof localInstallationProvider>[1];
  profileProviders: readonly string[];
  selectedProvider: string | null | undefined;
  savedProfiles: readonly AgentProfile[] | null | undefined;
  rows: readonly { id: string }[];
  library: LibraryStart | undefined;
}): { id: string; provider: string | undefined } | undefined {
  const { defaults, providers, rows } = input;
  const preferred = defaults.account
    ? localInstallationProvider(defaults.account, providers)
    : null;
  const provider =
    preferred && input.profileProviders.includes(preferred) ? preferred : input.selectedProvider;
  const available = input.savedProfiles?.filter(
    (entry) =>
      (!provider ||
        entry.provider === provider ||
        entry.provider === resolveProviderType(provider, providers)) &&
      rows.some((row) => row.id === entry.id),
  );
  const profile = libraryStartProfile(available, input.library);
  if (!profile || !rows.some((row) => row.id === profile.id)) return undefined;
  return { id: profile.id, provider: provider ?? undefined };
}
