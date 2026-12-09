/* Rudi unveil: a 30-second scripted film rendered from the landing page's 3D home.
   Every frame is a pure function of time t (seconds), so renderAt(t) is frame-perfect.
   Open index.html to watch in real time, ?t=12.5 to freeze a frame, ?render for the recorder. */
(() => {
const qs = new URLSearchParams(location.search);
const PORTRAIT = qs.has('portrait');           // 9:16 cut for Reels, TikTok, Status and phones
const W = PORTRAIT ? 1080 : 1920, H = PORTRAIT ? 1920 : 1080, END = 30;
const INK = '#0A0C0F', CLOUD = '#F5F7F2', LIME = '#B9FF45', SLATE = '#66707A', GLOWC = '#FFB86B';

/* ---------- timing helpers ---------- */
const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const lerp = (a, b, k) => a + (b - a) * k;
const ss = (a, b, t) => { const x = clamp((t - a) / (b - a)); return x * x * (3 - 2 * x); };
const easeIO = x => x < .5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
const easeOut = x => 1 - Math.pow(1 - clamp(x), 3);
const backOut = x => { x = clamp(x); const c = 1.6; return 1 + (c + 1) * Math.pow(x - 1, 3) + c * Math.pow(x - 1, 2); };
const BREATH_IN = 4.2, BREATH_OUT = 6.3, CYCLE = BREATH_IN + BREATH_OUT;
const breathAt = t => { const p = ((t % CYCLE) + CYCLE) % CYCLE;
  return p < BREATH_IN ? .5 - .5 * Math.cos(Math.PI * p / BREATH_IN) : .5 + .5 * Math.cos(Math.PI * (p - BREATH_IN) / BREATH_OUT); };

/* ---------- the script ---------- */
const S = {
  phoneIn: 3.6, typeFrom: 4.0, typeTo: 5.5, send: 5.8, dots: 6.3, reply: 7.0, phoneOut: 7.9,
  house: 8.4,
  on: { entry: 9.0, living: 9.9, kitchen: 10.8, office: 11.7, bedroom: 12.6, bath: 13.5 },
  level: { entry: 1, living: 1, kitchen: 1, office: .9, bedroom: .6, bath: .45 },
  climate: 14.6,
  cardIn: 17.4, askDots: 17.7, ask: 18.2, buttons: 18.6, tap: 19.6, yes: 19.85, doorFrom: 19.95, doorTo: 20.75, done: 21.3, cardOut: 22.6,
  off: { bath: 23.9, bedroom: 24.15, office: 24.4, kitchen: 24.65, living: 24.9, entry: 25.15 },
  fade: [25.3, 26.4], dotMove: [26.2, 27.0], title: 27.4, sub: 28.5, sign: 28.95,
};
const SENT = 'Hey Rudi, I’m home.';
const REPLY = 'Welcome home. Turning the lights on.';

/* ---------- canvases ---------- */
const out = document.getElementById('out');
out.width = W; out.height = H;
if (PORTRAIT) out.style.width = 'min(100vw, calc(100vh * 9 / 16))', out.style.aspectRatio = '9 / 16';
const ctx = out.getContext('2d');
const T = THREE, SC = 1 / 40;
const renderer = new T.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(1); renderer.setSize(W, H, false);
renderer.outputEncoding = T.sRGBEncoding;
renderer.setClearColor(0x0A0C0F, 1);
renderer.domElement.id = 'gl'; document.body.appendChild(renderer.domElement);

/* ---------- the home (same model as the landing page) ---------- */
const ROOMS = [
  { id: 'bedroom', name: 'Bedroom',     x: 20,  y: 20,  w: 210, h: 180 },
  { id: 'bath',    name: 'Bathroom',    x: 230, y: 20,  w: 110, h: 180 },
  { id: 'office',  name: 'Office',      x: 340, y: 20,  w: 240, h: 180 },
  { id: 'living',  name: 'Living room', x: 20,  y: 200, w: 360, h: 200 },
  { id: 'kitchen', name: 'Kitchen',     x: 380, y: 200, w: 200, h: 120 },
  { id: 'entry',   name: 'Entry',       x: 380, y: 320, w: 200, h: 80 },
];
const wx = px => (px - 300) * SC, wz = py => (py - 210) * SC;
const GLOW = new T.Color(0xFFB86B), LIMEc = new T.Color(0xB9FF45);
const scene = new T.Scene();
scene.fog = PORTRAIT ? new T.Fog(0x0A0C0F, 34, 66) : new T.Fog(0x0A0C0F, 24, 44);
const camera = new T.PerspectiveCamera(PORTRAIT ? 56 : 30, W / H, .1, 150);
const hemi = new T.HemisphereLight(0x9fb0c4, 0x0a0c0f, .16); scene.add(hemi);
const moon = new T.DirectionalLight(0xbfd0ff, .14); moon.position.set(-6, 10, 4); scene.add(moon);
const mat = (c, o = {}) => new T.MeshStandardMaterial(Object.assign({ color: c, roughness: .85, metalness: 0 }, o));
const house = new T.Group(); scene.add(house);
const add = o => { house.add(o); return o; };
const box = (w, h, d, m, x, y, z) => { const g = new T.Mesh(new T.BoxGeometry(w, h, d), m); g.position.set(x, y, z); return add(g); };

box(15.6, .5, 11.6, mat(0x0c0f13), 0, -.3, 0);
const furn = mat(0x1e242b), furn2 = mat(0x262e37), wallM = mat(0x161b21), wallTop = mat(0x4a5560);
const R = {};
for (const r of ROOMS) {
  const cx = wx(r.x + r.w / 2), cz = wz(r.y + r.h / 2);
  const floor = box(r.w * SC - .04, .08, r.h * SC - .04, mat(0x101418), cx, -.04, cz);
  const light = new T.PointLight(0xffb86b, 0, Math.max(r.w, r.h) * SC * 1.5, 2); light.position.set(cx, 1.5, cz); add(light);
  const bulb = add(new T.Mesh(new T.SphereGeometry(.11, 20, 14), new T.MeshStandardMaterial({ color: 0x2b333c, emissive: GLOW, emissiveIntensity: 0 })));
  bulb.position.set(cx, 1.65, cz);
  box(.015, .5, .015, furn, cx, 1.95, cz);
  R[r.id] = { floor, light, bulb, cx, cz, name: r.name, v: new T.Vector3(cx, 2.05, cz) };
}
const HH = 1.25, TH = .1;
const wall = (x1, z1, x2, z2, h = HH) => {
  const len = Math.hypot(x2 - x1, z2 - z1), horiz = Math.abs(z2 - z1) < 1e-6;
  const w = horiz ? len + TH : TH, d = horiz ? TH : len + TH;
  box(w, h, d, wallM, (x1 + x2) / 2, h / 2, (z1 + z2) / 2);
  box(w + .002, .02, d + .002, wallTop, (x1 + x2) / 2, h + .01, (z1 + z2) / 2);
};
const seg = (a, b, c, d, h) => wall(wx(a), wz(b), wx(c), wz(d), h);
const LOW = .28;
seg(20, 20, 580, 20); seg(20, 20, 20, 400, LOW); seg(580, 20, 580, 400);
seg(20, 400, 380, 400, LOW); seg(380, 400, 450, 400, LOW); seg(510, 400, 580, 400, LOW);
seg(230, 20, 230, 150); seg(340, 20, 340, 120); seg(340, 165, 340, 200);
seg(20, 200, 150, 200); seg(195, 200, 380, 200); seg(380, 200, 420, 200); seg(470, 200, 580, 200);
seg(380, 200, 380, 260); seg(380, 300, 380, 400); seg(380, 320, 450, 320); seg(530, 320, 580, 320);
const at = (px, py, w, h, ht, m = furn, y0 = 0) => box(w * SC, ht, h * SC, m, wx(px), y0 + ht / 2, wz(py));
at(200, 355, 150, 44, .42); at(200, 375, 150, 14, .75, furn2); at(200, 295, 70, 34, .26, furn2); at(70, 300, 50, 50, .3);
at(110, 110, 120, 140, .32); at(110, 52, 110, 22, .5, furn2); at(110, 92, 100, 24, .38, mat(0x46505b));
at(460, 50, 160, 40, .62); at(460, 95, 34, 34, .45, furn2); at(480, 214, 190, 26, .72); at(480, 270, 100, 34, .72, furn2);
at(285, 60, 80, 44, .38, mat(0x3a4550)); at(285, 170, 40, 30, .3);
box(110 * SC, .62, .05, new T.MeshStandardMaterial({ color: 0x15191e, roughness: .3 }), wx(200), .82, wz(206));

// thermostat
const tc = document.createElement('canvas'); tc.width = 256; tc.height = 128;
const tctx = tc.getContext('2d'); const ttex = new T.CanvasTexture(tc); ttex.encoding = T.sRGBEncoding;
const thermo = add(new T.Mesh(new T.PlaneGeometry(.62, .31), new T.MeshBasicMaterial({ map: ttex, transparent: true })));
thermo.position.set(wx(330), .9, wz(206));
let thermoKey = '';
const drawThermo = on => {
  const key = on ? 'on' : 'off'; if (key === thermoKey) return; thermoKey = key;
  tctx.clearRect(0, 0, 256, 128); tctx.fillStyle = INK; tctx.beginPath(); tctx.roundRect(4, 4, 248, 120, 28); tctx.fill();
  tctx.fillStyle = on ? GLOWC : SLATE; tctx.font = 'bold 76px Arial'; tctx.textAlign = 'center'; tctx.textBaseline = 'middle';
  tctx.fillText(on ? '23°' : 'off', 128, 68); ttex.needsUpdate = true;
};

// front door, lock, door light
const doorPivot = add(new T.Group()); doorPivot.position.set(wx(450), 0, wz(400));
const door = new T.Mesh(new T.BoxGeometry(60 * SC, 1.1, .06), mat(0x4a5560)); door.position.set(30 * SC, .55, 0); doorPivot.add(door);
const lockM = new T.MeshStandardMaterial({ color: 0x222222, emissive: GLOW.clone(), emissiveIntensity: 1.4 });
const lockLed = add(new T.Mesh(new T.SphereGeometry(.06, 16, 12), lockM)); lockLed.position.set(wx(520), .75, wz(396));
const doorLight = new T.PointLight(0xffb86b, 0, 1.6, 2); doorLight.position.set(wx(520), .8, wz(380)); add(doorLight);
const lockGlow = new T.PointLight(0xb9ff45, 0, 1.4, 2); lockGlow.position.set(wx(520), .8, wz(388)); add(lockGlow);

// ripple rings, one per scripted event
const RIPPLES = [
  ...Object.entries(S.on).map(([id, t]) => ({ id, t, color: GLOW })),
  { id: 'entry', t: S.doorTo, color: LIMEc }, { id: 'entry', t: S.doorTo + .25, color: LIMEc },
];
for (const rp of RIPPLES) {
  rp.m = add(new T.Mesh(new T.RingGeometry(.3, .36, 64), new T.MeshBasicMaterial({ color: rp.color, transparent: true, opacity: 0, side: T.DoubleSide, depthWrite: false })));
  rp.m.rotation.x = -Math.PI / 2; rp.m.position.set(R[rp.id].cx, .03, R[rp.id].cz); rp.m.visible = false;
}

/* ---------- breathing cell floor around the home ---------- */
const cellShape = (() => { const s = .36, r = .09, h = s / 2, sh = new T.Shape();
  sh.moveTo(-h + r, -h); sh.lineTo(h - r, -h); sh.quadraticCurveTo(h, -h, h, -h + r); sh.lineTo(h, h - r); sh.quadraticCurveTo(h, h, h - r, h);
  sh.lineTo(-h + r, h); sh.quadraticCurveTo(-h, h, -h, h - r); sh.lineTo(-h, -h + r); sh.quadraticCurveTo(-h, -h, -h + r, -h); return sh; })();
const cellGeo = new T.ShapeGeometry(cellShape, 3); cellGeo.rotateX(-Math.PI / 2);
const cells = [];
for (let x = -17; x <= 17.01; x += .5) for (let z = -13; z <= 15.01; z += .5) {
  if (Math.abs(x) < 7.6 && Math.abs(z) < 5.6) continue;
  cells.push({ x, z, d: Math.hypot(x, z * 1.15), j: Math.sin(x * 12.9898 + z * 78.233) * .5 + .5 });
}
const cellMesh = new T.InstancedMesh(cellGeo, new T.MeshBasicMaterial({ color: 0xffffff, fog: true }), cells.length);
scene.add(cellMesh);
const dummy = new T.Object3D(), cBase = new T.Color(0x0e1216), cFull = new T.Color(0x222930), cWarm = new T.Color(0x4a3220), tmp = new T.Color();
const EXHALES = [{ t: S.doorTo, s: 1, c: LIMEc }, ...Object.values(S.on).map(t => ({ t, s: .45, c: GLOW }))];
function paintCells(t, warmth) {
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i];
    const b = breathAt(t - c.d * .14 - c.j * .5);
    let crest = 0, cc = LIMEc;
    for (const e of EXHALES) { const age = t - e.t; if (age < 0 || age > 3) continue;
      const k = Math.exp(-Math.pow((c.d - 6 - age * 7) / 1.1, 2)) * (1 - age / 3) * e.s; if (k > crest) { crest = k; cc = e.c; } }
    dummy.position.set(c.x, -.555, c.z);
    dummy.scale.setScalar(.55 + .38 * b + .25 * crest); dummy.updateMatrix();
    cellMesh.setMatrixAt(i, dummy.matrix);
    const near = clamp(1 - (c.d - 7.5) / 13, .18, 1) * (PORTRAIT ? .6 : 1);
    tmp.copy(cBase).lerp(cFull, b * .8 * near);
    if (warmth > 0) tmp.lerp(cWarm, warmth * Math.max(0, 1 - (c.d - 7) / 9) * (.4 + .6 * b));
    tmp.lerp(cc, crest * .85);
    cellMesh.setColorAt(i, tmp);
  }
  cellMesh.instanceMatrix.needsUpdate = true; cellMesh.instanceColor.needsUpdate = true;
}

