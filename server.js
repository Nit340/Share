/**
 * InnoShare — LAN Collaboration & Media Controller
 * Zero dependencies — pure Node.js built-ins only.
 * Requires: Node.js 16+
 */

const http   = require('http');
const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const os     = require('os');

// ── Config ────────────────────────────────────────────────────────
const PORT        = process.env.PORT || 3000;
const UPLOAD_DIR  = path.join(__dirname, 'uploads');
const DATA_DIR    = path.join(__dirname, 'data');
const FILE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_FILE_B  = 20 * 1024 * 1024 * 1024; // 20 GB

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR,   { recursive: true });

// ── JSON file DB ──────────────────────────────────────────────────
function dbPath(n) { return path.join(DATA_DIR, n + '.json'); }
function dbRead(n, d = []) {
  try { return JSON.parse(fs.readFileSync(dbPath(n), 'utf8')); } catch { return d; }
}
function dbWrite(n, v) { fs.writeFileSync(dbPath(n), JSON.stringify(v, null, 2)); }
['users','messages','files'].forEach(n => { if (!fs.existsSync(dbPath(n))) dbWrite(n, []); });

// ── Helpers ───────────────────────────────────────────────────────
const COLORS = ['#f48c25','#4ECDC4','#45B7D1','#96CEB4','#DDA0DD','#85C1E9','#F7DC6F','#BB8FCE','#FF6B6B','#98D8C8'];
function colorFor(s) { let h=0; for(const c of s) h=(h*31+c.charCodeAt(0))>>>0; return COLORS[h%COLORS.length]; }
function fmtSize(b) {
  if(b<1024)return b+' B'; if(b<1048576)return(b/1024).toFixed(1)+' KB';
  if(b<1073741824)return(b/1048576).toFixed(1)+' MB'; return(b/1073741824).toFixed(2)+' GB';
}
function uid() { return crypto.randomBytes(16).toString('hex'); }
function now()  { return new Date().toLocaleTimeString(); }
function hashPw(pw) { return crypto.createHash('sha256').update(pw + 'innoshare-salt-2024').digest('hex'); }
function ext(filename) { return path.extname(filename).toLowerCase(); }
function mime(filename) {
  const m = { '.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.gif':'image/gif',
    '.webp':'image/webp','.svg':'image/svg+xml','.mp4':'video/mp4','.webm':'video/webm',
    '.mov':'video/quicktime','.avi':'video/x-msvideo','.mp3':'audio/mpeg','.wav':'audio/wav',
    '.ogg':'audio/ogg','.flac':'audio/flac','.aac':'audio/aac','.pdf':'application/pdf',
    '.zip':'application/zip','.html':'text/html','.css':'text/css','.js':'text/javascript',
    '.json':'application/json','.txt':'text/plain' };
  return m[ext(filename)] || 'application/octet-stream';
}

// ── In-memory state ───────────────────────────────────────────────
const sessions    = new Map(); // sessionId → { userId, username, color }
const wsClients   = new Map(); // ws → { username, color, joinedAt }
let   activeMedia = null;

// ── Session helpers ───────────────────────────────────────────────
function getSession(req) {
  const cookie = req.headers.cookie || '';
  const m = cookie.match(/sid=([a-f0-9]+)/);
  return m ? sessions.get(m[1]) : null;
}
function setSession(res, data) {
  const sid = uid();
  sessions.set(sid, data);
  res.setHeader('Set-Cookie', `sid=${sid}; Path=/; HttpOnly; Max-Age=604800`);
  return sid;
}

