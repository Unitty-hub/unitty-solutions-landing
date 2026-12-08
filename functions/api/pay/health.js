// GET /api/pay/health - shows which payment settings this deployment has (yes/no only, never the values),
// and whether the PAY_DB database answers. For checking the Cloudflare setup after adding variables.
import { json, ensureSchema, PAY_VERSION, cartuLoginCheck, paymentsConfigured } from "../../../lib/pay.js";

const NAMES = [
  "CARTU_API_BASE", "CARTU_API_USER", "CARTU_API_PASSWORD", "PAY_SWEEP_KEY",
  "ZOHO_CLIENT_ID", "ZOHO_CLIENT_SECRET", "ZOHO_REFRESH_TOKEN", "ZOHO_API_DOMAIN", "ZOHO_ACCOUNTS_DOMAIN",
  "ZOHO_BOOKS_ORG_ID", "ZOHO_BOOKS_REFRESH_TOKEN", "ZOHO_BOOKS_TAX_ID", "ZOHO_BOOKS_ITEM_ID", "ZOHO_BOOKS_ACCOUNT_ID",
];

export async function onRequestGet({ env, request }) {
  const settings = Object.fromEntries(NAMES.map((n) => [n, !!env[n]]));
  let db = "missing";
  if (env.PAY_DB) {
    try { await ensureSchema(env.PAY_DB); db = "ok"; } catch (e) { db = "error: " + e.message; }
  }
  const cartuHost = env.CARTU_API_BASE ? new URL(env.CARTU_API_BASE).host : null;   // host only, not secret
  // ?cartu=1 also asks Cartu about a made-up order, to test the API login (creates nothing)
  const cartu = new URL(request.url).searchParams.get("cartu") === "1" && paymentsConfigured(env) ? await cartuLoginCheck(env) : undefined;
  // ?zoho=1: read-only Zoho checks - token scopes (CRM + Books), Books organization id and VAT tax id
  const zoho = new URL(request.url).searchParams.get("zoho") === "1" ? await zohoCheck(env) : undefined;
  return json({ zoho, cartu_login: cartu, version: PAY_VERSION, PAY_DB: db, cartu_host: cartuHost, test_amount_gel: env.PAY_TEST_AMOUNT_GEL || null, settings });
}

async function tokenInfo(env, refreshToken) {
  const url = new URL(`${env.ZOHO_ACCOUNTS_DOMAIN}/oauth/v2/token`);
  url.searchParams.set("refresh_token", refreshToken || "");
  url.searchParams.set("client_id", env.ZOHO_CLIENT_ID || "");
  url.searchParams.set("client_secret", env.ZOHO_CLIENT_SECRET || "");
  url.searchParams.set("grant_type", "refresh_token");
  const res = await fetch(url.toString(), { method: "POST" });
  const out = await res.json().catch(() => ({}));
  return { token: out.access_token, info: { ok: !!out.access_token, scope: out.scope || null, api_domain: out.api_domain || null, error: out.error || null } };
}

async function zohoCheck(env) {
  const r = {};
  try { r.crm = (await tokenInfo(env, env.ZOHO_REFRESH_TOKEN)).info; } catch (e) { r.crm = { error: e.message }; }
  try {
    const b = await tokenInfo(env, env.ZOHO_BOOKS_REFRESH_TOKEN || env.ZOHO_REFRESH_TOKEN);
    r.books_token = b.info;
    if (b.token) {
      const base = (env.ZOHO_BOOKS_API_DOMAIN || env.ZOHO_API_DOMAIN || "").replace(/\/+$/, "");
      const h = { Authorization: `Zoho-oauthtoken ${b.token}` };
      const orgs = await fetch(`${base}/books/v3/organizations`, { headers: h }).then((x) => x.json()).catch((e) => ({ message: e.message }));
      r.books_orgs = (orgs.organizations || []).map((o) => ({ id: o.organization_id, name: o.name, matches_setting: String(o.organization_id) === String(env.ZOHO_BOOKS_ORG_ID) }));
      if (!orgs.organizations) r.books_orgs_error = { code: orgs.code, message: orgs.message };
      if (env.ZOHO_BOOKS_TAX_ID && env.ZOHO_BOOKS_ORG_ID) {
        const tax = await fetch(`${base}/books/v3/settings/taxes/${encodeURIComponent(env.ZOHO_BOOKS_TAX_ID)}?organization_id=${encodeURIComponent(env.ZOHO_BOOKS_ORG_ID)}`, { headers: h }).then((x) => x.json()).catch((e) => ({ message: e.message }));
        r.books_tax = tax.tax ? { ok: true, name: tax.tax.tax_name, percentage: tax.tax.tax_percentage } : { ok: false, code: tax.code, message: tax.message };
      }
    }
  } catch (e) { r.books_error = e.message; }
  return r;
}
