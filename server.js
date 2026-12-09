// Home Service Business Software — field service management
// Zero-dependency Node 22.5+ server (uses built-in node:sqlite). Run: node server.js
// Flow: lead (WhatsApp / phone / web form) -> assign -> estimate -> customer approves -> job -> dispatch
//       -> tech does the work (checklist, photos, signature) -> invoice -> payment (ScanPay or cash) -> reports.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { AsyncLocalStorage } = require('node:async_hooks');

// ---------- config ----------
loadEnv(path.join(__dirname, '.env'));
const PORT = Number(process.env.PORT || 3000);
const ENV_BASE = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
let BASE_URL = ENV_BASE; // Settings > Payments can replace it (see public_url below)
const SP_HOST = (process.env.SCANPAY_HOST || 'https://api.stg.scanpay.sg').replace(/\/$/, ''); // sandbox by default
const SP_TOKEN = process.env.SCANPAY_TOKEN || '';
const SP_WEBHOOK_SECRET = process.env.SCANPAY_WEBHOOK_SECRET || '';
const SP_DEFAULT_MEMBER = process.env.SCANPAY_DEFAULT_MEMBER_ID || ''; // office ScanPay member; auto-detected if blank
const STATE = process.env.BUSINESS_STATE || 'TX';
const TAX_RATE = Number(process.env.TAX_RATE || 0.0825); // Texas default 8.25%
// WhatsApp Business Cloud API (optional). Without it, leads are typed in and replies open WhatsApp on your own phone.
const WA_VERIFY = process.env.WHATSAPP_VERIFY_TOKEN || '';
const WA_SECRET = process.env.WHATSAPP_APP_SECRET || '';
const WA_TOKEN = process.env.WHATSAPP_TOKEN || '';
const WA_PHONE_ID = process.env.WHATSAPP_PHONE_ID || '';
const DEMO_PW = 'HomeDemo#2026';
const SYNC_MIN = Number(process.env.SCANPAY_SYNC_MINUTES ?? 15); // how often to pull from ScanPay in the background; 0 = only by hand

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

// ---------- database ----------
const UPLOADS = path.join(__dirname, 'uploads');
fs.mkdirSync(UPLOADS, { recursive: true });
const db = new DatabaseSync(path.join(__dirname, 'data.db'));
db.exec(`
PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT, email TEXT UNIQUE, phone TEXT,
  role TEXT CHECK(role IN ('owner','admin','tech')), pw TEXT, active INTEGER DEFAULT 1, color TEXT, sp_member_id TEXT);
CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS sp_events(event_id TEXT PRIMARY KEY, name TEXT, body TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER, created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS customers(id INTEGER PRIMARY KEY, name TEXT, phone TEXT, email TEXT,
  address TEXT, city TEXT, zip TEXT, notes TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP, sp_id TEXT, sp_synced INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS jobs(id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers(id),
  tech_id INTEGER REFERENCES users(id), title TEXT, category TEXT, status TEXT DEFAULT 'scheduled',
  date TEXT, start TEXT, duration INTEGER DEFAULT 60, address TEXT, notes TEXT, tech_notes TEXT,
  created TEXT DEFAULT CURRENT_TIMESTAMP, completed TEXT);
CREATE TABLE IF NOT EXISTS docs(id INTEGER PRIMARY KEY, kind TEXT CHECK(kind IN ('estimate','invoice')),
  job_id INTEGER REFERENCES jobs(id), customer_id INTEGER REFERENCES customers(id), status TEXT,
  items TEXT DEFAULT '[]', subtotal REAL DEFAULT 0, tax REAL DEFAULT 0, total REAL DEFAULT 0, paid REAL DEFAULT 0,
  token TEXT UNIQUE, signature TEXT, approved_at TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP,
  sp_invoice_id TEXT UNIQUE, sp_member_id TEXT, sp_checkout_url TEXT, sp_deeplink TEXT, sp_dirty INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS payments(id INTEGER PRIMARY KEY, invoice_id INTEGER REFERENCES docs(id),
  job_id INTEGER, customer_id INTEGER, amount REAL, method TEXT, status TEXT, ext_ref TEXT UNIQUE, card TEXT, tip REAL DEFAULT 0,
  collected_by INTEGER, created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS expenses(id INTEGER PRIMARY KEY, date TEXT, category TEXT, description TEXT,
  amount REAL, job_id INTEGER, user_id INTEGER, created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS leads(id INTEGER PRIMARY KEY, name TEXT, phone TEXT, email TEXT, address TEXT, city TEXT, zip TEXT,
  source TEXT DEFAULT 'whatsapp', service TEXT, message TEXT, status TEXT DEFAULT 'new', assigned_to INTEGER, customer_id INTEGER,
  lost_reason TEXT, follow_up TEXT, value REAL DEFAULT 0, created TEXT DEFAULT CURRENT_TIMESTAMP, updated TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS lead_msgs(id INTEGER PRIMARY KEY, lead_id INTEGER, dir TEXT, body TEXT, ext_id TEXT UNIQUE,
  user_id INTEGER, created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS pricebook(id INTEGER PRIMARY KEY, name TEXT, category TEXT, price REAL, cost REAL DEFAULT 0,
  taxable INTEGER DEFAULT 1, active INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS job_photos(id INTEGER PRIMARY KEY, job_id INTEGER, file TEXT, caption TEXT, user_id INTEGER,
  created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS activity(id INTEGER PRIMARY KEY, entity TEXT, entity_id INTEGER, user_id INTEGER, text TEXT,
  created TEXT DEFAULT CURRENT_TIMESTAMP);
`);
// columns added after the first version (safe to re-run)
for (const [t, c] of [
  ['users', "pay_mode TEXT DEFAULT 'link'"],
  ['docs', 'lead_id INTEGER'], ['docs', 'discount REAL DEFAULT 0'], ['docs', 'notes TEXT'], ['docs', 'valid_until TEXT'], ['docs', 'due_date TEXT'],
  ['docs', 'collector_id INTEGER'], ['docs', 'created_by INTEGER'], ['docs', 'sig_img TEXT'], ['docs', 'declined_reason TEXT'], ['docs', 'sent_at TEXT'],
  ['jobs', 'lead_id INTEGER'], ['jobs', 'estimate_id INTEGER'], ['jobs', "checklist TEXT DEFAULT '[]'"], ['jobs', 'enroute_at TEXT'], ['jobs', 'started TEXT'],
  ['jobs', 'signature TEXT'], ['jobs', 'sig_name TEXT'], ['jobs', 'repeat_months INTEGER DEFAULT 0'],
  // origin = 'scanpay' marks records that were made in the ScanPay app and pulled in by the sync
  ['users', 'perms TEXT'], ['users', 'title TEXT'],
  ['customers', 'company TEXT'], ['customers', "type TEXT DEFAULT 'residential'"], ['customers', 'tags TEXT'], ['customers', 'state TEXT'], ['customers', 'phone2 TEXT'],
  ['customers', 'billing_address TEXT'], ['customers', 'source TEXT'], ['customers', 'archived INTEGER DEFAULT 0'],
  ['pricebook', 'tags TEXT'], ['pricebook', 'description TEXT'],
  ['customers', 'origin TEXT'], ['docs', 'origin TEXT'], ['docs', 'sp_number TEXT'], ['jobs', 'origin TEXT'], ['jobs', 'sp_job_id TEXT'], ['jobs', 'sp_number TEXT'],
]) { try { db.exec(`ALTER TABLE ${t} ADD COLUMN ${c}`); } catch {} }

// A second ScanPay customer record that is really the same person as an app customer (same phone or email).
db.exec('CREATE TABLE IF NOT EXISTS addresses(id INTEGER PRIMARY KEY, customer_id INTEGER, label TEXT, address TEXT, city TEXT, state TEXT, zip TEXT, notes TEXT)');
db.exec(`CREATE TABLE IF NOT EXISTS sp_teams(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, token TEXT, webhook_secret TEXT, active INTEGER DEFAULT 1, created TEXT DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE IF NOT EXISTS sp_cust(team_id INTEGER, customer_id INTEGER, sp_id TEXT, synced INTEGER DEFAULT 1, PRIMARY KEY(team_id, customer_id))`);
for (const [t, c] of [['users', 'sp_team INTEGER DEFAULT 0'], ['docs', 'sp_team INTEGER']]) { try { db.exec(`ALTER TABLE ${t} ADD COLUMN ${c}`); } catch {} }
db.exec('CREATE TABLE IF NOT EXISTS sp_alias(sp_id TEXT PRIMARY KEY, customer_id INTEGER); CREATE UNIQUE INDEX IF NOT EXISTS jobs_sp ON jobs(sp_job_id)');

const q = (sql, ...a) => db.prepare(sql).all(...a);
const one = (sql, ...a) => db.prepare(sql).get(...a);
const run = (sql, ...a) => db.prepare(sql).run(...a);

function hash(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex');
}
function verify(pw, stored) {
  if (!stored) return false;
  const [salt, h] = stored.split(':');
  const a = Buffer.from(h, 'hex'), b = crypto.scryptSync(pw, salt, 32);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------- permissions ----------
const CAN = {
  owner: ['*'],
  admin: ['customers', 'jobs', 'schedule', 'docs', 'payments', 'expenses', 'team.view', 'leads', 'pricebook'],
  tech: ['jobs.own', 'docs', 'payments', 'expenses.own', 'customers.view', 'leads.own'],
};
const ACCESS = [ // what the Team screen offers, in plain words
  ['leads', 'Leads', 'See every lead and assign them'], ['customers', 'Customers', 'Add, edit and delete customers'], ['jobs', 'Jobs and schedule', 'See and schedule everyone\'s jobs'],
  ['docs', 'Estimates and invoices', 'Create and send estimates and invoices'], ['payments', 'Payments', 'Collect payments and cancel invoices'], ['pricebook', 'Price book', 'Change prices and services'],
  ['expenses', 'Expenses', 'See and delete everyone\'s expenses'], ['reports', 'Reports', 'See business reports and profit'], ['refunds', 'Refunds', 'Refund card payments'],
  ['team', 'Team', 'Add people and set their access'], ['settings', 'Settings', 'Change business settings and run the ScanPay sync'],
];
const permsOf = u => { if (u.role === 'owner') return ['*']; try { const p = JSON.parse(u.perms || 'null'); if (Array.isArray(p)) return p; } catch {} return CAN[u.role]; };
const can = (u, p) => { const l = permsOf(u); return l.includes('*') || l.includes(p); };

// ---------- helpers ----------
const money = n => Math.round(Number(n || 0) * 100) / 100;
const digits = s => String(s || '').replace(/\D/g, '');
const tagStr = t => [...new Set((Array.isArray(t) ? t : String(t || '').split(',')).map(x => String(x).trim().slice(0, 30)).filter(Boolean))].slice(0, 12).join(',');
const samePhone = (a, b) => digits(a).length >= 7 && digits(a).slice(-10) === digits(b).slice(-10);
const dayStr = (n = 0) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toLocaleDateString('en-CA'); };
const act = (entity, id, user, text) => run('INSERT INTO activity(entity,entity_id,user_id,text) VALUES(?,?,?,?)', entity, id, user?.id || null, text);
const acts = (entity, id) => q('SELECT a.text, a.created, u.name user FROM activity a LEFT JOIN users u ON u.id=a.user_id WHERE entity=? AND entity_id=? ORDER BY a.id DESC LIMIT 60', entity, id);
function httpErr(code, msg) { const e = new Error(msg); e.code = code; return e; }

// Line items: {desc, qty, price, taxable, optional}. Optional items are add-ons on an estimate that the customer can tick;
// they are not counted in the total until chosen.
function totals(items, discount = 0) {
  const clean = (Array.isArray(items) ? items : []).filter(i => String(i.desc || '').trim()).map(i => ({
    desc: String(i.desc).trim().slice(0, 200), qty: Number(i.qty || 1), price: money(i.price), taxable: i.taxable !== false, optional: !!i.optional,
  }));
  const live = clean.filter(i => !i.optional);
  const subtotal = money(live.reduce((s, i) => s + i.qty * i.price, 0));
  const disc = Math.max(0, Math.min(money(discount), subtotal));
  // Tax is worked out per line on the full price and rounded per line, then the discount comes off: this is how
  // ScanPay calculates it, so both totals match to the cent.
  const tax = money(live.filter(i => i.taxable).reduce((s, i) => s + money(i.qty * i.price * TAX_RATE), 0));
  return { items: clean, subtotal, discount: disc, tax, total: money(subtotal - disc + tax) };
}
function recordPayment({ invoice_id, amount, method, status = 'succeeded', ext_ref = null, collected_by = null, card = null, tip = 0, created = null }) {
  const inv = one("SELECT * FROM docs WHERE id=? AND kind='invoice'", invoice_id);
  if (!inv) throw httpErr(404, 'Invoice not found');
  if (ext_ref && one('SELECT id FROM payments WHERE ext_ref=?', ext_ref)) return false; // idempotent
  run('INSERT INTO payments(invoice_id,job_id,customer_id,amount,method,status,ext_ref,collected_by,card,tip,created) VALUES(?,?,?,?,?,?,?,?,?,?,COALESCE(?,CURRENT_TIMESTAMP))',
    inv.id, inv.job_id, inv.customer_id, money(amount), method, status, ext_ref, collected_by, card, money(tip), created);
  const paid = one("SELECT COALESCE(SUM(amount),0) s FROM payments WHERE invoice_id=? AND status='succeeded'", inv.id).s;
  const took = one("SELECT COUNT(*) n FROM payments WHERE invoice_id=? AND status='succeeded' AND amount>0", inv.id).n;
  run('UPDATE docs SET paid=?, status=? WHERE id=?', money(paid), paid + 0.004 >= inv.total ? 'paid' : paid > 0.004 ? 'partial' : took ? 'refunded' : 'open', inv.id);
  if (paid + 0.004 >= inv.total && inv.job_id) run("UPDATE jobs SET status='paid' WHERE id=? AND status IN ('completed','invoiced')", inv.job_id);
  act('doc', inv.id, collected_by ? { id: collected_by } : null, `${amount < 0 ? 'Refund' : 'Payment'} ${money(amount).toFixed(2)} (${method})`);
  return true;
}

// ---------- settings ----------
const setting = (k, v) => v === undefined ? one('SELECT v FROM settings WHERE k=?', k)?.v : run('INSERT OR REPLACE INTO settings(k,v) VALUES(?,?)', k, String(v));
const CFG_DEFAULTS = {
  company_name: 'Bright Home Services', company_phone: '', country_code: '1', review_link: '', invoice_due_days: '7',
  estimate_terms: 'This estimate is valid for 30 days. Work is scheduled after approval. Parts carry the manufacturer warranty; labor is guaranteed for 30 days.',
  tpl_lead_reply: 'Hi {name}, thanks for contacting {company}! When would be a good time for us to come and take a look?',
  tpl_estimate: 'Hi {name}, here is your estimate from {company} for {amount}. You can review and approve it here: {link}',
  tpl_invoice: 'Hi {name}, here is your invoice from {company} for {amount}. You can pay securely here: {link}',
  tpl_reminder: 'Hi {name}, a friendly reminder that {amount} is still due to {company}. You can pay here: {link}',
  tpl_on_my_way: 'Hi {name}, this is {tech} from {company}. I am on my way and should arrive in about 20 minutes.',
  tpl_review: 'Thank you for choosing {company}, {name}! If you were happy with the service, a quick review would mean a lot: {link}',
};
if (setting('public_url')) BASE_URL = setting('public_url');
const cfg = () => Object.fromEntries(Object.keys(CFG_DEFAULTS).map(k => [k, setting('cfg_' + k) ?? CFG_DEFAULTS[k]]));

// ---------- ScanPay Connect API (https://api-v1.scanpay.tech/connect/docs) ----------
// Model: "Payment as a service". This app is the system of record; it copies each customer + invoice to ScanPay.
// A tech WITH the ScanPay app takes Tap to Pay there (deep link). A tech WITHOUT the app shows a QR code or sends the
// checkout link, and the customer pays on their own phone (card, Apple/Google Pay, ACH, Klarna).
// ScanPay reports back with the payment.complete webhook; "Check payment" asks ScanPay directly as a fallback.
// ScanPay teams. The token in .env is the main team (id 0). Extra teams are optional: each has its own token, added in
// Settings. Every call to ScanPay runs "inside" one team, and uses that team's token, default member, tax and customer ids.
const teamCtx = new AsyncLocalStorage();
const curTeam = () => teamCtx.getStore() || 0;
const inTeam = (id, fn) => teamCtx.run(Number(id) || 0, fn);
const spTeams = () => [...(SP_TOKEN ? [{ id: 0, name: setting('sp_main_team_name') || 'Main team', token: SP_TOKEN, webhook_secret: SP_WEBHOOK_SECRET, main: true }] : []),
  ...(SP_TOKEN ? q("SELECT * FROM sp_teams WHERE active=1 AND token<>'' ORDER BY id") : [])];
const teamRow = id => spTeams().find(t => t.id === (Number(id) || 0));
const tkey = k => curTeam() ? `${k}:t${curTeam()}` : k;
// Which team gets a new invoice: the one picked on the invoice, else the team of the job's technician, else the sender's team.
function teamForInvoice(inv, user) {
  if (inv.sp_team != null) return inv.sp_team;
  const tech = inv.job_id ? one('SELECT u.sp_team t FROM jobs j JOIN users u ON u.id=j.tech_id WHERE j.id=?', inv.job_id) : null;
  const t = (tech ? tech.t : user?.sp_team) || 0;
  return teamRow(t) ? t : 0;
}
async function scanpay(method, endpoint, body, memberId) {
  if (!SP_TOKEN) throw httpErr(400, 'ScanPay is not connected yet. Add SCANPAY_TOKEN to .env');
  const team = teamRow(curTeam());
  if (!team) throw httpErr(400, 'This belongs to a ScanPay team that was removed. Add the team again in Settings.');
  const headers = { Authorization: 'Bearer ' + team.token, Accept: 'application/json' };
  if (body) headers['Content-Type'] = 'application/json';
  if (memberId) headers.memberId = memberId;
  const res = await fetch(SP_HOST + endpoint, { method, headers, body: body ? JSON.stringify(body) : undefined });
  if (res.status === 204) return {};
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = { 401: 'ScanPay token is missing or expired', 403: 'ScanPay refused: token lacks permission or member id is wrong',
      409: 'A payment is already in progress on this invoice in ScanPay', 422: 'This invoice is already paid in ScanPay' }[res.status];
    const e = httpErr(res.status === 409 || res.status === 422 ? res.status : 400, `${msg || 'ScanPay error'}${data.message ? ': ' + data.message : ''}`);
    e.sp = res.status; throw e; // e.sp = what ScanPay actually answered
  }
  return data;
}
async function spMembers() {
  const r = await scanpay('GET', '/connect/v1/teams/members');
  return (r.data?.members || []).map(m => ({ memberId: m.memberId, name: [m.firstName, m.lastName].filter(Boolean).join(' ') || m.name || m.email, email: m.email, role: m.role }));
}
// The office member owns invoices made by office staff, by the customer pay page, and by techs who do not use the ScanPay app.
async function defaultMember() {
  if (!curTeam() && SP_DEFAULT_MEMBER) return SP_DEFAULT_MEMBER;
  if (setting(tkey('sp_default_member'))) return setting(tkey('sp_default_member'));
  const ms = await spMembers();
  const m = ms.find(x => /owner/i.test(x.role || '')) || ms.find(x => /admin/i.test(x.role || '')) || ms[0];
  if (!m) throw httpErr(400, 'No ScanPay team member found. Set SCANPAY_DEFAULT_MEMBER_ID in .env');
  setting(tkey('sp_default_member'), m.memberId); return m.memberId;
}
const usesApp = u => !!(u && u.pay_mode === 'app' && u.sp_member_id);
const memberFor = async user => usesApp(user) && (user.sp_team || 0) === curTeam() ? user.sp_member_id : defaultMember();

