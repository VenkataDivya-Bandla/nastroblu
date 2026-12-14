const express = require("express");
const Product = require("../models/Product");
const { requireAdmin, optionalAdmin } = require("../middleware/auth");
const { cleanText, isValidPrice, isSafeImagePath } = require("../sanitize");
const { getPublicCatalog, invalidateCatalogCache } = require("../catalogCache");

const router = express.Router();

const CATEGORIES = [
 { id: "all", name: "All Products", icon: "all" },
 { id: "produce", name: "Naturally Grown Produce", icon: "produce" },
 { id: "squashes", name: "Nastro Blu Special Squashes", icon: "squash" },
 { id: "oils", name: "Cold Pressed Oils", icon: "oilPress" },
 { id: "spices", name: "Kerala Spices & Teas", icon: "chilli" },
 { id: "honey", name: "Honey", icon: "honey" },
 { id: "ghee", name: "Dairy & Ghee", icon: "milkBottle" },
 { id: "dryfruits", name: "Kashmiri naturally grown Products", icon: "walnut" },
 { id: "sweets", name: "Traditional Sweets & Snacks", icon: "kalakand" },
];

const VALID_CATEGORY_IDS = new Set(
 CATEGORIES.filter((c) => c.id !== "all").map((c) => c.id)
);

function validateMoneyFields(price, mrp) {
 if (!isValidPrice(price) || !isValidPrice(mrp)) {
 return "Price and MRP must be valid non-negative numbers";
 }
 if (price > mrp) {
 return "Selling price cannot be greater than MRP";
 }
 return null;
}

function normalizeTags(input, primaryTag) {
 let tags = [];
 if (Array.isArray(input)) {
 tags = input.map((t) => String(t || "").trim()).filter(Boolean);
 } else if (typeof input === "string") {
 tags = input
 .split(/[,|\n]/)
 .map((t) => t.trim())
 .filter(Boolean);
 }
 const primary = primaryTag ? String(primaryTag).trim() : "";
 if (primary && !tags.includes(primary)) tags.unshift(primary);
 return [...new Set(tags)];
}

function resolveStatus(body, existing) {
 if (body.status && ["available", "unavailable", "archived"].includes(body.status)) {
 return body.status;
 }
 if (body.active === false || body.active === "false" || body.active === 0) {
 return "unavailable";
 }
 if (body.active === true || body.active === "true" || body.active === 1) {
 return "available";
 }
 return existing || "available";
}

/** Main selling price is the source of truth; sizes[0] must match it. */
function alignMainSize(p) {
  const price = Number(p.price) || 0;
  const mrp = Number(p.mrp) || 0;
  const label = p.netQuantity || p.unit || "1 pack";
  const sku = p.sku || "";
  const sizes = Array.isArray(p.sizes)
    ? p.sizes.map((s) => (s && s.toObject ? s.toObject() : Object.assign({}, s)))
    : [];
  if (!sizes.length) {
    if (price > 0) sizes.push({ label, price, sku });
    return sizes;
  }
  sizes[0].price = price;
  sizes[0].label = sizes[0].label || label;
  sizes[0].sku = sizes[0].sku || sku;
  if (mrp > 0) sizes[0].mrp = mrp;
  return sizes;
}

function applyMainSizeToDoc(product) {
  product.sizes = alignMainSize(product);
  if (typeof product.markModified === "function") product.markModified("sizes");
}

function mainSizeDrifted(p) {
  const s0 = Array.isArray(p.sizes) && p.sizes[0];
  if (!s0) return false;
  return Number(s0.price) !== Number(p.price);
}

let repairingPrices = false;
async function repairDriftedMainSizes() {
  if (repairingPrices) return;
  repairingPrices = true;
  try {
    const all = await Product.find({ "sizes.0": { $exists: true } }).select("price mrp sku netQuantity unit sizes");
    let n = 0;
    for (const p of all) {
      if (!mainSizeDrifted(p)) continue;
      applyMainSizeToDoc(p);
      await p.save();
      n += 1;
    }
    if (n) {
      invalidateCatalogCache();
      console.log("Synced main size price on", n, "product(s)");
    }
  } catch (err) {
    console.warn("Price repair skipped:", err.message);
    repairingPrices = false;
  }
}

