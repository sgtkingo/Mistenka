"use strict";
// Sdílené testy API – stejná sada musí projít proti Node serveru i proti WordPress pluginu.
//
//   node test/api.test.js                 spustí vlastní Node server s testovací konfigurací
//   node test/api.test.js --base <url>    testuje běžící server, např.
//                                         --base "https://test.rybarikarvina.cz/?rest_route=/mistenka/v1"
//
// Cílový server musí běžet s konfigurací test/fixtures/organization.test.json, falešnou bankou,
// vývojovým režimem (endpointy /dev/clock, /dev/payments, /dev/vouchers) a vypnutými limity požadavků.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const zlib = require("node:zlib");
const os = require("node:os");
const path = require("node:path");

const argIndex = process.argv.indexOf("--base");
let BASE = argIndex > -1 ? process.argv[argIndex + 1].replace(/\/$/, "") : "";
let child = null;
let tmpDir = null;

before(async () => {
  if (BASE) return;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mistenka-test-"));
  // PORT=0: volný port vybere systém, server ho vypíše (žádné kolize při souběhu).
  child = spawn(process.execPath, ["--no-warnings", path.join(__dirname, "..", "src", "node", "server.js")], {
    env: { ...process.env, PORT: "0", DATA_DIR: tmpDir, MISTENKA_CONFIG: path.join(__dirname, "fixtures", "organization.test.json"), MISTENKA_DEV: "1", MISTENKA_RATE_LIMIT: "0", MISTENKA_JOBS_INTERVAL_MS: "0", APP_URL: "http://localhost:3999", MISTENKA_ENV_FILE: "none" },
    stdio: ["ignore", "pipe", "inherit"]
  });
  const port = await new Promise((resolve, reject) => {
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; const m = out.match(/běží na .* · port (\d+)/); if (m) resolve(m[1]); });
    child.on("exit", (code) => reject(new Error(`Server skončil (${code}).`)));
  });
  BASE = `http://localhost:${port}/api`;
});
after(async () => {
  if (child && child.exitCode === null) {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill();
    await exited;
  }
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

// ---------- pomocné ----------
function url(p) {
  // Prefix WordPressu už obsahuje "?" (/?rest_route=…), další parametry se připojí přes "&".
  return BASE.includes("?") ? BASE + p.replace("?", "&") : BASE + p;
}
// session = { cookie, csrf } – „prohlížeč“ přihlášeného uživatele; cookie i CSRF se aktualizují z odpovědí.
async function call(method, p, { body, token, memberId, session, csrf } = {}) {
  const headers = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers["X-Mistenka-Token"] = token;
  if (memberId) headers["X-Mistenka-Member-Id"] = memberId;
  if (session?.cookie) headers.Cookie = session.cookie;
  const csrfValue = csrf === undefined ? session?.csrf : csrf;
  if (csrfValue) headers["X-Mistenka-Csrf"] = csrfValue;
  const response = await fetch(url(p), { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await response.json().catch(() => null);
  if (session) {
    const setCookie = response.headers.get("set-cookie");
    const match = setCookie && setCookie.match(/mistenka_session=([^;]*)/);
    if (match) session.cookie = match[1] ? `mistenka_session=${match[1]}` : "";
    if (data && typeof data === "object" && "csrf" in data) session.csrf = data.csrf;
  }
  return { status: response.status, data };
}
const setClock = (now) => call("POST", "/dev/clock", { body: { now } });
const pay = (body) => call("POST", "/dev/payments", { body });
let seq = 0;
function orderBody(overrides = {}) {
  seq += 1;
  // Revír A prodává místenky na podrevíry (1: 200 Kč / 30 míst, 2: 250 Kč / 2 místa) – výchozí podrevír 1.
  const sub = !overrides.revirId || overrides.revirId === "revir-a" ? { subdistrict: 1 } : {};
  return { revirId: "revir-a", date: "2026-06-10", memberId: String(30000000 + seq), firstName: "Jan", lastName: "Tester", birthDate: "1985-03-02", email: `tester${seq}@example.cz`, declaration: true, ...sub, ...overrides };
}
async function order(overrides) {
  const res = await call("POST", "/orders", { body: orderBody(overrides) });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  return res.data;
}
async function paidTicket(overrides) {
  const { token, ticket } = await order(overrides);
  const paid = await pay({ code: ticket.code });
  assert.equal(paid.data.result, "matched");
  return { token, code: ticket.code, memberId: ticket.memberId };
}
const PERSONAL_KEYS = ["email", "birthDate", "firstName", "lastName", "memberId"];

// ---------- účty (B1) ----------
const { totp } = require("../src/node/lib/security");
const T0 = Date.parse("2026-06-10T08:00:00Z");
let accountSeq = 0;
function accountBody(overrides = {}) {
  accountSeq += 1;
  return { email: `ucet${accountSeq}@example.cz`, password: "tajne-heslo-123", firstName: "Eva", lastName: "Účtová", birthDate: "1990-04-01", memberId: String(50000000 + accountSeq), consent: true, ...overrides };
}
// Text stránky PDF místenky přes ToUnicode jednotlivých písem (jako kopírování textu v prohlížeči).
function pdfText(buf) {
  const raw = buf.toString("latin1");
  const start = {};
  for (const m of raw.matchAll(/(\d+) 0 obj\n/g)) start[m[1]] = m.index + m[0].length;
  const body = (n) => raw.slice(start[n], raw.indexOf("\nendobj", start[n]));
  const stream = (n) => {
    const m = body(n).match(/\/Length (\d+) >>\r?\nstream\r?\n/);
    const from = start[n] + m.index + m[0].length;
    return zlib.inflateSync(buf.subarray(from, from + Number(m[1]))).toString("latin1");
  };
  const page = Object.keys(start).find((n) => /\/Type \/Page\b/.test(body(n)));
  const maps = {};
  for (const [, name, ref] of body(page).matchAll(/\/(F\d+) (\d+) 0 R/g)) {
    const cmap = stream(body(ref).match(/\/ToUnicode (\d+) 0 R/)[1]);
    maps[name] = Object.fromEntries([...cmap.matchAll(/<([0-9A-F]{4})> <([0-9A-F]{4})>/g)].map(([, gid, cp]) => [gid, String.fromCharCode(parseInt(cp, 16))]));
  }
  const content = stream(body(page).match(/\/Contents (\d+) 0 R/)[1]);
  let font = null;
  let out = "";
  for (const [, f, hex] of content.matchAll(/\/(F\d+) [\d.]+ Tf|<([0-9A-F]+)> Tj/g)) {
    if (f) font = f;
    else out += `${hex.match(/.{4}/g).map((gid) => maps[font][gid] ?? "?").join("")}\n`;
  }
  return out;
}

async function lastEmail(to, kind) {
  const { data } = await call("GET", `/dev/outbox?to=${encodeURIComponent(to)}`);
  return data.emails.find((mail) => !kind || mail.kind === kind) || null;
}
async function linkToken(to, kind, fragment) {
  const mail = await lastEmail(to, kind);
  assert.ok(mail, `chybí e-mail ${kind} pro ${to}`);
  const match = mail.text.match(new RegExp(`#${fragment}=([A-Za-z0-9_-]+)`));
  assert.ok(match, mail.text);
  return match[1];
}
// Registrace + ověření e-mailu → přihlášená relace.
async function verifiedAccount(overrides) {
  const body = accountBody(overrides);
  assert.equal((await call("POST", "/auth/register", { body })).status, 200);
  const session = {};
  const verified = await call("POST", "/auth/verify", { body: { token: await linkToken(body.email, "account_verify", "verify") }, session });
  assert.equal(verified.status, 200, JSON.stringify(verified.data));
  return { ...body, session, user: verified.data.user };
}
async function enableTwoFactor(session, atMs) {
  const setup = await call("POST", "/me/2fa/setup", { session });
  assert.equal(setup.status, 200, JSON.stringify(setup.data));
  await setClock(new Date(atMs).toISOString());
  const enabled = await call("POST", "/me/2fa/enable", { body: { otp: totp(setup.data.secret, atMs) }, session });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.data));
  return setup.data.secret;
}

// ---------- první spuštění (musí běžet první: průvodce založí admina, ten pak spustí službu) ----------
const ROOT = { email: "admin@example.cz", password: "admin-heslo", secret: null, session: null };
const LAUNCH = { season: null, accountId: null };
test("průvodce prvním spuštěním: admin vznikne jen s jednorázovým odkazem a rovnou s 2FA", async () => {
  await setClock("2026-06-10T08:00:00Z");
  assert.deepEqual((await call("GET", "/setup")).data, { needed: true });
  assert.equal((await call("POST", "/setup/2fa", { body: { token: "spatny-token" } })).data.code, "invalid_setup_token");
  const { token } = (await call("POST", "/dev/setup-token")).data;
  const setup = await call("POST", "/setup/2fa", { body: { token } });
  assert.equal(setup.status, 200, JSON.stringify(setup.data));
  assert.ok(setup.data.otpauthUrl.startsWith("otpauth://totp/"));
  const body = { token, email: "Admin@Example.cz", firstName: "Hlavní", lastName: "Admin", password: "admin-heslo" };
  assert.equal((await call("POST", "/setup", { body: { ...body, password: "kratke" } })).data.code, "weak_password");
  assert.equal((await call("POST", "/setup", { body: { ...body, otp: "000000" } })).data.code, "invalid_otp");
  const session = {};
  const done = await call("POST", "/setup", { body: { ...body, otp: totp(setup.data.secret, T0) }, session });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  assert.deepEqual(done.data.user.roles, ["member", "admin"]);
  assert.equal(done.data.user.twoFactor, true);
  assert.equal(done.data.user.mfaRequired, false);
  assert.equal(done.data.user.staffOnly, true, "admin nemusí mít rybářské údaje");
  assert.equal(done.data.user.memberId, null);
  assert.equal(done.data.recoveryCodes.length, 10, "admin dostane rovnou záložní kódy");
  assert.equal(done.data.user.recoveryCodesLeft, 10);
  assert.equal((await call("GET", "/manage/users", { session })).status, 200, "admin může hned spravovat");
  assert.deepEqual((await call("GET", "/setup")).data, { needed: false });
  assert.equal((await call("POST", "/setup", { body: { ...body, otp: totp(setup.data.secret, T0 + 30_000) } })).data.code, "setup_closed");
  assert.equal((await call("POST", "/dev/setup-token")).status, 404, "dokud admin existuje, nový odkaz nevznikne");
  // Přihlášení admina: heslo + 2FA.
  await setClock(new Date(T0 + 60_000).toISOString());
  assert.equal((await call("POST", "/auth/login", { body: { email: "admin@example.cz", password: "admin-heslo" } })).data.code, "otp_required");
  const rootSession = {};
  assert.equal((await call("POST", "/auth/login", { body: { email: "admin@example.cz", password: "admin-heslo", otp: totp(setup.data.secret, T0 + 60_000) }, session: rootSession })).status, 200, "správa se přihlásí i před spuštěním služby");
  Object.assign(ROOT, { secret: setup.data.secret, session: rootSession });
});


// Zavřeno, dokud správa ručně neotevře první sezonu; otevřít ji jde až s nastavenými e-maily (výchozí odesílání neexistuje).
test("spuštění služby: před otevřením první sezony je zavřeno, otevřít ji lze až s nastavenými e-maily", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const session = ROOT.session;
  assert.deepEqual((await call("GET", "/config")).data.service, { launched: false, seasonOpen: false });
  const days = (await call("GET", "/reviry/revir-a/availability")).data.days;
  assert.ok(days.every((d) => d.closed && d.closedReason === "Sezona zatím nebyla otevřena"), JSON.stringify(days[0]));
  assert.equal((await call("POST", "/orders", { body: orderBody() })).data.code, "out_of_season");
  const blocked = await call("POST", "/auth/register", { body: accountBody() });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.code, "service_not_launched", "registrace až po spuštění");

  const email = (await call("GET", "/manage/email/accounts", { session })).data;
  assert.equal(email.ready, false);
  assert.deepEqual(email.missing, ["tickets", "accounts", "notices", "bugs", "noticeRecipients"]);
  assert.deepEqual(email.noticeRecipients, []);
  assert.ok(!("fallback" in email), "výchozí odesílatel neexistuje");
  const season = { name: "Sezona 2026", opensOn: "2026-01-01" };
  assert.equal((await call("POST", "/manage/seasons", { body: season, session })).data.code, "email_not_ready");
  const created = await call("POST", "/manage/email/accounts", { body: { label: "Místenka MO", fromEmail: "mistenka@example.cz", fromName: "Místenka MO Test", host: "smtp.example.cz", port: 465, encryption: "ssl", username: "mistenka@example.cz", password: "smtp-heslo" }, session });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const account = created.data.account;
  assert.equal((await call("POST", `/manage/email/accounts/${account.id}/verify`, { body: { to: ROOT.email }, session })).status, 200);
  assert.equal((await call("PUT", "/manage/email/senders", { body: { noticeRecipients: "spravce-mo@example.cz, spatna" }, session })).data.code, "invalid_email");
  const partial = await call("PUT", "/manage/email/senders", { body: { tickets: account.id, accounts: account.id }, session });
  assert.deepEqual(partial.data.missing, ["notices", "bugs", "noticeRecipients"]);
  const saved = await call("PUT", "/manage/email/senders", { body: { notices: account.id, bugs: account.id, noticeRecipients: ["Spravce-MO@example.cz", "vybor@example.cz", "vybor@example.cz"] }, session });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.deepEqual(saved.data.noticeRecipients, ["spravce-mo@example.cz", "vybor@example.cz"]);
  assert.equal(saved.data.ready, true);

  const opened = await call("POST", "/manage/seasons", { body: season, session });
  assert.equal(opened.status, 201, JSON.stringify(opened.data));
  assert.equal(opened.data.season.state, "open");
  assert.deepEqual((await call("GET", "/config")).data.service, { launched: true, seasonOpen: true });
  assert.equal((await call("GET", "/reviry/revir-a/availability")).data.days[0].closed, false);
  Object.assign(LAUNCH, { season: opened.data.season, accountId: account.id });
});

// ---------- konfigurace a dostupnost ----------
test("GET /config vrací veřejnou konfiguraci bez tajných údajů", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const { status, data } = await call("GET", "/config");
  assert.equal(status, 200);
  assert.equal(data.organization.shortName, "MO Test");
  assert.deepEqual(data.reviry.map((r) => r.id), ["revir-a", "revir-b"]);
  assert.equal(data.today, "2026-06-10");
  assert.equal(data.payment.mode, "fake");
  const [a, b] = data.reviry.map((r) => r.fishRules);
  assert.ok(a.species.length >= 40, "kompletní seznam druhů ze souboru pravidel organizace");
  assert.equal(a.id, "crs-smas-mp-2026-2027");
  const lin = (rules) => rules.species.find((s) => s.id === "lin-obecny");
  assert.equal(lin(a).minLength, 25, "lín podle BPVRP");
  assert.equal(lin(b).minLength, 30, "revír může míru zpřísnit (speciesOverrides)");
  assert.ok(a.dailyLimits.some((l) => l.maxCount === 2), "denní limit významných druhů");
  assert.ok(!("speciesOverrides" in data.reviry[1]) && !("speciesRules" in data), "interní odkazy se neposílají");
  assert.deepEqual(data.reviry[0].ticketSubdistricts, [1, 2], "místenka může platit pro více podrevírů");
  const text = JSON.stringify(data);
  for (const secret of ["accountNumber", "iban", "FIO", "token"]) assert.ok(!text.includes(secret), `konfigurace nesmí obsahovat ${secret}`);
});

test("GET /reviry/{id}/availability vrací dny od dneška", async () => {
  const { status, data } = await call("GET", "/reviry/revir-a/availability");
  assert.equal(status, 200);
  assert.deepEqual(data.days.map((d) => d.date), ["2026-06-10", "2026-06-11", "2026-06-12", "2026-06-13"]);
  assert.equal(data.days[0].capacity, 32, "součet míst podrevírů v prodeji");
  assert.deepEqual(data.days[0].subdistricts.map((s) => [s.number, s.name, s.priceCzk, s.capacity]), [[1, "Horní nádrž", 200, 30], [2, "Dolní nádrž", 250, 2]]);
  assert.deepEqual((await call("GET", "/reviry/revir-b/availability")).data.days[0].subdistricts, [], "revír bez podrevírů v prodeji");
  assert.equal((await call("GET", "/reviry/neexistuje/availability")).status, 404);
});

// ---------- objednávka ----------
test("POST /orders validuje vstup", async () => {
  const cases = [
    [{ declaration: false }, "declaration_required"],
    [{ date: "2026-06-09" }, "invalid_date"],
    [{ date: "2026-06-14" }, "invalid_date"],
    [{ date: "10. června" }, "invalid_date"],
    [{ revirId: "neexistuje" }, "unknown_revir"],
    [{ email: "bez-zavinace" }, "invalid_email"],
    [{ memberId: "1234567" }, "invalid_member_id"],
    [{ memberId: "12345678A" }, "invalid_member_id"],
    [{ memberId: "CZ-2026-18472" }, "invalid_member_id"],
    [{ firstName: "" }, "invalid_name"],
    [{ birthDate: "2030-01-01" }, "invalid_birth_date"],
    [{ voucherCode: "KRATKY" }, "invalid_voucher"]
  ];
  for (const [overrides, code] of cases) {
    const res = await call("POST", "/orders", { body: orderBody(overrides) });
    assert.equal(res.status, 400, `${JSON.stringify(overrides)} → ${res.status}`);
    assert.equal(res.data.code, code, JSON.stringify(overrides));
  }
});

test("POST /orders vytvoří objednávku čekající na platbu s QR platbou", async () => {
  const { token, ticket } = await order();
  assert.match(ticket.code, /^[A-Z0-9]{6}$/);
  assert.ok(token.length >= 20);
  assert.equal(ticket.status, "pending_payment");
  assert.equal(ticket.amountDueHalere, 20000);
  const p = ticket.payment;
  assert.match(p.variableSymbol, /^\d{1,10}$/);
  assert.equal(p.amountHalere, 20000);
  assert.ok(p.spayd.startsWith("SPD*1.0*ACC:CZ"), p.spayd);
  assert.ok(p.spayd.includes("20100000002401876543"), "IBAN z čísla účtu");
  assert.ok(p.spayd.includes("*AM:200.00*CC:CZK*"), p.spayd);
  assert.ok(p.spayd.includes(`*X-VS:${p.variableSymbol}`), p.spayd);
  assert.equal(new Date(p.reservedUntil).toISOString(), "2026-06-10T09:00:00.000Z", "rezervace 60 minut");
});

test("veřejná kontrola nevrací osobní údaje, nezaplacená místenka nemá držitele", async () => {
  const { ticket } = await order();
  const { status, data } = await call("GET", `/tickets/${ticket.code}`);
  assert.equal(status, 200);
  assert.equal(data.status, "pending_payment");
  assert.equal(data.holder, null);
  for (const key of PERSONAL_KEYS) assert.ok(!(key in data), `veřejná odpověď obsahuje ${key}`);
  assert.equal((await call("GET", "/tickets/ZZZZZZ")).status, 404);
  assert.equal((await call("GET", "/tickets/abc")).data.code, "invalid_code");
});

test("detail objednávky vyžaduje token nebo číslo členské legitimace", async () => {
  const { token, ticket } = await order({ memberId: "1234 5678" });
  assert.equal(ticket.memberId, "12345678", "mezery v čísle legitimace se ignorují");
  assert.equal((await call("GET", `/orders/${ticket.code}`)).status, 403);
  assert.equal((await call("GET", `/orders/${ticket.code}`, { token: "spatny-token-1234567890" })).status, 403);
  assert.equal((await call("GET", `/orders/${ticket.code}`, { memberId: "87654321" })).status, 403);
  const byToken = await call("GET", `/orders/${ticket.code}`, { token });
  assert.equal(byToken.status, 200);
  assert.equal(byToken.data.email, ticket.email);
  const byMemberId = await call("GET", `/orders/${ticket.code}`, { memberId: "1234 5678" });
  assert.equal(byMemberId.status, 200);
});

// ---------- platby ----------
test("párování plateb: špatná částka, správná platba, duplicita", async () => {
  const { token, ticket } = await order();
  const vs = ticket.payment.variableSymbol;
  assert.equal((await pay({ variableSymbol: vs, amountHalere: 15000 })).data.result, "amount_mismatch");
  assert.equal((await call("GET", `/orders/${ticket.code}`, { token })).data.status, "pending_payment");
  assert.equal((await pay({ variableSymbol: "1", amountHalere: 20000 })).data.result, "unmatched");
  assert.equal((await pay({ variableSymbol: vs, amountHalere: 20000 })).data.result, "matched");
  const issued = (await call("GET", `/orders/${ticket.code}`, { token })).data;
  assert.equal(issued.status, "active");
  assert.equal(issued.payment, null);
  assert.equal((await pay({ variableSymbol: vs, amountHalere: 20000 })).data.result, "duplicate_payment");
  const pub = (await call("GET", `/tickets/${ticket.code}`)).data;
  assert.equal(pub.holder.name, "Jan Tester");
  assert.ok(pub.holder.memberId.startsWith("•") && pub.holder.memberId.endsWith(ticket.memberId.slice(-4)), "číslo legitimace je maskované");
});

test("kapacita revíru se hlídá na serveru a uvolní se zrušením", async () => {
  const date = "2026-06-12";
  const first = await order({ revirId: "revir-b", date });
  await order({ revirId: "revir-b", date });
  const full = await call("POST", "/orders", { body: orderBody({ revirId: "revir-b", date }) });
  assert.equal(full.status, 409);
  assert.equal(full.data.code, "sold_out");
  const day = (await call("GET", "/reviry/revir-b/availability")).data.days.find((d) => d.date === date);
  assert.equal(day.available, 0);
  const cancelled = await call("POST", `/orders/${first.ticket.code}/cancel`, { token: first.token });
  assert.equal(cancelled.data.status, "cancelled");
  assert.equal((await call("POST", `/orders/${first.ticket.code}/cancel`, { token: first.token })).data.code, "not_cancellable");
  await order({ revirId: "revir-b", date });
});

test("vypršení rezervace uvolní místo; pozdní platba projde jen při volném místě", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const date = "2026-06-13";
  const a = await order({ revirId: "revir-b", date });
  const b = await order({ revirId: "revir-b", date });
  await setClock("2026-06-10T09:01:00Z");
  assert.equal((await call("GET", `/tickets/${a.ticket.code}`)).data.status, "payment_expired");
  assert.equal((await call("GET", "/reviry/revir-b/availability")).data.days.find((d) => d.date === date).available, 2);
  // Místo A je volné -> pozdní platba se přijme.
  assert.equal((await pay({ code: a.ticket.code })).data.result, "matched");
  // Mezitím někdo obsadí poslední místo -> pozdní platba B jde k ručnímu řešení.
  await order({ revirId: "revir-b", date });
  assert.equal((await pay({ code: b.ticket.code })).data.result, "late");
  assert.equal((await call("GET", `/tickets/${b.ticket.code}`)).data.status, "payment_expired");
  await setClock("2026-06-10T08:00:00Z");
});

// ---------- poukazy ----------
test("poukaz vystaví místenku zdarma a jde použít jen jednou", async () => {
  const voucher = await call("POST", "/dev/vouchers", { body: { code: "TESTPOUKAZ000001" } });
  assert.equal(voucher.status, 201);
  assert.equal((await call("GET", "/vouchers/TESTPOUKAZ000001")).data.valid, true);
  const { ticket } = await order({ voucherCode: "testpoukaz000001" });
  assert.equal(ticket.status, "active");
  assert.equal(ticket.amountDueHalere, 0);
  assert.equal(ticket.voucherUsed, true);
  assert.equal(ticket.payment, null);
  const again = await call("POST", "/orders", { body: orderBody({ voucherCode: "TESTPOUKAZ000001" }) });
  assert.equal(again.status, 409);
  assert.equal(again.data.code, "voucher_used");
  assert.equal((await call("GET", "/vouchers/TESTPOUKAZ000001")).data.valid, false);
  await call("POST", "/dev/vouchers", { body: { code: "JENPROREVIRB0001", revirId: "revir-b" } });
  assert.equal((await call("POST", "/orders", { body: orderBody({ voucherCode: "JENPROREVIRB0001" }) })).data.code, "invalid_voucher");
});

// ---------- odevzdání ----------
test("odevzdání: validace úlovků, míry, hájení, povinné vrácení, úspěch, opakování", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const { token, code } = await paidTicket({ revirId: "revir-b" });
  const ret = (body) => call("POST", `/tickets/${code}/return`, { body, token });
  assert.equal((await call("POST", `/tickets/${code}/return`, { body: { noCatch: true } })).status, 403);
  assert.equal((await ret({ catches: [] })).data.code, "catches_required");
  assert.equal((await ret({ noCatch: true, catches: [{ species: "kapr", length: 50 }] })).data.code, "invalid_catches");
  assert.equal((await ret({ catches: [{ species: "", length: 40 }] })).data.code, "invalid_catches");
  const ok = await ret({ catches: [{ species: "Kapr", length: 52, weight: 2.1, weightEstimated: true }, { species: "plotice", length: 20 }] });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.status, "expired_returned");
  assert.equal(ok.data.late, false);
  assert.deepEqual(ok.data.catches.map((c) => c.species), ["kapr obecný", "plotice obecná"], "druh se zapíše v kanonickém tvaru");
  assert.equal(ok.data.catches[0].weightEstimated, true);
  assert.deepEqual(ok.data.catches.map((c) => c.warning), [null, null]);
  assert.equal((await ret({ noCatch: true })).data.code, "already_returned");

  // Míra, hájení a povinné vrácení odevzdání nebrání (rozhodují pravidla v RIS) – úlovek dostane upozornění.
  const second = await paidTicket({ date: "2026-06-11" });
  await setClock("2026-06-11T08:00:00Z");
  const warned = await call("POST", `/tickets/${second.code}/return`, { token: second.token, body: { catches: [
    { species: "lín", length: 22 }, { species: "kapr", length: 39 }, { species: "kapr", length: 72 }, { species: "štika obecná", length: 80 }, { species: "lipan", length: 40 }, { species: "plotice", length: 20 }] } });
  assert.equal(warned.status, 200, JSON.stringify(warned.data));
  const w = warned.data.catches.map((c) => c.warning);
  assert.match(w[0], /lovnou mírou \(25 cm\)/);
  assert.match(w[1], /lovnou mírou \(40 cm\)/);
  assert.match(w[2], /od 70 cm se musí vrátit/, "kapr od 70 cm se vrací");
  assert.match(w[3], /době hájení/, "štika hájena do 15. 6.");
  assert.match(w[4], /celoročně hájen/, "lipan celoročně hájen");
  assert.equal(w[5], null);
  const warden = await wardenAccount();
  const checked = (await call("GET", `/warden/tickets/${second.code}`, { session: warden.session })).data;
  assert.equal(checked.catches.filter((c) => c.warning).length, 5, "porybný vidí upozornění");
});

