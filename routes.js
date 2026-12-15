import express from "express";
import multer from "multer";
import Stripe from "stripe";
import { ObjectId } from "mongodb";
import { getDb } from "./db.js";
import { requireAuth, requireRole, fail, ok, CATEGORIES, userFilter, findUserDoc } from "./middleware.js";
import { normalizeRole } from "./auth.js";
import { mkdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const r = express.Router();
const pub = (u) => u && ({ id: u.id, name: u.name, email: u.email, image: u.image, role: u.role, premium: u.premium });
const oid = (id) => { try { return new ObjectId(id); } catch { return id; } };
const now = () => new Date();
async function userDoc(id) { const db = await getDb(); return findUserDoc(db, id); }
async function cats(db) { const c = await db.collection("categories").find({}).sort({ name: 1 }).toArray(); return c.length ? c.map(x => x.name) : CATEGORIES; }

// ---------- ImgBB upload (key server-side only) ----------
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 }, fileFilter: (_req, f, cb) => cb(null, ["image/jpeg", "image/png", "image/webp", "image/gif"].includes(f.mimetype)) });
r.post("/upload/image", upload.single("image"), async (req, res) => {
  if (!req.file) return fail(res, 400, "Please upload a valid image (jpg/png/webp/gif, max 5MB)");
  const key = process.env.IMGBB_API_KEY;
  if (!key || key === "your_imgbb_api_key") {
    // No ImgBB key configured: store locally and serve from this server (index.js mounts /uploads).
    // Keeps signup/profile/product images working in local dev; set IMGBB_API_KEY for external hosting.
    try {
      const ext = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" }[req.file.mimetype] || "jpg";
      const dir = fileURLToPath(new URL("./uploads/", import.meta.url));
      await mkdir(dir, { recursive: true });
      const name = `${randomUUID()}.${ext}`;
      await writeFile(dir + name, req.file.buffer);
      const base = (process.env.BETTER_AUTH_URL || `${req.protocol}://${req.get("host")}`).replace(/\/$/, "");
      return ok(res, { url: `${base}/uploads/${name}`, local: true });
    } catch (e) { return fail(res, 500, "Image upload failed: " + e.message); }
  }
  try {
    const form = new FormData(); form.append("image", req.file.buffer.toString("base64"));
    const up = await fetch(`https://api.imgbb.com/1/upload?key=${encodeURIComponent(key)}`, { method: "POST", body: form });
    const j = await up.json();
    if (!up.ok || !j.success) return fail(res, 502, j?.error?.message || "ImgBB upload failed");
    return ok(res, { url: j.data.url, displayUrl: j.data.display_url, thumbUrl: j.data.thumb?.url });
  } catch (e) { return fail(res, 502, "ImgBB upload failed: " + e.message); }
});

// ---------- Me / profile / categories ----------
r.get("/me", requireAuth, (req, res) => ok(res, { user: pub(req.user) }));
r.patch("/profile", requireAuth, async (req, res) => {
  const { name, image } = req.body || {}; const $set = { updatedAt: now() };
  if (typeof name === "string" && name.trim()) $set.name = name.trim().slice(0, 80);
  if (typeof image === "string") $set.image = image.slice(0, 2000);
  const db = await getDb(); await db.collection("user").updateOne(userFilter(req.user.id), { $set });
  const u = await userDoc(req.user.id);
  return ok(res, { user: { id: String(u._id), name: u.name, email: u.email, image: u.image || null, role: normalizeRole(u.role), premium: u.premium === true } });
});
r.get("/categories", async (_req, res) => { const db = await getDb(); return ok(res, { categories: await cats(db) }); });
r.post("/admin/categories", requireAuth, requireRole("admin"), async (req, res) => {
  const name = String(req.body?.name || "").trim(); if (!name) return fail(res, 400, "Category name required");
  const db = await getDb(); await db.collection("categories").updateOne({ name }, { $set: { name, updatedAt: now() } }, { upsert: true });
  return ok(res, { categories: await cats(db) });
});
r.delete("/admin/categories/:name", requireAuth, requireRole("admin"), async (req, res) => {
  const db = await getDb(); await db.collection("categories").deleteOne({ name: decodeURIComponent(req.params.name) });
  return ok(res, { categories: await cats(db) });
});