function toPublic(doc, { includePrivate = false } = {}) {
 const p = doc.toObject ? doc.toObject() : doc;
 const drifted = mainSizeDrifted(p);
 const status = p.status || (p.active === false ? "unavailable" : "available");
 const tags = Array.isArray(p.tags) ? p.tags : [];
 const out = {
 id: p.slug,
 _id: p._id,
 name: p.name,
 brand: p.brand,
 category: p.category,
 tag: p.tag || tags[0] || null,
 tags,
 price: p.price,
 mrp: p.mrp,
 netQuantity: p.netQuantity,
 unit: p.unit,
 sku: p.sku,
 barcode: p.barcode,
 packedOn: p.packedOn,
 bestBefore: p.bestBefore,
 ingredients: p.ingredients,
 specifications: p.specifications || [],
 packagingText: p.packagingText || [],
 storage: p.storage,
 origin: p.origin,
 sizes: alignMainSize(p),
 blurb: p.blurb,
 description: p.description,
 image: p.image,
 rating: p.rating,
 reviews: p.reviews,
 status,
 active: status === "available",
 sortOrder: p.sortOrder != null ? p.sortOrder : 100,
 createdAt: p.createdAt,
 updatedAt: p.updatedAt,
 };
 // Cost / costing is confidential - only for authenticated admin responses
 if (includePrivate) {
 out.cost = p.cost || 0;
 if (drifted) out.priceMismatch = true;
 }
 return out;
}

function slugify(text) {
 return String(text || "")
 .toLowerCase()
 .trim()
 .replace(/[^a-z0-9]+/g, "-")
 .replace(/(^-|-$)/g, "")
 .slice(0, 80);
}

function linesToArray(value) {
 if (Array.isArray(value)) return value.map((s) => String(s).trim()).filter(Boolean);
 return String(value || "")
 .split("\n")
 .map((s) => s.trim())
 .filter(Boolean);
}

async function buildPublicCatalogPayload() {
 const products = await Product.find({ status: { $ne: "archived" } })
 .sort({ sortOrder: 1, updatedAt: -1 })
 .lean();
 repairDriftedMainSizes();
 return {
 categories: CATEGORIES,
 products: products.map((p) => toPublic(p, { includePrivate: false })),
 };
}

async function warmPublicCatalogCache() {
 return getPublicCatalog(buildPublicCatalogPayload);
}

router.get("/meta/categories", (_req, res) => {
 res.json({ categories: CATEGORIES });
});

router.get("/", optionalAdmin, async (req, res) => {
 try {
 const includeAll = req.query.all === "1";
 // Admin catalog (inactive/archived + cost) requires a valid JWT
 if (includeAll && !req.admin) {
 return res.status(401).json({ error: "Login required" });
 }
 const hasCat = typeof req.query.category === "string" && req.query.category !== "all";
 const hasStatus = includeAll && typeof req.query.status === "string";
 if (!includeAll && !hasCat && !hasStatus) {
 const cached = await getPublicCatalog(buildPublicCatalogPayload);
 return res.type("application/json").send(cached.json);
 }
 const filter = {};
 if (!includeAll) {
 // Storefront: show available + temporarily unavailable; hide archived only
 filter.status = { $ne: "archived" };
 } else if (hasStatus) {
 // Primitive string only — blocks NoSQL operator injection via status[$ne]=…
 if (["available", "unavailable", "archived"].includes(req.query.status)) {
 filter.status = req.query.status;
 }
 }
 if (hasCat) {
 // Primitive string only — blocks category[$ne]=x operator injection
 filter.category = req.query.category;
 }
 const products = await Product.find(filter).sort({ sortOrder: 1, updatedAt: -1 }).lean();
 repairDriftedMainSizes();
 const includePrivate = Boolean(req.admin && includeAll);
 res.json({
 categories: CATEGORIES,
 products: products.map((p) => toPublic(p, { includePrivate })),
 });
 } catch (err) {
 console.error(err);
 res.status(500).json({ error: "Could not load products" });
 }
});

router.get("/admin/price-mismatches", requireAdmin, async (_req, res) => {
  try {
    const products = await Product.find({}).select("name slug price mrp sku sizes");
    const mismatches = products
      .filter(mainSizeDrifted)
      .map((p) => ({
        id: p.slug,
        name: p.name,
        sku: p.sku || "",
        sellingPrice: p.price,
        sizePrice: p.sizes && p.sizes[0] ? p.sizes[0].price : null,
        sizeLabel: p.sizes && p.sizes[0] ? p.sizes[0].label : "",
      }));
    res.json({ count: mismatches.length, products: mismatches });
  } catch (err) {
    res.status(500).json({ error: "Could not audit prices" });
  }
});

router.get("/:id", optionalAdmin, async (req, res) => {
 try {
 const wantsAdmin = req.query.admin === "1";
 if (wantsAdmin && !req.admin) {
 return res.status(401).json({ error: "Login required" });
 }
 if (!req.admin && !wantsAdmin) {
 const cached = await getPublicCatalog(buildPublicCatalogPayload);
 const hit = cached.bySlug.get(req.params.id);
 if (hit) {
 return res.type("application/json").send(hit);
 }
 }
 const product =
 (await Product.findOne({ slug: req.params.id })) ||
 (await Product.findById(req.params.id).catch(() => null));
 const status = product && (product.status || (product.active === false ? "unavailable" : "available"));
 // Public can view available + unavailable; archived stays admin-only
 if (!product || (status === "archived" && !req.admin)) {
 return res.status(404).json({ error: "Product not found" });
 }
 res.json({ product: toPublic(product, { includePrivate: Boolean(req.admin) }) });
 } catch (err) {
 res.status(404).json({ error: "Product not found" });
 }
});

