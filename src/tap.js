/*
 * tap.js — MAIN-world content script, document_start (declared in manifest).
 *
 * Read-only tap on responses the Discord client already requested. It wraps
 * fetch and XMLHttpRequest only to read JSON bodies of:
 *   - /channels/{id}/messages[...]                    -> message objects
 *   - /channels|guilds/{id}/messages/search           -> search hits
 *   - /channels/{id}/messages/{id}/reactions/{emoji}  -> who reacted (only when
 *     the user opens the reaction list, so the client fetches it)
 * For message pages it also notes whether the load worked (status code only).
 * It makes no requests of its own and never reads request headers or tokens.
 * Results go to the isolated-world content script via window.postMessage.
 */
(function () {
  var TAG = 'scrollback:tap';
  var RE_API = /^\/api\/(?:v\d+\/)?/;
  var RE_MESSAGES = /\/(?:channels|guilds)\/\d+\/messages(?:\/search)?\/?$/;
  var RE_REACTIONS = /\/channels\/(\d+)\/messages\/(\d+)\/reactions\/([^/]+)\/?$/;

  function path(u) {
    try {
      var p = new URL(u, location.href);
      return /(^|\.)discord\.com$/.test(p.hostname) && RE_API.test(p.pathname) ? p.pathname : null;
    } catch (e) { return null; }
  }
  function wanted(u) { var p = path(u); return !!p && (RE_MESSAGES.test(p) || RE_REACTIONS.test(p)); }
  // the channel id when this is a message-list page, else null
  function listCid(u) { var m = /\/channels\/(\d+)\/messages\/?$/.exec(path(u) || ''); return m ? m[1] : null; }

  function post(payload) {
    payload.source = TAG;
    try { window.postMessage(payload, location.origin); } catch (e) {}
  }

  // custom emoji URLs are "name:id"; unicode ones are percent-encoded. Key by
  // the name so it lines up with the reaction's emoji.name on the message.
  function emojiKey(raw) {
    var d = raw; try { d = decodeURIComponent(raw); } catch (e) {}
    var c = d.indexOf(':'); return c > 0 ? d.slice(0, c) : d;
  }

  // Tell the content script how each page load went, so a history job can tell
  // "still loading" from "failed" from "asked to slow down". Uses the status
  // code and the retry_after field of the error body; no headers.
  function began(u) { var c = listCid(u); if (c) post({ kind: 'load', cid: c, phase: 'start' }); }
  function ended(u, status, body) {
    var c = listCid(u); if (!c) return;
    var ok = status >= 200 && status < 300, wait = !ok && body ? Number(body.retry_after) : 0;
    post({ kind: 'load', cid: c, phase: ok ? 'ok' : 'fail', status: status || 0, retryAfter: wait > 0 ? wait : 0 });
  }

  function handle(u, body) {
    var p = path(u); if (!p || body == null) return;
    var r = RE_REACTIONS.exec(p);
    if (r) {
      if (Array.isArray(body)) post({ kind: 'reactions', cid: r[1], mid: r[2], emoji: emojiKey(r[3]), users: body.map(function (x) { return { id: x.id, name: x.global_name || x.username || x.id }; }) });
      return;
    }
    var cm = /\/channels\/(\d+)\/messages/.exec(p);
    var cid = cm ? cm[1] : null, list = [];
    if (Array.isArray(body)) list = body;
    else if (Array.isArray(body.messages)) body.messages.forEach(function (g) { if (Array.isArray(g)) list.push.apply(list, g); else if (g) list.push(g); });
    else if (body.id) list = [body];
    list = list.filter(function (m) { return m && typeof m.id === 'string'; });
    // messages and the range they cover travel together, so a range is never
    // remembered as saved when its messages were not
    var span = spanOf(u, body);
    if (list.length || span) post({ kind: 'page', urlChannelId: cid, messages: list, span: span });
  }

  // Every message-list page is gap-free on its own, so report the id range it
  // covers. "before=B" covers [oldest, B]; the newest page covers
  // [oldest, newest] and marks this page load's latest message. A page shorter
  // than its limit, loaded going older, reaches the channel start (lo '0');
  // one loaded going newer reaches the present.
  var ID = /^\d{1,21}$/;
  function spanOf(u, body) {
    if (!listCid(u) || !Array.isArray(body)) return null;
    var q; try { q = new URL(u, location.href).searchParams; } catch (e) { return null; }
    var limit = parseInt(q.get('limit') || '50', 10) || 50;
    var lo = null, hi = null;
    body.forEach(function (m) {
      if (!m || !ID.test(m.id)) return;
      var v = BigInt(m.id);
      if (lo === null || v < lo) lo = v;
      if (hi === null || v > hi) hi = v;
    });
    var short = body.length < limit, before = q.get('before'), after = q.get('after');
    if (q.has('around')) return lo === null ? null : { lo: String(lo), hi: String(hi) };
    if (after !== null) {
      if (!ID.test(after)) return null;
      return { lo: after, hi: hi === null ? after : String(hi), latest: short };
    }
    if (before !== null) return ID.test(before) ? { lo: short ? '0' : String(lo), hi: before } : null;
    // newest page: nothing newer existed when it loaded
    return { lo: short ? '0' : String(lo), hi: hi === null ? '0' : String(hi), latest: true };
  }

  var origFetch = window.fetch;
  window.fetch = function (input, init) {
    var p = origFetch.apply(this, arguments);
    try {
      var u = typeof input === 'string' ? input : input instanceof URL ? input.href : input && input.url;
      if (wanted(u)) {
        var method = (init && init.method) || (input && typeof input === 'object' && input.method) || 'GET';
        var get = String(method).toUpperCase() === 'GET';
        if (get) began(u);
        p.then(function (res) {
          return res.clone().json().catch(function () { return null; }).then(function (j) {
            try { if (res.ok) handle(u, j); } finally { if (get) ended(u, res.status, j); }
          });
        }, function () { if (get) ended(u, 0, null); }).catch(function () {});
      }
    } catch (e) {}
    return p;
  };

  var XP = XMLHttpRequest.prototype;
  var urls = new WeakMap();
  var origOpen = XP.open, origSend = XP.send;
  XP.open = function (method, url) {
    try { urls.set(this, { u: String(url), get: String(method).toUpperCase() === 'GET' }); } catch (e) {}
    return origOpen.apply(this, arguments);
  };
  XP.send = function () {
    var xhr = this, rec = urls.get(xhr);
    try {
      if (rec && wanted(rec.u)) {
        if (rec.get) began(rec.u);
        // loadend also fires after network errors, timeouts and aborts
        xhr.addEventListener('loadend', function () {
          var body = null;
          try {
            if (xhr.responseType === 'json') body = xhr.response;
            else if (xhr.responseType === '' || xhr.responseType === 'text') body = JSON.parse(xhr.responseText);
          } catch (e) {}
          try { if (xhr.status >= 200 && xhr.status < 300) handle(rec.u, body); } finally { if (rec.get) ended(rec.u, xhr.status, body); }
        }, { once: true });
      }
    } catch (e) {}
    return origSend.apply(this, arguments);
  };
})();
