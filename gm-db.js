/* Gastromanager · Datenbank-Anbindung (Supabase) · von Luca Kofler
   Stellt dieselbe Schnittstelle bereit wie der Speicher im Claude-Artifact:
   db.collection(name).onSnapshot / .doc() · db.doc("col/id").set / update / delete / onSnapshot */
window.GM = (() => {
  const SUPABASE_URL = 'https://xkcpbxwvfmnkdqryadum.supabase.co';
  const SUPABASE_KEY = 'sb_publishable_q08q3l5Gec83nWaGnXVaUg_sV_YdwJM';
  const EMAIL_DOMAIN = '@gastromanager.local';
  const sb = supabase.createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { storageKey: 'gastromanager-auth', persistSession: true } });

  const cache = new Map();            // col -> Map(id -> data)
  const colSubs = new Map();          // col -> Set(cb)
  const docSubs = new Map();          // "col/id" -> Set(cb)
  const errSubs = new Set();
  const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
  const clone = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v));
  const merge = (a, b) => { if (!isObj(a) || !isObj(b)) return clone(b); const r = { ...a }; for (const k in b) r[k] = k in r ? merge(r[k], b[k]) : clone(b[k]); return r; };
  const rid = () => { const c = 'abcdefghijklmnopqrstuvwxyz0123456789'; let s = ''; const a = crypto.getRandomValues(new Uint8Array(20)); for (const x of a) s += c[x % 36]; return s; };
  const col = name => { if (!cache.has(name)) cache.set(name, new Map()); return cache.get(name); };
  const split = path => { const i = path.indexOf('/'); return [path.slice(0, i), path.slice(i + 1)]; };

  function emitCol(name) {
    const m = col(name);
    const snap = { docs: [...m.entries()].map(([id, d]) => ({ id, data: () => clone(d) })) };
    for (const cb of colSubs.get(name) || []) try { cb(snap); } catch (e) { console.error(e); }
    for (const [key, set] of docSubs) { const [c, id] = split(key); if (c !== name) continue; const d = m.get(id);
      for (const cb of set) try { cb({ exists: d !== undefined, data: () => clone(d) }); } catch (e) { console.error(e); } }
  }
  const emitAll = () => { const names = new Set([...cache.keys(), ...colSubs.keys(), ...[...docSubs.keys()].map(k => split(k)[0])]); names.forEach(emitCol); };

  let pending = 0, dirty = false;
  async function reload() {
    if (pending) { dirty = true; return; }
    const all = []; let from = 0;
    while (true) {
      const { data, error } = await sb.from('gm_docs').select('col,id,data').range(from, from + 999);
      if (error) { errSubs.forEach(f => f(error)); return; }
      all.push(...data); if (data.length < 1000) break; from += 1000;
    }
    if (pending) { dirty = true; return; }
    cache.clear(); for (const r of all) col(r.col).set(r.id, r.data);
    emitAll();
  }
  async function write(fn) {
    pending++;
    try { return await fn(); }
    finally { pending--; if (!pending && dirty) { dirty = false; setTimeout(reload, 50); } }
  }
  const fail = e => { const x = new Error(e.message || 'Speicherfehler'); x.code = e.code === '42501' ? 'invalid_argument' : 'db_error'; throw x; };

  function docRef(c, id) {
    const key = c + '/' + id;
    return {
      id,
      async set(data) {
        col(c).set(id, clone(data)); emitCol(c);
        await write(async () => { const { error } = await sb.from('gm_docs').upsert({ col: c, id, data, updated_at: new Date().toISOString() }); if (error) fail(error); });
      },
      async update(patch) {
        col(c).set(id, merge(col(c).get(id) || {}, patch)); emitCol(c);
        await write(async () => { const { data, error } = await sb.rpc('gm_update', { p_col: c, p_id: id, p_patch: patch }); if (error) fail(error); col(c).set(id, data); });
      },
      async delete() {
        col(c).delete(id); emitCol(c);
        await write(async () => { const { error } = await sb.from('gm_docs').delete().eq('col', c).eq('id', id); if (error) fail(error); });
      },
      onSnapshot(cb, onErr) {
        if (!docSubs.has(key)) docSubs.set(key, new Set()); docSubs.get(key).add(cb); if (onErr) errSubs.add(onErr);
        const d = col(c).get(id); cb({ exists: d !== undefined, data: () => clone(d) });
        return () => docSubs.get(key).delete(cb);
      }
    };
  }
  const db = {
    doc: path => { const [c, id] = split(path); return docRef(c, id); },
    collection: name => ({
      doc: id => docRef(name, id || rid()),
      onSnapshot(cb, onErr) {
        if (!colSubs.has(name)) colSubs.set(name, new Set()); colSubs.get(name).add(cb); if (onErr) errSubs.add(onErr);
        cb({ docs: [...col(name).entries()].map(([id, d]) => ({ id, data: () => clone(d) })) });
        return () => colSubs.get(name).delete(cb);
      }
    })
  };
  async function counter(key, sub) { const { data, error } = await sb.rpc('gm_next_counter', { p_key: key, p_sub: sub ?? null }); if (error) fail(error); return data; }

  // Downloads: Datei direkt im Browser speichern
  const downloads = {
    async save({ filename, data }) {
      const type = /\.pdf$/i.test(filename) ? 'application/pdf' : /\.csv$/i.test(filename) ? 'text/csv;charset=utf-8' : /\.json$/i.test(filename) ? 'application/json' : 'application/octet-stream';
      const url = URL.createObjectURL(new Blob([data], { type }));
      const a = Object.assign(document.createElement('a'), { href: url, download: filename }); document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      return { status: 'saved' };
    }
  };

  let started = false;
  function startSync() {
    if (started) return; started = true;
    sb.channel('gm-docs').on('postgres_changes', { event: '*', schema: 'public', table: 'gm_docs' }, () => { clearTimeout(startSync.t); startSync.t = setTimeout(reload, 300); }).subscribe();
    setInterval(() => { if (document.visibilityState === 'visible') reload(); }, 30000);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reload(); });
  }

  // Anmeldung
  async function session() { const { data } = await sb.auth.getSession(); return data.session; }
  async function signIn(username, password) {
    const { error } = await sb.auth.signInWithPassword({ email: username.trim().toLowerCase() + EMAIL_DOMAIN, password });
    if (error) throw new Error(/invalid/i.test(error.message) ? 'Benutzername oder Passwort falsch.' : error.message);
  }
  async function me() {
    const s = await session(); if (!s) return null;
    const { data } = await sb.rpc('gm_member_list');
    const row = (data || []).find(r => r.user_id === s.user.id);
    return row ? { id: s.user.id, username: row.username, name: row.display_name || row.username, admin: row.is_admin } : { id: s.user.id, member: false };
  }
  async function needsSetup() { const { data, error } = await sb.rpc('gm_needs_setup'); return !error && data === true; }
  async function bootstrap(username, name, password) { const { error } = await sb.rpc('gm_bootstrap', { p_username: username, p_display: name, p_password: password }); if (error) throw new Error(error.message); await signIn(username, password); }
  async function signOut() { await sb.auth.signOut(); location.reload(); }
  async function rpc(name, args) { const { data, error } = await sb.rpc(name, args); if (error) throw new Error(error.message); return data; }

  // Sicherung: alle Daten als JSON
  async function exportAll() { await reload(); const docs = []; for (const [c, m] of cache) for (const [id, data] of m) docs.push({ col: c, id, data }); return { type: 'gastromanager-backup', version: 1, exported: new Date().toISOString(), docs }; }
  async function importAll(json, overwrite) {
    if (json && json.format === 'gastromanager-export' && json.collections) {
      const docs = []; for (const c in json.collections) for (const id in json.collections[c]) docs.push({ col: c, id, data: json.collections[c][id] });
      json = { type: 'gastromanager-backup', docs };
    }
    if (!json || json.type !== 'gastromanager-backup' || !Array.isArray(json.docs)) throw new Error('Das ist keine Gastromanager-Sicherungsdatei.');
    let n = 0, skip = 0; const rows = [];
    for (const d of json.docs) { if (!d || !d.col || !d.id) continue; if (!overwrite && col(d.col).has(d.id)) { skip++; continue; } rows.push({ col: String(d.col), id: String(d.id), data: d.data || {}, updated_at: new Date().toISOString() }); }
    for (let i = 0; i < rows.length; i += 200) { const { error } = await sb.from('gm_docs').upsert(rows.slice(i, i + 200)); if (error) throw new Error(error.message); n += rows.slice(i, i + 200).length; }
    await reload(); return { n, skip };
  }

  return { sb, db, downloads, counter, reload, startSync, session, signIn, signOut, needsSetup, bootstrap, me, rpc, exportAll, importAll };
})();
