import { createRequire } from "node:module";
import path from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

// The real Unistyles web stylesheet and listener, as patched in
// patches/react-native-unistyles+3.2.4.patch. The package exports neither file, and the
// `react-native-unistyles` test double replaces the bare name, so load them by path.
const packageRoot = path.dirname(
  createRequire(import.meta.url).resolve("react-native-unistyles/package.json"),
);
interface Stylesheet {
  add: (hash: string, values: Record<string, unknown>) => void;
  addTheme: (theme: string, values: Record<string, unknown>) => void;
  remove: (hash: string) => void;
  recreate: () => void;
  reset: () => void;
  set: (props: {
    className: string;
    propertyKey: string;
    value: unknown;
    mediaQuery?: string;
    isMq?: boolean;
  }) => void;
  getStyles: () => string;
  batch: <T>(run: () => T) => T;
  batchDepth: number;
}
interface Listener {
  addListeners: (dependencies: number[], listener: () => void) => () => void;
  emitChanges: (dependencies: number[]) => void;
}
interface Runtime {
  getTheme: (
    name: string,
    cssVars?: boolean,
  ) => { fontSize: { content: number }; shape: { tabHeight: number } };
  updateTheme: (name: string, updater: (theme: object) => object) => void;
}
interface ShadowRegistry {
  setScopedTheme: (theme?: string) => void;
  getScopedTheme: () => string | undefined;
  hasScopedTheme: (theme: string) => boolean;
  addStyles: (styles: object[]) => { hash: string };
}
let CSSState: new (services: unknown) => Stylesheet;
let UnistylesListener: new (services: unknown) => Listener;
let UnistylesRegistry: new (services: unknown) => { css: Stylesheet };
let UnistylesRuntime: new (services: unknown) => Runtime;
let UnistylesShadowRegistry: new (services: unknown) => ShadowRegistry;

beforeAll(async () => {
  // The web entry first: its modules import each other in a cycle that only resolves from there.
  await import(path.join(packageRoot, "lib/module/web/index.js"));
  ({ CSSState } = await import(path.join(packageRoot, "lib/module/web/css/state.js")));
  ({ UnistylesListener } = await import(path.join(packageRoot, "lib/module/web/listener.js")));
  ({ UnistylesRegistry } = await import(path.join(packageRoot, "lib/module/web/registry.js")));
  ({ UnistylesRuntime } = await import(path.join(packageRoot, "lib/module/web/runtime.js")));
  ({ UnistylesShadowRegistry } = await import(
    path.join(packageRoot, "lib/module/web/shadowRegistry.js")
  ));
});

const THEME = 0;
const COMPONENTS = 40;

function createStylesheet() {
  let rebuilds = 0;
  const styleTag = {} as { innerText: string };
  Object.defineProperty(styleTag, "innerText", {
    set: () => {
      rebuilds += 1;
    },
  });
  // The stylesheet attaches to a style tag only in a browser, so give it one to write to.
  vi.stubGlobal("window", {});
  vi.stubGlobal("document", { getElementById: () => styleTag });
  const services = { runtime: { miniRuntime: {} } } as Record<string, unknown>;
  const css = new CSSState(services);
  vi.unstubAllGlobals();
  services.registry = { css };
  const listener = new UnistylesListener(services);
  return { css, listener, rebuilds: () => rebuilds };
}

