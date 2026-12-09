'use strict';
/* دليل التسوية — خادم الحلول (Cloud Run function: hal)
   يستقبل معطيات التمرين من التطبيق، يتأكد من اشتراك التلميذ، ويرجّع الحل.
   كود الحساب نفسه محفوظ في Firestore (srv/main) ويُرفع من تطبيق الإدارة. */
const zlib = require('zlib');
const vm = require('vm');

function dec(x){ // decode Set/Map/special numbers
  if (x === null || typeof x !== 'object') return x;
  if (Array.isArray(x)) return x.map(dec);
  if ('$set' in x) return new Set(x.$set.map(dec));
  if ('$map' in x) return new Map(x.$map.map(e => [dec(e[0]), dec(e[1])]));
  if ('$num' in x) return Number(x.$num);
  if ('$u' in x) return undefined;
  const o = {}; for (const k in x) if (k !== '__proto__' && k !== 'constructor' && k !== 'prototype') o[k] = dec(x[k]); return o;
}
function enc(x, seen){
  if (typeof x === 'number' && !isFinite(x)) return { $num: String(x) };
  if (x === undefined) return { $u: 1 };
  if (x === null || typeof x !== 'object') return typeof x === 'function' ? null : x;
  seen = seen || new Set(); if (seen.has(x)) return null; seen.add(x);
  let r;
  if (x instanceof Set) r = { $set: [...x].map(v => enc(v, seen)) };
  else if (x instanceof Map) r = { $map: [...x].map(e => [enc(e[0], seen), enc(e[1], seen)]) };
  else if (Array.isArray(x)) r = x.map(v => enc(v, seen));
  else if (x.__node) r = null;
  else { r = {}; for (const k in x) { const v = x[k]; if (typeof v !== 'function') r[k] = enc(v, seen); } }
  seen.delete(x); return r;
}

