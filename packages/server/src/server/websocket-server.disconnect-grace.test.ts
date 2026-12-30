import { describe, expect, test } from "vitest";
import {
  EXTERNAL_SESSION_DISCONNECT_GRACE_MS,
  OWNER_INTERACTIVE_DISCONNECT_GRACE_MS,
  resolveDisconnectGraceMs,
} from "./websocket-server.js";

describe("resolveDisconnectGraceMs", () => {
  test("grants extended 30-minute grace to owner mobile and browser sessions", () => {
    expect(OWNER_INTERACTIVE_DISCONNECT_GRACE_MS).toBe(30 * 60_000);
    expect(resolveDisconnectGraceMs({ principalId: "owner", clientType: "mobile" })).toBe(
      OWNER_INTERACTIVE_DISCONNECT_GRACE_MS,
    );
    expect(resolveDisconnectGraceMs({ principalId: "owner", clientType: "browser" })).toBe(
      OWNER_INTERACTIVE_DISCONNECT_GRACE_MS,
    );
  });

  test("keeps standard 90-second grace for non-interactive owner clients", () => {
    expect(resolveDisconnectGraceMs({ principalId: "owner", clientType: "cli" })).toBe(
      EXTERNAL_SESSION_DISCONNECT_GRACE_MS,
    );
    expect(resolveDisconnectGraceMs({ principalId: "owner", clientType: "mcp" })).toBe(
      EXTERNAL_SESSION_DISCONNECT_GRACE_MS,
    );
    expect(resolveDisconnectGraceMs({ principalId: "owner", clientType: "hub" })).toBe(
      EXTERNAL_SESSION_DISCONNECT_GRACE_MS,
    );
    expect(resolveDisconnectGraceMs({ principalId: "owner" })).toBe(
      EXTERNAL_SESSION_DISCONNECT_GRACE_MS,
    );
  });

  test("keeps standard 90-second grace for sharing and service principals", () => {
    expect(resolveDisconnectGraceMs({ principalId: "person:alice", clientType: "mobile" })).toBe(
      EXTERNAL_SESSION_DISCONNECT_GRACE_MS,
    );
    expect(resolveDisconnectGraceMs({ principalId: "gateway:relay", clientType: "browser" })).toBe(
      EXTERNAL_SESSION_DISCONNECT_GRACE_MS,
    );
    expect(resolveDisconnectGraceMs({ principalId: "service:ci", clientType: "mobile" })).toBe(
      EXTERNAL_SESSION_DISCONNECT_GRACE_MS,
    );
  });
});
