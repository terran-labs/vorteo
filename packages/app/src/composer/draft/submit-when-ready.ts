import { useCallback, useEffect, useRef, useState } from "react";
import { i18n } from "@/i18n/i18next";

/** The longest a prompt waits for the models. After it, the usual check says what is missing. */
export const SUBMIT_READY_TIMEOUT_MS = 15_000;
/** The default profile is applied a moment after the models load; let the selection hold still. */
export const SUBMIT_SETTLE_MS = 250;

interface HeldSubmit<TInput> {
  input: TInput;
  resolve: (result: Promise<void>) => void;
  reject: (error: Error) => void;
}

/**
 * Holds a prompt sent while the models are still loading, then submits it once with the settings
 * that loaded. One prompt is held at a time. If the draft closes first the send fails, so the
 * composer puts the text back.
 */
export function useSubmitWhenReady<TInput>({
  mustWait,
  ready,
  selectionKey,
  submit,
}: {
  /** A prompt sent now would be refused only because the models are still loading. */
  mustWait: boolean;
  /** A held prompt can go, or can no longer be helped by waiting. */
  ready: boolean;
  /** Identifies the provider, model and profile a submit would use. */
  selectionKey: string;
  submit: (input: TInput) => Promise<void>;
}) {
  const [held, setHeld] = useState<HeldSubmit<TInput> | null>(null);
  const heldRef = useRef<HeldSubmit<TInput> | null>(null);
  const submitRef = useRef(submit);
  useEffect(() => {
    submitRef.current = submit;
  }, [submit]);

  const release = useCallback(() => {
    const current = heldRef.current;
    if (!current) return;
    heldRef.current = null;
    setHeld(null);
    current.resolve(submitRef.current(current.input));
  }, []);

  useEffect(() => {
    if (!held) return undefined;
    const timer = setTimeout(release, SUBMIT_READY_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [held, release]);

  useEffect(() => {
    if (!held || !ready) return undefined;
    const timer = setTimeout(release, SUBMIT_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [held, ready, selectionKey, release]);

  useEffect(
    () => () => {
      heldRef.current?.reject(
        new Error(i18n.t("providerSelection.readiness.modelDefaultsLoading")),
      );
      heldRef.current = null;
    },
    [],
  );

  const submitWhenReady = useCallback(
    (input: TInput): Promise<void> => {
      if (heldRef.current) {
        return Promise.reject(new Error(i18n.t("composer.errors.alreadyLoading")));
      }
      if (!mustWait) return submit(input);
      return new Promise<void>((resolve, reject) => {
        const next = { input, resolve, reject };
        heldRef.current = next;
        setHeld(next);
      });
    },
    [mustWait, submit],
  );

  return { submitWhenReady, held: held?.input ?? null };
}
