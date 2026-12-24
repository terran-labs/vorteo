import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { ScrollView } from "@/components/ui/scroll-view";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { ThreadSkeleton } from "@/agent-stream/thread-skeleton";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { InstallationConnectionCheck } from "@/execution-installation/connection-check-wrapper";
import { Button } from "@/components/ui/button";
import { isWeb } from "@/constants/platform";

import { formatDuration } from "@/utils/time";

const Spinner = withUnistyles(LoadingSpinner, (theme) => ({
  color: theme.colors.foregroundMuted,
}));

interface StartupStatusProps {
  phase: "host" | "workspace" | "unavailable";
  children?: React.ReactNode;
  /**
   * Fills the surface with that skeleton in place of the spinner and label, until the wait is
   * long enough to need the diagnostics. The skeleton names what is loading itself.
   */
  skeleton?: "thread";
}

const labels = {
  unavailable: "Host unavailable",
  host: "Connecting host",
  workspace: "Loading thread",
};

function reloadStartup(): void {
  if (isWeb) window.location.reload();
}

export function StartupStatus({ phase, skeleton }: StartupStatusProps) {
  const [delayed, setDelayed] = useState(false);
  const [startedAt] = useState(Date.now);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  useEffect(() => {
    setDelayed(false);

    const timer = setTimeout(() => setDelayed(true), 3_000);
    const clock = setInterval(
      () => setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000)),
      1000,
    );
    return () => {
      clearTimeout(timer);
      clearInterval(clock);
    };
  }, [startedAt]);

  if (skeleton && !delayed) {
    return (
      <View style={styles.skeleton} testID="startup-status">
        <ThreadSkeleton />
      </View>
    );
  }

  const status = (
    <View style={styles.content} testID="startup-status">
      {phase !== "unavailable" ? <Spinner /> : null}
      <Text style={styles.label} accessibilityRole="text" accessibilityLiveRegion="polite">
        {labels[phase]}
      </Text>
      {delayed ? (
        <ScrollView
          style={styles.help}
          contentContainerStyle={styles.details}
          testID="startup-diagnostics"
        >
          <Text style={styles.hint}>
            Taking longer than expected · {formatDuration(elapsedSeconds * 1000)} elapsed.
          </Text>
          <Text style={styles.hint}>
            Interface assets: running. The page may have loaded from cache.
          </Text>
          <Text style={styles.hint}>
            Use the connection check when available. A successful health check does not prove
            session readiness. Check your connection and VPN, and the host address in Settings.
          </Text>
          <InstallationConnectionCheck />
          {isWeb ? (
            <Button variant="outline" onPress={reloadStartup}>
              Reload
            </Button>
          ) : null}
        </ScrollView>
      ) : null}
    </View>
  );
  // A skeleton caller gives this component the whole surface, so the escalation centres itself.
  return skeleton ? <View style={styles.escalation}>{status}</View> : status;
}

const styles = StyleSheet.create((theme) => ({
  skeleton: { flex: 1, alignSelf: "stretch", minHeight: 0 },
  escalation: {
    flex: 1,
    alignSelf: "stretch",
    minHeight: 0,
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[6],
  },
  content: {
    alignItems: "center",
    gap: theme.spacing[3],
    maxWidth: 640,
    width: "100%",
    flexShrink: 1,
  },
  label: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.base },
  help: { alignSelf: "stretch", maxHeight: 480, flexShrink: 1 },
  details: { gap: theme.spacing[2], padding: theme.spacing[3] },
  hint: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm, textAlign: "center" },
}));
