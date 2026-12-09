// GET /api/pay/health - shows which payment settings this deployment has (yes/no only, never the values),
// and whether the PAY_DB database answers. For checking the Cloudflare setup after adding variables.
import { json, ensureSchema, PAY_VERSION, cartuLoginCheck, paymentsConfigured, zohoAccess } from "../../../lib/pay.js";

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
  // ?orders=1: the last 5 orders, without any personal data (ref, state, result, lead yes/no, invoice number, error)
  let orders;
  if (new URL(request.url).searchParams.get("orders") === "1" && env.PAY_DB) {
    await ensureSchema(env.PAY_DB);
    const rows = await env.PAY_DB.prepare("SELECT ref, attempt, state, result, cartu_status, lead_id, invoice_number, note, repairs, created_at, updated_at FROM pay_orders ORDER BY created_at DESC LIMIT 5").all();
    orders = (rows.results || []).map((r) => ({
      ref: r.ref, attempt: r.attempt, state: r.state, result: r.result, cartu_status: r.cartu_status,
      lead: !!r.lead_id, invoice: r.invoice_number || null, repairs: r.repairs, error: r.note || null,
      created: new Date(r.created_at).toISOString(), updated: new Date(r.updated_at).toISOString(),
    }));
  }
  return json({ orders, zoho, cartu_login: cartu, version: PAY_VERSION, PAY_DB: db, cartu_host: cartuHost, test_amount_gel: env.PAY_TEST_AMOUNT_GEL || null, settings });
}

// uses the shared token cache, so this check does not spend Zoho's token-refresh limit
async function tokenInfo(env, kind) {
  try {
    const t = await zohoAccess(env, kind);
    return { token: t.token, info: { ok: true, scope: t.scope, cached: !!t.cached, error: null } };
  } catch (e) {
    return { token: null, info: { ok: false, scope: null, error: e.message } };
  }
}

async function zohoCheck(env) {
  const r = {};
  r.crm = (await tokenInfo(env, "crm")).info;
  try {
    const b = await tokenInfo(env, "books");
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
