/* library.js — split-pane archive viewer, global search, custom range export, server export, backup/restore, settings. */

const $ = (id) => document.getElementById(id);
const send = (msg) => new Promise((res) => chrome.runtime.sendMessage(msg, (r) => { void chrome.runtime.lastError; res(r || null); }));
const F = SBFormat;

let settings = {}, chats = [], open = null, openRows = [], showLimit = 300;
let sideMode = 'chats', globalTimer = null;

function flash(el, text, ok = true) {
  el.textContent = text; el.className = 'status ' + (ok ? 'ok' : 'bad');
  if (text) setTimeout(() => { if (el.textContent === text) el.textContent = ''; }, 5000);
}
function saveFile(text, filename, mime) {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = Object.assign(document.createElement('a'), { href: url, download: filename });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
const ago = (ms) => {
  const s = (Date.now() - ms) / 1000;
  if (s < 90) return 'just now';
  if (s < 5400) return Math.round(s / 60) + 'm ago';
  if (s < 129600) return Math.round(s / 3600) + 'h ago';
  return Math.round(s / 86400) + 'd ago';
};
const label = (c) => c.title ? (c.guildId ? '#' : '@') + c.title : 'Chat ' + c.id;
const covers = (c) => c.oldestId ? `${F.day(F.msFromSnowflake(c.oldestId))} – ${F.day(F.msFromSnowflake(c.newestId))}` : '—';

// ---------- top-level tabs ----------
document.querySelectorAll('.tab').forEach((t) => t.onclick = () => {
  document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('on', x === t));
  document.querySelectorAll('[data-pane]').forEach((p) => p.hidden = p.dataset.pane !== t.dataset.tab);
  if (t.dataset.tab === 'settings') usage();
});

// ---------- sidebar mode (Chats vs Global Search) ----------
function setSideMode(m) {
  sideMode = m;
  $('modeChats').classList.toggle('on', m === 'chats');
  $('modeGlobal').classList.toggle('on', m === 'global');
  $('chatFilters').hidden = m !== 'chats';
  $('chats').hidden = m !== 'chats';
  $('empty').hidden = m !== 'chats' || chats.length > 0;
  $('globalSearchBox').hidden = m !== 'global';
  $('globalHits').hidden = m !== 'global';
  if (m === 'global') $('globalQuery').focus();
}
$('modeChats').onclick = () => setSideMode('chats');
$('modeGlobal').onclick = () => setSideMode('global');

// ---------- chat list & server filter ----------
function rebuildGuildFilter() {
  const sel = $('guildFilter');
  const prev = sel.value;
  const guilds = new Map();
  let hasDm = false;
  chats.forEach((c) => {
    if (c.guildId) guilds.set(c.guildId, c.guildName || ('Server ' + c.guildId));
    else hasDm = true;
  });
  sel.replaceChildren(new Option('All servers & DMs', ''));
  if (hasDm) sel.add(new Option('Direct messages', '__dm__'));
  Array.from(guilds.entries()).sort((a, b) => a[1].localeCompare(b[1])).forEach(([id, name]) => {
    sel.add(new Option(name, id));
  });
  if (Array.from(sel.options).some((o) => o.value === prev)) sel.value = prev;
}

async function loadChats() {
  chats = (await SBDB.listChannels()).filter((c) => c.count > 0);
  rebuildGuildFilter();
  renderChats();
}

function renderChats() {
  const q = $('filter').value.trim().toLowerCase();
  const gf = $('guildFilter').value;
  const sort = $('sortBy').value;

  const total = chats.reduce((s, c) => s + c.count, 0);
  $('summary').textContent = `${total.toLocaleString()} messages in ${chats.length.toLocaleString()} chats`;
  $('empty').hidden = sideMode !== 'chats' || chats.length > 0;
  $('serverExportBar').hidden = !gf || gf === '__dm__';

  const list = chats.filter((c) => {
    if (gf === '__dm__' && c.guildId) return false;
    if (gf && gf !== '__dm__' && c.guildId !== gf) return false;
    if (!q) return true;
    return [c.title, c.guildName, c.id].some((v) => v && String(v).toLowerCase().includes(q));
  }).sort((a, b) => {
    if (sort === 'count') return (b.count || 0) - (a.count || 0);
    if (sort === 'name') return label(a).localeCompare(label(b));
    return (b.updated || 0) - (a.updated || 0);
  });

  $('chats').replaceChildren(...list.map((c) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chat-item' + (open && open.id === c.id ? ' active' : '');
    btn.setAttribute('role', 'listitem');

    const top = document.createElement('div'); top.className = 'chat-item-top';
    const nm = document.createElement('span'); nm.className = 'chat-item-name'; nm.textContent = label(c);
    const cnt = document.createElement('span'); cnt.className = 'chat-item-count num'; cnt.textContent = c.count.toLocaleString();
    top.append(nm, cnt);

    const sub = document.createElement('div'); sub.className = 'chat-item-sub';
    const g = document.createElement('span'); g.className = 'chat-item-guild';
    g.textContent = c.guildId ? (c.guildName || 'Server ' + c.guildId) : 'Direct message';
    const tm = document.createElement('span'); tm.textContent = c.updated ? ago(c.updated) : '';
    sub.append(g, tm);

    btn.append(top, sub);
    btn.onclick = () => openChat(c);
    return btn;
  }));
}
$('filter').oninput = renderChats;
$('guildFilter').onchange = renderChats;
$('sortBy').onchange = renderChats;

