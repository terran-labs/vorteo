import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { SettingsCard, SettingsRow, SettingsSection, SettingsSwitch } from "@/components/settings";
import { ActionFooter, ActionFooterLeading } from "@/components/ui/action-footer";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { StatusBadge, type StatusBadgeVariant } from "@/components/ui/status-badge";
import type { EditingTextInputHandle } from "@/components/ui/text-input";
import { useIsCompactFormFactor } from "@/constants/layout";
import {
  openGatewayForm,
  type GatewayAccount,
  type GatewayEnvironmentStatus,
  type GatewayFormIssue,
  type GatewayFormPorts,
  type GatewayFormSnapshot,
} from "./gateway-form";

interface AddGatewaySheetProps {
  visible: boolean;
  snapshot: GatewayFormSnapshot;
  ports: GatewayFormPorts;
  onClose(): void;
  selectableModels?: boolean;
  onSaved?(account: GatewayAccount): void;
}

const HEADERS = {
  add: { title: "Add model gateway" },
  update: { title: "Update model gateway" },
};

const INLINE_FIELD_ISSUES = new Set<GatewayFormIssue>([
  "invalid_name",
  "invalid_address",
  "key_required",
  "invalid_key",
  "plain_http_consent_required",
]);

const ISSUES: Record<GatewayFormIssue, string> = {
  invalid_name: "Enter a name of 1 to 100 characters",
  invalid_address: "Enter an HTTP or HTTPS address without a username, password, query or fragment",
  key_required: "Enter the API key for this address",
  invalid_key: "Enter an API key without spaces or control characters",
  plain_http_consent_required: "Allow unencrypted HTTP to test this address",
  key_rejected: "The gateway rejected the key. Enter a new key and test again.",
  unreachable: "Host could not reach the gateway. Check the address and try again.",
  bad_answer: "The gateway returned an unreadable model list",
  refused: "This address needs permission for unencrypted HTTP",
  empty_catalog: "The gateway connected and returned no models",
  owner_required: "Unlock Installation controls in General settings to continue.",
  update_required: "Update the installation to manage this connection.",
  conflict: "Shared settings changed. Reopen this form to review the current values.",
  unconfirmed: "Save could not be confirmed. Retry to check this connection.",
};

/** The owner Settings entry supplies the account and ports when its managed route is ready. */
export function AddGatewaySheet(props: AddGatewaySheetProps) {
  if (!props.visible) return null;
  const identity =
    props.snapshot.mode === "add" ? props.snapshot.creationId : props.snapshot.account.definitionId;
  return <OpenGatewaySheet key={identity} {...props} />;
}

/** A saved gateway keeps its address; the server refuses a change. */
function addressHint(adding: boolean) {
  return adding ? undefined : "To use a different address, remove this gateway and add it again.";
}

