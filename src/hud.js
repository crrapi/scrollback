/*
 * hud.js: the progress card Scrollback shows on the Discord page during a job.
 * Lives in a closed shadow root so page CSS cannot reach it. It only draws what
 * content.js hands it. Exposes self.SBHud.
 *
 * model: { state: 'busy' | 'wait' | 'done' | 'partial' | 'error',
 *          title, sub, frac (0..1, or null when unknown), line, note,
 *          since (ms, shows elapsed time), actions: [{ label, kind, run }], hideAfter (ms) }
 */
(function (root) {
  var CSS =
    ':host{all:initial}' +
    '.card{--bg:#1b1d23;--fg:#f1f2f5;--mut:#a3a9b7;--line:#343844;--track:#30343f;--btn:#2b2f39;--btnh:#383d49;--ok:#46c286;--warn:#e8a748;--bad:#ef6660;--bar:#8ca4ff;' +
    'position:fixed;z-index:2147483647;right:20px;bottom:20px;width:328px;max-width:calc(100vw - 40px);box-sizing:border-box;padding:14px 16px;' +
    'background:var(--bg);color:var(--fg);border:1px solid var(--line);border-radius:10px;box-shadow:0 12px 32px rgba(0,0,0,.38);' +
    'font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased;' +
    'opacity:0;transform:translateY(8px);transition:opacity .18s ease,transform .18s ease}' +
    '.card.light{--bg:#fff;--fg:#14161b;--mut:#575e6d;--line:#d9dde5;--track:#e6e9ef;--btn:#eef0f4;--btnh:#e1e4ea;--ok:#1b7f52;--warn:#9a5b00;--bad:#c4302b;--bar:#3451b2;box-shadow:0 12px 32px rgba(20,22,27,.16)}' +
    '.card.in{opacity:1;transform:none}' +
    '.top{display:flex;align-items:flex-start;gap:10px}' +
    '.names{flex:1;min-width:0}' +
    '.title{font-size:14px;font-weight:650;line-height:1.3;overflow-wrap:anywhere}' +
    '.sub{color:var(--mut);font-size:12px;margin-top:1px;overflow-wrap:anywhere}' +
    '.time{color:var(--mut);font-size:12px;line-height:18px;font-variant-numeric:tabular-nums}' +
    '.track{height:5px;border-radius:3px;background:var(--track);overflow:hidden;margin:12px 0 8px}' +
    '.fill{height:100%;width:100%;border-radius:3px;background:var(--bar);transform:scaleX(0);transform-origin:left;transition:transform .6s cubic-bezier(.2,.7,.3,1),background-color .2s ease}' +
    '.wait .fill{background:var(--warn);animation:p 1.6s ease-in-out infinite}' +
    '.unknown .fill{transform:scaleX(1)!important;animation:p 1.6s ease-in-out infinite}' +
    '.done .fill{background:var(--ok)}.partial .fill{background:var(--warn)}.error .fill{background:var(--bad)}' +
    '@keyframes p{50%{opacity:.4}}' +
    '.line{display:flex;justify-content:space-between;gap:12px;font-variant-numeric:tabular-nums}' +
    '.pct{color:var(--mut)}' +
    '.note{color:var(--mut);font-size:12px;margin-top:4px}.busy .note,.wait .note{min-height:17px}' +
    '.wait .note,.partial .note{color:var(--warn)}.error .note{color:var(--bad)}' +
    '.acts{display:flex;justify-content:flex-end;gap:8px;margin-top:12px}' +
    'button{font:600 12.5px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:var(--fg);background:var(--btn);border:0;border-radius:6px;padding:8px 12px;cursor:pointer;transition:background-color .12s ease}' +
    'button:hover{background:var(--btnh)}button:disabled{opacity:.5;cursor:default}' +
    'button.main{background:var(--fg);color:var(--bg)}button.main:hover{opacity:.88}' +
    'button:focus-visible{outline:2px solid var(--bar);outline-offset:2px}' +
    '.x{background:none;color:var(--mut);padding:3px 5px;margin:-3px -5px 0 0;font-size:15px}' +
    '[hidden]{display:none!important}' +
    '@media (prefers-reduced-motion:reduce){*{transition:none!important;animation:none!important}}';

  var host = null, ui = null, hideTimer = null, tick = null, since = 0, actKey = '';

  function el(tag, cls) { var n = document.createElement(tag); if (cls) n.className = cls; return n; }
  function put(node, text) { text = text || ''; if (node.textContent !== text) node.textContent = text; node.hidden = !text; }
  function elapsed(ms) {
    var s = Math.max(0, Math.floor(ms / 1000)), m = Math.floor(s / 60), r = s % 60;
    return m + ':' + (r < 10 ? '0' : '') + r;
  }

  function mount() {
    if (host && host.isConnected) return true;
    if (!document.body) return false;
    if (host) { document.body.appendChild(host); return true; }
    host = el('div');
    // typing on the card must not reach Discord's shortcuts or message box
    ['keydown', 'keypress', 'keyup'].forEach(function (t) { host.addEventListener(t, function (e) { e.stopPropagation(); }); });
    var shadow = host.attachShadow({ mode: 'closed' });
    var style = el('style'); style.textContent = CSS;
    var card = el('div', 'card'); card.setAttribute('role', 'status'); card.setAttribute('aria-label', 'Scrollback');
    var top = el('div', 'top'), names = el('div', 'names');
    ui = {
      card: card, title: el('div', 'title'), sub: el('div', 'sub'), time: el('div', 'time'), x: el('button', 'x'),
      track: el('div', 'track'), fill: el('div', 'fill'), line: el('div', 'line'), text: el('span'), pct: el('span', 'pct'),
      note: el('div', 'note'), acts: el('div', 'acts')
    };
    ui.time.setAttribute('aria-hidden', 'true');
    ui.x.textContent = '×'; ui.x.setAttribute('aria-label', 'Close'); ui.x.onclick = remove;
    names.append(ui.title, ui.sub); top.append(names, ui.time, ui.x);
    ui.track.append(ui.fill); ui.line.append(ui.text, ui.pct);
    card.append(top, ui.track, ui.line, ui.note, ui.acts);
    shadow.append(style, card);
    document.body.appendChild(host);
    requestAnimationFrame(function () { card.classList.add('in'); });
    setTimeout(function () { card.classList.add('in'); }, 60); // rAF is paused in hidden tabs
    return true;
  }

  function remove() {
    clearTimeout(hideTimer); clearInterval(tick); hideTimer = tick = null; actKey = '';
    var h = host, u = ui; host = ui = null;
    if (!h) return;
    u.card.classList.remove('in');
    setTimeout(function () { h.remove(); }, 200);
  }

  function show(m) {
    if (!mount()) return;
    clearTimeout(hideTimer); hideTimer = null;
    var busy = m.state === 'busy' || m.state === 'wait', known = typeof m.frac === 'number';
    var c = ui.card.classList;
    ['busy', 'wait', 'done', 'partial', 'error'].forEach(function (s) { c.toggle(s, s === m.state); });
    c.toggle('unknown', busy && !known);
    c.toggle('light', document.documentElement.classList.contains('theme-light'));
    put(ui.title, m.title); put(ui.sub, m.sub); put(ui.text, m.line); put(ui.note, m.note);
    if (busy) ui.note.hidden = false; // keep its line, so the card does not jump
    put(ui.pct, known && busy ? Math.floor(m.frac * 100) + '%' : '');
    ui.line.hidden = ui.text.hidden && ui.pct.hidden;
    ui.track.hidden = !busy && !known;
    if (known) ui.fill.style.transform = 'scaleX(' + Math.max(0.01, Math.min(1, m.frac)) + ')';
    ui.x.hidden = busy;

    since = busy ? m.since || 0 : 0;
    put(ui.time, since ? elapsed(Date.now() - since) : '');
    if (since && !tick) tick = setInterval(function () { if (ui && since) ui.time.textContent = elapsed(Date.now() - since); }, 1000);
    if (!since && tick) { clearInterval(tick); tick = null; }

    // rebuild buttons only when they change, so a click never lands on a replaced one
    var acts = m.actions || [], key = m.state + '|' + acts.map(function (a) { return a.label + (a.off ? '!' : ''); }).join('|');
    if (key !== actKey) {
      actKey = key;
      ui.acts.replaceChildren.apply(ui.acts, acts.map(function (a) {
        var b = el('button', a.kind || ''); b.textContent = a.label; b.disabled = !!a.off; b.onclick = a.run; return b;
      }));
      ui.acts.hidden = !acts.length;
    }
    if (m.hideAfter) hideTimer = setTimeout(remove, m.hideAfter);
  }

  root.SBHud = { show: show, remove: remove };
})(typeof self !== 'undefined' ? self : globalThis);