/* ---------- mini DOM over the snapshot ---------- */
function makeDom(snap, ops){
  const byId = {};
  class ClassList {
    constructor(n){ this.n = n; }
    contains(c){ return this.n._cls.includes(c); }
    add(...cs){ cs.forEach(c => { if (!this.n._cls.includes(c)) this.n._cls.push(c); }); this.n._op('ca', cs); }
    remove(...cs){ this.n._cls = this.n._cls.filter(c => !cs.includes(c)); this.n._op('cr', cs); }
    toggle(c, f){ const has = this.n._cls.includes(c), on = f === undefined ? !has : !!f;
      if (on && !has) this.n._cls.push(c); if (!on && has) this.n._cls = this.n._cls.filter(x => x !== c);
      this.n._op('ct', [c, on]); return on; }
    forEach(f){ this.n._cls.slice().forEach(f); }
  }
  class Node {
    constructor(t, parent, idx){
      if (t === 0) t = { t: 'div' }; else if (typeof t === 'string') t = { t };
      this.__node = 1; this.tagName = (t.t || 'div').toUpperCase(); this.id = t.i || ''; this._cls = (t.c || '').split(/\s+/).filter(Boolean);
      this.dataset = Object.assign({}, t.d || {}); this._v = t.v; this.checked = !!t.k; this.disabled = !!t.x; this._attrs = t.a || {};
      this._hidden = !!t.h; this._text = t.tx || ''; this.parentElement = parent; this._idx = idx; this._html = null;
      this.children = (t.n || []).map((c, i) => new Node(c, this, i));
      this.classList = new ClassList(this); this.style = new Proxy({}, { set: (o, k, v) => { o[k] = v; this._op('st', [k, v]); return true; } });
      if (this.id) byId[this.id] = this;
    }
    _path(){ if (this.id) return this.id; const p = []; let n = this; while (n && !n.id && n.parentElement) { p.unshift(n._idx); n = n.parentElement; } return n && n.id ? [n.id].concat(p) : null; }
    _op(op, a){ const p = this._path(); if (p !== null) ops.push([p, op, a]); }
    get value(){ return this._v == null ? '' : String(this._v); } set value(v){ this._v = v; this._op('v', v); }
    get className(){ return this._cls.join(' '); } set className(v){ this._cls = String(v).split(/\s+/).filter(Boolean); this._op('cn', v); }
    get hidden(){ return this._hidden; } set hidden(v){ this._hidden = !!v; this._op('h', !!v); }
    get open(){ return !!this._attrs.open; } set open(v){ this._attrs.open = v; this._op('open', !!v); }
    get innerHTML(){ return this._html == null ? '' : this._html; } set innerHTML(v){ this._html = String(v); this.children = []; this._op('html', String(v)); }
    get textContent(){ return this._text; } set textContent(v){ this._text = String(v); this.children = []; this._op('text', String(v)); }
    get innerText(){ return this._text; } set innerText(v){ this.textContent = v; }
    get firstElementChild(){ return this.children[0] || null; }
    get lastElementChild(){ return this.children[this.children.length - 1] || null; }
    get type(){ return this._attrs.type || ''; }
    getAttribute(k){ if (k === 'id') return this.id || null; if (k === 'class') return this.className; if (k.startsWith('data-')) { const d = this.dataset[k.slice(5).replace(/-([a-z])/g, (m, c) => c.toUpperCase())]; return d == null ? null : d; } return k in this._attrs ? this._attrs[k] : null; }
    setAttribute(k, v){ this._attrs[k] = v; this._op('attr', [k, v]); }
    removeAttribute(k){ delete this._attrs[k]; this._op('rattr', k); }
    hasAttribute(k){ return this.getAttribute(k) != null; }
    scrollIntoView(o){ this._op('scroll', o || null); }
    focus(){} blur(){} click(){ this._op('click', null); }
    addEventListener(){} removeEventListener(){} dispatchEvent(){ return true; }
    set onclick(f){} set onchange(f){} set oninput(f){}
    appendChild(c){ unsupported('appendChild'); } insertAdjacentHTML(){ unsupported('insertAdjacentHTML'); } remove(){ this._op('rm', null); }
    _all(){ const out = []; const w = n => n.children.forEach(c => { out.push(c); w(c); }); w(this); return out; }
    querySelectorAll(sel){ const ss = parseSel(sel); return this._all().filter(n => ss.some(s => matchChain(n, s, this))); }
    querySelector(sel){ return this.querySelectorAll(sel)[0] || null; }
    matches(sel){ return parseSel(sel).some(s => matchChain(this, s, null)); }
    closest(sel){ let n = this; while (n) { if (n.matches(sel)) return n; n = n.parentElement; } return null; }
  }
  function unsupported(w){ throw new Error('srv-unsupported: ' + w); }
  // selector engine: compound (tag#id.cls[attr=v]:not(...)) joined by ' ' or '>' ; comma lists
  function parseSel(sel){
    return splitTop(sel, ',').map(part => {
      const toks = []; let s = part.trim(), comb = ' ';
      while (s.length) {
        if (s[0] === '>' ) { comb = '>'; s = s.slice(1).trim(); continue; }
        let i = 0, depth = 0, q = null;
        for (; i < s.length; i++) { const c = s[i]; if (q) { if (c === q) q = null; continue; } if (c === '"' || c === "'") { q = c; continue; }
          if (c === '[' || c === '(') depth++; else if (c === ']' || c === ')') depth--; else if (depth === 0 && (c === ' ' || c === '>')) break; }
        toks.push({ comb, c: parseCompound(s.slice(0, i)) }); s = s.slice(i).trim(); comb = ' ';
      }
      return toks;
    });
  }
  function splitTop(s, ch){ const out = []; let d = 0, q = null, cur = ''; for (const c of s) { if (q) { if (c === q) q = null; cur += c; continue; } if (c === '"' || c === "'") q = c; if (c === '(' || c === '[') d++; if (c === ')' || c === ']') d--; if (c === ch && d === 0) { out.push(cur); cur = ''; } else cur += c; } out.push(cur); return out; }
  function parseCompound(s){
    const c = { tag: null, id: null, cls: [], attrs: [], not: [] }; let m;
    const re = /^([a-zA-Z][\w-]*|\*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:([\^$*~|]?=)(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]|:not\(([^)]*)\)|:([\w-]+)/g;
    let pos = 0; re.lastIndex = 0;
    while ((m = re.exec(s)) && m.index === pos) {
      pos = re.lastIndex;
      if (m[1]) c.tag = m[1] === '*' ? null : m[1].toUpperCase(); else if (m[2]) c.id = m[2]; else if (m[3]) c.cls.push(m[3]);
      else if (m[4]) c.attrs.push({ k: m[4], op: m[5], v: m[6] != null ? m[6] : m[7] != null ? m[7] : m[8] });
      else if (m[9] != null) c.not.push(parseSel(m[9])); else if (m[10]) { if (!['checked', 'first-child'].includes(m[10])) unsupported('pseudo :' + m[10]); c.attrs.push({ pseudo: m[10] }); }
      if (pos >= s.length) break;
    }
    if (pos < s.length) unsupported('selector ' + s);
    return c;
  }
  function matchCompound(n, c){
    if (c.tag && n.tagName !== c.tag) return false; if (c.id && n.id !== c.id) return false;
    for (const k of c.cls) if (!n._cls.includes(k)) return false;
    for (const a of c.attrs) {
      if (a.pseudo === 'checked') { if (!n.checked) return false; continue; }
      if (a.pseudo === 'first-child') { if (n._idx !== 0) return false; continue; }
      const v = a.k === 'value' ? n.value : n.getAttribute(a.k); if (v == null) return false; if (!a.op) continue;
      const w = a.v; if (a.op === '=' && v !== w) return false; if (a.op === '^=' && !v.startsWith(w)) return false; if (a.op === '$=' && !v.endsWith(w)) return false; if (a.op === '*=' && !v.includes(w)) return false;
      if (a.op === '~=' && !v.split(/\s+/).includes(w)) return false;
    }
    for (const ns of c.not) if (ns.some(s => matchChain(n, s, null))) return false;
    return true;
  }
  function matchChain(n, toks, scope){
    let i = toks.length - 1; if (!matchCompound(n, toks[i].c)) return false;
    let cur = n;
    while (i > 0) {
      const comb = toks[i].comb; i--;
      if (comb === '>') { cur = cur.parentElement; if (!cur || cur === scope || !matchCompound(cur, toks[i].c)) return false; }
      else { cur = cur.parentElement; while (cur && cur !== scope && !matchCompound(cur, toks[i].c)) cur = cur.parentElement; if (!cur || cur === scope) return false; }
    }
    return true;
  }
  const root = new Node(snap.root || { t: 'section' }, null, 0);
  // inputs outside the active section (only their values)
  const extra = {};
  for (const id in (snap.v || {})) if (!byId[id]) { const t = snap.v[id]; extra[id] = new Node({ t: t.t || 'input', i: id, v: t.v, k: t.k }, null, 0); }
  const phantom = {};
  const document = {
    getElementById: id => byId[id] || extra[id] || (phantom[id] = phantom[id] || new Node({ t: 'div', i: id }, null, 0)),
    querySelectorAll: sel => { const r = root.querySelectorAll(sel); if (root.matches(sel)) r.unshift(root); return r; },
    querySelector: sel => document.querySelectorAll(sel)[0] || null,
    createElement: t => new Node({ t }, null, 0),
    addEventListener(){}, removeEventListener(){}, body: root, documentElement: root,
  };
  return document;
}

