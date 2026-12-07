import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import * as nodeCrypto from "node:crypto";
import test from "node:test";
import ts from "typescript";

// Runs the production TypeScript against an in-memory store. Every amount in this file is invented;
// no real budget, password or database is read or written.
function world(env = {}) {
  const store = new Map(), cache = new Map();
  const storage = {
    readTrainingRows: async ids => ids.filter(id => store.has(id)).map(id => ({ id, data: structuredClone(store.get(id)) })),
    writeTrainingRow: async (id, data) => { store.set(id, structuredClone(data)); },
  };
  const processStub = { env: { NODE_ENV: "test", ...env } };
  function load(file) {
    file = path.normalize(file);
    if (cache.has(file)) return cache.get(file).exports;
    const output = ts.transpileModule(fs.readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } });
    const compiled = { exports: {} };
    cache.set(file, compiled);
    vm.runInNewContext(output.outputText, {
      module: compiled, exports: compiled.exports, Request, Response, URL, Buffer, process: processStub,
      setTimeout: callback => { callback(); return 1; },
      require(name) {
        if (name === "node:crypto") return nodeCrypto;
        if (name.endsWith("workout-storage")) return storage;
        if (name.startsWith("@/")) return load("src/" + name.slice(2) + ".ts");
        if (name.startsWith(".")) return load(path.join(path.dirname(file), name) + ".ts");
        throw Error("Unexpected dependency " + name);
      },
    }, { filename: file });
    return compiled.exports;
  }
  return { load, store, env: processStub.env };
}
const PASSWORD = "test-only-" + nodeCrypto.randomBytes(9).toString("hex");
const fixture = () => ({
  version: 1, updatedAt: 1700000000000,
  income: [{ id: "salary", name: "Salaris", amount: 3000 }, { id: "refund", name: "Teruggaaf", amount: 200 }],
  costs: [
    { id: "rent", name: "Huur", amount: 1000, paid: true, saving: false },
    { id: "food", name: "Boodschappen", amount: 400.5, paid: false, saving: false },
    { id: "house", name: "Sparen huis", amount: 500, paid: true, saving: true },
    { id: "phone", name: "Telefoon", amount: 20, paid: false, saving: false },
  ],
  house: {
    target: "2028-10",
    items: [{ id: "kitchen", name: "Keuken", amount: 9000 }, { id: "floor", name: "Vloer", amount: 6000 }],
    extras: [{ id: "cheque", name: "Cheque", amount: 1000, received: false }, { id: "old", name: "Al binnen", amount: 700, received: true }],
    pots: [
      { id: "house", name: "Huis", balance: 400, monthly: 500, counts: true },
      { id: "savings", name: "Sparen", balance: 1000, monthly: 100, counts: true },
      { id: "holiday", name: "Vakantie", balance: 50, monthly: 100, counts: false },
    ],
  },
});
const request = (url, { method = "GET", cookie, origin, site, body, form, address = "203.0.113.5" } = {}) => new Request("https://site.test" + url, {
  method,
  headers: { host: "site.test", "x-forwarded-for": address, ...(cookie ? { cookie } : {}), ...(origin ? { origin } : {}), ...(site ? { "sec-fetch-site": site } : {}), ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : body ? { "Content-Type": "application/json" } : {}) },
  ...(form ? { body: new URLSearchParams(form).toString() } : body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
});

test("budget documents validate amounts, ids, the target month and drop unknown fields", () => {
  const { normalizeBudget } = world().load("src/lib/budget.ts");
  const clean = normalizeBudget({ ...fixture(), secret: "x" });
  assert.equal(clean.costs.length, 4); assert.equal(clean.secret, undefined); assert.equal(clean.costs[1].amount, 400.5);
  const broken = change => { const doc = fixture(); change(doc); return normalizeBudget(doc); };
  assert.equal(broken(d => { d.costs[0].amount = -1; }), null);
  assert.equal(broken(d => { d.costs[0].amount = 1.005; }), null);
  assert.equal(broken(d => { d.costs[1].id = "rent"; }), null);
  assert.equal(broken(d => { d.costs[0].paid = "yes"; }), null);
  assert.equal(broken(d => { d.house.target = "2028-13"; }), null);
  assert.equal(broken(d => { d.version = 2; }), null);
  assert.equal(broken(d => { d.income = Array.from({ length: 101 }, (_, i) => ({ id: "i" + i, name: "", amount: 1 })); }), null);
  assert.equal(broken(d => { d.house.pots[0].counts = 1; }), null);
  // Documents saved before gradual spending existed get the defaults; given values are kept and checked.
  assert.equal(clean.costs[0].variable, false); assert.equal(clean.costs[0].spent, 0);
  assert.equal(clean.costs[0].dueDay, null);
  const spending = fixture(); spending.costs[1].variable = true; spending.costs[1].spent = 120.5;
  assert.equal(normalizeBudget(spending).costs[1].spent, 120.5); assert.equal(normalizeBudget(spending).costs[1].variable, true);
  assert.equal(broken(d => { d.costs[1].spent = -1; }), null);
  // House items saved before deposits existed count as nothing paid; a given deposit is kept and checked.
  assert.equal(clean.house.items[0].paid, 0);
  const deposit = fixture(); deposit.house.items[0].paid = 2250.5;
  assert.equal(normalizeBudget(deposit).house.items[0].paid, 2250.5);
  assert.equal(broken(d => { d.house.items[0].paid = -1; }), null);
  assert.equal(broken(d => { d.house.items[0].paid = "25%"; }), null);
  // One-off amounts saved before partial receipts existed count as nothing received; a given part is kept and checked.
  assert.equal(clean.house.extras[0].got, 0);
  const part = fixture(); part.house.extras[0].got = 250;
  assert.equal(normalizeBudget(part).house.extras[0].got, 250);
  assert.equal(broken(d => { d.house.extras[0].got = -5; }), null);
  // Pots saved before maximums existed have none; an overflow to itself or to a missing pot goes nowhere.
  assert.equal(clean.house.pots[0].cap, 0); assert.equal(clean.house.pots[0].overflowTo, "");
  const capped = fixture(); capped.house.pots[1].cap = 2000; capped.house.pots[1].overflowTo = "house"; capped.house.pots[2].overflowTo = "holiday"; capped.house.pots[0].overflowTo = "gone";
  const cappedClean = normalizeBudget(capped);
  assert.equal(cappedClean.house.pots[1].cap, 2000); assert.equal(cappedClean.house.pots[1].overflowTo, "house");
  assert.equal(cappedClean.house.pots[2].overflowTo, ""); assert.equal(cappedClean.house.pots[0].overflowTo, "");
  assert.equal(broken(d => { d.house.pots[1].cap = -1; }), null);
  assert.equal(broken(d => { d.house.pots[1].overflowTo = "Bad Id!"; }), null);
  assert.equal(broken(d => { d.costs[1].variable = "yes"; }), null);
  assert.equal(normalizeBudget(null), null);
});

