import { useCallback, useMemo, useReducer, useRef, useState } from "react";
import { Text, type GestureResponderEvent } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useQueryClient } from "@tanstack/react-query";

import { useFetchQuery } from "@/data/query";
import type { ProviderResetView } from "@getpaseo/protocol/provider-reset";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { CompactAccountButton } from "./compact-account-button";
import { VORTON_INLINE_PILL, VORTON_LAST_LINE_PILL } from "@/vorton-touch";
import { providerUsageQueryKey } from "./use-provider-usage";
import {
  currentResetPreparation,
  resetExpiryCountdown,
  resetPresentation,
  selectableResetCredits,
  soonestExpiringReset,
  type ExpiringReset,
} from "./reset-state";
import { providerResetQueryOptions } from "./reset-query";
import { initialResetFlow, resetFlowReducer } from "./reset-flow";
import { ResetDialogContent, ResetDialogActions } from "./reset-dialog";
import { prepareResetForView, resetResultNotice } from "./reset-result";

function useResetControl({
  serverId,
  providerId,
  name,
  preloaded = false,
}: {
  serverId: string | null;
  providerId: string;
  name: string;
  preloaded?: boolean;
}) {
  const hostId = serverId ?? "";
  const client = useHostRuntimeClient(hostId);
  const connected = useHostRuntimeIsConnected(hostId);

  const hostSupported = useSessionStore(
    (state) => state.sessions[hostId]?.serverInfo?.features?.providerResetManagement === true,
  );
  const selectionSupported = useSessionStore(
    (state) => state.sessions[hostId]?.serverInfo?.features?.providerResetCreditSelection === true,
  );
  const cache = useQueryClient();
  const supported = hostSupported;
  const clientGeneration = useSessionStore((state) => state.sessions[hostId]?.clientGeneration);
  const queryOptions = useMemo(
    () =>
      providerResetQueryOptions({
        serverId,
        providerId,
        clientGeneration,
        client,
        enabled: Boolean(client && connected && supported && !preloaded),
      }),
    [serverId, providerId, clientGeneration, client, connected, supported, preloaded],
  );
  const key = queryOptions.queryKey;
  const [open, setOpen] = useState(false);
  const [flow, dispatch] = useReducer(resetFlowReducer, initialResetFlow);
  const { busy } = flow;
  const busyRef = useRef(false);
  const query = useFetchQuery(queryOptions);
  const prepared = currentResetPreparation(flow.preparation, query.data);
  const view = prepared ?? query.data;
  const snapshot = view?.snapshot;
  const available = snapshot?.status === "available" ? snapshot : null;
  const credits = selectableResetCredits(query.data);
  const selection = flow.selection?.accountId === available?.accountId ? flow.selection : null;
  const selectedCreditId = selection?.creditId ?? credits[0]?.id;
  const selectedExists =
    selectedCreditId === undefined || credits.some((credit) => credit.id === selectedCreditId);
  // A changed account must never retain a confirmation for the previous identity.
  const displayedFlow = flow.preparation && !prepared ? initialResetFlow : flow;
  let title = `Reset credits: ${name}`;
  if (displayedFlow.stage === "review") title = busy ? "Applying reset…" : "Use this reset?";
  if (displayedFlow.stage === "result") title = "Reset result";
  const header = useMemo(() => ({ title }), [title]);
  const close = useCallback(() => {
    if (!busyRef.current) {
      setOpen(false);
      dispatch({ type: "clear" });
    }
  }, []);
  const refresh = useCallback(() => {
    if (busyRef.current) return;
    dispatch({ type: "clear" });
    void query.refetch();
  }, [query]);
  const back = useCallback(() => {
    if (!busyRef.current) dispatch({ type: "back" });
  }, []);
  const select = useCallback(
    (creditId: string) => {
      if (!busyRef.current && available)
        dispatch({ type: "select", accountId: available.accountId, creditId });
    },
    [available],
  );
  const act = useCallback(async () => {
    const viewed = query.data;
    if (busyRef.current || !client || !available || !connected || !viewed || !selectionSupported)
      return;
    if (!prepared && !selectedExists) return;
    busyRef.current = true;
    dispatch({ type: "start" });
    try {
      if (!prepared?.operation) {
        const result = await prepareResetForView(
          viewed,
          () => cache.getQueryData<ProviderResetView>(key),
          () => client.prepareProviderReset(providerId, available.accountId, selectedCreditId),
        );
        if (!result) {
          dispatch({
            type: "failure",
            uncertain: false,
            notice:
              "Account details changed during review. Refresh and review the current account before confirming.",
          });
          return;
        }
        dispatch({ type: "prepared", view: result });
        cache.setQueryData(key, result);
      } else {
        const result = await client.confirmProviderReset(
          providerId,
          available.accountId,
          prepared.operation.operationId,
        );
        dispatch({ type: "result", result, notice: resetResultNotice(result) });
        if (result.view && cache.getQueryData(key) === viewed) cache.setQueryData(key, result.view);
        // The result is known. These only bring the numbers around it up to date.
        void cache.invalidateQueries({ queryKey: ["providerReset", serverId] });
        void cache.invalidateQueries({ queryKey: providerUsageQueryKey(serverId) });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "The request failed.";
      const uncertain = Boolean(prepared?.operation);
      const recovery = uncertain
        ? " Retry this same reset to verify its result, or go back to review account details."
        : " Refresh account details and review again.";
      dispatch({ type: "failure", notice: message + recovery, uncertain });
    } finally {
      busyRef.current = false;
      dispatch({ type: "settled" });
    }
  }, [
    available,
    cache,
    client,
    connected,
    key,
    prepared,
    providerId,
    serverId,
    query.data,
    selectionSupported,
    selectedCreditId,
    selectedExists,
  ]);
  const press = useCallback(() => {
    void act();
  }, [act]);
  const show = useCallback((event: GestureResponderEvent) => {
    event.stopPropagation();
    setOpen(true);
  }, []);
  return {
    query,
    view,
    available,
    header,
    close,
    refresh,
    press,
    show,
    supported,
    open,
    connected,
    busy,
    prepared,
    flow: displayedFlow,
    selectedCreditId,
    selectedExists,
    selectionSupported,
    back,
    select,
  };
}

/** Inline, only the countdown's largest unit fits beside other text; it is still spoken in full. */
function badgeLabel(
  badge: string,
  expiring: ExpiringReset | null,
  now: number,
  inline: boolean | undefined,
): { visible: string; spoken: string } {
  if (!expiring) return { visible: badge, spoken: badge };
  const say = (compact: boolean) =>
    `${badge} · expiring in ${resetExpiryCountdown(expiring, now, { compact })}`;
  return { visible: say(inline === true), spoken: say(false) };
}

export function ProviderResetControl(props: {
  compact?: boolean;
  /**
   * One text line tall and without an outline, to stand in a row's own line of small text. The
   * line may let presses through to the row; the badge still takes its own.
   */
  inline?: boolean;
  preloaded?: boolean;
  serverId: string | null;
  providerId: string;
  name: string;
  /** The surrounding view's clock, so the expiry countdown moves with its other countdowns. */
  now?: number;
}) {
  const {
    query,
    view,
    header,
    close,
    refresh,
    press,
    show,
    supported,
    open,
    connected,
    prepared,
    flow,
    selectedCreditId,
    selectedExists,
    selectionSupported,
    back,
    select,
  } = useResetControl(props);
  const { name, providerId } = props;
  const { visible, showBadge, badge, enabled } = resetPresentation({
    supported,
    connected,
    open,
    current: query.data,
    displayed: view,
    readFailed: query.isError,
    positiveOnly: props.compact,
  });
  const modalFooter1 = useMemo(
    () => (
      <ResetDialogActions
        name={name}
        view={view}
        flow={flow}
        selectedCreditId={selectedCreditId}
        selectionSupported={selectionSupported}
        enabled={enabled && selectionSupported && (Boolean(prepared) || selectedExists)}
        connected={connected}
        readFailed={query.isError}
        onSelect={select}
        onBack={back}
        onClose={close}
        onRefresh={refresh}
        onAct={press}
      />
    ),
    [
      name,
      view,
      flow,
      selectedCreditId,
      selectionSupported,
      enabled,
      prepared,
      selectedExists,
      connected,
      query,
      select,
      back,
      close,
      refresh,
      press,
    ],
  );
  if (!visible) return null;
  const now = props.now ?? Date.now();
  // A credit about to expire turns the badge red and says how long is left: the count stays the
  // account's total, the time is its soonest expiry.
  const expiring = soonestExpiringReset(query.data, now);
  const label = badgeLabel(badge, expiring, now, props.inline);
  const BadgeButton = props.compact ? CompactAccountButton : Button;
  const short = props.compact || props.inline;
  const hitArea = badgeHitArea(props);
  // The compact badge sits inside a one-line row of an account tile, so it keeps one text line's
  // height on every layout. Touch layouts extend its hit area instead of its visual height.
  return (
    <>
      {showBadge ? (
        <BadgeButton
          dense={props.compact}
          variant="ghost"
          size="sm"
          style={[
            short && styles.shortBadge,
            props.inline && styles.inlineBadge,
            expiring && props.compact && styles.expiringBadge,
          ]}
          {...hitArea}
          onPress={show}
          accessibilityLabel={`${name}: ${label.spoken}`}
          textStyle={[
            styles.text,
            props.compact && styles.compactText,
            props.inline && styles.inlineText,
          ]}
          testID={`provider-reset-${providerId}`}
        >
          <Text numberOfLines={1} style={expiring ? styles.expiringText : styles.textColor}>
            {label.visible}
          </Text>
        </BadgeButton>
      ) : null}
      {open ? (
        <AdaptiveModalSheet
          visible
          header={header}
          onClose={close}
          desktopMaxWidth={560}
          testID="provider-reset-dialog"
          footer={modalFooter1}
        >
          <ResetDialogContent
            name={name}
            view={view}
            flow={flow}
            selectedCreditId={selectedCreditId}
            selectionSupported={selectionSupported}
            enabled={enabled && selectionSupported && (Boolean(prepared) || selectedExists)}
            connected={connected}
            readFailed={query.isError}
            onSelect={select}
            onBack={back}
            onClose={close}
            onRefresh={refresh}
            onAct={press}
          />
        </AdaptiveModalSheet>
      ) : null}
    </>
  );
}

/** Grows the 20px pill's native hit area to 44px; the web rule does the same through CSS. */
const INLINE_PILL_HIT_SLOP = { top: 12, bottom: 12, left: 4, right: 4 };
const LAST_LINE_PILL_HIT_SLOP = { top: 0, bottom: 8, left: 4, right: 4 };

/** Touch layouts extend a short badge's press area instead of its visual height. */
function badgeHitArea({ compact, inline }: { compact?: boolean; inline?: boolean }) {
  if (inline) return { dataSet: VORTON_LAST_LINE_PILL, hitSlop: LAST_LINE_PILL_HIT_SLOP };
  if (compact) return { dataSet: VORTON_INLINE_PILL, hitSlop: INLINE_PILL_HIT_SLOP };
  return {};
}

const styles = StyleSheet.create((theme) => ({
  compactText: { fontSize: theme.fontSize.sm - 2, lineHeight: 16 },
  inlineText: { fontSize: theme.fontSize.sm },
  inlineBadge: { pointerEvents: "auto" },
  shortBadge: { height: 20, minHeight: 20, paddingHorizontal: theme.spacing[1.5] },
  textColor: { color: theme.colors.foregroundMuted },
  expiringText: { color: theme.colors.destructive },
  expiringBadge: { borderWidth: 1, borderColor: theme.colors.destructive },
  text: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.base },
}));
