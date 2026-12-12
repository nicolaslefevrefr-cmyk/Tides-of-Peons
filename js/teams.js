// Teams: players and team colours.
//
// Warcraft II draws the player colour with 4 reserved palette entries. The sheets are painted
// in the blue ramp below, so another team is obtained by swapping exactly those 4 RGB values
// (same sprites, nothing else changes). Sheets are recoloured once, on demand, then cached.

const TEAM_COLORS = {
  blue:   [[12, 72, 204], [4, 40, 160], [0, 20, 116], [0, 4, 76]],
  red:    [[164, 0, 0], [124, 0, 0], [92, 4, 0], [68, 4, 0]],
  green:  [[44, 180, 148], [20, 132, 92], [4, 84, 44], [0, 40, 12]],
  violet: [[152, 72, 176], [116, 44, 132], [80, 24, 88], [44, 8, 44]],
  orange: [[248, 140, 20], [200, 96, 16], [152, 60, 16], [108, 32, 12]],
  black:  [[40, 40, 60], [28, 28, 44], [20, 20, 32], [12, 12, 20]],
  white:  [[224, 224, 224], [152, 152, 180], [84, 84, 128], [36, 40, 76]],
  yellow: [[252, 252, 72], [228, 204, 40], [204, 160, 16], [180, 116, 0]],
};
const SHEET_TEAM = 'blue';                            // colour the sheets are painted in
const TEAM_SHEETS = ['peon', 'footman', 'archer', 'knight', 'ballista', 'buildings']; // sheets that contain team colour

function recolorSheet(img, team) {
  if (team === SHEET_TEAM) return img;
  const from = TEAM_COLORS[SHEET_TEAM], to = TEAM_COLORS[team];
  const c = document.createElement('canvas');
  c.width = img.naturalWidth; c.height = img.naturalHeight;
  const g = c.getContext('2d');
  g.drawImage(img, 0, 0);
  try {
    const d = g.getImageData(0, 0, c.width, c.height), p = d.data;
    const key = (r, gg, b) => (r << 16) | (gg << 8) | b, map = new Map();
    from.forEach((rgb, i) => map.set(key(...rgb), to[i]));
    for (let i = 0; i < p.length; i += 4) {
      if (!p[i + 3]) continue;
      const t = map.get(key(p[i], p[i + 1], p[i + 2]));
      if (t) { p[i] = t[0]; p[i + 1] = t[1]; p[i + 2] = t[2]; }
    }
    g.putImageData(d, 0, 0);
  } catch (e) {
    // pages opened from file:// cannot read pixels of separate image files: keep the original colours
    console.warn('Team recolouring unavailable (serve the folder over http):', e.message);
    return img;
  }
  return c;
}

class Player {
  constructor(id, name, team, human) {
    this.id = id; this.name = name; this.team = team; this.human = human;
    this.gold = 0; this.wood = 0;
    this.ai = null;       // AIController for computer players
    this.defeated = false;
  }
  get css() { const [r, g, b] = TEAM_COLORS[this.team][0]; return `rgb(${r},${g},${b})`; }
  hostile(other) { return !!other && other !== this; }
}