// Bulk export all saved channels for the selected server straight from IndexedDB
$('exportServerBtn').onclick = async () => {
  const gid = $('guildFilter').value;
  if (!gid || gid === '__dm__') return;
  const serverChats = chats.filter((c) => c.guildId === gid);
  if (!serverChats.length) return;
  const gName = serverChats.find((c) => c.guildName)?.guildName || gid;
  const fmt = $('dFormat').value || settings.format || 'txt';
  const channels = [];
  for (const c of serverChats) {
    const rows = await SBDB.getMessages(c.id);
    if (rows.length) channels.push({ id: c.id, title: c.title || c.id, rows, gaps: rowGaps(c, rows) });
  }
  if (!channels.length) return;
  const text = F.renderServer(fmt, channels, { guildId: gid, guildName: gName, days: 0, time: settings.time });
  saveFile(text, F.filename(gName + '-server', fmt, 0), F.FORMATS[fmt].mime);
};

// ---------- global search across all chats ----------
let searchRun = 0;
async function runGlobalSearch() {
  const run = ++searchRun; // a newer search replaces this one
  const q = $('globalQuery').value.trim().toLowerCase();
  if (q.length < 2) {
    $('globalMeta').textContent = 'Type 2+ characters to search across every chat.';
    $('globalHits').replaceChildren();
    return;
  }
  $('globalMeta').textContent = 'Searching…';
  const hits = [];
  const MAX_HITS = 150;
  for (const c of chats) {
    if (hits.length >= MAX_HITS) break;
    const rows = await SBDB.getMessages(c.id);
    if (run !== searchRun) return;
    for (let i = rows.length - 1; i >= 0 && hits.length < MAX_HITS; i--) {
      const m = rows[i];
      if ((m.content || '').toLowerCase().includes(q) || (m.author || '').toLowerCase().includes(q)) {
        hits.push({ chat: c, msg: m });
      }
    }
  }
  $('globalMeta').textContent = hits.length
    ? `${hits.length}${hits.length >= MAX_HITS ? '+' : ''} matches across your library`
    : 'No matches found.';
  $('globalHits').replaceChildren(...hits.map(({ chat, msg }) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chat-item';
    const top = document.createElement('div'); top.className = 'chat-item-top';
    const nm = document.createElement('span'); nm.className = 'chat-item-name'; nm.textContent = label(chat);
    const dt = document.createElement('span'); dt.className = 'chat-item-count num'; dt.textContent = F.day(F.rowMs(msg));
    top.append(nm, dt);
    const snip = document.createElement('div'); snip.className = 'hit-snippet';
    const who = document.createElement('strong'); who.textContent = msg.author + ': ';
    snip.append(who);
    highlight(snip, msg.content || '[attachment]', q);
    btn.append(top, snip);
    btn.onclick = () => openChat(chat, q);
    return btn;
  }));
}
$('globalQuery').oninput = () => {
  if (globalTimer) clearTimeout(globalTimer);
  globalTimer = setTimeout(runGlobalSearch, 200);
};

// ---------- detail pane ----------
async function openChat(c, initialQuery = '') {
  open = c;
  showLimit = 300;
  openRows = await SBDB.getMessages(c.id);
  document.querySelector('.workspace').classList.add('has-open');
  $('noSelection').hidden = true;
  $('detail').hidden = false;
  $('dTitle').textContent = label(c);
  const sum = F.spanSummary(c.spans, c.reachedStart);
  const parts = [`${openRows.length.toLocaleString()} messages`, covers(c), sum.label.toLowerCase()];
  if (c.guildName) parts.push(c.guildName);
  $('dSub').textContent = parts.join(', ');
  $('dSearch').value = initialQuery;
  renderChats();
  renderMsgs(true);
}

