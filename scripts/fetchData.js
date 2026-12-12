/**
 * Reads In Progress tickets and each customer's companies, then sends them to
 * a private Google Sheet. Read only: never updates a ticket.
 *
 * This repo's logs are PUBLIC. Print counts, step names and HTTP status codes
 * only. Never print ids, names, numbers, URLs or response bodies.
 */
const crypto = require('crypto');

const env = process.env;
const DRY_RUN = env.DRY_RUN === 'true';
const MAX_TICKETS = Number(env.MAX_TICKETS) || 0;
const TEAM = 'Team Tally Connector';
const PAGE_SIZE = 100;
const WORKERS = 3;
const CRM = 'https://crmgoapi.livekeeping.com';
const COMPANIES_URL = 'https://goapi.livekeeping.com/v1/companies/getCompanies';

class SafeError extends Error {} // message is safe to print

async function request(step, url, options) {
  for (let attempt = 1; ; attempt++) {
    let status = 'network error';
    try {
      const res = await fetch(url, { ...options, signal: AbortSignal.timeout(60000) });
      status = res.status;
      if (res.ok) return await res.json();
    } catch (e) { /* details may contain private data */ }
    const retry = status === 'network error' || status === 429 || status >= 500 || status === 200;
    if (!retry || attempt === 3) throw new SafeError(`${step} failed (${status})`);
    await new Promise((r) => setTimeout(r, attempt * 2000));
  }
}

const post = (step, url, body, headers = {}) =>
  request(step, url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

let token;
async function login() {
  const json = await post('login', `${CRM}/auth/login`, {
    email: env.CRM_EMAIL, password: env.CRM_PASSWORD,
    loginUrl: 'https://crm.livekeeping.com/oldLogin', ownerId: null, platform: 'Win32',
    browser: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    deviceId: crypto.randomUUID(), requestFrom: 'CRM', status: 'Success',
  });
  const t = json.data && json.data.accessToken;
  token = Array.isArray(t) ? t[t.length - 1] : t;
  if (!token) throw new SafeError('login returned no token');
}

const crm = (step, path, body) =>
  post(step, CRM + path, { ownerId: env.CRM_OWNER_ID, requestFrom: 'CRM', ...body },
    { Authorization: `Bearer ${token}`, token });

async function listTickets() {
  const byId = new Map();
  for (let start = 0; ; start += PAGE_SIZE) {
    const json = await crm('getCases', '/cases/getCases', {
      actionType: 'LIST', agents: [], department: 'Technical', designation: 'Agent',
      endDate: '', startDate: '', startLimit: start, endLimit: start + PAGE_SIZE,
      filterApplied: true, filterByDateField: '', filterByOpt: 'equals', filterByStatus: 'inProgress',
      issueCategory: '', ocr: false, orderBy: '-1', origins: [], platform: '',
      searchSubjectValue: '', searchTerm: '', sla: '', sortBy: 'createdAt', sourceTeam: '',
      supportAgent: '', technicalTeam: TEAM, whatsAppMessage: false,
    });
    const list = json.data && json.data.list;
    if (!Array.isArray(list)) throw new SafeError('getCases returned an unexpected shape');
    const before = byId.size;
    for (const t of list) byId.set(t.caseId, t);
    if (byId.size === before || byId.size >= (json.data.totalCount || 0)) break;
  }
  return [...byId.values()];
}

async function webSession(browser, loginId) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(`https://www.livekeeping.com/?t=${env.WEBVIEW_CODE}${loginId}&s=sf`, { timeout: 30000 }).catch(() => {});
    for (let i = 0; i < 40; i++) {
      const s = await page.evaluate(() => {
        const webToken = localStorage.getItem('webAuthToken');
        return webToken && { webToken, customerId: localStorage.getItem('customerId') };
      }).catch(() => null);
      if (s) {
        try {
          const p = JSON.parse(s.customerId);
          s.customerId = typeof p === 'string' ? p : p.id || p._id;
        } catch (e) { /* plain string */ }
        return s;
      }
      await page.waitForTimeout(500);
    }
    throw new SafeError('web view login gave no token');
  } finally {
    await context.close();
  }
}

const fieldNames = new Set();
let recovered = 0;

// a refused or missing web token is often temporary: log in once more
async function companiesFor(browser, userId) {
  try {
    return await readCompanies(browser, userId);
  } catch (e) {
    await new Promise((r) => setTimeout(r, 5000));
    const companies = await readCompanies(browser, userId);
    recovered++;
    return companies;
  }
}

