// node --test test/  (no dependencies)
const test = require('node:test');
const assert = require('node:assert');
require('../src/format.js');
const F = globalThis.SBFormat;

const row = (id, extra = {}) => Object.assign({ id, channel_id: '222222222222222222', author: 'ann', ts: new Date(F.msFromSnowflake(id)).toISOString(), content: 'hi', attachments: [], embeds: [], reactions: [] }, extra);

test('snowflake round trip', () => {
  const ms = Date.UTC(2026, 0, 2, 3, 4, 5);
  assert.strictEqual(F.msFromSnowflake(F.snowflakeForMs(ms)), ms);
});

test('sortKey keeps numeric order as string order', () => {
  const ids = ['99999999999999999', '100000000000000000', '1234567890123456789'];
  const sorted = ids.slice().sort((a, b) => F.sortKey(a) < F.sortKey(b) ? -1 : 1);
  assert.deepStrictEqual(sorted, ids);
});

test('parseLocation', () => {
  assert.deepStrictEqual(F.parseLocation('/channels/@me/123456789012345678'), { guildId: null, channelId: '123456789012345678' });
  assert.deepStrictEqual(F.parseLocation('/channels/111111111111111111/222222222222222222'), { guildId: '111111111111111111', channelId: '222222222222222222' });
  // a message link must not be read as a channel
  assert.deepStrictEqual(F.parseLocation('/channels/111111111111111111/222222222222222222/333333333333333333'), { guildId: '111111111111111111', channelId: '222222222222222222' });
  assert.deepStrictEqual(F.parseLocation('/channels/111111111111111111/222222222222222222/threads/444444444444444444'), { guildId: '111111111111111111', channelId: '444444444444444444' });
  assert.deepStrictEqual(F.parseLocation('/app'), { guildId: null, channelId: null });
});

test('sliceDays and isCoveredBack', () => {
  const old = row(F.snowflakeForMs(Date.now() - 40 * 864e5)), fresh = row(F.snowflakeForMs(Date.now() - 864e5));
  assert.strictEqual(F.sliceDays([old, fresh], 30).length, 1);
  assert.strictEqual(F.sliceDays([old, fresh], 0).length, 2);
  assert.strictEqual(F.isCoveredBack([old, fresh], 30), true);
  assert.strictEqual(F.isCoveredBack([fresh], 30), false);
  assert.strictEqual(F.isCoveredBack([fresh], 30, { reachedStart: true }), true);
});

test('html export escapes content and drops unsafe links', () => {
  const r = row(F.snowflakeForMs(Date.now()), {
    author: '<b>x</b>', content: '<img src=x onerror=alert(1)>',
    attachments: ['javascript:alert(1)', 'https://cdn.discordapp.com/a/b/pic.png?ex=1'],
    embeds: [{ title: 't', url: 'javascript:alert(2)' }]
  });
  const h = F.html([r], { title: '"><script>' });
  assert.ok(!h.includes('<img src=x'));
  assert.ok(!h.includes('javascript:'));
  assert.ok(!h.includes('<script>'));
  assert.ok(h.includes('https://cdn.discordapp.com/a/b/pic.png'));
});

test('csv neutralises formulas and quotes', () => {
  const r = row(F.snowflakeForMs(Date.now()), { content: '=HYPERLINK("http://x")', author: 'a,b' });
  const c = F.csv([r]);
  assert.ok(c.includes(`"'=HYPERLINK(""http://x"")"`));
  assert.ok(c.includes('"a,b"'));
});

test('text export shows replies, reactions and who reacted', () => {
  const r = row(F.snowflakeForMs(Date.now()), {
    replyTo: { id: '1', author: 'bob', content: 'q' },
    reactions: [{ emoji: '🔥', count: 2 }], reactionUsers: { '🔥': ['ann', 'bob'] }
  });
  const t = F.text([r], { title: 'gen' });
  assert.match(t, /↳ reply to bob: q/);
  assert.match(t, /🔥×2 \(ann, bob\)/);
});

