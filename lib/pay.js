// Shared code for the Cartu Bank card payment flow (functions/api/pay/*). Added 2026-12-08.
//
// Flow (workshop.unitty.io):
//   1. POST /api/pay/start      form data -> price worked out HERE (never trusted from the browser) -> order saved
//                               in D1 (PAY_DB) -> Cartu register.do -> browser goes to Cartu's card page (formUrl).
//                               Nothing is sent to Zoho yet.
//   2. Cartu reports back in two ways, both end in finalizeOrder():
//        GET/POST /api/pay/callback   Cartu's server notification (dynamicCallbackUrl)
//        POST /api/pay/status         the result page /workshop/pay/result/ after the visitor returns
//      finalizeOrder() asks Cartu for the real status (getOrderStatusExtended.do), then - exactly once per order -
//      creates the Zoho CRM lead with the payment result and, when paid, a paid invoice in Zoho Books.
//   3. POST /api/pay/sweep (cron worker in workers/pay-sweep, plus a small run on every /api/pay/start):
//      orders still unpaid after an hour get their lead as "Payment not completed".
//   4. POST /api/pay/retry      after a failed payment: new Cartu order for the same registration.
//
// Env (Cloudflare Pages -> Settings -> Variables and Secrets). Secrets never go in this public repo.
//   CARTU_API_BASE        UAT:  https://cartubank.uat.radarpayment.online/payment/rest   (production host from Cartu)
//   CARTU_API_USER        API login (UAT: monetto-api)
//   CARTU_API_PASSWORD    API password (secret)
//   PAY_SWEEP_KEY         random string shared with the cron worker (secret)
//   ZOHO_*                as for /api/lead
//   ZOHO_BOOKS_ORG_ID     Zoho Books organization id of Unitty. Unset = no invoices (a CRM note says so).
//   ZOHO_BOOKS_REFRESH_TOKEN  optional: a refresh token with Books scopes; default ZOHO_REFRESH_TOKEN
//   ZOHO_BOOKS_API_DOMAIN     optional, default ZOHO_API_DOMAIN (EU: https://www.zohoapis.eu)
//   ZOHO_BOOKS_ITEM_ID / ZOHO_BOOKS_TAX_ID / ZOHO_BOOKS_ACCOUNT_ID   optional (item, VAT 18% tax, deposit account)
//   PAY_TEST_AMOUNT_GEL   TEST ONLY: charge this amount (e.g. 1) instead of the real price. Remove + redeploy after testing.
// Bindings:
//   PAY_DB                D1 database. The table is created on first use.

import { createZohoLead } from "../functions/api/lead.js";

export const PAY_VERSION = "pay-v2-2026-12-09";
const ZOHO_API_VERSION = "v6";
export const ABANDON_AFTER_MS = 60 * 60 * 1000;     // "Payment not completed" after 1 hour
const CARTU_SESSION_SECS = 1200;                    // the card page stays open 20 minutes
const PROCESSING_STALE_MS = 2 * 60 * 1000;          // a crashed finalize can be taken over after 2 minutes
const REPAIR_AFTER_MS = 2 * 60 * 1000;           // retry a missing lead/invoice after 2 minutes
const KEEP_DONE_MS = 90 * 24 * 60 * 60 * 1000;      // finished orders (with contact data) are deleted after 90 days

// ---------- Products ----------
// Prices include VAT. Extra attendees -25% each, max 3 attendees (same rule as the landing, v13/v34).
export const WORKSHOP = {
  title: "Workshop: Digitalization & AI automation for top managers (22 Dec 2026, 11:00-16:00)",
  maxAttendees: 3,
  extraFactor: 0.75,
  formats: {
    office: { net: 499, label: "Office (Tbilisi)", labelKa: "ოფისში (თბილისი)" },
    online: { net: 299, label: "Online (Google Meet)", labelKa: "ონლაინ (Google Meet)" },
  },
};

export function workshopPrice(format, attendees) {
  const f = WORKSHOP.formats[format];
  if (!f) return null;
  const n = Math.min(WORKSHOP.maxAttendees, Math.max(1, parseInt(attendees, 10) || 1));
  const extraRate = Math.round(f.net * WORKSHOP.extraFactor * 100) / 100;
  const totalTetri = Math.round(f.net * 100) + Math.round(extraRate * 100) * (n - 1);
  return { format, attendees: n, net: f.net, extraRate, totalTetri, total: totalTetri / 100, label: f.label, labelKa: f.labelKa };
}