// ── Multipart parser ──────────────────────────────────────────────
function parseMultipart(body, boundary) {
  const parts = {};
  const bound = Buffer.from('--' + boundary);
  const crlf  = Buffer.from('\r\n');
  const crlfx2 = Buffer.from('\r\n\r\n');

  let pos = 0;
  while (pos < body.length) {
    const bStart = indexOfBuf(body, bound, pos);
    if (bStart === -1) break;
    pos = bStart + bound.length;
    if (body[pos] === 0x2D && body[pos+1] === 0x2D) break; // --boundary--
    pos += 2; // skip \r\n after boundary

    const headerEnd = indexOfBuf(body, crlfx2, pos);
    if (headerEnd === -1) break;
    const headerStr = body.slice(pos, headerEnd).toString();
    pos = headerEnd + 4;

    const nextBound = indexOfBuf(body, Buffer.from('\r\n' + '--' + boundary), pos);
    const dataEnd   = nextBound === -1 ? body.length : nextBound;
    const data      = body.slice(pos, dataEnd);
    pos = dataEnd;

    const nameMatch     = headerStr.match(/name="([^"]+)"/);
    const filenameMatch = headerStr.match(/filename="([^"]+)"/);
    if (!nameMatch) continue;
    const fieldName = nameMatch[1];
    if (filenameMatch) {
      parts[fieldName] = { filename: filenameMatch[1], data, isFile: true };
    } else {
      parts[fieldName] = { value: data.toString(), isFile: false };
    }
  }
  return parts;
}
function indexOfBuf(buf, search, start=0) {
  for (let i = start; i <= buf.length - search.length; i++) {
    let found = true;
    for (let j = 0; j < search.length; j++) {
      if (buf[i+j] !== search[j]) { found = false; break; }
    }
    if (found) return i;
  }
  return -1;
}

// ── Read full body ─────────────────────────────────────────────────
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => { size += c.length; if(size > MAX_FILE_B + 1024*1024) reject(new Error('Too large')); else chunks.push(c); });
    req.on('end',  () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// ── File expiry ───────────────────────────────────────────────────
function runCleanup() {
  const n = Date.now(); let files = dbRead('files'); const alive = [];
  for (const f of files) {
    if (f.expiryTime <= n) {
      try { fs.unlinkSync(path.join(UPLOAD_DIR, f.savedName)); } catch {}
      broadcast({ type: 'file_expired', id: f.id });
    } else alive.push(f);
  }
  if (alive.length !== files.length) dbWrite('files', alive);
}
setInterval(runCleanup, 60_000);
runCleanup();

// ── HTTP server ───────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];

  // ── Serve index.html ──
  if (url === '/' || url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(path.join(__dirname, 'public', 'index.html')));
    return;
  }

  // ── Auth ──
  if (url === '/api/auth/login' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const { username, password } = JSON.parse(body.toString());
      if (!username?.trim() || !password) return json(res, 400, { ok: false, error: 'Username and password required' });
      const name  = username.trim().slice(0, 30);
      const users = dbRead('users');
      let user    = users.find(u => u.username === name);
      const hash  = hashPw(password);
      if (!user) {
        user = { id: uid(), username: name, passwordHash: hash, color: colorFor(name), createdAt: new Date().toISOString() };
        users.push(user); dbWrite('users', users);
      } else {
        if (user.passwordHash !== hash) return json(res, 401, { ok: false, error: 'Wrong password' });
      }
      setSession(res, { userId: user.id, username: user.username, color: user.color });
      return json(res, 200, { ok: true, username: user.username, color: user.color });
    } catch(e) { return json(res, 500, { ok: false, error: 'Server error' }); }
  }

  if (url === '/api/auth/logout' && req.method === 'POST') {
    const cookie = req.headers.cookie || '';
    const m = cookie.match(/sid=([a-f0-9]+)/);
    if (m) sessions.delete(m[1]);
    res.setHeader('Set-Cookie', 'sid=; Path=/; Max-Age=0');
    return json(res, 200, { ok: true });
  }

  // ── File upload ──
  if (url === '/api/upload' && req.method === 'POST') {
    const sess = getSession(req);
    if (!sess) return json(res, 401, { error: 'Not logged in' });
    const ct   = req.headers['content-type'] || '';
    const bm   = ct.match(/boundary=(.+)/);
    if (!bm) return json(res, 400, { error: 'No boundary' });
    try {
      const body  = await readBody(req);
      const parts = parseMultipart(body, bm[1].trim());
      const file  = parts['file'];
      if (!file?.isFile) return json(res, 400, { error: 'No file' });
      const savedName = uid() + ext(file.filename);
      fs.writeFileSync(path.join(UPLOAD_DIR, savedName), file.data);
      const record = {
        id: uid(), filename: file.filename, savedName,
        uploadedBy: sess.username, size: file.data.length,
        sizeStr: fmtSize(file.data.length),
        uploadTime: now(), expiryTime: Date.now() + FILE_TTL_MS
      };
      const files = dbRead('files'); files.push(record); dbWrite('files', files);
      const pub = pubFile(record);
      broadcast({ type: 'new_file', file: pub });
      return json(res, 200, { ok: true, file: pub });
    } catch(e) { return json(res, 500, { error: e.message }); }
  }

  // ── File download ──
  if (url.startsWith('/api/download/') && req.method === 'GET') {
    const savedName = url.slice('/api/download/'.length);
    const files = dbRead('files');
    const f = files.find(x => x.savedName === savedName);
    if (!f) return json(res, 404, { error: 'Not found or expired' });
    const fp = path.join(UPLOAD_DIR, f.savedName);
    if (!fs.existsSync(fp)) return json(res, 404, { error: 'File gone' });
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${encodeURIComponent(f.filename)}"`,
      'Content-Length': fs.statSync(fp).size
    });
    fs.createReadStream(fp).pipe(res);
    return;
  }

  // ── Media upload ──
  if (url === '/api/media/upload' && req.method === 'POST') {
    const sess = getSession(req);
    if (!sess) return json(res, 401, { error: 'Not logged in' });
    const ct = req.headers['content-type'] || '';
    const bm = ct.match(/boundary=(.+)/);
    if (!bm) return json(res, 400, { error: 'No boundary' });
    try {
      const body  = await readBody(req);
      const parts = parseMultipart(body, bm[1].trim());
      const file  = parts['media'];
      if (!file?.isFile) return json(res, 400, { error: 'No file' });
      const savedName = uid() + ext(file.filename);
      fs.writeFileSync(path.join(UPLOAD_DIR, savedName), file.data);
      const mimeType = mime(file.filename);
      const type = mimeType.startsWith('image/') ? 'image'
                 : mimeType.startsWith('video/') ? 'video'
                 : mimeType.startsWith('audio/') ? 'audio' : 'unknown';
      activeMedia = { type, url: `/api/media/stream/${savedName}`, name: file.filename, broadcaster: sess.username };
      broadcast({ type: 'media_broadcast', media: activeMedia });
      return json(res, 200, { ok: true, media: activeMedia });
    } catch(e) { return json(res, 500, { error: e.message }); }
  }

  // ── Media stream ──
  if (url.startsWith('/api/media/stream/') && req.method === 'GET') {
    const fname = url.slice('/api/media/stream/'.length);
    const fp    = path.join(UPLOAD_DIR, fname);
    if (!fs.existsSync(fp)) return json(res, 404, { error: 'Not found' });
    const stat  = fs.statSync(fp);
    const range = req.headers.range;
    const mtype = mime(fname);
    if (range) {
      const [, s, e] = range.match(/bytes=(\d+)-(\d*)/) || [];
      const start = parseInt(s); const end = e ? parseInt(e) : stat.size - 1;
      res.writeHead(206, { 'Content-Range':`bytes ${start}-${end}/${stat.size}`, 'Accept-Ranges':'bytes',
        'Content-Length': end-start+1, 'Content-Type': mtype });
      fs.createReadStream(fp, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { 'Content-Type': mtype, 'Content-Length': stat.size, 'Accept-Ranges':'bytes' });
      fs.createReadStream(fp).pipe(res);
    }
    return;
  }

  // ── Media stop ──
  if (url === '/api/media/stop' && req.method === 'DELETE') {
    activeMedia = null; broadcast({ type: 'media_stop' });
    return json(res, 200, { ok: true });
  }

  res.writeHead(404); res.end('Not found');
});

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}
function pubFile(f) {
  return { id: f.id, filename: f.filename, saved_name: f.savedName,
    uploaded_by: f.uploadedBy, size_str: f.sizeStr, upload_time: f.uploadTime, expires_str: '24h' };
}

