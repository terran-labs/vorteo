import { PressHighlight } from "@/components/ui/press-highlight";
import { ChevronDown, ChevronUp } from "lucide-react-native";
import { useId, useLayoutEffect, useMemo, type ReactNode } from "react";
import { Text, View, type LayoutChangeEvent, type StyleProp, type ViewStyle } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { isWeb } from "@/constants/platform";
import { hoverStyle } from "@/styles/hover";
import { settingsStyles } from "@/styles/settings";
import { ICON_SIZE } from "@/styles/theme";
import {
  SettingsHeadingLevel,
  useSettingsHeadingLevel,
  webHeadingLevel,
} from "./headings/heading-level";

const Up = withUnistyles(ChevronUp);
const Down = withUnistyles(ChevronDown);

export function DisclosureCaret({ expanded }: { expanded: boolean }) {
  const Icon = expanded ? Up : Down;
  return <Icon size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
}

const expandedButton = {
  leftIcon: ChevronUp,
  accessibilityState: { expanded: true },
  "aria-expanded": true,
} as const;
const collapsedButton = {
  leftIcon: ChevronDown,
  accessibilityState: { expanded: false },
  "aria-expanded": false,
} as const;

/** For a disclosure that shares an existing action footer with other controls. */
export function disclosureProps(expanded: boolean) {
  return expanded ? expandedButton : collapsedButton;
}

interface Props {
  label: string;
  expanded: boolean;
  onToggle(): void;
  summary?: string;
  accessory?: ReactNode;
  actions?: ReactNode;
  headerStyle?: StyleProp<ViewStyle>;
  onHeaderLayout?: (event: LayoutChangeEvent) => void;
  belowHeader?: ReactNode;
  retainBody?: boolean;
  testID?: string;
  bodyTestID?: string;
  children: ReactNode;
}

export function SettingsDisclosure({
  label,
  expanded,
  onToggle,
  summary,
  accessory,
  actions,
  headerStyle,
  onHeaderLayout,
  belowHeader,
  retainBody,
  testID,
  bodyTestID,
  children,
}: Props) {
  const id = useId();
  const bodyId = id + "-body";
  const level = useSettingsHeadingLevel();
  const state = useMemo(() => ({ expanded }), [expanded]);
  useLayoutEffect(() => {
    if (!expanded || !isWeb) return;
    const body = document.getElementById(bodyId);
    let ownsFocus = false;
    const track = (event: FocusEvent) => {
      ownsFocus = event.target instanceof Node && Boolean(body?.contains(event.target));
    };
    document.addEventListener("focusin", track);
    return () => {
      document.removeEventListener("focusin", track);
      if (
        ownsFocus &&
        (body?.contains(document.activeElement) || document.activeElement === document.body)
      ) {
        document.getElementById(id)?.focus();
      }
    };
  }, [bodyId, expanded, id]);
  return (
    <View>
      <View style={headerStyle} onLayout={onHeaderLayout}>
        <View style={styles.header}>
          <View accessibilityRole="header" {...webHeadingLevel(level)} style={styles.heading}>
            <PressHighlight
              testID={testID}
              nativeID={id}
              accessibilityRole="button"
              accessibilityLabel={label}
              accessibilityHint={summary}
              accessibilityState={state}
              aria-expanded={expanded}
              aria-controls={bodyId}
              onPress={onToggle}
              style={styles.trigger}
              highlightStyle={styles.pressed}
            >
              <View style={styles.titleLine}>
                <Text style={settingsStyles.rowTitle}>{label}</Text>
                <DisclosureCaret expanded={expanded} />
                {accessory}
              </View>
              {summary ? <Text style={settingsStyles.rowHint}>{summary}</Text> : null}
            </PressHighlight>
          </View>
          {actions}
        </View>
        {belowHeader}
      </View>
      <View
        nativeID={bodyId}
        testID={expanded ? bodyTestID : undefined}
        style={expanded ? styles.body : styles.hidden}
        aria-hidden={!expanded}
        importantForAccessibility={expanded ? "auto" : "no-hide-descendants"}
      >
        <SettingsHeadingLevel.Provider value={level + 1}>
          {expanded || retainBody ? children : null}
        </SettingsHeadingLevel.Provider>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  header: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    paddingHorizontal: theme.spacing[3],
    columnGap: theme.spacing[2],
  },
  heading: { flexGrow: 1, flexShrink: 1, minWidth: 100 },
  // The trigger is inset from the card's edges, so its hover and press fill is a rounded shape of
  // its own. The fill reaches a little past the text on the left; the text keeps the card's rail.
  // On wide layouts a margin keeps the fill off the row dividers above and below, with the padding
  // reduced by the same amount so the row keeps its height. Narrow layouts keep the full-height
  // target they had, the size a finger needs.
  trigger: {
    ...hoverStyle({ backgroundColor: theme.colors.hoverFill }),
    minHeight: { xs: 44, md: 44 + theme.spacing[1] * 2 },
    justifyContent: "center",
    marginVertical: { xs: 0, md: theme.spacing[1] },
    paddingVertical: { xs: theme.spacing[4], md: theme.spacing[1] },
    paddingHorizontal: theme.spacing[2],
    marginLeft: -theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
  },
  pressed: { backgroundColor: theme.colors.surface3, borderRadius: theme.borderRadius.lg },
  titleLine: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: theme.spacing[2],
  },
  body: {
    borderTopWidth: 1,
    borderColor: theme.colors.border,
    borderLeftWidth: 2,
    marginLeft: theme.spacing[2],
    padding: theme.spacing[2],
    backgroundColor: theme.colors.surface2,
  },
  hidden: { display: "none" },
}));