/* ---------- camera path ---------- */
const V = (x, y, z) => new T.Vector3(x, y, z);
const CAM = [
  { t: 8.4,  p: V(-3.8, 5.6, 7.4),  q: V(-1.6, 0, 1.4) },
  { t: 16.8, p: V(-2.6, 13.2, 14.6), q: V(0, 0, .4) },
  { t: 17.3, p: V(-2.4, 13.0, 14.4), q: V(0, 0, .5) },
  { t: 21.6, p: V(9.0, 3.7, 11.6),  q: V(5.7, .45, 4.3) },
  { t: 23.0, p: V(8.6, 3.9, 11.8),  q: V(5.6, .45, 4.2) },
  { t: 26.6, p: V(-1.2, 16.5, 17.5), q: V(0, 0, .3) },
];
if (PORTRAIT) {
  const pull = [1.55, 1.6, 1.6, 1.25, 1.25, 1.6];
  CAM.forEach((k, i) => {
    if (i === 3 || i === 4) k.q.x -= 1.3;             // door sits centre, card goes underneath
    if (i === 3 || i === 4) k.q.z += .9; else k.q.z += 2.4;   // lift the house to the middle of the tall frame
    k.p.sub(k.q).multiplyScalar(pull[i]).add(k.q);
  });
}
const cp = new T.Vector3(), cq = new T.Vector3();
function placeCamera(t) {
  let i = 0; while (i < CAM.length - 2 && t > CAM[i + 1].t) i++;
  const a = CAM[i], b = CAM[i + 1], k = easeIO(clamp((t - a.t) / (b.t - a.t)));
  cp.copy(a.p).lerp(b.p, k); cq.copy(a.q).lerp(b.q, k);
  camera.position.copy(cp); camera.lookAt(cq);
}

