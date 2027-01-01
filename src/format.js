/*
 * format.js — shared by the content script, the service worker, the popup and
 * the library page. Single source of truth for snowflake math, URL parsing,
 * time-window slicing, span coverage and every exporter. Exposes self.SBFormat.
 */
(function (root) {
  var DISCORD_EPOCH = 1420070400000;
  var VERSION = '2.2.0';

  // ---------- snowflakes ----------
  var SNOWFLAKE = /^\d{15,21}$/;
  function isId(id) { return typeof id === 'string' && SNOWFLAKE.test(id); }
  function sortKey(id) { return String(id).padStart(21, '0'); }
  function snowflakeForMs(ms) {
    return ((BigInt(Math.floor(ms)) - BigInt(DISCORD_EPOCH)) << 22n).toString();
  }
  function msFromSnowflake(id) {
    try { return Number((BigInt(id) >> 22n) + BigInt(DISCORD_EPOCH)); } catch (e) { return NaN; }
  }
  function cmpId(a, b) { a = BigInt(a); b = BigInt(b); return a < b ? -1 : a > b ? 1 : 0; }
  function cutoffMs(days, now) { return days > 0 ? (now || Date.now()) - days * 86400000 : -Infinity; }
  function cutoffId(days, now) { return days > 0 ? snowflakeForMs(cutoffMs(days, now)) : '0'; }

  // ---------- gap-free spans ----------
  function mergeSpan(spans, s) {
    var lo = s.lo, hi = s.hi, out = [];
    (spans || []).forEach(function (x) {
      if (cmpId(x.lo, hi) <= 0 && cmpId(lo, x.hi) <= 0) {
        if (cmpId(x.lo, lo) < 0) lo = x.lo;
        if (cmpId(x.hi, hi) > 0) hi = x.hi;
      } else out.push(x);
    });
    out.push({ lo: lo, hi: hi });
    return out.sort(function (a, b) { return cmpId(a.lo, b.lo); });
  }
  function spanAt(spans, id) {
    if (!id) return null;
    for (var i = 0; i < (spans || []).length; i++) {
      var x = spans[i];
      if (cmpId(x.lo, id) <= 0 && cmpId(id, x.hi) <= 0) return x;
    }
    return null;
  }
  function spanCovers(spans, fromId, toId) {
    var x = spanAt(spans, fromId);
    return !!x && cmpId(x.lo, toId) <= 0;
  }
  // the stretches of [lo, hi] that no span covers, oldest first
  function gapsIn(spans, lo, hi) {
    var out = [], at = lo;
    if (cmpId(lo, hi) >= 0) return out;
    (spans || []).slice().sort(function (a, b) { return cmpId(a.lo, b.lo); }).forEach(function (x) {
      if (cmpId(x.hi, at) < 0 || cmpId(x.lo, hi) > 0) return;
      if (cmpId(x.lo, at) > 0) out.push({ lo: at, hi: x.lo });
      if (cmpId(x.hi, at) > 0) at = x.hi;
    });
    if (cmpId(at, hi) < 0) out.push({ lo: at, hi: hi });
    return out;
  }
  function gapNote(gaps) {
    if (!gaps || !gaps.length) return '';
    var show = gaps.slice(-3).map(function (g) {
      return (g.lo === '0' ? 'the start' : day(msFromSnowflake(g.lo))) + ' to ' + day(msFromSnowflake(g.hi));
    });
    return 'INCOMPLETE: messages may be missing from ' + show.join(', ') + (gaps.length > 3 ? ' and ' + (gaps.length - 3) + ' older gaps' : '');
  }
  function spanSummary(spans, reachedStart) {
    var list = Array.isArray(spans) ? spans : [];
    if (!list.length) {
      return reachedStart
        ? { status: 'complete', gaps: 0, label: 'From start' }
        : { status: 'empty', gaps: 0, label: 'Partial' };
    }
    var gaps = Math.max(0, list.length - 1);
    if (gaps > 0) return { status: 'gaps', gaps: gaps, label: gaps === 1 ? '1 gap' : gaps + ' gaps' };
    if (reachedStart || list[0].lo === '0') return { status: 'complete', gaps: 0, label: 'Complete from start' };
    return { status: 'continuous', gaps: 0, label: 'Gap-free' };
  }

  // ---------- discord.com URLs ----------
  function parseLocation(pathname) {
    var m = /^\/channels\/(@me|\d+)\/(\d+)(?:\/threads\/(\d+))?/.exec(pathname || '');
    if (!m) return { guildId: null, channelId: null };
    return { guildId: m[1] === '@me' ? null : m[1], channelId: m[3] || m[2] };
  }

  // ---------- windows ----------
  function rowMs(m) {
    if (m.ts) { var t = Date.parse(m.ts); if (!isNaN(t)) return t; }
    if (m.id) return msFromSnowflake(m.id);
    return NaN;
  }
  function sliceDays(rows, days) {
    if (!(days > 0)) return rows.slice();
    var c = cutoffMs(days);
    return rows.filter(function (m) { var t = rowMs(m); return isNaN(t) ? true : t >= c; });
  }
  function sliceRange(rows, opts) {
    if (!opts) return rows.slice();
    var hasFrom = typeof opts.fromMs === 'number' && !isNaN(opts.fromMs);
    var hasTo = typeof opts.toMs === 'number' && !isNaN(opts.toMs);
    if (hasFrom || hasTo) {
      return rows.filter(function (m) {
        var t = rowMs(m);
        if (isNaN(t)) return true;
        if (hasFrom && t < opts.fromMs) return false;
        if (hasTo && t > opts.toMs) return false;
        return true;
      });
    }
    return sliceDays(rows, opts.days || 0);
  }
  function isCoveredBack(rows, days, meta) {
    if (meta && meta.reachedStart) return true;
    if (!(days > 0) || !rows || !rows.length) return false;
    var c = cutoffMs(days), min = Infinity;
    for (var i = 0; i < rows.length; i++) { var t = rowMs(rows[i]); if (!isNaN(t) && t < min) min = t; }
    return min <= c;
  }

  // ---------- helpers ----------
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function safeUrl(u) {
    try { var p = new URL(u); return p.protocol === 'https:' || p.protocol === 'http:' ? p.href : null; } catch (e) { return null; }
  }
  function attUrl(a) {
    if (!a) return null;
    return safeUrl(typeof a === 'string' ? a : a.url);
  }
  function attName(a) {
    if (a && typeof a === 'object' && a.name) return String(a.name);
    var u = attUrl(a);
    if (!u) return 'attachment';
    try { return decodeURIComponent(new URL(u).pathname.split('/').pop() || 'attachment'); }
    catch (e) { return u.split('/').pop().split('?')[0] || 'attachment'; }
  }
  function fmtBytes(n) {
    if (!(n > 0)) return '';
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }
  function attInfo(a) {
    var u = attUrl(a);
    if (!u) return null;
    return {
      url: u,
      name: attName(a),
      size: a && typeof a === 'object' && typeof a.size === 'number' ? a.size : null,
      type: a && typeof a === 'object' && typeof a.type === 'string' ? a.type : null
    };
  }
  function normAttachments(list) {
    return (Array.isArray(list) ? list : []).map(attInfo).filter(Boolean);
  }
  var MEDIA_RE = /\.(png|jpe?g|gif|webp|avif|bmp|mp4|mov|webm|mkv|mp3|ogg|wav|m4a)(\?|$)/i;
  var IMG_RE = /\.(png|jpe?g|gif|webp|avif|bmp)(\?|$)/i;
  var VID_RE = /\.(mp4|mov|webm)(\?|$)/i;
  var AUD_RE = /\.(mp3|ogg|wav|m4a)(\?|$)/i;
  function isMediaUrl(u) { return typeof u === 'string' && MEDIA_RE.test(u); }

  function normReply(r) { return typeof r === 'string' ? { id: r, unavailable: true } : r; }
  function pad2(n) { return n < 10 ? '0' + n : '' + n; }
  function fmtTime(ts, opts) {
    if (!ts) return '?';
    if (!opts || opts.time !== 'local') return ts;
    var d = new Date(ts); if (isNaN(d)) return ts;
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }
  function day(ms) { return isNaN(ms) ? '?' : new Date(ms).toISOString().slice(0, 10); }
  function oneLine(s, max) {
    var t = String(s || '').replace(/\s+/g, ' ').trim();
    return t.length > max ? t.slice(0, max) + '…' : t;
  }
  function reactionList(m) {
    return (m.reactions || []).map(function (x) {
      var who = m.reactionUsers && m.reactionUsers[x.emoji];
      return { emoji: x.emoji, count: x.count, who: who && who.length ? who : null };
    });
  }
  function pollLine(p) {
    if (!p || !p.question) return '';
    var ans = (p.answers || []).map(function (a) {
      return a.text + (typeof a.count === 'number' ? ' (' + a.count + ')' : '');
    }).join(', ');
    return p.question + (ans ? ' — ' + ans : '');
  }
  function rangeLabel(meta) {
    meta = meta || {};
    if (meta.fromMs || meta.toMs) {
      var a = meta.fromMs ? day(meta.fromMs) : 'start';
      var b = meta.toMs ? day(meta.toMs) : 'now';
      return a + ' to ' + b;
    }
    return meta.days > 0 ? 'last ' + meta.days + 'd' : 'all captured';
  }
  function header(rows, meta) {
    meta = meta || {};
    return {
      title: meta.title || 'Discord channel', note: gapNote(meta.gaps),
      line: rows.length + ' messages, ' + rangeLabel(meta) + ', exported ' + new Date().toISOString()
    };
  }

  // ---------- single-channel exporters ----------
  function textRows(rows, meta) {
    return rows.map(function (m) {
      var out = '', r = normReply(m.replyTo);
      if (r && (r.author || r.content || (r.attachments && r.attachments.length))) {
        var rTxt = oneLine(r.content, 160) || (r.attachments && r.attachments.length ? '[attachment]' : '[no text / attachment only]');
        out += '  ↳ reply to ' + (r.author || '?') + ': ' + rTxt + '\n';
      } else if (r && r.id) {
        out += '  ↳ reply to message ' + r.id + ' [not loaded]\n';
      }
      out += '[' + fmtTime(m.ts, meta) + '] ' + m.author + (m.bot ? ' (bot)' : '') + ': ' + (m.content || '');
      if (m.editedTs) out += ' (edited)';
      normAttachments(m.attachments).forEach(function (a) {
        out += '\n  ' + a.url + (a.size ? ' (' + a.name + ', ' + fmtBytes(a.size) + ')' : '');
      });
      (m.embeds || []).forEach(function (e) {
        if (!e || typeof e !== 'object') return;
        var p = [e.title, e.description].filter(Boolean).join(' — ');
        if (p || e.url) out += '\n  [embed: ' + p + (e.url ? ' <' + e.url + '>' : '') + ']';
      });
      (m.forwards || []).forEach(function (f) {
        if (!f) return;
        var fp = oneLine(f.content, 400);
        var fa = normAttachments(f.attachments).map(function (a) { return a.url; }).join(' ');
        out += '\n  [forwarded' + (f.ts ? ' ' + fmtTime(f.ts, meta) : '') + ': ' + [fp, fa].filter(Boolean).join(' ') + ']';
      });
      if (m.poll && m.poll.question) out += '\n  [poll: ' + pollLine(m.poll) + ']';
      if (m.stickers && m.stickers.length) out += '\n  [sticker: ' + m.stickers.join(', ') + ']';
      var rx = reactionList(m);
      if (rx.length) out += '\n  [reactions: ' + rx.map(function (x) {
        return x.emoji + '×' + x.count + (x.who ? ' (' + x.who.join(', ') + ')' : '');
      }).join(', ') + ']';
      return out;
    }).join('\n');
  }

  function text(rows, meta) {
    meta = meta || {};
    var h = header(rows, meta);
    return '# ' + h.title + '\n# ' + h.line + (h.note ? '\n# ' + h.note : '') + '\n\n' + textRows(rows, meta) + '\n';
  }

  function markdownRows(rows, meta, dayHeading) {
    var lastDay = null, out = [], hTag = dayHeading || '##';
    rows.forEach(function (m) {
      var d = day(rowMs(m));
      if (d !== lastDay) { out.push('', hTag + ' ' + d, ''); lastDay = d; }
      var r = normReply(m.replyTo);
      if (r && (r.author || r.content || (r.attachments && r.attachments.length))) {
        out.push('> ↳ **' + (r.author || '?') + '**: ' + (oneLine(r.content, 160) || '_attachment_'));
      } else if (r && r.id) {
        out.push('> ↳ _reply to ' + r.id + ' (not loaded)_');
      }
      var body = (m.content || '').replace(/\n/g, '  \n');
      out.push('**' + m.author + '**' + (m.bot ? ' `bot`' : '') + ' · ' + fmtTime(m.ts, meta) + (m.editedTs ? ' _(edited)_' : '') + '  ');
      if (body) out.push(body + '  ');
      normAttachments(m.attachments).forEach(function (a) {
        out.push('[' + a.name + '](' + a.url + ')' + (a.size ? ' _(' + fmtBytes(a.size) + ')_' : '') + '  ');
      });
      (m.embeds || []).forEach(function (e) {
        if (!e) return; var p = [e.title, e.description].filter(Boolean).join(' — ');
        if (p || e.url) out.push('> ' + oneLine(p, 300) + (e.url ? ' <' + e.url + '>' : ''));
      });
      (m.forwards || []).forEach(function (f) {
        if (!f) return;
        var fp = oneLine(f.content, 400);
        var fa = normAttachments(f.attachments).map(function (a) { return '[' + a.name + '](' + a.url + ')'; }).join(' ');
        out.push('> _Forwarded' + (f.ts ? ' · ' + fmtTime(f.ts, meta) : '') + ':_ ' + [fp, fa].filter(Boolean).join(' '));
      });
      if (m.poll && m.poll.question) out.push('> **Poll:** ' + pollLine(m.poll));
      if (m.stickers && m.stickers.length) out.push('_Sticker: ' + m.stickers.join(', ') + '_  ');
      var rx = reactionList(m);
      if (rx.length) out.push(rx.map(function (x) {
        return x.emoji + ' ' + x.count + (x.who ? ' (' + x.who.join(', ') + ')' : '');
      }).join(' · '));
      out.push('');
    });
    return out.join('\n');
  }

  function markdown(rows, meta) {
    meta = meta || {};
    var h = header(rows, meta);
    return ['# ' + h.title, '', '_' + h.line + '_', ''].concat(h.note ? ['**' + h.note + '**', ''] : []).join('\n') + markdownRows(rows, meta, '##');
  }

  function csvCell(v) {
    var s = v == null ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function csvRowData(m, meta) {
    var r = normReply(m.replyTo) || {};
    var content = m.content || '';
    if (!content && m.forwards && m.forwards.length) {
      content = m.forwards.map(function (f) { return '[forwarded] ' + (f.content || ''); }).join(' ').trim();
    }
    if (!content && m.poll && m.poll.question) content = '[poll] ' + pollLine(m.poll);
    return [
      m.id, fmtTime(m.ts, meta), m.editedTs || '', m.author, m.authorId || '', m.bot ? 1 : 0, content,
      r.id || '', r.author || '', normAttachments(m.attachments).map(function (a) { return a.url; }).join(' '),
      (m.stickers || []).join(' '),
      reactionList(m).map(function (x) { return x.emoji + ':' + x.count; }).join(' ')
    ];
  }
  function csv(rows, meta) {
    var cols = ['id', 'timestamp', 'edited', 'author', 'author_id', 'bot', 'content', 'reply_to_id', 'reply_to_author', 'attachments', 'stickers', 'reactions'];
    var lines = [cols.join(',')];
    rows.forEach(function (m) { lines.push(csvRowData(m, meta).map(csvCell).join(',')); });
    return '\ufeff' + lines.join('\r\n') + '\r\n';
  }

  function jsonGaps(gaps) {
    return (gaps || []).map(function (g) {
      return { from: g.lo === '0' ? null : new Date(msFromSnowflake(g.lo)).toISOString(), to: new Date(msFromSnowflake(g.hi)).toISOString() };
    });
  }
  function json(rows, meta) {
    meta = meta || {};
    return JSON.stringify({
      exporter: 'Scrollback', version: VERSION, exportedAt: new Date().toISOString(),
      channel: { id: meta.channelId || null, guildId: meta.guildId || null, title: meta.title || null },
      range: meta.days > 0 ? { lastDays: meta.days } : (meta.fromMs || meta.toMs ? { fromMs: meta.fromMs || null, toMs: meta.toMs || null } : 'all-captured'),
      count: rows.length, gaps: jsonGaps(meta.gaps), messages: rows
    }, null, 2);
  }

  var HTML_CSS =
    ':root{color-scheme:light dark;--bg:#fff;--fg:#15171c;--mut:#5f6675;--line:#e3e5eb;--acc:#4752c4;--chip:#f0f2f7;--card:#f7f8fb}\n' +
    '@media (prefers-color-scheme:dark){:root{--bg:#141518;--fg:#e7e9ee;--mut:#8b91a0;--line:#282b33;--chip:#22252d;--card:#1b1d23;--acc:#7c86ff}}\n' +
    'body{font:15px/1.5 system-ui,-apple-system,sans-serif;margin:0 auto;padding:2rem 1rem 4rem;max-width:860px;background:var(--bg);color:var(--fg)}\n' +
    'h1{font-size:1.35rem;margin:0}.sub{color:var(--mut);font-size:.85rem;margin:.25rem 0 1.25rem}\n' +
    '.toc{display:flex;flex-wrap:wrap;gap:.4rem;padding:.75rem;background:var(--card);border:1px solid var(--line);border-radius:8px;margin-bottom:1.5rem}\n' +
    '.toc a{font-size:.85rem;padding:.2rem .55rem;border-radius:6px;background:var(--chip);text-decoration:none;color:var(--fg)}\n' +
    '.toc a:hover{color:var(--acc)}.ch-hd{margin:2rem 0 .5rem;padding-bottom:.4rem;border-bottom:2px solid var(--line);font-size:1.1rem}\n' +
    'h2.day{position:sticky;top:0;background:var(--bg);font-size:.78rem;color:var(--mut);margin:1.1rem 0 .25rem;padding:.25rem 0;border-bottom:1px solid var(--line)}\n' +
    '.m{padding:.45rem 0}.hd{display:flex;gap:.5rem;align-items:baseline;flex-wrap:wrap}.a{font-weight:600}\n' +
    '.bot{font-size:.65rem;background:var(--acc);color:#fff;border-radius:4px;padding:.05rem .35rem}\n' +
    'time{color:var(--mut);font-size:.75rem;font-variant-numeric:tabular-nums}.c{white-space:pre-wrap;overflow-wrap:anywhere}\n' +
    '.rep{color:var(--mut);font-size:.82rem;border-left:3px solid var(--line);padding-left:.5rem;margin-bottom:.15rem}\n' +
    '.at{display:flex;flex-wrap:wrap;gap:.5rem;margin-top:.35rem;align-items:flex-start}\n' +
    '.at img,.at video{max-width:340px;max-height:260px;border-radius:6px;background:#000}\n' +
    '.at audio{max-width:320px}.file{font-size:.84rem;color:var(--acc);background:var(--chip);padding:.2rem .5rem;border-radius:6px;text-decoration:none}\n' +
    '.emb,.fwd,.poll{font-size:.85rem;color:var(--mut);background:var(--card);border:1px solid var(--line);padding:.45rem .65rem;border-radius:6px;margin-top:.35rem}\n' +
    '.fwd-lbl,.poll-q{font-weight:600;color:var(--fg);margin-bottom:.15rem}.poll ul{margin:.2rem 0 0;padding-left:1.1rem}\n' +
    '.stk{font-size:.8rem;color:var(--mut);margin-top:.2rem}.rx{display:flex;flex-wrap:wrap;gap:.3rem;margin-top:.3rem;font-size:.82rem}\n' +
    '.rx span{background:var(--chip);border-radius:8px;padding:.05rem .45rem}a{color:var(--acc)}\n' +
    '.gap{font-size:.85rem;border:1px solid #c98a2b;background:rgba(201,138,43,.12);border-radius:6px;padding:.5rem .7rem;margin:0 0 1rem}';

  function htmlShell(title, bodyHtml) {
    return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src https: data:; media-src https: data:; style-src \'unsafe-inline\'">' +
      '<title>' + esc(title) + '</title><style>\n' + HTML_CSS + '\n</style></head><body>\n' +
      bodyHtml + '\n</body></html>\n';
  }

  function renderHtmlAttachments(list) {
    return normAttachments(list).map(function (a) {
      var name = esc(a.name), url = esc(a.url);
      if (IMG_RE.test(a.url)) return '<a href="' + url + '"><img loading="lazy" src="' + url + '" alt="' + name + '"></a>';
      if (VID_RE.test(a.url)) return '<video controls preload="metadata" src="' + url + '"></video>';
      if (AUD_RE.test(a.url)) return '<audio controls preload="metadata" src="' + url + '"></audio>';
      return '<a class="file" href="' + url + '">' + name + (a.size ? ' (' + esc(fmtBytes(a.size)) + ')' : '') + '</a>';
    }).join('');
  }

  function htmlMessages(rows, meta, idPrefix) {
    var lastDay = null, pfx = idPrefix || 'm';
    return rows.map(function (m) {
      var d = day(rowMs(m)), sep = '';
      if (d !== lastDay) { sep = '<h2 class="day">' + d + '</h2>'; lastDay = d; }
      var r = normReply(m.replyTo), rep = '';
      if (r && (r.author || r.content || (r.attachments && r.attachments.length))) {
        rep = '<div class="rep">↳ <b>' + esc(r.author || '?') + '</b> ' + (esc(oneLine(r.content, 200)) || '<i>attachment</i>') + '</div>';
      } else if (r && r.id) {
        rep = '<div class="rep">↳ reply to ' + esc(r.id) + ' <i>(not loaded)</i></div>';
      }
      var atts = renderHtmlAttachments(m.attachments);
      var emb = (m.embeds || []).map(function (e) {
        if (!e || typeof e !== 'object') return '';
        var p = [e.title, e.description].filter(Boolean).map(esc).join(' — '), u = safeUrl(e.url);
        return (p || u) ? '<div class="emb">' + p + (u ? ' <a href="' + esc(u) + '">link</a>' : '') + '</div>' : '';
      }).join('');
      var fwds = (m.forwards || []).map(function (f) {
        if (!f) return '';
        var fa = renderHtmlAttachments(f.attachments);
        return '<div class="fwd"><div class="fwd-lbl">Forwarded' + (f.ts ? ' · ' + esc(fmtTime(f.ts, meta)) : '') + '</div>' +
          (f.content ? '<div class="c">' + esc(f.content) + '</div>' : '') + (fa ? '<div class="at">' + fa + '</div>' : '') + '</div>';
      }).join('');
      var poll = '';
      if (m.poll && m.poll.question) {
        var ans = (m.poll.answers || []).map(function (a) {
          return '<li>' + esc(a.text) + (typeof a.count === 'number' ? ' (' + esc(a.count) + ')' : '') + '</li>';
        }).join('');
        poll = '<div class="poll"><div class="poll-q">Poll: ' + esc(m.poll.question) + '</div>' + (ans ? '<ul>' + ans + '</ul>' : '') + '</div>';
      }
      var stk = (m.stickers && m.stickers.length) ? '<div class="stk">sticker: ' + esc(m.stickers.join(', ')) + '</div>' : '';
      var rx = reactionList(m);
      var rxh = rx.length ? '<div class="rx">' + rx.map(function (x) {
        return '<span' + (x.who ? ' title="' + esc(x.who.join(', ')) + '"' : '') + '>' + esc(x.emoji) + ' ' + esc(x.count) + '</span>';
      }).join('') + '</div>' : '';
      return sep + '<div class="m" id="' + esc(pfx + m.id) + '">' + rep +
        '<div class="hd"><span class="a">' + esc(m.author) + '</span>' + (m.bot ? '<span class="bot">BOT</span>' : '') +
        '<time datetime="' + esc(m.ts) + '">' + esc(fmtTime(m.ts, meta)) + (m.editedTs ? ' (edited)' : '') + '</time></div>' +
        (m.content ? '<div class="c">' + esc(m.content) + '</div>' : '') +
        (atts ? '<div class="at">' + atts + '</div>' : '') + emb + fwds + poll + stk + rxh + '</div>';
    }).join('\n');
  }

  function htmlNote(note) { return note ? '<div class="gap">' + esc(note) + '</div>\n' : ''; }
  function html(rows, meta) {
    meta = meta || {};
    var h = header(rows, meta);
    return htmlShell(h.title, '<h1>' + esc(h.title) + '</h1><div class="sub">' + esc(h.line) + '</div>\n' + htmlNote(h.note) + htmlMessages(rows, meta, 'm'));
  }

  // ---------- multi-channel (server) exporters ----------
  function renderServer(fmt, channels, meta) {
    meta = meta || {};
    var list = (channels || []).filter(function (c) { return c && c.rows && c.rows.length; });
    var total = list.reduce(function (s, c) { return s + c.rows.length; }, 0);
    var gName = meta.guildName || meta.title || 'Discord server';
    var sub = total + ' messages across ' + list.length + ' channels, ' + rangeLabel(meta) + ', exported ' + new Date().toISOString();

    if (fmt === 'json') {
      return JSON.stringify({
        exporter: 'Scrollback', version: VERSION, exportedAt: new Date().toISOString(),
        server: { id: meta.guildId || null, name: gName },
        range: meta.days > 0 ? { lastDays: meta.days } : 'all-captured',
        channelCount: list.length, count: total,
        channels: list.map(function (c) {
          return {
            channel: { id: c.id || null, guildId: meta.guildId || null, guildName: gName, title: c.title || c.id },
            count: c.rows.length,
            gaps: jsonGaps(c.gaps),
            messages: c.rows
          };
        })
      }, null, 2);
    }

    if (fmt === 'csv') {
      var cols = ['channel_id', 'channel_name', 'id', 'timestamp', 'edited', 'author', 'author_id', 'bot', 'content', 'reply_to_id', 'reply_to_author', 'attachments', 'stickers', 'reactions'];
      var lines = [cols.join(',')];
      list.forEach(function (c) {
        c.rows.forEach(function (m) {
          lines.push([c.id || '', c.title || ''].concat(csvRowData(m, meta)).map(csvCell).join(','));
        });
      });
      return '\ufeff' + lines.join('\r\n') + '\r\n';
    }

    if (fmt === 'html') {
      var toc = '<nav class="toc">' + list.map(function (c, i) {
        return '<a href="#ch-' + i + '">#' + esc(c.title || c.id) + ' (' + c.rows.length + ')</a>';
      }).join('') + '</nav>';
      var sections = list.map(function (c, i) {
        return '<section id="ch-' + i + '"><h2 class="ch-hd">#' + esc(c.title || c.id) + ' <span class="sub">(' + c.rows.length + ' messages)</span></h2>\n' + htmlNote(gapNote(c.gaps)) +
          htmlMessages(c.rows, meta, 'c' + i + '-m') + '</section>';
      }).join('\n');
      return htmlShell(gName, '<h1>' + esc(gName) + '</h1><div class="sub">' + esc(sub) + '</div>\n' + toc + '\n' + sections);
    }

    if (fmt === 'md') {
      var out = ['# ' + gName, '', '_' + sub + '_', ''];
      list.forEach(function (c) {
        out.push('---', '', '## #' + (c.title || c.id) + ' (' + c.rows.length + ')', '', c.gaps && c.gaps.length ? '**' + gapNote(c.gaps) + '**\n' : '', markdownRows(c.rows, meta, '###'));
      });
      return out.join('\n');
    }

    // txt
    var head = '# Server export: ' + gName + '\n# ' + sub + '\n\n';
    return head + list.map(function (c) {
      return '# #' + (c.title || c.id) + ' (' + c.rows.length + ' messages)\n' + (c.gaps && c.gaps.length ? '# ' + gapNote(c.gaps) + '\n' : '') + '\n' + textRows(c.rows, meta);
    }).join('\n\n' + '='.repeat(60) + '\n\n') + '\n';
  }

  var FORMATS = {
    txt: { label: 'Text', mime: 'text/plain;charset=utf-8', fn: text },
    md: { label: 'Markdown', mime: 'text/markdown;charset=utf-8', fn: markdown },
    html: { label: 'HTML', mime: 'text/html;charset=utf-8', fn: html },
    json: { label: 'JSON', mime: 'application/json', fn: json },
    csv: { label: 'CSV', mime: 'text/csv;charset=utf-8', fn: csv }
  };
  function render(fmt, rows, meta) { return (FORMATS[fmt] || FORMATS.txt).fn(rows, meta); }
  function slug(s) { return String(s || 'channel').replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'channel'; }
  function filename(title, fmt, days, partial) {
    var stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    return 'discord-' + slug(title) + (days > 0 ? '-' + days + 'd' : '') + (partial ? '-partial' : '') + '-' + stamp + '.' + (FORMATS[fmt] ? fmt : 'txt');
  }

  root.SBFormat = {
    VERSION: VERSION, isId: isId, sortKey: sortKey, snowflakeForMs: snowflakeForMs, msFromSnowflake: msFromSnowflake,
    cmpId: cmpId, cutoffMs: cutoffMs, cutoffId: cutoffId, mergeSpan: mergeSpan, spanAt: spanAt, spanCovers: spanCovers, gapsIn: gapsIn, gapNote: gapNote,
    spanSummary: spanSummary, parseLocation: parseLocation, rowMs: rowMs, sliceDays: sliceDays, sliceRange: sliceRange,
    isCoveredBack: isCoveredBack, esc: esc, safeUrl: safeUrl, attUrl: attUrl, attName: attName, attInfo: attInfo,
    normAttachments: normAttachments, fmtBytes: fmtBytes, isMediaUrl: isMediaUrl, normReply: normReply, day: day,
    text: text, markdown: markdown, csv: csv, json: json, html: html, renderServer: renderServer,
    FORMATS: FORMATS, render: render, slug: slug, filename: filename
  };
})(typeof self !== 'undefined' ? self : globalThis);
