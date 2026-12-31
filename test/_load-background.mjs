// test/_load-background.mjs — shared helper for loading background.js
// into a fresh, isolated VM context per test, with a stubbed chrome API.
//
// background.js is a plain (non-module) MV3 service worker script, not
// an ES module — it can't be `import`ed directly. Rather than refactor
// it into a module (which would mean changing the manifest's background
// config and could subtly change execution semantics), each test gets
// its own vm.createContext() sandbox with a stubbed `chrome` global and
// runs the real, unmodified source in it via vm.runInContext(). This
// exercises the actual production file, not a copy or a reimplementation.

import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKGROUND_SRC = readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');

const MARKER = '__clawser_ext__';
/** Stand-in sites the older suites open tabs on; granted in every loadBackground() unless opts.grants === false. */
export const TEST_SITES = [
  'http://localhost', 'https://localhost', 'http://localhost:5173', 'https://localhost:5173', 'http://localhost:4173',
  'http://127.0.0.1', 'https://127.0.0.1', 'http://127.0.0.1:8080', 'https://clawser.erisera.com', 'https://clawser.example.com',
  'https://clawser.example', 'https://c.example.com', 'https://example.com', 'https://a.test', 'https://b.test', 'https://x.test',
  'https://app.test', 'https://evil.example', 'https://news.example.com', 'https://a.example', 'https://shop.example.com',
  'https://evil.example.com', 'https://caller.test', 'https://two.example.com', 'https://one.example.com', 'https://shop.test',
  'https://other.example', 'https://other.test', 'https://plain.test', 'https://s.example.com', 'http://evil.example.com',
  'http://127.0.0.1:4173',
  'http://172.32.0.1',
  'http://192.168.1.2:3000',
  'http://2130706433',
  'http://c.example.com',
  'http://clawser.erisera.com',
  'http://clawser.example.com',
  'http://localhost:5174',
  'https://10.0.0.5',
  'https://a.example.com',
  'https://b.example',
  'https://b.example.com',
  'https://blocked.test',
  'https://c.example',
  'https://elsewhere.test',
  'https://evil.test',
  'https://x.c.example.com',
  'https://lies.example', 'https://old-custom.example.com', 'https://clawser.example.com:8443', 'https://c.example.com:444',
];
export const TEST_TOKEN = 'test-token-0123456789abcdef';

function shallowMergeOneLevel(base, override) {
  const out = { ...base };
  for (const key of Object.keys(override || {})) {
    const b = base[key];
    const o = override[key];
    out[key] = (b && typeof b === 'object' && o && typeof o === 'object' && !Array.isArray(o))
      ? { ...b, ...o }
      : o;
  }
  return out;
}

/**
 * @param {object} [chromeOverrides] - per-namespace overrides, one level
 *   deep (e.g. { tabs: { get: async () => ... } } replaces just tabs.get)
 * @param {object} [opts]
 * @param {Function} [opts.fetchImpl] - stub for the global fetch() used by
 *   actionCorsFetch/actionWebmcpDiscover — defaults to one that rejects,
 *   since most tests shouldn't make real network calls.
 * @param {Map} [opts.idbStore] - an existing extension IndexedDB store, to simulate a service-worker restart
 * @param {object} [opts.storage] - initial chrome.storage.local contents (pass a previous instance's localStore for a restart)
 * @param {object} [opts.sessionStore] - chrome.storage.session of a previous instance, for a service-worker restart
 * @param {object} [opts.badge] - toolbar badge of a previous instance, for a service-worker restart
 * @param {Function} [opts.setTimeoutImpl] - replaces the sandbox's setTimeout (e.g. to shrink retry delays)
 * @returns {{send: Function, notify: Function, fireAlarm: Function, chrome: object, sandbox: object}}
 */
