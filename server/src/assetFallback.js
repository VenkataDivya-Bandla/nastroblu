const fs = require("fs");
const path = require("path");

/**
 * Case-insensitive lookup inside assets/ only, so Linux hosts still serve
 * uppercase asset filenames when browsers replay cached lowercase 301s.
 */
function resolveAssetCaseInsensitive(assetsRoot, reqPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(String(reqPath || ""));
  } catch (_e) {
    return null;
  }
  if (!decoded.toLowerCase().startsWith("/assets/")) return null;
  const rel = decoded.slice("/assets/".length);
  if (!rel || rel.includes("\0") || rel.includes("\\")) return null;

  const segments = rel.split("/");
  const base = path.resolve(assetsRoot);
  let cur = base;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg || seg === "." || seg === ".." || seg.startsWith(".")) return null;
    const isLast = i === segments.length - 1;
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch (_e) {
      return null;
    }
    const targetLower = seg.toLowerCase();
    const match = entries.find((e) => {
      if (e.name.startsWith(".")) return false;
      if (e.name.toLowerCase() !== targetLower) return false;
      return isLast ? e.isFile() : e.isDirectory();
    });
    if (!match) return null;
    cur = path.join(cur, match.name);
  }

  const resolved = path.resolve(cur);
  if (!resolved.startsWith(base + path.sep)) return null;
  return resolved;
}

module.exports = { resolveAssetCaseInsensitive };
