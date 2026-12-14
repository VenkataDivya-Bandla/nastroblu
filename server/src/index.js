const path = require("path");
const express = require("express");
const cors = require("cors");
const morgan = require("morgan");
const config = require("./config");
const { connectDb } = require("./db");
const authRoutes = require("./routes/auth");
const customerAuthRoutes = require("./routes/customerAuth");
const customersAdminRoutes = require("./routes/customersAdmin");
const orderRoutes = require("./routes/orders");
const razorpayRoutes = require("./routes/razorpay");
const specialRoutes = require("./routes/special");
const hamperRoutes = require("./routes/hampers");
const reviewRoutes = require("./routes/reviews");
const googleReviewRoutes = require("./routes/googleReviews");
const wishlistRoutes = require("./routes/wishlist");
const productRoutes = require("./routes/products");
const uploadRoutes = require("./routes/uploads");
const Product = require("./models/Product");
const { mountSeoRoutes } = require("./seo");
const { resolveAssetCaseInsensitive } = require("./assetFallback");

async function start() {
  await connectDb();

  const app = express();
  app.set("trust proxy", 1);
  app.use(morgan(config.nodeEnv === "production" ? "combined" : "dev"));
  const corsAllow = (config.corsOrigin || "*")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const localOrigin = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
  app.use(
    cors({
      origin(origin, cb) {
        if (!origin) return cb(null, true);
        const isProd = config.nodeEnv === "production";
        if (!isProd && corsAllow.includes("*")) return cb(null, true);
        if (corsAllow.includes(origin)) return cb(null, true);
        if (!isProd && localOrigin.test(origin)) return cb(null, true);
        cb(null, false);
      },
      credentials: true,
    })
  );
  // Razorpay webhook needs the raw body for its signature, so it stays before express.json().
  app.use("/api/payments/razorpay", razorpayRoutes);
  app.use(express.json({ limit: "2mb" }));
  app.disable("x-powered-by");

  // CSRF check for cookie-authenticated state-changing requests (webhooks already skipped above).
  app.use("/api", (req, res, next) => {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
      return next();
    }
    if (req.path === "/payments/razorpay/webhook") {
      return next();
    }
    const fetchSite = String(req.headers["sec-fetch-site"] || "").toLowerCase();
    if (fetchSite === "cross-site") {
      return res.status(403).json({ error: "Cross-site request blocked" });
    }
    const originHeader = req.headers.origin || "";
    const refererHeader = req.headers.referer || "";
    let sourceOrigin = originHeader;
    if (!sourceOrigin && refererHeader) {
      try {
        sourceOrigin = new URL(refererHeader).origin;
      } catch (_e) {}
    }
    if (sourceOrigin) {
      const host = req.get("host");
      const sameHostHttp = host ? `http://${host}` : "";
      const sameHostHttps = host ? `https://${host}` : "";
      const isProd = config.nodeEnv === "production";
      const allowed =
        sourceOrigin === sameHostHttp ||
        sourceOrigin === sameHostHttps ||
        corsAllow.includes(sourceOrigin) ||
        (!isProd && (corsAllow.includes("*") || localOrigin.test(sourceOrigin)));
      if (!allowed) {
        return res.status(403).json({ error: "Cross-site request blocked" });
      }
    }
    next();
  });

  // Security headers (also set in nginx when TLS terminates there)
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    // Razorpay's checkout / bank pages open in a popup, so popups must be allowed.
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
    if (req.secure || req.headers["x-forwarded-proto"] === "https") {
      res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    // Allow self + Google Fonts + WhatsApp images + Razorpay checkout; block inline <script> tags
    res.setHeader(
      "Content-Security-Policy",
      [
        "default-src 'self'",
        "base-uri 'self'",
        "object-src 'none'",
        "frame-ancestors 'self'",
        "img-src 'self' data: https: blob:",
        "font-src 'self' https://fonts.gstatic.com data:",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "script-src 'self' https://checkout.razorpay.com",
        "script-src-attr 'unsafe-inline'",
        "connect-src 'self' https://lumberjack.razorpay.com https://api.razorpay.com",
        "frame-src 'self' https://api.razorpay.com https://checkout.razorpay.com",
        "form-action 'self' https://wa.me https://api.whatsapp.com",
      ].join("; ")
    );
    next();
  });

  app.get("/api/health", (_req, res) => {
    res.json({
      ok: true,
      service: "nastroblu-api",
      version: "2026.12.11",
      time: new Date().toISOString(),
    });
  });

  app.use("/api/auth", authRoutes);
  app.use("/api/admin", authRoutes); // alias: POST /api/admin/login
  app.use("/api/customer", customerAuthRoutes);
  app.use("/api/customer", customersAdminRoutes);
  app.use("/api/orders", orderRoutes);
  app.use("/api/special", specialRoutes);
  app.use("/api/hampers", hamperRoutes);
  app.use("/api/reviews", reviewRoutes);
  app.use("/api/google-reviews", googleReviewRoutes);
  app.use("/api/wishlist", wishlistRoutes);
  app.use("/api/products", productRoutes);
  app.use("/api/uploads", uploadRoutes);

  // One-time hygiene: clear placeholder catalog ratings (no fake stars)
  try {
    const fake = await Product.updateMany(
      { reviews: { $lte: 0 }, rating: { $gt: 0 } },
      { $set: { rating: 0 } }
    );
    if (fake.modifiedCount) {
      console.log(`Cleared default ratings on ${fake.modifiedCount} products`);
    }
  } catch (err) {
    console.warn("Could not clear default ratings", err.message);
  }

  // Pre-warm public catalog cache in background so the first storefront request is instant
  if (typeof productRoutes.warmPublicCatalogCache === "function") {
    productRoutes.warmPublicCatalogCache().catch((err) => {
      console.warn("Catalog pre-warm skipped:", err.message);
    });
  }

  const root = path.join(__dirname, "../..");

  // robots.txt, sitemap.xml, SEO product HTML, block sensitive static files
  mountSeoRoutes(app);

  // Never cache admin HTML/JS so login UI updates show immediately
  app.use("/admin", (req, res, next) => {
    res.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.set("Pragma", "no-cache");
    next();
  });
  app.use(
    "/admin",
    express.static(path.join(root, "admin"), {
      etag: false,
      lastModified: false,
      maxAge: 0,
    })
  );
  app.get("/favicon.ico", (_req, res) => {
    res.sendFile(path.join(root, "assets", "favicon-48.png"));
  });
  app.use((req, res, next) => {
    // Only lowercase HTML / page URLs — never rewrite /assets/* paths whose filenames have capitals (Linux is case-sensitive)
    if (
      (req.method === "GET" || req.method === "HEAD") &&
      !req.path.startsWith("/assets/") &&
      (path.extname(req.path) === "" || /\.html$/i.test(req.path)) &&
      /[A-Z]/.test(req.path)
    ) {
      const q = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "";
      return res.redirect(301, req.path.toLowerCase() + q);
    }
    if (req.path === "/account" || req.path === "/account.html") {
      res.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
      res.set("Pragma", "no-cache");
    }
    next();
  });
  app.use(
    express.static(root, {
      setHeaders(res, filePath) {
        if (/\.(css|js|png|jpe?g|webp|gif|svg|ico|woff2?)$/i.test(filePath)) {
          res.setHeader("Cache-Control", "public, max-age=86400");
        }
      },
    })
  );
  // Fallback for browsers that cached an earlier lowercase 301 on /assets/* (Linux is case-sensitive)
  app.get("/assets/*", (req, res, next) => {
    const found = resolveAssetCaseInsensitive(path.join(root, "assets"), req.path);
    if (!found) return next();
    if (/\.(css|js|png|jpe?g|webp|gif|svg|ico|woff2?)$/i.test(found)) {
      res.setHeader("Cache-Control", "public, max-age=86400");
    }
    return res.sendFile(found);
  });

  app.get(["/admin", "/admin/"], (_req, res) => {
    res.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.sendFile(path.join(root, "admin", "index.html"));
  });
  app.get("/admin/*", (req, res) => {
    if (path.extname(req.path)) {
      return res.status(404).type("text").send("Not found");
    }
    res.set("Cache-Control", "no-store");
    res.sendFile(path.join(root, "admin", "index.html"));
  });

  app.get(["/account", "/account.html"], (_req, res) => {
    res.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.set("Pragma", "no-cache");
    res.sendFile(path.join(root, "account.html"));
  });

  app.use((req, res) => {
    if (req.path.startsWith("/api/")) {
      return res.status(404).json({ error: "Not found" });
    }
    res
      .status(404)
      .type("html")
      .send(
        "<!DOCTYPE html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Page not found | Nastro Blu</title><link rel=\"stylesheet\" href=\"/styles.css\"></head><body><main class=\"wrap\" style=\"padding:8rem 1.25rem 4rem;max-width:40rem\"><p class=\"eyebrow\">404</p><h1 class=\"display\">We can’t find that page</h1><p class=\"lede\">The link may be old, or the page may have moved.</p><p style=\"margin-top:1.5rem\"><a class=\"btn btn--wine\" href=\"/\">Back to the shop</a></p></main></body></html>"
      );
  });

  app.listen(config.port, () => {
    console.log(`Nastro Blu API listening on :${config.port}`);
    console.log(`Storefront: http://localhost:${config.port}/`);
    console.log(`Account:    http://localhost:${config.port}/account.html`);
    console.log(`Admin:      http://localhost:${config.port}/admin/`);
  });
}

start().catch((err) => {
  console.error("Failed to start:", err);
  process.exit(1);
});