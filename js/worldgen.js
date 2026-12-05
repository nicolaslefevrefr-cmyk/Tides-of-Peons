// World generation
// 1) layout: two bases in opposite corner zones, a winding grass corridor between them,
//    fractal-noise forests, dirt patches (never touching forests), and a few clearings
//    deep in the forest where gold mines will sit (peons must cut their way in).
// 2) Wave Function Collapse over the real tiles: two tiles may touch only if their facing
//    edges (measured pixel by pixel on the sprite sheet, as forest / grass / dirt) agree.
//    The layout biases the choice and pins the interior of each zone.

const TILE = 32, GUTTER = 33;
const T_GRASS = 0, T_FOREST = 1, T_DIRT = 2;
const EDGE_CODE = { G: 0, F: 1, D: 2, L: 3 }; // L = light dirt (D = dark dirt)

function mulberry32(a) {
  return function () {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

const Tiles = TILE_TABLE.map(([r, c, f, g, d, w, group, edges]) => {
  const e = [0, 1, 2, 3].map(k => Uint8Array.from(edges.substr(k * 32, 32), ch => EDGE_CODE[ch]));
  const stumps = group === 'stumps';
  const walkable = f < 0.001 || stumps; // any tree on the tile blocks it
  return {
    r, c, f, g, d, w, group,
    T: e[0], B: e[1], L: e[2], R: e[3],
    sx: c * GUTTER, sy: r * GUTTER,
    open: 1 - f,
    walkable, stumps,
    buildable: walkable && d < 0.001,  // no building on dirt (nor on grass/dirt borders)
    dirty: d > 0.001,
    // share of dark dirt along the edges (0 = light dirt, 1 = dark dirt)
    dark: (() => { let n = 0, k = 0; for (const a of e) for (const v of a) { if (v === 2) { n++; k++; } else if (v === 3) k++; } return k ? n / k : 0; })(),
  };
});

// plain dirt (all light or all dark) is preferred to the light/dark blends, so dark dirt forms patches, not stripes
// (row 18 holds the plain dirt tiles; the ones with pebbles and rocks are kept rare so they don't repeat)
const PLAIN_DIRT = [2, 3, 4, 5, 12, 13];
for (const T of Tiles) if (T.group === 'dirt') {
  if (T.dark < 0.08 || T.dark > 0.92) T.w = T.r === 18 && !PLAIN_DIRT.includes(T.c) ? 0.08 : 1;
  else T.w = 0.3;
}
const compatCache = {};
function edgeMismatch(a, b) { let n = 0; for (let i = 0; i < 32; i++) if (a[i] !== b[i]) n++; return n; }
function buildCompat(th) {
  if (compatCache[th]) return compatCache[th];
  const N = Tiles.length;
  // dirs: 0=+x, 1=+y, 2=-x, 3=-y
  const C = [0, 1, 2, 3].map(() => new Uint8Array(N * N));
  for (let a = 0; a < N; a++) for (let b = 0; b < N; b++) {
    if (edgeMismatch(Tiles[a].R, Tiles[b].L) <= th) { C[0][a * N + b] = 1; C[2][b * N + a] = 1; }
    if (edgeMismatch(Tiles[a].B, Tiles[b].T) <= th) { C[1][a * N + b] = 1; C[3][b * N + a] = 1; }
  }
  return (compatCache[th] = C);
}

function noiseField(W, H, rnd, scale, oct) {
  const f = new Float32Array(W * H);
  let amp = 1, tot = 0, s = scale;
  for (let o = 0; o < oct; o++) {
    const gw = Math.ceil(W / s) + 2, gh = Math.ceil(H / s) + 2, g = new Float32Array(gw * gh);
    for (let i = 0; i < g.length; i++) g[i] = rnd();
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const fx = x / s, fy = y / s, ix = fx | 0, iy = fy | 0;
      let tx = fx - ix, ty = fy - iy;
      tx = tx * tx * (3 - 2 * tx); ty = ty * ty * (3 - 2 * ty);
      const a = g[iy * gw + ix], b = g[iy * gw + ix + 1], c = g[(iy + 1) * gw + ix], d = g[(iy + 1) * gw + ix + 1];
      f[y * W + x] += amp * ((a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty);
    }
    tot += amp; amp *= 0.5; s /= 2;
  }
  for (let i = 0; i < f.length; i++) f[i] /= tot;
  return f;
}
function thresholdFor(field, ratio) {
  const sorted = Array.from(field).sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * (1 - ratio)))];
}
function smooth(M, W, H, value, passes) {
  for (let it = 0; it < passes; it++) {
    const M2 = M.slice();
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      let n = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const X = x + dx, Y = y + dy;
        n += (X < 0 || Y < 0 || X >= W || Y >= H) ? (M[y * W + x] === value) : (M[Y * W + X] === value);
      }
      const i = y * W + x;
      if (M[i] === value && n <= 3) M2[i] = T_GRASS;
      else if (M[i] === T_GRASS && n >= 5) M2[i] = value;
    }
    M.set(M2);
  }
}
function neighbours8(m, W, H, x, y, value) {
  let n = 0;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    if (!dx && !dy) continue;
    const X = x + dx, Y = y + dy;
    n += ((X < 0 || Y < 0 || X >= W || Y >= H) ? m[y * W + x] : m[Y * W + X]) === value ? 1 : 0;
  }
  return n;
}