test("odevzdání: před dnem lovu nelze, opožděně do 7 dnů lze, pak se místenka uzavře jako neodevzdaná", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const future = await paidTicket({ date: "2026-06-11" });
  assert.equal((await call("POST", `/tickets/${future.code}/return`, { body: { noCatch: true }, token: future.token })).data.code, "too_early");
  const lateOne = await paidTicket();
  const closed = await paidTicket();
  await setClock("2026-06-11T08:00:00Z"); // druhý den dopoledne
  const status = (await call("GET", `/orders/${lateOne.code}`, { memberId: lateOne.memberId })).data;
  assert.equal(status.status, "expired_unreturned");
  assert.equal(status.returnable, true);
  const late = await call("POST", `/tickets/${lateOne.code}/return`, { body: { noCatch: true }, memberId: lateOne.memberId });
  assert.equal(late.status, 200, JSON.stringify(late.data));
  assert.equal(late.data.late, true);
  assert.equal(late.data.noCatch, true);
  await setClock("2026-06-17T21:59:00Z"); // těsně před koncem 7denní lhůty (konec dne lovu 10. 6. 22:00 UTC + 7 dní)
  const lastDay = (await call("GET", `/orders/${closed.code}`, { token: closed.token })).data;
  assert.equal(lastDay.status, "expired_unreturned");
  assert.equal(lastDay.returnDeadline, "2026-06-17T22:00:00.000Z");
  await setClock("2026-06-17T22:00:01Z"); // po lhůtě – úlohy místenku uzavřou
  const closedTicket = (await call("GET", `/orders/${closed.code}`, { token: closed.token })).data;
  assert.equal(closedTicket.status, "closed_unreturned");
  assert.equal(closedTicket.late, true);
  assert.equal(closedTicket.returnable, false);
  assert.ok(closedTicket.closedAt, "uzavření je zaznamenané");
  assert.deepEqual(closedTicket.catches, []);
  assert.equal((await call("GET", `/tickets/${closed.code}`)).data.status, "closed_unreturned");
  assert.equal((await call("POST", `/tickets/${closed.code}/return`, { body: { noCatch: true }, token: closed.token })).data.code, "return_closed");
  await setClock("2026-06-10T08:00:00Z");
});

// ---------- čas ----------
test("platnost místenky respektuje pásmo Europe/Prague a přelom roku", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const summer = (await call("GET", `/tickets/${(await paidTicket()).code}`)).data;
  assert.equal(summer.validFrom, "2026-06-09T22:00:00.000Z", "letní čas UTC+2");
  assert.equal(summer.validTo, "2026-06-10T22:00:00.000Z");
  await setClock("2026-12-30T10:00:00Z");
  const winter = await paidTicket({ date: "2026-12-31" });
  const w = (await call("GET", `/tickets/${winter.code}`)).data;
  assert.equal(w.validFrom, "2026-12-30T23:00:00.000Z", "zimní čas UTC+1");
  assert.equal(w.status, "future");
  await setClock("2027-01-01T09:00:00Z");
  assert.equal((await call("GET", `/tickets/${winter.code}`)).data.status, "expired_unreturned", "po přelomu roku místenka propadne, nezačne znovu platit");
  await setClock("2026-06-10T08:00:00Z");
});

test("registrace: validace, ověření e-mailu, přihlášení heslem, odhlášení", async () => {
  await setClock("2026-06-10T08:00:00Z");
  for (const [overrides, code] of [[{ consent: false }, "consent_required"], [{ password: "kratke" }, "weak_password"], [{ memberId: "123" }, "invalid_member_id"], [{ email: "x" }, "invalid_email"]]) {
    const res = await call("POST", "/auth/register", { body: accountBody(overrides) });
    assert.equal(res.data?.code, code, JSON.stringify(overrides));
  }
  const body = accountBody();
  assert.deepEqual((await call("POST", "/auth/register", { body })).data, { sent: true });
  assert.equal((await call("POST", "/auth/login", { body: { email: body.email, password: body.password } })).data.code, "email_not_verified");
  assert.deepEqual((await call("GET", "/auth/me")).data, { user: null, csrf: null });

  const token = await linkToken(body.email, "account_verify", "verify");
  const session = {};
  const verified = await call("POST", "/auth/verify", { body: { token }, session });
  assert.equal(verified.status, 200);
  assert.equal(verified.data.user.email, body.email);
  assert.deepEqual(verified.data.user.roles, ["member"]);
  assert.ok(session.cookie && session.csrf, "relace v cookie + CSRF token");
  assert.equal((await call("POST", "/auth/verify", { body: { token } })).data.code, "invalid_link", "odkaz jde použít jen jednou");
  const me = await call("GET", "/auth/me", { session });
  assert.equal(me.data.user.memberId, body.memberId);
  assert.equal(me.data.csrf, session.csrf);

  assert.equal((await call("POST", "/auth/login", { body: { email: body.email, password: "spatne-heslo-1" } })).data.code, "invalid_credentials");
  assert.equal((await call("POST", "/auth/login", { body: { email: "nikdo@example.cz", password: "spatne-heslo-1" } })).data.code, "invalid_credentials");
  const second = {};
  assert.equal((await call("POST", "/auth/login", { body: { email: body.email.toUpperCase(), password: body.password }, session: second })).status, 200, "e-mail bez ohledu na velikost písmen");
  const secondCookie = second.cookie;
  assert.equal((await call("POST", "/auth/logout", { session: second })).status, 200);
  assert.equal((await call("GET", "/auth/me", { session: { cookie: secondCookie } })).data.user, null, "relace po odhlášení neplatí");

  // Opakovaná registrace neprozradí existenci účtu; číslo legitimace je unikátní.
  assert.deepEqual((await call("POST", "/auth/register", { body: { ...body, memberId: "59999999" } })).data, { sent: true });
  assert.ok(await lastEmail(body.email, "account_exists"));
  const taken = await call("POST", "/auth/register", { body: accountBody({ memberId: body.memberId }) });
  assert.equal(taken.status, 409);
  assert.equal(taken.data.code, "member_id_taken");
});

test("účet: CSRF, úprava údajů, změna e-mailu a hesla", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const account = await verifiedAccount();
  const { session } = account;
  assert.equal((await call("PATCH", "/me", { body: { firstName: "Iva" }, session, csrf: "" })).data.code, "csrf_failed");
  assert.equal((await call("PATCH", "/me", { body: { firstName: "Iva" }, session, csrf: "spatny" })).data.code, "csrf_failed");
  const updated = await call("PATCH", "/me", { body: { firstName: "Iva", memberId: "5800 0001" }, session });
  assert.equal(updated.status, 200, JSON.stringify(updated.data));
  assert.equal(updated.data.user.firstName, "Iva");
  assert.equal(updated.data.user.memberId, "58000001");
  assert.equal((await call("PATCH", "/me", { body: {} })).data.code, "unauthorized");

  const newEmail = `zmena${accountSeq}@example.cz`;
  const change = await call("PATCH", "/me", { body: { email: newEmail }, session });
  assert.equal(change.data.emailChangePending, newEmail);
  assert.equal(change.data.user.email, account.email, "e-mail se změní až po potvrzení");
  const confirmed = await call("POST", "/auth/email/confirm", { body: { token: await linkToken(newEmail, "email_change", "email") } });
  assert.equal(confirmed.data.user.email, newEmail);

  assert.equal((await call("PUT", "/me/password", { body: { currentPassword: "spatne-heslo-1", newPassword: "nove-heslo-456" }, session })).data.code, "wrong_password");
  assert.equal((await call("PUT", "/me/password", { body: { currentPassword: account.password, newPassword: "nove-heslo-456" }, session })).status, 200);
  assert.equal((await call("POST", "/auth/login", { body: { email: newEmail, password: account.password } })).data.code, "invalid_credentials");
  assert.equal((await call("POST", "/auth/login", { body: { email: newEmail, password: "nove-heslo-456" } })).status, 200);
});

test("přihlášení odkazem z e-mailu a obnova hesla", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const account = await verifiedAccount({ password: undefined });
  assert.equal(account.user.hasPassword, false, "účet bez hesla – jen přihlášení odkazem");
  assert.deepEqual((await call("POST", "/auth/magic-link", { body: { email: "neexistuje@example.cz" } })).data, { sent: true }, "neprozradí, zda účet existuje");
  assert.equal(await lastEmail("neexistuje@example.cz"), null);
  await call("POST", "/auth/magic-link", { body: { email: account.email } });
  const session = {};
  const magic = await call("POST", "/auth/magic", { body: { token: await linkToken(account.email, "magic_link", "login") }, session });
  assert.equal(magic.status, 200);
  assert.equal((await call("GET", "/auth/me", { session })).data.user.email, account.email);
  await setClock("2026-06-10T08:16:00Z");
  await call("POST", "/auth/magic-link", { body: { email: account.email } });
  const token = await linkToken(account.email, "magic_link", "login");
  await setClock("2026-06-10T08:32:00Z");
  assert.equal((await call("POST", "/auth/magic", { body: { token } })).data.code, "invalid_link", "odkaz pro přihlášení platí 15 minut");

  await call("POST", "/auth/password-reset", { body: { email: account.email } });
  const resetToken = await linkToken(account.email, "password_reset", "reset");
  assert.equal((await call("POST", "/auth/password-reset/confirm", { body: { token: resetToken, password: "kratke" } })).data.code, "weak_password");
  assert.equal((await call("POST", "/auth/password-reset/confirm", { body: { token: resetToken, password: "obnovene-heslo-1" } })).status, 200);
  assert.equal((await call("GET", "/auth/me", { session })).data.user, null, "obnova hesla odhlásí ostatní zařízení");
  assert.equal((await call("POST", "/auth/login", { body: { email: account.email, password: "obnovene-heslo-1" } })).status, 200);
  await setClock("2026-06-10T08:00:00Z");
});

test("místenky účtu: předchozí nákupy se připojí po ověření, nové se ukládají k účtu", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const body = accountBody();
  const guest = await paidTicket({ memberId: body.memberId, email: body.email.toUpperCase() });
  const stranger = await paidTicket({ memberId: body.memberId, date: "2026-06-11" }); // jiný e-mail → nepřipojí se
  await call("POST", "/auth/register", { body });
  const session = {};
  await call("POST", "/auth/verify", { body: { token: await linkToken(body.email, "account_verify", "verify") }, session });
  const own = await order({ memberId: body.memberId, email: body.email, date: "2026-06-12" });
  const bought = await call("POST", "/orders", { body: orderBody({ memberId: body.memberId, email: body.email, date: "2026-06-13" }), session });
  assert.equal(bought.status, 201, JSON.stringify(bought.data));
  assert.equal((await call("POST", "/orders", { body: orderBody(), session, csrf: "" })).data.code, "csrf_failed", "nákup s relací vyžaduje CSRF");
  const list = (await call("GET", "/me/tickets", { session })).data.tickets.map((t) => t.code);
  assert.ok(list.includes(guest.code), "dřívější nákup se stejným e-mailem a legitimací");
  assert.ok(list.includes(bought.data.ticket.code), "nákup přihlášeného uživatele");
  assert.ok(!list.includes(stranger.code) && !list.includes(own.ticket.code), "jiný e-mail ani nákup bez přihlášení se nepřipojí");
  assert.equal((await call("GET", `/orders/${bought.data.ticket.code}`, { session })).status, 200, "držitel otevře místenku bez tokenu");
  assert.equal((await call("GET", `/orders/${stranger.code}`, { session })).status, 403);
  assert.equal((await call("GET", "/me/tickets")).data.code, "unauthorized");
});

test("2FA: zapnutí, povinný kód při přihlášení, ochrana proti opakování", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const account = await verifiedAccount();
  const secret = await enableTwoFactor(account.session, T0 + 60_000);
  const loginBody = { email: account.email, password: account.password };
  assert.equal((await call("POST", "/auth/login", { body: loginBody })).data.code, "otp_required");
  assert.equal((await call("POST", "/auth/login", { body: { ...loginBody, otp: "000000" } })).data.code, "invalid_otp");
  assert.equal((await call("POST", "/auth/login", { body: { ...loginBody, otp: totp(secret, T0 + 60_000) } })).data.code, "invalid_otp", "kód použitý při zapnutí nejde použít znovu");
  await setClock(new Date(T0 + 120_000).toISOString());
  const code = totp(secret, T0 + 120_000);
  assert.equal((await call("POST", "/auth/login", { body: { ...loginBody, otp: code } })).status, 200);
  assert.equal((await call("POST", "/auth/login", { body: { ...loginBody, otp: code } })).data.code, "invalid_otp", "stejný kód podruhé neprojde");
  await call("POST", "/auth/magic-link", { body: { email: account.email } });
  const magicToken = await linkToken(account.email, "magic_link", "login");
  assert.equal((await call("POST", "/auth/magic", { body: { token: magicToken } })).data.code, "otp_required", "2FA platí i pro přihlášení odkazem");
  await setClock(new Date(T0 + 180_000).toISOString());
  assert.equal((await call("POST", "/auth/magic", { body: { token: magicToken, otp: totp(secret, T0 + 180_000) } })).status, 200, "odkaz zůstal platný po chybějícím kódu");
  await setClock("2026-06-10T08:00:00Z");
});

test("2FA: záložní kódy – jednorázové, nahradí kód z aplikace, upozornění e-mailem, nová sada zneplatní starou", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const account = await verifiedAccount();
  const setup = await call("POST", "/me/2fa/setup", { session: account.session });
  await setClock(new Date(T0 + 60_000).toISOString());
  const enabled = await call("POST", "/me/2fa/enable", { body: { otp: totp(setup.data.secret, T0 + 60_000) }, session: account.session });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.data));
  const codes = enabled.data.recoveryCodes;
  assert.equal(codes.length, 10);
  assert.ok(codes.every((c) => /^[a-z2-9]{5}-[a-z2-9]{5}$/.test(c)), codes.join(" "));
  assert.equal(new Set(codes).size, 10);
  assert.equal(enabled.data.user.recoveryCodesLeft, 10);
  const loginBody = { email: account.email, password: account.password };
  assert.equal((await call("POST", "/auth/login", { body: { ...loginBody, otp: "abcde-fghjk" } })).data.code, "invalid_otp");
  const session = {};
  const used = await call("POST", "/auth/login", { body: { ...loginBody, otp: ` ${codes[0].toUpperCase().replace("-", " ")} ` }, session });
  assert.equal(used.status, 200, `záložní kód i s mezerou a velkými písmeny: ${JSON.stringify(used.data)}`);
  assert.equal(used.data.user.recoveryCodesLeft, 9);
  assert.equal((await call("POST", "/auth/login", { body: { ...loginBody, otp: codes[0] } })).data.code, "invalid_otp", "záložní kód platí jen jednou");
  const mail = await lastEmail(account.email, "recovery_code_used");
  assert.ok(mail && mail.text.includes("zbývá: 9"), mail?.text);
  // Nová sada (potvrzená i záložním kódem) zneplatní starou.
  assert.equal((await call("POST", "/me/2fa/recovery-codes", { body: {}, session })).data.code, "invalid_otp");
  const fresh = await call("POST", "/me/2fa/recovery-codes", { body: { otp: codes[1] }, session });
  assert.equal(fresh.status, 200, JSON.stringify(fresh.data));
  assert.equal(fresh.data.recoveryCodes.length, 10);
  assert.equal(fresh.data.user.recoveryCodesLeft, 10);
  assert.equal((await call("POST", "/auth/login", { body: { ...loginBody, otp: codes[2] } })).data.code, "invalid_otp", "stará sada neplatí");
  // Ztracené zařízení: 2FA jde vypnout záložním kódem.
  const off = await call("POST", "/me/2fa/disable", { body: { otp: fresh.data.recoveryCodes[0] }, session });
  assert.equal(off.status, 200, JSON.stringify(off.data));
  assert.equal(off.data.user.twoFactor, false);
  assert.equal(off.data.user.recoveryCodesLeft, null);
  assert.equal((await call("POST", "/auth/login", { body: loginBody })).status, 200, "bez 2FA stačí heslo");
  await setClock("2026-06-10T08:00:00Z");
});

test("role: správce jmenuje porybné, admin správce; admin musí mít 2FA; posledního admina nelze odebrat", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const admin = await verifiedAccount();
  const manager = await verifiedAccount();
  const member = await verifiedAccount();
  assert.equal((await call("GET", "/manage/users", { session: member.session })).data.code, "forbidden_role");
  assert.equal((await call("GET", "/manage/users")).data.code, "unauthorized");
  await call("POST", "/dev/users/roles", { body: { email: admin.email, roles: ["admin"] } });
  assert.equal((await call("GET", "/manage/users", { session: admin.session })).data.code, "mfa_required", "admin bez 2FA nic nespravuje");
  assert.equal((await call("GET", "/auth/me", { session: admin.session })).data.user.mfaRequired, true);
  await enableTwoFactor(admin.session, T0 + 30_000);
  await setClock("2026-06-10T08:00:00Z");

  const found = await call("GET", `/manage/users?q=${encodeURIComponent(manager.email)}`, { session: admin.session });
  assert.equal(found.status, 200, JSON.stringify(found.data));
  const managerId = found.data.users[0].id;
  assert.ok(!("birthDate" in found.data.users[0]), "seznam neobsahuje datum narození");
  // Filtr podle role (záložky Admin / Správce / Porybný / Rybář) + počty.
  const admins = await call("GET", "/manage/users?role=admin", { session: admin.session });
  assert.ok(admins.data.users.length >= 1 && admins.data.users.every((u) => u.roles.includes("admin")), JSON.stringify(admins.data));
  assert.ok(admins.data.counts.admin >= 1 && "member" in admins.data.counts);
  assert.ok((await call("GET", "/manage/users?role=member", { session: admin.session })).data.users.every((u) => u.roles.length === 1));
  assert.equal((await call("GET", "/manage/users?role=boss", { session: admin.session })).data.code, "invalid_roles");
  const promoted = await call("PUT", `/manage/users/${managerId}/roles`, { body: { roles: ["manager"] }, session: admin.session });
  assert.deepEqual(promoted.data.user.roles, ["member", "manager"]);
  assert.equal((await call("PUT", `/manage/users/${managerId}/roles`, { body: { roles: ["boss"] }, session: admin.session })).data.code, "invalid_roles");

  // Správce (bez 2FA – pro správce je volitelná) smí jen porybného.
  const warden = await call("PUT", `/manage/users/${member.user.id}/roles`, { body: { roles: ["warden"] }, session: manager.session });
  assert.equal(warden.status, 200, JSON.stringify(warden.data));
  assert.deepEqual(warden.data.user.roles, ["member", "warden"]);
  assert.equal((await call("PUT", `/manage/users/${member.user.id}/roles`, { body: { roles: ["warden", "manager"] }, session: manager.session })).data.code, "forbidden_role");
  assert.equal((await call("PUT", `/manage/users/${admin.user.id}/roles`, { body: { roles: [] }, session: manager.session })).data.code, "forbidden_role");

  // Posledního admina nelze odebrat ani smazat; admin si nemůže vypnout 2FA. (Admin z průvodce dočasně bez role.)
  await call("POST", "/dev/users/roles", { body: { email: ROOT.email, roles: [] } });
  assert.equal((await call("PUT", `/manage/users/${admin.user.id}/roles`, { body: { roles: ["manager"] }, session: admin.session })).data.code, "last_admin");
  assert.equal((await call("POST", "/me/delete", { body: { confirm: true, password: admin.password }, session: admin.session })).data.code, "last_admin");
  assert.equal((await call("POST", "/me/2fa/disable", { body: { otp: "123456" }, session: admin.session })).data.code, "two_factor_required");

  // Neověřený účet nedostane roli.
  const pending = accountBody();
  await call("POST", "/auth/register", { body: pending });
  const pendingId = (await call("GET", `/manage/users?q=${encodeURIComponent(pending.email)}`, { session: admin.session })).data.users[0].id;
  assert.equal((await call("PUT", `/manage/users/${pendingId}/roles`, { body: { roles: ["warden"] }, session: admin.session })).data.code, "user_not_verified");
  // Úklid pro další testy: druhý admin by jinak ovlivnil kontrolu „posledního admina“.
  await call("POST", "/dev/users/roles", { body: { email: admin.email, roles: [] } });
  await call("POST", "/dev/users/roles", { body: { email: ROOT.email, roles: ["admin"] } });
});

test("smazání účtu: místenky zůstanou, přihlášení přestane fungovat; neověřené účty se po 48 h smažou", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const account = await verifiedAccount();
  const bought = await call("POST", "/orders", { body: orderBody({ memberId: account.memberId, email: account.email }), session: account.session });
  assert.equal(bought.status, 201, JSON.stringify(bought.data));
  assert.equal((await call("POST", "/me/delete", { body: { confirm: true, password: "spatne-heslo-1" }, session: account.session })).data.code, "wrong_password");
  assert.equal((await call("POST", "/me/delete", { body: { password: account.password }, session: account.session })).data.code, "confirm_required");
  const deleted = await call("POST", "/me/delete", { body: { confirm: true, password: account.password }, session: account.session });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.data));
  assert.equal((await call("GET", "/auth/me", { session: account.session })).data.user, null);
  assert.equal((await call("POST", "/auth/login", { body: { email: account.email, password: account.password } })).data.code, "invalid_credentials");
  assert.equal((await call("GET", `/tickets/${bought.data.ticket.code}`)).status, 200, "místenka zůstává");
  assert.ok(await lastEmail(account.email, "account_deleted"));

  const pending = accountBody();
  await call("POST", "/auth/register", { body: pending });
  await setClock("2026-06-12T08:00:01Z");
  const again = await call("POST", "/auth/register", { body: accountBody({ memberId: pending.memberId }) });
  assert.equal(again.status, 200, "číslo legitimace z neověřeného účtu se po 48 h uvolní");
  await setClock("2026-06-10T08:00:00Z");
});

// ---------- porybný (B2) ----------
async function wardenAccount() {
  const warden = await verifiedAccount();
  await call("POST", "/dev/users/roles", { body: { email: warden.email, roles: ["warden"] } });
  return warden;
}

test("porybný: plná kontrola jen s rolí, údaje člena, místenky v týdnu a měsíci, záznam kontroly", async () => {
  await setClock("2026-06-10T08:00:00Z"); // středa
  const memberId = "71000001";
  const monday = await paidTicket({ memberId, date: "2026-06-10" });
  const { code } = await paidTicket({ memberId, date: "2026-06-12", revirId: "revir-b" });
  const member = await verifiedAccount();
  assert.equal((await call("GET", `/warden/tickets/${code}`)).data.code, "unauthorized");
  assert.equal((await call("GET", `/warden/tickets/${code}`, { session: member.session })).data.code, "forbidden_role");

  const warden = await wardenAccount();
  // „Místenky člena“ jsou ve výchozím stavu vypnuté (Rybáři → Kontroly).
  assert.equal((await call("GET", `/warden/tickets/${monday.code}`, { session: warden.session })).data.memberHistory, null);
  const { session: mgr } = await managerAccount();
  const org = (await call("GET", "/manage/settings", { session: mgr })).data.organization.data;
  assert.equal(org.checkPolicy.memberHistory, false);
  assert.equal((await call("PUT", "/manage/settings/organization", { body: { data: { ...org, checkPolicy: { memberHistory: "ano" } } }, session: mgr })).data.code, "invalid_settings");
  assert.equal((await call("PUT", "/manage/settings/organization", { body: { data: { ...org, checkPolicy: { memberHistory: true } } }, session: mgr })).status, 200);
  const res = await call("GET", `/warden/tickets/${monday.code}`, { session: warden.session });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const view = res.data;
  assert.equal(view.memberId, memberId, "celé číslo legitimace");
  assert.equal(view.birthDate, "1985-03-02");
  assert.equal(view.status, "active");
  assert.equal(view.seizable, true);
  assert.deepEqual(view.memberHistory.week, { from: "2026-06-08", to: "2026-06-14" }, "kalendářní týden po–ne");
  assert.deepEqual(view.memberHistory.month, { from: "2026-06-01", to: "2026-06-30" });
  assert.deepEqual(view.memberHistory.tickets.map((t) => t.code), [monday.code, code], "místenky člena v týdnu/měsíci");
  assert.equal(view.memberHistory.tickets[0].current, true);
  assert.equal(view.checks.length, 1, "kontrola je zapsaná");
  assert.equal(view.checks[0].wardenName, "Eva Účtová");
  assert.equal((await call("GET", `/warden/tickets/${monday.code}`, { session: warden.session })).data.checks.length, 1, "opakované otevření do 10 min se nezapisuje");
  const unpaid = await order();
  assert.equal((await call("GET", `/warden/tickets/${unpaid.ticket.code}`, { session: warden.session })).data.code, "not_issued");
  // Funkce držitele: nákup bez účtu = rybář; místenka na legitimaci porybného ukáže i porybného.
  assert.deepEqual(view.memberRoles, ["member"]);
  const own = await paidTicket({ memberId: warden.memberId, date: "2026-06-11" });
  assert.deepEqual((await call("GET", `/warden/tickets/${own.code}`, { session: warden.session })).data.memberRoles, ["member", "warden"]);
});

test("zadržení: jen platná místenka, lov končí, odevzdat je nutné i tak; e-mail držiteli a správci", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const warden = await wardenAccount();
  const active = await paidTicket({ email: "drzitel-zadrzeni@example.cz" });
  const future = await paidTicket({ date: "2026-06-11" });
  const seize = (code, body) => call("POST", `/warden/tickets/${code}/seize`, { body, session: warden.session });
  assert.equal((await seize(active.code, { reason: "x" })).data.code, "invalid_reason");
  assert.equal((await seize(future.code, { reason: "Lov bez místenky na tento den" })).data.code, "not_seizable");
  assert.equal((await call("POST", `/warden/tickets/${active.code}/seize`, { body: { reason: "Překročení" } })).data.code, "unauthorized");

  const seized = await seize(active.code, { reason: "Ponechání podměrečné štiky", place: "Petr 1, severní břeh" });
  assert.equal(seized.status, 200, JSON.stringify(seized.data));
  assert.equal(seized.data.status, "seized");
  assert.equal(seized.data.seizable, false);
  assert.equal(seized.data.seizure.reason, "Ponechání podměrečné štiky");
  assert.equal(seized.data.seizure.wardenName, "Eva Účtová");
  assert.equal(seized.data.checks[0].status, "seized");
  assert.equal((await seize(active.code, { reason: "Znovu zadržet" })).data.code, "already_seized");

  const pub = (await call("GET", `/tickets/${active.code}`)).data;
  assert.equal(pub.status, "seized", "veřejná kontrola ukáže zadržení");
  assert.equal(pub.seized, true);
  assert.ok(!("seizure" in pub), "důvod zadržení není veřejný");
  assert.ok(await lastEmail("drzitel-zadrzeni@example.cz", "ticket_seized"), "e-mail držiteli");
  assert.ok(await lastEmail("spravce-mo@example.cz", "seizure_notice"), "upozornění správci");

  const owner = (await call("GET", `/orders/${active.code}`, { token: active.token })).data;
  assert.equal(owner.returnable, true, "zadrženou místenku lze odevzdat");
  assert.equal(owner.seizure.place, "Petr 1, severní břeh");
  const returned = await call("POST", `/tickets/${active.code}/return`, { body: { catches: [{ species: "plotice", length: 20 }] }, token: active.token });
  assert.equal(returned.status, 200, JSON.stringify(returned.data));
  assert.equal(returned.data.status, "expired_returned");
  assert.equal(returned.data.seized, true, "informace o zadržení zůstává");
});

test("zadržená neodevzdaná místenka dostane připomínku a po lhůtě se uzavře jako neodevzdaná", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const warden = await wardenAccount();
  const ticket = await paidTicket({ email: "zadrzena-neodevzdana@example.cz" });
  await call("POST", `/warden/tickets/${ticket.code}/seize`, { body: { reason: "Lov třemi pruty" }, session: warden.session });
  await setClock("2026-06-11T08:00:00Z");
  const next = (await call("GET", `/tickets/${ticket.code}`)).data;
  assert.equal(next.status, "seized");
  assert.equal(next.late, true, "po dni lovu už jde o opožděné odevzdání");
  assert.ok(await lastEmail("zadrzena-neodevzdana@example.cz", "return_reminder"), "připomínka odevzdání");
  await setClock("2026-06-17T22:00:01Z");
  const closed = (await call("GET", `/tickets/${ticket.code}`)).data;
  assert.equal(closed.status, "closed_unreturned");
  assert.equal(closed.seized, true);
  await setClock("2026-06-10T08:00:00Z");
});

// ---------- limity úlovků (B3) ----------
const limitOf = (ticket, id) => ticket.limits.find((l) => l.id === id);

