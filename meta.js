// Meta (Facebook / Instagram) Lead Ads → CRM
// Meta calls /meta/webhook when someone fills a lead form. We fetch the full lead and save it.
const crypto = require("crypto");
const { db, J } = require("./db");
const { addLeadRow, pickWorker } = require("./actions");
const { insert } = require("./db");

const GRAPH = "https://graph.facebook.com/v25.0";
const { META_APP_SECRET = "", META_VERIFY_TOKEN = "" } = process.env;

async function graph(path, token, params = {}) {
  const url = new URL(GRAPH + path);
  Object.entries({ ...params, access_token: token }).forEach(([k, v]) => url.searchParams.set(k, v));
  const r = await fetch(url);
  const data = await r.json();
  if (data.error) throw new Error(data.error.message);
  return data;
}

function companyForPage(pageId) {
  for (const c of db.prepare("SELECT * FROM companies").all()) {
    const m = J(c.meta, {});
    if (m.connected && m.token && String(m.pageId) === String(pageId)) return { c, m };
  }
  return null;
}

async function saveLead(c, m, leadId, formId, adId) {
  if (db.prepare("SELECT 1 FROM leads WHERE co=? AND meta_id=?").get(c.id, leadId)) return;
  const lead = await graph(`/${leadId}`, m.token, { fields: "id,created_time,ad_id,form_id,field_data,platform" });
  const f = Object.fromEntries((lead.field_data || []).map(x => [x.name, (x.values || []).join(", ")]));
  let campaignName = null;
  if (lead.ad_id || adId) {
    try { const ad = await graph(`/${lead.ad_id || adId}`, m.token, { fields: "campaign{name}" }); campaignName = ad.campaign && ad.campaign.name; } catch { /* no ads_read */ }
  }
  const fid = String(lead.form_id || formId || "");
  const platform = /instagram|ig/i.test(lead.platform || "") ? "Instagram" : "Facebook";
  let camp = db.prepare("SELECT * FROM campaigns WHERE co=? AND form_id=?").get(c.id, fid);
  if (!camp) {
    const id = insert("campaigns", "CP", { co: c.id, name: campaignName || (lead.ad_id ? "Meta campaign" : "Organic (free)"), form: "Form " + fid, form_id: fid,
      platform, status: "Active", spend: 0, rule: "rr", start: new Date().toISOString().slice(0, 10) });
    camp = db.prepare("SELECT * FROM campaigns WHERE id=?").get(id);
  }
  if (camp.status !== "Active") return;
  const std = ["full_name", "first_name", "last_name", "phone_number", "email", "city"];
  const r = addLeadRow(c.id, {
    name: f.full_name || [f.first_name, f.last_name].filter(Boolean).join(" ") || "Facebook lead",
    phone: f.phone_number || "", email: f.email || "", city: f.city || "", source: platform, camp: camp.id,
    answers: Object.entries(f).filter(([k]) => !std.includes(k)).map(([q, a]) => ({ q: q.replace(/_/g, " "), a })),
    assigned: pickWorker(c.id, camp.rule), created: lead.created_time ? Date.parse(lead.created_time) : Date.now(), meta_id: leadId,
  });
  m.last = Date.now(); db.prepare("UPDATE companies SET meta=? WHERE id=?").run(JSON.stringify({ ...J(db.prepare("SELECT meta FROM companies WHERE id=?").get(c.id).meta, {}), last: m.last }), c.id);
  if (r.id) console.log(`[meta] new lead ${r.id} for ${c.name}`); else console.log(`[meta] skipped lead (${r.skipped})`);
}

function validSignature(req) {
  if (!META_APP_SECRET) return false;
  const sig = req.get("x-hub-signature-256") || "";
  const expected = "sha256=" + crypto.createHmac("sha256", META_APP_SECRET).update(req.rawBody || "").digest("hex");
  return sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}

function mount(app) {
  app.get("/meta/webhook", (req, res) => {
    if (META_VERIFY_TOKEN && req.query["hub.mode"] === "subscribe" && req.query["hub.verify_token"] === META_VERIFY_TOKEN) return res.status(200).send(req.query["hub.challenge"]);
    res.sendStatus(403);
  });
  app.post("/meta/webhook", async (req, res) => {
    if (!validSignature(req)) return res.sendStatus(401);
    res.sendStatus(200);
    for (const entry of req.body.entry || []) for (const ch of entry.changes || []) {
      if (ch.field !== "leadgen") continue;
      const found = companyForPage(ch.value.page_id);
      if (!found) { console.log("[meta] no company for page", ch.value.page_id); continue; }
      try { await saveLead(found.c, found.m, ch.value.leadgen_id, ch.value.form_id, ch.value.ad_id); }
      catch (e) { console.error("[meta] lead failed, hourly sync will retry:", e.message); }
    }
  });
}

// Safety net: every hour pull the last 2 days of leads from each linked form
async function syncAll() {
  for (const c of db.prepare("SELECT * FROM companies").all()) {
    const m = J(c.meta, {});
    if (!m.connected || !m.token) continue;
    for (const camp of db.prepare("SELECT * FROM campaigns WHERE co=? AND form_id IS NOT NULL AND status='Active'").all(c.id)) {
      try {
        const since = Math.floor((Date.now() - 2 * 86400000) / 1000);
        let next = `/${camp.form_id}/leads`, params = { fields: "id,created_time,ad_id,form_id", limit: 100, filtering: JSON.stringify([{ field: "time_created", operator: "GREATER_THAN", value: since }]) };
        while (next) {
          const page = await graph(next, m.token, params);
          for (const l of page.data || []) await saveLead(c, m, l.id, camp.form_id, l.ad_id);
          next = page.paging && page.paging.next ? page.paging.next.replace(GRAPH, "") : null; params = {};
        }
      } catch (e) { console.error(`[meta] sync ${c.name}/${camp.name}:`, e.message); }
    }
  }
}

module.exports = { mount, syncAll };
