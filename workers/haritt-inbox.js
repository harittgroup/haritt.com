/**
 * Haritt Group – Mail forwarder (Cloudflare Worker)
 * - email(): mail to a team address is sent on to that person's own Gmail through Resend (no Cloudflare "verify destination" mail).
 *   If the person has not set their inbox yet, mail waits 30 days and is delivered the moment they do.
 *   inbox@haritt.com is the old pilot: it is kept 60 days in KV and read in admin.
 * - fetch(): public setup calls (link + code, no login) and admin calls (admin session from the joining script).
 * KV (INBOX): dest:<addr> = Gmail, tok/otp = set-up, q: = waiting mail, b: = 30-day safety copy (both sealed with AES-GCM, key in a Cloudflare secret), a: = audit log, m: = pilot mail.
 */
const SCRIPT = "https://script.google.com/macros/s/AKfycbyjVZM40H9UKE_JgpAjn1R288XZTc94V74XshoqFqgKWycPcqXh4423V-1Oc9f5AU-OFw/exec";
const CORS = { "Access-Control-Allow-Origin": "https://haritt.com", "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type", "Vary": "Origin" };
const json = (o, s) => new Response(JSON.stringify(o), { status: s || 200, headers: { "Content-Type": "application/json", ...CORS } });
const MAX = 400000, TTL = 60 * 86400, QTTL = 30 * 86400, BIG = 12 * 1024 * 1024, QBIG = 8 * 1024 * 1024;
const FWD = "forward@haritt.com", SETUP = "https://haritt.com/setup/inbox/";
const OKMAIL = /^[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/* ---------- reading a raw mail ---------- */
function bin(buf) { const u = new Uint8Array(buf); let s = ""; for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode.apply(null, u.subarray(i, i + 8192)); return s; }
function bytesOf(s, enc) {
  enc = (enc || "").toLowerCase();
  if (enc === "base64") { try { const b = atob(s.replace(/\s+/g, "")); return Uint8Array.from(b, c => c.charCodeAt(0)); } catch (e) { return new Uint8Array(0); } }
  if (enc === "quoted-printable") {
    s = s.replace(/=\r?\n/g, ""); const a = [];
    for (let i = 0; i < s.length; i++) { if (s[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(s.substr(i + 1, 2))) { a.push(parseInt(s.substr(i + 1, 2), 16)); i += 2; } else a.push(s.charCodeAt(i) & 255); }
    return Uint8Array.from(a);
  }
  return Uint8Array.from(s, c => c.charCodeAt(0) & 255);
}
function dec(s, enc, cs) { const b = bytesOf(s, enc); try { return new TextDecoder(cs || "utf-8").decode(b); } catch (e) { return new TextDecoder().decode(b); } }
function hdrs(block) { const h = {}; block.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/).forEach(l => { const i = l.indexOf(":"); if (i > 0) { const k = l.slice(0, i).toLowerCase(); if (!(k in h)) h[k] = l.slice(i + 1).trim(); } }); return h; }
function word(s) {
  s = String(s || "").replace(/(\?=)\s+(=\?)/g, "$1$2");
  const r = s.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (m, cs, e, t) => { try { return dec(e.toLowerCase() === "b" ? t : t.replace(/_/g, " "), e.toLowerCase() === "b" ? "base64" : "quoted-printable", cs); } catch (x) { return t; } });
  return /[À-ÿ]{2}/.test(r) && !/[^\x00-\xff]/.test(r) ? (() => { try { return new TextDecoder().decode(Uint8Array.from(r, c => c.charCodeAt(0))); } catch (e) { return r; } })() : r;
}
function parts(raw, out) {
  const i = raw.search(/\r?\n\r?\n/), head = i < 0 ? raw : raw.slice(0, i), body = i < 0 ? "" : raw.slice(i).replace(/^\r?\n\r?\n/, "");
  const h = hdrs(head), ct = h["content-type"] || "text/plain", cs = (/charset="?([\w-]+)/i.exec(ct) || [])[1], te = (h["content-transfer-encoding"] || "").toLowerCase();
  const bm = /boundary="?([^";]+)"?/i.exec(ct);
  if (/^multipart\//i.test(ct) && bm) { body.split("--" + bm[1]).slice(1).forEach(p => { if (/^--/.test(p)) return; parts(p.replace(/^\r?\n/, ""), out); }); return; }
  const disp = h["content-disposition"] || "", fn = word((/filename\*?="?([^";]+)/i.exec(disp) || /name="?([^";]+)/i.exec(ct) || [])[1] || ""), cid = ((h["content-id"] || "").match(/<([^>]+)>/) || [])[1] || "";
  const isText = /^text\/(plain|html)/i.test(ct);
  if (/attachment/i.test(disp) || (!isText && !/^multipart\//i.test(ct)) || (fn && !isText)) {
    if (out.atts.length >= 15) return;
    const type = (ct.split(";")[0] || "application/octet-stream").trim();
    const b64 = te === "base64" ? body.replace(/\s+/g, "") : (() => { const b = bytesOf(body, te); let s = ""; for (let k = 0; k < b.length; k += 8192) s += String.fromCharCode.apply(null, b.subarray(k, k + 8192)); return btoa(s); })();
    out.atts.push({ filename: fn || (cid ? "image" : "file"), type, b64, cid }); return;
  }
  const t = dec(body, te, cs);
  if (/^text\/plain/i.test(ct) && !out.text) out.text = t; else if (/^text\/html/i.test(ct) && !out.html) out.html = t;
}
function parse(raw) {
  const i = raw.search(/\r?\n\r?\n/), h = hdrs(i < 0 ? raw : raw.slice(0, i)), o = { text: "", html: "", atts: [] }; parts(raw, o);
  const text = o.text || o.html.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, "").replace(/<br\s*\/?>|<\/p>|<\/div>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\n{3,}/g, "\n\n");
  const from = word(h.from || ""), fa = (/<([^>]+)>/.exec(from) || [, from])[1].trim(), fnm = from.replace(/<[^>]*>/, "").replace(/["']/g, "").trim();
  return { subject: word(h.subject) || "(no subject)", from, fromAddr: OKMAIL.test(fa) ? fa : "", fromName: fnm || fa, to: word(h.to || ""), date: h.date || "", text: text.trim(), html: o.html, atts: o.atts };
}

/* ---------- sending through Resend ---------- */
async function resend(env, body) {
  if (!env.RESEND) return false;
  try { const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: "Bearer " + env.RESEND, "Content-Type": "application/json" }, body: JSON.stringify(body) }); return r.ok; } catch (e) { return false; }
}
async function forward(env, p, dest, rcpt) {
  const name = String(p.fromName || p.fromAddr || "Someone").replace(/[<>"\r\n]/g, "").slice(0, 60);
  const tos = String(dest).split(",").map(x => x.trim()).filter(Boolean);
  const b = { from: name + (/@haritt\.com$/i.test(p.fromAddr || "") ? "" : " via Haritt") + " <" + FWD + ">", to: tos, subject: p.subject, headers: { "X-Haritt-To": rcpt } };
  if (p.fromAddr) b.reply_to = p.fromAddr;
  if (p.html) { b.html = p.html; if (p.text) b.text = p.text; } else b.text = p.text || "(no text)";
  if (p.atts && p.atts.length) b.attachments = p.atts.map(a => { const x = { filename: a.filename, content: a.b64, content_type: a.type }; if (a.cid) x.content_id = a.cid; return x; });
  return resend(env, b);
}
const LOGO = "https://haritt.com/mail/haritt-3d-120.png";
const nm = a => String(a||"").split("@")[0].split(/[._-]/).filter(Boolean).map(w=>w[0].toUpperCase()+w.slice(1)).join(" ")||"there"; const nm0 = a => { const f = String(a || "").split("@")[0].split(/[._-]/)[0]; return f ? f[0].toUpperCase() + f.slice(1) : "there"; };
function steps(list) { return '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:6px 0 0">' + list.map((t, i) => '<tr><td width="34" valign="top" style="padding:5px 0"><div class="nb" style="width:24px;height:24px;line-height:24px;border-radius:12px;background:#FBEDEF;color:#A70D22;font-weight:700;font-size:13px;text-align:center">' + (i + 1) + '</div></td><td class="tx" style="padding:5px 0 5px 4px;font-size:15px;line-height:1.5;color:#1B1A1C">' + t + '</td></tr>').join("") + '</table>'; }
function idbox(a) { return '<div class="bx" style="margin:14px 0 18px;padding:14px 16px;border-radius:12px;background:#FBEDEF;border:1px solid #F1D5D9"><div class="lb" style="font-size:11px;letter-spacing:.08em;font-weight:700;color:#A70D22">YOUR BUSINESS EMAIL</div><div class="ad" style="font-size:19px;font-weight:700;margin-top:4px;color:#1B1A1C;word-break:break-all">' + esc(a) + '</div></div>'; }
function card(title, inner, btn, pre, label) {
  return '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><style>u + .body .gw{background:#000;mix-blend-mode:screen;display:inline-block}u + .body .gd{background:#000;mix-blend-mode:difference;display:inline-block}@media (prefers-color-scheme:dark){.bg{background:#0E0F12!important}.cd{background:#17161A!important;border-color:#2B2830!important}.tx,.hd,.ad{color:#F1EEF3!important}.mt{color:#B6B0BD!important}.bx{background:#2A1B1E!important;border-color:#4A2E33!important}.nb,.ac{background:#2A1B1E!important;color:#E88A93!important}.lb{color:#E88A93!important}.ft{background:#141210!important;border-color:#2A2623!important}.cta{background:#E88A93!important;color:#1B1A1C!important}}</style></head><body class="bg body" style="margin:0;background:#F6F4F7;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,Helvetica,Arial,sans-serif">' + (pre ? '<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">' + esc(pre) + '</div>' : "") + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="bg" style="background:#F6F4F7"><tr><td align="center" style="padding:24px 12px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px"><tr><td class="cd" style="background:#fff;border:1px solid #ECE8EE;border-radius:16px;overflow:hidden;padding:0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="background:#16110F;background-image:linear-gradient(125deg,#16110F 0%,#2B0B0B 55%,#7A0C0C 100%);padding:16px 26px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="vertical-align:middle"><table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="vertical-align:middle"><img src="' + LOGO + '" width="30" height="30" alt="" style="display:block;border-radius:50%"></td><td style="padding-left:10px;vertical-align:middle;color:#fff;font-size:12px;font-weight:700;letter-spacing:.22em"><span class="gw"><span class="gd">HARITT GROUP</span></span></td></tr></table></td><td align="right" style="vertical-align:middle"><span style="display:inline-block;border:1px solid rgba(255,255,255,.28);border-radius:99px;padding:4px 11px;color:#F3D9D9;font-size:10.5px;font-weight:700;letter-spacing:.12em;text-transform:uppercase"><span class="gw"><span class="gd">' + esc(label || "Business email") + '</span></span></span></td></tr></table></td></tr></table><div style="padding:26px 26px 28px"><div class="hd" style="font-size:21px;line-height:1.3;font-weight:700;color:#1B1A1C;margin:0 0 10px">' + title + '</div><div class="mt" style="font-size:15px;line-height:1.6;color:#4A4650">' + inner + '</div>' + (btn ? '<table role="presentation" cellpadding="0" cellspacing="0" style="margin:22px 0 6px"><tr><td class="cta" style="background:#A70D22;border-radius:10px"><a class="cta" href="' + esc(btn[1]) + '" style="display:inline-block;padding:13px 24px;color:#fff;text-decoration:none;font-weight:600;font-size:15px;border-radius:10px">' + esc(btn[0]) + '</a></td></tr></table>' : "") + '</div><div class="ft" style="background:#FAF7F3;border-top:1px solid #EEE7DF;padding:18px 26px;text-align:center;font-size:12.5px;line-height:1.7;color:#8A8492"><b class="tx" style="color:#3D3730;font-size:11px;letter-spacing:.28em">HARITT GROUP</b><br><span style="display:inline-block;margin-top:6px">Jaipur &middot; Bharatpur &middot; <a href="https://haritt.com" style="color:#8A8492;text-decoration:none">haritt.com</a></span><br><span style="font-size:11px">Govind Vihar A, Vatika Road, Sachivalay Nagar, <span style="white-space:nowrap">Sitapura, Jaipur, Rajasthan 302022</span><br>Behind Shiva Talkies, Sahyog Nagar, <span style="white-space:nowrap">Bharatpur, Rajasthan 321001</span></span><br><span style="display:inline-block;width:28px;border-top:1px solid #E3DBD1;margin:10px 0 4px;vertical-align:middle"></span><br><span style="font-size:10.5px">Private message from Haritt Group. Please do not forward.</span></div></td></tr></table></td></tr></table></body></html>';
}
async function sha(s) { const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)); return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, "0")).join(""); }
const mask = e => e.replace(/^(.).*(@.*)$/, "$1•••$2");
async function flush(env, addr, dest) {
  const l = await env.INBOX.list({ prefix: "q:" + addr + ":", limit: 100 }); let n = 0;
  for (const k of l.keys) { const v = await env.INBOX.get(k.name); if (!v) continue; let p; try { p = await unseal(env, v); } catch (e) { p = null; } if (!p) { continue; } if (await forward(env, p, dest, addr)) { await env.INBOX.delete(k.name); n++; } }
  return n;
}
/* fast admin check: the worker verifies the Firebase sign-in token itself (Google public keys). Apps Script is asked only once an hour per person. */
let JWKS = null, JWKT = 0;
async function jwks() { if (JWKS && JWKT > Date.now()) return JWKS; const r = await fetch("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"), j = await r.json(); JWKS = j.keys || []; JWKT = Date.now() + 3600000; return JWKS; }
const b64u = x => Uint8Array.from(atob(x.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(x.length / 4) * 4, "=")), c => c.charCodeAt(0));
async function verifyToken(t) {
  try {
    const [h, p, sg] = String(t).split("."); if (!h || !p || !sg) return null;
    const hd = JSON.parse(new TextDecoder().decode(b64u(h))), pl = JSON.parse(new TextDecoder().decode(b64u(p)));
    if (hd.alg !== "RS256") return null;
    const k = (await jwks()).find(x => x.kid === hd.kid); if (!k) return null;
    const key = await crypto.subtle.importKey("jwk", k, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64u(sg), new TextEncoder().encode(h + "." + p)))) return null;
    const now = Date.now() / 1000;
    if (pl.aud !== "harsh-reset" || pl.iss !== "https://securetoken.google.com/harsh-reset" || !(pl.exp > now) || pl.iat > now + 60 || !pl.sub || !pl.email || pl.email_verified !== true) return null;
    return String(pl.email).toLowerCase();
  } catch (e) { return null; }
}
async function adminTok(env, idToken) {
  const em = await verifyToken(idToken); if (!em) return false;
  const kk = "adm:" + (await sha(em)), c = await env.INBOX.get(kk);
  if (c) { try { const o = JSON.parse(c); return o.ok ? { ok: true, owner: !!o.owner } : false; } catch (e) {} }
  let res = false;
  try {
    const call = async body => JSON.parse(await (await fetch(SCRIPT, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify(body), redirect: "follow" })).text());
    const l = await call({ action: "admin_login", idToken });
    if (l && l.ok && l.sess) { const k2 = await call({ action: "admin_check", sess: l.sess }); res = k2 && k2.ok ? { ok: true, owner: !!k2.owner } : false; }
  } catch (e) { return false; }
  await env.INBOX.put(kk, JSON.stringify(res || { ok: false }), { expirationTtl: res ? 3600 : 120 });
  return res;
}
/* ---- Email addresses list, read here at the edge (Cloudflare + Resend in parallel). Apps Script only keeps a small state (setup links, done marks), copied to KV when it changes. ---- */
const ZONES = ["haritt.com", "thehvverse.com"], KEEP = ["developers@haritt.com", "join@haritt.com", "hr@haritt.com", "team@haritt.com", "verify@haritt.com", "support@thehvverse.com", "hello@haritt.com", "hello@thehvverse.com"];
async function scriptCall(body) { const r = await fetch(SCRIPT, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify(body), redirect: "follow" }); return JSON.parse(await r.text()); }
async function addrState(env, ctx, b) {
  const cur = await env.INBOX.get("addrst"); let o = null; try { o = cur ? JSON.parse(cur) : null; } catch (e) { o = null; }
  const refresh = async () => {
    let sess = String(b.sess || ""), s = sess ? await scriptCall({ action: "addr_state", sess }) : null;
    if (!s || !s.ok) { const l = await scriptCall({ action: "admin_login", idToken: b.idToken }); if (!l || !l.sess) return o; s = await scriptCall({ action: "addr_state", sess: l.sess }); }
    if (!s || !s.ok) return o;
    const v = JSON.stringify({ inv: s.inv || {}, done: s.done || {}, pending: s.pending || [] }); if (v !== cur) await env.INBOX.put("addrst", v); return JSON.parse(v);
  };
  if (b.fresh || !o) { try { return (await refresh()) || {}; } catch (e) { return o || {}; } }
  const lk = new Request("https://addrst.lock/1");   /* refresh in the background, at most every 2 minutes */
  if (!(await caches.default.match(lk))) { await caches.default.put(lk, new Response("1", { headers: { "Cache-Control": "max-age=120" } })); ctx.waitUntil(refresh().catch(() => {})); }
  return o;
}
async function addrList(env, ctx, adm, b) {
  if (!env.CFTOKEN || !env.CFACC) return { ok: false, error: "cf_missing" };
  const CF = "https://api.cloudflare.com/client/v4", H = { headers: { Authorization: "Bearer " + env.CFTOKEN } }, RK = { headers: { Authorization: "Bearer " + env.RESEND } };
  const cfj = async p => { const j = await (await fetch(CF + p, H)).json(); if (!j.success) throw new Error("cf"); return j; };
  const cfAll = async p => { let out = [], pg = 1; for (;;) { const j = await cfj(p + (p.includes("?") ? "&" : "?") + "per_page=50&page=" + pg); out = out.concat(j.result || []); const ri = j.result_info; if (!ri || pg >= (ri.total_pages || 1)) break; pg++; } return out; };
  const zid = async n => { const k = new Request("https://cfz.cache/" + n), c = await caches.default.match(k); if (c) return c.text(); const j = await cfj("/zones?name=" + n), id = (j.result && j.result[0] && j.result[0].id) || ""; if (id) await caches.default.put(k, new Response(id, { headers: { "Cache-Control": "max-age=86400" } })); return id; };
  const rj = u => fetch(u, RK).then(r => r.ok ? r.json() : { data: [] }).catch(() => ({ data: [] }));
  let dests, zr, mails, keys, st;
  try { [dests, zr, mails, keys, st] = await Promise.all([cfAll("/accounts/" + env.CFACC + "/email/routing/addresses"), Promise.all(ZONES.map(async z => ({ z, r: await cfAll("/zones/" + (await zid(z)) + "/email/routing/rules") }))), rj("https://api.resend.com/emails?limit=100"), rj("https://api.resend.com/api-keys?limit=100"), addrState(env, ctx, b)]); }
  catch (e) { return { ok: false, error: "cf_denied" }; }
  st = st || {}; const ver = {}; dests.forEach(d => { ver[String(d.email).toLowerCase()] = !!d.verified; });
  const rows = [];
  zr.forEach(({ z, r }) => r.forEach(x => { const m = (x.matchers || []).find(q => q.type === "literal" && q.field === "to"), a = (x.actions || []).find(q => q.type === "forward"), w = (x.actions || []).find(q => q.type === "worker" && String(q.value).indexOf("haritt-inbox") >= 0); if (!m || !(a || w)) return; const from = String(m.value).toLowerCase(), to = a ? (a.value || []) : []; rows.push({ id: x.tag, from, domain: z, to, enabled: x.enabled !== false, verified: to.every(t => ver[String(t).toLowerCase()] !== false), hw: !a, keep: KEEP.includes(from) }); }));
  const kuse = {}; (keys.data || []).forEach(k => { const mm = String(k.name || "").match(/^send-as (\S+@\S+) /); if (!mm) return; const o = kuse[mm[1].toLowerCase()] = kuse[mm[1].toLowerCase()] || { made: 0 }; o.made = Math.max(o.made, Date.parse(k.created_at) || 0); });
  const inv = st.inv || {}, done = st.done || {}, now = Date.now();
  rows.forEach(r => { const o = inv[r.from], k = kuse[r.from]; r.sa = done[r.from] ? { s: "connected", at: done[r.from] } : k ? { s: "key", at: k.made } : o ? { s: o.n > 0 ? "opened" : "sent", at: o.at || 0, exp: o.exp < now } : { s: "none" }; });
  const have = {}; rows.forEach(r => { have[r.from] = 1; });
  const snd = {}; (mails.data || []).forEach(m => { const f = String(m.from || "").toLowerCase(), mm = f.match(/<([^>]+)>/), ad = mm ? mm[1] : f.trim(); if (ZONES.includes(ad.split("@")[1]) && !have[ad]) { const o = snd[ad] = snd[ad] || { from: ad, n: 0, last: m.created_at }; o.n++; } });
  rows.sort((x, y) => x.domain === y.domain ? (x.from < y.from ? -1 : 1) : (x.domain < y.domain ? -1 : 1));
  const team = {}; await Promise.all(rows.filter(r => r.hw && okAddr(r.from)).map(async r => { const dv = await env.INBOX.get("dest:" + r.from); team[r.from] = { set: !!dv, gm: dv ? String(dv).split(",").map(z => adm.owner ? z.trim() : mask(z.trim())).join(", ") : "" }; }));
  return { ok: true, rows, pending: st.pending || [], domains: ZONES, senders: Object.values(snd), team, edge: true };
}
const ADM = new Map();   /* remember a checked session for 10 minutes, so one page load is not 5 slow trips to Apps Script */
async function admin(sess) {
  if (!sess) return false;
  const hit = ADM.get(sess); if (hit && hit.t > Date.now()) return hit.v;
  const v = await admin0(sess); if (v) { if (ADM.size > 200) ADM.clear(); ADM.set(sess, { v, t: Date.now() + 600000 }); } return v;
}
async function admin0(sess) {
  try { const r = await fetch(SCRIPT, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify({ action: "admin_check", sess }), redirect: "follow" }); const j = JSON.parse(await r.text()); return (j && j.ok) ? { ok: true, owner: !!j.owner } : false; } catch (e) { return false; }
}
/* ---------- sealed storage: AES-GCM, key only lives in a Cloudflare secret, nobody can browse content ---------- */
async function ck(env) { if (!env.BACKUP_KEY) return null; const raw = Uint8Array.from(atob(env.BACKUP_KEY), c => c.charCodeAt(0)); return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]); }
async function seal(env, o) { const k = await ck(env), t = JSON.stringify(o); if (!k) return t; const iv = crypto.getRandomValues(new Uint8Array(12)), c = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, k, new TextEncoder().encode(t))), u = new Uint8Array(12 + c.length); u.set(iv); u.set(c, 12); let b = ""; for (let i = 0; i < u.length; i += 8192) b += String.fromCharCode.apply(null, u.subarray(i, i + 8192)); return "e1:" + btoa(b); }
async function unseal(env, v) { if (!v) return null; if (v.slice(0, 3) !== "e1:") return JSON.parse(v); const k = await ck(env); if (!k) return null; const u = Uint8Array.from(atob(v.slice(3)), c => c.charCodeAt(0)); return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: u.subarray(0, 12) }, k, u.subarray(12)))); }
async function audit(env, what, addr) { try { await env.INBOX.put("a:" + String(Date.now()).padStart(14, "0") + "-" + crypto.randomUUID().slice(0, 4), JSON.stringify({ at: new Date().toISOString(), what, addr }), { expirationTtl: 90 * 86400 }); } catch (e) {} }
async function keep(env, addr, p, status, size) {
  const id = String(Date.now()).padStart(14, "0") + "-" + crypto.randomUUID().slice(0, 6), q = p.atts && p.atts.length && size > QBIG ? Object.assign({}, p, { atts: [] }) : p;
  try { await env.INBOX.put("b:" + addr + ":" + id, await seal(env, q), { expirationTtl: QTTL, metadata: { at: new Date().toISOString(), st: status, d: String(p.fromAddr || "").split("@")[1] || "" } }); } catch (e) {}   /* if the free storage limit is reached, mail is still passed on, only the safety copy is skipped */
  return id;
}
async function getSeq(env, a) { try { return (await unseal(env, await env.INBOX.get("seq:" + a))) || {}; } catch (e) { return {}; } }
async function putSeq(env, a, q) { await env.INBOX.put("seq:" + a, await seal(env, q), { expirationTtl: 90 * 86400 }); }
/* set-up mail sequence: Welcome, then up to 2 automatic reminders (after 2 days, then 3 more). Every send is counted per address. */
async function sendInvite(env, a, to) {
  const q = await getSeq(env, a), first = !(q.sent || []).length, n = nm(a);
  const t = crypto.randomUUID().replace(/-/g, ""), link = SETUP + "?t=" + t;
  await env.INBOX.put("tok:" + t, JSON.stringify({ addr: a, exp: Date.now() + 7 * 86400000, sends: 0 }), { expirationTtl: 7 * 86400 });
  const note = '<p class="mt" style="margin:14px 0 0;font-size:13.5px;color:#6B6670">Any Gmail you use daily works, it need not be the one you gave Haritt. Takes about 20 seconds. The link works for 7 days. Only you can see your Gmail.</p>';
  const ok = await resend(env, first
    ? { from: "Haritt Group <" + FWD + ">", to: [to], subject: "Your business email address is ready", html: card("Hi " + esc(n) + ",", "Your business email address is ready." + idbox(a) + "Set it up once, so its mail arrives in your own Gmail:" + steps(["Enter your personal Gmail address", "Type the 6 digit code we send there", "Done. Mail sent to <b>" + esc(a) + "</b> arrives in your Gmail"]) + note, ["Set up with your Gmail", link], "One quick step to get your Haritt mail in your own Gmail."), text: "Hi " + n + ",\n\nYour business email address is ready: " + a + "\n\nSet it up once so its mail arrives in your own Gmail:\n1. Enter the same Gmail you shared with Haritt (the one you joined with)\n2. Type the 6 digit code we send there\n3. Done. Mail sent to " + a + " arrives in your Gmail\n\nSet up with your Gmail (about 20 seconds, link works 7 days): " + link + "\n\nHaritt Group" }
    : { from: "Haritt Group <" + FWD + ">", to: [to], subject: "Finish setting up " + a, html: card("Hi " + esc(n) + ",", "Mail sent to your business email address is being held safely for you." + idbox(a) + "Choose your Gmail and it arrives there. Same 20 second steps:" + steps(["Enter your personal Gmail address", "Type the 6 digit code we send there"]) + note, ["Set up with your Gmail", link], "Your Haritt mail is waiting for you."), text: "Hi " + n + ",\n\nMail sent to " + a + " is being held safely for you. Choose your Gmail and it arrives there (about 20 seconds, link works 7 days): " + link + "\n\nHaritt Group" });
  if (ok) { q.to = to; q.done = ""; q.sent = (q.sent || []).concat([{ t: new Date().toISOString(), k: first ? "welcome" : "reminder" }]); await putSeq(env, a, q); }
  return { ok, link, first };
}
async function seqDone(env, a) { const q = await getSeq(env, a); if ((q.sent || []).length) { q.done = new Date().toISOString(); await putSeq(env, a, q); } }
/* live free-plan usage for the Expiry page (no waiting for a rebuild) */
async function usage(env) {
  const out = [], pc = (u, m) => Math.round(100 * u / m), now = new Date(), day = now.toISOString().slice(0, 10), mon = day.slice(0, 7);
  const add = (name, u, m, note) => out.push({ name, used: u, max: m, pct: pc(u, m), note });
  const rs = (async () => { let td = 0, mo = 0, after = ""; for (let i = 0; i < 8; i++) { const r = await fetch("https://api.resend.com/emails?limit=100" + (after ? "&after=" + after : ""), { headers: { Authorization: "Bearer " + env.RESEND } }); if (!r.ok) throw new Error("resend " + r.status); const j = await r.json(), d = j.data || []; if (!d.length) break; for (const m of d) { const c = String(m.created_at || ""); if (c.slice(0, 7) === mon) mo++; if (c.slice(0, 10) === day) td++; } if (!j.has_more || String(d[d.length - 1].created_at || "").slice(0, 7) < mon) break; after = d[d.length - 1].id; } add("Resend mails today", td, 100, "Free plan limit, assumed"); add("Resend mails this month", mo, 3000, "Free plan limit, assumed"); })().catch(() => {});
  const cf = (async () => { if (!env.CFTOKEN || !env.CFACC) return; const q = "query{viewer{accounts(filter:{accountTag:\"" + env.CFACC + "\"}){w:workersInvocationsAdaptive(limit:1000,filter:{datetime_geq:\"" + day + "T00:00:00Z\",datetime_leq:\"" + now.toISOString().slice(0, 19) + "Z\"}){sum{requests}} k:kvOperationsAdaptiveGroups(limit:100,filter:{date_geq:\"" + day + "\"}){sum{requests} dimensions{actionType}}}}}"; const r = await fetch("https://api.cloudflare.com/client/v4/graphql", { method: "POST", headers: { Authorization: "Bearer " + env.CFTOKEN, "Content-Type": "application/json" }, body: JSON.stringify({ query: q }) }), a = ((await r.json()).data.viewer.accounts || [])[0]; if (!a) return; add("Cloudflare Workers requests today", (a.w || []).reduce((n, z) => n + z.sum.requests, 0), 100000, "Free plan limit"); const kv = {}; for (const z of a.k || []) kv[z.dimensions.actionType] = (kv[z.dimensions.actionType] || 0) + z.sum.requests; add("Cloudflare storage writes today", kv.write || 0, 1000, "Free plan limit"); add("Cloudflare storage list calls today", kv.list || 0, 1000, "Free plan limit"); add("Cloudflare storage reads today", kv.read || 0, 100000, "Free plan limit"); })().catch(() => {});
  await Promise.all([rs, cf]); return out;
}
const okAddr = a => /^[a-z0-9][a-z0-9._-]{0,60}@haritt\.com$/.test(a);