function camSpeed(t) { placeCamera(t - .04); const a = camera.position.clone(); placeCamera(t + .04); return a.distanceTo(camera.position) / .08; }
const lightLevel = (id, t) => S.level[id] * ss(S.on[id], S.on[id] + .9, t) * (1 - ss(S.off[id], S.off[id] + 1.0, t));
const project = v => { const p = v.clone().applyMatrix4(house.matrixWorld).project(camera); return [(p.x + 1) / 2 * W, (1 - p.y) / 2 * H, p.z]; };

function render3D(t) {
  placeCamera(t);
  house.rotation.y = Math.sin(t / 6) * .035;
  house.updateMatrixWorld();
  let warmth = 0;
  for (const id in R) {
    const o = R[id], lv = lightLevel(id, t);
    o.light.intensity = lv * 2.4 * (.9 + .14 * breathAt(t));
    o.bulb.material.emissiveIntensity = lv * 2;
    o.floor.material.color.setHex(0x101418).lerp(tmp.setHex(0x3a2a1c), lv);
    warmth += lv / 6;
  }
  drawThermo(t >= S.climate && t < S.off.living);
  const climate = ss(S.climate, S.climate + 1.5, t) * (1 - ss(S.off.living, S.off.living + 1, t));
  hemi.color.setRGB(.62 + climate * .08, .69, .77 - climate * .08);
  doorPivot.rotation.y = .62 * (1 - easeIO(clamp((t - S.doorFrom) / (S.doorTo - S.doorFrom))));
  const locked = t >= S.doorTo;
  lockM.emissive.copy(locked ? LIMEc : GLOW);
  lockM.emissiveIntensity = locked ? 2.2 + 1.2 * Math.exp(-(t - S.doorTo) * 2.5) : 1.4;
  lockGlow.intensity = locked ? .9 : 0;
  doorLight.intensity = .4 * lightLevel('entry', t);
  for (const rp of RIPPLES) {
    const age = t - rp.t; rp.m.visible = age > 0 && age < 1.1;
    if (rp.m.visible) { rp.m.scale.setScalar(1 + age * 6); rp.m.material.opacity = Math.max(0, .9 - age * .85); }
  }
  paintCells(t, warmth);
  renderer.render(scene, camera);
}

