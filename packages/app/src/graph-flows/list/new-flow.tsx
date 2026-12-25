import { useCallback, useMemo, useState } from "react";
import { router } from "expo-router";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { SelectField, type SelectFieldOption } from "@/components/ui/select-field";
import { useToast } from "@/contexts/toast-api-context";
import { GRAPH_FORMAT_VERSION, type SavedGraph } from "../model/engine";
import { newFlowId, startFlow, type FlowSummary } from "../model/flow-store";
import { flowRoute } from "../routes";
import { useFlowHome, useFlowStore, useRefreshFlows } from "../use-flows";
import { notStoredWords } from "../words";

const EMPTY = "";

function emptyFlow(id: string, name: string): SavedGraph {
  return {
    format: GRAPH_FORMAT_VERSION,
    id,
    version: 1,
    name,
    changesFiles: true,
    spendingLimitTokens: null,
    items: [],
  };
}

/** Asks for a name and what to start from, then opens the new flow as a draft. */
export function NewFlowSheet({
  serverId,
  flows,
  visible,
  onClose,
}: {
  serverId: string;
  flows: readonly FlowSummary[];
  visible: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const home = useFlowHome(serverId);
  const store = useFlowStore(serverId);
  const refresh = useRefreshFlows(serverId);
  const [name, setName] = useState("");
  const [source, setSource] = useState(EMPTY);
  const [creating, setCreating] = useState(false);
  const options = useMemo<SelectFieldOption<string>[]>(
    () => [
      { id: "empty", value: EMPTY, label: t("graphFlows.newFlow.empty") },
      ...flows
        .filter((flow) => !flow.damage)
        .map((flow) => ({
          id: flow.id,
          value: flow.id,
          label: t("graphFlows.newFlow.copyOf", { name: flow.name }),
        })),
    ],
    [flows, t],
  );
  const display = useMemo(
    () => ({ label: options.find((option) => option.value === source)?.label ?? "" }),
    [options, source],
  );
  const header = useMemo(() => ({ title: t("graphFlows.newFlow.open") }), [t]);
  const create = useCallback(async () => {
    setCreating(true);
    try {
      const title = name.trim();
      const id = newFlowId(title);
      let graph = emptyFlow(id, title);
      if (source !== EMPTY) {
        const { newest, draft } = await store.open(source);
        const copied = newest ?? draft?.graph;
        if (!copied) throw new Error(t("graphFlows.missing"));
        graph = { ...copied, id, name: title, version: 1 };
      }
      await startFlow(home, graph);
      refresh();
      onClose();
      setName("");
      setSource(EMPTY);
      router.navigate(flowRoute(serverId, id));
    } catch (error) {
      toast.error(notStoredWords(error, t));
    } finally {
      setCreating(false);
    }
  }, [home, name, onClose, refresh, serverId, source, store, t, toast]);
  const submit = useCallback(() => void create(), [create]);
  const footer = useMemo(
    () => (
      <Button onPress={submit} disabled={!name.trim() || creating} testID="new-flow-create">
        {t("graphFlows.newFlow.create")}
      </Button>
    ),
    [creating, name, submit, t],
  );
  return (
    <AdaptiveModalSheet
      header={header}
      visible={visible}
      onClose={onClose}
      footer={footer}
      contentStyle={styles.content}
      testID="new-flow"
    >
      <Field label={t("graphFlows.newFlow.name")}>
        <FormTextInput
          initialValue=""
          onChangeText={setName}
          placeholder={t("graphFlows.newFlow.placeholder")}
          autoFocus
          maxLength={120}
          testID="new-flow-name"
        />
      </Field>
      <SelectField
        label={t("graphFlows.newFlow.from")}
        value={source}
        selectedDisplay={display}
        options={options}
        onChange={setSource}
        placeholder=""
        emptyText={t("common.empty.noResults")}
      />
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  content: { gap: theme.spacing[4] },
}));