// Hlídání limitů je ve výchozím stavu vypnuté – testy limitů ho zapnou v nastavení pravidel ryb.
const SPECIES_REF = "../../config/species/crs-smas-mp-2026-2027.json";
async function enableLimits() {
  const { session } = await managerAccount();
  const doc = (await call("GET", "/manage/settings", { session })).data.species.find((s) => s.ref === SPECIES_REF).data;
  if (doc.limitsEnabled === true) return;
  const saved = await call("PUT", "/manage/settings/species", { body: { ref: SPECIES_REF, data: { ...doc, limitsEnabled: true } }, session });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
}

test("limity: denní limit jen upozorní, odevzdání projde a správce dostane e-mail", async () => {
  await enableLimits();
  await setClock("2026-06-10T08:00:00Z");
  const { token, code } = await paidTicket({ revirId: "revir-b", memberId: "72000001" });
  const three = [{ species: "kapr", length: 50 }, { species: "lín", length: 35 }, { species: "amur", length: 65 }];
  const res = await call("POST", `/tickets/${code}/return`, { body: { catches: three }, token });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const daily = limitOf(res.data, "vyznamne");
  assert.equal(daily.period, "day");
  assert.equal(daily.count, 3);
  assert.equal(daily.exceeded, true, "překročený denní limit je jen upozornění");
  assert.equal(limitOf(res.data, "vyznamne-tyden").count, 3);
  assert.equal(limitOf(res.data, "vyznamne-tyden").exceeded, false);
  const mail = await lastEmail("spravce-mo@example.cz", "limit_exceeded");
  assert.ok(mail && mail.text.includes(code), "správce dostane upozornění");
});

test("limity: týdenní limit se počítá ze všech místenek člena (i bez účtu), kapr 2 ks týdně do 5 ha", async () => {
  await enableLimits();
  await setClock("2026-06-10T08:00:00Z");
  const memberId = "72000002";
  // Jedna místenka na den: každá v jiný den téhož týdne (odevzdává se v den lovu).
  const ret = async (catches, day) => {
    await setClock(`${day}T08:00:00Z`);
    const t = await paidTicket({ memberId, date: day });
    const res = await call("POST", `/tickets/${t.code}/return`, { body: { catches }, token: t.token });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    return res.data;
  };
  await ret([{ species: "lín", length: 35 }, { species: "lín", length: 36 }], "2026-06-10");
  const second = await ret([{ species: "amur", length: 65 }, { species: "amur", length: 66 }], "2026-06-11");
  assert.equal(limitOf(second, "vyznamne-tyden").count, 4, "součet ze dvou místenek");
  assert.equal(limitOf(second, "vyznamne-tyden").exceeded, false, "4 ks je ještě v limitu");
  const third = await ret([{ species: "kapr", length: 50 }], "2026-06-12");
  const week = limitOf(third, "vyznamne-tyden");
  assert.equal(week.count, 5);
  assert.equal(week.exceeded, true);
  assert.deepEqual([week.from, week.to], ["2026-06-08", "2026-06-14"]);
  assert.equal(limitOf(third, "vyznamne-mesic").exceeded, false, "měsíční limit 10 ks");
  assert.ok(limitOf(third, "kapr-maly-revir"), "revír do 5 ha → limit kapra platí");

  // Nová místenka ukáže stav limitů už při objednávce.
  const next = await order({ memberId, date: "2026-06-13" });
  assert.equal(limitOf(next.ticket, "vyznamne-tyden").count, 5, "upozornění už při nákupu");
});

test("limity: po 2 porušeních automatická blokace nákupu; správce ji vidí a zruší, může blokovat ručně", async () => {
  await enableLimits();
  await setClock("2026-06-10T08:00:00Z");
  const memberId = "72000003";
  const over = [{ species: "lín", length: 35 }, { species: "lín", length: 36 }, { species: "lín", length: 37 }];
  for (const day of ["2026-06-10", "2026-06-11"]) { // jedna místenka na den a podrevír → druhá v další den
    await setClock(`${day}T08:00:00Z`);
    const t = await paidTicket({ memberId, email: "blokovany@example.cz", date: day });
    assert.equal((await call("POST", `/tickets/${t.code}/return`, { body: { catches: over }, token: t.token })).status, 200);
  }
  await setClock("2026-06-10T08:00:00Z");
  const blocked = await call("POST", "/orders", { body: orderBody({ memberId }) });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.data.code, "member_blocked");
  assert.ok(await lastEmail("blokovany@example.cz", "member_blocked"), "držitel se o blokaci dozví");

  const member = await verifiedAccount();
  assert.equal((await call("GET", "/manage/blocks", { session: member.session })).data.code, "forbidden_role");
  const manager = await verifiedAccount();
  await call("POST", "/dev/users/roles", { body: { email: manager.email, roles: ["manager"] } });
  const violations = (await call("GET", "/manage/violations", { session: manager.session })).data.violations.filter((v) => v.memberId === memberId);
  assert.ok(violations.length >= 2 && violations.every((v) => v.blocked));
  const block = (await call("GET", "/manage/blocks", { session: manager.session })).data.blocks.find((b) => b.memberId === memberId);
  assert.equal(block.source, "auto");
  assert.equal(block.until, "2026-07-10", "30 dní včetně dne blokace (11. 6.)");
  const lifted = await call("POST", `/manage/blocks/${block.id}/lift`, { session: manager.session });
  assert.equal(lifted.data.block.active, false);
  assert.equal((await call("POST", "/orders", { body: orderBody({ memberId, date: "2026-06-12" }) })).status, 201, "po zrušení blokace lze nakoupit");

  // Ruční blokace.
  assert.equal((await call("POST", "/manage/blocks", { body: { memberId: "123", reason: "Test" }, session: manager.session })).data.code, "invalid_member_id");
  const manual = await call("POST", "/manage/blocks", { body: { memberId: "72000004", reason: "Neodevzdané místenky" }, session: manager.session });
  assert.equal(manual.status, 201, JSON.stringify(manual.data));
  assert.equal(manual.data.block.until, null, "bez data = do zrušení");
  assert.equal((await call("POST", "/manage/blocks", { body: { memberId: "72000004", reason: "Znovu" }, session: manager.session })).data.code, "already_blocked");
  assert.equal((await call("POST", "/orders", { body: orderBody({ memberId: "72000004" }) })).data.code, "member_blocked");
});

test("limity: porybný je vidí při kontrole, přihlášený člen v účtu", async () => {
  await enableLimits();
  await setClock("2026-06-10T08:00:00Z");
  const account = await verifiedAccount();
  const t = await call("POST", "/orders", { body: orderBody({ memberId: account.memberId, email: account.email }), session: account.session });
  await pay({ code: t.data.ticket.code });
  await call("POST", `/tickets/${t.data.ticket.code}/return`, { body: { catches: [{ species: "lín", length: 35 }] }, session: account.session });
  const mine = (await call("GET", "/me/limits", { session: account.session })).data;
  assert.equal(mine.limits.find((l) => l.id === "vyznamne-tyden").count, 1);
  assert.ok(!mine.limits.some((l) => l.period === "day"), "v účtu jen týden a měsíc");
  assert.equal(mine.blocked, null);
  const warden = await wardenAccount();
  const view = (await call("GET", `/warden/tickets/${t.data.ticket.code}`, { session: warden.session })).data;
  assert.equal(view.limits.find((l) => l.id === "vyznamne-tyden").count, 1);
  assert.equal(view.blocked, null);
});

test("osobní statistika rybáře v účtu", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const account = await verifiedAccount();
  const empty = (await call("GET", "/me/stats", { session: account.session })).data;
  assert.equal(empty.visits, 0);
  assert.equal(empty.biggest, null);
  const buy = async (date, catches) => {
    const t = await call("POST", "/orders", { body: orderBody({ memberId: account.memberId, email: account.email, date }), session: account.session });
    assert.equal(t.status, 201, JSON.stringify(t.data));
    await pay({ code: t.data.ticket.code });
    return t.data.ticket.code;
  };
  const first = await buy("2026-06-10");
  await call("POST", `/tickets/${first}/return`, { body: { catches: [{ species: "kapr", length: 55, weight: 3 }, { species: "lín", length: 35 }] }, session: account.session });
  await buy("2026-06-12");
  await setClock("2026-06-12T08:00:00Z");
  const stats = (await call("GET", "/me/stats", { session: account.session })).data;
  assert.equal(stats.visits, 2);
  assert.equal(stats.returned, 1);
  assert.equal(stats.catches, 2);
  assert.equal(stats.totalWeight, 3);
  assert.equal(stats.successRate, 100);
  assert.equal(stats.biggest.species, "kapr obecný");
  assert.equal(stats.biggest.length, 55);
  assert.equal(stats.biggest.date, "2026-06-10");
  assert.equal(stats.heaviest.weight, 3);
  assert.equal(stats.bestTrip.catches, 2);
  assert.deepEqual(stats.species.map((x) => x.count), [1, 1]);
  assert.deepEqual(stats.years, [{ year: "2026", visits: 2, catches: 2 }]);
  assert.equal(stats.avgLength, 45, "průměrná délka (55 + 35) / 2");
  assert.equal(stats.bestTrip.avgLength, 45);
  assert.equal((await call("GET", "/me/stats")).status, 401);

  // „Jak se posledně dařilo ostatním?“ – bez osobních údajů, poslední den lovu před dneškem.
  const community = (await call("GET", "/me/community", { session: account.session })).data;
  assert.ok(community.lastDay && community.lastDay.date < "2026-06-12", JSON.stringify(community.lastDay));
  assert.ok(community.lastDay.catches >= 0 && community.lastDay.anglers >= 1);
  assert.ok(community.biggest.length >= 55 && community.biggest.species && community.biggest.date);
  assert.ok(community.bestTrip.catches >= 2 && community.bestTrip.avgLength > 0);
  assert.ok(!JSON.stringify(community).includes(account.memberId), "žádné osobní údaje");
  assert.equal((await call("GET", "/me/community")).status, 401);
  assert.equal(community.enabled, true);
  // Rybářský tlak = vystavené místenky vůči obvyklému počtu (obsazenost za 30 dní před dnem × místa toho dne).
  const last = community.lastDay;
  assert.ok(last.issued >= last.anglers && !("capacity" in last), JSON.stringify(last));
  assert.ok(last.pressure === null || (last.expectedAnglers > 0 && Math.abs(last.pressure - last.issued / last.expectedAnglers) < 0.05), JSON.stringify(last));
  // Správa může veřejnou statistiku vypnout (nastavení organizace, výchozí zapnuto).
  const { session: mgr } = await managerAccount();
  const orgDoc = (await call("GET", "/manage/settings", { session: mgr })).data.organization.data;
  assert.equal((await call("PUT", "/manage/settings/organization", { body: { data: { ...orgDoc, statsPolicy: { community: false } } }, session: mgr })).status, 200);
  assert.deepEqual((await call("GET", "/me/community", { session: account.session })).data, { enabled: false });
  assert.equal((await call("PUT", "/manage/settings/organization", { body: { data: { ...orgDoc, statsPolicy: { community: "ne" } } }, session: mgr })).data.code, "invalid_settings");
  await call("POST", "/manage/settings/reset", { body: { scope: "organization" }, session: mgr });
  assert.equal((await call("GET", "/me/community", { session: account.session })).data.enabled, true);
});

// ---------- provoz: důležité zprávy, sezony, uzavření (B4) ----------
async function managerAccount() {
  const manager = await verifiedAccount();
  await call("POST", "/dev/users/roles", { body: { email: manager.email, roles: ["manager"] } });
  return manager;
}

test("důležité zprávy: správa jen pro správce, veřejně nejvýš 3 aktivní pro revír, připnuté první", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const member = await verifiedAccount();
  assert.equal((await call("GET", "/manage/announcements", { session: member.session })).data.code, "forbidden_role");
  const { session } = await managerAccount();
  for (const a of (await call("GET", "/manage/announcements", { session })).data.announcements) await call("DELETE", `/manage/announcements/${a.id}`, { session });
  const add = (body) => call("POST", "/manage/announcements", { body, session });
  assert.equal((await add({ title: "" })).data.code, "invalid_title");
  assert.equal((await add({ title: "X", validFrom: "2026-06-12", validTo: "2026-06-11" })).data.code, "invalid_date");
  assert.equal((await add({ title: "X", revirId: "neexistuje" })).data.code, "unknown_revir");
  const created = await add({ title: "Sezona začala", text: "Vítejte u vody", revirId: "revir-a" });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  await add({ title: "Ryby nasazeny", revirId: "revir-a" });
  await add({ title: "Údržba systému", revirId: null }); // celá MO
  await add({ title: "Připnuto", revirId: "revir-a", pinned: true });
  await add({ title: "Jen revír B", revirId: "revir-b" });
  await add({ title: "Prošlá", revirId: "revir-a", validTo: "2026-06-09" });
  await add({ title: "Budoucí", revirId: "revir-a", validFrom: "2026-06-20" });

  const pubA = (await call("GET", "/announcements?revirId=revir-a")).data.announcements;
  assert.equal(pubA.length, 3, "nejvýš 3 zprávy");
  assert.equal(pubA[0].title, "Připnuto");
  assert.deepEqual(pubA.slice(1).map((a) => a.title), ["Údržba systému", "Ryby nasazeny"], "pak nejnovější");
  const pubB = (await call("GET", "/announcements?revirId=revir-b")).data.announcements.map((a) => a.title);
  assert.deepEqual(pubB, ["Jen revír B", "Údržba systému"], "zprávy pro celou MO platí i pro revír B");

  const edited = await call("PUT", `/manage/announcements/${created.data.announcement.id}`, { body: { title: "Sezona začala!", revirId: "revir-a", pinned: true }, session });
  assert.equal(edited.data.announcement.pinned, true);
  const all = (await call("GET", "/manage/announcements", { session })).data.announcements;
  assert.equal(all.find((a) => a.title === "Prošlá").active, false);
  for (const a of all) assert.equal((await call("DELETE", `/manage/announcements/${a.id}`, { session })).status, 200);
  assert.deepEqual((await call("GET", "/announcements?revirId=revir-a")).data.announcements, []);
});

test("sezona: prodává se jen v otevřené sezoně; revír bez sezony je zavřený; dny mimo sezonu jsou v dostupnosti uzavřené", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const manager = await managerAccount();
  const { session } = manager;
  const fisher = await verifiedAccount();
  assert.equal((await call("DELETE", `/manage/seasons/${LAUNCH.season.id}`, { session })).status, 200);
  // Uzavřená sezona: rybář se nepřihlásí ani nezaregistruje, správa ano.
  const denied = await call("POST", "/auth/login", { body: { email: fisher.email, password: fisher.password } });
  assert.deepEqual([denied.status, denied.data.code], [409, "season_closed"]);
  assert.equal((await call("POST", "/auth/register", { body: accountBody() })).data.code, "season_closed");
  assert.equal((await call("POST", "/auth/login", { body: { email: manager.email, password: manager.password } })).status, 200, "správce se přihlásí");
  const none = (await call("GET", "/reviry/revir-b/availability")).data.days[0];
  assert.equal(none.closed, true, "bez sezony je zavřeno");
  assert.equal(none.closedReason, "Mimo sezonu", "služba už běží – jen mimo sezonu");
  assert.equal((await call("POST", "/manage/seasons", { body: { name: "Sezona 2026", revirId: "revir-a" }, session })).data.code, "invalid_date");
  // Název je nepovinný; uzavření od data = poslední den lovu je den předtím; uzavřít lze nejdřív ode dneška.
  const unnamed = (await call("POST", "/manage/seasons", { body: { revirId: "revir-b", opensOn: "2026-06-01" }, session })).data.season;
  assert.equal(unnamed.name, "Sezona 2026");
  assert.equal((await call("POST", `/manage/seasons/${unnamed.id}/close`, { body: { from: "2026-06-09" }, session })).data.code, "invalid_date");
  const closing = (await call("POST", `/manage/seasons/${unnamed.id}/close`, { body: { from: "2026-06-12" }, session })).data.season;
  assert.equal(closing.closesOn, "2026-06-11");
  assert.equal((await call("POST", "/orders", { body: orderBody({ revirId: "revir-b", date: "2026-06-12" }) })).data.code, "out_of_season");
  const now = (await call("POST", `/manage/seasons/${unnamed.id}/close`, { body: { from: "2026-06-10" }, session })).data.season;
  assert.equal(now.state, "closed", "uzavřeno ihned");
  await call("DELETE", `/manage/seasons/${unnamed.id}`, { session });
  const season = await call("POST", "/manage/seasons", { body: { name: "Sezona 2026", revirId: "revir-a", opensOn: "2026-06-12", closesOn: "2026-12-31" }, session });
  assert.equal(season.status, 201, JSON.stringify(season.data));
  assert.equal(season.data.season.state, "upcoming");
  // Sezona začne za 2 dny, prodej dopředu 3 dny: rybář se registruje a přihlásí už teď (kupuje dopředu).
  assert.equal((await call("POST", "/auth/login", { body: { email: fisher.email, password: fisher.password } })).status, 200, "přihlášení v okně prodeje dopředu");
  assert.equal((await call("GET", "/config")).data.service.seasonOpen, true);
  // Sezona až za 4 dny (mimo okno prodeje dopředu): zavřeno.
  const seasonBody = { name: "Sezona 2026", revirId: "revir-a", closesOn: "2026-12-31" };
  await call("PUT", `/manage/seasons/${season.data.season.id}`, { body: { ...seasonBody, opensOn: "2026-06-14" }, session });
  assert.equal((await call("POST", "/auth/login", { body: { email: fisher.email, password: fisher.password } })).data.code, "season_closed");
  assert.equal((await call("GET", "/config")).data.service.seasonOpen, false);
  await call("PUT", `/manage/seasons/${season.data.season.id}`, { body: { ...seasonBody, opensOn: "2026-06-12" }, session });
  const days = (await call("GET", "/reviry/revir-a/availability")).data.days;
  assert.equal(days[0].closed, true);
  assert.equal(days[0].available, 0);
  assert.match(days[0].closedReason, /Mimo sezonu – otevírá se 12\. 6\. 2026/);
  assert.equal(days[2].closed, false, "12. 6. je otevřeno");
  const out = await call("POST", "/orders", { body: orderBody({ date: "2026-06-10" }) });
  assert.equal(out.status, 409);
  assert.equal(out.data.code, "out_of_season");
  assert.equal((await call("POST", "/orders", { body: orderBody({ date: "2026-06-12" }) })).status, 201);
  assert.equal((await call("POST", "/orders", { body: orderBody({ revirId: "revir-b", date: "2026-06-11" }) })).data.code, "out_of_season", "revír B sezonu nemá → zavřený");
  // Předčasné uzavření sezony = změna data uzavření.
  const closed = await call("PUT", `/manage/seasons/${season.data.season.id}`, { body: { name: "Sezona 2026", revirId: "revir-a", opensOn: "2026-06-01", closesOn: "2026-06-10" }, session });
  assert.equal(closed.data.season.state, "open", "dnes je poslední den");
  assert.equal((await call("POST", "/orders", { body: orderBody({ date: "2026-06-11" }) })).data.code, "out_of_season");
  assert.equal((await call("DELETE", `/manage/seasons/${season.data.season.id}`, { session })).status, 200);
  assert.equal((await call("GET", "/reviry/revir-a/availability")).data.days[0].closed, true);
  // Úklid: celoroční sezona celé MO pro další testy.
  const restored = await call("POST", "/manage/seasons", { body: { name: "Sezona 2026", opensOn: "2026-01-01" }, session });
  assert.equal(restored.status, 201);
  LAUNCH.season = restored.data.season;
  assert.equal((await call("GET", "/reviry/revir-a/availability")).data.days[0].closed, false);
});

test("mimořádné uzavření: zablokuje nákup na dny, držitelé dotčených místenek dostanou e-mail", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const { session } = await managerAccount();
  const holder = await paidTicket({ date: "2026-06-11", email: "uzavreni@example.cz" });
  const other = await paidTicket({ date: "2026-06-13", email: "mimo-uzavreni@example.cz" });
  assert.equal((await call("POST", "/manage/closures", { body: { revirId: "revir-a", dateFrom: "2026-06-11", reason: "x" }, session })).data.code, "invalid_reason");
  const closure = await call("POST", "/manage/closures", { body: { revirId: "revir-a", dateFrom: "2026-06-11", dateTo: "2026-06-12", reason: "Výlov nádrže" }, session });
  assert.equal(closure.status, 201, JSON.stringify(closure.data));
  assert.ok(closure.data.affectedTickets.some((t) => t.code === holder.code), "dotčená místenka");
  assert.ok(!closure.data.affectedTickets.some((t) => t.code === other.code));
  assert.ok(await lastEmail("uzavreni@example.cz", "closure_notice"));
  assert.equal(await lastEmail("mimo-uzavreni@example.cz", "closure_notice"), null);
  const day = (await call("GET", "/reviry/revir-a/availability")).data.days.find((d) => d.date === "2026-06-11");
  assert.equal(day.closed, true);
  assert.equal(day.closedReason, "Výlov nádrže");
  const blocked = await call("POST", "/orders", { body: orderBody({ date: "2026-06-12" }) });
  assert.equal(blocked.data.code, "revir_closed");
  assert.ok((await call("GET", "/manage/closures", { session })).data.closures.some((c) => c.id === closure.data.closure.id));
  assert.equal((await call("DELETE", `/manage/closures/${closure.data.closure.id}`, { session })).status, 200);
  assert.equal((await call("POST", "/orders", { body: orderBody({ date: "2026-06-12" }) })).status, 201, "po zrušení uzavření lze koupit");
});

test("správa místenek: seznam s filtry, detail, export CSV jen pro správce", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const member = await verifiedAccount();
  assert.equal((await call("GET", "/manage/tickets", { session: member.session })).data.code, "forbidden_role");
  const { session } = await managerAccount();
  const t = await paidTicket({ memberId: "73000001", lastName: "Hledaný", email: "hledany@example.cz" });
  const byQ = await call("GET", "/manage/tickets?q=hledaný", { session });
  assert.equal(byQ.status, 200, JSON.stringify(byQ.data));
  assert.ok(byQ.data.tickets.some((x) => x.code === t.code));
  assert.ok((await call("GET", `/manage/tickets?q=${t.code.toLowerCase()}`, { session })).data.tickets.length === 1, "hledání podle kódu");
  assert.ok((await call("GET", "/manage/tickets?q=73000001", { session })).data.tickets.every((x) => x.memberId === "73000001"));
  const active = (await call("GET", "/manage/tickets?status=active&from=2026-06-10&to=2026-06-10&limit=500", { session })).data;
  assert.ok(active.total > 0 && active.tickets.every((x) => x.status === "active" && x.date === "2026-06-10"));
  assert.equal((await call("GET", "/manage/tickets?status=nesmysl", { session })).data.code, "invalid_status");

  const detail = (await call("GET", `/manage/tickets/${t.code}`, { session })).data;
  assert.equal(detail.ticket.lastName, "Hledaný");
  assert.equal(detail.payments[0].result, "matched");
  assert.ok(detail.emails.some((e) => e.kind === "ticket_issued"));
  assert.equal(detail.cancellable, true);

  const csv = await fetch(url("/manage/tickets.csv?q=hledaný"), { headers: { Cookie: session.cookie } });
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get("content-type"), /text\/csv/);
  const bytes = Buffer.from(await csv.arrayBuffer());
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], "BOM pro Excel");
  const text = bytes.toString("utf8");
  assert.ok(text.includes("Kód;Revír;Podrevír;Datum lovu"), "hlavička se středníky");
  assert.ok(text.includes(`${t.code};`));
  assert.equal((await fetch(url("/manage/tickets.csv"))).status, 401, "bez přihlášení nic");
});

test("zrušení místenky správcem: uvolní místo, držitel dostane e-mail; odevzdanou zrušit nelze", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const { session } = await managerAccount();
  const t = await paidTicket({ date: "2026-06-11", email: "zrusena@example.cz" });
  assert.equal((await call("POST", `/manage/tickets/${t.code}/cancel`, { body: { reason: "" }, session })).data.code, "invalid_reason");
  const cancelled = await call("POST", `/manage/tickets/${t.code}/cancel`, { body: { reason: "Duplicitní nákup, peníze vráceny" }, session });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.data));
  assert.equal(cancelled.data.ticket.status, "cancelled");
  assert.equal(cancelled.data.cancellation.reason, "Duplicitní nákup, peníze vráceny");
  assert.equal(cancelled.data.cancellable, false);
  assert.equal((await call("GET", `/tickets/${t.code}`)).data.status, "cancelled", "veřejná kontrola: neplatí");
  assert.ok(await lastEmail("zrusena@example.cz", "ticket_cancelled"));
  const returned = await paidTicket();
  await call("POST", `/tickets/${returned.code}/return`, { body: { noCatch: true }, token: returned.token });
  assert.equal((await call("POST", `/manage/tickets/${returned.code}/cancel`, { body: { reason: "Pokus o zrušení" }, session })).data.code, "not_cancellable");
});

test("fronta plateb: nespárované platby k vyřešení, přiřazení platby vystaví místenku", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const { session } = await managerAccount();
  const { token, ticket } = await order({ email: "spatna-castka@example.cz" });
  assert.equal((await pay({ variableSymbol: ticket.payment.variableSymbol, amountHalere: 19000 })).data.result, "amount_mismatch");
  assert.equal((await pay({ variableSymbol: "999", amountHalere: 5000 })).data.result, "unmatched");
  const open = (await call("GET", "/manage/payments", { session })).data.payments;
  const mismatch = open.find((p) => p.ticket?.code === ticket.code);
  const unmatched = open.find((p) => p.variableSymbol === "999");
  assert.ok(mismatch && mismatch.needsAction && unmatched);
  assert.equal((await call("POST", `/manage/payments/${mismatch.id}/resolve`, { body: { action: "smazat" }, session })).data.code, "invalid_action");
  const assigned = await call("POST", `/manage/payments/${mismatch.id}/resolve`, { body: { action: "assign", note: "Doplatek 10 Kč dorovná na místě" }, session });
  assert.equal(assigned.status, 200, JSON.stringify(assigned.data));
  assert.equal(assigned.data.payment.resolution.action, "assigned");
  assert.equal((await call("GET", `/orders/${ticket.code}`, { token })).data.status, "active", "místenka vystavena");
  assert.ok(await lastEmail("spatna-castka@example.cz", "ticket_issued"));
  assert.equal((await call("POST", `/manage/payments/${unmatched.id}/resolve`, { body: { action: "assign" }, session })).data.code, "ticket_required");
  assert.equal((await call("POST", `/manage/payments/${unmatched.id}/resolve`, { body: { action: "refunded", note: "Vráceno 11. 6." }, session })).status, 200);
  assert.equal((await call("POST", `/manage/payments/${unmatched.id}/resolve`, { body: { action: "ignored" }, session })).data.code, "already_resolved");
  const after = (await call("GET", "/manage/payments", { session })).data.payments.map((p) => p.id);
  assert.ok(!after.includes(mismatch.id) && !after.includes(unmatched.id), "vyřešené z fronty zmizí");
  assert.ok((await call("GET", "/manage/payments?state=all", { session })).data.payments.some((p) => p.id === unmatched.id));
});

test("poukazy: správce je vygeneruje a může zneplatnit nepoužitý", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const member = await verifiedAccount();
  assert.equal((await call("POST", "/manage/vouchers", { body: { count: 1 }, session: member.session })).data.code, "forbidden_role");
  const { session } = await managerAccount();
  assert.equal((await call("POST", "/manage/vouchers", { body: { count: 51 }, session })).data.code, "invalid_count");
  const created = await call("POST", "/manage/vouchers", { body: { count: 3, revirId: "revir-a", note: "Dětské rybářské závody" }, session });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const codes = created.data.vouchers.map((v) => v.code);
  assert.equal(codes.length, 3);
  assert.ok(codes.every((c) => /^[A-Z0-9]{16}$/.test(c)));
  const listed = (await call("GET", "/manage/vouchers", { session })).data.vouchers;
  assert.equal(listed.find((v) => v.code === codes[0]).note, "Dětské rybářské závody");
  assert.equal((await call("POST", `/manage/vouchers/${codes[0]}/void`, { session })).data.voucher.state, "voided");
  assert.equal((await call("GET", `/vouchers/${codes[0]}`)).data.valid, false);
  assert.equal((await call("POST", "/orders", { body: orderBody({ voucherCode: codes[0] }) })).data.code, "invalid_voucher");
  await order({ voucherCode: codes[1] });
  assert.equal((await call("POST", `/manage/vouchers/${codes[1]}/void`, { session })).data.code, "not_voidable", "použitý poukaz nejde zneplatnit");
});

