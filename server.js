'use strict';
// লড়াই — দুই ফোনের অনলাইন ফাইটিং গেম সার্ভার
// কোনো বাইরের প্যাকেজ লাগে না। শুধু Node.js (১৮ বা তার ওপরে) থাকলেই চলবে।

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const PORT = process.env.PORT || 3000;
const ROUND_TIME = Number(process.env.ROUND_TIME) || 60; // সেকেন্ড
const GRACE_WAIT = 5 * 60000; // অপেক্ষার ঘর কতক্ষণ থাকবে
const GRACE_PLAY = 30000;     // খেলার মাঝে সংযোগ কাটলে ফেরার সময়
const WINS_NEEDED = 2; // ৩ রাউন্ডের মধ্যে ২ জিতলেই ম্যাচ শেষ

/* ---------- HTTP: শুধু index.html পরিবেশন ---------- */
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/' || url === '/index.html') {
    fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
      if (err) { res.writeHead(500); res.end('index.html পাওয়া যায়নি'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(data);
    });
  } else if (url === '/health') {
    res.writeHead(200); res.end('ok');
  } else {
    res.writeHead(404); res.end('404');
  }
});

/* ---------- নিজের হাতে বানানো ছোট WebSocket ---------- */
function frame(op, data) {
  const len = data.length;
  let head;
  if (len < 126) head = Buffer.from([0x80 | op, len]);
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([head, data]);
}
function wsSend(c, obj) {
  if (!c || c.sock.destroyed || !c.sock.writable) return;
  c.sock.write(frame(0x1, Buffer.from(JSON.stringify(obj))));
}
function parseFrames(c) {
  for (;;) {
    const b = c.buf;
    if (b.length < 2) return;
    const op = b[0] & 0x0f;
    const masked = !!(b[1] & 0x80);
    let len = b[1] & 0x7f;
    let off = 2;
    if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
    if (len > 65536) { c.sock.destroy(); return; }
    const total = off + (masked ? 4 : 0) + len;
    if (b.length < total) return;
    let payload = b.slice(off + (masked ? 4 : 0), total);
    if (masked) {
      const mask = b.slice(off, off + 4);
      payload = Buffer.from(payload);
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    }
    c.buf = b.slice(total);
    if (op === 0x8) { c.sock.end(frame(0x8, Buffer.alloc(0))); return; }
    if (op === 0x9) { c.sock.write(frame(0xA, payload)); continue; }
    if (op === 0x1) { try { onMessage(c, JSON.parse(payload.toString('utf8'))); } catch (e) { /* খারাপ বার্তা এড়িয়ে যাও */ } }
  }
}
server.on('upgrade', (req, sock) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) { sock.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  sock.setNoDelay(true);
  const c = { sock, room: null, idx: -1, buf: Buffer.alloc(0) };
  sock.on('data', d => { c.buf = Buffer.concat([c.buf, d]); parseFrames(c); });
  sock.on('close', () => dropPlayer(c));
  sock.on('error', () => {});
});

/* ---------- গেমের নিয়ম ---------- */
const W = 1000;          // মাঠের চওড়া
const SPEED = 280;       // চলার গতি (পিক্সেল/সেকেন্ড)
const JUMP = 760;        // লাফের জোর
const GRAV = 2000;
const ATK = {
  punch: { tot: 0.30, a0: 0.08, a1: 0.18, rng: 85,  dmg: 7,  stun: 0.30, kb: 50 },
  kick:  { tot: 0.50, a0: 0.18, a1: 0.32, rng: 115, dmg: 13, stun: 0.42, kb: 110 },
};
const clampX = x => Math.max(45, Math.min(W - 45, x));

function newFighter(i) {
  return { x: i === 0 ? 300 : 700, y: 0, vy: 0, hp: 100, face: i === 0 ? 1 : -1,
           mx: 0, jump: false, block: false, blk: false,
           act: null, actT: 0, hit: false, stun: 0, inv: 0 };
}
const rooms = new Map();
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function makeCode() {
  for (;;) {
    let s = '';
    for (let i = 0; i < 4; i++) s += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    if (!rooms.has(s)) return s;
  }
}
function newRoom(code) {
  return { code, pl: [null, null], keys: [null, null], timer: [null, null], ph: 'wait', t: 0, tm: ROUND_TIME, rd: 1, w: [0, 0],
           f: [newFighter(0), newFighter(1)], rw: -1, why: '', mw: -1, rm: [false, false], ev: [] };
}
function startRound(r) {
  r.f = [newFighter(0), newFighter(1)];
  r.ph = 'count'; r.t = 3; r.tm = ROUND_TIME; r.rw = -1; r.why = ''; r.ev = [];
}

