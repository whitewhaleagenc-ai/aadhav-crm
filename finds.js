// "Find leads": search businesses on Google Maps through the company's Apify account
// (actor compass/crawler-google-places), e.g. "restaurants in Coimbatore without a website",
// then add the chosen ones to the CRM as leads (source "Apify").
const { db, insert, J } = require("./db");
const { Fail, addLeadRow, pickWorker } = require("./actions");
const { buildState } = require("./state");

const ACTOR = "compass~crawler-google-places";
const API = process.env.APIFY_API || "https://api.apify.com/v2";
const now = () => Date.now();
const str = (v, n = 200) => String(v ?? "").trim().slice(0, n);
const need = (c, m, code = 400) => { if (!c) throw new Fail(m, code); };

// Only connected companies (e.g. Crescora) use Find leads, each with its own Apify account
function tokenFor(co) { return co.is_main ? "" : J(co.meta, {}).apifyToken || ""; }
async function apify(pathq, token, opts = {}) {
  const r = await fetch(`${API}${pathq}${pathq.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}`, {
    ...opts, headers: { "Content-Type": "application/json", ...(opts.headers || {}) }, signal: AbortSignal.timeout(30000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = (j.error && j.error.message) || `Apify error ${r.status}`;
    throw new Fail(r.status === 401 ? "The Apify API token is not valid – check it on the Find leads page" : r.status === 402 ? "The Apify account has no credit left – add credit at apify.com" : msg);
  }
  return j;
}
// keep only what the CRM needs from each place
function slim(p) {
  return {
    name: str(p.title, 120), cat: str(p.categoryName || (p.categories || [])[0], 80), phone: str(p.phoneUnformatted || p.phone, 30),
    addr: str(p.address, 200), city: str(p.city, 60), state: str(p.state, 60), site: str(p.website, 200),
    rating: p.totalScore || null, reviews: p.reviewsCount || 0, url: str(p.url, 300),
  };
}
const row = f => ({ id: f.id, q: f.query, loc: f.loc, max: f.maxn, nosite: !!f.nosite, status: f.status, count: f.count || 0, added: f.added || 0,
  err: f.err || "", byName: f.by_name, t: f.t, doneAt: f.done_at });

function mount(app, auth) {
  const guard = (req) => {
    need(!req.ctx.guest, "Not available", 403);
    need(!req.ctx.co.is_main, "Find leads is only in the Crescora panel", 403);
    need(!(req.ctx.rootAdmin && req.ctx.user.co !== req.ctx.co.id), `${req.ctx.co.name}'s leads are private to ${req.ctx.co.name}`, 403);
    need(["Admin", "Sales Manager"].includes(req.ctx.role), "Only the admin or a manager can search for leads", 403);
  };
  const handle = fn => async (req, res) => {
    try { guard(req); const out = await fn(req) || {}; const sess = db.prepare("SELECT * FROM sessions WHERE token=?").get(req.sess.token); res.json({ ok: true, ...out, state: buildState(sess) }); }
    catch (e) { if (e instanceof Fail) return res.status(e.code).json({ error: e.message }); console.error(e); res.status(500).json({ error: e.name === "TimeoutError" ? "Apify did not answer – try again" : "Something went wrong. Please try again." }); }
  };

  app.post("/api/find/start", auth, handle(async req => {
    const co = req.ctx.co, b = req.body || {};
    const token = tokenFor(co); need(token, "Connect the Apify account first (bottom of the Find leads page)");
    const q = str(b.q, 100); need(q, "Type what to search, e.g. restaurants, clinics, salons");
    const loc = str(b.loc, 100) || "India";
    const maxn = Math.min(500, Math.max(10, Math.round(+b.max || 50)));
    const nosite = b.nosite !== false;
    const running = db.prepare("SELECT COUNT(*) n FROM finds WHERE co=? AND status IN ('RUNNING','READY')").get(co.id).n;
    need(running < 3, "3 searches are already running – wait for them to finish");
    const input = { searchStringsArray: [q], locationQuery: loc, maxCrawledPlacesPerSearch: maxn, language: "en", skipClosedPlaces: true, website: nosite ? "withoutWebsite" : "allPlaces" };
    const j = await apify(`/acts/${ACTOR}/runs`, token, { method: "POST", body: JSON.stringify(input) });
    const d = j.data || {};
    const id = insert("finds", "F", { co: co.id, run_id: d.id, ds_id: d.defaultDatasetId, query: q, loc, maxn, nosite: nosite ? 1 : 0, status: d.status || "RUNNING",
      by_u: req.ctx.user.id, by_name: req.ctx.user.name, t: now() });
    return { msg: "Search started – results usually take 1–3 minutes", id };
  }));

  app.post("/api/find/check", auth, handle(async req => {
    const co = req.ctx.co, out = [];
    const list = db.prepare("SELECT * FROM finds WHERE co=? AND status IN ('RUNNING','READY')").all(co.id);
    const token = tokenFor(co); if (!list.length || !token) return { quiet: true };
    for (const f of list) {
      const r = (await apify(`/actor-runs/${f.run_id}`, token)).data || {};
      if (r.status === "SUCCEEDED") {
        const items = await apify(`/datasets/${f.ds_id}/items?clean=true&limit=1000`, token);
        let places = (Array.isArray(items) ? items : []).map(slim).filter(p => p.name);
        if (f.nosite) places = places.filter(p => !p.site);
        db.prepare("UPDATE finds SET status='DONE', items=?, count=?, done_at=? WHERE id=?").run(JSON.stringify(places), places.length, now(), f.id);
        out.push(f.id);
      } else if (["FAILED", "ABORTED", "TIMED-OUT"].includes(r.status)) {
        db.prepare("UPDATE finds SET status='FAILED', err=?, done_at=? WHERE id=?").run(`Apify run ${String(r.status).toLowerCase()}`, now(), f.id);
      }
    }
    return { done: out };
  }));

  app.get("/api/find/:id", auth, async (req, res) => {
    try { guard(req); } catch (e) { return res.status(e.code || 403).json({ error: e.message }); }
    const f = db.prepare("SELECT * FROM finds WHERE id=? AND co=?").get(String(req.params.id), req.ctx.co.id);
    if (!f) return res.status(404).json({ error: "Search not found" });
    const have = new Set(db.prepare("SELECT phone10 FROM leads WHERE co=?").all(req.ctx.co.id).map(x => x.phone10));
    const items = J(f.items, []).map((p, i) => { const d = String(p.phone).replace(/\D/g, ""); return { ...p, i, inCrm: d.length >= 10 && have.has(d.slice(-10)) }; });
    res.json({ ...row(f), items });
  });

  app.post("/api/find/import", auth, handle(async req => {
    const co = req.ctx.co, b = req.body || {};
    const f = db.prepare("SELECT * FROM finds WHERE id=? AND co=?").get(str(b.id, 40), co.id); need(f && f.status === "DONE", "Search not found");
    const items = J(f.items, []), pick = [...new Set((Array.isArray(b.idx) ? b.idx : []).map(Number))].filter(i => items[i]);
    need(pick.length, "Tick the businesses to add");
    let added = 0, skipped = 0;
    db.transaction(() => {
      for (const i of pick) {
        const p = items[i];
        const assigned = b.assigned ? (db.prepare("SELECT id FROM users WHERE id=? AND co=? AND role='Sales Worker' AND active=1").get(str(b.assigned, 40)) || {}).id : pickWorker(co.id, "rr");
        const r = addLeadRow(co.id, { name: p.name, phone: p.phone, city: p.city || p.state || f.loc, source: "Apify", assigned: assigned || null });
        if (r.skipped) { skipped++; continue; }
        added++;
        const txt = [`Found with Apify search "${f.query}" in ${f.loc}`, p.cat && `Category: ${p.cat}`, p.addr && `Address: ${p.addr}`,
          p.rating && `Google rating ${p.rating} (${p.reviews} reviews)`, p.site ? `Website: ${p.site}` : "No website", p.url && `Map: ${p.url}`].filter(Boolean).join(" · ");
        db.prepare("INSERT INTO notes (lead,co,t,by_u,text) VALUES (?,?,?,?,?)").run(r.id, co.id, now(), req.ctx.user.id, txt);
      }
      db.prepare("UPDATE finds SET added=COALESCE(added,0)+? WHERE id=?").run(added, f.id);
    })();
    return { msg: `${added} lead${added === 1 ? "" : "s"} added${skipped ? ` · ${skipped} skipped (no phone or already in the CRM)` : ""}` };
  }));
}

module.exports = { mount, row, tokenFor };