/* ---------- 2D drawing helpers ---------- */
const rr = (x, y, w, h, r) => { ctx.beginPath(); ctx.roundRect(x, y, w, h, r); };
const font = (px, wt = 'normal') => { ctx.font = `${wt} ${px}px Arial, Helvetica, sans-serif`; };
function wrap(text, maxW) { const words = text.split(' '), lines = []; let line = '';
  for (const w of words) { const test = line ? line + ' ' + w : w; if (ctx.measureText(test).width > maxW && line) { lines.push(line); line = w; } else line = test; }
  lines.push(line); return lines; }
function bubble(text, x, y, maxW, me, a, px = 30, scale = 1) { // x = left (them) or right edge (me); returns height
  ctx.save(); ctx.globalAlpha *= a; font(px); const lines = wrap(text, maxW - 48);
  const w = Math.max(...lines.map(l => ctx.measureText(l).width)) + 48, h = lines.length * px * 1.3 + 32;
  const bx = me ? x - w : x;
  ctx.translate(me ? x : bx, y + h); ctx.scale(scale, scale); ctx.translate(-(me ? x : bx), -(y + h));
  rr(bx, y, w, h, 26); ctx.fillStyle = me ? LIME : '#1C2228'; ctx.fill();
  ctx.fillStyle = me ? INK : CLOUD; ctx.textBaseline = 'top';
  lines.forEach((l, i) => ctx.fillText(l, bx + 24, y + 16 + i * px * 1.3 + px * .05));
  ctx.restore(); return h;
}
function dots(x, y, t, a) { ctx.save(); ctx.globalAlpha *= a; rr(x, y, 104, 58, 26); ctx.fillStyle = '#1C2228'; ctx.fill();
  for (let i = 0; i < 3; i++) { const k = .35 + .65 * (.5 + .5 * Math.sin(t * 9 - i * .9)); ctx.globalAlpha = a * k;
    ctx.beginPath(); ctx.arc(x + 30 + i * 22, y + 29, 7, 0, 7); ctx.fillStyle = CLOUD; ctx.fill(); } ctx.restore(); }
