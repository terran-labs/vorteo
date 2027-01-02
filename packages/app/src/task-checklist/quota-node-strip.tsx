import { useMemo } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { NodeSummary } from "@getpaseo/protocol/nodes";
import { ScrollView } from "@/components/ui/scroll-view";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useAppVisible } from "@/hooks/use-app-visible";
import { useProviderUsage } from "@/provider-usage/use-provider-usage";
import { quotaAccounts, type QuotaAccount } from "@/provider-usage/global-quota";
import { useExecutionNodes } from "@/agent-profiles/settings/use-execution-nodes";

interface QuotaNodeStripProps {
  serverId: string;
}

function summarizeAccountWindows(account: QuotaAccount): string {
  const active = account.windows.filter((window) => !window.separate && window.remaining !== null);
  if (active.length === 0) {
    if (account.remaining !== null) return `${Math.round(account.remaining)}%`;
    return account.failing ? "Err" : "—";
  }
  const shortWin = active.find((w) => /5-?hour|session/i.test(w.label) || w.id === "five_hour");
  const weekWin = active.find((w) => /week|7-?day/i.test(w.label) || w.id.startsWith("seven_day"));
  if (shortWin && weekWin && shortWin.id !== weekWin.id) {
    return `5h ${Math.round(shortWin.remaining!)}% · 7d ${Math.round(weekWin.remaining!)}%`;
  }
  return `${Math.round(account.remaining ?? active[0].remaining!)}%`;
}

function nodeTone(node: NodeSummary): "normal" | "warning" | "danger" {
  if (node.status === "offline" || node.status === "error" || node.status === "revoked") {
    return "danger";
  }
  if (node.telemetry?.pressure === "critical") return "danger";
  if (node.draining || node.telemetry?.pressure === "degraded") return "warning";
  return "normal";
}

function nodeSummaryLabel(node: NodeSummary): string {
  if (node.status !== "online") return `${node.label} ${node.status}`;
  const jobs = node.telemetry?.activeJobs ?? 0;
  const queued = node.telemetry?.queuedJobs ?? 0;
  const jobText = queued > 0 ? `${jobs}j·${queued}q` : `${jobs}j`;
  if (node.draining) return `${node.label} ${jobText} · drain`;
  return `${node.label} ${jobText}`;
}

function nodeTooltipDescription(node: NodeSummary): string {
  const parts = [`Status: ${node.status}`];
  if (node.telemetry) {
    parts.push(
      `Load: ${node.telemetry.load1.toFixed(1)} / ${node.telemetry.cpuCores}c · Pressure: ${node.telemetry.pressure}`,
    );
    parts.push(`Jobs: ${node.telemetry.activeJobs} active, ${node.telemetry.queuedJobs} queued`);
  }
  if (node.draining) parts.push("Draining (not taking new jobs)");
  return parts.join("\n");
}

/**
 * Compact header strip displaying live connected provider account quotas alongside attached
 * Execution Node load and pressure. Pulls directly from existing quota & node hooks.
 */
export function QuotaNodeStrip({ serverId }: QuotaNodeStripProps) {
  const panelActive = useRetainedPanelActive();
  const appVisible = useAppVisible();
  const active = panelActive && appVisible;
  const { view } = useProviderUsage(serverId, { enabled: active, pollUsage: active });
  const nodes = useExecutionNodes(serverId);
  const now = useMemo(() => (view.kind === "ready" ? Date.now() : 0), [view]);
  const accounts = useMemo(() => quotaAccounts(view, now), [view, now]);

  if (accounts.length === 0 && nodes.length === 0) return null;

  return (
    <View style={styles.strip} testID="checklist-quota-node-strip">
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.row}
      >
        {accounts.map((account) => {
          const summary = summarizeAccountWindows(account);
          const isDanger =
            account.failing || (account.remaining !== null && account.remaining < 10);
          const isWarning = !isDanger && account.attention;
          return (
            <Tooltip key={account.providerId} enabledOnDesktop enabledOnMobile>
              <TooltipTrigger
                accessibilityRole="text"
                accessibilityLabel={`${account.name} ${summary}`}
              >
                <View
                  style={[
                    styles.chip,
                    isWarning && styles.chipWarning,
                    isDanger && styles.chipDanger,
                  ]}
                  testID={`checklist-quota-chip-${account.providerId}`}
                >
                  <View
                    style={[
                      styles.dot,
                      styles.dotOk,
                      isWarning && styles.dotWarning,
                      isDanger && styles.dotDanger,
                    ]}
                  />
                  <Text style={styles.chipName} numberOfLines={1}>
                    {account.name}
                  </Text>
                  <Text
                    style={[
                      styles.chipValue,
                      isWarning && styles.textWarning,
                      isDanger && styles.textDanger,
                    ]}
                    numberOfLines={1}
                  >
                    {summary}
                  </Text>
                </View>
              </TooltipTrigger>
              <TooltipContent maxWidth={280}>
                <TooltipText
                  label={account.name}
                  description={[
                    account.plan ? `Plan: ${account.plan}` : null,
                    `Remaining: ${summary}`,
                    account.running > 0 ? `Running threads: ${account.running}` : null,
                    account.status,
                  ]
                    .filter(Boolean)
                    .join("\n")}
                />
              </TooltipContent>
            </Tooltip>
          );
        })}

        {accounts.length > 0 && nodes.length > 0 ? <View style={styles.separator} /> : null}

        {nodes.map((node) => {
          const tone = nodeTone(node);
          const label = nodeSummaryLabel(node);
          return (
            <Tooltip key={node.nodeId} enabledOnDesktop enabledOnMobile>
              <TooltipTrigger accessibilityRole="text" accessibilityLabel={label}>
                <View
                  style={[
                    styles.chip,
                    tone === "warning" && styles.chipWarning,
                    tone === "danger" && styles.chipDanger,
                  ]}
                  testID={`checklist-node-chip-${node.nodeId}`}
                >
                  <View
                    style={[
                      styles.dot,
                      tone === "normal" && styles.dotNode,
                      tone === "warning" && styles.dotWarning,
                      tone === "danger" && styles.dotDanger,
                    ]}
                  />
                  <Text
                    style={[
                      styles.chipValue,
                      tone === "warning" && styles.textWarning,
                      tone === "danger" && styles.textDanger,
                    ]}
                    numberOfLines={1}
                  >
                    {label}
                  </Text>
                </View>
              </TooltipTrigger>
              <TooltipContent maxWidth={280}>
                <TooltipText
                  label={`Node · ${node.label}`}
                  description={nodeTooltipDescription(node)}
                />
              </TooltipContent>
            </Tooltip>
          );
        })}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  strip: {
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1.5],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.divider,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  separator: {
    width: 1,
    height: 14,
    backgroundColor: theme.colors.divider,
    marginHorizontal: theme.spacing[0.5],
  },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: 3,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface2,
  },
  chipWarning: {
    backgroundColor: theme.colors.statusWarningTint,
  },
  chipDanger: {
    backgroundColor: theme.colors.statusDangerTint,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  dotOk: {
    backgroundColor: theme.colors.statusDotSuccess,
  },
  dotNode: {
    backgroundColor: theme.colors.statusDotRunning,
  },
  dotWarning: {
    backgroundColor: theme.colors.statusDotWarning,
  },
  dotDanger: {
    backgroundColor: theme.colors.statusDotDanger,
  },
  chipName: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
    maxWidth: 88,
  },
  chipValue: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    fontVariant: ["tabular-nums"],
  },
  textWarning: {
    color: theme.colors.statusWarning,
  },
  textDanger: {
    color: theme.colors.statusDanger,
  },
}));
