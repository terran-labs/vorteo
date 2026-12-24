/**
 * Sample pictures for the demo's questions. They are drawn here and bundled as data URIs, so a
 * demo question shows its choices without a daemon to fetch them from. Authored shapes, never a
 * real screenshot.
 */
const PREFIX = "demo_question_media_";

interface Sketch {
  width: number;
  height: number;
  background: string;
  accent: string;
  /** Where the navigation sits in the sketched screen. */
  navigation: "side" | "top" | "bottom" | "rail" | "none";
}

const SKETCHES: Record<string, Sketch> = {
  side: { width: 640, height: 400, background: "#14213d", accent: "#fca311", navigation: "side" },
  top: { width: 640, height: 400, background: "#1b4332", accent: "#95d5b2", navigation: "top" },
  bottom: {
    width: 360,
    height: 640,
    background: "#3c096c",
    accent: "#ff9e00",
    navigation: "bottom",
  },
  rail: { width: 640, height: 400, background: "#003049", accent: "#f77f00", navigation: "rail" },
  plain: { width: 640, height: 480, background: "#2b2d42", accent: "#ef233c", navigation: "none" },
  compact: {
    width: 360,
    height: 640,
    background: "#264653",
    accent: "#e9c46a",
    navigation: "top",
  },
};

function navigationShape({ width, height, accent, navigation }: Sketch): string {
  if (navigation === "side")
    return `<rect width="${width * 0.24}" height="${height}" fill="${accent}" opacity=".85"/>`;
  if (navigation === "rail")
    return `<rect width="${width * 0.08}" height="${height}" fill="${accent}" opacity=".85"/>`;
  if (navigation === "top")
    return `<rect width="${width}" height="${height * 0.12}" fill="${accent}" opacity=".85"/>`;
  if (navigation === "bottom")
    return `<rect y="${height * 0.9}" width="${width}" height="${height * 0.1}" fill="${accent}" opacity=".85"/>`;
  return "";
}

function sketchUri(sketch: Sketch): string {
  const { width, height, background, navigation } = sketch;
  let left = width * 0.08;
  if (navigation === "side") left = width * 0.3;
  else if (navigation === "rail") left = width * 0.14;
  const top = navigation === "top" ? height * 0.2 : height * 0.1;
  const column = width - left - width * 0.08;
  const rows = [0, 1, 2, 3]
    .map(
      (row) =>
        `<rect x="${left}" y="${top + row * height * 0.17}" width="${column * (row === 0 ? 0.6 : 1)}" height="${height * (row === 0 ? 0.06 : 0.12)}" rx="8" fill="#ffffff" opacity="${row === 0 ? 0.9 : 0.22}"/>`,
    )
    .join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" fill="${background}"/>${navigationShape(sketch)}${rows}</svg>`;
  // No `;utf8`: react-native-web encodes those a second time, which breaks the picture.
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

/** The media id a demo question uses for one of the sketches. */
export function demoQuestionMediaId(name: string): string {
  return `${PREFIX}${name}`;
}

/** The bundled picture for a demo media id, or null for every real one. */
export function demoQuestionMediaUri(mediaId: string): string | null {
  if (!mediaId.startsWith(PREFIX)) return null;
  const sketch = SKETCHES[mediaId.slice(PREFIX.length)];
  return sketch ? sketchUri(sketch) : null;
}