// ── WebSocket server (hand-rolled, no deps) ───────────────────────
server.on('upgrade', (req, socket, head) => {
  const key    = req.headers['sec-websocket-key'];
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');

  const ws = { socket, send: (data) => wsSend(socket, data), alive: true };
  wsClients.set(ws, null); // user info set on 'join'

  // Send initial state
  const files = dbRead('files').filter(f => f.expiryTime > Date.now()).map(pubFile);
  wsSend(socket, JSON.stringify({ type: 'user_list',    users:    getUserList() }));
  wsSend(socket, JSON.stringify({ type: 'file_list',    files }));
  wsSend(socket, JSON.stringify({ type: 'chat_history', messages: dbRead('messages').slice(-100) }));
  if (activeMedia) wsSend(socket, JSON.stringify({ type: 'media_broadcast', media: activeMedia }));

  let buf = Buffer.alloc(0);
  socket.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (true) {
      const frame = wsParseFrame(buf);
      if (!frame) break;
      buf = buf.slice(frame.consumed);
      if (frame.opcode === 8) { socket.destroy(); return; } // close
      if (frame.opcode === 9) { wsSend(socket, '', 10); continue; } // ping → pong
      if (frame.opcode === 1 || frame.opcode === 2) { // text or binary
        try { handleWsMessage(ws, JSON.parse(frame.payload.toString())); } catch {}
      }
    }
  });

  socket.on('close', () => handleLeave(ws));
  socket.on('error', () => handleLeave(ws));
});