test("only the configured password opens a session, and sessions expire, cannot be forged and end when the password changes", () => {
  const w = world({ BUDGET_PASSWORD: PASSWORD }), auth = w.load("src/lib/budget-auth.ts");
  assert.equal(auth.passwordMatches(PASSWORD), true);
  assert.equal(auth.passwordMatches(PASSWORD + "x"), false);
  assert.equal(auth.passwordMatches(""), false);
  assert.equal(auth.passwordMatches(undefined), false);
  const now = 1800000000000, token = auth.createSession(now);
  assert.equal(auth.sessionValid(token, now + 1000), true);
  assert.equal(auth.sessionValid(token, now + 31 * 86400000), false);
  const [expires, signature] = token.split(".");
  assert.equal(auth.sessionValid(Number(expires) + 86400 + "." + signature, now), false);
  assert.equal(auth.sessionValid(expires + "." + signature.slice(0, -1) + (signature.endsWith("A") ? "B" : "A"), now), false);
  assert.equal(auth.sessionValid("", now), false);
  w.env.BUDGET_PASSWORD = PASSWORD + "-changed";
  assert.equal(auth.sessionValid(token, now + 1000), false);
  // A missing or short password means nothing can log in.
  w.env.BUDGET_PASSWORD = "short";
  assert.equal(auth.passwordConfigured(), false);
  assert.equal(auth.passwordMatches("short"), false);
  assert.equal(auth.sessionValid(auth.createSession(now), now), false);
  assert.match(auth.sessionCookie("abc"), /HttpOnly; SameSite=Strict/);
  assert.match(auth.sessionCookie("abc"), /Path=\/budget/);
});

test("five failed logins lock one visitor address for fifteen minutes without locking others", async () => {
  const w = world({ BUDGET_PASSWORD: PASSWORD }), auth = w.load("src/lib/budget-auth.ts");
  const visitor = request("/budget/login", { method: "POST" }), other = request("/budget/login", { method: "POST", address: "198.51.100.9" });
  const now = 1800000000000;
  for (let i = 0; i < 4; i++) await auth.recordLogin(visitor, false, now + i);
  assert.equal(await auth.loginLocked(visitor, now + 10), false);
  await auth.recordLogin(visitor, false, now + 10);
  assert.equal(await auth.loginLocked(visitor, now + 20), true);
  assert.equal(await auth.loginLocked(other, now + 20), false);
  assert.equal(await auth.loginLocked(visitor, now + 16 * 60000), false);
  // A successful login clears earlier misses. Addresses are stored hashed.
  await auth.recordLogin(other, false, now); await auth.recordLogin(other, true, now + 1);
  assert.equal(JSON.stringify(w.store.get("budget:auth")).includes("198.51.100.9"), false);
  assert.equal(Object.keys(w.store.get("budget:auth").attempts).length, 1);
});

test("the page shows only a login form without a session and the data routes refuse anonymous and cross-site requests", async () => {
  const w = world({ BUDGET_PASSWORD: PASSWORD });
  const page = w.load("src/app/budget/route.ts"), login = w.load("src/app/budget/login/route.ts"), data = w.load("src/app/budget/data/route.ts"), logout = w.load("src/app/budget/logout/route.ts");
  const anonymous = await page.GET(request("/budget"));
  const html = await anonymous.text();
  assert.equal(anonymous.status, 200);
  assert.match(html, /name="password"/); assert.equal(html.includes("Budget.initialize"), false); assert.equal(html.includes("__BUDGET__"), false);
  assert.equal(anonymous.headers.get("x-robots-tag"), "noindex, nofollow"); assert.equal(anonymous.headers.get("cache-control"), "no-store");
  assert.match(await (await page.GET(request("/budget?fout=1"))).text(), /Dat wachtwoord klopt niet/);
  assert.equal((await data.GET(request("/budget/data"))).status, 401);
  assert.equal((await data.PUT(request("/budget/data", { method: "PUT", body: { doc: fixture() } }))).status, 401);
  assert.equal(w.store.has("budget:tom"), false);

  const wrong = await login.POST(request("/budget/login", { method: "POST", origin: "https://site.test", form: { password: "not-the-password" } }));
  assert.equal(wrong.status, 303); assert.equal(wrong.headers.get("location"), "/budget?fout=1"); assert.equal(wrong.headers.get("set-cookie"), null);
  assert.equal((await login.POST(request("/budget/login", { method: "POST", origin: "https://evil.test", form: { password: PASSWORD } }))).status, 403);
  const right = await login.POST(request("/budget/login", { method: "POST", origin: "https://site.test", form: { password: PASSWORD } }));
  assert.equal(right.status, 303); assert.equal(right.headers.get("location"), "/budget");
  const cookie = right.headers.get("set-cookie").split(";")[0];

  const signedIn = await (await page.GET(request("/budget", { cookie }))).text();
  assert.match(signedIn, /Budget\.initialize/); assert.equal(signedIn.includes("name=\"password\""), false);
  // The page itself never carries amounts; they arrive through the data route.
  assert.equal(signedIn.includes("Keuken"), false);
  assert.equal((await (await data.GET(request("/budget/data", { cookie }))).json()).data, null);
  assert.equal((await data.PUT(request("/budget/data", { method: "PUT", cookie, origin: "https://evil.test", body: { doc: fixture() } }))).status, 403);
  const saved = await data.PUT(request("/budget/data", { method: "PUT", cookie, origin: "https://site.test", body: { doc: fixture() } }));
  assert.equal(saved.status, 200); assert.equal(w.store.get("budget:tom").costs.length, 4);
  const invalid = fixture(); invalid.costs[0].amount = -5;
  assert.equal((await data.PUT(request("/budget/data", { method: "PUT", cookie, origin: "https://site.test", body: { doc: invalid } }))).status, 400);
  assert.equal(w.store.get("budget:tom").costs[0].amount, 1000);
  assert.equal((await (await data.GET(request("/budget/data", { cookie }))).json()).data.house.target, "2028-10");
  assert.match((await logout.POST(request("/budget/logout", { method: "POST", cookie, origin: "https://site.test" }))).headers.get("set-cookie"), /Max-Age=0/);
});

