// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, afterEach, expect, test, vi } from "vitest";
import { WorkspaceRenameModal } from "./workspace-rename-modal";
import { WorkspaceTabRenameModal } from "@/screens/workspace/use-workspace-tab-rename";

const state = vi.hoisted(() => ({
  supported: true,
  suggest: vi.fn<() => Promise<{ titles: string[]; writer: unknown }>>(),
  suggestAgent: vi.fn<() => Promise<{ titles: string[]; writer: unknown }>>(),
  push: vi.fn(),
  save: vi.fn<() => Promise<void>>(),
  toastError: vi.fn(),
}));
vi.mock("@/runtime/host-features", () => ({ useHostFeature: () => state.supported }));
vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => ({
    getClient: () => ({
      fetchWorkspaceTitleSuggestions: state.suggest,
      fetchAgentTitleSuggestions: state.suggestAgent,
      setWorkspaceTitle: state.save,
    }),
  }),
}));
vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => undefined },
  useTranslation: () => ({
    t: (key: string, values?: Record<string, string>) =>
      values ? `${key} ${Object.values(values).join(" ")}` : key,
  }),
}));
// The Rename link navigates, and the writer label reads the provider list; both are stubbed
// as in the app's other component tests, so no router or daemon is needed.
vi.mock("expo-router", () => ({ useRouter: () => ({ push: state.push }) }));
vi.mock("@/hooks/use-providers-snapshot", () => ({
  useProvidersSnapshot: () => ({
    entries: [
      {
        provider: "claude-account-1",
        label: "Personal",
        enabled: true,
        status: "ready",
        models: [{ provider: "claude-account-1", id: "claude-haiku", label: "Haiku 5.5" }],
      },
    ],
  }),
}));
vi.mock("@/contexts/toast-context", () => ({ useToast: () => ({ error: state.toastError }) }));
vi.mock("@/components/ui/loading-spinner", () => ({ LoadingSpinner: () => null }));
vi.mock("@/components/adaptive-modal-sheet", async () => {
  const R = await import("react");
  const Input = R.forwardRef<
    import("@/components/ui/text-input").EditingTextInputHandle,
    {
      initialValue?: string;
      onChangeText?: (value: string) => void;
      testID?: string;
      editable?: boolean;
    }
  >((props, ref) => {
    const inputRef = R.useRef<HTMLInputElement>(null);
    R.useImperativeHandle(ref, () => ({
      focus: () => inputRef.current?.focus(),
      blur: () => inputRef.current?.blur(),
      isFocused: () => document.activeElement === inputRef.current,
      getText: () => inputRef.current?.value ?? "",
      replaceText: (text) => {
        if (inputRef.current) inputRef.current.value = text;
      },
      setSelection: ({ start, end }) => inputRef.current?.setSelectionRange(start, end),
      reset: () => {
        if (inputRef.current) inputRef.current.value = "";
      },
      getNativeRef: () => inputRef.current,
    }));
    const onChangeText = props.onChangeText;
    const handleInput = R.useCallback(
      (event: React.FormEvent<HTMLInputElement>) => onChangeText?.(event.currentTarget.value),
      [onChangeText],
    );
    return (
      <input
        ref={inputRef}
        defaultValue={props.initialValue}
        data-testid={props.testID}
        disabled={props.editable === false}
        onInput={handleInput}
      />
    );
  });
  return {
    AdaptiveModalSheet: ({
      visible,
      children,
      footer,
    }: {
      visible: boolean;
      children: React.ReactNode;
      footer?: React.ReactNode;
    }) =>
      visible ? (
        <div>
          {children}
          {footer}
        </div>
      ) : null,
    AdaptiveTextInput: Input,
  };
});
vi.mock("@/components/ui/button", () => ({
  Button: ({
    children,
    onPress,
    disabled,
    testID,
  }: {
    children: React.ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    testID?: string;
  }) => (
    <button type="button" disabled={disabled} data-testid={testID} onClick={onPress}>
      {children}
    </button>
  ),
}));
let root: Root;
let query: QueryClient;
let host: HTMLDivElement;
const close = vi.fn();
const workspace = { serverId: "host", workspaceId: "workspace", name: "Original title" };
const titles = ["Fix keyboard focus", "Restore dialog focus", "Improve workspace navigation"];

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.supported = true;
  state.suggest.mockReset().mockResolvedValue({ titles, writer: null });
  state.suggestAgent.mockReset().mockResolvedValue({
    titles,
    writer: { provider: "claude-account-1", model: "claude-haiku" },
  });
  state.push.mockReset();
  state.save.mockReset().mockResolvedValue();
  close.mockReset();
  query = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  query.clear();
  vi.unstubAllGlobals();
});
function render(visible = true) {
  act(() =>
    root.render(
      <QueryClientProvider client={query}>
        <WorkspaceRenameModal
          visible={visible}
          workspace={workspace}
          onClose={close}
          testID="rename"
        />
      </QueryClientProvider>,
    ),
  );
}
function input() {
  const node = host.querySelector("input");
  if (!node) throw new Error("Missing input");
  return node;
}
function button(text: string) {
  const node = [...host.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === text,
  );
  if (!node) throw new Error(`Missing button ${text}`);
  return node;
}
async function ready() {
  await act(async () => {
    await vi.waitFor(() => expect(host.textContent).toContain(titles[0]));
  });
}
function click(text: string) {
  act(() => button(text).click());
}

