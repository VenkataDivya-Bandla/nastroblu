const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");
const jwt = require("jsonwebtoken");

// Ensure deterministic test env before requiring config/routes
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "test-secret-please-use-at-least-32-characters";

const config = require("../src/config");
const sanitize = require("../src/sanitize");
const deliveryValidate = require("../src/deliveryValidate");
const { requireAdmin, setAdminCookie, clearAdminCookie } = require("../src/middleware/auth");
const { readCustomerToken } = require("../src/middleware/customerAuth");
const { mountSeoRoutes } = require("../src/seo");
const { getPublicCatalog, invalidateCatalogCache } = require("../src/catalogCache");
const { resolveAssetCaseInsensitive } = require("../src/assetFallback");
const authRoutes = require("../src/routes/auth");
const productRoutes = require("../src/routes/products");
const specialRoutes = require("../src/routes/special");
const orderRoutes = require("../src/routes/orders");
const customersAdminRoutes = require("../src/routes/customersAdmin");

function startTestServer(app) {
  return new Promise((resolve) => {
    const srv = http.createServer(app);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      resolve({
        server: srv,
        base: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => srv.close(r)),
      });
    });
  });
}

test("sanitize helpers strip HTML and block unsafe image URLs", () => {
  assert.equal(sanitize.stripTags('<img src=x onerror="alert(1)">Honey'), "Honey");
  assert.equal(sanitize.cleanText("<b>Hello</b>", 3), "Hel");
  assert.equal(sanitize.cleanName("Alice <script>alert(1)</script>"), "Alice alert1");
  assert.equal(sanitize.isValidPrice(0), true);
  assert.equal(sanitize.isValidPrice(499), true);
  assert.equal(sanitize.isValidPrice(-1), false);
  assert.equal(sanitize.isValidPrice(NaN), false);
  assert.equal(sanitize.isSafeImagePath("assets/products/honey.jpg"), true);
  assert.equal(sanitize.isSafeImagePath("https://nastroblu.in/assets/logo.png"), true);
  assert.equal(sanitize.isSafeImagePath("javascript:alert(1)"), false);
  assert.equal(sanitize.isSafeImagePath("data:text/html,<script>"), false);
  assert.equal(sanitize.isSafeImagePath("assets/../secret.txt"), false);
});

test("deliveryValidate enforces matching name, phone, and Indian PIN rules", () => {
  assert.ok(deliveryValidate.validateName("<img src=x>").error);
  assert.ok(deliveryValidate.validateName("12345").error);
  assert.ok(deliveryValidate.validateName("ab").error);
  assert.equal(deliveryValidate.validateName("  Kavya   Reddy ").value, "Kavya Reddy");

  assert.equal(deliveryValidate.validatePhone("+91 98765 43210").value, "9876543210");
  assert.ok(deliveryValidate.validatePhone("1234567890").error);
  assert.ok(deliveryValidate.validatePhone("9999999999").error);

  assert.equal(deliveryValidate.validatePincode("110001").value, "110001");
  assert.ok(deliveryValidate.validatePincode("012345").error);

  const ship = deliveryValidate.validateShipping({
    shippingAddress: {
      name: "Kavya Reddy",
      phone: "9876543210",
      line1: "Plot 10, Amberpet",
      city: "Hyderabad",
      state: "Telangana",
      pincode: "500013",
    },
  });
  assert.equal(ship.error, undefined);
  assert.equal(ship.value.pincode, "500013");
});

test("BUG-055 & BUG-042: requireAdmin rejects customer tokens and accepts nb_admin cookie", async () => {
  const app = express();
  app.get("/admin-only", requireAdmin, (req, res) => res.json({ email: req.admin.email }));

  const srv = await startTestServer(app);
  try {
    const customerToken = jwt.sign(
      { sub: "cust123", type: "customer", email: "c@example.com" },
      config.jwtSecret,
      { expiresIn: "1h" }
    );
    const adminToken = jwt.sign(
      { id: "adm1", role: "admin", email: "admin@nastroblu.in", name: "Admin" },
      config.jwtSecret,
      { expiresIn: "1h" }
    );

    const r1 = await fetch(`${srv.base}/admin-only`, {
      headers: { Authorization: `Bearer ${customerToken}` },
    });
    assert.equal(r1.status, 403);

    const r2 = await fetch(`${srv.base}/admin-only`, {
      headers: { Cookie: `nb_admin=${encodeURIComponent(adminToken)}` },
    });
    assert.equal(r2.status, 200);
    const body = await r2.json();
    assert.equal(body.email, "admin@nastroblu.in");
  } finally {
    await srv.close();
  }
});

