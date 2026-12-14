const jwt = require("jsonwebtoken");
const config = require("../config");

const ADMIN_COOKIE = "nb_admin";

function parseCookies(req) {
  const header = req.headers.cookie || "";
  const out = {};
  header.split(";").forEach((part) => {
    const idx = part.indexOf("=");
    if (idx === -1) return;
    const key = part.slice(0, idx).trim();
    try {
      const val = decodeURIComponent(part.slice(idx + 1).trim());
      if (key) out[key] = val;
    } catch (_e) {}
  });
  return out;
}

function readAdminToken(req) {
  const header = req.headers.authorization || "";
  if (header.startsWith("Bearer ")) return header.slice(7);
  const cookies = parseCookies(req);
  return cookies[ADMIN_COOKIE] || null;
}

function isHttps(req) {
  return Boolean(
    req &&
      (req.secure ||
        String((req.headers && req.headers["x-forwarded-proto"]) || "")
          .split(",")[0]
          .trim()
          .toLowerCase() === "https")
  );
}

function setAdminCookie(res, token, req) {
  const secure = req ? isHttps(req) : config.nodeEnv === "production";
  const parts = [
    `${ADMIN_COOKIE}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${12 * 60 * 60}`,
  ];
  if (secure) parts.push("Secure");
  res.append("Set-Cookie", parts.join("; "));
}

function clearAdminCookie(res, req) {
  const secure = req ? isHttps(req) : config.nodeEnv === "production";
  const parts = [
    `${ADMIN_COOKIE}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
  ];
  if (secure) parts.push("Secure");
  res.append("Set-Cookie", parts.join("; "));
}

function requireAdmin(req, res, next) {
  const token = readAdminToken(req);
  if (!token) {
    return res.status(401).json({ error: "Login required" });
  }
  try {
    const payload = jwt.verify(token, config.jwtSecret);
    // Customer tokens have no role. Only an explicit admin role may pass.
    if (!payload || payload.type === "customer" || payload.role !== "admin") {
      return res.status(403).json({ error: "Admin access required" });
    }
    req.admin = payload;
    next();
  } catch (err) {
    if (!req.headers.authorization) clearAdminCookie(res, req);
    return res.status(401).json({ error: "Invalid or expired session" });
  }
}

/** Attaches req.admin when a valid token is present; never fails the request. */
function optionalAdmin(req, _res, next) {
  const token = readAdminToken(req);
  if (!token) return next();
  try {
    const payload = jwt.verify(token, config.jwtSecret);
    if (!payload || payload.type === "customer" || payload.role !== "admin") {
      req.admin = null;
    } else {
      req.admin = payload;
    }
  } catch (_err) {
    req.admin = null;
  }
  next();
}

module.exports = {
  ADMIN_COOKIE,
  requireAdmin,
  optionalAdmin,
  setAdminCookie,
  clearAdminCookie,
};
