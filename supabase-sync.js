/* ===========================================================================
   Supabase auth + cross-device sync for the finance apps.
   Public-safe: uses only the anon/publishable key. Row Level Security keeps
   every customer's data private — this key can never read someone else's rows.

   Each app sets, BEFORE loading this file:
     window.SYNC_CONFIG = { app: 'pnl'|'budget', name: 'P&L', keys: [ ...localStorage keys... ] };

   SYNC MODEL:
   - Ordering is by the SERVER's updated_at (stamped by Postgres on every write),
     never by any device's Date.now(). Device clocks drift — a phone slightly behind
     a laptop made the phone's writes look "older" and get ignored (one-directional
     sync). Comparing server timestamps removes that entirely.
   - Each device remembers the updated_at it currently mirrors (SEEN_KEY); "did the
     cloud change since I last saw it?" is a pure server-timestamp compare.
   - "Unsaved edits" is tracked with a DURABLE counter (REV vs PUSHED in localStorage),
     not an in-memory flag. iOS freezes/kills backgrounded tabs, so an in-memory flag was
     lost on reload and the phone would let the cloud overwrite an edit that never left the
     device (one-way "sync"). With a durable counter the reloaded phone still knows it owes
     a push and re-sends instead of being overwritten.
   - Pushes fire on a short debounce, on visibility-hidden / pagehide / blur, on a periodic
     safety timer, and via a keepalive beacon that survives the tab being torn down. logout()
     also flushes before wiping local. Belt and suspenders, because iOS is hostile to saves.
   =========================================================================== */
