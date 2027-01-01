/*
 * background.js — service worker. Owns persistence (IndexedDB via db.js),
 * rendering for page jobs, settings and resilient on-demand media saving.
 *
 * Media is never saved on passive capture. It saves only when the user asks:
 * the "Save media" button, or a time-range job with "save media with jobs" on.
 */
importScripts('format.js', 'db.js');

var DEFAULT_SETTINGS = { mediaWithJobs: false, time: 'iso', format: 'txt', pace: 'normal' };

var chain = Promise.resolve();
function queue(fn) {
  var p = chain.then(fn);
  chain = p.catch(function (e) { console.warn('[Scrollback]', e); });
  return p;
}

async function getSettings() { return Object.assign({}, DEFAULT_SETTINGS, await SBDB.kvGet('settings', {})); }

// ---------- trimming + validation of tapped payloads ----------
var isId = SBFormat.isId;
function str(v, max) { return typeof v === 'string' ? v.slice(0, max) : ''; }
function name(u) { u = u || {}; return str(u.global_name || u.username || u.id || 'unknown', 100); }
function trimAttachments(list) {
  return (Array.isArray(list) ? list : []).map(function (x) {
    if (!x) return null;
    if (typeof x === 'string') { var su = SBFormat.safeUrl(x); return su ? { url: su } : null; }
    var u = SBFormat.safeUrl(x.url);
    if (!u) return null;
    var out = { url: u };
    if (x.filename) out.name = str(x.filename, 200);
    else if (x.name) out.name = str(x.name, 200);
    if (typeof x.size === 'number' && x.size >= 0) out.size = x.size;
    if (x.content_type) out.type = str(x.content_type, 80);
    else if (x.type) out.type = str(x.type, 80);
    return out;
  }).filter(Boolean);
}
function trimEmbeds(list) {
  return (Array.isArray(list) ? list : []).slice(0, 10).map(function (e) {
    return { type: str(e && e.type, 20) || null, title: str(e && e.title, 500) || null, description: str(e && e.description, 4000) || null, url: SBFormat.safeUrl(e && e.url) };
  });
}
function trimForwards(list) {
  if (!Array.isArray(list) || !list.length) return undefined;
  var out = list.slice(0, 5).map(function (snap) {
    var fm = snap && snap.message;
    if (!fm || typeof fm !== 'object') return null;
    return {
      ts: str(fm.timestamp, 40) || null,
      content: str(fm.content, 8000),
      attachments: trimAttachments(fm.attachments),
      embeds: trimEmbeds(fm.embeds),
      stickers: (Array.isArray(fm.sticker_items) ? fm.sticker_items : []).map(function (s) { return str(s && s.name, 100); }).filter(Boolean)
    };
  }).filter(Boolean);
  return out.length ? out : undefined;
}
function trimPoll(p) {
  if (!p || typeof p !== 'object' || !p.question || !p.question.text) return undefined;
  var counts = {};
  if (p.results && Array.isArray(p.results.answer_counts)) {
    p.results.answer_counts.forEach(function (c) { if (c && c.id != null) counts[c.id] = Number(c.count) || 0; });
  }
  var answers = (Array.isArray(p.answers) ? p.answers : []).slice(0, 20).map(function (a) {
    var txt = str(a && a.poll_media && a.poll_media.text, 200);
    var res = { text: txt };
    if (a && a.answer_id != null && counts[a.answer_id] !== undefined) res.count = counts[a.answer_id];
    return res;
  }).filter(function (a) { return a.text; });
  return { question: str(p.question.text, 400), answers: answers };
}
function refMsg(m) {
  var r = m.referenced_message;
  if (r && isId(r.id)) return { id: r.id, author: name(r.author), authorId: r.author && r.author.id, content: str(r.content, 4000), attachments: trimAttachments(r.attachments) };
  if (m.message_reference && isId(m.message_reference.message_id)) return { id: m.message_reference.message_id, unavailable: true };
  return null;
}
function trim(m, fallbackCid) {
  var cid = isId(m.channel_id) ? m.channel_id : fallbackCid;
  if (!isId(m.id) || !isId(cid)) return null;
  var a = m.author || {};
  var row = {
    id: m.id,
    channel_id: cid,
    type: typeof m.type === 'number' ? m.type : 0,
    author: name(a),
    authorId: isId(a.id) ? a.id : null,
    bot: !!a.bot,
    ts: str(m.timestamp, 40) || null,
    editedTs: str(m.edited_timestamp, 40) || null,
    content: str(m.content, 8000),
    attachments: trimAttachments(m.attachments),
    embeds: trimEmbeds(m.embeds),
    stickers: (Array.isArray(m.sticker_items) ? m.sticker_items : []).map(function (s) { return str(s && s.name, 100); }).filter(Boolean),
    reactions: (Array.isArray(m.reactions) ? m.reactions : []).map(function (r) {
      return { emoji: str(r.emoji && (r.emoji.name || r.emoji.id), 100), count: Number(r.count) || 0 };
    }),
    replyTo: refMsg(m)
  };
  var fwds = trimForwards(m.message_snapshots);
  if (fwds) row.forwards = fwds;
  var poll = trimPoll(m.poll);
  if (poll) row.poll = poll;
  return row;
}

