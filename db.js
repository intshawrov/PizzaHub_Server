import { MongoClient } from "mongodb";

// Single reusable MongoClient singleton (cached promise). Never closed per-request.
// This fixes MongoTopologyClosedError caused by creating/closing clients repeatedly.
const uri = process.env.MONGODB_URI;
if (!uri) throw new Error("MONGODB_URI is not set");
export const DB_NAME = process.env.MONGODB_DB_NAME || "pizzahub";

const g = globalThis;
if (!g.__pizzaClientPromise) {
  const client = new MongoClient(uri, { maxPoolSize: 10, serverSelectionTimeoutMS: 8000 });
  g.__pizzaClientPromise = client.connect().then(() => client);
  g.__pizzaClientPromise.catch(() => { g.__pizzaClientPromise = null; });
}
export const clientPromise = g.__pizzaClientPromise;
export async function getClient() { return clientPromise; }
export async function getDb() { const c = await clientPromise; return c.db(DB_NAME); }
export async function closeDb() { const c = await clientPromise.catch(() => null); if (c) await c.close(); }
