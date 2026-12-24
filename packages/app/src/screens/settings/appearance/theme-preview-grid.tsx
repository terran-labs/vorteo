import { useTranslation } from "react-i18next";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, View, type LayoutChangeEvent } from "react-native";
import { useWindowDimensions } from "@/appearance/interface-geometry";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import {
  useContributedThemes,
  useThemePreview,
  useThemePreviewActive,
  type ThemePreviewTarget,
} from "@/appearance/provider";
import { useAppSettings } from "@/hooks/use-settings";
import type { PluginThemeOption } from "@/plugins/themes";
import {
  APPEARANCE_DEFINITIONS,
  type AppearanceDefinition,
  type AppearanceId,
} from "@/styles/appearance-catalog";
import { THEME_OPTIONS } from "@/styles/theme";
import { isWeb } from "@/constants/platform";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { useVortonTouch } from "@/vorton-touch";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { ThemePreviewArtwork } from "./theme-preview-artwork";

import { InterfaceZoomControl } from "./interface-zoom-control";

const previewDataset = { ptheme: true };

const DOT_SIZE = 20;

// Freed's bubble geometry: resting pills lift on hover, and the selected
// theme stands as a circle-like capsule that fills the row height.
function bubbleHeight(selected: boolean, lifted: boolean, compact: boolean): number {
  if (selected) return compact ? 35.2 : 38.4;
  if (lifted) return compact ? 26.4 : 28.8;
  return compact ? 17.6 : 19.2;
}

// Hover deepens the blurred drop shadow; the selected theme gets a ring and glow.
function bubbleShadow(selected: boolean, lifted: boolean, ring: string): string {
  if (selected) {
    return `0 0 0 2px rgba(0,0,0,0.28), 0 0 0 4px color-mix(in srgb, ${ring} 68%, transparent), 0 10px 24px rgba(0,0,0,0.18), 0 0 28px color-mix(in srgb, ${ring} 32%, transparent)`;
  }
  if (lifted) return "0 0 0 1px rgba(255,255,255,0.1), 0 10px 24px rgba(0,0,0,0.22)";
  return "0 0 0 1px rgba(255,255,255,0.04), 0 0 0 rgba(0,0,0,0)";
}

function samePreviewTarget(a: ThemePreviewTarget | null, b: ThemePreviewTarget): boolean {
  if (a === null) return false;
  if (typeof a === "string" || typeof b === "string") return a === b;
  return a.id === b.id;
}

function pluginThemePreviewGradient(option: PluginThemeOption): string {
  const { colors, depth, chrome } = option.contribution;
  const edge = depth?.install ?? colors.sidebar ?? colors.raised;
  const mid = colors.background;
  const accent = colors.accent ?? option.theme.colors.accent;
  if (chrome === "docked" || depth) {
    const glow = colors.accentBright ?? colors.ring ?? accent;
    return `radial-gradient(circle at 74% 26%, ${glow} 0%, transparent 48%), linear-gradient(135deg, ${edge} 0%, ${mid} 52%, ${accent} 100%)`;
  }
  return `linear-gradient(135deg, ${edge} 0%, ${mid} 56%, ${accent} 100%)`;
}

interface ThemePill {
  key: string;
  testIdSuffix: string;
  name: string;
  previewTarget: ThemePreviewTarget;
  backgroundColor: string;
  previewGradient: string;
  ringColor: string;
  artworkAppearance?: AppearanceId;
}

function builtinThemePill(appearance: AppearanceDefinition): ThemePill {
  const option = THEME_OPTIONS.find((item) => item.name === appearance.id);
  if (!option || !("theme" in option)) throw new Error("Missing built-in theme");
  const palette = option.theme.colors;
  return {
    key: appearance.id,
    testIdSuffix: appearance.id,
    name: appearance.name,
    previewTarget: appearance.id,
    backgroundColor: palette.accent,
    previewGradient: appearance.previewGradient,
    ringColor: palette.ring,
    artworkAppearance: appearance.id,
  };
}

function pluginThemePill(option: PluginThemeOption): ThemePill {
  return {
    key: option.id,
    testIdSuffix: option.id,
    name: option.name,
    previewTarget: option,
    backgroundColor: option.contribution.colors.background,
    previewGradient: pluginThemePreviewGradient(option),
    ringColor: option.theme.colors.ring,
  };
}