/** An independent in-memory IndexedDB (one store, get/put) with real-transaction completion semantics. */
export function makeFakeIndexedDB(store = new Map()) {
  const indexedDB = {
    open() {
      const req = {};
      queueMicrotask(() => {
        req.result = {
          objectStoreNames: { contains: () => true },
          close() {},
          transaction: () => {
            // Completes once every request issued so far (including ones issued from
            // inside a success callback) has finished, like a real IDB transaction.
            let pending = 0; let completeFn = null; let completed = false;
            const maybeComplete = () => {
              if (pending === 0 && completeFn && !completed) { completed = true; queueMicrotask(() => completeFn()); }
            };
            return {
              objectStore: () => ({
                get: (key) => {
                  const r = {};
                  pending++;
                  queueMicrotask(() => { const v = store.get(key); r.result = v === undefined ? undefined : structuredClone(v); r.onsuccess?.(); pending--; maybeComplete(); });
                  return r;
                },
                put: (data, key) => { store.set(key, structuredClone(data)); },
              }),
              get oncomplete() { return completeFn; },
              set oncomplete(fn) { completeFn = fn; queueMicrotask(maybeComplete); },
            };
          },
        };
        req.onsuccess?.();
      });
      return req;
    },
  };
  return { indexedDB, store };
}