// ---------- nastavení v portálu (B5) ----------
test("nastavení revíru: změna ceny a kapacity platí hned, neplatná hodnota se neuloží, historie a obnovení", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const member = await verifiedAccount();
  assert.equal((await call("GET", "/manage/settings", { session: member.session })).data.code, "forbidden_role");
  const { session } = await managerAccount();
  const view = (await call("GET", "/manage/settings", { session })).data;
  assert.equal(view.canEditPayment, false);
  const revirB = view.reviry.find((r) => r.id === "revir-b");
  assert.equal(revirB.source, "file");
  assert.ok(!("fishRules" in revirB.data), "odvozená pravidla se neukládají");

  const bad = await call("PUT", "/manage/settings/reviry/revir-b", { body: { data: { ...revirB.data, dailyCapacity: 0 } }, session });
  assert.equal(bad.status, 400);
  assert.equal(bad.data.code, "invalid_settings");
  assert.match(bad.data.error, /kapacita/);

  const saved = await call("PUT", "/manage/settings/reviry/revir-b", { body: { data: { ...revirB.data, priceCzk: 250, dailyCapacity: 5 }, note: "Nový ceník" }, session });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const cfg = (await call("GET", "/config")).data.reviry.find((r) => r.id === "revir-b");
  assert.equal(cfg.priceCzk, 250, "veřejná konfigurace hned s novou cenou");
  assert.equal((await call("GET", "/reviry/revir-b/availability")).data.days[0].capacity, 5);
  assert.equal((await order({ revirId: "revir-b", date: "2026-06-13" })).ticket.amountDueHalere, 25000, "nová objednávka za novou cenu");

  const history = (await call("GET", "/manage/settings/history?scope=revir:revir-b", { session })).data;
  assert.equal(history.versions[0].note, "Nový ceník");
  assert.equal(history.hasFile, true);
  const reset = await call("POST", "/manage/settings/reset", { body: { scope: "revir:revir-b" }, session });
  assert.equal(reset.status, 200, JSON.stringify(reset.data));
  assert.equal((await call("GET", "/config")).data.reviry.find((r) => r.id === "revir-b").priceCzk, revirB.data.priceCzk, "výchozí hodnoty ze souboru");
  const restored = await call("POST", `/manage/settings/versions/${history.versions[0].version}/restore`, { session });
  assert.equal(restored.data.settings.reviry.find((r) => r.id === "revir-b").data.priceCzk, 250, "obnovení starší verze");
  await call("POST", "/manage/settings/reset", { body: { scope: "revir:revir-b" }, session });
});

test("nastavení organizace a pravidel ryb; verze pravidel se uloží k odevzdané místence", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const { session } = await managerAccount();
  const view = (await call("GET", "/manage/settings", { session })).data;
  const org = view.organization.data;
  assert.equal((await call("PUT", "/manage/settings/organization", { body: { data: { ...org, organization: { ...org.organization, contact: { ...org.organization.contact, email: "spatny" } } } }, session })).data.code, "invalid_settings");
  const changed = await call("PUT", "/manage/settings/organization", { body: { data: { ...org, publicCheck: { showFullName: false, memberIdVisibleChars: 2 } } }, session });
  assert.equal(changed.status, 200, JSON.stringify(changed.data));
  // Lhůta pro opožděné odevzdání je jedna pro celou MO (Limity a blokace) a platí pro všechny revíry.
  assert.equal(org.returnPolicy.lateReturnDays, 7, "výchozí lhůta");
  assert.equal((await call("PUT", "/manage/settings/organization", { body: { data: { ...changed.data.settings.organization.data, returnPolicy: { lateReturnDays: 61 } } }, session })).data.code, "invalid_settings");
  const longer = await call("PUT", "/manage/settings/organization", { body: { data: { ...changed.data.settings.organization.data, returnPolicy: { lateReturnDays: 10 } } }, session });
  assert.equal(longer.status, 200, JSON.stringify(longer.data));
  assert.deepEqual((await call("GET", "/config")).data.reviry.map((r) => r.lateReturnDays), [10, 10]);
  const restored = await call("PUT", "/manage/settings/organization", { body: { data: { ...longer.data.settings.organization.data, returnPolicy: { lateReturnDays: 7 } } }, session });
  assert.equal(restored.status, 200);
  // Prodej dopředu – také jeden údaj pro celou MO (Ceny a místa).
  assert.equal(org.salesPolicy.bookingDaysAhead, 3, "výchozí prodej dopředu");
  const ahead = await call("PUT", "/manage/settings/organization", { body: { data: { ...restored.data.settings.organization.data, salesPolicy: { bookingDaysAhead: 5 } } }, session });
  assert.equal(ahead.status, 200, JSON.stringify(ahead.data));
  assert.deepEqual((await call("GET", "/config")).data.reviry.map((r) => r.bookingDaysAhead), [5, 5]);
  assert.equal((await call("GET", "/reviry/revir-b/availability")).data.days.length, 6);
  assert.equal((await call("PUT", "/manage/settings/organization", { body: { data: { ...ahead.data.settings.organization.data, salesPolicy: { bookingDaysAhead: 3 } } }, session })).status, 200);
  const t = await paidTicket({ lastName: "Veřejný" });
  const pub = (await call("GET", `/tickets/${t.code}`)).data;
  assert.equal(pub.holder.name, "Jan V.", "zkrácené jméno ve veřejné kontrole");
  assert.ok(pub.holder.memberId.endsWith(t.memberId.slice(-2)) && !pub.holder.memberId.endsWith(t.memberId.slice(-3)));
  await call("POST", "/manage/settings/reset", { body: { scope: "organization" }, session });

  const ref = "../../config/species/crs-smas-mp-2026-2027.json";
  const species = view.species.find((s) => s.ref === ref);
  assert.ok(species, JSON.stringify(view.species.map((s) => s.ref)));
  const doc = structuredClone(species.data);
  doc.species.find((s) => s.id === "lin-obecny").minLength = 30;
  const savedRules = await call("PUT", "/manage/settings/species", { body: { ref, data: doc, note: "Zpřísnění lína" }, session });
  assert.equal(savedRules.status, 200, JSON.stringify(savedRules.data));
  const ticket = await paidTicket();
  const linReturn = await call("POST", `/tickets/${ticket.code}/return`, { body: { catches: [{ species: "lín", length: 27 }, { species: "lín", length: 31 }] }, token: ticket.token });
  assert.equal(linReturn.status, 200, JSON.stringify(linReturn.data));
  assert.match(linReturn.data.catches[0].warning, /\(30 cm\)/, "nová míra platí hned");
  assert.equal(linReturn.data.catches[1].warning, null);
  const detail = (await call("GET", `/manage/tickets/${ticket.code}`, { session })).data;
  assert.match(detail.ticket.rulesVersion, /^crs-smas-mp-2026-2027@v\d+$/, "verze pravidel u místenky");

  await call("POST", "/manage/settings/reset", { body: { scope: `species:${ref}` }, session });
  const defaults = (await call("GET", "/config")).data.reviry[0].fishRules;
  assert.equal(defaults.limitsEnabled, false, "limity jsou ve výchozím stavu vypnuté");
  assert.equal(defaults.sizeRulesEnabled, true, "lovné míry ve výchozím stavu zapnuté");
  // Vypnuté hlídání: lovné míry se nekontrolují, limity se nepočítají (odevzdání, kontrola, účet).
  const off = { ...structuredClone(species.data), limitsEnabled: false, sizeRulesEnabled: false };
  assert.equal((await call("PUT", "/manage/settings/species", { body: { ref, data: off }, session })).status, 200);
  const cfgOff = (await call("GET", "/config")).data.reviry[0].fishRules;
  assert.equal(cfgOff.limitsEnabled, false);
  assert.equal(cfgOff.sizeRulesEnabled, false);
  const free = await paidTicket();
  const many = Array.from({ length: 6 }, () => ({ species: "lín", length: 20 }));
  const freeReturn = await call("POST", `/tickets/${free.code}/return`, { body: { catches: many }, token: free.token });
  assert.equal(freeReturn.status, 200, JSON.stringify(freeReturn.data));
  assert.deepEqual(freeReturn.data.limits, [], "vypnuté limity se nepočítají");
  assert.ok(freeReturn.data.catches.every((c) => c.warning === null), "vypnuté míry nevarují");
  assert.equal((await call("PUT", "/manage/settings/species", { body: { ref, data: { ...off, limitsEnabled: "ne" } }, session })).data.code, "invalid_settings");
  const onAgain = await call("PUT", "/manage/settings/species", { body: { ref, data: { ...off, limitsEnabled: true, sizeRulesEnabled: true } }, session });
  assert.equal(onAgain.status, 200);
  const strict = await paidTicket();
  const strictReturn = await call("POST", `/tickets/${strict.code}/return`, { body: { catches: [{ species: "lín", length: 20 }] }, token: strict.token });
  assert.match(strictReturn.data.catches[0].warning, /lovnou mírou/, "po zapnutí se míra kontroluje (upozorněním)");
  doc.dailyLimits[0].maxCount = 0;
  assert.equal((await call("PUT", "/manage/settings/species", { body: { ref, data: doc }, session })).data.code, "invalid_settings");
  await call("POST", "/manage/settings/reset", { body: { scope: `species:${ref}` }, session });
  assert.equal((await call("GET", "/config")).data.reviry[0].fishRules.species.find((s) => s.id === "lin-obecny").minLength, 25);
});

test("hlídání nereálných měr a vah: obecná hranice odmítne, odlehlé pozorování označí místenku jako podezřelou", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const { session } = await managerAccount();
  const base = (await call("GET", "/manage/settings", { session })).data.species.find((s) => s.ref === SPECIES_REF).data;
  const rules = (await call("GET", "/config")).data.reviry[0].fishRules;
  assert.deepEqual(rules.plausibility, { enabled: true, maxLength: 1000, maxWeight: 1000, weightTolerance: 2.5 }, "výchozí pravidla hlídají");
  assert.equal(rules.species.find((s) => s.id === "kapr-obecny").maxLength, 120);
  const save = (plausibility) => call("PUT", "/manage/settings/species", { body: { ref: SPECIES_REF, data: { ...base, plausibility } }, session });
  assert.equal((await save({ enabled: true, maxLength: 2000, maxWeight: 150, weightTolerance: 2.5 })).data.code, "invalid_settings");
  assert.equal((await save({ enabled: true, maxLength: 300, maxWeight: 150, weightTolerance: 1 })).data.code, "invalid_settings");
  assert.equal((await save({ enabled: "ano", maxLength: 300, maxWeight: 150, weightTolerance: 2.5 })).data.code, "invalid_settings");
  const saved = await save({ enabled: true, maxLength: 300, maxWeight: 150, weightTolerance: 2.5 });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));

  // Obecná hranice: odevzdání se odmítne (i u neznámého druhu).
  const t = await paidTicket();
  const ret = (body) => call("POST", `/tickets/${t.code}/return`, { body, token: t.token });
  const tooLong = await ret({ catches: [{ species: "neznámá ryba", length: 350 }] });
  assert.equal(tooLong.data.code, "invalid_catches");
  assert.match(tooLong.data.error, /nejvýše 300 cm/);
  const tooHeavy = await ret({ catches: [{ species: "kapr", length: 80, weight: 200 }] });
  assert.equal(tooHeavy.data.code, "invalid_catches");
  assert.match(tooHeavy.data.error, /nejvýše 150 kg/);

  // Odlehlé pozorování: odevzdání projde, úlovek má suspect, místenka je podezřelá.
  const ok = await ret({ catches: [
    { species: "kapr", length: 130 },                                 // nad obvyklým maximem druhu (120 cm)
    { species: "kapr", length: 50, weight: 10 },                      // odhad 2,5 kg → 4× víc
    { species: "kapr", length: 50, weight: 0.8 },                     // 0,32× odhadu
    { species: "kapr", length: 50, weight: 10, weightEstimated: true }, // odhad se nekontroluje
    { species: "plotice", length: 20, weight: 0.3 },                  // 3× odhadu, ale rozdíl jen 0,2 kg
    { species: "neznámá ryba", length: 250, weight: 90 },             // neznámý druh – jen obecná hranice
    { species: "kapr", length: 55, weight: 3 }] });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  const s = ok.data.catches.map((c) => c.suspect);
  assert.match(s[0], /kapr obecný 130 cm – víc než obvyklá maximální délka druhu \(120 cm\)/);
  assert.match(s[1], /hmotnost 10 kg neodpovídá délce \(obvykle kolem 2,5 kg\)/);
  assert.match(s[2], /hmotnost 0,8 kg neodpovídá/);
  assert.deepEqual(s.slice(3), [null, null, null, null]);
  assert.equal(ok.data.suspicious, true);

  const clean = await paidTicket();
  const cleanReturn = await call("POST", `/tickets/${clean.code}/return`, { body: { catches: [{ species: "kapr", length: 55, weight: 3 }] }, token: clean.token });
  assert.equal(cleanReturn.data.suspicious, false);

  // Správce: filtr podezřelých, příznak v seznamu, detail, CSV; porybný vidí důvod u úlovku.
  const list = (await call("GET", "/manage/tickets?status=suspicious&limit=500", { session })).data;
  assert.ok(list.tickets.some((x) => x.code === t.code && x.suspicious === true));
  assert.ok(list.tickets.every((x) => x.suspicious === true), "filtr vrací jen podezřelé");
  const detail = (await call("GET", `/manage/tickets/${t.code}`, { session })).data;
  assert.equal(detail.ticket.suspicious, true);
  assert.equal(detail.ticket.catches.filter((c) => c.suspect).length, 3);
  const csvRes = await fetch(url(`/manage/tickets.csv?q=${t.code}`), { headers: { Cookie: session.cookie } });
  const csv = await csvRes.text();
  assert.match(csv.split("\r\n")[0], /Zadržena;Podezřelá;Cena/);
  assert.match(csv.split("\r\n")[1], /;ano;/);
  const warden = await wardenAccount();
  assert.equal((await call("GET", `/warden/tickets/${t.code}`, { session: warden.session })).data.catches.filter((c) => c.suspect).length, 3);

  // Zrušení příznaku po prověření: jen správce, poznámka do 300 znaků, důvody u úlovků zůstanou.
  const clearPath = `/manage/tickets/${t.code}/clear-suspicion`;
  assert.equal((await call("POST", clearPath, { body: {}, session: warden.session })).status, 403);
  assert.equal((await call("POST", clearPath, { body: { note: "x".repeat(301) }, session })).data.code, "invalid_note");
  assert.equal((await call("POST", `/manage/tickets/${clean.code}/clear-suspicion`, { body: {}, session })).data.code, "not_suspicious");
  const cleared = await call("POST", clearPath, { body: { note: "Ověřeno s rybářem – překlep" }, session });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.data));
  assert.equal(cleared.data.ticket.suspicious, false);
  assert.equal(cleared.data.ticket.catches.filter((c) => c.suspect).length, 3, "důvody zůstávají v historii");
  assert.equal(cleared.data.suspicionReview.note, "Ověřeno s rybářem – překlep");
  assert.ok(cleared.data.suspicionReview.at && cleared.data.suspicionReview.by);
  assert.equal((await call("POST", clearPath, { body: {}, session })).data.code, "not_suspicious", "podruhé už není co rušit");
  assert.ok(!(await call("GET", "/manage/tickets?status=suspicious&limit=500", { session })).data.tickets.some((x) => x.code === t.code), "zmizí z filtru");
  assert.equal((await call("GET", `/manage/tickets/${clean.code}`, { session })).data.suspicionReview, null);

  // Oprava úlovků správcem: povinný důvod, jen odevzdaná místenka, nové vyhodnocení, historie, e-mail rybáři.
  const fix = await paidTicket();
  const fixPath = `/manage/tickets/${fix.code}/catches`;
  const fixBody = { catches: [{ species: "kapr", length: 55, weight: 3 }], reason: "Ověřeno telefonicky" };
  assert.equal((await call("PUT", fixPath, { body: fixBody, session })).data.code, "not_returned", "neodevzdanou opravit nelze");
  await call("POST", `/tickets/${fix.code}/return`, { body: { catches: [{ species: "kapr", length: 130 }, { species: "lín", length: 30 }] }, token: fix.token });
  assert.equal((await call("GET", `/manage/tickets/${fix.code}`, { session })).data.ticket.suspicious, true);
  assert.equal((await call("PUT", fixPath, { body: fixBody, session: warden.session })).status, 403);
  assert.equal((await call("PUT", fixPath, { body: { ...fixBody, reason: "" }, session })).data.code, "invalid_reason");
  assert.equal((await call("PUT", fixPath, { body: { ...fixBody, catches: [{ species: "kapr", length: 350 }] }, session })).data.code, "invalid_catches", "stejná kontrola jako při odevzdání");
  assert.equal((await call("PUT", fixPath, { body: { catches: [{ species: "kapr obecný", length: 130 }, { species: "lín obecný", length: 30 }], reason: "nic" }, session })).data.code, "no_change");
  const fixed = await call("PUT", fixPath, { body: { catches: [{ species: "kapr", length: 13 }, { species: "lín", length: 30, weight: 0.5 }], reason: "Ověřeno telefonicky – 13 cm, ne 130" }, session });
  assert.equal(fixed.status, 200, JSON.stringify(fixed.data));
  assert.deepEqual(fixed.data.ticket.catches.map((c) => [c.species, c.length, c.weight]), [["kapr obecný", 13, null], ["lín obecný", 30, 0.5]]);
  assert.match(fixed.data.ticket.catches[0].warning, /lovnou mírou/, "úlovky se znovu vyhodnotí");
  assert.equal(fixed.data.ticket.suspicious, false, "po opravě už není podezřelá");
  assert.match(fixed.data.suspicionReview.note, /^Úlovky opraveny: /);
  assert.equal(fixed.data.corrections.length, 1);
  assert.equal(fixed.data.corrections[0].reason, "Ověřeno telefonicky – 13 cm, ne 130");
  assert.deepEqual(fixed.data.corrections[0].before.catches.map((c) => c.length), [130, 30]);
  assert.deepEqual(fixed.data.corrections[0].after.catches.map((c) => c.length), [13, 30]);
  assert.ok(fixed.data.corrections[0].by);
  const mail = fixed.data.emails.find((e) => e.subject.includes("správce opravil úlovky"));
  assert.ok(mail, "rybář dostane e-mail");
  const toNone = await call("PUT", fixPath, { body: { noCatch: true, reason: "Ryby pustil zpět" }, session });
  assert.equal(toNone.status, 200, JSON.stringify(toNone.data));
  assert.equal(toNone.data.ticket.noCatch, true);
  assert.equal(toNone.data.ticket.catches.length, 0);
  assert.equal(toNone.data.corrections.length, 2);

  // Vypnuto: jen technická hranice 1000 cm / 1000 kg, odlehlá pozorování se nehlásí.
  assert.equal((await save({ enabled: false, maxLength: 300, maxWeight: 150, weightTolerance: 2.5 })).status, 200);
  const off = await paidTicket();
  const offRet = (body) => call("POST", `/tickets/${off.code}/return`, { body, token: off.token });
  assert.equal((await offRet({ catches: [{ species: "kapr", length: 1200 }] })).data.code, "invalid_catches");
  const offOk = await offRet({ catches: [{ species: "kapr", length: 350, weight: 200 }] });
  assert.equal(offOk.status, 200, JSON.stringify(offOk.data));
  assert.equal(offOk.data.catches[0].suspect, null);
  assert.equal(offOk.data.suspicious, false);
  await call("POST", "/manage/settings/reset", { body: { scope: `species:${SPECIES_REF}` }, session });
});

// ---------- mapy revírů ----------
const square = (lon, lat, d = 0.001) => [[[lon, lat], [lon + d, lat], [lon + d, lat + d], [lon, lat + d], [lon, lat]]];
test("mapy revírů: mapa ze souboru, uložení, kontrola, veřejné API a odkaz na mapu v e-mailu", async () => {
  await setClock("2026-06-10T08:00:00Z");
  // Revír B je ve vlastním souboru (reviry/revir-b.json), mapa revíru A v maps/revir-a.json.
  const cfg = (await call("GET", "/config")).data;
  assert.deepEqual(cfg.reviry.map((r) => r.id), ["revir-a", "revir-b"]);
  assert.equal(cfg.reviry[1].name, "Malý revír B", "revír ze samostatného souboru");
  assert.deepEqual(cfg.reviry[0].map, { features: 7 });
  assert.equal(cfg.reviry[1].map, null);
  assert.equal(cfg.mapTiles.provider, "osm", "bez klíče Mapy.com podklad OpenStreetMap");
  const fileMap = (await call("GET", "/maps/revir-a")).data;
  assert.equal(fileMap.map.features.length, 7);
  assert.equal(fileMap.map.view.zoom, 16);
  assert.equal((await call("GET", "/maps/revir-b")).data.map, null);
  assert.equal((await call("GET", "/maps/neexistuje")).status, 404);

  // Uložení mapy revíru B ve správě (GeoJSON), nejdřív kontroly.
  const manager = await managerAccount();
  const member = await verifiedAccount();
  const doc = { type: "FeatureCollection", view: { center: [49.91, 18.55], zoom: 15, base: "aerial" }, features: [
    { type: "Feature", properties: { kind: "revir", name: "Revír B" }, geometry: { type: "Polygon", coordinates: square(18.55, 49.91, 0.004) } },
    { type: "Feature", properties: { kind: "subdistrict", number: 1 }, geometry: { type: "Polygon", coordinates: square(18.551, 49.911) } },
    { type: "Feature", properties: { kind: "subdistrict", number: 2 }, geometry: { type: "Polygon", coordinates: square(18.553, 49.911) } },
    { type: "Feature", properties: { kind: "parking", name: "Parkoviště", note: "U hráze" }, geometry: { type: "Point", coordinates: [18.549, 49.909] } }
  ] };
  const put = (data, session = manager.session, revirId = "revir-b") => call("PUT", `/manage/settings/maps/${revirId}`, { body: { data, note: "Mapa revíru" }, session });
  assert.equal((await put(doc, member.session)).status, 403, "mapy upravuje jen správa");
  assert.equal((await put(doc, manager.session, "neexistuje")).status, 404);
  const bad = async (patch, why) => assert.equal((await put({ ...doc, ...patch })).data.code, "invalid_settings", why);
  await bad({ type: "Feature" }, "musí být FeatureCollection");
  await bad({ features: [{ ...doc.features[3], properties: { kind: "hrad" } }] }, "neznámý druh bodu");
  await bad({ features: [{ ...doc.features[0], properties: { kind: "parking" } }] }, "plocha nemůže být parkoviště");
  await bad({ features: [{ ...doc.features[0], geometry: { type: "Polygon", coordinates: [[[18.55, 49.91], [18.56, 49.91], [18.56, 49.92], [18.551, 49.92]]] } }] }, "neuzavřená plocha");
  await bad({ features: [{ ...doc.features[3], geometry: { type: "Point", coordinates: [200, 49.9] } }] }, "souřadnice mimo rozsah");
  await bad({ view: { center: [49.91, 18.55], zoom: 40 } }, "neplatné přiblížení");
  // Náhled PNG ze starších verzí editoru se neukládá (zahodí se).
  const saved = await put({ ...doc, preview: "data:image/png;base64,AAAA" });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const viewMap = saved.data.settings.maps.find((m) => m.revirId === "revir-b");
  assert.equal(viewMap.data.features.length, 4);
  assert.ok(!("preview" in viewMap.data), "náhled se neukládá");
  assert.equal(viewMap.hasFile, false);

  // Veřejné API: mapa a souhrn v konfiguraci (stav podrevírů bere frontend z ticketSubdistricts revíru).
  const pub = (await call("GET", "/maps/revir-b")).data;
  assert.equal(pub.map.features.length, 4);
  assert.ok(!("preview" in pub.map));
  assert.deepEqual((await call("GET", "/config")).data.reviry[1].map, { features: 4 });

  // Místenka na revír s mapou (revír A): e-mail obsahuje jen odkaz na interaktivní mapu (bez obrázku).
  const email = "mapa-revir-a@example.cz";
  await paidTicket({ date: "2026-06-11", email });
  const mail = await lastEmail(email, "ticket_issued");
  assert.ok(mail, "e-mail s místenkou");
  assert.match(mail.html, /map\.html\?revir=revir-a/);
  assert.match(mail.html, /Interaktivní mapa revíru/);
  assert.match(mail.html, /Mí‌sto lovu/); // neviditelný znak: Gmail jinak „Místo“ odkáže na Google Mapy
  assert.doesNotMatch(mail.html, /Místo/);
  assert.doesNotMatch(mail.html, /preview\.png|<img[^>]+Mapa revíru/);
  assert.match(mail.text, /Mapa revíru: \S*map\.html\?revir=revir-a/);

  // Historie a obnovení: mapa A má výchozí hodnoty v souboru, mapa B ne.
  const history = (await call("GET", "/manage/settings/history?scope=map:revir-b", { session: manager.session })).data;
  assert.ok(history.versions.length >= 1);
  assert.equal(history.hasFile, false);
  assert.equal((await call("GET", "/manage/settings/history?scope=map:revir-a", { session: manager.session })).data.hasFile, true);
  assert.equal((await put({ ...fileMap.map, features: fileMap.map.features.slice(0, 2) }, manager.session, "revir-a")).status, 200);
  assert.equal((await call("POST", "/manage/settings/reset", { body: { scope: "map:revir-a" }, session: manager.session })).status, 200);
  assert.equal((await call("GET", "/maps/revir-a")).data.map.features.length, 7, "obnoveno ze souboru");
  // Smazání mapy B = prázdná mapa; e-mail už odkaz na mapu nepřikládá.
  assert.equal((await put({ type: "FeatureCollection", features: [] })).status, 200);
  assert.deepEqual((await call("GET", "/config")).data.reviry[1].map, { features: 0 });
});

