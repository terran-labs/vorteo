import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AsyncStorage from "@/storage/app-storage";
import {
  HOST_FEATURE_CACHE_STORAGE_KEY,
  hydrateCachedHostFeatures,
  persistHostFeatures,
  readCachedHostFeaturesSync,
  removeCachedHostFeatures,
  resetCachedHostFeaturesForTest,
} from "./host-feature-cache";
import { effectiveHostFeatures, hostSupportsEffectiveFeature } from "./host-features";
import { useSessionStore } from "@/stores/session-store";

describe("host-feature-cache", () => {
  const initialSessions = useSessionStore.getState().sessions;

  beforeEach(async () => {
    resetCachedHostFeaturesForTest();
    await AsyncStorage.clear();
    useSessionStore.setState({ sessions: initialSessions });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetCachedHostFeaturesForTest();
    useSessionStore.setState({ sessions: initialSessions });
  });

  it("persists features on live serverInfo update and restores them before WS hello", async () => {
    const serverId = "srv_cache_test";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null);
    expect(useSessionStore.getState().sessions[serverId]?.serverInfo).toBeNull();
    expect(useSessionStore.getState().sessions[serverId]?.cachedServerFeatures).toBeNull();

    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: "m2-host",
      version: "26.12.28",
      features: {
        agentQuestions: true,
        agentCreatedBy: true,
        threadFolders: true,
        sidebarFolders: true,
        workspaceSortTimes: true,
      },
    });

    // Wait a microtask for AsyncStorage.setItem to settle.
    await Promise.resolve();
    const raw = await AsyncStorage.getItem(HOST_FEATURE_CACHE_STORAGE_KEY);
    expect(raw).toBeTruthy();
    expect(JSON.parse(raw!)).toEqual({
      [serverId]: {
        agentQuestions: true,
        agentCreatedBy: true,
        threadFolders: true,
        sidebarFolders: true,
        workspaceSortTimes: true,
      },
    });

    // Simulate a fresh cold start (cleared session + reset in-memory cache).
    resetCachedHostFeaturesForTest();
    useSessionStore.setState({ sessions: initialSessions });
    useSessionStore.getState().initializeSession(serverId, null);

    // Async hydration restores cachedServerFeatures while keeping live serverInfo null.
    await hydrateCachedHostFeatures((entries) => {
      const s = useSessionStore.getState();
      for (const [id, features] of entries) {
        s.setCachedServerFeatures(id, features);
      }
    });

    const session = useSessionStore.getState().sessions[serverId];
    expect(session?.serverInfo).toBeNull();
    expect(hostSupportsEffectiveFeature(session, "agentQuestions")).toBe(true);
    expect(hostSupportsEffectiveFeature(session, "agentCreatedBy")).toBe(true);
    expect(hostSupportsEffectiveFeature(session, "threadFolders")).toBe(true);
    expect(hostSupportsEffectiveFeature(session, "sidebarFolders")).toBe(true);
    expect(hostSupportsEffectiveFeature(session, "workspaceSortTimes")).toBe(true);
    expect(effectiveHostFeatures(session)?.agentQuestions).toBe(true);
  });

  it("prefers live serverInfo.features over cached features once WS hello arrives", () => {
    const serverId = "srv_live_precedence";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null);
    store.setCachedServerFeatures(serverId, { agentQuestions: true, threadFolders: true });

    expect(
      hostSupportsEffectiveFeature(useSessionStore.getState().sessions[serverId], "agentQuestions"),
    ).toBe(true);

    // Live handshake explicitly advertises agentQuestions: false.
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: "m2-host",
      version: "26.12.28",
      features: { agentQuestions: false, threadFolders: true },
    });

    expect(
      hostSupportsEffectiveFeature(useSessionStore.getState().sessions[serverId], "agentQuestions"),
    ).toBe(false);
    expect(
      hostSupportsEffectiveFeature(useSessionStore.getState().sessions[serverId], "threadFolders"),
    ).toBe(true);
  });

  it("strips non-boolean corrupt entries and removes cached features on host removal", async () => {
    await AsyncStorage.setItem(
      HOST_FEATURE_CACHE_STORAGE_KEY,
      JSON.stringify({
        srv_corrupt: { agentQuestions: true, bad: "string", count: 42 },
        srv_empty: { bad: 123 },
      }),
    );

    const hydrated = await hydrateCachedHostFeatures();
    expect(hydrated.srv_corrupt).toEqual({ agentQuestions: true });
    expect(hydrated.srv_empty).toBeUndefined();
    expect(readCachedHostFeaturesSync("srv_corrupt")).toEqual({ agentQuestions: true });

    removeCachedHostFeatures("srv_corrupt");
    await Promise.resolve();
    expect(readCachedHostFeaturesSync("srv_corrupt")).toBeNull();
    const raw = await AsyncStorage.getItem(HOST_FEATURE_CACHE_STORAGE_KEY);
    expect(JSON.parse(raw!)).toEqual({});
  });

  it("skips redundant persistence writes when features are unchanged", () => {
    const spy = vi.spyOn(AsyncStorage, "setItem");
    persistHostFeatures("srv_dedup", { agentQuestions: true });
    persistHostFeatures("srv_dedup", { agentQuestions: true });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});