router.post("/", requireAdmin, async (req, res) => {
 try {
 const body = req.body || {};
 const name = cleanText(body.name, 200);
 if (!name) return res.status(400).json({ error: "Product name is required" });
 if (body.mrp == null || body.price == null) {
 return res.status(400).json({ error: "MRP and selling price are required" });
 }
 const price = Number(body.price);
 const mrp = Number(body.mrp);
 const moneyErr = validateMoneyFields(price, mrp);
 if (moneyErr) return res.status(400).json({ error: moneyErr });

 const category = String(body.category || "produce").trim();
 if (!VALID_CATEGORY_IDS.has(category)) {
 return res.status(400).json({ error: "Invalid category" });
 }

 const image = cleanText(body.image || "assets/products/grains.jpg", 500);
 if (!isSafeImagePath(image)) {
 return res.status(400).json({ error: "Invalid image path" });
 }

 const cost = Number(body.cost || 0);
 if (body.cost != null && !isValidPrice(cost)) {
 return res.status(400).json({ error: "Invalid cost" });
 }
 const sortOrder = body.sortOrder != null ? Number(body.sortOrder) : 100;
 if (!Number.isFinite(sortOrder)) {
 return res.status(400).json({ error: "Invalid sort order" });
 }

 let slug = String(body.slug || body.id || slugify(name));
 if (!slug) slug = "product-" + Date.now();
 const exists = await Product.findOne({ slug });
 if (exists) slug = slug + "-" + Date.now().toString().slice(-4);

 const tags = normalizeTags(body.tags, body.tag).map((t) => cleanText(t, 40)).filter(Boolean);
 const status = resolveStatus(body, "available");

 const product = await Product.create({
 slug,
 name,
 brand: cleanText(body.brand || "Nastro Blu", 80) || "Nastro Blu",
 category,
 tag: cleanText(body.tag || tags[0] || "", 40) || null,
 tags,
 price,
 mrp,
 cost: isValidPrice(cost) ? cost : 0,
 netQuantity: cleanText(body.netQuantity || body.unit || "", 80),
 unit: cleanText(body.unit || body.netQuantity || "", 80),
 sku: cleanText(body.sku || "", 80),
 barcode: cleanText(body.barcode || "", 80),
 packedOn: cleanText(body.packedOn || "", 80),
 bestBefore: cleanText(body.bestBefore || "", 80),
 ingredients: cleanText(body.ingredients || "", 4000),
 specifications: linesToArray(body.specifications).map((s) => cleanText(s, 300)).filter(Boolean),
 packagingText: linesToArray(body.packagingText).map((s) => cleanText(s, 300)).filter(Boolean),
 storage: cleanText(body.storage || "", 300),
 origin: cleanText(body.origin || "", 200),
 sizes:
 Array.isArray(body.sizes) && body.sizes.length
 ? body.sizes
 .map((s) => ({
 label: cleanText(s.label || "1 unit", 80) || "1 unit",
 price: Number(s.price),
 sku: cleanText(s.sku || "", 80),
 }))
 .filter((s) => isValidPrice(s.price))
 : [
 {
 label: cleanText(body.unit || body.netQuantity || "1 unit", 80) || "1 unit",
 price,
 sku: cleanText(body.sku || "", 80),
 },
 ],
 blurb: cleanText(body.blurb || "", 300),
 description: cleanText(body.description || "", 8000),
 image,
 // Rating/reviews only from real ProductReview aggregates — never client mass-assign
 rating: 0,
 reviews: 0,
 status,
 active: status === "available",
 sortOrder,
 });
 applyMainSizeToDoc(product);
 await product.save();
 invalidateCatalogCache();
 res.status(201).json({ product: toPublic(product, { includePrivate: true }) });
 } catch (err) {
 if (err && (err.code === 11000 || err.code === "E11000")) {
 return res.status(409).json({ error: "A product with this slug already exists" });
 }
 console.error(err);
 res.status(500).json({ error: "Could not create product" });
 }
});

