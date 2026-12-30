import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Pressable,
  View,
  Text,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import { StyleSheet } from "react-native-unistyles";
import * as Clipboard from "expo-clipboard";
import { Check, Copy, Play } from "lucide-react-native";
import type { ReplyCommandControl } from "@/composer/reply-command";
import type { ReplyCommandRefusal } from "@/composer/owner-command";
import { useTranslation } from "react-i18next";
import type { HighlightToken } from "@getpaseo/highlight";
import { isNative, isWeb } from "@/constants/platform";
import { useIsCompactFormFactor } from "@/constants/layout";
import { syntaxTokenStyleFor } from "@/styles/syntax-token-styles";
import { CODE_SURFACE_DATASET } from "@/styles/code-surface";
import { hoverGroup, hoverStyle, revealOnGroupHover } from "@/styles/hover";
import { highlightToKeyedLines, type KeyedLine } from "@/utils/highlight-cache";
import { useHighlightReady } from "@/utils/highlight-loader";
import {
  markdownCopyCodeBlockDataSet,
  markdownCopyDataSet,
  TRAILING_CODE_LINE_BREAKS,
} from "@/assistant-selection-copy/markup";

interface HighlightedCodeBlockProps {
  code: string;
  language: string | null | undefined;
  inheritedStyles: TextStyle;
  textStyle: TextStyle;
  /**
   * Run, for a command block in an agent's reply; pressing it only asks, it never runs. Or the
   * reason a shell block in a reply has none.
   */
  run?: ReplyCommandControl | null;
}

type CodeBlockRun = Extract<ReplyCommandControl, { kind: "run" }>;

// Said under the block, quietly, so the owner knows why this one has Copy only.
const CANNOT_RUN: Record<ReplyCommandRefusal, string> = {
  "too-long": "Too long to run from here. Read all of it before you run it yourself.",
  "blank-lines":
    "Has blank lines, so it does not run from here. Read all of it before you run it yourself.",
  "cut-off": "The reply was cut off here, so this does not run. You can copy it.",
  transcript: "Shows a prompt, so it does not run as written. You can copy it.",
};

// Fence info strings ("```ts", "```typescript", "```ts {1,3}") map to the
// extension-based parser table in @getpaseo/highlight. Aliases here only
// cover names that don't already match an extension key in parsers.ts.
const LANGUAGE_ALIASES: Record<string, string> = {
  typescript: "ts",
  javascript: "js",
  python: "py",
  rust: "rs",
  golang: "go",
  "c++": "cpp",
  csharp: "cs",
  "c#": "cs",
  objc: "m",
  "objective-c": "m",
  markdown: "md",
  elixir: "ex",
};

function fenceLanguageToExtension(info: string | null | undefined): string | null {
  if (!info) return null;
  const first = info.trim().split(/\s+/)[0]?.toLowerCase();
  if (!first) return null;
  const normalized = first.replace(/^\./, "");
  return LANGUAGE_ALIASES[normalized] ?? normalized;
}

function stripTerminalFenceNewline(code: string): string {
  return code.endsWith("\n") ? code.slice(0, -1) : code;
}