// ---------- Products ----------
function validProduct(b) {
  if (!b || typeof b.name !== "string" || !b.name.trim()) return "Product name is required";
  if (!(Number(b.price) > 0)) return "Valid price is required";
  if (typeof b.image !== "string" || !b.image.trim()) return "Product image is required";
  return null;
}
r.get("/products/public", async (req, res) => {
  const db = await getDb(); const f = { status: "approved" }; const q = req.query;
  if (q.category) f.category = q.category;
  if (q.search) f.name = { $regex: q.search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
  const min = Number(q.minPrice), max = Number(q.maxPrice);
  if (min > 0 || max > 0) { f.price = {}; if (min > 0) f.price.$gte = min; if (max > 0) f.price.$lte = max; }
  const sort = q.sort === "price-asc" ? { price: 1 } : q.sort === "price-desc" ? { price: -1 } : { createdAt: -1 };
  const page = Math.max(1, Number(q.page) || 1), limit = Math.min(48, Math.max(1, Number(q.limit) || 12));
  const [products, total] = await Promise.all([db.collection("products").find(f).sort(sort).skip((page - 1) * limit).limit(limit).toArray(), db.collection("products").countDocuments(f)]);
  return ok(res, { products, total, page, pages: Math.ceil(total / limit) || 1 });
});
r.get("/products/:id", async (req, res) => { // optional auth: owner/admin may see own unapproved
  const db = await getDb(); const p = await db.collection("products").findOne({ _id: oid(req.params.id) });
  if (!p) return fail(res, 404, "Product not found");
  if (p.status !== "approved") { const { getSessionUser } = await import("./middleware.js"); const u = await getSessionUser(req); if (!u || (u.id !== String(p.vendorId) && u.role !== "admin")) return fail(res, 404, "Product not found"); }
  return ok(res, { product: p });
});
r.post("/products", requireAuth, requireRole("vendor"), async (req, res) => {
  // No Premium/subscription required: any vendor may add products. New products
  // are created as "pending" and only appear publicly after admin approval.
  const err = validProduct(req.body); if (err) return fail(res, 400, err);
  const db = await getDb(); const allowed = await cats(db);
  const category = req.body.category;
  if (!allowed.includes(category)) return fail(res, 400, "Invalid category");
  const doc = { name: req.body.name.trim().slice(0, 120), description: String(req.body.description || "").slice(0, 2000), price: Number(req.body.price), category, image: req.body.image, vendorId: req.user.id, vendorName: req.user.name, vendorEmail: req.user.email, status: "pending", createdAt: now(), updatedAt: now() };
  const ins = await db.collection("products").insertOne(doc);
  return ok(res, { product: { ...doc, _id: ins.insertedId } }, 201);
});
r.get("/vendor/products", requireAuth, requireRole("vendor"), async (req, res) => {
  const db = await getDb(); const f = { vendorId: req.user.id }; if (req.query.status) f.status = req.query.status;
  return ok(res, { products: await db.collection("products").find(f).sort({ createdAt: -1 }).toArray() });
});
r.put("/products/:id", requireAuth, requireRole("vendor"), async (req, res) => {
  const db = await getDb(); const p = await db.collection("products").findOne({ _id: oid(req.params.id) });
  if (!p || String(p.vendorId) !== req.user.id) return fail(res, 404, "Product not found");
  const err = validProduct({ ...p, ...req.body }); if (err) return fail(res, 400, err);
  const allowed = await cats(db); const $set = { name: req.body.name.trim().slice(0, 120), description: String(req.body.description ?? p.description ?? "").slice(0, 2000), price: Number(req.body.price), category: req.body.category, image: req.body.image, updatedAt: now() };
  if (!allowed.includes($set.category)) return fail(res, 400, "Invalid category");
  const changed = ["name", "description", "price", "category", "image"].some(k => String($set[k]) !== String(p[k]));
  if (changed && p.status === "approved") $set.status = "pending"; // re-approval required
  await db.collection("products").updateOne({ _id: p._id }, { $set });
  return ok(res, { product: await db.collection("products").findOne({ _id: p._id }) });
});
r.delete("/products/:id", requireAuth, requireRole("vendor"), async (req, res) => {
  const db = await getDb(); const p = await db.collection("products").findOne({ _id: oid(req.params.id) });
  if (!p || String(p.vendorId) !== req.user.id) return fail(res, 404, "Product not found");
  await db.collection("products").deleteOne({ _id: p._id }); return ok(res, { deleted: true });
});
r.get("/admin/products", requireAuth, requireRole("admin"), async (req, res) => {
  const db = await getDb(); const f = {}; if (req.query.status) f.status = req.query.status;
  if (req.query.search) f.name = { $regex: String(req.query.search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
  return ok(res, { products: await db.collection("products").find(f).sort({ createdAt: -1 }).limit(200).toArray() });
});
r.patch("/admin/products/:id/status", requireAuth, requireRole("admin"), async (req, res) => {
  const status = req.body?.status; if (!["approved", "rejected", "pending"].includes(status)) return fail(res, 400, "Invalid status");
  const db = await getDb(); const p = await db.collection("products").findOne({ _id: oid(req.params.id) }); if (!p) return fail(res, 404, "Product not found");
  await db.collection("products").updateOne({ _id: p._id }, { $set: { status, updatedAt: now() } });
  return ok(res, { product: await db.collection("products").findOne({ _id: p._id }) });
});

// ---------- Orders (no real money: demo label only) ----------
async function enrichOrders(db, list) {
  const users = await db.collection("user").find({}).project({ _id: 1, name: 1, email: 1, image: 1 }).toArray();
  const byId = Object.fromEntries(users.map(u => [String(u._id), { id: String(u._id), name: u.name, email: u.email, image: u.image || null }]));
  return list.map(o => ({ ...o, customer: byId[String(o.customerId)] || { name: o.customerName, email: o.customerEmail }, vendor: byId[String(o.vendorId)] || { name: o.vendorName, email: o.vendorEmail } }));
}
r.post("/orders", requireAuth, async (req, res) => {
  const qty = Math.floor(Number(req.body?.quantity)); if (!(qty >= 1 && qty <= 50)) return fail(res, 400, "Quantity must be 1-50");
  const db = await getDb(); const p = await db.collection("products").findOne({ _id: oid(req.body?.productId) });
  if (!p || p.status !== "approved") return fail(res, 404, "Product not available");
  const doc = { customerId: req.user.id, customerName: req.user.name, customerEmail: req.user.email, productId: String(p._id), vendorId: String(p.vendorId), vendorName: p.vendorName, vendorEmail: p.vendorEmail, productName: p.name, productImage: p.image, category: p.category, price: p.price, quantity: qty, total: Math.round(p.price * qty * 100) / 100, status: "pending", paymentType: "demo", createdAt: now(), updatedAt: now() };
  const ins = await db.collection("orders").insertOne(doc);
  return ok(res, { order: { ...doc, _id: ins.insertedId } }, 201);
});
r.get("/orders/mine", requireAuth, async (req, res) => { const db = await getDb(); return ok(res, { orders: await enrichOrders(db, await db.collection("orders").find({ customerId: req.user.id }).sort({ createdAt: -1 }).toArray()) }); });
r.patch("/orders/:id/cancel", requireAuth, async (req, res) => {
  const db = await getDb(); const o = await db.collection("orders").findOne({ _id: oid(req.params.id) });
  if (!o || String(o.customerId) !== req.user.id) return fail(res, 404, "Order not found");
  if (o.status !== "pending") return fail(res, 409, "Only pending orders can be cancelled by the customer");
  await db.collection("orders").updateOne({ _id: o._id }, { $set: { status: "cancelled", updatedAt: now() } });
  return ok(res, { order: await db.collection("orders").findOne({ _id: o._id }) });
});
r.get("/vendor/orders", requireAuth, requireRole("vendor"), async (req, res) => {
  const db = await getDb(); const f = { vendorId: req.user.id }; if (req.query.status) f.status = req.query.status;
  return ok(res, { orders: await enrichOrders(db, await db.collection("orders").find(f).sort({ createdAt: -1 }).toArray()) });
});
const TRANSITIONS = { pending: ["accepted", "cancelled"], accepted: ["completed", "cancelled"], completed: [], cancelled: [] };
r.patch("/vendor/orders/:id/status", requireAuth, requireRole("vendor"), async (req, res) => {
  const next = req.body?.status; if (!["accepted", "cancelled", "completed"].includes(next)) return fail(res, 400, "Invalid status");
  const db = await getDb(); const o = await db.collection("orders").findOne({ _id: oid(req.params.id) });
  if (!o || String(o.vendorId) !== req.user.id) return fail(res, 404, "Order not found");
  if (!(TRANSITIONS[o.status] || []).includes(next)) return fail(res, 409, `Cannot move order from ${o.status} to ${next}`);
  await db.collection("orders").updateOne({ _id: o._id }, { $set: { status: next, updatedAt: now() } });
  return ok(res, { order: await db.collection("orders").findOne({ _id: o._id }) });
});
r.get("/admin/orders", requireAuth, requireRole("admin"), async (req, res) => {
  const db = await getDb(); const f = {}; if (req.query.status) f.status = req.query.status;
  if (req.query.search) { const rx = { $regex: String(req.query.search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" }; f.$or = [{ productName: rx }, { customerName: rx }, { customerEmail: rx }, { vendorName: rx }]; }
  return ok(res, { orders: await enrichOrders(db, await db.collection("orders").find(f).sort({ createdAt: -1 }).limit(300).toArray()) });
});

// ---------- Stats ----------
r.get("/user/stats", requireAuth, async (req, res) => {
  const db = await getDb(); const all = await db.collection("orders").find({ customerId: req.user.id }).sort({ createdAt: -1 }).toArray();
  const c = s => all.filter(o => o.status === s).length;
  return ok(res, { stats: { total: all.length, pending: c("pending"), accepted: c("accepted"), cancelled: c("cancelled"), completed: c("completed") }, recentOrders: await enrichOrders(db, all.slice(0, 5)) });
});
r.get("/vendor/stats", requireAuth, requireRole("vendor"), async (req, res) => {
  const db = await getDb();
  const [prods, ords] = await Promise.all([db.collection("products").find({ vendorId: req.user.id }).toArray(), db.collection("orders").find({ vendorId: req.user.id }).sort({ createdAt: -1 }).toArray()]);
  const pc = s => prods.filter(p => p.status === s).length, oc = s => ords.filter(o => o.status === s).length;
  return ok(res, { stats: { totalProducts: prods.length, approved: pc("approved"), pending: pc("pending"), rejected: pc("rejected"), totalOrders: ords.length, pendingOrders: oc("pending"), acceptedOrders: oc("accepted"), cancelledOrders: oc("cancelled"), completedOrders: oc("completed") }, recentOrders: await enrichOrders(db, ords.slice(0, 5)) });
});
r.get("/admin/stats", requireAuth, requireRole("admin"), async (req, res) => {
  const db = await getDb();
  const [users, prods, ords] = await Promise.all([db.collection("user").find({}).toArray(), db.collection("products").find({}).toArray(), db.collection("orders").find({}).toArray()]);
  const roles = users.map(u => normalizeRole(u.role));
  const c = (a, v) => a.filter(x => x === v).length, os = s => ords.filter(o => o.status === s).length;
  return ok(res, { stats: { totalUsers: users.length, vendors: c(roles, "vendor"), customers: c(roles, "user"), admins: c(roles, "admin"), premiumVendors: users.filter(u => normalizeRole(u.role) === "vendor" && u.premium === true).length, totalProducts: prods.length, pendingProducts: prods.filter(p => p.status === "pending").length, approvedProducts: prods.filter(p => p.status === "approved").length, totalOrders: ords.length, pendingOrders: os("pending"), completedOrders: os("completed"), acceptedOrders: os("accepted"), cancelledOrders: os("cancelled") } });
});

// ---------- Stripe Premium (NO webhooks: backend verification only) ----------
const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;
const PRICE_ID = process.env.STRIPE_PRICE_ID || "price_1UmIS5Cu8S5dmqxoviQUFpdJ";
r.post("/stripe/create-checkout-session", requireAuth, requireRole("vendor"), async (req, res) => {
  if (!stripe) return fail(res, 503, "Stripe is not configured on the server");
  if (req.user.premium) return fail(res, 409, "Premium is already active", { code: "ALREADY_PREMIUM" });
  const base = (process.env.CLIENT_URL || "http://localhost:3000").replace(/\/$/, "");
  try {
    const session = await stripe.checkout.sessions.create({
      mode: "payment", customer_email: req.user.email, client_reference_id: req.user.id,
      line_items: [{ price: PRICE_ID, quantity: 1 }],
      metadata: { userId: req.user.id, email: req.user.email, priceId: PRICE_ID, purpose: "vendor_premium" },
      success_url: `${base}/dashboard/premium/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${base}/dashboard/premium/cancel`,
    });
    return ok(res, { url: session.url, sessionId: session.id }, 201);
  } catch (e) { return fail(res, 502, "Could not create checkout session: " + e.message); }
});
r.post("/stripe/verify-payment", requireAuth, requireRole("vendor"), async (req, res) => {
  if (!stripe) return fail(res, 503, "Stripe is not configured on the server");
  const sessionId = String(req.body?.sessionId || ""); if (!sessionId.startsWith("cs_")) return fail(res, 400, "Invalid session_id");
  const db = await getDb(); const payments = db.collection("payments");
  const existing = await payments.findOne({ stripeSessionId: sessionId }); // idempotent replay
  if (existing) return ok(res, { premium: true, alreadyVerified: true, payment: existing });
  if (req.user.premium) return fail(res, 409, "Premium is already active", { code: "ALREADY_PREMIUM" });
  let session, items;
  try { session = await stripe.checkout.sessions.retrieve(sessionId); items = await stripe.checkout.sessions.listLineItems(sessionId, { limit: 10 }); }
  catch { return fail(res, 404, "Checkout session not found in Stripe"); }
  const line = items?.data?.[0];
  const bad = (m) => fail(res, 422, m);
  if (session.client_reference_id !== req.user.id || session.metadata?.userId !== req.user.id) return bad("Session does not belong to the current user");
  if (session.metadata?.email !== req.user.email) return bad("Session email mismatch");
  if (session.mode !== "payment") return bad("Session is not a payment session");
  if (session.payment_status !== "paid") return fail(res, 422, "Payment is not completed", { paymentStatus: session.payment_status });
  if (!line || line.price?.id !== PRICE_ID || line.quantity !== 1) return bad("Price or quantity mismatch");
  if (!(session.amount_total > 0)) return bad("Invalid amount");
  const doc = { userId: req.user.id, userEmail: req.user.email, stripeSessionId: session.id, stripePaymentIntentId: session.payment_intent || null, priceId: PRICE_ID, amount: session.amount_total, currency: session.currency, status: "paid", createdAt: now(), verifiedAt: now() };
  try { await payments.insertOne(doc); } // unique index on stripeSessionId guards races
  catch (e) { if (e.code === 11000) return ok(res, { premium: true, alreadyVerified: true }); throw e; }
  await db.collection("user").updateOne(userFilter(req.user.id), { $set: { premium: true, premiumAt: now(), stripeSessionId: session.id, stripePaymentIntentId: session.payment_intent || null, updatedAt: now() } });
  return ok(res, { premium: true, payment: doc });
});
r.get("/stripe/payment-status", requireAuth, async (req, res) => {
  const db = await getDb();
  const payments = await db.collection("payments").find({ userId: req.user.id }).sort({ createdAt: -1 }).toArray();
  return ok(res, { premium: req.user.premium, payments });
});
r.get("/admin/payments", requireAuth, requireRole("admin"), async (req, res) => {
  const db = await getDb();
  const pays = await db.collection("payments").find({}).sort({ createdAt: -1 }).limit(300).toArray();
  const ids = pays.flatMap(p => { const o = oid(p.userId); return o ? [String(p.userId), o] : [String(p.userId)]; });
  const users = await db.collection("user").find({ _id: { $in: ids } }).project({ _id: 1, name: 1, email: 1, premium: 1 }).toArray();
  const byId = Object.fromEntries(users.map(u => [String(u._id), u]));
  return ok(res, { payments: pays.map(p => ({ ...p, userName: byId[String(p.userId)]?.name || "", premiumActive: byId[String(p.userId)]?.premium === true })) });
});

// ---------- Admin users ----------
r.get("/admin/users", requireAuth, requireRole("admin"), async (req, res) => {
  const db = await getDb(); const q = req.query; const all = await db.collection("user").find({}).sort({ createdAt: -1 }).toArray();
  let list = all.map(u => ({ id: String(u._id), name: u.name, email: u.email, image: u.image || null, role: normalizeRole(u.role), premium: u.premium === true, emailVerified: !!u.emailVerified, createdAt: u.createdAt }));
  if (q.role) list = list.filter(u => u.role === normalizeRole(q.role));
  if (q.premium === "true") list = list.filter(u => u.premium); else if (q.premium === "false") list = list.filter(u => !u.premium);
  if (q.search) { const s = String(q.search).toLowerCase(); list = list.filter(u => (u.name || "").toLowerCase().includes(s) || (u.email || "").toLowerCase().includes(s)); }
  return ok(res, { users: list, total: list.length });
});
r.get("/admin/users/:id", requireAuth, requireRole("admin"), async (req, res) => {
  const u = await userDoc(req.params.id); if (!u) return fail(res, 404, "User not found");
  const db = await getDb();
  const [prods, ords] = await Promise.all([db.collection("products").countDocuments({ vendorId: String(u._id) }), db.collection("orders").countDocuments({ $or: [{ customerId: String(u._id) }, { vendorId: String(u._id) }] })]);
  return ok(res, { user: { id: String(u._id), name: u.name, email: u.email, image: u.image || null, role: normalizeRole(u.role), premium: u.premium === true, emailVerified: !!u.emailVerified, createdAt: u.createdAt, premiumAt: u.premiumAt || null, productCount: prods, orderCount: ords } });
});

export default r;