function highlight(el, text, q) {
  if (!q) { el.append(text); return; }
  const lower = text.toLowerCase(); let i = 0, j;
  while ((j = lower.indexOf(q, i)) !== -1) {
    el.append(text.slice(i, j));
    const m = document.createElement('mark'); m.textContent = text.slice(j, j + q.length); el.append(m);
    i = j + q.length;
  }
  el.append(text.slice(i));
}

function buildMsgNode(m, q) {
  const d = document.createElement('div'); d.className = 'msg';

  const r = F.normReply(m.replyTo);
  if (r && (r.author || r.content || (r.attachments && r.attachments.length))) {
    const rep = document.createElement('div'); rep.className = 'msg-rep';
    rep.textContent = `↳ ${r.author || '?'}: ${r.content ? r.content.replace(/\s+/g, ' ').slice(0, 140) : '[attachment]'}`;
    d.append(rep);
  } else if (r && r.id) {
    const rep = document.createElement('div'); rep.className = 'msg-rep';
    rep.textContent = `↳ reply to ${r.id} (not loaded)`;
    d.append(rep);
  }

  const hd = document.createElement('div'); hd.className = 'msg-hd';
  const a = document.createElement('span'); a.className = 'a'; highlight(a, m.author || 'unknown', q);
  hd.append(a);
  if (m.bot) {
    const b = document.createElement('span'); b.className = 'bot-tag'; b.textContent = 'BOT'; hd.append(b);
  }
  const t = document.createElement('time'); t.textContent = new Date(F.rowMs(m)).toLocaleString();
  hd.append(t);
  if (m.editedTs) {
    const ed = document.createElement('span'); ed.className = 'edited'; ed.textContent = '(edited)'; hd.append(ed);
  }
  d.append(hd);

  if (m.content) {
    const c = document.createElement('div'); c.className = 'c';
    highlight(c, m.content, q);
    d.append(c);
  }

  const atts = F.normAttachments(m.attachments);
  if (atts.length) {
    const wrap = document.createElement('div'); wrap.className = 'msg-atts';
    atts.forEach((att) => {
      const link = document.createElement('a');
      link.className = 'att-chip';
      link.href = att.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
      link.textContent = att.name + (att.size ? ` (${F.fmtBytes(att.size)})` : '');
      wrap.append(link);
    });
    d.append(wrap);
  }

  (m.embeds || []).forEach((e) => {
    if (!e || typeof e !== 'object') return;
    const text = [e.title, e.description].filter(Boolean).join(' — ');
    if (!text && !e.url) return;
    const box = document.createElement('div'); box.className = 'msg-box';
    if (e.title) { const st = document.createElement('strong'); st.textContent = e.title; box.append(st); }
    if (e.description) {
      const p = document.createElement('div'); p.textContent = e.description.slice(0, 300); box.append(p);
    }
    if (e.url) {
      const lk = document.createElement('a'); lk.href = e.url; lk.target = '_blank'; lk.rel = 'noopener noreferrer'; lk.textContent = e.url;
      box.append(lk);
    }
    d.append(box);
  });

  (m.forwards || []).forEach((f) => {
    if (!f) return;
    const box = document.createElement('div'); box.className = 'msg-box';
    const lbl = document.createElement('strong'); lbl.textContent = 'Forwarded' + (f.ts ? ', ' + new Date(f.ts).toLocaleString() : '');
    box.append(lbl);
    if (f.content) { const p = document.createElement('div'); highlight(p, f.content, q); box.append(p); }
    d.append(box);
  });

  if (m.poll && m.poll.question) {
    const box = document.createElement('div'); box.className = 'msg-box';
    const lbl = document.createElement('strong'); lbl.textContent = 'Poll: ' + m.poll.question;
    box.append(lbl);
    if (m.poll.answers && m.poll.answers.length) {
      const p = document.createElement('div');
      p.textContent = m.poll.answers.map((x) => x.text + (typeof x.count === 'number' ? ` (${x.count})` : '')).join(', ');
      box.append(p);
    }
    d.append(box);
  }

  if (m.stickers && m.stickers.length) {
    const stk = document.createElement('div'); stk.className = 'msg-stk';
    stk.textContent = 'Sticker: ' + m.stickers.join(', ');
    d.append(stk);
  }

  const rx = (m.reactions || []).map((x) => ({
    emoji: x.emoji,
    count: x.count,
    who: m.reactionUsers && m.reactionUsers[x.emoji]
  }));
  if (rx.length) {
    const wrap = document.createElement('div'); wrap.className = 'msg-rx';
    rx.forEach((x) => {
      const sp = document.createElement('span'); sp.className = 'rx-pill';
      sp.textContent = `${x.emoji} ${x.count}`;
      if (x.who && x.who.length) sp.title = x.who.join(', ');
      wrap.append(sp);
    });
    d.append(wrap);
  }

  return d;
}

