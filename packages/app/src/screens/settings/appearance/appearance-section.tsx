import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  SYNTAX_THEME_OPTIONS,
  type SyntaxThemeId,
  type SyntaxThemeOption,
} from "@getpaseo/highlight/colors";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { DropdownTrigger } from "@/components/ui/dropdown-trigger";
import { SettingsSection } from "@/components/settings/headings/settings-section";
import { SettingsCard, SettingsRow } from "@/components/settings";
import { SegmentedControl, type SegmentedControlOption } from "@/components/ui/segmented-control";
import type { ProviderMark } from "@/components/provider-lab";
import {
  EditingTextInput as TextInput,
  type EditingTextInputHandle,
} from "@/components/ui/text-input";
import {
  MAX_CODE_FONT_SIZE,
  MAX_CONTENT_FONT_SIZE,
  MAX_CONTENT_MAX_WIDTH,
  MAX_UI_BASE_FONT_SIZE,
  MIN_CODE_FONT_SIZE,
  MIN_CONTENT_MAX_WIDTH,
  MIN_CONTENT_FONT_SIZE,
  MIN_UI_BASE_FONT_SIZE,
  parseClampedFontSize,
  parseContentMaxWidth,
  resolveContentMaxWidth,
  sanitizeFontFamily,
  useAppSettings,
  type AppSettings,
  type WorkspaceStatusLineMode,
} from "@/hooks/use-settings";
import {
  DEFAULT_MONO_FONT_STACK,
  DEFAULT_UI_FONT_STACK,
  themeFontScale,
  type Theme,
} from "@/styles/theme";
import { isNative, isWeb } from "@/constants/platform";
import { settingsStyles } from "@/styles/settings";
import { Button } from "@/components/ui/button";
import { clearDataSaverOverride, useDataSaver, useDataSaverOverride } from "@/network-preferences";
import { ThemePreviewGrid } from "./theme-preview-grid";
import {
  EDITOR_MAX,
  SAMPLE_WIDTH,
  sampleFitsBeside,
  useCombinedSettings,
} from "../combined-layout";
import { AppearancePreview } from "./appearance-preview";
import { MessageSample } from "./message-sample";
import { ResetGroupButton } from "./reset-group-button";
import { LayoutSettingRows } from "./layout-setting-rows";
import { BrowserTitleBarRow } from "./browser-title-bar-row";

// ---------------------------------------------------------------------------
// Theme-reactive leaf icons (withUnistyles + uniProps color mapping — no
// useUnistyles). Icon sizes read the static ICON_SIZE token; the appearance
// feature does not scale icons.
// ---------------------------------------------------------------------------

const ThemedFontFamilyInput = withUnistyles(TextInput);

// Placeholder color is a native prop, so it needs a theme subscription separate
// from the input's Unistyles text and surface styles.
const fontPlaceholderMapping = (theme: Theme) => ({
  placeholderTextColor: theme.colors.foregroundMuted,
});

// Platform default stacks can be the bare native tokens ("normal"/"monospace");
// those read as a bug, so show a human label in the placeholder instead.
const BARE_DEFAULT_STACKS: ReadonlySet<string> = new Set(["normal", "monospace"]);

function resolveDefaultStackPlaceholder(t: TFunction, stack: string): string {
  return BARE_DEFAULT_STACKS.has(stack) ? t("settings.appearance.fonts.systemDefault") : stack;
}

