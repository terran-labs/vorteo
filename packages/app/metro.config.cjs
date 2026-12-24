const { getDefaultConfig } = require("expo/metro-config");
const { resolve } = require("metro-resolver");
const { FileStore } = require("metro-cache");
const path = require("path");
const { createHash } = require("node:crypto");
const { withLeanLazyParts } = require("./metro-lazy-parts.cjs");

const projectRoot = __dirname;
const appNodeModulesRoot = path.resolve(projectRoot, "node_modules");
const appSrcRoot = path.resolve(projectRoot, "src");
const isWatchdogBuild = process.env.PASEO_WATCHDOG_BUILD === "1";
const isFdroidBuild = process.env.PASEO_FDROID_BUILD === "1";
const fdroidModuleOverrides = {
  "expo-camera": path.resolve(appSrcRoot, "fdroid/expo-camera.tsx"),
  "expo-notifications": path.resolve(appSrcRoot, "fdroid/expo-notifications.ts"),
};
const customWebPlatform = (process.env.PASEO_WEB_PLATFORM ?? "")
  .trim()
  .replace(/^\./, "")
  .toLowerCase();

const config = getDefaultConfig(projectRoot);
// Native exports reset Metro's cache. Give concurrent builds their own directory.
if (process.env.PASEO_METRO_CACHE_DIRECTORY) {
  config.cacheStores = [
    new FileStore({ root: path.resolve(process.env.PASEO_METRO_CACHE_DIRECTORY) }),
  ];
}
const approvedExport = process.env.PASEO_APPROVED_HOST_WEB_EXPORT === "1";
// Expo inlines its public manifest. Other exports still carry their build identity there.
const manifestKey = approvedExport
  ? "approved-host-web"
  : createHash("sha256")
      .update(
        JSON.stringify(
          require("expo/config").getConfig(projectRoot, {
            isPublicConfig: true,
            skipSDKVersionRequirement: true,
          }).exp,
        ),
      )
      .digest("hex");
config.cacheVersion = [
  config.cacheVersion,
  "vorton",
  isWatchdogBuild ? "watchdog" : "standard",
  isFdroidBuild ? "fdroid" : "play",
  customWebPlatform,
  manifestKey,
].join(":");
config.serializer.customSerializer = withLeanLazyParts(config.serializer.customSerializer);
const defaultResolveRequest = config.resolver.resolveRequest ?? resolve;
// Supplies the release notes module's text at bundle time; see the transformer for why.
config.transformer.babelTransformerPath = require.resolve("./metro-babel-transformer.cjs");

// Keep app exports deterministic across dev machines and CI. Metro's Watchman
// crawler behavior depends on the host Watchman build/capabilities, while the
// node crawler is the path used when Watchman is absent.
config.resolver.useWatchman = false;

const escapedAppSrcRoot = appSrcRoot
  .split(path.sep)
  .map((segment) => segment.replace(/[|\\{}()[\]^$+*?.]/g, "\\$&"))
  .join("[\\\\/]");
const pathSeparatorPattern = "[\\\\/]";

config.resolver.extraNodeModules = {
  ...config.resolver.extraNodeModules,
  react: path.join(appNodeModulesRoot, "react"),
  "react-dom": path.join(appNodeModulesRoot, "react-dom"),
  "react/jsx-runtime": path.join(appNodeModulesRoot, "react/jsx-runtime"),
  "react/jsx-dev-runtime": path.join(appNodeModulesRoot, "react/jsx-dev-runtime"),
};
// Daemon build assets are not app inputs. Keep shell assets out of Metro's watcher.
const escapedServerDistRoot = path
  .resolve(projectRoot, "../server/dist")
  .split(path.sep)
  .map((segment) => segment.replace(/[|\\{}()[\]^$+*?.]/g, "\\$&"))
  .join("[\\\\/]");
config.resolver.blockList = new RegExp(
  `(^${escapedServerDistRoot}(${pathSeparatorPattern}.*)?$|^${escapedAppSrcRoot}${pathSeparatorPattern}.*\\.(test|spec)\\.(ts|tsx)$|${pathSeparatorPattern}__tests__${pathSeparatorPattern}.*)$`,
);

function isLocalModuleImport(moduleName) {
  return (
    moduleName.startsWith("./") ||
    moduleName.startsWith("../") ||
    moduleName.startsWith("@/") ||
    path.isAbsolute(moduleName)
  );
}

function resolveWithCustomWebOverlay(context, moduleName, platform) {
  const shouldResolveCustomWebVariant =
    platform === "web" &&
    customWebPlatform.length > 0 &&
    customWebPlatform !== "web" &&
    isLocalModuleImport(moduleName);

  if (shouldResolveCustomWebVariant) {
    const overlayContext = {
      ...context,
      // Resolve only "<custom-platform>.<ext>" variants in overlay mode.
      sourceExts: context.sourceExts.map((ext) => `${customWebPlatform}.${ext}`),
      preferNativePlatform: false,
    };

    try {
      return defaultResolveRequest(overlayContext, moduleName, null);
    } catch {
      // Ignore overlay misses and continue with normal web resolution.
    }
  }

  return defaultResolveRequest(context, moduleName, platform);
}

// The app renders Markdown with math off (`latexMath: false`; `enableMath: false` in
// package.json), yet the web renderer's KaTeX loader holds a literal `require("katex")`.
// Resolve it to an empty module there: the loader then reports KaTeX as missing and skips
// math, and the web bundle drops KaTeX.
const enrichedMarkdownPath = /[/\\]react-native-enriched-markdown[/\\]/;
function isUnusedWebKatex(context, moduleName, platform) {
  return (
    platform === "web" &&
    moduleName === "katex" &&
    enrichedMarkdownPath.test(context.originModulePath)
  );
}

config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (isUnusedWebKatex(context, moduleName, platform)) {
    return { type: "empty" };
  }
  if (
    isWatchdogBuild &&
    platform === "android" &&
    /[/\\]Renderer[/\\]shims[/\\]/.test(context.originModulePath) &&
    /implementations\/(ReactFabric|ReactNativeRenderer)-prod$/.test(moduleName)
  ) {
    return defaultResolveRequest(context, moduleName.replace(/-prod$/, "-profiling"), platform);
  }
  if (isFdroidBuild && platform === "android" && fdroidModuleOverrides[moduleName]) {
    return resolveWithCustomWebOverlay(context, fdroidModuleOverrides[moduleName], platform);
  }

  return resolveWithCustomWebOverlay(context, moduleName, platform);
};

if (process.env.PASEO_SERVE_SIM_PREVIEW === "1") {
  const { simMiddleware } = require("serve-sim/middleware");
  const originalEnhanceMiddleware = config.server?.enhanceMiddleware;
  config.server = config.server ?? {};
  config.server.enhanceMiddleware = (metroMiddleware, server) => {
    const middleware = originalEnhanceMiddleware
      ? originalEnhanceMiddleware(metroMiddleware, server)
      : metroMiddleware;
    const serveSimulator = simMiddleware({
      basePath: "/.sim",
      device: process.env.PASEO_SERVE_SIM_DEVICE_UDID,
    });
    return (req, res, next) => {
      serveSimulator(req, res, (error) => {
        if (error) {
          if (next) {
            next(error);
            return;
          }
          throw error;
        }
        middleware(req, res, next);
      });
    };
  };
}

module.exports = config;
