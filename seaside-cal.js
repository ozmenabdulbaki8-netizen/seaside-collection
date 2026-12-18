/* Seaside Collection - shared calendar logic (dates, Firestore REST codec, pricing rules).
   No external libraries. Used by index.html (public, read-only) and admin.html (signed-in admin). */
(function (w) {
  "use strict";
  var FB = w.SEASIDE_FB || {};
  var DB = "https://firestore.googleapis.com/v1/projects/" + FB.projectId + "/databases/(default)/documents";
  var VILLA_ID = "seaside-villas";

  /* ---------- dates (all UTC, strings YYYY-MM-DD) ---------- */
  function pad(n) { return (n < 10 ? "0" : "") + n; }
  function ymdOf(y, m, d) { return y + "-" + pad(m) + "-" + pad(d); }
  function ymOf(y, m) { return y + "-" + pad(m); }
  function parse(s) { var a = String(s).split("-"); return { y: +a[0], m: +a[1], d: +a[2] }; }
  function ms(s) { var p = parse(s); return Date.UTC(p.y, p.m - 1, p.d); }
  function fromMs(t) { var dt = new Date(t); return ymdOf(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate()); }
  function addDays(s, n) { return fromMs(ms(s) + n * 864e5); }
  function diffDays(a, b) { return Math.round((ms(b) - ms(a)) / 864e5); }
  function dim(y, m) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); }
  function dow(s) { return new Date(ms(s)).getUTCDay(); } /* 0 = Sunday */
  function isDate(s) { return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && fromMs(ms(s)) === s; }
  function addMonths(y, m, n) { var t = y * 12 + (m - 1) + n; return { y: Math.floor(t / 12), m: (t % 12) + 1 }; }
  function localToday() { var d = new Date(); return ymdOf(d.getFullYear(), d.getMonth() + 1, d.getDate()); }

  /* ---------- Firestore REST value codec ---------- */
  function enc(v) {
    if (v === null || v === undefined) return { nullValue: null };
    if (typeof v === "boolean") return { booleanValue: v };
    if (typeof v === "number") return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
    if (typeof v === "string") return { stringValue: v };
    if (Array.isArray(v)) return { arrayValue: v.length ? { values: v.map(enc) } : {} };
    var f = {};
    Object.keys(v).forEach(function (k) { if (v[k] !== undefined) f[k] = enc(v[k]); });
    return { mapValue: { fields: f } };
  }
  function dec(x) {
    if (!x || "nullValue" in x) return null;
    if ("booleanValue" in x) return x.booleanValue;
    if ("integerValue" in x) return Number(x.integerValue);
    if ("doubleValue" in x) return x.doubleValue;
    if ("stringValue" in x) return x.stringValue;
    if ("arrayValue" in x) return (x.arrayValue.values || []).map(dec);
    if ("mapValue" in x) { var o = {}, f = x.mapValue.fields || {}; Object.keys(f).forEach(function (k) { o[k] = dec(f[k]); }); return o; }
    return null;
  }
  function decDoc(d) { var o = {}, f = (d && d.fields) || {}; Object.keys(f).forEach(function (k) { o[k] = dec(f[k]); }); return o; }
  function encDoc(o) { var f = {}; Object.keys(o).forEach(function (k) { if (o[k] !== undefined) f[k] = enc(o[k]); }); return { fields: f }; }

  /* ---------- REST helpers ---------- */
  function api(method, path, token, body, timeoutMs) {
    var ctl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = ctl ? setTimeout(function () { ctl.abort(); }, timeoutMs || 12000) : null;
    var headers = {};
    if (token) headers.Authorization = "Bearer " + token;
    if (body) headers["Content-Type"] = "application/json";
    return fetch(DB + "/" + path, { method: method, headers: headers, body: body ? JSON.stringify(body) : undefined, cache: "no-store", signal: ctl ? ctl.signal : undefined })
      .then(function (r) {
        if (timer) clearTimeout(timer);
        if (r.status === 404) return null;
        if (!r.ok) { var e = new Error("HTTP " + r.status); e.status = r.status; throw e; }
        return r.json();
      }, function (err) { if (timer) clearTimeout(timer); throw err; });
  }
  function getDoc(path, token) { return api("GET", path, token).then(function (d) { return d ? decDoc(d) : null; }); }
  function setDoc(path, obj, token) { return api("PATCH", path, token, encDoc(obj)); }
  function listDocs(path, token) {
    var out = [];
    function page(tok) {
      var q = path + "?pageSize=300" + (tok ? "&pageToken=" + encodeURIComponent(tok) : "");
      return api("GET", q, token).then(function (r) {
        if (!r) return out;
        (r.documents || []).forEach(function (d) { out.push({ id: d.name.split("/").pop(), data: decDoc(d) }); });
        return r.nextPageToken ? page(r.nextPageToken) : out;
      });
    }
    return page("");
  }

  /* ---------- pricing rules ---------- */
  /* Priority (fixed): special day > season/date range > weekend > base. A manual per-day price (stored in the month
     document) always beats these and is handled by the caller. Overlaps inside one level with different prices are
     reported as a conflict and no price is produced. */
  function hits(list, date) {
    return (list || []).filter(function (x) {
      return x && isDate(x.from) && isDate(x.to) && date >= x.from && date <= x.to && Number(x.price) > 0;
    });
  }
  function level(list, date, src) {
    var h = hits(list, date);
    if (!h.length) return null;
    var ps = [];
    h.forEach(function (x) { if (ps.indexOf(Number(x.price)) < 0) ps.push(Number(x.price)); });
    if (ps.length > 1) return { price: null, src: src, conflict: true };
    return { price: ps[0], src: src, conflict: false };
  }
  function priceFor(date, rules) {
    rules = rules || {};
    var r = level(rules.specialDays, date, "special");
    if (r) return r;
    r = level(rules.seasons, date, "season");
    if (r) return r;
    var wd = Array.isArray(rules.weekendDays) ? rules.weekendDays : [5, 6];
    if (Number(rules.weekendPrice) > 0 && wd.indexOf(dow(date)) >= 0) return { price: Number(rules.weekendPrice), src: "weekend", conflict: false };
    if (Number(rules.basePrice) > 0) return { price: Number(rules.basePrice), src: "base", conflict: false };
    return { price: null, src: null, conflict: false };
  }
  function validateRules(rules) {
    var errs = [];
    function check(list, name) {
      (list || []).forEach(function (x, i) {
        var tag = name + " #" + (i + 1) + (x && x.label ? " (" + x.label + ")" : "");
        if (!x || !isDate(x.from) || !isDate(x.to)) { errs.push(tag + ": başlangıç ve bitiş tarihi geçerli olmalı."); return; }
        if (x.from > x.to) errs.push(tag + ": başlangıç bitişten sonra olamaz.");
        if (!(Number(x.price) > 0)) errs.push(tag + ": fiyat sıfırdan büyük olmalı.");
      });
      var l = list || [];
      for (var i = 0; i < l.length; i++) {
        for (var j = i + 1; j < l.length; j++) {
          var a = l[i], b = l[j];
          if (!a || !b || !isDate(a.from) || !isDate(a.to) || !isDate(b.from) || !isDate(b.to)) continue;
          if (a.from <= b.to && b.from <= a.to && Number(a.price) !== Number(b.price)) {
            errs.push("Çakışma: " + name + " #" + (i + 1) + " (" + a.from + " – " + a.to + ") ile #" + (j + 1) + " (" + b.from + " – " + b.to + ") farklı fiyatlı ve üst üste biniyor.");
          }
        }
      }
    }
    check(rules.seasons, "Sezon");
    check(rules.specialDays, "Özel gün");
    ["basePrice", "weekendPrice"].forEach(function (k) {
      if (rules[k] !== null && rules[k] !== undefined && rules[k] !== "" && !(Number(rules[k]) > 0)) errs.push(k + ": fiyat sıfırdan büyük olmalı.");
    });
    return errs;
  }

  /* ---------- month documents ---------- */
  function getMonth(villa, ym, token) {
    return getDoc("villas/" + villa + "/months/" + ym, token).then(function (d) { return d && d.days ? d : { days: {} }; });
  }
  function getSettings(villa, token) { return getDoc("villas/" + villa + "/months/_settings", token).then(function (d) { return d || {}; }); }
  function cleanDays(days) {
    var o = {};
    Object.keys(days || {}).forEach(function (k) {
      var d = days[k];
      if (!d) return;
      var p = Number(d.p) > 0 ? Number(d.p) : null;
      if (p !== null || d.b || d.m) o[k] = { p: p, b: !!d.b, m: !!d.m };
    });
    return o;
  }
  function putMonth(villa, ym, days, token) {
    return setDoc("villas/" + villa + "/months/" + ym, { days: cleanDays(days), updated: new Date().toISOString() }, token);
  }

  w.SC = {
    VILLA_ID: VILLA_ID, pad: pad, ymdOf: ymdOf, ymOf: ymOf, parse: parse, addDays: addDays, diffDays: diffDays, dim: dim, dow: dow,
    isDate: isDate, addMonths: addMonths, localToday: localToday,
    enc: enc, dec: dec, getDoc: getDoc, setDoc: setDoc, listDocs: listDocs,
    priceFor: priceFor, validateRules: validateRules,
    getMonth: getMonth, getSettings: getSettings, putMonth: putMonth, cleanDays: cleanDays
  };
})(window);
