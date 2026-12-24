import { useWindowDimensions } from "@/appearance/interface-geometry";
import { OwnerLockBadge, OwnerLockNotice } from "@/components/settings/owner-lock";
import { PrimaryConnectionSection } from "@/screens/settings/automatic-primary";
import { SettingsCloseGesture } from "./settings/close-gesture";
import {
  SettingsAdvancedGroup,
  SettingsCard,
  SettingsDetailRow,
  SettingsRow,
  SettingsSectionTrailing,
} from "@/components/settings";
import { ResetGroupButton } from "@/screens/settings/appearance/reset-group-button";
import type { SettingsResetGroup } from "@/hooks/use-settings";
import { selectSettingsHost } from "@/navigation/settings-presentation";
import { useHardwareKeyboardPresent } from "@/keyboard";
import { useAddHost } from "@/hosts/add-host";
import { FilesSection } from "@/screens/settings/files-section";
import { ImportConversationsSection } from "@/screens/settings/import-conversations-section";
import { SidebarBottomFooter } from "@/components/sidebar/sidebar-bottom-footer";
import { SidebarHeightContext } from "@/components/sidebar/global-card-shell";
import { useScrollOverflow } from "@/components/sidebar/list-reach";
import { InstallationNameSection } from "@/screens/settings/general/installation-name-section";
import { HelpSection } from "@/screens/settings/general/help-section";
import { SystemPane } from "@/screens/settings/system/system-pane";
import {
  InstallationLiveDevelopment,
  InstallationSystemAdvanced,
  useIsLabInstallation,
} from "@/execution-installation/panel";
import { UpstreamUpdatesSection } from "@/vorton-updates/upstream-section";
import { SystemProjectCard } from "@/execution-installation/system-project-card";
import { InstallationConnectionCheck } from "@/execution-installation/connection-check-wrapper";
import {
  NewThreadProviderSection,
  WorkspaceDefaultsSection,
} from "@/screens/settings/general/workspace-defaults-section";
import { SystemHealthSection } from "@/screens/settings/general/attention-section";
import { registerSettingsJump, type SettingsJumpTarget } from "@/screens/settings/settings-jump";
import { EnvironmentsPane } from "./settings/environments-page";
import { SkillLibraryContent } from "@/agent-skills/library";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ComponentType, ReactNode } from "react";
import {
  Pressable,
  StyleSheet as RNStyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { Gesture } from "react-native-gesture-handler";
import Animated, { runOnJS, useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { ScrollView } from "@/components/ui/scroll-view";
import { useFocusEffect, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet, useUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import {
  ArrowLeft,
  Settings,
  Palette,
  Server,
  KeyRound,
  Plus,
  FolderGit2,
  Sparkles,
  Mic,
  Wrench,
  MessageSquare,
  Plug,
  ChevronRight,
  ExternalLink,
  Info,
  FlaskConical,
} from "lucide-react-native";
import { StatusBadge } from "@/components/ui/status-badge";
import { DropdownTrigger } from "@/components/ui/dropdown-trigger";
import { SettingsSection } from "@/components/settings/headings/settings-section";
import { AppearanceSection } from "@/screens/settings/appearance/appearance-section";
import { SidebarNavSection } from "@/screens/settings/sidebar/sidebar-nav-section";
import { FolderSidebarSettings } from "@/folders-view/settings/folder-sidebar-settings";
import { HostVoicePage } from "@/screens/settings/voice/voice-page";
import { OpenLocationSection } from "@/screens/settings/open-location/open-location-section";
import { TerminalSection } from "@/screens/settings/terminal/terminal-section";
import { ChatSection } from "@/screens/settings/chat/chat-section";
import { SendingSection } from "@/screens/settings/general/sending-section";
import { useAppSettings, type AppSettings } from "@/hooks/use-settings";
import { useHostRuntimeIsConnected, useHosts } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { type HostProfile } from "@/types/host-connection";
import { TitlebarDragRegion } from "@/components/desktop/titlebar-drag-region";
import {
  WindowChromeRegion,
  WindowChromeSafeArea,
  useOwnsWindowChromeCorner,
} from "@/utils/desktop-window";
import { resolveDesktopSidebarWidth } from "@/components/desktop-sidebar-layout";
import { SidebarResizeHandle } from "@/components/sidebar-resize-handle";
import {
  SIDEBAR_RESIZE_ACTIVATION_OFFSET,
  SIDEBAR_RESIZE_FAIL_OFFSET,
} from "@/components/sidebar-resize-handle-layout";
import { usePointerResize } from "@/components/use-pointer-resize";
import { useResponsiveSidebar } from "@/hooks/use-responsive-sidebar";
import { usePanelStore } from "@/stores/panel-store";
import { SIDEBAR_OUTER_GAP } from "@/stores/panel-store/state";
import { BackHeader } from "@/components/headers/back-header";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { KeyboardShortcutsSection } from "@/screens/settings/keyboard-shortcuts-section";
import { EditorSection } from "@/screens/settings/editor-section";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { VORTEO_GITHUB_URL } from "@/components/community-links";
import { GitHubIcon } from "@/components/icons/github-icon";
import { openExternalUrl } from "@/utils/open-external-url";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { DesktopPermissionsSection } from "@/desktop/components/desktop-permissions-section";
import { WebPushSection } from "@/web-push/section";
import { DesktopNotificationsSection } from "@/desktop/components/desktop-notifications-section";
import { BrowserDataSection } from "@/desktop/browser/settings/browser-data-section";
import { IntegrationsSection } from "@/desktop/components/integrations-section";
import { isElectronRuntime } from "@/desktop/host";
import { MarkHint } from "@/components/ui/mark-hint";
import { describeBuild, formatBuildVersion, type BuildIdentity } from "@/utils/build-version";
import { resolveInterfaceBuild } from "@/utils/live-revision";
import { resolveAppVersion } from "@/utils/app-version";
import { useVortonUpdate } from "@/vorton-updates/use-update";
import { openChangelog } from "@/changelog";
import { useAppDiagnosticStore } from "@/diagnostics/store";
import { settingsStyles } from "@/styles/settings";
import { hoverStyle } from "@/styles/hover";
import { floatingPanelStyles, FLOATING_PANEL_INSET } from "@/styles/floating-panel";
import { useHeldDuringThemePreview } from "@/appearance/provider";
import { useIsDockedChrome } from "@/appearance/shape";
import { thinkingToneSource } from "@/audio/thinking-tone";
import { toErrorMessage } from "@/utils/error-messages";
import { useVoiceAudioEngineOptional } from "@/contexts/voice-context";
import {
  LANGUAGE_OPTIONS,
  formatLanguageOptionLabel,
  parseAppLanguage,
  type AppLanguage,
  type SupportedLocale,
} from "@/i18n/locales";
import { PluginSettingsContent } from "@/plugins/settings";
import { useInstalledPlugins } from "@/plugins/registry";
import ProjectSettingsScreen from "@/screens/project-settings-screen";
import { FolderSettingsScreen } from "@/folders-view/settings/folder-settings-screen";
import { useProjectScreensShown } from "@/projects/project-screens";
import { ProjectScreensSection } from "@/projects/project-screens-section";
import { SETTINGS_DESKTOP_SIDEBAR_WIDTH, useIsCompactFormFactor } from "@/constants/layout";
import { useEnableBuiltInDaemonOption } from "@/desktop/hooks/use-enable-built-in-daemon-option";
import { buildSettingsHostSectionRoute, buildSettingsSectionRoute } from "@/utils/host-routes";
import { returnFromSettings, type SettingsView } from "@/navigation/settings-navigation";
import { SettingsFocusContext } from "@/screens/settings/settings-focus";
import { isNative, isWeb } from "@/constants/platform";
import { InstallationSettingsContent } from "@/screens/settings/installation-sections";
import { readExecutionInstallation } from "@/execution-installation/policy";
import {
  METADATA_SETTING_UNDER_ADVANCED,
  SETTINGS_ENTRIES,
  SETTINGS_GROUPS,
  SETTINGS_GROUP_LABEL_KEYS,
  SETTINGS_SECTIONS,
  getPane,
  getSection,
  isAvailable,
  panesForSection,
  resolveSettingsTarget,
  type SettingsAvailabilityContext,
  type SettingsSectionId,
} from "@/settings-catalog/catalog";
import {
  SIDEBAR_CONTROL_HEIGHT,
  SettingsScrollPage,
  SettingsSearchBox,
  type ResolvedSettingsEntry,
  type SettingsPageSection,
  type SettingsSearchControls,
} from "@/screens/settings/settings-scroll-page";
import { useSettingsNavigation } from "@/screens/settings/use-settings-navigation";
import { CombinedSettingsContext, type CombinedLayout } from "@/screens/settings/combined-layout";
import { visibleSettingsSections } from "@/screens/settings/navigation-model";
import { useSettingsSearchShortcut } from "@/screens/settings/use-settings-search-shortcut";

// ---------------------------------------------------------------------------
// View model
// ---------------------------------------------------------------------------

type IconComponent = ComponentType<{
  size: number;
  color: string;
  strokeWidth?: number;
}>;

const SECTION_ICONS: Record<SettingsSectionId, IconComponent> = {
  profiles: Sparkles,
  accounts: KeyRound,
  voice: Mic,
  nodes: Server,
  projects: FolderGit2,
  tools: Wrench,
  appearance: Palette,
  chat: MessageSquare,
  connection: Plug,
  system: Settings,
  development: FlaskConical,
  about: Info,
};

type ToolsDrillIn = "skills" | "plugins";

function drillInForPane(paneId: string | null | undefined): ToolsDrillIn | null {
  if (paneId === "agents.skills") return "skills";
  if (paneId === "plugins.plugins") return "plugins";
  return null;
}

function initialToolsDrillIn(view: SettingsView): ToolsDrillIn | null {
  if (view.kind !== "section") return null;
  return drillInForPane(resolveSettingsTarget(view.section).pane);
}

/** The section a drill-in page belongs to, for the sidebar highlight. */
function sectionForView(view: SettingsView): SettingsSectionId | null {
  if (view.kind === "project" || view.kind === "folder") return "projects";
  if (view.kind === "plugin") return "tools";
  return null;
}

/** The sidebar highlight: none while searching, else the section in view or owning a drill-in. */
function selectedSidebarSection(
  view: SettingsView,
  searching: boolean,
  activeSection: SettingsSectionId,
): SettingsSectionId | null {
  if (searching) return null;
  return view.kind === "section" ? activeSection : sectionForView(view);
}

function useAvailabilityContext(): SettingsAvailabilityContext {
  const hosts = useHosts();
  const isDesktopApp = isElectronRuntime();
  const hardwareKeyboardPresent = useHardwareKeyboardPresent();
  const hasInstallation = readExecutionInstallation() !== null;
  const isLab = useIsLabInstallation();
  const projectScreens = useProjectScreensShown();
  return useMemo(
    () => ({
      isLab,
      projectScreens,
      isDesktopApp,
      hardwareKeyboardPresent,
      isWeb,
      isNative,
      hasHosts: hosts.length > 0,
      hasInstallation,
    }),
    [hasInstallation, hosts.length, isDesktopApp, hardwareKeyboardPresent, isLab, projectScreens],
  );
}

function useSettingsSections(context: SettingsAvailabilityContext): SettingsPageSection[] {
  return useMemo(
    () =>
      SETTINGS_SECTIONS.map((section) => ({
        id: section.id,
        label: section.label,
        panes: panesForSection(section.id, context),
      })).filter((section) => section.panes.length > 0),
    [context],
  );
}

/** Catalog entries for this device, translated, plus live names such as environments. */
function useSearchEntries(
  sections: readonly SettingsPageSection[],
  context: SettingsAvailabilityContext,
): ResolvedSettingsEntry[] {
  const { t } = useTranslation();
  const hosts = useHosts();
  return useMemo(() => {
    const available = new Set(sections.flatMap((section) => section.panes.map((pane) => pane.id)));
    const breadcrumbFor = (paneId: string) => {
      const pane = getPane(paneId);
      const section = pane ? getSection(pane.section) : null;
      return section && pane && section.label !== pane.label
        ? `${section.label} › ${pane.label}`
        : (section?.label ?? "");
    };
    const contextFor = (paneId: string) => {
      const pane = getPane(paneId);
      if (!pane) return [];
      const section = getSection(pane.section);
      // Section keywords stay out: they describe the whole section, and would
      // match every row in it. Section matches come from the pane filter.
      return [pane.label, section.label, ...(pane.keywords ?? [])];
    };
    const entries: ResolvedSettingsEntry[] = SETTINGS_ENTRIES.filter(
      (entry) => available.has(entry.pane) && isAvailable(entry, context),
    ).map((entry) => {
      const label = entry.labelKey ? t(entry.labelKey, { defaultValue: entry.label }) : entry.label;
      return {
        id: entry.id,
        // Rows drawn at the end of Host & Updates jump to the pane that draws them, so native
        // jumps (which land on panes, not rows) reach them.
        pane: (SYSTEM_MORE_SETTINGS as readonly string[]).includes(entry.id)
          ? SYSTEM_MORE_PANE
          : entry.pane,
        section: getPane(entry.pane)!.section,
        label,
        hint: entry.hintKey ? t(entry.hintKey, { defaultValue: entry.hint }) : entry.hint,
        // Keep the English label searchable when the interface is translated.
        keywords: label === entry.label ? entry.keywords : [entry.label, ...(entry.keywords ?? [])],
        context: contextFor(entry.pane),
        scope: entry.scope,
        breadcrumb: breadcrumbFor(entry.pane),
      };
    });
    if (available.has("environments.environments")) {
      for (const host of hosts) {
        entries.push({
          id: `environment:${host.serverId}`,
          pane: "environments.environments",
          section: "nodes",
          label: host.label,
          keywords: ["node", "environment", "host", host.serverId],
          context: contextFor("environments.environments"),
          scope: "device",
          breadcrumb: breadcrumbFor("environments.environments"),
        });
      }
    }
    return entries;
  }, [context, hosts, sections, t]);
}

// ---------------------------------------------------------------------------
// Trigger + sidebar style helpers
// ---------------------------------------------------------------------------

// Hover is CSS, so the fill clears when the list moves out from under a resting cursor. The
// selected item already wears the hover fill, so it needs no hover entry.

// On web a row's trailing glyph strokes with the row's CSS color, which brightens on hover.
const trailingGlyphColor = (theme: { colors: { foregroundMuted: string } }) =>
  isWeb ? "currentColor" : theme.colors.foregroundMuted;

function getActiveLocale(language: string | undefined): SupportedLocale {
  const parsed = parseAppLanguage(language);
  return parsed && parsed !== "system" ? parsed : "en";
}

// ---------------------------------------------------------------------------
// Section components
// ---------------------------------------------------------------------------

interface LanguageSectionProps {
  settings: AppSettings;
  handleLanguageChange: (language: AppLanguage) => void;
}

interface LanguageMenuItemProps {
  value: AppLanguage;
  activeLocale: SupportedLocale;
  selected: boolean;
  onChange: (value: AppLanguage) => void;
}

function LanguageMenuItem({ value, activeLocale, selected, onChange }: LanguageMenuItemProps) {
  const { t } = useTranslation();
  const handleSelect = useCallback(() => {
    onChange(value);
  }, [onChange, value]);
  const option = LANGUAGE_OPTIONS.find((entry) => entry.value === value);
  const label = option
    ? formatLanguageOptionLabel(option, activeLocale, t(option.labelKey))
    : value;

  return (
    <DropdownMenuItem selected={selected} onSelect={handleSelect}>
      {label}
    </DropdownMenuItem>
  );
}

function LanguageSection({ settings, handleLanguageChange }: LanguageSectionProps) {
  const { t, i18n } = useTranslation();
  const activeLocale = getActiveLocale(i18n.language);
  const selectedLanguageOption = LANGUAGE_OPTIONS.find(
    (option) => option.value === settings.language,
  );
  const languageLabel = selectedLanguageOption
    ? formatLanguageOptionLabel(
        selectedLanguageOption,
        activeLocale,
        t(selectedLanguageOption.labelKey),
      )
    : settings.language;
  const resolvedOption = LANGUAGE_OPTIONS.find((option) => option.value === activeLocale);
  const selectedLanguageLabel =
    settings.language === "system" && resolvedOption
      ? `${languageLabel} (${t(resolvedOption.labelKey)})`
      : languageLabel;
  return (
    <SettingsSection title={t("settings.general.language.label")}>
      <View style={settingsStyles.card}>
        <View style={settingsStyles.row}>
          <View style={settingsStyles.rowContent}>
            <Text style={settingsStyles.rowTitle}>{t("settings.general.language.label")}</Text>
            <Text style={settingsStyles.rowHint}>{t("settings.general.language.description")}</Text>
          </View>
          <DropdownMenu>
            <DropdownTrigger accessibilityRole="button" accessibilityLabel={selectedLanguageLabel}>
              {selectedLanguageLabel}
            </DropdownTrigger>
            <DropdownMenuContent side="bottom" align="end" width={300}>
              {LANGUAGE_OPTIONS.map((option) => (
                <LanguageMenuItem
                  key={option.value}
                  value={option.value}
                  activeLocale={activeLocale}
                  selected={settings.language === option.value}
                  onChange={handleLanguageChange}
                />
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </View>
      </View>
    </SettingsSection>
  );
}

interface DiagnosticsRowsProps {
  voiceAudioEngine: ReturnType<typeof useVoiceAudioEngineOptional>;
  isPlaybackTestRunning: boolean;
  playbackTestResult: string | null;
  handlePlaybackTest: () => Promise<void>;
  /** Separates the first row from rows above it in the shared card. */
  showTopBorder: boolean;
}

/** This device's diagnostic rows, rendered inside the Connected hosts card. */
function DiagnosticsRows({
  voiceAudioEngine,
  isPlaybackTestRunning,
  playbackTestResult,
  handlePlaybackTest,
  showTopBorder,
}: DiagnosticsRowsProps) {
  const { t } = useTranslation();
  const openAppDiagnostic = useAppDiagnosticStore((state) => state.open);
  const handlePlayPress = useCallback(() => {
    void handlePlaybackTest();
  }, [handlePlaybackTest]);
  const firstRowStyle = [settingsStyles.row, showTopBorder && settingsStyles.rowBorder];
  return (
    <>
      <View style={firstRowStyle} testID="app-diagnostic-row">
        <View style={settingsStyles.rowContent}>
          <Text style={settingsStyles.rowTitle}>{t("settings.diagnostics.app.rowTitle")}</Text>
          <Text style={settingsStyles.rowHint}>{t("settings.diagnostics.app.rowHint")}</Text>
        </View>
        <Button variant="secondary" size="sm" onPress={openAppDiagnostic}>
          {t("settings.diagnostics.app.run")}
        </Button>
      </View>
      <View style={[settingsStyles.row, settingsStyles.rowBorder]}>
        <View style={settingsStyles.rowContent}>
          <Text style={settingsStyles.rowTitle}>{t("settings.diagnostics.testAudio")}</Text>
          {playbackTestResult ? (
            <Text style={settingsStyles.rowHint}>{playbackTestResult}</Text>
          ) : null}
        </View>
        <Button
          variant="secondary"
          size="sm"
          onPress={handlePlayPress}
          disabled={!voiceAudioEngine || isPlaybackTestRunning}
        >
          {isPlaybackTestRunning
            ? t("settings.diagnostics.playing")
            : t("settings.diagnostics.playTest")}
        </Button>
      </View>
    </>
  );
}

function LegacyTerminalRow({ context }: { context: PaneContext }) {
  const { t } = useTranslation();
  return (
    <SettingsSection title="Renderer">
      <View style={settingsStyles.card}>
        <View style={settingsStyles.row} testID="legacy-terminal-renderer-row">
          <View style={settingsStyles.rowContent}>
            <Text style={settingsStyles.rowTitle}>
              {t("settings.diagnostics.legacyTerminalRenderer.label")}
            </Text>
            <Text style={settingsStyles.rowHint}>
              {t("settings.diagnostics.legacyTerminalRenderer.description")}
            </Text>
          </View>
          <Switch
            value={context.settings.useLegacyTerminalRenderer}
            onValueChange={context.onUseLegacyTerminalRendererChange}
            accessibilityLabel={t("settings.diagnostics.legacyTerminalRenderer.accessibilityLabel")}
            testID="legacy-terminal-renderer-switch"
          />
        </View>
      </View>
    </SettingsSection>
  );
}

interface AboutSectionProps {
  appVersionText: string;
  appBuildText: string;
}

function AboutSection({ appVersionText, appBuildText }: AboutSectionProps) {
  const { t } = useTranslation();
  return (
    <SettingsSection title={t("settings.about.title")}>
      <View style={settingsStyles.card}>
        <View style={settingsStyles.row}>
          <View style={settingsStyles.rowContent}>
            <Text style={settingsStyles.rowTitle}>{t("settings.about.appVersion")}</Text>
            <Text style={settingsStyles.rowHint}>{t("settings.about.thisDevice")}</Text>
          </View>
          <MarkHint label={t("settings.about.appVersion")} description={appBuildText}>
            <Text style={styles.aboutValue}>{appVersionText}</Text>
          </MarkHint>
        </View>
        <WhatsNewRow />
        <GitHubRow />
      </View>
    </SettingsSection>
  );
}

function openGitHub() {
  void openExternalUrl(VORTEO_GITHUB_URL);
}

function GitHubRow() {
  const { t } = useTranslation();
  const { theme } = useUnistyles();

  return (
    <Pressable
      style={[settingsStyles.row, settingsStyles.rowBorder, styles.trailingGlyphTint]}
      onPress={openGitHub}
      accessibilityRole="link"
      testID="settings-github"
    >
      <View style={styles.githubTitle}>
        <GitHubIcon color={theme.colors.foreground} size={theme.iconSize.sm} />
        <View style={settingsStyles.rowContent}>
          <Text style={settingsStyles.rowTitle}>{t("settings.about.github")}</Text>
          <Text style={settingsStyles.rowHint}>{t("settings.about.githubHint")}</Text>
        </View>
      </View>
      <ExternalLink size={theme.iconSize.sm} color={trailingGlyphColor(theme)} />
    </Pressable>
  );
}

function WhatsNewRow() {
  const { t } = useTranslation();
  const { theme } = useUnistyles();

  return (
    <Pressable
      style={[settingsStyles.row, settingsStyles.rowBorder, styles.trailingGlyphTint]}
      onPress={openChangelog}
      accessibilityRole="button"
      testID="settings-whats-new"
    >
      <View style={settingsStyles.rowContent}>
        <Text style={settingsStyles.rowTitle}>{t("changelog.title")}</Text>
        <Text style={settingsStyles.rowHint}>{t("settings.about.whatsNewHint")}</Text>
      </View>
      <ChevronRight size={theme.iconSize.sm} color={trailingGlyphColor(theme)} />
    </Pressable>
  );
}

function normalizeVersion(version: string | null | undefined): string | null {
  const trimmed = version?.trim();
  if (!trimmed) return null;
  return trimmed.replace(/^v/i, "");
}

/** Each host's daemon version, as this device sees it. */
function ConnectedHostsSection({ context }: { context: PaneContext }) {
  const { t } = useTranslation();
  const hosts = useHosts();
  if (hosts.length === 0) return null;
  return (
    <SettingsSection
      title={t("settings.about.connectedHosts")}
      info="Host versions for each environment. Diagnostics are under Advanced at the end of Host & Updates."
    >
      <View style={settingsStyles.card}>
        {hosts.map((host, index) => (
          <HostVersionRow
            key={host.serverId}
            host={host}
            showBorder={index > 0}
            clientVersion={context.appVersion}
          />
        ))}
      </View>
    </SettingsSection>
  );
}

/** This device's diagnostics, on About & Help beside the Help row that opens them. */
function DiagnosticsSection({
  context,
  scriptAccess,
}: {
  context: PaneContext;
  /** Says where scripts can read the installation, for installations that offer it. */
  scriptAccess: boolean;
}) {
  return (
    <SettingsSection title="Diagnostics">
      <View style={settingsStyles.card}>
        {scriptAccess ? (
          <SettingsRow
            label="Script access"
            hint="Scripts can read this installation's projects, workspaces and agents at /api/installation/overview. They need an observer credential issued by the Host."
          />
        ) : null}
        <DiagnosticsRows
          voiceAudioEngine={context.voiceAudioEngine}
          isPlaybackTestRunning={context.isPlaybackTestRunning}
          playbackTestResult={context.playbackTestResult}
          handlePlaybackTest={context.onPlaybackTest}
          showTopBorder={false}
        />
      </View>
    </SettingsSection>
  );
}

/** The end of Host & Updates: automation and the custom domain, when an installation exists. */
const SYSTEM_MORE_PANE = "maintenance.installation";
// System overview rows that the pane above draws rather than the overview itself.
const SYSTEM_MORE_SETTINGS = ["system.overview.customDomain", "system.overview.domain"] as const;

/** Lab only: what the live checkout serves, upstream merges and the system project. */
function DevelopmentPane() {
  return (
    <View testID="settings-development">
      <InstallationLiveDevelopment />
      <UpstreamUpdatesSection />
      <SystemProjectCard />
    </View>
  );
}

function HostVersionRow({
  host,
  showBorder,
  clientVersion,
}: {
  host: HostProfile;
  showBorder: boolean;
  clientVersion: string | null;
}) {
  const { t } = useTranslation();
  const isConnected = useHostRuntimeIsConnected(host.serverId);
  const daemonVersion = useSessionStore(
    (state) => state.sessions[host.serverId]?.serverInfo?.version ?? null,
  );
  const daemonBuild = useSessionStore(
    (state) => state.sessions[host.serverId]?.serverInfo?.build ?? null,
  );

  const rowStyle = useMemo(
    () => [settingsStyles.row, showBorder && settingsStyles.rowBorder],
    [showBorder],
  );

  const normalizedHost = normalizeVersion(daemonVersion);
  const normalizedClient = normalizeVersion(clientVersion);
  const isMismatch =
    normalizedHost !== null && normalizedClient !== null && normalizedHost !== normalizedClient;

  // The daemon's own build, which can differ from the interface's even at one version.
  const build = useMemo<BuildIdentity>(
    () => ({
      version: normalizedHost,
      ahead: daemonBuild?.ahead ?? null,
      commit: daemonBuild?.commit ?? null,
    }),
    [normalizedHost, daemonBuild],
  );
  let valueText: string;
  if (!isConnected) {
    valueText = t("settings.about.offline");
  } else if (normalizedHost) {
    valueText = formatBuildVersion(build);
  } else {
    valueText = "—";
  }

  const valueStyle = useMemo(
    () => [styles.aboutValue, isMismatch && styles.aboutVersionMismatch],
    [isMismatch],
  );

  return (
    <View style={rowStyle}>
      <View style={settingsStyles.rowContent}>
        <Text style={settingsStyles.rowTitle} numberOfLines={1}>
          {host.label}
        </Text>
        {isMismatch ? (
          <Text style={settingsStyles.rowHint}>{t("settings.about.versionDiffers")}</Text>
        ) : null}
      </View>
      <MarkHint label={host.label} description={`Host daemon ${describeBuild(build)}`}>
        <Text style={valueStyle} testID={`settings-host-version-${host.serverId}`}>
          {valueText}
        </Text>
      </MarkHint>
    </View>
  );
}

interface SidebarSectionButtonProps {
  sectionId: SettingsSectionId;
  label: string;
  subtitle?: string;
  icon: IconComponent;
  isSelected: boolean;
  layout: "desktop" | "mobile";
  bordered?: boolean;
  onSelect: (section: SettingsSectionId) => void;
}

const SIDEBAR_ICON_STROKE_WIDTH = 1.5;

function SidebarSectionButton({
  sectionId,
  label,
  subtitle,
  icon: Icon,
  isSelected,
  layout,
  bordered = false,
  onSelect,
}: SidebarSectionButtonProps) {
  const { theme } = useUnistyles();
  const compact = useIsCompactFormFactor();
  const isMobileList = layout === "mobile";
  const itemStyle = useMemo(() => {
    if (isMobileList) {
      return [sidebarStyles.mobileItem, bordered && sidebarStyles.mobileItemBorder];
    }
    return [
      isSelected
        ? [sidebarStyles.item, sidebarStyles.itemSelected]
        : [sidebarStyles.item, sidebarStyles.itemHoverable],
      compact && sidebarStyles.touchItem,
    ];
  }, [bordered, compact, isMobileList, isSelected]);
  const handlePress = useCallback(() => {
    onSelect(sectionId);
  }, [onSelect, sectionId]);
  const accessibilityState = useMemo(() => ({ selected: isSelected }), [isSelected]);
  // React Native Web drops `accessibilityState.selected`; the current section is announced by
  // `aria-current` instead.
  const webCurrent = useMemo(
    () => (isWeb && isSelected ? ({ "aria-current": "location" } as const) : null),
    [isSelected],
  );
  const labelStyle = useMemo(
    () => [
      isMobileList ? sidebarStyles.mobileLabel : sidebarStyles.label,
      isSelected && { color: theme.colors.foreground },
    ],
    [isMobileList, isSelected, theme.colors.foreground],
  );
  return (
    <Pressable
      {...webCurrent}
      accessibilityRole="button"
      accessibilityState={accessibilityState}
      onPress={handlePress}
      testID={`settings-section-${sectionId}`}
      style={itemStyle}
    >
      <Icon
        size={theme.iconSize.md}
        color={isSelected || isMobileList ? theme.colors.foreground : theme.colors.foregroundMuted}
        strokeWidth={SIDEBAR_ICON_STROKE_WIDTH}
      />
      {isMobileList ? (
        <>
          <View style={sidebarStyles.mobileText}>
            <Text style={labelStyle} numberOfLines={1}>
              {label}
            </Text>
            {subtitle ? (
              <Text style={sidebarStyles.mobileSubtitle} numberOfLines={1}>
                {subtitle}
              </Text>
            ) : null}
          </View>
          <ChevronRight size={theme.iconSize.sm} color={trailingGlyphColor(theme)} />
        </>
      ) : (
        <Text style={labelStyle} numberOfLines={1}>
          {label}
        </Text>
      )}
    </Pressable>
  );
}

interface SettingsSidebarProps {
  sections: readonly SettingsPageSection[];
  selectedSection: SettingsSectionId | null;
  onSelectSection: (section: SettingsSectionId) => void;
  onAddHost: () => void;
  onBackToWorkspace: () => void;
  search: SettingsSearchControls;
  layout: "desktop" | "mobile";
}

/** A docked frame keeps Settings at this narrow width instead of the workspace sidebar's. */
const DOCKED_SETTINGS_SIDEBAR_WIDTH = SETTINGS_DESKTOP_SIDEBAR_WIDTH - FLOATING_PANEL_INSET * 2;

function useSynchronizedSettingsSidebarWidth(enabled: boolean, fixedWidth: number | null) {
  const sidebarWidth = usePanelStore((state) => state.sidebarWidth);
  const setSidebarWidth = usePanelStore((state) => state.setSidebarWidth);
  const { width: windowWidth } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const ownsTopLeft = useOwnsWindowChromeCorner("top-left");
  const { sidebarNarrow: narrow } = useResponsiveSidebar();
  const viewportWidth = windowWidth - insets.left - insets.right;
  const visibleWidth = resolveDesktopSidebarWidth({
    requestedWidth: sidebarWidth,
    viewportWidth,
    compact: false,
    narrow,
    hasTopLeftWindowControls: ownsTopLeft,
  });
  const [resizePressed, setResizePressed] = useState(false);
  const startWidthRef = useRef(visibleWidth);
  const resizeWidth = useSharedValue(visibleWidth);
  const showResizeGrip = useCallback(() => setResizePressed(true), []);
  const hideResizeGrip = useCallback(() => setResizePressed(false), []);

  useEffect(() => {
    resizeWidth.value = visibleWidth;
  }, [resizeWidth, visibleWidth]);

  const beginPointerResize = useCallback(() => {
    const initialWidth = visibleWidth;
    let nextWidth = initialWidth;
    return {
      move: (delta: number) => {
        nextWidth = resolveDesktopSidebarWidth({
          requestedWidth: initialWidth + delta,
          viewportWidth,
        });
        resizeWidth.value = nextWidth;
      },
      finish: () => setSidebarWidth(nextWidth),
    };
  }, [resizeWidth, setSidebarWidth, viewportWidth, visibleWidth]);

  const handlePointerResize = usePointerResize({
    direction: "horizontal",
    begin: beginPointerResize,
    onDraggingChange: setResizePressed,
  });

  const resizeGesture = useMemo(
    () =>
      Gesture.Pan()
        .enabled(enabled)
        .hitSlop({ left: 8, right: 8, top: 0, bottom: 0 })
        .onBegin(() => {
          scheduleOnRN(showResizeGrip);
        })
        .activeOffsetX([-SIDEBAR_RESIZE_ACTIVATION_OFFSET, SIDEBAR_RESIZE_ACTIVATION_OFFSET])
        .failOffsetY([-SIDEBAR_RESIZE_FAIL_OFFSET, SIDEBAR_RESIZE_FAIL_OFFSET])
        .onStart((event) => {
          startWidthRef.current = visibleWidth - event.translationX;
          resizeWidth.value = visibleWidth;
        })
        .onUpdate((event) => {
          const next = resolveDesktopSidebarWidth({
            requestedWidth: startWidthRef.current + event.translationX,
            viewportWidth,
          });
          resizeWidth.value = next;
        })
        .onEnd(() => {
          runOnJS(setSidebarWidth)(resizeWidth.value);
        })
        .onFinalize(() => {
          scheduleOnRN(hideResizeGrip);
        }),
    [
      enabled,
      hideResizeGrip,
      resizeWidth,
      setSidebarWidth,
      showResizeGrip,
      viewportWidth,
      visibleWidth,
    ],
  );

  const animatedWidthStyle = useAnimatedStyle(
    () => ({ width: fixedWidth ?? resizeWidth.value }),
    [fixedWidth],
  );

  return {
    animatedWidthStyle,
    handlePointerResize,
    resizeGesture,
    resizePressed,
  };
}

function SettingsSidebarHeader({
  onBackToWorkspace,
  search,
}: {
  onBackToWorkspace: () => void;
  search: SettingsSearchControls;
}) {
  const { t } = useTranslation();
  return (
    <View style={sidebarStyles.sidebarDragArea}>
      <TitlebarDragRegion />
      <WindowChromeSafeArea placement="below" />
      {/* Back and search share one height and sit the same distance from either edge. */}
      <View style={sidebarStyles.modeHeader} testID="settings-mode-header">
        <Button
          variant="ghost"
          size="sm"
          leftIcon={ArrowLeft}
          onPress={onBackToWorkspace}
          testID="settings-back-to-workspace"
          style={sidebarStyles.backButton}
          accessibilityLabel={t("settings.backToWorkspace")}
        >
          {t("common.back")}
        </Button>
        <View {...searchLandmarkProps} style={sidebarStyles.search}>
          <SettingsSearchBox search={search} compact />
        </View>
      </View>
    </View>
  );
}

function SettingsDesktopSidebarFrame({
  desktopFrameStyle,
  outerContainerStyle,
  innerContainerStyle,
  sidebarHeight,
  onSidebarLayout,
  onBackToWorkspace,
  search,
  sidebarScrollOverflow,
  openUpdates,
  docked,
  resize,
  children,
}: {
  desktopFrameStyle: Parameters<typeof Animated.View>[0]["style"];
  outerContainerStyle: StyleProp<ViewStyle>;
  innerContainerStyle: StyleProp<ViewStyle>;
  sidebarHeight: number | null;
  onSidebarLayout: (event: LayoutChangeEvent) => void;
  onBackToWorkspace: () => void;
  search: SettingsSearchControls;
  sidebarScrollOverflow: ReturnType<typeof useScrollOverflow>;
  openUpdates: () => void;
  docked: boolean;
  resize: ReturnType<typeof useSynchronizedSettingsSidebarWidth>;
  children: ReactNode;
}) {
  return (
    <Animated.View style={desktopFrameStyle}>
      <View style={outerContainerStyle} onLayout={onSidebarLayout} testID="settings-sidebar">
        <SidebarHeightContext.Provider value={sidebarHeight}>
          <View style={innerContainerStyle}>
            <SettingsSidebarHeader onBackToWorkspace={onBackToWorkspace} search={search} />
            <ScrollView
              style={sidebarStyles.scrollBody}
              showsVerticalScrollIndicator={false}
              onLayout={sidebarScrollOverflow.onLayout}
              onContentSizeChange={sidebarScrollOverflow.onContentSizeChange}
              testID="settings-sidebar-scroll-body"
            >
              {children}
            </ScrollView>
            <SidebarBottomFooter
              includeGlobalCards={docked}
              topScrollRule={sidebarScrollOverflow.overflows}
              onOpenUpdates={openUpdates}
              versionTestID="settings-sidebar-version"
            />
          </View>
        </SidebarHeightContext.Provider>
      </View>
      {docked ? null : (
        <SidebarResizeHandle
          edge="right"
          floating
          onPointerDown={resize.handlePointerResize}
          gesture={resize.resizeGesture}
          pressed={resize.resizePressed}
          testID="settings-sidebar-resize-handle"
        />
      )}
    </Animated.View>
  );
}

function SettingsSidebar({
  sections,
  selectedSection,
  onSelectSection,
  onAddHost,
  onBackToWorkspace,
  search,
  layout,
}: SettingsSidebarProps) {
  const { checkNow } = useVortonUpdate();
  const sidebarScrollOverflow = useScrollOverflow();
  const [sidebarHeight, setSidebarHeight] = useState<number | null>(null);
  const handleSidebarLayout = useCallback((event: LayoutChangeEvent) => {
    const next = Math.round(event.nativeEvent.layout.height);
    if (next > 0) setSidebarHeight((current) => (current === next ? current : next));
  }, []);
  // The version footer checks for updates and shows the result where update
  // status lives, in Maintenance.
  const openUpdates = useCallback(() => {
    checkNow();
    onSelectSection("system");
  }, [onSelectSection, checkNow]);
  const { theme } = useUnistyles();
  const { t } = useTranslation();
  const hosts = useHosts();
  const hasHosts = hosts.length > 0;
  const enableBuiltInDaemonOption = useEnableBuiltInDaemonOption();
  const insets = useSafeAreaInsets();
  const isDesktop = layout === "desktop";
  const docked = useIsDockedChrome();
  const dockedWidth = useHeldDuringThemePreview(docked);
  // Settings matches and stays synchronized with the main workspace sidebar's width, except in a
  // docked frame, where it keeps its own.
  const resize = useSynchronizedSettingsSidebarWidth(
    isDesktop && !dockedWidth,
    dockedWidth ? DOCKED_SETTINGS_SIDEBAR_WIDTH : null,
  );
  const desktopFrameStyle = useMemo(
    () => [
      staticSidebarStyles.desktopSidebar,
      docked && staticSidebarStyles.desktopSidebarDocked,
      resize.animatedWidthStyle,
    ],
    [docked, resize.animatedWidthStyle],
  );
  const outerContainerStyle = useMemo(
    () => [
      isDesktop && !docked && floatingPanelStyles.surface,
      isDesktop && !docked && sidebarStyles.floatingContainer,
      isDesktop && docked && sidebarStyles.dockedContainer,
      isDesktop ? sidebarStyles.desktopContainer : sidebarStyles.mobileContainer,
    ],
    [docked, isDesktop],
  );
  const innerContainerStyle = useMemo(
    () => [{ flex: 1 }, isDesktop ? { paddingTop: insets.top } : null],
    [insets.top, isDesktop],
  );

  const sidebarBody = (
    <View style={sidebarStyles.list}>
      {/* The owner lock sits first, above the groups, centered across the sidebar. */}
      <View style={sidebarStyles.ownerSlot} testID="settings-owner-slot">
        <OwnerLockBadge reserveErrorSpace={false} />
      </View>
      <View {...navigationProps(t("settings.title"))}>
        {SETTINGS_GROUPS.map((group, groupIndex) => {
          const groupSections = sections.filter(
            (section) => getSection(section.id).group === group,
          );
          if (groupSections.length === 0) return null;
          return (
            <View
              key={group}
              testID={`settings-nav-group-${group.toLowerCase().replace(/\s+/g, "-")}`}
            >
              <View
                style={[
                  sidebarStyles.groupHeader,
                  groupIndex === 0 && sidebarStyles.groupHeaderFirst,
                ]}
              >
                <Text {...sidebarGroupHeading} style={sidebarStyles.groupLabel} numberOfLines={1}>
                  {t(SETTINGS_GROUP_LABEL_KEYS[group])}
                </Text>
                {group === "This Device" ? (
                  <View testID="settings-group-badge-local">
                    <StatusBadge label={t("settings.hostPicker.local")} size="xs" variant="muted" />
                  </View>
                ) : null}
              </View>
              <View {...listProps} style={isDesktop ? undefined : settingsStyles.card}>
                {groupSections.map((section, sectionIndex) => (
                  <View key={section.id} {...listItemProps}>
                    <SidebarSectionButton
                      sectionId={section.id}
                      label={section.label}
                      subtitle={getSection(section.id).subtitle}
                      icon={SECTION_ICONS[section.id]}
                      isSelected={selectedSection === section.id}
                      layout={layout}
                      bordered={!isDesktop && sectionIndex > 0}
                      onSelect={onSelectSection}
                    />
                  </View>
                ))}
              </View>
            </View>
          );
        })}
      </View>
      {hasHosts ? null : (
        <View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("settings.addHost")}
            onPress={onAddHost}
            testID="settings-add-host"
            style={[sidebarStyles.item, sidebarStyles.itemHoverable]}
          >
            <Plus
              size={theme.iconSize.md}
              color={theme.colors.foregroundMuted}
              strokeWidth={SIDEBAR_ICON_STROKE_WIDTH}
            />
            <Text style={sidebarStyles.label} numberOfLines={1}>
              {t("settings.addHost")}
            </Text>
          </Pressable>
          {enableBuiltInDaemonOption.visible ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("settings.enableBuiltInDaemon")}
              onPress={enableBuiltInDaemonOption.onPress}
              testID="settings-enable-built-in-daemon"
              style={[sidebarStyles.item, sidebarStyles.itemHoverable]}
            >
              <Server
                size={theme.iconSize.md}
                color={theme.colors.foregroundMuted}
                strokeWidth={SIDEBAR_ICON_STROKE_WIDTH}
              />
              <Text style={sidebarStyles.label} numberOfLines={1}>
                {t("settings.enableBuiltInDaemon")}
              </Text>
            </Pressable>
          ) : null}
        </View>
      )}
    </View>
  );

  if (!isDesktop) {
    return (
      <View style={outerContainerStyle} testID="settings-sidebar">
        {sidebarBody}
      </View>
    );
  }

  return (
    <SettingsDesktopSidebarFrame
      desktopFrameStyle={desktopFrameStyle}
      outerContainerStyle={outerContainerStyle}
      innerContainerStyle={innerContainerStyle}
      sidebarHeight={sidebarHeight}
      onSidebarLayout={handleSidebarLayout}
      onBackToWorkspace={onBackToWorkspace}
      search={search}
      sidebarScrollOverflow={sidebarScrollOverflow}
      openUpdates={openUpdates}
      docked={docked}
      resize={resize}
    >
      {sidebarBody}
    </SettingsDesktopSidebarFrame>
  );
}

// ---------------------------------------------------------------------------
// Panes
// ---------------------------------------------------------------------------

/** What pane bodies need from the settings screen. */
interface PaneContext {
  appVersion: string | null;
  appVersionText: string;
  appBuildText: string;
  isDesktopApp: boolean;
  settings: AppSettings;
  restartRequestId: string | null;
  voiceAudioEngine: ReturnType<typeof useVoiceAudioEngineOptional>;
  isPlaybackTestRunning: boolean;
  playbackTestResult: string | null;
  onAddHost: () => void;
  onHostRemoved: () => void;
  onLanguageChange: (language: AppLanguage) => void;
  onPlaybackTest: () => Promise<void>;
  onUseLegacyTerminalRendererChange: (value: boolean) => void;
  onOpenPane: (paneId: string) => void;
  onJump: (target: SettingsJumpTarget) => void;
  onOpenShortcuts: () => void;
  onOpenToolsDrillIn: (target: ToolsDrillIn) => void;
  hasHosts: boolean;
  /** Whether Installation controls render inside Host & Updates' Advanced group. */
  hasInstallation: boolean;
}

type InstallationPaneSection = Parameters<typeof InstallationSettingsContent>[0]["section"];

/**
 * Voice settings live on the Host daemon: the installation's Host when there is one,
 * otherwise the first saved host, the same rule the other host-backed panes use.
 */
function VoicePane() {
  const hosts = useHosts();
  const installation = readExecutionInstallation();
  const authority = installation?.environments.find((environment) => environment.kind === "host");
  const serverId = authority?.serverId ?? hosts[0]?.serverId;
  return serverId ? <HostVoicePage serverId={serverId} /> : null;
}

/** Connection check needs an installation with a valid origin URL. */
function hasValidInstallationOrigin(): boolean {
  const origin = readExecutionInstallation()?.origin;
  if (!origin) return false;
  try {
    return Boolean(new URL("/api/installation/health", origin).href);
  } catch {
    return false;
  }
}

function installationPane(section: InstallationPaneSection) {
  return (context: PaneContext) => (
    <InstallationSettingsContent section={section} onAddHost={context.onAddHost} />
  );
}

/**
 * Top Libraries hub inside Work › Tools & Skills: tapping Skills library or Plugins pushes its
 * full dedicated screen so Tools & Skills stays one clean scroll tall.
 */
function ToolsLibrariesSection({ context }: { context: PaneContext }) {
  const openSkills = useCallback(() => context.onOpenToolsDrillIn("skills"), [context]);
  const openPlugins = useCallback(() => context.onOpenToolsDrillIn("plugins"), [context]);
  return (
    <SettingsSection title="Libraries" testID="settings-tools-libraries">
      <SettingsCard>
        <SettingsDetailRow
          label="Skills library"
          hint="Search, orchestration skills, discovery paths & GitHub install"
          onPress={openSkills}
          testID="settings-tools-open-skills"
        />
        {context.hasHosts ? (
          <SettingsDetailRow
            label="Plugins"
            hint="Enable plugins, install extensions & open plugin screens"
            onPress={openPlugins}
            testID="settings-tools-open-plugins"
          />
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}

const DESKTOP_ADVANCED_PANES = ["agents.browserData", "agents.permissions"] as const;

/**
 * Panes that render rows indexed under another pane:
 * - Browser data renders inside Permissions' desktop Advanced group.
 * - Plugins drill-in row renders inside the Libraries card owned by `agents.skills`.
 * - The end of Host & Updates draws domain, live development and upstream updates.
 */
function advancedHostPanes(panes: ReadonlySet<string>, entryIds: ReadonlySet<string>): Set<string> {
  const hosts = new Set<string>();
  if (panes.has("agents.browserData")) hosts.add("agents.permissions");
  if (panes.has("plugins.plugins")) hosts.add("agents.skills");
  if (SYSTEM_MORE_SETTINGS.some((id) => entryIds.has(id))) hosts.add(SYSTEM_MORE_PANE);
  return hosts;
}

// One stable Reset per device group, so pane renders do not remount its button.
const RESET_BUTTONS = Object.fromEntries(
  (["chat", "sending", "openLocation", "editor", "files", "terminal"] as const).map((group) => [
    group,
    <ResetGroupButton key={group} group={group} />,
  ]),
) as Partial<Record<SettingsResetGroup, ReactNode>>;

/**
 * Puts a device group's Reset in the header of the pane's section. These pane components render
 * one section each, which takes the button as its header action.
 */
function withReset(group: SettingsResetGroup, pane: ReactNode): ReactNode {
  return (
    <SettingsSectionTrailing.Provider value={RESET_BUTTONS[group]}>
      {pane}
    </SettingsSectionTrailing.Provider>
  );
}

function SystemOverviewPane({ context }: { context: PaneContext }) {
  const health = useMemo(() => <SystemHealthSection onFix={context.onJump} />, [context.onJump]);
  return <SystemPane restartRequestId={context.restartRequestId} health={health} />;
}

/** Each catalog pane's body. Panes reuse the existing settings components. */
const PANE_RENDERERS: Record<string, (context: PaneContext) => ReactNode> = {
  "general.notifications": () => (
    <>
      <DesktopNotificationsSection />
      <WebPushSection />
    </>
  ),
  "general.installation": () => <InstallationNameSection />,
  "general.about": (context) => (
    <>
      <AboutSection appVersionText={context.appVersionText} appBuildText={context.appBuildText} />
      <HelpSection />
    </>
  ),
  "general.hosts": (context) => (
    <>
      {context.hasInstallation && hasValidInstallationOrigin() ? (
        <InstallationConnectionCheck />
      ) : null}
      <ConnectedHostsSection context={context} />
    </>
  ),
  "accounts.providers": installationPane("providers"),
  "accounts.newThread": () => <NewThreadProviderSection />,
  "accounts.profiles": installationPane("profiles"),
  "accounts.usage": installationPane("usage"),
  "agents.tools": installationPane("agents"),
  "agents.skills": (context) => <ToolsLibrariesSection context={context} />,
  "voice.voice": () => <VoicePane />,
  "agents.metadata": (context) =>
    METADATA_SETTING_UNDER_ADVANCED ? (
      <SettingsAdvancedGroup testID="settings-agents-advanced">
        {installationPane("metadata")(context)}
      </SettingsAdvancedGroup>
    ) : (
      installationPane("metadata")(context)
    ),
  // Browser data and Permissions are desktop-only and rarely changed, so they share one
  // Advanced group at the end of Chat & Input, rendered from the later of the two panes.
  "agents.browserData": () => null,
  "agents.permissions": () => (
    <SettingsAdvancedGroup panes={DESKTOP_ADVANCED_PANES} testID="settings-interface-advanced">
      <BrowserDataSection />
      <DesktopPermissionsSection />
    </SettingsAdvancedGroup>
  ),
  "chat.chat": () => withReset("chat", <ChatSection />),
  "chat.sending": () => withReset("sending", <SendingSection />),
  "chat.openLocation": () => withReset("openLocation", <OpenLocationSection />),
  "chat.editor": () => withReset("editor", <EditorSection />),
  "chat.files": () => withReset("files", <FilesSection />),
  "chat.shortcuts": (context) => (
    <SettingsSection title="Keyboard">
      <SettingsCard>
        <SettingsDetailRow
          label="Keyboard shortcuts"
          hint="View and customize shortcuts"
          onPress={context.onOpenShortcuts}
          testID="settings-keyboard-shortcuts"
        />
      </SettingsCard>
    </SettingsSection>
  ),
  "terminal.terminal": (context) => (
    <>
      {withReset("terminal", <TerminalSection />)}
      {isNative ? (
        <SettingsAdvancedGroup testID="settings-terminal-advanced">
          <LegacyTerminalRow context={context} />
        </SettingsAdvancedGroup>
      ) : null}
    </>
  ),
  "terminal.profiles": installationPane("terminals"),
  "appearance.appearance": () => <AppearanceSection />,
  "appearance.sidebar": () => (
    <>
      <SidebarNavSection />
      <FolderSidebarSettings />
    </>
  ),
  "appearance.language": (context) => (
    <LanguageSection settings={context.settings} handleLanguageChange={context.onLanguageChange} />
  ),
  "workspaces.newWorkspace": () => <WorkspaceDefaultsSection />,
  // The project list is a bare card; the heading gives it the same rhythm as every other pane.
  "workspaces.projects": (context) => (
    <SettingsSection title="Projects">{installationPane("projects")(context)}</SettingsSection>
  ),
  "workspaces.importConversations": () => <ImportConversationsSection />,
  "workspaces.workspaces": installationPane("workspaces"),
  "workspaces.projectScreens": () => <ProjectScreensSection />,
  // Unified Nodes section under Work (retires the colliding Workers / legacy Environments labels).
  // The section title already reads "Nodes", so the pane body needs no duplicate heading.
  "environments.environments": (context) => (
    <View style={settingsStyles.section} testID="settings-environments-group">
      <EnvironmentsPane onHostRemoved={context.onHostRemoved} />
    </View>
  ),
  "environments.connections": installationPane("connections"),
  // Plugins renders as a drill-in from the Libraries card in Tools & Skills (`agents.skills`).
  "plugins.plugins": () => null,
  "plugins.integrations": () => <IntegrationsSection />,
  "maintenance.installation": () => (
    <View testID="settings-system-more">
      <InstallationSystemAdvanced />
    </View>
  ),
  "about.diagnostics": (context) => (
    <DiagnosticsSection context={context} scriptAccess={context.hasInstallation} />
  ),
  "development.development": () => <DevelopmentPane />,
  "system.health": () => (
    <>
      <OwnerLockNotice />
      <PrimaryConnectionSection />
    </>
  ),
  // One status card: the Host, restarts, updates and, only when there are any, what needs the
  // owner. The health list keeps its own anchor inside the card, so its address still lands on it.
  "system.overview": (context) => <SystemOverviewPane context={context} />,
};

// ---------------------------------------------------------------------------
// Drill-in pages
// ---------------------------------------------------------------------------

function SettingsDetailOverlay({
  view,
  shortcutsOpen,
  onClose,
}: {
  view: SettingsView;
  shortcutsOpen: boolean;
  onClose: () => void;
}) {
  const plugins = useInstalledPlugins();
  const header = useMemo(() => {
    if (view.kind !== "plugin") return { title: "Keyboard shortcuts" };
    const plugin = plugins.find(
      (item) => item.serverId === view.serverId && item.id === view.pluginId,
    );
    const screen = plugin?.settingsScreens.find((item) => item.id === view.screenId);
    return {
      title: screen && plugin ? plugin.i18n.resolve(screen.title, plugin.locale) : view.pluginId,
    };
  }, [plugins, view]);
  if (view.kind === "project")
    return (
      <ProjectSettingsScreen
        serverId={view.serverId}
        projectId={view.projectId}
        onBackToProjects={onClose}
      />
    );
  if (view.kind === "folder")
    return <FolderSettingsScreen folderId={view.folderId} onClose={onClose} />;
  if (!shortcutsOpen && view.kind !== "plugin") return null;
  return (
    <AdaptiveModalSheet
      visible
      header={header}
      desktopMaxWidth={720}
      onClose={onClose}
      testID="settings-detail-modal"
    >
      {view.kind === "plugin" ? (
        <PluginSettingsContent
          serverId={view.serverId}
          pluginId={view.pluginId}
          screenId={view.screenId}
          onBackToPlugins={onClose}
          showBackToPlugins={false}
        />
      ) : (
        <KeyboardShortcutsSection />
      )}
    </AdaptiveModalSheet>
  );
}
function ToolsDrillInView({
  target,
  isCompactLayout,
  bottomInset,
  headerSearch,
  onBack,
  onAddHost,
}: {
  target: ToolsDrillIn;
  isCompactLayout: boolean;
  bottomInset: number;
  headerSearch?: ReactNode;
  onBack: () => void;
  onAddHost: () => void;
}) {
  const contentStyle = useMemo(
    () => [styles.drillInContent, { paddingBottom: (isCompactLayout ? 0 : bottomInset) + 32 }],
    [bottomInset, isCompactLayout],
  );
  return (
    <>
      {!isCompactLayout ? (
        <View style={desktopStyles.chrome}>
          <TitlebarDragRegion />
          <WindowChromeSafeArea placement="below" />
        </View>
      ) : null}
      <BackHeader
        title={target === "skills" ? "Skills library" : "Plugins"}
        onBack={onBack}
        rightContent={headerSearch}
      />
      <ScrollView
        style={styles.scrollView}
        contentContainerStyle={contentStyle}
        keyboardShouldPersistTaps="handled"
        testID={`settings-tools-drillin-${target}`}
      >
        <View style={styles.drillInColumn}>
          {target === "skills" ? (
            <SkillLibraryContent />
          ) : (
            <InstallationSettingsContent section="plugins" onAddHost={onAddHost} />
          )}
        </View>
      </ScrollView>
    </>
  );
}

function SettingsDetailPane({
  view,
  activeToolsDrillIn,
  isCompactLayout,
  hasBackHeader,
  bottomInset,
  searching,
  activeLabel,
  settingsTitle,
  headerSearch,
  children,
  shortcutsOpen,
  onCloseToolsDrillIn,
  onCloseShortcuts,
  onBackFromDetail,
  onBackFromSection,
  onBackToWorkspace,
  onAddHost,
}: {
  view: SettingsView;
  activeToolsDrillIn: ToolsDrillIn | null;
  isCompactLayout: boolean;
  hasBackHeader: boolean;
  bottomInset: number;
  searching: boolean;
  activeLabel: string | undefined;
  settingsTitle: string;
  headerSearch?: ReactNode;
  children: ReactNode;
  shortcutsOpen: boolean;
  onCloseToolsDrillIn: () => void;
  onCloseShortcuts: () => void;
  onBackFromDetail: () => void;
  onBackFromSection: () => void;
  onBackToWorkspace: () => void;
  onAddHost: () => void;
}) {
  const [bounds, setBounds] = useState<Omit<CombinedLayout, "hasBackHeader"> | null>(null);
  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    if (width > 0 && height > 0) {
      setBounds((current) =>
        current?.width === width && current.height === height ? current : { width, height },
      );
    }
  }, []);
  const layout = useMemo(
    () => (bounds ? { ...bounds, hasBackHeader } : null),
    [bounds, hasBackHeader],
  );
  return (
    <CombinedSettingsContext.Provider value={layout}>
      <View style={styles.container} onLayout={handleLayout}>
        {activeToolsDrillIn ? (
          <ToolsDrillInView
            target={activeToolsDrillIn}
            isCompactLayout={isCompactLayout}
            bottomInset={bottomInset}
            headerSearch={headerSearch}
            onBack={onCloseToolsDrillIn}
            onAddHost={onAddHost}
          />
        ) : (
          <>
            {hasBackHeader ? (
              <BackHeader
                title={view.kind === "section" && !searching ? activeLabel : settingsTitle}
                onBack={view.kind === "section" ? onBackFromSection : onBackToWorkspace}
                rightContent={headerSearch}
              />
            ) : (
              // The sidebar owns the top-left corner, so a desktop header would hold nothing but
              // height. Reserve space only where window controls overlap the page, and keep the drag
              // region over that space.
              <View style={desktopStyles.chrome}>
                <TitlebarDragRegion />
                <WindowChromeSafeArea placement="below" />
              </View>
            )}
            {children}
          </>
        )}
        <SettingsDetailOverlay
          view={view}
          shortcutsOpen={shortcutsOpen}
          onClose={shortcutsOpen ? onCloseShortcuts : onBackFromDetail}
        />
      </View>
    </CombinedSettingsContext.Provider>
  );
}

// ---------------------------------------------------------------------------
// Main screen
// ---------------------------------------------------------------------------

export interface SettingsScreenProps {
  view: SettingsView;
  preserveAddress?: boolean;
  installationRequested?: boolean;
  restartRequestId?: string | null;
  /** Catalog entry id to scroll to and highlight, from `?setting=`. */
  settingId?: string | null;
}

function showsSettingsPage(view: SettingsView, shortcutsOpen: boolean, searching: boolean) {
  return (view.kind === "section" && !shortcutsOpen) || searching;
}

/**
 * While this page is in front and showing its sections, outside controls such as "System needs
 * attention" jump here instead of pushing another settings page over it.
 */
function useSettingsJumpListener(
  page: { view: SettingsView; shortcutsOpen: boolean; searching: boolean; loading: boolean },
  jumpTo: (target: SettingsJumpTarget) => void,
) {
  const enabled =
    !page.loading &&
    page.view.kind === "section" &&
    showsSettingsPage(page.view, page.shortcutsOpen, page.searching);
  useFocusEffect(
    useCallback(() => (enabled ? registerSettingsJump(jumpTo) : undefined), [enabled, jumpTo]),
  );
}

function useToolsDrillIn(view: SettingsView) {
  const routeToolsDrillIn = initialToolsDrillIn(view);
  const [toolsDrillIn, setToolsDrillIn] = useState<ToolsDrillIn | null>(routeToolsDrillIn);
  useEffect(() => {
    setToolsDrillIn(routeToolsDrillIn);
  }, [routeToolsDrillIn]);
  const openToolsDrillIn = useCallback((target: ToolsDrillIn) => {
    setToolsDrillIn(target);
  }, []);
  const closeToolsDrillIn = useCallback(() => {
    setToolsDrillIn(null);
  }, []);
  return { toolsDrillIn, openToolsDrillIn, closeToolsDrillIn };
}

const EDITOR_MIN = 520;

function useSettingsLayout(
  view: SettingsView,
  navigation: ReturnType<typeof useSettingsNavigation>,
  isCompactLayout: boolean,
) {
  const { query, request } = navigation;
  const { width } = useWindowDimensions();
  const foldMenu =
    view.kind === "section" &&
    !isCompactLayout &&
    width < SETTINGS_DESKTOP_SIDEBAR_WIDTH + EDITOR_MIN;
  const [menuRequest, setMenuRequest] = useState<typeof request | null>(null);
  if (menuRequest && (!foldMenu || menuRequest !== request)) setMenuRequest(null);
  const menuOpen = foldMenu && menuRequest === request;
  const openMenu = useCallback(() => setMenuRequest(request), [request]);
  const back = (leave: () => void, standard: () => void) => {
    if (menuOpen) return leave;
    return foldMenu ? openMenu : standard;
  };

  return {
    foldMenu,
    hasBackHeader: isCompactLayout || foldMenu,
    showIndex: menuOpen && !query.trim(),
    menuOpen,
    back,
  };
}

export default function SettingsScreen({
  view,
  preserveAddress = false,
  installationRequested = false,
  restartRequestId = null,
  settingId = null,
}: SettingsScreenProps) {
  const docked = useIsDockedChrome();
  const router = useRouter();
  const { t } = useTranslation();
  const voiceAudioEngine = useVoiceAudioEngineOptional();
  const { settings, isLoading: settingsLoading, updateSettings } = useAppSettings();
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const openShortcuts = useCallback(() => setShortcutsOpen(true), []);
  const closeShortcuts = useCallback(() => setShortcutsOpen(false), []);
  const { toolsDrillIn, openToolsDrillIn, closeToolsDrillIn } = useToolsDrillIn(view);
  const [isPlaybackTestRunning, setIsPlaybackTestRunning] = useState(false);
  const [playbackTestResult, setPlaybackTestResult] = useState<string | null>(null);
  const isDesktopApp = isElectronRuntime();
  const appVersion = resolveAppVersion();
  const appBuild = resolveInterfaceBuild(appVersion);
  const appVersionText = formatBuildVersion(appBuild);
  const appBuildText = `Interface ${describeBuild(appBuild)}`;
  const isCompactLayout = useIsCompactFormFactor();
  const insets = useSafeAreaInsets();
  const insetBottomStyle = useMemo(() => ({ paddingBottom: insets.bottom }), [insets.bottom]);

  const availability = useAvailabilityContext();
  const sections = useSettingsSections(availability);
  const entries = useSearchEntries(sections, availability);
  const navigation = useSettingsNavigation({
    view,
    preserveAddress,
    installationRequested,
    restartRequestId,
    settingId,
    isCompactLayout,
    hasInstallation: availability.hasInstallation,
    sections,
    entries,
  });
  const { foldMenu, hasBackHeader, showIndex, menuOpen, back } = useSettingsLayout(
    view,
    navigation,
    isCompactLayout,
  );
  const {
    query,
    search: navigationSearch,
    results,
    request,
    handleSelectSection,
    handleSelectResult,
  } = navigation;
  const selectSection = useCallback(
    (section: SettingsSectionId) => {
      closeToolsDrillIn();
      closeShortcuts();
      handleSelectSection(section);
    },
    [closeShortcuts, closeToolsDrillIn, handleSelectSection],
  );
  const selectResult = useCallback(
    (entry: ResolvedSettingsEntry) => {
      closeShortcuts();
      const drillIn = drillInForPane(entry.pane);
      if (drillIn) {
        if (view.kind === "section") {
          handleSelectResult(entry);
          openToolsDrillIn(drillIn);
        } else {
          const href = buildSettingsSectionRoute(drillIn);
          if (isCompactLayout) router.push(href);
          else router.replace(href);
        }
        return;
      }
      closeToolsDrillIn();
      handleSelectResult(entry);
    },
    [
      closeShortcuts,
      closeToolsDrillIn,
      handleSelectResult,
      isCompactLayout,
      openToolsDrillIn,
      router,
      view.kind,
    ],
  );
  // Enter picks the highlighted result the same way a tap does, drill-ins included.
  const search = useMemo<SettingsSearchControls>(
    () => ({
      ...navigationSearch,
      onSubmit: () => {
        const chosen =
          results.find((result) => result.entry.id === navigationSearch.activeResultId) ??
          results[0];
        if (chosen) selectResult(chosen.entry);
      },
    }),
    [navigationSearch, results, selectResult],
  );
  const jumpTo = useCallback(
    (target: SettingsJumpTarget) => {
      const drillIn = drillInForPane(target.pane);
      if (drillIn) {
        navigation.jumpTo(target);
        openToolsDrillIn(drillIn);
        return;
      }
      closeToolsDrillIn();
      navigation.jumpTo(target);
    },
    [closeToolsDrillIn, navigation, openToolsDrillIn],
  );
  const headerSearch = useMemo(
    () =>
      hasBackHeader ? (
        <View style={styles.headerSearch} testID="settings-header-search">
          <SettingsSearchBox search={search} fitPlaceholder />
        </View>
      ) : undefined,
    [hasBackHeader, search],
  );
  useSettingsSearchShortcut();
  const searching = query.trim().length > 0;

  const handleLanguageChange = useCallback(
    (language: AppLanguage) => {
      void updateSettings({ language });
    },
    [updateSettings],
  );

  const handleUseLegacyTerminalRendererChange = useCallback(
    (useLegacyTerminalRenderer: boolean) => {
      void updateSettings({ useLegacyTerminalRenderer });
    },
    [updateSettings],
  );

  const handlePlaybackTest = useCallback(async () => {
    if (!voiceAudioEngine || isPlaybackTestRunning) {
      return;
    }

    setIsPlaybackTestRunning(true);
    setPlaybackTestResult(null);

    try {
      await voiceAudioEngine.initialize();
      voiceAudioEngine.stop();
      await voiceAudioEngine.play(thinkingToneSource);
      setPlaybackTestResult(null);
    } catch (error) {
      console.error("[Settings] Playback test failed", error);
      setPlaybackTestResult(
        t("settings.diagnostics.playbackFailed", { message: toErrorMessage(error) }),
      );
    } finally {
      setIsPlaybackTestRunning(false);
    }
  }, [isPlaybackTestRunning, t, voiceAudioEngine]);

  const handleHostAdded = useCallback(
    (serverId: string) => {
      selectSettingsHost(serverId);
      const target = buildSettingsHostSectionRoute(serverId, "host");
      if (isCompactLayout) {
        router.push(target);
      } else {
        router.replace(target);
      }
    },
    [isCompactLayout, router],
  );

  const handleAddHost = useAddHost({ onAdded: handleHostAdded });

  const handleHostRemoved = useCallback(() => {
    if (isCompactLayout) {
      router.replace("/settings");
    } else {
      router.replace(buildSettingsSectionRoute("connection"));
    }
  }, [isCompactLayout, router]);

  const handleBackFromDetail = useCallback(() => {
    if (view.kind === "plugin") {
      router.dismissTo(buildSettingsSectionRoute("plugins"));
      return;
    }
    returnFromSettings(view);
  }, [router, view]);

  const handleBackToWorkspace = useCallback(() => {
    returnFromSettings({ kind: "root" });
  }, []);

  const paneContext = useMemo<PaneContext>(
    () => ({
      appVersion,
      appVersionText,
      appBuildText,
      isDesktopApp,
      settings,
      restartRequestId,
      voiceAudioEngine,
      isPlaybackTestRunning,
      playbackTestResult,
      onAddHost: handleAddHost,
      onHostRemoved: handleHostRemoved,
      onLanguageChange: handleLanguageChange,
      onPlaybackTest: handlePlaybackTest,
      onUseLegacyTerminalRendererChange: handleUseLegacyTerminalRendererChange,
      onOpenPane: navigation.openPane,
      onJump: jumpTo,
      onOpenShortcuts: openShortcuts,
      onOpenToolsDrillIn: openToolsDrillIn,
      hasHosts: availability.hasHosts,
      hasInstallation: availability.hasInstallation,
    }),
    [
      appVersion,
      appVersionText,
      appBuildText,
      handleAddHost,
      handleHostRemoved,
      handleLanguageChange,
      handlePlaybackTest,
      handleUseLegacyTerminalRendererChange,
      isDesktopApp,
      isPlaybackTestRunning,
      navigation.openPane,
      jumpTo,
      openToolsDrillIn,
      availability.hasHosts,
      availability.hasInstallation,
      openShortcuts,
      playbackTestResult,
      restartRequestId,
      settings,
      voiceAudioEngine,
    ],
  );
  // Advanced groups and Libraries cards that render rows indexed under another pane keep their
  // host pane visible when those rows match a search.
  const searchHostPanes = useCallback(
    (panes: ReadonlySet<string>, entryIds: ReadonlySet<string>) =>
      advancedHostPanes(panes, entryIds),
    [],
  );
  const renderPane = useCallback(
    (paneId: string): ReactNode => PANE_RENDERERS[paneId]?.(paneContext) ?? null,
    [paneContext],
  );

  useSettingsJumpListener({ view, shortcutsOpen, searching, loading: settingsLoading }, jumpTo);

  const focus = view.kind === "section" ? (view.focus ?? null) : null;
  const activeToolsDrillIn = !searching && view.kind === "section" ? toolsDrillIn : null;

  // A jump can name a section whose panes have yet to mount.
  const pageSection = request.section;
  const displayedSections = useMemo(
    () => visibleSettingsSections(sections, pageSection, view, searching),
    [pageSection, searching, sections, view],
  );

  if (settingsLoading) {
    return (
      <View style={styles.loadingContainer}>
        <Text style={styles.loadingText}>{t("settings.loading")}</Text>
      </View>
    );
  }

  const sectionIndex = (
    <ScrollView style={styles.scrollView} keyboardShouldPersistTaps="handled">
      <SettingsSidebar
        sections={sections}
        selectedSection={null}
        onSelectSection={selectSection}
        onAddHost={handleAddHost}
        onBackToWorkspace={handleBackToWorkspace}
        search={search}
        layout="mobile"
      />
    </ScrollView>
  );
  const scrollPage = (
    <SettingsFocusContext.Provider value={focus}>
      <SettingsScrollPage
        hidden={showIndex}
        sections={displayedSections}
        renderPane={renderPane}
        request={request}
        onActiveSectionChange={navigation.handleActiveSectionChange}
        query={query}
        results={results}
        matchedPanes={navigation.matchedPanes}
        selectedResult={navigation.selectedResult}
        onSelectResult={selectResult}
        bottomInset={isCompactLayout ? 0 : insets.bottom}
        searchHostPanes={searchHostPanes}
      />
    </SettingsFocusContext.Provider>
  );

  const activeLabel = menuOpen
    ? t("settings.title")
    : sections.find((section) => section.id === pageSection)?.label;
  const detailPage = (
    <SettingsDetailPane
      view={view}
      activeToolsDrillIn={activeToolsDrillIn}
      isCompactLayout={isCompactLayout}
      hasBackHeader={hasBackHeader}
      bottomInset={insets.bottom}
      searching={searching}
      activeLabel={activeLabel}
      settingsTitle={t("settings.title")}
      headerSearch={headerSearch}
      shortcutsOpen={shortcutsOpen}
      onCloseToolsDrillIn={closeToolsDrillIn}
      onCloseShortcuts={closeShortcuts}
      onBackFromDetail={handleBackFromDetail}
      onBackFromSection={back(handleBackToWorkspace, handleBackFromDetail)}
      onBackToWorkspace={handleBackToWorkspace}
      onAddHost={handleAddHost}
    >
      {showIndex ? sectionIndex : null}
      {scrollPage}
    </SettingsDetailPane>
  );

  const selectedSection = selectedSidebarSection(
    view,
    searching,
    activeToolsDrillIn ? "tools" : pageSection,
  );

  // Keep the phone header mounted while results replace the index, preserving input focus.
  if (isCompactLayout) {
    const root = view.kind === "root";
    return (
      <SettingsCloseGesture onClose={handleBackToWorkspace}>
        <View {...mainLandmarkProps} style={[styles.container, insetBottomStyle]}>
          {root ? (
            <>
              <BackHeader
                title={t("settings.title")}
                onBack={handleBackToWorkspace}
                rightContent={headerSearch}
              />
              {searching ? scrollPage : sectionIndex}
            </>
          ) : (
            detailPage
          )}
          <SidebarBottomFooter
            surface="phone-settings"
            includeGlobalCards={docked}
            topScrollRule={false}
          />
        </View>
      </SettingsCloseGesture>
    );
  }

  // Desktop split view — mirrors AppContainer: sidebar owns the titlebar drag
  // region + traffic-light padding; detail pane renders whatever header the
  // selected section provides.
  return (
    <View style={styles.container}>
      <View style={desktopStyles.row}>
        {!foldMenu ? (
          <WindowChromeRegion corners="top-left">
            <SettingsSidebar
              sections={sections}
              selectedSection={selectedSection}
              onSelectSection={selectSection}
              onAddHost={handleAddHost}
              onBackToWorkspace={handleBackToWorkspace}
              search={search}
              layout="desktop"
            />
          </WindowChromeRegion>
        ) : null}
        <WindowChromeRegion corners={foldMenu ? "both" : "top-right"}>
          <View
            {...mainLandmarkProps}
            style={desktopStyles.contentPane}
            testID="settings-detail-pane"
          >
            {detailPage}
          </View>
        </WindowChromeRegion>
      </View>
    </View>
  );
}

// ---------------------------------------------------------------------------
// Styles
// ---------------------------------------------------------------------------

const styles = StyleSheet.create((theme) => ({
  loadingContainer: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
    alignItems: "center",
    justifyContent: "center",
  },
  loadingText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  container: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
  },
  scrollView: {
    flex: 1,
  },
  drillInContent: {
    paddingTop: theme.spacing[4],
  },
  drillInColumn: {
    width: "100%",
    maxWidth: 720,
    alignSelf: "center",
    paddingHorizontal: theme.spacing[4],
  },
  aboutInstallation: { marginBottom: theme.spacing[3] },
  aboutValue: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  aboutVersionMismatch: {
    color: theme.colors.palette.amber[500],
  },
  aboutErrorText: {
    color: theme.colors.palette.red[300],
    fontSize: theme.fontSize.sm,
    marginTop: theme.spacing[1],
  },
  trailingGlyphTint: hoverStyle(
    { color: theme.colors.foreground },
    { color: theme.colors.foregroundMuted },
  ),
  githubTitle: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
  },
  headerSearch: {
    height: theme.shape.sidebarControlHeight,
    flexDirection: "row",
    justifyContent: "flex-end",
  },
  aboutUpdateActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
  },
  placeholder: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: theme.spacing[8],
  },
  placeholderText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
}));