test('every format renders', () => {
  const rows = [row(F.snowflakeForMs(Date.now()))];
  for (const k of Object.keys(F.FORMATS)) assert.ok(F.render(k, rows, { title: 'x' }).length > 10, k);
  JSON.parse(F.json(rows, { title: 'x' }));
});

test('filename is safe', () => {
  const n = F.filename('../../etc/passwd 😀 #general', 'md', 30);
  assert.ok(!n.includes('/'));
  assert.match(n, /-30d-.*\.md$/);
});

test('spans merge when they overlap or touch, and stay apart otherwise', () => {
  let s = F.mergeSpan([], { lo: '100', hi: '200' });
  s = F.mergeSpan(s, { lo: '300', hi: '400' });
  assert.deepStrictEqual(s, [{ lo: '100', hi: '200' }, { lo: '300', hi: '400' }]);
  s = F.mergeSpan(s, { lo: '200', hi: '300' }); // touches both ends
  assert.deepStrictEqual(s, [{ lo: '100', hi: '400' }]);
  s = F.mergeSpan(s, { lo: '0', hi: '150' });   // reaches the channel start
  assert.deepStrictEqual(s, [{ lo: '0', hi: '400' }]);
  // ids of different lengths compare as numbers, not strings
  s = F.mergeSpan([{ lo: '99999999999999999', hi: '100000000000000005' }], { lo: '100000000000000005', hi: '1000000000000000000' });
  assert.strictEqual(s.length, 1);
});

test('spanCovers needs one gap-free span from the newest id back to the cutoff', () => {
  const spans = [{ lo: '100', hi: '200' }, { lo: '300', hi: '400' }];
  assert.strictEqual(F.spanCovers(spans, '400', '300'), true);
  assert.strictEqual(F.spanCovers(spans, '400', '250'), false); // gap 200..300
  assert.strictEqual(F.spanCovers(spans, '450', '300'), false); // newest not saved
  assert.strictEqual(F.spanCovers([{ lo: '0', hi: '400' }], '400', '0'), true);
  assert.strictEqual(F.cutoffId(0), '0');
  assert.ok(F.cmpId(F.cutoffId(30), F.snowflakeForMs(Date.now())) < 0);
});

test('renderServer outputs valid single HTML, JSON, CSV, MD and TXT', () => {
  const r1 = row(F.snowflakeForMs(Date.now() - 2000), { content: 'hello general' });
  const r2 = row(F.snowflakeForMs(Date.now() - 1000), { channel_id: '333333333333333333', content: 'hello random' });
  const chans = [
    { id: '222222222222222222', title: 'general', rows: [r1] },
    { id: '333333333333333333', title: 'random', rows: [r2] }
  ];
  const html = F.renderServer('html', chans, { guildId: '111111111111111111', guildName: 'My Server' });
  assert.strictEqual((html.match(/<!doctype html>/gi) || []).length, 1);
  assert.ok(html.includes('href="#ch-0"') && html.includes('href="#ch-1"'));
  assert.ok(html.includes('hello general') && html.includes('hello random'));

  const j = JSON.parse(F.renderServer('json', chans, { guildId: '111111111111111111', guildName: 'My Server' }));
  assert.strictEqual(j.count, 2);
  assert.strictEqual(j.channels.length, 2);

  const c = F.renderServer('csv', chans, { guildName: 'My Server' });
  assert.ok(c.includes('channel_id,channel_name,id,'));
  assert.ok(c.includes('222222222222222222,general,'));
  assert.ok(c.includes('333333333333333333,random,'));

  const md = F.renderServer('md', chans, { guildName: 'My Server' });
  assert.ok(md.includes('## #general') && md.includes('## #random'));
});