test("without a configured password the page explains the setup, and the preview never exists in production", async () => {
  const unset = world({});
  assert.equal((await unset.load("src/app/budget/route.ts").GET(request("/budget"))).status, 503);
  const local = world({ BUDGET_PASSWORD: PASSWORD });
  assert.match(await (await local.load("src/app/budget/route.ts").GET(request("/budget?voorbeeld=1"))).text(), /"preview":true/);
  const production = world({ BUDGET_PASSWORD: PASSWORD, NODE_ENV: "production" });
  const html = await (await production.load("src/app/budget/route.ts").GET(request("/budget?voorbeeld=1"))).text();
  assert.match(html, /name="password"/); assert.equal(html.includes("__BUDGET__"), false);
});

test("the month and house totals follow the document", async () => {
  const w = world({ BUDGET_PASSWORD: PASSWORD });
  const { BUDGET_APP_HTML } = w.load("src/app/budget/budget-html.ts");
  const elements = new Map();
  const element = id => { if (!elements.has(id)) elements.set(id, { textContent: "", innerHTML: "", hidden: false, value: "", dataset: {}, style: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, removeAttribute() {}, addEventListener() {}, appendChild() {}, querySelectorAll: () => [], querySelector: () => null }); return elements.get(id); };
  const script = BUDGET_APP_HTML.match(/<script>([\s\S]*?)<\/script>/)[1].replace("/*__BUDGET_CONFIG__*/", "window.__BUDGET__=" + JSON.stringify({ preview: true, demo: fixture() }) + ";");
  // Keep the rendered house projection on the same reference date as the explicit summary assertions below.
  const FixedDate = class extends Date { constructor(...args) { super(...(args.length ? args : ["2026-11-10T12:00:00Z"])); } static now() { return Date.parse("2026-11-10T12:00:00Z"); } };
  const context = vm.createContext({ window: { addEventListener() {}, location: { hash: "" } }, document: { getElementById: element, querySelectorAll: () => [], createElement: () => element("created") }, Date: FixedDate, Intl, URL, Blob, setTimeout: () => 1, clearTimeout() {}, fetch: () => { throw Error("The preview must not fetch"); } });
  vm.runInContext(script, context);
  const run = code => vm.runInContext(code, context);
  const s = run('JSON.stringify(Budget.summary(Budget.doc(),"2026-11-10"))'), { month, house } = JSON.parse(s);
  assert.deepEqual(month, { total: 1920.5, paid: 1500, open: 420.5, income: 3200, fixed: 1420.5, savings: 500, left: 1279.5, count: 4, paidCount: 2 });
  // 23 months remain. Counted pots: (400 + 23 x 500) + (1000 + 23 x 100) = 15200, plus the cheque that is still expected.
  assert.deepEqual(house, { months: 23, budget: 15000, paid: 0, remaining: 15000, extras: 1000, now: 1400, expected: 16200, everything: 18550, diff: 1200, diffAll: 3550 });
  // A 25% deposit on the kitchen has already left the pots, so only the rest still has to be covered.
  run('Budget.doc().house.items.find(x=>x.id==="kitchen").paid=2250');
  const deposit = JSON.parse(run('JSON.stringify(Budget.summary(Budget.doc(),"2026-11-10").house)'));
  assert.equal(deposit.paid, 2250); assert.equal(deposit.remaining, 12750); assert.equal(deposit.budget, 15000);
  assert.equal(deposit.diff, 3450); assert.equal(deposit.diffAll, 5800);
  // Paying more than an item's amount never lowers what the other items still need.
  run('Budget.doc().house.items.find(x=>x.id==="kitchen").paid=9500');
  assert.equal(JSON.parse(run('JSON.stringify(Budget.summary(Budget.doc(),"2026-11-10").house)')).remaining, 6000);
  run('Budget.doc().house.items.find(x=>x.id==="kitchen").paid=0');
  assert.equal(run('Budget.monthsUntil("2028-10","2028-11-01")'), 0);
  assert.equal(run('Budget.monthsUntil("2028-10","2028-10-31")'), 0);
  assert.equal(run('Budget.monthsUntil("2028-10","2027-12-31")'), 10);
  for (const [text, value] of [["1.091", 1091], ["1.091,50", 1091.5], ["€ 600", 600], ["64,5", 64.5], ["64.5", 64.5], ["", 0], ["12.50", 12.5]]) assert.equal(run("Budget.parseMoney(" + JSON.stringify(text) + ")"), value, text);
  for (const text of ["abc", "-5", "1,234,5", "1.2345", "99999999"]) assert.equal(run("Budget.parseMoney(" + JSON.stringify(text) + ")"), undefined, text);
  // Groceries fill up through the month: what is spent counts as paid, the rest of its budget is still needed.
  run('(()=>{const c=Budget.doc().costs.find(x=>x.id==="food");c.variable=true;c.spent=150.25;})()');
  const spending = JSON.parse(run('JSON.stringify(Budget.summary(Budget.doc(),"2026-11-10").month)'));
  assert.equal(spending.paid, 1650.25); assert.equal(spending.open, 270.25); assert.equal(spending.total, 1920.5); assert.equal(spending.paidCount, 2);
  // Spending more than the budget never makes the amount still needed negative.
  run('Budget.doc().costs.find(x=>x.id==="food").spent=500');
  const over = JSON.parse(run('JSON.stringify(Budget.summary(Budget.doc(),"2026-11-10").month)'));
  assert.equal(over.open, 20); assert.equal(over.paid, 2000); assert.equal(over.paidCount, 3);
  run('(()=>{const c=Budget.doc().costs.find(x=>x.id==="food");c.variable=false;c.spent=0;})()');
  assert.equal(elements.get("mOpen").textContent.replace(/\s/g, " "), "€ 420,50");
  assert.equal(elements.get("hDiff").innerHTML.replace(/\s/g, " "), "€ 1.200<small>over</small>");
  // A buffer that stops at its maximum: the rest of its deposits go to the house pot and count from there.
  // Buffer 1000 + 23 x 100 = 3300 would be saved; it stops at 2000, so 1300 moves to the house pot (400 + 23 x 500 + 1300 = 13200).
  run('(()=>{const p=Budget.doc().house.pots.find(x=>x.id==="savings");p.counts=false;p.cap=2000;p.overflowTo="house";})()');
  const capped = JSON.parse(run('JSON.stringify(Budget.summary(Budget.doc(),"2026-11-10").house)'));
  assert.equal(capped.now, 400); assert.equal(capped.expected, 14200); assert.equal(capped.diff, -800);
  assert.equal(capped.everything, 18550);
  // A balance already above the maximum stays as it is and every deposit moves on.
  run('Budget.doc().house.pots.find(x=>x.id==="savings").cap=500');
  assert.equal(JSON.parse(run('JSON.stringify(Budget.summary(Budget.doc(),"2026-11-10").house)')).expected, 400 + 11500 + 2300 + 1000);
  // Without a target the deposits simply stop counting anywhere.
  run('Budget.doc().house.pots.find(x=>x.id==="savings").overflowTo=""');
  assert.equal(JSON.parse(run('JSON.stringify(Budget.summary(Budget.doc(),"2026-11-10").house)')).everything, 11900 + 1000 + 2350 + 1000);
  run('(()=>{const p=Budget.doc().house.pots.find(x=>x.id==="savings");p.counts=true;p.cap=0;p.overflowTo="";})()');
  // Part of an expected one-off amount can already be in; only the rest is still expected.
  run('Budget.doc().house.extras.find(x=>x.id==="cheque").got=250');
  assert.equal(JSON.parse(run('JSON.stringify(Budget.summary(Budget.doc(),"2026-11-10").house)')).extras, 750);
  run('Budget.doc().house.extras.find(x=>x.id==="cheque").got=5000');
  assert.equal(JSON.parse(run('JSON.stringify(Budget.summary(Budget.doc(),"2026-11-10").house)')).extras, 0);
  run('Budget.doc().house.extras.find(x=>x.id==="cheque").got=0');
  // A file without a version replaces only the parts it contains; this month's ticks and spending stay.
  run('globalThis.importError={textContent:""}');
  const items = JSON.stringify({ house: { items: [{ id: "h-new", name: "Nieuw", amount: 500, paid: 100 }] } });
  assert.equal(await run("Budget.importText(" + JSON.stringify(items) + ", importError)"), true);
  assert.equal(run('Budget.doc().house.items.map(i=>i.id+":"+i.paid).join()'), "h-new:100");
  assert.equal(run('Budget.doc().costs.filter(c=>c.paid).length'), 2);
  assert.equal(run('Budget.doc().house.pots.length'), 3);
  assert.equal(await run('Budget.importText("{}", importError)'), undefined);
  assert.equal(run("importError.textContent"), "Dit bestand bevat niets om te importeren.");
  assert.equal(await run('Budget.importText("[1]", importError)'), undefined);
  assert.equal(run('Budget.doc().house.items.length'), 1);
  // A file with a version still replaces everything.
  assert.equal(await run("Budget.importText(" + JSON.stringify(JSON.stringify(fixture())) + ", importError)"), true);
  assert.equal(run('Budget.doc().house.items.length'), 2);
});