export default {
  async email(message, env) {
    const to = String(message.to || "").toLowerCase(), size = message.rawSize || 0;
    if (String(message.from || "").toLowerCase() === FWD) return;
    if (to === "inbox@haritt.com") {   /* old pilot inbox, read in admin */
      let raw = size > MAX * 3 ? "" : bin(await new Response(message.raw).arrayBuffer());
      const p = raw ? parse(raw.slice(0, MAX * 3)) : { subject: "(too large to keep)", from: message.from, to: message.to, date: "", text: "", atts: [] };
      const id = String(Date.now()).padStart(14, "0") + "-" + crypto.randomUUID().slice(0, 6);
      const m = { subject: p.subject, from: p.from, to: p.to, date: p.date, text: p.text.slice(0, 60000), att: p.atts.map(a => a.filename).slice(0, 20), rcpt: message.to, env: message.from, read: false, at: new Date().toISOString() };
      await env.INBOX.put("m:" + id, JSON.stringify(m), { expirationTtl: TTL, metadata: { s: m.subject.slice(0, 140), f: m.from.slice(0, 120), to: String(message.to).slice(0, 80), at: m.at, r: 0, n: m.att.length, p: m.text.replace(/\s+/g, " ").slice(0, 110) } });
      return;
    }
    if (await env.INBOX.get("off:" + to)) { message.setReject("Mailbox unavailable"); return; }
    const dest = await env.INBOX.get("dest:" + to);
    let p;
    if (size > BIG) p = { subject: "Large mail from " + message.from, fromAddr: "", fromName: String(message.from), text: "A mail to " + to + " was too large to pass on (over 12 MB). Ask the sender to send it again with smaller files.", html: "", atts: [] };
    else p = parse(bin(await new Response(message.raw).arrayBuffer()));
    if (!p.fromAddr && /^[^@\s]+@[^@\s]+$/.test(String(message.from))) p.fromAddr = String(message.from);
    if (dest) {
      const bid = await keep(env, to, p, "sent", size);
      try { await flush(env, to, dest); } catch (e) {}   /* deliver anything that waited before the inbox was set */   /* sealed 30-day safety copy, deleted automatically */
      if (await forward(env, p, dest, to)) return;
      try { await message.forward(String(dest).split(",")[0].trim()); return; } catch (e) {}   /* only works while Cloudflare already trusts this address */
      try { await env.INBOX.put("b:" + to + ":" + bid, await seal(env, p), { expirationTtl: QTTL, metadata: { at: new Date().toISOString(), st: "failed", d: String(p.fromAddr || "").split("@")[1] || "" } }); } catch (e) {}
      const own = await env.INBOX.get("dest:harsh.goyal@haritt.com");   /* tell the Owner, without any mail content */
      if (own) await resend(env, { from: "Haritt Alerts <" + FWD + ">", to: own.split(",").map(x => x.trim()), subject: "Haritt: a mail could not be delivered", text: "A mail to " + to + " could not be passed on to its Gmail. A safe copy is kept for 30 days. Open Admin, Mail, Inbox, Safety copy to send it again.\nhttps://haritt.com/admin/mailcenter/" });
    }
    if (size > QBIG) p.atts = [];
    const id = String(Date.now()).padStart(14, "0") + "-" + crypto.randomUUID().slice(0, 6);
    try { await env.INBOX.put("q:" + to + ":" + id, await seal(env, p), { expirationTtl: QTTL }); } catch (e) { message.setReject("Temporary problem, please send again in a few minutes"); }
  },
  async scheduled(ev, env) {   /* every 5 min: deliver anything waiting for an address that now has a Gmail */
    try { await fetch(SCRIPT, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify({ action: "ping" }), redirect: "follow" }); } catch (e) {}   /* keeps the admin backend warm, so pages do not wait for a cold start */
    const l = await env.INBOX.list({ prefix: "q:", limit: 500 }), seen = {};
    for (const k of l.keys) { const a = k.name.split(":")[1]; if (seen[a]) continue; seen[a] = 1; const d = await env.INBOX.get("dest:" + a); if (d) await flush(env, a, d); }
    if (new Date().getUTCMinutes() % 15 >= 5) return;   /* the reminder check runs every 15 minutes, keeping us far below the free daily limit */
    const sl = await env.INBOX.list({ prefix: "seq:", limit: 200 });
    for (const k of sl.keys) {
      const a = k.name.slice(4); if (await env.INBOX.get("dest:" + a) || await env.INBOX.get("off:" + a)) continue;
      const q = await getSeq(env, a), n = (q.sent || []).length; if (!q.to || q.done || n < 1 || n >= 3) continue;
      const wait = (n === 1 ? 2 : 3) * 86400000; if (Date.now() - new Date(q.sent[n - 1].t).getTime() > wait) await sendInvite(env, a, q.to);
    }
  },
  async fetch(req, env, ctx) {
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (req.method === "GET") {
      const sp = new URL(req.url).searchParams.get("stop");
      if (sp && /^[0-9a-f]{32}$/.test(sp)) {
        const v = await env.INBOX.get("stp:" + sp); let msg = "This link is no longer valid.";
        if (v) { const o = JSON.parse(v); await env.INBOX.delete("dest:" + o.addr); await env.INBOX.delete("stp:" + sp); await audit(env, "stopped_by_owner_of_gmail", o.addr); msg = "Done. Mail for " + o.addr + " is no longer sent to this Gmail."; }
        return new Response("<!doctype html><meta name=viewport content='width=device-width,initial-scale=1'><body style='font-family:system-ui;margin:0;display:grid;place-items:center;min-height:100vh;background:#F6F4F7;color:#1B1A1C'><div style='max-width:420px;padding:28px;text-align:center'><h2>Haritt Group</h2><p>" + esc(msg) + "</p></div>", { headers: { "content-type": "text/html;charset=utf-8" } });
      }
    }
    if (req.method !== "POST") return json({ ok: true, service: "Haritt mail" });
    let b = {}; try { b = JSON.parse(await req.text()); } catch (e) { return json({ ok: false, error: "bad" }); }
    /* ---- public: person sets their own inbox (link + code) ---- */
    if (b.action === "inv_get" || b.action === "otp_send" || b.action === "otp_check") {
      const t = String(b.t || ""); if (!/^[0-9a-f]{32}$/.test(t)) return json({ ok: false, error: "link" });
      const tv = await env.INBOX.get("tok:" + t); if (!tv) return json({ ok: false, error: "link" });
      const tk = JSON.parse(tv);
      if (b.action === "inv_get") return json({ ok: true, addr: tk.addr });
      if (b.action === "otp_send") {
        const g = String(b.gmail || "").trim().toLowerCase();
        if (!OKMAIL.test(g) || /@(haritt\.com|thehvverse\.com)$/.test(g)) return json({ ok: false, error: "gmail" });
        if ((tk.sends || 0) >= 5) return json({ ok: false, error: "many" });
        tk.sends = (tk.sends || 0) + 1; await env.INBOX.put("tok:" + t, JSON.stringify(tk), { expirationTtl: Math.max(60, Math.floor((tk.exp - Date.now()) / 1000)) });
        const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
        await env.INBOX.put("otp:" + t, JSON.stringify({ h: await sha(code + t), g, tries: 0 }), { expirationTtl: 600 });
        const ok = await resend(env, { from: "Haritt Group <" + FWD + ">", to: [g], subject: "Your Haritt code: " + code, html: card("Your code is " + code, "Enter this code on the setup page to finish setting up <b>" + esc(tk.addr) + "</b>. It works for 10 minutes.<div class=\"bx lb\" style=\"margin:16px 0 4px;padding:16px;border-radius:12px;background:#FBEDEF;text-align:center;font-size:30px;letter-spacing:.3em;font-weight:700;color:#A70D22\">" + code + "</div><p class=\"mt\" style=\"margin:12px 0 0;font-size:13.5px;color:#6B6670\">If you did not ask for this, you can ignore this mail.</p>", null, "Your 6 digit code for Haritt."), text: "Your Haritt code is " + code + ". It works for 10 minutes. Enter it on the setup page for " + tk.addr + ". If you did not ask for this, ignore this mail." });
        return json(ok ? { ok: true, to: mask(g) } : { ok: false, error: "send" });
      }
      const ov = await env.INBOX.get("otp:" + t); if (!ov) return json({ ok: false, error: "expired" });
      const o = JSON.parse(ov); if (o.tries >= 5) return json({ ok: false, error: "many" });
      if ((await sha(String(b.code || "").replace(/\D/g, "") + t)) !== o.h) { o.tries++; await env.INBOX.put("otp:" + t, JSON.stringify(o), { expirationTtl: 600 }); return json({ ok: false, error: "code" }); }
      await env.INBOX.put("dest:" + tk.addr, o.g); await env.INBOX.delete("tok:" + t); await env.INBOX.delete("otp:" + t);
      const n = await flush(env, tk.addr, o.g); await seqDone(env, tk.addr);
      await resend(env, { from: "Haritt Group <" + FWD + ">", to: [o.g], subject: "You are all set: " + tk.addr, html: card("You are all set", "Mail sent to <b>" + esc(tk.addr) + "</b> now arrives here, in your Gmail." + (n ? "<br><br>" + n + " mail" + (n > 1 ? "s that were" : " that was") + " waiting " + (n > 1 ? "have" : "has") + " been delivered." : "") + "<br><br>To reply as " + esc(tk.addr) + " from Gmail, ask the team for the Send as link.", null, "Your Haritt mail now arrives in this Gmail."), text: "You are all set. Mail sent to " + tk.addr + " now arrives in this Gmail." + (n ? " " + n + " waiting mail(s) delivered." : "") });
      return json({ ok: true, addr: tk.addr, gmail: mask(o.g), waiting: n });
    }
    /* ---- admin ---- */
    const adm = b.idToken ? await adminTok(env, b.idToken) : await admin(b.sess); if (!adm) return json({ ok: false, error: "login" }, 401);
    if (b.action === "usage") {   /* one shared answer for 30 s, so many open tabs never hit the Resend or Cloudflare limits */
      const ck = new Request("https://usage.cache/v1"), hit = await caches.default.match(ck);
      if (hit) return json(await hit.json());
      const o = { ok: true, limits: await usage(env), at: new Date().toISOString() };
      if (o.limits.length) await caches.default.put(ck, new Response(JSON.stringify(o), { headers: { "Cache-Control": "max-age=30", "Content-Type": "application/json" } }));
      return json(o);
    }
    if (b.action === "health") {   /* System health page: live sites, workers and email */
      try {
      const ck = new Request("https://health.cache/v2"), hit = await caches.default.match(ck); if (hit && !b.fresh) return json(await hit.json());
      const ping = async (u, m) => { const t0 = Date.now(); try { const ac = new AbortController(); const tm = setTimeout(() => ac.abort(), 10000); const r = await fetch(u, { method: m || "GET", redirect: "manual", signal: ac.signal, headers: { "User-Agent": "haritt-health" } }); clearTimeout(tm); return { code: r.status, ms: Date.now() - t0 }; } catch (e) { return { code: 0, ms: Date.now() - t0 }; } };
      const SITES = ["haritt.com", "thehvverse.com", "developers.haritt.com", "workspace.developers.haritt.com", "portal.developers.haritt.com"];
      const WK = [["haritt-join", "https://haritt-join.harittgroup.workers.dev/"], ["portal-api", "https://portal-api.harittgroup.workers.dev/"]];
      const [sites, workers, email] = await Promise.all([
        Promise.all(SITES.map(async h => ({ host: h, ...(await ping("https://" + h + "/")) }))),
        Promise.all(WK.map(async w => ({ name: w[0], ...(await ping(w[1])) }))),
        (async () => { try {
          const H = { headers: { Authorization: "Bearer " + env.RESEND } };
          const [d, m] = await Promise.all([fetch("https://api.resend.com/domains", H), fetch("https://api.resend.com/emails?limit=100", H)]);
          const dj = d.ok ? await d.json() : { data: [] }, mj = m.ok ? await m.json() : { data: [] };
          const since = Date.now() - 7 * 864e5, by = {}; let n = 0;
          for (const x of (mj.data || [])) { if (Date.parse(String(x.created_at || "").replace(" ", "T")) < since) continue; n++; const e = String(x.last_event || "sent"); by[e] = (by[e] || 0) + 1; }
          return { ok: d.ok, domains: (dj.data || []).map(x => ({ name: x.name, status: x.status })), n, by };
        } catch (e) { return { ok: false, domains: [], n: 0, by: {} }; } })()
      ]);
      workers.unshift({ name: "haritt-inbox", code: 200, ms: 0 });
      const FS = p => ping("https://firestore.googleapis.com/v1/projects/" + p + "/databases/(default)/documents/health/ping");
      const SP = async (n, u, page) => { try { const r = await fetch(u, { headers: { "User-Agent": "haritt-health" } }); const j = await r.json(); return { name: n, ind: (j.status || {}).indicator || "unknown", desc: (j.status || {}).description || "", page }; } catch (e) { return { name: n, ind: "unknown", desc: "", page }; } };
      const [db1, db2, svc] = await Promise.all([FS("harsh-reset"), FS("haritt-workspace"),
        Promise.all([SP("GitHub", "https://www.githubstatus.com/api/v2/status.json", "https://www.githubstatus.com/"), SP("Cloudflare", "https://www.cloudflarestatus.com/api/v2/status.json", "https://www.cloudflarestatus.com/"), SP("Resend", "https://resend-status.com/api/v2/status.json", "https://resend-status.com/")])]);
      const firebase = [{ name: "Admin database", project: "harsh-reset", ...db1 }, { name: "Workspace database", project: "haritt-workspace", ...db2 }];
      const o = { ok: true, sites, workers, email, firebase, services: svc, at: new Date().toISOString() };
      await caches.default.put(ck, new Response(JSON.stringify(o), { headers: { "Cache-Control": "max-age=86400", "Content-Type": "application/json" } }));   /* one live check a day; Check now on the page forces a new one */
      return json(o);
      } catch (e) { return json({ ok: false, error: "check failed: " + String(e && e.message || e).slice(0, 80) }); }
    }
    if (b.action === "seoedit") { b.id = "seoedit"; b.action = "run"; b.inputs = { data: JSON.stringify(b.data || {}).slice(0, 60000) }; }
    if (b.action === "jobs" || b.action === "run" || b.action === "steps") {   /* Automations page: live job status, Run now, live steps */
      const R1 = "harittgroup/haritt.com", R2 = "Haritt-Developers/developers-src";
      const WF = { seoedit: [R1, "seo-edit.yml"], status: [R2, "system-status.yml"], resend: [R2, "resend-status.yml"], seo: [R1, "seo.yml"], sync: [R1, "resend-sync.yml"], calremind: [R1, "cal-remind.yml"], changelog: [R1, "changelog.yml"], backup: [R2, "firestore-backup.yml"], dmarc: [R2, "dmarc-ramp.yml"], cfconfig: [R2, "cloudflare-config.yml"], workers: [R2, "cloudflare-worker.yml"], inbox: [R1, "cloudflare-inbox.yml"], pull: [R1, "status-pull.yml"], rules: [R2, "firestore-rules.yml"], scripts: [R2, "apps-script-reload.yml"], playbooks: [R1, "playbooks.yml"] };
      const tok = env.GH_RUN || "", gh = (path, init) => fetch("https://api.github.com" + path, { ...(init || {}), headers: { Accept: "application/vnd.github+json", "User-Agent": "haritt-admin", "X-GitHub-Api-Version": "2022-11-28", ...(tok ? { Authorization: "Bearer " + tok } : {}), ...((init && init.headers) || {}) } });
      const pick = r => r ? { st: r.status, cc: r.conclusion, at: r.created_at, start: r.run_started_at, upd: r.updated_at, url: r.html_url, rid: r.id, ev: r.event, n: r.run_number } : null;
      if (b.action === "jobs") {
        const ck = new Request("https://jobs.cache/v1/" + (tok ? 1 : 0)), hit = await caches.default.match(ck); if (hit && !b.fresh) return json(await hit.json());
        const out = {}; await Promise.all(Object.keys(WF).map(async k => { const [r, f] = WF[k]; if (k === "seoedit" || (!tok && r === R2)) return; try { const x = await gh("/repos/" + r + "/actions/workflows/" + f + "/runs?per_page=1"); if (x.ok) out[k] = pick(((await x.json()).workflow_runs || [])[0]); else out[k] = { err: "GitHub " + x.status }; } catch (e) { out[k] = { err: "network" }; } }));
        const o = { ok: true, jobs: out, canRun: !!tok, at: new Date().toISOString() };
        await caches.default.put(ck, new Response(JSON.stringify(o), { headers: { "Cache-Control": "max-age=8", "Content-Type": "application/json" } }));
        return json(o);
      }
      const w = WF[b.id]; if (!w) return json({ ok: false, error: "unknown job" });
      if (b.action === "steps") {
        if (!b.rid || (!tok && w[0] === R2)) return json({ ok: false, error: "no run" });
        const [ru, jo] = await Promise.all([gh("/repos/" + w[0] + "/actions/runs/" + Number(b.rid)), gh("/repos/" + w[0] + "/actions/runs/" + Number(b.rid) + "/jobs")]);
        if (!ru.ok) return json({ ok: false, error: "GitHub " + ru.status });
        const run = await ru.json(), js = jo.ok ? ((await jo.json()).jobs || []) : [];
        const steps = []; js.forEach(j => (j.steps || []).forEach(st => { if (!/^(Set up job|Complete job|Post |Run actions\/checkout)/.test(st.name)) steps.push({ n: st.name, st: st.status, cc: st.conclusion }); }));
        return json({ ok: true, run: pick(run), steps });
      }
      if (!tok) return json({ ok: false, error: "no key" });
      const lk = new Request("https://run.lock/" + b.id); if (b.id !== "seoedit" && await caches.default.match(lk)) return json({ ok: false, error: "just started" });
      const since = Date.now() - 5000;
      const d = await gh("/repos/" + w[0] + "/actions/workflows/" + w[1] + "/dispatches", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b.inputs ? { ref: "main", inputs: b.inputs } : { ref: "main" }) });
      if (d.status !== 204) return json({ ok: false, error: "GitHub " + d.status });
      await caches.default.put(lk, new Response("1", { headers: { "Cache-Control": "max-age=45" } }));
      await caches.default.delete(new Request("https://jobs.cache/v1/1"));
      for (let i = 0; i < 6; i++) {   /* find the new run so the page can follow it */
        await new Promise(r => setTimeout(r, 1500));
        const x = await gh("/repos/" + w[0] + "/actions/workflows/" + w[1] + "/runs?per_page=3&event=workflow_dispatch");
        if (x.ok) { const r = ((await x.json()).workflow_runs || []).find(z => Date.parse(z.created_at) >= since); if (r) return json({ ok: true, run: pick(r) }); }
      }
      return json({ ok: true, run: null });
    }
    if (b.action === "mail_html") {   /* one sent email's content for the Sent preview, straight from Resend (our open-tracking image removed, so opening it here never counts as "opened") */
      const id = String(b.rid || ""); if (!/^[0-9a-f-]{20,60}$/i.test(id)) return json({ ok: false, error: "id" });
      const ck = new Request("https://mailhtml.cache/" + id), hit = await caches.default.match(ck); if (hit) return json(await hit.json());
      const r = await fetch("https://api.resend.com/emails/" + id, { headers: { Authorization: "Bearer " + env.RESEND } }); if (!r.ok) return json({ ok: false, error: "gone" });
      const j = await r.json(); let h = j.html || (j.text ? "<pre style='white-space:pre-wrap;font:14px/1.6 -apple-system,Segoe UI,Arial'>" + esc(j.text) + "</pre>" : "");
      if (!h) return json({ ok: false, error: "gone" });
      h = h.replace(/<img[^>]*[?&]o=[^>]*>/gi, "");
      const out = { ok: true, html: h }; await caches.default.put(ck, new Response(JSON.stringify(out), { headers: { "Cache-Control": "max-age=86400" } })); return json(out);
    }
    if (b.action === "mails_rs") {   /* Team mail header + Sent list, straight from Resend (fast); the page adds the full log from Apps Script after */
      const ck = new Request("https://mailsrs.cache/v1"), hit = await caches.default.match(ck); if (hit) return json(await hit.json());
      let rows = [];
      try { const r = await fetch("https://api.resend.com/emails?limit=100", { headers: { Authorization: "Bearer " + env.RESEND } }); if (r.ok) rows = ((await r.json()).data || []).map(x => ({ id: "RS-" + x.id, rid: x.id, at: String(x.created_at || "").replace(" ", "T").replace(/\+00$/, "Z"), from: x.from || "", to: (x.to || []).join(", "), cc: (x.cc || []).join(", "), subject: x.subject || "", status: x.last_event || "sent", via: "resend", src: "resend" })); } catch (e) {}
      const out = { ok: true, rows }; await caches.default.put(ck, new Response(JSON.stringify(out), { headers: { "Cache-Control": "max-age=20" } })); return json(out);
    }
    if (b.action === "addr_list") return json(await addrList(env, ctx, adm, b));
    if (b.action === "team") {
      const out = {}; await Promise.all((Array.isArray(b.addrs) ? b.addrs : []).slice(0, 200).map(async a => { const x = String(a).toLowerCase(); if (!okAddr(x)) return; const [q, dv] = await Promise.all([getSeq(env, x), env.INBOX.get("dest:" + x)]); const l = dv ? { keys: [] } : await env.INBOX.list({ prefix: "q:" + x + ":", limit: 100 });   /* list calls are limited on the free plan: only count waiting mail for people who have no Gmail yet */ out[x] = { set: !!dv, gm: dv ? String(dv).split(",").map(z => adm.owner ? z.trim() : mask(z.trim())).join(", ") : "", waiting: l.keys.length, sent: (q.sent || []).map(m => ({ t: m.t, k: m.k })), known: !!q.to, done: q.done || "" }; }));
      return json({ ok: true, team: out });
    }
    if (b.action === "invite") {
      const a = String(b.addr || "").toLowerCase(); if (!okAddr(a)) return json({ ok: false, error: "addr" });
      let to = String(b.to || "").trim().toLowerCase(); if (!to) to = (await getSeq(env, a)).to || "";
      if (to) {
        if (!OKMAIL.test(to) || /@(haritt\.com|thehvverse\.com)$/.test(to)) return json({ ok: false, error: "gmail" });
        const r = await sendInvite(env, a, to); await audit(env, "invite_mail", a);
        return json(r.ok ? { ok: true, link: r.link, sent: true } : { ok: false, error: "send" });
      }
      const t = crypto.randomUUID().replace(/-/g, "");
      await env.INBOX.put("tok:" + t, JSON.stringify({ addr: a, exp: Date.now() + 7 * 86400000, sends: 0 }), { expirationTtl: 7 * 86400 });
      return json({ ok: true, link: SETUP + "?t=" + t });
    }
    if (b.action === "remove") {   /* person leaves: mail stops, their Send as keys are deleted */
      const a = String(b.addr || "").toLowerCase(); if (!okAddr(a) || a === "harsh.goyal@haritt.com") return json({ ok: false, error: "addr" });
      await env.INBOX.delete("dest:" + a); await env.INBOX.put("off:" + a, "1"); await audit(env, "removed", a);
      let keys = 0;
      try { const r = await fetch("https://api.resend.com/api-keys", { headers: { Authorization: "Bearer " + env.RESEND } }), j = await r.json(); for (const k of (j.data || [])) if (String(k.name || "").toLowerCase().indexOf("send-as " + a) === 0) { const d = await fetch("https://api.resend.com/api-keys/" + k.id, { method: "DELETE", headers: { Authorization: "Bearer " + env.RESEND } }); if (d.ok) keys++; } } catch (e) {}
      return json({ ok: true, keys });
    }
    if (b.action === "backup_list") {
      const a = String(b.addr || "").toLowerCase(); if (!okAddr(a)) return json({ ok: false, error: "addr" });
      const l = await env.INBOX.list({ prefix: "b:" + a + ":", limit: 200 });
      return json({ ok: true, items: l.keys.map(k => ({ id: k.name.slice(("b:" + a + ":").length), at: (k.metadata || {}).at, st: (k.metadata || {}).st, d: (k.metadata || {}).d })).reverse() });
    }
    if (b.action === "backup_resend") {   /* only ever to that person's own saved Gmail, never to a typed address */
      const a = String(b.addr || "").toLowerCase(), id = String(b.id || ""); if (!okAddr(a) || !/^[0-9]{14}-[0-9a-f]{6}$/.test(id)) return json({ ok: false, error: "id" });
      const dest = await env.INBOX.get("dest:" + a); if (!dest) return json({ ok: false, error: "noinbox" });
      let p; try { p = await unseal(env, await env.INBOX.get("b:" + a + ":" + id)); } catch (e) { p = null; }
      if (!p) return json({ ok: false, error: "gone" });
      const ok = await forward(env, p, dest, a); await audit(env, ok ? "resend" : "resend_failed", a);
      return json({ ok });
    }
    if (b.action === "audit") { const l = await env.INBOX.list({ prefix: "a:", limit: 100 }); const o = []; for (const k of l.keys.slice(-50)) { const v = await env.INBOX.get(k.name); if (v) o.push(JSON.parse(v)); } return json({ ok: true, items: o.reverse() }); }
    if (b.action === "set") {   /* owner sets someone's Gmail directly, no code */
      if (!adm.owner) return json({ ok: false, error: "owner" });
      const a = String(b.addr || "").toLowerCase(), gl = String(b.gmail || "").toLowerCase().split(/[,\s;]+/).filter(Boolean).slice(0, 8), g = gl.join(",");
      if (!okAddr(a) || !gl.length) return json({ ok: false, error: "addr" });
      if (gl.some(x => !OKMAIL.test(x) || /@(haritt\.com|thehvverse\.com)$/.test(x))) return json({ ok: false, error: "gmail" });
      await env.INBOX.delete("off:" + a); await env.INBOX.put("dest:" + a, g); await audit(env, "inbox_set", a);
      const n = await flush(env, a, g);
      const st = crypto.randomUUID().replace(/-/g, ""); await env.INBOX.put("stp:" + st, JSON.stringify({ addr: a, g }), { expirationTtl: 30 * 86400 });
      for (const x of gl) await resend(env, { from: "Haritt Group <" + FWD + ">", to: [x], subject: "Your business email address is ready", html: card("Hi " + esc(nm(a)) + ",", "Your business email address is ready." + idbox(a) + "Mail sent to it now arrives in this Gmail." + '<p class="mt" style="margin:14px 0 0;font-size:12.5px;color:#8A8492">Not expected? <a href="https://haritt-inbox.harittgroup.workers.dev/?stop=' + st + '" style="color:#8A8492;text-decoration:underline">Stop this</a></p>', null, "Your business email address is ready.", "Business email") });
      return json({ ok: true, waiting: n });
    }
    if (b.action === "unset") { const a = String(b.addr || "").toLowerCase(); if (!okAddr(a)) return json({ ok: false, error: "addr" }); await env.INBOX.delete("dest:" + a); await audit(env, "inbox_cleared", a); return json({ ok: true }); }
    if (b.action === "list") {
      const l = await env.INBOX.list({ prefix: "m:", limit: 200 });
      return json({ ok: true, items: l.keys.map(k => Object.assign({ id: k.name.slice(2) }, k.metadata || {})).reverse() });
    }
    const id = String(b.id || ""); if (!/^[0-9]{14}-[0-9a-f]{6}$/.test(id)) return json({ ok: false, error: "id" });
    if (b.action === "get") {
      const v = await env.INBOX.get("m:" + id); if (!v) return json({ ok: false, error: "gone" });
      const m = JSON.parse(v); if (!m.read) { m.read = true; await env.INBOX.put("m:" + id, JSON.stringify(m), { expirationTtl: TTL, metadata: { s: m.subject.slice(0, 140), f: m.from.slice(0, 120), to: String(m.rcpt).slice(0, 80), at: m.at, r: 1, n: (m.att || []).length, p: m.text.replace(/\s+/g, " ").slice(0, 110) } }); }
      return json({ ok: true, m });
    }
    if (b.action === "del") { await env.INBOX.delete("m:" + id); return json({ ok: true }); }
    return json({ ok: false, error: "action" });
  }
};
