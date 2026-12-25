import { Text, View } from "react-native";
import { Switch } from "@/components/ui/switch";
import { setFullScreenInstall, useFullScreenInstall } from "@/appearance/install-manifest";
import { settingsStyles } from "@/styles/settings";

const TITLE = "Full screen when installed";
const HINT =
  "Hides Android's status and navigation bars around the installed app; swipe from an edge to see them. Chrome applies this when it next refreshes the installed app, which can take a day or more, or at once after you remove the app and pin it again.";

/** Android only: installs Vorteo without Android's status and navigation bars around it. */
export function FullScreenInstallRow() {
  const enabled = useFullScreenInstall();
  return (
    <View style={settingsStyles.row} testID="full-screen-install-setting">
      <View style={settingsStyles.rowContent}>
        <Text style={settingsStyles.rowTitle}>{TITLE}</Text>
        <Text style={settingsStyles.rowHint}>{HINT}</Text>
      </View>
      <Switch
        value={enabled}
        onValueChange={setFullScreenInstall}
        accessibilityLabel={TITLE}
        testID="full-screen-install-toggle"
      />
    </View>
  );
}