// Landmarks: the section list is navigation, the search field a search region and the page main.
// React Native Web renders `role`; native has no landmark equivalent.
const mainLandmarkProps = isWeb ? ({ role: "main" } as const) : {};
// React Native's Role type lacks "search"; react-native-web passes it through.
const searchLandmarkProps: object = isWeb ? { role: "search" } : {};
const listProps = isWeb ? ({ role: "list" } as const) : {};
const listItemProps = isWeb ? ({ role: "listitem" } as const) : {};
function navigationProps(label: string) {
  return isWeb ? ({ role: "navigation", "aria-label": label } as const) : {};
}
// Sidebar group labels name the lists under them, one level below the page.
const sidebarGroupHeading = isWeb
  ? ({ accessibilityRole: "header", "aria-level": 2 } as const)
  : ({ accessibilityRole: "header" } as const);

const desktopStyles = StyleSheet.create({
  chrome: { position: "relative" },
  row: {
    flex: 1,
    flexDirection: "row",
  },
  contentPane: {
    flex: 1,
  },
});

// Static styles for Animated.View so Reanimated and Unistyles never contend on the same node.
const staticSidebarStyles = RNStyleSheet.create({
  desktopSidebar: {
    position: "relative" as const,
    margin: SIDEBAR_OUTER_GAP,
    zIndex: 10,
  },
  desktopSidebarDocked: {
    margin: 0,
  },
});