test("a real browser on this page sends Origin: null; same-site requests pass and cross-site requests are refused", async () => {
  const w = world({ BUDGET_PASSWORD: PASSWORD });
  const login = w.load("src/app/budget/login/route.ts"), data = w.load("src/app/budget/data/route.ts");
  // The page uses no-referrer, so the browser reports the origin as "null" for its own form and fetch requests.
  const right = await login.POST(request("/budget/login", { method: "POST", origin: "null", site: "same-origin", form: { password: PASSWORD } }));
  assert.equal(right.status, 303); assert.equal(right.headers.get("location"), "/budget");
  const cookie = right.headers.get("set-cookie").split(";")[0];
  assert.equal((await data.PUT(request("/budget/data", { method: "PUT", cookie, origin: "null", site: "same-origin", body: { doc: fixture() } }))).status, 200);
  assert.equal((await login.POST(request("/budget/login", { method: "POST", origin: "null", site: "cross-site", form: { password: PASSWORD } }))).status, 403);
  assert.equal((await login.POST(request("/budget/login", { method: "POST", origin: "https://site.test", site: "cross-site", form: { password: PASSWORD } }))).status, 403);
  assert.equal((await data.PUT(request("/budget/data", { method: "PUT", cookie, origin: "null", site: "same-site", body: { doc: fixture() } }))).status, 403);
});

// The scenario script runs in the browser; here it runs in a bare context with invented pots.
function scenarioWorld() {
  const grab = (file, name) => fs.readFileSync(file, "utf8").match(new RegExp("const " + name + " = String\\.raw`([\\s\\S]*?)`;"))[1];
  const context = { window: { __BUDGET__: {} }, document: {}, Intl, Math, JSON, Map, Set, Number, String, Object, Array, Date, console };
  context.globalThis = context;
  vm.runInNewContext(grab("src/app/budget/budget-html.ts", "BUDGET_SCRIPT") + grab("src/app/budget/scenario-html.ts", "SCENARIO_SCRIPT") + grab("src/app/budget/living-html.ts", "LIVING_SCRIPT") + "\nglobalThis.S=Scenario;globalThis.B=Budget;globalThis.L=Living;", context);
  const doc = () => ({ house: { target: "2028-01", items: [{ id: "a", name: "Alles", amount: 20000, paid: 0 }], extras: [], pots: [
    { id: "house", name: "Huis", balance: 1000, monthly: 500, counts: true, cap: 0, overflowTo: "" },
    { id: "buffer", name: "Buffer", balance: 1000, monthly: 100, counts: false, cap: 2000, overflowTo: "house" },
    { id: "holiday", name: "Vakantie", balance: 0, monthly: 100, counts: false, cap: 0, overflowTo: "" },
  ] } });
  const plan = (trips = [], more = {}) => ({ ...context.S.emptyScenario(doc()), delivery: "2028-01", trips, tripPot: "holiday", tripLend: "buffer", ...more });
  // Twelve months: January up to and including December 2027.
  const run = (scenario, house = doc()) => context.S.simulate(house, scenario, "2027-01-10");
  return { context, doc, plan, run };
}

