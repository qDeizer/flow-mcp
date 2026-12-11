// Flow MCP Bridge — runs in the page's MAIN world on flow.google.com at document_start.
//
// Flow tools (applets) talk to the host page over a MessagePort using the
// flow-sdk protocol: the applet sends {type: 'FLOW_*', id, payload} and the
// host answers on the same port with {type: 'FLOW_RESPONSE', id, payload|error}.
// The host side sets `port1.onmessage = handler` where the handler checks for
// 'FLOW_CANCEL'. We remember that handler, feed it our own requests (ids in a
// high range that applets never reach) and catch the matching responses on
// port1.postMessage before they reach the applet. No DOM is touched.
(() => {
  if (window.__flowMcpBridge) return;

  const REQ_EVENT = 'flow-mcp:req';
  const RES_EVENT = 'flow-mcp:res';
  const ID_BASE = 1_500_000_000;

  const nativePost = MessagePort.prototype.postMessage;
  const onmessageDesc = Object.getOwnPropertyDescriptor(MessagePort.prototype, 'onmessage');
  const fnToString = Function.prototype.toString;

  /** @type {{port: MessagePort, handler: Function, at: number, url: string}[]} */
  const hostPorts = [];
  const pending = new Map();
  let nextId = ID_BASE;
  let lastCompile = null;

  function isAppletHostHandler(h) {
    try {
      return fnToString.call(h).includes('FLOW_CANCEL');
    } catch {
      return false;
    }
  }

  Object.defineProperty(MessagePort.prototype, 'onmessage', {
    configurable: true,
    enumerable: true,
    get() {
      return onmessageDesc.get.call(this);
    },
    set(h) {
      if (typeof h === 'function' && isAppletHostHandler(h)) {
        hostPorts.push({ port: this, handler: h, at: Date.now(), url: location.href });
        if (hostPorts.length > 8) hostPorts.shift();
      }
      return onmessageDesc.set.call(this, h);
    },
  });

  MessagePort.prototype.postMessage = function (data, ...rest) {
    try {
      if (data && typeof data === 'object') {
        if (data.type === 'compile' && Array.isArray(data.files)) {
          lastCompile = {
            url: location.href,
            entryPoint: data.entryPoint || 'App.tsx',
            files: data.files.map((f) => ({ path: f.path, content: f.content })),
            at: Date.now(),
          };
        } else if (typeof data.id === 'number' && pending.has(data.id)) {
          const p = pending.get(data.id);
          pending.delete(data.id);
          clearTimeout(p.timer);
          if (data.error !== undefined) p.reject(new Error(String(data.error)));
          else p.resolve(data.payload);
          return; // swallow: the applet never asked for this
        }
      }
    } catch {
      // never break the host
    }
    return nativePost.call(this, data, ...rest);
  };

  function activeHost() {
    return hostPorts.length ? hostPorts[hostPorts.length - 1] : null;
  }

  function runnerFramePresent() {
    return !!document.querySelector('iframe[src*="flow-applet-runner"]');
  }

  function call(type, payload, timeoutMs) {
    const host = activeHost();
    if (!host) {
      return Promise.reject(new Error('NO_APPLET: Flow sekmesinde açık bir araç (tool) yok.'));
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        try {
          host.handler.call(host.port, new MessageEvent('message', { data: { type: 'FLOW_CANCEL', id } }));
        } catch {}
        reject(new Error(`TIMEOUT: ${type} ${timeoutMs} ms içinde yanıt vermedi.`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        host.handler.call(host.port, new MessageEvent('message', { data: { type, id, payload: payload || {} } }));
      } catch (e) {
        clearTimeout(timer);
        pending.delete(id);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  // ---------------------------------------------------------------- deep layer
  // The SDK translator hardcodes imageResolution "1k" and count 1, and tags every
  // applet request with an applet-context field; the server caps tagged requests
  // at 1K. The deep layer finds the inner dispatcher by content signatures (string
  // literals and code shape in Flow's own JS, never minified names) and, for our
  // own request only, raises resolution / thinking / count and drops the applet
  // tag. If any signature is missing, the request goes through untouched (SDK path).
  const deep = { state: null, queue: [] };
  const VIDEO_RES = { '360p': 4, '720p': 1, '1080p': 2, '4k': 3 };

  async function loadFlowSource() {
    const urls = [...new Set(performance.getEntriesByType('resource').map((e) => e.name)
      .filter((u) => /gstatic\.com\/_\/mss\/boq-[^/]+\/_\/js\//.test(u)))];
    let src = '';
    for (const u of urls) {
      try { src += await fetch(u).then((r) => r.text()); } catch {}
    }
    return src;
  }

  function findNamespace() {
    for (const k of Object.keys(window)) {
      if (/^default_\w+Frontend$/.test(k) && window[k] && typeof window[k] === 'object') return window[k];
    }
    return null;
  }

  async function deepInit() {
    if (deep.state && deep.state.ok) return deep.state;
    const st = { ok: false, at: Date.now() };
    deep.state = st;
    try {
      const ns = findNamespace();
      if (!ns) throw new Error('namespace yok');
      const src = await loadFlowSource();
      if (!src) throw new Error('Flow kaynağı okunamadı');
      const m1 = src.match(/_\.([\w$]+)\([\w$]+\.[\w$]+,\{type:"generate_image",inputs:/);
      if (!m1 || typeof ns[m1[1]] !== 'function') throw new Error('dağıtıcı imzası bulunamadı');
      const m2 = src.match(/imageResolution:"1k",references:[\w$]+,count:1,submittedAt:new Date,destination:[^,]*?:void 0,([\w$]+):/);
      const m3 = src.match(/thinkingLevel:a\.([\w$]+)[,}]/);
      const idName = Object.keys(ns).find((k) => {
        try { const s = fnToString.call(ns[k]); return typeof ns[k] === 'function' && s.includes('return{seed:') && s.includes('id:yield'); } catch { return false; }
      });
      Object.assign(st, { dispatcher: m1[1], appletKey: m2 && m2[1], thinkKey: m3 && m3[1], idFn: idName || null });
      // Library: tile map accessor and single_tile field names, read from the
      // executor's own switch over "set_favorited" / "set_trashed" / … literals.
      const dfm = src.match(/\(b=b\.itemId\)\?\(a=a\.[\w$]+\.([\w$]+)\(\)\.get\(b\)\)/);
      const em = src.match(/find\(g=>g\.id===c\.([\w$]+)\),f=c\.([\w$]+);switch\(f\.type\)\{case "set_favorited":return [\w$]+\(a,b,e,f\.([\w$]+)\);case "set_trashed":return [\w$]+\(a,b,e,f\.([\w$]+),f\.([\w$]+),f\.([\w$]+)\);case "set_display_name":return [\w$]+\(a,b,e,f\.displayName\);[\s\S]{0,200}?case "set_parent_collection_id":return [\w$]+\(a,b,e,f\.([\w$]+)\)/);
      const ce = src.match(/\{oa:b,([\w$]+):c\.\1,displayName:c\.displayName,[\w$]+:c\.[\w$]+,[\w$]+:c\.[\w$]+,[\w$]+:c\.[\w$]+\}\);if\(c\.\1===2\)/);
      if (ce) st.entityKind = ce[1];
      const sc = src.match(/\.Fr\(`projects\/\$\{a\}`\);m=_\.[\w$]+\(m,2,b\.([\w$]+)\);m=_\.[\w$]+\(m,3,b\.([\w$]+)\)/);
      const as = src.match(/k=_\.[\w$]+\(k,1,b\);k=_\.[\w$]+\(k,2,c\.([\w$]+)\);k=_\.[\w$]+\(k,3,c\.([\w$]+)\);k=_\.[\w$]+\(k,4,c\.position\)/);
      const en = src.match(/var c=b\.oa,d=b\.mutation,e=d\.([\w$]+),f=d\.([\w$]+),[\s\S]{0,400}?d\.mediaId\);[\s\S]{0,120}?m=_\.[\w$]+\(m,10,d\.([\w$]+)\.seed\);m=_\.[\w$]+\(m,11,d\.([\w$]+)\.seed\)/);
      const so = src.match(/case "create_scene":return [\w$]+\(a,\[[\w$]+\(\{id:b\.([\w$]+)\.id,[\w$]+:b\.[\w$]+,aspectRatio:b\.aspectRatio,([\w$]+):b\.\2\}\)\]\)/);
      const kindFn = (k) => { const x = src.match(new RegExp('_\\.[\\w$]+\\([\\w$]+,_\\.([\\w$]+),"Tile is not a ' + k + ' tile"\\)')); return x && typeof ns[x[1]] === 'function' ? ns[x[1]] : null; };
      st.kindFns = { scene: kindFn('scene'), character: kindFn('character'), video: kindFn('video') };
      if (sc && so) st.scene = { workflows: sc[1], coll: sc[2], newId: so[1], at: so[2] };
      if (as) st.addScene = { scene: as[1], workflows: as[2] };
      const up = src.match(/([\w$]+)=function\(a\)\{return _\.zs\(\(\)=>\(\{mutationKey:\["UPSAMPLE_IMAGE"\]/);
      if (up) {
        const pm = src.match(new RegExp('this\\.([\\w$]+)=' + up[1].replace(/\$/g, '\\$') + '\\(this\\.[\\w$]+\\)'));
        if (pm) {
          const k = src.lastIndexOf('=class{constructor(){', pm.index);
          const cm = src.slice(Math.max(0, k - 16), k).match(/_\.([\w$]+)$/);
          if (cm && typeof ns[cm[1]] === 'function') st.upscale = { cls: ns[cm[1]], prop: pm[1] };
        }
      }
      const uvf = src.match(/([\w$]+)=function\(\)\{var a=_\.p\(_\.[\w$]+\),b=a\.[\w$]+\.Bc\(\);return\{[\w$]+:[\s\S]{0,120}?mutationKey:\["UPSAMPLE_VIDEO"\]/);
      if (uvf) {
        const pm = src.match(new RegExp('this\\.([\\w$]+)=' + uvf[1].replace(/\$/g, '\\$') + '\\(\\)'));
        if (pm) {
          const k = src.lastIndexOf('=class{constructor(){', pm.index);
          const cm = src.slice(Math.max(0, k - 16), k).match(/_\.([\w$]+)$/);
          if (cm && typeof ns[cm[1]] === 'function') st.upscaleVideo = { cls: ns[cm[1]], prop: pm[1] };
        }
      }
      const tr = src.match(/c=_\.[\w$]+\(a,b\.mediaId\);var d=c\.[\w$]+;b\.([\w$]+)!==void 0&&\(d=b\.\1===null\?void 0:b\.\1\);var e=c\.[\w$]+;b\.([\w$]+)!==void 0/);
      if (tr) st.trim = { start: tr[1], end: tr[2] };
      const th = src.match(/a\.([\w$]+)\.mutate\(\{type:"set_project_thumbnail",([\w$]+):\(f=[\w$]+\(b\)\)!=null\?f:"",([\w$]+):!1\}\)/);
      if (th) st.thumb = { store: th[1], media: th[2], flag: th[3] };
      const fr = src.match(/\{oa:c\.oa,([\w$]+):c\.\1,([\w$]+):c\.\2,[\w$]+:c\.([\w$]+)\.seed,[\w$]+:c\.([\w$]+)\.seed,([\w$]+):c\.\5,aspectRatio:c\.aspectRatio,fileName:c\.displayName\}/);
      if (fr) st.frame = { video: fr[1], at: fr[2], a: fr[3], b: fr[4], dims: fr[5] };
      const cr = src.match(/GN\(a,\{oa:b,workflowId:c\.workflowId,jc:new Date\}\);_\.yN\(a,b,c\);let d=\(yield a\.[\w$]+\.mf\(\{mediaId:c\.([\w$]+),[\w$]+:1,([\w$]+):c\.\2,[\w$]+:c\.([\w$]+)\.seed\}\)\)/);
      if (cr) st.crop = { media: cr[1], rect: cr[2], id: cr[3] };
      if (en) st.entityMedia = { entity: en[1], slot: en[2], a: en[3], b: en[4] };
      if (dfm && em) st.lib ={ df: dfm[1], id: em[1], sub: em[2], fav: em[3], trash: em[4], at: em[5], mode: em[6], coll: em[7] };
      let base = ns[m1[1]];
      deep.base = base.__flowMcpBase || base;
      if (!base.__flowMcp) {
        const newId = idName ? ns[idName] : null;
        deep.newId = newId;
        const wrapped = async function (a, b) {
          if (a && typeof a === 'object') deep.holder = a;
          try {
            const head = deep.queue[0];
            if (head && b && b.inputs && b.type === head.kind && Date.now() - head.at < 30000) {
              deep.queue.shift();
              applyUpgrade(st, head, b, newId);
              await head.extraPromise;
            }
          } catch (e) {
            deep.lastError = String(e);
          }
          return base.apply(this, arguments);
        };
        wrapped.__flowMcp = true;
        wrapped.__flowMcpBase = base;
        ns[m1[1]] = wrapped;
      }
      st.ok = true;
    } catch (e) {
      st.reason = String(e && e.message ? e.message : e);
    }
    return st;
  }

  function applyUpgrade(st, entry, b, newId) {
    const inp = b.inputs, up = entry.upgrade, applied = {};
    if (entry.kind === 'generate_image') {
      if (up.resolution) { inp.imageResolution = up.resolution; applied.resolution = up.resolution; }
      if (up.thinking && st.thinkKey) { inp[st.thinkKey] = up.thinking; applied.thinking = up.thinking; }
    } else if (up.resolution && VIDEO_RES[up.resolution] !== undefined) {
      inp.resolution = VIDEO_RES[up.resolution]; applied.resolution = up.resolution;
    }
    if (st.appletKey && st.appletKey in inp) { delete inp[st.appletKey]; applied.appletTagRemoved = true; }
    const n = Math.min(Math.max(up.count | 0, 1), 4);
    if (n > 1 && newId && Array.isArray(b.zp) && Array.isArray(b.pn)) {
      entry.extraPromise = (async () => {
        for (let i = 1; i < n; i++) {
          const m = await newId(), w = await newId();
          b.zp.push(m); b.pn.push(w); entry.extraMediaIds.push(m.id);
        }
        inp.count = n;
        applied.count = n;
      })();
    }
    entry.applied = applied;
  }

  async function callWithUpgrade(type, payload, timeoutMs, upgrade) {
    const kind = type === 'FLOW_GEN_IMAGE' ? 'generate_image' : type === 'FLOW_GEN_VIDEO' ? 'generate_videos' : null;
    // Install the dispatcher wrapper early so the store handle is captured by
    // any request (library ops need it); failures leave the SDK path untouched.
    const st = await deepInit().catch((e) => ({ ok: false, reason: String(e) }));
    if (!kind || !upgrade) return call(type, payload, timeoutMs);
    let entry = null;
    if (st.ok) {
      entry = { kind, upgrade, at: Date.now(), applied: null, extraMediaIds: [], extraPromise: null };
      deep.queue.push(entry);
    }
    try {
      const r = await call(type, payload, timeoutMs);
      if (entry) await entry.extraPromise;
      const report = st.ok
        ? { used: !!entry.applied, applied: entry.applied, extraMediaIds: entry.extraMediaIds }
        : { used: false, reason: st.reason };
      return Object.assign({}, r, { deep: report });
    } finally {
      if (entry) { const i = deep.queue.indexOf(entry); if (i >= 0) deep.queue.splice(i, 1); }
    }
  }

  // Library operations through the same store the UI uses. The store handle is
  // the dispatcher's first argument, so it is known after any applet request
  // that reaches the dispatcher (e.g. a generation in this page session).
  async function library(action, args = {}) {
    const st = await deepInit();
    if (!st.ok || !st.lib) throw new Error('DEEP_UNAVAILABLE: ' + (st.reason || 'kütüphane imzaları bulunamadı'));
    const H = deep.holder, K = st.lib;
    if (!H) throw new Error('NO_STORE: Bu sayfa oturumunda henüz bir üretim yapılmadı; önce bir görsel üret (0 kredi), sonra tekrar dene.');
    const map = H[K.df]();
    const kf = st.kindFns || {};
    const kindOf = (t) => { try { if (kf.scene && kf.scene(t)) return 'scene'; if (kf.character && kf.character(t)) return 'character'; } catch {} return 'collection'; };
    const view = (t) => ({
      id: t.id,
      name: t.displayName || '',
      mediaId: t.primaryMediaId || null,
      kind: t.primaryMediaId ? 'media' : kindOf(t),
      favorited: !!t[K.fav],
      trashed: !!t[K.trash],
      collectionId: t[K.coll] || null,
    });
    if (action === 'list') {
      let items = [...map.values()].map(view);
      if (!args.include_trashed) items = items.filter((x) => !x.trashed);
      if (args.query) items = items.filter((x) => x.name.toLowerCase().includes(String(args.query).toLowerCase()));
      return { count: items.length, items };
    }
    if (action === 'raw') {
      // Escape hatch: send a store mutation as-is. {"$date": "..."} becomes a Date.
      const revive = (v) => (v && typeof v === 'object' ? (v.$date !== undefined ? new Date(v.$date || Date.now()) : Array.isArray(v) ? v.map(revive) : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, revive(x)]))) : v);
      const r = await deep.base(H, revive(args.mutation));
      const slim = (x, d = 0) => (x == null || typeof x !== 'object' ? x : d > 2 ? '[…]' : x instanceof Date ? x.toISOString() : Array.isArray(x) ? x.slice(0, 10).map((y) => slim(y, d + 1)) : Object.fromEntries(Object.entries(x).filter(([, y]) => typeof y !== 'function').slice(0, 30).map(([k, y]) => [k, slim(y, d + 1)])));
      return { result: slim(r), keys: K };
    }
    if (action === 'create_character') {
      const st2 = deep.state;
      if (!st2.entityKind) throw new Error('DEEP_UNAVAILABLE: karakter imzası bulunamadı');
      const before = new Set(map.keys());
      const r = await deep.base(H, { type: 'create_entity', [st2.entityKind]: 1, displayName: String(args.name || 'Karakter') });
      const created = [...H[K.df]().values()].find((t) => !before.has(t.id));
      return { result: r && r.type, item: created ? view(created) : null };
    }
    const findTile = (ref) => map.get(ref) || [...map.values()].find((t) => t.primaryMediaId === ref || t.workflowId === ref || (ref && t.displayName === ref));
    const workflowsOf = (refs) => (refs || []).map((r) => {
      const t = findTile(r);
      if (!t || !t.workflowId) throw new Error('NOT_FOUND: medya ' + r);
      return t;
    });
    if (action === 'create_scene') {
      const S = deep.state.scene;
      if (!S) throw new Error('DEEP_UNAVAILABLE: sahne imzası bulunamadı');
      const tiles = workflowsOf(args.media_ids);
      const ratio = args.aspect_ratio === '9:16' ? 0.5625 : 16 / 9;
      const before = new Set(map.keys());
      if (!deep.newId) throw new Error('DEEP_UNAVAILABLE: kimlik üretici bulunamadı');
      const m = { type: 'create_scene', aspectRatio: ratio, [S.workflows]: tiles.map((t) => t.workflowId), [S.newId]: await deep.newId(), [S.at]: new Date() };
      if (args.collection_id) { const c = findTile(args.collection_id); if (c) m[S.coll] = c.id; }
      const r = await deep.base(H, m);
      const created = [...H[K.df]().values()].find((t) => !before.has(t.id));
      if (created && args.name) await deep.base(H, { type: 'single_tile', [K.id]: created.id, [K.sub]: { type: 'set_display_name', displayName: String(args.name) } });
      const fresh = created && H[K.df]().get(created.id);
      return { result: r && r.type, item: fresh ? Object.assign(view(fresh), { kind: 'scene' }) : null };
    }
    if (action === 'add_to_scene') {
      const A = deep.state.addScene;
      if (!A) throw new Error('DEEP_UNAVAILABLE: sahne imzası bulunamadı');
      const scene = findTile(args.id);
      if (!scene) throw new Error('NOT_FOUND: sahne ' + args.id);
      const tiles = workflowsOf(args.media_ids);
      const r = await deep.base(H, { type: 'add_workflows_to_scene', [A.scene]: scene.id, [A.workflows]: tiles.map((t) => t.workflowId), position: Number.isInteger(args.position) ? args.position : 0 });
      return { result: r && r.type };
    }
    if (action === 'add_character_reference') {
      const E = deep.state.entityMedia;
      if (!E || !deep.newId) throw new Error('DEEP_UNAVAILABLE: karakter referans imzası bulunamadı');
      const ch = findTile(args.id);
      if (!ch) throw new Error('NOT_FOUND: karakter ' + args.id);
      const media = findTile(args.media_id);
      const mediaId = media ? media.primaryMediaId : args.media_id;
      const [x, y] = [await deep.newId(), await deep.newId()];
      let done;
      const wf = new Promise((res, rej) => { done = { res, rej }; });
      const r = await deep.base(H, { type: 'copy_media_into_entity', [E.entity]: ch.id, [E.slot]: Number.isInteger(args.slot) ? args.slot : 0, mediaId, [E.a]: x, [E.b]: y, wf: { resolve: done.res, reject: done.rej } });
      return { result: r && r.type };
    }
    if (action === 'upscale') {
      const U = deep.state.upscale;
      if (!U) throw new Error('DEEP_UNAVAILABLE: yükseltme imzası bulunamadı');
      const injKey = Object.keys(H).find((k) => { try { return H[k] && typeof H[k].get === 'function' && H[k].get(H.constructor) === H; } catch { return false; } });
      const t = findTile(args.id);
      const mediaId = t ? t.primaryMediaId : args.id;
      const io = args.resolution === '4k' ? 2 : 1;
      let r;
      try {
        r = await H[injKey].get(U.cls)[U.prop].mf({ mediaId, Io: io, oa: location.pathname.split('/')[2] });
      } catch (e) {
        const detail = JSON.stringify(e && (e.status || e.details || e.cause) || '').slice(0, 300);
        if (/ACCESS_DENIED/.test(detail)) throw new Error(`UPSCALE_DENIED: ${args.resolution || '2k'} yükseltme bu abonelikte kapalı (Flow: MODEL_ACCESS_DENIED).`);
        throw new Error('UPSCALE: ' + String(e) + ' ' + detail);
      }
      let b64 = null;
      const w = (x, d) => { if (b64 || d > 8 || x == null) return; if (typeof x === 'string') { if (/^(\/9j\/|iVBOR|UklGR)/.test(x)) b64 = x; return; } if (typeof x === 'object') for (const v of Object.values(x)) if (typeof v !== 'function') w(v, d + 1); };
      w(r, 0);
      if (!b64) throw new Error('UPSCALE: yanıtta görsel yok');
      return { mediaId, resolution: args.resolution || '2k', base64: b64 };
    }
    if (action === 'upscale_video') {
      // Same request Flow's grid page builds (Tid): the UPSAMPLE_VIDEO mutation of
      // the upsample service. Flow charges credits for it.
      const V = deep.state.upscaleVideo;
      if (!V) throw new Error('DEEP_UNAVAILABLE: video yükseltme imzası bulunamadı');
      const injKey = Object.keys(H).find((k) => { try { return H[k] && typeof H[k].get === 'function' && H[k].get(H.constructor) === H; } catch { return false; } });
      const svc = H[injKey].get(V.cls);
      const t = findTile(args.id);
      if (!t || !t.primaryMediaId) throw new Error('NOT_FOUND: video ' + args.id);
      const io = { '1080p': 2, '4k': 3 }[args.resolution || '1080p'];
      if (!io) throw new Error('resolution 1080p ya da 4k olmalı');
      let res;
      try {
        res = await svc[V.prop].mutation.mf({
          oa: location.pathname.split('/')[2], mC: t.primaryMediaId, Io: io,
          aspectRatio: t.aspectRatio && t.aspectRatio < 1 ? 1 : 2,
          destination: t.workflowId ? { workflowId: t.workflowId } : undefined,
          nR: String(Math.floor(Math.random() * 2147483647)),
        });
      } catch (e) {
        const detail = JSON.stringify(e && (e.status || e.details || e.cause) || '').slice(0, 300);
        if (/ACCESS_DENIED/.test(detail)) throw new Error(`UPSCALE_DENIED: ${args.resolution || '1080p'} video yükseltme bu abonelikte kapalı.`);
        throw new Error('UPSCALE_VIDEO: ' + String(e) + ' ' + detail);
      }
      const ids = new Set();
      const walk = (x, d) => { if (!x || typeof x !== 'object' || d > 4) return; if (typeof x.getName === 'function') { try { const n = x.getName(); if (n) ids.add(String(n).replace(/^media\//, '')); } catch {} } for (const v of Object.values(x)) if (v && typeof v === 'object') walk(v, d + 1); };
      walk(res, 0);
      return { sourceMediaId: t.primaryMediaId, resolution: args.resolution || '1080p', outputs: [...ids].map((mediaId) => ({ mediaId })) };
    }
    if (action === 'trim_video') {
      const T = deep.state.trim;
      if (!T) throw new Error('DEEP_UNAVAILABLE: kesme imzası bulunamadı');
      const t = findTile(args.id);
      if (!t || !t.primaryMediaId) throw new Error('NOT_FOUND: video ' + args.id);
      const sub = { type: 'set_video_trim_seconds', mediaId: t.primaryMediaId, [T.start]: args.start == null ? null : Number(args.start), [T.end]: args.end == null ? null : Number(args.end), source: 'media_upload' };
      const r = await deep.base(H, { type: 'single_tile', [K.id]: t.id, [K.sub]: sub });
      return { result: r && r.type };
    }
    if (action === 'crop') {
      const C = deep.state.crop;
      if (!C || !deep.newId) throw new Error('DEEP_UNAVAILABLE: kırpma imzası bulunamadı');
      const t = findTile(args.id);
      if (!t || !t.primaryMediaId || !t.workflowId) throw new Error('NOT_FOUND: görsel ' + args.id);
      const rect = { top: +args.top || 0, left: +args.left || 0, bottom: args.bottom == null ? 1 : +args.bottom, right: args.right == null ? 1 : +args.right };
      let done; const wf = new Promise((res, rej) => { done = { resolve: res, reject: rej }; });
      await deep.base(H, { type: 'crop_image', workflowId: t.workflowId, [C.media]: t.primaryMediaId, [C.rect]: rect, [C.id]: await deep.newId(), wf: done });
      const tile = await Promise.race([wf, new Promise((_, rej) => setTimeout(() => rej(new Error('CROP: zaman aşımı')), 90000))]);
      const after = H[K.df]().get(t.id);
      return { result: 'crop_image', item: after ? view(after) : null, newMediaId: (tile && (tile.id || tile.primaryMediaId)) || null };
    }
    if (action === 'save_frame') {
      const F = deep.state.frame;
      if (!F || !deep.newId) throw new Error('DEEP_UNAVAILABLE: kare imzası bulunamadı');
      const t = findTile(args.id);
      if (!t || !t.primaryMediaId) throw new Error('NOT_FOUND: video ' + args.id);
      let done; const fp = new Promise((res, rej) => { done = { resolve: res, reject: rej }; });
      await deep.base(H, { type: 'save_video_frame', oa: location.pathname.split('/')[2], [F.video]: t.primaryMediaId, [F.at]: Math.max(0, +args.seconds || 0), [F.a]: await deep.newId(), [F.b]: await deep.newId(), [F.dims]: { width: 1280, height: 720 }, aspectRatio: t.aspectRatio, displayName: String(args.name || (t.displayName || 'kare') + ' @' + (+args.seconds || 0) + 's'), Fp: done });
      const tile = await Promise.race([fp, new Promise((_, rej) => setTimeout(() => rej(new Error('FRAME: zaman aşımı')), 90000))]);
      return { result: 'save_video_frame', item: tile ? view(tile) : null };
    }
    if (action === 'set_project_cover') {
      const C = deep.state.thumb;
      if (!C || !H[C.store]) throw new Error('DEEP_UNAVAILABLE: kapak imzası bulunamadı');
      const t = findTile(args.id);
      if (!t || !t.primaryMediaId) throw new Error('NOT_FOUND: medya ' + args.id);
      const r = await H[C.store].mutate({ type: 'set_project_thumbnail', [C.media]: t.primaryMediaId, [C.flag]: true });
      return { result: r && r.type ? r.type : 'ok' };
    }
    const resolve = (ref) => map.get(ref) || [...map.values()].find((t) => t.primaryMediaId === ref || String(t.primaryMediaId || '').endsWith(ref));
    const tile = resolve(args.id);
    if (!tile) throw new Error('NOT_FOUND: ' + args.id);
    let sub;
    if (action === 'rename') sub = { type: 'set_display_name', displayName: String(args.name || '') };
    else if (action === 'favorite') sub = { type: 'set_favorited', [K.fav]: args.value !== false };
    else if (action === 'trash') sub = { type: 'set_trashed', [K.trash]: true, [K.at]: new Date(), [K.mode]: { mode: 'root' } };
    else if (action === 'restore') sub = { type: 'set_trashed', [K.trash]: false, [K.at]: new Date() };
    else if (action === 'move') {
      let target = args.collection_id || '';
      if (target) {
        const c = map.get(target) || [...map.values()].find((t) => !t.primaryMediaId && t.displayName === target);
        if (!c) throw new Error('NOT_FOUND: koleksiyon ' + target);
        target = c.id;
      }
      sub = { type: 'set_parent_collection_id', [K.coll]: target };
    } else throw new Error('unknown library action ' + action);
    const r = await deep.base(H, { type: 'single_tile', [K.id]: tile.id, [K.sub]: sub });
    const after = H[K.df]().get(tile.id);
    return { result: r && r.type, item: after ? view(after) : null };
  }

  // Flow agent: the chat service is reached through the root injector that the
  // store holder keeps (the own property p with p.get(holder.constructor) === holder).
  // Functions are located by signatures in Flow's JS; the reply is read
  // structurally from the session state ({text} = answer, [{text}] = thoughts).
  const agentState = { sig: null };
  async function agentSig() {
    if (agentState.sig) return agentState.sig;
    const st = await deepInit();
    if (!st.ok) throw new Error('DEEP_UNAVAILABLE: ' + st.reason);
    const H = deep.holder;
    if (!H) throw new Error('NO_STORE: Bu sayfa oturumunda henüz bir üretim yapılmadı; önce bir görsel üret (0 kredi), sonra tekrar dene.');
    const ns = findNamespace();
    const src = await loadFlowSource();
    const pick = (re) => { const m = src.match(re); return m && typeof ns[m[1]] === 'function' ? ns[m[1]] : null; };
    const register = pick(/k&&!F&&_\.([\w$]+)\(b,c,f\)/);
    const toContent = pick(/sendMessage\(Object\.assign\(\{\},\{oa:b,Db:d,Of:_\.([\w$]+)\(e\),Pp:g\}/);
    const toPrompt = pick(/Pc:_\.([\w$]+)\(c\),aspectRatio:f,imageModelFamilyId/);
    const Cls = Object.values(ns).find((v) => typeof v === 'function' && v.prototype && typeof v.prototype.sendMessage === 'function' && fnToString.call(v.prototype.sendMessage).includes('"CREATION_AGENT_SESSION"'));
    const injKey = Object.keys(H).find((k) => { try { return H[k] && typeof H[k].get === 'function' && H[k].get(H.constructor) === H; } catch { return false; } });
    if (!register || !toContent || !toPrompt || !Cls || !injKey || !deep.newId) throw new Error('DEEP_UNAVAILABLE: ajan imzaları eksik');
    const service = H[injKey].get(Cls);
    // the session-state store: an own object of the service with ha() returning a Map
    const storeKey = Object.keys(service).find((k) => { try { const v = service[k]; if (!v || typeof v.ha !== 'function' || typeof v.reset !== 'function') return false; const m = v.ha(); return !!m && typeof m.get === 'function'; } catch { return false; } });
    if (!storeKey) throw new Error('DEEP_UNAVAILABLE: ajan durum deposu bulunamadı');
    agentState.sig = { service, register, toContent, toPrompt, store: service[storeKey] };
    return agentState.sig;
  }

  function readTurn(turn) {
    const out = { answer: '', thoughts: [], error: turn && turn.errorMessage ? String(turn.errorMessage) : null };
    const reply = turn && Object.values(turn).find((v) => v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).some((x) => x && typeof x === 'object' && typeof x.text === 'string'));
    if (reply) {
      for (const v of Object.values(reply)) {
        if (Array.isArray(v)) v.forEach((x) => x && typeof x.text === 'string' && out.thoughts.push(x.text));
        else if (v && typeof v === 'object' && typeof v.text === 'string') out.answer += v.text;
      }
    }
    return out;
  }

  // Project items as agent attachments, the same entries the prompt box sends:
  // {mediaType:'IMAGE'|'VIDEO', mediaId} or {mediaType:'CHARACTER', nc:<character tile id>}.
  function agentAttachments(refs) {
    if (!refs || !refs.length) return [];
    const H = deep.holder, K = deep.state.lib, kf = deep.state.kindFns || {};
    if (!H || !K) throw new Error('NO_STORE: ek göndermek için bu sayfa oturumunda önce bir üretim yapılmalı (görsel 0 kredi).');
    const map = H[K.df]();
    return refs.map((ref) => {
      const t = map.get(ref) || [...map.values()].find((x) => x.primaryMediaId === ref || x.workflowId === ref || x.displayName === ref);
      if (!t) throw new Error('NOT_FOUND: ek ' + ref);
      if (kf.character && kf.character(t)) return { mediaType: 'CHARACTER', nc: t.id };
      if (!t.primaryMediaId) throw new Error('UNSUPPORTED: ' + ref + ' görsel, video ya da karakter değil');
      return { mediaType: kf.video && kf.video(t) ? 'VIDEO' : 'IMAGE', mediaId: t.primaryMediaId };
    });
  }

  async function agentAsk({ prompt, session_id, attachments, timeout_ms = 180000 }) {
    const S = await agentSig();
    const kc = agentAttachments(attachments);
    const projectId = location.pathname.split('/')[2];
    let sid = session_id;
    if (!sid) { sid = (await deep.newId()).id; S.register(S.service, sid, projectId); }
    const before = S.store.ha().get(sid);
    const turnIndex = before && Array.isArray(before[Object.keys(before).find((k) => Array.isArray(before[k]))]) ? before[Object.keys(before).find((k) => Array.isArray(before[k]))].length : 0;
    let sendErr = null;
    S.service.sendMessage({ oa: projectId, Db: sid, Of: S.toContent({ Pc: S.toPrompt(String(prompt)), kc }), Af: 'CHAT_PAGE', Tq: turnIndex }).catch((e) => { sendErr = String(e); });
    const t0 = Date.now();
    let last = '', stableSince = Date.now(), turn = null;
    while (Date.now() - t0 < timeout_ms) {
      await new Promise((r) => setTimeout(r, 1000));
      if (sendErr) throw new Error('AGENT: ' + sendErr);
      const st = S.store.ha().get(sid);
      const arr = st && st[Object.keys(st).find((k) => Array.isArray(st[k]))];
      turn = arr && arr[turnIndex];
      if (!turn) continue;
      const r = readTurn(turn);
      if (r.error) return { session_id: sid, turn: turnIndex, ...r };
      const sig = r.answer + '|' + r.thoughts.length;
      if (sig !== last) { last = sig; stableSince = Date.now(); }
      else if (r.answer && Date.now() - stableSince > 6000) return { session_id: sid, turn: turnIndex, ...r };
    }
    return { session_id: sid, turn: turnIndex, ...readTurn(turn), timedOut: true };
  }

  function status() {
    const host = activeHost();
    return {
      url: location.href,
      hasApplet: !!host,
      appletUrl: host ? host.url : null,
      appletAgeMs: host ? Date.now() - host.at : null,
      runnerFramePresent: runnerFramePresent(),
      compileAvailable: !!lastCompile,
      compileUrl: lastCompile ? lastCompile.url : null,
      pending: pending.size,
      visible: document.visibilityState,
    };
  }

  function reply(rid, ok, value) {
    const msg = ok ? { rid, ok: true, result: value } : { rid, ok: false, error: String(value && value.message ? value.message : value) };
    document.dispatchEvent(new CustomEvent(RES_EVENT, { detail: JSON.stringify(msg) }));
  }

  document.addEventListener(REQ_EVENT, (e) => {
    let msg;
    try {
      msg = JSON.parse(e.detail);
    } catch {
      return;
    }
    const { rid, op } = msg;
    if (op === 'status') return reply(rid, true, status());
    if (op === 'getCompile') return reply(rid, true, lastCompile);
    if (op === 'agent') {
      agentAsk(msg.payload || {}).then((r) => reply(rid, true, r), (err) => reply(rid, false, err));
      return;
    }
    if (op === 'library') {
      library(msg.type, msg.payload).then((r) => reply(rid, true, r), (err) => reply(rid, false, err));
      return;
    }
    if (op === 'deepStatus') {
      deepInit().then((st) => reply(rid, true, Object.assign({}, st, { lastError: deep.lastError || null })), (err) => reply(rid, false, err));
      return;
    }
    if (op === 'call') {
      callWithUpgrade(msg.type, msg.payload, msg.timeoutMs || 300000, msg.upgrade).then(
        (r) => reply(rid, true, r),
        (err) => reply(rid, false, err),
      );
      return;
    }
    reply(rid, false, new Error('unknown op ' + op));
  });

  Object.defineProperty(window, '__flowMcpBridge', { value: { status }, enumerable: false });
})();