function OpenGatewaySheet({
  snapshot,
  ports,
  onClose,
  onSaved,
  selectableModels = true,
}: AddGatewaySheetProps) {
  const [form] = useState(() => openGatewayForm(snapshot, ports));
  useEffect(() => () => form.close(), [form]);
  const state = useSyncExternalStore(form.subscribe, form.getState, form.getState);
  const keyInput = useRef<EditingTextInputHandle>(null);
  const compact = useIsCompactFormFactor();
  const size = compact ? "md" : "sm";
  const editable = state.busy === null && state.issue !== "conflict";
  const adding = snapshot.mode === "add";
  const addressEditable = editable && adding;
  const issue = state.issue;
  const keyIssue = issue === "key_required" || issue === "invalid_key";

  const editAddress = useCallback(
    (value: string) => {
      if (form.setAddress(value)) keyInput.current?.replaceText("");
    },
    [form],
  );
  const test = useCallback(() => {
    void form.test();
  }, [form]);
  const save = useCallback(async () => {
    const account = await form.save();
    if (!account) return;
    keyInput.current?.replaceText("");
    onSaved?.(account);
    onClose();
  }, [form, onClose, onSaved]);
  const close = useCallback(() => {
    if (form.getState().busy === "saving") return;
    form.close();
    keyInput.current?.replaceText("");
    onClose();
  }, [form, onClose]);

  const { busy, canSave } = state;
  const header = useMemo(
    () => ({ ...HEADERS[snapshot.mode], closeBusy: busy === "saving" }),
    [busy, snapshot.mode],
  );
  const footer = useMemo(
    () => (
      <ActionFooter>
        <ActionFooterLeading>
          <Button variant="ghost" disabled={busy === "saving"} onPress={close}>
            Cancel
          </Button>
        </ActionFooterLeading>
        <Button
          variant="secondary"
          disabled={!editable}
          loading={busy === "testing"}
          onPress={test}
          testID="gateway-test"
        >
          {busy === "testing" ? "Testing..." : "Test connection"}
        </Button>
        <Button
          variant="default"
          disabled={!canSave}
          loading={busy === "saving"}
          onPress={save}
          testID="gateway-save"
        >
          {busy === "saving" ? "Saving..." : "Save"}
        </Button>
      </ActionFooter>
    ),
    [busy, canSave, close, editable, save, test],
  );

  return (
    <AdaptiveModalSheet
      compactFullScreen
      visible
      header={header}
      onClose={close}
      testID="gateway-sheet"
      footer={footer}
    >
      <View style={styles.fields}>
        <Field label="Name" error={issue === "invalid_name" ? ISSUES[issue] : undefined}>
          <FormTextInput
            size={size}
            initialValue={state.name}
            onChangeText={form.setName}
            maxLength={100}
            editable={editable}
            testID="gateway-name"
          />
        </Field>
        <Field
          label="Address"
          error={issue === "invalid_address" ? ISSUES[issue] : undefined}
          hint={addressHint(adding)}
        >
          <FormTextInput
            size={size}
            initialValue={state.address}
            onChangeText={editAddress}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            editable={addressEditable}
            testID="gateway-address"
          />
        </Field>
        {state.plainHttpRequired ? (
          <SettingsSwitch
            label="Allow unencrypted HTTP"
            hint="Anyone on the network could read the API key"
            value={state.plainHttp}
            onValueChange={form.setPlainHttp}
            disabled={!addressEditable}
            error={issue === "plain_http_consent_required" ? ISSUES[issue] : undefined}
          />
        ) : null}
        <Field
          label="API key"
          error={keyIssue ? ISSUES[issue] : undefined}
          hint={
            !adding && state.keyRequired && !keyIssue
              ? "Enter a key for this connection and test again"
              : undefined
          }
        >
          <FormTextInput
            ref={keyInput}
            size={size}
            initialValue=""
            onChangeText={form.setKey}
            onSubmitEditing={test}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry
            editable={editable}
            placeholder={!adding && !state.keyRequired ? "Keep the saved key" : undefined}
            testID="gateway-key"
          />
        </Field>
        {issue && !INLINE_FIELD_ISSUES.has(issue) ? (
          <Text accessibilityRole="alert" style={styles.error} testID="gateway-issue">
            {ISSUES[issue]}
          </Text>
        ) : null}
        {state.tested ? (
          <Text accessibilityLiveRegion="polite" style={styles.status}>
            Connection tested
          </Text>
        ) : null}
        {state.models.length ? (
          <GatewayModels
            models={state.models}
            size={size}
            enabled={editable}
            selectable={selectableModels}
            toggle={form.toggleModel}
          />
        ) : null}
        <GatewayEnvironmentStatuses environments={state.environments} />
      </View>
    </AdaptiveModalSheet>
  );
}

const MODELS_PER_PAGE = 20;

interface ModelRow {
  id: string;
  enabled: boolean;
}