router.put("/:id", requireAdmin, async (req, res) => {
 try {
 const product =
 (await Product.findOne({ slug: req.params.id })) ||
 (await Product.findById(req.params.id).catch(() => null));
 if (!product) return res.status(404).json({ error: "Product not found" });

 const body = req.body || {};
 const textFields = {
 name: 200,
 brand: 80,
 tag: 40,
 netQuantity: 80,
 unit: 80,
 sku: 80,
 barcode: 80,
 packedOn: 80,
 bestBefore: 80,
 ingredients: 4000,
 storage: 300,
 origin: 200,
 blurb: 300,
 description: 8000,
 };
 Object.keys(textFields).forEach((key) => {
 if (body[key] !== undefined) product[key] = cleanText(body[key], textFields[key]);
 });
 if (body.category !== undefined) {
 const category = String(body.category || "").trim();
 if (!VALID_CATEGORY_IDS.has(category)) {
 return res.status(400).json({ error: "Invalid category" });
 }
 product.category = category;
 }
 if (body.image !== undefined) {
 const image = cleanText(body.image, 500);
 if (!isSafeImagePath(image)) {
 return res.status(400).json({ error: "Invalid image path" });
 }
 product.image = image;
 }
 if (body.price != null || body.mrp != null) {
 const price = body.price != null ? Number(body.price) : product.price;
 const mrp = body.mrp != null ? Number(body.mrp) : product.mrp;
 const moneyErr = validateMoneyFields(price, mrp);
 if (moneyErr) return res.status(400).json({ error: moneyErr });
 product.price = price;
 product.mrp = mrp;
 }
 if (body.cost != null) {
 const cost = Number(body.cost);
 if (!isValidPrice(cost)) return res.status(400).json({ error: "Invalid cost" });
 product.cost = cost;
 }
 if (body.sortOrder != null) {
 const sortOrder = Number(body.sortOrder);
 if (!Number.isFinite(sortOrder)) return res.status(400).json({ error: "Invalid sort order" });
 product.sortOrder = sortOrder;
 }
 // Do not allow mass-assignment of rating/reviews from admin body
 if (body.tags !== undefined || body.tag !== undefined) {
 product.tags = normalizeTags(body.tags !== undefined ? body.tags : product.tags, body.tag)
 .map((t) => cleanText(t, 40))
 .filter(Boolean);
 if (body.tag !== undefined) product.tag = cleanText(body.tag || product.tags[0] || "", 40) || null;
 else if (!product.tag && product.tags[0]) product.tag = product.tags[0];
 }
 if (body.status !== undefined || body.active !== undefined) {
 product.status = resolveStatus(body, product.status || "available");
 product.active = product.status === "available";
 }
 if (body.slug) {
 const next = slugify(body.slug) || product.slug;
 if (next !== product.slug) {
 const clash = await Product.findOne({ slug: next, _id: { $ne: product._id } });
 if (clash) return res.status(400).json({ error: "Slug already in use" });
 product.slug = next;
 }
 }
 if (body.specifications !== undefined) {
 product.specifications = linesToArray(body.specifications)
 .map((s) => cleanText(s, 300))
 .filter(Boolean);
 }
 if (body.packagingText !== undefined) {
 product.packagingText = linesToArray(body.packagingText)
 .map((s) => cleanText(s, 300))
 .filter(Boolean);
 }
 // Only replace sizes when explicitly provided with at least one valid size
 if (Array.isArray(body.sizes) && body.sizes.length) {
 const nextSizes = body.sizes
 .map((s) => ({
 label: cleanText(s.label || "1 unit", 80) || "1 unit",
 price: Number(s.price),
 sku: cleanText(s.sku || "", 80),
 }))
 .filter((s) => isValidPrice(s.price));
 if (!nextSizes.length) {
 return res.status(400).json({ error: "At least one valid size/price is required" });
 }
 product.sizes = nextSizes;
 }

 applyMainSizeToDoc(product);

 await product.save();
 invalidateCatalogCache();
 res.json({ product: toPublic(product, { includePrivate: true }) });
 } catch (err) {
 if (err && (err.code === 11000 || err.code === "E11000")) {
 return res.status(409).json({ error: "A product with this slug already exists" });
 }
 console.error(err);
 res.status(500).json({ error: "Could not update product" });
 }
});

router.delete("/:id", requireAdmin, async (req, res) => {
 try {
 const product =
 (await Product.findOne({ slug: req.params.id })) ||
 (await Product.findById(req.params.id).catch(() => null));
 if (!product) return res.status(404).json({ error: "Product not found" });

 if (req.query.hard === "1") {
 await product.deleteOne();
 invalidateCatalogCache();
 return res.json({ ok: true, deleted: true });
 }

 product.status = "archived";
 product.active = false;
 await product.save();
 invalidateCatalogCache();
 res.json({ ok: true, product: toPublic(product, { includePrivate: true }) });
 } catch (err) {
 res.status(500).json({ error: "Could not delete product" });
 }
});

router.warmPublicCatalogCache = warmPublicCatalogCache;
module.exports = router;
