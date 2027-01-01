/* popup.js — current-chat status, quick exports, media queue and job launch. */

const $ = (id) => document.getElementById(id);
let tabId = null, here = { channelId: null, guildId: null, title: null, guildName: null }, channel = null, settings = {};
let jobScope = 'channel', mediaPoll = null, jobPoll = null, wasRunning = false;

const send = (msg) => new Promise((res) => chrome.runtime.sendMessage(msg, (r) => { void chrome.runtime.lastError; res(r || null); }));
const sendTab = (msg) => new Promise((res) => chrome.tabs.sendMessage(tabId, msg, (r) => { void chrome.runtime.lastError; res(r || null); }));
const DISCORD = /^https:\/\/(ptb\.|canary\.)?discord\.com\//;

function status(text, ok = true) {
  const s = $('status'); s.textContent = text; s.className = 'status ' + (ok ? 'ok' : 'bad');
  if (text) setTimeout(() => { if (s.textContent === text) s.textContent = ''; }, 4500);
}
const title = () => (channel && channel.title) || here.title || here.channelId;
const meta = (rows) => ({
  title: title(), channelId: here.channelId, guildId: here.guildId, time: settings.time,
  gaps: channel && channel.spans && channel.spans.length && rows.length ? SBFormat.gapsIn(channel.spans, rows[0].id, rows[rows.length - 1].id) : []
});

function downloadText(text, fmt, days) {
  const url = URL.createObjectURL(new Blob([text], { type: SBFormat.FORMATS[fmt].mime }));
  chrome.downloads.download({ url, filename: SBFormat.filename(title(), fmt, days), saveAs: false, conflictAction: 'uniquify' }, () => {
    void chrome.runtime.lastError;
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  });
}
async function copy(text, label) {
  try { await navigator.clipboard.writeText(text); status(`Copied ${label}.`); }
  catch (e) { status('Clipboard blocked. Use Download.', false); }
}
async function savedRows() { const r = await send({ type: 'rows', channelId: here.channelId }); return (r && r.rows) || []; }

async function refreshFooter() {
  const all = await send({ type: 'channels' });
  const list = ((all && all.channels) || []).filter((x) => x.count > 0);
  $('total').textContent = list.reduce((s, x) => s + (x.count || 0), 0).toLocaleString();
  $('chans').textContent = `${list.length.toLocaleString()} ${list.length === 1 ? 'chat' : 'chats'}`;
}

async function refreshMedia() {
  const st = await send({ type: 'mediaStatus' });
  if (st && st.active) {
    $('saveMedia').textContent = `Saving media (${st.done}/${st.total}${st.failed ? `, ${st.failed} failed` : ''})…`;
    $('saveMedia').disabled = true;
    $('cancelMedia').hidden = false;
    if (!mediaPoll) mediaPoll = setInterval(refreshMedia, 1000);
    return;
  }
  if (mediaPoll) { clearInterval(mediaPoll); mediaPoll = null; }
  $('cancelMedia').hidden = true;
  if (!here.channelId) return;
  const mc = await send({ type: 'mediaCount', channelId: here.channelId, days: 0 });
  const total = (mc && mc.total) || 0;
  const unsaved = (mc && mc.unsaved) || 0;
  if (!total) {
    $('saveMedia').textContent = 'No media in saved messages';
    $('saveMedia').disabled = true;
  } else if (!unsaved) {
    $('saveMedia').textContent = `All ${total} media files saved`;
    $('saveMedia').disabled = true;
  } else {
    $('saveMedia').textContent = `Save media (${unsaved} ${unsaved === 1 ? 'file' : 'files'})`;
    $('saveMedia').disabled = false;
  }
}

async function refresh() {
  const [c] = await Promise.all([send({ type: 'channel', channelId: here.channelId }), refreshFooter()]);
  channel = c && c.channel;
  const n = (channel && channel.count) || 0;
  $('count').textContent = n.toLocaleString();

  const rawTitle = title();
  $('where').textContent = rawTitle ? (here.guildId ? '#' : '@') + rawTitle : `Chat ${here.channelId}`;
  const gName = (channel && channel.guildName) || here.guildName;
  if (here.guildId && gName) {
    $('guild').textContent = gName;
    $('guild').hidden = false;
  } else {
    $('guild').hidden = true;
  }

  const cov = n > 0 ? SBFormat.spanSummary(channel && channel.spans, channel && channel.reachedStart) : null;
  $('span').textContent = n && channel.oldestId
    ? `${SBFormat.day(SBFormat.msFromSnowflake(channel.oldestId))} – ${SBFormat.day(SBFormat.msFromSnowflake(channel.newestId))}${cov ? ' (' + cov.label.toLowerCase() + ')' : ''}`
    : 'Scroll the chat, or pick a range below.';

  await refreshJob();
  await refreshMedia();
}