test("late suggestions preserve typed text; selection fills input and only Save commits", async () => {
  let resolve!: (suggestions: { titles: string[]; writer: null }) => void;
  state.suggest.mockReturnValueOnce(
    new Promise((accept) => {
      resolve = accept;
    }),
  );
  render();
  act(() => {
    input().value = "My manual title";
    input().dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await act(async () => {
    resolve({ titles, writer: null });
  });
  await ready();
  expect(input().value).toBe("My manual title");
  expect(state.save).not.toHaveBeenCalled();
  click(titles[0]);
  expect(input().value).toBe(titles[0]);
  expect(state.save).not.toHaveBeenCalled();
  click("sidebar.workspace.rename.submit");
  await act(async () => {
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  });
  expect(state.save).toHaveBeenCalledWith("workspace", titles[0]);
});
test("reopening checks the current account; Regenerate requests new alternatives; Cancel does not save", async () => {
  render();
  await ready();
  render(false);
  const nextTitle = "Restore editor focus";
  state.suggest.mockResolvedValueOnce({ titles: [nextTitle], writer: null });
  render();
  expect(host.textContent).not.toContain(titles[0]);
  await act(async () => {
    await vi.waitFor(() => expect(host.textContent).toContain(nextTitle));
  });
  expect(state.suggest).toHaveBeenLastCalledWith("workspace", false);
  click("Regenerate");
  await ready();
  expect(state.suggest).toHaveBeenLastCalledWith("workspace", true);
  click("common.actions.cancel");
  expect(close).toHaveBeenCalledOnce();
  expect(state.save).not.toHaveBeenCalled();
});
test("provider failure stays visible and Retry recovers", async () => {
  state.suggest.mockRejectedValueOnce(new Error("Host disconnected. Reconnect and try again."));
  render();
  await act(async () => {
    await vi.waitFor(() => expect(host.textContent).toContain("Host disconnected"));
  });
  click("Retry");
  await ready();
  expect(state.suggest).toHaveBeenLastCalledWith("workspace", false);
  expect(host.textContent).not.toContain("Host disconnected");
});
test("save failure preserves the chosen title, reports it and keeps the dialog open", async () => {
  state.save.mockRejectedValueOnce(new Error("Save failed"));
  render();
  await ready();
  click(titles[1]);
  click("sidebar.workspace.rename.submit");
  await act(async () => {
    await vi.waitFor(() => expect(state.toastError).toHaveBeenCalledWith("Save failed"));
  });
  expect(input().value).toBe(titles[1]);
  expect(close).not.toHaveBeenCalled();
});
test("older hosts explain availability and retain ordinary rename", () => {
  state.supported = false;
  render();
  expect(host.textContent).toContain(
    "Reconnect to refresh the host's capabilities. If suggestions remain unavailable, update the host and choose an available model in Auto-name threads.",
  );
  expect(state.suggest).not.toHaveBeenCalled();
  expect(input().value).toBe("Original title");
});
const agentTab = {
  kind: "agent",
  id: "agent-1",
  currentTitle: "Here inside",
  serverId: "host",
} as const;
test("an agent tab offers names from its first message; picking one fills the input before Rename", async () => {
  const submit = vi.fn(async () => undefined);
  const renderTab = () =>
    act(() =>
      root.render(
        <QueryClientProvider client={query}>
          <WorkspaceTabRenameModal renamingTab={agentTab} onClose={close} onSubmit={submit} />
        </QueryClientProvider>,
      ),
    );
  renderTab();
  await ready();
  expect(state.suggestAgent).toHaveBeenCalledWith("agent-1", false);
  click(titles[1]);
  expect(input().value).toBe(titles[1]);
  expect(submit).not.toHaveBeenCalled();
  // The names say which account and model wrote them.
  const source = host.querySelector('[data-testid="agent-title-source"]');
  expect(source?.textContent).toContain("Haiku 5.5");
  expect(source?.textContent).toContain("Personal");
  click("workspace.tabs.menu.rename");
  await act(async () => {
    await vi.waitFor(() => expect(submit).toHaveBeenCalledWith(titles[1]));
  });

  // Hosts without the request keep the plain rename dialog.
  act(() => root.render(<div />));
  state.supported = false;
  state.suggestAgent.mockClear();
  renderTab();
  expect(host.querySelector('[data-testid="agent-title-suggestions"]')).toBeNull();
  expect(state.suggestAgent).not.toHaveBeenCalled();
});
test("the link beside suggested names closes Rename and opens the naming setting", async () => {
  render();
  await ready();
  const link = host.querySelector<HTMLButtonElement>(
    '[data-testid="workspace-title-settings-link"]',
  );
  expect(link).not.toBeNull();
  act(() => link?.click());
  expect(close).toHaveBeenCalledOnce();
  expect(state.push).toHaveBeenCalledWith("/settings/tools?setting=agents.metadata.model");
  expect(state.save).not.toHaveBeenCalled();
});