// A customer has one ScanPay id per team. The main team's id sits on the customer; other teams' ids sit in sp_cust.
const custSp = c => curTeam() ? one('SELECT sp_id, synced sp_synced FROM sp_cust WHERE team_id=? AND customer_id=?', curTeam(), c.id) || {} : c;
const setCustSp = (id, spId) => curTeam() ? run('INSERT OR REPLACE INTO sp_cust(team_id,customer_id,sp_id,synced) VALUES(?,?,?,1)', curTeam(), id, spId) : run('UPDATE customers SET sp_id=?, sp_synced=1 WHERE id=?', spId, id);
async function syncCustomer(c) {
  const [first, ...rest] = String(c.name).trim().split(/\s+/);
  const body = { firstName: first, lastName: rest.join(' ') || '-', phoneNumber: c.phone || '', email: c.email || '', companyName: '', referenceId: 'C-' + c.id, note: c.notes || '' };
  const cur = custSp(c); let spId = cur.sp_id;
  if (!spId) {
    const r = await scanpay('POST', '/connect/v2/customers', body);
    spId = r.data.id; setCustSp(c.id, spId);
    if (c.address) await scanpay('POST', `/connect/v2/customers/${spId}/address/SERVICE`, {
      street: c.address, apartment: '', city: c.city || '', state: STATE, zipCode: c.zip || '', country: 'US',
      addressNote: '', addressName: 'Home', isBillingSameAsService: true });
  } else if (!cur.sp_synced) await scanpay('PUT', `/connect/v2/customers/${spId}`, body);
  if (curTeam()) run('UPDATE sp_cust SET synced=1 WHERE team_id=? AND customer_id=?', curTeam(), c.id); else run('UPDATE customers SET sp_synced=1 WHERE id=?', c.id);
  return spId;
}

// Sales tax lives in the ScanPay catalog; reuse an existing one, or create it once.
async function taxId() {
  const key = tkey('sp_tax_' + TAX_RATE);
  if (setting(key)) return Number(setting(key));
  const pct = (TAX_RATE * 100).toFixed(2);
  const list = await scanpay('GET', '/connect/v1/catalog/tax').catch(() => ({}));
  const found = (list.data?.data || list.data || []).find?.(t => Number(t.percentage) === Number(pct) && /sales tax/i.test(t.name || ''));
  if (found) { setting(key, found.id); return found.id; }
  const r = await scanpay('PUT', '/connect/v1/catalog/taxes', { name: `Sales tax ${pct}%`, percentage: pct });
  setting(key, r.data.id); return r.data.id;
}

// Create or update the ScanPay copy of an invoice. Returns the fresh doc row.
const syncInvoice = (inv, user) => inTeam(inv.sp_invoice_id ? inv.sp_team : teamForInvoice(inv, user), () => syncInvoice1(inv, user));
async function syncInvoice1(inv, user) {
  if (inv.kind !== 'invoice') throw httpErr(400, 'Only invoices can be paid');
  if (['paid', 'void', 'refunded'].includes(inv.status)) throw httpErr(400, 'Invoice is ' + inv.status);
  if (user && inv.collector_id !== user.id) run('UPDATE docs SET collector_id=? WHERE id=?', user.id, inv.id);
  if (inv.sp_invoice_id && !inv.sp_dirty) return one('SELECT * FROM docs WHERE id=?', inv.id);
  const c = one('SELECT * FROM customers WHERE id=?', inv.customer_id);
  const customerId = await syncCustomer(c);
  const tid = TAX_RATE > 0 ? await taxId() : null;
  const job = inv.job_id ? one('SELECT title FROM jobs WHERE id=?', inv.job_id) : null;
  const body = {
    referenceId: `FSM-INV-${inv.id}`, customerId,
    lineItems: JSON.parse(inv.items).filter(i => !i.optional).map(i => ({ catalogueLineItemId: 0, name: i.desc, qty: String(i.qty), unitPrice: money(i.price).toFixed(2), taxes: i.taxable && tid ? [{ catalogueTaxId: tid }] : [] })),
    tipEnabled: true, isSignatureEnabled: false, isServiceFeeEnabled: false,
    comment: job ? `Job #${inv.job_id}: ${job.title}` : '',
  };
  // ScanPay wants the discount amount and its percentage of the subtotal together, and they must agree.
  if (inv.paid > 0) {
    body.lineItems = [{ catalogueLineItemId: 0, name: `Balance of invoice #${inv.id} (${money(inv.paid).toFixed(2)} of ${money(inv.total).toFixed(2)} already paid)`, qty: '1', unitPrice: money(inv.total - inv.paid).toFixed(2), taxes: [] }];
  } else if (inv.discount > 0) { body.discount = money(inv.discount).toFixed(2); body.discountPercentage = (inv.discount / inv.subtotal * 100).toFixed(6); }
  // An invoice can only be edited by the ScanPay member who created it.
  const memberId = inv.sp_member_id || await memberFor(user);
  const r = inv.sp_invoice_id
    ? await scanpay('PUT', `/connect/v2/invoices/${inv.sp_invoice_id}`, body, memberId)
    : await scanpay('POST', '/connect/v2/invoices', body, memberId);
  run('UPDATE docs SET sp_invoice_id=?, sp_team=?, sp_member_id=?, sp_checkout_url=?, sp_deeplink=?, sp_dirty=0 WHERE id=?',
    r.data.id, curTeam(), memberId, r.data.checkoutUrl || r.data.paymentUrl, r.data.deepLinkOfScanpayApp, inv.id);
  // ScanPay's figure is what the customer is charged, so it becomes the amount due here too.
  const payable = Number(r.data.payableAmount);
  if (payable > 0 && Math.abs(payable - inv.total) > 0.004 && inv.paid === 0) {
    run('UPDATE docs SET total=?, tax=? WHERE id=?', money(payable), money(payable - (inv.subtotal - inv.discount)), inv.id);
    act('doc', inv.id, null, `Total adjusted to match ScanPay: ${money(payable).toFixed(2)} (was ${inv.total.toFixed(2)})`);
  }
  return one('SELECT * FROM docs WHERE id=?', inv.id);
}

// ScanPay amounts may include the tip; the invoice balance never does.
const lessTip = (amount, tip, due) => amount > due + 0.004 && tip > 0 ? amount - tip : amount;
const spMethod = m => ({ 'm-cash': 'cash', 'm-check': 'check', 'm-direct-transfer': 'transfer', 'm-other': 'other' }[m]
  || (/ach|bank|us_bank/i.test(m || '') ? 'ach' : /klarna/i.test(m || '') ? 'klarna' : /tap|card_present|nfc/i.test(m || '') ? 'tap_to_pay' : 'card'));

// Ask ScanPay what was paid on an invoice and record anything this app has not seen (a missed webhook, or a payment
// taken inside the ScanPay app). Safe to call any time: each ScanPay payment id is only recorded once.
const reconcile = (d, x) => inTeam(d.sp_team, () => reconcile1(d, x));
async function reconcile1(d, x) {
  if (!d.sp_invoice_id || d.status === 'void') return 0;
  x = x || (await scanpay('GET', `/connect/v2/invoices/${d.sp_invoice_id}`)).data || {};
  let n = 0;
  for (const p of x.paymentDetails?.payments || []) {
    if (p.status !== 'SUCCESS') continue;
    const tech = p.memberId ? one('SELECT id FROM users WHERE sp_member_id=?', p.memberId) : null;
    const tip = Number(p.tipAmount || 0);
    if (recordPayment({ invoice_id: d.id, amount: lessTip(Number(p.amount), tip, d.total - d.paid), method: spMethod(p.paymentMethod), ext_ref: p.id, tip, created: p.createdAt ? sqlTime(p.createdAt) : null,
      collected_by: tech?.id || d.collector_id || null, card: p.cardLast4 ? `${p.cardBrand || ''} ${p.cardLast4}`.trim() : null })) n++;
  }
  return n;
}

// ---------- sync from ScanPay ----------
// The app is the main system. This pulls in anything that was done in the ScanPay app instead (for example while the app was
// unreachable): customers, invoices with their lines, payments, refunds and jobs. It only ever ADDS or links, matched on
// ScanPay's own ids, so running it twice changes nothing the second time.
const SP_PAGE = 25; // ScanPay sends back an empty list for bigger pages. Pages start at 0.
async function spAll(endpoint, key) {
  const out = [];
  for (let page = 0; page < 400; page++) {
    const rows = (await scanpay('GET', `${endpoint}${endpoint.includes('?') ? '&' : '?'}limit=${SP_PAGE}&page=${page}`)).data?.[key] || [];
    out.push(...rows);
    if (rows.length < SP_PAGE) break;
  }
  return out;
}
const sqlTime = v => { const d = new Date(v || Date.now()); return (isNaN(d) ? new Date() : d).toISOString().slice(0, 19).replace('T', ' '); };
const localCustomer = spId => one('SELECT id FROM customers WHERE sp_id=?', spId)?.id || one('SELECT customer_id id FROM sp_cust WHERE sp_id=?', spId)?.id || one('SELECT customer_id id FROM sp_alias WHERE sp_id=?', spId)?.id;

// Find the the app customer for a ScanPay customer: by ScanPay id, then by phone or email, otherwise add them.
function adoptCustomer(sc, res) {
  const known = localCustomer(sc.id); if (known) return known;
  const name = [sc.firstName ?? sc.name, sc.lastName].filter(x => x && x !== '-').join(' ').trim() || 'ScanPay customer';
  const phone = sc.phoneNumber || sc.phone || '', email = (sc.email || '').toLowerCase();
  const same = q('SELECT id, phone, email, sp_id FROM customers').find(c => samePhone(c.phone, phone) || (email && (c.email || '').toLowerCase() === email));
  if (same) {
    if (custSp(same).sp_id) run('INSERT OR IGNORE INTO sp_alias(sp_id,customer_id) VALUES(?,?)', sc.id, same.id); // a duplicate of them in ScanPay
    else setCustSp(same.id, sc.id);
    if (res) res.customers.linked++;
    return same.id;
  }
  const a = (Array.isArray(sc.serviceAddress) ? sc.serviceAddress[0] : sc.serviceAddress) || (typeof sc.billingAddress === 'object' && sc.billingAddress) || {};
  const id = Number(run("INSERT INTO customers(name,phone,email,address,city,zip,notes,sp_id,sp_synced,origin) VALUES(?,?,?,?,?,?,?,?,1,'scanpay')",
    name, phone, sc.email || '', [a.street, a.apartment].filter(Boolean).join(', '), a.city || '', a.zipCode || '', sc.note || '', curTeam() ? null : sc.id).lastInsertRowid);
  if (curTeam()) setCustSp(id, sc.id);
  if (res) res.customers.added++;
  return id;
}
async function customerFromScanpay(cu, res) { // cu: the short customer block on a ScanPay invoice or job
  if (!cu?.id) return one("SELECT id FROM customers WHERE name='Walk-in (ScanPay)'")?.id
    || Number(run("INSERT INTO customers(name,notes,origin) VALUES('Walk-in (ScanPay)','ScanPay invoices that had no customer on them','scanpay')").lastInsertRowid);
  const known = localCustomer(cu.id); if (known) return known;
  const full = (await scanpay('GET', `/connect/v2/customers/${cu.id}`).catch(() => ({}))).data || {};
  return adoptCustomer({ ...cu, firstName: cu.firstName ?? cu.name, ...full, id: cu.id }, res);
}
// Turn ScanPay's invoice into this app's line items and totals. The total is rebuilt from the parts so it never includes a tip.
function fromSpInvoice(x) {
  const items = (x.lineItems || []).map(l => ({ desc: l.name || 'Item', qty: Number(l.qty) || 1, price: money(l.unitPrice), taxable: !!(l.taxes && l.taxes.length), optional: false }));
  if (Number(x.serviceChargeAmount) > 0) items.push({ desc: 'Service charge', qty: 1, price: money(x.serviceChargeAmount), taxable: false, optional: false });
  if (Number(x.serviceFee) > 0) items.push({ desc: 'Service fee', qty: 1, price: money(x.serviceFee), taxable: false, optional: false });
  const subtotal = money(items.reduce((s, i) => s + i.qty * i.price, 0)), discount = money(x.discount);
  let tax = money((x.taxes || []).reduce((s, t) => s + Number(t.amount || 0), 0)), total = money(subtotal - discount + tax);
  const payable = money(x.payableAmount || x.amount);
  if (!items.length || (!x.isPaid && Math.abs(payable - total) > 0.004)) { total = payable; tax = money(total - subtotal + discount); } // trust what ScanPay will charge
  if (!items.length) items.push({ desc: 'ScanPay invoice ' + (x.invoiceNumber || ''), qty: 1, price: total, taxable: false, optional: false });
  return { items: JSON.stringify(items), subtotal: items.length === 1 && !subtotal ? total : subtotal, discount, tax: Math.max(0, tax), total };
}
const importing = new Map(); // ScanPay invoice id -> promise, so the webhook and the sync never import the same one twice
function importInvoice(spId, row, res) {
  if (!importing.has(spId)) importing.set(spId, doImportInvoice(spId, row, res).finally(() => importing.delete(spId)));
  return importing.get(spId);
}
async function doImportInvoice(spId, row, res) {
  const had = one('SELECT * FROM docs WHERE sp_invoice_id=?', spId); if (had) return had;
  const x = (await scanpay('GET', `/connect/v2/invoices/${spId}`)).data;
  const customer_id = await customerFromScanpay(x.customer, res), t = fromSpInvoice(x), created = sqlTime(row?.createdAt || x.createdAt);
  const who = x.memberId ? one('SELECT id FROM users WHERE sp_member_id=?', x.memberId)?.id || null : null;
  const id = Number(run(`INSERT INTO docs(kind,customer_id,status,items,subtotal,discount,tax,total,token,notes,due_date,created_by,collector_id,created,
    sp_invoice_id,sp_member_id,sp_checkout_url,sp_deeplink,sp_dirty,origin,sp_number,sp_team) VALUES('invoice',?,'open',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,'scanpay',?,?)`,
    customer_id, t.items, t.subtotal, t.discount, t.tax, t.total, crypto.randomBytes(16).toString('hex'), x.comment || x.notes || '', created.slice(0, 10), who, who, created,
    spId, x.memberId || null, x.checkoutUrl || null, x.deepLinkOfScanpayApp || null, x.invoiceNumber || null, curTeam()).lastInsertRowid);
  act('doc', id, null, `Created in ScanPay (${x.invoiceNumber || spId}) and brought in by the sync`);
  if (res) res.invoices.added++;
  const d = one('SELECT * FROM docs WHERE id=?', id), n = await reconcile(d, x);
  if (res) res.payments += n;
  return one('SELECT * FROM docs WHERE id=?', id);
}
// An app invoice that a technician changed inside the ScanPay app (added a part, a discount): take ScanPay's version.
function adoptSpLines(d, x) {
  if (d.paid !== 0 || d.sp_dirty || d.status !== 'open') return false;
  const t = fromSpInvoice(x);
  if (Math.abs(t.total - d.total) <= 0.004) return false;
  run('UPDATE docs SET items=?, subtotal=?, discount=?, tax=?, total=? WHERE id=?', t.items, t.subtotal, t.discount, t.tax, t.total, d.id);
  act('doc', d.id, null, `Changed in ScanPay: total is now ${t.total.toFixed(2)} (was ${d.total.toFixed(2)})`);
  return true;
}
const SP_JOB_STATUS = { SUBMITTED: 'scheduled', CONFIRMED: 'scheduled', PENDING: 'scheduled', IN_PROGRESS: 'in_progress', DONE_PENDING_APPROVAL: 'completed', DONE: 'completed', CANCELED: 'cancelled', ARCHIVED: 'cancelled' };
async function importJob(row, res) {
  const j = (await scanpay('GET', `/connect/v1/jobs/${row.id}`)).data;
  const customer_id = await customerFromScanpay(j.customer, res), c = one('SELECT * FROM customers WHERE id=?', customer_id);
  const from = j.scheduledFrom ? new Date(j.scheduledFrom) : null, to = j.scheduledTo ? new Date(j.scheduledTo) : null;
  const tech = (j.assignees || []).map(a => one('SELECT id FROM users WHERE sp_member_id=?', a.id)?.id).find(Boolean) || null;
  const names = (j.assignees || []).map(a => a.name).filter(Boolean).join(', ');
  const id = Number(run(`INSERT INTO jobs(customer_id,tech_id,title,category,status,date,start,duration,address,notes,checklist,created,origin,sp_job_id,sp_number)
    VALUES(?,?,?,'General',?,?,?,?,?,?,?,?,'scanpay',?,?)`, customer_id, tech, j.title || 'ScanPay job', SP_JOB_STATUS[j.status] || 'scheduled',
    from ? from.toLocaleDateString('en-CA') : null, from ? from.toTimeString().slice(0, 5) : null, from && to ? Math.max(15, Math.round((to - from) / 60000)) : 60,
    [c.address, c.city, c.zip].filter(Boolean).join(', '), [j.description, !tech && names ? `Assigned in ScanPay to: ${names}` : ''].filter(Boolean).join('\n'),
    newChecklist('General'), sqlTime(j.createdAt), j.id, j.jobNumber || null).lastInsertRowid);
  act('job', id, null, `Created in ScanPay (${j.jobNumber || j.id}) and brought in by the sync`);
  res.jobs.added++;
  for (const iv of j.invoices || (j.invoice ? [j.invoice] : [])) { // ScanPay knows which invoice belongs to the job: keep that link
    const d = await importInvoice(iv.id, iv, res).catch(e => (res.warnings.push(`Invoice ${iv.invoiceNumber || iv.id}: ${e.message}`), null));
    if (!d || d.job_id) continue;
    run('UPDATE docs SET job_id=? WHERE id=?', id, d.id); run('UPDATE payments SET job_id=? WHERE invoice_id=?', id, d.id);
    run('UPDATE jobs SET status=? WHERE id=? AND status NOT IN (?)', d.status === 'paid' ? 'paid' : 'invoiced', id, 'cancelled');
  }
}

