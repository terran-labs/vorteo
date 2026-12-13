import { describe, expect, it } from "vitest";
import { en } from "@/i18n/resources/en";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import { selectWorkspaceServiceSummary, workspaceServiceLabelKey } from "./service-summary";

type Script = SidebarWorkspaceEntry["scripts"][number];

function script(overrides: Partial<Script>): Script {
  return {
    scriptName: "dev",
    type: "service",
    hostname: "localhost",
    port: null,
    proxyUrl: null,
    lifecycle: "running",
    health: null,
    exitCode: null,
    terminalId: null,
    ...overrides,
  } as Script;
}

describe("selectWorkspaceServiceSummary", () => {
  it("returns nothing when no service is running", () => {
    expect(selectWorkspaceServiceSummary([])).toBeNull();
    expect(selectWorkspaceServiceSummary([script({ lifecycle: "stopped" })])).toBeNull();
  });

  it("reports a running service by name", () => {
    expect(selectWorkspaceServiceSummary([script({ scriptName: "web" })])).toEqual({
      name: "web",
      health: null,
    });
  });

  it("ignores plain commands entirely", () => {
    // A test watcher running says nothing about whether the workspace is up.
    expect(
      selectWorkspaceServiceSummary([script({ scriptName: "test", type: "script" })]),
    ).toBeNull();
  });

  it("prefers an unhealthy service over a healthy one regardless of order", () => {
    expect(
      selectWorkspaceServiceSummary([
        script({ scriptName: "web", health: "healthy" }),
        script({ scriptName: "api", health: "unhealthy" }),
      ]),
    ).toEqual({ name: "api", health: "unhealthy" });
  });

  it("takes the first running service when none is failing", () => {
    expect(
      selectWorkspaceServiceSummary([
        script({ scriptName: "web", health: "healthy" }),
        script({ scriptName: "api", health: null }),
      ]),
    ).toEqual({ name: "web", health: "healthy" });
  });

  it("skips a stopped service to reach a running one", () => {
    expect(
      selectWorkspaceServiceSummary([
        script({ scriptName: "web", lifecycle: "stopped" }),
        script({ scriptName: "api" }),
      ]),
    ).toEqual({ name: "api", health: null });
  });
});

/** The string a dotted key names in the English resources, or undefined when it names none. */
function englishString(key: string): unknown {
  return key
    .split(".")
    .reduce<unknown>(
      (node, part) => (node && typeof node === "object" ? Reflect.get(node, part) : undefined),
      en,
    );
}

describe("workspaceServiceLabelKey", () => {
  it.each([["unhealthy"], ["healthy"], [null]] as const)(
    "names a string the interface can show for a %s service",
    (health) => {
      expect(typeof englishString(workspaceServiceLabelKey({ name: "web", health }))).toBe(
        "string",
      );
    },
  );

  it("names an unhealthy service differently from a running one", () => {
    expect(workspaceServiceLabelKey({ name: "web", health: "unhealthy" })).toBe(
      "sidebar.workspace.status.serviceUnhealthy",
    );
  });

  it.each([["healthy"], [null]] as const)("treats %s as simply running", (health) => {
    expect(workspaceServiceLabelKey({ name: "web", health })).toBe(
      "sidebar.workspace.status.serviceRunning",
    );
  });
});