// one message in an unexpected shape must not cost the rest of its page
function safeTrim(m, cid) {
  try { return trim(m, cid); } catch (e) {
    console.warn('[Scrollback] odd message, keeping the basics', e);
    return trim({ id: m.id, channel_id: m.channel_id, type: m.type, author: m.author, timestamp: m.timestamp, content: m.content }, cid);
  }
}
async function ingest(urlCid, messages, span) {
  var rows = [];
  for (var i = 0; i < messages.length && i < 500; i++) { var r = messages[i] && safeTrim(messages[i], isId(urlCid) ? urlCid : null); if (r) rows.push(r); }
  await SBDB.putMessages(rows);
  // only after the messages are safely stored
  var ok = function (v) { return v === '0' || isId(v); };
  if (span && isId(urlCid) && ok(span.lo) && ok(span.hi) && SBFormat.cmpId(span.lo, span.hi) <= 0) await SBDB.addSpan(urlCid, { lo: span.lo, hi: span.hi });
}

// ---------- migration from v1 (chrome.storage.local "ch:<id>" maps) ----------
async function migrateV1() {
  if (await SBDB.kvGet('migratedV1', false)) return;
  var all = await chrome.storage.local.get(null);
  var meta = all['dpe:meta'] || {}, moved = 0, oldKeys = [];
  for (var k in all) {
    if (k.indexOf('ch:') !== 0) continue;
    oldKeys.push(k);
    var cid = k.slice(3), map = (all[k] && all[k].map) || {};
    var rows = Object.values(map).filter(function (r) { return r && isId(r.id); }).map(function (r) {
      r.channel_id = isId(r.channel_id) ? r.channel_id : cid; return r;
    });
    for (var i = 0; i < rows.length; i += 1000) await SBDB.putMessages(rows.slice(i, i + 1000));
    if (meta[cid] && meta[cid].title) await SBDB.patchChannel(cid, { title: meta[cid].title });
    moved += rows.length;
  }
  var old = all['dpe:settings'];
  if (old && old.imagesWithCaptures) await SBDB.kvSet('settings', Object.assign(await getSettings(), { mediaWithJobs: true }));
  await SBDB.kvSet('migratedV1', true);
  oldKeys.push('dpe:meta', 'dpe:settings', 'dpe:clip', 'dpe:dl');
  await chrome.storage.local.remove(oldKeys);
  if (moved) console.info('[Scrollback] migrated', moved, 'messages from v1 storage');
}
var ready = queue(migrateV1);
chrome.runtime.onInstalled.addListener(function (d) {
  if (d.reason === 'install') chrome.tabs.create({ url: chrome.runtime.getURL('welcome/welcome.html') });
});

