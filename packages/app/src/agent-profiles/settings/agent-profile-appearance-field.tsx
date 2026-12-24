import { useCallback, useMemo, useRef, useState, type ReactElement } from "react";
import { Pressable, Text, View, type PressableStateCallbackType } from "react-native";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { Ban, Check, ChevronDown } from "lucide-react-native";
import { Combobox, type ComboboxOption } from "@/components/ui/combobox";
import { isWeb } from "@/constants/platform";
import {
  createControlGeometry,
  resolveControlInteractionStyles,
  type ControlSize,
} from "@/components/ui/control-geometry";
import { Field } from "@/components/ui/form-field";
import { hoverStyle } from "@/styles/hover";
import { identityForeground } from "@/styles/identity-colors";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { AgentProfileGlyph } from "../internal/agent-profile-glyph";
import {
  AGENT_PROFILE_COLORS,
  AGENT_PROFILE_ICON_KEYS,
  resolveAgentProfileColor,
  resolveAgentProfileIconKey,
  type AgentProfileColor,
  type AgentProfileIconKey,
} from "../internal/profile-appearance";

const CELL_SIZE = 40;
const CELL_GAP = 4;
const GRID_COLUMNS = 5;
const CELL_ROW_WIDTH = GRID_COLUMNS * CELL_SIZE + (GRID_COLUMNS - 1) * CELL_GAP;
/** Matches `styles.body.padding`; both derive from `theme.spacing[3]`. */
const CELL_GRID_PADDING = 12;
/** Swatches are dots, not targets the eye has to land on precisely, so they pack tighter. */
const COLOR_CELL_SIZE = 32;
const SWATCH_SIZE = 20;

const EMPTY_COMBOBOX_OPTIONS: ComboboxOption[] = [];
const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedCheck = withUnistyles(Check);
const ThemedBan = withUnistyles(Ban);

const foregroundMutedMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const onIdentityMapping = (theme: Theme) => ({ color: theme.colors.background });

/**
 * Locked, not a floor: an unlocked popover stretches to its 400px maximum and
 * the wrapping grid follows it to eight columns. Two spare pixels so a frame
 * border can never push the fifth cell onto its own row.
 */
const DESKTOP_WIDTH = CELL_ROW_WIDTH + CELL_GRID_PADDING * 2 + 2;

/** Colours are named in host appearance; profiles reuse both the palette and its labels. */
function colorLabel(t: TFunction, color: AgentProfileColor): string {
  return t(`settings.host.appearance.color.options.${color}`);
}

function IconCell({
  iconKey,
  selected,
  color,
  onSelect,
}: {
  iconKey: AgentProfileIconKey | null;
  selected: boolean;
  color: AgentProfileColor;
  onSelect: (iconKey: AgentProfileIconKey | null) => void;
}) {
  const handlePress = useCallback(() => onSelect(iconKey), [iconKey, onSelect]);
  const accessibilityState = useMemo(() => ({ checked: selected }), [selected]);
  // React Native Web drops `accessibilityState`, so the web radio carries aria-checked.
  const webChecked = useMemo(
    () => (isWeb ? ({ "aria-checked": selected } as const) : null),
    [selected],
  );
  const cellStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.cell,
      pressed && styles.cellPressed,
      selected && styles.cellSelected,
    ],
    [selected],
  );
  return (
    <Pressable
      {...webChecked}
      onPress={handlePress}
      style={cellStyle}
      accessibilityRole="radio"
      accessibilityState={accessibilityState}
      accessibilityLabel={iconName(iconKey)}
      testID={`agent-profile-icon-cell-${iconKey ?? "default"}`}
    >
      <AgentProfileGlyph
        {...(iconKey ? { icon: iconKey } : {})}
        color={color}
        size={ICON_SIZE.lg}
      />
    </Pressable>
  );
}