test("readCustomerToken reads nb_customer HttpOnly cookie", () => {
  const tok = readCustomerToken({ headers: { cookie: "foo=bar; nb_customer=abc.def.ghi" } });
  assert.equal(tok, "abc.def.ghi");
  assert.equal(typeof setAdminCookie, "function");
  assert.equal(typeof clearAdminCookie, "function");
});

test("BUG-042: /api/auth/logout clears nb_admin cookie", async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/auth", authRoutes);

  const srv = await startTestServer(app);
  try {
    const res = await fetch(`${srv.base}/api/auth/logout`, { method: "POST" });
    assert.equal(res.status, 200);
    const cookie = res.headers.get("set-cookie") || "";
    assert.match(cookie, /nb_admin=/);
    assert.match(cookie, /Max-Age=0/);
    assert.match(cookie, /HttpOnly/);
  } finally {
    await srv.close();
  }
});

test("seo.js blocks compose, QA artifacts, archives, and server files with 404", async () => {
  const app = express();
  mountSeoRoutes(app);
  app.use((_req, res) => res.status(200).send("OK"));

  const srv = await startTestServer(app);
  try {
    const blocked = [
      "/docker-compose.yml",
      "/docker-compose.qa.yml",
      "/_qa_findings.json",
      "/_qa_report_full.json",
      "/_qa_reverify.json",
      "/_qa_verify_fixes.py",
      "/changed.tar",
      "/youpi-pg.tar.gz",
      "/server/src/index.js",
      "/README.md",
    ];
    for (const p of blocked) {
      const res = await fetch(`${srv.base}${p}`);
      assert.equal(res.status, 404, `Expected 404 for ${p}, got ${res.status}`);
    }
    const robots = await fetch(`${srv.base}/robots.txt`);
    assert.equal(robots.status, 200);
    const robotsTxt = await robots.text();
    assert.match(robotsTxt, /Sitemap:/);
  } finally {
    await srv.close();
  }
});

test("routes validate sortOrder, price, category, and mount cleanly", async () => {
  assert.ok(productRoutes);
  assert.ok(specialRoutes);
  assert.ok(orderRoutes);
  assert.ok(customersAdminRoutes);

  const app = express();
  app.use(express.json());
  app.use("/api/products", productRoutes);

  const srv = await startTestServer(app);
  try {
    const adminToken = jwt.sign(
      { id: "adm1", role: "admin", email: "admin@nastroblu.in", name: "Admin" },
      config.jwtSecret,
      { expiresIn: "1h" }
    );
    const badPayloads = [
      [{ name: "Bad$", price: -1, mrp: 10, category: "honey" }, "Price and MRP must be valid non-negative numbers"],
      [{ name: "Bad$", price: 200, mrp: 100, category: "honey" }, "Selling price cannot be greater than MRP"],
      [{ name: "BadCat", price: 10, mrp: 12, category: "fake-cat" }, "Invalid category"],
      [{ name: "BadImg", price: 10, mrp: 12, category: "honey", image: "javascript:alert(1)" }, "Invalid image path"],
      [{ name: "Test Honey", price: 100, mrp: 120, category: "honey", sortOrder: "not-a-number" }, "Invalid sort order"],
    ];
    for (const [payload, expectedError] of badPayloads) {
      const res = await fetch(`${srv.base}/api/products`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify(payload),
      });
      assert.equal(res.status, 400);
      const data = await res.json();
      assert.equal(data.error, expectedError);
    }
  } finally {
    await srv.close();
  }
});