/* ---------- compiled calculator ---------- */
let compiled = null, compiledSrc = null;
function getScript(code){ if (compiledSrc !== code) { compiled = new vm.Script(code, { filename: 'calc.js' }); compiledSrc = code; } return compiled; }

function run(code, entry, snap){
  const ops = [];
  const document = makeDom(snap, ops);
  const sandbox = {
    document, console: { log(){}, warn(){}, error(){} }, location: { hash: '', href: '' }, navigator: { userAgent: '' },
    setTimeout: () => 0, clearTimeout(){}, requestAnimationFrame: () => 0, alert: m => ops.push([null, 'alert', String(m)]), confirm: () => true,
  };
  sandbox.window = sandbox; sandbox.self = sandbox;
  const ctx = vm.createContext(sandbox);
  getScript(code).runInContext(ctx, { timeout: 4000 });
  ctx.__SNAP = snap; ctx.__dec = dec; ctx.__enc = enc;
  const st = dec(snap.st || {}), w = st.w || {};
  for (const k of ['U8X', 'U9X', 'U10AD']) if (k in w) sandbox[k] = w[k];
  ctx.__ST = st;
  vm.runInContext(`(function(){const S=__ST,D=__SNAP;
    const setS=(n,v)=>{try{const cur=eval(n);if(cur&&typeof cur==='object'&&!Array.isArray(cur)&&v&&typeof v==='object'&&!Array.isArray(v)){for(const k in cur)delete cur[k];Object.assign(cur,v);}else eval(n+'=v');}catch(e){}};
    for(const n of ['method','imode','U9D','U9C','U12M','U13','U15','U15O'])if(n in S)setS(n,S[n]);
    readOps=id=>__dec((D.ops||{})[id]||[]);
    const L=D.L||{};${['U8L', 'U9L', 'U10L', 'U12L', 'U14L'].map(n => `if(L.${n}){const v=__dec(L.${n});${n}={read:()=>v,clear(){},add(){}};}`).join('')}
  })()`, ctx);
  let ret;
  const fn = entry.startsWith('GO.') ? `GO[${JSON.stringify(entry.slice(3))}]` : entry;
  if (!(/^GO\.[\w]+$/.test(entry) || ['cGo','sGo','u8go','u8go2','u9go','u12go','u13go','u15go','u10go','u10go2'].includes(entry))) throw new Error('bad entry');
  ret = vm.runInContext(`(${fn})()`, ctx, { timeout: 8000 });
  const wOut = {}; for (const k of ['U8X', 'U9X', 'U10AD']) wOut[k] = enc(sandbox[k]);
  const stOut = {}; for (const k of ['U13', 'U15', 'U15O']) { try { stOut[k] = enc(vm.runInContext(k, ctx)); } catch (e) {} }
  return { ops, w: wOut, st: stOut, ret: enc(ret) };
}


