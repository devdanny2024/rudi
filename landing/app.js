/* Rudi landing: live 3D home + conversational demo */
/* ?debug shows script errors on the page, for diagnosing a browser we can't see */
if (/[?&]debug\b/.test(location.search)) {
  const box = document.createElement('pre');
  box.style.cssText = 'position:fixed;left:8px;right:8px;bottom:8px;z-index:9999;max-height:40vh;overflow:auto;margin:0;padding:10px 12px;background:#C2321F;color:#fff;font:12px/1.4 monospace;white-space:pre-wrap;border-radius:8px';
  const show = m => { if (!box.isConnected) document.body.append(box); box.textContent += m + '\n'; };
  addEventListener('error', e => show('Error: ' + (e.message || e.target?.src || e.target?.href || 'resource failed') + (e.filename ? ' @ ' + e.filename.split('/').pop() + ':' + e.lineno : '')), true);
  addEventListener('unhandledrejection', e => show('Promise: ' + (e.reason?.stack || e.reason)));
  const ce = console.error; console.error = (...a) => { show(a.map(x => x?.stack || String(x)).join(' ')); ce(...a); };
  addEventListener('load', () => show('Loaded. WebGL: ' + (() => { try { return !!document.createElement('canvas').getContext('webgl'); } catch { return false; } })() + ', THREE: ' + !!window.THREE + ', UA: ' + navigator.userAgent));
}
(() => {
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
const wait = ms => new Promise(r => setTimeout(r, ms));

/* ---------------- home model ---------------- */
const ROOMS = [
  { id: 'bedroom', name: 'Bedroom',     x: 20,  y: 20,  w: 210, h: 180 },
  { id: 'bath',    name: 'Bathroom',    x: 230, y: 20,  w: 110, h: 180 },
  { id: 'office',  name: 'Office',      x: 340, y: 20,  w: 240, h: 180 },
  { id: 'living',  name: 'Living room', x: 20,  y: 200, w: 360, h: 200 },
  { id: 'kitchen', name: 'Kitchen',     x: 380, y: 200, w: 200, h: 120 },
  { id: 'entry',   name: 'Entry',       x: 380, y: 320, w: 200, h: 80 },
];
const byId = Object.fromEntries(ROOMS.map(r => [r.id, r]));
const state = {
  lights: { bedroom: 0, bath: 0, office: 1, living: 1, kitchen: 1, entry: 1 },
  temp: 21, climate: true, tv: false, locked: false, alarm: false,
  plugs: { kettle: false, fan: false },
};

/* ---------------- 3D scene ---------------- */
const buildScene = () => {
  const host = $('#scene3d');
  const api = { update() {}, ripple() {}, ok: false };
  if (!window.THREE) {
    host.insertAdjacentHTML('beforeend', '<img class="still3d" src="assets/home-still.jpg" alt="The demo apartment from above, with the living room, kitchen, office and entry lights on." width="1400" height="919"><p class="no3d">A still of the home. This browser can\'t show it in 3D, but the chat works.</p>'); host.classList.add('is-still');
    return api;
  }
  const T = THREE, S = 1 / 40;
  const wx = px => (px - 300) * S, wz = py => (py - 210) * S;
  const GLOW = new T.Color(0xFFB86B), LIME = new T.Color(0xB9FF45);

  const renderer = new T.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.outputEncoding = T.sRGBEncoding;
  host.prepend(renderer.domElement);

  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(30, 1.6, 0.1, 100);
  camera.position.set(-2.6, 13.5, 14.5);
  camera.lookAt(0, 0, 0.4);
  // drag-to-rotate is an optional add-on that loads in the background; the scene never waits for it
  let controls = null;
  const attachControls = () => {
    if (controls || !T.OrbitControls) return;
    controls = new T.OrbitControls(camera, renderer.domElement);
    controls.target.set(0, 0, 0.4);
    Object.assign(controls, { enableZoom: false, enablePan: false, enableDamping: true, dampingFactor: .08,
      minPolarAngle: .45, maxPolarAngle: 1.1, minAzimuthAngle: -.9, maxAzimuthAngle: .9, rotateSpeed: .6 });
  };
  attachControls(); addEventListener('rudi:orbit', attachControls);

  const hemi = new T.HemisphereLight(0x9fb0c4, 0x0a0c0f, .16);
  scene.add(hemi);
  const moon = new T.DirectionalLight(0xbfd0ff, .14); moon.position.set(-6, 10, 4); scene.add(moon);

  const mat = (c, o = {}) => new T.MeshStandardMaterial(Object.assign({ color: c, roughness: .85, metalness: 0 }, o));
  const box = (w, h, d, m, x, y, z) => { const g = new T.Mesh(new T.BoxGeometry(w, h, d), m); g.position.set(x, y, z); scene.add(g); return g; };
  const house = new T.Group(); scene.add(house);
  const add = o => { house.add(o); return o; };

  // plinth
  add(box(15.6, .5, 11.6, mat(0x0c0f13), 0, -.3, 0));
  const furn = mat(0x1e242b), furn2 = mat(0x262e37), wallM = mat(0x161b21), wallTop = mat(0x4a5560);

  // floors + lights per room
  const R = {};
  for (const r of ROOMS) {
    const cx = wx(r.x + r.w / 2), cz = wz(r.y + r.h / 2);
    const floor = add(box(r.w * S - .04, .08, r.h * S - .04, mat(0x101418), cx, -.04, cz));
    floor.userData.room = r.id;
    const light = new T.PointLight(0xffb86b, 0, Math.max(r.w, r.h) * S * 1.5, 2);
    light.position.set(cx, 1.5, cz); add(light);
    const bulb = add(new T.Mesh(new T.SphereGeometry(.11, 20, 14), new T.MeshStandardMaterial({ color: 0x2b333c, emissive: GLOW, emissiveIntensity: 0 })));
    bulb.position.set(cx, 1.65, cz);
    const cord = add(box(.015, .5, .015, furn, cx, 1.95, cz));
    R[r.id] = { floor, light, bulb, cur: 0, cx, cz };
  }

  // walls
  const H = 1.25, TH = .1;
  const wall = (x1, z1, x2, z2, h = H) => {
    const len = Math.hypot(x2 - x1, z2 - z1), horiz = Math.abs(z2 - z1) < 1e-6;
    const w = horiz ? len + TH : TH, d = horiz ? TH : len + TH;
    add(box(w, h, d, wallM, (x1 + x2) / 2, h / 2, (z1 + z2) / 2));
    add(box(w + .002, .02, d + .002, wallTop, (x1 + x2) / 2, h + .01, (z1 + z2) / 2));
  };
  const P = (px, py) => [wx(px), wz(py)];
  const seg = (a, b, c, d, h) => wall(...P(a, b), ...P(c, d), h);
  const LOW = .28; // dollhouse cutaway on the walls facing the camera
  seg(20, 20, 580, 20); seg(20, 20, 20, 400, LOW); seg(580, 20, 580, 400);
  seg(20, 400, 380, 400, LOW); seg(380, 400, 450, 400, LOW); seg(510, 400, 580, 400, LOW); // front door gap 450–510
  seg(230, 20, 230, 150); seg(340, 20, 340, 120); seg(340, 165, 340, 200);
  seg(20, 200, 150, 200); seg(195, 200, 380, 200); seg(380, 200, 420, 200); seg(470, 200, 580, 200);
  seg(380, 200, 380, 260); seg(380, 300, 380, 400); seg(380, 320, 450, 320); seg(530, 320, 580, 320);

  // furniture
  const at = (px, py, w, h, ht, m = furn, y0 = 0) => add(box(w * S, ht, h * S, m, wx(px), y0 + ht / 2, wz(py)));
  at(200, 355, 150, 44, .42); at(200, 375, 150, 14, .75, furn2);                  // sofa
  at(200, 295, 70, 34, .26, furn2);                                              // coffee table
  at(70, 300, 50, 50, .3);                                                       // armchair
  at(110, 110, 120, 140, .32); at(110, 52, 110, 22, .5, furn2);                  // bed + headboard
  at(110, 92, 100, 24, .38, mat(0x46505b));                                      // pillows
  at(460, 50, 160, 40, .62); at(460, 95, 34, 34, .45, furn2);                    // desk + chair
  at(480, 214, 190, 26, .72); at(480, 270, 100, 34, .72, furn2);                 // counter + island
  at(285, 60, 80, 44, .38, mat(0x3a4550)); at(285, 170, 40, 30, .3);             // tub + vanity

  // TV on the shared wall, facing the sofa
  const tvM = new T.MeshStandardMaterial({ color: 0x15191e, emissive: new T.Color(0xcfdcff), emissiveIntensity: 0, roughness: .3 });
  const tv = add(box(110 * S, .62, .05, tvM, wx(200), .82, wz(206)));
  const tvLight = new T.PointLight(0xc9d6ff, 0, 5, 2); tvLight.position.set(wx(200), .8, wz(250)); add(tvLight);

  // plugs
  const kettleM = new T.MeshStandardMaterial({ color: 0x3a4550, emissive: LIME, emissiveIntensity: 0 });
  const kettle = add(new T.Mesh(new T.CylinderGeometry(.09, .11, .22, 18), kettleM)); kettle.position.set(wx(420), .83, wz(214));
  const fanM = new T.MeshStandardMaterial({ color: 0x3a4550, emissive: LIME, emissiveIntensity: 0 });
  const fanStand = add(new T.Mesh(new T.CylinderGeometry(.03, .08, .8, 10), furn)); fanStand.position.set(wx(205), .4, wz(45));
  const fanHead = add(new T.Group()); fanHead.position.set(wx(205), .85, wz(45));
  for (let i = 0; i < 3; i++) { const bl = new T.Mesh(new T.BoxGeometry(.32, .02, .08), fanM); bl.position.x = .16; const piv = new T.Group(); piv.rotation.y = i * 2.094; piv.add(bl); fanHead.add(piv); }

  // thermostat display (canvas texture)
  const tc = document.createElement('canvas'); tc.width = 256; tc.height = 128;
  const tctx = tc.getContext('2d'); const ttex = new T.CanvasTexture(tc); ttex.encoding = T.sRGBEncoding;
  const thermo = add(new T.Mesh(new T.PlaneGeometry(.62, .31), new T.MeshBasicMaterial({ map: ttex, transparent: true })));
  thermo.position.set(wx(330), .9, wz(206)); thermo.rotation.y = 0;
  const drawThermo = () => {
    tctx.clearRect(0, 0, 256, 128);
    tctx.fillStyle = '#0A0C0F'; tctx.beginPath(); tctx.roundRect ? tctx.roundRect(4, 4, 248, 120, 28) : tctx.rect(4, 4, 248, 120); tctx.fill();
    tctx.fillStyle = state.climate ? (state.temp >= 23 ? '#FFB86B' : '#B9FF45') : '#66707A';
    tctx.font = 'bold 76px Arial'; tctx.textAlign = 'center'; tctx.textBaseline = 'middle';
    tctx.fillText(state.climate ? state.temp + '°' : 'off', 128, 68); ttex.needsUpdate = true;
  };

  // front door (pivot at hinge) + lock + alarm
  const doorPivot = add(new T.Group()); doorPivot.position.set(wx(450), 0, wz(400));
  const door = new T.Mesh(new T.BoxGeometry(60 * S, 1.1, .06), mat(0x4a5560)); door.position.set(30 * S, .55, 0); doorPivot.add(door);
  door.userData.dev = 'lock';
  const lockM = new T.MeshStandardMaterial({ color: 0x222, emissive: GLOW, emissiveIntensity: 1.4 });
  const lockLed = add(new T.Mesh(new T.SphereGeometry(.06, 16, 12), lockM)); lockLed.position.set(wx(520), .75, wz(396));
  const alarmM = new T.MeshStandardMaterial({ color: 0x222, emissive: LIME, emissiveIntensity: 0 });
  const alarm = add(box(.22, .3, .04, alarmM, wx(560), .8, wz(326)));
  const doorLight = new T.PointLight(0xffb86b, .4, 1.6, 2); doorLight.position.set(wx(520), .8, wz(380)); add(doorLight);

  // ripple rings
  const rings = [];
  api.ripple = (id, color = LIME) => {
    if (reduced) return;
    const r = R[id] || R.living;
    const m = new T.Mesh(new T.RingGeometry(.3, .36, 48), new T.MeshBasicMaterial({ color, transparent: true, opacity: .9, side: T.DoubleSide }));
    m.rotation.x = -Math.PI / 2; m.position.set(r.cx, .03, r.cz); add(m); rings.push({ m, t: 0 });
  };

  // labels as real buttons
  const labelsEl = $('#labels');
  const labels = ROOMS.map(r => {
    const b = document.createElement('button');
    b.type = 'button'; b.innerHTML = `<i></i>${r.name}`; b.dataset.room = r.id;
    b.setAttribute('aria-label', `${r.name} lights`);
    b.addEventListener('click', () => manualToggle(r.id));
    labelsEl.appendChild(b);
    return { b, v: new T.Vector3(R[r.id].cx, 1.95, R[r.id].cz) };
  });

  // click on floors / door
  const ray = new T.Raycaster(), mouse = new T.Vector2();
  let down = null;
  renderer.domElement.addEventListener('pointerdown', e => { down = [e.clientX, e.clientY]; hideHint(); });
  renderer.domElement.addEventListener('pointerup', e => {
    if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 6) return;
    const rect = renderer.domElement.getBoundingClientRect();
    mouse.set(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
    ray.setFromCamera(mouse, camera);
    const hit = ray.intersectObjects([door, ...Object.values(R).map(o => o.floor)])[0];
    if (!hit) return;
    if (hit.object.userData.dev === 'lock') manualLock();
    else if (hit.object.userData.room) manualToggle(hit.object.userData.room);
  });
  const hint = $('#drag-hint');
  function hideHint() { hint.style.opacity = 0; }

  // sizing + visibility
  const resize = () => {
    const w = host.clientWidth, h = host.clientHeight;
    renderer.setSize(w, h, false); camera.aspect = w / h;
    camera.fov = w < 520 ? 38 : 30; camera.updateProjectionMatrix();
  };
  new ResizeObserver(resize).observe(host); resize();
  let visible = true;
  new IntersectionObserver(([en]) => { visible = en.isIntersecting; if (visible) loop(); }).observe(host);

  // animation targets
  let warm = 0;
  const lerp = (a, b, k) => a + (b - a) * k;
  const tmpC = new T.Color(), floorOff = new T.Color(0x101418), floorOn = new T.Color(0x3a2a1c);
  let raf = 0, last = performance.now();
  function loop() {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(function f(now) {
      const dt = Math.min(.05, (now - last) / 1000); last = now;
      const k = reduced ? 1 : 1 - Math.pow(.02, dt);
      for (const r of ROOMS) {
        const o = R[r.id], tgt = state.lights[r.id];
        o.cur = lerp(o.cur, tgt, k);
        o.light.intensity = o.cur * 3.2 * (reduced ? 1 : .9 + .14 * breathAt(now / 1000));
        o.bulb.material.emissiveIntensity = o.cur * 2;
        o.floor.material.color.copy(tmpC.copy(floorOff).lerp(floorOn, o.cur));
      }
      tvM.emissiveIntensity = lerp(tvM.emissiveIntensity, state.tv ? 1.1 : 0, k);
      tvLight.intensity = tvM.emissiveIntensity * 1.3;
      if (state.tv && !reduced) tvLight.intensity *= .85 + Math.sin(now / 160) * .08 + Math.sin(now / 47) * .05;
      kettleM.emissiveIntensity = lerp(kettleM.emissiveIntensity, state.plugs.kettle ? .9 : 0, k);
      fanM.emissiveIntensity = lerp(fanM.emissiveIntensity, state.plugs.fan ? .7 : 0, k);
      if (state.plugs.fan && !reduced) fanHead.rotation.y += dt * 14;
      doorPivot.rotation.y = lerp(doorPivot.rotation.y, state.locked ? 0 : .55, k * .6);
      lockM.emissive.copy(state.locked ? LIME : GLOW);
      alarmM.emissiveIntensity = state.alarm ? (reduced ? 1 : .6 + Math.sin(now / 300) * .4) : 0;
      const w = state.climate ? (state.temp - 21) / 6 : -.4;
      warm = lerp(warm, w, k * .5);
      hemi.color.setRGB(.62 + warm * .25, .69 + warm * .05, .77 - warm * .25);
      hemi.intensity = .16 + Math.max(0, warm) * .08;
      if (!reduced) house.rotation.y = Math.sin(now / 6000) * .035;
      for (let i = rings.length - 1; i >= 0; i--) {
        const g = rings[i]; g.t += dt;
        g.m.scale.setScalar(1 + g.t * 6); g.m.material.opacity = Math.max(0, .9 - g.t * 1.1);
        if (g.t > .85) { house.remove(g.m); g.m.geometry.dispose(); rings.splice(i, 1); }
      }
      if (controls) controls.update();
      renderer.render(scene, camera);
      // project labels
      const w2 = host.clientWidth / 2, h2 = host.clientHeight / 2, v = new T.Vector3();
      for (const L of labels) {
        v.copy(L.v).applyMatrix4(house.matrixWorld).project(camera);
        L.b.style.transform = `translate(${v.x * w2 + w2}px, ${-v.y * h2 + h2}px) translate(-50%,-50%)`;
      }
      if (visible) raf = requestAnimationFrame(f);
    });
  }

  api.update = () => {
    drawThermo();
    labels.forEach(L => L.b.classList.toggle('lit', state.lights[L.b.dataset.room] > 0));
  };
  api.ok = true;
  drawThermo(); loop();
  return api;
};
// The 3D home is a bonus: if this browser can't run it (WebGL off, GPU blocked), the chat and everything else still work.
const Scene = (() => {
  try { return buildScene(); }
  catch (err) {
    console.error('3D scene unavailable:', err);
    const host = $('#scene3d');
    host.querySelectorAll('canvas').forEach(c => c.remove());
    host.insertAdjacentHTML('beforeend', '<img class="still3d" src="assets/home-still.jpg" alt="The demo apartment from above, with the living room, kitchen, office and entry lights on." width="1400" height="919"><p class="no3d">A still of the home. This browser can\'t show it in 3D, but the chat works.</p>'); host.classList.add('is-still');
    return { update() {}, ripple() {}, ok: false };
  }
})();

/* ---------------- status pills + history ---------------- */
const logEl = $('#log');
const hhmm = () => new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
function log(who, text) {
  const li = document.createElement('li');
  li.innerHTML = `<time>${hhmm()}</time><span><b>${who}</b> ${text}</span>`;
  logEl.prepend(li);
  while (logEl.children.length > 3) logEl.lastChild.remove();
}
function bump(el) { el.classList.remove('bump'); void el.offsetWidth; el.classList.add('bump'); }
let prevPills = '';
function render() {
  const on = Object.values(state.lights).filter(v => v > 0).length;
  const pl = $('#pill-lights'), pt = $('#pill-temp'), pd = $('#pill-door');
  pl.querySelector('b').textContent = on; pl.classList.toggle('warm', on > 0);
  pt.querySelector('b').textContent = state.climate ? state.temp + '°' : 'Off';
  pt.classList.toggle('live', state.climate);
  pd.querySelector('b').textContent = state.locked ? 'locked' : 'unlocked';
  pd.classList.toggle('live', state.locked); pd.classList.toggle('warm', !state.locked);
  const sig = [on, state.temp, state.climate, state.locked].join();
  if (prevPills && sig !== prevPills) {
    const p = prevPills.split(',');
    if (+p[0] !== on) bump(pl);
    if (p[1] != state.temp || p[2] != String(state.climate)) bump(pt);
    if (p[3] != String(state.locked)) bump(pd);
  }
  prevPills = sig;
  Scene.update();
}

/* manual override */
function manualToggle(id) {
  state.lights[id] = state.lights[id] > 0 ? 0 : 1;
  log('You', `switched the ${byId[id].name.toLowerCase()} lights ${state.lights[id] ? 'on' : 'off'}`);
  Scene.ripple(id); render(); homeExhale(.6);
}
function manualLock() {
  state.locked = !state.locked;
  log('You', `${state.locked ? 'locked' : 'unlocked'} the front door by hand`);
  Scene.ripple('entry'); render();
}

/* ---------------- language ---------------- */
const ROOM_WORDS = {
  living: ['living', 'lounge', 'sitting', 'parlour', 'parlor', 'front room', 'downstairs'],
  kitchen: ['kitchen'], bedroom: ['bedroom', 'bed room', 'master', 'upstairs'],
  office: ['office', 'study', 'desk'], bath: ['bath', 'toilet', 'restroom', 'washroom', 'loo'],
  entry: ['entry', 'hall', 'porch', 'entrance', 'corridor'],
};
const ALL = ROOMS.map(r => r.id);
function roomsIn(t) {
  if (/\b(every|all|whole|house|apartment|flat|everywhere)\b/.test(t)) return ALL;
  return ALL.filter(id => ROOM_WORDS[id].some(w => t.includes(w)));
}
const list = arr => arr.length < 2 ? arr.join('') : arr.slice(0, -1).join(', ') + ' and ' + arr.at(-1);
const nameList = ids => ids.length === ALL.length ? 'all the' : 'the ' + list(ids.map(id => byId[id].name.toLowerCase()));

function setLights(ids, lvl) { ids.forEach(id => { state.lights[id] = lvl; Scene.ripple(id); }); }

const SCENES = {
  movie() {
    ALL.forEach(id => state.lights[id] = 0); state.lights.living = .25; state.tv = true;
    Scene.ripple('living');
    log('Rudi', 'ran movie night'); return { text: 'Movie night is ready. Living room dimmed, TV on, everything else off.' };
  },
  leave() {
    ALL.forEach(id => state.lights[id] = 0); state.climate = false; state.tv = false; state.plugs.kettle = state.plugs.fan = false;
    ALL.forEach(id => Scene.ripple(id));
    log('Rudi', 'switched off lights, climate and plugs');
    return { text: 'The lights and climate are off, and the plugs are cut.', confirm: secureEntry('Lock the front door and arm the alarm too?') };
  },
  night() {
    ALL.forEach(id => state.lights[id] = 0); state.lights.bedroom = .2; state.tv = false; state.climate = true; state.temp = 20; state.plugs.fan = true;
    Scene.ripple('bedroom'); log('Rudi', 'ran bedtime');
    const r = { text: 'Goodnight. Lights are off except a low bedroom lamp. Climate is 20° and the fan is on.' };
    if (!state.locked) r.confirm = secureEntry('The front door is unlocked. Lock it?', false);
    return r;
  },
  home() {
    ['entry', 'living', 'kitchen'].forEach(id => { state.lights[id] = 1; Scene.ripple(id); });
    state.climate = true; state.temp = 21; state.plugs.kettle = true;
    log('Rudi', 'ran welcome home'); return { text: 'Welcome home. Entry, living room and kitchen lights on, 21°, and the kettle is on.' };
  },
};
function secureEntry(prompt, arm = true) {
  return {
    prompt,
    run() { state.locked = true; if (arm) state.alarm = true; Scene.ripple('entry'); log('Rudi', arm ? 'locked the door and armed the alarm (you confirmed)' : 'locked the front door (you confirmed)'); return arm ? 'Done. The entry is secured.' : 'Done. The front door is locked.'; },
    cancel: 'Okay, I left the door as it is.',
  };
}

function interpret(raw) {
  const t = ' ' + raw.toLowerCase().replace(/[’']/g, "'").replace(/[^\w\s'°-]/g, ' ').replace(/\s+/g, ' ') + ' ';
  if (/movie|film|netflix|cinema|watch something/.test(t)) return SCENES.movie();
  if (/leav|heading out|going out|i'm out|im out|bye|everything off|switch it all off|turn it all off/.test(t)) return SCENES.leave();
  if (/good ?night|bed ?time|going to (bed|sleep)|sleep/.test(t)) return SCENES.night();
  if (/i'm home|im home|i am home|good morning|i'm back|im back|wake/.test(t)) return SCENES.home();
  if (/status|what's on|whats on|anything on|left on|still on|how's the house|how is the house/.test(t)) return status();

  const out = [], rooms = roomsIn(t); let confirm = null;

  // locks + alarm (always confirmed)
  if (/\bunlock|open the (front )?door|let .* in/.test(t)) {
    confirm = { prompt: 'Unlock the front door?', run() { state.locked = false; Scene.ripple('entry'); log('Rudi', 'unlocked the front door (you confirmed)'); return 'Done. The front door is unlocked.'; }, cancel: 'Okay, the door stays locked.' };
  } else if (/\block|secure/.test(t)) {
    confirm = secureEntry('Lock the front door?', false);
  }
  if (/disarm|alarm off|turn off the alarm/.test(t)) {
    confirm = { prompt: 'Disarm the alarm?', run() { state.alarm = false; log('Rudi', 'disarmed the alarm (you confirmed)'); return 'Done. The alarm is off.'; }, cancel: 'Okay, the alarm stays armed.' };
  } else if (/\barm\b|alarm/.test(t)) {
    confirm = { prompt: 'Arm the alarm?', run() { state.alarm = true; Scene.ripple('entry'); log('Rudi', 'armed the alarm (you confirmed)'); return 'Done. The alarm is armed.'; }, cancel: 'Okay, the alarm stays off.' };
  }

  // lights
  if (/light|lamp|dark|bright|dim/.test(t)) {
    const off = /\boff\b|kill|\bout\b|dark|no light|shut/.test(t);
    const dim = /dim|low|soft/.test(t);
    const ids = rooms.length ? rooms : ALL;
    const lvl = off ? 0 : dim ? .3 : 1;
    setLights(ids, lvl);
    const word = lvl === 0 ? 'off' : lvl < 1 ? 'dimmed' : 'on';
    out.push(`${cap(nameList(ids))} lights are ${word}.`);
    log('Rudi', `turned ${nameList(ids)} lights ${word}`);
  }

  // climate
  const num = t.match(/\b(1[5-9]|2[0-9]|30)\s*(°|degrees|c\b)?/);
  const climateWord = /warm|cold|chilly|freez|heat|hot|cool|temperature|degrees|°|climate|\bac\b|air ?con|stuffy/.test(t);
  if (climateWord || (num && /set|make|to\b/.test(t) && !/light/.test(t))) {
    if (/(\bac\b|air ?con|climate|heating|heater).*\boff\b|\boff\b.*(\bac\b|air ?con|climate|heating)/.test(t)) {
      state.climate = false; out.push('Climate is off.'); log('Rudi', 'switched the climate off');
    } else {
      state.climate = true;
      const before = state.temp;
      if (num) state.temp = +num[1];
      else if (/too (hot|warm)|\bhot\b|cool(er)?\b|stuffy|cool (it|down)/.test(t)) state.temp = Math.max(16, state.temp - 2);
      else if (/warm|cold|chilly|freez|heat/.test(t)) state.temp = Math.min(28, state.temp + 2);
      const dir = state.temp > before ? 'Warming' : state.temp < before ? 'Cooling' : 'Holding';
      out.push(`${dir} the home to ${state.temp}°.`);
      log('Rudi', `set climate to ${state.temp}°`);
      Scene.ripple(rooms[0] || 'living', THREE_COLOR(state.temp > before ? 0xFFB86B : 0xB9FF45));
    }
  }

  // tv + plugs
  if (/\btv\b|television/.test(t)) {
    state.tv = !/\boff\b|shut/.test(t); out.push(`TV is ${state.tv ? 'on' : 'off'}.`); log('Rudi', `turned the TV ${state.tv ? 'on' : 'off'}`); Scene.ripple('living');
  }
  if (/kettle|coffee|tea/.test(t)) {
    state.plugs.kettle = !/\boff\b/.test(t); out.push(`Kettle is ${state.plugs.kettle ? 'on' : 'off'}.`); log('Rudi', `turned the kettle ${state.plugs.kettle ? 'on' : 'off'}`); Scene.ripple('kitchen');
  }
  if (/\bfan\b/.test(t)) {
    state.plugs.fan = !/\boff\b/.test(t); out.push(`Bedroom fan is ${state.plugs.fan ? 'on' : 'off'}.`); log('Rudi', `turned the fan ${state.plugs.fan ? 'on' : 'off'}`); Scene.ripple('bedroom');
  }

  if (out.length || confirm) return { text: out.length ? 'Done. ' + out.join(' ') : null, confirm };
  if (/^\s*(hey|hi|hello|yo|rudi|hey rudi)\s*$/.test(t)) return { text: 'Hey. What should the home do?' };
  if (/thank/.test(t)) return { text: 'Any time.' };
  return { text: 'I can run lights, climate, the TV, plugs, the front door and the alarm. Try “Make the living room warmer” or “I’m leaving.”', miss: true };
}
function THREE_COLOR(hex) { return window.THREE ? new THREE.Color(hex) : null; }
const cap = s => s[0].toUpperCase() + s.slice(1);
function status() {
  const on = ALL.filter(id => state.lights[id] > 0).map(id => byId[id].name.toLowerCase());
  const bits = [];
  bits.push(on.length ? `Lights on in the ${list(on)}.` : 'All lights are off.');
  bits.push(state.climate ? `Climate is ${state.temp}°.` : 'Climate is off.');
  if (state.tv) bits.push('The TV is on.');
  if (state.plugs.kettle) bits.push('The kettle is on.');
  if (state.plugs.fan) bits.push('The fan is on.');
  bits.push(state.locked ? 'The front door is locked.' : 'The front door is unlocked.');
  return { text: bits.join(' ') };
}

/* ---------------- chat ---------------- */
const thread = $('#thread'), input = $('#say'), form = $('#composer');
let pending = null, busy = false;
function bubble(who, text, cls = '') {
  const p = document.createElement('p');
  p.className = `b ${who} ${cls}`.trim();
  p.textContent = text;
  const m = document.createElement('span'); m.className = 'meta'; m.textContent = hhmm() + (who === 'me' ? ' ✓✓' : '');
  p.appendChild(m);
  thread.appendChild(p); thread.scrollTop = thread.scrollHeight; return p;
}
async function typing(ms = 650) {
  const d = document.createElement('p'); d.className = 'b rudi typing'; d.innerHTML = '<i></i><i></i><i></i>';
  thread.appendChild(d); thread.scrollTop = thread.scrollHeight;
  await wait(reduced ? 150 : ms); d.remove();
}
async function send(text) {
  text = text.trim(); if (!text || busy) return;
  busy = true; bubble('me', text); input.value = '';
  if (pending) { // answer to a confirmation by text
    const c = pending; resolvePending();
    await typing(450);
    if (/^(y|yes|yeah|yep|ok|okay|sure|confirm|do it|go ahead)\b/i.test(text)) { bubble('rudi', c.run(), 'ok'); render(); busy = false; return; }
    if (/^(n|no|nope|cancel|stop|don't|dont)\b/i.test(text)) { bubble('rudi', c.cancel); busy = false; return; }
  }
  await typing();
  const r = interpret(text);
  render(); dotPing();
  if (r.text) bubble('rudi', r.text, r.miss ? '' : 'ok');
  if (r.confirm) { if (r.text) await typing(500); askConfirm(r.confirm); }
  busy = false;
}
function askConfirm(c) {
  bubble('rudi', c.prompt);
  const row = document.createElement('div'); row.className = 'chips';
  row.innerHTML = '<button class="yes" type="button">Confirm</button><button class="no" type="button">Cancel</button>';
  thread.appendChild(row); thread.scrollTop = thread.scrollHeight;
  pending = c; pending.row = row;
  row.querySelector('.yes').onclick = async () => { if (busy) return; busy = true; bubble('me', 'Confirm'); resolvePending(); await typing(450); bubble('rudi', c.run(), 'ok'); render(); dotPing(); busy = false; };
  row.querySelector('.no').onclick = async () => { if (busy) return; busy = true; bubble('me', 'Cancel'); resolvePending(); await typing(400); bubble('rudi', c.cancel); busy = false; };
}
function resolvePending() { if (pending?.row) pending.row.querySelectorAll('button').forEach(b => b.disabled = true); pending = null; }
function homeExhale(s = 1) { const r = $('#scene3d').getBoundingClientRect(); window.rudiBreathe?.(r.left + r.width / 2, r.top + r.height / 2, s); }
function dotPing() { homeExhale(); const d = $('.display .dot'); if (!d || reduced) return; d.classList.remove('ping'); void d.offsetWidth; d.classList.add('ping'); }

form.addEventListener('submit', e => { e.preventDefault(); stopAuto(); send(input.value); });
const SUGGEST = ['I’m leaving. Switch everything off.', 'Make downstairs feel warmer.', 'Turn off the living-room lights.', 'Movie night', 'What’s still on?', 'Lock the front door', 'Kettle on, please'];
const sg = $('#suggest');
SUGGEST.forEach(s => { const b = document.createElement('button'); b.type = 'button'; b.textContent = s; b.onclick = () => { stopAuto(); send(s); }; sg.appendChild(b); });

/* channel skins */
const SKINS = {
  rudi: ['Rudi', 'Connected to 11 devices'],
  whatsapp: ['Rudi', 'Home assistant on WhatsApp'],
  telegram: ['Rudi', 'bot'],
};
$$('.channels button').forEach(b => b.addEventListener('click', () => {
  $$('.channels button').forEach(x => x.setAttribute('aria-selected', x === b));
  const k = b.dataset.skin; $('#chat').dataset.skin = k;
  $('#chat-name').textContent = SKINS[k][0]; $('#chat-status').textContent = SKINS[k][1];
}));

/* opening moment: Rudi types the first request itself */
let autoOn = true;
function stopAuto() { autoOn = false; }
input.addEventListener('focus', stopAuto);
(async () => {
  render();
  await wait(reduced ? 300 : 1500);
  bubble('rudi', 'Hi. I’m connected to this apartment. Ask me to change something, or watch.');
  await wait(1300);
  const demo = 'Rudi, set the apartment for movie night.';
  for (let i = 1; i <= demo.length && autoOn; i++) { input.value = demo.slice(0, i); await wait(reduced ? 0 : 38); }
  if (autoOn) { await wait(350); send(demo); } else if (input.value === demo.slice(0, input.value.length)) input.value = '';
})();

/* ---------------- nav ---------------- */
const nav = $('#nav');
addEventListener('scroll', () => nav.classList.toggle('solid', scrollY > 40), { passive: true });

/* The same mark travels from the device network into the conversation. */
(() => {
  const section = $('#how'), pin = $('.apps-pin'), field = $('.device-story');
  const card = $('.device-thread'), header = $('.device-head'), label = $('.story-step span');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const captions = ['Your connected devices', 'One message to Rudi', 'Three things done'];
  let pending = false, last = -1;
  function draw() {
    pending = false;
    if (!section.classList.contains('telling')) return;
    const clamp = n => Math.max(0, Math.min(1, n));
    const p = clamp(-section.getBoundingClientRect().top / (section.offsetHeight - pin.offsetHeight));
    const ease = (a,b) => { const t = clamp((p-a)/(b-a)); return t*t*(3-2*t); };
    const gather = ease(.08,.38), travel = ease(.34,.55), reply = ease(.66,.82);
    const step = p < .39 ? 0 : p < .7 ? 1 : 2;
    if (step !== last) {
      label.textContent = '0' + (step+1) + '  ·  ' + captions[step];
      last = step;
    }
    const lift = 16*(1-travel);
    const set = (key,value) => section.style.setProperty('--'+key,value);
    set('progress', (10+90*p)+'%');
    set('map',1-ease(.22,.38));
    set('spread',1-.85*gather);
    set('thread',ease(.42,.55));
    set('lift',lift+'px');
    set('reveal',ease(.62,.82)+'fr');
    set('reply',reply);
    set('rise',14*(1-reply)+'px');
    set('size',1+(Math.min(2.65,field.clientWidth/155)-1)*(1-travel));
    const box = header.getBoundingClientRect(), area = field.getBoundingClientRect();
    set('dx',(box.left+18-area.left-area.width/2)*travel+'px');
    set('dy',(box.top+18-area.top-area.height/2)*travel+'px');
  }
  function layout() {
    section.style.removeProperty('--reveal');
    section.classList.toggle('telling', !motion.matches && innerHeight >= (innerWidth <= 800 ? 620 : 570));
    if (pin.scrollHeight > pin.clientHeight+2 || card.offsetHeight > field.clientHeight+10)
      section.classList.remove('telling');
    draw();
  }
  addEventListener('scroll', () => {
    if (!pending && section.classList.contains('telling')) {
      pending = true;
      requestAnimationFrame(draw);
    }
  }, {passive:true});
  addEventListener('resize',layout);
  motion.addEventListener('change',layout);
  layout();
})();

/* ---------------- scenes tabs ---------------- */
const SCENE_DATA = {
  leave: { need: 'You’re out the door and can’t remember what you left on.', req: 'I’m leaving. Switch everything off.', res: ['Every light off', 'Climate off', 'Plugs cut', ['Asks before locking the door and arming the alarm', 'lock']] },
  movie: { need: 'Friends are over and the room is too bright for a film.', req: 'Set the apartment for movie night.', res: ['Living room dimmed low', 'TV on', 'Every other room dark'] },
  cold: { need: 'It’s a chilly evening and downstairs feels cold.', req: 'Make downstairs feel warmer.', res: ['Climate up two degrees', 'Confirms the new temperature in the thread'] },
  night: { need: 'You’re in bed and don’t want to walk the house checking switches.', req: 'Goodnight.', res: ['Lights off, low bedroom lamp', 'Climate set to 20°', 'Bedroom fan on', ['Offers to lock the door if it’s open', 'lock']] },
};
let curScene = 'leave';
function showScene(k) {
  curScene = k; const d = SCENE_DATA[k];
  $$('.scene-list button').forEach(b => b.setAttribute('aria-selected', b.dataset.scene === k));
  const panel = $('#scene-panel'); panel.classList.remove('swap'); void panel.offsetWidth; panel.classList.add('swap');
  $('#sc-need').textContent = d.need; $('#sc-req').textContent = '“' + d.req + '”';
  $('#sc-res').innerHTML = d.res.map((r, i) => Array.isArray(r) ? `<li class="${r[1]}" style="animation-delay:${i * 90}ms">${r[0]}</li>` : `<li style="animation-delay:${i * 90}ms">${r}</li>`).join('');
}
$$('.scene-list button').forEach(b => b.addEventListener('click', () => showScene(b.dataset.scene)));
$('.scene-list').addEventListener('keydown', e => {
  const btns = $$('.scene-list button'), i = btns.findIndex(b => b.getAttribute('aria-selected') === 'true');
  const n = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 0;
  if (n) { e.preventDefault(); const nb = btns[(i + n + btns.length) % btns.length]; nb.focus(); showScene(nb.dataset.scene); }
});
$('#sc-try').addEventListener('click', () => {
  stopAuto();
  $('#top').scrollIntoView({ behavior: reduced ? 'auto' : 'smooth' });
  setTimeout(() => send(SCENE_DATA[curScene].req), reduced ? 0 : 700);
});
showScene('leave');

/* ---------------- language ticker ---------------- */
const PHRASES = ['“Off the light.”', '“Kill the lights.”', '“Lights off, please.”', '“Make it dark in here.”', '“Abeg, off the parlour light.”', '“Can you switch the lights off?”'];
const ph = $('#phrase'); let pi = 0;
if (!reduced) setInterval(() => { ph.classList.add('out'); setTimeout(() => { pi = (pi + 1) % PHRASES.length; ph.textContent = PHRASES[pi]; ph.classList.remove('out'); }, 300); }, 2200);

/* ---------------- offers ---------------- */
const OFFERS = [
  { name: 'Rudi Connect', desc: 'Connect the compatible devices already in your home, then run them all from one conversation.', steps: ['We review the devices you already own', 'Rudi links them in one thread', 'You start texting your home'], cta: 'Start with a compatibility review', seg: 'resident' },
  { name: 'Rudi Starter Kit', desc: 'We source the right devices, set them up, and create routines that are useful from day one.', steps: ['We check your space and what you want it to do', 'We source and install the devices', 'We set up routines like leaving home and bedtime'], cta: 'Start with a compatibility review', seg: 'household' },
  { name: 'Rudi for Properties', desc: 'For short-lets and rentals: guests check in and out by text, and cleaners get timed access, so nobody has to be sent to the door.', steps: ['We specify and install devices across your units', 'Guests get door codes that start at check-in and expire at check-out', 'Rudi tells your cleaner when a unit is free and tells you when it’s ready'], cta: 'Pilot one demonstration unit', seg: 'property' },
];
function showOffer(i) {
  const o = OFFERS[i], el = $('#offer');
  $$('.offer-tabs button').forEach(b => b.setAttribute('aria-selected', +b.dataset.offer === i));
  el.dataset.i = i; el.classList.remove('swap'); void el.offsetWidth; el.classList.add('swap');
  $('#of-name').textContent = o.name; $('#of-desc').textContent = o.desc;
  $('#of-steps').innerHTML = o.steps.map(s => `<li>${s}</li>`).join('');
  const cta = $('#of-cta'); cta.textContent = o.cta; cta.dataset.seg = o.seg;
}
$$('.offer-tabs button').forEach(b => b.addEventListener('click', () => showOffer(+b.dataset.offer)));
$('#of-cta').addEventListener('click', e => { const r = $(`.join-form input[value="${e.currentTarget.dataset.seg}"]`); if (r) r.checked = true; });
showOffer(0);

/* ---------------- waitlist ---------------- */
$('#join-form').addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.currentTarget, email = f.email, err = $('#join-err'), btn = f.querySelector('button[type=submit]');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.value.trim())) {
    email.setAttribute('aria-invalid', 'true'); err.textContent = 'Enter an email address like name@example.com.'; email.focus(); return;
  }
  email.removeAttribute('aria-invalid'); err.textContent = '';
  const q = new URLSearchParams(location.search);
  const entry = { email: email.value.trim(), first: f.first.value.trim(), seg: f.seg.value, company: f.company.value,
    ref: (q.get('ref') || '').slice(0, 40), source: (q.get('utm_source') || '').slice(0, 60) };
  btn.disabled = true; btn.textContent = 'Joining...';
  try {
    const res = await fetch('/api/waitlist', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(entry) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || 'We couldn’t save that right now. Try again in a minute.'), { field: data.field });
  } catch (x) {
    err.textContent = x.message && !/fetch|network/i.test(x.message) ? x.message : 'We couldn’t reach the server. Check your connection and try again.';
    if (x.field === 'email') { email.setAttribute('aria-invalid', 'true'); email.focus(); }
    btn.disabled = false; btn.textContent = 'Join the pilot'; return;
  }
  $('#joined-q').textContent = entry.first || 'Add me to the pilot.';
  $('#joined').hidden = false;
  btn.textContent = 'Joined';
});

/* ---------------- magnetic buttons ---------------- */
if (!reduced && matchMedia('(hover: hover)').matches) {
  $$('.magnetic').forEach(el => {
    el.addEventListener('pointermove', e => { const r = el.getBoundingClientRect(); el.style.transform = `translate(${(e.clientX - r.left - r.width / 2) * .18}px, ${(e.clientY - r.top - r.height / 2) * .28}px)`; });
    el.addEventListener('pointerleave', () => el.style.transform = '');
  });
}

/* logo eyes follow the cursor */
if (!reduced) {
  const eyes = $$('.nav .mark .eye, .chat-head .mark .eye');
  addEventListener('pointermove', e => {
    eyes.forEach(c => {
      const svg = c.ownerSVGElement.getBoundingClientRect();
      const dx = e.clientX - (svg.left + svg.width / 2), dy = e.clientY - (svg.top + svg.height / 2), d = Math.hypot(dx, dy) || 1;
      c.style.transform = `translate(${dx / d * 5}px, ${dy / d * 4}px)`;
    });
  }, { passive: true });
}

/* ---------------- hosts: a guest stay with no staff ---------------- */
(() => {
  const root = $('#hosts'); if (!root) return;
  const body = t => $(`.tp[data-t="${t}"] .tp-body`, root);
  const U = id => $('#u-' + id);
  const STEPS = [
    [ // 1 check in
      ['clock', 'Friday 13:58'],
      ['msg', 'guest', 'rudi', 'Hi Amaka, welcome to Apartment 4B. Your door code is <em>7356</em>. It works from 14:00 today until 11:00 Monday.', '09:00'],
      ['msg', 'guest', 'me', 'I’m at the door now.', '14:05'],
      ['clock', 'Friday 14:06'],
      ['sys', 'guest', 'Door opened with Amaka’s code at 14:06'],
      ['unit', { door: ['Opened, locked behind her', 'ok'], lights: ['Living room and entry on', 'on'], ac: ['On, 22°', 'on'], guest: ['Active until Mon 11:00', 'ok'] }, ['in', 'Guest checked in']],
      ['msg', 'guest', 'rudi', 'Welcome in. The living room lights are on and the air conditioning is at 22°. Text me for anything: “make it cooler”, “lights off”, or “how do I check out?”', '14:06'],
      ['msg', 'owner', 'rudi', 'Amaka checked in at 14:06 with her door code. Lights and AC are on for her.', '14:06'],
      ['msg', 'guest', 'me', 'Can you make the bedroom a bit cooler?', '22:14'],
      ['unit', { ac: ['Bedroom 20°, living room 22°', 'on'] }],
      ['msg', 'guest', 'rudi', 'Done. The bedroom is set to 20°.', '22:14'],
    ],
    [ // 2 check out
      ['clock', 'Monday 10:42'],
      ['msg', 'guest', 'me', 'I’m checking out now. Thanks for everything!', '10:42'],
      ['confirm', 'guest', 'Thanks for staying, Amaka. Shall I switch everything off and lock the door behind you?', 'Yes, lock up'],
      ['unit', { lights: ['Off'], ac: ['Off'], door: ['Locked', 'ok'], guest: ['Expired at check-out'] }, ['out', 'Checked out']],
      ['msg', 'guest', 'rudi', 'Done. Everything is off and the door is locked. Safe travels.', '10:43'],
      ['msg', 'cleaner', 'rudi', 'Hi Tobi, Apartment 4B is free. Your access code is <em>4821</em> and works today from 11:00 to 14:00. The next guest arrives at 15:00.', '10:43'],
      ['unit', { clean: ['Code sent, 11:00 to 14:00', 'on'] }],
      ['msg', 'owner', 'rudi', 'Amaka checked out at 10:42. Lights and AC are off, the door is locked and her code has expired. Tobi has been asked to clean by 14:00.', '10:43'],
      ['msg', 'cleaner', 'me', 'On my way, there by 11:20.', '10:51'],
    ],
    [ // 3 cleaning
      ['clock', 'Monday 11:20'],
      ['sys', 'cleaner', 'Door opened with Tobi’s code at 11:20'],
      ['unit', { door: ['Opened for cleaner', 'on'], lights: ['On for cleaning', 'on'], clean: ['Cleaning now', 'on'] }, ['clean', 'Cleaning']],
      ['msg', 'cleaner', 'rudi', 'Hi Tobi, the lights are on for you. Text “done” when you finish, and tell me if anything needs fixing.', '11:20'],
      ['msg', 'owner', 'rudi', 'Tobi arrived at 11:20 and started cleaning.', '11:20'],
      ['msg', 'cleaner', 'me', 'Done. The bathroom bulb by the mirror is out.', '12:33'],
      ['msg', 'cleaner', 'rudi', 'Thanks, Tobi. I’ve told the owner about the bulb. I’ll switch off and lock up when you leave.', '12:33'],
      ['clock', 'Monday 12:35'],
      ['sys', 'cleaner', 'Door locked at 12:35. Tobi’s code has expired.'],
    ],
    [ // 4 ready
      ['unit', { door: ['Locked', 'ok'], lights: ['Off'], clean: ['Done, code expired', 'ok'] }, ['ready', 'Ready for guest']],
      ['msg', 'owner', 'rudi', 'Apartment 4B is clean and ready for Chidi at 15:00. Tobi reported that the bathroom bulb by the mirror is out.', '12:35'],
      ['msg', 'owner', 'me', 'Thanks. Send Chidi his code.', '12:40'],
      ['unit', { guest: ['Chidi’s code sent, starts 15:00', 'on'], next: ['Chidi, Mon to Wed'], ac: ['Cools to 22° at 14:30'] }],
      ['msg', 'owner', 'rudi', 'Sent. Chidi’s code works from 15:00 today until 11:00 Wednesday. I’ll cool the apartment to 22° before he arrives.', '12:40'],
      ['trips'],
    ],
  ];
  const INITIAL = { door: ['Locked', ''], lights: ['Off', ''], ac: ['Off', ''], guest: ['Sent, starts 14:00', ''], clean: ['Not needed yet', ''], next: ['Amaka, Fri to Mon', ''] };

  let done = -1, token = 0, auto = false, dirty = false, started = false;
  const stepBtns = $$('#stay-steps button');
  const tabs = $$('.thread-tabs button', root);
  const narrow = () => matchMedia('(max-width: 860px)').matches;

  function showThread(t) {
    tabs.forEach(b => { const on = b.dataset.t === t; b.setAttribute('aria-selected', on); if (on) b.classList.remove('unread'); });
    $$('.tp', root).forEach(p => p.classList.toggle('active', p.dataset.t === t));
  }
  tabs.forEach(b => b.addEventListener('click', () => showThread(b.dataset.t)));
  function touch(t, animate) {
    if (!narrow()) return;
    if (animate) showThread(t);
    else { const b = tabs.find(x => x.dataset.t === t); if (b && b.getAttribute('aria-selected') !== 'true') b.classList.add('unread'); }
  }

  function setUnit(map, stage, flash) {
    for (const [k, [txt, cls = '']] of Object.entries(map)) {
      const li = U(k); li.querySelector('b').textContent = txt;
      li.classList.remove('on', 'ok'); if (cls) li.classList.add(cls);
      if (flash && !reduced) { li.classList.remove('flash'); void li.offsetWidth; li.classList.add('flash'); }
    }
    if (stage) { const s = U('stage'); s.dataset.s = stage[0]; s.textContent = stage[1]; }
  }
  function addMsg(t, who, html, time) {
    const p = document.createElement('p'); p.className = 'b ' + who;
    p.innerHTML = html + `<span class="meta">${time}${who === 'me' && t !== 'owner' ? ' ✓✓' : ''}</span>`;
    const el = body(t); el.appendChild(p); el.scrollTop = el.scrollHeight; return p;
  }
  function addSys(t, text) { const p = document.createElement('p'); p.className = 'sys'; p.textContent = text; const el = body(t); el.appendChild(p); el.scrollTop = el.scrollHeight; }
  async function typingIn(t, ms, my) {
    const d = document.createElement('p'); d.className = 'b rudi typing'; d.innerHTML = '<i></i><i></i><i></i>';
    const el = body(t); el.appendChild(d); el.scrollTop = el.scrollHeight;
    await wait(ms); d.remove(); return token === my;
  }

  async function run(i, animate) {
    const my = token;
    const pace = animate && !reduced;
    for (const op of STEPS[i]) {
      if (token !== my) return false;
      const [kind] = op;
      if (kind === 'clock') U('clock').textContent = op[1];
      else if (kind === 'unit') { setUnit(op[1], op[2], pace); if (pace) await wait(500); }
      else if (kind === 'sys') { touch(op[1], animate); addSys(op[1], op[2]); if (pace) await wait(700); }
      else if (kind === 'msg') {
        const [, t, who, html, time] = op;
        touch(t, animate);
        if (pace && who === 'rudi') { if (!await typingIn(t, 750, my)) return false; }
        if (token !== my) return false;
        addMsg(t, who, html, time);
        if (pace) await wait(who === 'me' ? 900 : 700);
      } else if (kind === 'confirm') {
        const [, t, prompt, yes] = op;
        touch(t, animate);
        if (pace && !await typingIn(t, 700, my)) return false;
        addMsg(t, 'rudi', prompt, '10:42');
        if (pace || animate) {
          const row = document.createElement('div'); row.className = 'chips';
          row.innerHTML = `<button class="yes" type="button">${yes}</button><button class="no" type="button">Not yet</button>`;
          body(t).appendChild(row); body(t).scrollTop = body(t).scrollHeight;
          const answer = await new Promise(res => {
            row.querySelector('.yes').onclick = () => res('yes');
            row.querySelector('.no').onclick = () => res('no');
            if (auto) setTimeout(() => res('yes'), 1800);
            const iv = setInterval(() => { if (token !== my) { clearInterval(iv); res('cancel'); } }, 200);
          });
          row.querySelectorAll('button').forEach(b => b.disabled = true);
          if (answer === 'cancel') return false;
          if (answer === 'no') {
            addMsg(t, 'me', 'Not yet', '10:42');
            await typingIn(t, 500, my);
            addMsg(t, 'rudi', 'No problem. Text “check out” when you’re ready and I’ll lock up behind you.', '10:42');
            return false;
          }
          addMsg(t, 'me', yes, '10:42'); if (pace) await wait(600);
        } else addMsg(t, 'me', yes, '10:42');
      } else if (kind === 'trips') {
        const tr = U('trips'); if (!reduced) { tr.classList.remove('ping'); tr.animate([{ transform: 'scale(1.25)' }, { transform: 'scale(1)' }], { duration: 600, easing: 'cubic-bezier(.2,.8,.2,1)' }); }
      }
    }
    return true;
  }

  function reset() {
    token++; done = -1; dirty = false;
    $$('.tp-body', root).forEach(b => b.innerHTML = '');
    setUnit(INITIAL, ['idle', 'Waiting for guest']);
    U('clock').textContent = 'Friday 13:58';
    paint(-1);
  }
  function paint(cur) {
    stepBtns.forEach((b, i) => {
      b.classList.toggle('done', i <= done);
      if (i === cur) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current');
    });
    $('#stay-play').textContent = done >= STEPS.length - 1 ? 'Replay the stay' : auto ? 'Playing...' : done < 0 ? 'Play the whole stay' : 'Play the rest of the stay';
  }

  async function goTo(i, { fromAuto = false } = {}) {
    if (dirty || i <= done || i > done + 1) { // jump or interrupted: rebuild instantly up to i-1
      reset();
      for (let k = 0; k < i; k++) { await run(k, false); done = k; }
    }
    token++; const my = token;
    paint(i); dirty = true;
    const ok = await run(i, true);
    if (token !== my) return false;
    dirty = !ok;
    if (ok) { done = i; dirty = false; }
    paint(ok ? -1 : i);
    return ok;
  }
  stepBtns.forEach(b => b.addEventListener('click', () => { started = true; auto = false; goTo(+b.dataset.step); }));
  $('#stay-play').addEventListener('click', async () => {
    started = true;
    if (done >= STEPS.length - 1) reset();
    auto = true; paint(-1);
    for (let i = done + 1; i < STEPS.length; i++) {
      const ok = await goTo(i);
      if (!ok || !auto) break;
      await wait(reduced ? 0 : 900);
    }
    auto = false; paint(-1);
  });

  reset();
  // start the stay the first time the section scrolls into view, unless the visitor already did

  new IntersectionObserver(([en], ob) => {
    if (en.isIntersecting && !started) { started = true; ob.disconnect(); auto = false; goTo(0); }
  }, { threshold: .35 }).observe($('.stay', root));
})();


/* ---------------- breathing cell field ---------------- */
// The home breathes: a slow inhale/exhale rolls outward through the grid. The cursor is a warm
// presence the cells lean toward, and every action Rudi takes sends a deep breath out of the home.
const BREATH_IN = 4.2, BREATH_OUT = 6.3, CYCLE = BREATH_IN + BREATH_OUT;
function breathAt(t) { // 0 = empty lungs, 1 = full; eased like a real breath
  const p = ((t % CYCLE) + CYCLE) % CYCLE;
  return p < BREATH_IN ? .5 - .5 * Math.cos(Math.PI * p / BREATH_IN) : .5 + .5 * Math.cos(Math.PI * (p - BREATH_IN) / BREATH_OUT);
}
const fields = [];
window.rudiBreathe = (clientX, clientY, strength = 1) => fields.forEach(f => f.exhale(clientX, clientY, strength));

function cellField(...args) { try { return cellFieldImpl(...args); } catch (err) { console.error('Background animation unavailable:', err); } }
function cellFieldImpl(host, { size = 44, fade = false, origin = () => [.5, .55] } = {}) {
  if (!host) return;
  const cv = document.createElement('canvas');
  cv.className = 'cells' + (fade ? ' cells-fade' : ''); cv.setAttribute('aria-hidden', 'true');
  host.prepend(cv);
  const ctx = cv.getContext('2d');
  let W = 0, H = 0, cols = 0, rows = 0, ox = 0, cells = [];
  const ptr = { x: -1e4, y: -1e4, tx: -1e4, ty: -1e4, on: 0, ton: 0 };
  const ripples = [];
  let visible = true, raf = 0;

  function resize() {
    const dpr = Math.min(devicePixelRatio || 1, 2);
    W = cv.clientWidth; H = cv.clientHeight;
    cv.width = W * dpr; cv.height = H * dpr; ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    cols = Math.ceil(W / size) + 1; rows = Math.ceil(H / size) + 1; ox = ((W % size) - size) / 2;
    cells = [];
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      // each cell gets a tiny personal lag so the breath feels organic, not mechanical
      cells.push({ x: ox + c * size + size / 2, y: r * size + size / 2, j: (Math.sin(c * 12.9898 + r * 78.233) * 43758.5453 % 1 + 1) % 1 });
    }
    if (reduced) frame(performance.now());
  }

  function frame(now) {
    const t = now / 1000;
    ptr.x += (ptr.tx - ptr.x) * .08; ptr.y += (ptr.ty - ptr.y) * .08; ptr.on += (ptr.ton - ptr.on) * .05;
    const [oxr, oyr] = origin(); const cx = W * oxr, cy = H * oyr;
    const maxD = Math.hypot(W, H);
    ctx.clearRect(0, 0, W, H);
    for (let i = ripples.length - 1; i >= 0; i--) if (t - ripples[i].t0 > 3.2) ripples.splice(i, 1);
    const gap = size * .5;
    for (const c of cells) {
      const d = Math.hypot(c.x - cx, c.y - cy);
      // the breath travels outward from the home: far cells breathe a moment later
      const b = reduced ? .5 : breathAt(t - d / maxD * 2.2 - c.j * .35);
      // presence: cells near the cursor lean in and warm up, and breathe a little deeper
      const pd = Math.hypot(c.x - ptr.x, c.y - ptr.y);
      const near = ptr.on * Math.exp(-(pd * pd) / (2 * 150 * 150));
      // exhale ripples from Rudi actions
      let wave = 0;
      for (const rp of ripples) {
        const age = t - rp.t0, rr = age * 520, dd = Math.hypot(c.x - rp.x, c.y - rp.y);
        wave += rp.s * Math.exp(-((dd - rr) ** 2) / (2 * 70 * 70)) * Math.max(0, 1 - age / 3.2);
      }
      const lift = Math.min(1, b * .55 + near * (.6 + b * .4) + wave);
      const inset = gap * .5 * (1 - lift) + 3;
      const s = size - inset * 2;
      if (s <= 1) continue;
      const a = .018 + b * .03 + near * .10 + wave * .16;
      const warm = Math.min(1, near * 1.3 + wave * .8);
      // cool cloud at rest, warm home glow when someone is near, lime at the crest of a breath out
      const r = 245 + (255 - 245) * warm, g = 247 + (184 - 247) * warm, bl = 242 + (107 - 242) * warm;
      ctx.fillStyle = wave > .45 ? `rgba(185,255,69,${Math.min(.32, a)})` : `rgba(${r | 0},${g | 0},${bl | 0},${a})`;
      const rad = Math.min(10, s * .28);
      ctx.beginPath();
      ctx.roundRect ? ctx.roundRect(c.x - s / 2, c.y - s / 2, s, s, rad) : ctx.rect(c.x - s / 2, c.y - s / 2, s, s);
      ctx.fill();
    }
  }
  function loop(now) { frame(now); if (visible && !reduced) raf = requestAnimationFrame(loop); }

  new ResizeObserver(resize).observe(cv); resize();
  if (reduced) return;
  new IntersectionObserver(([en]) => { visible = en.isIntersecting; cancelAnimationFrame(raf); if (visible) raf = requestAnimationFrame(loop); }).observe(cv);
  addEventListener('pointermove', e => {
    const rect = cv.getBoundingClientRect(), x = e.clientX - rect.left, y = e.clientY - rect.top;
    const inside = x >= 0 && y >= 0 && x <= rect.width && y <= rect.height;
    if (inside) { if (ptr.on < .02) { ptr.x = x; ptr.y = y; } ptr.tx = x; ptr.ty = y; }
    ptr.ton = inside && e.pointerType !== 'touch' ? 1 : 0;
  }, { passive: true });
  document.addEventListener('pointerleave', () => { ptr.ton = 0; });
  const api = {
    exhale(clientX, clientY, s) {
      const rect = cv.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > innerHeight) return;
      ripples.push({ x: clientX - rect.left, y: clientY - rect.top, t0: performance.now() / 1000, s });
    },
  };
  fields.push(api);
  host.addEventListener('pointerdown', e => {
    if (e.target.closest('button, a, input, canvas:not(.cells), .chat, .plan-wrap')) return;
    api.exhale(e.clientX, e.clientY, .9);
  });
}
// breath rises from the 3D home in the hero, from the centre of the footer
cellField($('.hero'), { fade: true, origin: () => {
  const h = $('.hero').getBoundingClientRect(), p = $('#scene3d').getBoundingClientRect(), cvw = innerWidth;
  return [(p.left + p.width / 2) / cvw, (p.top - h.top + p.height / 2) / h.height];
} });
cellField($('.foot'), { size: 40, origin: () => [.5, .45] });


})();