describe("Unistyles web theme changes (#609)", () => {
  // A theme or breakpoint change restyles every mounted component inside one emit. The
  // stock library rebuilt the whole sheet per component, which froze a resize for seconds.
  it("rebuilds the stylesheet once per emit, even when a subscriber throws", () => {
    const { css, listener, rebuilds } = createStylesheet();
    for (let index = 0; index < COMPONENTS; index += 1) {
      listener.addListeners([THEME], () => css.add(`style-${index}`, { color: "red" }));
    }
    listener.emitChanges([THEME]);
    expect(rebuilds()).toBe(1);
    expect(css.getStyles()).toContain(`style-${COMPONENTS - 1}`);

    listener.addListeners([THEME], () => {
      throw new Error("subscriber failed");
    });
    expect(() => listener.emitChanges([THEME])).toThrow("subscriber failed");
    expect(rebuilds()).toBe(2);
    expect(css.batchDepth).toBe(0);
  });

  // Restyling reads the CSS-variable copy of the theme. The stock library refreshed that copy
  // after notifying, so an in-place update of the active theme restyled numeric tokens (sizes)
  // from the previous values, one update behind.
  it("lets subscribers read an in-place theme update while it is announced", () => {
    const { css, listener } = createStylesheet();
    // A plugin theme switch in the same slot replaces its shape the same way.
    const before = { fontSize: { content: 15 }, shape: { tabHeight: 28 } };
    const state = {
      themes: new Map([["active", before]]),
      cssThemes: new Map([["active", before]]),
      CSSVars: true,
      themeName: "active",
    };
    const runtime = new UnistylesRuntime({ state, listener, registry: { css } });
    const seen: Array<[number, number]> = [];
    listener.addListeners([THEME], () => {
      const theme = runtime.getTheme("active", true);
      seen.push([theme.fontSize.content, theme.shape.tabHeight]);
    });

    runtime.updateTheme("active", (theme) => ({
      ...theme,
      fontSize: { content: 14 },
      shape: { tabHeight: 32 },
    }));

    expect(seen).toEqual([[14, 32]]);
  });

  it("skips subscriber restyling when updating an inactive theme while still refreshing its CSS vars", () => {
    const { css, listener } = createStylesheet();
    const dark = { fontSize: { content: 15 }, shape: { tabHeight: 28 } };
    const light = { fontSize: { content: 15 }, shape: { tabHeight: 28 } };
    const state = {
      themes: new Map([
        ["dark", dark],
        ["light", light],
      ]),
      cssThemes: new Map([
        ["dark", dark],
        ["light", light],
      ]),
      CSSVars: true,
      themeName: "dark",
      hasAdaptiveThemes: false,
    };
    const runtime = new UnistylesRuntime({ state, listener, registry: { css } });
    let emits = 0;
    listener.addListeners([THEME], () => {
      emits += 1;
    });

    runtime.updateTheme("light", (theme) => ({
      ...theme,
      colors: { bg: "#ffffff" },
    }));
    expect(emits).toBe(0);
    expect(css.getStyles()).toContain(":root.light{--colors-bg:#ffffff;}");

    runtime.updateTheme("dark", (theme) => ({
      ...theme,
      colors: { bg: "#000000" },
    }));
    expect(emits).toBe(1);
    expect(css.getStyles()).toContain(":root.dark{--colors-bg:#000000;}");

    // Adaptive mode uses both light and dark, so updating either must notify subscribers.
    state.hasAdaptiveThemes = true;
    runtime.updateTheme("light", (theme) => ({
      ...theme,
      colors: { bg: "#f5f5f5" },
    }));
    expect(emits).toBe(2);
  });

  it("notifies subscribers when a theme with a mounted scoped consumer is updated", () => {
    const { css, listener } = createStylesheet();
    const dark = { fontSize: { content: 15 }, shape: { tabHeight: 28 } };
    const light = { fontSize: { content: 18 }, shape: { tabHeight: 28 } };
    const pureBlack = { fontSize: { content: 15 }, shape: { tabHeight: 28 } };
    const state = {
      themes: new Map([
        ["dark", dark],
        ["light", light],
        ["pure-black", pureBlack],
      ]),
      cssThemes: new Map([
        ["dark", dark],
        ["light", light],
        ["pure-black", pureBlack],
      ]),
      CSSVars: true,
      themeName: "dark",
      hasAdaptiveThemes: false,
    };
    const services = { state, listener, registry: { css } } as Record<string, unknown>;
    const shadowRegistry = new UnistylesShadowRegistry(services);
    services.shadowRegistry = shadowRegistry;
    const runtime = new UnistylesRuntime(services);
    let emits = 0;
    listener.addListeners([THEME], () => {
      emits += 1;
    });

    // Simulate a mounted ScopedTheme("light") render pass that clears the active scope after capture.
    shadowRegistry.setScopedTheme("light");
    shadowRegistry.setScopedTheme(undefined);

    // Updating the scoped theme must still notify subscribers even while global theme is dark.
    runtime.updateTheme("light", (theme) => ({
      ...theme,
      fontSize: { content: 24 },
    }));
    expect(emits).toBe(1);

    // An unused inactive theme without scoped consumers still skips subscriber restyling.
    runtime.updateTheme("pure-black", (theme) => ({
      ...theme,
      fontSize: { content: 16 },
    }));
    expect(emits).toBe(1);
  });

  it("keeps combined styles at their own text size, drawn before or after a size change", () => {
    const theme = { fontSize: { sm: 13, base: 15 } };
    const sheet = ({ fontSize }: typeof theme) => ({
      sm: { fontSize: fontSize.sm, uni__dependencies: [THEME] },
      base: { fontSize: fontSize.base, uni__dependencies: [THEME] },
      padded: { padding: 4, uni__dependencies: [THEME] },
    });
    const style = (key: string) => ({
      unistyles_test: Object.defineProperties(
        {},
        { __uni__key: { value: key }, __uni__stylesheet: { value: sheet } },
      ),
    });
    const services = {
      runtime: { miniRuntime: {}, getTheme: () => theme },
      state: { CSSVars: false },
    } as Record<string, unknown>;
    const listener = new UnistylesListener(services);
    const registry = new UnistylesRegistry(services);
    Object.assign(services, { listener, registry });
    const shadowRegistry = new UnistylesShadowRegistry(services);
    const textSize = ({ hash }: { hash: string }) =>
      new RegExp(`\\.${hash}\\s*\\{[^}]*font-size:\\s*(\\d+)`).exec(registry.css.getStyles())?.[1];

    const before = shadowRegistry.addStyles([style("base"), style("padded")]);
    // The small size becomes what the base size was, so both styles have held the same values.
    theme.fontSize = { sm: 15, base: 18 };
    listener.emitChanges([THEME]);
    const after = shadowRegistry.addStyles([style("sm"), style("padded")]);

    expect(textSize(before)).toBe("18");
    expect(textSize(after)).toBe("15");
  });
});