const BUILTIN_THEME_PILLS = APPEARANCE_DEFINITIONS.map(builtinThemePill);

interface ThemePreviewCardProps {
  compact?: boolean;
  /** Shows the theme's name beside a dot, instead of a bubble that names itself on hover. */
  named: boolean;
  pill: ThemePill;
  selected: boolean;
  /** The one radio Tab reaches: the checked one, or the first when none is checked. */
  tabStop: boolean;
  pending: boolean;
  onCommit: (target: ThemePreviewTarget) => void;
}

function ThemePreviewCard({
  pill,
  selected,
  tabStop,
  pending,
  onCommit,
  compact: forceCompact,
  named,
}: ThemePreviewCardProps) {
  const preview = useThemePreview();
  const touch = useVortonTouch();
  const { width } = useWindowDimensions();
  const hovered = useRef(false);
  const focused = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [lifted, setLifted] = useState(false);
  const [surfaceWidth, setSurfaceWidth] = useState(48);
  const clearTimer = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => {
    if (pending) clearTimer();
  }, [clearTimer, pending]);
  useEffect(() => {
    if (!isWeb) return clearTimer;
    const cancel = (event: KeyboardEvent) => {
      if (event.key === "Escape") clearTimer();
    };
    window.addEventListener("keydown", cancel, true);
    return () => {
      clearTimer();
      window.removeEventListener("keydown", cancel, true);
    };
  }, [clearTimer]);
  const stopPreview = useCallback(() => {
    clearTimer();
    preview((current) => (samePreviewTarget(current, pill.previewTarget) ? null : current));
  }, [clearTimer, pill.previewTarget, preview]);
  const enter = useCallback(() => {
    hovered.current = true;
    if (touch || pending) return;
    setLifted(true);
    clearTimer();
    timer.current = setTimeout(() => preview(pill.previewTarget), 180);
  }, [clearTimer, pending, pill.previewTarget, preview, touch]);
  // Focus lifts the bubble but does not preview: tabbing or arrowing through the group must not
  // repaint the whole app on every stop. Arrow keys select, which applies the theme for real.
  const focus = useCallback(() => {
    focused.current = true;
    if (touch || pending) return;
    setLifted(true);
  }, [pending, touch]);
  const leave = useCallback(() => {
    hovered.current = false;
    if (focused.current) return;
    setLifted(false);
    stopPreview();
  }, [stopPreview]);
  const blur = useCallback(() => {
    focused.current = false;
    if (hovered.current) return;
    setLifted(false);
    stopPreview();
  }, [stopPreview]);
  const commit = useCallback(() => {
    clearTimer();
    onCommit(pill.previewTarget);
  }, [clearTimer, onCommit, pill.previewTarget]);
  const compact = forceCompact || width < 640;
  const swatchHeight = named ? DOT_SIZE : bubbleHeight(selected, lifted, compact);
  const accessibilityState = useMemo(
    () => ({ checked: selected, disabled: pending }),
    [pending, selected],
  );
  const measure = useCallback(
    (event: LayoutChangeEvent) => setSurfaceWidth(Math.round(event.nativeEvent.layout.width)),
    [],
  );
  const fillStyle = useMemo(
    () => [
      styles.swatch,
      named && styles.dot,
      {
        height: swatchHeight,
        borderColor: named || selected ? pill.ringColor : "rgba(255,255,255,0.42)",
        opacity: selected || lifted ? 1 : 0.9,
      },
      inlineUnistylesStyle({
        backgroundColor: pill.backgroundColor,
        ...(isWeb
          ? {
              backgroundImage: pill.previewGradient,
              transform: [{ scale: lifted ? 1.05 : 1 }],
              boxShadow: named ? undefined : bubbleShadow(selected, lifted, pill.ringColor),
            }
          : {}),
      }),
    ],
    [
      lifted,
      named,
      pill.backgroundColor,
      pill.previewGradient,
      pill.ringColor,
      selected,
      swatchHeight,
    ],
  );
  // Button children are text. Keep graphics outside that wrapper so native text
  // layout cannot squeeze the swatch width.
  const swatch = useMemo(
    () => (
      <View
        style={fillStyle}
        onLayout={isWeb ? undefined : measure}
        testID={`theme-preview-surface-${pill.testIdSuffix}`}
      >
        {pill.artworkAppearance ? (
          <ThemePreviewArtwork
            appearance={pill.artworkAppearance}
            width={surfaceWidth}
            height={swatchHeight}
          />
        ) : null}
        <View style={styles.sheen} />
      </View>
    ),
    [fillStyle, measure, pill.artworkAppearance, pill.testIdSuffix, surfaceWidth, swatchHeight],
  );
  const content = useMemo(
    () =>
      named ? (
        <View style={styles.namedRow}>
          {swatch}
          <Text style={styles.name}>{pill.name}</Text>
        </View>
      ) : (
        swatch
      ),
    [named, pill.name, swatch],
  );
  const namedCard = selected ? styles.namedCardSelected : styles.namedCard;
  return (
    <View
      style={named ? styles.namedTarget : styles.hoverTarget}
      onPointerEnter={enter}
      onPointerLeave={leave}
      dataSet={previewDataset}
    >
      <Tooltip delayDuration={180} enabledOnMobile>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            style={named ? namedCard : styles.card}
            onPress={commit}
            onFocus={focus}
            onBlur={blur}
            disabled={pending}
            accessibilityLabel={pill.name}
            accessibilityRole="radio"
            accessibilityState={accessibilityState}
            aria-checked={selected}
            tabIndex={tabStop ? 0 : -1}
            testID={`theme-preview-${pill.testIdSuffix}`}
            trailing={content}
          />
        </TooltipTrigger>
        <TooltipContent>
          <TooltipText label={pill.name} />
        </TooltipContent>
      </Tooltip>
    </View>
  );
}