async function readCompanies(browser, userId) {
  const customer = await crm('getCustomer', '/customer/getCustomer', { _userId: userId });
  const lkpId = (customer.data && customer.data.lkpCustomerId) || userId;
  const session = await webSession(browser, lkpId);
  let lastError;
  let empty;
  for (const id of new Set([session.customerId, lkpId, userId].filter(Boolean))) {
    try {
      const json = await post('getCompanies', COMPANIES_URL, { _userId: id, requestFrom: 'WEB' }, { token: session.webToken });
      const list = json.data && json.data.list;
      if (!Array.isArray(list)) throw new SafeError('getCompanies returned an unexpected shape');
      const companies = list.map((item) => {
        const c = item.companyData || {};
        Object.keys(c).forEach((k) => fieldNames.add(k));
        return {
          companyName: c.companyName || c.basicCompanyName || '',
          companyId: c.companyId || c.companyGuid || c.guid || c._id || c.id || c.companyID || '',
          syncStatus: c.syncStatus || '',
          lastSyncDate: c.lastSyncDate || '',
        };
      });
      if (companies.length) return companies;
      empty = companies;
    } catch (e) { lastError = e; }
  }
  // an empty list next to a refused id is not a reliable answer
  if (empty && !lastError) return empty;
  throw lastError || new SafeError('getCompanies failed');
}

async function pool(items, worker) {
  let next = 0;
  await Promise.all(Array.from({ length: WORKERS }, async () => {
    while (next < items.length) await worker(items[next++]);
  }));
}

async function main() {
  const needed = ['CRM_EMAIL', 'CRM_PASSWORD', 'CRM_OWNER_ID', 'WEBVIEW_CODE'];
  if (!DRY_RUN) needed.push('SHEET_URL', 'SHEET_KEY');
  const missing = needed.filter((k) => !env[k]);
  if (missing.length) throw new SafeError(`Missing secrets: ${missing.join(', ')}`);

  await login();
  let tickets = await listTickets();
  console.log(`In progress tickets: ${tickets.length}`);
  const complete = !MAX_TICKETS || tickets.length <= MAX_TICKETS;
  if (MAX_TICKETS) tickets = tickets.slice(0, MAX_TICKETS);

  const failures = {};
  const fail = (e) => {
    const key = e instanceof SafeError ? e.message : 'unexpected error';
    failures[key] = (failures[key] || 0) + 1;
  };

  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const cache = new Map(); // one company lookup per customer per run
  const out = [];
  try {
    await pool(tickets, async (t) => {
      const row = {
        caseId: t.caseId, ticketNo: t.caseNumber || t.caseId, userId: t.userId || '',
        mobile: '', anyDesk: '', detailsOk: false, companies: [], companiesOk: false,
      };
      try {
        const c = (await crm('getCase', '/cases/getCase', { caseId: t.caseId, department: 'Technical' })).data;
        if (!c) throw new SafeError('getCase returned no data');
        row.ticketNo = c.caseNumber || row.ticketNo;
        row.mobile = c.customerMobile || '';
        row.anyDesk = c.anyDeskNumber || '';
        row.detailsOk = true;
      } catch (e) { fail(e); }
      try {
        if (!row.userId) throw new SafeError('ticket has no user id');
        if (!cache.has(row.userId)) cache.set(row.userId, companiesFor(browser, row.userId));
        row.companies = await cache.get(row.userId);
        row.companiesOk = true;
      } catch (e) { fail(e); }
      out.push(row);
    });
  } finally {
    await browser.close();
  }

  const count = (f) => out.filter(f).length;
  console.log(`Ticket details read: ${count((r) => r.detailsOk)}/${out.length}`);
  console.log(`Company lists read: ${count((r) => r.companiesOk)}/${out.length}`);
  console.log(`Customers read on second try: ${recovered}`);
  console.log(`Tickets with no company: ${count((r) => r.companiesOk && !r.companies.length)}`);
  console.log(`Company rows: ${out.reduce((n, r) => n + r.companies.length, 0)}`);
  for (const [k, n] of Object.entries(failures)) console.log(`Failure: ${k} x${n}`);

  if (DRY_RUN) {
    console.log(`Company field names: ${[...fieldNames].sort().join(', ')}`);
    console.log(`Company rows without an id: ${out.flatMap((r) => r.companies).filter((c) => !c.companyId).length}`);
    console.log('Dry run: nothing sent to the Sheet.');
  } else {
    const reply = await post('send to sheet', env.SHEET_URL, { key: env.SHEET_KEY, complete, tickets: out });
    if (!reply.ok) throw new SafeError('Sheet rejected the data (check SHEET_KEY)');
    console.log(`Sheet updated, rows: ${reply.rows}`);
  }
  if (out.length && !count((r) => r.companiesOk)) throw new SafeError('No company list could be read');
}

main().catch((e) => {
  console.error(e instanceof SafeError ? e.message : 'Run failed with an unexpected error');
  process.exit(1);
});