function GatewayModels({
  models,
  size,
  enabled,
  selectable,
  toggle,
}: {
  models: readonly ModelRow[];
  size: "sm" | "md";
  enabled: boolean;
  selectable: boolean;
  toggle(id: string): void;
}) {
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(MODELS_PER_PAGE);
  const search = query.trim().toLowerCase();
  const matching = search
    ? models.filter((model) => model.id.toLowerCase().includes(search))
    : models;
  const changeSearch = useCallback((value: string) => {
    setQuery(value);
    setLimit(MODELS_PER_PAGE);
  }, []);
  const showMore = useCallback(() => setLimit((count) => count + MODELS_PER_PAGE), []);
  return (
    <SettingsSection title="Models">
      {models.length > MODELS_PER_PAGE ? (
        <Field label="Find a model">
          <FormTextInput
            size={size}
            initialValue=""
            onChangeText={changeSearch}
            autoCorrect={false}
            editable={enabled}
          />
        </Field>
      ) : null}
      {matching.length ? (
        <SettingsCard>
          {matching
            .slice(0, limit)
            .map((model) =>
              selectable ? (
                <GatewayModelSwitch
                  key={model.id}
                  model={model}
                  enabled={enabled}
                  toggle={toggle}
                />
              ) : (
                <SettingsRow key={model.id} label={model.id} />
              ),
            )}
        </SettingsCard>
      ) : (
        <Text style={styles.status}>No matching models</Text>
      )}
      {matching.length > limit ? (
        <Button variant="ghost" onPress={showMore}>
          Show more models
        </Button>
      ) : null}
    </SettingsSection>
  );
}

function GatewayModelSwitch({
  model,
  enabled,
  toggle,
}: {
  model: ModelRow;
  enabled: boolean;
  toggle(id: string): void;
}) {
  const toggleModel = useCallback(() => toggle(model.id), [model.id, toggle]);
  return (
    <SettingsSwitch
      label={model.id}
      value={model.enabled}
      disabled={!enabled}
      onValueChange={toggleModel}
    />
  );
}

const ENVIRONMENT_STATUS: Record<
  Exclude<GatewayEnvironmentStatus["state"], "ready">,
  { label: string; variant: StatusBadgeVariant }
> = {
  pending: { label: "Receiving key", variant: "muted" },
  delivery_failed: { label: "Key delivery failed", variant: "warning" },
  key_missing: { label: "Needs a key", variant: "warning" },
  key_rejected: { label: "Key rejected", variant: "error" },
  unreachable: { label: "Gateway unreachable", variant: "warning" },
  bad_answer: { label: "Unreadable model list", variant: "warning" },
  empty_catalog: { label: "No models", variant: "muted" },
  update_required: { label: "Needs update", variant: "warning" },
  excluded: { label: "Off here", variant: "muted" },
};

export function GatewayEnvironmentStatuses({
  environments,
}: {
  environments: readonly GatewayEnvironmentStatus[];
}) {
  if (!environments.length) return null;
  return (
    <SettingsSection title="Host status">
      <SettingsCard>
        {environments.map((environment) => (
          <SettingsRow
            key={environment.kind}
            label="Host"
            testID={`gateway-environment-${environment.kind}`}
          >
            <GatewayEnvironmentBadge environment={environment} />
          </SettingsRow>
        ))}
      </SettingsCard>
    </SettingsSection>
  );
}

function GatewayEnvironmentBadge({ environment }: { environment: GatewayEnvironmentStatus }) {
  if (environment.state !== "ready")
    return <StatusBadge {...ENVIRONMENT_STATUS[environment.state]} />;
  const { modelCount } = environment;
  if (modelCount === 0) return <StatusBadge label="No models" />;
  return (
    <StatusBadge
      label={`Ready · ${modelCount} ${modelCount === 1 ? "model" : "models"}`}
      variant="success"
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  fields: { gap: theme.spacing[4] },
  error: { color: theme.colors.statusDanger, fontSize: theme.fontSize.sm },
  status: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