export const gel = (tetri) => (tetri / 100).toFixed(2);

// ---------- Small helpers ----------

export function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export function serverInfo(request) {
  return {
    ip: request.headers.get("CF-Connecting-IP") || "",
    userAgent: request.headers.get("User-Agent") || "",
    country: (request.cf && request.cf.country) || "",
    city: (request.cf && request.cf.city) || "",
  };
}

export function paymentsConfigured(env) {
  return !!(env.PAY_DB && env.CARTU_API_BASE && env.CARTU_API_USER && env.CARTU_API_PASSWORD);
}

// WS-7K2M9QXA: 8 random characters, hard to guess (the ref is in the result page URL).
export function newRef() {
  const abc = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return "WS-" + [...bytes].map((b) => abc[b % abc.length]).join("");
}
export const REF_RE = /^WS-[0-9A-Z]{8}$/;

// ---------- D1 ----------

let schemaReady = false;
export async function ensureSchema(db) {
  if (schemaReady) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS pay_orders (
    ref TEXT PRIMARY KEY,
    attempt INTEGER NOT NULL DEFAULT 1,
    order_number TEXT,
    cartu_order_id TEXT,
    amount_tetri INTEGER NOT NULL,
    payload TEXT NOT NULL,
    state TEXT NOT NULL,
    result TEXT,
    cartu_status INTEGER,
    lead_id TEXT,
    invoice_id TEXT,
    invoice_number TEXT,
    note TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    claimed_at INTEGER
  )`).run();
  await db.prepare("CREATE INDEX IF NOT EXISTS pay_orders_state ON pay_orders(state, updated_at)").run();
  try { await db.prepare("ALTER TABLE pay_orders ADD COLUMN repairs INTEGER NOT NULL DEFAULT 0").run(); } catch (e) { /* already there */ }
  await db.prepare("CREATE INDEX IF NOT EXISTS pay_orders_cartu ON pay_orders(cartu_order_id)").run();
  schemaReady = true;
}

export async function getOrder(db, ref) {
  return db.prepare("SELECT * FROM pay_orders WHERE ref = ?").bind(ref).first();
}

async function setOrder(db, ref, fields) {
  const keys = Object.keys(fields);
  const sql = `UPDATE pay_orders SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE ref = ?`;
  return db.prepare(sql).bind(...keys.map((k) => fields[k]), Date.now(), ref).run();
}

// ---------- Zoho access tokens (cached) ----------
// Zoho allows only about 10 access-token refreshes per 10 minutes per refresh token (HTTP 400 above that),
// so tokens are kept for 50 minutes: in memory and in D1 (pay_tokens), shared by every request.

const TOKEN_TTL_MS = 50 * 60 * 1000;
const tokenMem = {};

export async function zohoAccess(env, kind = "crm") {
  const refresh = kind === "books" ? env.ZOHO_BOOKS_REFRESH_TOKEN || env.ZOHO_REFRESH_TOKEN : env.ZOHO_REFRESH_TOKEN;
  const key = kind + ":" + String(refresh || "").slice(-8);      // a new refresh token gets a new cache entry
  const now = Date.now();
  if (tokenMem[key] && tokenMem[key].expires > now) return tokenMem[key];
  const db = env.PAY_DB;
  if (db) {
    await db.prepare("CREATE TABLE IF NOT EXISTS pay_tokens (key TEXT PRIMARY KEY, token TEXT NOT NULL, scope TEXT, expires INTEGER NOT NULL)").run();
    const row = await db.prepare("SELECT token, scope, expires FROM pay_tokens WHERE key = ?").bind(key).first();
    if (row && row.expires > now) return (tokenMem[key] = { token: row.token, scope: row.scope, expires: row.expires, cached: true });
  }
  const url = new URL(`${env.ZOHO_ACCOUNTS_DOMAIN}/oauth/v2/token`);
  url.searchParams.set("refresh_token", refresh || "");
  url.searchParams.set("client_id", env.ZOHO_CLIENT_ID || "");
  url.searchParams.set("client_secret", env.ZOHO_CLIENT_SECRET || "");
  url.searchParams.set("grant_type", "refresh_token");
  const res = await fetch(url.toString(), { method: "POST" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(`Zoho ${kind} token refresh HTTP ${res.status} ${String(data.error || data.error_description || "").slice(0, 120)}`.trim());
  }
  const entry = { token: data.access_token, scope: data.scope || null, expires: now + TOKEN_TTL_MS };
  if (db) await db.prepare("INSERT OR REPLACE INTO pay_tokens (key, token, scope, expires) VALUES (?, ?, ?, ?)").bind(key, entry.token, entry.scope, entry.expires).run();
  console.log("--- zoho token refreshed", kind);
  return (tokenMem[key] = entry);
}

// ---------- Cartu (BPC / RadarPayment REST) ----------

async function cartuCall(env, method, params) {
  const base = String(env.CARTU_API_BASE).replace(/\/+$/, "");
  const form = new URLSearchParams({ userName: env.CARTU_API_USER, password: env.CARTU_API_PASSWORD });
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") form.set(k, String(v));
  const res = await fetch(`${base}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  const out = await res.json().catch(() => ({}));
  // HTTP 200 does not mean success: errorCode must be missing or "0"
  const code = out.errorCode === undefined || out.errorCode === null ? "0" : String(out.errorCode);
  if (!res.ok || code !== "0") {
    const err = new Error(`Cartu ${method}: HTTP ${res.status} errorCode ${code} ${out.errorMessage || ""}`.trim());
    err.cartu = out;
    throw err;
  }
  return out;
}

