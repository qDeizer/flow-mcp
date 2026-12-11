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

  // ------------------------------------------------------------ root injector
  // Flow builds its services through Angular's inject function, assigned on the
  // shared namespace object while the page loads. Hooking that one property at
  // document_start lets us see services as they are created and keep the
  // environment injector, so account, credits, projects and the media store are
  // reachable on any Flow page without a generation first. The property name is
  // discovered by content signature (deepInit) and cached; the function is also
  // shape-checked before it is wrapped. A wrong or stale name only means no
  // capture: the dispatcher fallback (first generation) still works.
  const INJ = { name: 'p', env: null, via: null, byToken: new Map() };
  try { INJ.name = localStorage.getItem('flowMcp.injectName') || 'p'; } catch {}
  const INJECT_SHAPE = /^function\s*\(a,b\)\s*\{return [\w$]+\(a,[\w$]+\(b\)\)\}$/;
  const isEnvInjector = (x) => !!x && typeof x === 'object' && typeof x.get === 'function' && x.scopes instanceof Set;
  function toEnvInjector(x, depth = 0) {
    if (!x || typeof x !== 'object' || depth > 3) return null;
    if (isEnvInjector(x)) return x;
    for (const v of Array.isArray(x) ? x : Object.values(x)) {
      if (v && typeof v === 'object' && (typeof v.get === 'function' || Array.isArray(v))) {
        const e = toEnvInjector(v, depth + 1);
        if (e) return e;
      }
    }
    return null;
  }
  function rootOf(env) {
    let e = env;
    while (e && !e.scopes.has('root') && isEnvInjector(e.parent)) e = e.parent;
    return e && e.scopes.has('root') ? e : env;
  }
  function captureInjector(r) {
    if (INJ.env || !r || typeof r !== 'object') return;
    if (isEnvInjector(r)) { INJ.env = rootOf(r); INJ.via = 'inject'; return; }
    for (const k of Object.keys(r)) {
      const v = r[k];
      if (v && v !== r && typeof v === 'object' && typeof v.get === 'function') {
        try {
          if (v.get(r.constructor) === r) { const e = toEnvInjector(v); if (e) { INJ.env = rootOf(e); INJ.via = 'service'; return; } }
        } catch {}
      }
    }
  }
  function hookNamespace(obj) {
    if (!obj || typeof obj !== 'object' || obj.__flowMcpHooked) return;
    Object.defineProperty(obj, '__flowMcpHooked', { value: true });
    let cur = obj[INJ.name];
    try {
      Object.defineProperty(obj, INJ.name, {
        configurable: true,
        enumerable: true,
        get() { return cur; },
        set(f) {
          if (typeof f === 'function' && !f.__flowMcp && INJECT_SHAPE.test(fnToString.call(f))) {
            const orig = f;
            cur = function (a, b) {
              const r = orig.call(this, a, b);
              if (!INJ.env) captureInjector(r);
              // First instance per class token: component-scoped services (e.g. the
              // project media store) are not reachable from the root injector.
              if (typeof a === 'function' && r && typeof r === 'object' && !INJ.byToken.has(a)) INJ.byToken.set(a, r);
              return r;
            };
            cur.__flowMcp = true;
          } else cur = f;
        },
      });
    } catch {}
  }
  (() => {
    const NS = 'default_AiSandboxAngularFrontend';
    if (window[NS]) return hookNamespace(window[NS]);
    let held;
    try {
      Object.defineProperty(window, NS, {
        configurable: true,
        enumerable: true,
        get() { return held; },
        set(v) {
          held = v;
          hookNamespace(v);
          Object.defineProperty(window, NS, { value: v, writable: true, configurable: true, enumerable: true });
        },
      });
    } catch {}
  })();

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
    // Re-run when the generation module was not loaded yet (e.g. first seen on the home page).
    if (deep.state && deep.state.ok && (deep.state.gen || Date.now() - deep.state.at < 3000)) return deep.state;
    const st = { ok: false, gen: false, at: Date.now() };
    deep.state = st;
    try {
      const ns = findNamespace();
      if (!ns) throw new Error('namespace yok');
      const src = await loadFlowSource();
      if (!src) throw new Error('Flow kaynağı okunamadı');
      const m1 = src.match(/_\.([\w$]+)\([\w$]+\.[\w$]+,\{type:"generate_image",inputs:/);
      // The generation dispatcher lives in the project/tool module; the home page
      // does not load it. Account, credits and projects work without it.
      st.gen = !!(m1 && typeof ns[m1[1]] === 'function');
      if (!st.gen) st.genReason = 'dağıtıcı imzası bulunamadı (bu sayfada üretim modülü yüklenmemiş)';
      const m2 = src.match(/imageResolution:"1k",references:[\w$]+,count:1,submittedAt:new Date,destination:[^,]*?:void 0,([\w$]+):/);
      const m3 = src.match(/thinkingLevel:a\.([\w$]+)[,}]/);
      const idName = Object.keys(ns).find((k) => {
        try { const s = fnToString.call(ns[k]); return typeof ns[k] === 'function' && s.includes('return{seed:') && s.includes('id:yield'); } catch { return false; }
      });
      Object.assign(st, { dispatcher: m1 ? m1[1] : null, appletKey: m2 && m2[1], thinkKey: m3 && m3[1], idFn: idName || null });
      // Library: tile map accessor and single_tile field names, read from the
      // executor's own switch over "set_favorited" / "set_trashed" / … literals.
      const dfm = src.match(/\(b=b\.itemId\)\?\(a=a\.[\w$]+\.([\w$]+)\(\)\.get\(b\)\)/);
      const em = src.match(/find\(g=>g\.id===c\.([\w$]+)\),f=c\.([\w$]+);switch\(f\.type\)\{case "set_favorited":return [\w$]+\(a,b,e,f\.([\w$]+)\);case "set_trashed":return [\w$]+\(a,b,e,f\.([\w$]+),f\.([\w$]+),f\.([\w$]+)\);case "set_display_name":return [\w$]+\(a,b,e,f\.displayName\);[\s\S]{0,200}?case "set_parent_collection_id":return [\w$]+\(a,b,e,f\.([\w$]+)\)/);
      const ce = src.match(/\{oa:b,([\w$]+):c\.\1,displayName:c\.displayName,[\w$]+:c\.[\w$]+,[\w$]+:c\.[\w$]+,[\w$]+:c\.[\w$]+\}\);if\(c\.\1===2\)/);
      if (ce) st.entityKind = ce[1];
      const sc = src.match(/\.[\w$]+\(`projects\/\$\{a\}`\);m=_\.[\w$]+\(m,2,b\.([\w$]+)\);m=_\.[\w$]+\(m,3,b\.([\w$]+)\)/);
      const as = src.match(/k=_\.[\w$]+\(k,1,b\);k=_\.[\w$]+\(k,2,c\.([\w$]+)\);k=_\.[\w$]+\(k,3,c\.([\w$]+)\);k=_\.[\w$]+\(k,4,c\.position\)/);
      const en = src.match(/var c=b\.oa,d=b\.mutation,e=d\.([\w$]+),f=d\.([\w$]+),[\s\S]{0,400}?d\.mediaId\);[\s\S]{0,120}?m=_\.[\w$]+\(m,10,d\.([\w$]+)\.seed\);m=_\.[\w$]+\(m,11,d\.([\w$]+)\.seed\)/);
      const so = src.match(/case "create_scene":return [\w$]+\(a,\[[\w$]+\(\{id:b\.([\w$]+)\.id,[\w$]+:b\.[\w$]+,aspectRatio:b\.aspectRatio,([\w$]+):b\.\2\}\)\]\)/);
      const kindFn = (k) => { const x = src.match(new RegExp('_\\.[\\w$]+\\([\\w$]+,_\\.([\\w$]+),"Tile is not a ' + k + ' tile"\\)')); return x && typeof ns[x[1]] === 'function' ? ns[x[1]] : null; };
      st.kindFns = { scene: kindFn('scene'), character: kindFn('character'), video: kindFn('video') };
      if (sc && so) st.scene = { workflows: sc[1], coll: sc[2], newId: so[1], at: so[2] };
      if (as) st.addScene = { scene: as[1], workflows: as[2] };
      const up = src.match(/([\w$]+)=function\(a\)\{return _\.[\w$]+\(\(\)=>\(\{mutationKey:\["UPSAMPLE_IMAGE"\]/);
      if (up) {
        const pm = src.match(new RegExp('this\\.([\\w$]+)=' + up[1].replace(/\$/g, '\\$') + '\\(this\\.[\\w$]+\\)'));
        if (pm) {
          const k = src.lastIndexOf('=class{constructor(){', pm.index);
          const cm = src.slice(Math.max(0, k - 16), k).match(/_\.([\w$]+)$/);
          if (cm && typeof ns[cm[1]] === 'function') st.upscale = { cls: ns[cm[1]], prop: pm[1] };
        }
      }
      const uvf = src.match(/([\w$]+)=function\(\)\{var a=_\.[\w$]+\(_\.[\w$]+\),b=a\.[\w$]+\.[\w$]+\(\);return\{[\w$]+:[\s\S]{0,120}?mutationKey:\["UPSAMPLE_VIDEO"\]/);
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
      const cr = src.match(/[\w$]+\(a,\{oa:b,workflowId:c\.workflowId,[\w$]+:new Date\}\);_\.[\w$]+\(a,b,c\);let d=\(yield a\.[\w$]+\.mf\(\{mediaId:c\.([\w$]+),[\w$]+:1,([\w$]+):c\.\2,[\w$]+:c\.([\w$]+)\.seed\}\)\)/);
      if (cr) st.crop = { media: cr[1], rect: cr[2], id: cr[3] };
      if (en) st.entityMedia = { entity: en[1], slot: en[2], a: en[3], b: en[4] };
      if (dfm && em) st.lib ={ df: dfm[1], id: em[1], sub: em[2], fav: em[3], trash: em[4], at: em[5], mode: em[6], coll: em[7] };
      let base = st.gen ? ns[m1[1]] : null;
      if (base) deep.base = base.__flowMcpBase || base;
      // Inject function name (cached for the next page load's early hook).
      const ij = src.match(/_\.([\w$]+)=function\(a,b\)\{return ([\w$]+)\(a,([\w$]+)\(b\)\)\};\3=function\(a\)\{return typeof a==="undefined"\|\|typeof a==="number"\?a:0\|\(a\.optional&&8\)/);
      if (ij) { st.injectName = ij[1]; try { localStorage.setItem('flowMcp.injectName', ij[1]); } catch {} }
      const INJN = (ij && ij[1]) || 'p';
      const injectedClass = (prop) => { const m = src.match(new RegExp('this\\.' + prop.replace(/\$/g, '\\$') + '=_\\.' + INJN.replace(/\$/g, '\\$') + '\\(_\\.([\\w$]+)\\)')); return m && typeof ns[m[1]] === 'function' ? ns[m[1]] : null; };
      const classAround = (marker) => { const i = src.indexOf(marker); if (i < 0) return null; const k = src.lastIndexOf('=class{constructor(){', i); const m = src.slice(Math.max(0, k - 24), k).match(/_\.([\w$]+)$/); return m && typeof ns[m[1]] === 'function' ? ns[m[1]] : null; };
      // Media store class: the first argument of the generate_image dispatch.
      const sp = src.match(/_\.[\w$]+\([\w$]+\.([\w$]+),\{type:"generate_image",inputs:/);
      st.storeClass = sp ? injectedClass(sp[1]) : null;
      // A service class whose own source carries the marker (class bodies include their constructor).
      const classWith = (marker) => Object.values(ns).find((v) => { try { if (typeof v !== 'function') return false; const t = fnToString.call(v); return t.startsWith('class') && t.includes(marker); } catch { return false; } }) || classAround(marker);
      st.creditsClass = classWith('queryKey:["CREDITS"]');
      st.profileClass = classWith('queryKey:["USER_PROFILE"]');
      // Projects: Flow's own query/mutation builders, read as plain options.
      const cp = src.match(/_\.([\w$]+)=function\(a\)\{return _\.([\w$]+)\(\(\)=>\(\{enabled:!0,mutationKey:\["CREATE_PROJECT"\]/);
      if (cp) {
        const owner = src.match(new RegExp('this\\.([\\w$]+)=_\\.[\\w$]+\\(_\\.([\\w$]+)\\);[^{}]{0,160}?this\\.[\\w$]+=_\\.' + cp[1].replace(/\$/g, '\\$') + '\\(this\\.\\1\\)'));
        if (owner && typeof ns[owner[2]] === 'function') st.projects = { create: cp[1], wrapMutation: cp[2], svc: ns[owner[2]] };
      }
      const pl = src.match(/_\.([\w$]+)=function\(a,b\)\{return\(\)=>\{var c=b\(\);return\{queryKey:c!==void 0\?\["PROJECTS",c\]:_\.[\w$]+,queryFn:\(\{([\w$]+):d\}\)=>/);
      if (pl && st.projects) Object.assign(st.projects, { list: pl[1], pageKey: pl[2] });
      const ap = src.match(/_\.([\w$]+)=function\(a\)\{return _\.([\w$]+)\(\(\)=>\(\{queryKey:\["APPLETS"\],staleTime:[\w.]+,queryFn:/);
      if (ap) {
        const owner = src.match(new RegExp('this\\.([\\w$]+)=_\\.[\\w$]+\\(_\\.([\\w$]+)\\);[\\s\\S]{0,600}?this\\.[\\w$]+=_\\.' + ap[1].replace(/\$/g, '\\$') + '\\(this\\.\\1\\)'));
        if (owner && typeof ns[owner[2]] === 'function') st.applets = { fn: ap[1], wrapQuery: ap[2], svc: ns[owner[2]] };
      }
      // Errors: failed-media builder (carries the reason code), code extractor,
      // code table and Flow's own message function.
      const fm = src.match(/_\.([\w$]+)\(\{mediaId:[\w$.]+,workflowId:[\w$]+,inputs:[\w$.]+,ng:_\.([\w$]+)\([\w$]+\)\}\)/);
      const yr = src.match(/_\.([\w$]+)=\{PUBLIC_ERROR_UNSPECIFIED:0,/);
      const di = src.match(/_\.([\w$]+)=function\(a,b,c\)\{return _\.[\w$]+\(\{[\w$]+:a,source:b,[\w$]+:c\}\)\.message\}/);
      const srcTok = src.match(/case "FLOW_GEN_IMAGE":case "FLOW_DECOMPOSE_IMAGE_LAYERS":case "FLOW_GENERATE_SVG_LAYERS":case "FLOW_GET_LAYERED_SVG":var v=_\.([\w$]+);break b;case "FLOW_GEN_VIDEO":case "FLOW_GEN_VIDEO_EXPERIMENTAL":v=_\.([\w$]+)/);
      st.errors = {
        table: yr && ns[yr[1]] && typeof ns[yr[1]] === 'object' ? ns[yr[1]] : null,
        message: di && typeof ns[di[1]] === 'function' ? ns[di[1]] : null,
        extract: fm && typeof ns[fm[2]] === 'function' ? ns[fm[2]] : null,
        imageSource: srcTok ? ns[srcTok[1]] : undefined,
        videoSource: srcTok ? ns[srcTok[2]] : undefined,
      };
      if (fm) installErrorHooks(ns, fm[1], fm[2]);
      if (base && !base.__flowMcp) {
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

  // ------------------------------------------------------------------ errors
  const errs = { failures: new Map(), recent: [] };
  function installErrorHooks(ns, failName, extractName) {
    const fb = ns[failName];
    if (typeof fb === 'function' && !fb.__flowMcp) {
      const w = function (a) {
        try { if (a && a.mediaId) { errs.failures.set(a.mediaId, { code: a.ng || null, at: Date.now() }); if (errs.failures.size > 200) errs.failures.delete(errs.failures.keys().next().value); } } catch {}
        return fb.apply(this, arguments);
      };
      w.__flowMcp = true;
      ns[failName] = w;
    }
    const xr = ns[extractName];
    if (typeof xr === 'function' && !xr.__flowMcp) {
      const w = function () {
        const r = xr.apply(this, arguments);
        try { if (typeof r === 'string' && r) { errs.recent.push({ code: r, at: Date.now() }); if (errs.recent.length > 50) errs.recent.shift(); } } catch {}
        return r;
      };
      w.__flowMcp = true;
      ns[extractName] = w;
    }
  }
  const CATEGORY_RULES = [
    ['quota', /QUOTA|CONCURRENT_LIMIT|CREDIT|PUBLISH_TIME_LIMIT/],
    ['plan', /MODEL_ACCESS_DENIED|ACCOUNT_INELIGIBLE|ROLE_NOT_GRANTED|ENTERPRISE_NOT_ENABLED|NOT_ALLOWLISTED|IAM_POLICY_DENIED|ADMIN_DISABLED/],
    ['account', /USER_BANNED|USER_MINOR|REGION_DISALLOWED|ACKNOWLEDGEMENT_REQUIRED/],
    ['policy', /SEXUAL|MINOR|PROMINENT_PEOPLE|_IP_|IP_FILTER|IP_INPUT|VIOLENCE|DANGER|UNSAFE|REPUTATIONAL|PHOTOREAL|AUDIO_FILTERED|SAFETY_FILTER|UNDERSPECIFIED_ANIMAL/],
    ['busy', /TRAFFIC|OVERLOADED|THROTTLED|UNUSUAL_ACTIVITY|SERVICE_UNAVAILABLE|APP_UNAVAILABLE|ALREADY_IN_PROGRESS|TIMED_OUT/],
    ['input', /TOO_LARGE|TOO_SMALL|TOO_LONG|FILE_FORMAT|NON_ENGLISH|UNSUPPORTED|COLLECTION_|HANDLE_|SPEECH_EDIT|VIDEO_EDIT/],
  ];
  function explainCode(code, type) {
    const E = (deep.state && deep.state.errors) || {};
    const c = String(code || '');
    const category = (CATEGORY_RULES.find(([, re]) => re.test(c)) || ['other'])[0];
    let message = null;
    try {
      const n = E.table && E.table[c];
      const source = /VIDEO/.test(type || '') ? E.videoSource : E.imageSource;
      if (E.message && typeof n === 'number' && n > 0) message = E.message(n, source);
    } catch {}
    return { code: c || null, category, message };
  }
  function errorCatalog() {
    const E = (deep.state && deep.state.errors) || {};
    if (!E.table) return null;
    return Object.keys(E.table).filter((k) => E.table[k] > 0).map((k) => explainCode(k, 'FLOW_GEN_IMAGE'));
  }
  /** Turn a bridge error into a typed one when Flow recorded a reason code for it. */
  function decorateError(err, type, payload) {
    const text = String(err && err.message ? err.message : err);
    if (text.startsWith('FLOW_ERROR ')) return err;
    let code = null;
    const mid = payload && payload.mediaId;
    if (mid && errs.failures.has(mid)) code = errs.failures.get(mid).code;
    if (!code) { const r = errs.recent.filter((x) => Date.now() - x.at < 8000 && /^PUBLIC_ERROR_/.test(x.code)).pop(); if (r) code = r.code; }
    if (!code) {
      // Flow already turned the code into its message: map it back.
      const cat = errorCatalog() || [];
      const hit = cat.find((x) => x.message && x.message === text.replace(/^Error:\s*/, ''));
      if (hit) code = hit.code;
    }
    if (!code && mid && errs.failures.has(mid)) return new Error('FLOW_ERROR ' + JSON.stringify({ code: null, category: 'failed', message: 'Flow bu üretimi başarısız olarak işaretledi (neden kodu yok).', mediaId: mid }));
    if (!code) return err;
    const ex = explainCode(code, type);
    if (!ex.message) ex.message = text;
    if (mid) ex.mediaId = mid;
    return new Error('FLOW_ERROR ' + JSON.stringify(ex));
  }

  /** A typed error from an exception thrown by one of Flow's own services. */
  function typedFrom(e, type, extra) {
    const E = (deep.state && deep.state.errors) || {};
    let code = null;
    try { code = E.extract ? E.extract(e) : null; } catch {}
    if (!code) return e instanceof Error ? e : new Error(String(e));
    const ex = Object.assign(explainCode(code, type), extra || {});
    if (!ex.message) ex.message = String(e && e.message || e);
    return new Error('FLOW_ERROR ' + JSON.stringify(ex));
  }

  // ---------------------------------------------------------- services (DI)
  function envInjector() {
    if (INJ.env) return INJ.env;
    const H = deep.holder;
    if (H) {
      for (const k of Object.keys(H)) {
        const v = H[k];
        try { if (v && typeof v.get === 'function' && v.get(H.constructor) === H) { const e = toEnvInjector(v); if (e) { INJ.env = rootOf(e); INJ.via = 'store'; break; } } } catch {}
      }
    }
    return INJ.env;
  }
  async function service(cls, what) {
    const st = await deepInit();
    const env = envInjector();
    if (!env) throw new Error('NO_INJECTOR: Flow servislerine ulaşılamadı; Flow sekmesini yenile (flow_reload_extension) ya da bir üretim yap.');
    if (!cls) throw new Error('DEEP_UNAVAILABLE: ' + what + ' imzası bulunamadı' + (st.reason ? ' (' + st.reason + ')' : ''));
    return env.get(cls);
  }
  /** Run one of Flow's query/mutation builders and keep its plain options (no injection context needed). */
  function builderOptions(ns, builder, wrapper, svc, arg) {
    if (wrapper === '__none__') { const f = ns[builder](svc, arg); return typeof f === 'function' ? f() : f; }
    const orig = ns[wrapper];
    ns[wrapper] = (f) => f;
    try {
      const f = arg === undefined ? ns[builder](svc) : ns[builder](svc, arg);
      return typeof f === 'function' ? f() : f;
    } finally {
      ns[wrapper] = orig;
    }
  }
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  function protoStrings(msg) {
    const out = [];
    if (!msg || typeof msg !== 'object') return out;
    for (let o = Object.getPrototypeOf(msg); o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
      for (const k of Object.getOwnPropertyNames(o)) {
        if (k === 'constructor' || k === 'toString') continue;
        try { const v = o[k]; if (typeof v === 'function' && v.length === 0) { const x = v.call(msg); if (typeof x === 'string' && x) out.push(x); } } catch {}
      }
    }
    return out;
  }
  const protoId = (msg) => {
    for (const s of protoStrings(msg)) {
      if (UUID.test(s)) return s;
      const m = s.match(/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/);
      if (m) return m[1];
    }
    return null;
  };
  function protoTitle(msg) {
    const cand = protoStrings(msg).filter((s) => !UUID.test(s) && !/^https?:/.test(s) && !/^[\w-]+\/[\w-]/.test(s));
    let ts = '';
    try { ts = String(msg.toString()); } catch {}
    return cand.find((s) => ts.startsWith(s)) || cand[0] || '';
  }

  /** Which content signatures matched on this page (for flow_doctor / repair). */
  async function signatureReport() {
    const st = await deepInit();
    const E = st.errors || {};
    const P = st.projects || {};
    const r = {
      page: location.pathname.replace(/[0-9a-f-]{36}/g, '<id>'),
      init: st.ok ? 'ok' : (st.reason || 'başarısız'),
      injector: INJ.via || null,
      injectName: st.injectName || null,
      generation: { dispatcher: !!st.dispatcher, appletTag: !!st.appletKey, thinking: !!st.thinkKey, newId: !!st.idFn, note: st.gen ? undefined : st.genReason },
      store: { class: !!st.storeClass, instance: !!(deep.holder || (st.storeClass && INJ.byToken.get(st.storeClass))) },
      library: { tiles: !!st.lib, kinds: !!(st.kindFns && st.kindFns.scene && st.kindFns.character), video: !!(st.kindFns && st.kindFns.video), character: !!st.entityKind, characterRef: !!st.entityMedia, scene: !!st.scene, addScene: !!st.addScene },
      edit: { upscale: !!st.upscale, upscaleVideo: !!st.upscaleVideo, trim: !!st.trim, crop: !!st.crop, frame: !!st.frame, cover: !!st.thumb },
      account: { profile: !!st.profileClass, credits: !!st.creditsClass },
      projects: { create: !!P.create, list: !!P.list, tools: !!st.applets },
      errors: { table: !!E.table, message: !!E.message, extract: !!E.extract, sources: E.imageSource !== undefined },
      applet: !!activeHost(),
    };
    try { await agentSig(); r.agent = true; } catch (e) { r.agent = false; r.agentNote = String(e.message || e).slice(0, 160); }
    return r;
  }

  async function account() {
    const st = await deepInit();
    const w = window.WIZ_global_data || {};
    const out = { email: w.oPEP7c || null, authuser: w.QrtxK != null ? String(w.QrtxK) : null };
    try {
      const p = await service(st.profileClass, 'profil');
      if (p.query && typeof p.query.refetch === 'function' && !p.query.data()) await p.query.refetch();
      out.email = p.email() || out.email;
      out.displayName = p.displayName() || null;
    } catch (e) { out.profileError = String(e.message || e); }
    try {
      const c = await service(st.creditsClass, 'kredi');
      if (c.query && typeof c.query.refetch === 'function') await c.query.refetch();
      const sub = c.subscriptionCredits(), top = c.topUpCredits();
      out.credits = { subscription: sub ?? null, topUp: top ?? null, total: (sub || 0) + (top || 0) };
    } catch (e) { out.creditsError = String(e.message || e); }
    out.injector = INJ.via;
    return out;
  }

  async function projects(action, args = {}) {
    const st = await deepInit();
    const ns = findNamespace();
    const P = st.projects;
    if (!P) throw new Error('DEEP_UNAVAILABLE: proje imzaları bulunamadı');
    const svc = await service(P.svc, 'proje servisi');
    if (action === 'list') {
      if (!P.list) throw new Error('DEEP_UNAVAILABLE: proje listesi imzası bulunamadı');
      const opts = builderOptions(ns, P.list, '__none__', svc, () => undefined);
      const r = await opts.queryFn({ [P.pageKey]: args.page_token || '' });
      const items = Object.values(r).find(Array.isArray) || [];
      const next = Object.values(r).find((v) => typeof v === 'string') || null;
      return {
        projects: items.map((p) => { let md = null; try { md = p.getMetadata(); } catch {} return { id: protoId(p), title: md ? protoTitle(md) : '' }; }),
        next_page_token: next,
      };
    }
    if (action === 'create') {
      const opts = builderOptions(ns, P.create, P.wrapMutation, svc);
      const title = String(args.title || 'flow-mcp');
      const created = await opts.mutationFn(title);
      try { if (opts.onSuccess) opts.onSuccess(created, title); } catch {}
      return { id: protoId(created), title };
    }
    if (action === 'tools') {
      const A = st.applets;
      if (!A) throw new Error('DEEP_UNAVAILABLE: araç listesi imzası bulunamadı');
      const asvc = await service(A.svc, 'araç servisi');
      const opts = builderOptions(ns, A.fn, A.wrapQuery, asvc);
      const r = await opts.queryFn({});
      const list = (r && (r.applets || Object.values(r).find(Array.isArray))) || [];
      return { tools: list.map((a) => ({ id: protoId(a), name: protoTitle(a) })).filter((t) => t.id) };
    }
    throw new Error('unknown projects action ' + action);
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
    if (st.ok && st.gen) {
      entry = { kind, upgrade, at: Date.now(), applied: null, extraMediaIds: [], extraPromise: null };
      deep.queue.push(entry);
    }
    try {
      const r = await call(type, payload, timeoutMs);
      if (entry) await entry.extraPromise;
      const report = st.ok
        ? { used: !!entry.applied, applied: entry.applied, extraMediaIds: entry.extraMediaIds }
        : { used: false, reason: st.reason || st.genReason };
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
    if (!deep.holder && st.storeClass) { deep.holder = INJ.byToken.get(st.storeClass) || null; if (!deep.holder && envInjector()) { try { deep.holder = envInjector().get(st.storeClass); } catch {} } }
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
        throw typedFrom(e, 'FLOW_GEN_IMAGE', { mediaId, action: 'upscale ' + (args.resolution || '2k') });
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
        throw typedFrom(e, 'FLOW_GEN_VIDEO', { mediaId: t.primaryMediaId, action: 'upscale_video ' + (args.resolution || '1080p') });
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
    if (!deep.holder && st.storeClass) deep.holder = INJ.byToken.get(st.storeClass) || null;
    const H = deep.holder;
    if (!H && !envInjector()) throw new Error('NO_STORE: Flow servislerine ulaşılamadı; flow_reload_extension ya da bir üretim dene.');
    const ns = findNamespace();
    const src = await loadFlowSource();
    const pick = (re) => { const m = src.match(re); return m && typeof ns[m[1]] === 'function' ? ns[m[1]] : null; };
    const register = pick(/k&&!F&&_\.([\w$]+)\(b,c,f\)/);
    const toContent = pick(/sendMessage\(Object\.assign\(\{\},\{oa:b,Db:d,Of:_\.([\w$]+)\(e\),Pp:g\}/);
    const toPrompt = pick(/Pc:_\.([\w$]+)\(c\),aspectRatio:f,imageModelFamilyId/);
    const Cls = Object.values(ns).find((v) => typeof v === 'function' && v.prototype && typeof v.prototype.sendMessage === 'function' && fnToString.call(v.prototype.sendMessage).includes('"CREATION_AGENT_SESSION"'));
    const injKey = H ? Object.keys(H).find((k) => { try { return H[k] && typeof H[k].get === 'function' && H[k].get(H.constructor) === H; } catch { return false; } }) : null;
    if (!register || !toContent || !toPrompt || !Cls || !deep.newId) throw new Error('DEEP_UNAVAILABLE: ajan imzaları eksik');
    // The agent service is component-scoped: take the instance the page created,
    // else resolve through the store's node injector, else the root injector.
    let service = INJ.byToken.get(Cls) || null;
    for (const inj of [injKey ? H[injKey] : null, envInjector()]) {
      if (service || !inj) continue;
      try { service = inj.get(Cls); } catch {}
    }
    if (!service) throw new Error('DEEP_UNAVAILABLE: ajan servisine ulaşılamadı (bu sayfada ajan paneli yüklenmemiş olabilir)');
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
      library(msg.type, msg.payload).then((r) => reply(rid, true, r), (err) => reply(rid, false, String(err && err.message).startsWith('FLOW_ERROR ') ? err : typedFrom(err, 'FLOW_GEN_IMAGE')));
      return;
    }
    if (op === 'deepStatus') {
      deepInit().then((st) => reply(rid, true, Object.assign({}, st, { lastError: deep.lastError || null })), (err) => reply(rid, false, err));
      return;
    }
    if (op === 'call') {
      callWithUpgrade(msg.type, msg.payload, msg.timeoutMs || 300000, msg.upgrade).then(
        (r) => reply(rid, true, r),
        (err) => reply(rid, false, decorateError(err, msg.type, msg.payload)),
      );
      return;
    }
    if (op === 'account') {
      account().then((r) => reply(rid, true, r), (err) => reply(rid, false, err));
      return;
    }
    if (op === 'projects') {
      projects(msg.type, msg.payload).then((r) => reply(rid, true, r), (err) => reply(rid, false, typedFrom(err, 'FLOW_GEN_IMAGE')));
      return;
    }
    if (op === 'errors') {
      deepInit().then(() => reply(rid, true, { catalog: errorCatalog(), recent: errs.recent.slice(-10), failures: [...errs.failures].slice(-10).map(([k, v]) => ({ mediaId: k, ...v })) }), (err) => reply(rid, false, err));
      return;
    }
    if (op === 'signatures') {
      signatureReport().then((r) => reply(rid, true, r), (err) => reply(rid, false, err));
      return;
    }
    if (op === 'source') {
      loadFlowSource().then((src) => reply(rid, true, { url: location.href, length: src.length, source: src }), (err) => reply(rid, false, err));
      return;
    }
    if (op === 'explain') {
      deepInit().then(() => reply(rid, true, explainCode(msg.payload && msg.payload.code, msg.payload && msg.payload.type)), (err) => reply(rid, false, err));
      return;
    }
    reply(rid, false, new Error('unknown op ' + op));
  });

  Object.defineProperty(window, '__flowMcpBridge', { value: { status }, enumerable: false });
})();
