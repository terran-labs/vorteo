/**
 * @vitest-environment jsdom
 */
import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import { useDownloadStore, type Download } from "@/stores/download-store";
import { DOWNLOAD_CARD_POSITION_STORAGE_KEY } from "./download-card-position";
import { DownloadToast } from "./download-toast";

function makeDownload(overrides: Partial<Download> & { id: string; fileName: string }): Download {
  return {
    serverId: "srv_1",
    scopeId: "ws_1",
    status: "downloading",
    phase: "downloading",
    startedAt: Date.now(),
    ...overrides,
  };
}

describe("DownloadToast", () => {
  beforeEach(async () => {
    vi.stubGlobal("React", React);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-12T20:00:00.000Z"));
    window.localStorage.removeItem(DOWNLOAD_CARD_POSITION_STORAGE_KEY);
    useDownloadStore.setState({ downloads: new Map(), activeDownloadId: null });
    await i18n.changeLanguage("en");
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.getElementById("overlay-root")?.remove();
  });

  it("renders nothing when there are no downloads", () => {
    render(<DownloadToast />);
    expect(screen.queryByTestId("download-toast")).toBeNull();
  });

  it("stacks multiple simultaneous downloads with progress, live elapsed time, and independent cancel", () => {
    const start = Date.now();
    const first = makeDownload({
      id: "dl-1",
      fileName: "video-wide.mp4",
      startedAt: start - 5000,
      totalBytes: 400 * 1024 * 1024,
      progress: {
        percent: 0.25,
        bytesWritten: 100 * 1024 * 1024,
        totalBytes: 400 * 1024 * 1024,
        speed: 20 * 1024 * 1024,
        eta: 15,
      },
    });
    const second = makeDownload({
      id: "dl-2",
      fileName: "video-portrait.mp4",
      startedAt: start - 1000,
      phase: "starting",
    });

    useDownloadStore.setState({
      downloads: new Map([
        [first.id, first],
        [second.id, second],
      ]),
      activeDownloadId: second.id,
    });

    render(<DownloadToast />);

    expect(screen.getByTestId("download-toast")).toBeTruthy();
    expect(screen.getByText("2 active")).toBeTruthy();
    expect(screen.getByText("video-wide.mp4")).toBeTruthy();
    expect(screen.getByText("video-portrait.mp4")).toBeTruthy();
    expect(screen.getByText(/25%.*100 \/ 400 MB.*20\.0 MB\/s.*15s left/)).toBeTruthy();
    expect(screen.getByText("Starting...")).toBeTruthy();
    expect(screen.getByTestId("download-elapsed-dl-1").textContent).toBe("5s");
    expect(screen.getByTestId("download-elapsed-dl-2").textContent).toBe("1s");

    // Advance clock by 3 seconds: elapsed time ticks live for active downloads.
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(screen.getByTestId("download-elapsed-dl-1").textContent).toBe("8s");
    expect(screen.getByTestId("download-elapsed-dl-2").textContent).toBe("4s");

    // Cancelling the second download cancels only it while keeping the first running.
    fireEvent.click(screen.getByTestId("download-cancel-dl-2"));
    expect(useDownloadStore.getState().downloads.get("dl-2")?.status).toBe("cancelled");
    expect(useDownloadStore.getState().downloads.get("dl-1")?.status).toBe("downloading");
    expect(screen.getByText("Cancelled")).toBeTruthy();
    expect(screen.getByText("1 active")).toBeTruthy();
  });

  it("auto-dismisses completed downloads while keeping failed downloads actionable", () => {
    const now = Date.now();
    const ok = makeDownload({
      id: "dl-ok",
      fileName: "done.zip",
      status: "complete",
      startedAt: now - 4000,
      finishedAt: now,
    });
    const failed = makeDownload({
      id: "dl-err",
      fileName: "missing.png",
      status: "error",
      message: "File not found",
      startedAt: now - 2000,
      finishedAt: now,
    });

    useDownloadStore.setState({
      downloads: new Map([
        [ok.id, ok],
        [failed.id, failed],
      ]),
      activeDownloadId: failed.id,
    });

    render(<DownloadToast />);

    expect(screen.getByText("done.zip")).toBeTruthy();
    expect(screen.getByText("File not found")).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(3500);
    });

    expect(screen.queryByText("done.zip")).toBeNull();
    expect(screen.getByText("File not found")).toBeTruthy();

    fireEvent.click(screen.getByTestId("download-dismiss-dl-err"));
    expect(screen.queryByTestId("download-toast")).toBeNull();
  });

  it("supports collapsing the stack and clearing finished items while keeping active downloads", () => {
    const now = Date.now();
    const active = makeDownload({
      id: "dl-active",
      fileName: "render.mp4",
      startedAt: now - 2000,
    });
    const failed = makeDownload({
      id: "dl-failed",
      fileName: "broken.mp4",
      status: "error",
      message: "Transfer failed",
      startedAt: now - 5000,
      finishedAt: now - 1000,
    });

    useDownloadStore.setState({
      downloads: new Map([
        [active.id, active],
        [failed.id, failed],
      ]),
      activeDownloadId: active.id,
    });

    render(<DownloadToast />);

    // Collapse hides rows but keeps header summary visible.
    fireEvent.click(screen.getByTestId("download-toggle-collapse"));
    expect(screen.queryByText("render.mp4")).toBeNull();
    expect(screen.getByText("1 active · 1 failed")).toBeTruthy();

    // Expand shows rows again.
    fireEvent.click(screen.getByTestId("download-toggle-collapse"));
    expect(screen.getByText("render.mp4")).toBeTruthy();

    // Clear removes finished/failed items while keeping active downloads.
    fireEvent.click(screen.getByTestId("download-clear-finished"));
    expect(screen.queryByText("broken.mp4")).toBeNull();
    expect(screen.getByText("render.mp4")).toBeTruthy();
  });

  it("re-anchors to the nearest corner when dragged to another quadrant", () => {
    Object.defineProperty(window, "innerWidth", { value: 1200, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });

    const active = makeDownload({ id: "dl-drag", fileName: "clip.mp4" });
    useDownloadStore.setState({
      downloads: new Map([[active.id, active]]),
      activeDownloadId: active.id,
    });

    render(<DownloadToast />);

    const card = screen.getByTestId("download-toast");
    const header = screen.getByTestId("download-card-header");
    vi.spyOn(card, "getBoundingClientRect").mockReturnValue({
      x: 840,
      y: 660,
      left: 840,
      top: 660,
      right: 1184,
      bottom: 784,
      width: 344,
      height: 124,
      toJSON: () => ({}),
    });

    act(() => {
      header.dispatchEvent(
        new MouseEvent("pointerdown", {
          bubbles: true,
          button: 0,
          clientX: 900,
          clientY: 680,
        }),
      );
      window.dispatchEvent(
        new MouseEvent("pointermove", {
          bubbles: true,
          clientX: 100,
          clientY: 60,
        }),
      );
      window.dispatchEvent(
        new MouseEvent("pointerup", {
          bubbles: true,
          clientX: 100,
          clientY: 60,
        }),
      );
    });

    const stored = JSON.parse(
      window.localStorage.getItem(DOWNLOAD_CARD_POSITION_STORAGE_KEY) ?? "null",
    );
    expect(stored).toMatchObject({ anchorX: "left", anchorY: "top" });
  });

  it("ignores drag initiation when pressing a button inside the card", () => {
    const active = makeDownload({ id: "dl-btn", fileName: "clip.mp4" });
    useDownloadStore.setState({
      downloads: new Map([[active.id, active]]),
      activeDownloadId: active.id,
    });

    render(<DownloadToast />);

    const cancelBtn = screen.getByTestId("download-cancel-dl-btn");
    act(() => {
      cancelBtn.dispatchEvent(
        new MouseEvent("pointerdown", {
          bubbles: true,
          button: 0,
          clientX: 1150,
          clientY: 720,
        }),
      );
      window.dispatchEvent(
        new MouseEvent("pointermove", {
          bubbles: true,
          clientX: 100,
          clientY: 60,
        }),
      );
      window.dispatchEvent(
        new MouseEvent("pointerup", {
          bubbles: true,
          clientX: 100,
          clientY: 60,
        }),
      );
    });

    expect(window.localStorage.getItem(DOWNLOAD_CARD_POSITION_STORAGE_KEY)).toBeNull();
  });
});