const RADIO_KEYS = new Set(["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Home", "End"]);

/**
 * Radio-group keys on web: arrows, Home and End move focus to a radio and select it, wrapping at
 * the ends; Space selects the focused one. Modified keys belong to app shortcuts. Native screen
 * readers move between radios themselves, so this is web only.
 */
function moveRadioFocus(group: HTMLElement, event: KeyboardEvent) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const target = event.target as HTMLElement | null;
  if (event.key === " " && target?.getAttribute("role") === "radio") {
    event.preventDefault();
    target.click();
    return;
  }
  if (!RADIO_KEYS.has(event.key)) return;
  // Claim the key even while a theme saves and every radio is disabled, so the page never scrolls.
  event.preventDefault();
  const radios = Array.from(group.querySelectorAll<HTMLElement>('[role="radio"]')).filter(
    (radio) => radio.getAttribute("aria-disabled") !== "true",
  );
  if (radios.length === 0) return;
  const current = radios.findIndex((radio) => radio === document.activeElement);
  let next = current;
  if (event.key === "Home") next = 0;
  else if (event.key === "End") next = radios.length - 1;
  else if (event.key === "ArrowRight" || event.key === "ArrowDown")
    next = (current + 1) % radios.length;
  else next = (current - 1 + radios.length) % radios.length;
  radios[next].focus();
  radios[next].click();
}

