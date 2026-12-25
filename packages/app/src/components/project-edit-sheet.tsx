import { ActionFooter } from "@/components/ui/action-footer";
import { Buffer } from "buffer";
import { Check } from "lucide-react-native";
import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ProjectIconSource } from "@getpaseo/protocol/messages";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { ProjectIconView, projectIconRadius } from "@/components/project-icon-view";
import { Button } from "@/components/ui/button";
import type { ControlSize } from "@/components/ui/control-geometry";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useToast } from "@/contexts/toast-context";
import { useReportActionError } from "@/hooks/use-action-error";
import { useFilePicker } from "@/hooks/use-file-picker";
import {
  openProjectEditForm,
  type ProjectEditFormError,
  type ProjectEditFormSnapshot,
  type ProjectEditSubmission,
  type ProjectIconIntent,
} from "@/projects/edit-form";
import { importProjectIconFromUrl } from "@/projects/import-project-icon";
import {
  PROJECT_COLOR_NAMES,
  PROJECT_COLOR_RING,
  resolveProjectBadgeAppearance,
  useThemeColorScheme,
  type ProjectBadgePaintName,
} from "@/styles/project-colors";
import { isConnectionError, toErrorMessage } from "@/utils/error-messages";
import { useVortonTouch } from "@/vorton-touch";

export interface ProjectEditSheetProps {
  visible: boolean;
  onClose: () => void;
  serverId: string;
  projectId: string;
  projectViewKey: string;
  client: DaemonClient;
  /** False on hosts that predate custom project icons — the icon field is hidden. */
  supportsCustomIcon: boolean;
  /** False on hosts that predate persisted project colours — the colour picker is hidden. */
  supportsProjectColors?: boolean;
  /** Locks the name field and shows why, for a project whose name the daemon owns. */
  nameLockedReason?: string | null;
  snapshot: ProjectEditFormSnapshot;
}

const SWATCH_SIZE_DESKTOP = 28;
const SWATCH_SIZE_TOUCH = 34;

/** The colours keep their own names; "no colour" is a sentence of the app and is translated. */
function projectColorLabel(t: TFunction, name: ProjectBadgePaintName): string {
  return name === "neutral" ? t("settings.project.edit.colorNone") : PROJECT_COLOR_RING[name].label;
}

function ProjectColorSwatchButton({
  colorName,
  selected,
  disabled,
  touch,
  colorScheme,
  onSelect,
}: {
  colorName: ProjectBadgePaintName;
  selected: boolean;
  disabled: boolean;
  touch: boolean;
  colorScheme: "light" | "dark";
  onSelect: (color: ProjectBadgePaintName) => void;
}) {
  const appearance = resolveProjectBadgeAppearance(colorName, colorScheme);
  const swatchSize = touch ? SWATCH_SIZE_TOUCH : SWATCH_SIZE_DESKTOP;
  const { t } = useTranslation();
  const label = projectColorLabel(t, colorName);
  const handlePress = useCallback(() => onSelect(colorName), [colorName, onSelect]);

  const fillStyle = useMemo(
    () => ({
      width: swatchSize,
      height: swatchSize,
      borderRadius: projectIconRadius(swatchSize),
      backgroundColor: appearance.fill,
      ...(appearance.borderColor ? { borderWidth: 1, borderColor: appearance.borderColor } : null),
    }),
    [appearance.borderColor, appearance.fill, swatchSize],
  );
  const accessibilityState = useMemo(() => ({ selected, disabled }), [disabled, selected]);

  return (
    <PressHighlight
      onPress={handlePress}
      disabled={disabled}
      accessibilityRole="radio"
      accessibilityLabel={label}
      accessibilityState={accessibilityState}
      style={[
        styles.swatchButton,
        touch ? styles.swatchButtonTouch : styles.swatchButtonDesktop,
        selected && styles.swatchButtonSelected,
      ]}
      testID={`project-edit-color-${colorName}`}
    >
      <View style={[styles.swatchFill, fillStyle]}>
        {selected ? (
          <Check size={touch ? 16 : 14} color={appearance.letter} strokeWidth={2.5} />
        ) : null}
      </View>
    </PressHighlight>
  );
}