function onMessage(c, m) {
  switch (m.t) {
    case 'create': {
      leaveRoom(c, true);
      const r = newRoom(makeCode());
      rooms.set(r.code, r);
      r.pl[0] = c; c.room = r; c.idx = 0;
      r.keys[0] = crypto.randomBytes(8).toString('hex');
      wsSend(c, { t: 'room', code: r.code, you: 0, key: r.keys[0] });
      break;
    }
    case 'join': {
      leaveRoom(c, true);
      const r = rooms.get(String(m.code || '').toUpperCase().trim());
      if (!r) { wsSend(c, { t: 'err', m: 'এই কোডের কোনো ঘর পাওয়া যায়নি' }); break; }
      if (r.keys[1]) { wsSend(c, { t: 'err', m: 'ঘরটা ভর্তি হয়ে গেছে' }); break; }
      r.pl[1] = c; c.room = r; c.idx = 1;
      r.keys[1] = crypto.randomBytes(8).toString('hex');
      wsSend(c, { t: 'room', code: r.code, you: 1, key: r.keys[1] });
      startRound(r);
      break;
    }
    case 'resume': {
      const r = rooms.get(String(m.code || ''));
      const i = r && m.key ? r.keys.indexOf(m.key) : -1;
      if (i < 0) { wsSend(c, { t: 'left' }); break; }
      const old = r.pl[i];
      if (old && old !== c) { old.room = null; old.sock.destroy(); }
      clearTimeout(r.timer[i]);
      r.pl[i] = c; c.room = r; c.idx = i;
      wsSend(c, { t: 'room', code: r.code, you: i, key: r.keys[i] });
      break;
    }
    case 'in': {
      const r = c.room; if (!r) break;
      const f = r.f[c.idx];
      f.mx = Math.max(-1, Math.min(1, Math.round(Number(m.mx) || 0)));
      f.jump = !!m.jump; f.block = !!m.block;
      break;
    }
    case 'rtc': { // কথা বলার সংযোগের খবর সঙ্গীর কাছে পৌঁছে দাও
      const r = c.room;
      if (r) wsSend(r.pl[1 - c.idx], { t: 'rtc', d: m.d });
      break;
    }
    case 'atk': {
      const r = c.room; if (!r || r.ph !== 'fight') break;
      const f = r.f[c.idx];
      if (!ATK[m.k] || f.act || f.stun > 0 || f.block) break;
      f.act = m.k; f.actT = 0; f.hit = false;
      break;
    }
    case 'rematch': {
      const r = c.room; if (!r || r.ph !== 'match') break;
      r.rm[c.idx] = true;
      if (r.rm[0] && r.rm[1]) { r.w = [0, 0]; r.rd = 1; r.rm = [false, false]; r.mw = -1; startRound(r); }
      break;
    }
    case 'leave': leaveRoom(c, true); break;
    default: break; // ping ইত্যাদি
  }
}
function leaveRoom(c, silent) {
  const r = c.room;
  if (!r) return;
  c.room = null; c.idx = -1;
  rooms.delete(r.code);
  r.timer.forEach(clearTimeout);
  for (const p of r.pl) {
    if (p && p !== c) { p.room = null; p.idx = -1; if (!silent || true) wsSend(p, { t: 'left' }); }
  }
}

// সংযোগ কাটলে সঙ্গে সঙ্গে ঘর মোছা হয় না, ফেরার সময় দেওয়া হয় (খেলা থেমে থাকে)
function dropPlayer(c) {
  const r = c.room;
  if (!r) return;
  const i = c.idx;
  r.pl[i] = null;
  const f = r.f[i];
  f.mx = 0; f.jump = false; f.block = false;
  wsSend(r.pl[1 - i], { t: 'hold' });
  r.timer[i] = setTimeout(() => { c.room = r; leaveRoom(c, false); }, r.ph === 'wait' ? GRACE_WAIT : GRACE_PLAY);
}