// Creates the Cartu order and returns { orderId, formUrl }.
export async function cartuRegister(env, { orderNumber, amountTetri, origin, ref }) {
  const returnUrl = `${origin}/workshop/pay/result/?ref=${encodeURIComponent(ref)}`;
  const out = await cartuCall(env, "register.do", {
    orderNumber,
    amount: amountTetri,
    currency: 981,
    returnUrl,
    failUrl: returnUrl,
    language: "ka",
    description: `Unitty workshop ${ref}`,
    sessionTimeoutSecs: CARTU_SESSION_SECS,
    dynamicCallbackUrl: env.CARTU_CALLBACK === "0" ? undefined : `${origin}/api/pay/callback`,
  });
  if (!out.orderId || !out.formUrl) throw new Error("Cartu register.do: no orderId/formUrl " + JSON.stringify(out));
  return { orderId: out.orderId, formUrl: out.formUrl };
}

// Login check without creating an order: asks for a made-up order. "Order not found"-type answers mean the
// login works; "Access denied" means wrong user/password or host.
export async function cartuLoginCheck(env) {
  try {
    await cartuCall(env, "getOrderStatusExtended.do", { orderId: "00000000-0000-0000-0000-000000000000" });
    return { login: "ok" };
  } catch (e) {
    const c = e.cartu || {};
    return { errorCode: c.errorCode ?? null, errorMessage: c.errorMessage || String(e.message).slice(0, 200) };
  }
}

export async function cartuStatus(env, orderId) {
  return cartuCall(env, "getOrderStatusExtended.do", { orderId });
}

// orderStatus: 0 registered, 1 authorized (pre-auth only), 2 paid, 3 cancelled, 4 refunded, 5 ACS auth, 6 declined
function outcomeOf(st) {
  const s = Number(st.orderStatus);
  if (s === 2) return "paid";
  if (s === 3 || s === 4 || s === 6) return "failed";
  return "pending";
}