export const HighlightedCodeBlock = React.memo(function HighlightedCodeBlock({
  code,
  language,
  inheritedStyles,
  textStyle,
  run,
}: HighlightedCodeBlockProps) {
  // Box styles (bg / padding / border / radius / margin) go on the wrapper View
  // so the absolute copy button positions relative to the visible code area,
  // not to a parent that includes the Text's own marginVertical.
  const { containerStyle, innerTextStyle } = useMemo(
    () => splitFenceStyle(inheritedStyles, textStyle),
    [inheritedStyles, textStyle],
  );
  const renderedCode = useMemo(() => stripTerminalFenceNewline(code), [code]);
  const copyDataSet = useMemo(
    () => ({ ...CODE_SURFACE_DATASET, ...markdownCopyCodeBlockDataSet(language) }),
    [language],
  );

  const highlightReady = useHighlightReady();
  const keyedLines = useMemo<KeyedLine[] | null>(
    () =>
      highlightReady
        ? highlightToKeyedLines(renderedCode, fenceLanguageToExtension(language))
        : null,
    [highlightReady, renderedCode, language],
  );

  const isCompact = useIsCompactFormFactor();
  // Desktop reveals the copy button with CSS hover on the block; touch and compact always show it.
  const revealOnHover = !isNative && !isCompact;
  const wrapperStyle = useMemo(() => [containerStyle, copyButtonStyles.group], [containerStyle]);
  // Copy the code without its trailing blank lines. A fence body ends in a newline,
  // and ends in more than one when the author left a blank line before the closing
  // fence; pasting any of them into a terminal runs the last line.
  const getCode = useCallback(() => code.replace(TRAILING_CODE_LINE_BREAKS, ""), [code]);
  // With Run and Copy both shown, the code wraps short of them rather than running underneath.
  const codeTextStyle = useMemo(
    () =>
      run?.kind === "run" ? [innerTextStyle, copyButtonStyles.clearOfActions] : innerTextStyle,
    [innerTextStyle, run],
  );

  return (
    <View style={wrapperStyle} dataSet={copyDataSet}>
      {keyedLines ? (
        <Text style={codeTextStyle} dataSet={markdownCopyDataSet.code}>
          {renderCodeSegments(keyedLines)}
        </Text>
      ) : (
        <Text style={codeTextStyle} dataSet={markdownCopyDataSet.code}>
          {renderedCode}
        </Text>
      )}
      <View style={copyButtonStyles.actions} dataSet={markdownCopyDataSet.ignore}>
        {run?.kind === "run" ? <RunButton run={run} revealOnHover={revealOnHover} /> : null}
        <CopyButton getCode={getCode} revealOnHover={revealOnHover} />
      </View>
      {run?.kind === "refused" ? (
        <Text
          style={copyButtonStyles.cannotRun}
          selectable={false}
          dataSet={markdownCopyDataSet.ignore}
          testID={`code-block-cannot-run-${run.reason}`}
        >
          {CANNOT_RUN[run.reason]}
        </Text>
      ) : null}
    </View>
  );
});

function renderCodeSegments(keyedLines: KeyedLine[]): React.ReactNode[] {
  const segments: React.ReactNode[] = [];
  for (let lineIndex = 0; lineIndex < keyedLines.length; lineIndex += 1) {
    const line = keyedLines[lineIndex];
    if (lineIndex > 0) {
      segments.push(<CodeTextSpan key={`${line.key}-newline`} text={"\n"} />);
    }
    for (const { key, token } of line.tokens) {
      segments.push(<TokenSpan key={`${line.key}-${key}`} token={token} />);
    }
  }
  return segments;
}

interface TokenSpanProps {
  token: HighlightToken;
}

const TokenSpan = React.memo(function TokenSpan({ token }: TokenSpanProps) {
  return (
    <Text style={token.style ? syntaxTokenStyleFor(token.style) : undefined}>{token.text}</Text>
  );
});

interface CodeTextSpanProps {
  text: string;
}

const CodeTextSpan = React.memo(function CodeTextSpan({ text }: CodeTextSpanProps) {
  return <Text>{text}</Text>;
});

interface SplitStyles {
  containerStyle: StyleProp<ViewStyle>;
  innerTextStyle: StyleProp<TextStyle>;
}

const CONTAINER_BASE: ViewStyle = { position: "relative" };
const WEB_SELECTABLE: TextStyle = isWeb ? ({ userSelect: "text" } as TextStyle) : {};