// Live job progress, or how the last one ended if it needs attention
async function refreshJob() {
  const st = await sendTab({ type: 'jobStatus' });
  const running = !!(st && st.running);
  const last = st && st.last && st.last.state !== 'done' && Date.now() - st.last.at < 30 * 60e3 ? st.last : null;
  const v = running ? st.view : last;
  const box = $('jobBox');
  box.hidden = !v;
  document.querySelectorAll('.seg button, #scopeSwitch button').forEach((b) => { b.disabled = running; });
  if (v) {
    const known = running && typeof v.frac === 'number', pct = known ? Math.floor(v.frac * 100) : null;
    box.className = `job ${v.state || 'busy'}${running && !known ? ' unknown' : ''}`;
    $('jobTitle').textContent = v.title || '';
    $('jobPct').textContent = known ? pct + '%' : '';
    $('jobTrack').hidden = !running;
    if (known) { $('jobFill').style.transform = `scaleX(${Math.max(0.01, v.frac)})`; $('jobTrack').setAttribute('aria-valuenow', pct); }
    else { $('jobFill').style.transform = ''; $('jobTrack').removeAttribute('aria-valuenow'); }
    $('jobLine').textContent = v.line || '';
    $('jobNote').textContent = v.note || '';
    $('stop').hidden = !running;
    $('again').hidden = running || !v.again;
    $('again').onclick = () => runJob(v.again.scope, v.again.days);
  }
  if (!jobPoll) jobPoll = setInterval(refreshJob, 800);
  if (wasRunning && !running) { // just ended: new counts, and a result to copy
    wasRunning = false;
    if (st && st.last && st.last.state === 'done') status(st.last.title + '.');
    await refresh(); await initLastResult();
  }
  wasRunning = running;
}

async function runJob(scope, days) {
  const r = await sendTab({ type: 'job', scope, days });
  if (!r) return status('Reload the Discord tab, then try again.', false);
  if (r.busy) return status('A job is already running in this tab.', false);
  if (r.instant) {
    const label = days > 0 ? `last ${days} days` : 'full history';
    if (!r.count) return status(`No messages in the ${label}.`, false);
    status(`Already saved. Downloaded ${r.count.toLocaleString()} messages (${label})` + (r.media ? ` and ${r.media} media files.` : '.') +
      (r.newer ? ` ${r.newer} newer came in since this page loaded; reload Discord to include them.` : ''));
    await initLastResult();
    if (r.media) refreshMedia();
    return;
  }
  await refreshJob();
}

async function initLastResult() {
  const r = await send({ type: 'getResult' });
  const res = r && r.result;
  if (!res || !res.text) return;
  $('lastRow').hidden = false;
  $('copyLast').textContent = `Copy last: ${res.title}`;
  $('copyLast').onclick = () => copy(res.text, res.title);
}

document.addEventListener('DOMContentLoaded', async () => {
  const openLib = () => chrome.runtime.openOptionsPage();
  $('openLib').onclick = openLib;
  $('openLibOff').onclick = openLib;
  $('openDiscord').onclick = () => chrome.tabs.create({ url: 'https://discord.com/channels/@me' });

  settings = ((await send({ type: 'getSettings' })) || {}).settings || {};
  const sel = $('format');
  for (const [k, f] of Object.entries(SBFormat.FORMATS)) sel.add(new Option(f.label, k, false, k === settings.format));
  sel.onchange = async () => { settings = (await send({ type: 'setSettings', settings: { format: sel.value } })).settings; };

  await refreshFooter();

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tab && tab.id;
  if (!tab || !DISCORD.test(tab.url || '')) {
    $('off').hidden = false;
    return;
  }
  here = SBFormat.parseLocation(new URL(tab.url).pathname);
  if (!here.channelId) {
    $('offMsg').textContent = 'Open a channel or DM in this Discord tab to start capturing.';
    $('openDiscord').hidden = true;
    $('off').hidden = false;
    return;
  }
  const live = await sendTab({ type: 'whereAmI' });
  if (!live) {
    $('offMsg').textContent = 'Reload this Discord tab once so Scrollback can connect and start capturing.';
    $('openDiscord').textContent = 'Reload tab';
    $('openDiscord').onclick = () => { chrome.tabs.reload(tabId); window.close(); };
    $('off').hidden = false;
    return;
  }
  here.title = live.title;
  here.guildName = live.guildName;
  $('main').hidden = false;
  $('scopeSwitch').hidden = !here.guildId;

  document.querySelectorAll('#scopeSwitch button').forEach((b) => {
    b.onclick = () => {
      jobScope = b.dataset.pick;
      document.querySelectorAll('#scopeSwitch button').forEach((x) => x.classList.toggle('on', x === b));
    };
  });

  await refresh();
  await initLastResult();

  $('copy').onclick = async () => {
    const rows = await savedRows();
    if (!rows.length) return status('Nothing saved yet. Scroll the chat first.', false);
    const fmt = sel.value;
    copy(SBFormat.render(fmt, rows, meta(rows)), `${rows.length.toLocaleString()} messages as ${SBFormat.FORMATS[fmt].label}`);
  };
  $('download').onclick = async () => {
    const rows = await savedRows();
    if (!rows.length) return status('Nothing saved yet.', false);
    const fmt = sel.value;
    downloadText(SBFormat.render(fmt, rows, meta(rows)), fmt, 0);
    status(`Downloaded ${rows.length.toLocaleString()} messages as ${SBFormat.FORMATS[fmt].label}.`);
  };
  $('saveMedia').onclick = async () => {
    const r = await send({ type: 'saveMedia', channelId: here.channelId });
    if (!r || r.error) return status('Could not start media download.', false);
    if (!r.count && !r.skipped) return status('No media in saved messages.', false);
    status(`Saving ${r.count} files to Downloads/Scrollback/` + (r.skipped ? ` (${r.skipped} already saved)` : ''));
    refreshMedia();
  };
  $('cancelMedia').onclick = async () => {
    await send({ type: 'cancelMedia' });
    status('Media download cancelled.');
    refreshMedia();
  };
  $('stop').onclick = async () => { await sendTab({ type: 'jobStop' }); refreshJob(); };

  document.querySelectorAll('.seg button').forEach((btn) => {
    btn.onclick = () => runJob(here.guildId ? jobScope : 'channel', parseInt(btn.dataset.days, 10));
  });
});