function sim(r, dt, live) {
  const [a, b] = r.f;
  for (let i = 0; i < 2; i++) {
    const f = r.f[i], o = r.f[1 - i];
    f.inv = Math.max(0, f.inv - dt);
    if (f.stun > 0) f.stun -= dt;
    else if (f.act) {
      f.actT += dt;
      if (f.actT >= ATK[f.act].tot) { f.act = null; f.actT = 0; }
    }
    f.blk = live && f.block && f.y === 0 && !f.act && f.stun <= 0;
    if (!f.act && f.stun <= 0) f.face = o.x >= f.x ? 1 : -1;
    if (live && f.stun <= 0 && !f.act && !f.blk) {
      f.x += f.mx * SPEED * dt;
      if (f.jump && f.y === 0) f.vy = JUMP;
    }
    if (f.y > 0 || f.vy > 0) {
      f.vy -= GRAV * dt; f.y += f.vy * dt;
      if (f.y <= 0) { f.y = 0; f.vy = 0; }
    }
  }
  // দুজন একই জায়গায় ঢুকে যেতে পারবে না
  const dx = b.x - a.x, minGap = 48;
  if (Math.abs(dx) < minGap && Math.abs(a.y - b.y) < 70) {
    const s = dx >= 0 ? 1 : -1, push = (minGap - Math.abs(dx)) / 2;
    a.x -= s * push; b.x += s * push;
  }
  a.x = clampX(a.x); b.x = clampX(b.x);
  if (!live) return;
  // আঘাত
  for (let i = 0; i < 2; i++) {
    const f = r.f[i], o = r.f[1 - i];
    if (!f.act || f.hit) continue;
    const A = ATK[f.act];
    if (f.actT < A.a0 || f.actT > A.a1) continue;
    const front = (o.x - f.x) * f.face > 0;
    if (front && Math.abs(o.x - f.x) <= A.rng && Math.abs(o.y - f.y) < 90) {
      f.hit = true;
      if (o.inv > 0) continue;
      const blocked = o.blk;
      if (blocked) {
        o.hp -= A.dmg * 0.15;
        o.x = clampX(o.x + f.face * A.kb * 0.25);
      } else {
        o.hp -= A.dmg;
        o.stun = A.stun; o.inv = A.stun + 0.25; o.act = null; o.actT = 0;
        o.x = clampX(o.x + f.face * A.kb);
      }
      r.ev.push({ i: 1 - i, x: Math.round(o.x), y: Math.round(o.y), b: blocked ? 1 : 0, k: f.act });
    }
  }
}

function step(r, dt) {
  if (r.ph === 'count') {
    sim(r, dt, false);
    r.t -= dt;
    if (r.t <= 0) { r.ph = 'fight'; r.t = 0; }
  } else if (r.ph === 'fight') {
    r.tm -= dt;
    sim(r, dt, true);
    const [a, b] = r.f;
    if (a.hp <= 0 || b.hp <= 0 || r.tm <= 0) {
      let w = -1, why = 'ko';
      if (a.hp <= 0 || b.hp <= 0) {
        if (a.hp <= 0 && b.hp > 0) w = 1;
        else if (b.hp <= 0 && a.hp > 0) w = 0;
      } else {
        why = 'time';
        if (a.hp > b.hp) w = 0; else if (b.hp > a.hp) w = 1;
      }
      r.ph = 'end'; r.t = 2.8; r.rw = w; r.why = why;
      if (w >= 0) r.w[w]++;
      r.f[0].mx = r.f[1].mx = 0;
    }
  } else if (r.ph === 'end') {
    sim(r, dt, false);
    r.t -= dt;
    if (r.t <= 0) {
      if (r.w[0] >= WINS_NEEDED || r.w[1] >= WINS_NEEDED) {
        r.ph = 'match'; r.mw = r.w[0] >= WINS_NEEDED ? 0 : 1; r.rm = [false, false];
      } else { r.rd++; startRound(r); }
    }
  }
}
function snapshot(r) {
  return {
    t: 's', ph: r.ph, cd: Math.ceil(Math.max(0, r.t)), tm: Math.ceil(Math.max(0, r.tm)),
    rd: r.rd, w: r.w, rw: r.rw, why: r.why, mw: r.mw, rm: r.rm, ev: r.ev,
    f: r.f.map(f => ({
      x: Math.round(f.x), y: Math.round(f.y), hp: Math.max(0, Math.round(f.hp)),
      a: f.act, p: f.act ? +(f.actT / ATK[f.act].tot).toFixed(2) : 0,
      s: f.stun > 0 ? 1 : 0, b: f.blk ? 1 : 0, d: f.face,
    })),
  };
}

let lastTick = Date.now();
setInterval(() => {
  const now = Date.now();
  const dt = Math.min(0.1, (now - lastTick) / 1000);
  lastTick = now;
  for (const r of rooms.values()) {
    if (!r.pl[0] || !r.pl[1]) continue;
    step(r, dt);
    const msg = snapshot(r);
    r.ev = [];
    wsSend(r.pl[0], msg); wsSend(r.pl[1], msg);
  }
}, 33);

server.listen(PORT, '0.0.0.0', () => {
  console.log('\n  লড়াই সার্ভার চালু হয়েছে (পোর্ট ' + PORT + ')\n');
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const n of nets[name]) {
      if (n.family === 'IPv4' && !n.internal) console.log('  একই ওয়াইফাইয়ের ফোন থেকে খোলো:  http://' + n.address + ':' + PORT);
    }
  }
  console.log('  এই কম্পিউটার থেকে:                http://localhost:' + PORT + '\n');
});
