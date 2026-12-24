/**
 * Adds entry script preloads and, when given, the build's identity: its source commit, its
 * package version and `ahead`, the commits it carries after that version's release commit.
 * `ahead` is omitted when the builder could not count them, so the interface shows the
 * commit rather than a wrong number.
 */
export function preloadWebEntry(html, { sourceCommit, version, ahead } = {}) {
  const preloads = [];
  for (const match of html.matchAll(/<script\b([^>]*)>/gi)) {
    const attributes = match[1];
    const source = /\bsrc\s*=\s*(["'])(.*?)\1/i.exec(attributes)?.[2];
    if (!source || !/^\/_expo\/static\/js\/web\/[a-z0-9_.-]+\.js$/i.test(source)) continue;
    const existing = [...html.matchAll(/<link\b([^>]*)>/gi)].some(
      (link) =>
        /\brel\s*=\s*(["'])preload\1/i.test(link[1]) &&
        new RegExp(
          `\\bhref\\s*=\\s*(["'])${source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\1`,
          "i",
        ).test(link[1]),
    );
    if (existing) continue;
    const copied = ["crossorigin", "integrity", "referrerpolicy", "nonce"].flatMap((name) => {
      const attribute = new RegExp(`\\b${name}\\s*=\\s*(["'])(.*?)\\1`, "i").exec(attributes);
      if (attribute) return [attribute[0]];
      return name === "crossorigin" && /\bcrossorigin(?=\s|$)/i.test(attributes)
        ? ['crossorigin="anonymous"']
        : [];
    });
    preloads.push(
      `<link rel="preload" as="script" href="${source}"${copied.length ? " " + copied.join(" ") : ""}>`,
    );
  }
  if (sourceCommit !== undefined || version !== undefined) {
    if (
      !/^[0-9a-f]{40,64}$/.test(sourceCommit ?? "") ||
      !/^[0-9A-Za-z.+-]{1,80}$/.test(version ?? "")
    )
      throw new Error("Startup build metadata requires a source digest and package version.");
    if (ahead != null && !(Number.isSafeInteger(ahead) && ahead >= 0))
      throw new Error("Startup build metadata requires a whole commit count.");
    html = html.replace(
      /<meta\s+name="vorteo-build(?:-commit|-version|-ahead)?"[^>]*>\r?\n?/gi,
      "",
    );
    preloads.push(
      `<meta name="vorteo-build" content="${version} (${sourceCommit.slice(0, 12)})">`,
      `<meta name="vorteo-build-commit" content="${sourceCommit}">`,
      `<meta name="vorteo-build-version" content="${version}">`,
      ...(ahead == null ? [] : [`<meta name="vorteo-build-ahead" content="${ahead}">`]),
    );
  }
  if (preloads.length === 0) return html;
  if (!/<\/head>/i.test(html)) throw new Error("Web entry preload requires an HTML head.");
  return html.replace(/<\/head>/i, preloads.join("\n") + "\n</head>");
}