test("scenario trips are validated, and plans saved before trips existed get none", () => {
  const { normalizeBudget } = world().load("src/lib/budget.ts"), { context, doc } = scenarioWorld();
  const full = (change = () => {}) => { const d = { ...fixture(), scenario: JSON.parse(JSON.stringify(context.S.emptyScenario(doc()))) }; change(d.scenario); return normalizeBudget(d); };
  const old = full(s => { delete s.trips; delete s.tripPot; delete s.tripLend; });
  assert.equal(old.scenario.trips.length, 0); assert.equal(old.scenario.tripPot, ""); assert.equal(old.scenario.tripLend, "");
  const trip = { id: "far", name: "Verre reis", amount: 2000, month: "2027-02", on: true };
  const kept = full(s => { s.trips = [{ ...trip, secret: 1 }]; s.tripPot = "holiday"; s.tripLend = "savings"; });
  assert.equal(JSON.stringify(kept.scenario.trips), JSON.stringify([trip])); assert.equal(kept.scenario.tripPot, "holiday"); assert.equal(kept.scenario.tripLend, "savings");
  // A pot that does not exist is not chosen, and a pot cannot lend to itself.
  assert.equal(full(s => { s.tripPot = "gone"; }).scenario.tripPot, "");
  assert.equal(full(s => { s.tripPot = "holiday"; s.tripLend = "holiday"; }).scenario.tripLend, "");
  assert.equal(full(s => { s.trips = [{ ...trip, amount: -1 }]; }), null);
  assert.equal(full(s => { s.trips = [{ ...trip, month: "2027-13" }]; }), null);
  assert.equal(full(s => { s.trips = [{ ...trip, on: "yes" }]; }), null);
  assert.equal(full(s => { s.trips = Array.from({ length: 21 }, (_, i) => ({ ...trip, id: "t" + i })); }), null);
  assert.equal(full(s => { s.tripPot = 5; }), null);
});

test("a trip borrows from the second pot, is paid back from the holiday deposits and only then costs the house", () => {
  const { context, doc, plan, run } = scenarioWorld();
  // Without trips the monthly pots are exactly the tracker's own projection, at every month.
  const months = Array.from({ length: 12 }, (_, i) => "2027-" + String(i + 1).padStart(2, "0"));
  const plain = context.S.potSeries(doc().house.pots, plan(), months, true).flows;
  for (const k of [0, 5, 12]) { const flow = context.B.tools.projectPots(doc().house.pots, k); for (const pot of doc().house.pots) assert.equal(plain[k].get(pot.id), flow.get(pot.id).total); }
  const none = run(plan());
  assert.equal(none.parts.trips, 0); assert.equal(none.trips.payEnd, 1200);
  // March: the holiday pot holds 300, so 500 of an 800 trip is borrowed. The buffer drops to 800 and is repaid in five months.
  const trip = { id: "far", name: "Verre reis", amount: 800, month: "2027-03", on: true };
  const small = run(plan([trip]));
  assert.equal(small.trips.borrowed, 500); assert.equal(small.trips.low, 800); assert.equal(small.trips.lowMonth, "2027-03");
  assert.equal(small.trips.repaid, "2027-08"); assert.equal(small.trips.debt, 0);
  assert.equal(small.trips.payEnd, 400); assert.equal(small.trips.lendEnd, 2000);
  assert.equal(small.parts.trips, 0); assert.equal(small.result, none.result);
  // Switched off, or outside the months of the scenario, a trip does nothing.
  assert.equal(run(plan([{ ...trip, on: false }])).trips.spent, 0);
  assert.equal(run(plan([{ ...trip, month: "2028-01" }])).trips.spent, 0);
  // Too expensive to repay in time: 600 is still open at delivery. The buffer ends 400 short of its maximum,
  // and the 200 it would have passed on never reached the house pot.
  const big = run(plan([{ ...trip, amount: 1800 }]));
  assert.equal(big.trips.borrowed, 1500); assert.equal(big.trips.low, -200); assert.equal(big.trips.debt, 600);
  assert.equal(big.trips.payEnd, 0); assert.equal(big.trips.lendEnd, 1600); assert.equal(big.parts.trips, -200); assert.equal(big.result, none.result - 200);
  // Without a lender the holiday pot itself goes below zero, and the house is left alone.
  const alone = run(plan([{ ...trip, amount: 1800 }], { tripLend: "" }));
  assert.equal(alone.trips.borrowed, 0); assert.equal(alone.trips.low, -1500); assert.equal(alone.trips.payEnd, -600); assert.equal(alone.parts.trips, 0);
  // Without a paying pot the trips are not taken from anywhere.
  assert.equal(run(plan([trip], { tripPot: "" })).trips.spent, 0);
});

const living = () => ({
  partner: "Sam", together: true, payment: 1200, interest: 800, interestShare: 50, costShare: 50, taxOn: true, taxRate: 40, forfait: 40, taxShared: false,
  income: [{ id: "salary", name: "Salaris", amount: 3000 }],
  lines: [
    { id: "vve", name: "VvE", amount: 120, on: true, mine: false, deduct: false, saving: false },
    { id: "ground", name: "Erfpacht", amount: 200, on: true, mine: false, deduct: true, saving: false },
    { id: "cover", name: "Verzekering", amount: 20, on: true, mine: true, deduct: false, saving: false },
    { id: "off", name: "Uit", amount: 500, on: false, mine: false, deduct: true, saving: false },
  ],
});