// ---------- Finalize: one lead (and one invoice) per order ----------
//
// Returns { status: "paid" | "failed" | "not_completed" | "pending" | "processing" | "unknown", ... }.
// opts.abandon = true (sweep): an order that is still unpaid becomes "not_completed".
export async function finalizeOrder(env, waitUntil, ref, opts = {}) {
  const db = env.PAY_DB;
  await ensureSchema(db);
  let row = await getOrder(db, ref);
  if (!row) return { status: "unknown" };
  if (row.state === "done" && !(opts.repair && needsRepair(row))) return summary(row);
  const repairing = row.state === "done";
  const now = Date.now();
  if (row.state === "processing" && now - (row.claimed_at || 0) < PROCESSING_STALE_MS) return summary(row, "processing");

  // 1. the real status, from Cartu
  let outcome = "pending", st = null;
  if (row.cartu_order_id) {
    try {
      st = await cartuStatus(env, row.cartu_order_id);
      outcome = outcomeOf(st);
      if (outcome === "paid" && Number(st.amount) && Number(st.amount) !== row.amount_tetri) {
        console.log("*** amount mismatch", JSON.stringify({ ref, expected: row.amount_tetri, got: st.amount }));
        outcome = "failed";
        st._mismatch = true;
      }
    } catch (e) {
      console.log("*** cartu status failed", ref, e.message);
      // unknown status: wait (the sweep tries again), unless the order is over a day old
      if (!opts.abandon || now - row.updated_at < 24 * ABANDON_AFTER_MS) return summary(row, "pending");
    }
  }
  if (repairing) outcome = row.result;            // the result is already known; only the Zoho part is redone
  else if (outcome === "pending") {
    if (!opts.abandon) return summary(row, "pending");
    outcome = "not_completed";
  }
  console.log(">>> finalize", JSON.stringify({ ref, outcome, orderStatus: st && st.orderStatus, actionCode: st && st.actionCode, via: opts.via }));

  // 2. claim the order, so a callback and the result page arriving together create one lead, not two
  const claim = await db.prepare(
    "UPDATE pay_orders SET state = 'processing', claimed_at = ?, updated_at = ?, repairs = repairs + ? WHERE ref = ? AND (state = ? OR (state = 'processing' AND claimed_at < ?))"
  ).bind(now, now, repairing ? 1 : 0, ref, repairing ? "done" : "pending", now - PROCESSING_STALE_MS).run();
  if (!claim.meta || claim.meta.changes !== 1) return summary(row, "processing");
  row = await getOrder(db, ref);

  const payload = JSON.parse(row.payload);
  const pay = paymentLines(row, outcome, st);
  const statusLabel = { paid: "Paid", failed: "Failed", not_completed: "Not completed" }[outcome];
  const notes = [];

  // 3. Zoho CRM: new lead on the first result; a note on later attempts (retry after a failed payment).
  //    A failed lead never stops the invoice: the error is kept and the sweep tries the lead again.
  let leadId = row.lead_id, leadError = null;
  if (!leadId) {
    const body = { ...payload.body, selected_solutions: [...payload.selection, ...pay].join(" | ") };
    let out;
    try {
      const crm = await zohoAccess(env, "crm");
      out = await createZohoLead({ ...env, __ZOHO_ACCESS_TOKEN: crm.token }, waitUntil, body, payload.server, { paymentStatus: statusLabel });
    } catch (e) {
      out = { ok: false, error: e.message };
    }
    const rec = (out.zoho && out.zoho.data && out.zoho.data[0]) || {};
    const dupId = rec.code === "DUPLICATE_DATA" && rec.details && ((rec.details.duplicate_record && rec.details.duplicate_record.id) || rec.details.id);
    if (out.ok || dupId) {
      leadId = out.ok ? out.lead_id : String(dupId);
      await setOrder(db, ref, { lead_id: leadId });
      // Giorgi 2026-12-08: every new lead also gets a note that says whether the payment went through
      const noteTitle = { paid: "Payment successful", failed: "Payment failed", not_completed: "Payment not completed" }[outcome];
      const dupLine = out.ok ? "" : "\n(Zoho found this person as an existing lead, so the payment was added here instead of a new lead.)";
      await zohoLeadNote(env, leadId, `${noteTitle} (${ref})`, pay.join("\n") + dupLine);
    } else {
      leadError = `${out.error || "?"} ${rec.code || ""} ${rec.message || ""} ${rec.details && rec.details.api_name ? "field " + rec.details.api_name : ""}`.replace(/\s+/g, " ").trim();
      console.log("*** lead not created", ref, leadError);
    }
  } else if (!repairing) {
    await zohoLeadNote(env, leadId, `Payment attempt ${row.attempt}: ${statusLabel} (${ref})`, pay.join("\n"));
    if (env.WORKSHOP_FIELDS === "1") await zohoLeadUpdate(env, leadId, { Workshop_Payment_Status: statusLabel });
  }

  // 4. Zoho Books: paid invoice (once)
  let invoiceId = row.invoice_id, invoiceNumber = row.invoice_number;
  if (outcome === "paid" && !invoiceId) {
    if (!env.ZOHO_BOOKS_ORG_ID) {
      notes.push("Zoho Books invoice NOT created: ZOHO_BOOKS_ORG_ID is not set.");
    } else {
      try {
        const inv = await createBooksInvoice(env, payload, row, st);
        invoiceId = inv.invoice_id;
        invoiceNumber = inv.invoice_number;
        await setOrder(db, ref, { invoice_id: invoiceId, invoice_number: invoiceNumber });
        notes.push(`Zoho Books invoice ${invoiceNumber} created and marked paid (${gel(row.amount_tetri)} GEL).`);
      } catch (e) {
        console.log("*** books invoice failed", ref, e.message);
        notes.push(`Zoho Books invoice FAILED - create it by hand. Error: ${clipStr(e.message, 800)}`);
      }
    }
  }
  if (notes.length && leadId) await zohoLeadNote(env, leadId, `Payment ${ref}: invoice`, notes.join("\n"));
  if (leadError) notes.unshift("LEAD FAILED: " + leadError);

  await setOrder(db, ref, { state: "done", result: outcome, cartu_status: st ? Number(st.orderStatus) : row.cartu_status, claimed_at: null, note: notes.join(" ").slice(0, 500) || null });
  console.log("<<< finalized", JSON.stringify({ ref, outcome, leadId, invoiceNumber }));
  return summary(await getOrder(db, ref));
}

