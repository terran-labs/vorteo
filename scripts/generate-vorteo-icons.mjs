// The approved raster masters preserve the signature's contours and hidden turn.
// Requires ImageMagick and Potrace; macOS iconutil builds the native .icns container.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { generateInstallManifests, writeInstallManifest } from "./generate-install-manifests.mjs";
import { renderMarkSources, shadingOverlay } from "./vorteo-logo-shading.mjs";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const brand = path.join(root, "packages/app/assets/brand");
const white = path.join(brand, "vorteo-white.png");
const color = path.join(brand, "vorteo-color.png");
const dark = path.join(brand, "vorteo-dark.png");
const hash = crypto.createHash("sha256").update(fs.readFileSync(white)).digest("hex").slice(0, 12);
// A master's raw pixels run far past Node's 1 MB default.
const magick = (...args) =>
  execFileSync("magick", args, { cwd: root, maxBuffer: 64 * 1024 * 1024 });
function png(source, target, size, background = "none", badge) {
  // Existing content-addressed public URLs must retain their original bytes.
  if (target.startsWith("packages/app/public/") && fs.existsSync(path.join(root, target))) return;
  magick(
    source,
    "-background",
    background,
    "-alpha",
    background === "none" ? "on" : "remove",
    "-resize",
    `${size}x${size}`,
    ...(badge
      ? [
          "-fill",
          badge,
          "-stroke",
          background === "none" ? "#202125" : background,
          "-strokewidth",
          String(size * 0.035),
          "-draw",
          `circle ${size * 0.82},${size * 0.82} ${size * 0.98},${size * 0.82}`,
        ]
      : []),
    target,
  );
}
function svg(source, background, badge) {
  const data = fs.readFileSync(source).toString("base64");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="640" viewBox="0 0 640 640">${background ? `<rect width="640" height="640" rx="140" fill="${background}"/>` : ""}<image width="640" height="640" href="data:image/png;base64,${data}"/>${badge ? `<circle cx="525" cy="525" r="100" fill="${badge}" stroke="${background || "#202125"}" stroke-width="22"/>` : ""}</svg>\n`;
}
const images = "packages/app/assets/images";
for (const name of ["icon", "favicon"])
  png(white, `${images}/${name}.png`, name === "icon" ? 1024 : 256, "#52535b");
png(color, `${images}/splash-icon.png`, 512);
png(white, `${images}/notification-icon.png`, 512);
png(white, `${images}/android-icon-foreground.png`, 1024);
for (const scheme of ["light", "dark"]) {
  const bg = scheme === "dark" ? "#202125" : "#f6f6f7";
  const source = scheme === "dark" ? white : dark;
  for (const [suffix, badge] of [
    ["", null],
    ["-running", "#3b82f6"],
    ["-attention", "#ef4444"],
  ]) {
    const stem = `${images}/favicon-${scheme}${suffix}`;
    png(source, `${stem}.png`, 64, bg, badge);
    fs.writeFileSync(`${stem}.svg`, svg(source, bg, badge));
  }
}
const maskBitmap = magick(white, "-alpha", "extract", "-threshold", "50%", "-negate", "pbm:-");
const pinnedMask = execFileSync(
  "potrace",
  ["--svg", "--flat", "--turdsize", "0", "--output", "-"],
  {
    input: maskBitmap,
  },
)
  .toString()
  .replace(/width="[^"]+" height="[^"]+"/, 'width="16" height="16"');
// The traced silhouette carries each tint; the master's luminance at the
// hidden turn becomes a small inline overlay, so no mark fetches the master.
const markPath = [...pinnedMask.matchAll(/ d="([^"]+)"/g)]
  .map((match) => match[1].replace(/\s+/g, " "))
  .join(" ");
const shading = shadingOverlay(magick(white, "-depth", "8", "rgba:-"), 640);
const shadingPng = execFileSync(
  "magick",
  [
    "-size",
    `${shading.width}x${shading.height}`,
    "-depth",
    "8",
    "rgba:-",
    "-strip",
    "-define",
    "png:exclude-chunks=date,time",
    "png:-",
  ],
  { cwd: root, input: shading.pixels },
);
const markSources = renderMarkSources({
  path: markPath,
  shading,
  shadingUri: `data:image/png;base64,${shadingPng.toString("base64")}`,
  size: 640,
});
const publicDir = "packages/app/public";
// Interfaces still running an older bundle may request the hashed master.
fs.copyFileSync(white, `${publicDir}/vorteo-logo-white-${hash}.png`);
fs.writeFileSync(`${publicDir}/vorteo-pinned-tab-${hash}.svg`, pinnedMask);
fs.writeFileSync("packages/website/public/safari-pinned-tab.svg", pinnedMask);
// Unite and other site wrappers build Dock icons from the touch icon, so it
// must carry enough pixels for a 1024px macOS icon. Platforms apply their own
// rounded mask, so the tile stays full-bleed and opaque.
png(white, "packages/website/public/apple-touch-icon.png", 1024, "#52535b");
png(white, `${publicDir}/vorteo-favicon-${hash}.png`, 256, "#52535b");
for (const size of [192, 512])
  png(white, `${publicDir}/vorteo-icon-${size}-${hash}.png`, size, "#52535b");
png(white, `${publicDir}/vorteo-apple-touch-${hash}.png`, 180, "#52535b");
png(white, `${publicDir}/vorteo-apple-touch-1024-${hash}.png`, 1024, "#52535b");
// Fixed fallback URLs are reviewed publisher aliases, not immutable versioned assets.
// Unite probes the precomposed and iPhone names before the plain one.
for (const alias of ["apple-touch-icon", "apple-touch-icon-precomposed", "touch-icon-iphone"])
  fs.copyFileSync(`${publicDir}/vorteo-apple-touch-1024-${hash}.png`, `${publicDir}/${alias}.png`);
for (const size of [192, 512])
  fs.copyFileSync(
    `${publicDir}/vorteo-icon-${size}-${hash}.png`,
    `${publicDir}/pwa-icon-${size}.png`,
  );
// Start from the manifest the page links, not the oldest one kept for older bundles, so fields
// such as display_override survive an icon refresh.
const oldManifest = /<link rel="manifest" href="\/([^"]+\.json)"/.exec(
  fs.readFileSync(`${publicDir}/index.html`, "utf8"),
)[1];
const manifest = JSON.parse(fs.readFileSync(`${publicDir}/${oldManifest}`, "utf8"));
manifest.icons = [192, 512].map((size) => ({
  src: `/vorteo-icon-${size}-${hash}.png`,
  sizes: `${size}x${size}`,
  type: "image/png",
  purpose: "any maskable",
}));
const manifestName = `manifest-vorteo-${writeInstallManifest(manifest)}.json`;
let html = fs.readFileSync(`${publicDir}/index.html`, "utf8");
html = html
  .replace(/href="\/vorteo-favicon-[^"]+\.png"/, `href="/vorteo-favicon-${hash}.png"`)
  .replace(/href="\/manifest-[^"]+\.json"/, `href="/${manifestName}"`)
  .replace(
    /<link\s+rel="apple-touch-icon"[^>]*>/,
    `<link rel="apple-touch-icon" sizes="1024x1024" href="/vorteo-apple-touch-1024-${hash}.png" />`,
  );
html = html.replace(/\s*<link rel="mask-icon"[^>]*>/g, "");
html = html.replace(
  /(<link rel="icon"[^>]*>)/,
  `$1\n    <link rel="mask-icon" href="/vorteo-pinned-tab-${hash}.svg" color="#3b82f6" />`,
);
html = markSources.replaceBootMark(html);
fs.writeFileSync(`${publicDir}/index.html`, html);
// The themes' manifests copy the one just linked.
await generateInstallManifests();
const masterModule = "packages/app/src/components/icons/vorteo-master.ts";
fs.writeFileSync(masterModule, markSources.module);
execFileSync("npm", ["run", "format:files", "--", masterModule, `${publicDir}/index.html`], {
  cwd: root,
  stdio: "inherit",
});
const desktop = "packages/desktop/assets";
const desktopTile = path.join(brand, "vorteo-desktop.png");
magick(
  "-size",
  "640x640",
  "xc:none",
  "-fill",
  "#52535b",
  "-draw",
  "roundrectangle 40,40 599,599 120,120",
  white,
  "-compose",
  "Over",
  "-composite",
  desktopTile,
);
for (const [name, size] of [
  ["icon", 1024],
  ["icon-dev", 1024],
  ["32x32", 32],
  ["64x64", 64],
  ["128x128", 128],
  ["128x128@2x", 256],
])
  png(desktopTile, `${desktop}/${name}.png`, size);
magick(
  `${desktop}/icon.png`,
  "-define",
  "icon:auto-resize=256,128,64,48,32,16",
  `${desktop}/icon.ico`,
);
if (process.platform === "darwin") {
  const iconset = fs.mkdtempSync(path.join(root, ".vorteo-icon-")) + ".iconset";
  fs.mkdirSync(iconset);
  try {
    for (const size of [16, 32, 128, 256, 512]) {
      png(desktopTile, `${iconset}/icon_${size}x${size}.png`, size);
      png(desktopTile, `${iconset}/icon_${size}x${size}@2x.png`, size * 2);
    }
    execFileSync("iconutil", ["-c", "icns", iconset, "-o", `${desktop}/icon.icns`], { cwd: root });
  } finally {
    fs.rmSync(iconset, { recursive: true });
    fs.rmdirSync(iconset.slice(0, -8));
  }
}
png(white, "fastlane/metadata/android/en-US/images/icon.png", 512, "#52535b");
fs.writeFileSync("packages/website/public/logo.svg", svg(color));
fs.writeFileSync("packages/website/public/logo-white.svg", svg(white));
fs.writeFileSync("packages/website/public/favicon.svg", svg(white, "#52535b"));
magick(
  `${images}/icon.png`,
  "-define",
  "icon:auto-resize=48,32,16",
  "packages/website/public/favicon.ico",
);
fs.copyFileSync("packages/website/public/favicon.ico", `${publicDir}/favicon.ico`);
console.log(`Generated centered Vorteo icons: ${hash}`);
