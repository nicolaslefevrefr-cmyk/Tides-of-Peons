// Commander AI (js/ai/commander.js): a decision-making opponent instead of a script.
//
//   Strategic level (every 10-30 s, or at once on a big event)
//     Utility AI  : every goal (economy, army, defend, explore, expand, prepare an attack, attack,
//                   harass) gets a score from the current situation, weighted by a personality.
//                   The current goal keeps a bonus (inertia) so the AI does not hop between goals.
//     GOAP        : the chosen goal is a set of facts to make true ("enemy base hit", "base secure"...).
//                   A* over the actions (build, train, scout, hold the choke, attack...) finds a plan.
//                   Action costs depend on the situation and the personality, so one goal can be
//                   reached in different ways (a tower or the army on the choke; Holy Vision or a scout).
//   Tactical level (every 2-3 s)
//     Behaviour trees execute the current plan step (and the upkeep: workers, farms, repairs).
//     Influence maps tell where each side is strong, where it is dangerous, what is worth exploring,
//     and the army engages only with a local advantage, retreats towards safety otherwise.
//   Execution level (every decision, 0.4 s): target choice of each fighting unit (focus fire).
//
//   Opponent intelligence: only what this player has seen (fog of war), kept for the whole game and
//   never across games. It turns sightings into hypotheses with a confidence (rush, economic boom,
//   attack coming, weak defences, turtling, tech) that shift the utility scores.
//
// The Commander reuses the scripted AI's primitives (js/ai/scripted.js: building spots, training
// mix, workers, raids, map analysis) as actions: only the decisions are new.

// ---------------------------------------------------------------------------------------------
// Personalities: the same engine, different weights
// ---------------------------------------------------------------------------------------------
const PERSONALITY_TRAITS = ['aggression', 'caution', 'greed', 'expansion', 'adaptability', 'persistence', 'opportunism'];
const PERSONALITIES = {
  aggressive: { name: 'Aggressive commander', aggression: 0.85, caution: 0.25, greed: 0.35, expansion: 0.35, adaptability: 0.5, persistence: 0.6, opportunism: 0.5 },
  defensive: { name: 'Defensive strategist', aggression: 0.3, caution: 0.85, greed: 0.7, expansion: 0.55, adaptability: 0.6, persistence: 0.7, opportunism: 0.35 },
  opportunist: { name: 'Opportunist', aggression: 0.5, caution: 0.5, greed: 0.5, expansion: 0.6, adaptability: 0.85, persistence: 0.35, opportunism: 0.9 },
  balanced: { name: 'Balanced', aggression: 0.55, caution: 0.5, greed: 0.55, expansion: 0.5, adaptability: 0.6, persistence: 0.5, opportunism: 0.55 },
};
const clamp01 = v => Math.max(0, Math.min(1, v));

// ---------------------------------------------------------------------------------------------
// Behaviour trees (tiny): every node returns 'success', 'failure' or 'running' and writes its
// name in the blackboard trace, which the debug panel shows as the active path.
// ---------------------------------------------------------------------------------------------
const BT_OK = 'success', BT_FAIL = 'failure', BT_RUN = 'running';
const BT = {
  seq: (name, ...kids) => ({ name, tick(bb) { for (const k of kids) { const r = k.tick(bb); if (r !== BT_OK) return bb.note(name, r); } return bb.note(name, BT_OK); } }),
  sel: (name, ...kids) => ({ name, tick(bb) { for (const k of kids) { const r = k.tick(bb); if (r !== BT_FAIL) return bb.note(name, r); } return bb.note(name, BT_FAIL); } }),
  cond: (name, f) => ({ name, tick(bb) { return bb.note(name, f(bb) ? BT_OK : BT_FAIL); } }),
  act: (name, f) => ({ name, tick(bb) { const r = f(bb); return bb.note(name, r === true ? BT_OK : r === false ? BT_FAIL : r || BT_RUN); } }),
  // runs every child whatever happens (upkeep tasks)
  all: (name, ...kids) => ({ name, tick(bb) { for (const k of kids) k.tick(bb); return bb.note(name, BT_OK); } }),
};
class Blackboard {
  constructor(ai, view, cmd, ctx) { this.ai = ai; this.view = view; this.cmd = cmd; this.ctx = ctx; this.trace = []; }
  note(name, r) { if (name) this.trace.push([name, r]); return r; }
}

// ---------------------------------------------------------------------------------------------
// Opponent intelligence (fog of war only)
// ---------------------------------------------------------------------------------------------
const HYPOTHESES = {
  rush: 'Military rush',
  boom: 'Economic boom',
  incoming: 'Attack coming',
  weak: 'Weak defences',
  turtle: 'Turtling (towers)',
  tech: 'Tech (knights / siege)',
};
class OpponentIntel {
  constructor(ai) {
    this.ai = ai;
    this.seen = new Map();          // enemy unit id -> { type, t, x, y }
    this.hits = [];                 // where we were hit: { x, y, t } (tiles)
    this.conf = Object.fromEntries(Object.keys(HYPOTHESES).map(k => [k, 0]));
    this.why = {};
    this.massed = 0;                // enemy soldiers seen near our base lately
    this.lastAttackRepelled = -1e9;
  }
  noteHit(x, y, t) { this.hits.push({ x, y, t }); if (this.hits.length > 60) this.hits.shift(); }
  update(view, now) {
    const ai = this.ai, [hx, hy] = ai.home || [0, 0];
    for (const e of view.enemyUnits()) this.seen.set(e.id, { type: e.type, t: now, x: e.tx, y: e.ty, worker: !!e.def.worker });
    for (const [id, s] of this.seen) if (now - s.t > 240) this.seen.delete(id);
    const recent = [...this.seen.values()].filter(s => now - s.t < 120);
    const soldiers = recent.filter(s => !s.worker), workers = recent.filter(s => s.worker);
    const known = [...ai.k.known.values()].filter(k => k.b.targetable);
    const count = t => known.filter(k => k.type === t).length;
    const halls = count('townhall') + count('keep'), barracks = count('barracks'), towers = known.filter(k => /tower/.test(k.type)).length;
    // soldiers close to our base in the last 40 s, and whether they come closer
    const near = soldiers.filter(s => now - s.t < 40 && Math.hypot(s.x - hx, s.y - hy) < 22);
    this.massed = near.length;
    // repeated hits on one area of our base = a weak spot they found
    const sectors = new Map();
    for (const h of this.hits) if (now - h.t < 180) { const k = (h.x >> 3) + ',' + (h.y >> 3); sectors.set(k, (sectors.get(k) || 0) + 1); }
    let weakSpot = null, wn = 0; for (const [k, n] of sectors) if (n > wn) { wn = n; weakSpot = k; }
    this.weakSpot = wn >= 3 ? weakSpot.split(',').map(v => +v * 8 + 4) : null;
    // enemy base looked at recently?
    const eh = known.find(k => k.b.def.hall);
    const baseSeen = eh ? now - ai.k.seenAt[Math.min(ai.k.ch - 1, (eh.b.ty >> 3)) * ai.k.cw + Math.min(ai.k.cw - 1, (eh.b.tx >> 3))] < 60 : false;
    const guards = eh ? soldiers.filter(s => now - s.t < 60 && Math.hypot(s.x - eh.b.tx, s.y - eh.b.ty) < 12).length : 0;
    const target = {
      rush: clamp01(barracks / 3 + soldiers.length / Math.max(4, soldiers.length + workers.length) * 0.6 - (now > 600 ? 0.2 : 0)),
      boom: clamp01((halls - 1) * 0.5 + (workers.length >= 8 && soldiers.length < 4 ? 0.4 : 0)),
      incoming: clamp01(near.length / 6 + (this.hits.some(h => now - h.t < 20) ? 0.3 : 0)),
      weak: baseSeen ? clamp01(1 - (towers * 0.35 + guards * 0.15)) : 0,
      turtle: clamp01(towers / 3),
      tech: clamp01(recent.filter(s => s.type === 'knight' || s.type === 'ballista').length / 4 + (count('stables') ? 0.3 : 0)),
    };
    this.why = {
      rush: `${barracks} barracks known, ${soldiers.length} soldiers / ${workers.length} peasants seen`,
      boom: `${halls} halls known, ${workers.length} peasants seen`,
      incoming: `${near.length} soldiers near our base lately${this.weakSpot ? ', weak spot at ' + this.weakSpot.join(',') : ''}`,
      weak: baseSeen ? `${towers} towers, ${guards} guards at their hall` : 'their base not seen lately',
      turtle: `${towers} towers known`,
      tech: `${recent.filter(s => s.type === 'knight').length} knights, ${recent.filter(s => s.type === 'ballista').length} ballistas seen`,
    };
    // confidence moves slowly towards the evidence (adaptable personalities follow it faster)
    const a = 0.12 + 0.25 * (ai.P.adaptability || 0.5);
    for (const k in target) this.conf[k] += (target[k] - this.conf[k]) * a;
  }
  // ghosts: enemy soldiers seen lately but out of sight now (for the influence map)
  ghosts(now) { return [...this.seen.values()].filter(s => !s.worker && now - s.t < 60); }
}

