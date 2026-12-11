#!/usr/bin/env node
// flow-mcp — exposes Google Flow (flow.google.com) to AI agents over MCP.
//
// Direct-service architecture (0.4+):
// The "Flow MCP Bridge" Chrome extension hooks Flow's Angular root injector on
// https://flow.google.com/, loads Flow's lazy route modules in-memory, and calls
// Flow's own services directly (passing projectId per request). No /tool/ applet
// tab is ever opened, no DOM is touched, and concurrent calls across multiple
// projects run on a single quiet Flow tab.
//
// This process is the MCP server (stdio) and a local WebSocket hub on
// 127.0.0.1:17345 that the extension connects to. If another flow-mcp instance
// already owns the hub, this one joins it as a peer so several agents share one
// browser.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { WebSocketServer, WebSocket } from 'ws';
import { z } from 'zod';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';

const PORT = Number(process.env.FLOW_MCP_PORT || 17345);
const HOME_DIR = path.join(os.homedir(), '.flow-mcp');
const REPO_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const PKG = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8'));
const VERSION = PKG.version;
const UPSTREAM = 'qDeizer/flow-mcp';
const OUT_DIR = process.env.FLOW_MCP_OUT_DIR || path.join(os.homedir(), 'Pictures', 'flow-mcp');
const DEFAULT_IMAGE_MODEL = process.env.FLOW_MCP_IMAGE_MODEL || '🍌 Nano Banana 3';
// Model display names as Flow shows them (11 Dec 2026). An unknown image model name is
// not rejected up front: the generation fails later, so stick to these.
const IMAGE_MODELS = ['🍌 Nano Banana 3', '🍌 Nano Banana 2.1', '🍌 Nano Banana 2 Lite'];
const VIDEO_MODELS = ['Omni 1.2 Flash', 'Veo 3.1 - Lite'];
const log = (...a) => process.stderr.write(`[flow-mcp] ${a.join(' ')}\n`);

// ---------------------------------------------------------------- hub / peer

function token() {
  fs.mkdirSync(HOME_DIR, { recursive: true, mode: 0o700 });
  const f = path.join(HOME_DIR, 'token');
  if (!fs.existsSync(f)) fs.writeFileSync(f, crypto.randomBytes(24).toString('hex'), { mode: 0o600 });
  return fs.readFileSync(f, 'utf8').trim();
}
const TOKEN = token();

let mode = 'starting'; // 'hub' | 'peer'
let extSocket = null; // hub: the extension's newest socket
const extSockets = new Set();
let extVersion = null;
let peerSocket = null; // peer: socket to the hub
const waiting = new Map(); // our request id -> {resolve, reject, timer}
let seq = 0;

function settle(msg) {
  const w = waiting.get(msg.id);
  if (!w) return false;
  waiting.delete(msg.id);
  clearTimeout(w.timer);
  if (msg.ok) w.resolve(msg.result);
  else w.reject(new Error(msg.error || 'unknown error'));
  return true;
}

function startHub() {
  return new Promise((resolve, reject) => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: PORT });
    const relayed = new Map(); // forwarded id -> {sock, origId}
    wss.once('listening', () => {
      mode = 'hub';
      log(`hub listening on 127.0.0.1:${PORT}`);
      resolve();
    });
    wss.once('error', reject);
    wss.on('connection', (sock, req) => {
      const origin = req.headers.origin || '';
      const isExt = req.url === '/ext' && origin.startsWith('chrome-extension://');
      const isPeer = req.url === `/peer?token=${TOKEN}`;
      if (!isExt && !isPeer) return sock.close(4003, 'forbidden');
      if (isExt) {
        extSocket = sock;
        extSockets.add(sock);
        log(`extension connected (${origin}), open: ${extSockets.size}`);
      }
      sock.on('message', (raw) => {
        let msg;
        try { msg = JSON.parse(raw); } catch { return; }
        if (isExt) {
          if (msg.kind === 'hello') {
            extVersion = msg.version;
            return;
          }
          if (settle(msg)) return;
          const r = relayed.get(msg.id);
          if (r) {
            relayed.delete(msg.id);
            if (r.sock.readyState === WebSocket.OPEN) r.sock.send(JSON.stringify({ ...msg, id: r.origId }));
          }
          return;
        }
        // peer request -> forward to extension
        if (msg.op === 'hubStatus') {
          return sock.send(JSON.stringify({ id: msg.id, ok: true, result: hubStatus() }));
        }
        if (!extSocket || extSocket.readyState !== WebSocket.OPEN) {
          return sock.send(JSON.stringify({ id: msg.id, ok: false, error: EXT_MISSING }));
        }
        const fid = `p${++seq}`;
        relayed.set(fid, { sock, origId: msg.id });
        extSocket.send(JSON.stringify({ ...msg, id: fid }));
      });
      sock.on('close', () => {
        extSockets.delete(sock);
        if (sock === extSocket) {
          extSocket = [...extSockets].pop() || null;
          log(`extension socket closed, open: ${extSockets.size}`);
        }
      });
    });
  });
}

function startPeer() {
  return new Promise((resolve, reject) => {
    const sock = new WebSocket(`ws://127.0.0.1:${PORT}/peer?token=${TOKEN}`);
    sock.once('open', () => {
      mode = 'peer';
      peerSocket = sock;
      log('joined existing hub as peer');
      resolve();
    });
    sock.once('error', reject);
    sock.on('message', (raw) => {
      try { settle(JSON.parse(raw)); } catch {}
    });
    sock.on('close', () => {
      peerSocket = null;
      mode = 'starting';
      setTimeout(() => connectTransport().catch(() => {}), 500);
    });
  });
}

async function connectTransport() {
  try {
    await startHub();
  } catch (e) {
    if (e.code !== 'EADDRINUSE') throw e;
    await startPeer();
  }
}

const EXT_MISSING =
  'EXTENSION_NOT_CONNECTED: "Flow MCP Bridge" eklentisi bağlı değil. Chrome açık mı, eklenti yüklü mü?';

function hubStatus() {
  return { mode, extensionConnected: !!(extSocket && extSocket.readyState === WebSocket.OPEN), extensionVersion: extVersion };
}

/** Send one request to the extension (directly or via the hub). */
function ext(op, fields = {}, timeoutMs = 30000) {
  const id = `m${process.pid}-${++seq}`;
  const msg = { id, op, ...fields };
  return new Promise((resolve, reject) => {
    let sock;
    if (mode === 'hub') sock = extSocket;
    else if (mode === 'peer') sock = peerSocket;
    if (!sock || sock.readyState !== WebSocket.OPEN) return reject(new Error(mode === 'peer' ? 'HUB_UNAVAILABLE' : EXT_MISSING));
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error(`TIMEOUT: ${op}${fields.type ? ' ' + fields.type : ''}`));
    }, timeoutMs + 5000);
    waiting.set(id, { resolve, reject, timer });
    sock.send(JSON.stringify(msg));
  });
}

const bridge = (bridgeOp, extra = {}, timeoutMs = 30000) => ext('bridge', { bridgeOp, ...extra, timeoutMs }, timeoutMs);

// ------------------------------------------------------------ workspace state
// Default account and project only (no toolId, no hardcoded URL). Every tool
// also accepts an explicit project_id so concurrent calls across multiple
// projects work on the same single https://flow.google.com/ tab.
const STATE_FILE = path.join(HOME_DIR, 'state.json');
function loadState() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (raw && 'toolId' in raw) delete raw.toolId;
    return raw || {};
  } catch {
    return {};
  }
}
function saveState(patch) {
  const next = { ...loadState(), ...patch };
  delete next.toolId;
  try { fs.mkdirSync(HOME_DIR, { recursive: true }); fs.writeFileSync(STATE_FILE, JSON.stringify(next, null, 2)); } catch {}
  return next;
}
function withAuth(url) {
  const au = loadState().authuser;
  if (au === undefined || au === null || String(au) === '0') return url;
  const u = new URL(url);
  u.searchParams.set('authuser', String(au));
  return u.toString();
}