function mark(x, y, s, a = 1) { // the Rudi symbol, s = size
  const k = s / 136; ctx.save(); ctx.globalAlpha *= a; ctx.translate(x, y); ctx.scale(k, k);
  rr(0, 0, 136, 136, 36); ctx.fillStyle = LIME; ctx.fill();
  rr(34, 33, 70, 57, 16); ctx.fillStyle = INK; ctx.fill(); ctx.fillRect(46, 78, 18, 18);
  ctx.fillStyle = LIME; ctx.beginPath(); ctx.arc(58, 60, 5.5, 0, 7); ctx.arc(80, 60, 5.5, 0, 7); ctx.fill(); ctx.restore();
}
function limeDot(x, y, r, t, halo = 1) {
  const b = breathAt(t - 1.4);
  if (halo) { const g = ctx.createRadialGradient(x, y, 0, x, y, r * 7);
    g.addColorStop(0, `rgba(185,255,69,${.28 * halo * (.5 + .5 * b)})`); g.addColorStop(1, 'rgba(185,255,69,0)');
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(x, y, r * 7, 0, 7); ctx.fill();
    ctx.globalAlpha = .22 * halo * b; ctx.beginPath(); ctx.arc(x, y, r * (1 + 1.4 * b), 0, 7); ctx.fillStyle = LIME; ctx.fill(); ctx.globalAlpha = 1; }
  ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.fillStyle = LIME; ctx.fill();
}
function grid2D(t, a) { // the landing's breathing grid, in 2D, for the opening
  if (a <= 0) return; const sp = 64;
  for (let y = sp / 2; y < H; y += sp) for (let x = sp / 2; x < W; x += sp) {
    const d = Math.hypot(x - W / 2, y - H / 2) / 64, j = Math.sin(x * 12.98 + y * 78.23) * .5 + .5;
    const b = breathAt(t - d * .14 - j * .5);
    const age = t - S.send, crest = age > 0 && age < 3 ? Math.exp(-Math.pow((d - age * 9) / 1.4, 2)) * (1 - age / 3) : 0;
    const s = 34 * (.6 + .3 * b + .25 * crest);
    ctx.globalAlpha = a * (.05 + .07 * b + .5 * crest); ctx.fillStyle = crest > .05 ? LIME : CLOUD;
    rr(x - s / 2, y - s / 2, s, s, s * .26); ctx.fill();
  }
  ctx.globalAlpha = 1;
}