function paymentLines(row, outcome, st) {
  const lines = [
    `Payment: ${{ paid: "PAID by card (Cartu)", failed: "FAILED (Cartu)", not_completed: "NOT COMPLETED (card page left or never opened)" }[outcome]}`,
    `Amount: ${gel(row.amount_tetri)} GEL incl. VAT`,
    `Payment ref: ${row.ref} | attempt ${row.attempt} | Cartu order ${row.cartu_order_id || "-"}`,
  ];
  if (st) {
    const card = (st.cardAuthInfo && st.cardAuthInfo.maskedPan) || "";
    lines.push(`Cartu: orderStatus ${st.orderStatus} | action ${st.actionCode ?? "-"} ${st.actionCodeDescription || ""}${card ? " | card " + card : ""}${st.paymentWay ? " | " + st.paymentWay : ""}${st._mismatch ? " | AMOUNT MISMATCH" : ""}`);
  }
  return lines;
}

// A finished order whose lead or (paid) invoice is still missing, e.g. after a Zoho error. Tried at most 10 times.
const MAX_REPAIRS = 10;
function needsRepair(row) {
  if (row.state !== "done" || !row.result || (row.repairs || 0) >= MAX_REPAIRS) return false;
  return !row.lead_id || (row.result === "paid" && !row.invoice_id);
}

// What the result page may see: no personal data.
function summary(row, status) {
  const p = (() => { try { return JSON.parse(row.payload); } catch (e) { return {}; } })();
  const out = { status: status || row.result || row.state, ref: row.ref, amount: gel(row.amount_tetri) };
  if (p.price) { out.format = p.price.format; out.attendees = p.price.attendees; }
  if (row.invoice_number && out.status === "paid") out.invoice_number = row.invoice_number;
  if (row.lead_id && (out.status === "paid" || out.status === "failed")) {
    out.lead = true;
    out.event_id = p.body && p.body.event_id;
    out.lead_source = p.body && p.body.heardFrom;
  }
  return out;
}

// ---------- Sweep: abandoned orders ----------

