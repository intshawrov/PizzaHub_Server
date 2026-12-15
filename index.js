import "dotenv/config";
import express from "express";
import cors from "cors";
import { toNodeHandler } from "better-auth/node";
import { getDb, closeDb } from "./db.js";
import { auth } from "./auth.js";
import routes from "./routes.js";
import { fileURLToPath } from "node:url";

const app = express();
app.use(cors({ origin: process.env.CLIENT_URL || "http://localhost:3000", credentials: true }));

// Better Auth handler on Express (BEFORE json parser so it can read the raw body).
app.all("/api/auth/*splat", toNodeHandler(auth));

app.use(express.json({ limit: "1mb" }));
// Locally-stored uploads (fallback when IMGBB_API_KEY is not set, see routes.js /upload/image)
app.use("/uploads", express.static(fileURLToPath(new URL("./uploads/", import.meta.url))));
app.get("/", (_req, res) => res.json({ name: "PizzaHub API", ok: true }));
app.get("/health", (_req, res) => res.json({ ok: true }));
app.use("/api", routes);
app.use((_req, res) => res.status(404).json({ success: false, message: "API route not found" }));
app.use((err, _req, res, _next) => { console.error(err); res.status(500).json({ success: false, message: "Server error" }); });

const PORT = process.env.PORT || 5000;
async function start() {
  const db = await getDb();
  await Promise.all([
    db.collection("products").createIndex({ status: 1, createdAt: -1 }),
    db.collection("products").createIndex({ vendorId: 1, createdAt: -1 }),
    db.collection("orders").createIndex({ customerId: 1, createdAt: -1 }),
    db.collection("orders").createIndex({ vendorId: 1, createdAt: -1 }),
    db.collection("payments").createIndex({ stripeSessionId: 1 }, { unique: true }),
    db.collection("payments").createIndex({ userId: 1, createdAt: -1 }),
    db.collection("categories").createIndex({ name: 1 }, { unique: true }),
  ]);
  app.listen(PORT, () => console.log(`PizzaHub API on port ${PORT} (db=${db.databaseName})`));
}
start().catch(async (e) => { console.error("Failed to start:", e.message); process.exit(1); });
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, async () => { await closeDb(); process.exit(0); });