function handleWsMessage(ws, msg) {
  if (msg.type === 'join') {
    wsClients.set(ws, { username: msg.username, color: msg.color, joinedAt: now() });
    broadcastUserList();
    broadcast({ type: 'chat_message', system: true, message: `${msg.username} joined the network`, timestamp: now() });
  } else if (msg.type === 'chat_message') {
    const user = wsClients.get(ws);
    if (!user) return;
    const m = { system: false, username: user.username, color: user.color,
      message: (msg.message||'').trim().slice(0,500), timestamp: now() };
    const msgs = dbRead('messages'); msgs.push(m);
    if (msgs.length > 500) msgs.splice(0, msgs.length-500);
    dbWrite('messages', msgs);
    broadcast({ type: 'chat_message', ...m });
  } else if (msg.type === 'media_stop') {
    activeMedia = null; broadcast({ type: 'media_stop' });
  } else if (msg.type === 'logout') {
    handleLeave(ws);
  }
}

function handleLeave(ws) {
  const user = wsClients.get(ws);
  wsClients.delete(ws);
  if (user) {
    broadcastUserList();
    broadcast({ type: 'chat_message', system: true, message: `${user.username} left the network`, timestamp: now() });
  }
  try { ws.socket.destroy(); } catch {}
}

function getUserList() {
  return [...wsClients.values()].filter(Boolean);
}
function broadcastUserList() {
  broadcast({ type: 'user_list', users: getUserList() });
}
function broadcast(data) {
  const msg = JSON.stringify(data);
  for (const ws of wsClients.keys()) {
    try { wsSend(ws.socket, msg); } catch {}
  }
}

// ── WebSocket frame parser ────────────────────────────────────────
function wsParseFrame(buf) {
  if (buf.length < 2) return null;
  const fin    = (buf[0] & 0x80) !== 0;
  const opcode = buf[0] & 0x0F;
  const masked = (buf[1] & 0x80) !== 0;
  let   payLen = buf[1] & 0x7F;
  let   offset = 2;
  if (payLen === 126) { if (buf.length < 4) return null; payLen = buf.readUInt16BE(2); offset = 4; }
  else if (payLen === 127) { if (buf.length < 10) return null; payLen = Number(buf.readBigUInt64BE(2)); offset = 10; }
  const maskLen = masked ? 4 : 0;
  if (buf.length < offset + maskLen + payLen) return null;
  let payload = buf.slice(offset + maskLen, offset + maskLen + payLen);
  if (masked) {
    const mask = buf.slice(offset, offset + 4);
    payload = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]));
  }
  return { opcode, payload, consumed: offset + maskLen + payLen };
}

// ── WebSocket frame writer ────────────────────────────────────────
function wsSend(socket, data, opcode = 1) {
  const payload = typeof data === 'string' ? Buffer.from(data) : data;
  const len     = payload.length;
  let   header;
  if (len < 126)       { header = Buffer.alloc(2);  header[0]=0x80|opcode; header[1]=len; }
  else if (len < 65536){ header = Buffer.alloc(4);  header[0]=0x80|opcode; header[1]=126; header.writeUInt16BE(len,2); }
  else                 { header = Buffer.alloc(10); header[0]=0x80|opcode; header[1]=127; header.writeBigUInt64BE(BigInt(len),2); }
  try { socket.write(Buffer.concat([header, payload])); } catch {}
}

// ── Start ─────────────────────────────────────────────────────────
server.listen(PORT, '0.0.0.0', () => {
  const ips = Object.values(os.networkInterfaces()).flat().filter(i => i.family==='IPv4'&&!i.internal).map(i=>i.address);
  console.log('\n  ██████╗ InnoShare');
  console.log('  Ready on:');
  console.log(`    → http://localhost:${PORT}`);
  ips.forEach(ip => console.log(`    → http://${ip}:${PORT}  ← share this with other devices`));
  console.log('');
});