export async function sweepOrders(env, waitUntil, { limit = 10 } = {}) {
  const db = env.PAY_DB;
  await ensureSchema(db);
  const now = Date.now();
  const rows = await db.prepare(
    "SELECT ref FROM pay_orders WHERE (state = 'pending' AND updated_at < ?) OR (state = 'processing' AND claimed_at < ?) ORDER BY updated_at LIMIT ?"
  ).bind(now - ABANDON_AFTER_MS, now - PROCESSING_STALE_MS, limit).all();
  const done = [];
  for (const r of rows.results || []) {
    try {
      const out = await finalizeOrder(env, waitUntil, r.ref, { abandon: true, via: "sweep" });
      done.push({ ref: r.ref, status: out.status });
    } catch (e) {
      console.log("*** sweep failed", r.ref, e.message);
      done.push({ ref: r.ref, error: e.message });
    }
  }
  // repair: finished orders still missing their lead or paid invoice (Zoho was down or misconfigured)
  const rep = await db.prepare(
    "SELECT ref FROM pay_orders WHERE state = 'done' AND repairs < ? AND result IS NOT NULL AND (lead_id IS NULL OR (result = 'paid' AND invoice_id IS NULL)) AND updated_at < ? ORDER BY updated_at LIMIT ?"
  ).bind(MAX_REPAIRS, now - REPAIR_AFTER_MS, limit).all();
  for (const r of rep.results || []) {
    try {
      const out = await finalizeOrder(env, waitUntil, r.ref, { repair: true, via: "repair" });
      done.push({ ref: r.ref, repaired: out.status });
    } catch (e) {
      console.log("*** repair failed", r.ref, e.message);
      done.push({ ref: r.ref, error: e.message });
    }
  }
  const purge = await db.prepare("DELETE FROM pay_orders WHERE state = 'done' AND updated_at < ?").bind(now - KEEP_DONE_MS).run();
  if (done.length || (purge.meta && purge.meta.changes)) console.log("--- sweep", JSON.stringify({ done, purged: purge.meta && purge.meta.changes }));
  return done;
}

// ---------- Zoho CRM notes / updates ----------

async function zohoLeadNote(env, leadId, title, content) {
  try {
    const token = (await zohoAccess(env, "crm")).token;
    const res = await fetch(`${env.ZOHO_API_DOMAIN}/crm/${ZOHO_API_VERSION}/Leads/${leadId}/Notes`, {
      method: "POST",
      headers: { Authorization: `Zoho-oauthtoken ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ data: [{ Note_Title: clipStr(title, 120), Note_Content: clipStr(`${content}\n${PAY_VERSION}`, 30000) }] }),
    });
    const out = await res.text();
    console.log(res.ok ? "+++ lead note" : "*** lead note failed", leadId, res.status, res.ok ? "" : out.slice(0, 500));
  } catch (e) {
    console.log("*** lead note failed", leadId, e.message);
  }
}

async function zohoLeadUpdate(env, leadId, fields) {
  try {
    const token = (await zohoAccess(env, "crm")).token;
    const res = await fetch(`${env.ZOHO_API_DOMAIN}/crm/${ZOHO_API_VERSION}/Leads/${leadId}`, {
      method: "PUT",
      headers: { Authorization: `Zoho-oauthtoken ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ data: [fields], trigger: ["workflow"] }),
    });
    console.log("--- lead update", leadId, res.status);
  } catch (e) {
    console.log("*** lead update failed", leadId, e.message);
  }
}

// ---------- Zoho Books ----------

async function booksToken(env) {
  return (await zohoAccess(env, "books")).token;
}

