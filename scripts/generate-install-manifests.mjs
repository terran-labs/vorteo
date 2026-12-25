// Writes the install manifests: for each built-in theme's canvas colour, and for the default the
// page links, a normal and a full-screen copy. Android paints the navigation bar area of an
// installed app with the manifest's colour, so each theme needs a file of its own. Everything else
// in a file, `id` above all, matches the default, so an installed app stays the same app.
//
//   node scripts/generate-install-manifests.mjs           write the files and the page's table
//   node scripts/generate-install-manifests.mjs --check   fail when a theme colour has changed since
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = path.join(root, "packages/app/public");
const page = path.join(publicDir, "index.html");
const TABLE = /(\/\/ install-manifests:start\n)([\s\S]*?)(\s*\/\/ install-manifests:end)/;

/**
 * Writes one manifest under a name that hashes its bytes, and returns the hash. A published name
 * keeps its bytes for good: files from earlier colours stay, since installed apps still ask.
 */
export function writeInstallManifest(manifest, { check = false } = {}) {
  // Format before choosing the URL so the hash covers exactly what gets published.
  const bytes = execFileSync(
    path.join(root, "node_modules/.bin/oxfmt"),
    ["--stdin-filepath", "packages/app/public/manifest-vorteo.json"],
    { cwd: root, input: JSON.stringify(manifest) },
  );
  const hash = crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 12);
  const name = `manifest-vorteo-${hash}.json`;
  const file = path.join(publicDir, name);
  if (fs.existsSync(file)) {
    if (!fs.readFileSync(file).equals(bytes)) throw new Error(`Manifest URL collision: ${name}`);
  } else if (check) {
    throw new Error(`Missing ${name}. Run node scripts/generate-install-manifests.mjs`);
  } else {
    fs.writeFileSync(file, bytes, { flag: "wx" });
  }
  return hash;
}

/** The canvas colour of every registered theme and every built-in plugin's theme, from source. */
async function themeCanvases() {
  const pluginThemes = fs
    .readdirSync(path.join(root, "plugins"))
    .map((plugin) => path.join(root, "plugins", plugin, "client/themes.ts"))
    .filter((file) => fs.existsSync(file));
  const { outputFiles } = await build({
    stdin: {
      contents: [
        `export { REGISTERED_THEMES } from "@/styles/theme";`,
        ...pluginThemes.map((file, i) => `export * as plugin${i} from ${JSON.stringify(file)};`),
      ].join("\n"),
      resolveDir: path.join(root, "packages/app"),
      sourcefile: "packages/app/install-manifest-themes.ts",
      loader: "ts",
    },
    tsconfig: path.join(root, "packages/app/tsconfig.json"),
    absWorkingDir: root,
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    // Read the highlight package from source, so no build has to run first.
    conditions: ["source"],
    plugins: [
      {
        name: "react-native-platform",
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^react-native$/ }, () => ({
            path: "react-native",
            namespace: "platform",
          }));
          pluginBuild.onLoad({ filter: /.*/, namespace: "platform" }, () => ({
            contents: `export const Platform = { OS: "web", select: (o) => o.web ?? o.default };`,
          }));
        },
      },
    ],
  });
  const source = Buffer.from(outputFiles[0].contents).toString("base64");
  const { REGISTERED_THEMES, ...plugins } = await import(`data:text/javascript;base64,${source}`);
  const canvases = Object.values(REGISTERED_THEMES).map((theme) => theme.colors.surface0);
  for (const module of Object.values(plugins)) {
    // Each built-in plugin exports a list of { theme }, whose background becomes the canvas.
    for (const { theme } of Object.values(module).filter(Array.isArray).flat()) {
      canvases.push(theme.colors.background);
    }
  }
  const unique = [...new Set(canvases.map((color) => color.toLowerCase()))];
  for (const color of unique) {
    if (!/^#[0-9a-f]{6}$/.test(color)) throw new Error(`Not an opaque six-digit colour: ${color}`);
  }
  return unique;
}

export async function generateInstallManifests({ check = false } = {}) {
  const html = fs.readFileSync(page, "utf8");
  const linked = /<link rel="manifest" href="\/([^"]+\.json)"/.exec(html)[1];
  const base = JSON.parse(fs.readFileSync(path.join(publicDir, linked), "utf8"));
  const pair = (manifest) => [
    writeInstallManifest(manifest, { check }),
    writeInstallManifest({ ...manifest, display: "fullscreen" }, { check }),
  ];
  const table = { default: pair(base) };
  for (const color of await themeCanvases()) {
    table[color] = pair({ ...base, theme_color: color, background_color: color });
  }
  const current = TABLE.exec(html);
  if (!current) throw new Error("index.html has no install-manifests table");
  if (check) {
    const listed = new Function(`${current[2]}; return INSTALL_MANIFESTS;`)();
    if (JSON.stringify(listed) !== JSON.stringify(table)) {
      throw new Error("Themes changed. Run node scripts/generate-install-manifests.mjs");
    }
    return table;
  }
  const code = `var INSTALL_MANIFESTS = ${JSON.stringify(table)};`;
  fs.writeFileSync(
    page,
    html.replace(TABLE, (_, start, _table, end) => `${start}${code}${end}`),
  );
  execFileSync("npm", ["run", "format:files", "--", path.relative(root, page)], {
    cwd: root,
    stdio: "inherit",
  });
  return table;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const table = await generateInstallManifests({ check: process.argv.includes("--check") });
  console.log(`Install manifests: ${Object.keys(table).join(", ")}`);
}