let ensuringPage = null;
/**
 * Make sure a Flow root page (https://flow.google.com/) is bridged on the
 * selected account. Never navigates to /project/<id> or /tool/<toolId>.
 */
function ensureFlowPage() {
  if (ensuringPage) return ensuringPage;
  ensuringPage = (async () => {
    const wantAu = String(loadState().authuser ?? 0);
    const s = await bridge('status', {}, 5000).catch(() => null);
    if (s && s.injector && (s.authuser == null || String(s.authuser) === wantAu)) return s;
    await ext('navigate', { url: withAuth('https://flow.google.com/') }, 40000);
    for (let i = 0; i < 40; i++) {
      const t = await bridge('status', {}, 5000).catch(() => null);
      if (t && t.injector && (t.authuser == null || String(t.authuser) === wantAu)) return t;
      await new Promise((r) => setTimeout(r, 500));
    }
    const last = await bridge('status', {}, 5000).catch(() => null);
    if (last) return last;
    throw new Error('NO_FLOW_TAB: Flow sayfası açılamadı (Chrome açık mı, eklenti yüklü mü?).');
  })().finally(() => { ensuringPage = null; });
  return ensuringPage;
}

/** Run any direct-service operation on the Flow page (auto-opens https://flow.google.com/ if needed). */
async function pageOp(op, extra = {}, timeoutMs = 30000) {
  try {
    return await bridge(op, extra, timeoutMs);
  } catch (e) {
    if (!/NO_FLOW_TAB|NO_INJECTOR/.test(String(e.message))) throw e;
    await ensureFlowPage();
    return bridge(op, extra, timeoutMs);
  }
}

let resolvingProject = null;
/**
 * Resolve target projectId without navigating Chrome:
 * 1) Explicit project_id argument (does not mutate global state -> safe for concurrency).
 * 2) Saved default projectId in ~/.flow-mcp/state.json or FLOW_MCP_PROJECT_ID.
 * 3) First project in the account (or creates "flow-mcp" if account has none).
 */
async function resolveProjectId(explicitId) {
  if (explicitId) return explicitId;
  const st = loadState();
  const saved = st.projectId || process.env.FLOW_MCP_PROJECT_ID;
  if (saved) return saved;
  if (resolvingProject) return resolvingProject;
  resolvingProject = (async () => {
    await ensureFlowPage();
    const p = await pageOp('projects', { type: 'list', payload: {} }, 30000);
    let pid = p.projects && p.projects[0] && p.projects[0].id;
    if (!pid) pid = (await pageOp('projects', { type: 'create', payload: { title: 'flow-mcp' } }, 30000)).id;
    if (!pid) throw new Error('NO_PROJECT: Proje bulunamadı ve oluşturulamadı.');
    saveState({ projectId: pid });
    return pid;
  })().finally(() => { resolvingProject = null; });
  return resolvingProject;
}

// ---------------------------------------------------------------- helpers

const EXT_BY_MIME = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/svg+xml': 'svg',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'application/mxf': 'mxf',
  'audio/wav': 'wav', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a',
};
const MIME_BY_EXT = Object.fromEntries(Object.entries(EXT_BY_MIME).map(([m, e]) => [e, m]));
MIME_BY_EXT.jpeg = 'image/jpeg';

function sniffMime(b64, fallback = 'application/octet-stream') {
  if (b64.startsWith('iVBORw0KGgo')) return 'image/png';
  if (b64.startsWith('/9j/')) return 'image/jpeg';
  if (b64.startsWith('UklGR')) return 'image/webp';
  if (b64.startsWith('R0lGOD')) return 'image/gif';
  if (b64.slice(4, 16).includes('ZnR5c')) return 'video/mp4';
  return fallback;
}

function sniffBufMime(buf, fallback = 'application/octet-stream') {
  if (!buf || buf.length < 12) return fallback;
  if (buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG') return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.toString('ascii', 0, 4) === 'GIF8') return 'image/gif';
  if (buf.toString('ascii', 4, 8) === 'ftyp') return 'video/mp4';
  return fallback;
}

function stripDataUrl(s) {
  if (s.startsWith('data:')) {
    const i = s.indexOf(',');
    return { base64: s.slice(i + 1), mimeType: s.slice(5, i).split(';')[0] };
  }
  return { base64: s };
}

function slug(s, n = 40) {
  return (s || 'flow').toLowerCase().normalize('NFKD').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '').slice(0, n) || 'flow';
}

async function writeBuffer(buf, mimeType, { label, mediaId, outDir }) {
  const mime = (mimeType && !/octet-stream/i.test(mimeType) ? mimeType : null) || sniffBufMime(buf);
  const dir = outDir || OUT_DIR;
  await fsp.mkdir(dir, { recursive: true });
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const file = path.join(dir, `${stamp}-${slug(label)}-${(mediaId || '').slice(0, 8) || 'x'}.${EXT_BY_MIME[mime] || 'bin'}`);
  await fsp.writeFile(file, buf);
  const size = mime.startsWith('image/') ? imageSize(buf) : null;
  return { file, mimeType: mime, bytes: buf.length, ...(size || {}) };
}

async function writeMedia({ base64, mimeType }, opts) {
  const clean = stripDataUrl(base64);
  const mime = mimeType || clean.mimeType || sniffMime(clean.base64);
  return writeBuffer(Buffer.from(clean.base64, 'base64'), mime, opts);
}

async function readLocalFile(p) {
  const abs = path.resolve(p.replace(/^~(?=$|\/)/, os.homedir()));
  const buf = await fsp.readFile(abs);
  const ext = path.extname(abs).slice(1).toLowerCase();
  return { base64: buf.toString('base64'), mimeType: MIME_BY_EXT[ext] || sniffBufMime(buf), name: path.basename(abs) };
}

const looksLikeFile = (s) => typeof s === 'string' && (s.startsWith('/') || s.startsWith('~') || s.startsWith('./') || /\.(png|jpe?g|webp|gif|mp4|webm|wav|mp3|m4a)$/i.test(s));

/** Accept a mix of Flow media ids and local file paths; upload local files (hidden) directly via Flow's upload service. */
async function toMediaIds(items, { projectId, collectionId }) {
  if (!items || !items.length) return undefined;
  const ids = [];
  for (const it of items) {
    if (looksLikeFile(it)) {
      const f = await readLocalFile(it);
      const r = await pageOp('upload', {
        payload: { projectId, base64: f.base64, mimeType: f.mimeType, name: f.name, isHidden: true, collectionId },
      }, 180000);
      ids.push(r.mediaId || r.id);
    } else ids.push(it);
  }
  return ids;
}
const one = async (item, ctx) => (item ? (await toMediaIds([item], ctx))[0] : undefined);

/** Read pixel size from PNG/JPEG/WebP bytes (no dependencies). */
function imageSize(buf) {
  try {
    if (buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG') return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i < buf.length) {
        if (buf[i] !== 0xff) { i++; continue; }
        const m = buf[i + 1];
        if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
        i += 2 + buf.readUInt16BE(i + 2);
      }
    }
    if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
      const t = buf.toString('ascii', 12, 16);
      if (t === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
      if (t === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
      if (t === 'VP8L') { const b = buf.readUInt32LE(21); return { width: 1 + (b & 0x3fff), height: 1 + ((b >> 14) & 0x3fff) }; }
    }
  } catch {}
  return null;
}

/**
 * Wait for media readiness via Flow's MediaService and download the signed URL
 * directly in Node (falls back to in-page fetch if needed). Avoids passing
 * multi-megabyte base64 blobs over extension messaging.
 */
async function fetchMediaBuffer(mediaId, { projectId, waitMs = 300000 } = {}) {
  const r = await pageOp('getMedia', { payload: { mediaId, projectId, waitMs, needBase64: false } }, waitMs + 20000);
  if (r && r.url) {
    try {
      const res = await fetch(r.url);
      const ct = res.headers.get('content-type') || '';
      if (res.ok && !/html/i.test(ct)) {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > 0) return { buf, mimeType: ct.split(';')[0] };
      }
    } catch {}
  }
  const fb = await pageOp('getMedia', { payload: { mediaId, projectId, waitMs: 60000, needBase64: true } }, 75000);
  if (!fb || !fb.base64) throw new Error(`MEDIA_NOT_READY: ${mediaId} indirilemedi.`);
  const clean = stripDataUrl(fb.base64);
  return { buf: Buffer.from(clean.base64, 'base64'), mimeType: fb.mimeType || clean.mimeType || sniffMime(clean.base64) };
}

