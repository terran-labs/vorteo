import { StyleSheet } from "react-native-unistyles";
import { categoryColor } from "@/screens/factory/overview-kit";
import type { FactoryCategory } from "@/screens/factory/overview-model";
import type { BoardColumn } from "./placement";

/**
 * A column's colour. Steps take Factory's work colours in the order its own flow uses them, so
 * Plan, Build, Review and Merge look the same on both boards.
 */
const STEP_TONES = [
  "planning",
  "build",
  "repair",
  "review",
  "mechanic",
  "release",
  "triage",
] as const satisfies readonly FactoryCategory[];

export type ColumnTone =
  | (typeof STEP_TONES)[number]
  | "needsInput"
  | "waiting"
  | "elsewhere"
  | "finished";

export function columnTone(kind: BoardColumn["kind"], stepIndex: number): ColumnTone {
  switch (kind) {
    case "needs-input":
      return "needsInput";
    case "step":
      return STEP_TONES[stepIndex % STEP_TONES.length]!;
    case "waiting":
    case "elsewhere":
    case "finished":
      return kind;
  }
}

export const stripeStyles = StyleSheet.create((theme) => ({
  needsInput: { borderLeftColor: theme.colors.statusDanger },
  waiting: { borderLeftColor: theme.colors.foregroundExtraMuted },
  planning: { borderLeftColor: categoryColor(theme, "planning") },
  build: { borderLeftColor: categoryColor(theme, "build") },
  repair: { borderLeftColor: categoryColor(theme, "repair") },
  review: { borderLeftColor: categoryColor(theme, "review") },
  mechanic: { borderLeftColor: categoryColor(theme, "mechanic") },
  release: { borderLeftColor: categoryColor(theme, "release") },
  triage: { borderLeftColor: categoryColor(theme, "triage") },
  elsewhere: { borderLeftColor: theme.colors.foregroundExtraMuted },
  finished: { borderLeftColor: theme.colors.statusDotSuccess },
}));

export const dotStyles = StyleSheet.create((theme) => ({
  needsInput: { backgroundColor: theme.colors.statusDanger },
  waiting: { backgroundColor: theme.colors.foregroundExtraMuted },
  planning: { backgroundColor: categoryColor(theme, "planning") },
  build: { backgroundColor: categoryColor(theme, "build") },
  repair: { backgroundColor: categoryColor(theme, "repair") },
  review: { backgroundColor: categoryColor(theme, "review") },
  mechanic: { backgroundColor: categoryColor(theme, "mechanic") },
  release: { backgroundColor: categoryColor(theme, "release") },
  triage: { backgroundColor: categoryColor(theme, "triage") },
  elsewhere: { backgroundColor: theme.colors.foregroundExtraMuted },
  finished: { backgroundColor: theme.colors.statusDotSuccess },
}));