/* ---------- shots ---------- */
function phoneShot(t) {
  const aIn = easeOut((t - S.phoneIn) / .6), aOut = 1 - ss(S.phoneOut, S.house + .3, t);
  const a = aIn * aOut; if (a <= 0) return;
  const pw = 470, ph = 900, px = (W - pw) / 2, py = (H - ph) / 2 + 40 * (1 - aIn);
  const sc = 1;
  const sc2 = sc + .5 * easeIO(ss(S.phoneOut, S.house + .3, t));
  ctx.save(); ctx.globalAlpha = a; ctx.translate(W / 2, H / 2); ctx.scale(sc2 * (PORTRAIT ? 1.45 : 1), sc2 * (PORTRAIT ? 1.45 : 1)); ctx.translate(-W / 2, -H / 2);
  const pb = 14 * (1 - aIn) + 22 * ss(S.phoneOut, S.house + .3, t); if (pb > .3) ctx.filter = `blur(${pb.toFixed(2)}px)`;
  ctx.shadowColor = 'rgba(185,255,69,.10)'; ctx.shadowBlur = 80;
  rr(px, py, pw, ph, 66); ctx.fillStyle = '#101317'; ctx.fill(); ctx.shadowBlur = 0;
  ctx.lineWidth = 3; ctx.strokeStyle = '#272D34'; ctx.stroke();
  rr(px + pw / 2 - 64, py + 22, 128, 34, 17); ctx.fillStyle = '#000'; ctx.fill();
  // header
  mark(px + 34, py + 86, 60);
  font(30, 'bold'); ctx.fillStyle = CLOUD; ctx.textBaseline = 'alphabetic'; ctx.fillText('Rudi', px + 112, py + 112);
  font(21); ctx.fillStyle = '#8B949C'; ctx.fillText('Your home', px + 112, py + 140);
  ctx.fillStyle = '#20262C'; ctx.fillRect(px + 24, py + 170, pw - 48, 2);
  // thread
  const left = px + 28, right = px + pw - 28, maxW = pw - 90;
  let y = py + 420;
  const sendK = clamp((t - S.send) / .35);
  if (t >= S.send) y -= 0;
  if (t >= S.send) { const h = bubble(SENT, right, py + 400 - 120 * ss(S.reply, S.reply + .4, t), maxW, true, sendK, 30, .85 + .15 * backOut(sendK)); }
  if (t >= S.dots && t < S.reply) dots(left, py + 520 - 120 * 0, t, ss(S.dots, S.dots + .2, t));
  if (t >= S.reply) { const k = clamp((t - S.reply) / .35); bubble(REPLY, left, py + 410, maxW, false, k, 30, .85 + .15 * backOut(k)); }
  // composer
  const cy = py + ph - 110;
  rr(px + 24, cy, pw - 120, 70, 35); ctx.fillStyle = '#1A1F25'; ctx.fill();
  const n = Math.round(SENT.length * clamp((t - S.typeFrom) / (S.typeTo - S.typeFrom)));
  const typed = t < S.send ? SENT.slice(0, n) : '';
  font(28); ctx.textBaseline = 'middle';
  if (typed) { ctx.fillStyle = CLOUD; ctx.fillText(typed, px + 52, cy + 36); }
  else { ctx.fillStyle = '#5F6870'; ctx.fillText('Message Rudi', px + 52, cy + 36); }
  if (t > S.typeFrom - .4 && t < S.send && (Math.floor(t * 2.2) % 2 === 0 || (t > S.typeFrom && t < S.typeTo))) {
    const cx = px + 52 + (typed ? ctx.measureText(typed).width + 3 : 0); ctx.fillStyle = LIME; ctx.fillRect(cx, cy + 18, 3, 36); }
  const press = t > S.send - .12 && t < S.send + .1 ? .88 : 1;
  ctx.save(); ctx.translate(px + pw - 59, cy + 35); ctx.scale(press, press);
  ctx.beginPath(); ctx.arc(0, 0, 35, 0, 7); ctx.fillStyle = typed || t < S.typeFrom ? LIME : '#2A3138'; ctx.fill();
  ctx.strokeStyle = INK; ctx.lineWidth = 5; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.beginPath(); ctx.moveTo(0, 13); ctx.lineTo(0, -12); ctx.moveTo(-10, -2); ctx.lineTo(0, -12); ctx.lineTo(10, -2); ctx.stroke(); ctx.restore();
  ctx.restore();
}

function roomLabels(t) {
  const fadeAll = 1 - ss(S.cardIn - .6, S.cardIn, t);
  if (fadeAll <= 0) return;
  for (const id in R) {
    const lv = clamp(lightLevel(id, t) / S.level[id]); if (lv <= .01) continue;
    const [x, y] = project(R[id].v); const a = lv * fadeAll;
    font(24, 'bold'); const w = ctx.measureText(R[id].name).width + 62;
    ctx.save(); ctx.globalAlpha = a; if (lv < .97) ctx.filter = `blur(${(8 * (1 - lv)).toFixed(2)}px)`; ctx.translate(x, y - 10 * (1 - lv));
    rr(-w / 2, -24, w, 48, 24); ctx.fillStyle = 'rgba(10,12,15,.78)'; ctx.fill();
    ctx.lineWidth = 1.5; ctx.strokeStyle = 'rgba(255,184,107,.45)'; ctx.stroke();
    ctx.beginPath(); ctx.arc(-w / 2 + 26, 0, 7, 0, 7); ctx.fillStyle = GLOWC; ctx.fill();
    ctx.fillStyle = CLOUD; ctx.textBaseline = 'middle'; ctx.fillText(R[id].name, -w / 2 + 42, 1);
    ctx.restore();
  }
}