test("living after delivery is validated and budgets saved before it existed have none", () => {
  const { normalizeBudget } = world().load("src/lib/budget.ts");
  assert.equal(normalizeBudget(fixture()).living, undefined);
  const full = (change = () => {}) => { const d = { ...fixture(), living: living() }; change(d.living); return normalizeBudget(d); };
  assert.equal(JSON.stringify(full(l => { l.secret = 1; l.lines[0].secret = 1; }).living), JSON.stringify(living()));
  assert.equal(full(l => { l.interestShare = 101; }), null);
  assert.equal(full(l => { l.payment = -1; }), null);
  assert.equal(full(l => { l.together = "yes"; }), null);
  assert.equal(full(l => { l.partner = "x".repeat(81); }), null);
  // Plans saved before income and saving existed get none; an old comparison amount is dropped.
  const old = full(l => { delete l.income; l.lines.forEach(x => delete x.saving); l.now = 1400; }).living;
  assert.equal(old.income.length, 0); assert.equal(old.lines[0].saving, false); assert.equal(old.now, undefined);
  assert.equal(full(l => { l.income[0].amount = -1; }), null);
  assert.equal(full(l => { l.lines[0].saving = "yes"; }), null);
  assert.equal(full(l => { l.lines[0].mine = 1; }), null);
  assert.equal(full(l => { l.lines[1].id = "vve"; }), null);
  assert.equal(full(l => { l.lines = Array.from({ length: 101 }, (_, i) => ({ ...l.lines[0], id: "l" + i })); }), null);
});

test("living together: the owner repays, interest and costs are shared, and the tax benefit is the owner's unless shared", () => {
  const { context } = scenarioWorld(), calc = change => { const l = living(); change?.(l); return context.L.calc(l); };
  // Repayment 400. Interest 400 each. Costs: 320 shared plus 20 of the owner's own. Benefit: 40% of (800 + 200) minus 40.
  const base = calc();
  assert.equal(base.principal, 400); assert.equal(base.costs, 340); assert.equal(base.costsMe, 180); assert.equal(base.benefit, 360);
  assert.equal(base.me, 400 + 400 + 180 - 360); assert.equal(base.partner, 400 + 160); assert.equal(base.all, 1200 + 340 - 360);
  // Shared, the partner gets the refund on the interest the partner pays (40% of 400), so both pay net interest.
  // The deduction on the ground lease and the notional rental value stay with the owner.
  const shared = calc(l => { l.taxShared = true; });
  assert.equal(shared.me, base.me + 160); assert.equal(shared.partner, base.partner - 160); assert.equal(shared.all, base.all);
  assert.equal(calc(l => { l.taxShared = true; l.interestShare = 75; }).benefitMe, 360 - 80);
  assert.equal(calc(l => { l.taxShared = true; l.taxOn = false; }).benefitMe, 0);
  // Other shares, a line switched off, and no tax at all.
  const skewed = calc(l => { l.interestShare = 75; l.costShare = 25; });
  assert.equal(skewed.me, 400 + 600 + 80 + 20 - 360); assert.equal(skewed.partner, 200 + 240);
  assert.equal(calc(l => { l.lines[1].on = false; }).benefit, 280);
  const plain = calc(l => { l.taxOn = false; });
  assert.equal(plain.rows.length, 3); assert.equal(plain.me, 980); assert.equal(plain.all, 1540);
  // Alone, the owner pays everything, whatever the shares say.
  const alone = calc(l => { l.together = false; l.taxShared = true; });
  assert.equal(alone.me, alone.all); assert.equal(alone.partner, 0); assert.equal(alone.all, base.all);
  // Saving is its own line, shared like a cost unless it is the owner's alone. What is left is income minus the owner's part.
  const saving = calc(l => { l.lines.push({ id: "pot", name: "Sparen", amount: 300, on: true, mine: true, deduct: false, saving: true }); });
  assert.equal(saving.savings, 300); assert.equal(saving.savingsMe, 300); assert.equal(saving.costs, 340); assert.equal(saving.me, base.me + 300); assert.equal(saving.partner, base.partner);
  assert.equal(base.income, 3000); assert.equal(base.left, 3000 - 620);
  // The refund counts as income and the mortgage as what leaves the account: the same amount is left either way.
  assert.equal(base.mortgageMe, 800); assert.equal(base.incomeAll, 3360); assert.equal(base.out, 980); assert.equal(base.outAll, 1540);
  assert.equal(base.incomeAll - base.out, base.left); assert.equal(shared.incomeAll, 3200); assert.equal(shared.incomeAll - shared.out, shared.left);
  // What is left adds up month by month, starting in the month of delivery. Without income nothing is shown.
  const house = { house: { target: "2028-11" } }, grown = context.L.growth(house, living());
  assert.equal(grown.each, 2380); assert.equal(grown.months.length, 12);
  assert.equal(grown.months[0].month, "2028-11"); assert.equal(grown.months[0].total, 2380);
  assert.equal(grown.months[2].month, "2029-01"); assert.equal(grown.months[11].total, 2380 * 12);
  assert.equal(context.L.growth({ ...house, scenario: { delivery: "2029-06" } }, living()).months[0].month, "2029-06");
  assert.equal(context.L.growth(house, { ...living(), income: [] }).each, 0);
  assert.equal(context.L.growth(house, { ...living(), income: [{ id: "s", name: "", amount: 500 }] }).months[1].total, -240);
  // Copying this month: posts of the current home come in switched off, everything is the owner's alone,
  // the tax refund is not income here, and a second copy adds nothing.
  const month = { costs: [{ id: "rent", name: "Huur", amount: 900, saving: false }, { id: "phone", name: "Telefoon", amount: 20, saving: false }, { id: "pot", name: "Sparen", amount: 300, saving: true }, { id: "vve", name: "Dubbel", amount: 1, saving: false }, { id: "zero", name: "Leeg", amount: 0, saving: false }, { id: "lease", name: "Erfpacht (canon)", amount: 5, saving: false }],
    income: [{ id: "salary", name: "Salaris", amount: 3100 }, { id: "refund", name: "Teruggaaf belasting", amount: 200 }] };
  const target = { ...living(), income: [] }, copied = context.L.copyMonth(month, target);
  assert.equal(JSON.stringify(copied), JSON.stringify({ lines: 4, off: 2, income: 1 }));
  assert.equal(JSON.stringify(target.lines.slice(-4).map(x => [x.id, x.on, x.mine, x.saving])), JSON.stringify([["rent", false, true, false], ["phone", true, true, false], ["pot", true, true, true], ["lease", false, true, false]]));
  assert.equal(JSON.stringify(target.income), JSON.stringify([{ id: "salary", name: "Salaris", amount: 3100 }]));
  assert.equal(JSON.stringify(context.L.copyMonth(month, target)), JSON.stringify({ lines: 0, off: 0, income: 0 }));
  // More interest than payment means no repayment, never a negative one.
  assert.equal(calc(l => { l.interest = 1500; }).principal, 0);
});