// ---------- layout ----------
function makeLayout(W, H, rnd, opts) {
  const M = new Uint8Array(W * H); // T_GRASS / T_FOREST / T_DIRT
  const fField = noiseField(W, H, rnd, opts.scale, 3);
  const thr = thresholdFor(fField, opts.forest);
  for (let i = 0; i < W * H; i++) if (fField[i] > thr) M[i] = T_FOREST;
  smooth(M, W, H, T_FOREST, 3);

  // bases: two opposite corner zones (not exactly in the corner)
  const corner = Math.floor(rnd() * 4), cs = [[0, 0], [1, 0], [1, 1], [0, 1]];
  const off = () => Math.round(Math.max(7, W * 0.15) + (rnd() - 0.5) * W * 0.08);
  const baseAt = ([cx, cy]) => ({ x: cx ? W - 1 - off() : off(), y: cy ? H - 1 - off() : off() });
  const bases = [baseAt(cs[corner]), baseAt(cs[(corner + 2) % 4])];
  const clearDisc = (cx, cy, r, v = T_GRASS) => {
    for (let y = Math.max(0, cy - r); y <= Math.min(H - 1, cy + r); y++)
      for (let x = Math.max(0, cx - r); x <= Math.min(W - 1, cx + r); x++)
        if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) M[y * W + x] = v;
  };
  const baseR = Math.max(6, Math.round(W * 0.12));
  for (const b of bases) clearDisc(b.x, b.y, baseR);

  // a winding corridor between the bases, so armies can always meet without chopping
  const [a, b] = bases, mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
  const px = -(b.y - a.y), py = b.x - a.x, pl = Math.hypot(px, py) || 1;
  const bend = (rnd() - 0.5) * W * 0.5;
  const pts = [[a.x, a.y], [mx + px / pl * bend, my + py / pl * bend], [b.x, b.y]];
  for (let k = 0; k < 2; k++) {
    const [x0, y0] = pts[k], [x1, y1] = pts[k + 1], n = Math.ceil(Math.hypot(x1 - x0, y1 - y0));
    for (let s = 0; s <= n; s++) {
      const x = Math.round(x0 + (x1 - x0) * s / n), y = Math.round(y0 + (y1 - y0) * s / n);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const X = x + dx, Y = y + dy;
        if (X >= 0 && Y >= 0 && X < W && Y < H && M[Y * W + X] === T_FOREST) M[Y * W + X] = T_GRASS;
      }
    }
  }

  // forest clearings for gold mines (a 7x7 meadow surrounded by trees)
  const clearings = [];
  const wantForestMines = W >= 48 ? Math.max(1, Math.round(opts.mines * 0.25)) : 0;
  const deep = (cx, cy, r) => {
    for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++)
      if (x < 1 || y < 1 || x >= W - 1 || y >= H - 1 || M[y * W + x] !== T_FOREST) return false;
    return true;
  };
  const spots = [];
  for (let y = 6; y < H - 6; y++) for (let x = 6; x < W - 6; x++) if (deep(x, y, 5)) spots.push([x, y]);
  for (let tries = 0; tries < 200 && clearings.length < wantForestMines && spots.length; tries++) {
    const [x, y] = spots[Math.floor(rnd() * spots.length)];
    if (bases.some(bb => Math.hypot(bb.x - x, bb.y - y) < W * 0.22)) continue;
    if (clearings.some(c => Math.hypot(c.x - x, c.y - y) < 12)) continue;
    if (!deep(x, y, 5)) continue;
    for (let yy = y - 3; yy <= y + 3; yy++) for (let xx = x - 3; xx <= x + 3; xx++) M[yy * W + xx] = T_GRASS;
    clearings.push({ x, y });
  }

  // dirt patches: their own noise, kept two tiles away from trees and off the bases
  const dField = noiseField(W, H, rnd, opts.scale * 0.8, 3);
  const dThr = thresholdFor(dField, opts.dirt);
  const nearForest = (x, y, r) => {
    for (let yy = y - r; yy <= y + r; yy++) for (let xx = x - r; xx <= x + r; xx++)
      if (xx >= 0 && yy >= 0 && xx < W && yy < H && M[yy * W + xx] === T_FOREST) return true;
    return false;
  };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    if (M[i] !== T_GRASS || dField[i] <= dThr || nearForest(x, y, 2)) continue;
    if (bases.some(bb => Math.hypot(bb.x - x, bb.y - y) < baseR + 1)) continue;
    if (clearings.some(c => Math.abs(c.x - x) <= 4 && Math.abs(c.y - y) <= 4)) continue;
    M[i] = T_DIRT;
  }
  smooth(M, W, H, T_DIRT, 2);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (M[y * W + x] === T_DIRT && nearForest(x, y, 2)) M[y * W + x] = T_GRASS;
  // dirt shade: grass always meets light dirt; darker dirt forms a few smooth patches
  // deep inside the larger dirt zones (S = 1 where dark dirt is wanted)
  const S = new Uint8Array(W * H), sField = noiseField(W, H, rnd, opts.scale * 0.6, 2);
  const deepDirt = (x, y, r) => {
    for (let yy = y - r; yy <= y + r; yy++) for (let xx = x - r; xx <= x + r; xx++)
      if (xx < 0 || yy < 0 || xx >= W || yy >= H || M[yy * W + xx] !== T_DIRT) return false;
    return true;
  };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (sField[y * W + x] > 0.5 && deepDirt(x, y, 2)) S[y * W + x] = 1;
  smooth(S, W, H, 1, 1);
  for (let i = 0; i < W * H; i++) if (M[i] !== T_DIRT) S[i] = 0;
  return { M, S, bases, clearings };
}