function lockCard(t) {
  const aIn = easeOut((t - S.cardIn) / .5), aOut = 1 - ss(S.cardOut, S.cardOut + .6, t), a = aIn * aOut;
  if (a <= 0) return;
  const cw = 560, cx = PORTRAIT ? (W - cw) / 2 : W - cw - 110 + 60 * (1 - aIn), cy = PORTRAIT ? H - 700 + 60 * (1 - aIn) : 300;
  ctx.save(); if (PORTRAIT) { ctx.translate(W / 2, cy + 200); ctx.scale(1.55, 1.55); ctx.translate(-W / 2, -(cy + 200)); } ctx.globalAlpha = a; const cb = 12 * (1 - aIn) + 12 * (1 - aOut); if (cb > .3) ctx.filter = `blur(${cb.toFixed(2)}px)`;
  rr(cx, cy, cw, 400, 40); ctx.fillStyle = 'rgba(16,19,23,.92)'; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = '#272D34'; ctx.stroke();
  mark(cx + 30, cy + 28, 46); font(26, 'bold'); ctx.fillStyle = CLOUD; ctx.textBaseline = 'middle'; ctx.fillText('Rudi', cx + 92, cy + 52);
  const left = cx + 28, right = cx + cw - 28, mw = cw - 80;
  const up = 0;
  if (t >= S.askDots && t < S.ask) dots(left, cy + 110, t, ss(S.askDots, S.askDots + .2, t));
  if (t >= S.ask) { const k = clamp((t - S.ask) / .35); bubble('The front door is open. Lock it?', left, cy + 110 - up, mw, false, k, 29, .85 + .15 * backOut(k)); }
  if (t >= S.buttons && t < S.yes + .3) {
    const k = easeOut((t - S.buttons) / .4) * (1 - ss(S.yes, S.yes + .25, t)), by = cy + 206;
    const press = t > S.tap - .08 && t < S.tap + .18 ? .92 : 1;
    ctx.save(); ctx.globalAlpha = a * k;
    ctx.save(); ctx.translate(left + 140, by + 34); ctx.scale(press, press);
    rr(-140, -34, 280, 68, 34); ctx.fillStyle = LIME; ctx.fill(); font(28, 'bold'); ctx.fillStyle = INK; ctx.textAlign = 'center'; ctx.fillText('Yes, lock it', 0, 2); ctx.restore();
    rr(left + 296, by, 210, 68, 34); ctx.lineWidth = 2; ctx.strokeStyle = '#3A424A'; ctx.stroke();
    font(28); ctx.fillStyle = '#AEB6BD'; ctx.textAlign = 'center'; ctx.fillText('Not now', left + 401, by + 36);
    ctx.textAlign = 'left';
    const ta = t - S.tap; if (ta > 0 && ta < .6) { ctx.globalAlpha = a * (1 - ta / .6) * .8; ctx.beginPath(); ctx.arc(left + 150, by + 36, 20 + ta * 160, 0, 7); ctx.lineWidth = 4; ctx.strokeStyle = CLOUD; ctx.stroke(); }
    ctx.restore();
  }
  if (t >= S.yes) { const k = clamp((t - S.yes) / .3); bubble('Yes, lock it.', right, cy + 204, mw, true, k, 29, .85 + .15 * backOut(k)); }
  if (t >= S.done) { const k = clamp((t - S.done) / .35); bubble('Done. The front door is locked.', left, cy + 292, mw, false, k, 29, .85 + .15 * backOut(k)); }
  ctx.restore();
}

const TF = PORTRAIT ? 112 : 150, TLS = PORTRAIT ? '-4px' : '-6px';
function titleLayout() {
  font(TF, 'bold'); ctx.letterSpacing = TLS;
  const text = 'Text your home', tw = ctx.measureText(text).width, dotR = PORTRAIT ? 12 : 17; ctx.letterSpacing = '0px';
  const total = tw + 14 + dotR * 2, tx = (W - total) / 2, ty = PORTRAIT ? H / 2 - 30 : 520;
  return { text, tw, tx, ty, dotR, x: tx + tw + 14 + dotR, y: ty - dotR + 2 };
}
function titleCard(t, revealX) {
  const L = titleLayout(), { text, tx, ty } = L;
  font(TF, 'bold'); ctx.letterSpacing = TLS;
  const a = revealX > tx ? 1 : 0;
  if (a > 0) { ctx.save(); ctx.beginPath(); ctx.rect(0, 0, revealX, H); ctx.clip();
    const sharp = ss(S.title + .5, S.title + 1.5, t); ctx.filter = sharp < .99 ? `blur(${(6 * (1 - sharp)).toFixed(2)}px)` : 'none'; ctx.globalAlpha = a; ctx.fillStyle = CLOUD; ctx.textBaseline = 'alphabetic'; ctx.fillText(text, tx, ty); ctx.restore(); }
  ctx.letterSpacing = '0px';
  const sa = easeOut((t - S.sub) / .7);
  if (sa > 0) { ctx.save(); ctx.filter = sa < .99 ? `blur(${(10 * (1 - sa)).toFixed(2)}px)` : 'none'; ctx.globalAlpha = sa; font(44); ctx.fillStyle = '#9AA3AB'; ctx.textAlign = 'center'; ctx.fillText('Every device. One conversation.', W / 2, ty + 100 + 10 * (1 - sa)); ctx.restore(); ctx.textAlign = 'left'; }
  const ga = easeOut((t - S.sign) / .7);
  if (ga > 0) {
    ctx.globalAlpha = ga; font(30); const line = 'Pilot opens January 2027', lw = ctx.measureText(line).width;
    const gx = (W - (54 + 22 + lw)) / 2, gy = PORTRAIT ? H - 300 : 880; mark(gx, gy - 27, 54, ga);
    ctx.globalAlpha = ga; ctx.fillStyle = '#C9CFD4'; ctx.textBaseline = 'middle'; ctx.fillText(line, gx + 76, gy + 1); ctx.globalAlpha = 1;
  }
  return L;
}

