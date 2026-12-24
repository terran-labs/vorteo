/**
 * Metro's development server writes a lazily loaded part with every module the part can reach,
 * although the page already holds nearly all of them: the first terminal fetched and evaluated
 * 20 MB to gain 1.5 MB of new code. This serializer leaves out what the page already has.
 *
 * Only modules of the server's first page build that are still in the page count as already there.
 * Every tab this server process served has those; a module a later edit added may be missing from
 * a tab that lost its Fast Refresh connection, so it stays in the part. A server that has not
 * built the page yet writes whole parts.
 *
 * The module a part was asked for always stays in: `live-dev served` asks for one module at a time
 * to compare it with the file on disk (scripts/lib/live-dev-served.mjs).
 */
function withLeanLazyParts(serialize) {
  const pages = new Map();
  return (entryPoint, preModules, graph, options) => {
    const { dev, platform } = graph.transformOptions;
    if (!dev || platform !== "web" || !options.includeAsyncPaths) {
      return serialize(entryPoint, preModules, graph, options);
    }
    const key = JSON.stringify(graph.transformOptions);
    const page = pages.get(key);
    if (options.runModule) {
      // Fast Refresh updates this graph in place, so one reference stays current.
      if (!options.modulesOnly) {
        pages.set(key, { graph, first: page?.first ?? new Set(graph.dependencies.keys()) });
      }
      return serialize(entryPoint, preModules, graph, options);
    }
    if (!page || !options.modulesOnly) return serialize(entryPoint, preModules, graph, options);
    const dependencies = new Map(
      [...graph.dependencies].filter(
        ([path]) =>
          graph.entryPoints.has(path) ||
          !(page.first.has(path) && page.graph.dependencies.has(path)),
      ),
    );
    // Metro makes the source map from the whole graph, so it would name wrong files here.
    return serialize(
      entryPoint,
      preModules,
      { ...graph, dependencies },
      { ...options, sourceMapUrl: undefined },
    );
  };
}

module.exports = { withLeanLazyParts };
