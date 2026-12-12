// AI monitor (js/ai/panel.js): a debug panel that shows, live, what the computer players decide.
// It only reads the AIs (through window.__game) and never changes the game.
(() => {
  const $ = s => document.querySelector(s);
  const btn = $('#aiBtn'), panel = $('#aiPanel'), body = $('#aipBody'), sel = $('#aipPlayer');
  if (!btn || !panel) return;
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const pct = v => Math.round(v * 100);
  const bar = (v, cls = '') => `<span class="aip-bar ${cls}"><i style="width:${Math.max(0, Math.min(100, pct(v)))}%"></i></span>`;
  let open = false, timer = null, mapCanvas = null, sig = '';

  function players() { const g = window.__game, w = g && g.world; return w ? w.players.filter(p => p.ai) : []; }
  function current() { const list = players(); return list.find(p => String(p.id) === sel.value) || list[0] || null; }
  function fillPlayers() {
    const list = players(), s = list.map(p => p.id + p.name).join('|');
    if (s === sig) return; sig = s;
    sel.innerHTML = list.map(p => `<option value="${p.id}">${esc(p.name)} — ${esc(p.ai.constructor.name.replace('AI', ''))}</option>`).join('');
  }
  function section(title, html, key) { return `<details class="aip-sec" data-k="${key}" ${closed.has(key) ? '' : 'open'}><summary>${title}</summary>${html}</details>`; }
  const closed = new Set(['facts']);
  body.addEventListener('toggle', e => { const d = e.target.closest('details'); if (d) d.open ? closed.delete(d.dataset.k) : closed.add(d.dataset.k); }, true);

  function render() {
    fillPlayers();
    const p = current();
    if (!p) { body.innerHTML = '<p class="aip-note">No computer player in this game.</p>'; return; }
    const ai = p.ai, w = window.__game.world;
    if (!ai.debugInfo) { // scripted AIs: their own summary
      const f = ai.force || {};
      body.innerHTML = section('Scripted AI', `<p class="aip-txt">${esc(ai.debug || '')}</p>` +
        `<p class="aip-kv"><b>State</b> ${esc(ai.state || '-')}</p><p class="aip-kv"><b>Attack force</b> ${esc(f.state || '-')}${f.target ? ' → ' + esc(f.target.name) : ''}</p>` +
        (ai.roles ? `<p class="aip-kv"><b>Roles</b> ${esc(Object.entries([...ai.roles.values()].reduce((o, r) => (o[r] = (o[r] || 0) + 1, o), {})).map(([r, n]) => `${r} ${n}`).join(' · ') || '-')}</p>` : ''), 'scripted') +
        '<p class="aip-note">The detailed monitor (goals, plan, behaviour tree, intel, influence map) is for the Commander AI.</p>';
      return;
    }
    const d = ai.debugInfo();
    const traits = d.traits.map(([t, v]) => `<span class="aip-trait"><em>${t}</em>${bar(v, 'trait')}</span>`).join('');
    const sit = `<div class="aip-grid"><span>Our army</span><b>${d.ctx.army ?? '-'}</b><span>Enemy (estimated)</span><b>${d.ctx.enemy ?? '-'}</b>` +
      `<span>Intruders</span><b>${d.ctx.threat ?? 0}</b><span>Gold / lumber</span><b>${d.ctx.gold ?? '-'} / ${d.ctx.wood ?? '-'}</b></div>`;
    const scores = d.scores.map(s => `<div class="aip-score${s.name === d.goal ? ' on' : ''}"><span>${esc(s.name)}</span>${bar(s.v, s.name === d.goal ? 'goal' : '')}<b>${pct(s.v)}</b><small>${esc(s.why)}</small></div>`).join('');
    const plan = d.plan.length ? d.plan.map(s => `<li class="${s.state}">${s.state === 'done' ? '✓' : s.state === 'now' ? '▶' : '·'} ${esc(s.name)}${s.state === 'now' ? ` <small>${d.stepFor} s</small>` : ''}</li>`).join('') : '<li>— (planning)</li>';
    const tree = d.trace.slice(-16).map(([n, r]) => `<li class="bt-${r}">${r === 'success' ? '✓' : r === 'failure' ? '✗' : '…'} ${esc(n)}</li>`).join('');
    const intel = d.hypotheses.map(h => `<div class="aip-score"><span>${esc(h.name)}</span>${bar(h.conf, h.conf > 0.6 ? 'hot' : '')}<b>${pct(h.conf)}</b><small>${esc(h.why)}</small></div>`).join('');
    const facts = Object.entries(d.facts).map(([k, v]) => `<span class="aip-fact ${v ? 'yes' : 'no'}">${k}</span>`).join('');
    const log = d.log.slice(0, 16).map(l => `<li><b>${l.t}s</b> ${esc(l.text)}</li>`).join('');
    body.innerHTML =
      section(esc(d.name), `<div class="aip-traits">${traits}</div>${sit}`, 'who') +
      section(`Goal — ${esc(d.goal || '…')} <small>(${d.goalFor} s, review in ${d.nextReview} s)</small>`, `<div class="aip-scores">${scores}</div>`, 'goal') +
      section('Plan (GOAP)', `<ol class="aip-plan">${plan}</ol>`, 'plan') +
      section('Behaviour tree (last tick)', `<ul class="aip-tree">${tree}</ul>`, 'tree') +
      section(`Tactics — ${esc(d.tactic.state)}`, `<p class="aip-txt">${d.tactic.ratio ? `local power ×${d.tactic.ratio.toFixed(2)} · ` : ''}${esc(d.tactic.note || '')}</p>`, 'tactic') +
      section('Influence map', `<div class="aip-map"><canvas width="160" height="160"></canvas><p class="aip-legend"><i class="g"></i>ours <i class="r"></i>theirs <i class="y"></i>worth attacking <i class="k"></i>unexplored</p></div>`, 'map') +
      section('Opponent intelligence', `<div class="aip-scores">${intel}</div>`, 'intel') +
      section('Facts', `<div class="aip-facts">${facts}</div>`, 'facts') +
      section('Decisions', `<ul class="aip-log">${log}</ul>`, 'log');
    const cv = body.querySelector('.aip-map canvas'); if (cv) drawMap(cv, d, w);
  }
  function drawMap(cv, d, w) {
    const m = d.imap, g = cv.getContext('2d'), cs = cv.width / m.w;
    g.fillStyle = '#1b130a'; g.fillRect(0, 0, cv.width, cv.height);
    let maxP = 1; for (let i = 0; i < m.own.length; i++) maxP = Math.max(maxP, m.own[i], m.enemy[i]);
    for (let y = 0; y < m.h; y++) for (let x = 0; x < m.w; x++) {
      const i = y * m.w + x, o = m.own[i] / maxP, e = m.enemy[i] / maxP;
      const tx = Math.min(w.W - 1, x * 4 + 2), ty = Math.min(w.H - 1, y * 4 + 2), known = d.explored[ty * w.W + tx];
      g.fillStyle = known ? `rgb(${Math.round(40 + 215 * Math.sqrt(e))},${Math.round(40 + 200 * Math.sqrt(o))},30)` : '#000';
      g.fillRect(x * cs, y * cs, cs - 0.5, cs - 0.5);
      if (m.value[i] > 0.3) { g.fillStyle = '#f2cf4a'; g.fillRect(x * cs + cs / 2 - 1.5, y * cs + cs / 2 - 1.5, 3, 3); }
    }
    if (d.home) { g.strokeStyle = '#fff'; g.strokeRect(d.home[0] / 4 * cs - 3, d.home[1] / 4 * cs - 3, 6, 6); }
  }
  function setOpen(o) {
    open = o; panel.hidden = !o; btn.classList.toggle('on', o);
    clearInterval(timer); if (o) { render(); timer = setInterval(render, 400); }
  }
  btn.addEventListener('click', () => setOpen(!open));
  $('#aipClose').addEventListener('click', () => setOpen(false));
  sel.addEventListener('change', render);
})();
