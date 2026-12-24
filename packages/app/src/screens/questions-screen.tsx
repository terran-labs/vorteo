import { router } from "expo-router";
import { useIsFocused } from "expo-router/react-navigation";
import { Minimize2, Search, X } from "lucide-react-native";
import { useCallback, useMemo, useRef, useState, type ReactElement } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { MenuHeader } from "@/components/headers/menu-header";
import { Button } from "@/components/ui/button";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { EditingTextInput, type EditingTextInputHandle } from "@/components/ui/text-input";
import {
  computeExpandedQuestionsSubtitle,
  ExpandedOpenQuestionsWorkspace,
} from "@/open-questions/expanded-modal";
import { useQuestionFocusRequest } from "@/open-questions/focus-request";
import { useGlobalOpenQuestionsFeed } from "@/open-questions/global-card";
import type { Theme } from "@/styles/theme";

const ThemedSearchIcon = withUnistyles(Search);
const ThemedClearIcon = withUnistyles(X);
const ThemedSearchInput = withUnistyles(EditingTextInput, (theme) => ({
  placeholderTextColor: theme.colors.foregroundExtraMuted,
}));
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/**
 * Full-page `/questions` screen mounted directly in the primary content canvas on Desktop
 * (beside the live Home sidebar) and full-screen on Mobile, powered by the same FIFO queue,
 * filter pills, desktop outline rail, approvals, and photo replies as the expanded modal.
 */
export function QuestionsScreen(): ReactElement {
  const isFocused = useIsFocused();
  if (!isFocused) {
    return <View style={styles.container} />;
  }
  return <QuestionsScreenContent />;
}

function QuestionsScreenContent(): ReactElement {
  const { entries, approvals, approvalsContent } = useGlobalOpenQuestionsFeed();
  const [filterText, setFilterText] = useState("");
  const searchInputRef = useRef<EditingTextInputHandle>(null);
  const resetFilterText = useCallback(() => {
    setFilterText("");
    searchInputRef.current?.reset();
  }, []);
  const goBack = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace("/");
  }, []);

  const subtitleText = useMemo(
    () =>
      computeExpandedQuestionsSubtitle({
        entries,
        leadingCount: approvals.length,
      }),
    [approvals.length, entries],
  );

  // Back to the window over the page the owner came from, opened on the first waiting question.
  const firstKey = entries[0]?.key ?? null;
  const returnToWindow = useCallback(() => {
    goBack();
    if (firstKey) useQuestionFocusRequest.setState({ requestedKey: firstKey });
  }, [firstKey, goBack]);

  const headerRight = useMemo(
    () => (
      <View style={styles.headerRight}>
        <Text style={styles.subtitleBadge} numberOfLines={1} testID="questions-screen-subtitle">
          {subtitleText}
        </Text>
        {firstKey ? (
          <Tooltip enabledOnDesktop enabledOnMobile={false}>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                leftIcon={Minimize2}
                onPress={returnToWindow}
                accessibilityLabel="Return questions to a window"
                testID="questions-screen-return-to-window"
              />
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <TooltipText label="Back to window" />
            </TooltipContent>
          </Tooltip>
        ) : null}
        <Tooltip enabledOnDesktop enabledOnMobile={false}>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              leftIcon={X}
              onPress={goBack}
              accessibilityLabel="Close questions"
              testID="questions-screen-close"
            />
          </TooltipTrigger>
          <TooltipContent side="bottom">
            <TooltipText label="Close" />
          </TooltipContent>
        </Tooltip>
      </View>
    ),
    [firstKey, goBack, returnToWindow, subtitleText],
  );

  const emptyAction = useMemo(
    () => (
      <Button variant="outline" size="md" onPress={goBack} testID="questions-screen-go-back">
        Go back
      </Button>
    ),
    [goBack],
  );

  return (
    <View style={styles.container} testID="questions-screen">
      <MenuHeader title="Questions" rightContent={headerRight} />
      {entries.length > 1 ? (
        <View style={styles.searchBarRow}>
          <View style={styles.searchInputWrap}>
            <ThemedSearchIcon size={14} uniProps={mutedIcon} />
            <ThemedSearchInput
              ref={searchInputRef}
              onChangeText={setFilterText}
              placeholder="Filter questions, descriptions, or options..."
              style={styles.searchInput}
              returnKeyType="search"
              autoCapitalize="none"
              autoCorrect={false}
              testID="questions-screen-search"
            />
            {filterText.length > 0 ? (
              <PressHighlight
                onPress={resetFilterText}
                style={styles.clearButton}
                accessibilityRole="button"
                accessibilityLabel="Clear filter"
                testID="questions-screen-search-clear"
              >
                <ThemedClearIcon size={13} uniProps={mutedIcon} />
              </PressHighlight>
            ) : null}
          </View>
        </View>
      ) : null}
      <ExpandedOpenQuestionsWorkspace
        entries={entries}
        leadingContent={approvalsContent}
        leadingCount={approvals.length}
        active
        filterText={filterText}
        onResetFilterText={resetFilterText}
        emptyAction={emptyAction}
        wide
        testID="questions-screen-workspace"
      />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    minHeight: 0,
    backgroundColor: theme.colors.surface0,
  },
  headerRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  subtitleBadge: {
    marginRight: theme.spacing[2],
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  searchBarRow: {
    paddingHorizontal: theme.spacing[6],
    paddingVertical: theme.spacing[2],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.divider,
    backgroundColor: theme.colors.surface0,
  },
  searchInputWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    minHeight: 36,
    borderRadius: theme.borderRadius.md,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
  },
  searchInput: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    paddingVertical: theme.spacing[1.5],
  },
  clearButton: {
    width: 24,
    height: 24,
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
  },
}));
