import React, { act, useMemo } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { i18n } from "@/i18n/i18next";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { useDeleteCheckEntry } from "./delete-check";
import type { AgentModeControlValue } from "./mode-control";

vi.mock("@/components/adaptive-modal-sheet", () => ({
  AdaptiveModalSheet: ({
    children,
    footer,
  }: {
    children: React.ReactNode;
    footer: React.ReactNode;
  }) => (
    <div role="dialog">
      {children}
      {footer}
    </div>
  ),
}));
vi.mock("@/contexts/toast-context", () => ({ useToast: () => ({ error: vi.fn() }) }));

const HOST = "delete-check-host";
const THREAD = "thread-1";
const setAgentDeleteCheck = vi.fn(async () => {});
const onSelectMode = vi.fn();

function ModeButton({ control, id }: { control: AgentModeControlValue; id: string }) {
  const press = React.useCallback(() => control.onSelectMode(id), [control, id]);
  return (
    <button type="button" onClick={press} aria-pressed={control.selectedModeId === id}>
      {control.modeOptions.find((mode) => mode.id === id)?.label}
    </button>
  );
}

function Picker() {
  const base = useMemo<AgentModeControlValue>(
    () => ({
      provider: "claude",
      providerDefinitions: [],
      modeOptions: [
        { id: "plan", label: "Plan" },
        { id: "bypassPermissions", label: "Bypass" },
      ],
      selectedModeId: "bypassPermissions",
      onSelectMode,
    }),
    [],
  );
  const { control, sheet } = useDeleteCheckEntry(HOST, THREAD, base);
  return (
    <>
      {control?.modeOptions.map(({ id }) => (
        <ModeButton key={id} control={control} id={id} />
      ))}
      {sheet}
    </>
  );
}

function setHost(input: { supported: boolean; off: boolean }) {
  const store = useSessionStore.getState();
  store.initializeSession(HOST, { setAgentDeleteCheck } as unknown as DaemonClient);
  store.updateSessionServerInfo(HOST, {
    serverId: HOST,
    hostname: null,
    version: null,
    features: { agentDeleteCheck: input.supported },
  });
  store.setAgents(
    HOST,
    new Map([[THREAD, { id: THREAD, deleteCheckOff: input.off } as unknown as Agent]]),
  );
}

let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await i18n.changeLanguage("en");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useSessionStore.getState().clearSession(HOST);
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const UNCHECKED = "Bypass, no delete check";
const click = (name: string) =>
  act(async () => {
    await page.getByRole("button", { name, exact: true }).click();
  });

test("the unchecked entry asks once, and ordinary Bypass turns the check on again", async () => {
  setHost({ supported: true, off: false });
  act(() => root.render(<Picker />));
  await click(UNCHECKED);
  await expect.element(page.getByRole("dialog")).toBeVisible();
  expect(setAgentDeleteCheck).not.toHaveBeenCalled();
  await click("Turn off delete check");
  expect(setAgentDeleteCheck.mock.calls).toEqual([[THREAD, true]]);
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

  act(() => setHost({ supported: true, off: true }));
  await expect
    .element(page.getByRole("button", { name: UNCHECKED }))
    .toHaveAttribute("aria-pressed", "true");
  await click("Bypass");
  expect(setAgentDeleteCheck.mock.lastCall).toEqual([THREAD, false]);
  // Neither goes through the mode change, which saves the mode for new threads.
  expect(onSelectMode).not.toHaveBeenCalled();
  await click("Plan");
  expect(onSelectMode).toHaveBeenCalledWith("plan");
});

test("a host that does not offer it shows ordinary Bypass alone", async () => {
  setHost({ supported: false, off: false });
  act(() => root.render(<Picker />));
  await expect.element(page.getByRole("button", { name: "Bypass" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: UNCHECKED })).not.toBeInTheDocument();

  // Before the host has answered, a thread whose check is off never looks like ordinary Bypass.
  act(() => setHost({ supported: false, off: true }));
  await expect
    .element(page.getByRole("button", { name: UNCHECKED }))
    .toHaveAttribute("aria-pressed", "true");
});