async function materialize(mediaId, { projectId, label, outDir, save = true, waitMs = 300000 }) {
  const out = { mediaId };
  if (!save) return out;
  const { buf, mimeType } = await fetchMediaBuffer(mediaId, { projectId, waitMs });
  Object.assign(out, await writeBuffer(buf, mimeType, { label, mediaId, outDir }));
  return out;
}

async function materializeMany(genRes, opts, requested = {}) {
  const ids = (genRes.mediaIds && genRes.mediaIds.length) ? genRes.mediaIds : [genRes.mediaId];
  const items = await Promise.all(ids.map((id) =>
    materialize(id, { ...opts, projectId: genRes.projectId }).catch((e) => {
      if (ids.length === 1) throw e;
      return { mediaId: id, error: e.message };
    }),
  ));
  const out = items.length === 1 ? { projectId: genRes.projectId, ...items[0] } : { projectId: genRes.projectId, outputs: items };
  out.path = 'doğrudan servis';
  if (genRes.applied && Object.keys(genRes.applied).length) out.applied = genRes.applied;
  if (requested.resolution === '2k' && items[0] && items[0].width) {
    const long = Math.max(items[0].width, items[0].height);
    out.resolutionCheck = long > 1500
      ? `2K doğrulandı (${items[0].width}×${items[0].height})`
      : `2K istenmişti ama ${items[0].width}×${items[0].height} geldi`;
  }
  return out;
}

const ok = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] });
const CATEGORY_TR = {
  quota: 'kredi / kota sınırı',
  plan: 'abonelik bu özelliği kapsamıyor',
  policy: 'içerik politikası reddi',
  busy: 'Flow yoğun ya da geçici sorun',
  account: 'hesap kısıtı',
  input: 'girdi uygun değil',
  failed: 'üretim başarısız',
  other: 'Flow hatası',
};
function flowError(e) {
  const m = String(e && e.message ? e.message : e);
  const i = m.indexOf('FLOW_ERROR ');
  if (i < 0) return null;
  try { return JSON.parse(m.slice(i + 11)); } catch { return null; }
}
const fail = (e) => {
  const info = flowError(e);
  if (info) {
    const head = `Hata [${info.category}${info.code ? ' · ' + info.code : ''}] ${CATEGORY_TR[info.category] || ''}: ${info.message || ''}`;
    return { content: [{ type: 'text', text: `${head}\n${JSON.stringify({ error: info }, null, 2)}` }], isError: true };
  }
  return { content: [{ type: 'text', text: `Hata: ${e && e.message ? e.message : e}` }], isError: true };
};
const wrap = (fn) => async (args) => {
  try { return ok(await fn(args || {})); } catch (e) { return fail(e); }
};

// ---------------------------------------------------------------- MCP tools

const INSTRUCTIONS = `flow-mcp ${VERSION}: Google Flow (flow.google.com) kullanıcının kendi Chrome oturumu ve aboneliğiyle, DOM'a dokunmadan ve /tool/ sekmesi açmadan doğrudan Flow servisleri üzerinden çalışır.
Kullanım:
- Çıktılar dosyaya yazılır, yolu döner; base64 sohbete gelmez. Referanslar mediaId ya da yerel dosya yolu olabilir.
- MCP yalnız tek bir https://flow.google.com/ çalışma sekmesi kullanır (simge durumunda); /project/.../tool/... adresine asla gitmez.
- Tüm üretim/kütüphane/ajan/yükleme araçları isteğe bağlı project_id alır; paralel istekler farklı projelerde sekme yönlendirmeden aynı anda çalışabilir. project_id verilmezse seçili proje (flow_projects open) kullanılır.
- Hesap ve kredi: flow_account (info/accounts/switch/add). Kredi harcayan işten önce gerekirse info ile krediye bak (video üretimi ve video yükseltme kredi harcar).
- Hatalar "Hata [kategori · KOD] …" biçiminde gelir (quota, plan, policy, busy, account, input, failed). policy reddini istemi değiştirmeden tekrarlama; busy ise bekleyip tekrar dene; quota/plan kullanıcıya bildirilir.
Bozulursa:
- Önce flow_doctor çağır: hangi katmanın kırıldığını ve düzeltme adımını söyler.
- Onarım rehberi: ${REPO_DIR}/docs/REPAIR.md. Kurulum: docs/INSTALL.md. Ajan kuralları: AGENTS.md.
- Flow'un kodu değiştiyse flow_dump_source ile güncel kaynağı alıp imzayı yeniden bul; düzeltmeyi test edip ${UPSTREAM} deposuna PR olarak gönder.
Güncelleme: oturum başında ya da bir şey ters gidince flow_update check; yeni sürüm varsa flow_update apply, sonra MCP sunucusunu yeniden başlat.`;

const server = new McpServer({ name: 'flow-mcp', version: VERSION }, { instructions: INSTRUCTIONS });