function renderMsgs(scrollToBottom = false) {
  const q = $('dSearch').value.trim().toLowerCase();
  const hits = q ? openRows.filter((m) =>
    (m.content || '').toLowerCase().includes(q) ||
    (m.author || '').toLowerCase().includes(q) ||
    (m.forwards || []).some((f) => (f && f.content || '').toLowerCase().includes(q))
  ) : openRows;

  const shown = hits.slice(-showLimit);
  const nodes = [];
  if (hits.length > shown.length) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'load-older';
    const rem = hits.length - shown.length;
    more.textContent = `Load ${Math.min(300, rem)} older messages (${rem.toLocaleString()} more)`;
    more.onclick = () => {
      const prevH = $('dList').scrollHeight;
      showLimit += 300;
      renderMsgs(false);
      $('dList').scrollTop += $('dList').scrollHeight - prevH;
    };
    nodes.push(more);
  }
  shown.forEach((m) => nodes.push(buildMsgNode(m, q)));
  $('dList').replaceChildren(...nodes);

  if (q) {
    flash($('dStatus'), `${hits.length.toLocaleString()} matches${hits.length > shown.length ? `, showing newest ${shown.length}` : ''}`);
  } else if (hits.length > shown.length) {
    $('dStatus').textContent = `Showing newest ${shown.length.toLocaleString()} of ${hits.length.toLocaleString()} messages.`;
    $('dStatus').className = 'status';
  } else {
    $('dStatus').textContent = '';
  }
  if (scrollToBottom && !q) $('dList').scrollTop = $('dList').scrollHeight;
}
$('dSearch').oninput = () => { showLimit = 300; renderMsgs(false); };
$('dClose').onclick = () => {
  document.querySelector('.workspace').classList.remove('has-open');
  $('detail').hidden = true;
  $('noSelection').hidden = false;
  open = null; openRows = [];
  renderChats();
};

$('dRange').onchange = () => {
  $('customDates').hidden = $('dRange').value !== 'custom';
};

// what is missing between the first and last exported message
function rowGaps(c, rows) {
  return c.spans && c.spans.length && rows.length ? F.gapsIn(c.spans, rows[0].id, rows[rows.length - 1].id) : [];
}
function exportRows() {
  const val = $('dRange').value;
  if (val === 'custom') {
    const fromVal = $('dFrom').value, toVal = $('dTo').value;
    const fromMs = fromVal ? Date.parse(fromVal + 'T00:00:00') : NaN;
    const toMs = toVal ? Date.parse(toVal + 'T23:59:59.999') : NaN;
    const rows = F.sliceRange(openRows, { fromMs, toMs });
    return { days: 0, rows, meta: { title: open.title || open.id, fromMs, toMs, gaps: rowGaps(open, rows), channelId: open.id, guildId: open.guildId, time: settings.time } };
  }
  const days = parseInt(val, 10) || 0;
  const rows = F.sliceDays(openRows, days);
  return { days, rows, meta: { title: open.title || open.id, days, gaps: rowGaps(open, rows), channelId: open.id, guildId: open.guildId, time: settings.time } };
}
$('dDownload').onclick = () => {
  const fmt = $('dFormat').value, x = exportRows();
  if (!x.rows.length) return flash($('dStatus'), 'No messages in that range.', false);
  saveFile(F.render(fmt, x.rows, x.meta), F.filename(x.meta.title, fmt, x.days), F.FORMATS[fmt].mime);
  flash($('dStatus'), `Downloaded ${x.rows.length.toLocaleString()} messages as ${F.FORMATS[fmt].label}.`);
};
$('dCopy').onclick = async () => {
  const fmt = $('dFormat').value, x = exportRows();
  if (!x.rows.length) return flash($('dStatus'), 'No messages in that range.', false);
  try { await navigator.clipboard.writeText(F.render(fmt, x.rows, x.meta)); flash($('dStatus'), `Copied ${x.rows.length.toLocaleString()} messages.`); }
  catch (e) { flash($('dStatus'), 'Clipboard blocked. Use Download.', false); }
};
$('dMedia').onclick = async () => {
  const { days, meta: { fromMs, toMs } } = exportRows();
  const r = await send({ type: 'saveMedia', channelId: open.id, days, fromMs, toMs });
  if (!r || r.error) return flash($('dStatus'), 'Could not save media.', false);
  flash($('dStatus'), r.count || r.skipped ? `Saving ${r.count} files to Downloads/Scrollback/${r.skipped ? ` (${r.skipped} already saved)` : ''}` : 'No images or videos in this chat.', !!(r.count || r.skipped));
};
$('dDelete').onclick = async () => {
  if (!confirm(`Delete ${openRows.length.toLocaleString()} saved messages from ${label(open)}? This cannot be undone.`)) return;
  await SBDB.deleteChannel(open.id);
  $('dClose').onclick();
  loadChats();
};

