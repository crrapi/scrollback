/*
 * content.js — isolated-world content script on discord.com.
 *  - relays what tap.js (MAIN world) captured to the service worker
 *  - reports the current channel, its title and its server
 *  - runs "last N days" jobs for this channel or every channel in the server,
 *    with a progress card on the page (hud.js). Jobs drive the real client by
 *    scrolling and clicking the sidebar; they never call the API.
 * Loaded after format.js and hud.js, so SBFormat and SBHud are available.
 */
(function () {
  var TAG = 'scrollback:tap';
  var F = SBFormat;
  var alive = true; // false once the extension was updated or removed under this page

  function bg(msg) {
    return new Promise(function (res) {
      if (!alive) return res(null);
      try {
        chrome.runtime.sendMessage(msg, function (r) {
          void chrome.runtime.lastError;
          if (!chrome.runtime.id) alive = false;
          res(r || null);
        });
      } catch (e) { alive = false; res(null); }
    });
  }
  function fire(msg) {
    if (!alive) return;
    try { chrome.runtime.sendMessage(msg, function () { void chrome.runtime.lastError; }); } catch (e) { alive = false; }
  }

  // ---- what this page load has seen, per channel id ----
  var seen = {};   // Set of message ids
  var spans = {};  // gap-free ranges: saved ones (read at job start) plus new ones
  var latest = {}; // newest message id, once the client fetched the newest page
  var net = {};    // page loads in flight, the last failure, rate-limit pause
  function netOf(cid) { return net[cid] || (net[cid] = { open: 0, at: 0, fails: 0, status: 0, until: 0 }); }

  var wakers = [];
  function wake() { var w = wakers; wakers = []; w.forEach(function (f) { f(); }); }

  // ---- relay from the MAIN-world tap ----
  window.addEventListener('message', function (ev) {
    if (ev.source !== window || ev.origin !== location.origin) return;
    var d = ev.data;
    if (!d || d.source !== TAG) return;
    if (d.kind === 'page' && Array.isArray(d.messages)) {
      d.messages.forEach(function (m) {
        var cid = (m && m.channel_id) || d.urlChannelId;
        if (F.isId(cid) && m && F.isId(m.id)) (seen[cid] || (seen[cid] = new Set())).add(m.id);
      });
      fire({ type: 'capture', urlChannelId: d.urlChannelId, messages: d.messages, span: d.span });
      if (d.span && F.isId(d.urlChannelId)) {
        spans[d.urlChannelId] = F.mergeSpan(spans[d.urlChannelId], { lo: d.span.lo, hi: d.span.hi });
        if (d.span.latest) latest[d.urlChannelId] = d.span.hi;
      }
    } else if (d.kind === 'reactions') {
      fire({ type: 'reactions', cid: d.cid, mid: d.mid, emoji: d.emoji, users: d.users });
    } else if (d.kind === 'load' && F.isId(d.cid)) {
      var n = netOf(d.cid);
      if (d.phase === 'start') { n.open++; n.at = Date.now(); return; }
      n.open = Math.max(0, n.open - 1);
      if (d.phase === 'ok') { n.status = 200; }
      else {
        n.fails++; n.status = d.status;
        if (d.status === 429) n.until = Date.now() + Math.min(120, Math.max(1, Number(d.retryAfter) || 5)) * 1000;
      }
      wake();
    }
  });

  // ---- where are we ----
  function here() { return F.parseLocation(location.pathname); }
  function titles() {
    var parts = (document.title || '').replace(/^\(\d+\)\s*/, '').split(' | ').map(function (s) { return s.trim(); })
      .filter(function (s) { return s && s !== 'Discord'; });
    var h1 = document.querySelector('section[class*="title"] h1, [class*="titleWrapper"] h1, header h1');
    var chan = (h1 && h1.textContent.trim()) || parts[0] || null;
    var guild = here().guildId && parts.length > 1 ? parts[parts.length - 1] : null;
    // Discord's heading reads "Server name: channel"
    if (chan && guild && chan.indexOf(guild + ':') === 0) chan = chan.slice(guild.length + 1).trim() || parts[0];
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

  // ---- timing ----
  // Chrome slows page timers in hidden tabs to as little as one a minute. The
  // service worker's timer is not slowed, so a hidden tab borrows that one.
  function sleep(ms) {
    return new Promise(function (res) {
      setTimeout(res, ms);
      if (document.hidden && ms >= 200) bg({ type: 'wait', ms: ms }).then(function (r) { if (r) res(); });
    });
  }
  // like sleep, but ends early when a page load finishes or Stop is pressed
  function pause(ms) { return Promise.race([sleep(ms), new Promise(function (res) { wakers.push(res); })]); }

  // ---- reading the message list ----
  function scrollableAncestor(el, stop, anyHeight) {
    while (el && el !== stop) {
      var o = getComputedStyle(el).overflowY;
      if ((o === 'auto' || o === 'scroll') && (anyHeight || el.scrollHeight > el.clientHeight + 20)) return el;
      el = el.parentElement;
    }
    return null;
  }
  // Discord keeps a tall block of grey placeholder rows above (or below) the
  // messages for as long as there is more to load in that direction.
  function isPlaceholder(el) {
    return el.offsetHeight > 150 && !el.textContent.trim() && el.querySelectorAll('[aria-hidden="true"]').length >= 3;
  }
  function placeholders(el, dir) {
    var h = 0;
    for (el = el && el[dir]; el; el = el[dir]) if (isPlaceholder(el)) h += el.offsetHeight;
    return h;
  }
  function view(cid) {
    var list = document.querySelector('[data-list-id="chat-messages"]');
    var sc = list && scrollableAncestor(list, document.body, true);
    if (!sc) return null;
    var items = Array.from(list.querySelectorAll('[id^="chat-messages-' + cid + '-"]')).filter(function (x) { return F.isId(idOf(x)); });
    var v = { sc: sc, first: null, last: null, above: 0, below: 0, newer: 0 };
    if (!items.length) {
      Array.from(list.children).forEach(function (c) { if (isPlaceholder(c)) v.above += c.offsetHeight; });
      return v;
    }
    var row = function (x) { while (x.parentElement && x.parentElement !== list) x = x.parentElement; return x; };
    v.first = idOf(items[0]); v.last = idOf(items[items.length - 1]);
    v.above = placeholders(row(items[0]), 'previousElementSibling');
    v.below = placeholders(row(items[items.length - 1]), 'nextElementSibling');
    // messages that came in live, which the client never fetched as a page
    if (latest[cid] != null) v.newer = items.filter(function (x) {
      var id = idOf(x);
      return F.cmpId(id, latest[cid]) > 0 && !(seen[cid] && seen[cid].has(id));
    }).length;
    return v;
  }
  function idOf(el) { return el.id.slice(el.id.lastIndexOf('-') + 1); }

  // Saved history counts only when one gap-free span runs from the newest
  // message this page load fetched back past the cutoff.
  async function loadSpans(cid) {
    var r = await bg({ type: 'channel', channelId: cid });
    ((r && r.channel && r.channel.spans) || []).forEach(function (s) { spans[cid] = F.mergeSpan(spans[cid], s); });
  }
  function covered(cid, floor) { return latest[cid] != null && F.spanCovers(spans[cid], latest[cid], floor); }
  // oldest id reached with no gaps from the newest message
  function frontier(cid) { var s = latest[cid] != null && F.spanAt(spans[cid], latest[cid]); return s ? s.lo : null; }

  // ---- job state and the progress card ----
  // job: { scope, days, stop, since, title, sub, frac, last } while one runs
  var job = null, lastJob = null, badge = '';
  function setBadge(text, warn) { if (text !== badge) { badge = text; fire({ type: 'badge', text: text, warn: !!warn }); } }
  function rangeText(days) { return days > 0 ? 'last ' + days + ' days' : 'full history'; }
  function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
  function date(ms) {
    if (isNaN(ms)) return '?';
    var d = new Date(ms), o = { month: 'short', day: 'numeric' };
    if (d.getFullYear() !== new Date().getFullYear()) o.year = 'numeric';
    return d.toLocaleDateString(undefined, o);
  }
  function dateOf(id) { return date(F.msFromSnowflake(id)); }
  function plural(n, one) { return n.toLocaleString() + ' ' + one + (n === 1 ? '' : 's'); }

  function progress(p) {
    if (!job) return;
    Object.assign(job.view, { state: 'busy', note: '' }, p);
    if (job.stop) { job.view.state = 'busy'; job.view.note = 'Saving what loaded so far…'; }
    var f = job.view.frac;
    setBadge(typeof f === 'number' ? Math.floor(f * 100) + '%' : '…', job.view.state === 'wait');
    SBHud.show(Object.assign({}, job.view, {
      since: job.since,
      actions: (p.actions || []).concat([{ label: 'Stop and save', off: job.stop, run: stopJob }])
    }));
  }
  function stopJob() { if (!job) return; job.stop = true; wake(); progress({}); }
  // finish: what the card and the popup show once a job is over
  function finish(m) {
    lastJob = { state: m.state, title: m.title, line: m.line || '', note: m.note || '', at: Date.now(), again: m.again || null };
    setBadge(m.state === 'done' ? '' : '!', true);
    var again = m.again;
    SBHud.show(Object.assign({}, m, { actions: again ? [{ label: again.label, kind: 'main', run: function () { start(again); } }] : [] }));
  }

  function scrollEl(el, top) {
    el.scrollTop = top;
    // Chrome fires few scroll events in a background tab, so send one
    el.dispatchEvent(new Event('scroll'));
  }

  // Back to the newest messages. Also resets the client's list, which clears a
  // stuck loader and fetches anything that arrived live in the meantime.
  async function toPresent(cid) {
    var v = view(cid); if (!v) return;
    var bar = document.querySelectorAll('[class*="jumpToPresentBar"] button');
    if (bar.length) bar[bar.length - 1].click();
    else if (!v.below) { scrollEl(v.sc, v.sc.scrollHeight); return; }
    else { scrollEl(v.sc, v.above + Math.floor(v.sc.clientHeight * 0.2)); return; }
    for (var i = 0; i < 20; i++) {
      await pause(250);
      v = view(cid);
      if (v && v.last && !v.below && !netOf(cid).open && latest[cid] != null && F.cmpId(v.last, latest[cid]) >= 0) break;
    }
  }

  // ---- load one channel back to the cutoff ----
  // Returns why it ended: covered (all there), top (Discord has nothing older),
  // stall, denied, stopped, left (another chat was opened), no-list, gone.
  // Only "covered" and "top" mean the range is complete.
  async function loadBack(cid, floor, opt) {
    var tries = 0, missing = 0, slow = 1, restarted = false, best = {}, downEnd = 0, resets = 0;

    // Did anything move in the direction we need? Each of these only ever goes
    // one way, so a loader that spins without progress still runs out of tries.
    function advanced(v, down) {
      var moved = false, lo = frontier(cid);
      if (lo && (!best.lo || F.cmpId(lo, best.lo) < 0)) { moved = !!best.lo; best.lo = lo; }
      if (v && v.first && !down) {
        // the client jumped back to the newest messages: climb again
        if (best.first && best.last && F.cmpId(v.first, best.last) > 0 && resets < 20) { resets++; best.first = null; moved = true; }
        if (!best.first || F.cmpId(v.first, best.first) < 0) { moved = moved || !!best.first; best.first = v.first; best.last = v.last; }
      }
      if (v && v.last && down && (!best.down || F.cmpId(v.last, best.down) > 0)) { moved = moved || !!best.down; best.down = v.last; }
      return moved;
    }

    while (true) {
      if (job.stop) return 'stopped';
      if (!alive) return 'gone';
      if (here().channelId !== cid) return 'left';
      var v = view(cid), n = netOf(cid);
      if (!v) {
        if (++missing > 25) return 'no-list';
        await sleep(300); continue;
      }
      missing = 0;
      if (covered(cid, floor)) return 'covered';

      // Older than the saved stretch (a message link, or a search jump)? Then
      // the missing part is below, so go down to it instead of up.
      var lo = frontier(cid);
      var down = !!v.last && (latest[cid] == null || (lo !== null && F.cmpId(v.last, lo) < 0));
      advanced(v, down);

      if (!navigator.onLine) {
        opt.say({ state: 'wait', note: 'You are offline. It will carry on when the connection is back.' });
        await pause(2000); continue;
      }
      if (n.until > Date.now()) {
        slow = Math.min(4, slow * 1.5);
        while (n.until > Date.now() && !job.stop) {
          opt.say({ state: 'wait', note: 'Discord asked to slow down. Carrying on in ' + Math.ceil((n.until - Date.now()) / 1000) + 's.' });
          await sleep(Math.min(1000, Math.max(50, n.until - Date.now())));
        }
        continue;
      }

      var wait, fails = n.fails, sent = Date.now(), edge;
      if (down) {
        var bottom = v.sc.scrollHeight - v.sc.clientHeight;
        if (Math.abs(v.sc.scrollTop - bottom) < 3) { scrollEl(v.sc, Math.max(0, bottom - 160)); await sleep(90); }
        scrollEl(v.sc, v.sc.scrollHeight);
      } else {
        // First try the edge of the placeholder rows, where a person would
        // stop. After that alternate between the very top, and backing off to
        // real messages and coming up again, which makes the client ask anew.
        edge = tries % 2 ? 0 : Math.max(0, Math.floor(v.above - v.sc.clientHeight * 0.5));
        if (tries && tries % 2 === 0) { scrollEl(v.sc, v.above + Math.floor(v.sc.clientHeight * 0.6)); await sleep(500); }
        else if (Math.abs(v.sc.scrollTop - edge) < 3) { scrollEl(v.sc, edge + 160); await sleep(90); }
        scrollEl(v.sc, edge);
      }

      // wait for the page to land: longer when a request is on its way
      wait = Math.min(8000, 2000 * Math.pow(1.5, tries));
      var moved = false;
      while (!moved && !job.stop && here().channelId === cid) {
        var open = n.open > 0 && Date.now() - n.at < 20000, left = sent + wait - Date.now();
        if (n.fails !== fails || n.until > Date.now() || (left <= 0 && !open)) break;
        await pause(Math.max(60, Math.min(400, open ? 400 : left)));
        moved = advanced(view(cid), down);
        if (!moved && open && Date.now() - sent > 4000) opt.say({ state: 'wait', note: 'Waiting for Discord to answer…' });
      }

      if (moved) {
        tries = downEnd = 0;
        var climbing = !down && frontier(cid) && best.first && F.cmpId(best.first, frontier(cid)) > 0;
        opt.say({ state: 'busy', note: climbing ? 'Passing messages it already has.' : '' });
        if (!covered(cid, floor)) await sleep(opt.pace() * slow);
        continue;
      }
      if (n.until > Date.now() || here().channelId !== cid || job.stop) continue;

      tries++;
      var now = view(cid) || v;
      if (down && !now.below) {
        // nothing below and nothing newer came: this is the present
        if (latest[cid] == null && ++downEnd >= 2) { latest[cid] = now.last; tries = 0; continue; }
      } else if (!down && !now.above && !n.open && tries >= 4) return 'top';
      if ((n.status === 401 || n.status === 403) && tries >= 3) return 'denied';
      if (tries >= opt.patience) {
        // last resort, once: restart the list and climb back up
        if (!restarted && document.querySelector('[class*="jumpToPresentBar"] button')) {
          restarted = true; tries = 0; best.first = best.last = null;
          opt.say({ state: 'wait', note: 'Still stuck. Restarting the message list…' });
          await sleep(900); // long enough to read
          await toPresent(cid);
          continue;
        }
        return 'stall';
      }
      if (tries >= 2) opt.say({ state: 'wait', note: n.status && n.status !== 200 ? 'Discord returned an error. Trying again…' : 'Discord stopped loading. Trying again…' });
    }
  }

  function download(text, filename, mime) {
    var url = URL.createObjectURL(new Blob([text], { type: mime }));
    var a = document.createElement('a'); a.href = url; a.download = filename; a.style.display = 'none';
    document.documentElement.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
  }
  async function getSettings() { return ((await bg({ type: 'getSettings' })) || {}).settings || {}; }
  function paceFor(settings) { var base = settings.pace === 'gentle' ? 2000 : 900; return function () { return base + Math.random() * base * 0.6; }; }

  // share of the time range loaded so far; "All" runs back to the day the chat was made
  function fraction(cid, floor) {
    var lo = frontier(cid); if (lo === null) return null;
    if (covered(cid, floor)) return 1;
    var end = F.msFromSnowflake(latest[cid]), from = F.msFromSnowflake(floor === '0' ? cid : floor), at = F.msFromSnowflake(lo);
    return end > from ? Math.max(0, Math.min(0.99, (end - at) / (end - from))) : null;
  }
  function loadedLine(cid) {
    var lo = frontier(cid), n = (seen[cid] && seen[cid].size) || 0;
    return plural(n, 'message') + (lo && lo !== '0' ? ', back to ' + dateOf(lo) : '');
  }
  var WHY = {
    stall: 'Discord stopped sending older messages.', denied: 'Discord refused to load older messages.', left: 'You opened another chat.',
    'no-list': 'The message list went away.', stopped: 'You stopped it.', gone: ''
  };

  // ---- already saved: download straight away, nothing to scroll ----
  async function instant(cid, days) {
    var settings = await getSettings(), fmt = settings.format || 'txt', title = titles().title || cid;
    var out = await bg({ type: 'render', channelId: cid, days: days, format: fmt, title: title, latest: latest[cid] });
    if (!out || out.error) return null;
    if (out.count) {
      download(out.text, F.filename(title, fmt, days), F.FORMATS[fmt].mime);
      await bg({ type: 'setResult', text: out.text, title: title + ' (' + rangeText(days) + ')', format: fmt });
    }
    var media = null;
    if (settings.mediaWithJobs && out.count) media = await bg({ type: 'saveMedia', channelId: cid, days: days });
    var v = view(cid);
    return { count: out.count, media: media ? media.count : 0, format: fmt, newer: v ? v.newer : 0 };
  }

  // wait for the user to come back to the chat the job is about
  async function waitForReturn(back, name, href) {
    for (var i = 0; i < 600; i++) {
      if (job.stop || !alive) return false;
      if (back()) { await sleep(800); return true; }
      var link = href && document.querySelector('a[href="' + href + '"]');
      progress({ state: 'wait', note: 'Paused because you opened another chat.', actions: link ? [{ label: 'Go back', kind: 'main', run: function () { link.click(); } }] : [] });
      await sleep(1000);
    }
    return false;
  }

  // ---- channel job ----
  async function runChannel(days, opt) {
    var h = here(), cid = h.channelId;
    if (!cid) return finish({ state: 'error', title: 'No chat open', note: 'Open a channel or DM first.', hideAfter: 10000 });
    var title = titles().title || cid, name = (h.guildId ? '#' : '') + title, href = '/channels/' + (h.guildId || '@me') + '/' + cid;
    var floor = F.cutoffId(days), settings = await getSettings(), fmt = settings.format || 'txt';
    job.view = { title: 'Loading ' + name, sub: cap(rangeText(days)), frac: null, line: 'Checking what is already saved…' };
    progress({});
    await loadSpans(cid);

    var say = function (p) { progress(Object.assign({ frac: fraction(cid, floor), line: loadedLine(cid) }, p)); };
    var load = { say: say, pace: paceFor(settings), patience: opt.patience || 9 }, why;
    for (var back = 0; back < 20; back++) {
      why = await loadBack(cid, floor, load);
      if (why !== 'left' || !(await waitForReturn(function () { return here().channelId === cid && view(cid); }, name, href))) break;
      say({});
    }
    if (why === 'covered') {
      // leave the chat at the newest messages, and pick up what came in meanwhile
      say({ frac: 1, note: 'Finishing up…' });
      await toPresent(cid);
      if (!covered(cid, floor) && !job.stop) why = await loadBack(cid, floor, load);
    } else if (here().channelId === cid) {
      var at = view(cid); // off the grey rows, onto the oldest real messages
      if (at && at.above) scrollEl(at.sc, at.above + 8);
    }
    if (!alive) return finish({ state: 'error', title: 'Scrollback was updated', line: 'Everything loaded so far is saved.', note: 'Reload this Discord tab, then run it again.' });

    var out = await bg({ type: 'render', channelId: cid, days: days, format: fmt, title: title, latest: latest[cid], top: why === 'top' });
    if (!out || out.error) return finish({ state: 'error', title: 'Could not build the file', line: 'The messages are saved.', note: (out && out.error) || 'Reload this Discord tab and try again.' });
    // the stored copy has the last word: a page can load and still fail to save
    var unsaved = (why === 'covered' || why === 'top') && out.gaps.length > 0;
    if (unsaved) delete spans[cid]; // read back from storage on the next run
    var partial = unsaved || (why !== 'covered' && why !== 'top');
    var again = { label: 'Keep going', scope: 'channel', days: days, cid: cid, href: href, patience: opt.patience };
    if (!out.count) {
      return partial ? finish({ state: 'partial', title: 'Nothing loaded from ' + name, note: WHY[why], again: again })
        : finish({ state: 'done', title: 'No messages in the ' + rangeText(days), sub: name, hideAfter: 10000 });
    }
    download(out.text, F.filename(title, fmt, days, partial), F.FORMATS[fmt].mime);
    await bg({ type: 'setResult', text: out.text, title: title + ' (' + rangeText(days) + (partial ? ', partial' : '') + ')', format: fmt });
    var notes = [], v = view(cid);
    if (settings.mediaWithJobs) { var r = await bg({ type: 'saveMedia', channelId: cid, days: days }); if (r && r.count) notes.push('Saving ' + plural(r.count, 'media file') + ' too.'); }
    if (!partial && v && v.newer) notes.push(plural(v.newer, 'message') + ' came in after this page loaded. Reload Discord and run it again to include ' + (v.newer === 1 ? 'it' : 'them') + '.');
    if (partial) {
      if (unsaved) return finish({
        state: 'partial', title: 'Saved most of ' + name, sub: plural(out.count, 'message') + ' downloaded', again: again,
        note: 'Chrome could not store some messages. Check free disk space, then press Keep going.'
      });
      var lo = frontier(cid), goal = floor === '0' ? 'the start' : dateOf(floor);
      return finish({
        state: 'partial', title: 'Saved part of ' + name, sub: plural(out.count, 'message') + ' downloaded', frac: fraction(cid, floor),
        line: lo ? 'Reached ' + dateOf(lo) + ', asked for ' + goal : '', again: again,
        note: WHY[why] + (why === 'stall' ? ' If it sticks again, reload Discord and rerun it.' : '')
      });
    }
    finish({
      state: 'done', title: 'Saved ' + plural(out.count, 'message'), sub: name + ', ' + dateOf(out.oldest) + ' to ' + dateOf(out.newest),
      note: notes.join(' '), frac: 1, hideAfter: notes.length ? 25000 : 10000
    });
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
        // clicking a voice or stage channel would join the call
        if (/\((voice|stage)\b[^)]*\)/i.test(label)) return;
        var name = label.replace(/^(unread|\d+ mentions?),\s*/i, '').replace(/\s*\(.*$/, '').slice(0, 80);
        found.set(m[1], { id: m[1], href: a.getAttribute('href'), name: name || m[1] });
      });
    }
    scan();
    var sc = sidebarScroller(guild);
    if (sc) {
      scrollEl(sc, 0); await sleep(300); scan();
      var last = -1;
      for (var i = 0; i < 400 && !job.stop; i++) {
        scrollEl(sc, Math.min(sc.scrollHeight, sc.scrollTop + Math.floor(sc.clientHeight * 0.8)));
        await sleep(220); scan();
        if (sc.scrollTop === last) break; last = sc.scrollTop;
      }
      scrollEl(sc, 0); await sleep(200);
    }
    return Array.from(found.values());
  }
  async function openChannel(ch, guild) {
    if (here().channelId === ch.id && view(ch.id)) return true;
    var sel = 'a[href="' + ch.href + '"]', a = document.querySelector(sel), sc = sidebarScroller(guild);
    if (!a && sc) {
      scrollEl(sc, 0); await sleep(140); a = document.querySelector(sel);
      for (var i = 0; i < 400 && !a; i++) {
        scrollEl(sc, sc.scrollTop + Math.floor(sc.clientHeight * 0.8)); await sleep(140);
        a = document.querySelector(sel);
        if (sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 1) break;
      }
    }
    if (!a) return false;
    a.scrollIntoView({ block: 'center' }); await sleep(120);
    a.click();
    for (var j = 0; j < 40 && !job.stop; j++) { await sleep(150); if (here().channelId === ch.id && view(ch.id)) break; }
    if (here().channelId !== ch.id || !view(ch.id)) return false;
    for (var k = 0; k < 20 && latest[ch.id] == null; k++) await pause(150);
    return true;
  }

  // ---- server job ----
  async function runServer(days, opt) {
    var h = here(), guild = h.guildId;
    if (!guild) return finish({ state: 'error', title: 'No server open', note: 'Open a server channel first. DMs have no server.', hideAfter: 10000 });
    var guildName = titles().guildName || 'Server', floor = F.cutoffId(days), from = '/channels/' + guild + '/' + h.channelId;
    var settings = await getSettings(), fmt = settings.format || 'txt';
    job.view = { title: 'Loading ' + guildName, sub: cap(rangeText(days)), frac: null, line: 'Reading the channel list…' };
    progress({});
    var chans = await collectChannels(guild);
    if (!chans.length) return finish({ state: 'error', title: 'No channels found', note: 'The channel list on the left looks empty.', hideAfter: 10000 });

    var scanned = [], cut = [], skipped = [], media = 0;
    for (var i = 0; i < chans.length && !job.stop && alive; i++) {
      var ch = chans[i], why = 'left';
      var say = (function (ch, i) {
        return function (p) {
          progress(Object.assign({
            sub: cap(rangeText(days)) + ', channel ' + (i + 1) + ' of ' + chans.length, frac: (i + (fraction(ch.id, floor) || 0)) / chans.length,
            line: '#' + ch.name + ': ' + loadedLine(ch.id)
          }, p));
        };
      })(ch, i);
      for (var go = 0; go < 3 && why === 'left' && !job.stop; go++) {
        say({ line: 'Opening #' + ch.name });
        if (here().guildId !== guild && !(await waitForReturn(function () { return here().guildId === guild; }, guildName, null))) break;
        if (!(await openChannel(ch, guild))) { why = 'closed'; break; }
        await loadSpans(ch.id);
        why = await loadBack(ch.id, floor, { say: say, pace: paceFor(settings), patience: opt.patience || 6 });
      }
      if (why === 'closed') { skipped.push(ch.name); continue; }
      scanned.push({ id: ch.id, title: ch.name, latest: latest[ch.id], top: why === 'top' });
      if (why !== 'covered' && why !== 'top') cut.push(ch.name);
      if (settings.mediaWithJobs && !job.stop) { var r = await bg({ type: 'saveMedia', channelId: ch.id, days: days }); if (r) media += r.count || 0; }
    }
    var rest = chans.length - scanned.length - skipped.length;
    if (!alive) return finish({ state: 'error', title: 'Scrollback was updated', line: 'Everything loaded so far is saved.', note: 'Reload this Discord tab, then run it again.' });

    progress({ frac: 1, line: 'Building the file…' });
    var partial = cut.length > 0 || rest > 0;
    var out = await bg({ type: 'renderServer', guildId: guild, guildName: guildName, days: days, format: fmt, channels: scanned });
    var home = document.querySelector('a[href="' + from + '"]');
    if (home && here().guildId === guild && here().channelId !== h.channelId) home.click(); // back where the user was
    if (!out || out.error) return finish({ state: 'error', title: 'Could not build the file', line: 'The messages are saved.', note: (out && out.error) || 'Try again with fewer days, or export single chats.' });
    if (out.count) {
      download(out.text, F.filename(guildName + '-server', fmt, days, partial), F.FORMATS[fmt].mime);
      await bg({ type: 'setResult', text: out.text, title: guildName + ' server (' + rangeText(days) + (partial ? ', partial' : '') + ')', format: fmt });
    }
    var names = function (l) { return l.slice(0, 3).map(function (x) { return '#' + x; }).join(', ') + (l.length > 3 ? ' and ' + (l.length - 3) + ' more' : ''); };
    var notes = [];
    if (cut.length) notes.push('Did not finish ' + names(cut) + '.');
    if (rest > 0) notes.push(plural(rest, 'channel') + ' not opened.');
    if (skipped.length) notes.push('Skipped ' + names(skipped) + ', which would not open as a chat.');
    if (media) notes.push('Saving ' + plural(media, 'media file') + ' too.');
    finish({
      state: partial ? 'partial' : 'done', title: (partial ? 'Saved part of ' : 'Saved ') + guildName,
      sub: plural(out.count || 0, 'message') + ' from ' + plural(scanned.length, 'channel'), frac: partial ? scanned.length / chans.length : 1,
      note: notes.join(' '), again: partial ? { label: 'Keep going', scope: 'server', days: days, patience: opt.patience } : null,
      hideAfter: partial ? 0 : notes.length ? 25000 : 10000
    });
  }

  // ---- starting a job ----
  // j: { scope, days, cid?, href?, patience? }. Claims the tab right away, so
  // two quick clicks cannot start two jobs.
  function start(j) {
    if (job) return false;
    job = { scope: j.scope, days: j.days, stop: false, since: Date.now(), view: { title: 'Starting…' } };
    (async function () {
      try {
        if (j.cid && here().channelId !== j.cid) { // "Keep going" from another chat
          var link = document.querySelector('a[href="' + j.href + '"]');
          if (!link) return finish({ state: 'partial', title: 'That chat is not open', note: 'Open it, then press Keep going.', again: j });
          link.click();
          for (var i = 0; i < 40 && here().channelId !== j.cid; i++) await sleep(150);
        }
        await (j.scope === 'server' ? runServer(j.days, j) : runChannel(j.days, j));
      } catch (e) {
        console.warn('[Scrollback]', e);
        finish({ state: 'error', title: 'The job hit an error', line: 'Everything loaded so far is saved.', note: String((e && e.message) || e) });
      } finally { job = null; }
    })();
    return true;
  }

  // ---- popup -> page ----
  chrome.runtime.onMessage.addListener(function (msg, sender, reply) {
    if (!msg || sender.id !== chrome.runtime.id) return;
    if (msg.type === 'job') {
      if (job) return reply({ ok: false, busy: true });
      var j = { scope: msg.scope === 'server' ? 'server' : 'channel', days: Math.max(0, parseInt(msg.days, 10) || 0), patience: Math.max(0, parseInt(msg.patience, 10) || 0) };
      var cid = here().channelId;
      if (j.scope === 'server' || !cid) { start(j); return reply({ ok: true }); }
      job = { scope: 'channel', days: j.days, stop: false, since: Date.now(), view: {} }; // hold the tab while checking
      (async function () {
        var r = null;
        try {
          await loadSpans(cid);
          if (covered(cid, F.cutoffId(j.days))) r = await instant(cid, j.days);
        } catch (e) { console.warn('[Scrollback]', e); }
        job = null;
        if (r) return reply({ ok: true, instant: true, count: r.count, media: r.media, format: r.format, newer: r.newer });
        start(j);
        reply({ ok: true });
      })();
      return true;
    }
    if (msg.type === 'jobStop') { stopJob(); return reply({ ok: true }); }
    if (msg.type === 'jobStatus') {
      var w = job && job.view;
      return reply({
        running: !!job, view: w ? { state: w.state, title: w.title, sub: w.sub, frac: w.frac, line: w.line, note: w.note } : null,
        last: lastJob && { state: lastJob.state, title: lastJob.title, line: lastJob.line, note: lastJob.note, at: lastJob.at, again: lastJob.again && { scope: lastJob.again.scope, days: lastJob.again.days } }
      });
    }
    if (msg.type === 'whereAmI') { var h = here(), t = titles(); return reply({ channelId: h.channelId, guildId: h.guildId, title: t.title, guildName: t.guildName }); }
  });
})();
