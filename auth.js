import { betterAuth } from "better-auth";
import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { getDb } from "./db.js";

// Better Auth mounted on the existing Express server (see index.js via toNodeHandler).
// Same MongoDB singleton/DB as the app APIs: no second client, no Next.js handler.
const db = await getDb();

export function normalizeRole(r) {
  if (r === "admin") return "admin";
  if (r === "vendor") return "vendor";
  return "user"; // "user" | legacy "customer" | missing | anything else
}
function sanitizeRole(r) { return (r === "vendor") ? "vendor" : "user"; } // admin never from client

const socialProviders = {};
if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET)
  socialProviders.google = { clientId: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET };
if (process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET)
  socialProviders.github = { clientId: process.env.GITHUB_CLIENT_ID, clientSecret: process.env.GITHUB_CLIENT_SECRET };

// NOTE: BETTER_AUTH_URL may be unset — or copied from the local .env as
// http://localhost:5000 — on Vercel (observed live: session cookie came back
// Lax without Secure), so in production ignore a localhost value and fall back
// to the public API URL instead.
const isProduction =
  process.env.NODE_ENV === "production" || !!process.env.VERCEL_ENV || !!process.env.VERCEL;
const envAuthURL = (process.env.BETTER_AUTH_URL || "").replace(/\/+$/, "");
const authBaseURL =
  !envAuthURL || (isProduction && /localhost|127\.0\.0\.1/.test(envAuthURL))
    ? isProduction
      ? "https://pizzahubserver-two.vercel.app"
      : "http://localhost:5000"
    : envAuthURL;
// Frontend (pizza-hub-steel.vercel.app) and API (pizzahubserver-two.vercel.app) are
// different sites (*.vercel.app is a public suffix), so Better Auth's default
// SameSite=Lax session cookie is withheld on cross-site fetch requests — login
// succeeds but get-session and /api/me see no cookie and the dashboard bounces back
// to /signin. SameSite=None;Secure is required for cross-site cookies over HTTPS.
const isHttps = authBaseURL.startsWith("https://");

export const auth = betterAuth({
  database: mongodbAdapter(db),
  secret: process.env.BETTER_AUTH_SECRET,
  baseURL: authBaseURL,
  advanced: isHttps
    ? { defaultCookieAttributes: { sameSite: "none", secure: true } }
    : undefined,
  trustedOrigins: [
    ...(process.env.CLIENT_URL || "https://pizza-hub-steel.vercel.app,http://localhost:3000")
      .split(",")
      .map((o) => o.trim().replace(/\/+$/, ""))
      .filter(Boolean),
    "http://localhost:3000",
  ],
  emailAndPassword: { enabled: true },
  socialProviders,
  user: {
    additionalFields: {
      role: { type: ["user", "vendor", "admin"], required: false, defaultValue: "user", input: true },
      premium: { type: "boolean", required: false, defaultValue: false, input: false },
    },
  },
  databaseHooks: {
    user: {
      create: {
        before: async (user) => {
          // Never trust client-sent role/premium. Admin is promoted manually in MongoDB only.
          user.role = sanitizeRole(user.role);
          user.premium = false;
        },
      },
      update: {
        before: async (data) => { delete data.role; delete data.premium; },
      },
    },
  },
});