// ---------- settings ----------
async function initSettings() {
  settings = ((await send({ type: 'getSettings' })) || {}).settings || {};
  for (const sel of [$('sFormat'), $('dFormat')]) for (const [k, f] of Object.entries(F.FORMATS)) sel.add(new Option(f.label, k, false, k === settings.format));
  $('sTime').value = settings.time; $('sPace').value = settings.pace; $('sMedia').checked = !!settings.mediaWithJobs;
  const save = async (patch) => { settings = (await send({ type: 'setSettings', settings: patch })).settings; flash($('sStatus'), 'Saved.'); };
  $('sFormat').onchange = () => { $('dFormat').value = $('sFormat').value; save({ format: $('sFormat').value }); };
  $('sTime').onchange = () => save({ time: $('sTime').value });
  $('sPace').onchange = () => save({ pace: $('sPace').value });
  $('sMedia').onchange = () => save({ mediaWithJobs: $('sMedia').checked });
}
async function usage() {
  try {
    const e = await navigator.storage.estimate();
    $('usage').textContent = `Using about ${(e.usage / 1048576).toFixed(1)} MB on this device.`;
  } catch (e) { $('usage').textContent = ''; }
}

// ---------- backup / restore / wipe ----------
$('backup').onclick = async () => {
  const list = await SBDB.listChannels(), out = [];
  for (const c of list) out.push({ channel: c, messages: await SBDB.getMessages(c.id) });
  const n = out.reduce((s, x) => s + x.messages.length, 0);
  saveFile(JSON.stringify({ backup: 'Scrollback', version: F.VERSION, createdAt: new Date().toISOString(), channels: out }),
    `scrollback-backup-${new Date().toISOString().slice(0, 10)}.json`, 'application/json');
  flash($('dataStatus'), `Backed up ${n.toLocaleString()} messages from ${out.length} chats.`);
};