// ---------- tile solving ----------
// compatibility as bitsets: CB[d][s] = words of tiles allowed next to tile s in direction d
const compatBitsCache = {};
function compatBits(th) {
  if (compatBitsCache[th]) return compatBitsCache[th];
  const C = buildCompat(th), N = Tiles.length, NW = Math.ceil(N / 32);
  const CB = [0, 1, 2, 3].map(d => {
    const out = new Uint32Array(N * NW);
    for (let s = 0; s < N; s++) for (let t = 0; t < N; t++) if (C[d][s * N + t]) out[s * NW + (t >> 5)] |= 1 << (t & 31);
    return out;
  });
  return (compatBitsCache[th] = { CB, NW });
}

function wfc(W, H, M, rnd, th, S) {
  const N = Tiles.length, { CB, NW } = compatBits(th);
  const wave = new Uint32Array(W * H * NW);
  const count = new Uint16Array(W * H);
  const res = new Int16Array(W * H).fill(-1);
  const DX = [1, 0, -1, 0], DY = [0, 1, 0, -1];
  const has = (i, t) => (wave[i * NW + (t >> 5)] >>> (t & 31)) & 1;
  const pop = x => { x -= (x >>> 1) & 0x55555555; x = (x & 0x33333333) + ((x >>> 2) & 0x33333333); return (((x + (x >>> 4)) & 0x0F0F0F0F) * 0x01010101) >>> 24; };
  const recount = i => { let n = 0; for (let k = 0; k < NW; k++) n += pop(wave[i * NW + k]); count[i] = n; };
  // initial: every tile except the never-generated ones (stumps)
  const full = new Uint32Array(NW);
  for (let t = 0; t < N; t++) if (Tiles[t].w > 0) full[t >> 5] |= 1 << (t & 31);
  for (let i = 0; i < W * H; i++) { wave.set(full, i * NW); recount(i); }
  const stack = [], acc = new Uint32Array(NW);

  function restrict(i, mask) { // wave[i] &= mask; returns true if changed
    let ch = false;
    for (let k = 0; k < NW; k++) { const v = (wave[i * NW + k] & mask[k]) >>> 0; if (v !== wave[i * NW + k]) { wave[i * NW + k] = v; ch = true; } }
    if (ch) recount(i);
    return ch;
  }
  function propagate() {
    while (stack.length) {
      const cell = stack.pop(), cx = cell % W, cy = (cell / W) | 0;
      for (let d = 0; d < 4; d++) {
        const nx = cx + DX[d], ny = cy + DY[d];
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        acc.fill(0);
        const cb = CB[d];
        for (let k = 0; k < NW; k++) {
          let wv = wave[cell * NW + k];
          while (wv) {
            const bit = wv & -wv, s = (k << 5) + (31 - Math.clz32(bit));
            wv ^= bit;
            for (let j = 0; j < NW; j++) acc[j] |= cb[s * NW + j];
          }
        }
        const nc = ny * W + nx;
        if (restrict(nc, acc)) { if (!count[nc]) return false; stack.push(nc); }
      }
    }
    return true;
  }

  // pin zone interiors
  const zoneMask = v => {
    const m = new Uint32Array(NW);
    for (let t = 0; t < N; t++) {
      const T = Tiles[t];
      if (v === T_GRASS ? T.g > 0.999 : v === T_FOREST ? T.f > 0.85 : T.d > 0.999) m[t >> 5] |= 1 << (t & 31);
    }
    return m;
  };
  const zm = [zoneMask(T_GRASS), zoneMask(T_FOREST), zoneMask(T_DIRT)];
  // no trees / dirt where the layout has none nearby (avoids stray patches in meadows)
  const noF = new Uint32Array(NW), noD = new Uint32Array(NW);
  for (let t = 0; t < N; t++) {
    if (Tiles[t].f < 0.001) noF[t >> 5] |= 1 << (t & 31);
    if (Tiles[t].d < 0.001) noD[t >> 5] |= 1 << (t & 31);
  }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, v = M[i];
    let hasF = false, hasD = false;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const X = x + dx, Y = y + dy;
      if (X < 0 || Y < 0 || X >= W || Y >= H) continue;
      if (M[Y * W + X] === T_FOREST) hasF = true;
      if (M[Y * W + X] === T_DIRT) hasD = true;
    }
    let ch = false;
    if (!hasF) ch = restrict(i, noF) || ch;
    if (!hasD) ch = restrict(i, noD) || ch;
    if (neighbours8(M, W, H, x, y, v) === 8) ch = restrict(i, zm[v]) || ch;
    if (!count[i]) return null;
    if (ch) stack.push(i);
  }
  if (!propagate()) return null;

  const ws = new Float64Array(N);
  for (let step = 0; step < W * H; step++) {
    let best = -1, bc = 1e9;
    for (let i = 0; i < W * H; i++) {
      if (res[i] >= 0) continue;
      const c = count[i] + rnd() * 0.5;
      if (c < bc) { bc = c; best = i; }
    }
    if (best < 0) break;
    const v = M[best];
    const tg = [v === T_GRASS ? 1 : 0, v === T_FOREST ? 1 : 0, v === T_DIRT ? 1 : 0];
    let tot = 0;
    for (let t = 0; t < N; t++) {
      ws[t] = 0;
      if (!has(best, t)) continue;
      const T = Tiles[t];
      let df = (T.g - tg[0]) ** 2 + (T.f - tg[1]) ** 2 + (T.d - tg[2]) ** 2;
      if (v === T_DIRT && S) df += 0.6 * (T.dark - S[best]) ** 2; // light or dark dirt, as the layout asks
      ws[t] = T.w * Math.exp(-df / 0.05) + 1e-9;
      tot += ws[t];
    }
    let r = rnd() * tot, pick = -1;
    for (let t = 0; t < N; t++) { if (!ws[t]) continue; r -= ws[t]; pick = t; if (r <= 0) break; }
    wave.fill(0, best * NW, best * NW + NW); wave[best * NW + (pick >> 5)] = 1 << (pick & 31); count[best] = 1;
    res[best] = pick; stack.push(best);
    if (!propagate()) return null;
    for (let i = 0; i < W * H; i++) if (res[i] < 0 && count[i] === 1) {
      for (let t = 0; t < N; t++) if (has(i, t)) { res[i] = t; break; }
    }
  }
  return res;
}