/* ---------- compose one frame ---------- */
let ledScreen = [W / 2, H / 2];
function renderAt(t) {
  t = clamp(t, 0, END);
  ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1; ctx.fillStyle = INK; ctx.fillRect(0, 0, W, H);

  // opening grid + dot
  grid2D(t, ss(.2, 1.6, t) * (1 - ss(S.house, S.house + .8, t)) * (1 - .55 * ss(S.phoneIn, S.phoneIn + .6, t)));
  const dotA = ss(.3, 1.2, t) * (1 - ss(S.phoneIn - .2, S.phoneIn + .25, t));
  if (dotA > 0) { ctx.globalAlpha = dotA; limeDot(W / 2, H / 2, 16, t); ctx.globalAlpha = 1; }

  // 3D home
  const houseA = ss(S.house - .1, S.house + .9, t) * (1 - ss(S.fade[0], S.fade[1], t));
  if (houseA > 0 || (t > S.fade[0] && t < S.dotMove[1])) {
    const motion = clamp((camSpeed(t) - 1.5) * 1.1, 0, 4);
    render3D(t);
    const enter = 1 - ss(S.house - .1, S.house + 1.3, t), exit = ss(S.off.living, S.fade[1], t);
    const cardA = ss(S.cardIn, S.cardIn + .6, t) * (1 - ss(S.cardOut, S.cardOut + .6, t));
    const blur = 26 * enter + 18 * exit + 5 * cardA + motion;
    const zoom = 1 + .1 * easeIO(enter) - .04 * exit;
    ctx.save(); ctx.translate(W / 2, H / 2); ctx.scale(zoom, zoom); ctx.translate(-W / 2, -H / 2);
    if (blur > .3) ctx.filter = `blur(${blur.toFixed(2)}px)`;
    ctx.globalAlpha = houseA; ctx.drawImage(renderer.domElement, 0, 0);
    // bloom: a soft glow around everything lit
    ctx.globalCompositeOperation = 'lighter'; ctx.filter = `blur(${(26 + blur).toFixed(1)}px)`;
    ctx.globalAlpha = houseA * .2; ctx.drawImage(renderer.domElement, 0, 0);
    ctx.restore(); ctx.globalAlpha = 1;
    const p = project(lockLed.position.clone()); ledScreen = [p[0], p[1]];
    roomLabels(t);
    lockCard(t);
    // vignette
    const g = ctx.createRadialGradient(W / 2, H / 2, H * .35, W / 2, H / 2, H * 1.05);
    g.addColorStop(0, 'rgba(10,12,15,0)'); g.addColorStop(1, `rgba(10,12,15,${.75 * houseA})`); ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
  }
  phoneShot(t);

  // the lock light becomes the dot, the dot becomes the full stop
  if (t > S.fade[0]) {
    const L = titleLayout();
    const m = easeIO(clamp((t - S.dotMove[0]) / (S.dotMove[1] - S.dotMove[0])));
    const g1 = easeIO(clamp((t - S.dotMove[1]) / .4));            // centre -> start of the line
    const g2 = easeIO(clamp((t - S.dotMove[1] - .4) / 1.0));      // sweep along the line, writing it
    let cx = lerp(ledScreen[0], W / 2, m), cy = lerp(ledScreen[1], H / 2, m);
    cx = lerp(cx, L.tx - 30, g1); cy = lerp(cy, L.y, g1);
    cx = lerp(cx, L.x, g2);
    const revealX = g2 > 0 ? cx - L.dotR : 0;
    titleCard(t, g2 >= 1 ? W : revealX);
    const r = lerp(lerp(6, 16, m), L.dotR, g1);
    const f = g2;
    const appear = ss(S.fade[0], S.fade[0] + .9, t);
    ctx.globalAlpha = appear; limeDot(cx, cy, r, t, lerp(.3, 1, m) * (1 - .6 * f)); ctx.globalAlpha = 1;
  }
  // final fade
  const fo = ss(END - .5, END, t); if (fo > 0) { ctx.fillStyle = `rgba(0,0,0,${fo})`; ctx.fillRect(0, 0, W, H); }
}

window.DURATION = END;
window.renderAt = renderAt;
window.SCRIPT = S;

if (qs.has('render')) { document.body.classList.add('render'); renderAt(0); window.READY = true; }
else if (qs.has('t')) { renderAt(+qs.get('t')); window.READY = true; }
else {
  let start = performance.now(), paused = false, pt = 0;
  addEventListener('keydown', e => { if (e.code === 'Space') { paused = !paused; if (!paused) start = performance.now() - pt * 1000; } });
  const bar = document.getElementById('bar');
  (function loop(now) { if (!paused) pt = ((now - start) / 1000) % END; renderAt(pt); bar.style.width = (pt / END * 100) + '%'; requestAnimationFrame(loop); })(performance.now());
  window.READY = true;
}
})();