let syncing = null;
const spSync = opts => syncing || (syncing = doSync(opts).finally(() => { syncing = null; }));
async function doSync({ days = 0, by = 'automatic' } = {}) {
  const res = { at: new Date().toISOString(), by, days, customers: { added: 0, linked: 0 }, invoices: { added: 0, changed: 0 }, payments: 0, refunds: 0, jobs: { added: 0, updated: 0 }, warnings: [] };
  const warn = (what, e) => res.warnings.length < 40 && res.warnings.push(`${what}: ${e.message || e}`);
  const since = days ? dayStr(-days) : null;
  try { const teams = spTeams(); for (const team of teams) try { await inTeam(team.id, async () => {
    // 1. Customers. ScanPay cannot filter customers by date, so a short sync only brings the ones on new invoices and jobs.
    if (!since) for (const sc of await spAll('/connect/v2/customers', 'customers')) try { adoptCustomer(sc, res); } catch (e) { warn('Customer ' + sc.id, e); }

    // 2. Invoices: new ones made in ScanPay, and app invoices that were paid or changed there.
    const rows = await spAll('/connect/v2/invoices' + (since ? `?startDate=${since}&endDate=${dayStr(1)}` : ''), 'invoices');
    const seen = new Set(rows.map(r => r.id));
    for (const r of rows) try {
      const d = one('SELECT * FROM docs WHERE sp_invoice_id=?', r.id);
      if (!d) { await importInvoice(r.id, r, res); continue; }
      if (['void', 'paid', 'refunded'].includes(d.status)) continue;
      if (r.isPaid || Math.abs(Number(r.payableAmount) - d.total) > 0.004) {
        const x = (await scanpay('GET', `/connect/v2/invoices/${r.id}`)).data;
        if (adoptSpLines(d, x)) res.invoices.changed++;
        res.payments += await reconcile(one('SELECT * FROM docs WHERE id=?', d.id), x);
      }
    } catch (e) { warn('Invoice ' + (r.invoiceNumber || r.id), e); }
    // Older unpaid invoices that the date range above did not cover: ask ScanPay about each one.
    for (const d of q("SELECT * FROM docs WHERE kind='invoice' AND status IN ('open','partial') AND sp_invoice_id IS NOT NULL AND COALESCE(sp_team,0)=? ORDER BY id DESC LIMIT 300", curTeam())) {
      if (seen.has(d.sp_invoice_id)) continue;
      if (!since) { res.warnings.push(`Invoice #${d.id} is no longer in ScanPay (deleted there?). It is still open here.`); continue; }
      try { res.payments += await reconcile(d); } catch (e) { warn('Invoice #' + d.id, e); }
    }

    // 3. Refunds started inside the ScanPay app (ScanPay only sends a refund webhook for refunds started by this app).
    for (const p of await spAll('/connect/v1/payments?status=REFUNDED', 'payments').catch(e => (warn('Refund list', e), []))) {
      const mine = one('SELECT * FROM payments WHERE ext_ref=?', p.id);
      if (!mine) continue;
      try { res.refunds += await settleRefund(mine, warn); } catch (e) { warn('Refund of ' + p.id, e); }
    }

    // 4. Jobs made in the ScanPay app. The app jobs are never sent to ScanPay, so every job there is a ScanPay-made one.
    for (const r of await spAll('/connect/v1/jobs', 'jobList')) try {
      const j = one('SELECT id, status FROM jobs WHERE sp_job_id=?', r.id), st = SP_JOB_STATUS[r.status] || 'scheduled';
      if (!j) { if (!since || String(r.createdAt).slice(0, 10) >= since || String(r.updatedAt).slice(0, 10) >= since) await importJob(r, res); }
      else if (j.status !== st && !['invoiced', 'paid'].includes(j.status)) { run('UPDATE jobs SET status=? WHERE id=?', st, j.id); act('job', j.id, null, `Status changed in ScanPay: ${st}`); res.jobs.updated++; }
    } catch (e) { warn('Job ' + (r.jobNumber || r.id), e); }
    }); } catch (e) { if (teams.length === 1) throw e; warn('ScanPay team "' + team.name + '"', e); }
    res.ok = true;
  } catch (e) { res.ok = false; res.error = e.message; }
  res.took = Math.round((Date.now() - new Date(res.at)) / 100) / 10;
  setting('sp_last_sync', JSON.stringify(res));
  return res;
}

// Returns the id of the team whose webhook secret signed this message, or null. Unsigned webhooks are refused.
function verifyScanpaySig(raw, header) {
  const got = Buffer.from(String(header || ''));
  for (const t of spTeams()) {
    if (!t.webhook_secret) continue;
    const hex = crypto.createHmac('sha256', t.webhook_secret).update(raw).digest('hex');
    const expected = Buffer.from(Buffer.from(hex, 'utf8').toString('base64'));
    if (expected.length === got.length && crypto.timingSafeEqual(expected, got)) return t.id;
  }
  return null;
}

// ---------- leads ----------
const LEAD_STATUSES = ['new', 'contacted', 'quoted', 'won', 'lost'];
const LEAD_SOURCES = ['whatsapp', 'phone', 'web', 'referral', 'google', 'facebook', 'walk-in', 'other'];
const touchLead = (id, status) => status
  ? run('UPDATE leads SET status=?, updated=CURRENT_TIMESTAMP WHERE id=?', status, id)
  : run('UPDATE leads SET updated=CURRENT_TIMESTAMP WHERE id=?', id);
function leadFor(user, id) {
  const l = one('SELECT l.*, u.name assignee FROM leads l LEFT JOIN users u ON u.id=l.assigned_to WHERE l.id=?', id);
  if (!l) throw httpErr(404, 'Lead not found');
  if (!can(user, 'leads') && l.assigned_to !== user.id) throw httpErr(403, 'This lead is not assigned to you');
  return l;
}
// An incoming message (WhatsApp webhook or web form): add it to the open lead from that number, or start a new lead.
function intake({ name, phone, text, source = 'whatsapp', ext_id = null, extra = {} }) {
  if (ext_id && one('SELECT 1 FROM lead_msgs WHERE ext_id=?', ext_id)) return null;
  let lead = q("SELECT * FROM leads WHERE status NOT IN ('won','lost') ORDER BY id DESC").find(l => samePhone(l.phone, phone));
  if (!lead) {
    const cust = q('SELECT * FROM customers').find(c => samePhone(c.phone, phone));
    const r = run('INSERT INTO leads(name,phone,email,address,city,zip,source,service,message,customer_id) VALUES(?,?,?,?,?,?,?,?,?,?)',
      name || cust?.name || 'Unknown', phone || '', extra.email || '', extra.address || cust?.address || '', extra.city || cust?.city || '', extra.zip || cust?.zip || '',
      source, extra.service || '', String(text || '').slice(0, 2000), cust?.id || null);
    lead = one('SELECT * FROM leads WHERE id=?', r.lastInsertRowid);
    act('lead', lead.id, null, `New lead from ${source}${cust ? ' (existing customer)' : ''}`);
  } else touchLead(lead.id);
  if (text) run('INSERT INTO lead_msgs(lead_id,dir,body,ext_id) VALUES(?,?,?,?)', lead.id, 'in', String(text).slice(0, 4000), ext_id);
  return lead;
}
function ensureCustomer(lead) {
  if (lead.customer_id && one('SELECT id FROM customers WHERE id=?', lead.customer_id)) return lead.customer_id;
  const found = q('SELECT * FROM customers').find(c => samePhone(c.phone, lead.phone));
  const id = found ? found.id : Number(run('INSERT INTO customers(name,phone,email,address,city,zip,notes) VALUES(?,?,?,?,?,?,?)',
    lead.name, lead.phone || '', lead.email || '', lead.address || '', lead.city || '', lead.zip || '', `Lead source: ${lead.source}`).lastInsertRowid);
  run('UPDATE leads SET customer_id=? WHERE id=?', id, lead.id);
  return id;
}
async function waSend(to, text) {
  const res = await fetch(`https://graph.facebook.com/v20.0/${WA_PHONE_ID}/messages`, { method: 'POST',
    headers: { Authorization: 'Bearer ' + WA_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to: digits(to), type: 'text', text: { body: text } }) });
  if (!res.ok) { const d = await res.json().catch(() => ({})); throw httpErr(400, 'WhatsApp did not send: ' + (d.error?.message || res.status)); }
}

// ---------- jobs ----------
const JOB_STATUSES = ['scheduled', 'en_route', 'in_progress', 'completed', 'invoiced', 'paid', 'cancelled'];
const CATEGORIES = ['HVAC', 'Plumbing', 'Electrical', 'Appliance', 'Installation', 'Maintenance', 'General'];
const CHECKLIST = {
  HVAC: ['Confirm the problem with the customer', 'Before photos', 'Check filter and thermostat', 'Inspect outdoor unit and capacitor', 'Check refrigerant pressure', 'Test system heating and cooling', 'After photos', 'Clean up work area'],
  Plumbing: ['Confirm the problem with the customer', 'Before photos', 'Shut off water supply', 'Complete repair', 'Check for leaks under pressure', 'After photos', 'Clean up work area'],
  Maintenance: ['Before photos', 'Replace filter', 'Clean coils and drain line', 'Check electrical connections', 'Test full system cycle', 'After photos', 'Review findings with customer'],
  default: ['Confirm the problem with the customer', 'Before photos', 'Complete the work', 'Test and verify', 'After photos', 'Clean up work area', 'Explain the work to the customer'],
};
const newChecklist = cat => JSON.stringify((CHECKLIST[cat] || CHECKLIST.default).map(t => ({ t, done: false })));
const mins = t => { const [h, m] = String(t || '').split(':').map(Number); return h * 60 + (m || 0); };
function overlap(techId, date, start, duration, skipId = 0) {
  if (!techId || !date || !start) return null;
  const a = mins(start), b = a + Number(duration || 60);
  const hit = q("SELECT id,title,start,duration FROM jobs WHERE tech_id=? AND date=? AND id!=? AND status NOT IN ('cancelled','completed','invoiced','paid') AND start IS NOT NULL", techId, date, skipId)
    .find(j => mins(j.start) < b && a < mins(j.start) + j.duration);
  return hit ? `Heads up: this overlaps job #${hit.id} "${hit.title}" at ${hit.start} for the same technician.` : null;
}
function createJob({ customer_id, tech_id, title, category, date, start, duration, address, notes, lead_id, estimate_id, repeat_months }, user) {
  const c = one('SELECT * FROM customers WHERE id=?', customer_id); if (!c) throw httpErr(400, 'Pick a customer');
  const cat = CATEGORIES.includes(category) ? category : 'General';
  const id = Number(run('INSERT INTO jobs(customer_id,tech_id,title,category,date,start,duration,address,notes,lead_id,estimate_id,repeat_months,checklist) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
    c.id, tech_id || null, title || 'Service call', cat, date || null, start || null, Number(duration || 60),
    address || [c.address, c.city, c.zip].filter(Boolean).join(', '), notes || '', lead_id || null, estimate_id || null, Number(repeat_months || 0), newChecklist(cat)).lastInsertRowid);
  act('job', id, user, 'Job created');
  return id;
}
function jobFor(user, id) {
  const j = one(`SELECT j.*, c.name customer, c.phone customer_phone, c.email customer_email, u.name tech FROM jobs j
    JOIN customers c ON c.id=j.customer_id LEFT JOIN users u ON u.id=j.tech_id WHERE j.id=?`, id);
  if (!j) throw httpErr(404, 'Job not found');
  if (!can(user, 'jobs') && j.tech_id !== user.id) throw httpErr(403, 'This job is not assigned to you');
  return j;
}
function docFor(user, id) {
  const d = one('SELECT * FROM docs WHERE id=?', id); if (!d) throw httpErr(404, 'Not found');
  if (can(user, 'jobs') || d.created_by === user.id) return d;
  if (d.job_id && one('SELECT 1 FROM jobs WHERE id=? AND tech_id=?', d.job_id, user.id)) return d;
  if (d.lead_id && one('SELECT 1 FROM leads WHERE id=? AND assigned_to=?', d.lead_id, user.id)) return d;
  throw httpErr(403, 'Not allowed');
}
// Customer said yes: keep the add-ons they ticked, win the lead, and put a job on the board to be scheduled.
function approveEstimate(d, name, sigImg, selected) {
  const items = JSON.parse(d.items).filter((it, i) => !it.optional || (selected || []).includes(i)).map(it => ({ ...it, optional: false }));
  const t = totals(items, d.discount);
  run("UPDATE docs SET status='approved', signature=?, sig_img=?, approved_at=CURRENT_TIMESTAMP, items=?, subtotal=?, discount=?, tax=?, total=? WHERE id=?",
    String(name).slice(0, 100), sigImg || null, JSON.stringify(t.items), t.subtotal, t.discount, t.tax, t.total, d.id);
  act('doc', d.id, null, `Approved by ${name}`);
  const lead = d.lead_id ? one('SELECT * FROM leads WHERE id=?', d.lead_id) : null;
  if (lead) { run('UPDATE leads SET status=?, value=?, updated=CURRENT_TIMESTAMP WHERE id=?', 'won', t.total, lead.id); act('lead', lead.id, null, `Won: estimate #${d.id} approved`); }
  if (!d.job_id) {
    const jid = createJob({ customer_id: d.customer_id, tech_id: lead?.assigned_to && one("SELECT 1 FROM users WHERE id=? AND role='tech'", lead.assigned_to) ? lead.assigned_to : null,
      title: lead?.service || t.items[0]?.desc || 'Approved estimate', category: 'General', notes: `From approved estimate #${d.id}`, lead_id: d.lead_id, estimate_id: d.id }, null);
    run('UPDATE docs SET job_id=? WHERE id=?', jid, d.id);
  }
}

// ---------- routing ----------
const routes = [];
const route = (m, p, h, opts = {}) => routes.push({ m, re: new RegExp('^' + p.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), h, ...opts });
const strip = u => { const { pw, ...r } = u; return r; };

