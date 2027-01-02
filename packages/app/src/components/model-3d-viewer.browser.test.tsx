import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Model3dViewer } from "./model-3d-viewer.web";

/** One lit triangle with its geometry inline, plus an optional extra image reference. */
function triangle(imageUri?: string): string {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const base64 = btoa(String.fromCharCode(...new Uint8Array(positions.buffer)));
  const image = imageUri
    ? {
        images: [{ uri: imageUri }],
        textures: [{ source: 0 }],
        materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
      }
    : {};
  return JSON.stringify({
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [
      { primitives: [{ attributes: { POSITION: 0 }, ...(imageUri ? { material: 0 } : {}) }] },
    ],
    buffers: [{ uri: `data:application/octet-stream;base64,${base64}`, byteLength: 36 }],
    bufferViews: [{ buffer: 0, byteLength: 36 }],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: "VEC3",
        min: [0, 0, 0],
        max: [1, 1, 0],
      },
    ],
    ...image,
  });
}

const MODEL_URL = "https://host.example/api/previews/snap/abc/model.gltf";

function serve(body: string) {
  const requested: string[] = [];
  const real = window.fetch.bind(window);
  vi.spyOn(window, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    requested.push(url);
    if (url === MODEL_URL) return new Response(body, { status: 200 });
    return real(input, init);
  });
  return requested;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function countDraws(): () => number {
  const arrays = vi.spyOn(WebGL2RenderingContext.prototype, "drawArrays");
  const elements = vi.spyOn(WebGL2RenderingContext.prototype, "drawElements");
  return () => arrays.mock.calls.length + elements.mock.calls.length;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it("draws a model, then stops drawing until something changes", async () => {
  serve(triangle());
  const draws = countDraws();
  render(<Model3dViewer uri={MODEL_URL} label="Triangle" height={240} />);
  await waitFor(() => expect(screen.getByTestId("model-3d-controls")).toBeTruthy(), {
    timeout: 15_000,
  });
  await waitFor(() => expect(draws()).toBeGreaterThan(0), { timeout: 15_000 });
  await pause(500);
  const settled = draws();
  await pause(700);
  expect(draws()).toBe(settled);
  screen.getByTestId("model-3d-wireframe").click();
  await waitFor(() => expect(draws()).toBeGreaterThan(settled));
});

it("shows a model without the files it asks for from another site", async () => {
  const requested = serve(triangle("https://elsewhere.example/track.png"));
  const draws = countDraws();
  render(<Model3dViewer uri={MODEL_URL} label="Tracker" height={240} />);
  await waitFor(() => expect(screen.getByTestId("model-3d-controls")).toBeTruthy(), {
    timeout: 15_000,
  });
  await waitFor(() => expect(draws()).toBeGreaterThan(0), { timeout: 15_000 });
  expect(requested).toContain(MODEL_URL);
  expect(requested.filter((url) => url.includes("elsewhere.example"))).toEqual([]);
});