// Exercise the living view's delegated interactions without a database or a real budget.
function livingViewWorld(plan = living()) {
  const { context } = scenarioWorld(), elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { id, dataset: {}, textContent: "", innerHTML: "", hidden: false,
      handlers: {}, details: [], addEventListener(type, fn) { this.handlers[type] = fn; },
      contains: el => Boolean(el), querySelectorAll(selector) { return selector === "details[data-place]" ? this.details : []; },
    });
    return elements.get(id);
  };
  context.document.getElementById = element;
  const doc = { ...fixture(), living: structuredClone(plan) };
  context.B.setDoc(doc);
  context.B.tools.commit = redraw => redraw === false ? context.L.numbers() : context.L.render();
  context.L.render();
  const root = element("view-wonen");
  const click = dataset => root.handlers.click({ target: { closest: () => ({ dataset }) } });
  return { context, doc, root, element, click };
}

test("living categories retain their open state through payment changes and reveal a switched-off post", () => {
  const { doc, root, element, click } = livingViewWorld();
  const otherViews = JSON.stringify({ income: doc.income, costs: doc.costs, house: doc.house });
  // Simulate opening costs and leaving savings collapsed before changing a payment choice.
  root.details = [{ dataset: { place: "costs" }, open: true }, { dataset: { place: "savings" }, open: false }];
  click({ act: "pay", id: "vve", mine: "1" });
  assert.equal(doc.living.lines[0].mine, true);
  assert.match(element("lvCostsHost").innerHTML, /data-place="costs" open/);
  assert.doesNotMatch(element("lvCostsHost").innerHTML, /data-place="savings" open/);
  click({ act: "line", id: "vve" });
  assert.equal(doc.living.lines[0].on, false);
  assert.match(element("lvCostsHost").innerHTML, /data-place="off" open/);
  assert.equal(JSON.stringify({ income: doc.income, costs: doc.costs, house: doc.house }), otherViews);
});

test("living mortgage inputs update the result without replacing the active fields, and refuse invalid amounts", () => {
  const { context, doc, root, element } = livingViewWorld();
  const beforeMarkup = element("lvCostsHost").innerHTML;
  const field = { dataset: { sc: "num", key: "payment", type: "money" }, value: "1.400", setAttribute(key, value) { this[key] = value; } };
  root.handlers.input({ target: field });
  assert.equal(doc.living.payment, 1400);
  assert.equal(context.L.calc(doc.living).left, 2180);
  assert.equal(element("lvCostsHost").innerHTML, beforeMarkup);
  field.value = "-100";
  root.handlers.input({ target: field });
  assert.equal(field["aria-invalid"], "true");
  assert.equal(doc.living.payment, 1400);
  field.dataset.key = "taxRate"; field.dataset.type = "pct"; field.value = "101";
  root.handlers.input({ target: field });
  assert.equal(field["aria-invalid"], "true");
  assert.equal(doc.living.taxRate, 40);
});

test("mortgage cash flow shows the full bank payment and subtracts the partner's refund only once", () => {
  const { context } = scenarioWorld(), l = living();
  l.taxShared = true;
  const c = context.L.calc(l), f = context.L.cashflow(l);
  assert.equal(f.mortgage, 1200);
  assert.equal(f.interestPartner, 400);
  assert.equal(f.refundPartner, 160);
  assert.equal(f.contribution, 240);
  assert.equal(f.taxReceived, 360);
  assert.equal(f.incoming, 3000 + 240 + 360);
  assert.equal(f.outgoing, 1200 + 180);
  assert.equal(f.left, c.left);
  // When the refund stays with the owner, the partner pays gross interest.
  l.taxShared = false;
  assert.equal(context.L.cashflow(l).contribution, 400);
  assert.equal(context.L.cashflow(l).left, context.L.calc(l).left);
});

test("mortgage cash flow preserves the result for solo budgets, savings, shares and net tax payments", () => {
  const { context } = scenarioWorld();
  const changes = [
    l => { l.together = false; l.taxShared = true; },
    l => { l.taxOn = false; l.taxShared = true; },
    l => { l.interestShare = 0; l.costShare = 100; l.taxShared = true; },
    l => { l.interestShare = 100; l.costShare = 0; l.taxShared = true; },
    l => { l.interestShare = 35; l.costShare = 65; l.interest = 823.17; l.taxRate = 37.5; l.taxShared = true; },
    l => { l.forfait = 1000; l.taxShared = true; },
    l => { l.interest = 1500; },
    l => { l.lines[1].on = false; l.lines.push({ id: "save", name: "Saving", amount: 300, on: true, mine: false, deduct: false, saving: true }); },
  ];
  for (const change of changes) {
    const l = living(); change(l);
    const c = context.L.calc(l), f = context.L.cashflow(l);
    assert.equal(f.left, c.left);
    assert.equal(Math.round((f.incoming - f.outgoing) * 100), Math.round(c.left * 100));
    assert.ok(f.taxReceived >= 0); assert.ok(f.taxPaid >= 0);
    if (!l.together) assert.equal(f.contribution, 0);
    if (c.benefit < 0) { assert.equal(f.taxReceived, 0); assert.equal(f.taxPaid, -c.benefit); }
  }
});

test("debit days are optional, survive storage and reject invalid values without changing the saved budget", async () => {
  const w = world({ BUDGET_PASSWORD: PASSWORD }), { normalizeBudget } = w.load("src/lib/budget.ts");
  for (const dueDay of [undefined, null, 1, 15, 31]) {
    const doc = fixture(); doc.costs[0].dueDay = dueDay;
    assert.equal(normalizeBudget(doc).costs[0].dueDay, dueDay ?? null);
  }
  for (const dueDay of [0, -1, 32, 1.5, "25", "", true, NaN, Infinity]) {
    const doc = fixture(); doc.costs[0].dueDay = dueDay;
    assert.equal(normalizeBudget(doc), null);
  }
  const login = w.load("src/app/budget/login/route.ts"), data = w.load("src/app/budget/data/route.ts");
  const signedIn = await login.POST(request("/budget/login", { method: "POST", origin: "https://site.test", form: { password: PASSWORD } }));
  const cookie = signedIn.headers.get("set-cookie").split(";")[0];
  const doc = fixture(); doc.costs[0].dueDay = 31;
  assert.equal((await data.PUT(request("/budget/data", { method: "PUT", cookie, origin: "https://site.test", body: { doc } }))).status, 200);
  assert.equal((await (await data.GET(request("/budget/data", { cookie }))).json()).data.costs[0].dueDay, 31);
  doc.costs[0].dueDay = 32;
  assert.equal((await data.PUT(request("/budget/data", { method: "PUT", cookie, origin: "https://site.test", body: { doc } }))).status, 400);
  assert.equal(w.store.get("budget:tom").costs[0].dueDay, 31);
  doc.costs[0].dueDay = null;
  assert.equal((await data.PUT(request("/budget/data", { method: "PUT", cookie, origin: "https://site.test", body: { doc } }))).status, 200);
  assert.equal((await (await data.GET(request("/budget/data", { cookie }))).json()).data.costs[0].dueDay, null);
});