async function books(env, token, method, path, params = {}, body) {
  const base = (env.ZOHO_BOOKS_API_DOMAIN || env.ZOHO_API_DOMAIN).replace(/\/+$/, "");
  const url = new URL(`${base}/books/v3/${path}`);
  url.searchParams.set("organization_id", env.ZOHO_BOOKS_ORG_ID);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url.toString(), {
    method,
    headers: { Authorization: `Zoho-oauthtoken ${token}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok || (out.code !== undefined && out.code !== 0)) {
    throw new Error(`Books ${method} ${path}: HTTP ${res.status} code ${out.code} ${out.message || ""}`.trim());
  }
  return out;
}

function tbilisiDate(d = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tbilisi", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

// Finds the company as a Books customer (by email, then company name) or creates it; then creates the invoice
// (VAT included), marks it sent and records the card payment, so the invoice shows as Paid. Nothing is emailed.
export async function createBooksInvoice(env, payload, row, st) {
  const token = await booksToken(env);
  const b = payload.body, price = payload.price;
  const company = String(b.company || "").trim().slice(0, 200);
  const parts = String(b.fullName || "").trim().split(/\s+/);

  let customerId = null;
  for (const q of [{ email: b.email }, { company_name: company }]) {
    const found = await books(env, token, "GET", "contacts", { ...q, contact_type: "customer" });
    if (found.contacts && found.contacts.length) { customerId = found.contacts[0].contact_id; break; }
  }
  if (!customerId) {
    const created = await books(env, token, "POST", "contacts", {}, {
      contact_name: company || b.fullName,
      company_name: company,
      contact_type: "customer",
      contact_persons: [{
        first_name: parts.length > 1 ? parts[0] : "",
        last_name: parts.length > 1 ? parts.slice(1).join(" ") : parts[0] || "",
        email: b.email,
        mobile: b.phone,
        designation: b.title || undefined,
        is_primary_contact: true,
      }],
    });
    customerId = created.contact.contact_id;
  }

  const line = (name, description, rate, quantity) => {
    const li = { name, description, rate, quantity };
    if (env.ZOHO_BOOKS_ITEM_ID) li.item_id = env.ZOHO_BOOKS_ITEM_ID;
    if (env.ZOHO_BOOKS_TAX_ID) li.tax_id = env.ZOHO_BOOKS_TAX_ID;
    return li;
  };
  const items = [line(`${WORKSHOP.title} - ${price.label}`, `Attendee 1 | ${b.fullName}`, price.net, 1)];
  if (price.test) items.splice(0, 1, line(`TEST PAYMENT - ${WORKSHOP.title}`, "Test price (PAY_TEST_AMOUNT_GEL)", row.amount_tetri / 100, 1));
  else if (price.attendees > 1) items.push(line(`${WORKSHOP.title} - ${price.label}, additional attendee (-25%)`, "Additional attendee", price.extraRate, price.attendees - 1));

  const date = tbilisiDate();
  // idempotent: an invoice with this reference from an earlier, half-finished try is reused
  const prev = await books(env, token, "GET", "invoices", { reference_number: row.ref });
  const old = (prev.invoices || []).find((i) => i.reference_number === row.ref && i.status !== "void");
  if (old) {
    console.log("--- books invoice exists", old.invoice_number, old.status);
    if (old.status !== "paid") await recordBooksPayment(env, token, customerIdOf(old, customerId), old.invoice_id, row, st, date, old.status === "draft");
    return { invoice_id: old.invoice_id, invoice_number: old.invoice_number };
  }
  const inv = await books(env, token, "POST", "invoices", {}, {
    customer_id: customerId,
    reference_number: row.ref,
    date,
    is_inclusive_tax: true,
    line_items: items,
    notes: `Paid by card via Cartu Bank. Cartu order ${row.cartu_order_id}.`,
  });
  const invoice = inv.invoice;
  if (Math.round(Number(invoice.total) * 100) !== row.amount_tetri) {
    console.log("*** books total differs", JSON.stringify({ total: invoice.total, expected: gel(row.amount_tetri) }));
  }
  await recordBooksPayment(env, token, customerId, invoice.invoice_id, row, st, date, true);
  console.log("+++ books invoice", invoice.invoice_number, invoice.invoice_id);
  return { invoice_id: invoice.invoice_id, invoice_number: invoice.invoice_number };
}

function customerIdOf(inv, fallback) {
  return inv.customer_id || fallback;
}

// marks the invoice sent (if it is a draft) and records the card payment, so it shows as Paid
async function recordBooksPayment(env, token, customerId, invoiceId, row, st, date, markSent) {
  if (markSent) await books(env, token, "POST", `invoices/${invoiceId}/status/sent`);
  const amount = Number(gel(row.amount_tetri));
  const payment = {
    customer_id: customerId,
    payment_mode: "creditcard",
    amount,
    date,
    reference_number: row.cartu_order_id,
    description: `Cartu card payment ${row.ref}${st && st.cardAuthInfo && st.cardAuthInfo.maskedPan ? " | " + st.cardAuthInfo.maskedPan : ""}`,
    invoices: [{ invoice_id: invoiceId, amount_applied: amount }],
  };
  if (env.ZOHO_BOOKS_ACCOUNT_ID) payment.account_id = env.ZOHO_BOOKS_ACCOUNT_ID;
  await books(env, token, "POST", "customerpayments", {}, payment);
}

function clipStr(s, n) {
  s = String(s == null ? "" : s);
  return s.length > n ? s.slice(0, n) : s;
}