interface FakeCSSRule {
  cssText: string;
}

function createFakeSheetStylesheet() {
  let innerTextWrites = 0;
  let insertCount = 0;
  let deleteCount = 0;
  const rules: FakeCSSRule[] = [];
  const sheet = {
    get cssRules() {
      return rules;
    },
    insertRule(rule: string, index = 0) {
      if (rule.includes("::-invalid-vendor")) {
        throw new Error("SyntaxError: invalid selector");
      }
      if (index < 0 || index > rules.length) {
        throw new RangeError(`IndexSizeError: ${index} out of ${rules.length}`);
      }
      insertCount += 1;
      rules.splice(index, 0, { cssText: rule });
      return index;
    },
    deleteRule(index: number) {
      if (index < 0 || index >= rules.length) {
        throw new RangeError(`IndexSizeError: ${index} out of ${rules.length}`);
      }
      deleteCount += 1;
      rules.splice(index, 1);
    },
  };
  let textContent = "";
  const styleTag: Record<string, unknown> = { sheet };
  Object.defineProperty(styleTag, "innerText", {
    get: () => textContent,
    set: (value: string) => {
      innerTextWrites += 1;
      textContent = value;
    },
  });
  Object.defineProperty(styleTag, "textContent", {
    get: () => textContent,
    set: (value: string) => {
      textContent = value;
      if (value === "") {
        rules.length = 0;
      }
    },
  });

  vi.stubGlobal("window", {});
  vi.stubGlobal("document", { getElementById: () => styleTag });
  const services = {
    runtime: {
      miniRuntime: {},
      breakpoints: { xs: 0, md: 768 },
    },
  } as Record<string, unknown>;
  const css = new CSSState(services);
  vi.unstubAllGlobals();
  services.registry = { css };
  const listener = new UnistylesListener(services);

  return {
    css,
    listener,
    rules,
    sheet,
    styleTag,
    innerTextWrites: () => innerTextWrites,
    insertCount: () => insertCount,
    deleteCount: () => deleteCount,
  };
}