test("platební údaje mění jen admin; změnu dostanou e-mailem všichni admini; nový revír", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const manager = await managerAccount();
  const view = (await call("GET", "/manage/settings", { session: manager.session })).data;
  assert.equal((await call("PUT", "/manage/settings/payment", { body: { data: view.payment.data }, session: manager.session })).data.code, "forbidden_role");
  const admin = await verifiedAccount();
  await call("POST", "/dev/users/roles", { body: { email: admin.email, roles: ["admin"] } });
  await enableTwoFactor(admin.session, T0 + 30_000);
  await setClock("2026-06-10T08:00:00Z");
  assert.equal((await call("PUT", "/manage/settings/payment", { body: { data: { ...view.payment.data, bankCode: "12" } }, session: admin.session })).data.code, "invalid_settings");
  const saved = await call("PUT", "/manage/settings/payment", { body: { data: { ...view.payment.data, accountNumber: "1234567890" } }, session: admin.session });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.settings.payment.provider, "fake", "zdroj plateb se z portálu nemění");
  const { ticket } = await order();
  assert.ok(ticket.payment.spayd.includes("20100000001234567890"), "nová objednávka s novým účtem");
  const mail = await lastEmail(admin.email, "payment_settings_changed");
  assert.ok(mail && mail.text.includes("1234567890"), "admin dostane e-mail se změnou");
  await call("POST", "/manage/settings/reset", { body: { scope: "payment" }, session: admin.session });

  const created = await call("POST", "/manage/settings/reviry", { body: { id: "revir-c", data: { name: "Revír C", priceCzk: 100, dailyCapacity: 10, bookingDaysAhead: 2, lateReturnDays: 7 } }, session: manager.session });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.ok((await call("GET", "/config")).data.reviry.some((r) => r.id === "revir-c"), "nový revír je hned v nabídce");
  assert.equal((await call("POST", "/manage/settings/reviry", { body: { id: "revir-c", data: { name: "X" } }, session: manager.session })).data.code, "revir_exists");
  // Import/export (Admin → Import/Export)
  const exported = await call("GET", "/manage/settings/export", { session: admin.session });
  assert.equal(exported.data.format, "mistenka-settings");
  const pkg = exported.data;
  assert.ok(pkg.data.reviry.some((r) => r.id === "revir-c"), "export platné konfigurace");
  assert.ok(pkg.data.organization.organization.shortName && pkg.data.payment.accountNumber && Object.keys(pkg.data.species).length, "export všech částí");
  assert.ok(!JSON.stringify(pkg).includes("fioToken"), "bez tokenu Fio");
  const partial = await call("GET", "/manage/settings/export?parts=reviry,maps", { session: admin.session });
  assert.deepEqual(Object.keys(partial.data.data).sort(), ["maps", "reviry"]);
  assert.equal((await call("GET", "/manage/settings/export", { session: manager.session })).data.code, "forbidden_role");
  assert.equal((await call("POST", "/manage/settings/import", { body: { package: pkg }, session: manager.session })).data.code, "forbidden_role");
  const same = await call("POST", "/manage/settings/import", { body: { package: pkg }, session: admin.session });
  assert.equal(same.status, 200, JSON.stringify(same.data));
  assert.equal(same.data.imported, 0);
  assert.ok(same.data.changes.length && same.data.changes.every((c) => c.status === "same"), `vlastní export = beze změn: ${JSON.stringify(same.data.changes)}`);
  assert.equal((await call("POST", "/manage/settings/import", { body: { package: { format: "x", data: {} } }, session: admin.session })).data.code, "invalid_import");
  const changed = structuredClone(pkg);
  changed.data.reviry.find((r) => r.id === "revir-c").name = "Revír C2";
  changed.data.reviry.push({ ...changed.data.reviry.find((r) => r.id === "revir-c"), id: "revir-d", name: "Revír D" });
  changed.data.organization.organization.shortName = "JINÁ MO";
  const dry = await call("POST", "/manage/settings/import", { body: { package: changed, parts: ["reviry"], dryRun: true }, session: admin.session });
  assert.equal(dry.status, 200, JSON.stringify(dry.data));
  const statusOf = (res, scope) => res.data.changes.find((c) => c.scope === scope)?.status;
  assert.equal(statusOf(dry, "revir:revir-c"), "changed");
  assert.equal(statusOf(dry, "revir:revir-d"), "new");
  assert.equal(statusOf(dry, "revir:revir-a"), "same");
  assert.equal(statusOf(dry, "organization"), undefined, "nevybraná část se neimportuje");
  assert.ok(!(await call("GET", "/config")).data.reviry.some((r) => r.id === "revir-d"), "zkouška nic neuloží");
  const broken = structuredClone(changed);
  broken.data.reviry.find((r) => r.id === "revir-d").dailyCapacity = 0;
  assert.equal((await call("POST", "/manage/settings/import", { body: { package: broken, parts: ["reviry"] }, session: admin.session })).data.code, "invalid_settings");
  assert.ok(!(await call("GET", "/config")).data.reviry.some((r) => r.id === "revir-d"), "chybný import neuloží nic");
  const imported = await call("POST", "/manage/settings/import", { body: { package: changed, parts: ["reviry"], note: "Import z testu" }, session: admin.session });
  assert.equal(imported.status, 200, JSON.stringify(imported.data));
  assert.equal(imported.data.imported, 2);
  const after = (await call("GET", "/config")).data;
  assert.equal(after.reviry.find((r) => r.id === "revir-c").name, "Revír C2");
  assert.ok(after.reviry.some((r) => r.id === "revir-d"), "nový revír z importu");
  assert.notEqual(after.organization.shortName, "JINÁ MO");
  const hist = await call("GET", "/manage/settings/history?scope=revir:revir-d", { session: admin.session });
  assert.equal(hist.data.versions[0].note, "Import z testu");
  await call("POST", "/dev/users/roles", { body: { email: admin.email, roles: [] } }); // průvodce na konci testů čeká, že admin neexistuje
});

// ---------- zarybnění, přehledy, uzávěrky (B6) ----------
test("zarybnění: záznamy a plán, validace, rozpočet roku", async () => {
  await setClock("2026-08-03T08:00:00Z");
  const member = await verifiedAccount();
  assert.equal((await call("GET", "/manage/stocking", { session: member.session })).data.code, "forbidden_role");
  const { session } = await managerAccount();
  const add = (body) => call("POST", "/manage/stocking", { body, session });
  assert.equal((await add({ revirId: "revir-a", date: "2026-08-01", species: "kapr" })).data.code, "invalid_amount");
  assert.equal((await add({ revirId: "neexistuje", date: "2026-08-01", species: "kapr", kg: 1 })).data.code, "unknown_revir");
  for (const avgLengthCm of [0, 301]) assert.equal((await add({ revirId: "revir-a", date: "2026-08-01", species: "kapr", kg: 1, avgLengthCm })).data.code, "invalid_number", `Ø délka ${avgLengthCm}`);
  const actual = await add({ revirId: "revir-a", date: "2026-08-01", species: "kapr", ageClass: "K3", kg: 100, pieces: 200, avgLengthCm: "32.46", costCzk: 15000, supplier: "Rybářství Třeboň" });
  assert.equal(actual.status, 201, JSON.stringify(actual.data));
  assert.equal(actual.data.stocking.species, "kapr obecný", "druh v kanonickém tvaru");
  assert.equal(actual.data.stocking.costHalere, 1500000);
  assert.equal(actual.data.stocking.ageClass, "3", "starý zápis K3 → obecná kategorie 3");
  assert.deepEqual([actual.data.stocking.avgLengthCm, actual.data.stocking.avgWeightKg], [32.5, 0.5], "Ø délka zaokrouhlená, Ø hmotnost = kg / ks");
  assert.deepEqual((await call("GET", "/manage/stocking", { session })).data.ageClasses.slice(1, 6), ["0", "1", "2", "3", "4"]);
  const plan = await add({ revirId: "revir-a", date: "2026-10-01", species: "amur", kg: 30, costCzk: 4500, planned: true });
  assert.equal(plan.data.stocking.planned, true);
  assert.deepEqual([plan.data.stocking.avgLengthCm, plan.data.stocking.avgWeightKg], [null, null], "bez délky a bez počtu kusů");
  const planned = (await call("GET", "/manage/stocking?year=2026&planned=1", { session })).data.stocking;
  assert.ok(planned.some((s) => s.id === plan.data.stocking.id) && planned.every((s) => s.planned));

  const budget = await call("PUT", "/manage/stocking/budget", { body: { year: "2026", revirId: "revir-a", amountCzk: 50000 }, session });
  assert.equal(budget.status, 200, JSON.stringify(budget.data));
  const row = budget.data.budgets.find((b) => b.revirId === "revir-a");
  assert.equal(row.amountHalere, 5000000);
  assert.equal(row.spentHalere, 1500000, "skutečné náklady");
  assert.equal(row.plannedHalere, 450000, "plánované náklady");
  const total = budget.data.budgets.find((b) => b.total);
  assert.equal(total.revirId, null);
  assert.equal(total.amountHalere, 5000000, "celá MO = součet revírů");
  assert.equal(budget.data.budgets.at(-1).total, true, "součet je poslední řádek");
  assert.equal((await call("PUT", "/manage/stocking/budget", { body: { year: "2026", revirId: null, amountCzk: 1 }, session })).data.code, "unknown_revir", "rozpočet MO nejde nastavit samostatně");
  // Realizace plánu = úprava záznamu (planned: false).
  const done = await call("PUT", `/manage/stocking/${plan.data.stocking.id}`, { body: { revirId: "revir-a", date: "2026-08-02", species: "amur", kg: 28, pieces: 40, avgLengthCm: "", costCzk: 4200, planned: false }, session });
  assert.equal(done.data.stocking.planned, false);
  assert.deepEqual([done.data.stocking.avgLengthCm, done.data.stocking.avgWeightKg], [null, 0.7]);
  assert.equal((await call("GET", "/manage/stocking/budget?year=2026", { session })).data.budgets.find((b) => b.revirId === "revir-a").spentHalere, 1920000);
  assert.equal((await call("DELETE", `/manage/stocking/${plan.data.stocking.id}`, { session })).status, 200);
});

test("přehledy: místenky, tržby, úlovky po druzích, uloveno vs. nasazeno, po měsících", async () => {
  await setClock("2026-08-03T08:00:00Z");
  const { session } = await managerAccount();
  const a = await paidTicket({ date: "2026-08-03", memberId: "74000001" });
  const b = await paidTicket({ date: "2026-08-03", memberId: "74000002" });
  await call("POST", `/tickets/${a.code}/return`, { body: { catches: [{ species: "kapr", length: 50, weight: 2.5 }, { species: "kapr", length: 55 }, { species: "lín", length: 30 }] }, token: a.token });
  await call("POST", `/tickets/${b.code}/return`, { body: { noCatch: true }, token: b.token });
  assert.equal((await call("GET", "/manage/stats?from=2026-08-31&to=2026-08-01", { session })).data.code, "invalid_date");
  const res = await call("GET", "/manage/stats?from=2026-08-01&to=2026-08-31&revirId=revir-a", { session });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const s = res.data;
  assert.equal(s.summary.sold, 2);
  assert.equal(s.summary.returned, 2);
  assert.equal(s.summary.noCatch, 1);
  assert.equal(s.summary.anglers, 2);
  assert.equal(s.summary.revenueHalere, 40000);
  assert.equal(s.catches.total, 3);
  const kapr = s.catches.bySpecies.find((c) => c.species === "kapr obecný");
  assert.deepEqual([kapr.count, kapr.weightKg, kapr.weighed, kapr.avgLength, kapr.maxLength], [2, 2.5, 1, 52.5, 55]);
  const balance = s.balance.find((x) => x.species === "kapr obecný");
  assert.deepEqual([balance.caughtKg, balance.stockedKg, balance.stockedPieces, balance.balanceKg], [2.5, 100, 200, 97.5], "uloveno vs. nasazeno");
  assert.equal(s.stocking.costHalere, 1500000);
  assert.deepEqual(s.byMonth.map((m) => [m.month, m.tickets, m.catches]), [["2026-08", 2, 3]]);

  // Statistiky v čase: okenní funkce po dnech (den / klouzavých 30 dní / celkem), filtr druhu.
  const timeline = async (query) => (await call("GET", `/manage/stats/timeline?${query}`, { session })).data;
  const t = await timeline("from=2026-08-01&to=2026-08-05&revirId=revir-a&window=day");
  assert.equal(t.window, "day");
  assert.deepEqual(t.points.map((p) => p.date), ["2026-08-01", "2026-08-02", "2026-08-03", "2026-08-04", "2026-08-05"]);
  const day = t.points[2];
  assert.deepEqual([day.windowFrom, day.tickets, day.returned, day.withCatch, day.successRate, day.catches, day.weightKg, day.avgLength, day.maxLength], ["2026-08-03", 2, 2, 1, 50, 3, 2.5, 45, 55]);
  // Rybářský tlak dne = místenky / obvyklý počet (obsazenost za 30 dní před dnem × místa dne); okno = průměr denních tlaků.
  assert.ok(day.dayPressure === null || Math.abs(day.dayPressure - day.tickets / day.expectedTickets) < 0.05, JSON.stringify(day));
  assert.equal(day.pressure, day.dayPressure, "okno den = tlak dne");
  assert.ok(!("capacity" in day), "tlak už není obsazenost míst");
  // Rozložení délek (30, 50, 55 cm): kvartily lineární interpolací; jednotlivé úlovky pro rozptyl.
  assert.deepEqual([day.minLength, day.q1Length, day.medianLength, day.q3Length, day.maxLength], [30, 40, 50, 52.5, 55], "min, kvartily, medián, max");
  assert.deepEqual(t.catchLengths.filter(([date]) => date === "2026-08-03"), [["2026-08-03", 30], ["2026-08-03", 50], ["2026-08-03", 55]]);
  assert.deepEqual([t.points[1].medianLength, t.points[1].minLength], [null, null], "den bez úlovku");
  assert.deepEqual([t.totals.minLength, t.totals.medianLength, t.totals.maxLength], [30, 50, 55]);
  assert.deepEqual(t.stocking.map((x) => [x.date, x.species, x.kg, x.avgLengthCm, x.avgWeightKg]), [["2026-08-01", "kapr obecný", 100, 32.5, 0.5]], "jen skutečná, ne plán ani smazaná; s průměrnou rybou");
  assert.equal(t.points[0].stockingEvents, 1);
  assert.deepEqual([t.totals.tickets, t.totals.catches, t.totals.stockingKg], [2, 3, 100]);
  assert.ok(t.speciesList.includes("kapr obecný") && t.speciesList.includes("lín obecný"), JSON.stringify(t.speciesList));
  // Klouzavý měsíc = součet 30 dní do daného dne (sahá i před období); celkem = od začátku historie.
  const month = await timeline("from=2026-08-05&to=2026-08-05&revirId=revir-a&window=month");
  const month30days = await timeline("from=2026-07-07&to=2026-08-05&revirId=revir-a&window=day");
  const month30 = month30days.totals;
  const dayValues = month30days.points.map((p) => p.dayPressure).filter((v) => v !== null);
  assert.ok(dayValues.length > 0, "tlak jde spočítat");
  const avg = dayValues.length ? Math.round((dayValues.reduce((a, b) => a + b, 0) / dayValues.length) * 100) / 100 : null;
  assert.deepEqual([month.points[0].pressure, month.points[0].pressureDays, month30.pressure], [avg, dayValues.length, avg], "okno a souhrn = průměr denních tlaků");
  const summary = (await call("GET", "/manage/stats?from=2026-07-07&to=2026-08-05&revirId=revir-a", { session })).data.summary;
  assert.deepEqual([summary.pressure, summary.pressureDays], [avg, dayValues.length], "přehled: průměr denních tlaků období");
  assert.deepEqual([month.points[0].windowFrom, month.points[0].tickets, month.points[0].catches, month.points[0].withCatch], ["2026-07-07", month30.tickets, month30.catches, month30.withCatch]);
  const total = (await timeline("from=2026-08-04&to=2026-08-05&revirId=revir-a&window=total")).points[1];
  const history = (await timeline("to=2026-08-05&revirId=revir-a&window=day")).totals;
  assert.deepEqual([total.tickets, total.catches, total.avgLength, total.maxLength], [history.tickets, history.catches, history.avgLength, history.maxLength]);
  const lin = await timeline("from=2026-08-01&to=2026-08-05&revirId=revir-a&window=day&species=l%C3%ADn%20obecn%C3%BD");
  assert.deepEqual([lin.points[2].catches, lin.points[2].avgLength, lin.points[2].withCatch, lin.stocking.length], [1, 30, 1, 0], "filtr druhu");
  // Zbývající ryby ze zarybnění: stav (ne okno), nasazené kusy − ulovené kusy stejného druhu na revíru, nejméně 0.
  const fish = await timeline("from=2026-07-31&to=2026-08-03&revirId=revir-a&window=month");
  const [before, stocked, , caught] = fish.points;
  assert.equal(stocked.remaining - before.remaining, 200, "zarybnění 200 ks kapra");
  assert.equal(stocked.remainingStocked - before.remainingStocked, 200);
  assert.equal(caught.remaining, stocked.remaining - 2, "2 kapři uloveni, lín nebyl nasazen");
  assert.equal(caught.remainingCaught - stocked.remainingCaught, 2);
  assert.equal(fish.totals.remaining, caught.remaining);
  assert.ok(fish.totals.remainingBySpecies.some((x) => x.species === "kapr obecný" && x.revirId === "revir-a"), JSON.stringify(fish.totals.remainingBySpecies));
  assert.ok(!fish.totals.remainingBySpecies.some((x) => x.species === "lín obecný"), "nenasazený druh se nepočítá");
  assert.equal((await timeline("from=2026-08-03&to=2026-08-03&revirId=revir-a&window=day")).points[0].remaining, caught.remaining, "stav nezávisí na okně");
  assert.equal((await timeline("from=2026-08-03&to=2026-08-03&revirId=revir-a&species=l%C3%ADn%20obecn%C3%BD")).totals.remaining, 0);
  // Počasí: přiložený soubor config/weather/<revír>.json se naimportuje úlohou (stahování je v testech vypnuté).
  await call("POST", "/dev/jobs");
  const rainy = (await timeline("from=2026-08-02&to=2026-08-03&revirId=revir-a&window=day")).points;
  const w = rainy[1].weather;
  assert.deepEqual([w.date, w.tempMax, w.tempMin, w.windKmh, w.gustsKmh, w.wind, w.cloudCover, w.sky, w.weatherCode, w.conditions, w.precipitationMm, w.pressureHpa, w.sunrise, w.sunset],
    ["2026-08-03", 19.1, 14.8, 18.7, 39.2, "Z", 90, "zataženo", 61, "déšť", 6.3, 1006.5, "05:23", "20:39"], JSON.stringify(w));
  assert.deepEqual([rainy[0].weather.sky, rainy[0].weather.conditions, rainy[0].weather.wind], ["polojasno", null, "JV"]);
  assert.equal((await timeline("from=2026-08-04&to=2026-08-04&revirId=revir-a")).points[0].weather, null, "den bez počasí");
  // Export dat pro analýzy (CSV): dny × revír s počasím a úlovky po druzích, místenky bez osobních údajů, jednotlivé úlovky.
  const csv = async (query, cookie = session.cookie) => {
    const r = await fetch(url(`/manage/stats/export.csv?${query}`), { headers: cookie ? { Cookie: cookie } : {} });
    const text = await r.text();
    if (r.status !== 200) return { status: r.status };
    const [head, ...lines] = text.trim().split("\r\n").map((l) => l.split(","));
    return { status: 200, type: r.headers.get("content-type"), name: r.headers.get("content-disposition"), head, rows: lines.map((l) => Object.fromEntries(head.map((h, i) => [h, l[i]]))) };
  };
  const days = await csv("kind=days&from=2026-08-02&to=2026-08-04&revirId=revir-a");
  assert.equal(days.status, 200);
  assert.match(days.type, /text\/csv/);
  assert.match(days.name, /mistenka-days-2026-08-02_2026-08-04-revir-a\.csv/);
  assert.deepEqual(days.rows.map((r) => r.date), ["2026-08-02", "2026-08-03", "2026-08-04"]);
  const d3 = days.rows[1];
  assert.deepEqual([d3.weekday, d3.revir_id, d3.open, d3.tickets, d3.returned, d3.with_catch, d3.catches, d3.weight_kg, d3.median_length_cm, d3.catches_kapr_obecny, d3.catches_lin_obecny],
    ["1", "revir-a", "1", "2", "2", "1", "3", "2.5", "50", "2", "1"], JSON.stringify(d3));
  assert.equal(Number(d3.pressure || NaN), day.dayPressure ?? NaN, "tlak dne");
  assert.ok(Number(d3.capacity) > 0, "místa revíru");
  assert.deepEqual([d3.temp_max_c, d3.temp_min_c, d3.wind_dir, d3.sky, d3.conditions, d3.precipitation_mm, d3.sunrise, d3.daylight_min], ["19.1", "14.8", "Z", "zataženo", "déšť", "6.3", "05:23", "916"]);
  assert.deepEqual([days.rows[2].temp_max_c, days.rows[2].sky, days.rows[2].catches_kapr_obecny], ["", "", "0"], "den bez počasí a úlovků");
  const sold = await csv("kind=tickets&from=2026-08-03&to=2026-08-03&revirId=revir-a");
  assert.equal(sold.rows.length, 2);
  assert.ok(!sold.head.some((h) => /mail|name|member|birth|code/.test(h)), `bez osobních údajů: ${sold.head}`);
  const withFish = sold.rows.find((r) => r.catches === "3");
  assert.deepEqual([withFish.returned, withFish.no_catch, withFish.weight_kg, withFish.max_length_cm, withFish.species], ["1", "0", "2.5", "55", "kapr obecný|lín obecný"]);
  assert.equal(sold.rows.find((r) => r !== withFish).no_catch, "1");
  // Pseudonym rybáře: krátký HMAC čísla legitimace (tajná sůl), stálý napříč exporty, různý pro různé rybáře.
  assert.ok(sold.rows.every((r) => /^[0-9a-f]{10}$/.test(r.angler)), JSON.stringify(sold.rows.map((r) => r.angler)));
  assert.notEqual(sold.rows[0].angler, sold.rows[1].angler, "dva různí rybáři");
  assert.ok(!sold.rows.some((r) => ["74000001", "74000002"].includes(r.angler)), "ne číslo legitimace");
  assert.deepEqual((await csv("kind=tickets&from=2026-08-03&to=2026-08-03&revirId=revir-a")).rows.map((r) => r.angler), sold.rows.map((r) => r.angler), "stálý");
  const fishRows = (await csv("kind=catches&from=2026-08-03&to=2026-08-03&revirId=revir-a")).rows;
  assert.deepEqual(fishRows.map((r) => [r.species, r.length_cm]), [["kapr obecný", "50"], ["kapr obecný", "55"], ["lín obecný", "30"]]);
  assert.equal(fishRows[0].ticket_id, withFish.ticket_id, "úlovky jdou spojit s místenkou");
  assert.ok(fishRows.every((r) => r.angler === withFish.angler), "pseudonym i u úlovků");
  // Nejúspěšnější rybáři: tři žebříčky (nejvíc ryb, největší ryba, nejefektivnější – aspoň 3 místenky); jméno a pseudonym
  // jako v exportu; druh filtruje úlovky.
  const champion = { name: "Jan Tester", angler: withFish.angler, catches: 3, weightKg: 2.5, withCatch: 1, tickets: 1, catchesPerTicket: 3, biggest: { species: "kapr obecný", length: 55, weightKg: null, date: "2026-08-03" } };
  assert.deepEqual(t.topAnglers, { mostCatches: [champion], biggestFish: [champion], mostEfficient: [], minTickets: 3 }, JSON.stringify(t.topAnglers));
  const linTop = (await timeline("from=2026-08-01&to=2026-08-05&revirId=revir-a&window=day&species=l%C3%ADn%20obecn%C3%BD")).topAnglers;
  assert.deepEqual([linTop.mostCatches.map((x) => [x.angler, x.catches]), linTop.biggestFish.map((x) => [x.biggest.species, x.biggest.length])], [[[withFish.angler, 1]], [["lín obecný", 30]]]);
  const nobody = (await timeline("from=2026-08-04&to=2026-08-05&revirId=revir-a")).topAnglers;
  assert.deepEqual([nobody.mostCatches, nobody.biggestFish, nobody.mostEfficient], [[], [], []], "bez úlovků nikdo");
  assert.equal((await csv("kind=nic")).status, 400);
  assert.equal((await csv("kind=days", "")).status, 401, "jen správce");
  const everything = await csv("kind=catches");
  assert.ok(everything.rows.length >= 3 && /mistenka-catches-vse\.csv/.test(everything.name), "bez období = celá historie");
  const all = await timeline("revirId=revir-a");
  assert.ok(all.from <= "2026-08-01" && all.to >= "2026-08-03", "bez období = celá historie");
  assert.deepEqual([all.history.from, all.history.to], [all.from, all.to], "rozsah historie pro výběr dnů");
  assert.equal(t.history.from, all.history.from, "historie nezávisí na zvoleném období");
  assert.equal((await timeline("from=2000-01-01&to=2026-12-31")).code, "invalid_date", "nejvýš 10 let");
  assert.equal((await timeline("from=2026-08-03&to=2026-08-03&revirId=revir-a&window=season")).window, "day", "neznámé okno = den");
  assert.equal((await call("GET", "/manage/stats/timeline?from=2026-08-05&to=2026-08-01", { session })).data.code, "invalid_date");
});

test("uzávěrky: ruční za období; čeká na odevzdání vs. neodevzdané; automatická až po lhůtě pro odevzdání, s e-mailem správci, jen jednou", async () => {
  await setClock("2026-08-03T08:00:00Z");
  const { session } = await managerAccount();
  const manual = await call("POST", "/manage/reports", { body: { name: "Srpen 2026", from: "2026-08-01", to: "2026-08-31", revirId: "revir-a" }, session });
  assert.equal(manual.status, 201, JSON.stringify(manual.data));
  assert.equal(manual.data.kind, "manual");
  assert.equal(manual.data.data.summary.sold, 2, "uložená statistika");

  await paidTicket({ date: "2026-08-03" }); // neodevzdaná – lhůta 7 dní po dni lovu
  const season = await call("POST", "/manage/seasons", { body: { name: "Letní sezona", revirId: "revir-a", opensOn: "2026-08-01", closesOn: "2026-08-03" }, session });
  assert.equal(season.status, 201);
  // Přehled navázaný na sezonu: období a revír podle sezony; přehled za období uvádí, ze kterých sezon je.
  const bySeason = (await call("GET", `/manage/stats?seasonId=${season.data.season.id}`, { session })).data;
  assert.deepEqual([bySeason.season.name, bySeason.from, bySeason.to, bySeason.revirId, bySeason.summary.sold], ["Letní sezona", "2026-08-01", "2026-08-03", "revir-a", 3]);
  assert.equal((await call("GET", "/manage/stats?seasonId=999999", { session })).status, 404);
  const period = (await call("GET", "/manage/stats?from=2026-08-01&to=2026-08-31&revirId=revir-a", { session })).data;
  assert.equal(period.season, null);
  assert.ok(["Letní sezona", "Sezona 2026"].every((n) => period.seasons.some((x) => x.name === n)), JSON.stringify(period.seasons));
  // Úlovky a bilance po podrevírech.
  const sub1 = bySeason.groups.find((g) => g.revirId === "revir-a" && g.subdistrict === "1");
  assert.ok(sub1, JSON.stringify(bySeason.groups));
  assert.deepEqual([sub1.label, sub1.catches.total], ["1 – Horní nádrž", 3]);
  assert.ok(sub1.balance.some((b) => b.species === "kapr obecný" && b.caughtCount === 2));
  // Ruční uzávěrka za sezonu.
  const seasonManual = await call("POST", "/manage/reports", { body: { seasonId: season.data.season.id }, session });
  assert.equal(seasonManual.status, 201, JSON.stringify(seasonManual.data));
  assert.deepEqual([seasonManual.data.name, seasonManual.data.seasonId, seasonManual.data.data.season.name], ["Uzávěrka – Letní sezona", season.data.season.id, "Letní sezona"]);
  assert.equal((await call("GET", "/manage/reports", { session })).data.reports.find((r) => r.id === seasonManual.data.id).season, "Letní sezona");

  const before = (await call("GET", "/manage/reports", { session })).data.reports.filter((r) => r.kind === "season").length;
  const seasonReport = async () => (await call("GET", "/manage/reports", { session })).data.reports.find((r) => r.kind === "season" && r.seasonId === season.data.season.id);

  // Den po skončení sezony: lhůta pro odevzdání běží → uzávěrka by nebyla konečná, automatická ještě nevznikne.
  await setClock("2026-08-04T06:00:00Z");
  const pending = (await call("GET", "/manage/stats?from=2026-08-01&to=2026-08-03&revirId=revir-a", { session })).data.summary;
  assert.deepEqual([pending.sold, pending.returned, pending.awaitingReturn, pending.returnDeadline, pending.unreturned], [3, 2, 1, "2026-08-10", 0], JSON.stringify(pending));
  assert.equal(await seasonReport(), undefined, "automatická uzávěrka až po lhůtě pro odevzdání");
  await setClock("2026-08-10T20:00:00Z");
  assert.equal(await seasonReport(), undefined, "poslední den lhůty ještě ne");

  // Po lhůtě: místenka se uzavře jako neodevzdaná a vznikne konečná uzávěrka.
  await setClock("2026-08-11T06:00:00Z");
  const auto = await seasonReport();
  assert.ok(auto, "automatická uzávěrka");
  assert.deepEqual([auto.from, auto.to], ["2026-08-01", "2026-08-03"]);
  const final = (await call("GET", `/manage/reports/${auto.id}`, { session })).data.data.summary;
  assert.deepEqual([final.sold, final.returned, final.awaitingReturn, final.returnDeadline, final.unreturned], [3, 2, 0, null, 1], JSON.stringify(final));
  assert.ok(await lastEmail("spravce-mo@example.cz", "season_report"), "e-mail správci");
  await setClock("2026-08-12T06:00:00Z");
  assert.equal((await call("GET", "/manage/reports", { session })).data.reports.filter((r) => r.kind === "season").length, before + 1, "uzávěrka sezony jen jednou");
  await call("DELETE", `/manage/seasons/${season.data.season.id}`, { session });
  await setClock("2026-06-10T08:00:00Z");
});