// auth
route('POST', '/api/login', async ({ req, body, res }) => {
  const u = one('SELECT * FROM users WHERE email=? AND active=1', String(body.email || '').toLowerCase().trim());
  if (!u || !verify(String(body.password || ''), u.pw)) throw httpErr(401, 'Wrong email or password');
  const token = crypto.randomBytes(24).toString('hex');
  run('INSERT INTO sessions(token,user_id) VALUES(?,?)', token, u.id);
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${(req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https') ? '; Secure' : ''}`);
  return { ok: true };
}, { public: true });
route('POST', '/api/logout', ({ sid, res }) => { run('DELETE FROM sessions WHERE token=?', sid); res.setHeader('Set-Cookie', 'sid=; Path=/; Max-Age=0'); return { ok: true }; });
route('GET', '/api/me', ({ user }) => ({ ...strip(user), perms: permsOf(user), access: ACCESS, roleDefaults: CAN, scanpay: !!SP_TOKEN, teams: spTeams().map(t => ({ id: t.id, name: t.name })), tax: TAX_RATE, cfg: cfg(), categories: CATEGORIES, sources: LEAD_SOURCES,
  wa: { intake: !!(WA_VERIFY && WA_SECRET), send: !!(WA_TOKEN && WA_PHONE_ID) }, webhook: !!SP_WEBHOOK_SECRET, base: BASE_URL, public_url: setting('public_url') || '',
  newLeads: can(user, 'leads') ? one("SELECT COUNT(*) n FROM leads WHERE status='new'").n : one("SELECT COUNT(*) n FROM leads WHERE status IN ('new','contacted') AND assigned_to=?", user.id).n }));
route('PUT', '/api/settings', ({ user, body }) => {
  if (!can(user, 'settings')) throw httpErr(403, 'You do not have access to settings');
  for (const k of Object.keys(CFG_DEFAULTS)) if (body[k] !== undefined) setting('cfg_' + k, String(body[k]).slice(0, 2000));
  if (body.public_url !== undefined) { // the address customers use to reach this app, for example https://service.mybusiness.com
    let v = String(body.public_url).trim().replace(/\/+$/, '');
    if (v && !/^https?:\/\//i.test(v)) v = 'https://' + v;
    if (v) { let u; try { u = new URL(v); } catch { throw httpErr(400, 'That web address does not look right. Example: https://service.mybusiness.com'); } v = u.origin; }
    setting('public_url', v); BASE_URL = v || ENV_BASE;
  }
  return { ok: true };
});

// team
const cleanPerms = (role, perms) => role === 'owner' || !Array.isArray(perms) ? null : JSON.stringify([...new Set(perms.filter(p => typeof p === 'string' && p !== '*'))].slice(0, 40));
const owners = () => one("SELECT COUNT(*) n FROM users WHERE role='owner' AND active=1").n;
route('GET', '/api/users', ({ user }) => q('SELECT id,name,email,phone,role,active,color,sp_member_id,sp_team,pay_mode,perms,title FROM users ORDER BY active DESC, role, name')
  .map(u => ({ ...u, perms: can(user, 'team') ? permsOf(u) : undefined, custom: !!u.perms })));
route('POST', '/api/users', ({ user, body }) => {
  if (!can(user, 'team')) throw httpErr(403, 'You do not have access to manage the team');
  if (!['owner', 'admin', 'tech'].includes(body.role)) throw httpErr(400, 'Bad role');
  if (body.role === 'owner' && user.role !== 'owner') throw httpErr(403, 'Only an owner can add another owner');
  if (!body.name || !body.email) throw httpErr(400, 'Name and email are required');
  if (!body.password || body.password.length < 8) throw httpErr(400, 'Password must be 8+ characters');
  if (one('SELECT 1 FROM users WHERE email=?', String(body.email).toLowerCase().trim())) throw httpErr(400, 'That email is already in use');
  const r = run('INSERT INTO users(name,email,phone,role,pw,color,pay_mode,perms,title) VALUES(?,?,?,?,?,?,?,?,?)', body.name, String(body.email).toLowerCase().trim(), body.phone || '', body.role,
    hash(body.password), body.color || '#6c7cf5', body.pay_mode === 'app' ? 'app' : 'link', cleanPerms(body.role, body.perms), String(body.title || '').slice(0, 60));
  return { id: Number(r.lastInsertRowid) };
});
route('PUT', '/api/users/:id', ({ user, body, p }) => {
  const self = Number(p.id) === user.id, boss = can(user, 'team');
  if (!boss && !self) throw httpErr(403, 'Not allowed');
  const u = one('SELECT * FROM users WHERE id=?', p.id); if (!u) throw httpErr(404, 'Not found');
  if (u.role === 'owner' && user.role !== 'owner') throw httpErr(403, 'Only an owner can change an owner');
  let role = boss && !self ? (body.role || u.role) : u.role;
  if (!['owner', 'admin', 'tech'].includes(role)) throw httpErr(400, 'Bad role');
  if (role === 'owner' && u.role !== 'owner' && user.role !== 'owner') throw httpErr(403, 'Only an owner can make someone an owner');
  const active = boss && !self ? (body.active ?? u.active) : u.active;
  if (u.role === 'owner' && u.active && (role !== 'owner' || !active) && owners() <= 1) throw httpErr(400, 'There must be at least one active owner');
  run('UPDATE users SET name=?,email=?,phone=?,role=?,active=?,color=?,title=? WHERE id=?', body.name ?? u.name, (body.email ?? u.email).toLowerCase(), body.phone ?? u.phone, role, active ? 1 : 0, body.color ?? u.color, body.title ?? u.title ?? '', u.id);
  if (body.password) { if (body.password.length < 8) throw httpErr(400, 'Password must be 8+ characters'); run('UPDATE users SET pw=? WHERE id=?', hash(body.password), u.id); }
  if (boss && body.sp_member_id !== undefined) run('UPDATE users SET sp_member_id=? WHERE id=?', body.sp_member_id || null, u.id);
  if (boss && body.sp_team !== undefined) run('UPDATE users SET sp_team=? WHERE id=?', teamRow(body.sp_team) ? Number(body.sp_team) || 0 : 0, u.id);
  if (boss && body.pay_mode) run('UPDATE users SET pay_mode=? WHERE id=?', body.pay_mode === 'app' ? 'app' : 'link', u.id);
  if (boss && !self && body.perms !== undefined) run('UPDATE users SET perms=? WHERE id=?', cleanPerms(role, body.perms), u.id); // null = follow the role
  if (!active) run('DELETE FROM sessions WHERE user_id=?', u.id);
  return { ok: true };
});
// ScanPay team members, for linking each the app login to the ScanPay member who collects payments
route('GET', '/api/scanpay/sync', ({ user }) => {
  if (!can(user, 'customers')) throw httpErr(403, 'Not allowed');
  return { running: !!syncing, every: SYNC_MIN, last: JSON.parse(setting('sp_last_sync') || 'null') };
});
route('POST', '/api/scanpay/sync', async ({ user, body }) => {
  if (!can(user, 'customers')) throw httpErr(403, 'Not allowed');
  if (!SP_TOKEN) throw httpErr(400, 'ScanPay is not connected yet. Add SCANPAY_TOKEN to .env');
  const r = await spSync({ days: Math.max(0, Math.min(3650, Number(body.days) || 0)), by: user.name });
  if (!r.ok) throw httpErr(400, 'Sync stopped: ' + r.error);
  return r;
});
route('GET', '/api/scanpay/members', async ({ user, url }) => { if (!can(user, 'team')) throw httpErr(403, 'Not allowed'); return inTeam(url.searchParams.get('team'), spMembers); });

// Extra ScanPay teams (optional). Tokens are never sent back to the browser, only their last 4 characters.
const needSettings = user => { if (!can(user, 'settings')) throw httpErr(403, 'You do not have access to settings'); };
const teamOut = t => ({ id: t.id, name: t.name, main: !!t.main, token_end: String(t.token || '').slice(-4), webhook: !!t.webhook_secret,
  people: one('SELECT COUNT(*) n FROM users WHERE COALESCE(sp_team,0)=? AND active=1', t.id).n, invoices: one("SELECT COUNT(*) n FROM docs WHERE kind='invoice' AND sp_invoice_id IS NOT NULL AND COALESCE(sp_team,0)=?", t.id).n });
async function checkToken(token) { // ask ScanPay who this token belongs to before saving it
  const r = await fetch(SP_HOST + '/connect/v1/teams/members', { headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' } }).catch(() => null);
  if (!r || !r.ok) throw httpErr(400, 'ScanPay did not accept this token. Check that it was copied in full and belongs to the right team.');
  return ((await r.json().catch(() => ({}))).data?.members || []).length;
}
function teamFields(body, id) {
  const name = String(body.name || '').trim().slice(0, 60), token = String(body.token || '').trim(), secret = String(body.webhook_secret || '').trim();
  if (!name) throw httpErr(400, 'Give the team a name');
  if (spTeams().some(t => t.id !== id && t.name.toLowerCase() === name.toLowerCase())) throw httpErr(400, 'Another team already has this name');
  if (token && spTeams().some(t => t.id !== id && t.token === token)) throw httpErr(400, 'This token is already used by another team here');
  if (secret && spTeams().some(t => t.id !== id && t.webhook_secret === secret)) throw httpErr(400, 'Each team needs its own webhook secret. This one is already used.');
  return { name, token, secret };
}
route('GET', '/api/scanpay/teams', ({ user }) => { needSettings(user); return spTeams().map(teamOut); });
route('POST', '/api/scanpay/teams', async ({ user, body }) => {
  needSettings(user);
  if (!SP_TOKEN) throw httpErr(400, 'Connect the main ScanPay account first (SCANPAY_TOKEN in .env)');
  const f = teamFields(body, -1); if (!f.token) throw httpErr(400, 'Paste the API token of this team');
  const members = await checkToken(f.token);
  const id = Number(run('INSERT INTO sp_teams(name,token,webhook_secret) VALUES(?,?,?)', f.name, f.token, f.secret || null).lastInsertRowid);
  return { id, members };
});
route('PUT', '/api/scanpay/teams/:id', async ({ user, body, p }) => {
  needSettings(user);
  const id = Number(p.id), t = teamRow(id); if (!t) throw httpErr(404, 'Team not found');
  const f = teamFields(body, id);
  if (!id) { setting('sp_main_team_name', f.name); return { ok: true }; } // the main team's token lives in .env
  if (f.token) await checkToken(f.token);
  run('UPDATE sp_teams SET name=?, token=?, webhook_secret=? WHERE id=?', f.name, f.token || t.token, body.webhook_secret === undefined ? t.webhook_secret : f.secret || null, id);
  return { ok: true };
});
// Removing a team forgets its token and moves its people to the main team. Its old invoices stay, but can no longer be checked or refunded from here.
route('DELETE', '/api/scanpay/teams/:id', ({ user, p }) => {
  needSettings(user);
  const id = Number(p.id); if (!id || !teamRow(id)) throw httpErr(400, 'The main team cannot be removed');
  run("UPDATE sp_teams SET active=0, token='', webhook_secret=NULL WHERE id=?", id); run('UPDATE users SET sp_team=0, sp_member_id=NULL WHERE sp_team=?', id);
  run('UPDATE docs SET sp_team=NULL WHERE sp_team=? AND sp_invoice_id IS NULL', id);
  return { ok: true };
});
// Office staff can pick the team for an invoice until it has been sent to ScanPay.
route('PUT', '/api/docs/:id/team', ({ user, body, p }) => {
  if (!can(user, 'docs') || !can(user, 'payments')) throw httpErr(403, 'Not allowed');
  const d = one("SELECT * FROM docs WHERE id=? AND kind='invoice'", p.id); if (!d) throw httpErr(404, 'Invoice not found');
  if (d.sp_invoice_id) throw httpErr(400, 'This invoice is already in ScanPay, so its team can no longer be changed');
  const t = teamRow(body.team); if (!t) throw httpErr(400, 'Team not found');
  run('UPDATE docs SET sp_team=? WHERE id=?', t.id, d.id); act('doc', d.id, user, 'ScanPay team set to ' + t.name);
  return { ok: true };
});

// dashboard
route('GET', '/api/dashboard', ({ user }) => {
  const mine = !can(user, 'leads');
  const lw = mine ? ' AND l.assigned_to=' + Number(user.id) : '';
  const leadSel = `SELECT l.*, u.name assignee FROM leads l LEFT JOIN users u ON u.id=l.assigned_to WHERE `;
  const out = {
    newLeads: q(leadSel + `l.status='new'${lw} ORDER BY l.id DESC LIMIT 20`),
    followUps: q(leadSel + `l.status IN ('contacted','quoted') AND l.follow_up IS NOT NULL AND l.follow_up<=?${lw} ORDER BY l.follow_up LIMIT 20`, dayStr()),
    today: mine ? q("SELECT COUNT(*) n FROM jobs WHERE date=? AND tech_id=? AND status!='cancelled'", dayStr(), user.id)[0].n : q("SELECT COUNT(*) n FROM jobs WHERE date=? AND status!='cancelled'", dayStr())[0].n,
  };
  if (mine) return out;
  return { ...out,
    unscheduled: one("SELECT COUNT(*) n FROM jobs WHERE status='scheduled' AND (date IS NULL OR tech_id IS NULL)").n,
    waiting: q(`SELECT d.id,d.total,d.created,d.sent_at,d.token,c.name customer,c.phone FROM docs d JOIN customers c ON c.id=d.customer_id
      WHERE d.kind='estimate' AND d.status='sent' AND date(COALESCE(d.sent_at,d.created))<=? ORDER BY d.id LIMIT 20`, dayStr(-2)),
    overdue: q(`SELECT d.id,d.total,d.paid,d.due_date,d.token,c.name customer,c.phone FROM docs d JOIN customers c ON c.id=d.customer_id
      WHERE d.kind='invoice' AND d.status IN ('open','partial') AND d.due_date<? ORDER BY d.due_date LIMIT 20`, dayStr()),
    unpaid: one("SELECT COALESCE(SUM(total-paid),0) v, COUNT(*) n FROM docs WHERE kind='invoice' AND status IN ('open','partial')"),
    monthRevenue: one("SELECT COALESCE(SUM(amount),0) v FROM payments WHERE status='succeeded' AND substr(created,1,7)=?", dayStr().slice(0, 7)).v,
    openLeads: one("SELECT COUNT(*) n FROM leads WHERE status IN ('new','contacted','quoted')").n,
  };
});

// leads
route('GET', '/api/leads', ({ user, url }) => {
  const s = '%' + (url.searchParams.get('q') || '') + '%';
  let sql = `SELECT l.*, u.name assignee, (SELECT body FROM lead_msgs m WHERE m.lead_id=l.id ORDER BY m.id DESC LIMIT 1) last_msg FROM leads l
    LEFT JOIN users u ON u.id=l.assigned_to WHERE (l.name LIKE ? OR l.phone LIKE ? OR l.service LIKE ?)`;
  const a = [s, s, s];
  if (!can(user, 'leads')) { sql += ' AND l.assigned_to=?'; a.push(user.id); }
  return q(sql + ' ORDER BY l.updated DESC LIMIT 400', ...a);
});
route('GET', '/api/leads/:id', ({ user, p }) => {
  const l = leadFor(user, p.id);
  l.msgs = q('SELECT m.*, u.name user FROM lead_msgs m LEFT JOIN users u ON u.id=m.user_id WHERE lead_id=? ORDER BY m.id', l.id);
  l.docs = q('SELECT id,kind,status,total,created,token FROM docs WHERE lead_id=? ORDER BY id DESC', l.id);
  l.jobs = q('SELECT id,title,status,date FROM jobs WHERE lead_id=? ORDER BY id DESC', l.id);
  l.activity = acts('lead', l.id);
  return l;
});
route('POST', '/api/leads', ({ user, body }) => {
  if (!body.name && !body.phone) throw httpErr(400, 'Add a name or phone number');
  const assigned = can(user, 'leads') ? (body.assigned_to || null) : user.id;
  const r = run('INSERT INTO leads(name,phone,email,address,city,zip,source,service,message,assigned_to,follow_up) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    body.name || 'Unknown', body.phone || '', body.email || '', body.address || '', body.city || '', body.zip || '',
    LEAD_SOURCES.includes(body.source) ? body.source : 'other', body.service || '', body.message || '', assigned, body.follow_up || null);
  const id = Number(r.lastInsertRowid);
  if (body.message) run('INSERT INTO lead_msgs(lead_id,dir,body) VALUES(?,?,?)', id, 'in', body.message);
  act('lead', id, user, 'Lead added by hand');
  return { id };
});
route('PUT', '/api/leads/:id', ({ user, body, p }) => {
  const l = leadFor(user, p.id), f = { ...l, ...body };
  if (body.status && !LEAD_STATUSES.includes(body.status)) throw httpErr(400, 'Bad status');
  if (body.assigned_to !== undefined && !can(user, 'leads')) f.assigned_to = l.assigned_to; // only the office assigns
  run('UPDATE leads SET name=?,phone=?,email=?,address=?,city=?,zip=?,source=?,service=?,status=?,assigned_to=?,lost_reason=?,follow_up=?,updated=CURRENT_TIMESTAMP WHERE id=?',
    f.name, f.phone, f.email, f.address, f.city, f.zip, f.source, f.service, f.status, f.assigned_to || null, f.lost_reason || null, f.follow_up || null, l.id);
  if (body.status && body.status !== l.status) act('lead', l.id, user, `Status: ${l.status} → ${body.status}${body.lost_reason ? ' (' + body.lost_reason + ')' : ''}`);
  if (body.assigned_to !== undefined && (f.assigned_to || null) !== l.assigned_to) act('lead', l.id, user, f.assigned_to ? `Assigned to ${one('SELECT name FROM users WHERE id=?', f.assigned_to)?.name}` : 'Unassigned');
  return { ok: true };
});
// Log a reply. With the WhatsApp Cloud API connected it is sent from the business number; otherwise the app opens
// WhatsApp on the user's own phone and this just keeps the record.
route('POST', '/api/leads/:id/messages', async ({ user, body, p }) => {
  const l = leadFor(user, p.id);
  if (!String(body.body || '').trim()) throw httpErr(400, 'Message is empty');
  if (body.api) { if (!(WA_TOKEN && WA_PHONE_ID)) throw httpErr(400, 'WhatsApp API is not connected'); await waSend(l.phone, body.body); }
  run('INSERT INTO lead_msgs(lead_id,dir,body,user_id) VALUES(?,?,?,?)', l.id, body.dir === 'in' ? 'in' : body.dir === 'note' ? 'note' : 'out', String(body.body).slice(0, 4000), user.id);
  touchLead(l.id, l.status === 'new' && body.dir !== 'in' && body.dir !== 'note' ? 'contacted' : null);
  return { ok: true };
});
route('POST', '/api/leads/:id/convert', ({ user, p }) => { const l = leadFor(user, p.id); return { customer_id: ensureCustomer(l) }; });

// price book
route('GET', '/api/pricebook', () => q('SELECT * FROM pricebook ORDER BY active DESC, category, name'));
route('POST', '/api/pricebook', ({ user, body }) => {
  if (!can(user, 'pricebook')) throw httpErr(403, 'Not allowed');
  if (!body.name) throw httpErr(400, 'Name is required');
  return { id: Number(run('INSERT INTO pricebook(name,category,price,cost,taxable,tags,description) VALUES(?,?,?,?,?,?,?)', body.name, body.category || 'Service', money(body.price), money(body.cost), body.taxable === false ? 0 : 1, tagStr(body.tags), String(body.description || '').slice(0, 500)).lastInsertRowid) };
});
route('PUT', '/api/pricebook/:id', ({ user, body, p }) => {
  if (!can(user, 'pricebook')) throw httpErr(403, 'Not allowed');
  if (!body.name) throw httpErr(400, 'Name is required');
  run('UPDATE pricebook SET name=?,category=?,price=?,cost=?,taxable=?,active=?,tags=?,description=? WHERE id=?', body.name, body.category || 'Service', money(body.price), money(body.cost), body.taxable === false ? 0 : 1, body.active === false ? 0 : 1, tagStr(body.tags), String(body.description || '').slice(0, 500), p.id);
  return { ok: true };
});
// Estimates and invoices keep their own copy of each line, so deleting a price book item never changes old paperwork.
route('DELETE', '/api/pricebook/:id', ({ user, p }) => { if (!can(user, 'pricebook')) throw httpErr(403, 'Not allowed'); run('DELETE FROM pricebook WHERE id=?', p.id); return { ok: true }; });

// customers
route('GET', '/api/customers', ({ url }) => {
  const s = '%' + (url.searchParams.get('q') || '') + '%';
  return q(`SELECT c.*, (SELECT COUNT(*) FROM jobs j WHERE j.customer_id=c.id) jobs,
    (SELECT COALESCE(SUM(total-paid),0) FROM docs d WHERE d.customer_id=c.id AND kind='invoice' AND status IN ('open','partial')) balance,
    (SELECT COALESCE(SUM(amount),0) FROM payments p WHERE p.customer_id=c.id AND p.status='succeeded') spent
, (SELECT MAX(date) FROM jobs j WHERE j.customer_id=c.id) last_job
    FROM customers c WHERE COALESCE(archived,0)=? AND (name LIKE ? OR phone LIKE ? OR address LIKE ? OR email LIKE ? OR company LIKE ? OR tags LIKE ?) ORDER BY name LIMIT 500`, url.searchParams.get('archived') === '1' ? 1 : 0, s, s, s, s, s, s);
});
route('GET', '/api/customers/:id', ({ p }) => {
  const c = one('SELECT * FROM customers WHERE id=?', p.id); if (!c) throw httpErr(404, 'Not found');
  c.jobs = q('SELECT j.*, u.name tech FROM jobs j LEFT JOIN users u ON u.id=j.tech_id WHERE customer_id=? ORDER BY date DESC', p.id);
  c.docs = q('SELECT * FROM docs WHERE customer_id=? ORDER BY id DESC', p.id);
  c.payments = q('SELECT * FROM payments WHERE customer_id=? ORDER BY id DESC', p.id);
  c.addresses = q('SELECT * FROM addresses WHERE customer_id=? ORDER BY id', p.id);
  c.leads = q('SELECT id, service, status, created FROM leads WHERE customer_id=? ORDER BY id DESC', p.id);
  return c;
});
const custFields = b => [String(b.name).trim(), b.phone || '', b.email || '', b.address || '', b.city || '', b.zip || '', b.notes || '', b.company || '', b.type === 'commercial' ? 'commercial' : 'residential',
  tagStr(b.tags), b.state || '', b.phone2 || '', b.billing_address || '', b.source || ''];
route('POST', '/api/customers', ({ user, body }) => {
  if (!can(user, 'customers') && !can(user, 'docs')) throw httpErr(403, 'Not allowed');
  if (!body.name) throw httpErr(400, 'Name is required');
  return { id: Number(run('INSERT INTO customers(name,phone,email,address,city,zip,notes,company,type,tags,state,phone2,billing_address,source) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)', ...custFields(body)).lastInsertRowid) };
});
route('PUT', '/api/customers/:id', ({ user, body, p }) => {
  if (!can(user, 'customers')) throw httpErr(403, 'Not allowed');
  if (!body.name) throw httpErr(400, 'Name is required');
  run('UPDATE customers SET name=?,phone=?,email=?,address=?,city=?,zip=?,notes=?,company=?,type=?,tags=?,state=?,phone2=?,billing_address=?,source=?,sp_synced=0 WHERE id=?', ...custFields(body), p.id); run('UPDATE sp_cust SET synced=0 WHERE customer_id=?', p.id); return { ok: true };
});
route('POST', '/api/customers/:id/archive', ({ user, body, p }) => {
  if (!can(user, 'customers')) throw httpErr(403, 'Not allowed');
  run('UPDATE customers SET archived=? WHERE id=?', body.archived === false ? 0 : 1, p.id); return { ok: true };
});
// A customer with history is archived, never deleted, so old invoices and payments keep their customer.
route('DELETE', '/api/customers/:id', ({ user, p }) => {
  if (!can(user, 'customers')) throw httpErr(403, 'Not allowed');
  const used = one('SELECT (SELECT COUNT(*) FROM jobs WHERE customer_id=?1) + (SELECT COUNT(*) FROM docs WHERE customer_id=?1) + (SELECT COUNT(*) FROM payments WHERE customer_id=?1) n', p.id).n;
  if (used) { run('UPDATE customers SET archived=1 WHERE id=?', p.id); return { ok: true, archived: true }; }
  run('DELETE FROM addresses WHERE customer_id=?', p.id); run('UPDATE leads SET customer_id=NULL WHERE customer_id=?', p.id); run('DELETE FROM sp_cust WHERE customer_id=?', p.id); run('DELETE FROM customers WHERE id=?', p.id);
  return { ok: true, deleted: true };
});
const addrFields = b => [String(b.label || 'Property').slice(0, 40), b.address || '', b.city || '', b.state || '', b.zip || '', b.notes || ''];
route('POST', '/api/customers/:id/addresses', ({ user, body, p }) => {
  if (!can(user, 'customers')) throw httpErr(403, 'Not allowed');
  if (!body.address) throw httpErr(400, 'Street address is required');
  return { id: Number(run('INSERT INTO addresses(customer_id,label,address,city,state,zip,notes) VALUES(?,?,?,?,?,?,?)', p.id, ...addrFields(body)).lastInsertRowid) };
});
route('PUT', '/api/addresses/:id', ({ user, body, p }) => {
  if (!can(user, 'customers')) throw httpErr(403, 'Not allowed');
  run('UPDATE addresses SET label=?,address=?,city=?,state=?,zip=?,notes=? WHERE id=?', ...addrFields(body), p.id); return { ok: true };
});
route('DELETE', '/api/addresses/:id', ({ user, p }) => { if (!can(user, 'customers')) throw httpErr(403, 'Not allowed'); run('DELETE FROM addresses WHERE id=?', p.id); return { ok: true }; });

// one search box for everything the person is allowed to see
route('GET', '/api/search', ({ user, url }) => {
  const term = (url.searchParams.get('q') || '').trim(); if (term.length < 2) return [];
  const s = '%' + term + '%', all = can(user, 'jobs'), out = [];
  for (const c of q('SELECT id,name,phone,address FROM customers WHERE COALESCE(archived,0)=0 AND (name LIKE ? OR phone LIKE ? OR email LIKE ? OR address LIKE ? OR company LIKE ?) LIMIT 6', s, s, s, s, s))
    out.push({ kind: 'Customer', href: 'customers/' + c.id, title: c.name, sub: [c.phone, c.address].filter(Boolean).join(' · ') });
  for (const j of q(`SELECT j.id,j.title,j.date,c.name FROM jobs j JOIN customers c ON c.id=j.customer_id WHERE (j.title LIKE ? OR c.name LIKE ? OR j.address LIKE ? OR CAST(j.id AS TEXT)=?) ${all ? '' : 'AND j.tech_id=' + Number(user.id)} ORDER BY j.id DESC LIMIT 6`, s, s, s, term))
    out.push({ kind: 'Job', href: 'job/' + j.id, title: `#${j.id} ${j.title}`, sub: [j.name, j.date].filter(Boolean).join(' · ') });
  if (can(user, 'docs')) for (const d of q(`SELECT d.id,d.kind,d.total,d.status,c.name FROM docs d JOIN customers c ON c.id=d.customer_id LEFT JOIN jobs j ON j.id=d.job_id WHERE (c.name LIKE ? OR CAST(d.id AS TEXT)=? OR d.sp_number LIKE ?) ${all ? '' : 'AND (j.tech_id=' + Number(user.id) + ' OR d.created_by=' + Number(user.id) + ')'} ORDER BY d.id DESC LIMIT 6`, s, term, s))
    out.push({ kind: d.kind === 'estimate' ? 'Estimate' : 'Invoice', href: 'doc/' + d.id, title: `#${d.id} ${d.name}`, sub: `$${d.total.toFixed(2)} · ${d.status}` });
  for (const l of q(`SELECT id,name,service,status FROM leads WHERE (name LIKE ? OR phone LIKE ? OR service LIKE ?) ${can(user, 'leads') ? '' : 'AND assigned_to=' + Number(user.id)} ORDER BY id DESC LIMIT 5`, s, s, s))
    out.push({ kind: 'Lead', href: 'lead/' + l.id, title: l.name, sub: [l.service, l.status].filter(Boolean).join(' · ') });
  return out;
});

// jobs
route('GET', '/api/jobs', ({ user, url }) => {
  const from = url.searchParams.get('from') || '0000', to = url.searchParams.get('to') || '9999';
  const status = url.searchParams.get('status');
  let sql = `SELECT j.*, c.name customer, c.phone customer_phone, u.name tech, u.color tech_color FROM jobs j
    JOIN customers c ON c.id=j.customer_id LEFT JOIN users u ON u.id=j.tech_id WHERE (j.date BETWEEN ? AND ? OR j.date IS NULL)`;
  const a = [from, to];
  if (status) { sql += ' AND j.status=?'; a.push(status); }
  if (!can(user, 'jobs')) { sql += ' AND j.tech_id=?'; a.push(user.id); }
  return q(sql + ' ORDER BY j.date, j.start', ...a);
});
route('GET', '/api/jobs/:id', ({ user, p }) => {
  const j = jobFor(user, p.id);
  j.checklist = JSON.parse(j.checklist || '[]');
  j.docs = q('SELECT * FROM docs WHERE job_id=? ORDER BY id', j.id).map(d => ({ ...d, items: JSON.parse(d.items), sig_img: undefined }));
  j.payments = q('SELECT p.*, u.name collector FROM payments p LEFT JOIN users u ON u.id=p.collected_by WHERE job_id=? ORDER BY id', j.id);
  j.photos = q('SELECT p.id, p.caption, p.created, u.name user FROM job_photos p LEFT JOIN users u ON u.id=p.user_id WHERE job_id=? ORDER BY p.id', j.id);
  j.activity = acts('job', j.id);
  return j;
});
route('POST', '/api/jobs', ({ user, body }) => {
  if (!can(user, 'jobs')) throw httpErr(403, 'Not allowed');
  const id = createJob(body, user);
  if (body.lead_id) { touchLead(body.lead_id, 'won'); act('lead', body.lead_id, user, `Job #${id} booked`); }
  return { id, warning: overlap(body.tech_id, body.date, body.start, body.duration, id) };
});
route('PUT', '/api/jobs/:id', ({ user, body, p }) => {
  const j = jobFor(user, p.id);
  if (body.status && !JOB_STATUSES.includes(body.status)) throw httpErr(400, 'Bad status');
  const office = can(user, 'jobs');
  const f = office ? { ...j, ...body } : { ...j, status: body.status || j.status, tech_notes: body.tech_notes ?? j.tech_notes };
  const checklist = Array.isArray(body.checklist) ? JSON.stringify(body.checklist.map(c => ({ t: String(c.t).slice(0, 120), done: !!c.done })).slice(0, 40)) : j.checklist;
  run(`UPDATE jobs SET tech_id=?,title=?,category=?,status=?,date=?,start=?,duration=?,address=?,notes=?,tech_notes=?,repeat_months=?,checklist=?,
    enroute_at=CASE WHEN ?='en_route' AND enroute_at IS NULL THEN CURRENT_TIMESTAMP ELSE enroute_at END,
    started=CASE WHEN ?='in_progress' AND started IS NULL THEN CURRENT_TIMESTAMP ELSE started END,
    completed=CASE WHEN ?='completed' AND completed IS NULL THEN CURRENT_TIMESTAMP ELSE completed END WHERE id=?`,
    f.tech_id || null, f.title, f.category, f.status, f.date || null, f.start || null, Number(f.duration || 60), f.address, f.notes, f.tech_notes,
    Number(f.repeat_months || 0), checklist, f.status, f.status, f.status, j.id);
  if (f.status !== j.status) act('job', j.id, user, `Status: ${j.status.replace('_', ' ')} → ${f.status.replace('_', ' ')}`);
  if (office && (f.tech_id || null) !== j.tech_id) act('job', j.id, user, f.tech_id ? `Assigned to ${one('SELECT name FROM users WHERE id=?', f.tech_id)?.name}` : 'Unassigned');
  if (office && (f.date !== j.date || f.start !== j.start)) act('job', j.id, user, `Scheduled for ${f.date || 'no date'} ${f.start || ''}`);
  // Repeat visits (maintenance plans): finishing this job books the next one.
  if (f.status === 'completed' && j.status !== 'completed' && j.repeat_months > 0 && j.date) {
    const d = new Date(j.date + 'T12:00'); d.setMonth(d.getMonth() + j.repeat_months);
    const nid = createJob({ ...j, date: d.toLocaleDateString('en-CA'), notes: j.notes, estimate_id: null }, user);
    act('job', j.id, user, `Next visit booked as job #${nid} for ${d.toLocaleDateString('en-CA')}`);
  }
  return { ok: true, warning: office ? overlap(f.tech_id, f.date, f.start, f.duration, j.id) : null };
});
route('POST', '/api/jobs/:id/photos', ({ user, body, p }) => {
  const j = jobFor(user, p.id);
  const m = String(body.data || '').match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/);
  if (!m) throw httpErr(400, 'Not an image');
  const file = crypto.randomBytes(12).toString('hex') + '.' + (m[1] === 'jpeg' ? 'jpg' : m[1]);
  fs.writeFileSync(path.join(UPLOADS, file), Buffer.from(m[2], 'base64'));
  run('INSERT INTO job_photos(job_id,file,caption,user_id) VALUES(?,?,?,?)', j.id, file, String(body.caption || '').slice(0, 80), user.id);
  act('job', j.id, user, `Photo added${body.caption ? ': ' + body.caption : ''}`);
  return { ok: true };
});
route('GET', '/api/photos/:id', ({ user, p }) => {
  const ph = one('SELECT * FROM job_photos WHERE id=?', p.id); if (!ph) throw httpErr(404, 'Not found');
  jobFor(user, ph.job_id);
  return { __file: path.join(UPLOADS, path.basename(ph.file)) };
});
route('DELETE', '/api/photos/:id', ({ user, p }) => {
  const ph = one('SELECT * FROM job_photos WHERE id=?', p.id); if (!ph) throw httpErr(404, 'Not found');
  jobFor(user, ph.job_id);
  fs.rmSync(path.join(UPLOADS, path.basename(ph.file)), { force: true }); run('DELETE FROM job_photos WHERE id=?', ph.id);
  return { ok: true };
});
route('POST', '/api/jobs/:id/signature', ({ user, body, p }) => {
  const j = jobFor(user, p.id);
  if (!/^data:image\/png;base64,/.test(body.img || '') || body.img.length > 300000) throw httpErr(400, 'Signature is missing');
  run('UPDATE jobs SET signature=?, sig_name=? WHERE id=?', body.img, String(body.name || j.customer).slice(0, 100), j.id);
  act('job', j.id, user, `Customer signed off: ${body.name || j.customer}`);
  return { ok: true };
});

// estimates & invoices
route('POST', '/api/docs', ({ user, body }) => {
  if (!can(user, 'docs')) throw httpErr(403, 'Not allowed');
  const kind = body.kind === 'invoice' ? 'invoice' : 'estimate';
  let customer_id = body.customer_id, job_id = body.job_id || null, lead_id = body.lead_id || null;
  if (job_id) { const j = jobFor(user, job_id); customer_id = j.customer_id; lead_id = lead_id || j.lead_id; }
  if (lead_id && !job_id) customer_id = ensureCustomer(leadFor(user, lead_id));
  if (!one('SELECT id FROM customers WHERE id=?', customer_id)) throw httpErr(400, 'Pick a customer');
  const t = totals(kind === 'invoice' ? (body.items || []).filter(i => !i.optional) : body.items, body.discount);
  if (!t.items.length) throw httpErr(400, 'Add at least one line item');
  const r = run('INSERT INTO docs(kind,job_id,customer_id,lead_id,status,items,subtotal,discount,tax,total,token,notes,valid_until,due_date,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    kind, job_id, customer_id, lead_id, kind === 'estimate' ? 'draft' : 'open', JSON.stringify(t.items), t.subtotal, t.discount, t.tax, t.total, crypto.randomBytes(16).toString('hex'),
    String(body.notes || '').slice(0, 2000), kind === 'estimate' ? (body.valid_until || dayStr(30)) : null, kind === 'invoice' ? (body.due_date || dayStr(Number(cfg().invoice_due_days) || 0)) : null, user.id);
  const id = Number(r.lastInsertRowid);
  act('doc', id, user, `${kind === 'estimate' ? 'Estimate' : 'Invoice'} created`);
  if (kind === 'invoice' && job_id) run("UPDATE jobs SET status='invoiced' WHERE id=? AND status NOT IN ('paid','cancelled')", job_id);
  return { id };
});
route('GET', '/api/docs', ({ user, url }) => {
  const kind = url.searchParams.get('kind') || 'invoice';
  let sql = `SELECT d.*, c.name customer, c.phone customer_phone, j.title job FROM docs d JOIN customers c ON c.id=d.customer_id LEFT JOIN jobs j ON j.id=d.job_id WHERE kind=?`;
  const a = [kind];
  if (!can(user, 'jobs')) { sql += ' AND (j.tech_id=? OR d.created_by=?)'; a.push(user.id, user.id); }
  return q(sql + ' ORDER BY d.id DESC LIMIT 500', ...a).map(d => ({ ...d, sig_img: undefined, items: undefined }));
});
route('GET', '/api/docs/:id', ({ user, p }) => {
  const d = docFor(user, p.id);
  d.items = JSON.parse(d.items);
  d.customer = one('SELECT id,name,phone,email,address,city,zip FROM customers WHERE id=?', d.customer_id);
  d.job = d.job_id ? one('SELECT id,title,status,date FROM jobs WHERE id=?', d.job_id) : null;
  d.payments = q('SELECT p.*, u.name collector FROM payments p LEFT JOIN users u ON u.id=p.collected_by WHERE invoice_id=? ORDER BY id', d.id);
  if (d.kind === 'invoice') d.team_guess = d.sp_invoice_id ? d.sp_team || 0 : teamForInvoice(d, user);
  d.activity = acts('doc', d.id);
  return d;
});
route('PUT', '/api/docs/:id', async ({ user, body, p }) => {
  const d = docFor(user, p.id);
  if (body.items) {
    if (d.origin === 'scanpay') throw httpErr(400, 'This invoice was made in ScanPay. Change it in the ScanPay app, then run Sync from ScanPay.');
    if (d.paid !== 0 || ['paid', 'void', 'refunded', 'converted', 'approved'].includes(d.status)) throw httpErr(400, `This ${d.kind} is ${d.status} and can no longer be edited`);
    const t = totals(d.kind === 'invoice' ? body.items.filter(i => !i.optional) : body.items, body.discount ?? d.discount);
    if (!t.items.length) throw httpErr(400, 'Add at least one line item');
    run('UPDATE docs SET items=?,subtotal=?,discount=?,tax=?,total=?,notes=?,valid_until=?,due_date=?,sp_dirty=1 WHERE id=?', JSON.stringify(t.items), t.subtotal, t.discount, t.tax, t.total,
      body.notes ?? d.notes, body.valid_until ?? d.valid_until, body.due_date ?? d.due_date, d.id);
    act('doc', d.id, user, 'Edited');
  }
  if (body.status === 'void' && can(user, 'payments') && d.paid === 0) {
    // Cancel the ScanPay copy too, so its pay link and Tap to Pay stop working. First make sure it was not just paid there.
    let note = 'Voided';
    if (d.kind === 'invoice' && d.sp_invoice_id && SP_TOKEN) {
      const paidNow = () => httpErr(400, 'This invoice has just been paid in ScanPay, so it cannot be cancelled. The payment is now recorded here. Refund it from Payments if needed.');
      if (await reconcile(d).catch(() => 0)) throw paidNow();
      try { await inTeam(d.sp_team, async () => scanpay('DELETE', `/connect/v2/invoices/${d.sp_invoice_id}`, null, d.sp_member_id || await defaultMember())); note = 'Voided, and deleted in ScanPay'; }
      catch (e) {
        if (e.sp === 409) throw httpErr(409, 'A customer is paying this invoice in ScanPay right now. Wait a minute, press Check payment, then try again.');
        if (e.sp === 422) { await reconcile(d).catch(() => 0); throw paidNow(); }
        if (e.sp === 404 || /NOT_FOUND/i.test(e.message)) note = 'Voided (it was already deleted in ScanPay)';
        else throw httpErr(400, 'Could not cancel the invoice in ScanPay, so it was left open here as well. ' + e.message);
      }
      run('UPDATE docs SET sp_checkout_url=NULL, sp_deeplink=NULL WHERE id=?', d.id);
    }
    run("UPDATE docs SET status='void' WHERE id=?", d.id); act('doc', d.id, user, note);
  }
  if (body.status === 'approved' && d.kind === 'estimate' && ['draft', 'sent', 'declined'].includes(d.status)) approveEstimate(d, `${user.name} (approved by phone / in person)`, null, body.selected);
  return { ok: true };
});
// Marks a document as sent (the message itself goes out from WhatsApp / SMS / email on the user's device).
route('POST', '/api/docs/:id/sent', ({ user, body, p }) => {
  const d = docFor(user, p.id);
  run("UPDATE docs SET sent_at=CURRENT_TIMESTAMP, status=CASE WHEN status='draft' THEN 'sent' ELSE status END WHERE id=?", d.id);
  act('doc', d.id, user, `Sent to customer by ${body.channel || 'link'}`);
  if (d.lead_id && d.kind === 'estimate') {
    const l = one('SELECT * FROM leads WHERE id=?', d.lead_id);
    if (l && ['new', 'contacted'].includes(l.status)) run('UPDATE leads SET status=?, value=?, follow_up=?, updated=CURRENT_TIMESTAMP WHERE id=?', 'quoted', d.total, dayStr(2), l.id);
    if (l && body.text) run('INSERT INTO lead_msgs(lead_id,dir,body,user_id) VALUES(?,?,?,?)', l.id, 'out', String(body.text).slice(0, 4000), user.id);
  }
  return { ok: true };
});
route('POST', '/api/docs/:id/convert', ({ user, p }) => { // estimate -> invoice
  const d = docFor(user, p.id); if (d.kind !== 'estimate') throw httpErr(404, 'Estimate not found');
  const t = totals(JSON.parse(d.items).filter(i => !i.optional), d.discount);
  const r = run("INSERT INTO docs(kind,job_id,customer_id,lead_id,status,items,subtotal,discount,tax,total,token,notes,due_date,created_by) VALUES('invoice',?,?,?,'open',?,?,?,?,?,?,?,?,?)",
    d.job_id, d.customer_id, d.lead_id, JSON.stringify(t.items), t.subtotal, t.discount, t.tax, t.total, crypto.randomBytes(16).toString('hex'), d.notes, dayStr(Number(cfg().invoice_due_days) || 0), user.id);
  run("UPDATE docs SET status='converted' WHERE id=?", d.id);
  if (d.job_id) run("UPDATE jobs SET status='invoiced' WHERE id=? AND status NOT IN ('paid','cancelled')", d.job_id);
  act('doc', d.id, user, `Converted to invoice #${r.lastInsertRowid}`); act('doc', Number(r.lastInsertRowid), user, `Invoice created from estimate #${d.id}`);
  return { id: Number(r.lastInsertRowid) };
});

// payments
route('POST', '/api/docs/:id/manual-payment', async ({ user, body, p }) => { // cash / check / transfer
  const d = docFor(user, p.id); if (d.kind !== 'invoice') throw httpErr(404, 'Invoice not found');
  const SP = { cash: 'm-cash', check: 'm-check', transfer: 'm-direct-transfer', other: 'm-other' };
  if (!SP[body.method]) throw httpErr(400, 'Bad method');
  const amount = money(body.amount || d.total - d.paid); let ext = null;
  if (amount <= 0 || amount > d.total - d.paid + 0.004) throw httpErr(400, 'Amount is more than the balance due');
  // If ScanPay already has this invoice, close it there too so the customer can't pay twice.
  // ScanPay's mark-paid is all-or-nothing, so only send it when the full balance is collected.
  if (d.sp_invoice_id && amount + 0.004 >= d.total - d.paid) {
    await inTeam(d.sp_team, () => scanpay('POST', `/connect/v2/invoices/${d.sp_invoice_id}/mark-paid`, { paymentMethod: SP[body.method], sendReceipt: !!body.sendReceipt }, d.sp_member_id));
    // Keep ScanPay's id for this payment, so "Check payment" never records it a second time.
    const x = (await inTeam(d.sp_team, () => scanpay('GET', `/connect/v2/invoices/${d.sp_invoice_id}`)).catch(() => ({}))).data || {};
    ext = (x.paymentDetails?.payments || []).find(sp => sp.status === 'SUCCESS' && !one('SELECT 1 FROM payments WHERE ext_ref=?', sp.id))?.id || null;
  }
  recordPayment({ invoice_id: d.id, amount, method: body.method, collected_by: user.id, ext_ref: ext });
  if (!ext) run("UPDATE docs SET sp_dirty=1 WHERE id=? AND status='partial'", d.id); // ScanPay's copy now asks for too much: fix it before the next card payment
  return { ok: true };
});
// Gets the invoice ready in ScanPay. Returns the pay link (for QR / WhatsApp), and the Tap to Pay link when this user
// has the ScanPay app and owns the invoice there.
route('POST', '/api/docs/:id/checkout', async ({ user, p }) => {
  let d = docFor(user, p.id); if (d.kind !== 'invoice') throw httpErr(404, 'Invoice not found');
  d = await syncInvoice(d, user);
  return { url: `${BASE_URL}/pay/${d.token}`, checkout: d.sp_checkout_url, tapToPay: usesApp(user) && d.sp_member_id === user.sp_member_id ? d.sp_deeplink : null,
    total: d.total, due: money(d.total - d.paid), hasApp: usesApp(user) };
});
route('POST', '/api/docs/:id/sync-status', async ({ user, p }) => {
  const d = docFor(user, p.id);
  const n = await reconcile(d);
  return { recorded: n, status: one('SELECT status FROM docs WHERE id=?', d.id).status };
});
route('GET', '/api/payments', ({ user, url }) => {
  if (!can(user, 'payments')) throw httpErr(403, 'Not allowed');
  const from = url.searchParams.get('from') || '0000', to = (url.searchParams.get('to') || '9999') + ' 99';
  let sql = `SELECT p.*, c.name customer, j.title job, u.name collector FROM payments p JOIN customers c ON c.id=p.customer_id
    LEFT JOIN jobs j ON j.id=p.job_id LEFT JOIN users u ON u.id=p.collected_by WHERE p.created BETWEEN ? AND ?`;
  const a = [from, to];
  if (!can(user, 'jobs')) { sql += ' AND p.collected_by=?'; a.push(user.id); } // techs see what they collected
  return q(sql + ' ORDER BY p.id DESC', ...a);
});
// Refunds. A refund is recorded with its exact amount from one of three places:
//  1. the payment.refunded webhook (amountRefunded),
//  2. the amount this app asked ScanPay to refund, once ScanPay lists the payment as refunded (covers a missed webhook),
//  3. a person recording a refund that was made elsewhere (ScanPay app, cash).
// ScanPay's API does not say how much of a payment was refunded, so a part refund made in the ScanPay app is never guessed.
const refKey = pay => pay.ext_ref || 'local' + pay.id;
const refundedOf = pay => -one('SELECT COALESCE(SUM(amount),0) s FROM payments WHERE ext_ref LIKE ?', 'refund-of-' + refKey(pay) + '-%').s;
function applyRefund(orig, amount, id, by) {
  const ok = recordPayment({ invoice_id: orig.invoice_id, amount: -money(amount), method: 'refund', ext_ref: `refund-of-${refKey(orig)}-${id}`, collected_by: by || null });
  run("UPDATE jobs SET status='completed' WHERE id=? AND status='paid' AND (SELECT status FROM docs WHERE id=?)!='paid'", orig.job_id, orig.invoice_id);
  return ok;
}
// ScanPay lists this payment as refunded. Returns how many refunds were recorded.
async function settleRefund(orig, warn = () => {}) {
  let n = 0;
  for (const m of q("SELECT k, v FROM settings WHERE k LIKE 'refund:%'")) {
    let meta; try { meta = JSON.parse(m.v); } catch { continue; }
    if (meta.payment_id !== orig.id || !meta.amount) continue;
    if (applyRefund(orig, meta.amount, m.k.slice(7), meta.by)) n++;
  }
  if (n || refundedOf(orig) > 0) return n;
  // Refunded in the ScanPay app. Only a full refund has a known amount.
  const d = one('SELECT sp_invoice_id, sp_team FROM docs WHERE id=?', orig.invoice_id);
  const inv = d?.sp_invoice_id ? (await inTeam(d.sp_team, () => scanpay('GET', '/connect/v1/invoices/' + d.sp_invoice_id)).catch(() => null))?.data : null;
  if (inv && inv.status === 'REFUNDED') return applyRefund(orig, orig.amount, 'sync', null) ? 1 : 0;
  warn('Invoice #' + orig.invoice_id, new Error(`was partly refunded in the ScanPay app. ScanPay does not report the amount, so open Payments, press Refund on that payment and choose "Already refunded" to enter it.`));
  return 0;
}
const payTeam = pay => one('SELECT sp_team t FROM docs WHERE id=?', pay.invoice_id)?.t || 0;
async function checkRefund(payId) {
  const orig = one('SELECT * FROM payments WHERE id=?', payId); if (!orig || !SP_TOKEN) return;
  const list = await inTeam(payTeam(orig), () => spAll('/connect/v1/payments?status=REFUNDED', 'payments')).catch(() => []);
  if (list.some(p => p.id === orig.ext_ref)) await settleRefund(orig).catch(() => {});
}
route('POST', '/api/payments/:id/refund', async ({ user, body, p }) => {
  if (!can(user, 'refunds')) throw httpErr(403, 'You do not have access to refunds');
  const pay = one('SELECT * FROM payments WHERE id=? AND amount>0', p.id); if (!pay) throw httpErr(404, 'Payment not found');
  if (!pay.ext_ref || ['cash', 'check', 'transfer', 'other'].includes(pay.method)) throw httpErr(400, 'Cash, check and transfer payments are refunded by hand');
  const refunded = refundedOf(pay);
  const amount = money(body.amount || pay.amount - refunded);
  if (amount <= 0 || amount > pay.amount - refunded + 0.004) throw httpErr(400, `Only ${money(pay.amount - refunded).toFixed(2)} is left to refund on this payment`);
  const r = await inTeam(payTeam(pay), () => scanpay('POST', '/connect/v1/refunds/initiate', { originalPaymentId: pay.ext_ref, amount: amount.toFixed(2), reason: String(body.reason || 'Refund') }));
  setting('refund:' + r.data.id, JSON.stringify({ payment_id: pay.id, by: user.id, amount }));
  act('doc', pay.invoice_id, user, `Refund of ${amount.toFixed(2)} sent to ScanPay (${String(body.reason || 'Refund').slice(0, 80)})`);
  for (const ms of [5000, 20000, 60000]) setTimeout(() => checkRefund(pay.id).catch(() => {}), ms).unref(); // in case the webhook cannot reach this app
  return { ok: true, status: r.data.status, amount };
});
// Record a refund that was already made somewhere else (in the ScanPay app, or cash handed back). Moves no money.
route('POST', '/api/payments/:id/record-refund', ({ user, body, p }) => {
  if (!can(user, 'refunds')) throw httpErr(403, 'You do not have access to refunds');
  const pay = one('SELECT * FROM payments WHERE id=? AND amount>0', p.id); if (!pay) throw httpErr(404, 'Payment not found');
  const left = money(pay.amount - refundedOf(pay)), amount = money(body.amount);
  if (!(amount > 0) || amount > left + 0.004) throw httpErr(400, `Only ${left.toFixed(2)} is left to refund on this payment`);
  applyRefund(pay, amount, 'manual-' + Date.now(), user.id);
  act('doc', pay.invoice_id, user, `Refund of ${amount.toFixed(2)} recorded by hand (${String(body.reason || 'made outside this app').slice(0, 80)})`);
  return { ok: true };
});
route('GET', '/api/disputes', ({ user }) => {
  if (!can(user, 'refunds') && !can(user, 'reports')) throw httpErr(403, 'Not allowed');
  return q("SELECT body, created FROM sp_events WHERE name='dispute.created' ORDER BY created DESC").map(e => ({ ...JSON.parse(e.body).eventData, received: e.created }));
});

// expenses
route('GET', '/api/expenses', ({ user }) => can(user, 'expenses')
  ? q('SELECT e.*, u.name user FROM expenses e LEFT JOIN users u ON u.id=e.user_id ORDER BY date DESC LIMIT 500')
  : q('SELECT * FROM expenses WHERE user_id=? ORDER BY date DESC', user.id));
route('POST', '/api/expenses', ({ user, body }) => {
  run('INSERT INTO expenses(date,category,description,amount,job_id,user_id) VALUES(?,?,?,?,?,?)', body.date, body.category || 'Parts', body.description || '', money(body.amount), body.job_id || null, user.id);
  return { ok: true };
});
route('DELETE', '/api/expenses/:id', ({ user, p }) => { if (!can(user, 'expenses')) throw httpErr(403, 'Not allowed'); run('DELETE FROM expenses WHERE id=?', p.id); return { ok: true }; });

// reports (owner)
route('GET', '/api/reports', ({ user, url }) => {
  if (!can(user, 'reports')) throw httpErr(403, 'You do not have access to reports');
  const from = url.searchParams.get('from'), to = url.searchParams.get('to');
  const ok = "status='succeeded' AND date(created) BETWEEN ? AND ?";
  const age = (a, b) => one(`SELECT COALESCE(SUM(total-paid),0) v FROM docs WHERE kind='invoice' AND status IN ('open','partial') AND julianday('now')-julianday(COALESCE(due_date,date(created))) ${a}${b ? ' AND julianday(\'now\')-julianday(COALESCE(due_date,date(created))) ' + b : ''}`).v;
  return {
    revenue: one(`SELECT COALESCE(SUM(amount),0) v FROM payments WHERE ${ok}`, from, to).v,
    tips: one(`SELECT COALESCE(SUM(tip),0) v FROM payments WHERE ${ok}`, from, to).v,
    byMethod: q(`SELECT method, SUM(amount) v, COUNT(*) n FROM payments WHERE ${ok} GROUP BY method ORDER BY v DESC`, from, to),
    byMonth: q(`SELECT substr(created,1,7) m, SUM(amount) v FROM payments WHERE ${ok} GROUP BY m ORDER BY m`, from, to),
    expenses: one('SELECT COALESCE(SUM(amount),0) v FROM expenses WHERE date BETWEEN ? AND ?', from, to).v,
    expByCat: q('SELECT category, SUM(amount) v FROM expenses WHERE date BETWEEN ? AND ? GROUP BY category ORDER BY v DESC', from, to),
    completed: one("SELECT COUNT(*) v FROM jobs WHERE status IN ('completed','invoiced','paid') AND date BETWEEN ? AND ?", from, to).v,
    byTech: q(`SELECT u.name, u.pay_mode, COUNT(DISTINCT j.id) jobs, COALESCE(SUM(p.amount),0) revenue FROM users u
      LEFT JOIN jobs j ON j.tech_id=u.id AND j.date BETWEEN ? AND ? AND j.status IN ('completed','invoiced','paid')
      LEFT JOIN payments p ON p.job_id=j.id AND p.status='succeeded' WHERE u.role='tech' GROUP BY u.id ORDER BY revenue DESC`, from, to),
    outstanding: one("SELECT COALESCE(SUM(total-paid),0) v FROM docs WHERE kind='invoice' AND status IN ('open','partial')").v,
    aging: { current: age('<=0'), d30: age('>0', '<=30'), d60: age('>30', '<=60'), older: age('>60') },
    estimates: one("SELECT COUNT(*) n, COALESCE(SUM(status IN ('approved','converted')),0) won, COALESCE(SUM(CASE WHEN status IN ('approved','converted') THEN total END),0) wonValue FROM docs WHERE kind='estimate' AND date(created) BETWEEN ? AND ?", from, to),
    leads: one("SELECT COUNT(*) n, COALESCE(SUM(status='won'),0) won, COALESCE(SUM(status='lost'),0) lost FROM leads WHERE date(created) BETWEEN ? AND ?", from, to),
    leadsBySource: q("SELECT source, COUNT(*) n, SUM(status='won') won, COALESCE(SUM(CASE WHEN status='won' THEN value END),0) value FROM leads WHERE date(created) BETWEEN ? AND ? GROUP BY source ORDER BY n DESC", from, to),
  };
});

// ---------- public customer pages (no login) ----------
const hits = new Map(); // tiny rate limit for the public form
function throttle(req, max = 8) {
  const ip = req.socket.remoteAddress, now = Date.now(), a = (hits.get(ip) || []).filter(t => now - t < 60000);
  if (a.length >= max) throw httpErr(429, 'Too many requests. Please try again in a minute.');
  a.push(now); hits.set(ip, a);
}
route('GET', '/api/public/company', () => { const c = cfg(); return { name: c.company_name, phone: c.company_phone }; }, { public: true });
route('POST', '/api/public/lead', ({ req, body }) => { // "Request service" form: /request
  throttle(req);
  if (!String(body.name || '').trim() || digits(body.phone).length < 7) throw httpErr(400, 'Please add your name and a phone number');
  intake({ name: String(body.name).slice(0, 80), phone: String(body.phone).slice(0, 30), text: String(body.message || body.service || 'Service request').slice(0, 1500), source: 'web',
    extra: { email: String(body.email || '').slice(0, 120), address: String(body.address || '').slice(0, 160), service: String(body.service || '').slice(0, 80) } });
  return { ok: true };
}, { public: true });
route('GET', '/api/public/:token', ({ p }) => {
  const d = one('SELECT * FROM docs WHERE token=?', p.token); if (!d) throw httpErr(404, 'Not found');
  const c = one('SELECT name,address,city,zip FROM customers WHERE id=?', d.customer_id), co = cfg();
  return { kind: d.kind, id: d.id, status: d.status === 'draft' ? 'sent' : d.status, items: JSON.parse(d.items), subtotal: d.subtotal, discount: d.discount, tax: d.tax, total: d.total, paid: d.paid,
    customer: c, created: d.created, notes: d.notes, valid_until: d.valid_until, due_date: d.due_date, signature: d.signature, approved_at: d.approved_at,
    online: !!SP_TOKEN, tax_rate: TAX_RATE, company: co.company_name, company_phone: co.company_phone, terms: d.kind === 'estimate' ? co.estimate_terms : '' };
}, { public: true });
route('POST', '/api/public/:token/approve', ({ p, body }) => {
  const d = one("SELECT * FROM docs WHERE token=? AND kind='estimate'", p.token); if (!d) throw httpErr(404, 'Not found');
  if (!['draft', 'sent'].includes(d.status)) throw httpErr(400, 'This estimate is already ' + d.status);
  if (!String(body.signature || '').trim()) throw httpErr(400, 'Please type your name to approve');
  const img = /^data:image\/png;base64,/.test(body.img || '') && body.img.length < 300000 ? body.img : null;
  approveEstimate(d, body.signature, img, Array.isArray(body.selected) ? body.selected.map(Number) : []);
  return { ok: true };
}, { public: true });
route('POST', '/api/public/:token/decline', ({ p, body }) => {
  const d = one("SELECT * FROM docs WHERE token=? AND kind='estimate'", p.token); if (!d) throw httpErr(404, 'Not found');
  if (!['draft', 'sent'].includes(d.status)) throw httpErr(400, 'This estimate is already ' + d.status);
  run("UPDATE docs SET status='declined', declined_reason=? WHERE id=?", String(body.reason || '').slice(0, 300), d.id);
  act('doc', d.id, null, `Declined by customer${body.reason ? ': ' + body.reason : ''}`);
  if (d.lead_id) { act('lead', d.lead_id, null, `Estimate #${d.id} declined${body.reason ? ': ' + body.reason : ''}`); run('UPDATE leads SET follow_up=?, updated=CURRENT_TIMESTAMP WHERE id=?', dayStr(), d.lead_id); }
  return { ok: true };
}, { public: true });
route('POST', '/api/public/:token/pay', async ({ p }) => {
  const d = one("SELECT * FROM docs WHERE token=? AND kind='invoice'", p.token); if (!d) throw httpErr(404, 'Not found');
  const synced = await syncInvoice(d, null); // office member, unless a tech already opened it in ScanPay
  return { url: synced.sp_checkout_url };
}, { public: true });

// ---------- integrations: API keys, public API (v1) and outgoing webhooks ----------
// The usual pattern for connecting apps (Zapier, Make, n8n, custom code):
//   in:  other apps call /api/v1/... with an API key   (Authorization: Bearer <key>)
//   out: this app POSTs a signed JSON message to the web addresses you add, whenever something happens here
db.exec(`CREATE TABLE IF NOT EXISTS api_keys(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, hash TEXT UNIQUE, tail TEXT, scope TEXT DEFAULT 'read', created_by INTEGER, created TEXT DEFAULT CURRENT_TIMESTAMP, last_used TEXT, revoked INTEGER DEFAULT 0);
  CREATE TABLE IF NOT EXISTS hooks(id INTEGER PRIMARY KEY AUTOINCREMENT, url TEXT, events TEXT, secret TEXT, active INTEGER DEFAULT 1, source TEXT DEFAULT 'settings', fails INTEGER DEFAULT 0, created TEXT DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE IF NOT EXISTS hook_log(id INTEGER PRIMARY KEY AUTOINCREMENT, hook_id INTEGER, event TEXT, event_id TEXT, status INTEGER, ms INTEGER, error TEXT, attempt INTEGER, at TEXT DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE IF NOT EXISTS ev_state(entity TEXT, id INTEGER, status TEXT, PRIMARY KEY(entity, id))`);

const EVENTS = {
  'lead.created': 'A new lead arrives (WhatsApp, web form, phone or another app)', 'lead.won': 'A lead becomes a customer', 'lead.lost': 'A lead is marked lost',
  'customer.created': 'A customer is added',
  'job.created': 'A job is booked', 'job.status_changed': 'A job moves to any new status', 'job.completed': 'A job is finished', 'job.cancelled': 'A job is cancelled',
  'estimate.created': 'An estimate is written', 'estimate.sent': 'An estimate is sent to the customer', 'estimate.approved': 'A customer approves an estimate', 'estimate.declined': 'A customer declines an estimate',
  'invoice.created': 'An invoice is made', 'invoice.paid': 'An invoice is paid in full', 'invoice.refunded': 'An invoice is refunded in full', 'invoice.voided': 'An invoice is cancelled',
  'payment.received': 'Any payment is recorded (card, Tap to Pay, bank, cash, check)', 'payment.refunded': 'A refund is recorded',
};
// What other apps see. Kept separate from the database columns so the API stays the same when the app changes inside.
const iso = v => !v ? null : String(v).length === 19 ? String(v).replace(' ', 'T') + 'Z' : String(v);
const miniCust = id => one('SELECT id,name,phone,email FROM customers WHERE id=?', id) || null;
const miniUser = id => id ? one('SELECT id,name FROM users WHERE id=?', id) || null : null;
const outCustomer = c => ({ id: c.id, name: c.name, company: c.company || '', type: c.type || 'residential', phone: c.phone || '', phone2: c.phone2 || '', email: c.email || '',
  address: c.address || '', city: c.city || '', state: c.state || '', zip: c.zip || '', billing_address: c.billing_address || '', tags: String(c.tags || '').split(',').filter(Boolean),
  source: c.source || '', notes: c.notes || '', archived: !!c.archived, created: iso(c.created) });
const outLead = l => ({ id: l.id, name: l.name, phone: l.phone || '', email: l.email || '', address: l.address || '', city: l.city || '', zip: l.zip || '', source: l.source, service: l.service || '',
  message: l.message || '', status: l.status, value: l.value || 0, follow_up: l.follow_up || null, lost_reason: l.lost_reason || '', customer_id: l.customer_id || null,
  assigned_to: miniUser(l.assigned_to), created: iso(l.created), updated: iso(l.updated) });
const outJob = j => ({ id: j.id, title: j.title, category: j.category, status: j.status, date: j.date || null, start: j.start || null, duration_minutes: j.duration || 0, address: j.address || '',
  notes: j.notes || '', customer: miniCust(j.customer_id), technician: miniUser(j.tech_id), lead_id: j.lead_id || null, estimate_id: j.estimate_id || null, completed: iso(j.completed), created: iso(j.created) });
const outDoc = d => ({ id: d.id, type: d.kind, status: d.status, customer: miniCust(d.customer_id), job_id: d.job_id || null,
  items: JSON.parse(d.items || '[]').map(i => ({ description: i.desc, quantity: i.qty, unit_price: i.price, taxable: !!i.taxable, optional: !!i.optional })),
  subtotal: d.subtotal, discount: d.discount || 0, tax: d.tax, total: d.total, ...(d.kind === 'invoice' ? { paid: d.paid, balance_due: money(d.total - d.paid), due_date: d.due_date || null } : { valid_until: d.valid_until || null, approved_at: iso(d.approved_at) }),
  notes: d.notes || '', sent_at: iso(d.sent_at), link: `${BASE_URL}/${d.kind === 'invoice' ? 'pay' : 'approve'}/${d.token}`, created: iso(d.created) });
const outPayment = p => ({ id: p.id, type: p.amount < 0 ? 'refund' : 'payment', amount: p.amount, tip: p.tip || 0, method: p.method, card: p.card || '', status: p.status, reference: p.ext_ref || '',
  invoice_id: p.invoice_id, job_id: p.job_id || null, customer: miniCust(p.customer_id), collected_by: miniUser(p.collected_by), created: iso(p.created) });

// Noticing what happened. Instead of adding a line to every screen action, the app compares each record with what it last
// saw (ev_state). That way things made by the ScanPay sync, WhatsApp or the web form send events too.
const WATCH = [
  { entity: 'lead', table: 'leads', col: 'status', out: outLead, made: () => ['lead.created'], moved: l => ({ won: ['lead.won'], lost: ['lead.lost'] }[l.status] || []) },
  { entity: 'customer', table: 'customers', col: null, out: outCustomer, made: () => ['customer.created'], moved: () => [] },
  { entity: 'job', table: 'jobs', col: 'status', out: outJob, made: () => ['job.created'], moved: j => ['job.status_changed', ...(j.status === 'completed' ? ['job.completed'] : j.status === 'cancelled' ? ['job.cancelled'] : [])] },
  { entity: 'doc', table: 'docs', col: 'status', out: outDoc, made: d => [d.kind + '.created'], moved: d => [d.kind + '.' + (d.status === 'void' ? 'voided' : d.status)].filter(e => EVENTS[e]) },
  { entity: 'payment', table: 'payments', col: 'status', out: outPayment, made: p => p.status !== 'succeeded' ? [] : [p.amount < 0 ? 'payment.refunded' : 'payment.received'], moved: () => [] },
];
function scanEvents() {
  const quiet = !setting('ev_ready'); // first run: remember everything, announce nothing
  for (const w of WATCH) {
    const cur = w.col ? `COALESCE(t.${w.col},'')` : "''";
    const rows = q(`SELECT t.*, s.id _known, s.status _prev FROM ${w.table} t LEFT JOIN ev_state s ON s.entity=? AND s.id=t.id WHERE s.id IS NULL OR COALESCE(s.status,'')<>${cur} ORDER BY t.id LIMIT 500`, w.entity);
    for (const r of rows) {
      run('INSERT OR REPLACE INTO ev_state(entity,id,status) VALUES(?,?,?)', w.entity, r.id, w.col ? r[w.col] ?? '' : '');
      if (quiet) continue;
      const { _known, _prev, ...row } = r;
      for (const ev of _known == null ? w.made(row) : w.moved(row)) try { emit(ev, w.out(row), _known == null ? undefined : { previous_status: _prev }); } catch (e) { console.warn('event', ev, e.message); }
    }
  }
  if (quiet) setting('ev_ready', '1');
}
let scanTimer = null;
const queueScan = () => { if (!scanTimer) scanTimer = setTimeout(() => { scanTimer = null; try { scanEvents(); } catch (e) { console.warn('events:', e.message); } }, 400); };
setInterval(queueScan, 30000).unref(); queueScan();

// Sending. Each message is signed with the address's own secret so the receiver can prove it came from here.
const hookWants = (h, ev) => { let l = []; try { l = JSON.parse(h.events || '[]'); } catch {} return l.includes('*') || l.includes(ev); };
function emit(event, data, extra) {
  const to = q('SELECT * FROM hooks WHERE active=1').filter(h => hookWants(h, event));
  if (!to.length) return;
  const payload = { id: 'evt_' + crypto.randomBytes(12).toString('hex'), event, created: new Date().toISOString(), ...extra, data };
  for (const h of to) deliver(h, payload, 1);
}
async function deliver(h, payload, attempt) {
  const body = JSON.stringify(payload), t0 = Date.now(); let status = 0, error = null;
  try {
    const r = await fetch(h.url, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10000), body, headers: { 'Content-Type': 'application/json', 'User-Agent': 'FSM-Webhooks/1.0',
      'X-Webhook-Event': payload.event, 'X-Webhook-Id': payload.id, 'X-Webhook-Attempt': String(attempt), 'X-Webhook-Signature': 'sha256=' + crypto.createHmac('sha256', h.secret).update(body).digest('hex') } });
    status = r.status; if (status < 200 || status > 299) error = 'Answered ' + status;
  } catch (e) { error = e.name === 'TimeoutError' ? 'No answer within 10 seconds' : String(e.cause?.code || e.message).slice(0, 120); }
  run('INSERT INTO hook_log(hook_id,event,event_id,status,ms,error,attempt) VALUES(?,?,?,?,?,?,?)', h.id, payload.event, payload.id, status, Date.now() - t0, error, attempt);
  run('DELETE FROM hook_log WHERE id < (SELECT MAX(id) FROM hook_log) - 300');
  if (!error) return run('UPDATE hooks SET fails=0 WHERE id=?', h.id), true;
  if (status === 410) return run('DELETE FROM hooks WHERE id=?', h.id), false; // "Gone": the other app no longer wants these (Zapier does this when a Zap is switched off)
  if (attempt < 3 && payload.event !== 'ping') { setTimeout(() => { const now = one('SELECT * FROM hooks WHERE id=? AND active=1', h.id); if (now) deliver(now, payload, attempt + 1); }, attempt === 1 ? 30000 : 300000).unref(); return false; }
  if (payload.event !== 'ping') run('UPDATE hooks SET fails=fails+1, active=CASE WHEN fails+1>=15 THEN 0 ELSE active END WHERE id=?', h.id); // 15 lost messages in a row: paused
  return false;
}
function hookFields(body) {
  const url = String(body.url || body.target_url || body.hookUrl || '').trim();
  let u; try { u = new URL(url); } catch { throw httpErr(400, 'That web address does not look right. It should start with https://'); }
  if (!/^https?:$/.test(u.protocol) || url.length > 500) throw httpErr(400, 'The address must start with https:// or http://');
  let events = Array.isArray(body.events) ? body.events : body.event ? [body.event] : ['*'];
  events = [...new Set(events.map(String))].filter(e => e === '*' || EVENTS[e]);
  if (!events.length) throw httpErr(400, 'Pick at least one event. See GET /api/v1/events for the list.');
  return { url, events: events.includes('*') ? ['*'] : events };
}
function addHook(body, source) {
  const f = hookFields(body);
  if (one('SELECT COUNT(*) n FROM hooks').n >= 50) throw httpErr(400, 'There are already 50 webhooks. Remove one first.');
  const secret = 'whsec_' + crypto.randomBytes(24).toString('hex');
  const id = Number(run('INSERT INTO hooks(url,events,secret,source) VALUES(?,?,?,?)', f.url, JSON.stringify(f.events), secret, source).lastInsertRowid);
  return { id, url: f.url, events: f.events, secret, active: true };
}
const hookOut = h => ({ id: h.id, url: h.url, events: JSON.parse(h.events || '[]'), active: !!h.active, source: h.source, failed_in_a_row: h.fails, created: iso(h.created) });
function sampleFor(event) {
  if (event === 'ping') return { message: 'Test message. Your webhook works.' };
  const w = WATCH.find(x => x.entity === ({ estimate: 'doc', invoice: 'doc' }[event.split('.')[0]] || event.split('.')[0])); if (!w) return {};
  const kind = event.split('.')[0], extra = w.entity === 'doc' ? `WHERE kind='${kind === 'estimate' ? 'estimate' : 'invoice'}'` : event === 'payment.refunded' ? 'WHERE amount<0' : event === 'payment.received' ? 'WHERE amount>0' : '';
  const row = one(`SELECT * FROM ${w.table} ${extra} ORDER BY id DESC LIMIT 1`);
  return row ? w.out(row) : {};
}

// API keys. Only a fingerprint (hash) of each key is stored, so a key can be shown once and never again.
const keyHash = k => crypto.createHash('sha256').update(String(k)).digest('hex');
const apiHits = new Map(); // key id -> [minute, count]
function apiAuth(req, r) {
  const k = (String(req.headers.authorization || '').match(/^Bearer\s+(\S+)/i)?.[1]) || req.headers['x-api-key'];
  if (!k) throw httpErr(401, 'Missing API key. Send the header  Authorization: Bearer YOUR_KEY');
  const key = one('SELECT * FROM api_keys WHERE hash=? AND revoked=0', keyHash(k));
  if (!key) throw httpErr(401, 'This API key is not valid or was removed');
  const min = Math.floor(Date.now() / 60000), hit = apiHits.get(key.id);
  if (hit && hit[0] === min) { if (++hit[1] > 120) throw httpErr(429, 'Too many requests. The limit is 120 a minute for each key.'); } else apiHits.set(key.id, [min, 1]);
  if (r.write && key.scope !== 'write') throw httpErr(403, 'This key can only read. Make a key with "Read and write" to add or change things.');
  if (!key.last_used || Date.now() - new Date(key.last_used.replace(' ', 'T') + 'Z') > 60000) run('UPDATE api_keys SET last_used=CURRENT_TIMESTAMP WHERE id=?', key.id);
  return key;
}
const api = (m, p, h, write) => route(m, '/api/v1' + p, h, { api: true, write: !!write });
function v1list(table, where, args, url, out) {
  const limit = Math.max(1, Math.min(100, Number(url.searchParams.get('limit')) || 50)), page = Math.max(1, Number(url.searchParams.get('page')) || 1);
  for (const [param, op] of [['created_since', '>='], ['created_before', '<']]) { const v = url.searchParams.get(param); if (v) { if (isNaN(new Date(v))) throw httpErr(400, param + ' must be a date, for example 2026-01-31'); where += ` AND created${op}?`; args.push(sqlTime(v)); } }
  const rows = q(`SELECT * FROM ${table} WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`, ...args, limit + 1, (page - 1) * limit);
  return { data: rows.slice(0, limit).map(out), page, limit, has_more: rows.length > limit };
}
const v1one = (table, where, id, out) => { const r = one(`SELECT * FROM ${table} WHERE ${where} AND id=?`, id); if (!r) throw httpErr(404, 'Not found'); return out(r); };
const sp = (url, k) => url.searchParams.get(k);

api('GET', '/me', ({ key }) => ({ business: cfg().company_name, key: key.name, access: key.scope, events: Object.keys(EVENTS) }));
api('GET', '/events', () => ({ data: Object.entries(EVENTS).map(([event, description]) => ({ event, description })) }));
api('GET', '/events/:event/sample', ({ p }) => { if (!EVENTS[p.event]) throw httpErr(404, 'Unknown event'); return { id: 'evt_sample', event: p.event, created: new Date().toISOString(), data: sampleFor(p.event) }; });

api('GET', '/customers', ({ url }) => { const s = sp(url, 'search'), a = [];
  let w = 'archived=0'; if (s) { w += ' AND (name LIKE ? OR phone LIKE ? OR email LIKE ?)'; a.push(`%${s}%`, `%${s}%`, `%${s}%`); }
  return v1list('customers', w, a, url, outCustomer); });
api('GET', '/customers/:id', ({ p }) => v1one('customers', '1=1', p.id, outCustomer));
// Adds a customer, or returns the one already here with the same phone or email, so a repeated message never makes a duplicate.
api('POST', '/customers', ({ body, key }) => {
  if (!String(body.name || '').trim()) throw httpErr(400, 'name is required');
  const email = String(body.email || '').toLowerCase();
  const same = q('SELECT * FROM customers').find(c => samePhone(c.phone, body.phone) || (email && (c.email || '').toLowerCase() === email));
  if (same) return { ...outCustomer(same), is_new: false };
  const id = Number(run('INSERT INTO customers(name,phone,email,address,city,zip,notes,company,type,tags,state,phone2,billing_address,source) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)', ...custFields({ ...body, source: body.source || 'API: ' + key.name })).lastInsertRowid);
  queueScan(); return { ...outCustomer(one('SELECT * FROM customers WHERE id=?', id)), is_new: true };
}, true);

api('GET', '/leads', ({ url }) => { const st = sp(url, 'status'); return v1list('leads', st ? 'status=?' : '1=1', st ? [st] : [], url, outLead); });
api('GET', '/leads/:id', ({ p }) => v1one('leads', '1=1', p.id, outLead));
api('POST', '/leads', ({ body, key }) => {
  if (!body.name && !body.phone) throw httpErr(400, 'Send at least a name or a phone');
  const t = (v, n) => String(v || '').slice(0, n);
  const id = Number(run('INSERT INTO leads(name,phone,email,address,city,zip,source,service,message) VALUES(?,?,?,?,?,?,?,?,?)', t(body.name, 80) || 'Unknown', t(body.phone, 30), t(body.email, 120), t(body.address, 160), t(body.city, 60), t(body.zip, 12),
    LEAD_SOURCES.includes(body.source) ? body.source : 'other', t(body.service, 80), t(body.message, 1500)).lastInsertRowid);
  if (body.message) run('INSERT INTO lead_msgs(lead_id,dir,body) VALUES(?,?,?)', id, 'in', t(body.message, 1500));
  act('lead', id, null, 'Lead added by another app (API key: ' + key.name + ')');
  queueScan(); return outLead(one('SELECT * FROM leads WHERE id=?', id));
}, true);

api('GET', '/jobs', ({ url }) => { const a = []; let w = '1=1';
  for (const k of ['status', 'date', 'customer_id']) if (sp(url, k)) { w += ` AND ${k}=?`; a.push(sp(url, k)); }
  return v1list('jobs', w, a, url, outJob); });
api('GET', '/jobs/:id', ({ p }) => v1one('jobs', '1=1', p.id, outJob));
for (const kind of ['estimate', 'invoice']) {
  api('GET', `/${kind}s`, ({ url }) => { const a = [kind]; let w = 'kind=?';
    for (const k of ['status', 'customer_id', 'job_id']) if (sp(url, k)) { w += ` AND ${k}=?`; a.push(sp(url, k)); }
    return v1list('docs', w, a, url, outDoc); });
  api('GET', `/${kind}s/:id`, ({ p }) => v1one('docs', `kind='${kind}'`, p.id, outDoc));
}
api('GET', '/payments', ({ url }) => { const a = []; let w = "status='succeeded'";
  for (const k of ['invoice_id', 'customer_id']) if (sp(url, k)) { w += ` AND ${k}=?`; a.push(sp(url, k)); }
  return v1list('payments', w, a, url, outPayment); });

// Webhook subscriptions through the API ("REST hooks": this is how Zapier and Make add and remove their own addresses)
api('GET', '/webhooks', () => ({ data: q('SELECT * FROM hooks ORDER BY id').map(hookOut) }));
api('POST', '/webhooks', ({ body, key }) => addHook(body, 'API: ' + key.name), true);
api('DELETE', '/webhooks/:id', ({ p }) => { if (!run('DELETE FROM hooks WHERE id=?', p.id).changes) throw httpErr(404, 'Not found'); return { ok: true }; }, true);

// The Integrations screen (Settings)
route('GET', '/api/integrations', ({ user }) => { needSettings(user); return {
  keys: q('SELECT k.id,k.name,k.tail,k.scope,k.created,k.last_used,u.name by FROM api_keys k LEFT JOIN users u ON u.id=k.created_by WHERE revoked=0 ORDER BY k.id DESC'),
  hooks: q('SELECT * FROM hooks ORDER BY id DESC').map(hookOut), events: EVENTS, base: BASE_URL + '/api/v1',
  log: q('SELECT l.event,l.status,l.ms,l.error,l.attempt,l.at,h.url FROM hook_log l LEFT JOIN hooks h ON h.id=l.hook_id ORDER BY l.id DESC LIMIT 25') }; });
route('POST', '/api/integrations/keys', ({ user, body }) => { needSettings(user);
  const name = String(body.name || '').trim().slice(0, 60); if (!name) throw httpErr(400, 'Give the key a name, for example Zapier');
  const key = 'fsm_' + crypto.randomBytes(24).toString('hex');
  run('INSERT INTO api_keys(name,hash,tail,scope,created_by) VALUES(?,?,?,?,?)', name, keyHash(key), key.slice(-4), body.scope === 'write' ? 'write' : 'read', user.id);
  return { key, name }; });
route('DELETE', '/api/integrations/keys/:id', ({ user, p }) => { needSettings(user); run('UPDATE api_keys SET revoked=1 WHERE id=?', p.id); return { ok: true }; });
route('POST', '/api/integrations/hooks', ({ user, body }) => { needSettings(user); return addHook(body, 'settings'); });
route('PUT', '/api/integrations/hooks/:id', ({ user, body, p }) => { needSettings(user);
  const h = one('SELECT * FROM hooks WHERE id=?', p.id); if (!h) throw httpErr(404, 'Not found');
  if (body.url || body.events) { const f = hookFields({ url: body.url || h.url, events: body.events || JSON.parse(h.events) }); run('UPDATE hooks SET url=?, events=? WHERE id=?', f.url, JSON.stringify(f.events), h.id); }
  if (body.active !== undefined) run('UPDATE hooks SET active=?, fails=0 WHERE id=?', body.active ? 1 : 0, h.id);
  return { ok: true }; });
route('DELETE', '/api/integrations/hooks/:id', ({ user, p }) => { needSettings(user); run('DELETE FROM hooks WHERE id=?', p.id); return { ok: true }; });
route('POST', '/api/integrations/hooks/:id/test', async ({ user, p }) => { needSettings(user);
  const h = one('SELECT * FROM hooks WHERE id=?', p.id); if (!h) throw httpErr(404, 'Not found');
  const ok = await deliver(h, { id: 'evt_' + crypto.randomBytes(12).toString('hex'), event: 'ping', created: new Date().toISOString(), data: sampleFor('ping') }, 1);
  const l = one('SELECT status, error, ms FROM hook_log WHERE hook_id=? ORDER BY id DESC', h.id);
  return { ok, status: l.status, error: l.error, ms: l.ms }; });

// ---------- webhooks ----------
// ScanPay: the source of truth for card / ACH / Tap to Pay payments.
// Set up in ScanPay → Integrations: URL = BASE_URL/webhooks/scanpay, with a secret (= SCANPAY_WEBHOOK_SECRET).
route('POST', '/webhooks/scanpay', ({ raw, req }) => {
  const hookTeam = verifyScanpaySig(raw, req.headers['x-scanpay-signature']);
  if (hookTeam === null) throw httpErr(401, 'Bad signature');
  const ev = JSON.parse(raw), e = ev.eventData || {};
  if (one('SELECT 1 FROM sp_events WHERE event_id=?', String(ev.eventId))) return { received: true, duplicate: true }; // ScanPay retries
  run('INSERT INTO sp_events(event_id,name,body) VALUES(?,?,?)', String(ev.eventId), ev.eventName, raw);

  if (ev.eventName === 'payment.complete') {
    const d = one('SELECT * FROM docs WHERE sp_invoice_id=?', e.invoiceId);
    const pd = e.paymentDetails || {};
    // An invoice this app has never seen (made in ScanPay): bring it in, with its payment, in the background.
    if (!d) { if (SP_TOKEN && e.invoiceId) inTeam(hookTeam, () => importInvoice(e.invoiceId)).catch(err => console.warn('Could not import', e.invoiceId, err.message)); }
    else if (pd.status === 'SUCCESS' || !pd.status) {
      const tech = e.memberId ? one('SELECT id FROM users WHERE sp_member_id=?', e.memberId) : null;
      const tip = Number(pd.tip || 0);
      recordPayment({ invoice_id: d.id, amount: lessTip(Number(pd.payableAmount || e.amount), tip, d.total - d.paid),
        method: spMethod(pd.paymentMethod), ext_ref: pd.transactionID || pd.transactionId || e.paymentId,
        collected_by: tech?.id || d.collector_id || null, card: pd.cardLast4 ? `${pd.cardBrand || ''} ${pd.cardLast4}`.trim() : null, tip });
    }
  }
  if (ev.eventName === 'payment.refunded') {
    const meta = JSON.parse(setting('refund:' + e.transactionId) || 'null');
    const orig = meta ? one('SELECT * FROM payments WHERE id=?', meta.payment_id) : one('SELECT * FROM payments WHERE ext_ref=?', e.originalPaymentId || e.paymentId || '');
    if (orig) applyRefund(orig, Number(e.amountRefunded), e.transactionId, meta?.by);
    else console.warn('payment.refunded for unknown payment', e.transactionId);
  }
  if (ev.eventName === 'dispute.created') console.warn(`DISPUTE on payment ${e.paymentId}: $${e.disputeAmount}, respond in the ScanPay app by ${e.responseDueBy}`);
  return { received: true };
}, { public: true });

// WhatsApp Business Cloud API: every new chat becomes a lead. In Meta → WhatsApp → Configuration set the callback URL to
// BASE_URL/webhooks/whatsapp and the verify token to WHATSAPP_VERIFY_TOKEN; subscribe to "messages".
route('GET', '/webhooks/whatsapp', ({ url }) => {
  if (WA_VERIFY && url.searchParams.get('hub.mode') === 'subscribe' && url.searchParams.get('hub.verify_token') === WA_VERIFY) return { __text: url.searchParams.get('hub.challenge') || '' };
  throw httpErr(403, 'Bad verify token');
}, { public: true });
route('POST', '/webhooks/whatsapp', ({ raw, req }) => {
  if (!WA_SECRET) throw httpErr(401, 'WhatsApp intake is not configured');
  const expected = Buffer.from('sha256=' + crypto.createHmac('sha256', WA_SECRET).update(raw).digest('hex')), got = Buffer.from(String(req.headers['x-hub-signature-256'] || ''));
  if (expected.length !== got.length || !crypto.timingSafeEqual(expected, got)) throw httpErr(401, 'Bad signature');
  let n = 0;
  for (const entry of JSON.parse(raw).entry || []) for (const ch of entry.changes || []) {
    const v = ch.value || {};
    for (const m of v.messages || []) {
      const who = (v.contacts || []).find(c => c.wa_id === m.from) || (v.contacts || [])[0];
      const text = m.text?.body || m.button?.text || m.interactive?.button_reply?.title || `[${m.type || 'message'}]`;
      if (intake({ name: who?.profile?.name, phone: '+' + m.from, text, source: 'whatsapp', ext_id: 'wa:' + m.id })) n++;
    }
  }
  return { received: true, leads: n };
}, { public: true });

// ---------- first run ----------
if (!one('SELECT id FROM users LIMIT 1')) {
  if (process.env.DEMO === '0') {
    const pw = process.env.OWNER_PASSWORD || crypto.randomBytes(6).toString('base64url');
    const email = process.env.OWNER_EMAIL || 'owner@demo.local';
    run('INSERT INTO users(name,email,role,pw,color) VALUES(?,?,?,?,?)', 'Owner', email, 'owner', hash(pw), '#6d5ef0');
    const msg = `\n  First run: owner account created\n  email: ${email}\n  password: ${pw}\n  (change it under Team after signing in)\n`;
    console.log(msg); fs.writeFileSync(path.join(__dirname, 'FIRST_LOGIN.txt'), msg);
  } else seedDemo();
}
if (!one('SELECT id FROM pricebook LIMIT 1')) seedPricebook();

function seedPricebook() {
  for (const [name, category, price, cost, taxable] of [
    ['Diagnostic / service call', 'Service', 89, 0, 0], ['Labor (per hour)', 'Service', 110, 0, 0], ['After-hours fee', 'Service', 75, 0, 0],
    ['AC tune-up', 'HVAC', 129, 15, 0], ['Capacitor replacement', 'HVAC', 185, 22, 1], ['Contactor replacement', 'HVAC', 165, 18, 1],
    ['Refrigerant recharge (per lb)', 'HVAC', 95, 28, 1], ['Blower motor replacement', 'HVAC', 520, 180, 1], ['Smart thermostat install', 'HVAC', 289, 140, 1],
    ['Drain line clear', 'HVAC', 150, 5, 0], ['Air filter (premium)', 'HVAC', 35, 12, 1], ['3-ton AC condenser install', 'HVAC', 4200, 2100, 1],
    ['Water heater flush', 'Plumbing', 140, 5, 0], ['50-gal water heater install', 'Plumbing', 1850, 780, 1], ['Toilet repair', 'Plumbing', 165, 25, 1],
    ['Faucet replacement', 'Plumbing', 245, 90, 1], ['Garbage disposal install', 'Plumbing', 320, 130, 1], ['Leak repair', 'Plumbing', 210, 20, 1],
    ['Annual maintenance plan (2 visits)', 'Plans', 199, 30, 0], ['City permit', 'Other', 50, 50, 0],
  ]) run('INSERT INTO pricebook(name,category,price,cost,taxable) VALUES(?,?,?,?,?)', name, category, price, cost, taxable);
}

// Demo company so the app can be tried straight away. Logins are in LOGIN_DETAILS.txt. Set DEMO=0 in .env to start empty.
function seedDemo() {
  const U = (name, email, role, color, phone, mode) => Number(run('INSERT INTO users(name,email,role,pw,color,phone,pay_mode) VALUES(?,?,?,?,?,?,?)', name, email, role, hash(DEMO_PW), color, phone, mode).lastInsertRowid);
  const owner = U('Alex Owner', 'owner@demo.local', 'owner', '#6d5ef0', '+15125550100', 'link');
  const office = U('Dana Office', 'office@demo.local', 'admin', '#7c3aed', '+15125550101', 'link');
  const mike = U('Mike Torres', 'mike@demo.local', 'tech', '#2563eb', '+15125550102', 'app');   // has the ScanPay app (link his member under Team)
  const sara = U('Sara Khan', 'sara@demo.local', 'tech', '#db2777', '+15125550103', 'link');    // no app: QR code / pay link / cash
  seedPricebook();
  const C = (name, phone, email, address, city, zip, notes) => Number(run('INSERT INTO customers(name,phone,email,address,city,zip,notes) VALUES(?,?,?,?,?,?,?)', name, phone, email, address, city, zip, notes).lastInsertRowid);
  const cs = [
    C('Jane Smith', '+15125550111', 'jane@example.com', '12 Oak St', 'Austin', '78701', 'Gate code 4412. Friendly dog.'),
    C('Robert Chen', '+15125550112', 'robert@example.com', '88 Barton Springs Rd', 'Austin', '78704', 'Two AC units, upstairs one is a Trane.'),
    C('Maria Garcia', '+15125550113', 'maria@example.com', '450 E 6th St Apt 3B', 'Austin', '78701', ''),
    C('David Wilson', '+15125550114', '', '2300 Lake Austin Blvd', 'Austin', '78703', 'Prefers WhatsApp. Rental property.'),
    C('Priya Patel', '+15125550115', 'priya@example.com', '71 Rainey St', 'Austin', '78701', 'On the maintenance plan.'),
    C('Tom Becker', '+15125550116', '', '9 Mueller Blvd', 'Austin', '78723', ''),
  ];
  const stamp = (table, id, days) => run(`UPDATE ${table} SET created=datetime('now', ?) WHERE id=?`, `-${days} days`, id);
  const mkDoc = (kind, cust, items, o = {}) => {
    const t = totals(items, o.discount);
    const id = Number(run('INSERT INTO docs(kind,job_id,customer_id,lead_id,status,items,subtotal,discount,tax,total,token,notes,valid_until,due_date,created_by,sent_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      kind, o.job || null, cust, o.lead || null, o.status || (kind === 'estimate' ? 'sent' : 'open'), JSON.stringify(t.items), t.subtotal, t.discount, t.tax, t.total,
      crypto.randomBytes(16).toString('hex'), o.notes || '', kind === 'estimate' ? dayStr(30 - (o.days || 0)) : null, kind === 'invoice' ? dayStr((o.due ?? 7) - (o.days || 0)) : null, o.by || office,
      o.status === 'draft' ? null : dayStr(-(o.days || 0))).lastInsertRowid);
    if (o.days) stamp('docs', id, o.days);
    return { id, total: t.total };
  };
  const mkJob = (cust, tech, title, cat, offset, start, status, o = {}) => {
    const id = createJob({ customer_id: cust, tech_id: tech, title, category: cat, date: offset === null ? null : dayStr(offset), start, duration: o.duration || 90, notes: o.notes || '', repeat_months: o.repeat }, { id: office });
    run('UPDATE jobs SET status=? WHERE id=?', status, id);
    if (['completed', 'invoiced', 'paid'].includes(status)) run("UPDATE jobs SET completed=datetime('now', ?), checklist=? WHERE id=?", `${offset} days`, JSON.stringify(JSON.parse(newChecklist(cat)).map(c => ({ ...c, done: true }))), id);
    return id;
  };
  const pay = (inv, amount, method, by, days, card) => {
    recordPayment({ invoice_id: inv, amount, method, collected_by: by, card: card || null, ext_ref: ['card', 'tap_to_pay', 'ach'].includes(method) ? 'DEMO-' + crypto.randomBytes(4).toString('hex') : null });
    stamp('payments', one('SELECT MAX(id) i FROM payments').i, days);
  };
  // history: finished and paid work over the last two months
  [[0, mike, 'AC not cooling', 'HVAC', -52, [['Diagnostic / service call', 89, 0], ['Capacitor replacement', 185, 1]], 'tap_to_pay', 'visa 4242'],
   [1, sara, 'Water heater flush', 'Plumbing', -45, [['Water heater flush', 140, 0]], 'cash'],
   [2, mike, 'Thermostat upgrade', 'HVAC', -38, [['Smart thermostat install', 289, 1]], 'card', 'mastercard 5454'],
   [3, sara, 'Kitchen faucet leaking', 'Plumbing', -30, [['Faucet replacement', 245, 1], ['Labor (per hour)', 110, 0]], 'card', 'visa 1881'],
   [4, mike, 'Spring AC tune-up', 'Maintenance', -24, [['AC tune-up', 129, 0], ['Air filter (premium)', 35, 1]], 'tap_to_pay', 'amex 0005'],
   [5, sara, 'Toilet running', 'Plumbing', -17, [['Toilet repair', 165, 1]], 'check'],
   [1, mike, 'Refrigerant top-up', 'HVAC', -11, [['Diagnostic / service call', 89, 0], ['Refrigerant recharge (per lb)', 95, 1, 2]], 'ach'],
   [0, sara, 'Garbage disposal jammed', 'Plumbing', -6, [['Garbage disposal install', 320, 1]], 'card', 'visa 4242'],
  ].forEach(([ci, tech, title, cat, off, items, method, card]) => {
    const j = mkJob(cs[ci], tech, title, cat, off, '10:00', 'paid');
    const d = mkDoc('invoice', cs[ci], items.map(([desc, price, taxable, qty]) => ({ desc, price, taxable: !!taxable, qty: qty || 1 })), { job: j, days: -off, by: tech });
    pay(d.id, d.total, method, tech, -off, card);
  });
  // open money: one overdue invoice, one due soon
  const j1 = mkJob(cs[3], sara, 'Leak under bathroom sink', 'Plumbing', -12, '14:00', 'invoiced');
  mkDoc('invoice', cs[3], [{ desc: 'Leak repair', price: 210 }, { desc: 'Labor (per hour)', price: 110, taxable: false }], { job: j1, days: 12, due: 7, by: sara });
  const j2 = mkJob(cs[2], mike, 'Blower motor failed', 'HVAC', -2, '09:00', 'invoiced');
  const inv2 = mkDoc('invoice', cs[2], [{ desc: 'Blower motor replacement', price: 520 }, { desc: 'Labor (per hour)', price: 110, qty: 2, taxable: false }], { job: j2, days: 2, by: mike });
  pay(inv2.id, 300, 'cash', mike, 2);
  // today and upcoming
  mkJob(cs[0], mike, 'AC blowing warm air', 'HVAC', 0, '09:00', 'scheduled', { notes: 'Customer says it started yesterday. Unit is in the back yard.' });
  mkJob(cs[4], mike, 'Maintenance plan visit', 'Maintenance', 0, '11:30', 'scheduled', { repeat: 6, notes: 'Plan customer: no charge for the tune-up.' });
  mkJob(cs[5], sara, 'Water heater not heating', 'Plumbing', 0, '10:00', 'scheduled');
  mkJob(cs[1], sara, 'Install new faucet', 'Plumbing', 0, '13:30', 'scheduled');
  mkJob(cs[2], mike, 'Follow-up: check new blower motor', 'HVAC', 1, '15:00', 'scheduled', { duration: 45 });
  mkJob(cs[3], null, 'Quote visit: replace water heater', 'Plumbing', null, null, 'scheduled');
  // leads at every stage, most of them from WhatsApp
  const L = (name, phone, source, service, message, status, assigned, days, o = {}) => {
    const id = Number(run('INSERT INTO leads(name,phone,source,service,message,status,assigned_to,follow_up,lost_reason,value,address,city,zip) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
      name, phone, source, service, message, status, assigned || null, o.follow === undefined ? null : dayStr(o.follow), o.lost || null, o.value || 0, o.address || '', 'Austin', o.zip || '').lastInsertRowid);
    run("UPDATE leads SET created=datetime('now', ?), updated=datetime('now', ?) WHERE id=?", `-${days} days`, `-${Math.max(0, days - 1)} days`, id);
    run('INSERT INTO lead_msgs(lead_id,dir,body) VALUES(?,?,?)', id, 'in', message);
    for (const [dir, body] of o.thread || []) run('INSERT INTO lead_msgs(lead_id,dir,body,user_id) VALUES(?,?,?,?)', id, dir, body, dir === 'out' ? (assigned || office) : null);
    act('lead', id, null, `New lead from ${source}`);
    return id;
  };
  L('Carlos Mendez', '+15125550121', 'whatsapp', 'AC repair', 'Hi, my AC stopped working last night and the house is 85 degrees. Can someone come today?', 'new', null, 0, { address: '310 W 5th St', zip: '78701' });
  L('Emily Ross', '+15125550122', 'whatsapp', 'Water heater', 'Hello! How much to replace a 50 gallon water heater? Ours is leaking from the bottom.', 'new', null, 0, { address: '77 Red River St', zip: '78701' });
  L('Hannah Lee', '+15125550123', 'web', 'Maintenance plan', 'Interested in your annual maintenance plan for a 2-storey home.', 'contacted', mike, 2, { follow: 0, address: '1500 S Lamar Blvd', zip: '78704',
    thread: [['out', 'Hi Hannah, thanks for contacting Bright Home Services! When would be a good time for us to come and take a look?'], ['in', 'Any weekday after 4pm works.']] });
  const lq = L('Omar Farouk', '+15125550124', 'whatsapp', 'New AC install', 'Need a quote for a new AC system, 1800 sq ft house. Old unit is 18 years old.', 'quoted', mike, 4, { follow: -1, value: 4879.05, address: '602 Bouldin Ave', zip: '78704',
    thread: [['out', 'Hi Omar, happy to help. I can come by tomorrow at 10 to measure.'], ['in', 'Perfect, see you then.'], ['out', 'Thanks for your time today. I have sent the estimate with two optional upgrades.']] });
  const omar = C('Omar Farouk', '+15125550124', '', '602 Bouldin Ave', 'Austin', '78704', 'Lead source: whatsapp');
  run('UPDATE leads SET customer_id=? WHERE id=?', omar, lq);
  const est = mkDoc('estimate', omar,
    [{ desc: '3-ton AC condenser install', price: 4200 }, { desc: 'City permit', price: 50, taxable: false }, { desc: 'Labor (per hour)', price: 110, qty: 3, taxable: false },
     { desc: 'Smart thermostat install', price: 289, optional: true }, { desc: 'Annual maintenance plan (2 visits)', price: 199, taxable: false, optional: true }],
    { lead: lq, days: 3, by: mike, discount: 100, notes: 'Includes removal and disposal of the old unit. $100 new-customer discount applied.' });
  run('UPDATE leads SET value=? WHERE id=?', est.total, lq);
  L('Grace Kim', '+15125550125', 'referral', 'Faucet replacement', 'Jane Smith recommended you. Need two bathroom faucets replaced.', 'won', sara, 9, { value: 530.43, address: '45 Clarksville Rd', zip: '78703' });
  L('Brian Scott', '+15125550126', 'google', 'AC repair', 'Found you on Google. What do you charge for a service call?', 'lost', mike, 14, { lost: 'Went with a cheaper quote' });
  L('Nina Alvarez', '+15125550127', 'facebook', 'Drain cleaning', 'Kitchen sink is draining very slowly.', 'won', sara, 20, { value: 162.38 });
  mkDoc('estimate', cs[1], [{ desc: 'Garbage disposal install', price: 320 }, { desc: 'Faucet replacement', price: 245 }], { status: 'draft', by: office });
  for (const [d, cat, desc, amt, u] of [[-40, 'Parts', 'Capacitors and contactors (supply house)', 412.5, office], [-33, 'Fuel', 'Van fuel', 96.4, mike], [-20, 'Marketing', 'Google Local Services ads', 300, owner],
    [-15, 'Parts', 'Blower motor', 180, mike], [-9, 'Fuel', 'Van fuel', 88.1, sara], [-3, 'Tools', 'Manifold gauge set', 149, owner]])
    run('INSERT INTO expenses(date,category,description,amount,user_id) VALUES(?,?,?,?,?)', dayStr(d), cat, desc, amt, u);
  console.log(`\n  Demo data loaded. Sign in with owner@demo.local / ${DEMO_PW}  (all logins: LOGIN_DETAILS.txt)\n`);
}

// ---------- server ----------
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.webmanifest': 'application/manifest+json' };
const PUB = path.join(__dirname, 'public');

http.createServer(async (req, res) => {
  const url = new URL(req.url, BASE_URL);
  try {
    if (!url.pathname.startsWith('/api/') && !url.pathname.startsWith('/webhooks/')) {
      let f = path.normalize(path.join(PUB, url.pathname));
      if (!f.startsWith(PUB) || !fs.existsSync(f) || fs.statSync(f).isDirectory())
        f = path.join(PUB, /^\/(pay|approve|request)(\/|$)/.test(url.pathname) ? 'customer.html' : 'index.html');
      res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      return fs.createReadStream(f).pipe(res);
    }
    const r = routes.find(r => r.m === req.method && r.re.test(url.pathname));
    if (!r) throw httpErr(404, 'Not found');
    const p = url.pathname.match(r.re).groups || {};
    let raw = ''; for await (const c of req) { raw += c; if (raw.length > 8e6) throw httpErr(413, 'Too large'); }
    const body = raw && req.headers['content-type']?.includes('json') ? JSON.parse(raw) : {};
    const sid = (req.headers.cookie || '').match(/sid=([a-f0-9]+)/)?.[1];
    let user = null;
    if (sid) user = one('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE token=? AND u.active=1', sid);
    let key = null;
    if (r.api) { key = apiAuth(req, r); user = null; }
    if (!r.public && !r.api && !user) throw httpErr(401, 'Please sign in');
    if (!r.public && !r.api && req.method !== 'GET' && req.headers.origin && req.headers.origin !== new URL(BASE_URL).origin && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.origin)
      && new URL(req.headers.origin).host !== req.headers.host) throw httpErr(403, 'Bad origin');
    const out = await r.h({ req, res, url, p, body, raw, user, sid, key });
    if (req.method !== 'GET') queueScan();
    if (out && out.__file) { res.writeHead(200, { 'Content-Type': MIME[path.extname(out.__file)] || 'application/octet-stream', 'Cache-Control': 'private, max-age=86400' }); return fs.createReadStream(out.__file).pipe(res); }
    if (out && out.__text !== undefined) { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end(out.__text); }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(out));
  } catch (e) {
    if (!e.code || typeof e.code !== 'number') console.error(e);
    res.writeHead(typeof e.code === 'number' ? e.code : 500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: typeof e.code === 'number' ? e.message : 'Server error' }));
  }
}).listen(PORT, () => console.log(`Home Service FSM running at http://localhost:${PORT}${BASE_URL.includes('localhost') ? '' : '  (public: ' + BASE_URL + ')'}
  ScanPay: ${SP_TOKEN ? SP_HOST : 'off — add SCANPAY_TOKEN to .env'}   WhatsApp intake: ${WA_VERIFY && WA_SECRET ? 'on' : 'off (leads are added by hand or from the web form)'}`));

// Pull from ScanPay shortly after starting, then on a timer: catches payments whose webhook never arrived and anything made in the ScanPay app.
if (SP_TOKEN && SYNC_MIN > 0) {
  const tick = () => spSync({ days: 7 }).then(r => { const n = r.invoices.added + r.payments + r.jobs.added + r.customers.added + r.refunds;
    if (!r.ok) console.warn('ScanPay sync failed:', r.error); else if (n) console.log(`ScanPay sync: +${r.invoices.added} invoices, +${r.payments} payments, +${r.jobs.added} jobs, +${r.customers.added} customers`); }).catch(e => console.warn('ScanPay sync failed:', e.message));
  setTimeout(tick, 4000).unref(); setInterval(tick, SYNC_MIN * 60000).unref();
}