/** The first and default choice: no icon of its own, so the provider's icon shows instead. */
function NoIconRow({
  selected,
  onSelect,
}: {
  selected: boolean;
  onSelect: (iconKey: AgentProfileIconKey | null) => void;
}) {
  const handlePress = useCallback(() => onSelect(null), [onSelect]);
  const accessibilityState = useMemo(() => ({ checked: selected }), [selected]);
  const webChecked = useMemo(
    () => (isWeb ? ({ "aria-checked": selected } as const) : null),
    [selected],
  );
  const rowStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.noIconRow,
      pressed && styles.cellPressed,
      selected && styles.noIconRowSelected,
    ],
    [selected],
  );
  return (
    <Pressable
      {...webChecked}
      onPress={handlePress}
      style={rowStyle}
      accessibilityRole="radio"
      accessibilityState={accessibilityState}
      accessibilityLabel={iconName(null)}
      testID="agent-profile-icon-cell-default"
    >
      <ThemedBan size={ICON_SIZE.md} uniProps={foregroundMutedMapping} />
      <View style={styles.noIconText}>
        <Text style={styles.noIconTitle}>No icon</Text>
        <Text style={styles.noIconHint}>{"Shows the provider's icon"}</Text>
      </View>
      {selected ? <ThemedCheck size={ICON_SIZE.sm} uniProps={foregroundMutedMapping} /> : null}
    </Pressable>
  );
}

function ColorCell({
  color,
  selected,
  onSelect,
}: {
  color: AgentProfileColor;
  selected: boolean;
  onSelect: (color: AgentProfileColor) => void;
}) {
  const { t } = useTranslation();
  const handlePress = useCallback(() => onSelect(color), [color, onSelect]);
  const accessibilityState = useMemo(() => ({ checked: selected }), [selected]);
  const webChecked = useMemo(
    () => (isWeb ? ({ "aria-checked": selected } as const) : null),
    [selected],
  );
  const swatchStyle = useMemo(
    () => [styles.swatch, color === "none" ? styles.swatchNone : identitySwatch(color)],
    [color],
  );
  const cellStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [styles.colorCell, pressed && styles.cellPressed],
    [],
  );
  return (
    <Pressable
      {...webChecked}
      onPress={handlePress}
      style={cellStyle}
      accessibilityRole="radio"
      accessibilityState={accessibilityState}
      accessibilityLabel={colorLabel(t, color)}
      testID={`agent-profile-color-cell-${color}`}
    >
      <View style={swatchStyle}>
        {selected ? (
          <ThemedCheck
            size={ICON_SIZE.sm}
            uniProps={color === "none" ? foregroundMutedMapping : onIdentityMapping}
          />
        ) : null}
      </View>
    </Pressable>
  );
}

/**
 * Icon and colour in one popover rather than two fields: the pair is a single
 * visual decision, and picking them apart means never seeing the result until
 * both are closed. The grid redraws in the chosen colour as you switch colours,
 * so the swatch row sits above it.
 */
