import AsyncStorage from "@/storage/app-storage";
import {
  useCallback,
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { SidebarCallout, type SidebarCalloutProps } from "@/components/sidebar-callout";
import { useStableEvent } from "@/hooks/use-stable-event";
import {
  clearSidebarCallouts,
  createSidebarCalloutState,
  DismissedCalloutKeysSchema,
  dismissSidebarCallout,
  loadDismissedCalloutKeys,
  selectVisibleSidebarCallouts,
  serializeDismissedCalloutKeys,
  showSidebarCallout,
  type SidebarCalloutEntry,
  type SidebarCalloutOptions,
  type SidebarCalloutState,
  unregisterSidebarCallout,
} from "./sidebar-callout-state";
import { i18n } from "@/i18n/i18next";
import { usePublishPromptRow, type PromptRow } from "@/open-questions/prompt-rows";
import { readValidatedJson } from "@/storage/validated-storage";

export type { SidebarCalloutOptions } from "./sidebar-callout-state";

export interface SidebarCalloutsApi {
  show: (callout: SidebarCalloutOptions) => () => void;
  dismiss: (id: string) => void;
  clear: () => void;
}

const DISMISSED_CALLOUTS_STORAGE_KEY = "@paseo:sidebar-callout-dismissals";

const SidebarCalloutApiContext = createContext<SidebarCalloutsApi | null>(null);
const SidebarCalloutStateContext = createContext<readonly SidebarCalloutEntry[]>([]);

function persistDismissedCalloutKeys(keys: ReadonlySet<string>): void {
  void AsyncStorage.setItem(
    DISMISSED_CALLOUTS_STORAGE_KEY,
    serializeDismissedCalloutKeys(keys),
  ).catch((error) => {
    console.error("[SidebarCallouts] Failed to persist dismissed callouts", error);
  });
}

export function SidebarCalloutProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<SidebarCalloutState>(createSidebarCalloutState);
  const stateRef = useRef<SidebarCalloutState>(state);

  function commitState(next: SidebarCalloutState): void {
    stateRef.current = next;
    setState(next);
  }

  useEffect(() => {
    let mounted = true;

    async function loadDismissedKeys(): Promise<void> {
      let dismissedKeys: ReadonlySet<string>;
      try {
        const value = await readValidatedJson(
          AsyncStorage,
          DISMISSED_CALLOUTS_STORAGE_KEY,
          DismissedCalloutKeysSchema,
        );
        dismissedKeys = new Set(value ?? []);
      } catch (error) {
        console.error("[SidebarCallouts] Failed to load dismissed callouts", error);
        dismissedKeys = stateRef.current.dismissedKeys;
      }

      if (mounted) {
        commitState(loadDismissedCalloutKeys(stateRef.current, dismissedKeys));
      }
    }

    void loadDismissedKeys();

    return () => {
      mounted = false;
    };
  }, []);

  const show = useStableEvent((callout: SidebarCalloutOptions) => {
    const result = showSidebarCallout(stateRef.current, callout);
    commitState(result.state);

    return () => {
      commitState(
        unregisterSidebarCallout(stateRef.current, { id: callout.id, token: result.token }),
      );
    };
  });

  const dismiss = useStableEvent((id: string) => {
    const result = dismissSidebarCallout(stateRef.current, id);
    commitState(result.state);

    if (result.dismissalKey) {
      persistDismissedCalloutKeys(result.state.dismissedKeys);
    }

    result.dismissedCallout?.onDismiss?.();
  });

  const clear = useStableEvent(() => {
    commitState(clearSidebarCallouts(stateRef.current));
  });

  const api = useMemo<SidebarCalloutsApi>(() => ({ show, dismiss, clear }), [clear, dismiss, show]);
  const visibleCallouts = useMemo(() => selectVisibleSidebarCallouts(state), [state]);

  return (
    <SidebarCalloutApiContext.Provider value={api}>
      <SidebarCalloutStateContext.Provider value={visibleCallouts}>
        {children}
      </SidebarCalloutStateContext.Provider>
    </SidebarCalloutApiContext.Provider>
  );
}

export function useSidebarCallouts(): SidebarCalloutsApi {
  const api = useContext(SidebarCalloutApiContext);
  if (!api) {
    throw new Error("useSidebarCallouts must be used within SidebarCalloutProvider");
  }
  return api;
}

export function useActiveSidebarCallout(): SidebarCalloutEntry | null {
  return useContext(SidebarCalloutStateContext)[0] ?? null;
}

/** Lists every callout in Questions, where each can be opened, dismissed or postponed. */
export function SidebarCalloutPrompts() {
  const callouts = useContext(SidebarCalloutStateContext);
  return callouts.map((callout) => <SidebarCalloutPrompt key={callout.id} callout={callout} />);
}

/**
 * Its card in the full view, which closes before a button acts. A phone's sheet draws outside
 * this provider, so what the card needs is passed in rather than read from context.
 */
function SidebarCalloutCard({
  callout,
  dismiss,
  onLeave,
}: {
  callout: SidebarCalloutEntry;
  dismiss: SidebarCalloutsApi["dismiss"];
  onLeave: () => void;
}) {
  const onDismiss = useCallback(() => dismiss(callout.id), [callout.id, dismiss]);
  const actions = useMemo(
    () =>
      callout.actions?.map((action) => ({
        ...action,
        onPress: () => {
          onLeave();
          action.onPress();
        },
      })),
    [callout.actions, onLeave],
  );
  return (
    <SidebarCallout
      title={callout.title}
      description={callout.description}
      icon={callout.icon}
      variant={callout.variant}
      showTopBorder={false}
      actions={actions}
      onDismiss={callout.dismissible === false ? undefined : onDismiss}
      testID={callout.testID}
    />
  );
}

function SidebarCalloutPrompt({ callout }: { callout: SidebarCalloutEntry }) {
  const { dismiss } = useSidebarCallouts();
  const row = useMemo<PromptRow>(() => {
    const fault = callout.variant === "error";
    return {
      key: `prompt:${callout.id}`,
      stamp: callout.dismissalKey ?? callout.id,
      tag: i18n.t(
        fault ? "sidebar.questions.prompts.faultTag" : "sidebar.questions.prompts.appTag",
      ),
      line: callout.line ?? callout.title,
      fault,
      counts: callout.counts,
      card: (leave) => <SidebarCalloutCard callout={callout} dismiss={dismiss} onLeave={leave} />,
    };
  }, [callout, dismiss]);
  usePublishPromptRow(row);
  return null;
}

export function SidebarCalloutViewport() {
  const activeCallout = useActiveSidebarCallout();
  const api = useSidebarCallouts();
  if (!activeCallout) {
    return null;
  }

  const cardProps: SidebarCalloutProps = {
    title: activeCallout.title,
    description: activeCallout.description,
    icon: activeCallout.icon,
    variant: activeCallout.variant,
    actions: activeCallout.actions,
    onDismiss:
      activeCallout.dismissible === false ? undefined : () => api.dismiss(activeCallout.id),
    testID: activeCallout.testID,
  };

  return <SidebarCallout {...cardProps} />;
}
