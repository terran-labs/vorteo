import type { ReactElement } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { ChevronLeft } from "lucide-react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { TaskCard, TaskCardHeader } from "@/agent-stream/task-card";
import {
  TASK_CARD_ICON_CENTER,
  TASK_CARD_TOUCH_ICON_CENTER,
  taskCardStyles,
} from "@/agent-stream/task-card-styles";
import { useIsDockedChrome } from "@/appearance/shape";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { ComposerTrackMark } from "@/composer/tracks";
import type { Theme } from "@/styles/theme";
import { useVortonTouch } from "@/vorton-touch";
import { useParentAgent } from "./use-parent-agent";

const ThemedChevronLeft = withUnistyles(ChevronLeft);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/**
 * The way back from a subagent to the agent that started it. Leads the right-hand card rail in
 * the same full-width row style as the cards beneath it, naming the parent rather than saying
 * "parent" so stacks of subagents stay unambiguous.
 */
export function ParentAgentPill({
  serverId,
  parentAgentId,
}: {
  serverId: string;
  parentAgentId: string;
}): ReactElement {
  const { t } = useTranslation();
  const docked = useIsDockedChrome();
  const touch = useVortonTouch();
  const parent = useParentAgent(serverId, parentAgentId);
  const label = parent.label ?? t("subagents.parent.backToParent");

  return (
    // `scrollBody={false}` uses `ContentTaskCard`, which skips column height/tile registration so
    // the enclosing `CardColumnAccessory` owns the single height budget and stays full-width.
    <TaskCard scrollBody={false} bodyVisible={false} testID="parent-agent-card">
      <TaskCardHeader>
        <Tooltip enabledOnDesktop enabledOnMobile={false}>
          <TooltipTrigger asChild>
            <PressHighlight
              testID="composer-parent-agent-pill"
              accessibilityRole="button"
              accessibilityLabel={t("subagents.parent.backTo", { label })}
              onPress={parent.open}
              style={[
                taskCardStyles.accordionTrigger,
                docked && !touch && taskCardStyles.dockedAccordionTrigger,
                touch && taskCardStyles.touchAccordionTrigger,
                styles.trigger,
                touch && styles.touchTrigger,
              ]}
            >
              <View style={styles.leadingIcon}>
                <ThemedChevronLeft size={16} uniProps={mutedColorMapping} />
              </View>
              <ComposerTrackMark bucket={parent.statusBucket} />
              <Text style={[taskCardStyles.heading, styles.label]} numberOfLines={1}>
                {label}
              </Text>
            </PressHighlight>
          </TooltipTrigger>
          <TooltipContent side="top" offset={8}>
            <TooltipText
              label={t("subagents.parent.backToParent")}
              description={parent.label ?? undefined}
            />
          </TooltipContent>
        </Tooltip>
      </TaskCardHeader>
    </TaskCard>
  );
}

const styles = StyleSheet.create((theme) => ({
  trigger: {
    flex: 1,
    minWidth: 0,
    overflow: "hidden",
    borderRadius: theme.borderRadius.lg,
    paddingLeft: TASK_CARD_ICON_CENTER - 10,
    paddingRight: theme.spacing[2],
  },
  touchTrigger: {
    paddingLeft: TASK_CARD_TOUCH_ICON_CENTER - 10,
  },
  leadingIcon: {
    width: 20,
    height: 20,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  label: {
    flexShrink: 1,
    minWidth: 0,
  },
}));
