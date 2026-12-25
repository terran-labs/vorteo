import { describe, expect, test } from "vitest";
import {
  getPanelInstanceAttributes,
  setPanelInstanceAttributes,
  subscribePanelInstanceAttributes,
} from "./panel-instance-attributes";

describe("panel instance attributes", () => {
  test("keeps runtime attributes isolated by workspace and tab", () => {
    const first = { serverId: "server", workspaceId: "one", tabId: "tab" };
    const second = { serverId: "server", workspaceId: "two", tabId: "tab" };

    setPanelInstanceAttributes(first, { modified: true });

    expect(getPanelInstanceAttributes(first)).toEqual({ modified: true });
    expect(getPanelInstanceAttributes(second)).toEqual({ modified: false });

    setPanelInstanceAttributes(first, { modified: false });
  });

  test("notifies subscribers only when attributes change", () => {
    const identity = { serverId: "server", workspaceId: "workspace", tabId: "observed" };
    let notifications = 0;
    const unsubscribe = subscribePanelInstanceAttributes(identity, () => {
      notifications += 1;
    });

    setPanelInstanceAttributes(identity, { modified: true });
    setPanelInstanceAttributes(identity, { modified: true });
    setPanelInstanceAttributes(identity, { modified: false });

    expect(notifications).toBe(2);
    unsubscribe();
  });

  test("one tab with several unsaved files stays modified and holds every save", () => {
    const identity = { serverId: "server", workspaceId: "workspace", tabId: "files" };
    const first = {};
    const second = {};
    const held = new Set<string>();
    const hold = (file: string) => () => {
      held.add(file);
      return () => held.delete(file);
    };
    setPanelInstanceAttributes(
      identity,
      { modified: true, suspendPendingSave: hold("one") },
      first,
    );
    setPanelInstanceAttributes(
      identity,
      { modified: true, suspendPendingSave: hold("two") },
      second,
    );

    const resume = getPanelInstanceAttributes(identity).suspendPendingSave?.();
    expect(held).toEqual(new Set(["one", "two"]));
    resume?.();
    expect(held).toEqual(new Set());

    setPanelInstanceAttributes(identity, { modified: false }, first);
    expect(getPanelInstanceAttributes(identity).modified).toBe(true);
    setPanelInstanceAttributes(identity, { modified: false }, second);
    expect(getPanelInstanceAttributes(identity).modified).toBe(false);
  });
});