// ---------- zálohy a audit (B7) ----------
test("zálohy: jen admin; ruční záloha jde stáhnout; denní se drží 2; po uzávěrce sezony trvalá; audit", async () => {
  await setClock("2026-09-01T08:00:00Z");
  const manager = await managerAccount();
  assert.equal((await call("GET", "/manage/backups", { session: manager.session })).data.code, "forbidden_role", "správce zálohy nespravuje");
  assert.equal((await call("GET", "/manage/audit", { session: manager.session })).data.code, "forbidden_role");
  const admin = await verifiedAccount();
  await call("POST", "/dev/users/roles", { body: { email: admin.email, roles: ["admin"] } });
  await enableTwoFactor(admin.session, Date.parse("2026-09-01T08:00:30Z"));
  const session = admin.session;

  const manual = await call("POST", "/manage/backups", { body: { note: "Před úpravou ceníku" }, session });
  assert.equal(manual.status, 201, JSON.stringify(manual.data));
  assert.equal(manual.data.backup.kind, "manual");
  assert.ok(manual.data.backup.sizeBytes > 0);
  const download = await fetch(url(`/manage/backups/${manual.data.backup.id}/download`), { headers: { Cookie: session.cookie } });
  assert.equal(download.status, 200);
  const bytes = Buffer.from(await download.arrayBuffer());
  // Node: kopie databáze SQLite; WordPress: export tabulek pluginu (JSON komprimovaný gzipem).
  assert.ok(bytes.subarray(0, 15).toString() === "SQLite format 3" || (bytes[0] === 0x1f && bytes[1] === 0x8b), "platná záloha (SQLite nebo gzip)");
  assert.equal((await fetch(url(`/manage/backups/${manual.data.backup.id}/download`), { headers: { Cookie: manager.session.cookie } })).status, 403);

  // Denní zálohy: každý den jedna, drží se poslední dvě (bez nastavené sezony = celý rok v sezoně).
  for (const day of ["2026-09-02", "2026-09-03", "2026-09-04"]) await setClock(`${day}T06:00:00Z`);
  const daily = (await call("GET", "/manage/backups", { session })).data.backups.filter((b) => b.kind === "daily");
  assert.equal(daily.length, 2, "drží se poslední a aktuální denní záloha");
  assert.ok(daily[0].createdAt.startsWith("2026-09-04") && daily.every((b) => b.exists));

  // Mimo sezonu se denní záloha nedělá (celoroční sezona z prvního spuštění dočasně pryč).
  await setClock("2026-09-04T08:00:00Z");
  assert.equal((await call("DELETE", `/manage/seasons/${LAUNCH.season.id}`, { session })).status, 200);
  const season = await call("POST", "/manage/seasons", { body: { name: "Podzim", opensOn: "2026-09-01", closesOn: "2026-09-04" }, session });
  await setClock("2026-09-12T06:00:00Z"); // po lhůtě pro odevzdání → uzávěrka → trvalá záloha
  const after = (await call("GET", "/manage/backups", { session })).data.backups;
  const seasonBackup = after.find((b) => b.kind === "season");
  assert.ok(seasonBackup, "záloha po uzávěrce sezony");
  assert.match(seasonBackup.note, /Podzim/);
  assert.ok(!after.some((b) => b.kind === "daily" && b.createdAt.startsWith("2026-09-12")), "mimo sezonu bez denní zálohy");
  LAUNCH.season = (await call("POST", "/manage/seasons", { body: { name: "Sezona 2026", opensOn: "2026-01-01" }, session })).data.season;

  assert.equal((await call("DELETE", `/manage/backups/${manual.data.backup.id}`, { session })).status, 200);
  assert.ok(!(await call("GET", "/manage/backups", { session })).data.backups.some((b) => b.id === manual.data.backup.id));
  const audit = (await call("GET", "/manage/audit?limit=50", { session })).data.events;
  assert.ok(audit.some((e) => e.action === "backup_deleted") && audit.some((e) => e.action === "season_created"), "audit změn");
  await call("DELETE", `/manage/seasons/${season.data.season.id}`, { session });
  await call("POST", "/dev/users/roles", { body: { email: admin.email, roles: [] } }); // průvodce na konci čeká, že admin neexistuje
  await setClock("2026-06-10T08:00:00Z");
});

test("obnova ze zálohy: jen admin s kódem 2FA a potvrzením; data se vrátí, přihlášení zůstane, vznikne pojistná záloha", async () => {
  const t0 = Date.parse("2026-09-10T08:00:00Z");
  await setClock(new Date(t0).toISOString());
  const admin = await verifiedAccount();
  await call("POST", "/dev/users/roles", { body: { email: admin.email, roles: ["admin"] } });
  const secret = await enableTwoFactor(admin.session, t0 + 30_000);
  const session = admin.session;
  await call("POST", "/manage/announcements", { body: { title: "Před zálohou", revirId: null }, session });
  const backup = (await call("POST", "/manage/backups", { body: { note: "test obnovy" }, session })).data.backup;
  const before = (await call("GET", "/manage/announcements", { session })).data.announcements;
  for (const a of before) await call("DELETE", `/manage/announcements/${a.id}`, { session });
  await call("POST", "/manage/announcements", { body: { title: "Po záloze", revirId: null }, session });

  await setClock(new Date(t0 + 60_000).toISOString());
  const restore = (body) => call("POST", `/manage/backups/${backup.id}/restore`, { body, session });
  assert.equal((await restore({ confirm: "OBNOVIT" })).data.code, "otp_required");
  assert.equal((await restore({ confirm: "OBNOVIT", otp: "000000" })).data.code, "invalid_otp");
  await setClock(new Date(t0 + 90_000).toISOString());
  assert.equal((await restore({ otp: totp(secret, t0 + 90_000) })).data.code, "confirm_required");
  await setClock(new Date(t0 + 120_000).toISOString());
  const done = await restore({ confirm: "OBNOVIT", otp: totp(secret, t0 + 120_000) });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  assert.equal(done.data.safetyBackup.kind, "pre-restore");
  const titles = (await call("GET", "/manage/announcements", { session })).data.announcements.map((a) => a.title);
  assert.ok(titles.includes("Před zálohou") && !titles.includes("Po záloze"), "data ve stavu zálohy");
  assert.equal((await call("GET", "/auth/me", { session })).data.user.email, admin.email, "přihlášení se obnovou nezruší");
  const list = (await call("GET", "/manage/backups", { session })).data.backups;
  assert.ok(list.some((b) => b.id === done.data.safetyBackup.id), "seznam záloh se obnovou nepřepíše");
  assert.ok((await call("GET", "/manage/audit?action=backup_restored", { session })).data.events.length >= 1);
  for (const a of (await call("GET", "/manage/announcements", { session })).data.announcements) await call("DELETE", `/manage/announcements/${a.id}`, { session });
  await call("POST", "/dev/users/roles", { body: { email: admin.email, roles: [] } });
  await setClock("2026-06-10T08:00:00Z");
});

test("uchovávání (GDPR): místenka se 3 roky po konci roku lovu anonymizuje, statistika zůstává", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const t = await paidTicket({ email: "retence@example.cz", memberId: "75000001", lastName: "Uchovávaný" });
  await call("POST", `/tickets/${t.code}/return`, { body: { catches: [{ species: "plotice", length: 20 }] }, token: t.token });
  const cfg = (await call("GET", "/config")).data;
  assert.equal(cfg.privacy.ticketYears, 3, "lhůty jsou ve veřejné konfiguraci (stránka zásad)");
  await setClock("2029-12-31T10:00:00Z");
  assert.equal((await call("GET", `/orders/${t.code}`, { memberId: "75000001" })).status, 200, "do konce třetího roku po roce lovu se uchovává");
  await setClock("2030-01-02T08:00:00Z");
  const pub = (await call("GET", `/tickets/${t.code}`)).data;
  assert.equal(pub.holder.name.startsWith("Anonymizováno"), true, "osobní údaje odstraněny");
  assert.equal((await call("GET", `/orders/${t.code}`, { memberId: "75000001" })).status, 403);
  assert.equal(await lastEmail("retence@example.cz"), null, "staré e-maily smazány");
  const { session } = await managerAccount();
  const detail = (await call("GET", `/manage/tickets/${t.code}`, { session })).data;
  assert.equal(detail.ticket.email, "");
  assert.equal(detail.ticket.catches.length, 1, "úlovky zůstávají pro statistiku");
  await setClock("2026-06-10T08:00:00Z");
});

test("pravidla porušení: po pozdních odevzdáních a po zadržení automatická blokace nákupu s příčinou", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const { session } = await managerAccount();
  const org = (await call("GET", "/manage/settings", { session })).data.organization.data;
  assert.equal((await call("PUT", "/manage/settings/organization", { body: { data: { ...org, penaltyPolicy: { lateReturn: { count: -1 }, seizure: { count: 1 } } } }, session })).data.code, "invalid_settings");
  const saved = await call("PUT", "/manage/settings/organization", { body: { data: { ...org, penaltyPolicy: { lateReturn: { count: 2, blockDays: 10, includeUnreturned: true }, seizure: { count: 1, blockDays: null } } } }, session });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));

  const late = "76000001";
  const a = await paidTicket({ memberId: late, email: "pozdni@example.cz" });
  const b = await paidTicket({ memberId: late, email: "pozdni@example.cz", date: "2026-06-11" }); // jedna místenka na den
  await setClock("2026-06-11T08:00:00Z"); // den po lovu → opožděné odevzdání
  await call("POST", `/tickets/${a.code}/return`, { body: { noCatch: true }, token: a.token });
  assert.equal((await call("POST", "/orders", { body: orderBody({ memberId: late, date: "2026-06-12" }) })).status, 201, "první pozdní odevzdání ještě neblokuje");
  await setClock("2026-06-12T08:00:00Z"); // den po lovu druhé místenky → opožděné odevzdání
  await call("POST", `/tickets/${b.code}/return`, { body: { noCatch: true }, token: b.token });
  const blocked = await call("POST", "/orders", { body: orderBody({ memberId: late, date: "2026-06-13" }) });
  assert.equal(blocked.data.code, "member_blocked", "po 2 pozdních odevzdáních blokace");
  assert.ok(await lastEmail("pozdni@example.cz", "member_blocked"));
  const lateBlock = (await call("GET", "/manage/blocks", { session })).data.blocks.find((x) => x.memberId === late);
  assert.equal(lateBlock.cause, "late_return");
  assert.equal(lateBlock.until, "2026-06-21", "10 dní včetně dneška");

  await setClock("2026-06-10T08:00:00Z");
  const warden = await wardenAccount();
  const seizedMember = "76000002";
  const t = await paidTicket({ memberId: seizedMember });
  await call("POST", `/warden/tickets/${t.code}/seize`, { body: { reason: "Lov čtyřmi pruty" }, session: warden.session });
  assert.equal((await call("POST", "/orders", { body: orderBody({ memberId: seizedMember, date: "2026-06-11" }) })).data.code, "member_blocked", "po zadržení blokace");
  const seizureBlock = (await call("GET", "/manage/blocks", { session })).data.blocks.find((x) => x.memberId === seizedMember);
  assert.equal(seizureBlock.cause, "seizure");
  assert.equal(seizureBlock.until, "2026-12-31", "bez počtu dní = do konce roku");
  await call("POST", "/manage/settings/reset", { body: { scope: "organization" }, session });
});

// ---------- žádost „Jsem porybný“ (notifikace) ----------
test("jsem porybný: žádost z registrace i z účtu, schválení v portálu a odkazem z e-mailu, e-mail žadateli", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const manager = await managerAccount();
  // Z registrace: správce se o žádosti dozví až po ověření e-mailu žadatele.
  const body = accountBody({ wardenRequest: true });
  await call("POST", "/auth/register", { body });
  assert.ok(!(await call("GET", "/manage/notifications", { session: manager.session })).data.notifications.some((n) => n.user?.email === body.email), "neověřený účet ještě nežádá");
  const session = {};
  const verified = await call("POST", "/auth/verify", { body: { token: await linkToken(body.email, "account_verify", "verify") }, session });
  assert.equal(verified.data.user.wardenRequest.status, "pending");
  assert.equal((await call("POST", "/me/warden-request", { body: {}, session })).data.code, "request_pending");
  const list = await call("GET", "/manage/notifications", { session: manager.session });
  assert.equal(list.status, 200, JSON.stringify(list.data));
  const request = list.data.notifications.find((n) => n.user?.email === body.email);
  assert.equal(request.status, "pending");
  assert.ok(list.data.pending >= 1);
  const member = await verifiedAccount();
  assert.equal((await call("GET", "/manage/notifications", { session: member.session })).data.code, "forbidden_role");

  // Odkaz z e-mailu správci: náhled a rozhodnutí bez přihlášení, jen jednou.
  const mail = await lastEmail("spravce-mo@example.cz", "warden_request");
  assert.ok(mail && mail.text.includes(body.email), "e-mail správci");
  const token = mail.text.match(/request\.html#t=([A-Za-z0-9_-]+)&a=approve/)[1];
  assert.equal((await call("POST", "/requests/view", { body: { token } })).data.notification.user.email, body.email);
  assert.equal((await call("POST", "/requests/decide", { body: { token, action: "maybe" } })).data.code, "invalid_action");
  const approved = await call("POST", "/requests/decide", { body: { token, action: "approve" } });
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  assert.equal(approved.data.notification.status, "approved");
  assert.equal((await call("POST", "/requests/decide", { body: { token, action: "reject" } })).data.code, "invalid_link", "odkaz jde použít jen jednou");
  assert.deepEqual((await call("GET", "/auth/me", { session })).data.user.roles, ["member", "warden"]);
  assert.ok(await lastEmail(body.email, "warden_request_approved"), "e-mail žadateli");
  assert.equal((await call("POST", "/me/warden-request", { body: {}, session })).data.code, "already_warden");

  // Z účtu: zamítnutí v portálu.
  const other = await verifiedAccount();
  const asked = await call("POST", "/me/warden-request", { body: { note: "Rybářská stráž MO" }, session: other.session });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  const pending = (await call("GET", "/manage/notifications", { session: manager.session })).data.notifications.find((n) => n.user?.email === other.email);
  assert.equal(pending.note, "Rybářská stráž MO");
  const rejected = await call("POST", `/manage/notifications/${pending.id}/reject`, { body: { note: "Nejste v seznamu stráže" }, session: manager.session });
  assert.equal(rejected.data.notification.status, "rejected");
  assert.equal(rejected.data.notification.decidedVia, "portal");
  assert.equal((await call("POST", `/manage/notifications/${pending.id}/approve`, { body: {}, session: manager.session })).data.code, "already_decided");
  assert.ok(await lastEmail(other.email, "warden_request_rejected"));
  const me = (await call("GET", "/auth/me", { session: other.session })).data.user;
  assert.deepEqual(me.roles, ["member"]);
  assert.equal(me.wardenRequest.status, "rejected");
  assert.equal(me.wardenRequest.decisionNote, "Nejste v seznamu stráže");
});

// ---------- e-mailoví klienti (SMTP účty) ----------
test("e-mailoví klienti: účty spravuje admin, heslo se nevrací, odesílatelem skupiny může být jen ověřený účet", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const manager = await managerAccount();
  const admin = await verifiedAccount();
  await call("POST", "/dev/users/roles", { body: { email: admin.email, roles: ["admin"] } });
  await enableTwoFactor(admin.session, T0 + 30_000);
  await setClock("2026-06-10T08:00:00Z");
  const session = admin.session;
  const body = { label: "Místenka", fromEmail: "mistenka@example.cz", fromName: "Místenka MO Test", host: "smtp.example.cz", port: 465, encryption: "ssl", username: "mistenka@example.cz", password: "smtp-tajne-heslo" };
  assert.equal((await call("POST", "/manage/email/accounts", { body, session: manager.session })).data.code, "forbidden_role", "účty zakládá jen admin");
  for (const [overrides, code] of [[{ fromEmail: "x" }, "invalid_email"], [{ host: "smtp example" }, "invalid_host"], [{ port: 0 }, "invalid_port"], [{ encryption: "starttls" }, "invalid_encryption"]]) {
    assert.equal((await call("POST", "/manage/email/accounts", { body: { ...body, ...overrides }, session })).data.code, code, JSON.stringify(overrides));
  }
  const created = await call("POST", "/manage/email/accounts", { body, session });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const account = created.data.account;
  assert.equal(account.hasPassword, true);
  assert.equal(account.verified, false);
  assert.ok(!JSON.stringify(created.data).includes("smtp-tajne-heslo"), "heslo se nevrací");

  const listed = await call("GET", "/manage/email/accounts", { session: manager.session });
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.equal(listed.data.canEdit, false, "správce účty jen vidí");
  assert.deepEqual(listed.data.groups.map((g) => g.id), ["tickets", "accounts", "notices", "bugs", "newsletter"]);
  assert.deepEqual(listed.data.groups.filter((g) => g.optional).map((g) => g.id), ["newsletter"], "Newsletter je nepovinný");
  assert.ok(!listed.data.missing.includes("newsletter"), "bez odesílatele Newsletteru web normálně běží");
  assert.equal(listed.data.groups.find((g) => g.id === "notices").label, "Upozornění správců");
  assert.ok(listed.data.accounts.some((a) => a.id === account.id) && !JSON.stringify(listed.data).includes("smtp-tajne-heslo"));
  assert.equal((await call("POST", `/manage/email/accounts/${account.id}/verify`, { body: {}, session: manager.session })).data.code, "forbidden_role");
  assert.equal((await call("PUT", "/manage/email/senders", { body: { tickets: account.id }, session: manager.session })).data.code, "account_not_verified", "neověřený účet nejde přiřadit");

  const verified = await call("POST", `/manage/email/accounts/${account.id}/verify`, { body: { to: admin.email }, session });
  assert.equal(verified.status, 200, JSON.stringify(verified.data));
  assert.equal(verified.data.account.verified, true);
  assert.equal(verified.data.account.verifiedTo, admin.email);
  const assigned = await call("PUT", "/manage/email/senders", { body: { tickets: account.id, accounts: null }, session: manager.session });
  assert.equal(assigned.status, 200, JSON.stringify(assigned.data));
  assert.equal(assigned.data.senders.tickets, account.id);
  assert.equal(assigned.data.senders.accounts, null);

  // E-maily skupiny „Místenky“ odejdou přes přiřazený účet (detail místenky ukazuje odesílatele).
  const t = await paidTicket();
  await call("POST", "/dev/jobs");
  const detail = (await call("GET", `/manage/tickets/${t.code}`, { session: manager.session })).data;
  assert.ok(detail.emails.length >= 2 && detail.emails.every((e) => e.sentAt && e.sender === "Místenka"), JSON.stringify(detail.emails));

  // Změna připojení zruší ověření; prázdné heslo = beze změny.
  const edited = await call("PUT", `/manage/email/accounts/${account.id}`, { body: { ...body, password: "", port: 587, encryption: "tls" }, session });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.equal(edited.data.account.verified, false);
  assert.equal(edited.data.account.hasPassword, true);
  assert.equal((await call("DELETE", `/manage/email/accounts/${account.id}`, { session })).status, 200);
  assert.equal((await call("GET", "/manage/email/accounts", { session })).data.senders.tickets, null, "smazaný účet se odebere ze skupin");
  const restored = await call("PUT", "/manage/email/senders", { body: { tickets: LAUNCH.accountId, accounts: LAUNCH.accountId }, session });
  assert.equal(restored.data.ready, true, "úklid: odesílatelé z prvního spuštění");
  await call("POST", "/dev/users/roles", { body: { email: admin.email, roles: [] } });
});

// ---------- místenka na podrevír ----------
test("podrevíry: místenka na jeden podrevír s vlastní cenou a kapacitou; jediný podrevír v prodeji se vybere sám", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const date = "2026-06-12";
  const missing = await call("POST", "/orders", { body: orderBody({ date, subdistrict: undefined }) });
  assert.equal(missing.data.code, "invalid_subdistrict", "u více podrevírů je výběr povinný");
  assert.equal((await call("POST", "/orders", { body: orderBody({ date, subdistrict: 9 }) })).data.code, "invalid_subdistrict");
  const first = await order({ date, subdistrict: 2 });
  assert.equal(first.ticket.amountDueHalere, 25000, "cena podrevíru");
  assert.deepEqual(first.ticket.subdistrict, { number: "2", label: "2 – Dolní nádrž" });
  await order({ date, subdistrict: 2 });
  const full = await call("POST", "/orders", { body: orderBody({ date, subdistrict: 2 }) });
  assert.equal(full.data.code, "sold_out", "kapacita podrevíru 2");
  const day = (await call("GET", "/reviry/revir-a/availability")).data.days.find((d) => d.date === date);
  assert.deepEqual(day.subdistricts.map((s) => [s.number, s.available]), [[1, 30 - day.subdistricts[0].taken], [2, 0]]);
  assert.equal((await order({ date, subdistrict: 1 })).ticket.subdistrict.number, "1", "podrevír 1 má místa dál");
  assert.equal((await call("GET", `/tickets/${first.ticket.code}`)).data.subdistrict.label, "2 – Dolní nádrž", "veřejná kontrola ukazuje podrevír");
  const mail = await lastEmail(first.ticket.email, "payment_instructions");
  assert.match(mail.text, /Podrevír: 2 – Dolní nádrž/);

  // Revír s jediným podrevírem v prodeji: podrevír se doplní sám.
  const manager = await managerAccount();
  const view = (await call("GET", "/manage/settings", { session: manager.session })).data;
  const revirB = view.reviry.find((r) => r.id === "revir-b");
  const single = await call("PUT", "/manage/settings/reviry/revir-b", { body: { data: { ...revirB.data, subdistrictList: [{ number: 1, name: "Jediná nádrž", priceCzk: 120, dailyCapacity: 3 }], ticketSubdistricts: [1] }, note: "Jeden podrevír" }, session: manager.session });
  assert.equal(single.status, 200, JSON.stringify(single.data));
  const auto = await order({ revirId: "revir-b", date });
  assert.deepEqual([auto.ticket.subdistrict, auto.ticket.amountDueHalere], [{ number: "1", label: "1 – Jediná nádrž" }, 12000]);
  // GPS podrevíru: kontrola rozsahu a zvýrazněné místo lovu v e-mailu (podrevír s jeho GPS).
  const withGps = (gps) => call("PUT", "/manage/settings/reviry/revir-b", { body: { data: { ...revirB.data, subdistrictList: [{ number: 1, name: "Jediná nádrž", priceCzk: 120, dailyCapacity: 3, gps }], ticketSubdistricts: [1] } }, session: manager.session });
  const badGps = await withGps({ lat: 120, lon: 18 });
  assert.equal(badGps.data.code, "invalid_settings");
  assert.match(badGps.data.error, /GPS/);
  assert.equal((await withGps({ lat: 49.5, lon: 18.25 })).status, 200);
  const gpsEmail = "gps-podrevir@example.cz";
  await paidTicket({ revirId: "revir-b", date, email: gpsEmail });
  const gpsMail = await lastEmail(gpsEmail, "ticket_issued");
  assert.match(gpsMail.html, /Mí‌sto lovu/);
  assert.match(gpsMail.html, /Podrevír 1 – Jediná nádrž/);
  assert.match(gpsMail.html, /mapy\.cz\/zakladni\?source=coor&(amp;)?id=18\.25%2C49\.5/);
  assert.match(gpsMail.text, /GPS: 49\.50000, 18\.25000/);
  assert.equal((await call("PUT", "/manage/settings/reviry/revir-b", { body: { data: revirB.data, note: "Zpět" }, session: manager.session })).status, 200);
});

test("jedna místenka na rybáře, den a podrevír (podle čísla legitimace)", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const memberId = "77000001";
  const first = await order({ memberId, date: "2026-06-13" }); // podrevír 1, rezervace čeká na platbu
  const again = await call("POST", "/orders", { body: orderBody({ memberId, date: "2026-06-13" }) });
  assert.equal(again.status, 409);
  assert.equal(again.data.code, "duplicate_ticket");
  assert.match(again.data.error, /rozpracovanou objednávku/, "u nezaplacené objednávky poradí dokončit nebo zrušit");
  assert.equal((await call("POST", "/orders", { body: orderBody({ memberId, date: "2026-06-13", subdistrict: 2 }) })).status, 201, "jiný podrevír týž den lze");
  assert.equal((await call("POST", "/orders", { body: orderBody({ memberId, date: "2026-06-12" }) })).status, 201, "stejný podrevír jiný den lze");
  // Zrušená objednávka místo neblokuje; vystavená (zaplacená) místenka ano.
  assert.equal((await call("POST", `/orders/${first.ticket.code}/cancel`, { token: first.token })).status, 200);
  const paid = await paidTicket({ memberId, date: "2026-06-13" });
  assert.ok(paid.code);
  const duplicate = await call("POST", "/orders", { body: orderBody({ memberId, date: "2026-06-13" }) });
  assert.equal(duplicate.data.code, "duplicate_ticket");
  assert.match(duplicate.data.error, /až ji odevzdáte/);
  // Jiný rybář na stejný den a podrevír koupit může.
  assert.equal((await call("POST", "/orders", { body: orderBody({ memberId: "77000002", date: "2026-06-13" }) })).status, 201);
});

test("místenky na rybáře a den: po odevzdání lze koupit další (výchozí), přepínatelné v Ceny a místa", async () => {
  await setClock("2026-06-20T08:00:00Z"); // volný den (kapacita 10. 6. je vyčerpaná jinými testy)
  const memberId = "77000011";
  const first = await paidTicket({ memberId, date: "2026-06-20" });
  assert.equal((await call("POST", "/orders", { body: orderBody({ memberId, date: "2026-06-20" }) })).data.code, "duplicate_ticket", "neodevzdaná blokuje");
  assert.equal((await call("POST", `/tickets/${first.code}/return`, { body: { noCatch: true }, token: first.token })).status, 200);
  const second = await paidTicket({ memberId, date: "2026-06-20" });
  assert.ok(second.code, "po odevzdání další místenka na týž den a podrevír");

  const { session } = await managerAccount();
  const org = (await call("GET", "/manage/settings", { session })).data.organization.data;
  assert.equal(org.salesPolicy.ticketsPerDay, "unreturned");
  const setRule = (ticketsPerDay) => call("PUT", "/manage/settings/organization", { body: { data: { ...org, salesPolicy: { ...org.salesPolicy, ticketsPerDay } } }, session });
  assert.equal((await setRule("dva")).data.code, "invalid_settings");
  assert.equal((await setRule("one")).status, 200);
  await call("POST", `/tickets/${second.code}/return`, { body: { noCatch: true }, token: second.token });
  const strict = await call("POST", "/orders", { body: orderBody({ memberId, date: "2026-06-20" }) });
  assert.equal(strict.data.code, "duplicate_ticket", "pravidlo one: ani po odevzdání");
  assert.match(strict.data.error, /jen jednu místenku/);
  assert.equal((await setRule("none")).status, 200);
  const third = await paidTicket({ memberId, date: "2026-06-20" });
  assert.equal((await call("POST", "/orders", { body: orderBody({ memberId, date: "2026-06-20" }) })).status, 201, "bez omezení i s neodevzdanou");
  assert.ok(third.code);
  await call("POST", "/manage/settings/reset", { body: { scope: "organization" }, session });
});