(function () {
  "use strict";

  var SUPABASE_URL = "https://vanpeuarngjygdgovuux.supabase.co";
  var SUPABASE_KEY = "sb_publishable_Aoek7FjmeL1taZqlqjT4eg_DjU_6jv1";

  var cfg  = window.SYNC_CONFIG || { app: "app", name: "App", keys: [] };
  var KEYS = cfg.keys || [];
  // The SERVER's updated_at that this device currently mirrors. Ordering is done by the
  // server clock (identical for every device) — never by Date.now(), which drifts between
  // a phone, a laptop and an Android and caused one-directional "sync".  (NOT an app data key.)
  var SEEN_KEY = "__sync_seen_" + cfg.app;
  // DURABLE "unsaved edits" tracking. REV bumps on every user edit; PUSHED is the rev last
  // confirmed in the cloud. Both live in localStorage, so an iOS tab that gets frozen/killed
  // mid-save still knows on reload that it owes the cloud a push — instead of quietly letting
  // the cloud overwrite the edit. hasUnpushed() === REV > PUSHED. (NOT app data keys.)
  var REV_KEY = "__sync_rev_" + cfg.app;
  var PUSHED_KEY = "__sync_pushedrev_" + cfg.app;
  var OWNER_KEY = "__sync_owner_" + cfg.app;   // which account the local data belongs to (isolation)
  // PER-KEY dirty set: exactly which data keys this device has edited but not yet pushed. This is
  // the fix for the two-live-sessions clobber: a push sends ONLY these keys and keeps every other
  // key from the current cloud, so an idle/stale second device can never stamp its whole copy
  // (with an old holdings count) over an edit the other device just made. Persisted so an iOS
  // freeze can't lose the record. (NOT an app data key.)
  var DIRTY_KEY = "__sync_dirty_" + cfg.app;   // only still used for the first start after the Dec 24 2026 update
  var BASE_KEY = "__sync_base_" + cfg.app;     // last version agreed with the cloud
  var SENT_KEY = "__sync_sent_" + cfg.app;     // saves still waiting for an answer
  var KEEP_KEY = "__sync_keep_" + cfg.app;     // unsent entries parked while the demo is open
  var DEV_KEY = "__sync_dev_" + cfg.app;       // random name of this browser / phone

  var MARKERS = [SEEN_KEY, REV_KEY, PUSHED_KEY, OWNER_KEY, DIRTY_KEY, BASE_KEY, SENT_KEY];

  var sb = null;
  var currentUser = null;
  var recovering = false;     // true while handling a password-reset link
  var ready = false;          // true once the initial pull is done (gates pushes)
  var applyingRemote = false; // true while writing cloud data into localStorage
  var pushTimer = null;
  var loggedInOnce = false;   // auth can fire the login twice — run it only once
  var realtimeSubscribed = false;
  var currentToken = null;    // cached access token, so the keepalive beacon can fire synchronously

  /* ---- 1. Install the localStorage hook SYNCHRONOUSLY (before the app runs) ---- */
  // Hook on Storage.prototype, NOT on the localStorage object: in Safari/WebKit (iPhone browser AND the
  // iOS app) `localStorage.setItem = fn` does not override anything — it just stores an item called
  // "setItem" — so edits were never detected and the phone never pushed them; a later save from another
  // device then made the cloud look newer and the phone's unsent edit was overwritten (lost trade, 2026-10-06).
  var STORE = window.localStorage, SP = Storage.prototype;
  var protoSet = SP.setItem, protoRemove = SP.removeItem;
  var origSet = function (k, v) { protoSet.call(STORE, k, v); };
  var origRemove = function (k) { protoRemove.call(STORE, k); };
  // Storage full? The sync copies can be rebuilt, the user's entry can't: make room and save again.
  function setRoomy(k, v) { try { origSet(k, v); } catch (e) { origRemove(SENT_KEY); try { origSet(k, v); } catch (e2) { origRemove(BASE_KEY); origSet(k, v); } } }
  SP.setItem = function (k, v) {
    if (this === STORE && KEYS.indexOf(k) >= 0) setRoomy(k, v); else protoSet.call(this, k, v);
    if (this === STORE && !applyingRemote && KEYS.indexOf(k) >= 0) onLocalEdit(k);
  };
  SP.removeItem = function (k) {
    protoRemove.call(this, k);
    if (this === STORE && !applyingRemote && KEYS.indexOf(k) >= 0) onLocalEdit(k);
  };
  // the broken hook left two junk items ("setItem", "removeItem") in Safari's storage — tidy them up
  try { ["setItem", "removeItem"].forEach(function (k) { if (protoGetJunk(k)) protoRemove.call(STORE, k); }); } catch (e) {}
  function protoGetJunk(k) { var v = Storage.prototype.getItem.call(STORE, k); return v !== null && /^function/.test(String(v)); }
  try {
    if (origGet("__demo_" + cfg.app) !== "1") { var kept = getBase(); if (kept) KEYS.forEach(function (k) { if (origGet(k) === null && kept[k] != null) origSet(k, kept[k]); }); }
  } catch (e) {}
  // A genuine user edit (only counts once the app is live — boot-time seeding is ignored,
  // otherwise a freshly-loaded empty device would look "dirty" and overwrite the cloud).
  function onLocalEdit(k) {
    shown = canon(gather());
    if (!ready) return;
    origSet(REV_KEY, String(getRev() + 1));   // durably mark "there are unsaved edits"
    if (k) addDirty(k);                        // record WHICH key changed, for a precise merge-push
    updatePendingBadge();
    schedulePush();
  }
  function getRev()    { var n = Number(origGet(REV_KEY));    return isNaN(n) ? 0 : n; }
  function getPushed() { var n = Number(origGet(PUSHED_KEY)); return isNaN(n) ? 0 : n; }
  function hasUnpushed() { return getRev() > getPushed(); }   // survives reloads — the real fix
  // Which keys this device edited but hasn't pushed. null = never initialized (a device upgrading
  // from the old whole-blob version) → callers treat that as "unknown", falling back safely.
  function getDirty() {
    try { var a = JSON.parse(origGet(DIRTY_KEY)); return Array.isArray(a) ? a : null; } catch (e) { return null; }
  }
  function addDirty(k) {
    var a = getDirty() || [];
    if (a.indexOf(k) < 0) a.push(k);
    origSet(DIRTY_KEY, JSON.stringify(a));
  }
  // Running inside the iOS/Android store app (Capacitor injects its bridge before page scripts run)?
  function inNativeApp() {
    return !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
  }

  /* ---- 2. Cover the screen immediately so app data never flashes pre-login ---- */
  injectStyles();
  var overlay = buildOverlay();
  (document.body || document.documentElement).appendChild(overlay);
  showLoading();

  /* ---- 3. Load supabase-js, then boot ---- */
  loadScript("https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2", boot, function () {
    setMessage("Couldn't reach the sync service. Check your connection and reload.");
  });

  function boot() {
    sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
      auth: { persistSession: true, autoRefreshToken: true }
    });
    // Live prices: the app calls this; the Twelve Data key stays server-side in the Edge Function.
    window.SyncPrices = {
      getQuotes: function (symbols) {
        if (!sb || !currentUser) return Promise.reject(new Error("not signed in"));
        return sb.functions.invoke("get-quotes", { body: { symbols: symbols } })
          .then(function (r) { if (r.error) throw r.error; return (r.data && r.data.prices) || {}; });
      }
    };
    // Arriving via a password-reset link? Show the "set new password" screen, not the app.
    recovering = /type=recovery/.test(window.location.hash || "");
    sb.auth.getSession().then(function (res) {
      var session = res.data && res.data.session;
      if (session) currentToken = session.access_token;
      if (recovering) { renderSetNewPassword(); return; }
      if (session) onLogin(session.user);
      else if (isDemo()) enterDemo(false);   // resume guest demo across reloads (data already seeded)
      else showLogin();
    });
    sb.auth.onAuthStateChange(function (ev, session) {
      if (session) currentToken = session.access_token;      // keep the beacon's token fresh
      if (ev === "PASSWORD_RECOVERY") { recovering = true; renderSetNewPassword(); return; }
      if (recovering) return;
      if (session && !currentUser) onLogin(session.user);
      else if (!session && currentUser) { currentUser = null; location.reload(); }
    });

    // ---- Critical for iOS: get the edit OUT before the tab is frozen/killed ----
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "hidden") {
        forcePush();                       // normal push (may not finish before iOS freezes us)…
        beaconFlush();                     // …so ALSO fire a keepalive beacon that survives teardown
      } else if (document.visibilityState === "visible" && ready) {
        wakeUp(); syncFromCloud();
      }
    });
    window.addEventListener("pagehide", function () { forcePush(); beaconFlush(); });
    window.addEventListener("blur",     function () { forcePush(); });   // switching tab/app on desktop
    // Also re-sync when returning from bfcache or focus
    window.addEventListener("pageshow", function (e) { if (e.persisted && ready) { wakeUp(); syncFromCloud(); } });
    window.addEventListener("focus",    function () { if (ready) { wakeUp(); syncFromCloud(); } });
    // Two tabs share one storage: when the other tab saves, redraw here, so an old screen can't save over it.
    window.addEventListener("storage", function (e) { if ((ready || currentUser) && (e.key === null || KEYS.indexOf(e.key) >= 0)) rerender(); });
    // Safety net: while the page is open, flush any lingering unsaved edit every few seconds.
    setInterval(function () {
      if (ready && currentUser && document.visibilityState === "visible" && hasUnpushed()) push();
    }, 4000);
  }

  // Last-ditch flush that survives the page being torn down (iOS backgrounding). Uses a raw
  // keepalive fetch — the normal supabase-js push does NOT set keepalive, so it can be cancelled
  // when the tab freezes. Best-effort: if it fails, the durable REV counter re-pushes on next load.
  function beaconFlush() {
    if (!currentUser || !currentToken || !hasUnpushed() || !getSeen()) return;
    try {
      // Same rule as push(): only write if the cloud is still the version we last saw. Otherwise the next open merges.
      fetch(SUPABASE_URL + "/rest/v1/user_data?user_id=eq." + currentUser.id + "&app=eq." + cfg.app + "&updated_at=eq." + encodeURIComponent(getSeen()), {
        method: "PATCH", keepalive: true,
        headers: {
          "apikey": SUPABASE_KEY, "Authorization": "Bearer " + currentToken,
          "Content-Type": "application/json", "Prefer": "return=minimal"
        },
        body: JSON.stringify({ data: stamp(gather()) })
      }).catch(function () {});
    } catch (e) {}
  }

  /* ---------------- sync core ---------------- */
  // Ordering rule: the CLOUD row carries a server-stamped `updated_at`. Each device remembers
  // the updated_at it currently mirrors (SEEN_KEY). "Has the cloud changed since I last saw it?"
  // is a pure string compare of server timestamps — no device clock is ever consulted, so phone,
  // laptop and Android all agree on who is newer.
  function gather() {
    var o = {};
    KEYS.forEach(function (k) {
      var v = origGet(k);
      if (v !== null) o[k] = v;
    });
    return o;
  }
  function origGet(k) { return window.localStorage.getItem(k); }
  function getSeen() { return origGet(SEEN_KEY); }
  function setSeen(ts) { if (ts) origSet(SEEN_KEY, String(ts)); }
  function getOwner() { return origGet(OWNER_KEY); }
  function setOwner(id) { if (id) origSet(OWNER_KEY, String(id)); }

  // A cloud value must be text; anything else (an old damaged row) is turned back into text.
  function norm(data) {
    var o = {};
    KEYS.forEach(function (k) { var v = data ? data[k] : null; if (v !== null && v !== undefined) o[k] = typeof v === "string" ? v : JSON.stringify(v); });
    return o;
  }
  // BASE = the last version this device and the cloud agreed on. Comparing both sides with it tells what each one changed.
  function getBase() { try { return JSON.parse(origGet(BASE_KEY)) || null; } catch (e) { return null; } }
  function setBase(data, marks) { var o = norm(data); o.__m = marks || []; try { origSet(BASE_KEY, JSON.stringify(o)); } catch (e) { origRemove(BASE_KEY); } }
  function marksOf(data) { return data && Array.isArray(data.__m) ? data.__m : []; }

  // Every save carries a small stamp (which device, which save). If the answer to a save gets lost on a bad connection,
  // the stamp in the cloud tells us it DID arrive, so the same buy, sale or cash change is never counted twice.
  function deviceId() { var d = origGet(DEV_KEY); if (!d) { d = rid(); try { origSet(DEV_KEY, d); } catch (e) {} } return d; }
  function rid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
  function getSent() { try { var a = JSON.parse(origGet(SENT_KEY)); return Array.isArray(a) ? a : []; } catch (e) { return []; } }
  function setSent(a) { try { if (a.length) origSet(SENT_KEY, JSON.stringify(a)); else origRemove(SENT_KEY); } catch (e) { origRemove(SENT_KEY); } }
  function stamp(sent) {                                                  // → what to send
    var seen = getSeen() || "", list = getSent(), c = canon(sent), me = deviceId();
    var hit = list.filter(function (x) { return x.s === seen && canon(x.d) === c; })[0];
    if (!hit) { hit = { id: rid(), s: seen, d: sent }; setSent(list.concat([hit]).slice(-4)); }
    var out = {}; Object.keys(sent).forEach(function (k) { out[k] = sent[k]; });
    out.__m = marksOf(getBase()).filter(function (x) { return x[0] !== me; }).slice(-19).concat([[me, hit.id]]);
    return out;
  }
  // A save can only land while the cloud is still the version it was made for, so older ones can be forgotten.
  function dropSent(ts) { var l = getSent(), k = l.filter(function (x) { return x.s === String(ts); }); if (k.length !== l.length) setSent(k); }
  function landed(marks) {                                                // our own save that arrived without us hearing back
    var me = deviceId(), m = marks.filter(function (x) { return x[0] === me; })[0];
    var hit = m && getSent().filter(function (x) { return x.id === m[1]; })[0];
    return hit ? hit.d : null;
  }

  // Write `data` into this device's storage without counting it as a user edit.
  function writeLocal(data) {
    applyingRemote = true;
    KEYS.forEach(function (k) {
      if (Object.prototype.hasOwnProperty.call(data, k)) { if (origGet(k) !== data[k]) setRoomy(k, data[k]); }
      else origRemove(k);
    });
    applyingRemote = false;
  }
  function applyCloud(raw, updatedAt) {
    var data = norm(raw);
    // Replace every synced key: keys present in the cloud are written; keys the cloud no longer
    // has are removed, so a delete on one device propagates instead of lingering here.
    writeLocal(data);
    setBase(data, marksOf(raw));
    if (updatedAt) { origSet(SEEN_KEY, String(updatedAt)); dropSent(updatedAt); }   // we now mirror this exact cloud version
    origSet(PUSHED_KEY, String(getRev()));                 // in sync with cloud → nothing left to push
    origSet(DIRTY_KEY, "[]");                               // …and nothing changed locally that isn't in the cloud
    updatePendingBadge();
  }

  /* ---- merging two devices' changes (b = last agreed version, m = this device, t = the cloud) ---- */
  function isObj(x) { return !!x && typeof x === "object" && !Array.isArray(x); }
  function same(a, b) {
    if (a === b) return true;
    if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every(function (x, i) { return same(x, b[i]); });
    if (isObj(a) && isObj(b)) { var ka = Object.keys(a), kb = Object.keys(b); return ka.length === kb.length && ka.every(function (k) { return Object.prototype.hasOwnProperty.call(b, k) && same(a[k], b[k]); }); }
    return false;
  }
  function num(x) { var n = Number(x); return x === "" || x == null || isNaN(n) ? 0 : n; }
  function r6(n) { return Math.round(n * 1e6) / 1e6; }
  function r2(n) { return Math.round(n * 100) / 100; }
  // Name every item of a list: its id when it has one, otherwise its content (so nothing without an id is ever dropped).
  function named(list, by) {
    var o = {}, order = [];
    (list || []).forEach(function (x) {
      var n = by ? by(x) : isObj(x) && x.id != null && x.id !== "" ? "id:" + x.id : "v:" + JSON.stringify(x), i = 1, k = n;
      while (Object.prototype.hasOwnProperty.call(o, k)) k = n + "#" + (++i);
      o[k] = x; order.push(k);
    });
    return { o: o, order: order };
  }
  function mergeList(b, m, t, by, item) {
    var B = named(b, by), M = named(m, by), T = named(t, by), done = {}, out = [];
    var mineOld = M.order.filter(function (k) { return k in B.o; }), baseOld = B.order.filter(function (k) { return k in M.o; });
    (same(mineOld, baseOld) ? T.order.concat(M.order) : M.order.concat(T.order)).concat(item ? B.order : []).forEach(function (k) {
      if (done["$" + k]) return; done["$" + k] = 1;
      var r = (item || merge3)(B.o[k], M.o[k], T.o[k], k);
      if (r !== undefined) out.push(r);
    });
    return out;
  }
  function merge3(b, m, t) {
    if (same(m, t)) return m;
    if (b !== undefined && same(b, m)) return t;      // only the other side changed it (or deleted it)
    if (b !== undefined && same(b, t)) return m;      // only this device changed it (or deleted it)
    if (m === undefined) return t;                    // deleted here, edited there → keep the edit
    if (t === undefined) return m;
    if (isObj(m) && isObj(t)) {
      var bo = isObj(b) ? b : {}, out = {};
      Object.keys(t).concat(Object.keys(m)).forEach(function (k) {
        if (Object.prototype.hasOwnProperty.call(out, k)) return;
        var r = merge3(bo[k], m[k], t[k]); if (r !== undefined) out[k] = r;
      });
      return out;
    }
    if (Array.isArray(m) && Array.isArray(t)) return mergeList(Array.isArray(b) ? b : null, m, t);
    return m;
  }
  function symName(x) { return String((x && x.symbol) || "").trim().toUpperCase(); }
  // One position. Shares are ADDED UP (bought 5 here + sold 3 there = +2), never "one side wins"; a position sold here can't come back.
  function mergeHolding(b, m, t, dup) {
    var S = function (x) { return x ? num(x.shares) : 0; }, K = function (x) { return !x || !S(x) || (x.cost !== "" && x.cost != null && !isNaN(Number(x.cost))); };
    var C = function (x) { return x ? S(x) * num(x.cost) : 0; }, P = function (x) { return x && S(x) > 0 && num(x.value) > 0 ? num(x.value) / S(x) : null; };
    if (!dup) { if (same(b, m)) return t; if (same(b, t)) return m; }
    if (!S(m) && !S(t) && !S(b)) return merge3(b, m, t);
    var sh = r6(S(m) + S(t) - S(b) - (dup ? dup.q : 0));
    if (sh <= 1e-6) return undefined;
    var out = m && t ? merge3(b, m, t) : m || t, res = {}, moved = function (x) { return S(x) !== S(b) || (x && b && !same(x.cost, b.cost)); };
    Object.keys(out).forEach(function (k) { res[k] = out[k]; });
    if (m && t && t.id != null) res.id = t.id;
    res.shares = sh;
    if (!dup && !moved(m) && t) res.cost = t.cost;
    else if (!dup && !moved(t) && m) res.cost = m.cost;
    else if (K(b) && K(m) && K(t)) {
      var c = (C(m) + C(t) - C(b) - (dup ? dup.c : 0)) / sh;
      if (c >= 0 && isFinite(c)) res.cost = r6(c);
    } else res.cost = "";
    var pb = P(b), pm = P(m), pt = P(t), p = pm != null && (pb == null || Math.abs(pm - pb) > 1e-9 * pb) ? pm : pt != null ? pt : pm;
    if (p != null) res.value = r2(p * sh);
    return res;
  }
  function mergeLot(b, m, t, over) {
    if (same(b, m)) return t;
    if (same(b, t)) return m;
    if (b === undefined) return merge3(b, m, t);
    var R = function (x) { return x ? num(x.remaining) : 0; }, left = r6(R(m) + R(t) - R(b));
    if (left < 0 && over) over[symName(b)] = r6((over[symName(b)] || 0) - left);      // both sold from this lot: the rest comes from the next one
    if (!m || !t || left <= 1e-6) return undefined;                       // used up between the two devices
    var res = {}, o = merge3(b, m, t); Object.keys(o).forEach(function (k) { res[k] = o[k]; });
    res.remaining = left;
    return res;
  }
  var K_TR = "ledger.trades.v1", K_H = "ledger.holdings.v1", K_C = "ledger.contrib.v1", K_W = "ledger.withdraw.v1", K_CASH = "ledger.cash.v1", K_L = "ledger.lots.v1", K_IMP = "ledger.imported.v1";
  // noBase: keys this device edited while no agreed version is known (first start after the update).
  function mergeData(base, mine, theirs, noBase) {
    var out = {}, B = {}, M = {}, T = {}, res = {}, has = Object.prototype.hasOwnProperty;
    var parse = function (o, k) { try { return o && o[k] != null ? JSON.parse(o[k]) : undefined; } catch (e) { return undefined; } };
    KEYS.forEach(function (k) { B[k] = parse(base, k); M[k] = parse(mine, k); T[k] = parse(theirs, k); });
    var list = function (x) { return Array.isArray(x) ? x : []; }, free = function (k) { return noBase && noBase.indexOf(k) >= 0; };
    // The same broker file imported on both devices before they met: keep one copy.
    var twice = isObj(M[K_IMP]) && isObj(T[K_IMP]) && Object.keys(M[K_IMP]).some(function (k) { return has.call(T[K_IMP], k) && !(isObj(B[K_IMP]) && has.call(B[K_IMP], k)); }) && !free(K_IMP);
    if (twice) {
      var old = named(B[K_TR]).o, sig = function (x) { return [symName(x), x.closeDate, x.qty, x.exit, x.fees].join("|"); }, pool = {};
      list(T[K_TR]).forEach(function (x) { if (x && x.imported && !(("id:" + x.id) in old)) pool[sig(x)] = (pool[sig(x)] || 0) + 1; });
      M[K_TR] = list(M[K_TR]).filter(function (x) { if (x && x.imported && !(("id:" + x.id) in old) && pool[sig(x)]) { pool[sig(x)]--; return false; } return true; });
    }
    // An old-style open buy is folded into the position by EVERY device that opens it. Both did → count it once.
    var dup = {};
    if (!noBase) {
      var mt = named(M[K_TR]).o, tt = named(T[K_TR]).o, bt = named(B[K_TR]);
      bt.order.forEach(function (k) {
        var x = bt.o[k]; if (k in mt || k in tt || !isObj(x)) return;
        var open = (x.exit === "" || x.exit == null || x.closeDate === "" || x.closeDate == null) && (x.manualPnl == null || x.manualPnl === "");
        if (!open || !symName(x) || !(num(x.qty) > 0)) return;
        var d = dup[symName(x)] = dup[symName(x)] || { q: 0, c: 0 }; d.q += num(x.qty); d.c += num(x.qty) * num(x.entry);
      });
    }
    var drawn = {};
    KEYS.forEach(function (k) {
      var m = M[k], t = T[k], b = B[k], r;
      if (m === undefined || t === undefined) { r = m !== undefined ? m : t; }          // never drop a whole key
      else if (free(k) && (k === K_H || k === K_L || k === K_CASH)) r = m;
      else if (free(k)) r = merge3(undefined, m, t);
      else if (twice && (k === K_H || k === K_L || k === K_CASH)) r = t;
      else if (k === K_H) {
        var uniq = [b, m, t].every(function (l) { var s = {}; return list(l).every(function (x) { var n = symName(x); if (!n || s["$" + n]) return false; return s["$" + n] = true; }); });
        r = mergeList(list(b), list(m), list(t), uniq ? symName : null, function (x, y, z) { return mergeHolding(x, y, z, uniq ? dup[symName(x || y || z)] : null); });
      }
      else if (k === K_L) r = mergeList(list(b), list(m), list(t), null, function (x, y, z) { return mergeLot(x, y, z, drawn); });
      else if (k === K_CASH) r = null;                                                   // below: needs the deposits first
      else r = merge3(b, m, t);
      res[k] = r;
    });
    if (KEYS.indexOf(K_CASH) >= 0 && res[K_CASH] === null && M[K_CASH] !== undefined && T[K_CASH] !== undefined) {
      var c = num(T[K_CASH]) + num(M[K_CASH]) - num(B[K_CASH]);                          // both devices' cash changes count
      var cb = isObj(B[K_C]) ? B[K_C] : {}, cm = isObj(M[K_C]) ? M[K_C] : {}, ct = isObj(T[K_C]) ? T[K_C] : {}, cr = isObj(res[K_C]) ? res[K_C] : {}, seenK = {};
      if (!free(K_C)) Object.keys(cb).concat(Object.keys(cm), Object.keys(ct)).forEach(function (k) {   // same month typed on both: only the kept amount counts
        if (seenK["$" + k]) return; seenK["$" + k] = 1;
        c += num(cr[k]) - (num(cm[k]) + num(ct[k]) - num(cb[k]));
      });
      if (!free(K_W)) {
        var A = function (l) { return named(l).o; }, wb = A(list(B[K_W])), wm = A(list(M[K_W])), wt = A(list(T[K_W])), wr = A(list(res[K_W])), a = function (o, k) { return o[k] ? num(o[k].amount) : 0; };
        Object.keys(wb).forEach(function (k) { c -= a(wr, k) - (a(wm, k) + a(wt, k) - a(wb, k)); });    // same withdrawal removed on both: money back once
      }
      res[K_CASH] = r2(c);
    }
    // Both devices can create the same "starting" lot for shares they already had: trim the spare one, never a real buy.
    if (!twice && Array.isArray(res[K_L]) && Array.isArray(res[K_H]) && Array.isArray(M[K_L]) && Array.isArray(T[K_L])) {
      var bl = named(B[K_L]).o, ml = named(M[K_L]).o, tl = named(T[K_L]).o, sum = {}, hs = {};
      res[K_L].forEach(function (x) { if (x) sum[symName(x)] = (sum[symName(x)] || 0) + num(x.remaining); });
      res[K_H].forEach(function (x) { if (x) hs[symName(x)] = (hs[symName(x)] || 0) + num(x.shares); });
      [[ml, tl], [tl, ml]].forEach(function (pr) {
        res[K_L] = res[K_L].map(function (x) {
          var id = x && "id:" + x.id, s = symName(x), over = r6((sum[s] || 0) - (hs[s] || 0));
          if (!x || !(x.adj || x.seeded) || id in bl || !(id in pr[0]) || id in pr[1] || !(s in hs) || over <= 1e-6) return x;
          var cut = Math.min(over, num(x.remaining)), y = {}; Object.keys(x).forEach(function (k) { y[k] = x[k]; });
          sum[s] -= cut; y.remaining = r6(num(x.remaining) - cut); return y.remaining > 1e-6 ? y : null;
        }).filter(Boolean);
      });
      Object.keys(drawn).forEach(function (s) {                             // oldest first, the same order the app sells in
        var over = Math.min(drawn[s], r6((sum[s] || 0) - (hs[s] || 0)));
        res[K_L].map(function (x, i) { return { x: x, i: i }; }).filter(function (z) { return symName(z.x) === s; })
          .sort(function (p, q) { var a = p.x.date || "", c = q.x.date || ""; return a !== c ? (a < c ? -1 : 1) : p.i - q.i; }).forEach(function (z) {
            if (over <= 1e-6) return;
            var cut = Math.min(over, num(z.x.remaining)), y = {}; Object.keys(z.x).forEach(function (k) { y[k] = z.x[k]; });
            y.remaining = r6(num(z.x.remaining) - cut); over = r6(over - cut); res[K_L][z.i] = y.remaining > 1e-6 ? y : null;
          });
        res[K_L] = res[K_L].filter(Boolean);
      });
    }
    KEYS.forEach(function (k) { var r = res[k]; if (r !== undefined && r !== null) out[k] = same(r, T[k]) ? theirs[k] : same(r, M[k]) && mine[k] != null ? mine[k] : JSON.stringify(r); });
    return out;
  }
  function clearLocal() {
    applyingRemote = true;
    KEYS.forEach(function (k) { origRemove(k); });
    MARKERS.forEach(origRemove);  // reset all sync markers for the next person
    applyingRemote = false;
  }

  // pull() → { data, updated_at }, or null when this account really has no row yet.
  // A FAILED read must never look like that: it made a phone waking up on a weak connection
  // send its old copy over newer data (Dec 24 2026). So an error is thrown, nothing is sent, and we retry.
  function pull() {
    return withTimeout(sb.from("user_data").select("data,updated_at").eq("app", cfg.app).maybeSingle())
      .then(function (res) { if (!res || res.error) throw (res && res.error) || new Error("no answer"); return res.data || null; });
  }
  function withTimeout(p) {
    return new Promise(function (ok, no) { var t = setTimeout(function () { no(new Error("timeout")); }, 15000);
      p.then(function (r) { clearTimeout(t); ok(r); }, function (e) { clearTimeout(t); no(e); }); });
  }
  // push() writes local state up, one request at a time. The write only goes through if the cloud is still
  // the version this device last saw; if another device saved in between, we read, merge and try again.
  var pushing = null;
  function push() {
    if (!currentUser) return Promise.resolve();
    if (pushing) return pushing;
    var end = function (r) { pushing = null; return r; };
    pushing = pushOnce(0).then(end, function (e) { end(); dbgShow("PUSH failed, will retry: " + (e && e.message)); return { error: e }; });
    return pushing;
  }
  function readThen(tries, revSent) { return pull().then(function (row) { return row ? takeAndRetry(row, tries) : insertFirst(gather(), revSent); }); }
  function pushOnce(tries) {
    var revSent = getRev(), sent = gather(), seen = getSeen();
    if (!seen || (!tries && getSent().length)) return readThen(tries, revSent);      // an earlier save got no answer → look first
    return withTimeout(sb.from("user_data").update({ data: stamp(sent) }).eq("user_id", currentUser.id).eq("app", cfg.app).eq("updated_at", seen)
      .select("updated_at").maybeSingle()).then(function (r) {
        if (!r || r.error) throw (r && r.error) || new Error("no answer");
        if (r.data && r.data.updated_at) return confirmed(sent, revSent, r.data.updated_at, r);
        return readThen(tries, revSent);
      });
  }
  function insertFirst(sent, revSent) {
    if (!getBase()) setBase({}, []);                                      // agreed starting point: an empty account
    return withTimeout(sb.from("user_data").insert({ user_id: currentUser.id, app: cfg.app, data: stamp(sent) }).select("updated_at").maybeSingle()).then(function (r) {
      if (!r || r.error || !r.data) throw (r && r.error) || new Error("not saved yet");
      return confirmed(sent, revSent, r.data.updated_at, r);
    });
  }
  function confirmed(sent, revSent, ts, r) {
    if (getSeen() && String(getSeen()) >= String(ts)) return r;           // another tab already moved on
    var me = deviceId(), hit = getSent().filter(function (x) { return canon(x.d) === canon(sent); })[0];
    setBase(sent, marksOf(getBase()).filter(function (x) { return x[0] !== me; }).concat(hit ? [[me, hit.id]] : [])); setSeen(ts); dropSent(ts);
    if (getPushed() < revSent) origSet(PUSHED_KEY, String(revSent));      // confirmed in the cloud; edits made meanwhile stay pending
    if (getRev() === revSent) origSet(DIRTY_KEY, "[]");
    updatePendingBadge();
    if (hasUnpushed()) schedulePush();
    if (DEBUG) dbgShow("PUSHED rev" + revSent + " OK, seen=" + ts + " · " + new Date().toLocaleTimeString());
    return r;
  }
  function takeAndRetry(row, tries) {
    if (tries >= 4) throw new Error("busy");
    if (getSeen() && String(row.updated_at) < String(getSeen())) return pushOnce(tries + 1);   // another tab already took a newer version: this answer is old
    return mergeRow(row) ? pushOnce(tries + 1) : { data: { updated_at: row.updated_at } };
  }
  // Bring the cloud's version in and keep this device's own changes. → true when there is something to send.
  function mergeRow(row) {
    var theirs = norm(row.data), marks = marksOf(row.data), mine = gather(), base = landed(marks) || getBase(), noBase = null;
    if (!base && String(row.updated_at) === String(getSeen())) base = theirs;
    if (!base) {                                                          // first start after the update, with unsent edits
      var d = getDirty(); noBase = hasUnpushed() ? (d || KEYS.slice()) : [];
      base = {}; KEYS.forEach(function (k) { if (noBase.indexOf(k) < 0 && mine[k] != null) base[k] = mine[k]; });
    }
    var merged = mergeData(base, mine, theirs, noBase);
    var send = canon(merged) !== canon(theirs), show = canon(merged) !== canon(mine);
    if (show) writeLocal(merged);
    setBase(theirs, marks); setSeen(row.updated_at); dropSent(row.updated_at);
    if (send) { if (!hasUnpushed()) origSet(REV_KEY, String(getRev() + 1)); }
    else { origSet(PUSHED_KEY, String(getRev())); origSet(DIRTY_KEY, "[]"); }
    updatePendingBadge();
    if (show) rerender();
    return send;
  }

  // Normal editing path: a short debounce batches rapid keystrokes but still saves fast.
  // (Short window + durable REV counter = an iOS freeze can't lose the edit.)
  function schedulePush() {
    if (!ready || !hasUnpushed()) return;
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(function () { pushTimer = null; push(); }, 300);
  }

  // Used on hide / pagehide — cancel any pending debounce and push immediately,
  // but ONLY if this device actually has unpushed edits (never clobber a newer device).
  function forcePush() {
    if (!ready || !currentUser || !hasUnpushed()) return Promise.resolve();
    if (pushTimer) { clearTimeout(pushTimer); pushTimer = null; }
    return push();
  }

  // Order-independent fingerprint of the app state (only looks at KEYS).
  function canon(o) {
    o = o || {};
    return JSON.stringify(KEYS.map(function (k) { return (k in o) ? o[k] : null; }));
  }

  // The single decision used on login, on returning to the app, and on every realtime event.
  // Compares the server's updated_at (via SEEN_KEY) — no device clocks.
  function reconcile(row) {
    if (pushing) return pushing.then(function () { return reconcile(row); });   // let the running save finish first
    if (!row) {
      // No cloud row yet. Seed it if this device actually holds data (or has pending edits).
      if (hasUnpushed() || KEYS.some(function (k) { return origGet(k) !== null; })) return push();
      return Promise.resolve();
    }
    // Cloud is only "newer" if its server timestamp is STRICTLY GREATER than the one we mirror. An OUT-OF-ORDER
    // echo of an EARLIER save (older timestamp, arriving late) is never taken over newer local edits.
    var seen = getSeen(), cloud = norm(row.data), base = getBase();
    var cloudMoved = (seen == null) || (String(row.updated_at) > String(seen));
    if (!cloudMoved) {
      if (String(row.updated_at) === String(seen)) {
        if (!base) setBase(cloud, marksOf(row.data));        // first run after the update: this IS the agreed version
        // Content is the source of truth: the cloud hasn't moved but we differ → this device holds
        // changes the cloud never got (even if the edit counter missed them). Send them.
        if (canon(cloud) !== canon(gather())) return push();
        origSet(PUSHED_KEY, String(getRev())); updatePendingBadge();
        return Promise.resolve();
      }
      return hasUnpushed() ? push() : Promise.resolve();
    }
    if (hasUnpushed() || (base && canon(base) !== canon(gather()))) {
      return mergeRow(row) ? push() : Promise.resolve();     // both sides changed → keep both
    }
    if (canon(cloud) !== canon(gather())) { applyCloud(row.data, row.updated_at); rerender(); }   // another device changed things → take it
    else { setBase(cloud, marksOf(row.data)); setSeen(row.updated_at); dropSent(row.updated_at); }   // already in sync → just record the marker
    return Promise.resolve();
  }

  /* ---------------- diagnostics (only active with ?debug in the URL) ---------------- */
  var DEBUG = /[?&#]debug/i.test(window.location.href);
  function dbgShow(text) {
    if (!DEBUG) return;
    var el = document.getElementById("sync-dbg");
    if (!el) {
      el = document.createElement("div"); el.id = "sync-dbg";
      el.style.cssText = "position:fixed;top:0;left:0;right:0;z-index:2147483600;background:rgba(0,0,0,.92);" +
        "color:#4ADE80;font:11px/1.55 ui-monospace,Menlo,monospace;padding:10px 12px;white-space:pre-wrap;" +
        "border-bottom:2px solid #4ADE80;";
      (document.body || document.documentElement).appendChild(el);
    }
    el.textContent = text;
  }
  function diag(label, row) {
    if (!DEBUG) return;
    var g = gather(), k = KEYS[0];
    var localLen = (g[k] || "").length;
    var cloudLen = (row && row.data && row.data[k]) ? String(row.data[k]).length : 0;
    dbgShow(
      "SYNC DEBUG · " + label + "\n" +
      "user: " + (currentUser ? currentUser.email : "—") + " · ready: " + ready + " · unpushed: " + hasUnpushed() + " (rev " + getRev() + "/" + getPushed() + ")\n" +
      "cloud row: " + (row ? "EXISTS" : "NONE") + " · cloud len: " + cloudLen + " · cloud updated_at: " + (row ? row.updated_at : "—") + "\n" +
      "here len: " + localLen + " · seen: " + getSeen() + "\n" +
      "cloud moved since seen: " + (row ? (row.updated_at !== getSeen()) : "n/a") + "\n" +
      "IN SYNC: " + (row && canon(row.data) === canon(g) ? "YES ✓" : "NO — DIFFERS ✗") + "\n" +
      new Date().toLocaleTimeString()
    );
  }

  // A page that slept (background tab, Back button) may still hold an older copy in memory: refresh it before the user edits.
  var shown = canon(gather());
  function wakeUp() { if (ready && shown !== canon(gather())) rerender(); }

  // Re-render the app in place with whatever is now in storage. No page reload —
  // reloads are unreliable on iOS Safari (it restores cached pages without re-running scripts).
  function rerender() {
    shown = canon(gather());
    if (typeof window.__resyncApply === "function") { try { window.__resyncApply(); return; } catch (e) {} }
    location.reload();   // fallback if the app didn't expose the hook
  }

  // Pull the latest cloud state and reconcile. Called on returning to the app (focus / foreground).
  function syncFromCloud() {
    if (!currentUser) return Promise.resolve();
    return pull().then(function (row) {
      diag("returned to app", row);
      return reconcile(row);
    }).catch(function (e) { dbgShow("resync pull FAILED: " + (e && e.message)); });
  }

  function onLogin(user) {
    if (loggedInOnce) return;       // auth events can fire this twice — run once
    loggedInOnce = true;
    currentUser = user;
    // Native (iOS): tell native.js who signed in so it can link the Apple subscription to this account
    // (so the subscriber gets is_pro('pnl')=true for web access). No-op on web (__onSignedIn undefined).
    try { if (window.__onSignedIn) window.__onSignedIn(user.id, currentToken); } catch (e) {}
    showLoading();
    // ⚠️ Subscribers-only web gate TEMPORARILY DISABLED (2026-09-07). P&L doesn't yet link iOS
    // subscriptions to accounts, so is_pro('pnl') is false for real subscribers — gating now would
    // lock them out. RE-ENABLE after v1.0.1 ships the subscription linking, by restoring:
    //   var isNativeApp = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
    //   if (isNativeApp) { proceedLogin(user); return; }
    //   sb.rpc("is_pro", { p_app: cfg.app }).then(function (res) {
    //     if (res && !res.error && res.data === true) proceedLogin(user); else showLocked(user);
    //   }).catch(function () { showLocked(user); });
    proceedLogin(user);
  }

  // The original post-login logic — unchanged; only reached once entitlement is confirmed (or on native).
  function proceedLogin(user) {
    var finish = function (row, note) {
      subscribeRealtime();
      ready = true;
      wakeUp();                       // another tab may have saved while this one was still opening
      hideOverlay();
      showBadge(user.email);
      diag(note || "after login", row);
    };
    pull().then(function (row) {
      // ---- Account isolation ----
      // The login overlay blocks data entry while signed out, so ANY local data present at login was
      // left by a PREVIOUS session/user. Only trust it when it's tagged as THIS user's — otherwise
      // never let it seed a new account or overwrite another one (that would leak one person's data
      // into another). This is the fix for "a fresh signup shows the previous account's data".
      var owner = getOwner();
      var localHasData = hasUnpushed() || KEYS.some(function (k) { return origGet(k) !== null; });
      if ((owner && owner !== user.id) || (!owner && !row && localHasData)) {
        // Data from a DIFFERENT account, OR unidentified leftover about to seed a brand-new empty
        // account → discard it and load only THIS user's cloud data (clean start if none).
        clearLocal();
        setOwner(user.id);
        if (row) { applyCloud(row.data, row.updated_at); rerender(); }
        finish(row, "after login (isolated / clean start)");
        return;
      }
      // Same user as the data on this device (or legacy data with an existing cloud row) →
      // normal reconcile, which preserves this device's not-yet-pushed edits.
      setOwner(user.id);
      return reconcile(row).then(function () { finish(row); });
    }).catch(function (e) {
      // A device that has never read the cloud has nothing to show yet: keep the loading screen and try again,
      // so a first entry made on an empty screen can't replace the real data.
      if (!getSeen()) { setTimeout(function () { if (currentUser) proceedLogin(user); }, 3000); return; }
      subscribeRealtime();
      setTimeout(syncFromCloud, 2500);
      ready = true; hideOverlay(); showBadge(user.email);
      dbgShow("login pull FAILED: " + (e && e.message));
    });
  }

  function subscribeRealtime() {
    if (realtimeSubscribed) return;   // subscribe exactly once — re-subscribing throws
    realtimeSubscribed = true;
    try {
      sb.channel("sync_" + cfg.app)
        .on("postgres_changes",
          { event: "*", schema: "public", table: "user_data", filter: "app=eq." + cfg.app },
          function (payload) {
            var n = payload["new"];
            if (!n) return;
            if (!n.data) { if (n.updated_at && ready) syncFromCloud(); return; }   // big accounts: the live message comes without the data → read it
            reconcile({ data: n.data, updated_at: n.updated_at });   // same server-clock logic
          })
        .subscribe();
    } catch (e) { /* realtime is best-effort; the foreground/focus re-pull covers gaps */ }
  }

  /* ---------------- auth UI ---------------- */
  function doAuth(mode) {
    var email = (document.getElementById("sync-email").value || "").trim();
    var pw = document.getElementById("sync-pw").value || "";
    if (!email || !pw) { setError("Enter your email and password."); return; }
    if (pw.length < 6) { setError("Password must be at least 6 characters."); return; }
    setError(""); setBusy(true);
    var p = mode === "signup"
      ? sb.auth.signUp({ email: email, password: pw,
          options: { emailRedirectTo: window.location.origin + window.location.pathname } })
      : sb.auth.signInWithPassword({ email: email, password: pw });
    p.then(function (res) {
      setBusy(false);
      if (res.error) {
        var m = res.error.message || "";
        if (/not confirmed/i.test(m)) { renderConfirmPanel(email, false); return; }
        setError(m);
        return;
      }
      if (mode === "signup" && res.data.user && !res.data.session) {
        renderConfirmPanel(email, true);
        return;
      }
      // onAuthStateChange handles the logged-in case
    }).catch(function () { setBusy(false); setError("Something went wrong. Try again."); });
  }

  function logout() {
    // Flush any unsaved edit to the cloud and WAIT for it before wiping local + signing out —
    // otherwise a trade added seconds before logout (still in the 0.8s debounce) is lost forever.
    var finish = function () {
      if (!hasUnpushed()) clearLocal();   // don't leave one customer's data for the next (an unsent edit stays, tagged with its owner)
      sb.auth.signOut().then(function () { location.reload(); });
    };
    if (hasUnpushed() || pushTimer) {
      if (pushTimer) { clearTimeout(pushTimer); pushTimer = null; }
      push().then(finish, finish);    // proceed whether the flush succeeds or fails
    } else {
      finish();
    }
  }

  // Permanently delete the account + all its data (App Store / Play Store requirement).
  // Two confirmations because it's irreversible. The actual delete happens server-side in the
  // "delete-account" Edge Function (only the service role can remove an auth user); functions.invoke
  // sends the user's own access token, so they can only ever delete themselves.
  function deleteAccount() {
    if (!sb || !currentUser) return;                    // the in-panel "Delete forever" IS the confirmation
    var btn = document.getElementById("set-del-go");
    if (btn) { btn.disabled = true; btn.textContent = "Deleting…"; }

    var uid = currentUser.id;
    sb.storage.from("avatars").list(uid).then(function (l) {
      var names = (l && l.data || []).map(function (o) { return uid + "/" + o.name; });
      return names.length ? sb.storage.from("avatars").remove(names) : null;
    }).catch(function () {}).then(function () {
      return sb.functions.invoke("delete-account", { body: {} });
    }).then(function (r) {
      if (r.error) throw r.error;
      clearLocal();                     // wipe this device's copy
      return sb.auth.signOut();
    }).then(function () {
      alert("Your account and all your data have been permanently deleted.");
      location.reload();
    }).catch(function () {
      if (btn) { btn.disabled = false; btn.textContent = "Delete forever"; }
      alert("Sorry — we couldn't delete your account just now. Please try again, or email support@financelog.app.");
    });
  }

  // Change the signed-in email. Supabase sends confirmation links to BOTH the old and new
  // address; the change only takes effect once confirmed (secure email change).
  function changeEmail() {
    if (!sb) return;
    var inp = document.getElementById("set-email");
    var okEl = document.getElementById("set-email-ok");
    var errEl = document.getElementById("set-email-err");
    var btn = document.getElementById("set-email-save");
    if (!inp) return;
    var val = (inp.value || "").trim();
    if (okEl) okEl.style.display = "none";
    if (errEl) errEl.textContent = "";
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(val)) { if (errEl) errEl.textContent = "Please enter a valid email address."; return; }
    if (currentUser && val.toLowerCase() === String(currentUser.email || "").toLowerCase()) { if (errEl) errEl.textContent = "That's already your email."; return; }
    if (btn) { btn.disabled = true; btn.textContent = "Saving…"; }
    sb.auth.updateUser({ email: val }).then(function (res) {
      if (btn) { btn.disabled = false; btn.textContent = "Save"; }
      if (res && res.error) { if (errEl) errEl.textContent = res.error.message || "Couldn't update your email."; return; }
      if (okEl) okEl.style.display = "block";
    }).catch(function (e) {
      if (btn) { btn.disabled = false; btn.textContent = "Save"; }
      if (errEl) errEl.textContent = (e && e.message) || "Couldn't update your email.";
    });
  }

  /* ---------------- settings panel (shared by both apps) ---------------- */
  function themeMode() {
    var a = document.documentElement.getAttribute("data-theme");
    return (a === "light" || a === "dark") ? a : "system";
  }
  function applyTheme(mode) {
    if (typeof window.__setTheme === "function") { window.__setTheme(mode); }
    else {
      var r = document.documentElement;
      if (mode === "light" || mode === "dark") { r.setAttribute("data-theme", mode); try { localStorage.setItem("theme.pref", mode); } catch (e) {} }
      else { r.removeAttribute("data-theme"); try { localStorage.removeItem("theme.pref"); } catch (e) {} }
    }
    highlightTheme(mode);
  }
  function highlightTheme(mode) {
    var seg = document.getElementById("set-seg");
    if (!seg) return;
    Array.prototype.forEach.call(seg.querySelectorAll("button"), function (b) {
      b.classList.toggle("on", b.getAttribute("data-t") === mode);
    });
  }
  function closeSettings() { var d = document.getElementById("set-scrim"); if (d) d.style.display = "none"; }
  function refreshSettings() {
    var em = currentUser ? (currentUser.email || "") : "";
    var w = document.getElementById("set-who-email"); if (w) w.textContent = em;
    var i = document.getElementById("set-email"); if (i && document.activeElement !== i) i.value = em;
    var dg = document.getElementById("set-danger"); if (dg) dg.style.display = "none";
    var ok = document.getElementById("set-email-ok"); if (ok) ok.style.display = "none";
    var er = document.getElementById("set-email-err"); if (er) er.textContent = "";
    highlightTheme(themeMode());
    // Guest demo has no account: show only "Exit demo" + Appearance.
    var demo = !currentUser && isDemo();
    ["set-acct-sec", "set-av-sec", "set-sess-sec"].forEach(function (id) { var x = document.getElementById(id); if (x) x.style.display = demo ? "none" : ""; });
    var ds = document.getElementById("set-demo-sec"); if (ds) ds.style.display = demo ? "" : "none";
    var ap = document.getElementById("set-app-sec"); if (ap) ap.style.borderBottom = demo ? "0" : "";
    if (!demo) { avErr = ""; renderAvatars(); }
  }
  // The round account button in the top bar (index.html) opens Settings.
  window.__openSettings = openSettings;
  /* ---------------- avatar (top-bar account button) ----------------
     Same picker as Tradeology: 7 line icons or your own photo. The choice is saved on the account
     (auth user_metadata.pnl_avatar) so every device shows it, and cached locally for instant paint.
     Photos: cropped to a 256 px JPEG in the browser, uploaded to Storage avatars/<uid>/pnl-avatar.jpg
     (own-folder policies; a separate file from Tradeology's avatar.jpg so the apps never clash). */
  var AV = {
    user: '<circle cx="12" cy="8.5" r="3.6"/><path d="M4.8 19.6c1.4-3.3 4-4.9 7.2-4.9s5.8 1.6 7.2 4.9"/>',
    candles: '<path d="M7 3v4M7 15v6M17 5v3M17 17v2"/><rect x="5" y="7" width="4" height="8" rx="1"/><rect x="15" y="8" width="4" height="9" rx="1"/>',
    chart: '<path d="M3 20h18"/><path d="M4 16l5-5 4 3 7-8"/><path d="M15 6h5v5"/>',
    target: '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="4.5"/><circle cx="12" cy="12" r="1"/>',
    bolt: '<path d="M13 2L4.5 13.5H11L10 22l8.5-11.5H12L13 2z"/>',
    diamond: '<path d="M6 3h12l3.5 5L12 21 2.5 8 6 3z"/><path d="M2.5 8h19M9 3l3 18 3-18"/>',
    shield: '<path d="M12 2.5l8 3v6c0 5-3.4 8.6-8 10-4.6-1.4-8-5-8-10v-6l8-3z"/><path d="M8.5 12l2.5 2.5 4.5-5"/>'
  };
  var CAM = '<path d="M4 8h3l1.6-2.4h6.8L17 8h3v11H4z"/><circle cx="12" cy="13.2" r="3.4"/>';
  var AV_CACHE = "pnl.avatar", avBusy = false, avErr = "";
  function isPhoto(k) { return typeof k === "string" && k.indexOf("photo:") === 0; }
  function avSvg(k) {
    if (isPhoto(k)) return '<img src="' + esc(k.slice(6)) + '" alt="">';
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + (AV[k] || AV.user) + '</svg>';
  }
  function curAvatar() {
    var m = currentUser && currentUser.user_metadata && currentUser.user_metadata.pnl_avatar;
    if (m) return m;
    try { return localStorage.getItem(AV_CACHE) || "user"; } catch (e) { return "user"; }
  }
  // Swap the icon inside the account button, keeping the sync dot.
  function paintAcct() {
    var b = document.getElementById("acctBtn"); if (!b) return;
    var k = currentUser ? curAvatar() : "user", dot = document.getElementById("sync-dot");
    b.innerHTML = avSvg(k); if (dot && currentUser) b.appendChild(dot);
    b.classList.toggle("ph", isPhoto(k));
    var img = b.querySelector("img"); if (img) img.onerror = function () { b.classList.remove("ph"); img.replaceWith(document.createRange().createContextualFragment(avSvg("user"))); };
  }
  function saveAvatar(k) {
    try { localStorage.setItem(AV_CACHE, k); } catch (e) {}
    if (currentUser) { currentUser.user_metadata = currentUser.user_metadata || {}; currentUser.user_metadata.pnl_avatar = k; }
    paintAcct(); renderAvatars();
    if (!sb || !currentUser) return Promise.resolve();
    return sb.auth.updateUser({ data: { pnl_avatar: k } }).then(function (r) {
      if (r && r.data && r.data.user && currentUser) currentUser.user_metadata = r.data.user.user_metadata;
    }).catch(function () {});
  }
  function avPath() { return currentUser.id + "/pnl-avatar.jpg"; }
  function renderAvatars() {
    var host = document.getElementById("set-av"); if (!host) return;
    var cur = curAvatar(), ph = isPhoto(cur);
    host.innerHTML = Object.keys(AV).map(function (k) {
      return '<button type="button" class="set-avp' + (k === cur ? " on" : "") + '" data-av="' + k + '" aria-label="Avatar ' + k + '">' + avSvg(k) + '</button>';
    }).join("") + '<button type="button" class="set-avp photo' + (ph ? " on has" : "") + '" id="set-av-photo" aria-label="Use your own photo">' +
      (ph ? avSvg(cur) : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + CAM + '</svg>') + '</button>';
    var note = document.getElementById("set-av-note");
    if (avBusy) note.textContent = "Uploading your photo…";
    else if (avErr) note.innerHTML = '<span style="color:var(--cr)">' + esc(avErr) + '</span>';
    else if (ph) note.innerHTML = 'Your photo is set. <button type="button" class="set-a" id="set-av-rm">Remove photo</button>';
    else note.textContent = "Tap the camera to use your own photo.";
    Array.prototype.forEach.call(host.querySelectorAll(".set-avp[data-av]"), function (b) {
      b.onclick = function () {
        var was = curAvatar(); avErr = "";
        saveAvatar(b.getAttribute("data-av"));
        if (isPhoto(was)) removePhoto();                 // switching back to an icon: delete the old photo
      };
    });
    document.getElementById("set-av-photo").onclick = function () {
      if (avBusy) return;
      if (!sb || !currentUser) { avErr = "Sign in first – your photo is saved to your account."; return renderAvatars(); }
      avErr = ""; var f = document.getElementById("set-av-file"); f.value = ""; f.click();
    };
    var rm = document.getElementById("set-av-rm");
    if (rm) rm.onclick = function () { removePhoto(); saveAvatar("user"); };
  }
  function removePhoto() {
    return sb && currentUser ? sb.storage.from("avatars").remove([avPath()]).catch(function () {}) : Promise.resolve();
  }
  function onAvatarFile() {
    var f = this.files && this.files[0]; if (!f) return;
    if (!/^image\//.test(f.type)) { avErr = "Please choose an image file."; return renderAvatars(); }
    avBusy = true; avErr = ""; renderAvatars();
    var url = URL.createObjectURL(f), img = new Image();
    function fail(m) { avBusy = false; avErr = m; renderAvatars(); }
    img.onload = function () {
      var side = Math.min(img.naturalWidth, img.naturalHeight), c = document.createElement("canvas"); c.width = c.height = 256;
      c.getContext("2d").drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, 256, 256);
      URL.revokeObjectURL(url);
      c.toBlob(function (blob) {
        if (!blob) return fail("Couldn’t read that photo. Try another one.");
        sb.storage.from("avatars").upload(avPath(), blob, { upsert: true, contentType: "image/jpeg", cacheControl: "3600" }).then(function (r) {
          if (r.error) return fail("Upload failed: " + r.error.message);
          avBusy = false;
          saveAvatar("photo:" + sb.storage.from("avatars").getPublicUrl(avPath()).data.publicUrl + "?v=" + Date.now());
        }).catch(function () { fail("Upload failed. Check your connection and try again."); });
      }, "image/jpeg", 0.86);
    };
    img.onerror = function () { URL.revokeObjectURL(url); fail("Couldn’t read that photo. Try a JPG or PNG."); };
    img.src = url;
  }

  /* ---------------- how to use (Nov 21 2026): a short video recorded from the real app with sample data, plus the same steps as text.
     The video has no words in it: the caption above it is the step text, so it follows the app language. The player stays dark like the video. ---------------- */
  var HOWTO = {
    len: "1 min, 6 steps",
    marks: [0, 11.2, 16.55, 30.27, 44.09, 55.28],   // seconds where each step starts in howto.mp4 (lesson-builders/howto/pnl)
    steps: [
      "Log every buy and sell in “Add a trade”: pick Bought or Sold, then the symbol, quantity and price.",
      "Your holdings update on their own. Tap “Live prices” for today’s value.",
      "Each sale books its realized P&L: the dashboard, equity curve, monthly chart and calendar fill in automatically.",
      "Tap ⤢ on a trade to tag its setup and mistakes, and your trading report shows what works.",
      "Coming from a broker? “Import CSV” brings in your history (Pro).",
      "Switch years with the year picker, and start a new one with “+ Year”."
    ]
  };
  var HW_PLAY = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.2v13.6L19 12z" fill="currentColor"/></svg>';
  var HW_AGAIN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3M4.5 4.5v4h4" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  function howtoSec() {
    return '<div class="set-sec" id="set-howto-sec"><div class="set-lbl">How to use</div>' +
      '<button type="button" class="hw-play" id="set-howto-play"><span class="hw-th"><img src="howto.jpg" alt=""><i><span>' + HW_PLAY + '</span></i></span>' +
      '<span class="hw-tx"><b>Watch how it works</b><small>' + HOWTO.len + '</small></span></button>' +
      '<ol class="hw-steps">' + HOWTO.steps.map(function (s) { return "<li><span>" + esc(s) + "</span></li>"; }).join("") + "</ol></div>";
  }
  function howtoCss() {
    if (document.getElementById("hw-css")) return;
    var s = document.createElement("style"); s.id = "hw-css";
    s.textContent =
      ".hw-play{display:flex;align-items:center;gap:14px;width:100%;box-sizing:border-box;padding:10px;border:1px solid var(--bd);border-radius:14px;background:var(--s2);color:inherit;cursor:pointer;text-align:left;font:inherit;}" +
      ".hw-th{position:relative;flex:none;width:56px;height:84px;border-radius:9px;overflow:hidden;background:#0A1120;}" +
      ".hw-th img{width:100%;height:100%;object-fit:cover;display:block;}" +
      ".hw-th i{position:absolute;inset:0;display:grid;place-items:center;background:rgba(6,10,20,.30);}" +
      ".hw-th i span{display:grid;place-items:center;width:30px;height:30px;border-radius:50%;background:var(--acb,var(--ac));color:var(--acink);box-shadow:0 2px 10px rgba(0,0,0,.35);}" +
      ".hw-th i svg{display:block;width:14px;height:14px;margin-left:2px;}" +
      ".hw-tx b{display:block;font-size:15px;font-weight:700;margin-bottom:5px;}.hw-tx small{display:block;font-size:12.5px;color:var(--sf);}" +
      ".hw-steps{list-style:none;margin:14px 0 2px;padding:0;counter-reset:hw;display:flex;flex-direction:column;gap:10px;}" +
      ".hw-steps li{counter-increment:hw;display:flex;gap:10px;font-size:13px;line-height:1.45;color:var(--sf);}" +
      ".hw-steps li::before{content:counter(hw);flex:none;width:20px;height:20px;border-radius:50%;display:grid;place-items:center;font:700 11px/1 -apple-system,BlinkMacSystemFont,sans-serif;background:color-mix(in srgb,var(--ac) 16%,transparent);color:var(--ac);}" +
      "#howto-ov{position:fixed;inset:0;z-index:2147483200;background:#060A14;display:none;justify-content:center;color:#EAF2FB;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;}" +
      ".hw-in{width:100%;max-width:440px;height:100%;box-sizing:border-box;display:flex;flex-direction:column;padding:calc(10px + env(safe-area-inset-top,0px)) 22px calc(16px + env(safe-area-inset-bottom,0px));}" +
      ".hw-top{display:flex;align-items:center;justify-content:space-between;min-height:42px;}" +
      ".hw-k{font:600 11px/1 ui-monospace,Menlo,monospace;letter-spacing:.9px;text-transform:uppercase;color:#7FDCCB;}" +
      ".hw-x{background:rgba(255,255,255,.09);border:0;color:#EAF2FB;width:36px;height:36px;border-radius:50%;font-size:15px;line-height:1;cursor:pointer;}" +
      ".hw-cap{min-height:4.3em;margin:4px 0 12px;font-size:15.5px;font-weight:600;line-height:1.42;color:#EAF2FB;}" +
      ".hw-v{flex:1;min-height:0;position:relative;display:grid;place-items:center;}" +
      ".hw-v video{display:block;border-radius:18px;border:1px solid rgba(127,140,170,.25);background:#0A1120;object-fit:cover;}" +
      ".hw-big{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:70px;height:70px;border-radius:50%;border:0;background:rgba(6,10,20,.7);color:#fff;display:none;place-items:center;cursor:pointer;padding:0;}" +
      ".hw-big.on{display:grid;}.hw-big svg{width:30px;height:30px;}" +
      ".hw-bar{display:flex;gap:6px;margin-top:12px;}" +
      ".hw-bar button{flex:1;border:0;background:none;padding:8px 0;cursor:pointer;}" +
      ".hw-bar i{display:block;position:relative;height:4px;border-radius:2px;background:rgba(255,255,255,.16);overflow:hidden;}" +
      ".hw-bar b{position:absolute;left:0;top:0;bottom:0;width:0;background:#7FDCCB;}" +
      "#howto-ov button:focus,#howto-ov button:focus-visible{outline:none;}";
    document.head.appendChild(s);
  }
  function openHowto() {
    howtoCss();
    var o = document.getElementById("howto-ov"), M = HOWTO.marks, N = M.length;
    if (!o) {
      o = document.createElement("div"); o.id = "howto-ov"; o.setAttribute("role", "dialog"); o.setAttribute("aria-modal", "true"); o.setAttribute("aria-label", "How to use");
      o.innerHTML = '<div class="hw-in"><div class="hw-top"><div class="hw-k"><span>Step</span> <span translate="no" id="hw-n"></span></div><button type="button" class="hw-x" id="hw-x" aria-label="Close">✕</button></div>' +
        '<div class="hw-cap"><span id="hw-cap"></span></div>' +
        '<div class="hw-v" id="hw-box"><video id="hw-v" playsinline webkit-playsinline muted preload="auto" poster="howto.jpg"></video><button type="button" class="hw-big" id="hw-big" aria-label="Play">' + HW_PLAY + '</button></div>' +
        '<div class="hw-bar" id="hw-bar">' + M.map(function (_, i) { return '<button type="button" data-i="' + i + '" aria-label="' + (i + 1) + '"><i><b></b></i></button>'; }).join("") + "</div></div>";
      document.body.appendChild(o);
      var v = document.getElementById("hw-v"), big = document.getElementById("hw-big"), box = document.getElementById("hw-box"), bars = o.querySelectorAll("#hw-bar b"), cur = -1;
      var fit = function () { var r = box.getBoundingClientRect(), w = Math.max(120, Math.min(r.width, r.height * 9 / 16)); v.style.width = w + "px"; v.style.height = w * 16 / 9 + "px"; };
      var stepAt = function (t) { var i = 0; while (i + 1 < N && M[i + 1] <= t + 0.05) i++; return i; };
      var paint = function () {
        var t = v.currentTime || 0, d = v.duration || M[N - 1] + 10, i = v.ended ? N - 1 : stepAt(t);
        if (i !== cur) { cur = i; document.getElementById("hw-n").textContent = (i + 1) + " / " + N; document.getElementById("hw-cap").textContent = HOWTO.steps[i]; }
        for (var k = 0; k < N; k++) { var a = M[k], z = k + 1 < N ? M[k + 1] : d; bars[k].style.width = (v.ended || t >= z ? 100 : t <= a ? 0 : (t - a) / (z - a) * 100) + "%"; }
      };
      var loop = function () { paint(); if (!v.paused && o.style.display !== "none") requestAnimationFrame(loop); };
      var showBig = function (again) { big.innerHTML = again ? HW_AGAIN : HW_PLAY; big.setAttribute("aria-label", again ? "Watch again" : "Play"); big.classList.add("on"); };
      v.muted = true;
      v.src = "howto.mp4";
      v.addEventListener("play", function () { big.classList.remove("on"); requestAnimationFrame(loop); });
      v.addEventListener("pause", function () { if (!v.ended) showBig(false); paint(); });
      v.addEventListener("ended", function () { showBig(true); paint(); });
      v.addEventListener("seeked", paint); v.addEventListener("loadedmetadata", paint);
      v.addEventListener("click", function () { if (v.paused) v.play(); else v.pause(); });
      big.addEventListener("click", function () { if (v.ended) v.currentTime = 0; v.play(); });
      document.getElementById("hw-bar").addEventListener("click", function (e) { var b = e.target.closest("button[data-i]"); if (!b) return; v.currentTime = M[+b.getAttribute("data-i")] + 0.01; paint(); if (v.paused) v.play().catch(function () {}); });
      var close = function () { v.pause(); o.style.display = "none"; };
      document.getElementById("hw-x").onclick = close;
      document.addEventListener("keydown", function (e) { if (e.key === "Escape" && o.style.display !== "none") close(); });
      window.addEventListener("resize", function () { if (o.style.display !== "none") fit(); });
      o.__fit = fit; o.__paint = paint;
    }
    var vid = document.getElementById("hw-v");
    o.style.display = "flex"; o.__fit(); try { vid.currentTime = 0; } catch (e) {} o.__paint();
    var p = vid.play(); if (p && p.catch) p.catch(function () { document.getElementById("hw-big").classList.add("on"); });
  }

  function openSettings() {
    var d = document.getElementById("set-scrim");
    if (d) { d.style.display = "grid"; refreshSettings(); setTimeout(reqPlaceholder, 60); return; }
    d = document.createElement("div");
    d.id = "set-scrim";
    d.innerHTML =
      '<div id="set-modal" role="dialog" aria-modal="true" aria-label="Settings">' +
        '<div class="set-head"><h2>Settings</h2><button class="set-x" id="set-close" aria-label="Close">✕</button></div>' +
        '<div class="set-body">' +
          '<div class="set-sec" id="set-demo-sec"><div class="set-lbl">Demo mode</div>' +
            '<div class="set-who">You\u2019re exploring sample trades. Nothing here is saved to an account.</div>' +
            '<div class="set-row"><button class="set-btn primary" id="set-exitdemo">Exit demo &amp; sign in</button></div>' +
          '</div>' +
          '<div class="set-sec" id="set-acct-sec"><div class="set-lbl">Account</div>' +
            '<div class="set-who">Signed in as <b id="set-who-email"></b></div>' +
            '<div class="set-row"><input id="set-email" type="email" autocomplete="email" spellcheck="false"><button class="set-btn primary" id="set-email-save">Save</button></div>' +
            '<div class="set-hint">Changing your email sends a confirmation link to <b>both</b> your old and new address — the change applies once you confirm.</div>' +
            '<div class="set-err" id="set-email-err"></div>' +
            '<div class="set-ok" id="set-email-ok">✓ Confirmation links sent. Check both inboxes to finish.</div>' +
          '</div>' +
          '<div class="set-sec" id="set-app-sec"><div class="set-lbl">Appearance</div>' +
            '<div class="set-seg" id="set-seg"><button data-t="dark">Dark</button><button data-t="light">Light</button><button data-t="system">Auto</button></div>' +
          '</div>' +
          '<div class="set-sec" id="set-av-sec"><div class="set-lbl">Avatar</div>' +
            '<div class="set-av" id="set-av"></div><div class="set-hint" id="set-av-note"></div>' +
            '<input type="file" id="set-av-file" accept="image/*" hidden>' +
          '</div>' +
          howtoSec() +
          '<div class="set-sec" id="set-req-sec"><div class="set-lbl">Requests &amp; feedback</div>' +
            '<div class="set-seg" id="set-req-type"><button data-r="New feature" class="on">New feature</button><button data-r="Feedback">Feedback</button></div>' +
            '<span id="set-req-hint" hidden>What would you like to see or tell us?</span>' +
            '<textarea id="set-req-text" rows="3" maxlength="2000"></textarea>' +
            '<button class="set-btn ghost" id="set-req-send">Send</button>' +
            '<div class="set-hint" id="set-req-done" style="display:none">Your mail app opened with your message. Tap Send there and it reaches us. Thank you!</div>' +
          '</div>' +
          (window.__openStoreReview ? '<div class="set-sec" id="set-rate-sec"><div class="set-lbl">Rate the app</div>' +
            '<div class="set-who">A short review helps other traders find P&amp;L.</div>' +
            '<button class="set-btn ghost" id="set-rate" type="button" onclick="window.__openStoreReview()">Write a review</button></div>' : '') +
          '<div class="set-sec" id="set-sess-sec"><div class="set-lbl">Session</div><div class="set-stack">' +
            '<button class="set-btn ghost" id="set-logout">Log out</button>' +
            '<button class="set-btn danger" id="set-del">Delete account…</button>' +
            '<div class="set-danger" id="set-danger"><p>This permanently deletes your account and all your data on every device. This can’t be undone.</p><div class="set-cf"><button class="set-btn ghost" id="set-del-cancel">Cancel</button><button class="set-btn danger solid" id="set-del-go">Delete forever</button></div></div>' +
          '</div></div>' +
        '</div>' +
      '</div>';
    document.body.appendChild(d);
    d.addEventListener("click", function (e) { if (e.target === d) closeSettings(); });
    document.getElementById("set-close").onclick = closeSettings;
    document.getElementById("set-email-save").onclick = changeEmail;
    document.getElementById("set-logout").onclick = logout;
    document.getElementById("set-del").onclick = function () { var x = document.getElementById("set-danger"); if (x) x.style.display = "block"; };
    document.getElementById("set-del-cancel").onclick = function () { var x = document.getElementById("set-danger"); if (x) x.style.display = "none"; };
    document.getElementById("set-del-go").onclick = deleteAccount;
    document.getElementById("set-exitdemo").onclick = exitDemo;
    document.getElementById("set-av-file").addEventListener("change", onAvatarFile);
    wireRequests();
    howtoCss(); document.getElementById("set-howto-play").onclick = openHowto;
    var seg = document.getElementById("set-seg");
    Array.prototype.forEach.call(seg.querySelectorAll("button"), function (btn) {
      btn.onclick = function () { applyTheme(btn.getAttribute("data-t")); };
    });
    refreshSettings();
  }

  /* ---------------- requests & feedback (Nov 20 2026, same as Tradeology) ---------------- */
  function reqPlaceholder() {   // textareas are skipped by i18n, so the hint comes from a translated hidden span
    var h = document.getElementById("set-req-hint"), t = document.getElementById("set-req-text");
    if (h && t) t.placeholder = h.textContent;
  }
  function wireRequests() {
    var box = document.getElementById("set-req-type"), ta = document.getElementById("set-req-text"), btn = document.getElementById("set-req-send"), done = document.getElementById("set-req-done");
    if (!box || !ta || !btn) return;
    Array.prototype.forEach.call(box.querySelectorAll("button"), function (b) {
      b.onclick = function () { Array.prototype.forEach.call(box.querySelectorAll("button"), function (x) { x.classList.toggle("on", x === b); }); };
    });
    ta.addEventListener("input", function () { done.style.display = "none"; if (btn.classList.contains("sent")) { btn.classList.remove("sent"); btn.textContent = "Send"; } });
    btn.onclick = function () {
      var txt = ta.value.replace(/[\u0000-\u0008\u000B-\u001F\u007F​-‏‪-‮⁦-⁩]/g, "").slice(0, 2000).trim();   // plain text only, max 2000
      if (!txt) { ta.focus(); return; }
      var on = box.querySelector("button.on"), kind = on ? on.getAttribute("data-r") : "Feedback";
      var lang = ""; try { lang = localStorage.getItem("app.lang") || ""; } catch (e) {}
      var plat = "web"; try { if (window.Capacitor && window.Capacitor.getPlatform) plat = window.Capacitor.getPlatform(); } catch (e) {}
      if (plat !== "ios" && plat !== "android") plat = "web";
      var name = cfg.name || cfg.app;
      var mail = function () {   // fallback when the message can't reach the server: the mail app
        var body = txt + "\n\n-\n" + name + " " + kind + (lang ? " · language " + lang : "") + " · " + plat;
        window.location.href = "mailto:support@financelog.app?subject=" + encodeURIComponent(name + " " + (kind === "Feedback" ? "feedback" : "request: " + kind)) + "&body=" + encodeURIComponent(body);
        ta.value = ""; done.style.display = "block";
      };
      if (!sb) return mail();
      btn.disabled = true; btn.textContent = "Sending…";
      sb.from("feedback").insert({ app: cfg.app, kind: kind, message: txt, lang: lang || null, platform: plat }).then(function (r) {
        btn.disabled = false; btn.textContent = "Send";
        if (r.error) return mail();
        ta.value = ""; done.style.display = "none"; btn.textContent = "Sent"; btn.classList.add("sent");   // sent straight away: a green "Sent"
      }, function () { btn.disabled = false; btn.textContent = "Send"; mail(); });
    };
    setTimeout(reqPlaceholder, 60);
  }

  /* ---------------- overlay / DOM ---------------- */
  function injectStyles() {
    var css = ""
      + "#sync-overlay{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;"
      + "background:#080D1A;color:#EAF2FB;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;padding:24px;}"
      + "@media (prefers-color-scheme: light){:root:not([data-theme]) #sync-overlay{background:#F4F6FB;color:#0F1A2E;}}"
      + ":root[data-theme='light'] #sync-overlay{background:#F4F6FB;color:#0F1A2E;}"
      + ":root[data-theme='dark'] #sync-overlay{background:#080D1A;color:#EAF2FB;}"
      + "#sync-card{width:100%;max-width:360px;text-align:center;}"
      + "#sync-card h1{font-size:22px;margin:0 0 4px;font-weight:800;letter-spacing:-.01em;}"
      + "#sync-card p.sub{margin:0 0 22px;opacity:.6;font-size:14px;}"
      + "#sync-card input{width:100%;box-sizing:border-box;padding:13px 14px;margin:7px 0;border-radius:12px;"
      + "border:1px solid rgba(127,140,170,.35);background:rgba(127,140,170,.08);color:inherit;font-size:16px;}"
      + "#sync-card input:focus{outline:none;border-color:#2FD3E1;}"
      + "#sync-primary{width:100%;padding:13px;margin-top:12px;border:0;border-radius:12px;background:#2FD3E1;color:#04222A;"
      + "font-size:16px;font-weight:700;cursor:pointer;}"
      + "#sync-primary:disabled{opacity:.5;cursor:default;}"
      + "#sync-card .sync-pw-wrap{position:relative;margin:7px 0;}"
      + "#sync-card .sync-pw-wrap input{margin:0;padding-right:46px;}"
      + "#sync-eye{position:absolute;right:6px;top:50%;transform:translateY(-50%);border:0;background:transparent;"
      + "color:#8FA0BC;cursor:pointer;padding:6px;display:flex;align-items:center;justify-content:center;line-height:0;}"
      + "#sync-eye:hover,#sync-eye:focus{color:#2FD3E1;}"
      + "#sync-card .sync-big-emoji{font-size:38px;margin-bottom:8px;line-height:1;}"
      + "#sync-toggle{margin-top:16px;font-size:14px;opacity:.8;}"
      + "#sync-toggle a{color:#2FD3E1;cursor:pointer;font-weight:600;text-decoration:none;}"
      + "#sync-forgot{margin-top:10px;font-size:13px;}"
      + "#sync-forgot a{color:#8FA0BC;cursor:pointer;text-decoration:none;}"
      + "#sync-forgot a:hover{color:#2FD3E1;}"
      + "#sync-err{min-height:18px;margin-top:12px;font-size:13px;color:#FF7A8C;}"
      + "#sync-spin{width:34px;height:34px;border-radius:50%;border:3px solid rgba(127,140,170,.3);border-top-color:#2FD3E1;"
      + "animation:sync-rot 0.8s linear infinite;margin:0 auto;}"
      + "@keyframes sync-rot{to{transform:rotate(360deg)}}"
      + "#sync-badge{position:fixed;right:14px;bottom:14px;z-index:2147482000;display:flex;align-items:center;gap:8px;"
      + "background:rgba(20,30,50,.85);color:#EAF2FB;border:1px solid rgba(127,140,170,.3);border-radius:999px;"
      + "padding:7px 12px;font:600 12px -apple-system,sans-serif;backdrop-filter:blur(8px);}"
      + "@media (prefers-color-scheme: light){:root:not([data-theme]) #sync-badge{background:rgba(255,255,255,.9);color:#0F1A2E;box-shadow:0 4px 14px rgba(16,24,40,.12);}}"
      + "#sync-badge button{border:0;background:none;color:#2FD3E1;font:600 12px -apple-system,sans-serif;cursor:pointer;padding:0;}"
      + "#sync-badge button:disabled{opacity:.5;cursor:default;}"
      + "#sync-delete{color:#8494ac !important;margin-left:2px;}"
      + "#sync-delete:hover{color:#FF5C72 !important;}"
      + "#sync-dot{width:7px;height:7px;border-radius:50%;background:#2FE79B;flex:none;}"
      // On phones the full pill (email + Log out + Delete) spans the form; collapse it to a small
      // dot+email corner pill and reveal the actions only on tap.
      + "@media (max-width:560px){"
      + "#sync-badge{max-width:calc(100vw - 28px);}"
      + "#sync-badge.sync-collapsed{cursor:pointer;padding:8px;}"
      + "#sync-badge.sync-collapsed>button,#sync-badge.sync-collapsed>#sync-pending,#sync-badge.sync-collapsed>#sync-email{display:none;}"
      + "#sync-badge.sync-collapsed>#sync-dot{width:9px;height:9px;}"
      + "#sync-badge>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:56vw;}"
      + "}";
    css += settingsCSS();
    var s = document.createElement("style"); s.textContent = css; document.head.appendChild(s);
  }

  function settingsCSS() {
    return ""
      + "#sync-settings{font-size:15px;line-height:1;padding:0 2px;}"
      + "#set-scrim{position:fixed;inset:0;z-index:2147483100;display:grid;place-items:center;padding:18px;"
      + "background:rgba(3,7,15,.6);-webkit-backdrop-filter:blur(3px);backdrop-filter:blur(3px);"
      + "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;}"
      + "#set-modal{width:100%;max-width:420px;background:#0F1728;color:#EAF2FB;"
      + "--s2:#16213A;--bd:rgba(127,140,170,.28);--sf:#93a4bf;--ft:#66768f;--ac:#2FD3E1;--cr:#FF5C72;--acink:#04222a;--avb:#0A1120;"
      + "border:1px solid var(--bd);border-radius:20px;box-shadow:0 30px 80px -20px rgba(0,0,0,.6);overflow:hidden auto;max-height:calc(100vh - 36px - env(safe-area-inset-top,0px) - env(safe-area-inset-bottom,0px));-webkit-overflow-scrolling:touch;}"
      + ".set-av{display:grid;grid-template-columns:repeat(8,minmax(0,1fr));gap:8px;}"
      + "@media (max-width:400px){.set-av{grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;}.set-av .set-avp{max-width:52px;justify-self:center;width:100%;}}"
      + ".set-avp{aspect-ratio:1;border-radius:50%;border:1px solid var(--bd);background:var(--avb);color:var(--sf);display:grid;place-items:center;cursor:pointer;padding:0;}"
      + ".set-avp svg{width:55%;height:55%;}"
      + ".set-avp.on{color:var(--ac);border:2px solid var(--ac);background:color-mix(in srgb,var(--ac) 14%,transparent);}"
      + ".set-avp.photo{border-style:dashed;}.set-avp.photo.on,.set-avp.photo.has{border-style:solid;}"
      + ".set-avp.photo.has{padding:2px;}"
      + ".set-avp img{width:100%;height:100%;border-radius:50%;object-fit:cover;display:block;}"
      + ".set-a{border:0;background:none;color:var(--ac);font:600 12px -apple-system,sans-serif;cursor:pointer;padding:0;text-decoration:underline;}"
      + "@media (prefers-color-scheme:light){:root:not([data-theme]) #set-modal{background:#FCFBF8;color:#1E1B17;--s2:#F4F2ED;--bd:#E5E1D9;--sf:#5B544B;--ft:#8B8377;--ac:#1C9883;--acb:#6DD5C0;--cr:#CA4630;--acink:#063A30;--avb:#F4F2ED;}}"
      + ":root[data-theme='light'] #set-modal{background:#FCFBF8;color:#1E1B17;--s2:#F4F2ED;--bd:#E5E1D9;--sf:#5B544B;--ft:#8B8377;--ac:#1C9883;--acb:#6DD5C0;--cr:#CA4630;--acink:#063A30;--avb:#F4F2ED;}"
      + ":root[data-theme='dark'] #set-modal{background:#0F1728;color:#EAF2FB;--s2:#16213A;--bd:rgba(127,140,170,.28);--sf:#93a4bf;--ft:#66768f;--ac:#2FD3E1;--cr:#FF5C72;--acink:#04222a;--avb:#0A1120;}"
      + ".set-head{display:flex;align-items:center;justify-content:space-between;padding:16px 18px;border-bottom:1px solid var(--bd);position:sticky;top:0;z-index:3;background:inherit;}"
      + ".set-head h2{font-size:17px;font-weight:700;margin:0;}"
      + ".set-x{background:none;border:0;color:var(--ft);font-size:18px;cursor:pointer;line-height:1;padding:2px 6px;}"
      + ".set-body{padding:2px 18px 16px;}"
      + ".set-sec{padding:14px 0;border-bottom:1px solid var(--bd);}"
      + ".set-sec:last-child{border-bottom:0;}"
      + ".set-lbl{font:600 10.5px/1 ui-monospace,Menlo,monospace;letter-spacing:.8px;text-transform:uppercase;color:var(--ac);margin-bottom:9px;}"
      + ".set-who{font-size:13px;color:var(--sf);}"
      + ".set-who b{color:inherit;font-family:ui-monospace,Menlo,monospace;font-weight:600;}"
      + ".set-row{display:flex;gap:8px;margin-top:10px;}"
      + "#set-email{flex:1;min-width:0;background:var(--s2);border:1px solid var(--bd);border-radius:10px;padding:10px 12px;color:inherit;font:500 14px ui-monospace,Menlo,monospace;box-sizing:border-box;}"
      + "#set-email:focus{outline:none;border-color:var(--ac);}"
      + ".set-btn{border:1px solid var(--bd);background:var(--s2);color:inherit;border-radius:10px;padding:10px 14px;font:600 13px -apple-system,sans-serif;cursor:pointer;}"
      + ".set-btn:disabled{opacity:.55;cursor:default;}"
      + ".set-btn.primary{background:var(--acb,var(--ac));border-color:var(--acb,var(--ac));color:var(--acink);}"
      + ".set-btn.ghost{background:none;}"
      + ".set-btn.danger{color:var(--cr);border-color:var(--cr);background:none;}"
      + ".set-btn.danger.solid{background:var(--cr);border-color:var(--cr);color:#fff;}"
      + ".set-hint{font-size:12px;color:var(--ft);margin-top:8px;line-height:1.5;}"
      + ".set-hint b{color:inherit;}"
      + ".set-err{font-size:12.5px;color:#FF7A8C;margin-top:8px;}"
      + ".set-ok{display:none;font-size:12.5px;color:#2FE79B;margin-top:8px;}"
      + ".set-seg{display:flex;gap:4px;background:var(--s2);border:1px solid var(--bd);border-radius:12px;padding:4px;}"
      + ".set-seg button{flex:1;border:0;background:none;color:var(--sf);font:600 13px -apple-system,sans-serif;padding:9px 0;border-radius:9px;cursor:pointer;}"
      + ".set-seg button.on{background:var(--acb,var(--ac));color:var(--acink);}"
      + ".set-stack{display:flex;flex-direction:column;gap:10px;}"
      + "#set-modal{--am:#FFB547;--sent:#2FE79B;}:root[data-theme='light'] #set-modal{--am:#B9821A;--sent:#3F9147;}@media (prefers-color-scheme:light){:root:not([data-theme]) #set-modal{--am:#B9821A;--sent:#3F9147;}}"
      + "#set-modal{--ac:#7FDCCB;--acb:#44AB9F;--acink:#06201C;}:root[data-theme='dark'] #set-modal{--ac:#7FDCCB;--acb:#44AB9F;--acink:#06201C;}"   // settled sea-glass in dark, like Tradeology (Anna Nov 21)
      + ":root[data-theme='dark'] #set-modal #set-email-save{background:rgba(47,211,225,.2);border-color:rgba(47,211,225,.45);color:#2FD3E1;font-weight:800;text-transform:uppercase;letter-spacing:.4px;}@media (prefers-color-scheme:dark){:root:not([data-theme]) #set-modal #set-email-save{background:rgba(47,211,225,.2);border-color:rgba(47,211,225,.45);color:#2FD3E1;font-weight:800;text-transform:uppercase;letter-spacing:.4px;}}"   // Save = the WORK pill look (Anna Nov 21)
      + ":root[data-theme='light'] #set-modal #set-email-save{background:linear-gradient(180deg,#D6C6C8,#CCBED5);border-color:#CFC0D1;color:#3A2C48;}@media (prefers-color-scheme:light){:root:not([data-theme]) #set-modal #set-email-save{background:linear-gradient(180deg,#D6C6C8,#CCBED5);border-color:#CFC0D1;color:#3A2C48;}}"   // light Save = soft lilac (Anna Nov 21)
      + "#set-req-type button.on{background:none;color:var(--am);box-shadow:inset 0 0 0 1px var(--am);}"   // P&L: soft cyan outline (Anna Nov 20)
      + "#set-req-text{display:block;width:100%;box-sizing:border-box;margin:10px 0;min-height:84px;resize:vertical;background:var(--s2);border:1px solid var(--bd);border-radius:10px;padding:10px 12px;color:inherit;font:400 14px/1.45 -apple-system,BlinkMacSystemFont,sans-serif;}"
      + "#set-req-text:focus{outline:none;border-color:var(--ac);}"
      + "#set-req-send.sent{color:var(--sent);border-color:var(--sent);}"
      + "#set-modal button:focus,#set-modal button:focus-visible{outline:none;}"
      + ".set-danger{display:none;padding:12px;border:1px solid var(--cr);border-radius:12px;}"
      + ".set-danger p{font-size:12.5px;color:var(--sf);margin:0 0 10px;line-height:1.5;}"
      + ".set-cf{display:flex;gap:8px;}"
      + ".set-cf .set-btn{flex:1;}"
      + "#sync-demo-wrap{margin-top:14px;}"
      + "#sync-demo{display:block;width:100%;box-sizing:border-box;padding:12px;border:1px solid rgba(127,140,170,.4);border-radius:12px;background:transparent;color:#2FD3E1;font:600 15px -apple-system,sans-serif;cursor:pointer;}"
      + "#sync-demo:hover{border-color:#2FD3E1;}"
      /* light mode: Sand & Honey + Sea glass (Nov 20 2026) */
      + ":root[data-theme='light'] #set-modal .set-btn.danger.solid{color:#fff;}:root[data-theme='light'] #sync-overlay{background:#F1EFEA;color:#1E1B17;}:root[data-theme='light'] #sync-badge{background:rgba(252,251,248,.94);color:#1E1B17;box-shadow:0 4px 14px rgba(60,45,25,.10);}:root[data-theme='light'] #sync-badge button{color:#1C9883;}:root[data-theme='light'] #sync-demo{color:#1C9883;border-color:#E5E1D9;}:root[data-theme='light'] #sync-demo:hover{border-color:#1C9883;}:root[data-theme='light'] #sync-card input{background:#FCFBF8;border-color:#E5E1D9;color:#1E1B17;}:root[data-theme='light'] #sync-card input:focus{border-color:#1C9883;}:root[data-theme='light'] #sync-primary{background:#6DD5C0;color:#063A30;}:root[data-theme='light'] #sync-toggle a{color:#1C9883;}:root[data-theme='light'] #sync-forgot a:hover{color:#1C9883;}:root[data-theme='light'] #sync-eye:hover{color:#1C9883;}@media (prefers-color-scheme:light){:root:not([data-theme]) #set-modal .set-btn.danger.solid{color:#fff;}:root:not([data-theme]) #sync-overlay{background:#F1EFEA;color:#1E1B17;}:root:not([data-theme]) #sync-badge{background:rgba(252,251,248,.94);color:#1E1B17;box-shadow:0 4px 14px rgba(60,45,25,.10);}:root:not([data-theme]) #sync-badge button{color:#1C9883;}:root:not([data-theme]) #sync-demo{color:#1C9883;border-color:#E5E1D9;}:root:not([data-theme]) #sync-demo:hover{border-color:#1C9883;}:root:not([data-theme]) #sync-card input{background:#FCFBF8;border-color:#E5E1D9;color:#1E1B17;}:root:not([data-theme]) #sync-card input:focus{border-color:#1C9883;}:root:not([data-theme]) #sync-primary{background:#6DD5C0;color:#063A30;}:root:not([data-theme]) #sync-toggle a{color:#1C9883;}:root:not([data-theme]) #sync-forgot a:hover{color:#1C9883;}:root:not([data-theme]) #sync-eye:hover{color:#1C9883;}}";
  }

  function buildOverlay() {
    var d = document.createElement("div");
    d.id = "sync-overlay";
    d.innerHTML =
      '<div id="sync-card">' +
        '<div id="sync-body"></div>' +
      '</div>';
    return d;
  }

  function showLoading() {
    document.getElementById("sync-body").innerHTML = '<div id="sync-spin"></div>';
    overlay.style.display = "flex";
  }

  var EYE = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
  var EYE_OFF = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';

  var authMode = "login";
  function showLogin() {
    overlay.style.display = "flex";
    render();
    function render() {
      var isSignup = authMode === "signup";
      document.getElementById("sync-body").innerHTML =
        '<h1>' + esc(cfg.name) + '</h1>' +
        '<p class="sub">' + (isSignup ? "Create your account" : "Log in to sync across your devices") + '</p>' +
        '<input id="sync-email" type="email" autocomplete="email" placeholder="Email" />' +
        '<div class="sync-pw-wrap">' +
          '<input id="sync-pw" type="password" autocomplete="' + (isSignup ? "new-password" : "current-password") + '" placeholder="Password" />' +
          '<button type="button" id="sync-eye" aria-label="Show password" tabindex="-1">' + EYE + '</button>' +
        '</div>' +
        '<button id="sync-primary">' + (isSignup ? "Sign up" : "Log in") + '</button>' +
        '<div id="sync-err"></div>' +
        '<div id="sync-toggle">' +
          (isSignup ? "Already have an account? " : "New here? ") +
          '<a id="sync-swap">' + (isSignup ? "Log in" : "Create an account") + '</a>' +
        '</div>' +
        (isSignup ? '' : '<div id="sync-forgot"><a id="sync-forgot-link">Forgot password?</a></div>') +
        // Website only: the store apps never show this (the approved iOS/Android builds keep the demo
        // behind the paywall — Android reviewers reach it via the long-press bypass in native.js).
        (window.DEMO_SEED && !inNativeApp() ? '<div id="sync-demo-wrap"><button type="button" id="sync-demo">Try the demo — no sign-up</button></div>' : '');
      document.getElementById("sync-primary").onclick = function () { doAuth(authMode); };
      var demoBtn = document.getElementById("sync-demo");
      if (demoBtn) demoBtn.onclick = function () { enterDemo(true); };
      document.getElementById("sync-swap").onclick = function () { authMode = isSignup ? "login" : "signup"; render(); };
      document.getElementById("sync-pw").onkeydown = function (e) { if (e.key === "Enter") doAuth(authMode); };
      var eye = document.getElementById("sync-eye");
      eye.onclick = function () {
        var pw = document.getElementById("sync-pw");
        if (pw.type === "password") { pw.type = "text"; eye.innerHTML = EYE_OFF; eye.setAttribute("aria-label", "Hide password"); }
        else { pw.type = "password"; eye.innerHTML = EYE; eye.setAttribute("aria-label", "Show password"); }
      };
      var forgot = document.getElementById("sync-forgot-link");
      if (forgot) forgot.onclick = function () { renderResetRequest((document.getElementById("sync-email").value || "").trim()); };
    }
  }

  // Shown after signup (justSignedUp=true) OR when login fails because the email isn't confirmed.
  function renderConfirmPanel(email, justSignedUp) {
    overlay.style.display = "flex";
    var lead = justSignedUp
      ? "Check your email to confirm your account. We sent a link to"
      : "Your email isn’t confirmed yet. We sent a link to";
    var tail = justSignedUp
      ? "Tap the link (check spam too) — you’ll be signed in automatically."
      : "Tap the link (check spam too), then come back and log in.";
    document.getElementById("sync-body").innerHTML =
      '<div class="sync-big-emoji">✉️</div>' +
      '<h1>Confirm your email</h1>' +
      '<p class="sub">' + lead + '<br><b>' + esc(email) + '</b><br>' + tail + '</p>' +
      '<button id="sync-primary">Resend the email</button>' +
      '<div id="sync-err"></div>' +
      // After signup we intentionally offer NO "log in" path — the user must confirm first.
      (justSignedUp ? '' : '<div id="sync-toggle"><a id="sync-back">Back to log in</a></div>');
    document.getElementById("sync-primary").onclick = function () { resendConfirm(email); };
    var back = document.getElementById("sync-back");
    if (back) back.onclick = function () { authMode = "login"; showLogin(); };
  }

  function resendConfirm(email) {
    setError(""); setBusy(true);
    sb.auth.resend({ type: "signup", email: email }).then(function (res) {
      setBusy(false);
      if (res.error) setError(res.error.message);
      else setInfo("Sent! Check your inbox and spam for the link.");
    }).catch(function () { setBusy(false); setError("Couldn't resend — try again in a moment."); });
  }

  // Step 1 of reset: ask for the email, send a reset link.
  function renderResetRequest(email) {
    overlay.style.display = "flex";
    document.getElementById("sync-body").innerHTML =
      '<h1>Reset your password</h1>' +
      '<p class="sub">Enter your email and we’ll send you a link to set a new password.</p>' +
      '<input id="sync-email" type="email" autocomplete="email" placeholder="Email" value="' + esc(email || "") + '" />' +
      '<button id="sync-primary">Send reset link</button>' +
      '<div id="sync-err"></div>' +
      '<div id="sync-toggle"><a id="sync-back">Back to log in</a></div>';
    document.getElementById("sync-primary").onclick = function () {
      resetRequest((document.getElementById("sync-email").value || "").trim());
    };
    document.getElementById("sync-back").onclick = function () { authMode = "login"; showLogin(); };
  }

  function resetRequest(email) {
    if (!email) { setError("Enter your email."); return; }
    setError(""); setBusy(true);
    sb.auth.resetPasswordForEmail(email, { redirectTo: window.location.origin + window.location.pathname })
      .then(function (res) {
        setBusy(false);
        if (res.error) setError(res.error.message);
        else setInfo("Sent! Check your email for the reset link.");
      }).catch(function () { setBusy(false); setError("Couldn't send — try again in a moment."); });
  }

  // Step 2 of reset: shown after the user taps the emailed link (PASSWORD_RECOVERY).
  function renderSetNewPassword() {
    overlay.style.display = "flex";
    document.getElementById("sync-body").innerHTML =
      '<h1>Set a new password</h1>' +
      '<p class="sub">Choose a new password for your account.</p>' +
      '<div class="sync-pw-wrap">' +
        '<input id="sync-newpw" type="password" autocomplete="new-password" placeholder="New password" />' +
        '<button type="button" id="sync-eye" aria-label="Show password" tabindex="-1">' + EYE + '</button>' +
      '</div>' +
      '<button id="sync-primary">Update password</button>' +
      '<div id="sync-err"></div>';
    var eye = document.getElementById("sync-eye");
    eye.onclick = function () {
      var pw = document.getElementById("sync-newpw");
      if (pw.type === "password") { pw.type = "text"; eye.innerHTML = EYE_OFF; }
      else { pw.type = "password"; eye.innerHTML = EYE; }
    };
    document.getElementById("sync-primary").onclick = function () {
      var pw = document.getElementById("sync-newpw").value || "";
      if (pw.length < 6) { setError("Password must be at least 6 characters."); return; }
      setError(""); setBusy(true);
      sb.auth.updateUser({ password: pw }).then(function (res) {
        setBusy(false);
        if (res.error) { setError(res.error.message); return; }
        setInfo("Password updated! Signing you in…");
        recovering = false;
        try { history.replaceState(null, "", window.location.pathname); } catch (e) {}
        location.reload();
      }).catch(function () { setBusy(false); setError("Couldn't update — try again."); });
    };
  }

  function setError(m) { var e = document.getElementById("sync-err"); if (e) { e.textContent = m; e.style.color = ""; } }
  function setInfo(m) { var e = document.getElementById("sync-err"); if (e) { e.textContent = m; e.style.color = "#2FD3E1"; } }
  function setMessage(m) { document.getElementById("sync-body").innerHTML = '<p class="sub">' + esc(m) + '</p>'; }
  function setBusy(b) {
    var btn = document.getElementById("sync-primary");
    if (!btn) return;
    if (b) { btn.setAttribute("data-label", btn.textContent); btn.disabled = true; btn.textContent = "…"; }
    else { btn.disabled = false; var l = btn.getAttribute("data-label"); if (l) btn.textContent = l; }
  }
  function hideOverlay() { overlay.style.display = "none"; }

  /* ---------------- subscribers-only gate (web) ---------------- */
  // Signed in but not an active subscriber → show this instead of the app. No data is pulled or
  // rendered, so a non-subscriber never gets access to the full web app.
  function showLocked(user) {
    overlay.style.display = "flex";
    document.getElementById("sync-body").innerHTML =
      '<div class="sync-big-emoji">🔒</div>' +
      '<h1>' + esc(cfg.name) + ' Pro</h1>' +
      '<p class="sub">The web app is included with your subscription. Start it in the <b>' + esc(cfg.name) +
        '</b> app for iPhone — 1 week free, then $1.99/month — then sign in here with the same account.</p>' +
      '<div id="sync-err"></div>' +
      (window.DEMO_SEED && !inNativeApp() ? '<div id="sync-demo-wrap"><button type="button" id="sync-demo">Try the demo — no sign-up</button></div>' : '') +
      '<div id="sync-toggle"><a id="sync-signout">Sign out (' + esc(user.email) + ')</a></div>';
    var demoBtn = document.getElementById("sync-demo");
    if (demoBtn) demoBtn.onclick = function () { enterDemo(true); };
    document.getElementById("sync-signout").onclick = function () {
      sb.auth.signOut().then(function () { location.reload(); }).catch(function () { location.reload(); });
    };
  }

  /* ---------------- guest demo mode (no account, sample data) ---------------- */
  function isDemo() { try { return localStorage.getItem("__demo_" + cfg.app) === "1"; } catch (e) { return false; } }
  function enterDemo(seed) {
    try {
      if (seed && window.DEMO_SEED) {
        if (!isDemo() && getOwner()) {                       // unsent real entries wait safely until the demo is closed
          var keep = {}; KEYS.concat(MARKERS).forEach(function (k) { var v = origGet(k); if (v !== null) keep[k] = v; });
          origSet(KEEP_KEY, JSON.stringify(keep)); clearLocal();
        }
        var S = window.DEMO_SEED;
        for (var k in S) if (Object.prototype.hasOwnProperty.call(S, k)) origSet(k, JSON.stringify(S[k]));
      }
      origSet("__demo_" + cfg.app, "1");
    } catch (e) {}
    hideOverlay();
    if (typeof window.__resyncApply === "function") { try { window.__resyncApply(); } catch (e) {} }
    // Select the most recent sample year so the whole year shows (P&L has a year picker).
    try {
      var sel = document.getElementById("yearFilter");
      if (sel && sel.options.length) {
        for (var i = 0; i < sel.options.length; i++) { if (/^\d{4}$/.test(sel.options[i].value)) { sel.value = sel.options[i].value; break; } }
        sel.dispatchEvent(new Event("change"));
      }
    } catch (e) {}
    showDemoBadge();
  }
  function exitDemo() {
    try {
      localStorage.removeItem("__demo_" + cfg.app);
      (cfg.keys || []).forEach(function (k) { origRemove(k); });   // clear the sample data so login is clean
      var keep = JSON.parse(origGet(KEEP_KEY) || "null"); if (keep) { Object.keys(keep).forEach(function (k) { origSet(k, keep[k]); }); origRemove(KEEP_KEY); }
    } catch (e) {}
    location.reload();
  }
  // Exposed so the native paywall can offer a "preview with sample data" path into the guest demo.
  window.__enterDemo = function () { enterDemo(true); };
  window.__exitDemo = exitDemo;
  function showDemoBadge() {
    if (document.getElementById("sync-badge")) return;
    var b = document.createElement("div");
    b.id = "sync-badge";
    b.innerHTML = '<span id="sync-dot" style="background:#FFB020"></span><span>Demo mode</span>' +
      '<button id="sync-exitdemo" title="Leave the demo and sign in">Exit demo</button>';
    document.body.appendChild(b);
    document.getElementById("sync-exitdemo").onclick = exitDemo;
  }

  function showBadge(email) {
    var acct = document.getElementById("acctBtn");
    if (acct) {
      acct.classList.add("in");
      acct.setAttribute("aria-label", "Account and settings \u2013 signed in as " + email);
      acct.title = email;
      if (!document.getElementById("sync-dot")) {
        var dot = document.createElement("span"); dot.id = "sync-dot"; dot.className = "acct-dot"; acct.appendChild(dot);
      }
      var m = currentUser && currentUser.user_metadata && currentUser.user_metadata.pnl_avatar;
      if (m) { try { localStorage.setItem(AV_CACHE, m); } catch (e) {} }
      paintAcct();
      updatePendingBadge();
      return;
    }
    if (document.getElementById("sync-badge")) return;
    var b = document.createElement("div");
    b.id = "sync-badge";
    b.innerHTML = '<span id="sync-dot"></span><span id="sync-email">' + esc(email) + '</span>' +
      '<button id="sync-settings" title="Settings" aria-label="Settings">⚙</button>';
    document.body.appendChild(b);
    document.getElementById("sync-settings").onclick = openSettings;
    // On phones, start collapsed to just the status dot so the email/settings pill stops
    // floating over the screen; tapping the dot reveals the email + ⚙ settings button.
    if (window.matchMedia && window.matchMedia("(max-width:560px)").matches) {
      b.classList.add("sync-collapsed");
      b.addEventListener("click", function (e) {
        if (e.target.tagName === "BUTTON") return;   // let the settings button do its thing
        b.classList.toggle("sync-collapsed");
      });
    }
    updatePendingBadge();
  }
  // Visible "• Pending" chip whenever this device holds edits not yet confirmed in the cloud.
  // Driven by the DURABLE counter (hasUnpushed), so it correctly stays lit across an iOS reload —
  // and doubles as a live diagnostic: if it never clears, the phone's push isn't getting through.
  function updatePendingBadge() {
    var dot = document.getElementById("sync-dot");
    var acct = document.getElementById("acctBtn");
    if (dot && acct && acct.contains(dot)) {
      var p = !!(currentUser && hasUnpushed());
      dot.style.background = "#FFB020";                           // no dot when synced; amber only while edits wait to upload
      dot.style.display = p ? "" : "none";
      acct.title = (currentUser && currentUser.email || "") + (p ? " \u2022 Pending sync" : "");
      return;
    }
    var badge = document.getElementById("sync-badge");
    if (!badge) return;
    var pending = document.getElementById("sync-pending");
    if (currentUser && hasUnpushed()) {
      if (dot) dot.style.background = "#FFB020";                 // amber dot = unsaved
      if (!pending) {
        pending = document.createElement("span");
        pending.id = "sync-pending";
        pending.style.cssText = "color:#FFB020;font-weight:700;margin:0 4px;";
        pending.textContent = "• Pending";
        badge.insertBefore(pending, badge.querySelector("button"));
      }
    } else {
      if (dot) dot.style.background = "#2FE79B";                 // green dot = synced
      if (pending) pending.remove();
    }
  }

  function loadScript(src, ok, err) {
    var s = document.createElement("script");
    s.src = src; s.onload = ok; s.onerror = err;
    document.head.appendChild(s);
  }
  function esc(s) { return String(s).replace(/[&<>"'/]/g, function (c) { return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;", "/": "&#47;" })[c]; }); }
})();