const s = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
function cleanAttachments(a) {
  return (Array.isArray(a) ? a : []).map((u) => {
    if (typeof u === 'string') { const su = F.safeUrl(u); return su ? { url: su } : null; }
    if (!u || typeof u !== 'object') return null;
    const su = F.safeUrl(u.url); if (!su) return null;
    const out = { url: su };
    if (u.name) out.name = s(u.name, 200);
    if (typeof u.size === 'number' && u.size >= 0) out.size = u.size;
    if (u.type) out.type = s(u.type, 80);
    return out;
  }).filter(Boolean);
}
function cleanRow(r, cid) {
  if (!r || !F.isId(r.id)) return null;
  const channel_id = F.isId(r.channel_id) ? r.channel_id : cid;
  if (!F.isId(channel_id)) return null;
  const rep = r.replyTo && typeof r.replyTo === 'object' && F.isId(r.replyTo.id)
    ? { id: r.replyTo.id, author: s(r.replyTo.author, 100) || undefined, content: s(r.replyTo.content, 4000), attachments: cleanAttachments(r.replyTo.attachments), unavailable: !!r.replyTo.unavailable } : null;
  const row = {
    id: r.id, channel_id, type: Number(r.type) || 0, author: s(r.author, 100) || 'unknown', authorId: F.isId(r.authorId) ? r.authorId : null,
    bot: !!r.bot, ts: s(r.ts, 40) || null, editedTs: s(r.editedTs, 40) || null, content: s(r.content, 8000), attachments: cleanAttachments(r.attachments),
    embeds: (Array.isArray(r.embeds) ? r.embeds : []).slice(0, 10).map((e) => ({ type: s(e && e.type, 20) || null, title: s(e && e.title, 500) || null, description: s(e && e.description, 4000) || null, url: F.safeUrl(e && e.url) })),
    stickers: (Array.isArray(r.stickers) ? r.stickers : []).map((x) => s(x, 100)).filter(Boolean),
    reactions: (Array.isArray(r.reactions) ? r.reactions : []).map((x) => ({ emoji: s(x && x.emoji, 100), count: Number(x && x.count) || 0 })),
    reactionUsers: r.reactionUsers && typeof r.reactionUsers === 'object' ? Object.fromEntries(Object.entries(r.reactionUsers).slice(0, 50).map(([k, v]) => [s(k, 100), (Array.isArray(v) ? v : []).slice(0, 100).map((x) => s(x, 100))])) : undefined,
    replyTo: rep
  };
  if (Array.isArray(r.forwards) && r.forwards.length) {
    row.forwards = r.forwards.slice(0, 5).map((f) => ({
      ts: s(f && f.ts, 40) || null,
      content: s(f && f.content, 8000),
      attachments: cleanAttachments(f && f.attachments)
    }));
  }
  if (r.poll && typeof r.poll === 'object' && r.poll.question) {
    row.poll = {
      question: s(r.poll.question, 400),
      answers: (Array.isArray(r.poll.answers) ? r.poll.answers : []).slice(0, 20).map((a) => ({
        text: s(a && a.text, 200),
        count: typeof (a && a.count) === 'number' ? a.count : undefined
      })).filter((a) => a.text)
    };
  }
  return row;
}
$('restore').onchange = async (ev) => {
  const file = ev.target.files[0]; ev.target.value = '';
  if (!file) return;
  let data;
  try { data = JSON.parse(await file.text()); } catch (e) { return flash($('dataStatus'), 'That file is not valid JSON.', false); }
  // full backup, server JSON export, or single-chat JSON export
  const groups = (data && (data.backup === 'Scrollback' || data.exporter === 'Scrollback') && Array.isArray(data.channels)) ? data.channels
    : data && data.exporter === 'Scrollback' && Array.isArray(data.messages) ? [{ channel: data.channel || {}, messages: data.messages }] : null;
  if (!groups) return flash($('dataStatus'), 'Not a Scrollback backup or JSON export.', false);
  let n = 0;
  for (const g of groups) {
    const ch = g.channel || {}, cid = F.isId(ch.id) ? ch.id : null;
    const rows = (g.messages || []).map((r) => cleanRow(r, cid)).filter(Boolean);
    for (let i = 0; i < rows.length; i += 1000) await SBDB.putMessages(rows.slice(i, i + 1000));
    const target = cid || (rows[0] && rows[0].channel_id);
    if (target) await SBDB.patchChannel(target, { title: s(ch.title, 120) || null, guildId: F.isId(ch.guildId) ? ch.guildId : null, guildName: s(ch.guildName, 120) || null, reachedStart: ch.reachedStart === true || undefined });
    const idOrStart = (v) => v === '0' || F.isId(v);
    if (target) for (const sp of (Array.isArray(ch.spans) ? ch.spans : []).slice(0, 1000)) {
      if (sp && idOrStart(sp.lo) && idOrStart(sp.hi) && F.cmpId(sp.lo, sp.hi) <= 0) await SBDB.addSpan(target, { lo: sp.lo, hi: sp.hi });
    }
    n += rows.length;
  }
  flash($('dataStatus'), `Restored ${n.toLocaleString()} messages.`);
  loadChats(); usage();
};
$('wipe').onclick = async () => {
  if (!confirm('Delete every saved message, chat and media record? This cannot be undone.')) return;
  await SBDB.wipe();
  flash($('dataStatus'), 'All Scrollback data deleted.');
  $('dClose').onclick(); loadChats(); usage();
};

// ---------- boot ----------
(async () => {
  $('ver').textContent = 'Version ' + chrome.runtime.getManifest().version + '.';
  $('openGuide').onclick = () => chrome.tabs.create({ url: chrome.runtime.getURL('welcome/welcome.html') });
  const p = new URLSearchParams(location.search);
  if (p.has('welcome')) $('welcome').hidden = false;
  $('dismissWelcome').onclick = () => { $('welcome').hidden = true; history.replaceState(null, '', location.pathname); };
  await initSettings();
  await loadChats();
})();