export function AgentProfileAppearanceField({
  label,
  icon,
  color,
  onChange,
  size = "md",
  disabled = false,
  testID,
  triggerTestID,
}: {
  label: string;
  icon: string;
  color: string;
  onChange: (next: { icon: string; color: string }) => void;
  size?: ControlSize;
  disabled?: boolean;
  testID?: string;
  triggerTestID?: string;
}): ReactElement {
  const { t } = useTranslation();
  const anchorRef = useRef<View>(null);
  const [open, setOpen] = useState(false);
  const selectedIcon = resolveAgentProfileIconKey(icon);
  const selectedColor = resolveAgentProfileColor(color);

  const handleTriggerPress = useCallback(() => {
    if (disabled) {
      return;
    }
    setOpen((current) => !current);
  }, [disabled]);

  // Colour keeps the popover open — you are still choosing. An icon is the last
  // decision, so it commits and closes.
  const handleColorSelect = useCallback(
    (next: AgentProfileColor) => onChange({ icon, color: next === "none" ? "" : next }),
    [icon, onChange],
  );
  const handleIconSelect = useCallback(
    (next: AgentProfileIconKey | null) => {
      onChange({ icon: next ?? "", color });
      setOpen(false);
    },
    [color, onChange],
  );

  const triggerStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.trigger,
      size === "sm" ? styles.triggerSm : styles.triggerMd,
      styles.triggerIconOnly,
      resolveControlInteractionStyles(
        {
          controlRest: styles.controlRest,
          controlHover: null,
          // Browser-owned hover border, left out while active or disabled since CSS :hover
          // would otherwise outrank the active border.
          controlHoverable: styles.triggerHoverable,
          controlActive: styles.controlActive,
          controlDisabled: styles.controlDisabled,
        },
        { active: pressed || open, disabled },
      ),
    ],
    [disabled, open, size],
  );

  const header = useMemo(() => ({ title: label }), [label]);
  const triggerState = useMemo(() => ({ expanded: open }), [open]);
  const webExpanded = useMemo(() => (isWeb ? ({ "aria-expanded": open } as const) : null), [open]);

  return (
    <Field label={label} testID={testID}>
      <View ref={anchorRef} collapsable={false}>
        <Pressable
          {...webExpanded}
          onPress={handleTriggerPress}
          disabled={disabled}
          style={triggerStyle}
          accessibilityRole="button"
          accessibilityState={triggerState}
          accessibilityLabel={`${label}: ${iconName(selectedIcon)}, ${colorLabel(t, selectedColor)}`}
          testID={triggerTestID}
        >
          {selectedIcon ? (
            <AgentProfileGlyph icon={selectedIcon} color={selectedColor} size={ICON_SIZE.md} />
          ) : (
            <ThemedBan size={ICON_SIZE.md} uniProps={foregroundMutedMapping} />
          )}
          <ThemedChevronDown size={ICON_SIZE.sm} uniProps={foregroundMutedMapping} />
        </Pressable>
      </View>
      {/* The combobox only supplies the anchored popover and sheet; the cells below commit
          their own choices, so it has no options and nothing for onSelect to do. */}
      <Combobox
        options={EMPTY_COMBOBOX_OPTIONS}
        value=""
        onSelect={noop}
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        header={header}
        desktopMinWidth={DESKTOP_WIDTH}
        desktopLockWidth
      >
        <View style={styles.body} testID="agent-profile-appearance-picker">
          <View style={styles.colorRow} accessibilityRole="radiogroup" accessibilityLabel="Color">
            {AGENT_PROFILE_COLORS.map((option) => (
              <ColorCell
                key={option}
                color={option}
                selected={option === selectedColor}
                onSelect={handleColorSelect}
              />
            ))}
          </View>
          <View style={styles.icons} accessibilityRole="radiogroup" accessibilityLabel="Icon">
            <NoIconRow selected={selectedIcon === null} onSelect={handleIconSelect} />
            <View style={styles.grid}>
              {AGENT_PROFILE_ICON_KEYS.map((key) => (
                <IconCell
                  key={key}
                  iconKey={key}
                  selected={key === selectedIcon}
                  color={selectedColor}
                  onSelect={handleIconSelect}
                />
              ))}
            </View>
          </View>
        </View>
      </Combobox>
    </Field>
  );
}

function noop() {}