// --------------------------------------------------------------- versions
function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd: REPO_DIR, timeout: opts.timeout || 60000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err ? err.code : 0, stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim() });
    });
  });
}
const cmpVersion = (a, b) => {
  const pa = String(a || '0').split('.').map(Number), pb = String(b || '0').split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0); }
  return 0;
};
async function upstreamVersion() {
  const git = await run('git', ['rev-parse', '--is-inside-work-tree']);
  const out = { local: VERSION, git: git.ok };
  if (git.ok) {
    const branch = await run('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
    const dirty = await run('git', ['status', '--porcelain', '--untracked-files=no']);
    out.branch = branch.stdout;
    out.dirty = !!dirty.stdout;
    const f = await run('git', ['fetch', '--quiet', 'origin'], { timeout: 30000 });
    if (f.ok) {
      const remoteRef = 'origin/main';
      const behind = await run('git', ['rev-list', '--count', `HEAD..${remoteRef}`]);
      const ahead = await run('git', ['rev-list', '--count', `${remoteRef}..HEAD`]);
      const pkg = await run('git', ['show', `${remoteRef}:package.json`]);
      out.behind = Number(behind.stdout) || 0;
      out.ahead = Number(ahead.stdout) || 0;
      try { out.remote = JSON.parse(pkg.stdout).version; } catch {}
      if (out.behind) out.changes = (await run('git', ['log', '--oneline', `HEAD..${remoteRef}`, '-n', '15'])).stdout.split('\n').filter(Boolean);
    } else out.fetchError = f.stderr.slice(0, 200);
  }
  if (!out.remote) {
    try {
      const r = await fetch(`https://raw.githubusercontent.com/${UPSTREAM}/main/package.json`);
      if (r.ok) out.remote = (await r.json()).version;
    } catch (e) { out.fetchError = String(e.message || e); }
  }
  out.updateAvailable = !!(out.remote && cmpVersion(out.remote, VERSION) > 0) || !!out.behind;
  return out;
}
let updateInfo = null;
setTimeout(() => { upstreamVersion().then((u) => { updateInfo = u; if (u.updateAvailable) log(`update available: ${u.local} -> ${u.remote}`); }).catch(() => {}); }, 3000);

const CREDITS = ' Google Flow abonelik kredisi harcar.';
const outDirArg = z.string().optional().describe(`Dosyanın yazılacağı klasör. Varsayılan: ${OUT_DIR}`);
const projectIdArg = z.string().optional().describe('Hedef Flow proje kimliği. Verilmezse seçili proje kullanılır; Chrome sekmesi yönlendirilmez.');
const mediaList = z.array(z.string()).optional().describe('Flow mediaId ya da yerel dosya yolu listesi; dosyalar gizli olarak yüklenir.');

server.registerTool(
  'flow_status',
  {
    title: 'Flow köprü durumu',
    description: 'Eklenti bağlantısını, açık Flow sekmelerini, kök enjektörü ve doğrudan servis durumunu gösterir. Diğer araçlar hata verirse önce bunu çağır.',
    inputSchema: {},
  },
  wrap(async () => {
    const hub = mode === 'peer' ? await ext('hubStatus', {}, 5000).catch((e) => ({ error: e.message })) : hubStatus();
    if (!hub.extensionConnected) return { mode, hub, hint: EXT_MISSING };
    const tabs = await ext('tabs', {}, 10000);
    const bridgeStatus = await bridge('status', {}, 10000).catch((e) => ({ error: e.message }));
    const direct = await bridge('deepStatus', {}, 20000).catch((e) => ({ ok: false, reason: e.message }));
    const st = loadState();
    return {
      architecture: 'direct-service (no /tool/ applet required)',
      directServices: direct,
      workspace: { authuser: st.authuser ?? 0, projectId: st.projectId || null },
      mode,
      hub,
      tabs,
      bridge: bridgeStatus,
      outDir: OUT_DIR,
      version: {
        server: VERSION,
        extension: hub.extensionVersion || null,
        match: !hub.extensionVersion || hub.extensionVersion === VERSION,
        update: updateInfo && updateInfo.updateAvailable ? { remote: updateInfo.remote, behind: updateInfo.behind } : null,
      },
      hint: direct.ok ? 'Hazır.' : 'Flow sayfası açık değilse ilk çağrıda https://flow.google.com/ gizli çalışma sekmesinde kendiliğinden açılır.',
    };
  }),
);

server.registerTool(
  'flow_open',
  {
    title: 'Flow sayfası aç (gizli çalışma sekmesi)',
    description: 'Verilen Flow adresini MCP\'nin çalışma sekmesinde açar (simge durumundaki ayrı pencere; senin sekmelerine dokunmaz). Genelde gerekmez: tüm araçlar https://flow.google.com/ üzerinden doğrudan servislerle çalışır. focus:true pencereyi gösterir.',
    inputSchema: {
      url: z.string().describe('flow.google.com adresi'),
      focus: z.boolean().optional().describe('Çalışma penceresini öne getir (varsayılan false).'),
    },
  },
  wrap(async ({ url, focus }) => {
    if (!/^https:\/\/flow\.google\.com\//.test(url)) throw new Error('Yalnız https://flow.google.com/ adresleri.');
    const target = withAuth(url);
    const r = await ext('navigate', { url: target, focus: focus === true }, 40000);
    const m = url.match(/\/project\/([0-9a-f-]{36})/);
    if (m) saveState({ projectId: m[1] });
    for (let i = 0; i < 40; i++) {
      const s = await bridge('status', { tabId: r.tabId }, 5000).catch(() => null);
      if (s && s.injector) return { ...r, bridge: s };
      await new Promise((res) => setTimeout(res, 500));
    }
    return { ...r, warning: 'Sayfa açıldı ama köprü 20 sn içinde hazır olmadı; flow_status ile kontrol et.' };
  }),
);

server.registerTool(
  'flow_account',
  {
    title: 'Hesap ve kredi',
    description: "Flow'da açık Google hesabını, kalan krediyi ve hesap işlemlerini yönetir (DOM yok). action: info (e-posta, ad, authuser, kredi: abonelik + ek) | accounts (Chrome'da oturum açık Google hesapları) | switch (account: e-posta ya da authuser sırası; çalışma sekmesi https://flow.google.com/?authuser=N adresine geçer, varsayılan proje sıfırlanır) | add (Google hesap seçicisini görünür sekmede açar; giriş bilgilerini sen girersin).",
    inputSchema: {
      action: z.enum(['info', 'accounts', 'switch', 'add']).optional().describe('Varsayılan info.'),
      account: z.union([z.string(), z.number()]).optional().describe('switch için e-posta ya da authuser sırası (0, 1, …).'),
    },
  },
  wrap(async ({ action = 'info', account }) => {
    if (action === 'info') {
      await ensureFlowPage();
      return pageOp('account', {}, 30000);
    }
    if (action === 'accounts') {
      const [list, cur] = await Promise.all([ext('accounts', {}, 20000), pageOp('account', {}, 30000).catch(() => null)]);
      return { current: cur ? { email: cur.email, authuser: cur.authuser } : null, accounts: list.accounts, ...(list.debug ? { debug: list.debug } : {}) };
    }
    if (action === 'add') {
      const r = await ext('openVisible', { url: 'https://accounts.google.com/AccountChooser?continue=' + encodeURIComponent('https://flow.google.com/') }, 20000);
      return { ...r, next: 'Açılan sekmede hesabı seç ya da ekle (şifreyi sen girersin). Sonra flow_account switch ile o hesaba geç.' };
    }
    if (action === 'switch') {
      if (account === undefined || account === '') throw new Error('account gerekli (e-posta ya da authuser sırası)');
      const { accounts } = await ext('accounts', {}, 20000);
      const hit = typeof account === 'number' || /^\d+$/.test(String(account))
        ? accounts.find((x) => x.authuser === Number(account))
        : accounts.find((x) => (x.email || '').toLowerCase() === String(account).toLowerCase());
      if (!hit) throw new Error(`ACCOUNT_NOT_FOUND: ${account} bu Chrome profilinde oturum açık değil. flow_account add ile ekle. Açık hesaplar: ${accounts.map((x) => x.email).join(', ') || '-'}`);
      saveState({ authuser: hit.authuser, projectId: null });
      await ext('navigate', { url: withAuth('https://flow.google.com/') }, 40000);
      let info = null;
      for (let i = 0; i < 30; i++) {
        info = await bridge('account', {}, 15000).catch(() => null);
        if (info && info.email && info.injector && info.credits) break;
        await new Promise((r) => setTimeout(r, 1000));
      }
      const okSwitch = info && (info.email || '').toLowerCase() === (hit.email || '').toLowerCase();
      return { switched: !!okSwitch, requested: hit.email, active: info, ...(okSwitch ? {} : { warning: 'Çalışma sekmesi istenen hesaba geçmedi; Flow o hesapta açılmamış olabilir.' }) };
    }
    throw new Error('bilinmeyen action ' + action);
  }),
);

server.registerTool(
  'flow_errors',
  {
    title: 'Flow hata kataloğu',
    description: "Flow'un kendi hata kodlarını Flow'un kendi mesajlarıyla listeler ve son başarısız üretimleri gösterir. category: quota | plan | policy | busy | account | input | failed | other.",
    inputSchema: { category: z.string().optional().describe('Yalnız bu kategoriyi listele.') },
  },
  wrap(async ({ category }) => {
    await ensureFlowPage();
    const r = await pageOp('errors', {}, 30000);
    const catalog = (r.catalog || []).filter((x) => !category || x.category === category);
    return { count: catalog.length, catalog, recentFailures: r.failures, recentCodes: r.recent };
  }),
);

server.registerTool(
  'flow_projects',
  {
    title: 'Projeler ve araçlar',
    description: "Flow projelerini yönetir (DOM yok, sekme yönlendirme yok). action: list (page_token ile sayfalı) | create (title; open:true ise varsayılan proje yapar) | open (project_id: bundan sonraki varsayılan proje olur; Chrome'u yönlendirmez) | current (seçili hesap ve varsayılan proje) | tools (hesaptaki Flow araçlarını listeler, bilgi amaçlıdır — üretim için araç gerekmez).",
    inputSchema: {
      action: z.enum(['list', 'create', 'open', 'current', 'tools']),
      title: z.string().optional(),
      project_id: z.string().optional(),
      page_token: z.string().optional(),
      open: z.boolean().optional().describe('create için: oluşturunca varsayılan proje yap (sekme yönlendirilmez).'),
    },
  },
  wrap(async (a) => {
    if (a.action === 'current') {
      const st = loadState();
      const w = await ext('worker', {}, 10000).catch(() => null);
      return { authuser: st.authuser ?? 0, projectId: st.projectId || null, workerTab: w };
    }
    await ensureFlowPage();
    if (a.action === 'list') return pageOp('projects', { type: 'list', payload: { page_token: a.page_token } }, 30000);
    if (a.action === 'tools') return pageOp('projects', { type: 'tools', payload: {} }, 30000);
    if (a.action === 'create') {
      const r = await pageOp('projects', { type: 'create', payload: { title: a.title } }, 30000);
      if (a.open && r.id) {
        saveState({ projectId: r.id });
        return { ...r, selected: true };
      }
      return r;
    }
    if (a.action === 'open') {
      if (!a.project_id) throw new Error('project_id gerekli');
      saveState({ projectId: a.project_id });
      return { projectId: a.project_id, selected: true, note: 'Varsayılan proje güncellendi; Chrome sekmesi yönlendirilmedi.' };
    }
    throw new Error('bilinmeyen action');
  }),
);

server.registerTool(
  'flow_library',
  {
    title: 'Kütüphane işlemleri',
    description: "Flow projesindeki öğeleri doğrudan Flow servislerinden listeler ve yönetir (DOM yok, ön üretim gerekmez, sekme yönlendirme yok). action: list | rename | favorite | move | trash | restore | create_character | add_character_reference | create_scene | add_to_scene | upscale (2K/4K) | upscale_video (kredi harcar) | trim_video | crop (0–1) | save_frame | set_project_cover | raw.",
    inputSchema: {
      action: z.enum(['list', 'rename', 'favorite', 'move', 'trash', 'restore', 'create_character', 'add_character_reference', 'create_scene', 'add_to_scene', 'upscale', 'upscale_video', 'trim_video', 'crop', 'save_frame', 'set_project_cover', 'raw']),
      project_id: projectIdArg,
      top: z.number().optional().describe('crop: üst kenar 0–1'),
      left: z.number().optional().describe('crop: sol kenar 0–1'),
      bottom: z.number().optional().describe('crop: alt kenar 0–1 (varsayılan 1)'),
      right: z.number().optional().describe('crop: sağ kenar 0–1 (varsayılan 1)'),
      seconds: z.number().optional().describe('save_frame: videodaki saniye'),
      resolution: z.enum(['2k', '4k', '1080p']).optional().describe('upscale: 2k | 4k. upscale_video: 1080p | 4k (kredi harcar).'),
      start: z.number().optional().describe('trim_video için başlangıç saniyesi (null = baştan).'),
      end: z.number().optional().describe('trim_video için bitiş saniyesi (null = sona kadar).'),
      out_dir: outDirArg,
      media_ids: z.array(z.string()).optional().describe('create_scene / add_to_scene için klip olacak medyalar (mediaId ya da öğe kimliği).'),
      media_id: z.string().optional().describe('add_character_reference için referans medya (mediaId).'),
      slot: z.number().int().optional().describe('add_character_reference için referans yuvası (varsayılan 0).'),
      position: z.number().int().optional().describe('add_to_scene için ekleme konumu (varsayılan 0).'),
      aspect_ratio: z.enum(['16:9', '9:16']).optional().describe('create_scene için oran.'),
      id: z.string().optional().describe('Öğe kimliği ya da mediaId (list dışında gerekli).'),
      name: z.string().optional().describe('rename için yeni ad; create_character için karakter adı.'),
      mutation: z.record(z.string(), z.any()).optional().describe('raw için: Flow deposuna olduğu gibi gönderilecek işlem ({"type":"…", …}); {"$date":""} bir Date olur.'),
      value: z.boolean().optional().describe('favorite için: true ekler, false kaldırır (varsayılan true).'),
      collection_id: z.string().optional().describe('move için hedef koleksiyon kimliği ya da adı; boş bırakılırsa köke taşır.'),
      query: z.string().optional().describe('list için ada göre süzgeç.'),
      include_trashed: z.boolean().optional().describe('list için çöptekileri de göster.'),
    },
  },
  wrap(async (a) => {
    const { action, out_dir, project_id, ...rest } = a;
    if (!['list', 'create_character', 'create_scene', 'raw'].includes(action) && !rest.id) throw new Error('id gerekli');
    await ensureFlowPage();
    const projectId = await resolveProjectId(project_id);
    const r = await pageOp('library', { type: action, payload: { ...rest, projectId } }, action === 'upscale' ? 180000 : 60000);
    if (action === 'upscale_video' && r.outputs) {
      const files = [];
      for (const o of r.outputs) {
        if (!o.mediaId) continue;
        const until = Date.now() + 15 * 60 * 1000;
        let item;
        for (;;) {
          try {
            item = await materialize(o.mediaId, { projectId, label: `upscaled-${r.resolution}`, outDir: out_dir, waitMs: 120000 });
            break;
          } catch (e) {
            if (!/MEDIA_NOT_READY|geçici olarak/i.test(e.message) || Date.now() > until) { item = { mediaId: o.mediaId, error: e.message }; break; }
            await new Promise((res) => setTimeout(res, 15000));
          }
        }
        files.push(item);
      }
      return { ...r, files };
    }
    if (action === 'upscale' && r.base64) {
      const f = await writeMedia({ base64: r.base64 }, { label: `upscaled-${r.resolution}`, mediaId: r.mediaId, outDir: out_dir });
      return { projectId, mediaId: r.mediaId, resolution: r.resolution, ...f };
    }
    return r;
  }),
);

server.registerTool(
  'flow_agent',
  {
    title: 'Flow ajanı',
    description: "Flow'un kendi ajanına (sohbet paneli) doğrudan mesaj gönderir ve yanıtını döndürür (ön üretim gerekmez, sekme yönlendirme yok). session_id verilirse aynı sohbet sürer.",
    inputSchema: {
      prompt: z.string(),
      project_id: projectIdArg,
      session_id: z.string().optional().describe('Önceki yanıttaki session_id; verilmezse yeni sohbet açılır.'),
      attachments: z.array(z.string()).optional().describe('Mesaja eklenecek proje öğeleri (mediaId, öğe kimliği ya da adı): görsel, video ya da karakter.'),
      timeout_ms: z.number().int().optional().describe('Yanıt için en çok bekleme (varsayılan 180000).'),
    },
  },
  wrap(async (a) => {
    await ensureFlowPage();
    const projectId = await resolveProjectId(a.project_id);
    return pageOp('agent', { payload: { ...a, projectId } }, (a.timeout_ms || 180000) + 10000);
  }),
);

server.registerTool(
  'flow_reload_extension',
  {
    title: 'Eklentiyi yeniden yükle',
    description: 'Flow MCP Bridge eklentisini yeniden yükler ve köprülü Flow sekmelerini yeniler (eklenti kodu güncellenince).',
    inputSchema: {},
  },
  wrap(async () => {
    const r = await ext('reload', {}, 10000);
    return { ...r, hint: 'Birkaç saniye sonra flow_status ile kontrol et.' };
  }),
);

server.registerTool(
  'flow_generate_image',
  {
    title: 'Görsel üret',
    description: `Flow'da doğrudan servis üzerinden görsel üretir (/tool/ açmaz, varsayılan model ${DEFAULT_IMAGE_MODEL}), yerel dosyaya yazar ve yolunu + mediaId'yi döndürür. 1k/2k, düşünme düzeyi ve x1–x4 doğal olarak desteklenir.${CREDITS}`,
    inputSchema: {
      prompt: z.string(),
      project_id: projectIdArg,
      aspect_ratio: z.enum(['1:1', '1:4', '4:1', '1:8', '8:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9']).optional().describe('Varsayılan 1:1.'),
      references: mediaList,
      model: z.string().optional().describe(`Flow görsel modeli: ${IMAGE_MODELS.join(' | ')}. Varsayılan "${DEFAULT_IMAGE_MODEL}". Abonelikte görsel 0 kredi.`),
      resolution: z.enum(['1k', '2k']).optional().describe('Varsayılan 1k. 2k (1:1 → 2048×2048, 16:9 → 2720×1530) doğrudan desteklenir.'),
      thinking: z.enum(['low', 'medium', 'high']).optional().describe('Düşünme düzeyi (low / medium / high).'),
      count: z.number().int().min(1).max(4).optional().describe('Kaç görsel (1–4); hepsi dosyaya yazılır.'),
      collection_id: z.string().optional(),
      save: z.boolean().optional().describe('Dosyaya yaz (varsayılan true). false ise yalnız mediaId döner.'),
      out_dir: outDirArg,
    },
  },
  wrap(async (a) => {
    await ensureFlowPage();
    const projectId = await resolveProjectId(a.project_id);
    const referenceImageMediaIds = await toMediaIds(a.references, { projectId, collectionId: a.collection_id });
    const r = await pageOp('generateImage', {
      payload: {
        projectId,
        prompt: a.prompt,
        modelDisplayName: a.model || DEFAULT_IMAGE_MODEL,
        aspectRatio: a.aspect_ratio || '1:1',
        resolution: a.resolution || '1k',
        thinking: a.thinking,
        count: a.count || 1,
        referenceImageMediaIds,
        collectionId: a.collection_id,
      },
    }, 300000);
    return materializeMany(r, { label: a.prompt, outDir: a.out_dir, save: a.save !== false, waitMs: 300000 }, { resolution: a.resolution });
  }),
);

server.registerTool(
  'flow_generate_video',
  {
    title: 'Video üret',
    description: `Flow'da doğrudan servis üzerinden video üretir (/tool/ açmaz), dosyaya yazar. Mod otomatik: first_frame/last_frame varsa kareden video, source_video + source_video_mode='extend' ise uzatma, yoksa referanslı. Arayüzdeki kredi: Veo 3.1 - Lite 10, Omni 1.2 Flash 720p/12 sn 42.${CREDITS}`,
    inputSchema: {
      prompt: z.string(),
      project_id: projectIdArg,
      model: z.string().optional().describe(`Flow video modeli: ${VIDEO_MODELS.join(' | ')}. Boşsa Flow varsayılanı.`),
      first_frame: z.string().optional().describe('İlk kare: mediaId ya da dosya yolu.'),
      last_frame: z.string().optional().describe('Son kare: mediaId ya da dosya yolu.'),
      references: mediaList,
      source_video: z.string().optional().describe('Kaynak video: mediaId ya da dosya yolu.'),
      source_video_mode: z.enum(['edit', 'extend']).optional().describe("extend: source_video'yu duration_seconds kadar uzatır (kare verilemez)."),
      audio_references: mediaList,
      aspect_ratio: z.enum(['16:9', '9:16']).optional(),
      duration_seconds: z.number().int().positive().optional().describe('Modelin izin verdiği sürelerden biri (Omni 1.2 Flash 12 sn\'ye kadar).'),
      resolution: z.enum(['360p', '720p', '1080p', '4k']).optional().describe('360p / 720p / 1080p / 4k (model desteklemiyorsa Flow reddeder).'),
      count: z.number().int().min(1).max(4).optional().describe('Kaç video (1–4); her biri ayrıca kredi harcar.'),
      collection_id: z.string().optional(),
      save: z.boolean().optional(),
      out_dir: outDirArg,
    },
  },
  wrap(async (a) => {
    await ensureFlowPage();
    const projectId = await resolveProjectId(a.project_id);
    const ctx = { projectId, collectionId: a.collection_id };
    const r = await pageOp('generateVideo', {
      payload: {
        projectId,
        prompt: a.prompt,
        modelDisplayName: a.model,
        firstFrameImageMediaId: await one(a.first_frame, ctx),
        lastFrameImageMediaId: await one(a.last_frame, ctx),
        referenceImageMediaIds: await toMediaIds(a.references, ctx),
        sourceVideoMediaId: await one(a.source_video, ctx),
        sourceVideoMode: a.source_video_mode,
        audioReferenceMediaIds: await toMediaIds(a.audio_references, ctx),
        aspectRatio: a.aspect_ratio,
        durationSeconds: a.duration_seconds,
        resolution: a.resolution,
        count: a.count || 1,
        collectionId: a.collection_id,
      },
    }, 180000);
    return materializeMany(r, { label: a.prompt, outDir: a.out_dir, save: a.save !== false, waitMs: 1200000 });
  }),
);

server.registerTool(
  'flow_generate_video_experimental',
  {
    title: 'Deneysel video',
    description: `Flow'un deneysel video yolu (/tool/ açmaz). experimental_settings ör. {"experiments":{"codec":"prores"}} ProRes (.mov) ya da "dnxhr" (.mxf) çıktı ister.${CREDITS}`,
    inputSchema: {
      model: z.string().describe(`Video modeli: ${VIDEO_MODELS.join(' | ')}`),
      project_id: projectIdArg,
      prompt: z.string().optional(),
      first_frame: z.string().optional(),
      last_frame: z.string().optional(),
      references: mediaList,
      source_video: z.string().optional(),
      audio_references: mediaList,
      aspect_ratio: z.enum(['16:9', '9:16']).optional(),
      experimental_settings: z.record(z.string(), z.any()).optional(),
      experimental_media_inputs: z.record(z.string(), z.string()).optional(),
      out_dir: outDirArg,
    },
  },
  wrap(async (a) => {
    await ensureFlowPage();
    const projectId = await resolveProjectId(a.project_id);
    const ctx = { projectId };
    const r = await pageOp('generateVideo', {
      payload: {
        projectId,
        experimental: true,
        modelDisplayName: a.model,
        prompt: a.prompt,
        firstFrameImageMediaId: await one(a.first_frame, ctx),
        lastFrameImageMediaId: await one(a.last_frame, ctx),
        referenceImageMediaIds: await toMediaIds(a.references, ctx),
        sourceVideoMediaId: await one(a.source_video, ctx),
        audioReferenceMediaIds: await toMediaIds(a.audio_references, ctx),
        aspectRatio: a.aspect_ratio,
        experimentalSettings: a.experimental_settings,
        experimentalMediaInputs: a.experimental_media_inputs,
      },
    }, 180000);
    return materializeMany(r, { label: a.prompt || 'video', outDir: a.out_dir, waitMs: 1200000 });
  }),
);

server.registerTool(
  'flow_generate_text',
  {
    title: 'Metin üret (Gemini)',
    description: "Flow'un metin modeliyle (Gemini) doğrudan yanıt üretir (/tool/ açmaz). Görsel/video/ses dosyalarını girdi olarak verebilirsin.",
    inputSchema: {
      prompt: z.string(),
      system_instruction: z.string().optional(),
      thinking_level: z.enum(['low', 'medium', 'high']).optional(),
      images: z.array(z.string()).optional().describe('Yerel görsel dosya yolları.'),
      videos: z.array(z.string()).optional().describe('Yerel video dosya yolları.'),
      audios: z.array(z.string()).optional().describe('Yerel ses dosya yolları.'),
    },
  },
  wrap(async (a) => {
    await ensureFlowPage();
    const load = async (list) => (list && list.length ? Promise.all(list.map(async (p) => {
      const f = await readLocalFile(p);
      return { base64: f.base64, mimeType: f.mimeType };
    })) : undefined);
    const r = await pageOp('generateText', {
      payload: {
        prompt: a.prompt,
        systemInstruction: a.system_instruction,
        thinkingLevel: a.thinking_level,
        images: await load(a.images),
        videos: await load(a.videos),
        audios: await load(a.audios),
      },
    }, 300000);
    return { text: r.text };
  }),
);

server.registerTool(
  'flow_decompose_layers',
  {
    title: 'Görseli katmanlara ayır',
    description: `Bir görseli doğrudan servis üzerinden saydam PNG katmanlarına ayırır (/tool/ açmaz). Katmanlar dosyaya yazılır.${CREDITS}`,
    inputSchema: {
      image: z.string().describe('mediaId ya da yerel dosya yolu.'),
      project_id: projectIdArg,
      prompt: z.string().optional(),
      collection_id: z.string().optional(),
      out_dir: outDirArg,
    },
  },
  wrap(async (a) => {
    await ensureFlowPage();
    const projectId = await resolveProjectId(a.project_id);
    const mediaId = await one(a.image, { projectId, collectionId: a.collection_id });
    const r = await pageOp('decomposeLayers', { payload: { projectId, mediaId, prompt: a.prompt, collectionId: a.collection_id } }, 600000);
    const layers = [];
    let i = 0;
    for (const l of r.layers || []) layers.push(await materialize(l.mediaId, { projectId, label: `layer-${i++}`, outDir: a.out_dir }));
    return { projectId, workflowId: r.workflowId, collectionId: r.collectionId, layers };
  }),
);

server.registerTool(
  'flow_generate_svg_layers',
  {
    title: 'Katmanlı SVG üret',
    description: `İstemden (ve isteğe bağlı temel görselden) doğrudan servis üzerinden katmanlı SVG üretir (/tool/ açmaz); SVG dosyaya yazılır.${CREDITS}`,
    inputSchema: {
      prompt: z.string(),
      project_id: projectIdArg,
      aspect_ratio: z.string().optional(),
      base_image: z.string().optional().describe('mediaId ya da dosya yolu.'),
      references: mediaList,
      collection_id: z.string().optional(),
      out_dir: outDirArg,
    },
  },
  wrap(async (a) => {
    await ensureFlowPage();
    const projectId = await resolveProjectId(a.project_id);
    const ctx = { projectId, collectionId: a.collection_id };
    const r = await pageOp('generateSvgLayers', {
      payload: {
        projectId,
        prompt: a.prompt,
        aspectRatio: a.aspect_ratio,
        baseImageMediaId: await one(a.base_image, ctx),
        referenceImageMediaIds: await toMediaIds(a.references, ctx),
        collectionId: a.collection_id,
      },
    }, 600000);
    const svg = await writeMedia({ base64: Buffer.from(r.svgCode).toString('base64'), mimeType: 'image/svg+xml' }, { label: a.prompt, outDir: a.out_dir });
    return { projectId, ...svg, layerCount: (r.layers || []).length, layers: r.layers, previewImageUri: r.previewImageUri };
  }),
);

server.registerTool(
  'flow_upload',
  {
    title: 'Dosya yükle',
    description: "Yerel dosyayı Flow'a doğrudan yükler (/tool/ açmaz) ve mediaId döndürür. hidden=true (varsayılan) ise Kitaplık'ta görünmez; görünür kayıt için flow_save kullan.",
    inputSchema: {
      file: z.string(),
      project_id: projectIdArg,
      name: z.string().optional(),
      hidden: z.boolean().optional(),
      collection_id: z.string().optional(),
    },
  },
  wrap(async (a) => {
    await ensureFlowPage();
    const projectId = await resolveProjectId(a.project_id);
    const f = await readLocalFile(a.file);
    const r = await pageOp('upload', {
      payload: { projectId, base64: f.base64, mimeType: f.mimeType, name: a.name || f.name, isHidden: a.hidden !== false, collectionId: a.collection_id },
    }, 180000);
    return { projectId, mediaId: r.mediaId || r.id };
  }),
);

server.registerTool(
  'flow_save',
  {
    title: 'Projeye kaydet',
    description: 'Yerel dosyayı Flow projesine görünür medya olarak doğrudan kaydeder (/tool/ açmaz), mediaId döndürür.',
    inputSchema: {
      file: z.string(),
      project_id: projectIdArg,
      name: z.string().optional(),
      collection_id: z.string().optional(),
    },
  },
  wrap(async (a) => {
    await ensureFlowPage();
    const projectId = await resolveProjectId(a.project_id);
    const f = await readLocalFile(a.file);
    const r = await pageOp('upload', {
      payload: { projectId, base64: f.base64, mimeType: f.mimeType, name: a.name || f.name, isHidden: false, collectionId: a.collection_id },
    }, 180000);
    return { projectId, mediaId: r.mediaId || r.id };
  }),
);

server.registerTool(
  'flow_get_media',
  {
    title: 'Medyayı indir',
    description: "Bir Flow mediaId'sini doğrudan yerel dosyaya yazar (/tool/ açmaz, base64 sohbete dökülmez).",
    inputSchema: {
      media_id: z.string(),
      project_id: projectIdArg,
      label: z.string().optional(),
      out_dir: outDirArg,
    },
  },
  wrap(async (a) => {
    await ensureFlowPage();
    const projectId = a.project_id || loadState().projectId || undefined;
    const { buf, mimeType } = await fetchMediaBuffer(a.media_id, { projectId, waitMs: 180000 });
    return { mediaId: a.media_id, ...(await writeBuffer(buf, mimeType, { label: a.label || 'media', mediaId: a.media_id, outDir: a.out_dir })) };
  }),
);

server.registerTool(
  'flow_get_media_url',
  {
    title: 'Medya adresi',
    description: "Bir mediaId için Flow'un verdiği imzalı adresi döndürür (/tool/ açmaz).",
    inputSchema: {
      media_id: z.string(),
      project_id: projectIdArg,
    },
  },
  wrap(async (a) => {
    await ensureFlowPage();
    const projectId = a.project_id || loadState().projectId || undefined;
    return pageOp('getMedia', { payload: { mediaId: a.media_id, projectId, waitMs: 60000, needBase64: false } }, 75000);
  }),
);

server.registerTool(
  'flow_collection',
  {
    title: 'Koleksiyon',
    description: 'Başlığa göre Flow koleksiyonu bulur ya da oluşturur (/tool/ açmaz); collectionId döndürür.',
    inputSchema: {
      title: z.string(),
      project_id: projectIdArg,
      create_new: z.boolean().optional(),
    },
  },
  wrap(async (a) => {
    await ensureFlowPage();
    const projectId = await resolveProjectId(a.project_id);
    return pageOp('collection', { payload: { projectId, title: a.title, createNew: !!a.create_new } }, 60000);
  }),
);

server.registerTool(
  'flow_pull_tool_source',
  {
    title: 'Araç kaynağını çek',
    description: 'İsteğe bağlı: belirli bir Flow aracının (applet) kaynak dosyalarını yerel klasöre yazar. tool_url verilirse yalnız bu işlem için o aracı açar.',
    inputSchema: {
      tool_url: z.string().optional(),
      out_dir: z.string().optional().describe('Varsayılan: <çıktı klasörü>/tools/<toolId>'),
    },
  },
  wrap(async (a) => {
    if (a.tool_url) await ext('navigate', { url: withAuth(a.tool_url) }, 40000);
    let c = null;
    for (let i = 0; i < 40; i++) {
      c = await bridge('getCompile', {}, 5000).catch(() => null);
      if (c && (!a.tool_url || c.url.split('?')[0] === a.tool_url.split('?')[0])) break;
      c = null;
      await new Promise((r) => setTimeout(r, 500));
    }
    if (!c) throw new Error('Araç kaynağı yakalanamadı. tool_url vererek tekrar dene.');
    const toolId = (c.url.match(/\/tool\/([^/?#]+)/) || [])[1] || 'tool';
    const dir = a.out_dir || path.join(OUT_DIR, 'tools', toolId);
    for (const f of c.files) {
      const p = path.join(dir, f.path.replace(/^\/+/, ''));
      if (!p.startsWith(dir)) continue;
      await fsp.mkdir(path.dirname(p), { recursive: true });
      await fsp.writeFile(p, f.content);
    }
    return { dir, toolUrl: c.url, entryPoint: c.entryPoint, files: c.files.map((f) => f.path) };
  }),
);

server.registerTool(
  'flow_doctor',
  {
    title: 'Teşhis',
    description: "flow-mcp'nin bütün katmanlarını /tool/ açmadan kontrol eder: hub, eklenti bağlantısı ve sürümü, Flow kök sayfası, kök enjektör, modül yükleyici, doğrudan servis imzaları (çekirdek, üretim, yükleme, medya, kütüphane, düzenleme, hesap, proje, hata, ajan, metin/SVG), hesap/kredi ve güncelleme.",
    inputSchema: {},
  },
  wrap(async () => {
    const checks = [];
    const add = (name, okFlag, detail, fix) => checks.push({ check: name, ok: !!okFlag, ...(detail !== undefined ? { detail } : {}), ...(okFlag ? {} : { fix }) });
    const hub = mode === 'peer' ? await ext('hubStatus', {}, 5000).catch((e) => ({ error: e.message })) : hubStatus();
    add('node', Number(process.versions.node.split('.')[0]) >= 20, process.versions.node, 'Node 20+ kur (docs/INSTALL.md).');
    add('hub', !!hub && !hub.error, { mode, port: PORT }, 'REPAIR.md#1-hub-ve-eklenti');
    add('extension', hub && hub.extensionConnected, hub && hub.extensionVersion, 'Chrome açık mı, eklenti yüklü mü? REPAIR.md#1-hub-ve-eklenti');
    if (!(hub && hub.extensionConnected)) return { ok: false, checks, guide: path.join(REPO_DIR, 'docs/REPAIR.md') };
    add('version', hub.extensionVersion === VERSION, { server: VERSION, extension: hub.extensionVersion }, 'flow_reload_extension çağır; olmazsa chrome://extensions içinde eklentiyi yenile. REPAIR.md#2-surum-uyumsuzlugu');
    let page = false;
    try { await ensureFlowPage(); page = true; } catch (e) { add('flow_page', false, e.message, 'REPAIR.md#1-hub-ve-eklenti'); }
    let sig = null;
    if (page) { try { sig = await bridge('signatures', {}, 60000); } catch (e) { add('signatures', false, e.message, 'REPAIR.md#3-imzalar'); } }
    if (sig) {
      add('page_init', sig.init === 'ok', { page: sig.page, init: sig.init }, 'Flow kaynağı okunamadı ya da namespace değişti: REPAIR.md#3-imzalar');
      add('injector', !!sig.injector, sig.injector || 'yok', 'Enjeksiyon kancası tutmadı: REPAIR.md#4-kok-enjektor');
      const groups = ['modules', 'core', 'generation', 'upload', 'media', 'library', 'edit', 'account', 'projects', 'errors', 'extra'];
      for (const g of groups) {
        const v = sig[g] || {};
        const missing = Object.entries(v).filter(([, x]) => x === false).map(([k]) => k);
        add(`signatures.${g}`, missing.length === 0, missing.length ? { missing, ...(v.note ? { note: v.note } : {}) } : 'tamam', `REPAIR.md#3-imzalar (${g}: ${missing.join(', ')})`);
      }
      add('agent', sig.agent, sig.agentNote, 'REPAIR.md#3-imzalar (agent)');
    }
    try {
      const acc = await bridge('account', {}, 30000);
      add('account', !!acc.email && !!acc.credits, { authuser: acc.authuser, credits: acc.credits || null, errors: [acc.profileError, acc.creditsError].filter(Boolean) }, 'REPAIR.md#3-imzalar (account)');
    } catch (e) { add('account', false, e.message, 'REPAIR.md#3-imzalar (account)'); }
    const up = await upstreamVersion().catch((e) => ({ error: e.message }));
    updateInfo = up.error ? updateInfo : up;
    add('update', !up.updateAvailable, up.error ? up.error : { local: up.local, remote: up.remote, behind: up.behind, dirty: up.dirty }, 'flow_update apply (REPAIR.md#7-guncelleme)');
    const failed = checks.filter((c) => !c.ok);
    return { ok: failed.length === 0, failed: failed.map((c) => c.check), checks, guide: path.join(REPO_DIR, 'docs/REPAIR.md') };
  }),
);

server.registerTool(
  'flow_update',
  {
    title: 'Sürüm kontrolü ve güncelleme',
    description: `Yerel flow-mcp sürümünü ${UPSTREAM} ile karşılaştırır. action: check (varsayılan) | apply (yerel değişiklik yoksa git pull --ff-only, gerekirse npm install, eklentiyi yeniden yükler; sonra MCP sunucusu yeniden başlatılmalı).`,
    inputSchema: { action: z.enum(['check', 'apply']).optional() },
  },
  wrap(async ({ action = 'check' }) => {
    const u = await upstreamVersion();
    updateInfo = u;
    if (action === 'check') return { ...u, next: u.updateAvailable ? 'flow_update apply' : 'güncel' };
    if (!u.git) throw new Error('Bu kurulum bir git deposu değil; docs/INSTALL.md#guncelleme adımlarını elle uygula.');
    if (u.dirty) throw new Error('Yerel değişiklik var; önce commit/stash et (güncelleme bunları ezmez).');
    if (u.branch !== 'main') throw new Error(`Şu an ${u.branch} dalındasın; güncelleme yalnız main dalında otomatik yapılır.`);
    if (!u.behind) return { ...u, applied: false, note: 'Zaten güncel.' };
    const before = (await run('git', ['rev-parse', 'HEAD'])).stdout;
    const pull = await run('git', ['pull', '--ff-only', 'origin', 'main'], { timeout: 120000 });
    if (!pull.ok) throw new Error('git pull başarısız: ' + (pull.stderr || pull.stdout).slice(0, 400));
    const changed = (await run('git', ['diff', '--name-only', before, 'HEAD'])).stdout.split('\n').filter(Boolean);
    const deps = (ref) => run('git', ['show', `${ref}:package.json`]).then((r) => { try { const j = JSON.parse(r.stdout); return JSON.stringify([j.dependencies || {}, j.optionalDependencies || {}]); } catch { return ''; } });
    const depsChanged = changed.includes('package-lock.json') || (changed.includes('package.json') && (await deps(before)) !== (await deps('HEAD')));
    let npm = null;
    if (depsChanged) npm = await run('npm', ['install', '--no-audit', '--no-fund'], { timeout: 300000 });
    let reload = null;
    if (changed.some((f) => f.startsWith('extension/'))) reload = await ext('reload', {}, 10000).catch((e) => ({ error: e.message }));
    const newPkg = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8'));
    return {
      applied: true, from: VERSION, to: newPkg.version, changed,
      npm: npm ? { ok: npm.ok, tail: (npm.stderr || npm.stdout).slice(-300) } : 'gerekmedi',
      extension: reload ? (reload.error ? { error: reload.error } : 'yeniden yüklendi') : 'değişmedi',
      next: 'Bu MCP sunucusu eski kodla çalışıyor: istemcide yeniden başlat (Claude Code: /mcp → flow → reconnect, ya da oturumu yeniden aç). Sonra flow_doctor.',
    };
  }),
);

server.registerTool(
  'flow_dump_source',
  {
    title: "Flow'un güncel kaynağını kaydet",
    description: "Onarım için: Flow'un tüm JS paketlerini (projeler + proje modülü dahil, /tool/ açmadan bellekte yükleyerek) tek dosyaya yazar (varsayılan captures/host.js).",
    inputSchema: { out: z.string().optional().describe('Dosya yolu (varsayılan <repo>/captures/host.js)') },
  },
  wrap(async ({ out }) => {
    await ensureFlowPage();
    const r = await bridge('source', {}, 120000);
    const file = out || path.join(REPO_DIR, 'captures', 'host.js');
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, r.source);
    return { file, bytes: r.length, page: r.url.replace(/[0-9a-f-]{36}/g, '<id>') };
  }),
);

server.registerTool(
  'flow_request',
  {
    title: 'Ham flow-sdk isteği (kaçış kapısı)',
    description: 'Yalnız açık bir Flow aracı sekmesi varsa ham FLOW_* SDK isteği gönderir. Normal işler için diğer doğrudan araçları kullan.',
    inputSchema: {
      type: z.string().regex(/^FLOW_[A-Z_]+$/),
      payload: z.record(z.string(), z.any()).optional(),
      timeout_ms: z.number().optional(),
    },
  },
  wrap(async (a) => {
    const r = await bridge('call', { type: a.type, payload: a.payload || {} }, a.timeout_ms || 120000);
    return JSON.parse(JSON.stringify(r ?? null, (k, v) => (typeof v === 'string' && v.length > 2000 ? `${v.slice(0, 200)}…(${v.length} karakter)` : v)));
  }),
);

// ---------------------------------------------------------------- main

await connectTransport();
await server.connect(new StdioServerTransport());
process.stdin.on('end', () => process.exit(0));
process.stdin.on('close', () => process.exit(0));
log(`MCP ready (${mode}), output: ${OUT_DIR}`);