// ---------------------------------------------------------------------------------------------
// Influence maps (cells of 4x4 tiles)
// ---------------------------------------------------------------------------------------------
const TYPICAL_POWER = { footman: 540, archer: 470, knight: 1080, ballista: 1700, peon: 75 };
class InfluenceMap {
  constructor(world) {
    this.C = 4; this.w = Math.ceil(world.W / 4); this.h = Math.ceil(world.H / 4);
    const n = this.w * this.h;
    this.own = new Float32Array(n); this.enemy = new Float32Array(n); this.explore = new Float32Array(n); this.value = new Float32Array(n);
  }
  spread(layer, x, y, p, r = 3) { // x, y in tiles
    const cx = Math.floor(x / this.C), cy = Math.floor(y / this.C);
    for (let yy = Math.max(0, cy - r); yy <= Math.min(this.h - 1, cy + r); yy++)
      for (let xx = Math.max(0, cx - r); xx <= Math.min(this.w - 1, cx + r); xx++) {
        const d = Math.hypot(xx - cx, yy - cy); if (d > r) continue;
        layer[yy * this.w + xx] += p / (1 + d * d * 0.6);
      }
  }
  compute(ai, view, now) {
    this.own.fill(0); this.enemy.fill(0); this.value.fill(0);
    for (const u of ai.army(view)) this.spread(this.own, u.tx, u.ty, combatPower(u));
    for (const b of view.buildings()) if (b.def.attack && b.built) this.spread(this.own, b.tx + 1, b.ty + 1, combatPower(b), 2);
    const inSight = new Set(view.enemyUnits().map(e => e.id));
    for (const e of view.enemyUnits()) if (!e.def.worker) this.spread(this.enemy, e.tx, e.ty, combatPower(e));
    for (const g of ai.intel.ghosts(now)) { // remembered, fading
      if (inSight.has(g.id)) continue;
      this.spread(this.enemy, g.x, g.y, (TYPICAL_POWER[g.type] || 400) * (1 - (now - g.t) / 60));
    }
    const value = { townhall: 7, keep: 7, barracks: 6, stables: 5, farm: 5, blacksmith: 4, lumbermill: 4, scouttower: 2, guardtower: 3, cannontower: 3 };
    for (const b of view.enemyBuildings()) {
      if (b.def.attack && b.built) this.spread(this.enemy, b.tx + 1, b.ty + 1, combatPower(b), 2);
      this.spread(this.value, b.tx + 1, b.ty + 1, value[b.type] || 2, 1);
    }
    // explore: unexplored = 1, else how long since we looked (3 min = 1)
    const k = ai.k;
    for (let cy = 0; cy < this.h; cy++) for (let cx = 0; cx < this.w; cx++) {
      const tx = Math.min(ai.world.W - 1, cx * 4 + 2), ty = Math.min(ai.world.H - 1, cy * 4 + 2);
      const seen = k.seenAt[Math.min(k.ch - 1, ty >> 3) * k.cw + Math.min(k.cw - 1, tx >> 3)];
      this.explore[cy * this.w + cx] = !k.explored[ty * ai.world.W + tx] ? 1 : clamp01((now - seen) / 180);
    }
  }
  at(layer, x, y) { return layer[Math.min(this.h - 1, Math.floor(y / this.C)) * this.w + Math.min(this.w - 1, Math.floor(x / this.C))] || 0; }
  // the cell with the best trade-off between what it is worth and how dangerous it is for a force of `power`
  bestTarget(power) {
    let best = -1, bs = -Infinity;
    for (let i = 0; i < this.value.length; i++) {
      if (this.value[i] <= 0.3) continue;
      const s = this.value[i] * 2 - this.enemy[i] / Math.max(1, power) * 6;
      if (s > bs) { bs = s; best = i; }
    }
    return best < 0 ? null : { x: (best % this.w) * 4 + 2, y: ((best / this.w) | 0) * 4 + 2, score: bs };
  }
  // the safest cell (own - enemy) within `r` cells of (x, y) tiles
  safest(x, y, r = 4) {
    const cx = Math.floor(x / 4), cy = Math.floor(y / 4); let best = null, bs = -Infinity;
    for (let yy = Math.max(0, cy - r); yy <= Math.min(this.h - 1, cy + r); yy++) for (let xx = Math.max(0, cx - r); xx <= Math.min(this.w - 1, cx + r); xx++) {
      const i = yy * this.w + xx, s = this.own[i] - this.enemy[i] * 1.5 - Math.hypot(xx - cx, yy - cy) * 50;
      if (s > bs) { bs = s; best = [xx * 4 + 2, yy * 4 + 2]; }
    }
    return best;
  }
}