test('forwards, polls, stickers, reactionUsers and rich media render across formats', () => {
  const r = row(F.snowflakeForMs(Date.now()), {
    content: '',
    attachments: [
      { url: 'https://cdn.discordapp.com/a/1/photo.avif', name: 'photo.avif', size: 2048 },
      { url: 'https://cdn.discordapp.com/a/1/clip.mp4', name: 'clip.mp4', size: 500000 },
      'https://cdn.discordapp.com/a/1/voice.ogg'
    ],
    forwards: [{ ts: '2026-10-01T00:00:00Z', content: 'forwarded note', attachments: [] }],
    poll: { question: 'Lunch?', answers: [{ text: 'Pizza', count: 4 }, { text: 'Sushi', count: 2 }] },
    stickers: ['wave'],
    reactions: [{ emoji: '👍', count: 2 }],
    reactionUsers: { '👍': ['ann', 'bob'] }
  });
  const txt = F.text([r], { title: 'gen' });
  assert.ok(txt.includes('forwarded note') && txt.includes('Lunch?') && txt.includes('Pizza (4)'));
  const md = F.markdown([r], { title: 'gen' });
  assert.ok(md.includes('Forwarded') && md.includes('Poll:') && md.includes('Sticker: wave') && md.includes('(ann, bob)'));
  const html = F.html([r], { title: 'gen' });
  assert.ok(html.includes('<img loading="lazy" src="https://cdn.discordapp.com/a/1/photo.avif"'));
  assert.ok(html.includes('<video controls preload="metadata" src="https://cdn.discordapp.com/a/1/clip.mp4"'));
  assert.ok(html.includes('<audio controls preload="metadata" src="https://cdn.discordapp.com/a/1/voice.ogg"'));
  assert.ok(html.includes('forwarded note') && html.includes('Lunch?'));
  const csv = F.csv([r]);
  assert.ok(csv.includes('wave') && csv.includes('forwarded note'));
});

test('spanSummary and sliceRange', () => {
  assert.strictEqual(F.spanSummary([{ lo: '0', hi: '500' }], true).status, 'complete');
  assert.strictEqual(F.spanSummary([{ lo: '100', hi: '500' }], false).status, 'continuous');
  assert.strictEqual(F.spanSummary([{ lo: '100', hi: '200' }, { lo: '300', hi: '500' }], false).gaps, 1);

  const a = row(F.snowflakeForMs(Date.UTC(2026, 5, 1)));
  const b = row(F.snowflakeForMs(Date.UTC(2026, 5, 15)));
  const c = row(F.snowflakeForMs(Date.UTC(2026, 5, 30)));
  const sliced = F.sliceRange([a, b, c], { fromMs: Date.UTC(2026, 5, 10), toMs: Date.UTC(2026, 5, 20) });
  assert.strictEqual(sliced.length, 1);
  assert.strictEqual(sliced[0].id, b.id);
});

test('gapsIn finds the uncovered stretches and exports say so', () => {
  const spans = [{ lo: '300', hi: '400' }, { lo: '100', hi: '200' }];
  assert.deepStrictEqual(F.gapsIn(spans, '100', '400'), [{ lo: '200', hi: '300' }]);
  assert.deepStrictEqual(F.gapsIn(spans, '0', '450'), [{ lo: '0', hi: '100' }, { lo: '200', hi: '300' }, { lo: '400', hi: '450' }]);
  assert.deepStrictEqual(F.gapsIn([{ lo: '0', hi: '400' }], '0', '400'), []);
  assert.deepStrictEqual(F.gapsIn([], '5', '5'), []);

  const a = F.snowflakeForMs(Date.UTC(2026, 9, 3)), b = F.snowflakeForMs(Date.UTC(2026, 10, 15));
  const rows = [row(F.snowflakeForMs(Date.UTC(2026, 11, 1)))], meta = { title: 'x', days: 90, gaps: [{ lo: a, hi: b }] };
  const note = 'INCOMPLETE: messages may be missing from 2026-10-03 to 2026-11-15';
  for (const k of ['txt', 'md', 'html']) {
    assert.ok(F.render(k, rows, meta).includes(note), k);
    assert.ok(!F.render(k, rows, { title: 'x' }).includes('INCOMPLETE'), k + ' without gaps');
  }
  assert.strictEqual(JSON.parse(F.json(rows, meta)).gaps[0].to, '2026-11-15T00:00:00.000Z');
  assert.match(F.renderServer('txt', [{ id: '1', title: 'gen', rows, gaps: meta.gaps }], {}), /INCOMPLETE/);
  assert.match(F.filename('x', 'txt', 90, true), /-90d-partial-/);
});