const sidebarStyles = StyleSheet.create((theme) => ({
  floatingContainer: {
    overflow: "hidden",
  },
  // Flush against the window edge, closed by a 1px line, in the sidebar tone.
  dockedContainer: {
    borderRightWidth: theme.borderWidth[1],
    borderRightColor: theme.colors.border,
    backgroundColor: theme.colors.depthWorkspace,
    overflow: "hidden",
  },
  desktopContainer: {
    flex: 1,
  },
  scrollBody: {
    flex: 1,
    // Font changes must preserve the sidebar offset, not anchor its group headings.
    ...(isWeb ? { overflowAnchor: "none" as const } : {}),
  },
  // Fills what Back leaves, so the field is as wide as the row allows.
  search: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    marginLeft: theme.spacing[2],
  },
  ownerSlot: { paddingTop: theme.spacing[1] },
  modeHeader: {
    height: theme.shape.headerHeight,
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: theme.spacing[2],
    borderBottomWidth: theme.docked ? 1 : 0,
    borderBottomColor: theme.colors.border,
  },
  backButton: {
    flexShrink: 0,
    minWidth: 0,
    justifyContent: "flex-start",
    borderRadius: SIDEBAR_CONTROL_HEIGHT / 2,
    height: SIDEBAR_CONTROL_HEIGHT,
    minHeight: SIDEBAR_CONTROL_HEIGHT,
    paddingHorizontal: theme.spacing[2],
  },
  sidebarDragArea: {
    position: "relative",
  },
  mobileContainer: {
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
  },
  list: {
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    gap: theme.spacing[0.5],
  },
  // Every group label gets the same room above it, whatever precedes it (#671).
  groupHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1],
    marginTop: theme.spacing[3],
  },
  groupHeaderFirst: {
    marginTop: theme.spacing[1],
  },
  groupLabel: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
    letterSpacing: 0.5,
    textTransform: "uppercase",
    color: theme.colors.foregroundExtraMuted,
    flexShrink: 1,
  },
  item: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    minHeight: 30,
    paddingVertical: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
  },
  touchItem: { minHeight: 44 },
  mobileItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    minHeight: 46,
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
  },
  mobileItemBorder: {
    borderTopWidth: theme.borderWidth[1],
    borderTopColor: theme.colors.border,
  },
  mobileText: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  mobileLabel: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foreground,
  },
  mobileSubtitle: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  itemHoverable: hoverStyle({ backgroundColor: theme.colors.surfaceSidebarHover }),
  // Distinct from hover, so the current section reads as current, not as under the pointer.
  itemSelected: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
  },
  label: {
    fontSize: theme.fontSize.base,
    color: theme.colors.foregroundMuted,
    fontWeight: theme.fontWeight.normal,
    flex: 1,
  },
  pickerTrigger: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    minHeight: 28,
    paddingVertical: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
  },
  pickerTriggerHovered: {
    backgroundColor: theme.colors.surfaceSidebarHover,
  },
  pickerTriggerLabel: {
    flex: 1,
    minWidth: 0,
    fontSize: theme.fontSize.base,
    color: theme.colors.foreground,
    fontWeight: theme.fontWeight.normal,
  },
  // Match the setting items' icon footprint so the host label aligns with them.
  pickerTriggerDot: {
    width: theme.iconSize.md,
    height: theme.iconSize.md,
    alignItems: "center",
    justifyContent: "center",
  },
}));