// ---------------------------------------------------------------------------------------------
// GOAP: facts, goals and actions
// ---------------------------------------------------------------------------------------------
const GOALS = {
  economy:  { name: 'Develop the economy', want: ['peonsOK', 'foodOK'] },
  army:     { name: 'Build an army', want: ['armyReady'] },
  defend:   { name: 'Defend the base', want: ['baseSecure'] },
  explore:  { name: 'Explore the map', want: ['enemyBaseKnown', 'mapFresh'] },
  expand:   { name: 'Expand', want: ['expanded'] },
  prepare:  { name: 'Prepare an attack', want: ['armyGathered', 'upgraded'] },
  attack:   { name: 'Attack', want: ['enemyHit'] },
  counter:  { name: 'Counter-attack', want: ['enemyHit'] },
  harass:   { name: 'Strike a weak spot', want: ['enemyEconHit'] },
};
// cost(ai, ctx): Infinity = not possible now
const ACTIONS = [
  { id: 'buildFarm', name: 'Build a farm', pre: [], eff: ['foodOK'], cost: () => 1 },
  { id: 'trainPeasants', name: 'Train peasants', pre: ['foodOK'], eff: ['peonsOK'], cost: () => 2 },
  { id: 'buildBarracks', name: 'Build a barracks', pre: [], eff: ['hasBarracks'], cost: () => 3 },
  { id: 'buildLumbermill', name: 'Build a lumber mill', pre: ['hasBarracks'], eff: ['hasLumbermill'], cost: () => 2 },
  { id: 'buildBlacksmith', name: 'Build a blacksmith', pre: ['hasLumbermill'], eff: ['hasBlacksmith'], cost: () => 2 },
  { id: 'upgradeKeep', name: 'Upgrade to a keep', pre: ['hasBarracks'], eff: ['hasKeep'], cost: (ai, c) => 3 + c.P.aggression },
  { id: 'buildStables', name: 'Build stables', pre: ['hasKeep', 'hasBlacksmith'], eff: ['hasStables'], cost: () => 2 },
  { id: 'trainArmy', name: 'Train soldiers', pre: ['hasBarracks', 'foodOK'], eff: ['armyReady'], cost: (ai, c) => 3 },
  { id: 'trainKnights', name: 'Train knights', pre: ['hasStables', 'foodOK'], eff: ['armyReady'], cost: (ai, c) => c.enemyArchers ? 1.5 : 2.5 },
  { id: 'research', name: 'Research upgrades', pre: ['hasBlacksmith'], eff: ['upgraded'], cost: (ai, c) => 2 + (c.gold < 1200 ? 3 : 0) },
  { id: 'skipUpgrades', name: 'No time for upgrades', pre: [], eff: ['upgraded'], cost: (ai, c) => 1 + 4 * c.P.caution },
  { id: 'fightInBase', name: 'Fight the intruders', pre: [], eff: ['baseSecure'], cost: (ai, c) => c.threatPower > 0 ? 0.5 : Infinity },
  { id: 'holdChoke', name: 'Hold the choke point', pre: ['armyReady'], eff: ['baseSecure'], cost: (ai, c) => ai.map ? 1.5 : Infinity },
  { id: 'buildTower', name: 'Build a defensive tower', pre: ['hasLumbermill'], eff: ['baseSecure'], cost: (ai, c) => c.towers >= 3 ? Infinity : 1 + 3 * (1 - c.P.caution) + c.towers },
  { id: 'holyVision', name: 'Holy Vision on the enemy', pre: [], eff: ['enemyBaseKnown', 'mapFresh'], cost: (ai, c) => c.visionReady ? 0.5 : Infinity },
  { id: 'scout', name: 'Send a scout', pre: [], eff: ['enemyBaseKnown', 'mapFresh'], cost: (ai, c) => 3 },
  { id: 'probe', name: 'Probe with a few soldiers', pre: ['hasBarracks'], eff: ['enemyBaseKnown', 'mapFresh'], cost: (ai, c) => c.armyN >= 4 ? 2.5 + c.P.caution * 2 : Infinity },
  { id: 'gather', name: 'Gather the army at the staging point', pre: ['armyReady'], eff: ['armyGathered'], cost: () => 1 },
  { id: 'attackMain', name: 'Attack by the main road', pre: ['armyGathered', 'enemyBaseKnown'], eff: ['enemyHit'], cost: (ai, c) => 2 + c.towersOnRoad * 2 },
  { id: 'searchDestroy', name: 'Search and destroy (base unknown)', pre: ['armyGathered'], eff: ['enemyHit'], cost: (ai, c) => c.facts.enemyBaseKnown ? Infinity : 4 - c.P.aggression },
  { id: 'attackFlank', name: 'Attack by the side road', pre: ['armyGathered', 'enemyBaseKnown'], eff: ['enemyHit'], cost: (ai, c) => ai.map && ai.map.altUseful ? 3.2 - c.P.opportunism : Infinity },
  { id: 'harass', name: 'Raid their peasants', pre: ['enemyBaseKnown', 'hasBarracks'], eff: ['enemyEconHit'], cost: (ai, c) => c.armyN >= 3 ? 2 : Infinity },
  { id: 'buildHall', name: 'Build a town hall at a new mine', pre: ['peonsOK'], eff: ['expanded'], cost: (ai, c) => c.freeMine ? 3 : Infinity },
];
const FACT_NAMES = ['hasBarracks', 'hasLumbermill', 'hasBlacksmith', 'hasKeep', 'hasStables', 'foodOK', 'peonsOK', 'armyReady', 'armyGathered',
  'enemyBaseKnown', 'mapFresh', 'baseSecure', 'expanded', 'upgraded', 'enemyHit', 'enemyEconHit'];
const FACT_BIT = Object.fromEntries(FACT_NAMES.map((f, i) => [f, 1 << i]));
const maskOf = list => list.reduce((m, f) => m | FACT_BIT[f], 0);