function ProjectColorPickerField({
  selectedColor,
  isAutomaticColor,
  disabled,
  error,
  onSelectColor,
  onUseAutomatic,
}: {
  selectedColor: ProjectBadgePaintName | null;
  isAutomaticColor: boolean;
  disabled: boolean;
  error: string | null;
  onSelectColor: (color: ProjectBadgePaintName) => void;
  onUseAutomatic: () => void;
}) {
  const { t } = useTranslation();
  const touch = useVortonTouch();
  const colorScheme = useThemeColorScheme();
  const activeLabel = selectedColor
    ? projectColorLabel(t, selectedColor)
    : t("settings.project.edit.colorAutomatic");

  return (
    <Field label={t("settings.project.edit.color")} error={error}>
      <View style={styles.colorField}>
        <View style={styles.colorHeaderRow}>
          <Text style={styles.colorSelectedLabel} testID="project-edit-color-active-label">
            {activeLabel}
          </Text>
          <View style={styles.colorHeaderActions}>
            <Button
              variant={isAutomaticColor ? "secondary" : "ghost"}
              size="sm"
              onPress={onUseAutomatic}
              disabled={disabled}
              testID="project-edit-color-automatic"
            >
              {t("settings.project.edit.colorAutomatic")}
            </Button>
            <ProjectColorSwatchButton
              colorName="neutral"
              selected={selectedColor === "neutral"}
              disabled={disabled}
              touch={touch}
              colorScheme={colorScheme}
              onSelect={onSelectColor}
            />
          </View>
        </View>
        <View style={styles.swatchGrid} accessibilityRole="radiogroup">
          {PROJECT_COLOR_NAMES.map((colorName) => (
            <ProjectColorSwatchButton
              key={colorName}
              colorName={colorName}
              selected={selectedColor === colorName}
              disabled={disabled}
              touch={touch}
              colorScheme={colorScheme}
              onSelect={onSelectColor}
            />
          ))}
        </View>
      </View>
    </Field>
  );
}

/** Editing a project is its name, colour, and icon, decided together and saved once. */
export function ProjectEditSheet({
  visible,
  onClose,
  projectId,
  projectViewKey,
  client,
  supportsCustomIcon,
  supportsProjectColors = false,
  nameLockedReason = null,
  snapshot,
}: ProjectEditSheetProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const toast = useToast();
  const { pickFiles } = useFilePicker();
  const size: ControlSize = "md";
  const [form] = useState(() => openProjectEditForm(snapshot));
  const state = useSyncExternalStore(form.subscribe, form.getState, form.getState);

  const reportActionError = useReportActionError();
  const mutation = useMutation({
    mutationFn: (submission: ProjectEditSubmission) =>
      submitProjectEdit({ client, projectId, submission }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["projects"] });
      toast.show(t("settings.project.edit.savedToast"), { variant: "success" });
      onClose();
    },
    onError: (error) => {
      const cause = error instanceof ProjectEditStepError ? error.cause : error;
      if (isConnectionError(cause)) reportActionError(cause);
      else form.setError(toFormError(error));
    },
  });
  const isSaving = mutation.isPending;

  const handleClose = useCallback(() => {
    if (isSaving) return;
    onClose();
  }, [isSaving, onClose]);

  const handleSubmit = useCallback(() => {
    mutation.mutate(state.submission);
  }, [mutation, state.submission]);

  const chooseImage = useCallback(async () => {
    const file = (await pickFiles())?.[0];
    if (!file) return;
    form.setPickedImage({
      fileName: file.fileName,
      mimeType: file.mimeType,
      data: Buffer.from(await file.readBytes()).toString("base64"),
    });
  }, [form, pickFiles]);

  const handleChooseImage = useCallback(() => {
    void chooseImage();
  }, [chooseImage]);

  const header = useMemo<SheetHeader>(
    () => ({ title: t("settings.project.edit.title"), closeBusy: isSaving }),
    [isSaving, t],
  );

  const footer = useMemo(
    () => (
      <ActionFooter style={styles.footer}>
        <Button
          variant="secondary"
          style={styles.footerButton}
          onPress={handleClose}
          disabled={isSaving}
        >
          {t("common.actions.cancel")}
        </Button>
        <Button
          variant="default"
          style={styles.footerButton}
          onPress={handleSubmit}
          disabled={!state.canSubmit}
          loading={isSaving}
          testID="project-edit-save"
        >
          {t("settings.project.edit.save")}
        </Button>
      </ActionFooter>
    ),
    [handleClose, handleSubmit, isSaving, state.canSubmit, t],
  );

  return (
    <AdaptiveModalSheet
      compactFullScreen
      header={header}
      visible={visible}
      onClose={handleClose}
      footer={footer}
      desktopMaxWidth={440}
      testID="project-edit-sheet"
    >
      <Field
        label={t("settings.project.edit.name")}
        hint={nameLockedReason ?? undefined}
        error={state.error?.scope === "name" ? state.error.message : null}
      >
        <FormTextInput
          size={size}
          testID="project-edit-name"
          accessibilityLabel={t("settings.project.edit.nameLabel")}
          initialValue={state.name}
          onChangeText={form.setName}
          placeholder={snapshot.projectName}
          editable={!isSaving && nameLockedReason === null}
          autoCapitalize="none"
          autoCorrect={false}
        />
      </Field>

      {supportsProjectColors ? (
        <ProjectColorPickerField
          selectedColor={state.selectedColor}
          isAutomaticColor={state.isAutomaticColor}
          disabled={isSaving}
          error={state.error?.scope === "color" ? state.error.message : null}
          onSelectColor={form.setColor}
          onUseAutomatic={form.useAutomaticColor}
        />
      ) : null}

      {supportsCustomIcon ? (
        <Field
          label={t("settings.project.edit.icon")}
          hint={state.pickedFileName ?? undefined}
          error={state.error?.scope === "icon" ? state.error.message : null}
        >
          <View style={styles.iconField}>
            <View style={styles.iconRow}>
              <ProjectIconView
                iconDataUri={state.previewDataUri}
                initial={projectInitial(snapshot.projectName)}
                projectViewKey={projectViewKey}
                colorNameOverride={state.previewColorName}
                size={40}
                textStyle={styles.previewText}
              />
              <Button
                variant="outline"
                size={size}
                onPress={handleChooseImage}
                disabled={isSaving}
                testID="project-edit-choose-image"
              >
                {t("settings.project.edit.chooseImage")}
              </Button>
              {state.canUseAutomatic ? (
                <Button
                  variant="ghost"
                  size={size}
                  onPress={form.useAutomaticIcon}
                  disabled={isSaving}
                  testID="project-edit-use-automatic"
                >
                  {t("settings.project.edit.useAutomatic")}
                </Button>
              ) : null}
            </View>
            <FormTextInput
              size={size}
              testID="project-edit-image-url"
              accessibilityLabel={t("settings.project.edit.imageUrl")}
              initialValue=""
              resetKey={state.urlResetKey}
              onChangeText={form.setImageUrl}
              placeholder={t("settings.project.edit.imageUrl")}
              editable={!isSaving}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
            />
          </View>
        </Field>
      ) : null}
    </AdaptiveModalSheet>
  );
}

