// AI lab: evolves AI strategies (GENES in ai/scripted.js) by letting them play full games in Web Workers.
// Genetic algorithm: a population of strategies, each one plays a few games per generation against
// the chosen opponents; the best are kept (elites), the others are replaced by children of the best
// (uniform crossover + gaussian mutation). Results accumulate: an elite gets more games every
// generation, so its fitness becomes more and more reliable.
(() => {
  'use strict';
  const $ = s => document.querySelector(s);
  const RUN_KEY = 'peons-lab-run', STRAT_KEY = 'peons-strategies';
  const OPP_NAMES = { easy: 'Easy', medium: 'Medium', hard: 'Hard', hardcore: 'Hardcore', commander: 'Commander', champions: 'Hall of fame' };
  const oppSpec = o => o === 'commander' ? { kind: 'commander', personality: 'random' } : { kind: 'ai', level: o };
  const OPP_COLORS = { easy: '#8fd16a', medium: '#f2cf4a', hard: '#ff9a3c', hardcore: '#ff5a4d', commander: '#d08aff', champions: '#7fb2ff' };

  // ---------- run state ----------
  let run = null;          // everything that is saved
  let state = 'idle';      // idle | running | paused | validating
  const jobs = [];         // waiting games
  let busy = 0, rateLog = [], selectedId = null, validation = null;

  function newRun() {
    return { config: readConfig(), gen: 0, nextId: 1, population: [], history: [], hof: [], log: [], games: 0, elapsed: 0 };
  }
  function readConfig() {
    const n = id => +$(id).value;
    return {
      pop: n('#cfgPop'), gens: n('#cfgGens'), games: n('#cfgGames'), elite: n('#cfgElite'),
      mutRate: n('#cfgMutRate'), mutStr: n('#cfgMutStr'), start: $('#cfgStart').value,
      opponents: [...document.querySelectorAll('.opp:checked')].map(c => c.value),
      size: n('#cfgSize'), maxTime: n('#cfgMaxTime') * 60, forest: n('#cfgForest'), mines: n('#cfgMines'), dt: n('#cfgDt'),
      workers: n('#cfgWorkers'),
    };
  }
  function writeConfig(c) {
    const set = (id, v) => { if (v !== undefined) $(id).value = v; };
    set('#cfgPop', c.pop); set('#cfgGens', c.gens); set('#cfgGames', c.games); set('#cfgElite', c.elite);
    set('#cfgMutRate', c.mutRate); set('#cfgMutStr', c.mutStr); set('#cfgStart', c.start);
    set('#cfgSize', c.size); set('#cfgMaxTime', c.maxTime / 60); set('#cfgForest', c.forest); set('#cfgMines', c.mines); set('#cfgDt', c.dt);
    for (const cb of document.querySelectorAll('.opp')) cb.checked = (c.opponents || []).includes(cb.value);
  }
  function save() { try { localStorage.setItem(RUN_KEY, JSON.stringify(run)); } catch (e) { /* storage full: keep going */ } }

  // ---------- genomes ----------
  const rnd = Math.random;
  const gauss = () => { let u = 0, v = 0; while (!u) u = rnd(); while (!v) v = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
  function randomGenes() { const g = {}; for (const d of GENES) g[d.key] = d.min + rnd() * (d.max - d.min); return clampGenes(g); }
  function mutate(genes, rate, str) {
    const g = { ...genes };
    for (const d of GENES) if (rnd() < rate) g[d.key] += gauss() * str * (d.max - d.min);
    return clampGenes(g);
  }
  function crossover(a, b) { const g = {}; for (const d of GENES) g[d.key] = rnd() < 0.5 ? a[d.key] : b[d.key]; return g; }
  function makeInd(genes, parents) {
    const id = run.nextId++;
    return { id, name: 'S-' + String(id).padStart(4, '0'), genes: clampGenes(genes), parents: parents || [], born: run.gen,
      games: 0, wins: 0, losses: 0, draws: 0, fitSum: 0, timeSum: 0, perOpp: {} };
  }
  const fitness = i => i.games ? i.fitSum / i.games : 0;
  const winRate = i => i.games ? i.wins / i.games : 0;
  function savedStrategies() { try { return JSON.parse(localStorage.getItem(STRAT_KEY) || '[]'); } catch (e) { return []; } }

  function initialPopulation() {
    const c = run.config, pop = [];
    const seeds = c.start === 'saved' ? savedStrategies().map(s => s.genes) : [];
    if (c.start !== 'random') pop.push(makeInd(GENE_DEFAULTS));
    for (const g of seeds) if (pop.length < c.pop) pop.push(makeInd(g));
    while (pop.length < c.pop) {
      if (c.start === 'random') pop.push(makeInd(randomGenes()));
      else { const base = seeds.length ? seeds[pop.length % seeds.length] : GENE_DEFAULTS; pop.push(makeInd(mutate(base, 0.5, 0.25))); }
    }
    return pop;
  }
  function evolve() {
    const c = run.config, sorted = [...run.population].sort((a, b) => fitness(b) - fitness(a));
    const next = sorted.slice(0, Math.min(c.elite, sorted.length)); // elites keep their record
    const pick = () => { let best = null; for (let k = 0; k < 3; k++) { const x = sorted[Math.floor(rnd() * sorted.length)]; if (!best || fitness(x) > fitness(best)) best = x; } return best; };
    while (next.length < c.pop) {
      const a = pick(), b = pick();
      const child = mutate(rnd() < 0.7 ? crossover(a.genes, b.genes) : { ...a.genes }, c.mutRate, c.mutStr);
      next.push(makeInd(child, [a.id, b.id]));
    }
    run.population = next;
  }
  function updateHof() {
    for (const i of run.population) {
      if (i.games < 8) continue;
      const k = run.hof.findIndex(h => h.id === i.id), snap = JSON.parse(JSON.stringify(i));
      if (k >= 0) run.hof[k] = snap; else run.hof.push(snap);
    }
    run.hof.sort((a, b) => fitness(b) - fitness(a));
    run.hof.length = Math.min(run.hof.length, 10);
  }
  function diversity() {
    const pop = run.population; if (pop.length < 2) return 0;
    let s = 0;
    for (const d of GENES) {
      const v = pop.map(i => (i.genes[d.key] - d.min) / (d.max - d.min)), m = v.reduce((a, b) => a + b, 0) / v.length;
      s += Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / v.length);
    }
    return s / GENES.length / 0.5; // 1 = as spread as random genes can be (about)
  }

  // ---------- opponents ----------
  function opponentSpec(name, selfId) {
    if (name === 'champions') {
      const pool = run.hof.filter(h => h.id !== selfId);
      if (!pool.length) return { label: 'Hardcore', key: 'champions', spec: { kind: 'ai', level: 'hardcore' } };
      const h = pool[Math.floor(rnd() * Math.min(5, pool.length))];
      return { label: h.name, key: 'champions', spec: { kind: 'strategy', strategy: { name: h.name, genes: h.genes } } };
    }
    return { label: OPP_NAMES[name], key: name, spec: oppSpec(name) };
  }
  function gameFor(spec, k) {
    const c = run.config;
    return { seed: (rnd() * 1e9) | 0, size: c.size, forest: c.forest, dirt: 0.14, mines: c.mines, maxTime: c.maxTime, dt: c.dt,
      a: spec, b: null, swap: k % 2 === 1 };
  }
  function queueGeneration() {
    const c = run.config, opps = c.opponents.length ? c.opponents : ['hard'];
    for (const ind of run.population) for (let k = 0; k < c.games; k++) {
      const o = opponentSpec(opps[(k + ind.id) % opps.length], ind.id);
      const g = gameFor({ kind: 'strategy', strategy: { name: ind.name, genes: ind.genes } }, k);
      g.b = o.spec;
      jobs.push({ kind: 'evo', gen: run.gen, ind: ind.id, opp: o.key, oppLabel: o.label, game: g });
    }
    shuffle(jobs);
  }
  function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } }

  // ---------- results ----------
  function score(res) {
    if (res.winner === 'a') return 1 + 0.25 * (1 - res.time / run.config.maxTime);
    if (res.winner === 'b') return 0;
    const ma = res.a.material, mb = res.b.material;
    return 0.8 * (ma + mb ? ma / (ma + mb) : 0.5);
  }
  function record(job, res) {
    const ind = run.population.find(i => i.id === job.ind);
    const f = score(res), r = res.winner === 'a' ? 'win' : res.winner === 'b' ? 'loss' : 'draw';
    run.games++;
    rateLog.push(Date.now());
    run.log.unshift({ gen: job.gen, name: ind ? ind.name : '#' + job.ind, opp: job.oppLabel, r, f: +f.toFixed(3), t: res.time,
      ma: res.a.material, mb: res.b.material, ua: res.a.units, ub: res.b.units, ms: res.ms });
    run.log.length = Math.min(run.log.length, 80);
    if (!ind) return;
    ind.games++; ind.fitSum += f; ind.timeSum += res.time;
    ind[r === 'win' ? 'wins' : r === 'loss' ? 'losses' : 'draws']++;
    const o = ind.perOpp[job.opp] || (ind.perOpp[job.opp] = { g: 0, w: 0 });
    o.g++; if (r === 'win') o.w++;
  }
  function generationDone() {
    const pop = run.population, fits = pop.map(fitness);
    const best = pop[fits.indexOf(Math.max(...fits))];
    run.history.push({ gen: run.gen, best: Math.max(...fits), mean: fits.reduce((a, b) => a + b, 0) / fits.length, worst: Math.min(...fits),
      bestId: best.id, bestName: best.name, div: diversity(),
      perOpp: Object.fromEntries(Object.entries(best.perOpp).map(([k, v]) => [k, v.g ? v.w / v.g : 0])) });
    updateHof();
    run.gen++;
    save();
    if (run.gen >= run.config.gens) { setState('idle'); render(); toastMsg('Run finished'); return; }
    evolve();
    queueGeneration();
    render();
  }

  // ---------- workers ----------
  let workers = [];
  function ensureWorkers(n) {
    while (workers.length < n) {
      const w = new Worker('js/sim-worker.js?v=28');
      const slot = { w, job: null, id: workers.length };
      w.onmessage = e => onResult(slot, e.data);
      w.onerror = e => { console.error(e); onResult(slot, { error: e.message || 'worker error' }); };
      workers.push(slot);
    }
    while (workers.length > n) { const s = workers.pop(); s.w.terminate(); if (s.job) jobs.unshift(s.job); }
  }
  function pump() {
    if (state !== 'running' && state !== 'validating') return;
    for (const s of workers) {
      if (s.job) continue;
      const job = jobs.shift(); if (!job) break;
      s.job = job; busy++;
      s.w.postMessage({ id: s.id, game: job.game });
    }
    renderWorkers();
    if (!busy && !jobs.length) {
      if (state === 'running') { generationDone(); pump(); }
      else if (state === 'validating') finishValidation();
    }
  }
  function onResult(slot, msg) {
    const job = slot.job; slot.job = null; busy--;
    if (!job) return;
    if (msg.error) { run && run.log.unshift({ gen: job.gen, name: '#' + job.ind, opp: job.oppLabel, r: 'error', f: 0, t: 0, err: msg.error }); console.warn(msg.error); }
    else if (job.kind === 'evo') { if (job.gen === run.gen) record(job, msg.result); }
    else if (job.kind === 'val') {
      const v = validation.res[job.opp] || (validation.res[job.opp] = { g: 0, w: 0, l: 0, d: 0, t: 0 });
      v.g++; v.t += msg.result.time; v[msg.result.winner === 'a' ? 'w' : msg.result.winner === 'b' ? 'l' : 'd']++;
      rateLog.push(Date.now()); renderValidation();
    }
    if (state === 'paused' || state === 'idle') { renderWorkers(); render(); return; }
    renderSoon();
    pump();
  }

  // ---------- controls ----------
  function setState(s) {
    state = s;
    $('#stState').textContent = { idle: 'Idle', running: 'Running', paused: 'Paused', validating: 'Validating' }[s];
    $('#stState').className = 'pill ' + s;
    $('#btnStart').textContent = s === 'paused' ? 'Resume' : 'Start';
    $('#btnStart').disabled = s === 'running' || s === 'validating';
    $('#btnPause').disabled = s !== 'running';
    $('#btnStop').disabled = s === 'idle';
  }
  $('#btnStart').onclick = () => {
    if (state === 'paused') { setState('running'); ensureWorkers(run.config.workers); pump(); return; }
    // a run that is not finished goes on; otherwise a new run with the current settings
    if (!run || !run.population.length || run.gen >= run.config.gens) {
      run = newRun(); run.population = initialPopulation();
    } else { const keep = run.gen; run.config = { ...readConfig() }; run.gen = keep; }
    jobs.length = 0; queueGeneration();
    ensureWorkers(run.config.workers); setState('running'); render(); pump();
  };
  $('#btnPause').onclick = () => { setState('paused'); toastMsg('Paused: the games in progress finish, no new game starts'); };
  $('#btnStop').onclick = () => {
    jobs.length = 0; for (const s of workers) s.w.terminate(); workers = []; busy = 0;
    if (run) { run.population.forEach(i => { /* results of the current generation are kept */ }); save(); }
    setState('idle'); render(); renderWorkers();
  };
  $('#btnReset').onclick = () => {
    if (!confirmBox('Clear the whole run (population, history, hall of fame)?')) return;
    $('#btnStop').onclick(); run = null; localStorage.removeItem(RUN_KEY); selectedId = null; render();
  };
  $('#btnExportRun').onclick = () => run && download(`ai-lab-run-gen${run.gen}.json`, run);
  $('#btnImportRun').onclick = () => $('#fileRun').click();
  $('#fileRun').onchange = e => {
    const f = e.target.files[0]; if (!f) return;
    f.text().then(t => { const d = JSON.parse(t); if (!d.population) throw new Error('not a run file'); run = d; writeConfig(run.config); save(); setState(run.gen < run.config.gens ? 'paused' : 'idle'); render(); toastMsg('Run loaded'); })
      .catch(err => toastMsg('Import failed: ' + err.message));
    e.target.value = '';
  };
  $('#cfgWorkers').value = Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 4) - 1));
  $('#cfgWorkers').onchange = () => { if (state === 'running') { run.config.workers = +$('#cfgWorkers').value; ensureWorkers(run.config.workers); pump(); } };

  // selected strategy actions
  function selected() {
    if (!run) return null;
    return run.population.find(i => i.id === selectedId) || run.hof.find(i => i.id === selectedId) || null;
  }
  function strategyJSON(i) {
    return { name: i.name, genes: i.genes, meta: { fitness: +fitness(i).toFixed(3), games: i.games, wins: i.wins, losses: i.losses, draws: i.draws,
      winRate: +winRate(i).toFixed(3), perOpp: i.perOpp, generation: i.born, date: new Date().toISOString(), source: 'AI lab' } };
  }
  $('#btnSend').onclick = () => {
    const i = selected(); if (!i) return;
    const list = savedStrategies().filter(s => s.name !== i.name);
    list.push(strategyJSON(i));
    try { localStorage.setItem(STRAT_KEY, JSON.stringify(list)); toastMsg(`"${i.name}" is now in the game: New game › Custom`); } catch (e) { toastMsg('Browser storage not available: use Export JSON'); }
    renderSent();
  };
  $('#btnExport').onclick = () => { const i = selected(); if (i) download(`${i.name}.json`, strategyJSON(i)); };
  $('#btnRename').onclick = () => {
    const i = selected(); if (!i) return;
    const n = prompt('Name of this strategy', i.name); if (!n) return;
    i.name = n.slice(0, 40); for (const h of run.hof) if (h.id === i.id) h.name = i.name;
    save(); render();
  };
  $('#btnValidate').onclick = () => {
    const i = selected(); if (!i) return;
    const opps = (run.config.opponents.length ? run.config.opponents : ['hard']).filter(o => o !== 'champions');
    if (!opps.length) opps.push('hardcore');
    validation = { id: i.id, name: i.name, res: {}, total: 20 * opps.length, resume: state === 'running' };
    // validation games first (the evolution waits)
    const strat = { kind: 'strategy', strategy: { name: i.name, genes: i.genes } };
    const vj = [];
    for (const o of opps) for (let k = 0; k < 20; k++) { const g = gameFor(strat, k); g.b = oppSpec(o); vj.push({ kind: 'val', opp: o, oppLabel: OPP_NAMES[o], game: g }); }
    if (state === 'running') { const evo = jobs.splice(0); jobs.push(...vj); validation.pending = evo; }
    else jobs.push(...vj);
    ensureWorkers(+$('#cfgWorkers').value);
    setState('validating'); renderValidation(); pump();
  };

  // ---------- rendering ----------
  let renderT = 0;
  function renderSoon() { if (renderT) return; renderT = setTimeout(() => { renderT = 0; render(); }, 400); }
  function render() {
    renderKpis(); renderCharts(); renderTable(); renderHeatmap(); renderDetail(); renderHof(); renderSent(); renderLog();
  }
  function fmtTime(s) { s = Math.round(s); return s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.floor(s % 3600 / 60)} min` : s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`; }
  function renderKpis() {
    const now = Date.now(); rateLog = rateLog.filter(t => now - t < 120000);
    const rate = rateLog.length >= 2 ? rateLog.length / ((now - rateLog[0]) / 60000) : 0;
    $('#kGames').textContent = run ? run.games : 0;
    $('#kRate').textContent = rate ? rate.toFixed(1) : '—';
    if (run && run.population.length) {
      const c = run.config, perGen = c.pop * c.games;
      const doneThis = run.population.reduce((s, i) => s + Math.min(c.games, i.games - (i.born < run.gen ? 0 : 0)), 0);
      const left = Math.max(0, (c.gens - run.gen) * perGen - (perGen - jobs.filter(j => j.kind === 'evo').length - busy));
      $('#kEta').textContent = rate && state === 'running' ? fmtTime(left / rate * 60) : '—';
      const pop = [...run.population].sort((a, b) => fitness(b) - fitness(a)), b = pop[0];
      $('#kBest').textContent = b && b.games ? fitness(b).toFixed(3) : '—';
      $('#kWin').textContent = b && b.games ? Math.round(winRate(b) * 100) + ' %' : '—';
      $('#kDiv').textContent = (diversity() * 100).toFixed(0) + ' %';
      const evoLeft = jobs.filter(j => j.kind === 'evo').length + workers.filter(w => w.job && w.job.kind === 'evo').length;
      const p = 1 - evoLeft / perGen;
      $('#genBar').style.width = (Math.max(0, Math.min(1, p)) * 100) + '%';
      $('#genBarTxt').textContent = `Generation ${Math.min(run.gen + 1, c.gens)} / ${c.gens} · ${Math.round(Math.max(0, p) * 100)} %`;
      $('#stGen').textContent = `gen ${Math.min(run.gen + 1, c.gens)}/${c.gens}`;
      void doneThis;
    } else { $('#kEta').textContent = $('#kBest').textContent = $('#kWin').textContent = $('#kDiv').textContent = '—'; $('#genBar').style.width = '0'; $('#genBarTxt').textContent = 'No run yet: set the options and press Start'; $('#stGen').textContent = '—'; }
  }
  function renderWorkers() {
    $('#workers').innerHTML = workers.map(s => `<span class="w ${s.job ? 'busy' : ''}" title="${s.job ? (s.job.kind === 'val' ? 'validation' : 'S-' + String(s.job.ind).padStart(4, '0')) + ' vs ' + s.job.oppLabel : 'idle'}"></span>`).join('') +
      `<small>${workers.length} workers · ${busy} games in progress · ${jobs.length} waiting</small>`;
  }
  // small line chart: series = [{ name, color, pts: [[x, y]] }]
  function lineChart(cv, series, opts = {}) {
    const dpr = devicePixelRatio || 1, W = cv.clientWidth, H = cv.height / (cv._dpr || 1);
    cv._dpr = dpr; cv.width = W * dpr; cv.height = H * dpr;
    const c = cv.getContext('2d'); c.setTransform(dpr, 0, 0, dpr, 0, 0); c.clearRect(0, 0, W, H);
    const L = 38, R = 10, T = 10, B = 26, all = series.flatMap(s => s.pts);
    if (!all.length) { c.fillStyle = '#a89070'; c.font = '13px system-ui'; c.fillText('No data yet', L, H / 2); return; }
    const xmin = Math.min(...all.map(p => p[0])), xmax = Math.max(xmin + 1, ...all.map(p => p[0]));
    const ymin = opts.ymin ?? Math.min(...all.map(p => p[1])), ymax = opts.ymax ?? Math.max(ymin + 0.1, ...all.map(p => p[1]));
    const X = x => L + (x - xmin) / (xmax - xmin) * (W - L - R), Y = y => T + (1 - (y - ymin) / (ymax - ymin)) * (H - T - B);
    c.strokeStyle = 'rgba(255,230,180,.12)'; c.fillStyle = '#a89070'; c.font = '11px system-ui'; c.lineWidth = 1;
    for (let k = 0; k <= 4; k++) { const v = ymin + (ymax - ymin) * k / 4, y = Y(v); c.beginPath(); c.moveTo(L, y); c.lineTo(W - R, y); c.stroke(); c.fillText(opts.pct ? Math.round(v * 100) + '%' : v.toFixed(2), 2, y + 4); }
    const step = Math.max(1, Math.ceil((xmax - xmin) / 8));
    for (let x = Math.ceil(xmin); x <= xmax; x += step) c.fillText(String(x + (opts.xOffset || 0)), X(x) - 3, H - 8);
    for (const s of series) {
      if (!s.pts.length) continue;
      c.strokeStyle = s.color; c.lineWidth = s.width || 2; c.setLineDash(s.dash || []); c.beginPath();
      s.pts.forEach((p, k) => k ? c.lineTo(X(p[0]), Y(p[1])) : c.moveTo(X(p[0]), Y(p[1]))); c.stroke(); c.setLineDash([]);
      c.fillStyle = s.color; for (const p of s.pts) { c.beginPath(); c.arc(X(p[0]), Y(p[1]), 2.5, 0, 7); c.fill(); }
    }
    let lx = L + 4; c.font = '12px system-ui';
    for (const s of series) { c.fillStyle = s.color; c.fillRect(lx, T, 10, 3); c.fillStyle = '#e8d8b8'; c.fillText(s.name, lx + 14, T + 5); lx += c.measureText(s.name).width + 30; }
  }
  function renderCharts() {
    const h = run ? run.history : [];
    lineChart($('#chFit'), [
      { name: 'best', color: '#f2cf4a', pts: h.map(x => [x.gen + 1, x.best]) },
      { name: 'mean', color: '#c9a777', pts: h.map(x => [x.gen + 1, x.mean]), dash: [5, 4] },
      { name: 'worst', color: '#7a6448', pts: h.map(x => [x.gen + 1, x.worst]), width: 1 },
    ], { ymin: 0 });
    const opps = [...new Set(h.flatMap(x => Object.keys(x.perOpp)))];
    lineChart($('#chOpp'), opps.map(o => ({ name: OPP_NAMES[o] || o, color: OPP_COLORS[o] || '#ccc', pts: h.filter(x => o in x.perOpp).map(x => [x.gen + 1, x.perOpp[o]]) })), { ymin: 0, ymax: 1, pct: true });
  }
  function keyGenes(g) { return `${g.peons}p · ${g.mixFootman}/${g.mixArcher}/${g.mixKnight} · atk ${g.firstAttack}s ×${g.waveMin} · raid ${g.raidSize}`; }
  function renderTable() {
    const t = $('#popTable');
    if (!run || !run.population.length) { t.innerHTML = '<tr><td class="empty">No population yet</td></tr>'; $('#popInfo').textContent = ''; return; }
    const pop = [...run.population].sort((a, b) => fitness(b) - fitness(a));
    $('#popInfo').textContent = `${pop.length} strategies · generation ${run.gen + 1}`;
    t.innerHTML = `<tr><th>#</th><th>Strategy</th><th>Fitness</th><th>Games</th><th>W / L / T</th><th>Win</th><th>Avg time</th><th>Born</th><th>Key genes (peasants · F/A/K mix · attack · raid)</th></tr>` +
      pop.map((i, k) => `<tr data-id="${i.id}" class="${i.id === selectedId ? 'sel' : ''}"><td>${k + 1}</td><td>${esc(i.name)}${i.born < run.gen ? ' <span class="tag">elite</span>' : ''}</td>
        <td><span class="fit" style="--f:${Math.min(1, fitness(i) / 1.25)}"></span>${i.games ? fitness(i).toFixed(3) : '—'}</td><td>${i.games}</td><td>${i.wins} / ${i.losses} / ${i.draws}</td>
        <td>${i.games ? Math.round(winRate(i) * 100) + '%' : '—'}</td><td>${i.games ? fmtTime(i.timeSum / i.games) : '—'}</td><td>gen ${i.born + 1}</td><td class="mono">${keyGenes(i.genes)}</td></tr>`).join('');
  }
  $('#popTable').onclick = e => { const r = e.target.closest('tr[data-id]'); if (r) { selectedId = +r.dataset.id; validation = validation && validation.id === selectedId ? validation : null; render(); renderValidation(); } };
  function renderHeatmap() {
    const cv = $('#chGenes'), dpr = devicePixelRatio || 1, W = cv.clientWidth, H = 260;
    cv.width = W * dpr; cv.height = H * dpr; const c = cv.getContext('2d'); c.setTransform(dpr, 0, 0, dpr, 0, 0); c.clearRect(0, 0, W, H);
    if (!run || !run.population.length) return;
    const pop = [...run.population].sort((a, b) => fitness(b) - fitness(a)), L = 56, T = 4, B = 74;
    const cw = (W - L - 4) / GENES.length, ch = Math.min(18, (H - T - B) / pop.length);
    c.font = '10px system-ui';
    pop.forEach((i, r) => {
      c.fillStyle = i.id === selectedId ? '#f2cf4a' : '#a89070'; c.fillText(i.name, 2, T + r * ch + ch * 0.75);
      GENES.forEach((g, k) => {
        const v = (i.genes[g.key] - g.min) / (g.max - g.min);
        c.fillStyle = `hsl(${30 + v * 20}, ${45 + v * 40}%, ${10 + v * 55}%)`;
        c.fillRect(L + k * cw, T + r * ch, cw - 1, ch - 1);
      });
    });
    c.save(); c.fillStyle = '#c9a777';
    GENES.forEach((g, k) => { c.save(); c.translate(L + k * cw + cw / 2 + 3, T + pop.length * ch + 6); c.rotate(Math.PI / 3); c.fillText(g.key, 0, 0); c.restore(); });
    c.restore();
  }
  function renderDetail() {
    const i = selected();
    for (const b of ['#btnSend', '#btnExport', '#btnValidate', '#btnRename']) $(b).disabled = !i;
    if (!i) { $('#selName').textContent = 'click a strategy in the population or the hall of fame'; $('#selStats').innerHTML = ''; $('#selGenes').innerHTML = ''; return; }
    $('#selName').textContent = i.name;
    const opp = Object.entries(i.perOpp).map(([k, v]) => `<span class="chip" style="--c:${OPP_COLORS[k] || '#ccc'}">${OPP_NAMES[k] || k}: ${v.w}/${v.g}</span>`).join('');
    $('#selStats').innerHTML = `<div><b>${i.games ? fitness(i).toFixed(3) : '—'}</b> fitness</div><div><b>${i.games ? Math.round(winRate(i) * 100) + '%' : '—'}</b> wins</div>
      <div><b>${i.games}</b> games</div><div><b>${i.games ? fmtTime(i.timeSum / i.games) : '—'}</b> avg time</div><div class="opps">${opp || '<i>no game yet</i>'}</div>`;
    let group = '';
    $('#selGenes').innerHTML = GENES.map(g => {
      const v = i.genes[g.key], p = (v - g.min) / (g.max - g.min) * 100, d = (g.def - g.min) / (g.max - g.min) * 100;
      const head = g.group !== group ? `<h3>${(group = g.group)}</h3>` : '';
      return `${head}<div class="gene" title="${esc(g.help)}"><span>${g.key}</span><div class="track"><i style="width:${p}%"></i><em style="left:${d}%"></em></div><b>${g.int ? v : v.toFixed(2)}</b></div>`;
    }).join('') + '<p class="note">Bar: value between min and max · white mark: Hardcore default. Hover a gene for its meaning.</p>';
  }
  function renderValidation() {
    const box = $('#validation');
    if (!validation || validation.id !== selectedId) { box.innerHTML = ''; return; }
    const rows = Object.entries(validation.res).map(([o, v]) => `<tr><td>${OPP_NAMES[o]}</td><td>${v.g}</td><td>${v.w}</td><td>${v.l}</td><td>${v.d}</td><td><b>${v.g ? Math.round(v.w / v.g * 100) : 0}%</b></td><td>${v.g ? fmtTime(v.t / v.g) : '—'}</td></tr>`).join('');
    const done = Object.values(validation.res).reduce((s, v) => s + v.g, 0);
    box.innerHTML = `<h3>Validation of ${esc(validation.name)} — ${done} / ${validation.total} games</h3><table><tr><th>Opponent</th><th>Games</th><th>Won</th><th>Lost</th><th>Time out</th><th>Win rate</th><th>Avg time</th></tr>${rows}</table>`;
  }
  // validation over: the evolution goes on where it was
  function finishValidation() {
    renderValidation();
    if (validation && validation.pending) { jobs.push(...validation.pending); validation.pending = null; }
    if (validation && validation.resume) { setState('running'); pump(); }
    else setState(run && run.population.length && run.gen < run.config.gens ? 'paused' : 'idle');
    toastMsg('Validation finished');
  }
  function hofItem(h, kind) {
    return `<div class="hof-item ${h.id === selectedId ? 'sel' : ''}" data-id="${h.id ?? ''}" data-kind="${kind}" data-name="${esc(h.name)}">
      <b>${esc(h.name)}</b><span>${kind === 'sent' ? (h.meta && h.meta.fitness != null ? 'fitness ' + (+h.meta.fitness).toFixed(3) : '') : `fitness ${fitness(h).toFixed(3)} · ${Math.round(winRate(h) * 100)}% of ${h.games}`}</span>
      ${kind === 'sent' ? '<button class="mini" data-del="1" title="Remove from the game">✕</button>' : ''}</div>`;
  }
  function renderHof() { $('#hof').innerHTML = run && run.hof.length ? run.hof.map(h => hofItem(h, 'hof')).join('') : '<p class="note">Strategies enter here once they have played 8 games.</p>'; }
  function renderSent() { const l = savedStrategies(); $('#sent').innerHTML = l.length ? l.map(s => hofItem(s, 'sent')).join('') : '<p class="note">None yet: select a strategy and press "Use in the game".</p>'; }
  $('#hof').onclick = e => { const it = e.target.closest('.hof-item'); if (it) { selectedId = +it.dataset.id; render(); renderValidation(); } };
  $('#sent').onclick = e => {
    const it = e.target.closest('.hof-item'); if (!it) return;
    if (e.target.dataset.del) {
      const l = savedStrategies().filter(s => s.name !== it.dataset.name);
      localStorage.setItem(STRAT_KEY, JSON.stringify(l)); renderSent();
    }
  };
  function renderLog() {
    const t = $('#logTable');
    if (!run || !run.log.length) { t.innerHTML = '<tr><td class="empty">No game yet</td></tr>'; return; }
    const u = x => x ? `${x.peon}p ${x.footman}f ${x.archer}a ${x.knight}k` : '';
    t.innerHTML = `<tr><th>Gen</th><th>Strategy</th><th>vs</th><th>Result</th><th>Fitness</th><th>Game time</th><th>Material (us / them)</th><th>Units left (us / them)</th><th>CPU</th></tr>` +
      run.log.map(l => `<tr class="${l.r}"><td>${l.gen + 1}</td><td>${esc(l.name)}</td><td>${esc(l.opp)}</td><td>${l.r === 'error' ? 'error: ' + esc(l.err || '') : l.r}</td><td>${l.f}</td>
        <td>${l.t ? fmtTime(l.t) : ''}</td><td>${l.ma ?? ''} / ${l.mb ?? ''}</td><td class="mono">${u(l.ua)} / ${u(l.ub)}</td><td>${l.ms ? (l.ms / 1000).toFixed(1) + ' s' : ''}</td></tr>`).join('');
  }

  // ---------- helpers ----------
  function esc(s) { return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
  function download(name, data) {
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' }));
    a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  function confirmBox(msg) { return window.confirm(msg); }
  let toastEl = null;
  function toastMsg(m) {
    if (!toastEl) { toastEl = document.createElement('div'); toastEl.className = 'toast'; document.body.appendChild(toastEl); }
    toastEl.textContent = m; toastEl.classList.add('show'); clearTimeout(toastEl._t); toastEl._t = setTimeout(() => toastEl.classList.remove('show'), 2600);
  }
  setInterval(() => { if (state === 'running' || state === 'validating') renderKpis(); }, 1000);
  addEventListener('resize', () => renderSoon());

  // ---------- start: restore the last run ----------
  try { const d = JSON.parse(localStorage.getItem(RUN_KEY) || 'null'); if (d && d.population) { run = d; writeConfig(run.config); $('#cfgWorkers').value = Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 4) - 1)); } } catch (e) { run = null; }
  setState(run && run.population.length && run.gen < run.config.gens ? 'paused' : 'idle');
  render(); renderWorkers();
  // debug handle (tests)
  window.__lab = { get run() { return run; }, get state() { return state; }, get jobs() { return jobs.length; } };
})();