// A* over fact masks; returns a list of actions or null
function goapPlan(ai, ctx, startMask, goalMask, banned) {
  const acts = ACTIONS.map(a => ({ a, pre: maskOf(a.pre), eff: maskOf(a.eff), c: banned.has(a.id) ? Infinity : a.cost(ai, ctx) })).filter(x => isFinite(x.c));
  const h = m => { let n = 0, miss = goalMask & ~m; while (miss) { n += miss & 1; miss >>>= 1; } return n; };
  const open = [{ m: startMask, g: 0, f: h(startMask), plan: [] }], best = new Map([[startMask, 0]]);
  let guard = 0;
  while (open.length && guard++ < 4000) {
    open.sort((x, y) => x.f - y.f);
    const n = open.shift();
    if ((n.m & goalMask) === goalMask) return n.plan;
    if (n.plan.length >= 8) continue;
    for (const x of acts) {
      if ((n.m & x.pre) !== x.pre || (n.m | x.eff) === n.m) continue;
      const m = n.m | x.eff, g = n.g + x.c;
      if (best.has(m) && best.get(m) <= g) continue;
      best.set(m, g); open.push({ m, g, f: g + h(m), plan: [...n.plan, x.a] });
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// The Commander
// ---------------------------------------------------------------------------------------------
class CommanderAI extends HardcoreAI {
  constructor(world, player, opts = {}) {
    const key = opts.personality in PERSONALITIES ? opts.personality : opts.personality === 'random' ? Object.keys(PERSONALITIES)[Math.floor(Math.random() * 4)] : 'balanced';
    const P = { ...PERSONALITIES[key] };
    // a little variety in every game, so a profile is never fully predictable
    if (!opts.traits) for (const t of PERSONALITY_TRAITS) P[t] = Math.round(clamp01(P[t] + (Math.random() - 0.5) * 0.16) * 100) / 100;
    else Object.assign(P, opts.traits);
    super(world, player, { ...opts, L: CommanderAI.levelFor(P) });
    this.personality = key; this.P = P;
    this.interval = 0.4;
    this.intel = new OpponentIntel(this);
    this.imap = new InfluenceMap(world);
    this.goal = null; this.goalSince = -1e9; this.nextStrategic = 0; this.nextTactical = 0;
    this.plan = []; this.step = 0; this.stepSince = 0; this.banned = new Map(); // action id -> until (failed recently)
    this.scores = []; this.log = []; this.trace = []; this.tactic = { state: 'idle', ratio: 0, note: '' };
    this.ctx = null; this.fails = {};
  }
  // the scripted helpers read their settings from L: derive them from the personality
  static levelFor(P) {
    const base = AI_LEVELS.hardcore;
    return { ...base, name: 'Commander', interval: 0.4, budget: 12,
      peons: Math.round(10 + P.greed * 8), peonsPerMine: 5, peonMargin: Math.round(6 + P.greed * 6),
      towers: Math.round(P.caution * 3), margin: 0.9 + P.caution * 0.9, retreat: 0.3 + P.caution * 0.4,
      mix: { footman: 3, archer: 2, knight: 2, ballista: 1 }, adapt: P.adaptability > 0.4 ? 1 : 0, keepQueued: 2,
      raidSize: Math.round(1 + P.opportunism * 3), raidStart: 200, raidEvery: Math.round(150 - P.opportunism * 90), raidMinArmy: 5,
      defenceShare: 0.1 + P.caution * 0.3, defenceMax: Math.round(2 + P.caution * 5), fleeHp: 0.2 + P.caution * 0.25,
      firstAttack: Math.round(120 + P.greed * 180), waveMin: 4, waveGrow: 0, waveMax: 40, upgradeReserve: 500, upgradeArmy: 3 };
  }
  logEvent(text) { this.log.unshift({ t: Math.round(this.world.time), text }); if (this.log.length > 40) this.log.pop(); }
  onAttacked(victim, from) {
    super.onAttacked(victim, from);
    if (from && victim) this.intel.noteHit(victim.tx ?? victim.cx / TILE, victim.ty ?? victim.cy / TILE, this.world.time);
  }

  think(view, cmd) {
    if (!this.started) { this.init(view); this.logEvent(`Personality: ${this.P.name}`); }
    const now = this.world.time;
    cmd.budget = this.L.budget;
    this.k.update();
    if (now - this.mapT > 25) { this.analyzeMap(view); this.mapT = now; }
    for (const e of view.enemyUnits()) this.seenTypes.set(e.id, { type: e.type, t: now });
    for (const [id, s] of this.intel.seen) { // enemies seen falling (their last spot is in sight and they are gone) are forgotten
      const i = s.y * this.world.W + s.x; if (!this.k.visible[i]) continue;
      const u = this.world.unitById(id); if (!u || !u.alive) { this.intel.seen.delete(id); this.seenTypes.delete(id); }
    }
    this.L = { ...this.baseL, mix: this.baseL.adapt === 0 ? this.baseL.mix : this.counterMix(view), keepQueued: view.gold > 2000 ? 3 : 2 }; // adapt the army to what was seen
    const hall = view.halls()[0] || view.buildings().find(b => b.def.hall);
    if (hall) this.home = [hall.cx / TILE, hall.cy / TILE];
    for (const id of [...this.roles.keys()]) if (!this.world.units.some(u => u.id === id && u.alive)) this.roles.delete(id);

    // tactical level: situation, plan step, upkeep
    if (now >= this.nextTactical) {
      this.nextTactical = now + 2.5;
      this.intel.update(view, now);
      this.imap.compute(this, view, now);
      this.ctx = this.context(view, hall);
      // strategic level: on schedule, or at once when the base is in danger / the plan is over
      const emergency = this.ctx.threatPower > 0 && this.goal !== 'defend' && this.ctx.threatPower > this.ctx.homePower * 0.3;
      if (now >= this.nextStrategic || emergency || !this.plan.length || this.step >= this.plan.length) this.strategic(view, emergency);
      const bb = new Blackboard(this, view, cmd, this.ctx);
      this.executeStep(bb);
      this.upkeep(bb);
      this.trace = bb.trace;
    }
    // execution level: a reflex against intruders whatever the goal (the Defend goal adds towers, the choke...)
    if (now >= (this.nextReflex || 0)) {
      this.nextReflex = now + 1;
      const threats = this.threats(view);
      if (threats.length) this.defend(view, cmd, threats);
    }
    // each fighting unit picks its target
    this.fights(view, cmd);
    this.retreatWounded(view, cmd);
    this.report(view);
  }

  // ---------- what the AI knows about the situation (fog of war only) ----------
  context(view, hall) {
    const now = this.world.time, army = this.army(view), threats = this.threats(view);
    const has = t => view.buildings(t, true).length > 0, food = view.food();
    const armyPower = army.reduce((s, u) => s + combatPower(u), 0);
    const enemyEst = Math.max(this.enemyArmyEstimate(view), 300 + now * 2.5); // the unknown is not zero
    const threatPower = threats.reduce((s, e) => s + combatPower(e), 0);
    const home = army.filter(u => this.role(u) !== 'attack' && this.role(u) !== 'raid');
    const homePower = home.reduce((s, u) => s + combatPower(u), 0);
    const peons = view.units('peon').length;
    const served = new Set(); for (const h of view.halls()) for (const m of view.reachableMines(h)) if (view.dist(h, m) < 15) served.add(m);
    const goldLeft = [...served].reduce((s, m) => s + m.gold, 0);
    const freeMine = view.mines().some(m => view.halls().every(h => view.dist(h, m) > 12) && this.enemyPowerNear(view, m.cx, m.cy, 10) === 0);
    const knights = view.units('knight');
    const R = RULES.research.holyvision;
    const enemyHall = view.enemyBuildings().find(b => b.def.hall);
    const towersOnRoad = this.map ? view.enemyBuildings().filter(b => b.def.attack && this.map.road.some(i => Math.hypot((i % this.world.W) * TILE - b.cx, ((i / this.world.W) | 0) * TILE - b.cy) < 8 * TILE)).length : 0;
    const P = this.P, I = this.intel.conf;
    const need = enemyEst * (0.8 + P.caution * 0.8);
    const attackers = army.filter(u => this.role(u) === 'attack');
    const ctx = {
      P, now, gold: view.gold, wood: view.wood, peons, army: armyPower, armyN: army.length, enemyEst, threatPower, homePower, threats,
      peonTarget: this.peonTarget || this.L.peons, foodRoom: food.supply - food.used, goldLeft, freeMine, need,
      towers: view.buildings().filter(b => /tower/.test(b.type)).length,
      visionReady: this.world.hasResearched(this.player, 'holyvision') && knights.some(k => k.mana >= R.mana + 20),
      enemyArchers: [...this.seenTypes.values()].filter(s => s.type === 'archer' && now - s.t < 150).length >= 3,
      enemyHall, towersOnRoad, attackers,
    };
    const fresh = enemyHall && now - (this.k.known.get(enemyHall.id) || { last: -1e9 }).last < 150;
    ctx.facts = {
      hasBarracks: has('barracks'), hasLumbermill: has('lumbermill'), hasBlacksmith: has('blacksmith'),
      hasKeep: has('keep'), hasStables: has('stables'),
      foodOK: food.supply - food.used >= 2 || food.supply >= 200,
      peonsOK: peons >= Math.min(this.L.peons, this.peonTarget || this.L.peons),
      armyReady: armyPower >= need,
      armyGathered: this.force.state === 'gathered' || this.force.state === 'march',
      enemyBaseKnown: !!enemyHall, mapFresh: !!fresh,
      baseSecure: threatPower === 0 && I.incoming < 0.5,
      expanded: view.halls().length >= 2 && goldLeft > 8000,
      upgraded: (this.world.hasResearched(this.player, 'swords1') && this.world.hasResearched(this.player, 'shields1')) || now < (this.skipUpgradesUntil || 0),
      enemyHit: false, enemyEconHit: false,
    };
    return ctx;
  }

  // ---------- strategic level: utility scores, goal, GOAP plan ----------
  utilities(c) {
    const P = c.P, I = this.intel.conf, f = c.facts, ratio = c.army / Math.max(1, c.enemyEst), t = c.now;
    const s = {};
    const r = (v, why) => ({ v: clamp01(v), why });
    s.economy = r(P.greed * (1 - c.peons / Math.max(1, c.peonTarget)) * 1.2 + (c.foodRoom < 2 ? 0.3 : 0) + (t < 120 ? 0.3 : 0),
      `${c.peons}/${c.peonTarget} peasants, food room ${c.foodRoom}`);
    s.army = r((1 - Math.min(1, ratio / (1 + P.caution * 0.6))) * (0.5 + P.aggression * 0.4) + I.rush * 0.3 * P.adaptability + (f.hasBarracks ? 0.1 : -0.2) + Math.min(0.25, t / 1200),
      `army ${Math.round(c.army)} vs estimated ${Math.round(c.enemyEst)} (×${ratio.toFixed(2)})`);
    s.defend = r(c.threatPower > 0 ? 0.6 + 0.4 * Math.min(1, c.threatPower / Math.max(1, c.homePower)) : I.incoming * (0.4 + P.caution * 0.5) + I.rush * 0.2 * P.caution,
      c.threatPower > 0 ? `${c.threats.length} enemies in the base` : `attack coming ${Math.round(I.incoming * 100)}%`);
    s.explore = r(!f.enemyBaseKnown ? (0.3 + 0.35 * P.opportunism) * (t > 180 && c.armyN >= 3 ? 1 : 0.5) + Math.min(0.2, t / 1500) : !f.mapFresh ? 0.25 + 0.3 * P.opportunism : 0.05,
      !f.enemyBaseKnown ? 'enemy base unknown' : f.mapFresh ? 'enemy base seen lately' : 'enemy base not seen for long');
    s.expand = r(P.expansion * (c.goldLeft < 12000 ? 0.9 : 0.35) * (c.freeMine ? 1 : 0) * (c.peons >= 8 ? 1 : 0.3) + I.boom * 0.2 * P.adaptability,
      `${Math.round(c.goldLeft)} gold left near our halls${c.freeMine ? ', a free mine known' : ', no free mine known'}`);
    s.prepare = r(f.enemyBaseKnown ? P.aggression * Math.min(1, ratio / (0.8 + P.caution)) * 0.9 : 0,
      `power ratio ×${ratio.toFixed(2)}`);
    s.attack = r(c.armyN >= 4 ? (P.aggression * 0.6 + I.weak * P.opportunism * 0.3) * Math.min(1.2, ratio / (0.7 + P.caution * 0.9)) * (f.enemyBaseKnown ? 1 : 0.75) - (c.threatPower > 0 ? 0.5 : 0) : 0,
      `ratio ×${ratio.toFixed(2)}, weak defences ${Math.round(I.weak * 100)}%`);
    const repelled = t - this.intel.lastAttackRepelled < 45;
    s.counter = r(repelled && f.enemyBaseKnown && c.armyN >= 3 ? 0.55 + P.opportunism * 0.3 + P.aggression * 0.2 : 0, repelled ? 'their attack was just repelled' : '-');
    s.harass = r(f.enemyBaseKnown && c.armyN >= 3 ? P.opportunism * (0.3 + I.weak * 0.4 + I.boom * 0.4) : 0,
      `weak ${Math.round(I.weak * 100)}%, boom ${Math.round(I.boom * 100)}%`);
    // goals that failed lately are less attractive (frustration), persistent personalities insist more
    for (const k in s) { const n = (this.fails[k] || []).filter(x => t - x < 240).length; if (n) { s[k].v -= n * 0.15 * (1.2 - P.persistence); s[k].why += ` · failed ${n}× lately`; } }
    // a little randomness: the AI can take a risk or make a mistake
    for (const k in s) s[k].v = clamp01(s[k].v + (Math.random() - 0.5) * 0.06);
    return s;
  }
  strategic(view, emergency) {
    const c = this.ctx, now = c.now, s = this.utilities(c);
    // inertia: the current goal keeps a bonus while it still makes sense
    if (this.goal && s[this.goal]) s[this.goal].v = clamp01(s[this.goal].v + 0.12 + 0.18 * this.P.persistence);
    const ranked = Object.entries(s).sort((a, b) => b[1].v - a[1].v);
    this.scores = ranked.map(([k, x]) => ({ goal: k, name: GOALS[k].name, v: x.v, why: x.why }));
    let pick = ranked[0][0];
    if (emergency) { const i = ranked.findIndex(([k]) => k === 'defend'); if (i > 0) ranked.unshift(...ranked.splice(i, 1)); } // danger first
    const startMask = maskOf(FACT_NAMES.filter(f => c.facts[f]));
    const planDone = !this.plan.length || this.step >= this.plan.length;
    // try the goals in order until one has a plan (and is not already satisfied)
    for (const [k] of ranked) {
      const want = maskOf(GOALS[k].want);
      if ((startMask & want) === want) continue;
      const banned = new Set([...this.banned].filter(([, until]) => until > now).map(([id]) => id));
      const plan = goapPlan(this, c, startMask, want, banned);
      if (!plan || !plan.length) continue;
      pick = k;
      if (pick !== this.goal || planDone || emergency) {
        if (pick !== this.goal) this.logEvent(`Goal: ${GOALS[pick].name} (${Math.round(s[pick].v * 100)}%) — ${s[pick].why}${emergency ? ' [emergency]' : ''}`);
        else this.logEvent(`New plan for ${GOALS[pick].name}`);
        this.goal = pick; this.goalSince = now;
        this.plan = plan; this.step = 0; this.stepSince = now;
        this.logEvent('Plan: ' + plan.map(a => a.name).join(' → '));
      }
      break;
    }
    // next review: persistent personalities keep their plan longer
    this.nextStrategic = now + 10 + 20 * this.P.persistence;
  }

  // ---------- tactical level: run the current plan step ----------
  executeStep(bb) {
    const now = this.world.time, a = this.plan[this.step];
    if (!a) return;
    const f = this.ctx.facts;
    // preconditions broken: plan again
    if (a.pre.some(p => !f[p])) { this.logEvent(`"${a.name}": ${a.pre.filter(p => !f[p]).join(', ')} no longer true — replanning`); this.plan = []; return; }
    const r = BT_STEPS[a.id] ? BT_STEPS[a.id].tick(bb) : BT_FAIL;
    const effOK = a.eff.every(e => f[e]) && !['attackMain', 'attackFlank', 'harass', 'fightInBase'].includes(a.id);
    const timeout = now - this.stepSince > (a.id.startsWith('attack') ? 240 : a.id === 'trainArmy' || a.id === 'trainKnights' ? 180 : 100);
    if (r === BT_OK || effOK) { this.logEvent(`✓ ${a.name}`); this.step++; this.stepSince = now; }
    else if (r === BT_FAIL || timeout) {
      this.logEvent(`✗ ${a.name}${timeout ? ' (too long)' : ''} — another way next time`);
      this.banned.set(a.id, now + 60); this.plan = [];
      (this.fails[this.goal] || (this.fails[this.goal] = [])).push(now);
    }
  }
  // always running: workers, food, production in the background, repairs, healing
  upkeep(bb) { BT_UPKEEP.tick(bb); }

  // ---------- army helpers for the plan steps ----------
  attackers(view) { return this.army(view).filter(u => this.role(u) === 'attack'); }
  sendWave(view, cmd, goal) {
    const home = this.army(view).filter(u => this.role(u) === 'home' || this.role(u) === 'defence');
    const keep = Math.round(home.length * this.P.caution * 0.25);
    const go = home.sort((a, b) => combatPower(b) - combatPower(a)).slice(0, Math.max(1, home.length - keep));
    for (const u of go) { this.roles.set(u.id, 'attack'); if (cmd.canAct) cmd.attackMove(u, goal[0], goal[1]); }
    return go.length;
  }
  // tactical evaluation around the force: engage with a local advantage, else fall back
  tacticalAttack(bb, flank) {
    const { view, cmd, ctx } = bb, now = this.world.time, f = this.force;
    const att = this.attackers(view);
    if (!att.length) { f.state = 'idle'; this.tactic = { state: 'idle', ratio: 0, note: 'no attackers left' }; return BT_FAIL; }
    const [cx, cy] = this.centroid(att), tx = cx / TILE, ty = cy / TILE;
    const ours = att.reduce((s, u) => s + combatPower(u), 0);
    const local = this.imap.at(this.imap.enemy, tx, ty), reinforce = ctx.homePower * 0.3;
    const ratio = (ours + reinforce) / Math.max(1, local);
    const accept = 0.7 + this.P.caution * 0.8 - this.P.aggression * 0.3;
    if (local > 0 && ratio < accept) { // outnumbered here: back to a safe cell, wait for reinforcements
      const safe = this.imap.safest(this.home[0], this.home[1], 3) || this.map && this.map.choke || this.home;
      for (const u of att) { this.roles.set(u.id, 'home'); if (cmd.canAct) cmd.move(u, safe[0] | 0, safe[1] | 0); }
      f.state = 'idle'; f.target = null;
      this.tactic = { state: 'retreat', ratio, note: `local power ×${ratio.toFixed(2)} < ×${accept.toFixed(2)}: retreat to ${safe.map(v => v | 0).join(',')}` };
      this.logEvent(`Retreat: ×${ratio.toFixed(2)} against them near ${tx | 0},${ty | 0}`);
      return BT_FAIL;
    }
    // route by the side road first (flank), then the target cell of the influence map
    if (flank && f.route === undefined) f.route = this.map && this.map.altUseful ? [...this.map.altWaypoints] : [];
    if (flank && f.route && f.route.length) {
      const wp = f.route[0];
      if (Math.hypot(tx - wp[0], ty - wp[1]) < 4 || now - (f.routeT || (f.routeT = now)) > 30) { f.route.shift(); f.routeT = now; }
      else { for (const u of att) if (cmd.canAct && !u.attackTarget && !u.moving) cmd.attackMove(u, wp[0], wp[1]);
        this.tactic = { state: 'flanking', ratio, note: `waypoint ${wp.join(',')}` }; return BT_RUN; }
    }
    let tgt = this.imap.bestTarget(ours);
    if (!tgt) { // nothing known to attack: the army searches where we know the least
      if (!f.explore || Math.hypot(f.explore[0] - tx, f.explore[1] - ty) < 4 || now - (f.exploreT || 0) > 45) { f.explore = this.exploreGoal(view, tx | 0, ty | 0); f.exploreT = now; }
      if (!f.explore) { this.tactic = { state: 'no target', ratio, note: 'nothing to attack, nothing to explore' }; f.state = 'idle'; for (const u of att) this.roles.set(u.id, 'home'); return BT_OK; }
      for (const u of att) if (cmd.canAct && !u.attackTarget && !u.moving) cmd.attackMove(u, f.explore[0], f.explore[1]);
      this.tactic = { state: 'searching', ratio, note: `army of ${att.length} searching towards ${f.explore.join(',')}` };
      return BT_RUN;
    }
    f.goal = [tgt.x, tgt.y];
    // keep together: the ones far behind catch up first
    const spread = Math.max(...att.map(u => Math.hypot(u.x - cx, u.y - cy) / TILE));
    for (const u of att) {
      if (!cmd.canAct) break;
      if (u.attackTarget || u.healTarget || u.casting) continue;
      if (spread > 9 && Math.hypot(u.x - cx, u.y - cy) / TILE > 5) { cmd.attackMove(u, tx | 0, ty | 0); continue; }
      if (!u.moving || u.attackMove < 0) cmd.attackMove(u, tgt.x, tgt.y);
    }
    this.tactic = { state: 'attacking', ratio, note: `target cell ${tgt.x},${tgt.y} (score ${tgt.score.toFixed(1)}), ${att.length} units` };
    // done when there is nothing worth hitting left around the target
    const left = view.enemyBuildings().filter(b => Math.hypot(b.tx - tgt.x, b.ty - tgt.y) < 6).length;
    if (!left && Math.hypot(tx - tgt.x, ty - tgt.y) < 5) { this.logEvent('Target area cleared'); return BT_OK; }
    return BT_RUN;
  }

  report(view) {
    const g = this.goal ? GOALS[this.goal].name : '—', a = this.plan[this.step];
    this.state = `${g}${a ? ' · ' + a.name : ''} · ${this.tactic.state}`;
    this.debug = `Commander (${this.P.name}) · ${view.units('peon').length} peasants · army ${this.army(view).length} · ${view.gold} gold / ${view.wood} lumber — ${this.state}`;
  }
  // everything the debug panel shows
  debugInfo() {
    const now = this.world.time;
    return {
      kind: 'commander', name: this.P.name, traits: PERSONALITY_TRAITS.map(t => [t, this.P[t]]),
      goal: this.goal && GOALS[this.goal].name, goalFor: Math.round(now - this.goalSince), nextReview: Math.max(0, Math.round(this.nextStrategic - now)),
      scores: this.scores, plan: this.plan.map((a, i) => ({ name: a.name, state: i < this.step ? 'done' : i === this.step ? 'now' : 'next' })),
      stepFor: Math.round(now - this.stepSince), trace: this.trace, tactic: this.tactic,
      hypotheses: Object.keys(HYPOTHESES).map(k => ({ name: HYPOTHESES[k], conf: this.intel.conf[k], why: this.intel.why[k] || '' })),
      facts: this.ctx ? this.ctx.facts : {}, ctx: this.ctx ? { army: Math.round(this.ctx.army), enemy: Math.round(this.ctx.enemyEst), threat: Math.round(this.ctx.threatPower), gold: this.ctx.gold, wood: this.ctx.wood } : {},
      imap: this.imap, explored: this.k.explored, log: this.log, home: this.home,
    };
  }
  save() { const d = super.save(); d.personality = this.personality; d.traits = PERSONALITY_TRAITS.reduce((o, t) => (o[t] = this.P[t], o), {}); return d; }
}

// ---------------------------------------------------------------------------------------------
// Behaviour trees of the plan steps (one per GOAP action) and of the upkeep
// ---------------------------------------------------------------------------------------------
const hallOf = bb => bb.view.halls()[0];
const buildStep = (type, label) => BT.sel(label,
  BT.cond(`${label}: already there`, bb => bb.view.buildings(type, true).length > 0),
  BT.seq(`${label}: order it`,
    BT.cond('a town hall', bb => !!hallOf(bb)),
    BT.cond(`can afford ${BUILDING_TYPES[type].name}`, bb => bb.view.canAfford(BUILDING_TYPES[type].cost)),
    BT.act('send a peasant', bb => bb.ai.tryBuild(bb.view, bb.cmd, type, hallOf(bb)) ? BT_RUN : BT_FAIL)),
  BT.act('save money', () => BT_RUN));
const BT_STEPS = {
  buildFarm: BT.sel('Farm',
    BT.cond('food room', bb => bb.ctx.facts.foodOK),
    BT.act('build a farm', bb => (hallOf(bb) && bb.ai.tryBuild(bb.view, bb.cmd, 'farm', hallOf(bb))) ? BT_RUN : bb.view.canAfford(BUILDING_TYPES.farm.cost) ? BT_FAIL : BT_RUN)),
  trainPeasants: BT.act('train peasants (upkeep)', bb => bb.ctx.facts.peonsOK ? BT_OK : BT_RUN),
  buildBarracks: buildStep('barracks', 'Barracks'),
  buildLumbermill: buildStep('lumbermill', 'Lumber mill'),
  buildBlacksmith: buildStep('blacksmith', 'Blacksmith'),
  buildStables: BT.sel('Stables',
    BT.cond('stables there', bb => bb.view.buildings('stables', true).length > 0),
    BT.act('send a peasant', bb => { const k = bb.view.buildings('keep', true)[0]; return k && bb.ai.tryBuild(bb.view, bb.cmd, 'stables', k) ? BT_RUN : BT_RUN; })),
  upgradeKeep: BT.sel('Keep',
    BT.cond('keep there', bb => bb.view.buildings('keep', true).length > 0),
    BT.cond('upgrading', bb => bb.view.halls().some(h => h.upgrading)),
    BT.act('upgrade the hall', bb => { const h = bb.view.buildings('townhall', true)[0]; if (h && bb.view.canAfford(BUILDING_TYPES.keep.cost)) bb.cmd.upgrade(h, 'keep'); return BT_RUN; })),
  trainArmy: BT.seq('Soldiers',
    BT.act('train the mix', bb => { bb.ai.production(bb.view, bb.cmd); return BT_OK; }),
    BT.act('until the army is ready', bb => bb.ctx.facts.armyReady ? BT_OK : BT_RUN)),
  trainKnights: BT.seq('Knights',
    BT.act('train knights first', bb => { const s = bb.view.buildings('stables', true).find(b => !b.queue.length); if (s && bb.view.canAfford(UNIT_TYPES.knight.cost)) bb.cmd.train(s, 'knight'); bb.ai.production(bb.view, bb.cmd); return BT_OK; }),
    BT.act('until the army is ready', bb => bb.ctx.facts.armyReady ? BT_OK : BT_RUN)),
  research: BT.sel('Upgrades',
    BT.cond('swords and shields done', bb => bb.ctx.facts.upgraded),
    BT.act('research', bb => {
      for (const key of ['swords1', 'shields1', 'arrows1', ...(bb.view.units('ballista').length >= 2 ? ['ballista1', 'ballista2'] : [])]) {
        const R = RULES.research[key]; if (bb.ai.world.hasResearched(bb.ai.player, key) || (R.after && !bb.ai.world.hasResearched(bb.ai.player, R.after))) continue;
        if (bb.ai.world.buildings.some(b => b.owner === bb.ai.player && b.researching && b.researching.key === key)) continue;
        const b = bb.view.buildings(R.at, true).find(b => !b.researching && !b.queue.length);
        if (b && bb.view.canAfford(R)) bb.cmd.research(b, key);
      }
      return BT_RUN;
    })),
  skipUpgrades: BT.act('skip', bb => { bb.ai.skipUpgradesUntil = bb.ctx.now + 180; return BT_OK; }),
  probe: BT.act('probe with a few soldiers', bb => {
    const ai = bb.ai, now = bb.ctx.now;
    if (bb.ctx.facts.enemyBaseKnown) { for (const u of ai.army(bb.view)) if (ai.role(u) === 'probe') ai.roles.set(u.id, 'home'); return BT_OK; }
    let team = ai.army(bb.view).filter(u => ai.role(u) === 'probe');
    if (!team.length) { team = ai.army(bb.view).filter(u => ai.role(u) === 'home' && u.type !== 'ballista').slice(0, 3); for (const u of team) ai.roles.set(u.id, 'probe'); }
    if (!team.length) return BT_FAIL;
    if (!ai.probeGoal || now - ai.probeT > 40 || team.every(u => !u.moving && !u.attackTarget)) { ai.probeGoal = ai.exploreGoal(bb.view, team[0].tx, team[0].ty); ai.probeT = now; }
    if (ai.probeGoal) for (const u of team) if (!u.moving && !u.attackTarget && bb.cmd.canAct) bb.cmd.attackMove(u, ai.probeGoal[0], ai.probeGoal[1]);
    ai.tactic = { state: 'probing', ratio: 0, note: `${team.length} soldiers towards ${ai.probeGoal ? ai.probeGoal.join(',') : '?'}` };
    return BT_RUN;
  }),
  fightInBase: BT.sel('Defence',
    BT.cond('no intruders left', bb => bb.ctx.threatPower === 0 && (bb.ai.intel.lastAttackRepelled = bb.ai.world.time)),
    BT.act('everyone on the intruders', bb => { bb.ai.defend(bb.view, bb.cmd, bb.ctx.threats); bb.ai.tactic = { state: 'defending', ratio: bb.ctx.homePower / Math.max(1, bb.ctx.threatPower), note: `${bb.ctx.threats.length} intruders` }; return BT_RUN; })),
  holdChoke: BT.seq('Hold the choke',
    BT.act('defence squad on the choke', bb => { bb.ai.defenceSquad(bb.view, bb.cmd); return BT_OK; }),
    BT.act('everyone else behind it', bb => {
      const [x, y] = bb.ai.map.choke;
      for (const u of bb.ai.army(bb.view)) if (bb.ai.role(u) === 'home' && !u.attackTarget && !u.moving && Math.hypot(u.tx - x, u.ty - y) > 5 && bb.cmd.canAct) bb.cmd.attackMove(u, x, y);
      bb.ai.tactic = { state: 'holding', ratio: 0, note: `choke ${x},${y}` };
      return bb.ctx.threatPower === 0 && bb.ctx.now - bb.ai.stepSince > 30 ? BT_OK : BT_RUN; // hold a while, then review
    })),
  buildTower: BT.sel('Tower',
    BT.cond('tower standing', bb => bb.ctx.towers > 0 && bb.ctx.facts.baseSecure),
    BT.act('build a tower facing them', bb => {
      const h = hallOf(bb); if (!h) return BT_FAIL;
      for (const t of bb.view.buildings('scouttower', true)) if (!t.upgrading && bb.view.canAfford(BUILDING_TYPES.guardtower.cost)) bb.cmd.upgrade(t, 'guardtower');
      if (bb.view.buildings().some(b => /tower/.test(b.type) && !b.built)) return BT_RUN;
      bb.ai.tryBuild(bb.view, bb.cmd, 'scouttower', h, bb.ai.intel.weakSpot || bb.ai.enemyDirection(bb.view, h));
      return bb.ctx.towers > 0 ? BT_OK : BT_RUN;
    })),
  holyVision: BT.act('cast Holy Vision', bb => { bb.ai.visionAt = 0; bb.ai.holyVision(bb.view, bb.cmd); return bb.ctx.facts.enemyBaseKnown && bb.ctx.facts.mapFresh ? BT_OK : BT_RUN; }),
  scout: BT.act('scout', bb => {
    const ai = bb.ai, view = bb.view, f = bb.ctx.facts;
    let s = view.units().find(u => ai.role(u) === 'scout');
    if (f.enemyBaseKnown && f.mapFresh) { if (s) ai.roles.set(s.id, 'home'); return BT_OK; }
    if (!s) { // a soldier (the fastest), or a peasant when there is no army yet
      s = ai.army(view).filter(u => ai.role(u) === 'home' && u.type !== 'ballista').sort((a, b) => b.speed - a.speed)[0]
        || view.units('peon').find(p => !p.inside && !p.carry && p.job && p.job.kind !== 'build');
      if (!s) return BT_FAIL;
      ai.roles.set(s.id, 'scout'); ai.logEvent(`Scout: ${s.name}`);
    }
    // where were we hit from? else the next unexplored corner, else the least known area
    const goal = (ai.k.lastHit && bb.ctx.now - ai.k.lastHit.t < 90 && !f.enemyBaseKnown) ? [ai.k.lastHit.x / TILE | 0, ai.k.lastHit.y / TILE | 0]
      : f.enemyBaseKnown ? [bb.ctx.enemyHall.tx, bb.ctx.enemyHall.ty] : ai.exploreGoal(view, s.tx, s.ty);
    if (goal && !s.moving && bb.cmd.canAct) { if (s.def.worker) s.job = null; bb.cmd.move(s, goal[0], goal[1]); if (!s.moving) ai.k.revealExplored(goal[0], goal[1], 2); }
    ai.tactic = { state: 'scouting', ratio: 0, note: `${s.name} → ${goal ? goal.join(',') : '?'}` };
    return BT_RUN;
  }),
  gather: BT.act('gather at the staging point', bb => {
    const ai = bb.ai, f = ai.force, goal = ai.map ? ai.map.choke : ai.stagingPoint(bb.view);
    if (f.state !== 'gathering') { const n = ai.sendWave(bb.view, bb.cmd, goal); f.state = 'gathering'; f.since = bb.ctx.now; f.route = undefined; ai.logEvent(`Wave of ${n} gathers at ${goal.join(',')}`); }
    const att = ai.attackers(bb.view); if (!att.length) { f.state = 'idle'; return BT_FAIL; }
    const [cx, cy] = ai.centroid(att), spread = Math.max(...att.map(u => Math.hypot(u.x - cx, u.y - cy) / TILE));
    ai.tactic = { state: 'gathering', ratio: 0, note: `spread ${spread.toFixed(1)} tiles` };
    if (spread < 5 || bb.ctx.now - f.since > 25) { f.state = 'gathered'; return BT_OK; }
    for (const u of att) if (!u.moving && !u.attackTarget && bb.cmd.canAct && Math.hypot(u.tx - goal[0], u.ty - goal[1]) > 3) bb.cmd.attackMove(u, goal[0], goal[1]);
    return BT_RUN;
  }),
  searchDestroy: BT.act('march through the least known areas', bb => { bb.ai.force.state = 'march'; return bb.ai.tacticalAttack(bb, false); }),
  attackMain: BT.act('attack (influence map)', bb => { bb.ai.force.state = 'march'; return bb.ai.tacticalAttack(bb, false); }),
  attackFlank: BT.act('attack by the side road', bb => { bb.ai.force.state = 'march'; return bb.ai.tacticalAttack(bb, true); }),
  harass: BT.act('raid', bb => {
    const ai = bb.ai, R = ai.raid;
    if (R.state === 'idle' && R.done) { R.done = false; return BT_OK; }
    R.next = Math.min(R.next, bb.ctx.now); ai.raids(bb.view, bb.cmd);
    if (R.state === 'go' || R.state === 'back') { R.done = true; ai.tactic = { state: 'raid', ratio: 0, note: ai.state }; }
    return BT_RUN;
  }),
  buildHall: BT.sel('Expansion',
    BT.cond('second hall', bb => bb.ctx.facts.expanded),
    BT.act('town hall at a free mine', bb => {
      const ai = bb.ai, h = hallOf(bb); if (!h) return BT_FAIL;
      if (bb.view.buildings('townhall').some(b => !b.built)) return BT_RUN;
      if (!bb.view.canAfford(BUILDING_TYPES.townhall.cost)) return BT_RUN;
      const m = bb.view.mines().filter(m => bb.view.halls().every(x => bb.view.dist(x, m) > 12) && ai.enemyPowerNear(bb.view, m.cx, m.cy, 10) === 0)
        .sort((a, b) => bb.view.dist(h, a) - bb.view.dist(h, b))[0];
      return m && ai.tryBuild(bb.view, bb.cmd, 'townhall', m, null, 4, 7) ? BT_RUN : BT_FAIL;
    })),
};
const BT_UPKEEP = BT.all('Upkeep',
  BT.act('workers', bb => { const ai = bb.ai, L = ai.L; ai.economy(bb.view, bb.cmd, hallOf(bb)); return BT_OK; }),
  BT.sel('Food',
    BT.cond('enough food', bb => bb.ctx.foodRoom >= 2 + bb.view.buildings('barracks', true).length || bb.view.food().supply >= 200),
    BT.cond('farm on the way', bb => bb.view.buildings('farm').some(b => !b.built) || bb.view.units('peon').some(p => p.job && p.job.kind === 'build' && p.job.plan.type === 'farm')),
    BT.act('build a farm', bb => hallOf(bb) && bb.ai.tryBuild(bb.view, bb.cmd, 'farm', hallOf(bb)) ? BT_OK : BT_FAIL)),
  BT.sel('First barracks',
    BT.cond('has a barracks', bb => bb.view.buildings('barracks').length > 0),
    BT.cond('too early', bb => bb.ctx.peons < 5 - Math.round(bb.ctx.P.aggression * 2)),
    BT.act('build it', bb => hallOf(bb) && bb.ai.tryBuild(bb.view, bb.cmd, 'barracks', hallOf(bb)) ? BT_OK : BT_FAIL)),
  // money piling up: more production buildings, and the techs the army mix needs
  BT.sel('Grow production',
    BT.cond('no barracks yet (first one first)', bb => !bb.view.buildings('barracks', true).length),
    BT.act('one more barracks', bb => { const n = bb.view.buildings('barracks').length, h = hallOf(bb), c = bb.ctx;
      const want = Math.min(4, 1 + (c.peons >= 10 ? 1 : 0) + (c.gold > 1500 ? 1 : 0) + (c.gold > 1000 && c.P.aggression > 0.7 ? 1 : 0));
      return h && n >= 1 && n < want && bb.ai.tryBuild(bb.view, bb.cmd, 'barracks', h) ? BT_OK : BT_FAIL; }),
    BT.cond('money is spent', bb => bb.ctx.gold < 1300),
    BT.act('lumber mill (archers)', bb => !bb.view.buildings('lumbermill').length && hallOf(bb) && bb.ai.tryBuild(bb.view, bb.cmd, 'lumbermill', hallOf(bb)) ? BT_OK : BT_FAIL),
    BT.act('blacksmith (upgrades, knights)', bb => bb.view.buildings('lumbermill', true).length && !bb.view.buildings('blacksmith').length && hallOf(bb) && bb.ai.tryBuild(bb.view, bb.cmd, 'blacksmith', hallOf(bb)) ? BT_OK : BT_FAIL)),
  // spare money keeps the barracks busy (more for aggressive commanders, less for greedy ones)
  BT.sel('Background production',
    BT.cond('saving for the plan', bb => bb.ctx.gold < 300 + 700 * bb.ctx.P.greed * (bb.ai.goal === 'economy' || bb.ai.goal === 'expand' ? 1.5 : 0.4)),
    BT.act('train', bb => { bb.ai.production(bb.view, bb.cmd); return BT_OK; })),
  BT.act('Holy Vision now and then', bb => { bb.ai.holyVision(bb.view, bb.cmd); return BT_OK; }),
  BT.act('look for mines', bb => {
    const h = hallOf(bb), known = h && bb.view.reachableMines(h).some(m => bb.view.dist(h, m) < 15);
    bb.ai.prospectMin = known ? undefined : 1; // no gold mine known near the hall: one peasant explores at once
    bb.ai.prospecting(bb.view, bb.cmd); return BT_OK;
  }),
  BT.act('research Healing', bb => {
    const ai = bb.ai;
    if (bb.view.units('knight').length >= 2 && !ai.world.hasResearched(ai.player, 'healing')) { const b = bb.view.buildings('barracks', true).find(b => !b.researching && !b.queue.length); if (b && bb.view.gold > 1400) bb.cmd.research(b, 'healing'); }
    else if (bb.view.units('knight').length >= 2 && !ai.world.hasResearched(ai.player, 'holyvision') && ai.P.opportunism > 0.4) { const b = bb.view.buildings('barracks', true).find(b => !b.researching && !b.queue.length); if (b && bb.view.gold > 1200) bb.cmd.research(b, 'holyvision'); }
    return BT_OK;
  }),
);
