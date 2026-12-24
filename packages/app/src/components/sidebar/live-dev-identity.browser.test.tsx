import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { Text } from "react-native";
import { resolveLiveDevMark } from "@/execution-installation/live-dev-mark";

vi.mock("expo-router", () => {
  const router = { push: () => undefined, replace: () => undefined, navigate: () => undefined };
  return {
    router,
    useRouter: () => router,
    usePathname: () => "/",
    useLocalSearchParams: () => ({}),
    useGlobalSearchParams: () => ({}),
  };
});

import { LiveDevIdentity } from "./live-dev-identity";

const noop = () => undefined;
const noStyle = () => undefined;

afterEach(() => vi.unstubAllGlobals());

it("names the build on hover, and a press opens the panel in its place", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Below the compact width the panel is a bottom sheet, which these tests stub out.
  await page.viewport(1280, 900);
  const mark = resolveLiveDevMark(
    { source: "live", marker: "live", detail: null, local: false },
    null,
    null,
  );
  if (!mark) throw new Error("A live page has a mark");
  const container = document.createElement("div");
  container.style.cssText = "position:fixed;bottom:0;left:0;width:320px";
  document.body.append(container);
  const root = createRoot(container);
  act(() =>
    root.render(
      <LiveDevIdentity
        name="Kitchen"
        versionText="v1.2.3+4"
        buildText="v1.2.3, 4 commits after that release, commit abc1234."
        mark={mark}
        style={noStyle}
        onLayout={noop}
        onOpenUpdates={noop}
        onOpenInstallationType={noop}
        testID="identity"
      >
        <Text>Kitchen</Text>
      </LiveDevIdentity>,
    ),
  );
  const hint = page.getByText(/Interface v1\.2\.3, 4 commits after that release, commit abc1234/);
  await page.getByTestId("identity").hover();
  await expect.element(hint).toBeVisible();
  await page.getByTestId("identity").click();
  await expect.element(page.getByTestId("live-dev-panel")).toBeVisible();
  await expect.element(hint).not.toBeInTheDocument();
  act(() => root.unmount());
  container.remove();
});