// Public entry point
function generateWorld(W, H, seed, opts = {}) {
  const o = { forest: opts.forest ?? 0.42, dirt: opts.dirt ?? 0.14, scale: opts.scale ?? 14, mines: opts.mines ?? 4 };
  for (const th of [4, 6]) {
    for (let attempt = 0; attempt < 15; attempt++) {
      const rnd = mulberry32(seed + attempt * 7919 + th * 104729);
      const layout = makeLayout(W, H, rnd, o);
      const map = wfc(W, H, layout.M, rnd, th, layout.S);
      if (map) return { W, H, map, seed, bases: layout.bases, clearings: layout.clearings };
    }
  }
  throw new Error('World generation failed');
}

// ---------- local re-tiling after a tree is chopped ----------
// The chopped cell becomes the stumps tile; cells in a small window around it are re-solved
// (trees stay trees, open ground stays open ground) so every edge still matches its neighbours.
const STUMPS = Tiles.findIndex(t => t.stumps);
function retileAround(map, W, H, ci, rnd) {
  const N = Tiles.length;
  const cx = ci % W, cy = (ci / W) | 0;
  const DX = [1, 0, -1, 0], DY = [0, 1, 0, -1];
  // try the strictest edge matching first (th = max differing edge pixels), relax only if needed
  const plans = [];
  for (const th of [1, 2, 4, 6]) for (const [r, flex] of [[1, 0], [2, 0], [3, 0], [2, 1], [3, 1]]) plans.push([th, r, flex]);
  for (const [th, r, flex] of plans) for (let attempt = 0; attempt < 3; attempt++) {
    const C = buildCompat(th);
    const cells = [], inWin = new Map();
    for (let y = Math.max(0, cy - r); y <= Math.min(H - 1, cy + r); y++)
      for (let x = Math.max(0, cx - r); x <= Math.min(W - 1, cx + r); x++) { inWin.set(y * W + x, cells.length); cells.push(y * W + x); }
    const K = cells.length, wave = new Uint8Array(K * N), count = new Uint16Array(K);
    for (let k = 0; k < K; k++) {
      const i = cells[k], cur = Tiles[map[i]];
      for (let t = 0; t < N; t++) {
        const T = Tiles[t];
        let ok;
        if (i === ci || cur.stumps) ok = t === STUMPS;
        else if (cur.walkable) ok = T.walkable && !T.stumps && T.dirty === cur.dirty; // grass stays grass, dirt stays dirt
        else ok = !T.walkable || (flex && Math.max(Math.abs(i % W - cx), Math.abs(((i / W) | 0) - cy)) <= 1 && T.stumps);
        if (ok) { wave[k * N + t] = 1; count[k]++; }
      }
    }
    let bad = false;
    for (let k = 0; k < K && !bad; k++) {
      const x = cells[k] % W, y = (cells[k] / W) | 0;
      for (let d = 0; d < 4; d++) {
        const nx = x + DX[d], ny = y + DY[d];
        if (nx < 0 || ny < 0 || nx >= W || ny >= H || inWin.has(ny * W + nx)) continue;
        const f = map[ny * W + nx], Cd = C[(d + 2) % 4];
        for (let t = 0; t < N; t++) if (wave[k * N + t] && !Cd[f * N + t]) { wave[k * N + t] = 0; count[k]--; }
      }
      if (!count[k]) bad = true;
    }
    if (bad) continue;
    const propagate = stack => {
      while (stack.length) {
        const k = stack.pop(), x = cells[k] % W, y = (cells[k] / W) | 0;
        for (let d = 0; d < 4; d++) {
          const X = x + DX[d], Y = y + DY[d];
          if (X < 0 || X >= W) continue;
          const nk = inWin.get(Y * W + X);
          if (nk === undefined) continue;
          let changed = false;
          for (let t = 0; t < N; t++) {
            if (!wave[nk * N + t]) continue;
            let ok = false;
            for (let s = 0; s < N; s++) if (wave[k * N + s] && C[d][s * N + t]) { ok = true; break; }
            if (!ok) { wave[nk * N + t] = 0; count[nk]--; changed = true; }
          }
          if (!count[nk]) return false;
          if (changed) stack.push(nk);
        }
      }
      return true;
    };
    if (!propagate(cells.map((_, k) => k))) continue;
    const res = new Int16Array(K).fill(-1);
    let failed = false;
    for (let step = 0; step < K && !failed; step++) {
      let best = -1, bc = 1e9;
      for (let k = 0; k < K; k++) if (res[k] < 0) { const c = count[k] + rnd() * 0.5; if (c < bc) { bc = c; best = k; } }
      if (best < 0) break;
      let tot = 0; const ws = new Float64Array(N);
      for (let t = 0; t < N; t++) if (wave[best * N + t]) {
        const cur = Tiles[map[cells[best]]];
        ws[t] = (Tiles[t].w || 1) * (t === map[cells[best]] ? 12 : 1) * (Tiles[t].walkable !== cur.walkable ? 0.01 : 1);
        tot += ws[t];
      }
      let rr = rnd() * tot, pick = -1;
      for (let t = 0; t < N; t++) { if (!ws[t]) continue; rr -= ws[t]; pick = t; if (rr <= 0) break; }
      for (let t = 0; t < N; t++) if (t !== pick && wave[best * N + t]) { wave[best * N + t] = 0; count[best]--; }
      res[best] = pick;
      if (!propagate([best])) failed = true;
      for (let k = 0; k < K; k++) if (res[k] < 0 && count[k] === 1) for (let t = 0; t < N; t++) if (wave[k * N + t]) { res[k] = t; break; }
    }
    if (failed) continue;
    const changed = [];
    for (let k = 0; k < K; k++) if (map[cells[k]] !== res[k]) { map[cells[k]] = res[k]; changed.push(cells[k]); }
    return changed;
  }
  map[ci] = STUMPS; // fallback: no consistent solution nearby
  return [ci];
}
