
import "dotenv/config";
import express from "express";
import cors from "cors";
import { toNodeHandler } from "better-auth/node";
import { getDb } from "./db.js";
import { auth } from "./auth.js";
import routes from "./routes.js";
import { fileURLToPath } from "node:url";

const app = express();

// CLIENT_URL may be set with a trailing slash (e.g. in Vercel env vars);
// browsers send Origin without one, so normalize or CORS silently blocks.
const allowedOrigins = [
  ...(process.env.CLIENT_URL || "https://pizza-hub-steel.vercel.app,http://localhost:3000")
    .split(",")
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean),
  "http://localhost:3000",
];

app.use(
  cors({
    origin: (origin, cb) => {
      if (!origin || allowedOrigins.includes(origin.replace(/\/+$/, ""))) return cb(null, true);
      return cb(new Error(`CORS blocked for origin: ${origin}`));
    },
    credentials: true,
  })
);

app.all("/api/auth/*splat", toNodeHandler(auth));

app.use(express.json({ limit: "1mb" }));

app.use(
  "/uploads",
  express.static(fileURLToPath(new URL("./uploads/", import.meta.url)))
);

app.get("/", (_req, res) =>
  res.json({ name: "PizzaHub API", ok: true })
);

app.get("/health", (_req, res) =>
  res.json({ ok: true })
);

app.use("/api", routes);

app.use((_req, res) =>
  res.status(404).json({
    success: false,
    message: "API route not found",
  })
);

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({
    success: false,
    message: "Server error",
  });
});

// Vercel serverless handler
let dbInitialized = false;
let dbPromise;

async function initializeDatabase() {
  if (dbInitialized) return;

  if (!dbPromise) {
    dbPromise = (async () => {
      const db = await getDb();

      await Promise.all([
        db.collection("products").createIndex({ status: 1, createdAt: -1 }),
        db.collection("products").createIndex({ vendorId: 1, createdAt: -1 }),
        db.collection("orders").createIndex({ customerId: 1, createdAt: -1 }),
        db.collection("orders").createIndex({ vendorId: 1, createdAt: -1 }),
        db.collection("payments").createIndex(
          { stripeSessionId: 1 },
          { unique: true }
        ),
        db.collection("payments").createIndex({ userId: 1, createdAt: -1 }),
        db.collection("categories").createIndex(
          { name: 1 },
          { unique: true }
        ),
      ]);

      dbInitialized = true;
    })();
  }

  await dbPromise;
}

// Vercel serverless handler
const handler = async (req, res) => {
  try {
    await initializeDatabase();

    return app(req, res);
  } catch (error) {
    console.error("Database initialization failed:", error);

    return res.status(500).json({
      success: false,
      message: "Database connection failed",
    });
  }
};

export default handler;

// Local development
if (process.env.NODE_ENV !== "production") {
  const PORT = process.env.PORT || 5000;

  async function startServer() {
    try {
      await initializeDatabase();

      app.listen(PORT, () => {
        console.log(`PizzaHub API running on port ${PORT}`);
      });
    } catch (error) {
      console.error("Failed to start server:", error);
      process.exit(1);
    }
  }

  startServer();
}