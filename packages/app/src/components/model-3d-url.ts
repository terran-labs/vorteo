/**
 * Permits only safe inline URIs (`data:`, `blob:`) and URLs resolving under the model's
 * own snapshot `baseUrl` origin and directory prefix, blocking arbitrary external third-party
 * network requests from `.gltf` `buffers[].uri` or `images[].uri`.
 */
export function isAllowedGltfResourceUrl(rawUrl: string, baseUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("data:") || lower.startsWith("blob:")) return true;
  if (!baseUrl) return false;
  try {
    const base = new URL(baseUrl);
    const resolved = new URL(trimmed, base);
    if (resolved.origin !== base.origin) return false;
    const prefix = base.pathname.endsWith("/")
      ? base.pathname
      : base.pathname.slice(0, base.pathname.lastIndexOf("/") + 1);
    return resolved.pathname.startsWith(prefix);
  } catch {
    return false;
  }
}

export const MAX_MODEL_3D_CLIENT_BYTES = 50 * 1024 * 1024;