export function ThemePreviewGrid({
  compact = false,
  named = false,
  selectTheme,
}: {
  compact?: boolean;
  named?: boolean;
  selectTheme?: (action: () => void) => void;
} = {}) {
  const { t } = useTranslation();
  const previewing = useThemePreviewActive();
  const { settings, updateSettings } = useAppSettings();
  const {
    options: pluginThemes,
    selected: selectedPluginTheme,
    select: selectPluginTheme,
  } = useContributedThemes();
  const preview = useThemePreview();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => () => preview(null), [preview]);
  useEffect(() => {
    if (!isWeb) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !previewing) return;
      event.preventDefault();
      event.stopPropagation();
      preview(null);
    };
    window.addEventListener("keydown", dismiss, true);
    return () => {
      window.removeEventListener("keydown", dismiss, true);
    };
  }, [preview, previewing]);
  const commit = useCallback(
    async (target: ThemePreviewTarget) => {
      setSaving(true);
      setError(null);
      try {
        if (typeof target === "string") await updateSettings({ theme: target });
        else await selectPluginTheme(target);
        preview(null);
      } catch {
        preview(null);
        setError("Could not save the theme. Try again.");
      } finally {
        setSaving(false);
      }
    },
    [preview, selectPluginTheme, updateSettings],
  );
  const select = useCallback(
    (target: ThemePreviewTarget) => {
      if (selectTheme)
        selectTheme(() => {
          void commit(target);
        });
      else void commit(target);
    },
    [commit, selectTheme],
  );
  const groupRef = useRef<View>(null);
  useEffect(() => {
    if (!isWeb) return;
    // On web a View ref is its DOM element.
    const group = groupRef.current as unknown as HTMLElement | null;
    if (!group) return;
    const onKeyDown = (event: KeyboardEvent) => moveRadioFocus(group, event);
    group.addEventListener("keydown", onKeyDown);
    return () => group.removeEventListener("keydown", onKeyDown);
  }, []);
  const pills = useMemo(
    () => [...BUILTIN_THEME_PILLS, ...pluginThemes.map(pluginThemePill)],
    [pluginThemes],
  );
  const selectedKey = selectedPluginTheme?.id ?? settings.theme;
  // Tab reaches the checked radio, or the first when none is checked.
  const tabStopKey = pills.some((pill) => pill.key === selectedKey) ? selectedKey : pills[0].key;
  return (
    <View style={named ? styles.namedControls : styles.controls}>
      {/* Built-in and contributed themes in one row, as radios with arrow-key movement. */}
      <View
        ref={groupRef}
        accessibilityRole="radiogroup"
        accessibilityLabel={t("settings.appearance.theme.title")}
        style={styles.grid}
        testID="theme-radio-group"
      >
        {pills.map((pill) => (
          <ThemePreviewCard
            key={pill.key}
            compact={compact}
            named={named}
            pill={pill}
            selected={pill.key === selectedKey}
            tabStop={pill.key === tabStopKey}
            pending={saving}
            onCommit={select}
          />
        ))}
      </View>
      <InterfaceZoomControl />
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  controls: { width: "100%", maxWidth: 376, flexShrink: 1, gap: 12 },
  // Equal-width columns. The five shipped themes share one line; only further plugin themes wrap.
  grid: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 10,
    minHeight: 44,
    paddingHorizontal: 4,
  },
  hoverTarget: { position: "relative", flexGrow: 1, flexBasis: 44, minWidth: 44, maxWidth: 96 },
  // A column, so the bubble sits on the card's vertical centerline at every height. As a
  // web button the card is otherwise a row, which pins a shorter bubble to the top.
  card: {
    flexDirection: "column",
    width: "100%",
    minWidth: 0,
    padding: 0,
    // Override the button's responsive inline padding as well as its shorthand.
    paddingHorizontal: 0,
    borderWidth: 0,
    borderRadius: 25,
    height: 44,
    minHeight: 44,
    alignItems: "stretch",
    justifyContent: "center",
    backgroundColor: "transparent",
  },
  swatch: {
    width: "100%",
    borderRadius: 24,
    borderWidth: 1.5,
    overflow: "hidden",
    ...(isWeb
      ? {
          backdropFilter: "blur(18px)",
          transitionProperty: "height, transform, box-shadow, opacity",
          transitionDuration: "240ms",
          transitionTimingFunction: "cubic-bezier(0.22, 1, 0.36, 1)",
        }
      : {}),
  },
  sheen: {
    position: "absolute",
    left: 4,
    right: 4,
    top: 2,
    height: 5,
    borderRadius: 20,
    backgroundColor: "rgba(255,255,255,0.22)",
  },
  namedControls: { width: "100%", flexShrink: 1, gap: theme.spacing[3] },
  namedTarget: { flexBasis: 132, flexGrow: 1, minWidth: 0 },
  namedCard: {
    minHeight: 44,
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
    // No hard outline on the standard themes; the chosen card keeps its accent ring and fill.
    borderColor: theme.colors.controlBorder,
    justifyContent: "flex-start",
  },
  namedCardSelected: {
    minHeight: 44,
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
    borderColor: theme.colors.accent,
    backgroundColor: theme.colors.accentSubtle,
    justifyContent: "flex-start",
  },
  namedRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    minWidth: 0,
    flexShrink: 1,
  },
  name: { color: theme.colors.foreground, fontSize: theme.fontSize.sm, flexShrink: 1 },
  dot: { width: DOT_SIZE },
  error: { color: theme.colors.statusDanger, padding: 12 },
}));
