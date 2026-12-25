import { View } from "react-native";
import Svg, { Circle, G, Path } from "react-native-svg";
import { withUnistyles } from "react-native-unistyles";

interface CaughtUpSvgProps {
  accent: string;
  success: string;
  surface: string;
  muted: string;
  extraMuted: string;
}

function AllCaughtUpSvg({ accent, success, surface, muted, extraMuted }: CaughtUpSvgProps) {
  return (
    <View
      accessible={false}
      aria-hidden
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Svg width={152} height={112} viewBox="0 0 152 112" fill="none" aria-hidden>
        {/* Soft calm backdrop halo and subtle outer orbit */}
        <Circle cx={76} cy={58} r={44} fill={surface} opacity={0.9} />
        <Circle
          cx={76}
          cy={58}
          r={50}
          stroke={extraMuted}
          strokeWidth={1}
          strokeDasharray="3 5"
          opacity={0.35}
        />

        {/* Curved dashed flight path from serene check badge up to paper plane */}
        <Path
          d="M42 78 C54 78, 63 68, 72 56 C80 45, 92 38, 102 34"
          stroke={extraMuted}
          strokeWidth={1.75}
          strokeLinecap="round"
          strokeDasharray="3.5 5"
          opacity={0.65}
        />

        {/* Small check-circle origin badge */}
        <G>
          <Circle cx={38} cy={78} r={11} fill={surface} stroke={success} strokeWidth={1.75} />
          <Path
            d="M33.5 78.2 L36.6 81.2 L42.8 75"
            stroke={success}
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </G>

        {/* Cheerful folded paper airplane delivering the last answer */}
        <G>
          <Path
            d="M128 21 L94 34 L106 42 L128 21 Z"
            fill={accent}
            stroke={accent}
            strokeWidth={1.25}
            strokeLinejoin="round"
          />
          <Path
            d="M128 21 L106 42 L114 53 L128 21 Z"
            fill={accent}
            opacity={0.65}
            stroke={accent}
            strokeWidth={1.25}
            strokeLinejoin="round"
          />
          <Path
            d="M106 42 L104 51 L111 46"
            fill={muted}
            opacity={0.55}
            stroke={accent}
            strokeWidth={1}
            strokeLinejoin="round"
          />
        </G>

        {/* Subtle four-point sparkles */}
        <Path
          d="M52 34 L53.6 38.4 L58 40 L53.6 41.6 L52 46 L50.4 41.6 L46 40 L50.4 38.4 Z"
          fill={accent}
          opacity={0.85}
        />
        <Path
          d="M116 66 L117.1 69 L120 70.1 L117.1 71.2 L116 74.2 L114.9 71.2 L112 70.1 L114.9 69 Z"
          fill={muted}
          opacity={0.7}
        />
        <Circle cx={92} cy={78} r={2} fill={extraMuted} opacity={0.55} />
        <Circle cx={68} cy={26} r={1.6} fill={extraMuted} opacity={0.5} />
      </Svg>
    </View>
  );
}

/** Playful, theme-aware "answers delivered" illustration for the All caught up empty state. */
export const AllCaughtUpIllustration = withUnistyles(AllCaughtUpSvg, (theme) => ({
  accent: theme.colors.accent,
  success: theme.colors.statusSuccess,
  surface: theme.colors.surface2,
  muted: theme.colors.foregroundMuted,
  extraMuted: theme.colors.foregroundExtraMuted,
}));

interface FilterEmptySvgProps {
  surface: string;
  muted: string;
  extraMuted: string;
}

function FilterEmptySvg({ surface, muted, extraMuted }: FilterEmptySvgProps) {
  return (
    <View
      accessible={false}
      aria-hidden
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Svg width={84} height={72} viewBox="0 0 84 72" fill="none" aria-hidden>
        <Circle cx={42} cy={36} r={28} fill={surface} opacity={0.9} />
        <Circle cx={39} cy={33} r={12} stroke={muted} strokeWidth={2} />
        <Path d="M48 42 L56 50" stroke={muted} strokeWidth={2.2} strokeLinecap="round" />
        <Path d="M35 33 H43" stroke={extraMuted} strokeWidth={1.75} strokeLinecap="round" />
      </Svg>
    </View>
  );
}

/** Quiet lens illustration shown when active filters hide all open questions. */
export const FilterEmptyIllustration = withUnistyles(FilterEmptySvg, (theme) => ({
  surface: theme.colors.surface2,
  muted: theme.colors.foregroundMuted,
  extraMuted: theme.colors.foregroundExtraMuted,
}));
