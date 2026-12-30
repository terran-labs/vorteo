import React from "react";
import { lightHighlightColors } from "@getpaseo/highlight/colors";

const testTheme = {
  colorScheme: "light",
  colors: {
    syntax: lightHighlightColors,
    foreground: "#111111",
    // Derived tokens, as `finishTheme` computes them.
    markdownQuote: "#111111cc",
    surfaceOverlay: "#ffffffcc",
    accentSelection: "#2563eb20",
    diffAdditionBackground: "rgba(21, 128, 61, 0.15)",
    diffDeletionBackground: "rgba(185, 28, 28, 0.1)",
    foregroundMuted: "#666666",
    foregroundExtraMuted: "#9ca3af",
    statusSuccess: "#15803d",
    statusDanger: "#b91c1c",
    statusWarning: "#d97706",
    statusMerged: "#7c3aed",
    // Same rule as the real theme: the status color at 12%.
    statusSuccessTint: "#15803d1f",
    statusDangerTint: "#b91c1c1f",
    statusWarningTint: "#d977061f",
    // The light band's values, so a test can name the colour it expects.
    statusDotSuccess: "#299f51",
    statusDotDanger: "#f12e2f",
    statusDotWarning: "#b37824",
    statusDotHeld: "#b37824",
    statusDotRunning: "#268ae0",
    accent: "#2563eb",
    accentForeground: "#ffffff",
    destructive: "#dc2626",
    destructiveForeground: "#ffffff",
    surface1: "#fafafa",
    surface2: "#f4f4f5",
    surface3: "#e4e4e7",
    border: "#e4e4e7",
    borderAccent: "#a1a1aa",
    // Stock badge colours: surface3 and border, as the real theme derives them.
    statusBadgeBackground: "#e4e4e7",
    statusBadgeBorder: "#e4e4e7",
    // What the file editor reads for its cursor and selection.
    terminal: { cursor: "#111111", selectionBackground: "rgba(0, 0, 0, 0.15)" },
    palette: {
      amber: { 500: "#f59e0b" },
      blue: { 300: "#93c5fd" },
      green: { 500: "#22c55e" },
      red: { 300: "#fca5a5", 600: "#dc2626", 800: "#991b1b" },
      zinc: { 600: "#52525b" },
      white: "#ffffff",
    },
  },
  borderWidth: { 1: 1 },
  // A theme without declared depth, as every built-in theme is.
  chrome: "floating",
  affordance: "stock",
  depth: {
    declared: false,
    cardShadow: {
      shadowColor: "transparent",
      shadowOpacity: 0,
      shadowOffset: { width: 0, height: 0 },
      shadowRadius: 0,
      elevation: 0,
    },
    subagentShadow: {
      shadowColor: "transparent",
      shadowOpacity: 0,
      shadowOffset: { width: 0, height: 0 },
      shadowRadius: 0,
      elevation: 0,
    },
    cardWebBoxShadow: "none",
    subagentWebBoxShadow: "none",
    tabWebBoxShadow: "none",
  },
  shape: {
    panelRadius: 16,
    controlRadius: 16,
    sidebarControlHeight: 44,
    headerHeight: 48,
    splitButtonHeight: 40,
    tabHeight: 44,
    tabRadius: 9999,
    tabPaddingHorizontal: 12,
    tabContentGap: 10,
  },
  spacing: [0, 4, 8, 12, 16, 20, 24, 28, 32],
  fontSize: {
    xs: 12,
    sm: 14,
    base: 16,
  },
  fontFamily: {
    ui: "sans-serif",
    mono: "monospace",
  },
  fontWeight: {
    normal: "400",
    medium: "500",
  },
  borderRadius: {
    base: 4,
    md: 6,
    lg: 8,
    xl: 12,
    full: 9999,
  },
  iconSize: { sm: 16, md: 20 },
  opacity: { 50: 0.5 },
  shadow: {
    sm: {
      shadowColor: "rgba(0, 0, 0, 0.02)",
      shadowOffset: { width: 0, height: 2 },
      shadowRadius: 8,
      elevation: 2,
    },
    md: {
      shadowColor: "rgba(0, 0, 0, 0.04)",
      shadowOffset: { width: 0, height: 4 },
      shadowRadius: 16,
      elevation: 4,
    },
    lg: {
      shadowColor: "rgba(0, 0, 0, 0.08)",
      shadowOffset: { width: 0, height: 8 },
      shadowRadius: 24,
      elevation: 8,
    },
  },
};

type StyleFactory<T> = (theme: typeof testTheme) => T;

function isStyleFactory<T>(styles: T | StyleFactory<T>): styles is StyleFactory<T> {
  return typeof styles === "function";
}

// The app's breakpoints (src/styles/unistyles.ts), widest first.
const BREAKPOINTS: [string, number][] = [
  ["xl", 1200],
  ["lg", 992],
  ["md", 800],
  ["sm", 576],
  ["xs", 0],
];
const BREAKPOINT_NAMES = new Set(BREAKPOINTS.map(([name]) => name));

function isBreakpointValue(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every((key) => BREAKPOINT_NAMES.has(key));
}

/** Picks a breakpoint value for the window's width, the way Unistyles does at runtime. */
function resolveBreakpointValue(value: Record<string, unknown>): unknown {
  const width = typeof window === "undefined" ? 0 : window.innerWidth;
  for (const [name, minWidth] of BREAKPOINTS) {
    if (width >= minWidth && name in value) return value[name];
  }
  return undefined;
}

function resolveStyle(style: unknown): unknown {
  if (typeof style === "function") {
    return (...args: unknown[]) => resolveStyle(style(...args));
  }
  if (typeof style !== "object" || style === null || Array.isArray(style)) return style;
  return Object.fromEntries(
    Object.entries(style).map(([key, value]) => [
      key,
      isBreakpointValue(value) ? resolveBreakpointValue(value) : value,
    ]),
  );
}

function resolveStyles<T>(styles: T): T {
  if (typeof styles !== "object" || styles === null) return styles;
  return Object.fromEntries(
    Object.entries(styles).map(([name, style]) => [name, resolveStyle(style)]),
  ) as T;
}

const ABSOLUTE_FILL = {
  position: "absolute" as const,
  left: 0,
  right: 0,
  top: 0,
  bottom: 0,
};

export const StyleSheet = {
  absoluteFill: ABSOLUTE_FILL,
  absoluteFillObject: ABSOLUTE_FILL,
  hairlineWidth: 1,
  addChangeListener: () => () => undefined,
  create: <T>(styles: T | StyleFactory<T>): T =>
    resolveStyles(isStyleFactory(styles) ? styles(testTheme) : styles),
};

export const withUnistyles = <T>(
  Component: T,
  mapTheme?: (theme: typeof testTheme, rt: Record<string, unknown>) => Record<string, unknown>,
): T => {
  if (!mapTheme || typeof Component !== "function") return Component;
  const Wrapped = (props: Record<string, unknown>) =>
    React.createElement(Component as React.ComponentType<Record<string, unknown>>, {
      ...mapTheme(testTheme, {}),
      ...props,
    });
  return Wrapped as T;
};

export const useUnistyles = () => ({
  theme: testTheme,
  rt: {},
  breakpoint: undefined,
});

export const UnistylesRuntime = {
  getTheme: () => testTheme,
  setTheme: () => undefined,
  // Read on the next render; nothing here re-renders by itself, unlike the real library.
  updateTheme: (_name: string, update: (theme: typeof testTheme) => typeof testTheme) => {
    Object.assign(testTheme, update(testTheme));
  },
  themeName: "light",
};