export function loadBackground(chromeOverrides = {}, opts = {}) {
  const hooks = { listener: null, alarmListeners: [], installedListener: null, startupListener: null, menuListener: null, tabUpdatedListeners: new Set(), webRequestCompleted: [] };
  const menusCreated = []; // chrome.contextMenus.create() props, in order
  const registered = []; // chrome.scripting.registerContentScripts() entries currently registered
  const localStore = { ...(opts.storage || {}) }; // chrome.storage.local backing object
  // Per-site grants (D21) default to none in production. The older suites exercise the tools on
  // many stand-in hosts, so they start with those hosts granted; pass { grants: false } or your
  // own `siteGrants` in opts.storage to test the real default.
  if (opts.grants !== false && !('siteGrants' in localStore)) {
    localStore.siteGrants = Object.fromEntries(TEST_SITES.map((o) => [o, { grantedAt: 1, classes: ['read', 'interact', 'sensitive'] }]));
  }
  // The browser's own host permissions (wave R-3): by default every origin is held, so the older suites stay about what they test. Pass
  // { hostPermissions: false } for none, or an array of origins ("https://a.test") to hold only those. The set is returned as `hostPerms`.
  const hostPerms = { all: opts.hostPermissions === undefined, set: new Set((Array.isArray(opts.hostPermissions) ? opts.hostPermissions : []).map((o) => (o === '<all_urls>' ? o : `${new URL(o).protocol}//${new URL(o).hostname}/*`))), removed: [], requested: [] };
  const sessionStore = opts.sessionStore || {}; // chrome.storage.session backing object (outlives the worker, like the badge)
  const badge = opts.badge || { text: '', title: '' }; // chrome.action state
  const panelBehavior = []; // chrome.sidePanel.setPanelBehavior() args

  const defaultChrome = {
    runtime: {
      id: 'ext-id',
      getURL: (p = '') => `chrome-extension://ext-id/${p}`,
      getManifest: () => ({ version: '9.8.7', ...(opts.podInject ? { web_accessible_resources: [{ resources: ['pod-inject.js'], matches: ['https://clawser.erisera.com/*'] }] } : {}) }),
      onMessage: { addListener: (fn) => { hooks.listener = fn; } },
      onInstalled: { addListener: (fn) => { hooks.installedListener = fn; } },
      onStartup: { addListener: (fn) => { hooks.startupListener = fn; } },
      sendMessage: async () => ({}),
      getContexts: async () => [],
    },
    alarms: {
      create: () => {},
      onAlarm: { addListener: (fn) => { hooks.alarmListeners.push(fn); } },
    },
    tabs: {
      query: async () => [{ id: 1, url: 'https://example.com', active: true }],
      onRemoved: { addListener: () => {} },
      onUpdated: { addListener: (fn) => { hooks.tabUpdatedListeners.add(fn); }, removeListener: (fn) => { hooks.tabUpdatedListeners.delete(fn); } },
      get: async (id) => ({ id, windowId: 1, url: 'https://example.com', active: true }),
      update: async () => ({ id: 1, windowId: 1 }),
      create: async (opts) => ({ id: 999, url: opts.url, title: '' }),
      remove: async () => {},
      reload: async () => {},
      captureVisibleTab: async () => 'data:image/jpeg;base64,AAA',
      goBack: async () => {},
      goForward: async () => {},
      sendMessage: async () => {},
    },
    permissions: {
      contains: async ({ origins = [] } = {}) => origins.every((o) => hostPerms.all || hostPerms.set.has('<all_urls>') || hostPerms.set.has(o)),
      request: async ({ origins = [] } = {}) => { hostPerms.requested.push(...origins); for (const o of origins) hostPerms.set.add(o); return true; },
      remove: async ({ origins = [] } = {}) => { hostPerms.removed.push(...origins); hostPerms.all = false; for (const o of origins) hostPerms.set.delete(o); return true; },
    },
    windows: { update: async () => ({ id: 1, width: 100, height: 100 }) },
    scripting: {
      registerContentScripts: async (list) => { registered.push(...list); },
      unregisterContentScripts: async ({ ids } = {}) => {
        const before = registered.length;
        for (let i = registered.length - 1; i >= 0; i--) if (!ids || ids.includes(registered[i].id)) registered.splice(i, 1);
        if (ids && before === registered.length) throw new Error('Nonexistent script ID');
      },
      executeScript: async ({ func, args }) => [{ result: func ? func(...(args || [])) : null }],
    },
    webRequest: { onCompleted: { addListener: (fn) => { hooks.webRequestCompleted.push(fn); } } },
    cookies: { getAll: async () => [] },
    contextMenus: {
      create: (props) => { menusCreated.push(props); return props.id; },
      removeAll: async () => { menusCreated.length = 0; },
      onClicked: { addListener: (fn) => { hooks.menuListener = fn; } },
    },
    storage: {
      local: {
        get: async (keys) => {
          const out = {};
          for (const k of [].concat(keys ?? Object.keys(localStore))) if (k in localStore) out[k] = localStore[k];
          return out;
        },
        set: async (obj) => { Object.assign(localStore, obj); },
        remove: async (keys) => { for (const k of [].concat(keys)) delete localStore[k]; },
      },
      session: {
        get: async (k) => { const o = {}; for (const key of [].concat(k)) if (key in sessionStore) o[key] = sessionStore[key]; return o; },
        set: async (obj) => { Object.assign(sessionStore, obj); },
        remove: async (k) => { for (const key of [].concat(k)) delete sessionStore[key]; },
      },
    },
    action: {
      setBadgeText: async ({ text }) => { badge.text = text; },
      setTitle: async ({ title }) => { badge.title = title; },
    },
    sidePanel: { setPanelBehavior: async (b) => { panelBehavior.push(b); } },
    userScripts: undefined,
    offscreen: undefined,
  };

  const chromeStub = shallowMergeOneLevel(defaultChrome, chromeOverrides);

  // In-memory IndexedDB stub. The EXTENSION and the CLAWSER PAGE have separate IndexedDB
  // stores (different origins), so there are two independent fakes here:
  //   idbStore  - the extension's own store (what background.js reads and writes)
  //   pageIdb   - the clawser page's store (background.js can never see it)
  // A routine only gets from the page to the extension through a `routines_sync` notify
  // (see pageSync below). Seeding `idbStore` directly is a shortcut for tests of the
  // scheduler's own internals; anything about routines *reaching* the scheduler must go
  // through pageSync, or the very bug that hid in clawser#377 can hide again.
  const { indexedDB: fakeIndexedDB, store: idbStore } = makeFakeIndexedDB(opts.idbStore);
  const { store: pageIdb } = makeFakeIndexedDB();

  // A fresh vm context only gets true ECMAScript globals (Object, Array,
  // Promise, Date, Math, JSON, ...) — NEITHER the WHATWG globals Node adds
  // to its *main* realm (URL, fetch, TextEncoder, AbortSignal) NOR Node's
  // own timer functions (setTimeout/setInterval/...) are automatically
  // present; both must be passed through explicitly, or background.js's
  // (extensive) use of setTimeout/setInterval throws ReferenceErrors that
  // are easy to misdiagnose as logic bugs instead of a missing global.
  const fetchImpl = opts.fetchImpl || (async () => { throw new Error('fetch() was not stubbed for this test'); });
  const sandbox = {
    chrome: chromeStub,
    console,
    indexedDB: fakeIndexedDB,
    URL,
    URLSearchParams,
    fetch: fetchImpl,
    setTimeout: opts.setTimeoutImpl || setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    TextEncoder,
    TextDecoder,
    AbortSignal,
    AbortController,
    crypto: globalThis.crypto,
  };
  vm.createContext(sandbox);
  vm.runInContext(BACKGROUND_SRC, sandbox, { filename: 'background.js' });

  // Pairing: unless a test opts out (opts.unpaired), the sender's origin is paired (all capabilities
  // on) with TEST_TOKEN the first time it is used, so tests that are not about pairing stay about
  // what they test. Pairing tests use sendRaw()/the UI helpers instead.
  function ensurePaired(sender, caps = true) {
    if (opts.unpaired) return;
    // A real content-script sender always carries its URL; some older fixtures omit it.
    if (sender && sender.tab && sender.tab.url === undefined && sender.url === undefined) sender.tab = { ...sender.tab, url: 'https://example.com' };
    let origin; try { origin = new URL(sender?.url || sender?.tab?.url).origin; } catch { return; }
    // opts.pairableOnly: pair only origins a person could really pair (built-in, custom, localhost), for origin tests.
    if (opts.pairableOnly && !sandbox.normalizePairableOrigin(origin, localStore.clawserOrigin || null).ok) return;
    const map = localStore.pairedOrigins || (localStore.pairedOrigins = {});
    if (!map[origin]) {
      map[origin] = { token: TEST_TOKEN, caps: { evaluate: caps, cookies: caps, cors_fetch: caps, inject_pod: caps }, pairedAt: 1 };
    }
  }

  /** Simulate a request/response RPC call, as content.js would relay it. */
  function send(action, params = {}, sender = { tab: { id: 1, url: 'https://example.com' } }) {
    ensurePaired(sender);
    return new Promise((resolve) => {
      hooks.listener({ type: MARKER, action, params, token: TEST_TOKEN }, sender, resolve);
    });
  }

  /** Like send(), but exactly the message given: no auto-pairing, no token added. */
  function sendRaw(message, sender = { tab: { id: 1, url: 'https://example.com' } }) {
    return new Promise((resolve) => {
      const r = hooks.listener({ type: MARKER, ...message }, sender, resolve);
      if (r !== true) resolve(undefined);
    });
  }

  /** Simulate a fire-and-forget 'notify' message from a page. */
  function notify(action, extra = {}, sender = { tab: { id: 1, url: 'https://example.com' } }) {
    ensurePaired(sender);
    hooks.listener({ type: MARKER, direction: 'notify', action, token: TEST_TOKEN, ...extra }, sender, () => {});
  }

  /**
   * What clawser's extension routine bridge does: send the page's full routine list for a workspace
   * through the notify channel, from a tab on a clawser origin. This is the ONLY legitimate way
   * for routines to reach the extension.
   */
  function pageSync(routines, { wsId = 'ws1', url = 'https://clawser.erisera.com/#workspace/ws1', tabId = 5, tabUrl = url } = {}) {
    ensurePaired({ tab: { id: tabId, url: tabUrl } });
    hooks.listener({ type: MARKER, direction: 'notify', action: 'routines_sync', wsId, url, routines, token: TEST_TOKEN }, { tab: { id: tabId, url: tabUrl } }, () => {});
    return new Promise((r) => setTimeout(r, 15));
  }

  /** Fire the scheduler alarm as chrome.alarms would. */
  function fireAlarm() {
    return Promise.all(hooks.alarmListeners.map((fn) => fn({ name: 'clawser-scheduler' })));
  }

  /** Simulate a message from an extension page (side panel / options). */
  function sendUi(msg, sender = { id: 'ext-id', url: 'chrome-extension://ext-id/sidepanel.html' }) {
    return new Promise((resolve) => {
      const r = hooks.listener({ type: '__clawser_ext_ui__', ...msg }, sender, resolve);
      if (r !== true) resolve(undefined); // listener declined (no async response)
    });
  }

  /** Fire runtime.onInstalled. */
  function install() { return hooks.installedListener?.({ reason: 'install' }); }
  /** Fire runtime.onInstalled as an update from `previousVersion`. */
  function update(previousVersion) { return hooks.installedListener?.({ reason: 'update', previousVersion }); }

  /** Simulate chrome.tabs.onUpdated. */
  function tabUpdated(tabId, changeInfo, tab = { id: tabId }) { for (const fn of [...hooks.tabUpdatedListeners]) fn(tabId, changeInfo, tab); }

  /** Simulate a context-menu click. */
  function clickMenu(info, tab) { return hooks.menuListener?.(info, tab); }

  return { sandbox, send, sendRaw, ensurePaired, sendUi, install, update, hostPerms, clickMenu, tabUpdated, notify, fireAlarm, chrome: chromeStub, idbStore, pageIdb, pageSync, menusCreated, registered, localStore, sessionStore, badge, panelBehavior, hooks };
}