// ---------- hlášení chyb ----------
test("hlášení chyb: kdokoli nahlásí (popis, záznam událostí, snímek), admin dostane e-mail, řeší stav a prioritu", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const body = { description: "Po kliknutí na Zaplatit se nic nestalo.", url: "/payment.html", userAgent: "Test", viewport: "390x844", clientTime: "2026-06-10T08:00:00Z",
    log: [{ at: "2026-06-10T07:59:58Z", type: "api", message: "POST /orders → 500 error", page: "/" }], screenshot: png };
  for (const [overrides, code] of [[{ description: "krátké", screenshot: null }, "invalid_description"], [{ description: "x".repeat(251) }, "invalid_description"], [{ screenshot: "data:text/html;base64,PGI+" }, "invalid_screenshot"], [{ contactEmail: "x" }, "invalid_email"]]) {
    assert.equal((await call("POST", "/bug-reports", { body: { ...body, ...overrides } })).data.code, code, JSON.stringify(overrides));
  }
  // Se snímkem obrazovky může být popis krátký i prázdný.
  assert.equal((await call("POST", "/bug-reports", { body: { ...body, description: "" } })).status, 201, "jen snímek bez popisu");
  const sent = await call("POST", "/bug-reports", { body: { ...body, contactEmail: "Rybar@Example.cz" } });
  assert.equal(sent.status, 201, JSON.stringify(sent.data));
  assert.ok(await lastEmail(ROOT.email, "bug_report"), "e-mail adminovi");

  const manager = await managerAccount();
  assert.equal((await call("GET", "/manage/bug-reports", { session: manager.session })).status, 403, "jen admin");
  const admin = {};
  await setClock(new Date(T0 + 150_000).toISOString());
  assert.equal((await call("POST", "/auth/login", { body: { email: ROOT.email, password: ROOT.password, otp: totp(ROOT.secret, T0 + 150_000) }, session: admin })).status, 200);
  await setClock("2026-06-10T08:00:00Z");
  const list = (await call("GET", "/manage/bug-reports", { session: admin })).data;
  const row = list.reports.find((r) => r.id === sent.data.id);
  assert.deepEqual([row.status, row.priority, row.hasScreenshot, row.contactEmail, list.github.configured], ["new", "normal", true, "rybar@example.cz", false]);
  assert.ok(!("screenshot" in row) && !("log" in row), "seznam bez snímku a záznamu");
  const detail = (await call("GET", `/manage/bug-reports/${row.id}`, { session: admin })).data.report;
  assert.deepEqual([detail.screenshot, detail.log[0].message, detail.viewport], [png, "POST /orders → 500 error", "390x844"]);
  assert.equal((await call("PATCH", `/manage/bug-reports/${row.id}`, { body: { priority: "urgent" }, session: admin })).data.code, "invalid_priority");
  assert.equal((await call("PATCH", `/manage/bug-reports/${row.id}`, { body: { githubUrl: "https://example.cz/1" }, session: admin })).data.code, "invalid_github_url");
  const updated = (await call("PATCH", `/manage/bug-reports/${row.id}`, { body: { status: "resolved", priority: "high", note: "Opraveno v 1.0.1", githubUrl: "https://github.com/mo/mistenka/issues/7" }, session: admin })).data.report;
  assert.deepEqual([updated.status, updated.priority, updated.note, updated.githubUrl, Boolean(updated.resolvedAt)], ["resolved", "high", "Opraveno v 1.0.1", "https://github.com/mo/mistenka/issues/7", true]);
  assert.equal((await call("GET", "/manage/bug-reports?status=resolved", { session: admin })).data.counts.resolved, 1);
  assert.equal((await call("POST", `/manage/bug-reports/${row.id}/github`, { session: admin })).data.code, "github_not_configured");
});

// ---------- pozvání správce ----------
test("pozvání správce: admin pozve správce, účet jen pro správu, heslo z odkazu", async () => {
  await setClock(new Date(T0 + 180_000).toISOString());
  const session = {};
  assert.equal((await call("POST", "/auth/login", { body: { email: ROOT.email, password: ROOT.password, otp: totp(ROOT.secret, T0 + 180_000) }, session })).status, 200);
  await setClock("2026-06-10T08:00:00Z");
  const member = await verifiedAccount();
  assert.equal((await call("POST", "/manage/users", { body: { email: "x@example.cz", firstName: "A", lastName: "B", roles: ["warden"] }, session })).data.code, "invalid_roles");
  assert.equal((await call("POST", "/manage/users", { body: { email: member.email, firstName: "A", lastName: "B", roles: ["manager"] }, session })).data.code, "email_taken");
  const invited = await call("POST", "/manage/users", { body: { email: "spravce@example.cz", firstName: "Sára", lastName: "Správcová", roles: ["manager"] }, session });
  assert.equal(invited.status, 201, JSON.stringify(invited.data));
  assert.deepEqual(invited.data.user.roles, ["member", "manager"]);
  const managerSession = {};
  const accepted = await call("POST", "/auth/password-reset/confirm", { body: { token: await linkToken("spravce@example.cz", "staff_invite", "invite"), password: "spravce-heslo" }, session: managerSession });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  assert.equal(accepted.data.user.staffOnly, true);
  assert.equal((await call("POST", "/manage/users", { body: { email: "dalsi@example.cz", firstName: "C", lastName: "D", roles: ["manager"] }, session: managerSession })).data.code, "forbidden_role", "zvát smí jen admin");
  // Správce nemusí mít rybářské údaje, běžný uživatel ano.
  assert.equal((await call("PATCH", "/me", { body: { firstName: "Sára", memberId: "", birthDate: "" }, session: managerSession })).status, 200);
  const withFisher = await call("PATCH", "/me", { body: { memberId: "6100 0001", birthDate: "1980-01-01" }, session: managerSession });
  assert.equal(withFisher.data.user.staffOnly, false, "správce si může rybářské údaje doplnit");
  assert.equal((await call("PATCH", "/me", { body: { memberId: "" }, session: member.session })).data.code, "invalid_member_id");
});

test("testovací režim: oddělená databáze (provozní místenky v testu nejsou a naopak), VS na 9, oddělené platby (cizí VS nejsou nespárované), jen admin s 2FA", async () => {
  const t0 = Date.parse("2026-06-10T10:00:00Z");
  await setClock(new Date(t0).toISOString());
  const admin = await verifiedAccount();
  await call("POST", "/dev/users/roles", { body: { email: admin.email, roles: ["admin"] } });
  const secret = await enableTwoFactor(admin.session, t0 + 30_000);
  const session = admin.session;
  let step = 1;
  const otp = async () => { step += 1; const at = t0 + step * 30_000; await setClock(new Date(at).toISOString()); return totp(secret, at); };
  const mode = (body) => call("PUT", "/manage/test-mode", { body, session });

  const prodTicket = await paidTicket({ date: "2026-06-12" });
  assert.equal((await call("GET", "/manage/test-mode")).status, 401, "jen přihlášený admin");
  const initial = (await call("GET", "/manage/test-mode", { session })).data;
  assert.equal(initial.enabled, false);
  assert.equal(initial.locked, false);
  assert.equal((await mode({ enabled: true })).data.code, "otp_required");
  assert.equal((await mode({ enabled: true, payments: "kreditka", otp: await otp() })).data.code, "invalid_payments");

  const on = await mode({ enabled: true, payments: "fake", otp: await otp() });
  assert.equal(on.status, 200, JSON.stringify(on.data));
  assert.equal(on.data.enabled, true);
  assert.ok(on.data.seededAt, "testovací databáze vznikla");
  assert.equal((await call("GET", "/config")).data.testMode, true);
  assert.equal((await call("GET", "/auth/me", { session })).data.user.email, admin.email, "admin zůstane přihlášený");
  assert.equal((await call("GET", `/tickets/${prodTicket.code}`)).status, 404, "provozní místenka v testu není");

  const testOrder = await order({ date: "2026-06-12" });
  assert.match(testOrder.ticket.payment.variableSymbol, /^9\d{9}$/, "testovací VS začíná 9");
  assert.equal((await pay({ code: testOrder.ticket.code })).data.result, "matched", "simulovaná platba v testu");
  assert.notEqual((await call("GET", `/tickets/${testOrder.ticket.code}`)).data.state, "pending_payment", "místenka v testu vystavena");

  // Ostré platby v testu: test stahuje sám (vlastní token a účet; ve vývoji vlastní falešná banka), provoz nic nepředává.
  const fio = await mode({ payments: "fio", otp: await otp() });
  assert.equal(fio.status, 200, JSON.stringify(fio.data));
  assert.equal(fio.data.payments, "fio");
  const fioOrder = await order({ date: "2026-06-12" });
  assert.match(fioOrder.ticket.payment.variableSymbol, /^9\d{9}$/);
  assert.equal((await pay({ code: fioOrder.ticket.code })).data.result, "matched", "platbu zpracoval test sám");
  assert.notEqual((await call("GET", `/tickets/${fioOrder.ticket.code}`)).data.state, "pending_payment", "místenka v testu vystavena");
  // Stejný účet, dva tokeny: provozní platba (VS 1…–8…) v testu není nespárovaná.
  assert.equal((await pay({ variableSymbol: "1234567890", amountHalere: 10000 })).data.result, "other_environment");
  assert.ok(!(await call("GET", "/manage/payments", { session })).data.payments.some((p) => p.variableSymbol === "1234567890"), "cizí platba není mezi nespárovanými");

  const off = await mode({ enabled: false, otp: await otp() });
  assert.equal(off.data.enabled, false);
  assert.equal((await call("GET", "/config")).data.testMode, false);
  assert.equal((await call("GET", `/tickets/${prodTicket.code}`)).status, 200, "provozní místenka zase vidět");
  assert.equal((await call("GET", `/tickets/${testOrder.ticket.code}`)).status, 404, "testovací místenka v provozu není");
  const prodOrder = await order({ date: "2026-06-12" });
  assert.doesNotMatch(prodOrder.ticket.payment.variableSymbol, /^9/, "provozní VS nezačíná 9");
  assert.equal((await pay({ variableSymbol: "9123456789", amountHalere: 10000 })).data.result, "other_environment", "testovací platba v provozu není nespárovaná");
  assert.ok(!(await call("GET", "/manage/payments", { session })).data.payments.some((p) => p.variableSymbol === "9123456789"));
  assert.equal((await pay({ variableSymbol: "7777", amountHalere: 10000 })).data.result, "unmatched", "jiný VS zůstává k ručnímu vyřízení");
  assert.ok((await call("GET", "/manage/payments", { session })).data.payments.some((p) => p.variableSymbol === "7777"), "nespárovaná platba v seznamu je");
  assert.ok((await call("GET", "/manage/audit?action=test_mode_enabled", { session })).data.events.length >= 1, "audit zapnutí");
  const notice = await lastEmail(admin.email, "test_mode_changed");
  assert.ok(notice && /testovací režim/i.test(notice.subject), "e-mail adminům");

  // Opětovné zapnutí použije stávající testovací data; obnova z provozu je smaže.
  await mode({ enabled: true, payments: "fake", otp: await otp() });
  assert.equal((await call("GET", `/tickets/${testOrder.ticket.code}`)).status, 200, "testovací data zůstala");
  const reset = await call("POST", "/manage/test-mode/reset", { body: { otp: await otp() }, session });
  assert.equal(reset.status, 200, JSON.stringify(reset.data));
  assert.equal((await call("GET", `/tickets/${testOrder.ticket.code}`)).status, 404, "obnova z provozu smaže testovací místenky");
  assert.equal((await mode({ enabled: false, otp: await otp() })).data.enabled, false);

  await call("POST", "/dev/users/roles", { body: { email: admin.email, roles: [] } });
  await setClock("2026-06-10T08:00:00Z");
});

test("token Fio v portálu: jen admin s 2FA, server ho nevrací, audit a e-mail adminům, smazání; v testovacím režimu platí provozní", async () => {
  const t0 = Date.parse("2026-06-10T11:00:00Z");
  await setClock(new Date(t0).toISOString());
  const admin = await verifiedAccount();
  await call("POST", "/dev/users/roles", { body: { email: admin.email, roles: ["admin"] } });
  const secret = await enableTwoFactor(admin.session, t0 + 30_000);
  const session = admin.session;
  let step = 1;
  const otp = async () => { step += 1; const at = t0 + step * 30_000; await setClock(new Date(at).toISOString()); return totp(secret, at); };
  const put = (body) => call("PUT", "/manage/settings/fio-token", { body, session });
  const TOKEN = "Fio0Token0Jen0Pro0Cteni0" + "x".repeat(20);

  assert.equal((await call("GET", "/manage/settings/fio-token")).status, 401);
  const initial = (await call("GET", "/manage/settings/fio-token", { session })).data;
  assert.equal(initial.configured, false);
  assert.equal((await put({ token: TOKEN })).data.code, "otp_required");
  assert.equal((await put({ token: "kratky", otp: await otp() })).data.code, "invalid_fio_token");
  const saved = await put({ token: TOKEN, otp: await otp() });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.configured, true);
  assert.equal(saved.data.source, "portal");
  assert.ok(saved.data.updatedBy);
  const status = await call("GET", "/manage/settings/fio-token", { session });
  assert.ok(!JSON.stringify(status.data).includes(TOKEN) && !JSON.stringify(saved.data).includes(TOKEN), "token se nevrací");
  assert.ok((await call("GET", "/manage/audit?action=fio_token_changed", { session })).data.events.length >= 1);
  const mail = await lastEmail(admin.email, "payment_settings_changed");
  assert.ok(mail && /Token Fio/.test(mail.text) && !mail.text.includes(TOKEN), "e-mail adminům bez tokenu");

  // V testovacím režimu: token je nastavení instalace (provoz), testovací databáze ho nemá.
  assert.equal((await call("PUT", "/manage/test-mode", { body: { enabled: true, payments: "fake", otp: await otp() }, session })).status, 200);
  const inTest = (await call("GET", "/manage/settings/fio-token", { session })).data;
  assert.deepEqual([inTest.configured, inTest.test?.payments], [false, "fake"], "v testu se ukazuje token testu (zatím není), ne provozní");
  // Bankovní spojení testu je oddělené: v testovacím režimu se ukazuje a mění jen token testu (jiný než provozní).
  const TEST_TOKEN = "Fio0Token0Pro0Test0" + "y".repeat(24);
  assert.equal((await put({ token: TOKEN, otp: await otp() })).data.code, "fio_token_same", "stejný token jako provoz se odmítne");
  const ownSaved = await put({ token: TEST_TOKEN, otp: await otp() });
  assert.equal(ownSaved.status, 200, JSON.stringify(ownSaved.data));
  assert.deepEqual([ownSaved.data.configured, ownSaved.data.test.sameAsProduction], [true, false]);
  assert.ok(!JSON.stringify(ownSaved.data).includes(TEST_TOKEN), "token testu se nevrací");
  const noToken = async () => (await call("GET", "/manage/health", { session })).data.issues.some((i) => i.section === "bank" && /Testovací režim nemá token Fio/.test(i.message));
  assert.equal((await call("PUT", "/manage/test-mode", { body: { payments: "fio", otp: await otp() }, session })).status, 200);
  assert.equal(await noToken(), false, "ostré platby v testu s vlastním tokenem");
  assert.equal((await put({ token: "", otp: await otp() })).data.configured, false);
  assert.equal(await noToken(), true, "bez tokenu testu se ostré platby nestáhnou");
  assert.equal((await call("PUT", "/manage/test-mode", { body: { enabled: false, payments: "fake", otp: await otp() }, session })).data.enabled, false);
  const backInProd = (await call("GET", "/manage/settings/fio-token", { session })).data;
  assert.deepEqual([backInProd.configured, backInProd.test], [true, null], "provozní token se testem nezměnil");

  const removed = await put({ token: "", otp: await otp() });
  assert.equal(removed.data.configured, false);
  assert.ok((await call("GET", "/manage/audit?action=fio_token_removed", { session })).data.events.length >= 1);
  await call("POST", "/dev/users/roles", { body: { email: admin.email, roles: [] } });
  await setClock("2026-06-10T08:00:00Z");
});

test("novinky o zarybnění: odběr v účtu, oznámení po 15 minutách jedním e-mailem bez interních údajů, odhlášení odkazem", async () => {
  await setClock("2026-08-10T08:00:00Z");
  const fan = await verifiedAccount({ newsletter: true });
  assert.equal(fan.user.newsletter, true, "odběr zapnutý při registraci");
  const other = await verifiedAccount();
  assert.equal(other.user.newsletter, false);
  assert.equal((await call("PATCH", "/me", { body: { newsletter: true }, session: other.session })).data.user.newsletter, true);
  assert.equal((await call("PATCH", "/me", { body: { newsletter: false }, session: other.session })).data.user.newsletter, false);
  const manager = await managerAccount();
  const session = manager.session;
  const org = (await call("GET", "/manage/settings", { session })).data.organization.data;
  assert.equal(org.stockingPolicy.notifyAnglers, false, "výchozí vypnuto");
  const policy = (notifyAnglers) => call("PUT", "/manage/settings/organization", { body: { data: { ...org, stockingPolicy: { notifyAnglers } }, note: "Zarybnění" }, session });
  assert.equal((await policy("ano")).data.code, "invalid_settings");
  assert.equal((await policy(true)).status, 200);
  assert.ok((await call("GET", "/manage/health", { session })).data.issues.some((i) => i.section === "stocking"), "bez odesílatele Newsletteru výstraha u Zarybnění");
  assert.equal((await call("GET", "/manage/stocking", { session })).data.newsletter.subscribers >= 1, true);
  const add = (body) => call("POST", "/manage/stocking", { body: { revirId: "revir-a", ...body }, session });
  assert.equal((await add({ date: "2026-08-10", species: "kapr", ageClass: "2", kg: 50, pieces: 120, costCzk: 9876, supplier: "Tajný dodavatel", note: "interní poznámka" })).status, 201);
  await add({ date: "2026-08-09", species: "štika", pieces: 40 });
  await add({ date: "2026-09-01", species: "amur", kg: 30, planned: true });
  await add({ date: "2026-07-01", species: "lín", kg: 10 }); // starší než 14 dní – dopsaná evidence
  const news = async (to) => (await call("GET", `/dev/outbox?to=${encodeURIComponent(to)}`)).data.emails.filter((m) => m.kind === "stocking_news");
  await call("POST", "/dev/jobs");
  assert.equal((await news(fan.email)).length, 0, "prvních 15 minut se čeká");
  await setClock("2026-08-10T08:16:00Z");
  await call("POST", "/dev/jobs");
  const [mail] = await news(fan.email);
  assert.ok(mail, "odběratel dostal oznámení");
  assert.match(mail.subject, /Zarybnění: Testovací revír A – štika obecná, kapr obecný$/, "druhy podle data nasazení");
  assert.match(mail.text, /2 \(dvouletá\) – 50 kg · 120 ks/);
  assert.match(mail.text, /40 ks/);
  for (const hidden of ["Tajný dodavatel", "interní poznámka", "98,76", "9876", "amur", "lín"]) assert.ok(!mail.text.includes(hidden) && !mail.html.includes(hidden), `v e-mailu není „${hidden}“`);
  assert.equal((await news(other.email)).length, 0, "bez odběru nic");
  await call("POST", "/dev/jobs");
  assert.equal((await news(fan.email)).length, 1, "oznámení jen jednou");
  // Úprava oznámeného záznamu už nic neposílá.
  const kapr = (await call("GET", "/manage/stocking?year=2026", { session })).data.stocking.find((s) => s.note === "interní poznámka");
  await call("PUT", `/manage/stocking/${kapr.id}`, { body: { revirId: "revir-a", date: "2026-08-10", species: "kapr", kg: 55 }, session });
  await setClock("2026-08-10T08:40:00Z");
  await call("POST", "/dev/jobs");
  assert.equal((await news(fan.email)).length, 1, "úprava už oznámeného záznamu se znovu neposílá");
  // Odhlášení odkazem z e-mailu (bez přihlášení).
  const token = await linkToken(fan.email, "stocking_news", "newsletter-off");
  assert.equal((await call("POST", "/newsletter/unsubscribe", { body: { token: "x" } })).data.code, "invalid_token");
  assert.equal((await call("POST", "/newsletter/unsubscribe", { body: { token } })).data.unsubscribed, true);
  assert.equal((await call("GET", "/auth/me", { session: fan.session })).data.user.newsletter, false);
  // Vypnuté informování: nové zarybnění se neoznámí ani po zapnutí odběru.
  await call("PATCH", "/me", { body: { newsletter: true }, session: fan.session });
  assert.equal((await policy(false)).status, 200);
  await add({ date: "2026-08-10", species: "candát", pieces: 10 });
  await setClock("2026-08-10T09:00:00Z");
  await call("POST", "/dev/jobs");
  assert.equal((await news(fan.email)).length, 1, "při vypnutém informování nic nového");
  assert.ok(!(await call("GET", "/manage/health", { session })).data.issues.some((i) => i.section === "stocking"));
  await call("PATCH", "/me", { body: { newsletter: false }, session: fan.session });
});

test("novinky o sezoně: otevření, předčasné uzavření, mimořádné uzavření a jeho zrušení po 15 minutách odběratelům", async () => {
  const T = Date.parse("2026-09-01T08:00:00Z");
  const at = (minutes) => setClock(new Date(T + minutes * 60000).toISOString());
  await at(0);
  const fan = await verifiedAccount({ newsletter: true });
  const { session } = await managerAccount();
  const org = (await call("GET", "/manage/settings", { session })).data.organization.data;
  assert.equal(org.seasonPolicy.notifyAnglers, false, "výchozí vypnuto");
  const policy = (notifyAnglers) => call("PUT", "/manage/settings/organization", { body: { data: { ...org, seasonPolicy: { notifyAnglers } }, note: "Sezona" }, session });
  assert.equal((await policy("ano")).data.code, "invalid_settings");
  assert.equal((await policy(true)).status, 200);
  assert.ok((await call("GET", "/manage/health", { session })).data.issues.some((i) => i.section === "seasons" && /Newsletter/.test(i.message)), "bez odesílatele Newsletteru výstraha");
  const news = async () => (await call("GET", `/dev/outbox?to=${encodeURIComponent(fan.email)}`)).data.emails.filter((m) => m.kind === "season_news");
  const season = (await call("POST", "/manage/seasons", { body: { name: "Sezona novinek", revirId: "revir-a", opensOn: "2026-09-01", closesOn: "2026-12-31" }, session })).data.season;
  const closure = (await call("POST", "/manage/closures", { body: { revirId: "revir-a", dateFrom: "2026-09-05", dateTo: "2026-09-06", reason: "Výlov rybníka" }, session })).data.closure;
  const typo = (await call("POST", "/manage/closures", { body: { revirId: "revir-a", dateFrom: "2026-09-07", reason: "Překlep" }, session })).data.closure;
  await call("DELETE", `/manage/closures/${typo.id}`, { session });
  await call("POST", "/dev/jobs");
  assert.equal((await news()).length, 0, "prvních 15 minut se čeká");
  await at(16);
  await call("POST", "/dev/jobs");
  const [first] = await news();
  assert.ok(first, "odběratel dostal oznámení");
  assert.match(first.subject, /Mimořádné uzavření revíru: Testovací revír A a další novinky$/);
  assert.match(first.text, /Otevřena sezona: Sezona novinek · Testovací revír A · od 1\. září 2026 do 31\. prosince 2026/);
  assert.match(first.text, /Mimořádné uzavření revíru: Testovací revír A · 5\. září 2026 – 6\. září 2026 · Výlov rybníka/);
  assert.ok(!first.text.includes("Překlep") && !first.text.includes("Zrušeno"), "smazané před oznámením se neposílá");
  await call("POST", "/dev/jobs");
  assert.equal((await news()).length, 1, "každá událost jen jednou");
  // Zrušení oznámeného uzavření.
  await call("DELETE", `/manage/closures/${closure.id}`, { session });
  await at(32);
  await call("POST", "/dev/jobs");
  assert.match((await news())[0].text, /Zrušeno mimořádné uzavření: Testovací revír A · 5\. září 2026 – 6\. září 2026 – revír je v těchto dnech znovu otevřený/);
  // Předčasné uzavření sezony se oznámí hned, po skončení se už nic dalšího neposílá.
  assert.equal((await call("POST", `/manage/seasons/${season.id}/close`, { body: { from: "2026-09-20" }, session })).status, 200);
  await at(48);
  await call("POST", "/dev/jobs");
  assert.match((await news())[0].text, /Sezona končí: Sezona novinek · Testovací revír A · poslední den lovu 19\. září 2026/);
  await setClock("2026-09-21T08:00:00Z");
  await call("POST", "/dev/jobs");
  assert.equal((await news()).length, 3, "konec po oznámeném uzavření se znovu neposílá");
  // Vypnuté informování: nic nového.
  assert.equal((await policy(false)).status, 200);
  const later = (await call("POST", "/manage/closures", { body: { revirId: "revir-a", dateFrom: "2026-09-25", reason: "Závody" }, session })).data.closure;
  await setClock("2026-09-21T08:20:00Z");
  await call("POST", "/dev/jobs");
  assert.equal((await news()).length, 3, "při vypnutém informování nic");
  await call("DELETE", `/manage/closures/${later.id}`, { session });
  await call("DELETE", `/manage/seasons/${season.id}`, { session });
  await call("PATCH", "/me", { body: { newsletter: false }, session: fan.session });
});

test("pozvánka k odběru novinek: jen admin s 2FA a odesílatelem Newsletteru, jednou za půl roku, odběr až potvrzením", async () => {
  const T = Date.parse("2026-08-11T08:00:00Z");
  await setClock(new Date(T).toISOString());
  const admin = await verifiedAccount();
  await call("POST", "/dev/users/roles", { body: { email: admin.email, roles: ["admin"] } });
  const secret = await enableTwoFactor(admin.session, T + 30000);
  const session = admin.session;
  const manager = await managerAccount();
  assert.equal((await call("GET", "/manage/newsletter", { session: manager.session })).data.code, "forbidden_role");
  const invited = await verifiedAccount();
  const invite = async (atMs) => { await setClock(new Date(atMs).toISOString()); return call("POST", "/manage/newsletter/invite", { body: { otp: totp(secret, atMs) }, session }); };
  await call("PUT", "/manage/email/senders", { body: { newsletter: null }, session });
  assert.equal((await call("GET", "/manage/newsletter", { session })).data.senderReady, false);
  assert.equal((await invite(T + 60000)).data.code, "newsletter_sender_missing");
  assert.equal((await call("POST", "/manage/newsletter/invite", { body: { otp: "000000" }, session })).data.code, "invalid_otp");
  assert.equal((await call("PUT", "/manage/email/senders", { body: { newsletter: LAUNCH.accountId }, session })).status, 200);
  const before = (await call("GET", "/manage/newsletter", { session })).data;
  assert.ok(before.senderReady && before.candidates >= 1 && before.lastInvite === null);
  const sent = await invite(T + 120000);
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  assert.equal(sent.data.queued, before.candidates);
  assert.equal(sent.data.lastInvite.count, before.candidates);
  const mail = await lastEmail(invited.email, "newsletter_invite");
  assert.ok(mail && /Zapnout novinky/.test(mail.text), "pozvánka odešla");
  assert.equal((await call("GET", "/auth/me", { session: invited.session })).data.user.newsletter, false, "pozvánka sama odběr nezapne");
  assert.equal((await invite(T + 180000)).data.code, "invite_too_soon");
  const token = await linkToken(invited.email, "newsletter_invite", "newsletter-on");
  assert.equal((await call("POST", "/newsletter/subscribe", { body: { token: "kratky" } })).data.code, "invalid_token");
  assert.equal((await call("POST", "/newsletter/subscribe", { body: { token } })).data.subscribed, true);
  assert.equal((await call("GET", "/auth/me", { session: invited.session })).data.user.newsletter, true, "odběr zapnutý potvrzením");
  const after = (await call("GET", "/manage/newsletter", { session })).data;
  assert.equal(after.subscribers, before.subscribers + 1);
  assert.ok((await call("GET", "/manage/audit?action=newsletter_invite_sent", { session })).data.events.length >= 1);
  await call("PATCH", "/me", { body: { newsletter: false }, session: invited.session });
  await call("PUT", "/manage/email/senders", { body: { newsletter: null }, session });
  await call("POST", "/dev/users/roles", { body: { email: admin.email, roles: [] } });
});