test("catalogCache caches public catalog hits, deduplicates in-flight loads, and invalidates cleanly", async () => {
  invalidateCatalogCache();
  let loads = 0;
  const loader = async () => {
    loads += 1;
    await new Promise((r) => setTimeout(r, 15));
    return {
      categories: [{ id: "honey", name: "Honey" }],
      products: [{ id: "raw-honey-250g", name: "Raw Honey", price: 320 }],
    };
  };

  const [a, b] = await Promise.all([getPublicCatalog(loader), getPublicCatalog(loader)]);
  assert.equal(loads, 1);
  assert.equal(a.json, b.json);
  assert.ok(a.bySlug.get("raw-honey-250g"));

  const c = await getPublicCatalog(loader);
  assert.equal(loads, 1);
  assert.equal(c.json, a.json);

  invalidateCatalogCache();
  await getPublicCatalog(loader);
  assert.equal(loads, 2);
  invalidateCatalogCache();
});

test("products /meta/categories returns 9 custom SVG categories without emoji icons", async () => {
  const app = express();
  app.use("/api/products", productRoutes);
  const srv = await startTestServer(app);
  try {
    const res = await fetch(`${srv.base}/api/products/meta/categories`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.categories.length, 9);
    assert.deepEqual(
      data.categories.map((c) => c.icon),
      ["all", "produce", "squash", "oilPress", "chilli", "honey", "milkBottle", "walnut", "kalakand"]
    );
  } finally {
    await srv.close();
  }
});

test("resolveAssetCaseInsensitive resolves lowercase cached /assets/ URLs safely", async () => {
  const path = require("path");
  const assetsRoot = path.join(__dirname, "../../assets");
  assert.ok(resolveAssetCaseInsensitive(assetsRoot, "/assets/all%20products%20flyer.jpg"));
  assert.ok(resolveAssetCaseInsensitive(assetsRoot, "/assets/choose%20better%20eat%20better.jpeg"));
  assert.ok(resolveAssetCaseInsensitive(assetsRoot, "/assets/bilona%20a2%20desi%20cow%20ghee.jpeg"));
  assert.ok(resolveAssetCaseInsensitive(assetsRoot, "/assets/cold%20pressed%20oils.jpeg"));
  assert.ok(resolveAssetCaseInsensitive(assetsRoot, "/assets/bulk%20order.jpg"));
  assert.equal(resolveAssetCaseInsensitive(assetsRoot, "/assets/.DS_Store"), null);
  assert.equal(resolveAssetCaseInsensitive(assetsRoot, "/assets/../.env"), null);
  assert.equal(resolveAssetCaseInsensitive(assetsRoot, "/assets/nonexistent.jpg"), null);

  const app = express();
  app.get("/assets/*", (req, res, next) => {
    const found = resolveAssetCaseInsensitive(assetsRoot, req.path);
    return found ? res.sendFile(found) : next();
  });
  const srv = await startTestServer(app);
  try {
    const r = await fetch(`${srv.base}/assets/all%20products%20flyer.jpg`);
    assert.equal(r.status, 200);
    const missing = await fetch(`${srv.base}/assets/does-not-exist.jpg`);
    assert.equal(missing.status, 404);
  } finally {
    await srv.close();
  }
});

test("uppercase URL redirect applies to HTML pages without lowercasing /assets/ image filenames", async () => {
  const path = require("path");
  const app = express();
  app.use((req, res, next) => {
    if (
      (req.method === "GET" || req.method === "HEAD") &&
      !req.path.startsWith("/assets/") &&
      (path.extname(req.path) === "" || /\.html$/i.test(req.path)) &&
      /[A-Z]/.test(req.path)
    ) {
      const q = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "";
      return res.redirect(301, req.path.toLowerCase() + q);
    }
    next();
  });
  app.use(express.static(path.join(__dirname, "../..")));
  const srv = await startTestServer(app);
  try {
    const htmlRedir = await fetch(`${srv.base}/ACCOUNT.HTML?next=cart`, { redirect: "manual" });
    assert.equal(htmlRedir.status, 301);
    assert.equal(htmlRedir.headers.get("location"), "/account.html?next=cart");

    const assetRes = await fetch(`${srv.base}/assets/All%20products%20flyer.jpg`, { redirect: "manual" });
    assert.equal(assetRes.status, 200);
  } finally {
    await srv.close();
  }
});