function projectInitial(projectName: string): string {
  return projectName.trim().charAt(0).toUpperCase() || "?";
}

class ProjectEditStepError extends Error {
  constructor(
    readonly scope: ProjectEditFormError["scope"],
    cause: unknown,
  ) {
    super(toErrorMessage(cause), { cause });
    this.name = "ProjectEditStepError";
  }
}

async function step<T>(scope: ProjectEditFormError["scope"], run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw new ProjectEditStepError(scope, error);
  }
}

/**
 * One submit, up to three RPCs. Icon bytes are acquired before any RPC runs
 * because that is the step most likely to fail; past that point all RPCs take
 * the same inputs on a retry, so a failure between them is safe to submit again.
 */
async function submitProjectEdit(input: {
  client: DaemonClient;
  projectId: string;
  submission: ProjectEditSubmission;
}): Promise<void> {
  const { client, projectId, submission } = input;
  const { rename, icon, color } = submission;

  const source = icon ? await step("icon", () => acquireIconSource(icon)) : null;
  if (rename) {
    await step("name", () => client.renameProject(projectId, rename.customName));
  }
  if (color) {
    await step("color", () => client.setProjectColor(projectId, color.color));
  }
  if (source) {
    await step("icon", () => client.setProjectIcon(projectId, source));
  }
}

function acquireIconSource(intent: ProjectIconIntent): Promise<ProjectIconSource> {
  if (intent.type === "url") return importProjectIconFromUrl(intent.url);
  return Promise.resolve(intent);
}

function toFormError(error: unknown): ProjectEditFormError {
  if (error instanceof ProjectEditStepError) {
    return { scope: error.scope, message: error.message };
  }
  return { scope: "name", message: toErrorMessage(error) };
}

const styles = StyleSheet.create((theme) => ({
  colorField: {
    gap: theme.spacing[2],
  },
  colorHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  colorSelectedLabel: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  colorHeaderActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  swatchGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[1],
  },
  swatchButton: {
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.md,
    borderWidth: 2,
    borderColor: "transparent",
  },
  swatchButtonDesktop: {
    width: 34,
    height: 34,
  },
  swatchButtonTouch: {
    width: 44,
    height: 44,
  },
  swatchButtonSelected: {
    borderColor: theme.colors.foreground,
  },
  swatchFill: {
    alignItems: "center",
    justifyContent: "center",
  },
  iconField: {
    gap: theme.spacing[2],
  },
  iconRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: theme.spacing[2],
  },
  previewText: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  footer: {
    flex: 1,
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
  },
  footerButton: {
    minWidth: 112,
  },
}));
