// GET /api/pay/health - shows which payment settings this deployment has (yes/no only, never the values),
// and whether the PAY_DB database answers. For checking the Cloudflare setup after adding variables.
import { json, ensureSchema, PAY_VERSION } from "../../../lib/pay.js";

const NAMES = [
  "CARTU_API_BASE", "CARTU_API_USER", "CARTU_API_PASSWORD", "PAY_SWEEP_KEY",
  "ZOHO_CLIENT_ID", "ZOHO_CLIENT_SECRET", "ZOHO_REFRESH_TOKEN", "ZOHO_API_DOMAIN", "ZOHO_ACCOUNTS_DOMAIN",
  "ZOHO_BOOKS_ORG_ID", "ZOHO_BOOKS_REFRESH_TOKEN", "ZOHO_BOOKS_TAX_ID", "ZOHO_BOOKS_ITEM_ID", "ZOHO_BOOKS_ACCOUNT_ID",
];

export async function onRequestGet({ env }) {
  const settings = Object.fromEntries(NAMES.map((n) => [n, !!env[n]]));
  let db = "missing";
  if (env.PAY_DB) {
    try { await ensureSchema(env.PAY_DB); db = "ok"; } catch (e) { db = "error: " + e.message; }
  }
  const cartuHost = env.CARTU_API_BASE ? new URL(env.CARTU_API_BASE).host : null;   // host only, not secret
  return json({ version: PAY_VERSION, PAY_DB: db, cartu_host: cartuHost, test_amount_gel: env.PAY_TEST_AMOUNT_GEL || null, settings });
}