function make(deps){
  const userCache = new Map(), rate = new Map();
  let code = null, codeAt = 0, codeVer = null, adm = null, admE = null;
  async function getCode(){
    if (!code || Date.now() - codeAt > 60000) { const c = await deps.loadCode(); if (c && c.code && c.version !== codeVer) { code = c.code; codeVer = c.version; } if (c) { adm = c.adm || null; admE = c.admEmail || null; } codeAt = Date.now(); }
    return code;
  }
  async function allowed(tok){
    await getCode(); if ((adm && tok.uid === adm) || (admE && tok.email && tok.email === admE)) return true;
    const c = userCache.get(tok.uid); if (c && Date.now() - c.at < 60000) return c.ok;
    const u = await deps.getUser(tok.uid);
    const ok = !!(u && u.active && (!u.exp || u.exp > Date.now()));
    userCache.set(tok.uid, { ok, at: Date.now() }); return ok;
  }
  function limited(uid){ const now = Date.now(), r = rate.get(uid) || []; const k = r.filter(t => now - t < 60000); k.push(now); rate.set(uid, k); return k.length > 40; }
  return async function hal(req, res){
    res.set('Access-Control-Allow-Origin', '*'); res.set('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Gz'); res.set('Access-Control-Allow-Methods', 'POST,OPTIONS');
    if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
    const send = (st, o) => { const s = JSON.stringify(o); if (/gzip/.test(req.get('Accept-Encoding') || '') && s.length > 2000) { res.set('Content-Encoding', 'gzip'); res.set('Content-Type', 'application/json'); res.status(st).send(zlib.gzipSync(s)); } else res.status(st).json(o); };
    try {
      if (req.method !== 'POST') return send(405, { err: 1 });
      const m = /^Bearer (.+)$/.exec(req.get('Authorization') || ''); if (!m) return send(401, { err: 1, code: 'auth', why: 'notoken' });
      let tok; try { tok = await deps.verify(m[1]); } catch (e) { console.error('verify', e && e.message); return send(401, { err: 1, code: 'auth', why: 'token: ' + String(e && (e.code || e.message) || e).slice(0, 80) }); }
      if (!(await allowed(tok))) return send(403, { err: 1, code: 'auth', why: adm ? 'user' : 'nosrv' });
      if (limited(tok.uid)) return send(429, { err: 1, msg: 'طلبات كثيرة. انتظر دقيقة ثم أعد المحاولة.' });
      let raw = req.rawBody || Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}));
      if (req.get('X-Gz')) raw = zlib.gunzipSync(raw);
      if (raw.length > 3e6) return send(413, { err: 1 });
      const { e, s } = JSON.parse(raw.toString('utf8'));
      const c = await getCode(); if (!c) return send(503, { err: 1, msg: 'الخادم غير جاهز بعد (لم يُرفع كود الحساب).' });
      const out = run(c, String(e), s || {});
      if (String(e) === 'GO.x4' && deps.chalSave) { try { const q = JSON.parse(((s || {}).v || {}).x4q ? s.v.x4q.v : 'null');
        if (q && q.a === 'grade' && typeof q.ck === 'string' && out && out.ret && typeof out.ret.sc === 'number') out.ret.chal = await deps.chalSave(tok.uid, q, out.ret.sc); } catch (er) { console.error('chal', er && er.message); if (out && out.ret) out.ret.chal = { ok: 0 }; } }
      return send(200, out);
    } catch (err) { console.error(err && err.stack || err); return send(500, { err: 1, msg: 'تعذر إنشاء الحل. تحقق من المعطيات ثم أعد المحاولة.' }); }
  };
}
/* تسجيل نتيجة التحدي من الخادم نفسه — الهاتف لا يكتب العلامة أبداً */
let chalCfgC = null, chalCfgAt = 0;
async function chalSave(admin, db, uid, q, sc){
  const k = q.ck, u = String(q.u || ''), seed = +q.seed || 0;
  if (!/^[\w-]{2,60}$/.test(k) || !(sc >= 0 && sc <= 20)) return { ok: 0, why: 'bad' };
  const D = 3 * 864e5, t0 = Date.UTC(2026, 0, 1) - 3600e3, now = Date.now(), Pn = Math.floor((now - t0) / D);
  let g;
  const ma = /^a(-?\d+)(.+)$/.exec(k);
  if (ma) { const P = +ma[1]; if (ma[2] !== u || seed !== (P * 7919 + 101) % 233280 || P > Pn || P < Pn - 1) return { ok: 0, why: 'key' }; g = 'a' + P; }
  else {
    if (k !== 't' + seed + u) return { ok: 0, why: 'key' };
    if (!chalCfgC || now - chalCfgAt > 60000) { const d = await db.collection('chal').doc('main').get(); chalCfgC = d.exists ? d.data() : {}; chalCfgAt = now; }
    const cur = chalCfgC.cur || {}, H = chalCfgC.hist || [];
    const okCur = cur.unit === u && (+cur.seed || 1) === seed && cur.end && new Date(cur.end).getTime() + 3 * 3600e3 > now;
    const okH = H.some(h => h && h.g === k && (!h.e || +h.e + 3600e3 > now));
    if (!okCur && !okH) return { ok: 0, why: 'old' };
    g = k;
  }
  const FV = admin.firestore.FieldValue, TS = admin.firestore.Timestamp;
  const ref = db.collection('chalres').doc(k + '_' + uid);
  return db.runTransaction(async tx => {
    const d = await tx.get(ref); if (!d.exists) return { ok: 0, why: 'nostart' };
    const x = d.data(); if (x.uid !== uid) return { ok: 0, why: 'uid' };
    if (x.sc != null) return { ok: 1, sc: x.sc, dup: 1 };
    const done = TS.now(), at = x.at && x.at.toMillis ? x.at.toMillis() : done.toMillis();
    const dur = Math.max(0, Math.floor((done.toMillis() - at) / 1000));
    const name = String(x.name || 'تلميذ').slice(0, 60), dt = new Date(), m = dt.getUTCFullYear() * 100 + dt.getUTCMonth() + 1;
    const P = { name, pts: FV.increment(sc), n: FV.increment(1), k, at: FV.serverTimestamp(), T: FV.increment(dur) };
    tx.update(ref, { sc, done, d: dur, g: x.g || g });
    tx.set(db.collection('chalpts').doc(uid), P, { merge: true });
    tx.set(db.collection('chalm').doc(uid + '_' + m), Object.assign({ uid, m }, P), { merge: true });
    tx.set(db.collection('chalsum').doc(x.g || g), { r: { [uid]: { name, sc, k, t: done, d: dur } } }, { merge: true });
    return { ok: 1, sc, d: dur };
  });
}
let handler = null;
exports.hal = (req, res) => {
  if (!handler) {
    const admin = require('firebase-admin'); if (!admin.apps.length) admin.initializeApp({ projectId: process.env.GOOGLE_CLOUD_PROJECT || 'belalem-compta' });
    const db = admin.firestore();
    handler = make({
      verify: t => admin.auth().verifyIdToken(t),
      getUser: async uid => { const d = await db.collection('users').doc(uid).get(); if (!d.exists) return null; const u = d.data(); return { active: u.active, exp: u.exp && u.exp.toMillis ? u.exp.toMillis() : null }; },
      loadCode: async () => { const d = await db.collection('srv').doc('main').get(); return d.exists ? d.data() : null; },
      chalSave: (uid, q, sc) => chalSave(admin, db, uid, q, sc),
    });
  }
  return handler(req, res);
};
exports._make = make; exports._run = run;
exports._chalSave = chalSave;