// Local size string (digits only) -> preview override number. Empty/invalid
// yields undefined so the preview falls back to the committed theme value.
function sizeDraftToOverride(value: string): number | undefined {
  if (value.length === 0) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

// ---------------------------------------------------------------------------
// Theme picker
// ---------------------------------------------------------------------------

/**
 * Every theme by name, built-in and plugin themes together. The section heading already says
 * "Theme", so the row has no title of its own.
 */
function ThemeRow() {
  return (
    <View style={[settingsStyles.row, styles.themeRow]}>
      <ThemePreviewGrid named />
    </View>
  );
}

// ---------------------------------------------------------------------------
// Fonts: family text fields + numeric size fields (commit on blur/submit)
// ---------------------------------------------------------------------------

interface FontFamilyRowProps {
  title: string;
  hint: string;
  accessibilityLabel: string;
  placeholder?: string;
  value: string;
  draft: string;
  withBorder: boolean;
  onChangeDraft: (value: string) => void;
  onCommit: (value: string) => string;
}

function FontFamilyRow({
  title,
  hint,
  accessibilityLabel,
  placeholder,
  value,
  draft,
  withBorder,
  onChangeDraft,
  onCommit,
}: FontFamilyRowProps) {
  const inputRef = useRef<EditingTextInputHandle>(null);
  const handleCommit = useCallback(() => {
    const committed = onCommit(draft);
    inputRef.current?.replaceText(committed);
  }, [draft, onCommit]);

  // Resync from the committed value when it changes elsewhere.
  useEffect(() => {
    onChangeDraft(value);
    inputRef.current?.replaceText(value);
    // Only resync on external value changes, not on local keystrokes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  return (
    <View style={styles.fontFamilyRow(withBorder)}>
      <View style={styles.fontFamilyDescription}>
        <Text style={settingsStyles.rowTitle}>{title}</Text>
        <Text style={settingsStyles.rowHint}>{hint}</Text>
      </View>
      <ThemedFontFamilyInput
        ref={inputRef}
        initialValue={draft}
        onChangeText={onChangeDraft}
        onBlur={handleCommit}
        onSubmitEditing={handleCommit}
        placeholder={placeholder}
        uniProps={fontPlaceholderMapping}
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        style={styles.fontFamilyInput}
        accessibilityLabel={accessibilityLabel}
      />
    </View>
  );
}

// The samples draw the size being typed, so they need the theme's text scale as a number.
const ThemedMessageSample = withUnistyles(MessageSample);
const ThemedAppearancePreview = withUnistyles(AppearancePreview);
const sampleFontScale = (theme: Theme) => ({ fontScale: themeFontScale(theme) });

const ThemedInterfaceFontRow = withUnistyles(FontFamilyRow);
function interfaceFontDefaults(theme: Theme) {
  return { placeholder: theme.appearance?.previewBodyFont ?? DEFAULT_UI_FONT_STACK };
}

interface FontSizeRowProps {
  title: string;
  hint: string;
  accessibilityLabel: string;
  /** The committed size; the field shows it again whenever it changes outside the field. */
  value: number;
  min: number;
  max: number;
  draft: string;
  withBorder?: boolean;
  onChangeDraft: (value: string) => void;
  /** Saves the draft and returns the size now in effect, clamped or unchanged. */
  onCommit: () => number;
}

function FontSizeRow({
  title,
  hint,
  accessibilityLabel,
  value,
  min,
  max,
  draft,
  withBorder = true,
  onChangeDraft,
  onCommit,
}: FontSizeRowProps) {
  // The field is uncontrolled, so a clamped, reset or synced size is written into it directly.
  const input = useRef<EditingTextInputHandle>(null);
  useEffect(() => {
    input.current?.replaceText(String(value));
  }, [value]);
  // State the accepted range up front: an out-of-range entry is clamped on blur.
  const range = `${min} to ${max} px`;
  // Says so when a typed size was out of range, so the change on blur is never silent.
  const [adjusted, setAdjusted] = useState("");
  const commit = useCallback(() => {
    const typed = Number.parseInt(draft, 10);
    const next = onCommit();
    input.current?.replaceText(String(next));
    setAdjusted(
      Number.isFinite(typed) && typed !== next ? `Set to ${next} px, the closest allowed size` : "",
    );
  }, [draft, onCommit]);
  return (
    <View style={withBorder ? styles.rowWithBorder : settingsStyles.row}>
      <View style={settingsStyles.rowContent}>
        <Text style={settingsStyles.rowTitle}>{title}</Text>
        <Text style={settingsStyles.rowHint}>{`${hint}. ${range}`}</Text>
        <Text style={settingsStyles.rowHint} accessibilityLiveRegion="polite">
          {adjusted}
        </Text>
      </View>
      <View style={styles.sizeField}>
        <TextInput
          ref={input}
          initialValue={draft}
          onChangeText={onChangeDraft}
          onBlur={commit}
          onSubmitEditing={commit}
          keyboardType="number-pad"
          inputMode="numeric"
          selectTextOnFocus
          style={styles.sizeInput}
          accessibilityLabel={`${accessibilityLabel}, ${range}`}
        />
        <Text style={styles.unit}>px</Text>
      </View>
    </View>
  );
}

// ---------------------------------------------------------------------------
// Content width: numeric field (commit on blur/submit) + reset to the default
// ---------------------------------------------------------------------------

interface ContentWidthRowProps {
  value: AppSettings["contentMaxWidth"];
  onChange: (value: AppSettings["contentMaxWidth"]) => void;
}

function ContentWidthRow({ value, onChange }: ContentWidthRowProps) {
  const { t } = useTranslation();
  const defaultWidth = resolveContentMaxWidth({ contentMaxWidth: null });
  const range = `${MIN_CONTENT_MAX_WIDTH} to ${MAX_CONTENT_MAX_WIDTH} px`;
  // The field is uncontrolled, so a saved or reset width is written into it directly. Empty
  // means the default, shown as the placeholder; that replaces a Reset button that unmounted
  // under keyboard focus.
  const input = useRef<EditingTextInputHandle>(null);

  useEffect(() => {
    input.current?.replaceText(value === null ? "" : String(value));
  }, [value]);

  const commit = useCallback(() => {
    const text = input.current?.getText().trim() ?? "";
    if (text === "") {
      if (value !== null) onChange(null);
      return;
    }
    const parsed = parseContentMaxWidth(text);
    if (parsed === null) {
      input.current?.replaceText(value === null ? "" : String(value));
      return;
    }
    // Typing the default keeps following the default rather than pinning today's value.
    const next = parsed === defaultWidth ? null : parsed;
    input.current?.replaceText(next === null ? "" : String(next));
    if (next !== value) onChange(next);
  }, [defaultWidth, onChange, value]);

  return (
    <View style={settingsStyles.row}>
      <View style={settingsStyles.rowContent}>
        <Text style={settingsStyles.rowTitle}>{t("settings.appearance.layout.contentWidth")}</Text>
        <Text style={settingsStyles.rowHint}>
          {`${t("settings.appearance.layout.contentWidthHint")}. Empty uses ${defaultWidth} px. ${range}`}
        </Text>
      </View>
      <View style={styles.sizeField}>
        <TextInput
          ref={input}
          initialValue={value === null ? "" : String(value)}
          placeholder={String(defaultWidth)}
          onBlur={commit}
          onSubmitEditing={commit}
          keyboardType="number-pad"
          inputMode="numeric"
          selectTextOnFocus
          style={styles.widthInput}
          accessibilityLabel={`${t("settings.appearance.layout.contentWidthAccessibility")}, ${range}`}
        />
        <Text style={styles.unit}>px</Text>
      </View>
    </View>
  );
}

// ---------------------------------------------------------------------------
// Syntax highlight theme picker (commits immediately)
// ---------------------------------------------------------------------------

function syntaxLabelForId(id: SyntaxThemeId): string {
  const option = SYNTAX_THEME_OPTIONS.find((entry) => entry.id === id);
  return option ? option.label : id;
}

interface SyntaxMenuItemProps {
  option: SyntaxThemeOption;
  selected: boolean;
  onChange: (id: SyntaxThemeId) => void;
}

function SyntaxMenuItem({ option, selected, onChange }: SyntaxMenuItemProps) {
  const handleSelect = useCallback(() => {
    onChange(option.id);
  }, [onChange, option.id]);
  return (
    <DropdownMenuItem selected={selected} onSelect={handleSelect}>
      {option.label}
    </DropdownMenuItem>
  );
}

interface SyntaxRowProps {
  value: SyntaxThemeId;
  onChange: (id: SyntaxThemeId) => void;
}

function SyntaxRow({ value, onChange }: SyntaxRowProps) {
  const { t } = useTranslation();
  const selectedLabel = syntaxLabelForId(value);
  return (
    <View style={settingsStyles.row}>
      <View style={settingsStyles.rowContent}>
        <Text style={settingsStyles.rowTitle}>
          {t("settings.appearance.syntax.highlightTheme")}
        </Text>
        <Text style={settingsStyles.rowHint}>
          {t("settings.appearance.syntax.highlightThemeHint")}
        </Text>
      </View>
      <DropdownMenu>
        <DropdownTrigger
          accessibilityLabel={t("settings.appearance.syntax.highlightThemeAccessibility", {
            value: selectedLabel,
          })}
        >
          {selectedLabel}
        </DropdownTrigger>
        <DropdownMenuContent side="bottom" align="end" width={200}>
          {SYNTAX_THEME_OPTIONS.map((option) => (
            <SyntaxMenuItem
              key={option.id}
              option={option}
              selected={value === option.id}
              onChange={onChange}
            />
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </View>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export function AppearanceSection() {
  const beside = sampleFitsBeside(useCombinedSettings());
  const { t } = useTranslation();
  const { settings, updateSettings } = useAppSettings();
  const showInterfaceFontFamilyRow = !isNative;
  // While the browser asks to save data, the app keeps system fonts whatever these fields say.
  const dataSaver = useDataSaver();
  const dataSaverFontHint = "System fonts are in use while your browser is saving data";
  const monoFontPlaceholder = resolveDefaultStackPlaceholder(t, DEFAULT_MONO_FONT_STACK);

  const [uiFontDraft, setUiFontDraft] = useState(settings.uiFontFamily);
  const [monoFontDraft, setMonoFontDraft] = useState(settings.monoFontFamily);
  const [uiBaseSizeDraft, setUiBaseSizeDraft] = useState(String(settings.uiBaseFontSize));
  const [contentSizeDraft, setContentSizeDraft] = useState(String(settings.contentFontSize));
  const [codeSizeDraft, setCodeSizeDraft] = useState(String(settings.codeFontSize));

  // Resync numeric drafts when the committed value changes elsewhere.
  useEffect(() => {
    setUiBaseSizeDraft(String(settings.uiBaseFontSize));
  }, [settings.uiBaseFontSize]);
  useEffect(() => {
    setContentSizeDraft(String(settings.contentFontSize));
  }, [settings.contentFontSize]);
  useEffect(() => {
    setCodeSizeDraft(String(settings.codeFontSize));
  }, [settings.codeFontSize]);

  const handleContentMaxWidthChange = useCallback(
    (contentMaxWidth: AppSettings["contentMaxWidth"]) => {
      void updateSettings({ contentMaxWidth });
    },
    [updateSettings],
  );

  const handleSyntaxThemeChange = useCallback(
    (syntaxTheme: SyntaxThemeId) => {
      void updateSettings({ syntaxTheme });
    },
    [updateSettings],
  );

  const commitUiFontFamily = useCallback(
    (value: string) => {
      const sanitized = sanitizeFontFamily(value);
      if (sanitized === null) {
        setUiFontDraft(settings.uiFontFamily);
        return settings.uiFontFamily;
      }
      setUiFontDraft(sanitized);
      if (sanitized !== settings.uiFontFamily) {
        void updateSettings({ uiFontFamily: sanitized });
      }
      return sanitized;
    },
    [settings.uiFontFamily, updateSettings],
  );

  const commitMonoFontFamily = useCallback(
    (value: string) => {
      const sanitized = sanitizeFontFamily(value);
      if (sanitized === null) {
        setMonoFontDraft(settings.monoFontFamily);
        return settings.monoFontFamily;
      }
      setMonoFontDraft(sanitized);
      if (sanitized !== settings.monoFontFamily) {
        void updateSettings({ monoFontFamily: sanitized });
      }
      return sanitized;
    },
    [settings.monoFontFamily, updateSettings],
  );

  const handleUiBaseSizeChange = useCallback((value: string) => {
    setUiBaseSizeDraft(value.replace(/[^\d]/g, ""));
  }, []);

  const handleCodeSizeChange = useCallback((value: string) => {
    setCodeSizeDraft(value.replace(/[^\d]/g, ""));
  }, []);

  const handleContentSizeChange = useCallback((value: string) => {
    setContentSizeDraft(value.replace(/[^\d]/g, ""));
  }, []);

  const commitUiBaseSize = useCallback(() => {
    const parsed = parseClampedFontSize(uiBaseSizeDraft, {
      min: MIN_UI_BASE_FONT_SIZE,
      max: MAX_UI_BASE_FONT_SIZE,
    });
    const next = parsed ?? settings.uiBaseFontSize;
    setUiBaseSizeDraft(String(next));
    if (next !== settings.uiBaseFontSize) {
      void updateSettings({ uiBaseFontSize: next });
    }
    return next;
  }, [settings.uiBaseFontSize, uiBaseSizeDraft, updateSettings]);

  const commitCodeSize = useCallback(() => {
    const parsed = parseClampedFontSize(codeSizeDraft, {
      min: MIN_CODE_FONT_SIZE,
      max: MAX_CODE_FONT_SIZE,
    });
    const next = parsed ?? settings.codeFontSize;
    setCodeSizeDraft(String(next));
    if (next !== settings.codeFontSize) {
      void updateSettings({ codeFontSize: next });
    }
    return next;
  }, [codeSizeDraft, settings.codeFontSize, updateSettings]);

  const commitContentSize = useCallback(() => {
    const parsed = parseClampedFontSize(contentSizeDraft, {
      min: MIN_CONTENT_FONT_SIZE,
      max: MAX_CONTENT_FONT_SIZE,
    });
    const next = parsed ?? settings.contentFontSize;
    setContentSizeDraft(String(next));
    if (next !== settings.contentFontSize) {
      void updateSettings({ contentFontSize: next });
    }
    return next;
  }, [contentSizeDraft, settings.contentFontSize, updateSettings]);

  const handleProviderMarkChange = useCallback(
    (providerMark: ProviderMark) => {
      void updateSettings({ providerMark });
    },
    [updateSettings],
  );

  const handleWorkspaceStatusLineChange = useCallback(
    (workspaceStatusLine: WorkspaceStatusLineMode) => {
      void updateSettings({ workspaceStatusLine });
    },
    [updateSettings],
  );

  // Each section's Reset restores only the device settings that section's controls write.
  const themeReset = useMemo(() => <ResetGroupButton group="theme" />, []);
  const fontsReset = useMemo(() => <ResetGroupButton group="fonts" />, []);
  const layoutReset = useMemo(() => <ResetGroupButton group="layout" />, []);
  const statusLineReset = useMemo(() => <ResetGroupButton group="statusLine" />, []);
  const syntaxReset = useMemo(() => <ResetGroupButton group="syntax" />, []);

  // Live-while-typing: the in-progress drafts drive the preview without
  // committing to the global theme. Empty/invalid fields fall back to the
  // theme value inside the preview.
  const previewOverrides = useMemo(
    () => ({
      contentFontSize: sizeDraftToOverride(contentSizeDraft),
      monoFontFamily: monoFontDraft,
      codeFontSize: sizeDraftToOverride(codeSizeDraft),
    }),
    [codeSizeDraft, contentSizeDraft, monoFontDraft],
  );

  const sample = (
    <ThemedMessageSample
      uniProps={sampleFontScale}
      contentFontSize={previewOverrides.contentFontSize}
      withQuestion={beside}
    />
  );
  // One tree for both layouts, so a resize or a search keeps what is typed in a field.
  return (
    <View style={beside ? styles.panes : undefined}>
      <View style={beside ? styles.controls : undefined}>
        <SettingsSection title={t("settings.appearance.theme.title")} trailing={themeReset}>
          <View style={settingsStyles.card}>
            <ThemeRow />
          </View>
        </SettingsSection>
        <SettingsSection title={t("settings.appearance.layout.title")} trailing={layoutReset}>
          <View style={settingsStyles.card}>
            <ContentWidthRow
              value={settings.contentMaxWidth}
              onChange={handleContentMaxWidthChange}
            />
            {isWeb ? (
              <View style={settingsStyles.rowBorder}>
                <BrowserTitleBarRow />
              </View>
            ) : null}
            <LayoutSettingRows />
            <View style={settingsStyles.rowBorder}>
              <ProviderMarkRow value={settings.providerMark} onChange={handleProviderMarkChange} />
            </View>
          </View>
        </SettingsSection>
        <SettingsSection title={t("settings.appearance.fonts.title")} trailing={fontsReset}>
          <View style={settingsStyles.card}>
            {showInterfaceFontFamilyRow ? (
              <ThemedInterfaceFontRow
                uniProps={interfaceFontDefaults}
                title={t("settings.appearance.fonts.interfaceFont")}
                hint={
                  dataSaver ? dataSaverFontHint : t("settings.appearance.fonts.interfaceFontHint")
                }
                accessibilityLabel={t("settings.appearance.fonts.interfaceFontAccessibility")}
                value={settings.uiFontFamily}
                draft={uiFontDraft}
                withBorder={false}
                onChangeDraft={setUiFontDraft}
                onCommit={commitUiFontFamily}
              />
            ) : null}
            <FontSizeRow
              title={t("settings.appearance.fonts.interfaceSize")}
              hint={t("settings.appearance.fonts.interfaceSizeHint")}
              accessibilityLabel={t("settings.appearance.fonts.interfaceSizeAccessibility")}
              value={settings.uiBaseFontSize}
              min={MIN_UI_BASE_FONT_SIZE}
              max={MAX_UI_BASE_FONT_SIZE}
              draft={uiBaseSizeDraft}
              withBorder={showInterfaceFontFamilyRow}
              onChangeDraft={handleUiBaseSizeChange}
              onCommit={commitUiBaseSize}
            />
            <FontSizeRow
              title={t("settings.appearance.fonts.contentSize")}
              hint={t("settings.appearance.fonts.contentSizeHint")}
              accessibilityLabel={t("settings.appearance.fonts.contentSizeAccessibility")}
              value={settings.contentFontSize}
              min={MIN_CONTENT_FONT_SIZE}
              max={MAX_CONTENT_FONT_SIZE}
              draft={contentSizeDraft}
              onChangeDraft={handleContentSizeChange}
              onCommit={commitContentSize}
            />
            <FontFamilyRow
              title={t("settings.appearance.fonts.codeFont")}
              hint={dataSaver ? dataSaverFontHint : t("settings.appearance.fonts.codeFontHint")}
              accessibilityLabel={t("settings.appearance.fonts.codeFontAccessibility")}
              placeholder={monoFontPlaceholder}
              value={settings.monoFontFamily}
              draft={monoFontDraft}
              withBorder
              onChangeDraft={setMonoFontDraft}
              onCommit={commitMonoFontFamily}
            />
            <FontSizeRow
              title={t("settings.appearance.fonts.codeSize")}
              hint={t("settings.appearance.fonts.codeSizeHint")}
              accessibilityLabel={t("settings.appearance.fonts.codeSizeAccessibility")}
              value={settings.codeFontSize}
              min={MIN_CODE_FONT_SIZE}
              max={MAX_CODE_FONT_SIZE}
              draft={codeSizeDraft}
              onChangeDraft={handleCodeSizeChange}
              onCommit={commitCodeSize}
            />
            <DataSaverOverrideRow />
          </View>
        </SettingsSection>
        {beside ? null : sample}
        <SettingsSection
          title={t("settings.appearance.statusLine.title")}
          trailing={statusLineReset}
        >
          <SettingsCard>
            <WorkspaceStatusLineRow
              value={settings.workspaceStatusLine}
              onChange={handleWorkspaceStatusLineChange}
            />
          </SettingsCard>
        </SettingsSection>
        <SettingsSection title={t("settings.appearance.syntax.title")} trailing={syntaxReset}>
          <View style={settingsStyles.card}>
            <SyntaxRow value={settings.syntaxTheme} onChange={handleSyntaxThemeChange} />
          </View>
          <View style={styles.preview}>
            <ThemedAppearancePreview uniProps={sampleFontScale} overrides={previewOverrides} />
          </View>
        </SettingsSection>
      </View>
      {beside ? <View style={styles.sampleColumn}>{sample}</View> : null}
    </View>
  );
}

const DATA_SAVING_TITLE = "Data saving";

/**
 * Shown only while a choice made on the startup screen overrides the browser's own data saving
 * signals, so that choice can always be undone here. Without an override there is nothing to set.
 */
function DataSaverOverrideRow() {
  const override = useDataSaverOverride();
  if (override === null || isNative) return null;
  return (
    <View style={styles.rowWithBorder} testID="data-saver-override">
      <View style={settingsStyles.rowContent}>
        <Text style={settingsStyles.rowTitle}>{DATA_SAVING_TITLE}</Text>
        <Text style={settingsStyles.rowHint}>
          {override
            ? "Turned on from the startup screen, so system fonts are used and diagrams load when asked"
            : "Turned off from the startup screen, even when your browser asks to save data"}
        </Text>
      </View>
      <Button
        variant="outline"
        size="sm"
        onPress={clearDataSaverOverride}
        testID="data-saver-use-automatic"
      >
        Follow browser
      </Button>
    </View>
  );
}

const WORKSPACE_STATUS_LINE_MODES = ["off", "hover", "always"] as const;

/** Off keeps rows single-line; Hover shows the line in the row's hover card; Always adds a row. */
function WorkspaceStatusLineRow({
  value,
  onChange,
}: {
  value: WorkspaceStatusLineMode;
  onChange: (value: WorkspaceStatusLineMode) => void;
}) {
  const { t } = useTranslation();
  const options = useMemo<SegmentedControlOption<WorkspaceStatusLineMode>[]>(
    () =>
      WORKSPACE_STATUS_LINE_MODES.map((mode) => ({
        value: mode,
        label: t(`settings.appearance.statusLine.${mode}`),
        testID: `workspace-status-line-${mode}`,
      })),
    [t],
  );
  return (
    <SettingsRow
      label={t("settings.appearance.statusLine.label")}
      hint={t("settings.appearance.statusLine.hint")}
      testID="workspace-status-line-setting"
    >
      <SegmentedControl
        options={options}
        value={value}
        onValueChange={onChange}
        accessibilityLabel={t("settings.appearance.statusLine.label")}
      />
    </SettingsRow>
  );
}

/** App keeps each provider's own letter; Lab shows the letter of the lab that makes it. */
function ProviderMarkRow({
  value,
  onChange,
}: {
  value: ProviderMark;
  onChange: (value: ProviderMark) => void;
}) {
  const { t } = useTranslation();
  const options = useMemo<SegmentedControlOption<ProviderMark>[]>(
    () => [
      {
        value: "app",
        label: t("settings.appearance.layout.accountsShownByApp"),
        testID: "accounts-shown-by-app",
      },
      {
        value: "lab",
        label: t("settings.appearance.layout.accountsShownByLab"),
        testID: "accounts-shown-by-lab",
      },
    ],
    [t],
  );
  return (
    <SettingsRow
      label={t("settings.appearance.layout.accountsShownBy")}
      hint={t("settings.appearance.layout.accountsShownByHint")}
      testID="accounts-shown-by-setting"
    >
      <SegmentedControl
        options={options}
        value={value}
        onValueChange={onChange}
        accessibilityLabel={t("settings.appearance.layout.accountsShownBy")}
      />
    </SettingsRow>
  );
}

const styles = StyleSheet.create((theme) => ({
  panes: { flexDirection: "row", gap: theme.spacing[6] },
  controls: { flex: 1, minWidth: 0, maxWidth: EDITOR_MAX },
  // On web the sample stays in view while the controls scroll past it.
  sampleColumn: {
    width: SAMPLE_WIDTH - theme.spacing[6],
    alignSelf: "flex-start",
    ...(isWeb ? { position: "sticky" as "relative", top: theme.spacing[6] } : {}),
  },
  themeRow: {
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[3],
  },
  preview: {
    marginTop: theme.spacing[4],
  },
  rowWithBorder: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: theme.spacing[4],
    paddingHorizontal: theme.spacing[4],
    borderTopWidth: theme.borderWidth[1],
    borderTopColor: theme.colors.border,
  },
  fontFamilyRow: (withBorder: boolean) => ({
    flexDirection: { xs: "column", md: "row" },
    alignItems: { xs: "stretch", md: "center" },
    justifyContent: "space-between",
    gap: theme.spacing[3],
    padding: theme.spacing[4],
    borderTopWidth: withBorder ? theme.borderWidth[1] : 0,
    borderTopColor: theme.colors.border,
  }),
  fontFamilyDescription: {
    flexGrow: { xs: 0, md: 1 },
    flexShrink: 1,
    flexBasis: { xs: "auto", md: 0 },
    minWidth: 0,
  },
  fontFamilyInput: {
    flexGrow: 0,
    flexShrink: 1,
    width: { xs: "100%", md: 280 },
    maxWidth: "100%",
    minHeight: 44,
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    borderRadius: theme.borderRadius.md,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface2,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    textAlign: "left",
  },
  sizeField: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  sizeInput: {
    width: 64,
    minHeight: 36,
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    borderRadius: theme.borderRadius.md,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface2,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    textAlign: "right",
  },
  widthInput: {
    width: 80,
    minHeight: 36,
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    borderRadius: theme.borderRadius.md,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface2,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    textAlign: "right",
  },
  unit: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
}));
