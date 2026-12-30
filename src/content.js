/*
 * content.js — isolated-world content script on discord.com.
 *  - relays what tap.js (MAIN world) captured to the service worker
 *  - reports the current channel, its title and its server
 *  - runs "last N days" jobs for this channel or every channel in the server,
 *    with an on-page progress HUD. Jobs drive the real client by scrolling
 *    and clicking the sidebar; they never call the API.
 * Loaded after format.js, so SBFormat is available.
 */
(function () {
  var TAG = 'scrollback:tap';
  var alive = true;

  function bg(msg) {
    return new Promise(function (res) {
      if (!alive) return res(null);
      try {
        chrome.runtime.sendMessage(msg, function (r) { void chrome.runtime.lastError; res(r || null); });
      } catch (e) { alive = false; res(null); }
    });
  }
  function fire(msg) { if (!alive) return; try { chrome.runtime.sendMessage(msg); } catch (e) { alive = false; } }

  // ---- relay from the MAIN-world tap ----
  var seen = {}; // cid -> { min, ids: Set } for accurate unique job progress
  function note(cid, id) {
    if (!SBFormat.isId(cid) || !SBFormat.isId(id)) return;
    var s = seen[cid] || (seen[cid] = { min: null, ids: new Set() });
    s.ids.add(id);
    if (!s.min || SBFormat.cmpId(id, s.min) < 0) s.min = id;
  }
  var started = {}; // cid -> true once the channel start was reached this page load
  var latest = {};  // cid -> newest message id from this page load's newest-page fetch
  window.addEventListener('message', function (ev) {
    if (ev.source !== window || ev.origin !== location.origin) return;
    var d = ev.data;
    if (!d || d.source !== TAG) return;
    if (d.kind === 'messages' && Array.isArray(d.messages)) {
      d.messages.forEach(function (m) { note(m && m.channel_id || d.urlChannelId, m && m.id); });
      fire({ type: 'capture', urlChannelId: d.urlChannelId, messages: d.messages });
    } else if (d.kind === 'reactions') {
      fire({ type: 'reactions', cid: d.cid, mid: d.mid, emoji: d.emoji, users: d.users });
    } else if (d.kind === 'span' && d.span) {
      if (d.span.latest) latest[d.cid] = d.span.hi;
      if (d.span.lo === '0') started[d.cid] = true;
      fire({ type: 'span', cid: d.cid, span: d.span });
    }
  });

  // ---- where are we ----
  function here() { return SBFormat.parseLocation(location.pathname); }
  function titles() {
    var parts = (document.title || '').replace(/^\(\d+\)\s*/, '').split(' | ').map(function (s) { return s.trim(); })
      .filter(function (s) { return s && s !== 'Discord'; });
    var h1 = document.querySelector('section[class*="title"] h1, [class*="titleWrapper"] h1, header h1');
    var chan = (h1 && h1.textContent.trim()) || parts[0] || null;
    var guild = here().guildId && parts.length > 1 ? parts[parts.length - 1] : null;
    return { title: chan ? chan.replace(/^[#@]+/, '').trim() : null, guildName: guild };
  }
  function reportWhere() {
    var h = here(); if (!h.channelId) return;
    var t = titles();
    fire({ type: 'where', channelId: h.channelId, guildId: h.guildId, title: t.title, guildName: t.guildName });
  }
  var lastHref = '', whereTimer = null;
  function scheduleWhere(delay) {
    if (whereTimer) clearTimeout(whereTimer);
    whereTimer = setTimeout(reportWhere, delay);
  }
  setInterval(function () { if (location.href !== lastHref) { lastHref = location.href; scheduleWhere(900); } }, 1000);
  // Also observe <title> mutations so slow Discord channel switches still capture the real name
  function watchTitle() {
    var el = document.querySelector('title');
    if (!el) return;
    new MutationObserver(function () { scheduleWhere(350); }).observe(el, { childList: true, characterData: true, subtree: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watchTitle, { once: true });
  else watchTitle();

  // ---- helpers ----
  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  function scrollableAncestor(el, stop, anyHeight) {
    while (el && el !== stop) {
      var o = getComputedStyle(el).overflowY;
      if ((o === 'auto' || o === 'scroll') && (anyHeight || el.scrollHeight > el.clientHeight + 20)) return el;
      el = el.parentElement;
    }
    return null;
  }
  function findScroller() {
    var list = document.querySelector('[data-list-id="chat-messages"]');
    return list ? scrollableAncestor(list, document.body, true) : null;
  }
  function oldestSeen(cid) { return (seen[cid] && seen[cid].min) || null; }
  function countSeen(cid) { return (seen[cid] && seen[cid].ids.size) || 0; }
  async function channelMeta(cid) { var r = await bg({ type: 'channel', channelId: cid }); return (r && r.channel) || null; }

  // Detect live WebSocket messages rendered in the DOM that arrived after the
  // last REST fetch (Discord sets id="chat-messages-<cid>-<mid>" on each li).
  function newestDomId(cid) {
    var list = document.querySelector('[data-list-id="chat-messages"]');
    if (!list) return null;
    var items = list.querySelectorAll('[id^="chat-messages-' + cid + '-"]');
    var best = null;
    for (var i = Math.max(0, items.length - 8); i < items.length; i++) {
      var parts = items[i].id.split('-');
      var mid = parts[parts.length - 1];
      if (SBFormat.isId(mid) && (!best || SBFormat.cmpId(mid, best) > 0)) best = mid;
    }
    return best;
  }

  // Saved history counts only when one gap-free span runs from the newest
  // message this page load saw back past the cutoff, and no newer live DOM
  // message has arrived since.
  async function covered(cid, days) {
    if (latest[cid] == null) return false;
    var domMax = newestDomId(cid);
    if (domMax && latest[cid] !== '0' && SBFormat.cmpId(domMax, latest[cid]) > 0) return false;
    var meta = await channelMeta(cid);
    return SBFormat.spanCovers(meta && meta.spans, latest[cid], SBFormat.cutoffId(days));
  }

  // ---- progress HUD (closed shadow root, so page CSS cannot reach it) ----
  var panel = null, running = false, stopFlag = false, jobStartMs = 0, elapsedTimer = null;
  function fmtElapsed(ms) {
    var s = Math.max(0, Math.floor(ms / 1000));
    var m = Math.floor(s / 60), r = s % 60;
    return m ? m + 'm ' + (r < 10 ? '0' : '') + r + 's' : r + 's';
  }
  function show(text, busy) {
    if (!document.body) return;
    if (!panel) {
      var host = document.createElement('div');
      var root = host.attachShadow({ mode: 'closed' });
      root.innerHTML = '<style>' +
        '.p{position:fixed;z-index:2147483647;right:18px;bottom:18px;width:316px;max-width:calc(100vw - 36px);background:#1b1d23;color:#eceef2;' +
        'font:12.5px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:12px 14px;border:1px solid #313540;border-radius:8px;' +
        'box-shadow:0 12px 32px rgba(0,0,0,.45)}' +
        '.top{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px}' +
        '.h{font-weight:650;font-size:12.5px;color:#fff}' +
        '.el{font-size:11px;color:#9aa0ae;font-variant-numeric:tabular-nums}' +
        '.t{color:#cfd3de;word-break:break-word}' +
        '.ft{display:flex;justify-content:flex-end;margin-top:9px}' +
        'button{background:#c4302b;color:#fff;border:0;border-radius:6px;padding:5px 11px;font:600 11.5px system-ui;cursor:pointer}' +
        'button:hover{filter:brightness(1.08)}' +
        '</style><div class="p"><div class="top"><span class="h">Scrollback</span><span class="el"></span></div>' +
        '<div class="t"></div><div class="ft"><button>Stop</button></div></div>';
      root.querySelector('button').onclick = function () { stopFlag = true; show('Stopping after this step…', true); };
      panel = {
        host: host,
        el: root.querySelector('.el'),
        t: root.querySelector('.t'),
        ft: root.querySelector('.ft')
      };
      document.body.appendChild(host);
    }
    panel.t.textContent = text;
    panel.ft.style.display = busy ? 'flex' : 'none';
    if (busy) {
      if (!jobStartMs) jobStartMs = Date.now();
      panel.el.textContent = fmtElapsed(Date.now() - jobStartMs);
      if (!elapsedTimer) {
        elapsedTimer = setInterval(function () {
          if (panel && running && jobStartMs) panel.el.textContent = fmtElapsed(Date.now() - jobStartMs);
        }, 1000);
      }
    } else {
      if (elapsedTimer) { clearInterval(elapsedTimer); elapsedTimer = null; }
      jobStartMs = 0;
      setTimeout(function () { if (panel && !running) { panel.host.remove(); panel = null; } }, 10000);
    }
  }

  function scrollEl(el, top) {
    el.scrollTop = top;
    el.dispatchEvent(new Event('scroll'));
  }

  // ---- scroll this channel back until the cutoff or the channel start ----
  async function scrollBack(days, cid, pace, onProgress) {
    var cutoff = days > 0 ? SBFormat.snowflakeForMs(SBFormat.cutoffMs(days)) : null;
    var idle = 0, lastMin = null, base = pace === 'gentle' ? 1800 : 900;
    for (var step = 0; step < 20000; step++) {
      if (stopFlag) return 'stopped';
      var scroller = findScroller(); if (!scroller) return 'no-scroller';
      if (await covered(cid, days)) return 'covered';
      if (started[cid]) return 'start';
      var oldest = oldestSeen(cid);
      if (latest[cid] == null && cutoff && oldest && SBFormat.cmpId(oldest, cutoff) <= 0) return 'cutoff';
      if (scroller.scrollTop <= 1) {
        scrollEl(scroller, Math.min(120, scroller.scrollHeight));
        await sleep(80);
        scrollEl(scroller, 0);
      } else {
        scrollEl(scroller, Math.max(0, scroller.scrollTop - Math.floor(scroller.clientHeight * 0.85)));
      }
      await sleep(base + Math.floor(Math.random() * base * 0.5));
      var nowMin = oldestSeen(cid);
      if (nowMin === lastMin) idle++; else { idle = 0; lastMin = nowMin; }
      if (onProgress) onProgress(countSeen(cid) + ' loaded, back to ' + (nowMin ? SBFormat.day(SBFormat.msFromSnowflake(nowMin)) : '?'));
      var fits = scroller.scrollHeight <= scroller.clientHeight + 20;
      if (scroller.scrollTop <= 1 && idle >= (fits ? 2 : 5)) return 'top';
      if (idle >= 15) return 'stall';
    }
    return 'max-steps';
  }

  function download(text, filename, mime) {
    var url = URL.createObjectURL(new Blob([text], { type: mime }));
    var a = document.createElement('a'); a.href = url; a.download = filename; a.style.display = 'none';
    document.documentElement.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
  }
  function range(days) { return days > 0 ? 'last ' + days + 'd' : 'full history'; }

  // ---- already saved: download straight away, nothing to scroll ----
  async function instant(cid, days) {
    var settings = ((await bg({ type: 'getSettings' })) || {}).settings || {};
    var fmt = settings.format || 'txt';
    var title = titles().title || cid;
    var out = await bg({ type: 'render', channelId: cid, days: days, format: fmt, title: title });
    if (!out) return null;
    if (out.count) {
      download(out.text, SBFormat.filename(title, fmt, days), SBFormat.FORMATS[fmt].mime);
      await bg({ type: 'setResult', text: out.text, title: title + ' (' + range(days) + ')', format: fmt });
    }
    var media = null;
    if (settings.mediaWithJobs && out.count) media = await bg({ type: 'saveMedia', channelId: cid, days: days });
    return { count: out.count, media: media ? media.count : 0, format: fmt };
  }

  // ---- channel job ----
  async function runChannel(days) {
    var h = here(); if (!h.channelId) return show('Open a channel or DM first.', false);
    var cid = h.channelId, title = titles().title || cid;
    var settings = ((await bg({ type: 'getSettings' })) || {}).settings || {};
    running = true; stopFlag = false; jobStartMs = Date.now();
    try {
      show('Checking what is already saved…', true);
      var why = await scrollBack(days, cid, settings.pace, function (info) { show('Loading ' + range(days) + ' of ' + title + ': ' + info, true); });
      if (why === 'no-scroller') return show('Could not find the message list. Open a text channel.', false);
      var out = await bg({ type: 'render', channelId: cid, days: days, format: settings.format, title: title });
      if (!out) return show('The extension was updated. Reload this tab and try again.', false);
      if (!out.count) return show('No messages in the ' + range(days) + '.', false);
      var fmt = settings.format || 'txt';
      download(out.text, SBFormat.filename(title, fmt, days), SBFormat.FORMATS[fmt].mime);
      await bg({ type: 'setResult', text: out.text, title: title + ' (' + range(days) + ')', format: fmt });
      var media = '';
      if (settings.mediaWithJobs) { var r = await bg({ type: 'saveMedia', channelId: cid, days: days }); if (r && r.count) media = ', ' + r.count + ' media files'; }
      show((stopFlag ? 'Stopped. Saved what loaded: ' : 'Saved ') + out.count + ' messages from ' + title + media + '.', false);
    } finally { running = false; }
  }

  // ---- server channel enumeration ----
  function sidebarScroller(guild) {
    var any = document.querySelector('a[href^="/channels/' + guild + '/"]');
    return any ? scrollableAncestor(any, document.body) : null;
  }
  async function collectChannels(guild) {
    var found = new Map();
    function scan() {
      document.querySelectorAll('a[href^="/channels/' + guild + '/"]').forEach(function (a) {
        var m = (a.getAttribute('href') || '').match(/^\/channels\/\d+\/(\d+)$/);
        if (!m || found.has(m[1])) return;
        var label = (a.getAttribute('aria-label') || a.textContent || '').trim().replace(/\s+/g, ' ');
        found.set(m[1], { id: m[1], href: a.getAttribute('href'), name: label.replace(/\s*\(.*$/, '').slice(0, 80) || m[1] });
      });
    }
    scan();
    var sc = sidebarScroller(guild);
    if (sc) {
      scrollEl(sc, 0); await sleep(300); scan();
      var last = -1;
      for (var i = 0; i < 400 && !stopFlag; i++) {
        scrollEl(sc, Math.min(sc.scrollHeight, sc.scrollTop + Math.floor(sc.clientHeight * 0.8)));
        await sleep(220); scan();
        if (sc.scrollTop === last) break; last = sc.scrollTop;
      }
      scrollEl(sc, 0); await sleep(200);
    }
    return Array.from(found.values());
  }
  async function openChannel(ch, guild) {
    var sel = 'a[href="' + ch.href + '"]', a = document.querySelector(sel);
    if (!a) {
      var sc = sidebarScroller(guild);
      for (var i = 0; sc && i < 400 && !a; i++) {
        scrollEl(sc, sc.scrollTop + Math.floor(sc.clientHeight * 0.8)); await sleep(140);
        a = document.querySelector(sel);
        if (sc.scrollTop + sc.clientHeight >= sc.scrollHeight) break;
      }
    }
    if (!a) return false;
    a.scrollIntoView({ block: 'center' }); await sleep(120);
    a.click();
    for (var j = 0; j < 40; j++) { await sleep(150); if (here().channelId === ch.id && findScroller()) break; }
    if (here().channelId !== ch.id || !findScroller()) return false;
    for (var k = 0; k < 20 && latest[ch.id] == null; k++) await sleep(150);
    return true;
  }

  // ---- server job ----
  async function runServer(days) {
    var h = here(); if (!h.guildId) return show('Open a server channel first (DMs have no server).', false);
    var guild = h.guildId, guildName = titles().guildName || guild;
    var settings = ((await bg({ type: 'getSettings' })) || {}).settings || {};
    var fmt = settings.format || 'txt';
    running = true; stopFlag = false; jobStartMs = Date.now();
    try {
      show('Collecting the channel list…', true);
      var chans = await collectChannels(guild);
      if (!chans.length) return show('No channels found in the sidebar.', false);
      var scanned = [], mediaTotal = 0;
      for (var i = 0; i < chans.length && !stopFlag; i++) {
        var ch = chans[i], tag = '[' + (i + 1) + '/' + chans.length + '] #' + ch.name;
        show(tag + ', opening…', true);
        if (!(await openChannel(ch, guild))) continue;
        scanned.push({ id: ch.id, title: ch.name });
        if (await covered(ch.id, days)) show(tag + ', already saved', true);
        else await scrollBack(days, ch.id, settings.pace, function (info) { show(tag + ': ' + info, true); });
        if (settings.mediaWithJobs && !stopFlag) {
          var r = await bg({ type: 'saveMedia', channelId: ch.id, days: days }); if (r) mediaTotal += r.count;
        }
      }
      var out = await bg({ type: 'renderServer', guildId: guild, guildName: guildName, days: days, format: fmt, channels: scanned });
      if (out && out.count) {
        download(out.text, SBFormat.filename(guildName + '-server', fmt, days), SBFormat.FORMATS[fmt].mime);
        await bg({ type: 'setResult', text: out.text, title: guildName + ' server (' + range(days) + ')', format: fmt });
      }
      var total = (out && out.count) || 0;
      show('Server ' + (stopFlag ? 'stopped' : 'done') + ': ' + scanned.length + ' channels, ' + total + ' messages' + (settings.mediaWithJobs ? ', ' + mediaTotal + ' media files' : '') + '.', false);
    } finally { running = false; }
  }

  // ---- popup -> page ----
  chrome.runtime.onMessage.addListener(function (msg, sender, reply) {
    if (!msg || sender.id !== chrome.runtime.id) return;
    if (msg.type === 'job') {
      if (running) return reply({ ok: false, busy: true });
      var days = Math.max(0, parseInt(msg.days, 10) || 0), cid = here().channelId;
      (async function () {
        if (msg.scope !== 'server' && cid && await covered(cid, days)) {
          var r = await instant(cid, days);
          if (r) return reply({ ok: true, instant: true, count: r.count, media: r.media, format: r.format });
        }
        (msg.scope === 'server' ? runServer(days) : runChannel(days)).catch(function (e) { running = false; show('Job failed: ' + (e && e.message || e), false); });
        reply({ ok: true });
      })();
      return true;
    }
    if (msg.type === 'jobStop') { stopFlag = true; return reply({ ok: true }); }
    if (msg.type === 'jobStatus') return reply({ running: running });
    if (msg.type === 'whereAmI') { var h = here(), t = titles(); return reply({ channelId: h.channelId, guildId: h.guildId, title: t.title, guildName: t.guildName }); }
  });
})();