describe("Unistyles web incremental CSSOM insertion", () => {
  it("inserts mounted component rules incrementally without rewriting innerText", () => {
    const { css, rules, innerTextWrites, insertCount } = createFakeSheetStylesheet();
    css.addTheme("dark", { colors: { bg: "#111111" } });

    const count = 200;
    for (let index = 0; index < count; index += 1) {
      css.add(`unistyles_m_${index}`, { color: "red", padding: index });
    }

    expect(innerTextWrites()).toBe(0);
    // 2 theme rules (`media dark` + `dark`) + 200 class rules inserted once each.
    expect(insertCount()).toBe(count + 2);
    expect(rules).toHaveLength(count + 2);
    expect(rules[0]?.cssText).toContain("@media (prefers-color-scheme: dark)");
    expect(rules[1]?.cssText).toContain(":root.dark{");
    expect(rules[rules.length - 1]?.cssText).toBe(
      `.unistyles_m_${count - 1}{color:red;padding:${count - 1}px;}`,
    );
  });

  it("preserves exact getStyles() bucket cascade order across media-before-plain, overlapping media groups, and mq", () => {
    const { css, rules, innerTextWrites } = createFakeSheetStylesheet();
    css.addTheme("dark", { colors: { bg: "#111" } });
    css.set({
      className: "mq_first",
      propertyKey: "color",
      value: "purple",
      mediaQuery: "@media (min-width: 900px)",
      isMq: true,
    });
    // Insert media bucket A first, then plain ("") bucket, then media bucket B,
    // then add a second rule A2 back into bucket A (must stay inside A ahead of plain and B).
    css.set({
      className: "a1",
      propertyKey: "padding",
      value: "20px",
      mediaQuery: "@media (min-width: 768px)",
    });
    css.recreate();

    css.add("plain_after_md", { paddingLeft: 4 });
    css.set({
      className: "b1",
      propertyKey: "color",
      value: "green",
      mediaQuery: "@media (min-width: 600px)",
    });
    css.recreate();

    css.set({
      className: "a2",
      propertyKey: "color",
      value: "blue",
      mediaQuery: "@media (min-width: 768px)",
    });
    css.addTheme("light", { colors: { bg: "#fff" } });
    css.recreate();

    expect(innerTextWrites()).toBe(0);
    const texts = rules.map((r) => r.cssText);
    const darkThemeIdx = texts.findIndex((t) => t.startsWith(":root.dark{"));
    const lightThemeIdx = texts.findIndex((t) => t.startsWith(":root.light{"));
    const a1Idx = texts.findIndex((t) => t.includes(".a1{"));
    const a2Idx = texts.findIndex((t) => t.includes(".a2{"));
    const plainIdx = texts.findIndex((t) => t.startsWith(".plain_after_md{"));
    const b1Idx = texts.findIndex((t) => t.includes(".b1{"));
    const mqIdx = texts.findIndex((t) => t.includes(".mq_first{"));

    expect(darkThemeIdx).toBeGreaterThanOrEqual(0);
    expect(lightThemeIdx).toBeGreaterThan(darkThemeIdx);
    // Exact getStyles() order: themes < A (a1, a2) < plain ("") < B (b1) < mq
    expect(a1Idx).toBeGreaterThan(lightThemeIdx);
    expect(a2Idx).toBe(a1Idx + 1);
    expect(plainIdx).toBeGreaterThan(a2Idx);
    expect(b1Idx).toBeGreaterThan(plainIdx);
    expect(mqIdx).toBeGreaterThan(b1Idx);
  });

  it("updates themes and existing rules in place without rebuilding the sheet", () => {
    const { css, rules, innerTextWrites, deleteCount } = createFakeSheetStylesheet();
    css.addTheme("dark", { colors: { bg: "#111" } });
    css.add("card_a", { color: "red" });
    css.add("card_b", { color: "blue" });

    const beforeDeletes = deleteCount();
    css.addTheme("dark", { colors: { bg: "#222" } });
    css.recreate();

    expect(innerTextWrites()).toBe(0);
    expect(deleteCount()).toBe(beforeDeletes + 2);
    expect(rules.some((r) => r.cssText === ":root.dark{--colors-bg:#222;}")).toBe(true);
    expect(rules.some((r) => r.cssText === ":root.dark{--colors-bg:#111;}")).toBe(false);
    expect(rules.some((r) => r.cssText === ".card_a{color:red;}")).toBe(true);
  });

  it("removes deleted classes via deleteRule on microtask and moves a same-tick re-add to bucket end", async () => {
    const { css, rules, innerTextWrites } = createFakeSheetStylesheet();
    css.add("first_class", { color: "red" });
    css.add("second_class", { color: "blue" });
    css.add("temp_a", { color: "orange" });

    css.remove("temp_a");
    css.remove("first_class");
    // Re-add before the removal microtask runs: rule must survive AND move after second_class
    // to match Map.delete + Map.set order in getStyles().
    css.add("first_class", { color: "green" });

    await Promise.resolve();
    expect(innerTextWrites()).toBe(0);
    expect(rules.some((r) => r.cssText.includes(".temp_a"))).toBe(false);
    const secondIdx = rules.findIndex((r) => r.cssText === ".second_class{color:blue;}");
    const firstIdx = rules.findIndex((r) => r.cssText === ".first_class{color:green;}");
    expect(secondIdx).toBeGreaterThanOrEqual(0);
    expect(firstIdx).toBeGreaterThan(secondIdx);
  });

  it("clears non-theme rules on reset, survives invalid rules, and recovers from count, same-count, and sheet drift", () => {
    const { css, rules, styleTag, innerTextWrites } = createFakeSheetStylesheet();
    css.addTheme("dark", { colors: { bg: "#111" } });
    css.add("valid_one", { color: "red" });

    // Invalid vendor selector rejected by insertRule must not throw or corrupt index counts.
    css.set({ className: "bad::-invalid-vendor", propertyKey: "border", value: "0" });
    expect(() => css.recreate()).not.toThrow();
    css.add("valid_two", { color: "blue" });
    expect(rules.some((r) => r.cssText === ".valid_two{color:blue;}")).toBe(true);

    // 1) Count-change external drift: self-heal cleanly on next mutation.
    rules.pop();
    css.add("valid_three", { color: "green" });
    expect(rules.some((r) => r.cssText === ".valid_one{color:red;}")).toBe(true);
    expect(rules.some((r) => r.cssText === ".valid_three{color:green;}")).toBe(true);

    // 2) Same-count boundary replacement (index 0): detected on next unrelated add.
    rules[0] = { cssText: ".foreign_boundary{color:magenta;}" };
    css.add("valid_four", { color: "teal" });
    expect(rules.some((r) => r.cssText.includes(".foreign_boundary"))).toBe(false);
    expect(rules[0]?.cssText).toContain("@media (prefers-color-scheme: dark)");
    expect(rules.some((r) => r.cssText === ".valid_four{color:teal;}")).toBe(true);

    // 3) Same-count interior replacement: detected when that managed rule is updated.
    const interiorIdx = rules.findIndex((r) => r.cssText === ".valid_two{color:blue;}");
    expect(interiorIdx).toBeGreaterThan(0);
    expect(interiorIdx).toBeLessThan(rules.length - 1);
    rules[interiorIdx] = { cssText: ".foreign_interior{color:yellow;}" };
    css.add("valid_two", { color: "navy" });
    expect(rules.some((r) => r.cssText.includes(".foreign_interior"))).toBe(false);
    expect(rules.some((r) => r.cssText === ".valid_two{color:navy;}")).toBe(true);

    // 4) Sheet instance replacement (same length): detected via attachedSheet identity check.
    const replacementRules: FakeCSSRule[] = rules.map(() => ({
      cssText: ".foreign_sheet{color:pink;}",
    }));
    styleTag.sheet = {
      get cssRules() {
        return replacementRules;
      },
      insertRule(rule: string, index = 0) {
        replacementRules.splice(index, 0, { cssText: rule });
        return index;
      },
      deleteRule(index: number) {
        replacementRules.splice(index, 1);
      },
    };
    css.add("valid_five", { color: "purple" });
    expect(replacementRules.some((r) => r.cssText.includes(".foreign_sheet"))).toBe(false);
    expect(replacementRules.some((r) => r.cssText === ".valid_five{color:purple;}")).toBe(true);

    css.reset();
    expect(innerTextWrites()).toBe(0);
    expect(replacementRules.some((r) => r.cssText.includes(".valid_"))).toBe(false);
    expect(replacementRules.some((r) => r.cssText.includes(":root.dark{"))).toBe(true);
  });
});
