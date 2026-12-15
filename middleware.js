import { fromNodeHeaders } from "better-auth/node";
import { ObjectId } from "mongodb";
import { auth, normalizeRole } from "./auth.js";
import { getDb } from "./db.js";

export const oid = (id) => { try { return new ObjectId(id); } catch { return null; } };
// Better Auth Mongo adapter may store _id as ObjectId or string depending on version — match both.
export const userFilter = (id) => { const o = oid(id); return o ? { _id: { $in: [String(id), o] } } : { _id: String(id) }; };
export async function findUserDoc(db, id) {
  return (await db.collection("user").findOne(userFilter(id)));
}

// Trusted identity = Better Auth session + fresh MongoDB user doc (source of truth for role/premium).
export async function getSessionUser(req) {
  const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) }).catch(() => null);
  if (!session?.user) return null;
  const db = await getDb();
  const doc = await findUserDoc(db, session.user.id);
  const u = doc || session.user;
  return {
    id: String(u._id || session.user.id), name: u.name || session.user.name || "",
    email: u.email || session.user.email, image: u.image || session.user.image || null,
    role: normalizeRole(u.role), premium: u.premium === true,
    emailVerified: u.emailVerified ?? session.user.emailVerified ?? false,
    createdAt: u.createdAt || session.user.createdAt || null,
  };
}
export async function requireAuth(req, res, next) {
  const user = await getSessionUser(req);
  if (!user) return res.status(401).json({ success: false, message: "Authentication required" });
  req.user = user; next();
}
export const requireRole = (...roles) => (req, res, next) => {
  if (!req.user) return res.status(401).json({ success: false, message: "Authentication required" });
  if (!roles.includes(req.user.role)) return res.status(403).json({ success: false, message: "Insufficient permissions" });
  next();
};
export const fail = (res, status, message, extra = {}) => res.status(status).json({ success: false, message, ...extra });
export const ok = (res, data = {}, status = 200) => res.status(status).json({ success: true, ...data });
export const CATEGORIES = ["Classic Pizza", "Cheese Pizza", "Chicken Pizza", "Beef Pizza", "BBQ Pizza", "Pepperoni Pizza", "Vegetable Pizza", "Special Pizza"];