function splitFenceStyle(inheritedStyles: TextStyle, textStyle: TextStyle): SplitStyles {
  const { fontFamily, fontSize, color, ...box } = textStyle;
  const textOnly: TextStyle = { ...WEB_SELECTABLE };
  if (fontFamily !== undefined) textOnly.fontFamily = fontFamily;
  if (fontSize !== undefined) textOnly.fontSize = fontSize;
  if (fontSize !== undefined) textOnly.lineHeight = Math.round(fontSize * 1.45);
  if (color !== undefined) textOnly.color = color;
  return {
    containerStyle: [box as ViewStyle, CONTAINER_BASE],
    innerTextStyle: [inheritedStyles, textOnly],
  };
}

interface CopyButtonProps {
  getCode: () => string;
  /** Keep the button invisible until the code block is hovered or focused. */
  revealOnHover: boolean;
}

const COPIED_RESET_MS = 1500;

const CopyButton = React.memo(function CopyButton({ getCode, revealOnHover }: CopyButtonProps) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const resetRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (resetRef.current) clearTimeout(resetRef.current);
    },
    [],
  );

  const handlePress = useCallback(async () => {
    const content = getCode();
    if (!content) return;
    await Clipboard.setStringAsync(content);
    setCopied(true);
    if (resetRef.current) clearTimeout(resetRef.current);
    resetRef.current = setTimeout(() => {
      setCopied(false);
      resetRef.current = null;
    }, COPIED_RESET_MS);
  }, [getCode]);

  const wrapperStyle = useMemo(
    () => [copyButtonStyles.container, revealOnHover && copyButtonStyles.containerReveal],
    [revealOnHover],
  );
  // On web the icon strokes with the button's CSS color, which brightens on browser :hover.
  const iconColor = isWeb ? "currentColor" : copyButtonStyles.iconColor.color;

  return (
    <Pressable
      onPress={handlePress}
      style={wrapperStyle}
      accessibilityRole="button"
      accessibilityLabel={copied ? t("message.actions.copied") : t("message.actions.copyCode")}
      hitSlop={8}
      dataSet={markdownCopyDataSet.ignore}
    >
      {copied ? <Check size={14} color={iconColor} /> : <Copy size={14} color={iconColor} />}
    </Pressable>
  );
});

const RunButton = React.memo(function RunButton({
  run,
  revealOnHover,
}: {
  run: CodeBlockRun;
  revealOnHover: boolean;
}) {
  // The hover reveal owns the button's opacity, so a busy Run dims its icon instead.
  const wrapperStyle = useMemo(
    () => [copyButtonStyles.container, revealOnHover && copyButtonStyles.containerReveal],
    [revealOnHover],
  );
  const iconColor = isWeb ? "currentColor" : copyButtonStyles.iconColor.color;
  return (
    <Pressable
      onPress={run.ask}
      disabled={run.busy}
      style={wrapperStyle}
      accessibilityRole="button"
      accessibilityLabel={run.busy ? "A command is already running here" : "Run command…"}
      accessibilityState={run.busy ? BUSY_STATE : undefined}
      hitSlop={RUN_HIT_SLOP}
      testID="code-block-run"
    >
      <View style={run.busy ? copyButtonStyles.busy : undefined}>
        <Play size={14} color={iconColor} />
      </View>
    </Pressable>
  );
});

const BUSY_STATE = { disabled: true };
// A larger touch area that stops where Copy's begins.
const RUN_HIT_SLOP = { top: 12, bottom: 12, left: 12, right: 4 };

const copyButtonStyles = StyleSheet.create((theme) => ({
  actions: {
    position: "absolute",
    top: theme.spacing[2],
    right: theme.spacing[2],
    flexDirection: "row",
    gap: theme.spacing[3],
  },
  busy: { opacity: 0.4 },
  clearOfActions: { paddingRight: theme.spacing[16] },
  cannotRun: {
    marginTop: theme.spacing[2],
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    textAlign: "right",
  },
  container: {
    padding: theme.spacing[1],
    ...hoverStyle({ color: theme.colors.foreground }, { color: theme.colors.foregroundMuted }),
  },
  containerReveal: revealOnGroupHover("code-block"),
  group: hoverGroup("code-block"),
  iconColor: {
    color: theme.colors.foregroundMuted,
  },
}));