test("recurring debit days clamp to each month's last day without changing the stored preference", () => {
  const { context } = scenarioWorld(), B = context.B, cost = { dueDay: 31 };
  assert.equal(B.dueDate(cost, "2026-12-07"), "2026-12-31");
  assert.equal(B.dueDate(cost, "2027-01-01"), "2027-01-31");
  assert.equal(B.dueDate(cost, "2027-02-01"), "2027-02-28");
  assert.equal(B.dueDate(cost, "2028-02-01"), "2028-02-29");
  assert.equal(B.dueDate(cost, "2028-03-01"), "2028-03-31");
  assert.equal(B.dueDate(cost, "2028-04-01"), "2028-04-30");
  assert.equal(cost.dueDay, 31);
  assert.equal(B.dueDate({}, "2028-04-01"), null);
  assert.equal(B.dueDate({ dueDay: null }, "2028-04-01"), null);
  assert.equal(B.parseDueDay(""), null); assert.equal(B.parseDueDay("25"), 25); assert.equal(B.parseDueDay("01"), 1);
  for (const text of ["0", "32", "2.5", "1e1", "abc", "-1"]) assert.equal(B.parseDueDay(text), undefined);
});

// A small event harness runs the real month page and its inline debit-day forms.
function debitDayWorld() {
  const { BUDGET_APP_HTML } = world().load("src/app/budget/budget-html.ts"), elements = new Map(), created = [];
  let context;
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      id, textContent: "", innerHTML: "", hidden: false, value: "", dataset: {}, style: {}, validity: { badInput: false }, handlers: {},
      classList: { add() {}, remove() {}, toggle() {} }, setAttribute(key, value) { this[key] = value; }, removeAttribute() {},
      addEventListener(type, fn) { this.handlers[type] = fn; }, appendChild() {}, focus() { context.document.activeElement = this; },
      querySelectorAll(selector) {
        if (this.id !== "costsHost") return [];
        const attrs = { "[data-due]": ["due", "due"], "[data-due-form]": ["due-form", "dueForm"], "[data-due-cancel]": ["due-cancel", "dueCancel"] };
        if (!attrs[selector]) return [];
        const [attr, key] = attrs[selector];
        return [...this.innerHTML.matchAll(new RegExp('data-' + attr + '="([^"]+)"', "g"))].map(match => {
          const node = element(attr + ":" + match[1]); node.dataset[key] = match[1]; return node;
        });
      },
      querySelector(selector) {
        if (this.dataset.dueForm && selector === "input") return element("due-day-" + this.dataset.dueForm);
        if (this.dataset.dueForm && selector === ".due-error") return element("due-error-" + this.dataset.dueForm);
        const match = selector.match(/^\[data-due="([^"]+)"\]$/);
        return match ? element("due:" + match[1]) : null;
      },
    });
    return elements.get(id);
  };
  const script = BUDGET_APP_HTML.match(/<script>([\s\S]*?)<\/script>/)[1].replace("/*__BUDGET_CONFIG__*/", "window.__BUDGET__=" + JSON.stringify({ preview: true, demo: fixture() }) + ";");
  context = vm.createContext({ window: { addEventListener() {}, location: { hash: "" } }, document: { getElementById: element, querySelectorAll: () => [], createElement: () => { const node = element("created-" + created.length); created.push(node); return node; } }, Intl, setTimeout: () => 1, clearTimeout() {}, fetch: () => { throw Error("No network in the preview"); } });
  vm.runInContext(script + "\nglobalThis.B=Budget;", context);
  return { B: context.B, context, element, created, open: id => element("due:" + id).handlers.click(), submit: id => element("due-form:" + id).handlers.submit({ preventDefault() {} }) };
}

test("inline debit days save, clear and undo without marking a post paid; new-month reset retains them", () => {
  const { B, context, element, created, open, submit } = debitDayWorld();
  const before = JSON.stringify(B.summary(B.doc()).month), otherViews = JSON.stringify(B.doc().house);
  open("phone");
  assert.equal(B.doc().costs.find(c => c.id === "phone").paid, false);
  assert.equal(context.document.activeElement.id, "due-day-phone");
  const input = element("due-day-phone"); input.value = "32"; submit("phone");
  assert.equal(input["aria-invalid"], "true"); assert.equal(B.doc().costs.find(c => c.id === "phone").dueDay, undefined);
  input.value = "25"; submit("phone");
  assert.equal(B.doc().costs.find(c => c.id === "phone").dueDay, 25);
  assert.equal(B.doc().costs.find(c => c.id === "phone").paid, false);
  assert.equal(context.document.activeElement.id, "due:phone");
  assert.equal(JSON.stringify(B.summary(B.doc()).month), before);
  assert.equal(JSON.stringify(B.doc().house), otherViews);
  open("phone"); input.value = ""; submit("phone");
  assert.equal(B.doc().costs.find(c => c.id === "phone").dueDay, null);
  created.at(-1).handlers.click();
  assert.equal(B.doc().costs.find(c => c.id === "phone").dueDay, 25);
  open("phone"); input.value = "18"; element("due-cancel:phone").handlers.click();
  assert.equal(B.doc().costs.find(c => c.id === "phone").dueDay, 25);
  element("monthReset").handlers.click(); element("monthReset").handlers.click();
  assert.equal(B.doc().costs.find(c => c.id === "phone").dueDay, 25);
  assert.ok(B.doc().costs.every(c => !c.paid));
  assert.equal(JSON.stringify(B.doc().house), otherViews);
});
