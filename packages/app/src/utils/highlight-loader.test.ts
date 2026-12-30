import { describe, expect, it } from "vitest";
import { getLoadedHighlightModule, loadHighlightModule } from "./highlight-loader";

describe("highlight-loader", () => {
  it("resolves the highlight runtime and caches it for synchronous lookups", async () => {
    const [first, second] = await Promise.all([loadHighlightModule(), loadHighlightModule()]);
    expect(first).toBe(second);
    expect(typeof first.highlightCode).toBe("function");
    expect(getLoadedHighlightModule()).toBe(first);
  });
});
