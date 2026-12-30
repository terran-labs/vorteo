import { Files } from "lucide-react-native";
import { withUnistyles } from "react-native-unistyles";
import { FilesPanel } from "@/panels/diff-panel-body";
import { definePanel, type PanelPresentation } from "@/panels/panel-registry";

const ThemedFiles = withUnistyles(Files);

const filesPanelPresentation = {
  label: (t) => t("panels.files.label"),
  subtitle: (t) => t("panels.files.subtitle"),
  tooltip: (t) => t("panels.files.tooltip"),
  icon: ThemedFiles,
} satisfies PanelPresentation;

export const filesPanelRegistration = definePanel("files", {
  component: FilesPanel,
  presentation: filesPanelPresentation,
});
