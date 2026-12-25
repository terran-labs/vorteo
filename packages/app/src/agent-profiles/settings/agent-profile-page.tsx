import { useOwnerAccess } from "@/execution-installation/owner-access";
import { OwnerLockBadge } from "@/components/settings/owner-lock";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Platform, Text, View } from "react-native";
import { settingsStyles } from "@/styles/settings";
import { ActionFooter } from "@/components/ui/action-footer";
// The app runs on expo-router's bundled React Navigation; the standalone package is a separate
// copy whose context is never provided, so importing hooks from it crashes at runtime.
import { NavigationContext } from "expo-router/react-navigation";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import { Button } from "@/components/ui/button";
import { DeleteProfileButton } from "./delete-profile-button";
import { confirmDialog } from "@/utils/confirm-dialog";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { useToast } from "@/contexts/toast-context";
import {
  useAgentProfileFormModel,
  useAgentProfileFormState,
} from "../internal/use-profile-form-model";
import type { AgentProfileValue } from "../internal/profile-form-model";
import { readExecutionInstallation } from "@/execution-installation/policy";
import { AgentProfileForm, type ProfileSharedScope } from "./agent-profile-form";
import { profileDraftKey, showProfileSaveBar } from "./agent-profile-page-model";

export interface AgentProfilePageProps {
  serverId: string;
  profile: AgentProfile;
  onBack: () => void;
  onSave: (value: AgentProfileValue) => Promise<void>;
  onDelete?: () => Promise<void>;
  sharedScope?: ProfileSharedScope;
  workerTeamStorageAvailable?: boolean;
  mode?: "create" | "edit";
  modelDetails?: (disabled: boolean) => ReactNode;
  additionalDirty?: boolean;
}
/** The same accessible confirmation as deletion, on web and native alike. */
function confirmDiscard(leave: () => void) {
  const ask = async () => {
    const confirmed = await confirmDialog({
      title: "Discard changes?",
      message: "Your unsaved profile changes will be lost.",
      confirmLabel: "Discard",
      cancelLabel: "Keep editing",
      destructive: true,
    });
    if (confirmed) leave();
  };
  void ask();
}
/** Key this component by profile id so each editing session owns one draft. */
export function AgentProfilePage({
  serverId,
  profile,
  onBack,
  onSave,
  onDelete,
  modelDetails,
  additionalDirty = false,
  sharedScope,
  workerTeamStorageAvailable,
  mode = "edit",
}: AgentProfilePageProps) {
  const ownerAccess = useOwnerAccess();
  const ownerLocked = ownerAccess.status === "checking" || ownerAccess.status === "locked";
  const rawModel = useAgentProfileFormModel({
    mode,
    profile,
    sharedCatalog: Boolean(sharedScope && readExecutionInstallation()),
    inheritThinking: sharedScope?.kind === "workflow",
  });
  const touched = useRef(false);
  const model = useMemo(
    () =>
      new Proxy(rawModel, {
        get(target, key: keyof typeof rawModel) {
          const member = target[key];
          if (
            typeof member === "function" &&
            String(key).startsWith("set") &&
            key !== "setSubmitting" &&
            key !== "setSubmitError"
          ) {
            return (...args: unknown[]) => {
              touched.current = true;
              return (member as (...values: unknown[]) => unknown)(...args);
            };
          }
          return member;
        },
      }),
    [rawModel],
  );
  const state = useAgentProfileFormState(model);
  const [baseline, setBaseline] = useState(() => profileDraftKey(state));
  const draftKey = profileDraftKey(state);
  useEffect(() => {
    if (!touched.current) setBaseline(draftKey);
  }, [draftKey]);
  const dirty = additionalDirty || (touched.current && showProfileSaveBar(baseline, state));
  const allowLeave = useRef(false);
  // Null when the editor opens as a centered window outside a navigator (from the composer).
  const navigation = useContext(NavigationContext);
  const toast = useToast();
  const [actionError, setActionError] = useState<string | null>(null);
  useEffect(() => {
    if (!navigation) return;
    return navigation.addListener("beforeRemove", (event) => {
      if (!dirty || allowLeave.current) return;
      event.preventDefault();
      confirmDiscard(() => {
        allowLeave.current = true;
        navigation.dispatch(event.data.action);
      });
    });
  }, [navigation, dirty]);
  useEffect(() => {
    if (Platform.OS !== "web" || !dirty) return;
    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);
  const close = useCallback(() => {
    if (state.isSubmitting) return;
    if (dirty)
      confirmDiscard(() => {
        allowLeave.current = true;
        onBack();
      });
    else onBack();
  }, [state.isSubmitting, dirty, onBack]);
  const save = useCallback(async () => {
    if (!state.submitValue) return;
    const value = state.submitValue;
    setActionError(null);
    model.setSubmitting(true);
    try {
      await onSave(value);
      setBaseline(profileDraftKey(model.getState()));
      toast.show("Profile saved");
      allowLeave.current = true;
      onBack();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not save profile");
    } finally {
      model.setSubmitting(false);
    }
  }, [state.submitValue, model, onSave, onBack, toast]);
  const remove = useCallback(async () => {
    if (!onDelete) return;
    setActionError(null);
    model.setSubmitting(true);
    try {
      await onDelete();
      allowLeave.current = true;
      onBack();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not delete profile");
    } finally {
      model.setSubmitting(false);
    }
  }, [onDelete, onBack, model]);
  const header = useMemo(
    () => ({ title: profile.name || "New profile", closeBusy: state.isSubmitting }),
    [profile.name, state.isSubmitting],
  );
  const actions = useMemo(
    () => (
      <ActionFooter>
        <Button
          variant="outline"
          testID="agent-profile-cancel-button"
          onPress={close}
          disabled={state.isSubmitting}
        >
          Cancel
        </Button>
        <Button
          variant="default"
          testID="agent-profile-save-button"
          onPress={save}
          disabled={ownerLocked || state.isSubmitting || !dirty || !state.canSubmit}
        >
          Save
        </Button>
      </ActionFooter>
    ),
    [close, save, dirty, state.isSubmitting, state.canSubmit, ownerLocked],
  );
  const deleteControl =
    onDelete && sharedScope?.kind !== "defaults" ? (
      <DeleteProfileButton name={profile.name} onDelete={remove} disabled={state.isSubmitting} />
    ) : null;
  // Save and delete failures stay on the page beside the actions, not in a toast that vanishes.
  // The region is mounted while empty so its first message is announced.
  const errorLine = (
    <Text
      accessibilityLiveRegion="assertive"
      style={settingsStyles.rowError}
      testID="agent-profile-action-error"
    >
      {actionError ?? ""}
    </Text>
  );
  const form = (
    <>
      {ownerLocked ? <OwnerLockBadge /> : null}
      <AgentProfileForm
        serverId={serverId}
        profileId={profile.id}
        model={model}
        state={state}
        sharedScope={sharedScope}
        workerTeamStorageAvailable={workerTeamStorageAvailable && ownerAccess.status === "unlocked"}
        ownerLocked={ownerLocked}
        modelDetails={modelDetails}
      />
    </>
  );
  return (
    <AdaptiveModalSheet
      compactFullScreen
      visible
      testID="agent-profile-edit-modal"
      header={header}
      onClose={close}
      desktopMaxWidth={720}
      footer={
        <>
          {errorLine}
          {actions}
        </>
      }
    >
      <View testID="agent-profile-page">
        {form}
        {deleteControl}
      </View>
    </AdaptiveModalSheet>
  );
}

export const AgentProfileCenteredModal = AgentProfilePage;