test("stránkování seznamů správy: limit, offset a total", async () => {
  await setClock("2026-06-10T10:30:00Z");
  const admin = await verifiedAccount();
  await call("POST", "/dev/users/roles", { body: { email: admin.email, roles: ["admin"] } });
  await enableTwoFactor(admin.session, Date.parse("2026-06-10T10:30:30Z"));
  await setClock("2026-06-10T10:30:00Z");
  const session = admin.session;
  await call("POST", "/manage/vouchers", { body: { count: 5, note: "Stránkování" }, session });
  const get = async (path, query = {}) => (await call("GET", `${path}${Object.entries(query).map(([k, v], i) => `${i || path.includes("?") ? "&" : "?"}${k}=${v}`).join("")}`, { session })).data;
  for (const [path, key] of [["/manage/users", "users"], ["/manage/users?role=member", "users"], ["/manage/audit", "events"], ["/manage/payments?state=all", "payments"], ["/manage/payments", "payments"], ["/manage/vouchers", "vouchers"],
    ["/manage/blocks", "blocks"], ["/manage/violations", "violations"], ["/manage/notifications", "notifications"], ["/manage/bug-reports", "reports"], ["/manage/bug-reports?status=new", "reports"], ["/manage/tickets", "tickets"]]) {
    const id = (x) => x.id ?? x.code;
    const whole = await get(path);
    assert.ok(Number.isInteger(whole.total) && whole.total >= whole[key].length, `${path}: total ${whole.total}`);
    const first = await get(path, { limit: 2 });
    const second = await get(path, { limit: 2, offset: 2 });
    assert.equal(first.total, whole.total, path);
    assert.deepEqual([...first[key], ...second[key]].map(id), whole[key].slice(0, 4).map(id), `${path}: stránky navazují`);
    const beyond = await get(path, { limit: 2, offset: whole.total });
    assert.deepEqual([beyond.total, beyond[key].length], [whole.total, 0], `${path}: za koncem`);
    assert.equal((await get(path, { limit: "x", offset: "-1.5" }))[key].length, whole[key].length, `${path}: neplatné hodnoty = výchozí`);
  }
  const open = await get("/manage/notifications", { state: "open", limit: 1 });
  assert.equal(open.total, open.pending);
  assert.ok(open.notifications.every((n) => n.status === "pending"));
  await call("POST", "/dev/users/roles", { body: { email: admin.email, roles: [] } });
});

test("podklad mapy: klíč Mapy.com v portálu (jen admin), veřejná konfigurace, smazání = OpenStreetMap, audit", async () => {
  await setClock("2026-06-10T11:00:00Z");
  const admin = await verifiedAccount();
  await call("POST", "/dev/users/roles", { body: { email: admin.email, roles: ["admin"] } });
  await enableTwoFactor(admin.session, Date.parse("2026-06-10T11:00:30Z"));
  await setClock("2026-06-10T11:00:00Z");
  const session = admin.session;
  assert.equal((await call("GET", "/manage/settings/mapy")).status, 401);
  const manager = await managerAccount();
  assert.equal((await call("GET", "/manage/settings/mapy", { session: manager.session })).data.code, "forbidden_role");
  assert.equal((await call("PUT", "/manage/settings/mapy", { body: { apiKey: "x".repeat(20) }, session: manager.session })).data.code, "forbidden_role");
  const before = (await call("GET", "/manage/settings/mapy", { session })).data;
  assert.deepEqual([before.provider, before.source], ["osm", null]);
  assert.deepEqual((await call("GET", "/config")).data.mapTiles, { provider: "osm" });
  assert.equal((await call("PUT", "/manage/settings/mapy", { body: { apiKey: "kratky" }, session })).data.code, "invalid_mapy_key");
  assert.equal((await call("PUT", "/manage/settings/mapy", { body: { apiKey: "klic s mezerou 12345" }, session })).data.code, "invalid_mapy_key");
  const KEY = "Ab3_dE-fGhIjKlMnOpQrStUvWxYz0123456789";
  const saved = await call("PUT", "/manage/settings/mapy", { body: { apiKey: ` ${KEY} ` }, session });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.deepEqual([saved.data.provider, saved.data.source, saved.data.apiKey], ["mapy", "portal", KEY]);
  assert.ok(saved.data.updatedBy);
  assert.deepEqual((await call("GET", "/config")).data.mapTiles, { provider: "mapy", apiKey: KEY });
  const removed = await call("PUT", "/manage/settings/mapy", { body: { apiKey: "" }, session });
  assert.deepEqual([removed.data.provider, removed.data.source], ["osm", null]);
  assert.deepEqual((await call("GET", "/config")).data.mapTiles, { provider: "osm" });
  const audit = (await call("GET", "/manage/audit?limit=20", { session })).data.events.map((e) => e.action);
  assert.ok(audit.includes("mapy_key_changed") && audit.includes("mapy_key_removed"), audit.join(","));
});

test("napojení na GitHub v portálu: jen admin s 2FA, token se nevrací, změna repozitáře, audit, smazání; výstrahy v menu", async () => {
  const t0 = Date.parse("2026-06-10T11:00:00Z");
  await setClock(new Date(t0).toISOString());
  const admin = await verifiedAccount();
  await call("POST", "/dev/users/roles", { body: { email: admin.email, roles: ["admin"] } });
  const secret = await enableTwoFactor(admin.session, t0 + 30_000);
  const session = admin.session;
  let step = 1;
  const otp = async () => { step += 1; const at = t0 + step * 30_000; await setClock(new Date(at).toISOString()); return totp(secret, at); };
  const put = (body) => call("PUT", "/manage/settings/github", { body, session });
  const TOKEN = "github_pat_" + "A1b2".repeat(10);

  assert.equal((await call("GET", "/manage/settings/github")).status, 401);
  const manager = await managerAccount();
  assert.equal((await call("GET", "/manage/settings/github", { session: manager.session })).data.code, "forbidden_role");
  const initialGh = (await call("GET", "/manage/settings/github", { session })).data;
  assert.deepEqual([initialGh.configured, initialGh.repo], [false, "sgtkingo/Mistenka"], "výchozí repozitář projektu");
  assert.equal((await put({ token: TOKEN, repo: "mo/mistenka" })).data.code, "otp_required");
  assert.equal((await put({ token: TOKEN, repo: "neni repozitar", otp: await otp() })).data.code, "invalid_github_repo");
  assert.equal((await put({ token: "kratky", repo: "mo/mistenka", otp: await otp() })).data.code, "invalid_github_token");
  assert.equal((await put({ repo: "mo/mistenka", otp: await otp() })).data.code, "invalid_github_token", "bez uloženého tokenu je token povinný");
  const saved = await put({ token: TOKEN, repo: "https://github.com/mo/mistenka.git", otp: await otp() });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.deepEqual([saved.data.configured, saved.data.source, saved.data.repo], [true, "portal", "mo/mistenka"]);
  const status = await call("GET", "/manage/settings/github", { session });
  assert.ok(!JSON.stringify(status.data).includes(TOKEN) && !JSON.stringify(saved.data).includes(TOKEN), "token se nevrací");
  assert.deepEqual((await call("GET", "/manage/bug-reports", { session })).data.github, { configured: true, repo: "mo/mistenka" });
  assert.equal((await put({ repo: "", otp: await otp() })).data.repo, "sgtkingo/Mistenka", "prázdný repozitář = výchozí");
  const moved = await put({ repo: "mo/jiny-repozitar", otp: await otp() });
  assert.deepEqual([moved.data.configured, moved.data.repo], [true, "mo/jiny-repozitar"], "změna repozitáře s uloženým tokenem");
  assert.ok((await call("GET", "/manage/audit?action=github_token_changed", { session })).data.events.length >= 2);
  // V testovacím režimu platí provozní nastavení.
  assert.equal((await call("PUT", "/manage/test-mode", { body: { enabled: true, payments: "fake", otp: await otp() }, session })).status, 200);
  const inTest = await call("GET", "/manage/bug-reports", { session });
  assert.equal(inTest.data.github?.configured, true, JSON.stringify(inTest));
  assert.equal((await call("PUT", "/manage/test-mode", { body: { enabled: false, otp: await otp() }, session })).data.enabled, false);
  const removed = await put({ remove: true, otp: await otp() });
  assert.equal(removed.data.configured, false);
  assert.equal((await call("GET", "/manage/bug-reports", { session })).data.github.configured, false);
  assert.ok((await call("GET", "/manage/audit?action=github_token_removed", { session })).data.events.length >= 1);

  // Výstrahy v menu: správce jen své sekce, admin i sekce Admin.
  const member = await verifiedAccount();
  assert.equal((await call("GET", "/manage/health", { session: member.session })).data.code, "forbidden_role");
  const forManager = (await call("GET", "/manage/health", { session: manager.session })).data.issues;
  assert.ok(Array.isArray(forManager) && forManager.every((i) => typeof i.section === "string" && typeof i.message === "string"));
  assert.ok(!forManager.some((i) => ["email", "bank", "bugs"].includes(i.section)), "správce nevidí sekce Admin");
  const forAdmin = (await call("GET", "/manage/health", { session })).data.issues;
  // Verze aplikace jen pro portál, ne ve veřejné konfiguraci.
  assert.match((await call("GET", "/manage/health", { session: manager.session })).data.version, /^\d+\.\d+\.\d+$/);
  assert.equal((await call("GET", "/config")).data.version, undefined);
  assert.ok(forAdmin.length >= forManager.length);
  await call("POST", "/dev/users/roles", { body: { email: admin.email, roles: [] } });
  await setClock("2026-06-10T08:00:00Z");
});

test("PDF místenky: A5 s kódem a poznámkou o dokladu, jen vystavená a jen držitel; příloha e-mailu s vystavenou místenkou", async () => {
  await setClock("2026-06-10T08:00:00Z");
  const { token, ticket } = await order({ date: "2026-06-12" });
  const pdf = async (code, headers = {}) => {
    const response = await fetch(url(`/orders/${code}/pdf`), { headers });
    return { status: response.status, type: response.headers.get("content-type") || "", buf: Buffer.from(await response.arrayBuffer()) };
  };
  assert.equal((await pdf(ticket.code, { "X-Mistenka-Token": token })).status, 409, "nezaplacená místenka PDF nemá");
  assert.equal((await call("GET", `/orders/${ticket.code}`, { token })).data.receipt, null, "poznámka o dokladu až po vystavení");
  assert.equal((await pay({ code: ticket.code })).data.result, "matched");
  assert.equal((await pdf(ticket.code)).status, 403, "PDF jen pro držitele");
  const file = await pdf(ticket.code, { "X-Mistenka-Token": token });
  assert.equal(file.status, 200, file.buf.toString().slice(0, 200));
  assert.match(file.type, /application\/pdf/);
  const raw = file.buf.toString("latin1");
  assert.ok(raw.startsWith("%PDF-1."), "soubor PDF");
  assert.match(raw, /\/MediaBox \[0 0 420 595\]/, "stránka A5");
  assert.equal((raw.match(/\/FontFile2 /g) || []).length, 3, "vložená písma (bez spoléhání na písma prohlížeče)");
  const text = pdfText(file.buf);
  assert.ok(text.includes(ticket.code), "kód místenky na lístku");
  assert.ok(text.includes(`Doklad o zaplacení místenky ${ticket.code}`), `poznámka o dokladu na lístku: ${text.slice(-200)}`);
  const owner = (await call("GET", `/orders/${ticket.code}`, { token })).data;
  assert.match(owner.receipt, new RegExp(`^Doklad o zaplacení místenky ${ticket.code} · .+ převodem · vystaveno \\d`), owner.receipt);
  const issued = await lastEmail(owner.email, "ticket_issued");
  assert.deepEqual(issued.attachments, [`mistenka-${ticket.code}.pdf`], "e-mail s vystavenou místenkou má PDF v příloze");
  assert.deepEqual((await lastEmail(owner.email, "payment_instructions")).attachments, [], "pokyny k platbě bez přílohy");
});

test("ruční vystavení místenky správcem: hotově hned vystavená, převodem čeká na platbu, kapacita jen vědomě, připojení k účtu", async () => {
  await setClock("2026-06-21T08:00:00Z");
  const date = "2026-06-23";
  const fisher = await verifiedAccount({ memberId: "77100001" });
  assert.equal((await call("POST", "/manage/tickets", { body: { ...orderBody({ date }), payment: "cash" }, session: fisher.session })).status, 403, "jen správce");
  const { session } = await managerAccount();
  const manual = (overrides) => call("POST", "/manage/tickets", { body: { ...orderBody({ date, subdistrict: 2 }), payment: "cash", ...overrides }, session });
  assert.equal((await manual({ payment: "kartou" })).data.code, "invalid_payment");
  assert.equal((await manual({ declaration: false })).data.code, "declaration_required");
  assert.equal((await manual({ date: "2026-07-30" })).data.code, "invalid_date", "stejné okno prodeje jako na webu");

  // Hotově: vystavená hned, zaplacená (tržby), bez VS, e-mail ticket_issued, připojená k účtu se stejným č. legitimace a e-mailem.
  const cash = await manual({ memberId: fisher.memberId, email: fisher.email, firstName: fisher.firstName, lastName: fisher.lastName });
  assert.equal(cash.status, 201, JSON.stringify(cash.data));
  assert.equal(cash.data.ticket.status, "future");
  assert.equal(cash.data.ticket.variableSymbol, null);
  assert.equal(cash.data.ticket.account, true);
  assert.equal(cash.data.manualSale.payment, "cash");
  assert.ok(cash.data.manualSale.by);
  assert.deepEqual((await lastEmail(fisher.email, "ticket_issued")).attachments, [`mistenka-${cash.data.ticket.code}.pdf`], "PDF v příloze i u ruční místenky");
  assert.match(cash.data.ticket.receipt, / hotově · vystaveno /, "poznámka o dokladu: zaplaceno hotově");
  const row = (await call("GET", "/manage/tickets?q=" + cash.data.ticket.code, { session })).data.tickets.find((t) => t.code === cash.data.ticket.code);
  assert.ok(row.paidAt, "počítá se jako zaplacená");
  assert.ok((await call("GET", "/me/tickets", { session: fisher.session })).data.tickets.some((t) => t.code === cash.data.ticket.code), "rybář ji vidí v účtu");
  assert.equal((await manual({ memberId: fisher.memberId, email: fisher.email })).data.code, "duplicate_ticket", "pravidla nákupu platí");

  // Převodem: čeká na platbu, VS, e-mail s pokyny; po spárování vystavená. Účet s jiným e-mailem se nepřipojí.
  const transfer = await manual({ payment: "transfer" });
  assert.equal(transfer.status, 201, JSON.stringify(transfer.data));
  assert.equal(transfer.data.ticket.status, "pending_payment");
  assert.ok(transfer.data.ticket.variableSymbol);
  assert.equal(transfer.data.ticket.account, false);
  assert.ok(await lastEmail(transfer.data.ticket.email, "payment_instructions"));
  assert.equal((await pay({ code: transfer.data.ticket.code })).data.result, "matched");

  // Podrevír 2 má 2 místa: třetí jen s vědomým překročením kapacity.
  assert.equal((await manual({})).data.code, "sold_out");
  const over = await manual({ overCapacity: true });
  assert.equal(over.status, 201, JSON.stringify(over.data));
  assert.equal(over.data.manualSale.overCapacity, true);
  await setClock("2026-06-10T08:00:00Z");
});

test("ruční místenka bez e-mailu: jen hotově nebo poukazem, nic se neposílá, lístek s odkazem, odevzdání s číslem legitimace", async () => {
  await setClock("2026-06-21T08:00:00Z");
  const date = "2026-06-22";
  const { session } = await managerAccount();
  const manual = (overrides) => call("POST", "/manage/tickets", { body: { ...orderBody({ date }), email: "", payment: "cash", ...overrides }, session });
  assert.equal((await manual({ payment: "transfer" })).data.code, "email_required", "převod bez e-mailu nejde (QR platba chodí e-mailem)");
  assert.equal((await call("POST", "/orders", { body: orderBody({ date, email: "" }) })).data.code, "invalid_email", "na webu zůstává e-mail povinný");
  assert.equal((await manual({ email: "spatny" })).data.code, "invalid_email", "vyplněný e-mail se kontroluje");

  const cash = await manual({});
  assert.equal(cash.status, 201, JSON.stringify(cash.data));
  const t = cash.data.ticket;
  assert.equal(t.email, "");
  assert.equal(t.status, "future");
  assert.deepEqual(cash.data.emails, [], "bez e-mailu se nic nezařadí do fronty");
  assert.match(cash.data.handout.ticketUrl, new RegExp(`payment\\.html\\?code=${t.code}#t=`));
  assert.match(cash.data.handout.returnUrl, new RegExp(`return\\.html\\?code=${t.code}#t=`));
  assert.equal((await call("GET", `/manage/tickets/${t.code}`, { session })).data.handout, undefined, "odkaz s tokenem jen při vystavení");
  const token = cash.data.handout.ticketUrl.split("#t=")[1];
  assert.equal((await call("GET", `/orders/${t.code}`, { token })).status, 200, "odkaz z lístku otevře místenku");

  // Poukazem bez e-mailu i při volbě převodu.
  const voucher = (await call("POST", "/dev/vouchers", { body: {} })).data.code;
  const free = await manual({ payment: "transfer", voucherCode: voucher });
  assert.equal(free.status, 201, JSON.stringify(free.data));
  assert.equal(free.data.manualSale.payment, "voucher");

  // Odevzdání s kódem a číslem legitimace; e-mail se ani tak neposílá.
  await setClock("2026-06-22T18:00:00Z");
  assert.equal((await call("POST", `/tickets/${t.code}/return`, { body: { noCatch: true }, memberId: t.memberId })).status, 200);
  assert.deepEqual((await call("GET", `/manage/tickets/${t.code}`, { session })).data.emails, []);
  await setClock("2026-06-10T08:00:00Z");
});

test("predikce: jen správce, málo dat, trénink na rozsahu, předpověď 3 dnů všemi modely, týdenní doučení, nastavení (perioda, vypnutí)", async () => {
  const member = await verifiedAccount();
  assert.equal((await call("GET", "/manage/prediction", { session: member.session })).data.code, "forbidden_role");
  await setClock("2026-10-05T07:00:00Z");
  let { session } = await managerAccount();
  const train = (body) => call("POST", "/manage/prediction/train", { body, session });
  assert.equal((await train({ from: "5. 10." })).data.code, "invalid_date");
  assert.equal((await train({ from: "2026-10-01", to: "2026-10-04" })).data.code, "not_enough_data", "v rozsahu nejsou dny s odevzdanými místenkami");
  // 8 dní lovu na revíru A: 3 místenky denně, úlovky ubývají (na každý den jiné legitimace).
  for (let k = 0; k < 8; k += 1) {
    const date = `2026-10-${String(5 + k).padStart(2, "0")}`;
    await setClock(`${date}T08:00:00Z`);
    for (let n = 0; n < 3; n += 1) {
      const t = await paidTicket({ date, memberId: String(88400000 + k * 10 + n) });
      const catches = n < 3 - Math.floor(k / 3) ? Array.from({ length: 1 + ((k + n) % 2) }, (_, i) => ({ species: "kapr", length: 40 + k + i })) : [];
      await call("POST", `/tickets/${t.code}/return`, { body: catches.length ? { catches } : { noCatch: true }, token: t.token });
    }
  }
  await setClock("2026-10-13T08:00:00Z");
  ({ session } = await managerAccount()); // relace z 5. 10. už vypršela
  const trained = await train({ from: "2026-10-05" });
  assert.equal(trained.status, 200, JSON.stringify(trained.data));
  const st = trained.data.status;
  assert.deepEqual([st.mode, st.from, st.to, st.dataFrom, st.dataTo, st.days], ["range", "2026-10-05", null, "2026-10-05", "2026-10-12", 8]);
  assert.ok(st.samples.cpue >= 8 && st.folds.cpue >= 1, JSON.stringify(st));
  assert.equal(st.nextAuto, "2026-10-20");
  assert.equal((await call("GET", "/manage/prediction?revirId=neexistuje", { session })).data.code, "unknown_revir");
  const res = await call("GET", "/manage/prediction?revirId=revir-a", { session });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const p = res.data;
  assert.equal(p.today, "2026-10-13");
  assert.deepEqual(p.days.map((d) => [d.date, d.h, d.open]), [["2026-10-14", 1, true], ["2026-10-15", 2, true], ["2026-10-16", 3, true]]);
  assert.deepEqual(p.models.map((m) => m.id), ["ensemble", "mean", "last", "ewma", "lr1", "lr10", "tree", "gb", "lrtree", "lrgb"]);
  for (const m of p.models) {
    assert.equal(p.forecasts[m.id].length, 3, m.id);
    for (const f of p.forecasts[m.id]) {
      assert.ok(f.successFused.value >= 0 && f.successFused.value <= 100, `${m.id} šance ${f.successFused.value}`);
      assert.ok(f.pressure.value >= 0 && f.cpue.value >= 0 && f.length.value >= 40, `${m.id} ${JSON.stringify(f)}`);
      assert.ok(f.successFused.directWeight >= 0 && f.successFused.directWeight <= 1);
    }
  }
  assert.equal(p.forecasts.last[0].cpue.value, 0.67, "poslední den: 12. 10. = 2 úlovky na 3 místenky");
  assert.ok(p.quality.ensemble.cpue.n >= 1 && p.quality.last.cpue.skill === 0, JSON.stringify(p.quality.last.cpue));
  assert.equal(p.history.at(-1).date, "2026-10-13");
  assert.equal(p.history.at(-2).cpue, 0.67);
  for (const t of ["pressure", "cpue", "length", "success"]) for (const w of p.weights[t]) assert.ok(Math.abs(Object.values(w).reduce((a, b) => a + b, 0) - 1) < 0.01, t);
  // Od zarybnění: kalendářní dny do cílového dne, lovné dny a rybáři jen do včerejška; plánované zarybnění ještě nikdo nelovil.
  const stock = (body) => call("POST", "/manage/stocking", { body: { revirId: "revir-a", species: "kapr", ...body }, session });
  assert.equal((await stock({ date: "2026-10-09", pieces: 100 })).status, 201);
  assert.equal((await stock({ date: "2026-10-15", pieces: 50, planned: true })).status, 201);
  const withStock = (await call("GET", "/manage/prediction?revirId=revir-a", { session })).data;
  // Zbývající ryby z nasazení za 90 dní ke včerejšku: + 100 kaprů, ulovení kapři od prvního kapra v okně (1. 8.) se odečtou jako dřív.
  assert.equal(withStock.stockLeft.stocked - p.stockLeft.stocked, 100);
  assert.equal(withStock.stockLeft.left - p.stockLeft.left, 100);
  // Puls zarybnění (kusy × váha stáří na místo kapacity 30): 10. 10. naplno, 11. 10. naplno, pak poločas 3 dny; čerstvé = do 2 dnů po zarybnění.
  assert.deepEqual(withStock.days.map((d) => [d.stockPulse, d.fresh]), [[1.32, false], [2.72, true], [2.5, true]]);
  for (const t of ["pressure", "cpue", "length", "success"]) for (const w of withStock.weightsFresh[t]) {
    assert.deepEqual([w.mean, w.last, w.ewma], [0, 0, 0], `${t}: po zarybnění bez latěk`);
    assert.ok(Math.abs(Object.values(w).reduce((a, b) => a + b, 0) - 1) < 0.01, t);
  }
  const since = withStock.days.map((d) => d.sinceStocking);
  assert.deepEqual(since, [
    { date: "2026-10-09", planned: false, days: 5, fishedDays: 4, anglers: 12 },
    { date: "2026-10-15", planned: true, days: 0, fishedDays: 0, anglers: 0 },
    { date: "2026-10-15", planned: true, days: 1, fishedDays: 0, anglers: 0 }
  ]);
  // Týdenní doučení: po 7 dnech úloha přetrénuje se stejným začátkem rozsahu.
  await setClock("2026-10-21T08:00:00Z");
  await call("POST", "/dev/jobs");
  ({ session } = await managerAccount());
  const after = (await call("GET", "/manage/prediction?revirId=revir-a", { session })).data.status;
  assert.deepEqual([after.mode, after.from, after.dataTo], ["auto", "2026-10-05", "2026-10-20"]);
  assert.ok(after.trainedAt > st.trainedAt);
  assert.deepEqual(after.settings, { enabled: true, period: "week" }, "výchozí: zapnuto, doučení týdně");
  // Nastavení: perioda doučení a vypnutí predikce.
  const settings = (body) => call("PUT", "/manage/prediction/settings", { body, session });
  assert.equal((await settings({ period: "denně" })).data.code, "invalid_period");
  assert.equal((await settings({ enabled: "ano" })).data.code, "invalid_settings");
  const season = await settings({ period: "season" });
  assert.equal(season.status, 200, JSON.stringify(season.data));
  assert.ok(season.data.status.nextAuto === null || season.data.status.nextAuto > "2026-10-21", "sezona: při nejbližším otevření sezony po tréninku");
  await call("POST", "/dev/jobs");
  assert.equal((await call("GET", "/manage/prediction?revirId=revir-a", { session })).data.status.trainedAt, after.trainedAt, "sezona: model je z této sezony");
  const monthly = await settings({ period: "month" });
  assert.equal(monthly.status, 200, JSON.stringify(monthly.data));
  assert.deepEqual([monthly.data.settings.period, monthly.data.status.nextAuto], ["month", "2026-11-20"]);
  assert.equal((await settings({ period: "manual" })).data.status.nextAuto, null, "ručně = bez automatického doučení");
  await setClock("2026-11-30T08:00:00Z");
  await call("POST", "/dev/jobs");
  ({ session } = await managerAccount());
  const late = (await call("GET", "/manage/prediction?revirId=revir-a", { session })).data;
  assert.equal(late.status.trainedAt, after.trainedAt, "ručně: úloha nedoučuje");
  // 29. 11.: srpnová nasazení jsou mimo 90denní okno, zbývá jen 9. 10. (100 kaprů) minus kapři ulovení 9.–12. 10. (9 ks); plán z 15. 10. se nerealizoval.
  assert.deepEqual(late.stockLeft, { stocked: 100, left: 91 });
  const off = await call("PUT", "/manage/prediction/settings", { body: { enabled: false }, session });
  assert.deepEqual(off.data.settings, { enabled: false, period: "manual" });
  const disabled = (await call("GET", "/manage/prediction?revirId=revir-a", { session })).data;
  assert.deepEqual([disabled.enabled, disabled.days, disabled.forecasts, disabled.status.trainedAt], [false, [], {}, after.trainedAt], "vypnuto: nic se nepočítá, model zůstane");
  assert.equal((await call("POST", "/manage/prediction/train", { body: {}, session })).data.code, "prediction_disabled");
  const on = await call("PUT", "/manage/prediction/settings", { body: { enabled: true, period: "week" }, session });
  assert.deepEqual(on.data.settings, { enabled: true, period: "week" });
  assert.equal((await call("GET", "/manage/prediction?revirId=revir-a", { session })).data.forecasts.ensemble.length, 3);
});
