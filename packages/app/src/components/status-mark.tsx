import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { CircleAlert, CircleDashed, CircleX, Clock } from "lucide-react-native";
import { StatusRing } from "@/components/status-ring";
import { ReviewWaitHourglass } from "@/task-checklist/review-wait-hourglass";
import { ROW_SURFACE_VAR } from "@/styles/hover";
import type { SurfaceBackdrop } from "@/styles/surface-backdrop";
import type { Theme } from "@/styles/theme";
import {
  agentStateMark,
  type SidebarStatusKeyState,
  type StatusMarkTone,
} from "@/utils/sidebar-agent-state";
import { statusMarkColor } from "@/utils/status-mark-color";
import {
  STATUS_INDICATOR_ALERT_SIZE,
  STATUS_INDICATOR_DOT_SIZE,
  STATUS_INDICATOR_FILLED_DOT_SIZE,
} from "@/utils/status-indicator-geometry";

/**
 * How far inside its 12pt box the alert's and the cross's coloured disc stops. The outer ring of
 * the glyph is drawn in the surface colour (the knockout), so where nothing sits under the mark
 * the disc you can see is this much smaller on every side.
 */
export const STATUS_MARK_GLYPH_INSET = 1.5;

/** What a mark sits on: a backdrop the app names, or a tooltip. */
export type StatusMarkSurface = SurfaceBackdrop | "popover";

export interface StatusMarkProps {
  state: SidebarStatusKeyState;
  /**
   * The surface under the mark. The alert and the cross draw their inner strokes in it, so the
   * ! and the × read as cut out of the disc.
   */
  surface?: StatusMarkSurface;
  /**
   * On an icon's corner: the dot and the ring wear a ring of `surface`, separating them from the
   * art underneath. Leave it off where a mark has a slot of its own.
   */
  halo?: boolean;
  /**
   * A sidebar row's tone, which every icon in the row follows. A calm row greys every mark, as a
   * managed row does, and dims the ring to the row's extra-muted text; a lit row lifts the ring to
   * the title's colour. Without one the ring takes the Working grey from `statusMarkColor`.
   */
  tone?: "calm" | "lit";
  testID?: string;
}

const ThemedCircleAlert = withUnistyles(CircleAlert);
const ThemedCircleX = withUnistyles(CircleX);
const ThemedClock = withUnistyles(Clock);
const ThemedCircleDashed = withUnistyles(CircleDashed);

// One mapping per surface and tone, made once, so a glyph's props keep their identity.
const glyphMappings = new Map<string, (theme: Theme) => { color: string; fill: string }>();
function glyphMapping(surface: StatusMarkSurface, tone: StatusMarkTone, calm: boolean) {
  const key = `${surface} ${tone} ${calm}`;
  let mapping = glyphMappings.get(key);
  if (!mapping) {
    mapping = (theme: Theme) => ({
      color: theme.colors[surface],
      fill: calm ? theme.colors.foregroundExtraMuted : statusMarkColor(theme, tone),
    });
    glyphMappings.set(key, mapping);
  }
  return mapping;
}

// The held clock and the stopped ring are outlines in their tone's colour. The clock keeps that
// colour on a calm row: the row stays calm because nothing is asked of the owner, and the amber
// says the wait has an end.
const clockMappings = new Map<string, (theme: Theme) => { color: string }>();
function clockMapping(tone: StatusMarkTone) {
  let mapping = clockMappings.get(tone);
  if (!mapping) {
    mapping = (theme: Theme) => ({ color: statusMarkColor(theme, tone) });
    clockMappings.set(tone, mapping);
  }
  return mapping;
}

/**
 * The mark for a state, drawn the same wherever a state is shown: the sidebar, tabs, the command
 * palette, sub-agent rows and pill, project icons, Factory roles and the hover key. Which mark a
 * state gets is `agentStateMark`; this only draws it. Placement (a slot, or an icon's corner) is
 * the caller's.
 */
