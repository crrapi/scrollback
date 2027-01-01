// What a history job does when Discord misbehaves. Same fake client as e2e.js,
// with its loader jammed, its requests failing, or the user wandering off.
// Run: npm run test:trouble   Groups run side by side, each in its own browser.
// ONLY=jam runs just the cases whose name contains "jam".
const fs = require('fs');
const { spawn } = require('child_process');
const GROUPS = ['jam:', 'net:', 'user:', 'other:'];
if (!process.env.ONLY) {
  Promise.all(GROUPS.map((g) => new Promise((res) => {
    let out = '';
    const p = spawn(process.execPath, [__filename], { env: { ...process.env, ONLY: g } });
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
    p.on('close', (code) => { console.log(out); res(code); });
  }))).then((codes) => process.exit(codes.some(Boolean) ? 1 : 0));
  return;
}
const { launch, DATA, NOW, DAY, faults, makeChannel, sf } = require('./harness');

const GEN = '222222222222222222', URL_GEN = 'https://discord.com/channels/111111111111111111/' + GEN;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const ok = (cond, msg) => { console.log((cond ? '  PASS ' : '  FAIL ') + msg); if (!cond) fails++; };

(async () => {
  const { ctx, sw, extId, errors } = await launch();
  const lib = await ctx.newPage();
  await lib.goto(`chrome-extension://${extId}/library/library.html`);
  const tell = (msg) => lib.evaluate(async (msg) => {
    const [t] = await chrome.tabs.query({ url: 'https://discord.com/*' });
    return chrome.tabs.sendMessage(t.id, msg);
  }, msg);
  const expected = (days) => DATA[GEN].filter((m) => Date.parse(m.timestamp) >= Date.now() - days * DAY).length;
  const count = (t) => (t.match(/^\[/gm) || []).length;
  let page;

  // fresh page and empty store for each case
  async function run(name, { days = 60, url = URL_GEN, setup, during, patience } = {}) {
    if (process.env.ONLY && !name.includes(process.env.ONLY)) return null;
    console.log(name);
    faults.length = 0;
    DATA[GEN] = makeChannel(GEN, 600, 5 * 3600e3);
    await sw.evaluate(() => SBDB.wipe());
    if (page) await page.close();
    page = await ctx.newPage();
    await page.goto(url); await sleep(1300);
    if (setup) await setup();
    const files = [], notes = new Set(), states = new Set(), t0 = Date.now();
    page.on('download', (d) => files.push(d));
    const first = await tell({ type: 'job', scope: 'channel', days, patience });
    let st;
    for (let i = 0; i < 900; i++) {
      st = await tell({ type: 'jobStatus' });
      if (!st.running) break;
      if (st.view.note) notes.add(st.view.note);
      states.add(st.view.state);
      if (during) await during(st);
      await sleep(150);
    }
    await sleep(300);
    const text = files[0] ? fs.readFileSync(await files[0].path(), 'utf8') : '';
    return { first, last: st.last, files, text, n: count(text), name: files[0] ? files[0].suggestedFilename() : '', notes: [...notes].join(' | '), states, secs: Math.round((Date.now() - t0) / 1000) };
  }
  const jam = (kind, after) => () => page.evaluate(([k, a]) => { window.__jamKind = k; window.__jamAfter = a; }, [kind, after]);
  const whole = (r, days = 60) => ok(r.last.state === 'done' && Math.abs(r.n - expected(days)) <= 1 && !/INCOMPLETE/.test(r.text), `whole range saved: ${r.n}/${expected(days)} in ${r.secs}s`);
  let r;

  if ((r = await run('jam: loader ignores the top until re-armed', { setup: jam('rearm', 3) }))) whole(r);

  if ((r = await run('jam: loader only recovers when the list restarts', { setup: jam('restart', 6), patience: 3 }))) {
    whole(r); ok(/Restarting/.test(r.notes), 'said what it was doing: ' + r.notes);
  }

  if ((r = await run('jam: loader is dead for good', { setup: jam('dead', 4), patience: 3 }))) {
    ok(r.last.state === 'partial' && /part of/.test(r.last.title) && r.last.again, `reported as partial, with Keep going: ${r.last.title}; ${r.last.line}; ${r.last.note}`);
    ok(r.n > 0 && r.n < expected(60) && /-partial-/.test(r.name) && /INCOMPLETE: messages may be missing from/.test(r.text), `file says it is incomplete: ${r.n} msgs, ${r.name}`);
    const grey = await page.evaluate(() => { const s = document.getElementById('sc'); return s.scrollTop >= s.querySelector('.wrapper').offsetHeight; });
    ok(grey, 'chat is not left sitting on the grey rows');
    // Discord recovers; running it again finishes the job
    await page.evaluate(() => { window.__jam = null; });
    const dl = page.waitForEvent('download', { timeout: 60e3 });
    await tell({ type: 'job', scope: 'channel', days: 60 });
    const t2 = fs.readFileSync(await (await dl).path(), 'utf8');
    ok(Math.abs(count(t2) - expected(60)) <= 1 && !/INCOMPLETE/.test(t2), `keep going completes it: ${count(t2)}/${expected(60)}`);
  }

  if ((r = await run('net: rate limited, server error, dropped connection', {
    setup: async () => { faults.push({}, { status: 429, body: { retry_after: 2.5 } }, {}, { status: 500 }, { abort: true }); }
  }))) { whole(r); ok(/slow down/.test(r.notes), 'said it was rate limited: ' + r.notes); }

  if ((r = await run('net: one page takes 9 seconds', { setup: async () => { faults.push({}, { delay: 9000 }); } }))) {
    whole(r); ok(/Waiting for Discord/.test(r.notes), 'said it was waiting: ' + r.notes);
  }

  if ((r = await run('net: offline for a while', { during: (() => { let i = 0; return async () => { i++; if (i === 4) await ctx.setOffline(true); if (i === 24) await ctx.setOffline(false); }; })() }))) {
    whole(r); ok(/offline/.test(r.notes), 'said it was offline: ' + r.notes);
  }

  if ((r = await run('user: opens another chat, then comes back', {
    during: (() => { let i = 0; return async () => { i++; if (i === 8) await page.click('nav a >> text=random'); if (i === 30) await page.click('nav a >> text=general'); }; })()
  }))) { whole(r); ok(/another chat/.test(r.notes) && /general/.test(r.name), 'paused and saved the right chat: ' + r.notes); }

  if ((r = await run('user: presses stop', { days: 0, during: (() => { let i = 0; return async () => { if (++i === 15) await tell({ type: 'jobStop' }); }; })() }))) {
    ok(r.last.state === 'partial' && r.n > 30 && r.n < 600 && /-partial-/.test(r.name), `stop saves what loaded and says so: ${r.n} msgs, ${r.last.note}`);
  }

  if ((r = await run('other: start: opened from a link to an old message', { url: URL_GEN + '/' + DATA[GEN][200].id }))) whole(r);

  // The cutoff must still end the job when something arrives live meanwhile.
  const liveMsg = () => ({ id: sf(Date.now(), 77), channel_id: GEN, type: 0, content: 'live one', timestamp: new Date().toISOString(), author: { id: '555555555555555555', username: 'zed' }, attachments: [], embeds: [], reactions: [] });
  if ((r = await run('other: live: a message arrives before the job', { days: 30, setup: async () => { const m = liveMsg(); DATA[GEN].unshift(m); await page.evaluate((m) => window.__live(m), m); } }))) {
    whole(r, 30); ok(/live one/.test(r.text), 'the live message is in the file');
  }

  if ((r = await run('other: store: a page that fails to save is not called complete', {
    setup: () => sw.evaluate(() => { const put = SBDB.putMessages; let n = 0; SBDB.putMessages = (rows) => (++n === 2 ? Promise.reject(new Error('disk full')) : put(rows)); self.__put = put; })
  }))) {
    await sw.evaluate(() => { SBDB.putMessages = self.__put; });
    ok(r.last.state === 'partial' && r.last.again, 'the card does not call it done: ' + r.last.title + '; ' + r.last.note);
    ok(/INCOMPLETE/.test(r.text), 'the hole is reported: ' + (r.text.match(/# INCOMPLETE.*/) || [''])[0]);
  }

  ok(errors.length === 0, 'no page errors ' + errors.join(' | '));
  await ctx.close();
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