// ---------- resilient media saving queue ----------
function sanitize(s) { return String(s || 'file').replace(/[\/\\?%*:|"<>\x00-\x1f~]/g, '_').replace(/^\.+/, '_').slice(0, 100); }
function attKey(u) { try { return new URL(u).pathname.split('/').slice(-3).join('/'); } catch (e) { return String(u).split('?')[0]; } }
var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

function collectMediaItems(rows) {
  var items = [];
  rows.forEach(function (r) {
    SBFormat.normAttachments(r.attachments).forEach(function (a) {
      if (SBFormat.isMediaUrl(a.url)) items.push({ u: a.url, name: a.name, r: r, key: attKey(a.url) });
    });
    (r.forwards || []).forEach(function (f) {
      SBFormat.normAttachments(f && f.attachments).forEach(function (a) {
        if (SBFormat.isMediaUrl(a.url)) items.push({ u: a.url, name: a.name, r: r, key: attKey(a.url) });
      });
    });
  });
  return items;
}

var pumping = false, cancelMediaFlag = false;
async function getMediaQueue() {
  return (await SBDB.kvGet('mediaQueue', null)) || { items: [], done: 0, total: 0, failed: 0, active: false };
}

// The queue is read, changed and written back in one step at a time. Downloads
// run between steps, so files added meanwhile are never overwritten.
var mediaLock = Promise.resolve();
function withMediaQueue(fn) {
  var p = mediaLock.then(async function () {
    var q = await getMediaQueue(), out = await fn(q);
    q.active = q.items.length > 0;
    await SBDB.kvSet('mediaQueue', q);
    return out;
  });
  mediaLock = p.catch(function () {});
  return p;
}

function startDownload(url, filename) {
  return new Promise(function (res) {
    chrome.downloads.download({ url: url, filename: filename, conflictAction: 'uniquify', saveAs: false }, function (id) {
      res(chrome.runtime.lastError || typeof id !== 'number' ? null : id);
    });
  });
}
var downloadWaiters = {}; // download id -> wake function
function findDownload(id) {
  return new Promise(function (res) { chrome.downloads.search({ id: id }, function (r) { void chrome.runtime.lastError; res((r && r[0]) || null); }); });
}
// true once the file is on disk, false if it failed. Chrome says "started"
// long before that, and an expired Discord link fails only after starting.
async function finishDownload(id) {
  for (var i = 0; i < 180 && !cancelMediaFlag; i++) {
    var d = await findDownload(id);
    if (!d || d.state === 'interrupted') return false;
    if (d.state === 'complete') return true;
    await new Promise(function (res) { downloadWaiters[id] = res; setTimeout(res, 5000); });
    delete downloadWaiters[id];
  }
  return false;
}

async function pumpMediaQueue() {
  if (pumping) return;
  pumping = true;
  cancelMediaFlag = false;
  try {
    while (!cancelMediaFlag) {
      var job = await withMediaQueue(function (q) { return q.items.length ? { item: q.items[0], cur: q.cur } : null; });
      if (!job) break;
      var item = job.item;
      // after a worker restart, pick up the download that was already running
      var id = job.cur && job.cur.key === item.key ? job.cur.id : await startDownload(item.url, item.filename);
      if (id !== null) await withMediaQueue(function (q) { q.cur = { key: item.key, id: id }; });
      var ok = id !== null && await finishDownload(id);
      if (ok) await SBDB.markSaved(item.key);
      await withMediaQueue(function (q) {
        q.cur = null;
        var at = q.items.findIndex(function (x) { return x.key === item.key; });
        if (at < 0) return; // cancelled meanwhile
        q.items.splice(at, 1);
        if (ok) q.done++; else q.failed++;
      });
      await sleep(150);
    }
  } finally {
    pumping = false;
  }
  // files queued right after a cancel
  if (cancelMediaFlag && (await getMediaQueue()).items.length) pumpMediaQueue().catch(function () {});
}

// Resume any pending media queue if the MV3 service worker restarts
ready.then(function () { pumpMediaQueue().catch(function () {}); });
if (chrome.downloads && chrome.downloads.onChanged) {
  chrome.downloads.onChanged.addListener(function (d) {
    if (d && downloadWaiters[d.id]) downloadWaiters[d.id]();
    if (!pumping) pumpMediaQueue().catch(function () {});
  });
}

async function mediaCount(cid, days) {
  var rows = SBFormat.sliceDays(await SBDB.getMessages(cid), days || 0);
  var items = collectMediaItems(rows);
  var fresh = await SBDB.unsavedKeys(items.map(function (x) { return x.key; }));
  return { total: items.length, unsaved: fresh.length };
}

async function saveMedia(cid, opts) {
  var ch = await SBDB.getChannel(cid);
  var rows = SBFormat.sliceRange(await SBDB.getMessages(cid), opts);
  var items = collectMediaItems(rows);
  var freshSet = new Set(await SBDB.unsavedKeys(items.map(function (x) { return x.key; })));
  var seenKey = new Set();
  var todo = [];
  items.forEach(function (x) {
    if (freshSet.has(x.key) && !seenKey.has(x.key)) {
      seenKey.add(x.key);
      todo.push(x);
    }
  });
  var folder = 'Scrollback/' + sanitize(ch && ch.title ? SBFormat.slug(ch.title) + '-' + cid : cid);
  if (todo.length) {
    await withMediaQueue(function (q) {
      if (!q.items.length) { q.done = 0; q.failed = 0; }
      var queued = new Set(q.items.map(function (x) { return x.key; }));
      todo.forEach(function (x) {
        if (!queued.has(x.key)) q.items.push({ url: x.u, filename: folder + '/' + sanitize(x.r.id + '_' + x.name), key: x.key });
      });
      q.total = q.done + q.failed + q.items.length;
    });
    pumpMediaQueue().catch(function () {});
  }
  return { count: todo.length, skipped: items.length - todo.length };
}

// ---------- render for page jobs ----------
// What [now back to the cutoff] is missing, going by the gap-free spans. Chats
// saved before spans existed have none, and nothing is claimed about those.
function gapsFor(ch, rows, days, latest, top) {
  if (!ch || !ch.spans || !ch.spans.length) return [];
  var hi = isId(latest) ? latest : rows.length ? rows[rows.length - 1].id : '0';
  var gaps = SBFormat.gapsIn(ch.spans, SBFormat.cutoffId(days), hi);
  // Discord showed nothing older, so the stretch before the oldest span is empty
  if (top && gaps.length && SBFormat.cmpId(gaps[0].hi, ch.spans[0].lo) <= 0) gaps.shift();
  return gaps;
}
async function render(m) {
  var s = await getSettings(), days = m.days || 0, fmt = m.format || s.format;
  var ch = await SBDB.getChannel(m.channelId);
  var rows = SBFormat.sliceDays(await SBDB.getMessages(m.channelId), days);
  var gaps = gapsFor(ch, rows, days, m.latest, m.top);
  var meta = { title: m.title || (ch && ch.title) || m.channelId, days: days, channelId: m.channelId, guildId: ch && ch.guildId, time: s.time, gaps: gaps };
  return {
    count: rows.length, gaps: gaps, oldest: rows.length ? rows[0].id : null, newest: rows.length ? rows[rows.length - 1].id : null,
    text: rows.length ? SBFormat.render(fmt, rows, meta) : ''
  };
}

async function renderServerJob(m) {
  var s = await getSettings();
  var fmt = m.format || s.format || 'txt';
  var days = m.days || 0;
  var list = [];
  var total = 0;
  var chans = Array.isArray(m.channels) ? m.channels : [];
  for (var i = 0; i < chans.length; i++) {
    var c = chans[i];
    if (!c || !isId(c.id)) continue;
    var rows = SBFormat.sliceDays(await SBDB.getMessages(c.id), days);
    if (rows.length) {
      list.push({ id: c.id, title: c.title || c.id, rows: rows, gaps: gapsFor(await SBDB.getChannel(c.id), rows, days, c.latest, c.top) });
      total += rows.length;
    }
  }
  var meta = { guildId: m.guildId || null, guildName: m.guildName || 'Discord server', days: days, time: s.time };
  return {
    count: total,
    channelCount: list.length,
    format: fmt,
    text: total ? SBFormat.renderServer(fmt, list, meta) : ''
  };
}

// ---------- router ----------
var HANDLERS = {
  capture: function (m) { return ingest(m.urlChannelId, Array.isArray(m.messages) ? m.messages : [], m.span); },
  reactions: function (m) {
    if (!isId(m.cid) || !isId(m.mid)) return;
    return SBDB.setReactionUsers(m.cid, m.mid, str(m.emoji, 100), (m.users || []).slice(0, 100).map(function (u) { return str(u && u.name, 100); }));
  },
  where: function (m) {
    if (!isId(m.channelId)) return;
    return SBDB.patchChannel(m.channelId, { title: str(m.title, 120) || null, guildId: isId(m.guildId) ? m.guildId : null, guildName: str(m.guildName, 120) || null });
  },
  channel: async function (m) { return { channel: await SBDB.getChannel(m.channelId) }; },
  channels: async function () { return { channels: await SBDB.listChannels() }; },
  rows: async function (m) { return { rows: await SBDB.getMessages(m.channelId) }; },
  render: function (m) { return render(m); },
  renderServer: function (m) { return renderServerJob(m); },
  mediaCount: function (m) { return mediaCount(m.channelId, m.days || 0); },
  saveMedia: function (m) { return saveMedia(m.channelId, { days: m.days || 0, fromMs: m.fromMs, toMs: m.toMs }); },
  mediaStatus: async function () {
    var q = await getMediaQueue();
    return { active: q.active, done: q.done, total: q.total, failed: q.failed, remaining: q.items.length };
  },
  cancelMedia: async function () {
    cancelMediaFlag = true;
    Object.keys(downloadWaiters).forEach(function (id) { downloadWaiters[id](); });
    await withMediaQueue(function (q) { q.items = []; q.cur = null; });
    return { ok: true };
  },
  clear: async function (m) { await SBDB.deleteChannel(m.channelId); return { ok: true }; },
  getSettings: async function () { return { settings: await getSettings() }; },
  setSettings: async function (m) {
    var s = Object.assign(await getSettings(), m.settings || {});
    await SBDB.kvSet('settings', s); return { settings: s };
  },
  setResult: async function (m) { await SBDB.kvSet('lastResult', { text: str(m.text, 200e6), title: str(m.title, 200), format: m.format, ts: Date.now() }); return { ok: true }; },
  getResult: async function () { return { result: await SBDB.kvGet('lastResult', null) }; }
};
var FIRE_AND_FORGET = { capture: 1, reactions: 1, where: 1 };

// Answered straight away, outside the storage queue.
// wait: a timer for the page. Chrome slows timers in hidden tabs to one a
//   minute, but not messages, so a job in a background tab keeps its pace.
// badge: job progress on the toolbar icon of that tab.
var DIRECT = {
  wait: function (m, sender, reply) { setTimeout(function () { reply({ ok: true }); }, Math.min(25000, Math.max(0, Number(m.ms) || 0))); return true; },
  badge: function (m, sender) {
    if (!sender.tab) return;
    var tab = sender.tab.id, done = function () { void chrome.runtime.lastError; };
    chrome.action.setBadgeBackgroundColor({ tabId: tab, color: m.warn ? '#9a5b00' : '#3451b2' }, done);
    chrome.action.setBadgeText({ tabId: tab, text: str(m.text, 4) }, done);
  }
};

chrome.runtime.onMessage.addListener(function (msg, sender, reply) {
  if (!msg || sender.id !== chrome.runtime.id) return;
  if (DIRECT[msg.type]) return DIRECT[msg.type](msg, sender, reply);
  if (!HANDLERS[msg.type]) return;
  var p = ready.then(function () { return queue(function () { return HANDLERS[msg.type](msg); }); });
  if (FIRE_AND_FORGET[msg.type]) return;
  p.then(function (r) { reply(r || { ok: true }); }, function (e) { reply({ error: String(e && e.message || e) }); });
  return true;
});