/** "folder-git" and "TestTube" read as "Folder git" and "Test Tube"; none is "No icon". */
function iconName(iconKey: AgentProfileIconKey | null): string {
  if (!iconKey) return "No icon";
  const words = iconKey.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[-_]+/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * One named rule per hue. Unistyles cannot resolve a colour computed at render,
 * so the palette has to be spelled out as static styles.
 */
function identitySwatch(color: Exclude<AgentProfileColor, "none">) {
  return styles[IDENTITY_SWATCH_STYLE_KEYS[color]];
}

const styles = StyleSheet.create((theme) => {
  const geometry = createControlGeometry(theme);

  return {
    trigger: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: theme.spacing[1],
      backgroundColor: theme.colors.surface2,
    },
    triggerSm: { ...geometry.fieldControlSm },
    triggerMd: { ...geometry.fieldControlMd },
    // The field geometry pads for a line of text. This trigger holds a glyph and
    // a chevron, so it keeps the shared height and drops the text-sized inset.
    triggerIconOnly: {
      paddingHorizontal: theme.spacing[2],
    },
    controlRest: { ...geometry.controlRest },
    triggerHoverable: hoverStyle({ ...geometry.controlHover }),
    controlActive: { ...geometry.controlActive },
    controlDisabled: { ...geometry.controlDisabled },

    body: {
      padding: CELL_GRID_PADDING,
      gap: theme.spacing[3],
    },
    colorRow: {
      flexDirection: "row",
      flexWrap: "wrap",
      gap: CELL_GAP,
      paddingBottom: theme.spacing[3],
      borderBottomWidth: theme.borderWidth[1],
      borderBottomColor: theme.colors.border,
    },
    colorCell: {
      width: COLOR_CELL_SIZE,
      height: COLOR_CELL_SIZE,
      alignItems: "center",
      justifyContent: "center",
      borderRadius: theme.borderRadius.md,
    },
    icons: { gap: theme.spacing[2] },
    noIconRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[2],
      paddingHorizontal: theme.spacing[2],
      paddingVertical: theme.spacing[2],
      borderRadius: theme.borderRadius.md,
      ...hoverStyle({ backgroundColor: theme.colors.hoverFill }),
    },
    noIconRowSelected: { backgroundColor: theme.colors.surface2 },
    noIconText: { flex: 1, minWidth: 0 },
    noIconTitle: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
    noIconHint: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
    grid: {
      flexDirection: "row",
      flexWrap: "wrap",
      gap: CELL_GAP,
    },
    cell: {
      width: CELL_SIZE,
      height: CELL_SIZE,
      alignItems: "center",
      justifyContent: "center",
      borderRadius: theme.borderRadius.md,
      borderWidth: theme.borderWidth[1],
      borderColor: "transparent",
      ...hoverStyle({ backgroundColor: theme.colors.hoverFill }),
    },
    cellPressed: {
      opacity: 0.7,
    },
    cellSelected: {
      backgroundColor: theme.colors.surface2,
      borderColor: theme.colors.border,
    },
    swatch: {
      width: SWATCH_SIZE,
      height: SWATCH_SIZE,
      borderRadius: SWATCH_SIZE / 2,
      alignItems: "center",
      justifyContent: "center",
      borderWidth: theme.borderWidth[1],
      borderColor: theme.colors.border,
    },
    swatchNone: {
      backgroundColor: theme.colors.surface2,
    },
    swatchViolet: { backgroundColor: identityForeground("violet", theme.colorScheme) },
    swatchSky: { backgroundColor: identityForeground("sky", theme.colorScheme) },
    swatchEmerald: { backgroundColor: identityForeground("emerald", theme.colorScheme) },
    swatchOrange: { backgroundColor: identityForeground("orange", theme.colorScheme) },
    swatchPink: { backgroundColor: identityForeground("pink", theme.colorScheme) },
    swatchIndigo: { backgroundColor: identityForeground("indigo", theme.colorScheme) },
    swatchTeal: { backgroundColor: identityForeground("teal", theme.colorScheme) },
    swatchRed: { backgroundColor: identityForeground("red", theme.colorScheme) },
    swatchAmber: { backgroundColor: identityForeground("amber", theme.colorScheme) },
    swatchBlue: { backgroundColor: identityForeground("blue", theme.colorScheme) },
  };
});

const IDENTITY_SWATCH_STYLE_KEYS = {
  violet: "swatchViolet",
  sky: "swatchSky",
  emerald: "swatchEmerald",
  orange: "swatchOrange",
  pink: "swatchPink",
  indigo: "swatchIndigo",
  teal: "swatchTeal",
  red: "swatchRed",
  amber: "swatchAmber",
  blue: "swatchBlue",
} as const;
