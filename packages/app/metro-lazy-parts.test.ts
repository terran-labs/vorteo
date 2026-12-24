import { createRequire } from "node:module";
import { expect, it } from "vitest";

const { withLeanLazyParts } = createRequire(import.meta.url)("./metro-lazy-parts.cjs");

const web = { dev: true, platform: "web" };
const page = { modulesOnly: false, runModule: true, includeAsyncPaths: true };
const part = { modulesOnly: true, runModule: false, includeAsyncPaths: true };

/** A graph of these modules, asked for by the last one. */
function graphOf(paths: string[], transformOptions: object = web) {
  return {
    transformOptions,
    entryPoints: new Set(paths.slice(-1)),
    dependencies: new Map(paths.map((path) => [path, { path }])),
  };
}

function server() {
  const written = withLeanLazyParts(
    (
      _entry: string,
      _pre: unknown[],
      graph: ReturnType<typeof graphOf>,
      options: { sourceMapUrl?: string },
    ) => [...graph.dependencies.keys(), ...(options.sourceMapUrl ? [options.sourceMapUrl] : [])],
  );
  return (graph: ReturnType<typeof graphOf>, options: object) =>
    written("entry", [], graph, options);
}

it("leaves out only modules that every page from this server holds", () => {
  const write = server();
  const terminal = graphOf(["app", "button", "xterm"]);
  // An old tab after a restart asks before this server has built the page.
  expect(write(terminal, part)).toEqual(["app", "button", "xterm"]);

  const main = graphOf(["app", "button"]);
  expect(write(main, page)).toEqual(["app", "button"]);
  expect(write(terminal, part)).toEqual(["xterm"]);
  // Metro's source map covers the whole graph, so only a whole part may point to one.
  const mapped = { ...part, sourceMapUrl: "part.map" };
  expect(write(terminal, mapped)).toEqual(["xterm"]);
  expect(server()(terminal, mapped)).toEqual(["app", "button", "xterm", "part.map"]);
  expect([...terminal.dependencies.keys()]).toEqual(["app", "button", "xterm"]);

  // An edit took one module out of the page and put another in. A tab may have missed either.
  main.dependencies.delete("button");
  main.dependencies.set("menu", { path: "menu" });
  expect(write(main, page)).toEqual(["app", "menu"]);
  expect(write(graphOf(["app", "button", "menu", "xterm"]), part)).toEqual([
    "button",
    "menu",
    "xterm",
  ]);
});

it("writes the module it was asked for, also when the page holds it", () => {
  const write = server();
  write(graphOf(["app", "button"]), page);
  // `live-dev served` compares this answer with one for a probe, which no page was built with.
  const probe = graphOf(["button"], { ...web, customTransformOptions: { vorteoProbe: "1" } });
  expect(write(graphOf(["button"]), part)).toEqual(write(probe, part));
});

it("writes production bundles, native bundles and other pages' parts whole", () => {
  const write = server();
  write(graphOf(["app"]), page);
  for (const options of [
    { ...web, dev: false },
    { ...web, platform: "ios" },
    { ...web, minify: true },
  ])
    expect(write(graphOf(["app", "xterm"], options), part)).toEqual(["app", "xterm"]);
});