export function StatusMark({
  state,
  surface = "surface0",
  halo = false,
  tone,
  testID,
}: StatusMarkProps) {
  const mark = agentStateMark(state);
  const calm = tone === "calm";
  const id = testID ?? `status-mark-${state}`;
  switch (mark.shape) {
    case "alert":
    case "cross": {
      const Glyph = mark.shape === "alert" ? ThemedCircleAlert : ThemedCircleX;
      return (
        <View testID={id} style={styles.glyph}>
          <Glyph
            size={STATUS_INDICATOR_ALERT_SIZE}
            uniProps={glyphMapping(surface, mark.tone, calm)}
          />
        </View>
      );
    }
    case "ring":
      return (
        <StatusRing
          testID={id}
          variant="task"
          tone={tone === "lit" ? undefined : (tone ?? "working")}
          tempo="calm"
          backdrop={halo && surface !== "popover" ? surface : null}
          // On an icon's corner the ring takes the corner dot's footprint, not the full size.
          size={halo ? "corner" : undefined}
        />
      );
    case "hourglass":
      return (
        <View testID={id}>
          <ReviewWaitHourglass muted={calm} />
        </View>
      );
    case "clock":
      return (
        <View testID={id} style={styles.glyph}>
          <ThemedClock
            size={STATUS_INDICATOR_ALERT_SIZE}
            strokeWidth={2.5}
            uniProps={clockMapping(mark.tone)}
          />
        </View>
      );
    case "stopped_ring":
      return (
        <View testID={id} style={styles.glyph}>
          <ThemedCircleDashed
            size={STATUS_INDICATOR_ALERT_SIZE}
            strokeWidth={2.5}
            uniProps={clockMapping(mark.tone)}
          />
        </View>
      );
    case "list":
      return <UnfinishedListMark testID={id} />;
    case "dot":
      return (
        <View
          testID={id}
          style={[
            halo ? styles.haloDot : styles.dot,
            halo && styles.halo(surface),
            styles.dotTone(dotToneFor(mark.tone, calm)),
          ]}
        />
      );
  }
}

/** A calm row greys every dot except Idle, which is already the faintest. */
function dotToneFor(tone: StatusMarkTone, calm: boolean): StatusMarkTone | "calm" {
  return calm && tone !== "faint" ? "calm" : tone;
}

/** Unfinished: three short grey lines, a list with work left on it. */
function UnfinishedListMark({ testID }: { testID: string }) {
  return (
    <View testID={testID} style={[styles.glyph, styles.list]}>
      {[0, 1, 2].map((index) => (
        <View key={index} style={styles.line}>
          <View style={styles.bullet} />
          <View style={[styles.stroke, index === 2 && styles.short]} />
        </View>
      ))}
    </View>
  );
}

/** A border that knocks out of the nearest row's published surface on web, else `fallback`. */
function followRowSurfaceBorder(fallback: string) {
  return { borderColor: fallback, _web: { borderColor: `var(${ROW_SURFACE_VAR}, ${fallback})` } };
}

const styles = StyleSheet.create((theme) => ({
  glyph: {
    width: STATUS_INDICATOR_ALERT_SIZE,
    height: STATUS_INDICATOR_ALERT_SIZE,
    alignItems: "center",
    justifyContent: "center",
  },
  list: { gap: 2, borderRadius: 2 },
  line: { width: 10, flexDirection: "row", alignItems: "center", gap: 1.5 },
  bullet: {
    width: 1.5,
    height: 1.5,
    borderRadius: 1,
    backgroundColor: theme.colors.foregroundMuted,
  },
  stroke: { width: 7, height: 1.5, borderRadius: 1, backgroundColor: theme.colors.foregroundMuted },
  short: { width: 4 },
  dot: {
    width: STATUS_INDICATOR_FILLED_DOT_SIZE,
    height: STATUS_INDICATOR_FILLED_DOT_SIZE,
    borderRadius: theme.borderRadius.full,
  },
  haloDot: {
    width: STATUS_INDICATOR_DOT_SIZE,
    height: STATUS_INDICATOR_DOT_SIZE,
    borderRadius: theme.borderRadius.full,
    borderWidth: 1,
  },
  halo: (surface: StatusMarkSurface) =>
    surface === "popover"
      ? { borderColor: theme.colors.popover }
      : followRowSurfaceBorder(theme.colors[surface]),
  dotTone: (tone: StatusMarkTone | "calm") => {
    if (tone === "calm") return { backgroundColor: theme.colors.foregroundExtraMuted };
    // Idle holds its place without reporting anything, so it sits well below the other dots.
    if (tone === "faint")
      return { backgroundColor: theme.colors.foregroundExtraMuted, opacity: 0.3 };
    return { backgroundColor: statusMarkColor(theme, tone) };
  },
}));
