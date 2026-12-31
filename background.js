// background.js — Clawser Extension service worker
// Handles Chrome API calls, message routing, and userScripts execution.

const MARKER = '__clawser_ext__';
// Reported to Clawser (presence and status). Read from the manifest so it can't drift from the release.
const VERSION = (() => { try { return chrome.runtime.getManifest().version; } catch { return '0.0.0'; } })();

// ── State ─────────────────────────────────────────────────────────

/** @type {boolean} Whether chrome.userScripts is available */
let userScriptsAvailable = false;

/** @type {Map<number, Array<{level: string, message: string, timestamp: number}>>} */
const consoleBuffers = new Map();
const CONSOLE_BUFFER_MAX = 200;

/** @type {Map<number, Array<{url: string, method: string, statusCode: number, type: string, timestamp: number}>>} */
const networkBuffers = new Map();
const NETWORK_BUFFER_MAX = 200;

/** @type {Array<{timestamp: number, action: string, tabId: number|null, url: string|null, success: boolean, error: string|null}>} */
const auditLog = [];
const AUDIT_LOG_MAX = 500;
const AUDIT_KEY = 'auditLog';
let auditLoaded = null;
let auditSaveTimer = null;

// The log survives a service-worker restart: it is mirrored to chrome.storage.local (debounced)
// and merged back in front of anything recorded before the load finished.
function loadAudit() {
  if (auditLoaded) return auditLoaded;
  auditLoaded = (async () => {
    try {
      const stored = await chrome.storage.local.get(AUDIT_KEY);
      const saved = stored && stored[AUDIT_KEY];
      if (Array.isArray(saved) && saved.length) {
        const fresh = auditLog.splice(0, auditLog.length);
        auditLog.push(...saved.filter((e) => e && typeof e === 'object').slice(-AUDIT_LOG_MAX), ...fresh);
        if (auditLog.length > AUDIT_LOG_MAX) auditLog.splice(0, auditLog.length - AUDIT_LOG_MAX);
      }
    } catch { /* storage unavailable: the log stays in memory */ }
  })();
  return auditLoaded;
}

function saveAuditSoon() {
  if (auditSaveTimer) return;
  auditSaveTimer = setTimeout(async () => {
    auditSaveTimer = null;
    await loadAudit();
    try { await chrome.storage.local.set({ [AUDIT_KEY]: auditLog.slice(-AUDIT_LOG_MAX) }); } catch { /* best effort */ }
  }, 250);
}

// Append-only: the only operations are recordAudit() (push) and the extension-UI
// clear (clearAuditLog). No page-reachable action can remove entries.
function recordAudit(entry) {
  // A page must not be able to push earlier entries out of the log by flooding it with refused
  // attempts: an identical refusal right after the previous one is counted, not appended.
  const last = auditLog[auditLog.length - 1];
  if (entry.success === false && last && last.success === false && last.action === entry.action
    && last.tabId === entry.tabId && last.url === entry.url && last.error === entry.error && last.denied === true) {
    last.count = (last.count || 1) + 1;
    last.timestamp = entry.timestamp;
    saveAuditSoon();
    return;
  }
  auditLog.push(entry);
  if (auditLog.length > AUDIT_LOG_MAX) auditLog.splice(0, auditLog.length - AUDIT_LOG_MAX);
  saveAuditSoon();
}

/** Cap on concurrent in-flight actions — a flood of requests from an
 * injected/malicious script queues past this rather than piling up
 * unbounded concurrent chrome.scripting.executeScript calls. */
const MAX_CONCURRENT_ACTIONS = 20;
let inFlightCount = 0;

/** RPC cancellation (#35): request id -> { tabId, cancel() } for every id'd request still in flight. */
const inflightRequests = new Map();
const CANCELLED_MESSAGE = 'Cancelled';
const isRequestId = (id) => (typeof id === 'string' && id.length > 0 && id.length <= 200) || (typeof id === 'number' && Number.isFinite(id));
/** In-flight requests are keyed by tab and id, so another page reusing an id cannot shadow or cancel them. */
function requestKey(sender, id) { return `${sender?.tab?.id ?? 'x'}\u0000${typeof id}\u0000${id}`; }
function cancelledError() { const e = new Error(CANCELLED_MESSAGE); e.cancelled = true; return e; }

// ── Init ──────────────────────────────────────────────────────────

async function init() {
  // Check userScripts availability
  try {
    if (chrome.userScripts) {
      // Must call getScripts or similar to verify the toggle is on
      await chrome.userScripts.getScripts();
      userScriptsAvailable = true;
    }
  } catch {
    userScriptsAvailable = false;
  }

  // Set up network request monitoring
  if (chrome.webRequest) {
    chrome.webRequest.onCompleted.addListener(
      (details) => {
        if (details.tabId < 0) return;
        if (!networkBuffers.has(details.tabId)) {
          networkBuffers.set(details.tabId, []);
        }
        const buf = networkBuffers.get(details.tabId);
        buf.push({
          url: details.url,
          method: details.method,
          statusCode: details.statusCode,
          type: details.type,
          timestamp: details.timeStamp,
        });
        if (buf.length > NETWORK_BUFFER_MAX) buf.splice(0, buf.length - NETWORK_BUFFER_MAX);
      },
      { urls: ['<all_urls>'] },
    );
  }

  // Clean up buffers when tabs close
  chrome.tabs.onRemoved.addListener((tabId) => {
    tabLockStates.delete(tabId);
    consoleBuffers.delete(tabId);
    networkBuffers.delete(tabId);
  });

  // Inject content.js into already-open matching tabs
  // (manifest content_scripts only inject on page load, not retroactively)
  await injectIntoOpenClawserTabs();

  console.log('[clawser-ext] Background initialized, userScripts:', userScriptsAvailable);
}

loadAudit();
init();

// ── Message router ────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Messages from our own extension pages (side panel, options). These use a
  // different `type` than the page relay, so a web page can never forge one:
  // content.js only ever builds MARKER-typed messages.
  if (msg && msg.type === UI_MARKER) {
    handleUiMessage(msg, sender).then(
      (result) => sendResponse({ result }),
      (err) => sendResponse({ error: err?.message || String(err) }),
    );
    return true;
  }
  // Messages from recorder.js, only from the tab being recorded (checked in handleRecorderMessage).
  if (msg && msg.type === REC_MARKER) {
    handleRecorderMessage(msg, sender).then(sendResponse, () => sendResponse({ recording: false }));
    return true;
  }
  if (!msg || msg.type !== MARKER) return false;

  // Pairing handshake: the content script of a page asks "am I paired, and with which token?".
  // Answered only to a content script (sender.tab), for the sender's own origin.
  if (msg.direction === 'hello') {
    helloForSender(sender).then(sendResponse, () => sendResponse({ paired: false }));
    return true;
  }

  // Every other page message is authorized HERE, in the background: the sender's own origin
  // (taken from the browser, never from the message) must be paired, and the message must carry
  // that origin's token. The content script's own check is only defense in depth.
  if (msg.direction === 'notify' || msg.direction === 'cancel') {
    authorizeSender(msg, sender).then((auth) => {
      if (!auth.ok) { recordDenied(msg, sender, auth.code); return; }
      if (msg.direction === 'notify') handleNotify(msg, sender);
      else {
        // A cancel reaches only a request of the SAME tab AND the same origin (a tab that navigated
        // to another paired origin must not cancel the previous page's requests).
        const target = isRequestId(msg.id) ? inflightRequests.get(requestKey(sender, msg.id)) : null;
        if (target && target.tabId === (sender?.tab?.id ?? null) && target.origin === auth.origin) target.cancel();
      }
    });
    return false; // fire-and-forget, no response expected
  }

  authorizeSender(msg, sender).then((auth) => {
    if (!auth.ok) {
      recordDenied(msg, sender, auth.code);
      sendResponse({ error: auth.message, code: auth.code });
      return;
    }
    const gate = capabilityGate(msg.action, auth.record);
    if (gate) {
      recordDenied(msg, sender, 'capability_disabled');
      sendResponse({ error: gate, code: 'capability_disabled' });
      return;
    }
    runRequest(msg, sender, sendResponse, auth);
  }, () => sendResponse({ error: 'Pairing check failed', code: 'not_paired' }));
  return true; // async sendResponse
});

function runRequest(msg, sender, sendResponse, auth) {
  if (inFlightCount >= MAX_CONCURRENT_ACTIONS) {
    console.warn(`[clawser-ext] Rejecting "${msg.action}" — ${inFlightCount} actions already in flight (limit ${MAX_CONCURRENT_ACTIONS})`);
    sendResponse({ error: `Too many concurrent requests (limit ${MAX_CONCURRENT_ACTIONS}) — try again shortly` });
    return;
  }

  inFlightCount++;
  const startedAt = Date.now();
  const tabId = sender?.tab?.id ?? null;
  const tabUrl = sender?.tab?.url ?? null;

  // One reply per request, and a slot released exactly once, whichever of
  // "handler finished" / "page cancelled it" happens first.
  let settled = false;
  const entryId = msg.id;
  const entryKey = requestKey(sender, entryId);
  let entry = null;
  const settle = (reply) => {
    if (settled) return false;
    settled = true;
    inFlightCount--;
    if (entry) inflightRequests.delete(entryKey);
    sendResponse(reply);
    return true;
  };

  // Cancellation (#35): only requests that carry an id can be cancelled.
  const controller = new AbortController();
  if (isRequestId(entryId) && !inflightRequests.has(entryKey)) {
    entry = {
      tabId,
      origin: auth && auth.origin,
      cancel() {
        if (settled) return;
        controller.abort();
        recordAudit({ timestamp: startedAt, action: msg.action, tabId, url: tabUrl, success: false, error: CANCELLED_MESSAGE });
        settle({ error: CANCELLED_MESSAGE, cancelled: true });
      },
    };
    inflightRequests.set(entryKey, entry);
  }

  // Start on a microtask so a cancel that lands before the handler's first step skips it.
  Promise.resolve()
    .then(() => {
      if (controller.signal.aborted) throw cancelledError();
      return handleAction(msg.action, msg.params || {}, sender, controller.signal, auth);
    })
    .then((result) => {
      if (settled) return; // cancelled meanwhile: never send a late success
      recordAudit({ timestamp: startedAt, action: msg.action, tabId, url: tabUrl, success: true, error: null });
      settle({ result });
    })
    .catch((err) => {
      if (settled) return;
      const message = err.message || String(err);
      recordAudit({ timestamp: startedAt, action: msg.action, tabId, url: tabUrl, success: false, error: message });
      settle(err && err.cancelled ? { error: CANCELLED_MESSAGE, cancelled: true }
        : (err && ['site_not_granted', 'class_not_allowed', 'site_permission_needed', 'not_in_build', 'capture_not_enabled'].includes(err.code) ? { error: message, code: err.code } : { error: message }));
    });
}

/**
 * Route an action to the appropriate handler.
 * @param {string} action
 * @param {object} params
 * @returns {Promise<any>}
 */
async function handleAction(action, params, sender, signal, auth) {
  params = await siteGate(action, params || {});
  switch (action) {
    // ── Status ──
    case 'status': return actionStatus(auth && auth.record);
    case 'routine_failures': return actionRoutineFailures(params, sender);
    case 'capabilities': return actionCapabilities(auth && auth.record);
    case 'get_available_capabilities': return getAvailableCapabilities(auth && auth.record);

    // ── Tabs ──
    case 'tabs_list': return actionTabsList(params);
    case 'tab_open': return actionTabOpen(params);
    case 'tab_close': return actionTabClose(params);
    case 'tab_activate': return actionTabActivate(params);
    case 'tab_reload': return actionTabReload(params);

    // ── Navigation ──
    case 'navigate': return actionNavigate(params, signal);
    case 'go_back': return actionGoBack(params, signal);
    case 'go_forward': return actionGoForward(params, signal);

    // ── Screenshots & Window ──
    case 'screenshot': return actionScreenshot(params);
    case 'resize': return actionResize(params);

    // ── DOM Reading (userScripts) ──
    case 'read_page': return actionReadPage(params);
    case 'find': return actionFind(params);
    case 'get_text': return actionGetText(params);
    case 'get_html': return actionGetHtml(params);

    // ── Input (userScripts) ──
    case 'click': return actionClick(params);
    case 'double_click': return actionDoubleClick(params);
    case 'triple_click': return actionTripleClick(params);
    case 'right_click': return actionRightClick(params);
    case 'hover': return actionHover(params);
    case 'drag': return actionDrag(params);
    case 'scroll': return actionScroll(params);
    case 'type': return actionType(params);
    case 'key': return actionKey(params);

    // ── Form ──
    case 'form_input': return actionFormInput(params);
    case 'select_option': return actionSelectOption(params);

    // ── Execution ──
    case 'evaluate': return actionEvaluate(params);
    case 'wait': return actionWait(params, signal);
    case 'wait_cancel': return actionWaitCancel(params);

    // ── Monitoring ──
    case 'console': return actionConsole(params);
    case 'network': return actionNetwork(params);
    case 'audit_log': return actionAuditLog();
    case 'site_grants': return actionSiteGrants();

    // ── Cookies ──
    case 'cookies': return actionCookies(params);

    // ── WebMCP ──
    case 'webmcp_discover': return actionWebmcpDiscover(params);
    case 'webmcp_list_tools': return actionWebmcpListTools(params);
    case 'webmcp_call_tool': return actionWebmcpCallTool(params);

    // ── CORS-free fetch ──
    case 'cors_fetch': return actionCorsFetch(params, signal);

    // ── Tab Watch ──
    case 'tab_watch_start': return actionTabWatchStart(params);
    case 'tab_watch_poll': return actionTabWatchPoll(params);
    case 'tab_watch_stop': return actionTabWatchStop(params);

    // ── Pod Injection ──
    case 'inject_pod': return actionInjectPod(params);

    // ── GIF Recording ──
    case 'gif_record_start': return actionGifRecordStart(params);
    case 'gif_record_stop': return actionGifRecordStop(params);

    default:
      throw new Error(`Unknown action: ${action}`);
  }
}

// ── Helpers ───────────────────────────────────────────────────────

/**
 * Execute a function in a target tab via chrome.scripting.executeScript.
 * Falls back from userScripts to scripting API.
 */
async function executeInTab(tabId, func, args = []) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func,
    // chrome.scripting.executeScript rejects `undefined` in args ("Value is unserializable"),
    // and callers pass optional fields straight through (a click by selector has no text/x/y).
    // Send null; in-page functions test optional args with `!= null`, never `!== undefined`.
    args: args.map((a) => (a === undefined ? null : a)),
    world: 'MAIN',
  });
  if (!results || results.length === 0) return null;
  return results[0].result;
}

/**
 * Resolve a target tab ID — use provided tabId or fall back to active tab.
 */
async function resolveTabId(params) {
  if (params.tabId) return params.tabId;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) throw new Error('No active tab found');
  return tab.id;
}

/** Max plausible viewport coordinate — guards against garbage x/y silently
 * resolving to whatever elementFromPoint(NaN, NaN) or similarly nonsensical
 * input happens to return. */
const MAX_COORD = 20000;

/** @returns {boolean} true if v is a finite, non-negative, in-bounds coordinate */
function isValidCoord(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_COORD;
}

/**
 * Validate an optional x/y coordinate pair. Both or neither must be given;
 * if given, both must be valid coordinates.
 * @throws {Error} if x/y are partially given or out of bounds
 */
function assertValidCoordPair(x, y, label = 'x/y') {
  const xGiven = x !== undefined;
  const yGiven = y !== undefined;
  if (!xGiven && !yGiven) return;
  if (xGiven !== yGiven || !isValidCoord(x) || !isValidCoord(y)) {
    throw new Error(`${label} must be given together as finite numbers in [0, ${MAX_COORD}]`);
  }
}

/**
 * Validate that at least one way of identifying a target element was
 * given, so "nothing specified" isn't silently indistinguishable from a
 * genuine "element not found" at runtime.
 * @throws {Error} if selector, text, and x/y are all absent
 */
function assertHasTarget({ selector, text, x, y }) {
  if (!selector && !text && x === undefined && y === undefined) {
    throw new Error('selector, text, or x/y is required');
  }
}

// ── Action handlers ───────────────────────────────────────────────

// -- Status --

/**
 * Return coarse capability names based on which Chrome APIs are available.
 * Used by content.js to announce real capabilities to the page.
 */
function getAvailableCapabilities(record) {
  const caps = [];
  if (!record) return caps; // unpaired: announce nothing
  if (typeof chrome !== 'undefined' && chrome.tabs) caps.push('tabs');
  if (typeof chrome !== 'undefined' && chrome.scripting) caps.push('scripting');
  if (typeof chrome !== 'undefined' && chrome.cookies) caps.push('cookies'); // permission held; the per-origin gate answers a refused call with a clear error
  if (typeof chrome !== 'undefined' && chrome.webRequest) caps.push('network');
  if (record.caps.cors_fetch) caps.push('cors_fetch');
  if (record.caps.evaluate) caps.push('evaluate');
  if (record.caps.inject_pod) caps.push('inject_pod');
  // RPC cancellation (#35): the extension understands a `cancel` message carrying a request id.
  caps.push('cancel');
  // WebMCP tools exposed by other open tabs (document.modelContext), read and called on demand.
  if (typeof chrome !== 'undefined' && chrome.scripting && chrome.tabs) caps.push('webmcp_tabs');
  return caps;
}

async function actionStatus(record) {
  return {
    connected: true,
    version: VERSION,
    userScriptsAvailable,
    availableCapabilities: getAvailableCapabilities(record),
    capabilities: actionCapabilities(record).capabilities,
  };
}

function actionCapabilities(record) {
  const granted = (c) => !!(record && record.caps && record.caps[c]);
  const caps = [
    { name: 'tabs', available: true },
    { name: 'navigate', available: true },
    { name: 'screenshot', available: true },
    { name: 'resize', available: true },
    { name: 'cookies', available: !!chrome.cookies && granted('cookies'), note: granted('cookies') ? undefined : 'off for this page; a person enables it in the extension options' },
    { name: 'network', available: !!chrome.webRequest },
    { name: 'dom', available: true, note: userScriptsAvailable ? 'userScripts (MAIN world)' : 'scripting (ISOLATED world, reduced)' },
    { name: 'input', available: true, note: userScriptsAvailable ? 'userScripts events' : 'scripting (limited)' },
    { name: 'evaluate', available: granted('evaluate'), note: granted('evaluate') ? undefined : 'off for this page; a person enables it in the extension options' },
    { name: 'console', available: true },
    { name: 'webmcp', available: true },
    { name: 'webmcp_tabs', available: !!(chrome.scripting && chrome.tabs), note: 'list and call document.modelContext tools of other open tabs, on demand' },
    { name: 'cors_fetch', available: granted('cors_fetch'), note: granted('cors_fetch') ? undefined : 'off for this page; a person enables it in the extension options' },
    { name: 'cancel', available: true, note: 'cancel message aborts an in-flight request by id' },
  ];
  return { capabilities: caps, userScriptsAvailable };
}

// -- Tabs --

async function actionTabsList() {
  const grants = await readSites();
  const tabs = (await chrome.tabs.query({})).filter((t) => hasClass(t.url, grants, 'read'));
  return tabs.map((t) => ({
    id: t.id,
    url: t.url,
    title: t.title,
    active: t.active,
    windowId: t.windowId,
    index: t.index,
    pinned: t.pinned,
    status: t.status,
  }));
}

/**
 * Pages may open or navigate tabs only to http(s) URLs or about:blank. javascript:/data:/file:/blob:/
 * view-source:/chrome*: URLs would run code or read local files outside the `evaluate` gate.
 */
function assertNavigableUrl(url) {
  let u;
  try { u = new URL(String(url)); } catch { throw new Error('url must be an absolute http(s) URL'); }
  if (u.protocol === 'http:' || u.protocol === 'https:' || u.href === 'about:blank') return;
  throw new Error(`Navigation to ${u.protocol} URLs is not allowed; use http(s)`);
}

async function actionTabOpen({ url, active }) {
  if (url) assertNavigableUrl(url);
  // Only an explicit `active: false` opens in the background (scheduled
  // browser-task checks); anything else keeps the default of a foreground tab.
  const tab = await chrome.tabs.create({ url: url || 'about:blank', active: active !== false });
  return { id: tab.id, url: tab.url || tab.pendingUrl, title: tab.title };
}

async function actionTabClose({ tabId }) {
  const tid = await resolveTabId({ tabId });
  await chrome.tabs.remove(tid);
  return { closed: tid };
}

async function actionTabActivate({ tabId }) {
  const tid = await resolveTabId({ tabId });
  const tab = await chrome.tabs.update(tid, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
  return { activated: tid };
}

async function actionTabReload({ tabId }) {
  const tid = await resolveTabId({ tabId });
  await chrome.tabs.reload(tid);
  return { reloaded: tid };
}

// -- Navigation --

/** How long navigate / back / forward wait for the navigation to commit. */
const NAV_COMMIT_TIMEOUT_MS = 10000;

/** tabId -> promise of the navigation in flight, so a back/forward/navigate issued meanwhile waits for it. */
const pendingNavigations = new Map();

/**
 * Run `trigger` (tabs.update / goBack / goForward) and wait until the tab's navigation COMMITS.
 * chrome.tabs.update() resolves as soon as the navigation is requested, before the new history
 * entry exists; a back issued right then found nothing to go back to. Resolves with
 * { committed, url } ; `url` is the committed URL (or null if it never committed in time).
 * Rejects if the trigger fails or the tab ends on Chrome's error page.
 */
async function navigateAndWait(tid, trigger, signal) {
  const prior = pendingNavigations.get(tid);
  if (prior) await prior.catch(() => {});

  const run = (async () => {
    let finish;
    const committed = new Promise((resolve) => { finish = resolve; });
    const listener = (id, info) => {
      if (id !== tid || !info) return;
      if (info.url || info.status === 'complete') finish(true);
    };
    chrome.tabs.onUpdated.addListener(listener);
    const timer = setTimeout(() => finish(false), NAV_COMMIT_TIMEOUT_MS);
    const onAbort = () => finish(false);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      if (signal?.aborted) throw cancelledError();
      await trigger();
      const ok = await committed;
      if (signal?.aborted) throw cancelledError();
      let url = null;
      if (ok) {
        try { const t = await chrome.tabs.get(tid); url = t.url || t.pendingUrl || null; } catch { /* tab gone */ }
      }
      return { committed: ok, url };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      chrome.tabs.onUpdated.removeListener(listener);
    }
  })();
  pendingNavigations.set(tid, run);
  try { return await run; } finally { if (pendingNavigations.get(tid) === run) pendingNavigations.delete(tid); }
}

/**
 * Navigate a tab and wait for the navigation to commit (history entry created), so back and
 * forward work immediately afterwards. Pushes a normal history entry, like following a link.
 * Result: { tabId, url, committed }. committed:false means no commit within 10 s (url is the one asked for).
 */
async function actionNavigate({ tabId, url }, signal) {
  if (!url) throw new Error('url is required');
  assertNavigableUrl(url);
  const tid = await resolveTabId({ tabId });
  const res = await navigateAndWait(tid, () => chrome.tabs.update(tid, { url }), signal);
  if (res.url && res.url.startsWith('chrome-error://')) throw new Error(`Navigation failed: could not load ${url}`);
  return { tabId: tid, url: res.url || url, committed: res.committed };
}

/** Chrome words "no page to go to" as "next page" for BOTH directions; say what it means. */
function historyError(err, direction) {
  const msg = String(err?.message || err);
  if (/Cannot find a (next|previous) page in history/i.test(msg)) {
    return new Error(direction === 'back'
      ? "No earlier page in this tab's history to go back to"
      : "No later page in this tab's history to go forward to");
  }
  return err;
}

async function actionGoBack({ tabId }, signal) {
  const tid = await resolveTabId({ tabId });
  let res;
  try { res = await navigateAndWait(tid, () => chrome.tabs.goBack(tid), signal); } catch (e) { throw historyError(e, 'back'); }
  return { tabId: tid, direction: 'back', url: res.url, committed: res.committed };
}

async function actionGoForward({ tabId }, signal) {
  const tid = await resolveTabId({ tabId });
  let res;
  try { res = await navigateAndWait(tid, () => chrome.tabs.goForward(tid), signal); } catch (e) { throw historyError(e, 'forward'); }
  return { tabId: tid, direction: 'forward', url: res.url, committed: res.committed };
}

// -- Screenshots & Window --

async function actionScreenshot({ tabId, format, quality }) {
  const tid = await resolveTabId({ tabId });
  // Ensure the tab's window is focused
  const tab = await chrome.tabs.get(tid);
  await chrome.tabs.update(tid, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });

  // Small delay for rendering
  await new Promise((r) => setTimeout(r, 100));
  // The tab may have navigated during the delay: check the site it is on now.
  await requireCapture();
  const now = await chrome.tabs.get(tid);
  if (!hasClass(now && now.url, await readSites(), 'sensitive')) throw siteRefusal(`The site in tab ${tid}`);

  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
    format: format || 'png',
    quality: quality || 80,
  });
  return { dataUrl, format: format || 'png' };
}

async function actionResize({ tabId, width, height }) {
  const tid = await resolveTabId({ tabId });
  const tab = await chrome.tabs.get(tid);
  const win = await chrome.windows.update(tab.windowId, {
    width: width || undefined,
    height: height || undefined,
  });
  return { windowId: win.id, width: win.width, height: win.height };
}

// -- DOM Reading --

async function actionReadPage({ tabId, maxDepth }) {
  const tid = await resolveTabId({ tabId });
  return executeInTab(tid, (depth) => {
    /* eslint-disable no-undef */
    const ROLES = new Set([
      'button', 'link', 'textbox', 'checkbox', 'radio', 'combobox',
      'listbox', 'menuitem', 'tab', 'switch', 'slider', 'spinbutton',
      'searchbox', 'option', 'menuitemcheckbox', 'menuitemradio',
      'treeitem', 'heading', 'img', 'navigation', 'main', 'banner',
      'contentinfo', 'complementary', 'form', 'region', 'alert', 'dialog',
    ]);
    const TAG_ROLES = {
      A: 'link', BUTTON: 'button', INPUT: 'textbox', SELECT: 'combobox',
      TEXTAREA: 'textbox', IMG: 'img', H1: 'heading', H2: 'heading',
      H3: 'heading', H4: 'heading', H5: 'heading', H6: 'heading',
      NAV: 'navigation', MAIN: 'main', HEADER: 'banner', FOOTER: 'contentinfo',
      ASIDE: 'complementary', FORM: 'form', DIALOG: 'dialog',
    };
    const INPUT_ROLES = {
      checkbox: 'checkbox', radio: 'radio', range: 'slider',
      number: 'spinbutton', search: 'searchbox', submit: 'button',
      reset: 'button', button: 'button',
    };

    let refCounter = 0;
    const refMap = {};
    // REDACTION: keep in sync with the copies in get_html and tab_watch_start (a test compares them).
    const isSensitiveField = (el) => {
      if (!el || !el.tagName || typeof el.getAttribute !== 'function') return false;
      const tag = el.tagName;
      const ce = String(el.getAttribute('contenteditable') === null ? 'false' : el.getAttribute('contenteditable')).toLowerCase();
      if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT' && ce === 'false') return false;
      const attr = (n) => String(el.getAttribute(n) || '').toLowerCase();
      if (attr('type') === 'password' || String(el.type || '').toLowerCase() === 'password') return true;
      if (/(^|\s)(cc-[a-z-]+|one-time-code|current-password|new-password)(\s|$)/.test(attr('autocomplete'))) return true;
      return /card.?(number|num|no)|cc.?(num|number|exp|csc|cvc|cvv)|cvc|cvv|security.?code|one.?time|otp|totp|2fa|mfa.?code|verification.?code/.test(attr('name') + ' ' + attr('id') + ' ' + attr('inputmode') + ' ' + attr('aria-label'));
    };

    function getRole(el) {
      const explicit = el.getAttribute('role');
      if (explicit && ROLES.has(explicit)) return explicit;
      const tag = el.tagName;
      if (tag === 'INPUT') return INPUT_ROLES[el.type] || 'textbox';
      return TAG_ROLES[tag] || null;
    }

    function getName(el) {
      return el.getAttribute('aria-label')
        || el.getAttribute('alt')
        || el.getAttribute('title')
        || el.getAttribute('placeholder')
        || (el.labels?.[0]?.textContent?.trim())
        || (hasSensitiveInside(el) ? '' : el.textContent?.trim()?.slice(0, 80))
        || '';
    }

    // A container's text must not carry the live text of a sensitive contenteditable / textarea inside it.
    function hasSensitiveInside(el) {
      if (isSensitiveField(el)) return true;
      if (typeof el.querySelectorAll !== 'function') return false;
      for (const f of Array.from(el.querySelectorAll('input, textarea, select, [contenteditable]'))) if (isSensitiveField(f)) return true;
      return false;
    }

    function walk(node, currentDepth) {
      if (currentDepth > (depth || 12)) return null;
      if (node.nodeType !== 1) return null;

      const role = getRole(node);
      const isInteractive = node.matches?.(
        'a, button, input, select, textarea, [tabindex], [onclick], [role=button], [role=link], [contenteditable]'
      );

      const children = [];
      for (const child of node.children || []) {
        const c = walk(child, currentDepth + 1);
        if (c) children.push(c);
      }

      if (!role && !isInteractive && children.length === 0) return null;
      if (!role && children.length === 1) return children[0]; // collapse

      const ref = `ref_${++refCounter}`;
      const entry = { ref, role: role || node.tagName.toLowerCase() };
      refMap[ref] = node;

      const name = getName(node);
      if (name) entry.name = name;

      if (isSensitiveField(node)) entry.value = '[redacted]';
      else if (node.value !== undefined && node.value !== '') entry.value = String(node.value).slice(0, 200);
      if (node.disabled) entry.disabled = true;
      if (node.checked) entry.checked = true;
      if (node.tagName === 'A' && node.href) entry.href = node.href;

      if (children.length > 0) entry.children = children;
      return entry;
    }

    const tree = walk(document.body, 0);
    return { tree, refCount: refCounter };
    /* eslint-enable no-undef */
  }, [maxDepth || 12]);
}

async function actionFind({ tabId, query, selector }) {
  const tid = await resolveTabId({ tabId });
  return executeInTab(tid, (q, sel) => {
    const results = [];
    let refCounter = 0;

    // By CSS selector
    if (sel) {
      try {
        const nodes = document.querySelectorAll(sel);
        for (const el of nodes) {
          if (results.length >= 20) break;
          results.push({
            ref: `ref_${++refCounter}`,
            tag: el.tagName.toLowerCase(),
            role: el.getAttribute('role') || el.tagName.toLowerCase(),
            name: el.getAttribute('aria-label') || el.textContent?.trim()?.slice(0, 80) || '',
            id: el.id || undefined,
          });
        }
        return { results, total: nodes.length };
      } catch (e) {
        return { error: e.message, results: [] };
      }
    }

    // By text content (natural language)
    if (q) {
      const lower = q.toLowerCase();
      const allElements = document.querySelectorAll('*');
      for (const el of allElements) {
        if (results.length >= 20) break;
        const text = (el.textContent || '').trim();
        const label = el.getAttribute('aria-label') || '';
        const placeholder = el.getAttribute('placeholder') || '';
        const alt = el.getAttribute('alt') || '';
        const combined = `${text} ${label} ${placeholder} ${alt}`.toLowerCase();

        if (combined.includes(lower) && el.children.length < 5) {
          results.push({
            ref: `ref_${++refCounter}`,
            tag: el.tagName.toLowerCase(),
            role: el.getAttribute('role') || el.tagName.toLowerCase(),
            name: text.slice(0, 80),
            id: el.id || undefined,
          });
        }
      }
      return { results, total: results.length };
    }

    return { results: [], total: 0 };
  }, [query, selector]);
}

async function actionGetText({ tabId, maxChars }) {
  const tid = await resolveTabId({ tabId });
  return executeInTab(tid, (max) => {
    const article = document.querySelector('article') || document.querySelector('main');
    const source = article || document.body;
    const full = source?.innerText?.trim() || '';
    return {
      title: document.title,
      url: location.href,
      text: full.slice(0, max),
      truncated: full.length > max,
      length: full.length,
    };
  }, [clampMaxChars(maxChars)]);
}

/**
 * Return the outer HTML of an element. Precedence when multiple params
 * are given: `selector` wins, then `ref`, then the whole `<html>` element.
 * Optional: `strip: true` serializes a clone without script/style/noscript/
 * template/svg/iframe/link/meta elements and comments; `maxChars` caps the
 * returned length (default 50000, at most 2,000,000). The result carries
 * `truncated` and `length` (the full length before slicing).
 */
async function actionGetHtml({ tabId, selector, ref, strip, maxChars }) {
  const tid = await resolveTabId({ tabId });
  return executeInTab(tid, (sel, doStrip, max) => {
    // REDACTION: keep in sync with the copies in get_html and tab_watch_start (a test compares them).
    const isSensitiveField = (el) => {
      if (!el || !el.tagName || typeof el.getAttribute !== 'function') return false;
      const tag = el.tagName;
      const ce = String(el.getAttribute('contenteditable') === null ? 'false' : el.getAttribute('contenteditable')).toLowerCase();
      if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT' && ce === 'false') return false;
      const attr = (n) => String(el.getAttribute(n) || '').toLowerCase();
      if (attr('type') === 'password' || String(el.type || '').toLowerCase() === 'password') return true;
      if (/(^|\s)(cc-[a-z-]+|one-time-code|current-password|new-password)(\s|$)/.test(attr('autocomplete'))) return true;
      return /card.?(number|num|no)|cc.?(num|number|exp|csc|cvc|cvv)|cvc|cvv|security.?code|one.?time|otp|totp|2fa|mfa.?code|verification.?code/.test(attr('name') + ' ' + attr('id') + ' ' + attr('inputmode') + ' ' + attr('aria-label'));
    };
    const el = sel ? document.querySelector(sel) : document.documentElement;
    if (!el) return { error: `Element not found: ${sel}` };
    // Always serialize a clone so sensitive values can be blanked without touching the page.
    const clone = el.cloneNode(true);
    const blank = (f) => {
      if (f.tagName !== 'INPUT' && f.tagName !== 'TEXTAREA' && f.tagName !== 'SELECT') { f.textContent = '[redacted]'; return; } // contenteditable
      f.removeAttribute('value');
      f.setAttribute('value', '[redacted]');
      if (f.tagName === 'TEXTAREA') f.textContent = '[redacted]';
      if (f.tagName === 'SELECT') for (const o of Array.from(f.querySelectorAll('option'))) o.removeAttribute('selected');
    };
    if (isSensitiveField(clone)) blank(clone);
    for (const f of Array.from(clone.querySelectorAll('input, textarea, select, [contenteditable]'))) if (isSensitiveField(f)) blank(f);
    // An iframe's srcdoc is an HTML document of its own: its fields cannot be classified here, so drop it.
    for (const fr of Array.from(clone.querySelectorAll('iframe'))) if (typeof fr.removeAttribute === 'function') fr.removeAttribute('srcdoc');
    if (doStrip) {
      for (const n of Array.from(clone.querySelectorAll('script, style, noscript, template, svg, iframe, link, meta'))) n.remove();
      const walker = document.createTreeWalker(clone, 128 /* NodeFilter.SHOW_COMMENT */);
      const comments = [];
      for (let c = walker.nextNode(); c; c = walker.nextNode()) comments.push(c);
      for (const c of comments) c.remove();
    }
    const html = clone.outerHTML;
    return { html: html.slice(0, max), truncated: html.length > max, length: html.length };
  }, [selector || ref || 'html', strip === true, clampMaxChars(maxChars)]);
}

const DEFAULT_MAX_CHARS = 50000;
const MAX_MAX_CHARS = 2000000;

/** Valid positive number (or numeric string) -> floor, capped at 2,000,000; anything else -> 50000. */
function clampMaxChars(v) {
  const n = typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Number(v) : NaN;
  if (!Number.isFinite(n) || n < 1) return DEFAULT_MAX_CHARS;
  return Math.min(Math.floor(n), MAX_MAX_CHARS);
}

// -- Input Simulation --
//
// All coordinate-accepting actions below share the same text-based
// fallback semantics (search common interactive-element selectors, then
// fall back to any element for a plain-text match) and the same realistic
// event sequence (mousedown -> mouseup -> the semantic event), so callers
// get consistent behavior regardless of which action they use. The
// find-by-text snippet is duplicated per action rather than shared via a
// stringified-function/eval trick, so these actions don't newly depend on
// unsafe-eval-tolerant page CSPs (unlike actionEvaluate/actionWait, which
// already accept that trade-off deliberately for their own reasons).

// Pointer actions (click, double-click, triple-click, right-click, hover) share ONE
// in-page implementation, so they all resolve a target the same way (see
// pointerActionInPage). The function must stay self-contained: it is serialised into the page.
function pointerAction(kind, resultKey) {
  return async ({ tabId, selector, text, x, y }) => {
    assertHasTarget({ selector, text, x, y });
    assertValidCoordPair(x, y);
    const tid = await resolveTabId({ tabId });
    const out = await executeInTab(tid, pointerActionInPage, [kind, selector, text, x, y]);
    if (out && out.tag && !out.error) {
      const { tag, ...rest } = out;
      return { [resultKey]: tag, ...rest };
    }
    return out;
  };
}

const actionClick = pointerAction('click', 'clicked');
const actionDoubleClick = pointerAction('double', 'doubleClicked');
const actionTripleClick = pointerAction('triple', 'tripleClicked');
const actionRightClick = pointerAction('right', 'rightClicked');
const actionHover = pointerAction('hover', 'hovered');

/**
 * Runs IN THE PAGE. Finds the target (selector, coordinates, or visible text), performs the
 * pointer action, and describes what was hit.
 *
 * Text resolution prefers interactive targets and never clicks a container:
 *   1. a control whose accessible name matches (aria-label, aria-labelledby, an associated
 *      <label> via for= or wrapping, button/link text, input value/alt/title/placeholder),
 *      and the control of a matching <label>;
 *   2. otherwise a leaf element (no child elements) whose text matches, for script-driven targets.
 * Exact matches (case-insensitive, whitespace-normalised) beat substring matches. A match that
 * contains another match is dropped in favour of the more specific one. Several remaining
 * matches are an ambiguity error, none is "Element not found".
 * @returns {object} { tag, text, element:{tag,role,name,selector}, checked? } or { error }
 */
function pointerActionInPage(kind, sel, txt, cx, cy) {
  const norm = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  // The element list is only built when needed (text resolution, describing the result).
  let allCache = null;
  const getAll = () => {
    if (allCache) return allCache;
    allCache = [];
    const root = document.documentElement || document.body;
    (function collect(n) { for (const c of (n && n.children) || []) { if (c.nodeType === 1) { allCache.push(c); collect(c); } } })(root);
    return allCache;
  };
  const byId = (id) => getAll().find((e) => e.id === id) || null;
  const attr = (e, n) => (typeof e.getAttribute === 'function' ? e.getAttribute(n) : null);
  const tagOf = (e) => String(e.tagName || '').toUpperCase();
  const inputType = (e) => String(attr(e, 'type') || e.type || (tagOf(e) === 'INPUT' ? 'text' : '')).toLowerCase();

  const INTERACTIVE_ROLES = ['button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'switch', 'option', 'combobox', 'textbox'];
  function isVisible(e) {
    if (e.hidden === true) return false;
    try {
      if (typeof e.getClientRects === 'function' && e.getClientRects().length === 0) return false;
      if (typeof getComputedStyle === 'function') {
        const st = getComputedStyle(e);
        if (st && (st.visibility === 'hidden' || st.display === 'none')) return false;
      }
    } catch (err) { /* treat as visible */ }
    return true;
  }
  function isInteractive(e) {
    const t = tagOf(e);
    if (t === 'A') return attr(e, 'href') !== null;
    if (t === 'INPUT') return inputType(e) !== 'hidden';
    if (['BUTTON', 'SELECT', 'TEXTAREA', 'SUMMARY'].includes(t)) return true;
    if (INTERACTIVE_ROLES.includes(String(attr(e, 'role') || '').toLowerCase())) return true;
    if (attr(e, 'onclick') !== null) return true;
    const ti = attr(e, 'tabindex');
    return ti !== null && Number(ti) >= 0;
  }
  let labelsCache = null;
  const getLabels = () => labelsCache || (labelsCache = getAll().filter((e) => tagOf(e) === 'LABEL'));
  function controlOf(label) {
    const f = attr(label, 'for');
    if (f) return byId(f);
    const stack = [...(label.children || [])];
    while (stack.length) {
      const c = stack.shift();
      if (['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(tagOf(c)) && inputType(c) !== 'hidden') return c;
      stack.push(...(c.children || []));
    }
    return null;
  }
  function labelsFor(e) {
    return getLabels().filter((l) => controlOf(l) === e);
  }
  function nameOf(e) {
    const aria = norm(attr(e, 'aria-label'));
    if (aria) return aria;
    const by = attr(e, 'aria-labelledby');
    if (by) {
      const joined = norm(by.split(/\s+/).map((id) => { const r = byId(id); return r ? r.textContent : ''; }).join(' '));
      if (joined) return joined;
    }
    const t = tagOf(e);
    if (['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(t)) {
      const fromLabels = norm(labelsFor(e).map((l) => l.textContent).join(' '));
      if (fromLabels) return fromLabels;
    }
    if (t === 'INPUT') {
      const ty = inputType(e);
      if (['submit', 'button', 'reset'].includes(ty)) return norm(attr(e, 'value') || e.value || (ty === 'submit' ? 'Submit' : ty === 'reset' ? 'Reset' : ''));
      if (ty === 'image') return norm(attr(e, 'alt'));
      return norm(attr(e, 'title') || attr(e, 'placeholder'));
    }
    return norm(e.textContent) || norm(attr(e, 'title'));
  }
  function roleOf(e) {
    const r = attr(e, 'role');
    if (r) return String(r).toLowerCase();
    const t = tagOf(e);
    if (t === 'A') return 'link';
    if (t === 'BUTTON') return 'button';
    if (t === 'SELECT') return 'combobox';
    if (t === 'TEXTAREA') return 'textbox';
    if (t === 'INPUT') {
      const ty = inputType(e);
      if (ty === 'checkbox') return 'checkbox';
      if (ty === 'radio') return 'radio';
      if (['submit', 'button', 'reset', 'image'].includes(ty)) return 'button';
      return 'textbox';
    }
    return '';
  }
  const esc = (v) => (typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(v) : String(v).replace(/[^a-zA-Z0-9_-]/g, '\\$&'));
  function selectorOf(e) {
    const stable = (n) => n.id && n.id.length <= 64 && !/\d{4,}/.test(n.id) && n.id.indexOf(':') === -1 && getAll().filter((o) => o.id === n.id).length === 1;
    const segs = [];
    let n = e;
    while (n && n.nodeType === 1) {
      if (stable(n)) { segs.unshift('#' + esc(n.id)); return segs.join(' > '); }
      const t = tagOf(n).toLowerCase();
      if (t === 'body') { segs.unshift('body'); return segs.join(' > '); }
      if (t === 'html' || !n.parentElement) break;
      const same = Array.prototype.filter.call(n.parentElement.children, (c) => c.tagName === n.tagName);
      segs.unshift(t + ':nth-of-type(' + (same.indexOf(n) + 1) + ')');
      n = n.parentElement;
    }
    return segs.join(' > ');
  }
  const describe = (e) => ({ tag: tagOf(e).toLowerCase(), role: roleOf(e) || null, name: nameOf(e).slice(0, 100), selector: selectorOf(e) });
  const isChecked = (e) => {
    const t = tagOf(e);
    if (t === 'INPUT' && ['checkbox', 'radio'].includes(inputType(e))) return !!e.checked;
    const r = roleOf(e);
    if (r === 'checkbox' || r === 'radio' || r === 'switch') return attr(e, 'aria-checked') === 'true';
    return null;
  };

  let el = null;
  if (cx != null && cy != null) el = document.elementFromPoint(cx, cy);
  else if (sel) el = document.querySelector(sel);
  else if (txt) {
    const want = norm(txt).toLowerCase();
    const interactive = getAll().filter((e) => isInteractive(e) && isVisible(e));
    const tiers = [(s) => s.toLowerCase() === want, (s) => s.toLowerCase().includes(want)];
    let matches = [];
    for (const test of tiers) {
      const found = new Set();
      for (const e of interactive) if (test(nameOf(e))) found.add(e);
      for (const l of getLabels()) {
        if (!test(norm(l.textContent))) continue;
        const c = controlOf(l);
        if (c && interactive.includes(c)) found.add(c);
      }
      matches = [...found];
      // a match containing another match is a container of it: keep the more specific one
      matches = matches.filter((m) => !matches.some((o) => o !== m && m.contains && m.contains(o)));
      if (matches.length) break;
    }
    if (!matches.length) {
      // script-driven targets: a leaf element (no child elements) with matching text
      const leaves = getAll().filter((e) => !(e.children && e.children.length) && isVisible(e) && !isInteractive(e) && norm(e.textContent));
      for (const test of tiers) {
        matches = leaves.filter((e) => test(norm(e.textContent)));
        if (matches.length) break;
      }
    }
    if (!matches.length) return { error: `Element not found: no clickable element matches the text "${norm(txt)}"` };
    const enabled = matches.filter((m) => !m.disabled);
    if (enabled.length) matches = enabled;
    if (matches.length > 1) {
      const list = matches.slice(0, 5).map((m) => `${selectorOf(m)} (${tagOf(m).toLowerCase()} "${nameOf(m).slice(0, 40)}")`).join('; ');
      return { error: `Ambiguous text "${norm(txt)}": ${matches.length} matches: ${list}. Use a selector to choose one.` };
    }
    el = matches[0];
    if (el.disabled) return { error: `Element is disabled: ${selectorOf(el)}` };
  }
  if (!el) return { error: 'Element not found' };

  const fire = (type, init) => el.dispatchEvent(new MouseEvent(type, Object.assign({ bubbles: true, cancelable: true }, init)));
  switch (kind) {
    case 'click':
      fire('mousedown'); fire('mouseup'); fire('click');
      break;
    case 'double':
      fire('mousedown', { detail: 2 }); fire('mouseup', { detail: 2 }); fire('dblclick', { detail: 2 });
      break;
    case 'triple':
      // Real triple-clicks fire three click events with an incrementing `detail`
      // (the UI Events click-count), each preceded by its own mousedown/mouseup.
      for (let i = 1; i <= 3; i++) { fire('mousedown', { detail: i }); fire('mouseup', { detail: i }); fire('click', { detail: i }); }
      break;
    case 'right':
      fire('mousedown', { button: 2 }); fire('mouseup', { button: 2 }); fire('contextmenu', { button: 2 });
      break;
    case 'hover':
      // Fire mouseout/mouseleave on whatever we last hovered, so a sequence of hover calls
      // behaves like real pointer movement rather than leaving every earlier target "hovered".
      if (window.__clawserLastHovered && window.__clawserLastHovered !== el) {
        window.__clawserLastHovered.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
        window.__clawserLastHovered.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }));
      }
      el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
      window.__clawserLastHovered = el;
      break;
    default:
      return { error: `Unknown pointer action: ${kind}` };
  }
  const out = { tag: tagOf(el), text: norm(el.textContent).slice(0, 50), element: describe(el) };
  const checked = isChecked(el);
  if (checked !== null) out.checked = checked;
  return out;
}

async function actionDrag({ tabId, startSelector, startX, startY, endX, endY }) {
  assertValidCoordPair(startX, startY, 'startX/startY');
  assertValidCoordPair(endX, endY, 'endX/endY');
  if (endX === undefined || endY === undefined) throw new Error('endX/endY are required');
  const tid = await resolveTabId({ tabId });
  return executeInTab(tid, (sel, sx, sy, ex, ey) => {
    let el;
    if (sel) el = document.querySelector(sel);
    else if (sx != null && sy != null) el = document.elementFromPoint(sx, sy);
    if (!el) return { error: 'Element not found' };
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: sx || 0, clientY: sy || 0 }));
    el.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: ex, clientY: ey }));
    const dest = document.elementFromPoint(ex, ey);
    dest?.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: ex, clientY: ey }));
    return { dragged: true, destination: dest?.tagName || null };
  }, [startSelector, startX, startY, endX, endY]);
}

async function actionScroll({ tabId, selector, direction, amount }) {
  const dir = (direction || 'down').toLowerCase();
  if (!['up', 'down', 'left', 'right'].includes(dir)) {
    throw new Error(`Invalid direction "${direction}" (expected up/down/left/right, case-insensitive)`);
  }
  const tid = await resolveTabId({ tabId });
  return executeInTab(tid, (sel, normalizedDir, amt) => {
    const pixels = (amt || 3) * 100;
    const target = sel ? document.querySelector(sel) : window;
    if (!target) return { error: 'Scroll target not found' };
    const opts = { behavior: 'smooth' };
    switch (normalizedDir) {
      case 'up': opts.top = -pixels; break;
      case 'down': opts.top = pixels; break;
      case 'left': opts.left = -pixels; break;
      case 'right': opts.left = pixels; break;
    }
    (target === window ? window : target).scrollBy(opts);
    return { scrolled: normalizedDir, pixels };
  }, [selector, dir, amount]);
}

async function actionType({ tabId, selector, text, submit, append }) {
  if (typeof text !== 'string') throw new Error('text is required');
  const tid = await resolveTabId({ tabId });
  return executeInTab(tid, (sel, txt, doSubmit, doAppend) => {
    const el = sel ? document.querySelector(sel) : document.activeElement;
    if (!el) return { error: 'Element not found' };
    if (el.disabled) return { error: 'Element is disabled' };
    el.focus();
    if (el.value !== undefined) {
      el.value = doAppend ? el.value + txt : txt;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else if (el.isContentEditable) {
      el.textContent = doAppend ? el.textContent + txt : txt;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      return { error: 'Element does not accept text input' };
    }
    if (doSubmit) {
      const form = el.closest('form');
      if (form) form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      else el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    }
    return { typed: txt.length + ' chars', appended: !!doAppend, submitted: !!doSubmit };
  }, [selector, text, submit, !!append]);
}

async function actionKey({ tabId, key }) {
  const tid = await resolveTabId({ tabId });
  return executeInTab(tid, (k) => {
    const parts = k.split('+');
    const keyName = parts.pop();
    const opts = {
      key: keyName, bubbles: true, cancelable: true,
      ctrlKey: parts.includes('ctrl') || parts.includes('Control'),
      shiftKey: parts.includes('shift') || parts.includes('Shift'),
      altKey: parts.includes('alt') || parts.includes('Alt'),
      metaKey: parts.includes('meta') || parts.includes('Meta') || parts.includes('cmd'),
    };
    const target = document.activeElement || document.body;
    target.dispatchEvent(new KeyboardEvent('keydown', opts));
    target.dispatchEvent(new KeyboardEvent('keypress', opts));
    target.dispatchEvent(new KeyboardEvent('keyup', opts));
    return { key: k };
  }, [key]);
}

// -- Form --

async function actionFormInput({ tabId, selector, value }) {
  if (!selector) throw new Error('selector is required');
  const tid = await resolveTabId({ tabId });
  return executeInTab(tid, (sel, val) => {
    const el = document.querySelector(sel);
    if (!el) return { error: `Element not found: ${sel}` };
    const FORM_TAGS = new Set(['INPUT', 'SELECT', 'TEXTAREA']);
    if (!FORM_TAGS.has(el.tagName)) return { error: `Element is not a form control: ${el.tagName}` };
    if (el.disabled) return { error: 'Element is disabled' };
    if (el.type === 'checkbox' || el.type === 'radio') {
      el.checked = !!val;
    } else {
      el.value = val;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { set: sel, value: String(val).slice(0, 100) };
  }, [selector, value]);
}

async function actionSelectOption({ tabId, selector, value, text }) {
  if (!selector) throw new Error('selector is required');
  if (value === undefined && text === undefined) throw new Error('value or text is required');
  const tid = await resolveTabId({ tabId });
  return executeInTab(tid, (sel, val, txt) => {
    const el = document.querySelector(sel);
    if (!el || el.tagName !== 'SELECT') return { error: 'Select element not found' };
    // value takes precedence over text if both are given, rather than
    // whichever matches first across the option list.
    const matches = (opt) => (val != null ? opt.value === val : opt.textContent?.trim() === txt);
    for (const opt of el.options) {
      if (matches(opt)) {
        opt.selected = true;
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { selected: opt.value, text: opt.textContent?.trim() };
      }
    }
    return { error: 'Option not found' };
  }, [selector, value, text]);
}

// -- Execution --

async function actionEvaluate({ tabId, script }) {
  if (!script) throw new Error('script is required');
  const tid = await resolveTabId({ tabId });
  return executeInTab(tid, (code) => {
    try {
      const result = (0, eval)(code); // indirect eval — global scope
      if (result === undefined) return { result: 'undefined' };
      if (typeof result === 'function') return { result: '[Function]' };
      try { return { result: JSON.parse(JSON.stringify(result)) }; } catch {
        return { result: String(result) };
      }
    } catch (e) {
      return { error: e.message };
    }
  }, [script]);
}

// `wait` supports a CSS selector or visible text only. It never evaluates page-supplied code:
// the former `condition` expression was an eval path that bypassed `evaluate`'s capability gate.
async function actionWait({ tabId, selector, text, timeout, condition }, signal) {
  if (condition !== undefined && condition !== null && condition !== '') {
    throw new Error('wait no longer accepts a "condition" expression; use "selector" or "text"');
  }
  if (!selector && !text) throw new Error('selector or text is required');
  if (selector !== undefined && selector !== null && typeof selector !== 'string') throw new Error('selector must be a string');
  if (text !== undefined && text !== null && typeof text !== 'string') throw new Error('text must be a string');
  const tid = await resolveTabId({ tabId });
  const ms = timeout || 10000;
  if (signal?.aborted) throw cancelledError();
  // On cancel, tell the page to stop polling (same flag as `wait_cancel`).
  signal?.addEventListener('abort', () => {
    executeInTab(tid, () => { window.__clawserWaitCancelled = true; }).catch(() => {});
  }, { once: true });

  return executeInTab(tid, (sel, wantText, timeoutMs) => {
    // Reset any stale cancellation flag from a previous wait on this page.
    window.__clawserWaitCancelled = false;

    return new Promise((resolve) => {
      const start = Date.now();
      let delay = 100;

      function check() {
        if (window.__clawserWaitCancelled) {
          window.__clawserWaitCancelled = false;
          return resolve({ found: false, cancelled: true, elapsed: Date.now() - start });
        }
        if (sel) {
          const el = document.querySelector(sel);
          if (el) return resolve({ found: true, elapsed: Date.now() - start });
        }
        if (wantText) {
          const body = document.body;
          if (body && (body.innerText || '').includes(wantText)) return resolve({ found: true, elapsed: Date.now() - start });
        }
        if (Date.now() - start > timeoutMs) {
          return resolve({ found: false, timeout: true, elapsed: Date.now() - start });
        }
        delay = Math.min(delay * 1.2, 500); // light backoff, capped at 500ms
        setTimeout(check, delay);
      }
      check();
    });
  }, [selector || null, text || null, ms]);
}

/** Cancel an in-progress `wait` action on the given tab, if any. */
async function actionWaitCancel({ tabId } = {}) {
  const tid = await resolveTabId({ tabId });
  await executeInTab(tid, () => { window.__clawserWaitCancelled = true; });
  return { tabId: tid, cancelled: true };
}

// -- Monitoring --

async function actionConsole({ tabId, clear }) {
  const tid = await resolveTabId({ tabId });

  // Inject console interceptor if not already done
  await executeInTab(tid, () => {
    if (window.__clawser_console_hooked) return;
    window.__clawser_console_hooked = true;
    window.__clawser_console_buffer = [];

    for (const level of ['log', 'warn', 'error', 'info', 'debug']) {
      const orig = console[level].bind(console);
      console[level] = (...args) => {
        orig(...args);
        const buf = window.__clawser_console_buffer;
        buf.push({
          level,
          message: args.map((a) => {
            try { return typeof a === 'object' ? JSON.stringify(a) : String(a); }
            catch { return String(a); }
          }).join(' '),
          timestamp: Date.now(),
        });
        if (buf.length > 200) buf.splice(0, buf.length - 200);
      };
    }
  });

  // Read buffer
  const entries = await executeInTab(tid, (doClear) => {
    const buf = window.__clawser_console_buffer || [];
    const copy = [...buf];
    if (doClear) buf.length = 0;
    return copy;
  }, [!!clear]);

  return { entries: (entries || []).map((e) => ({ ...e, message: scrubConsoleText(e && e.message) })) };
}

/** An address with credentials, query values and fragment removed: `https://h/p?token=[redacted]`. */
function redactUrl(url) {
  try {
    const u = new URL(String(url));
    u.username = '';
    u.password = '';
    u.hash = '';
    const keys = [...new Set([...u.searchParams.keys()])];
    u.search = '';
    const base = u.toString();
    return keys.length ? `${base}?${keys.map((k) => `${encodeURIComponent(k)}=[redacted]`).join('&')}` : base;
  } catch {
    return '[unparseable address]';
  }
}

/** Console text with the obvious secrets blanked: bearer tokens, JWTs, `key=value` for secret-looking keys, long hex/base64 runs. */
function scrubConsoleText(text) {
  return String(text)
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/=-]{8,}/gi, 'Bearer [redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, '[redacted jwt]')
    .replace(/(\b(?:pass(?:word|wd)?|pwd|secret|token|api[_-]?key|auth|session|cookie|otp|cvc|cvv|card(?:number)?)["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&}]+)/gi, '$1[redacted]')
    .replace(/\b[A-Fa-f0-9]{32,}\b/g, '[redacted]')
    .slice(0, 1000);
}

async function actionNetwork({ tabId, urlPattern, clear }) {
  const tid = await resolveTabId({ tabId });
  let buf = networkBuffers.get(tid) || [];

  let entries = buf;
  if (urlPattern) {
    entries = buf.filter((e) => e.url.includes(urlPattern));
  }

  if (clear) {
    networkBuffers.set(tid, []);
  }

  // Redaction (CLW-XT-14): a request address can carry a token in its query or fragment or a password in its
  // credentials, so the page sees the address without them. (No headers or cookies are ever recorded.)
  return { entries: entries.map((e) => ({ ...e, url: redactUrl(e.url) })) };
}

/**
 * Read the audit log of actions this extension has executed, including which
 * tab/page requested each one. Read-only from a page: the log can only be
 * cleared from the extension's own UI (see clearAuditLog / handleUiMessage).
 */
async function actionAuditLog() {
  await loadAudit();
  return { entries: [...auditLog] };
}

async function clearAuditLog() {
  await loadAudit();
  const n = auditLog.length;
  auditLog.length = 0;
  if (auditSaveTimer) { clearTimeout(auditSaveTimer); auditSaveTimer = null; }
  try { await chrome.storage.local.set({ [AUDIT_KEY]: [] }); } catch { /* best effort */ }
  return n;
}

// -- Cookies --

async function actionCookies({ url }) {
  if (!url) throw new Error('url is required');
  if (!chrome.cookies) throw new Error('cookies permission not available');
  const cookies = await chrome.cookies.getAll({ url });
  return {
    cookies: cookies.map((c) => ({
      name: c.name,
      value: c.value.slice(0, 200),
      domain: c.domain,
      path: c.path,
      secure: c.secure,
      httpOnly: c.httpOnly,
      sameSite: c.sameSite,
      expirationDate: c.expirationDate,
    })),
  };
}

// -- CORS-free Fetch --

const SSRF_BLOCK_RE = /^(127\.|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|0\.|169\.254\.|fc|fd|fe80|::ffff:|0x|0177)/i;
const SSRF_DECIMAL_RE = /^\d+$/;

function isBlockedHost(hostname) {
  return SSRF_BLOCK_RE.test(hostname) ||
    SSRF_DECIMAL_RE.test(hostname) ||
    hostname === 'localhost' || hostname === '::1' || hostname === '[::1]';
}

const CORS_FETCH_MAX_BODY = 2 * 1024 * 1024; // 2 MB

async function actionCorsFetch({ url, method = 'GET', headers = {}, body }, signal) {
  if (!url) throw new Error('url is required');

  let parsed;
  try { parsed = new URL(url); } catch {
    throw new Error(`Invalid URL: ${url}`);
  }

  // SSRF check on request URL
  const hostname = parsed.hostname.toLowerCase();
  if (isBlockedHost(hostname) || parsed.protocol === 'file:') {
    throw new Error(`Blocked: fetching private/reserved address "${hostname}" is not allowed`);
  }

  const opts = { method, headers: headers || {}, redirect: 'follow' };
  if (signal) opts.signal = signal;
  if (body && method !== 'GET') opts.body = body;

  const resp = await fetch(url, opts);

  // Post-redirect SSRF check
  if (resp.redirected) {
    const finalHost = new URL(resp.url).hostname.toLowerCase();
    if (isBlockedHost(finalHost)) {
      throw new Error(`Redirect to private/reserved address blocked: ${finalHost}`);
    }
  }

  const text = await resp.text();
  const cappedBody = text.length > CORS_FETCH_MAX_BODY
    ? text.slice(0, CORS_FETCH_MAX_BODY) + '\n... (truncated at 2MB)'
    : text;

  const respHeaders = {};
  resp.headers.forEach((v, k) => { respHeaders[k] = v; });

  return { status: resp.status, headers: respHeaders, body: cappedBody };
}

// -- WebMCP --

async function actionWebmcpDiscover({ tabId }) {
  const tid = await resolveTabId({ tabId });

  const pageResult = await executeInTab(tid, () => {
    const markers = [];

    // <meta name="webmcp" content="...">
    const metas = document.querySelectorAll('meta[name="webmcp"], meta[name="mcp"]');
    for (const m of metas) {
      markers.push({ type: 'meta', name: m.name, content: m.content });
    }

    // <link rel="mcp" href="...">
    const links = document.querySelectorAll('link[rel="mcp"]');
    for (const l of links) {
      markers.push({ type: 'link', rel: l.rel, href: l.href });
    }

    // navigator.modelContext
    if (typeof navigator !== 'undefined' && navigator.modelContext) {
      markers.push({ type: 'navigator.modelContext', value: JSON.stringify(navigator.modelContext) });
    }

    return { url: location.href, markers };
  });

  // Also check .well-known/mcp
  try {
    const tab = await chrome.tabs.get(tid);
    if (tab.url) {
      const origin = new URL(tab.url).origin;
      const resp = await fetch(`${origin}/.well-known/mcp`, { signal: AbortSignal.timeout(3000) });
      if (resp.ok) {
        const text = await resp.text();
        pageResult.wellKnown = { url: `${origin}/.well-known/mcp`, content: text.slice(0, 5000) };
      }
    }
  } catch {
    // .well-known not available — fine
  }

  return pageResult;
}

// -- WebMCP tools in other tabs --
//
// A page that implements WebMCP registers tools on `document.modelContext`.
// Nothing here runs on every page: a function is injected into the MAIN world of
// a tab only when Clawser asks to list or call that tab's tools, so the page's
// own `document.modelContext` (and not an isolated-world copy) is what is read.
// Everything the page returns is untrusted data and is clamped here.
//
// Reading shapes handled (Chrome's native API and the @mcp-b/global polyfill):
//   document.modelContext.getTools()                    -> RegisteredTool[]   (inputSchema: object | JSON string)
//   document.modelContext.executeTool(tool, jsonString) -> Promise<string|null>
//   navigator.modelContextTesting.listTools() / .executeTool(name, jsonString)   (older Chrome previews)

const WEBMCP_LIMITS = {
  maxTabs: 50,
  maxTools: 100,
  maxText: 2000,
  maxSchemaChars: 20000,
  maxArgsChars: 100000,
  maxResultChars: 100000,
  callTimeoutMs: 30000,
};

function isWebPage(url) {
  try {
    const p = new URL(url).protocol;
    return p === 'http:' || p === 'https:';
  } catch {
    return false;
  }
}

/** Runs IN THE PAGE (serialized by executeScript): must not reference anything outside itself. */
async function pageListWebmcpTools(limits) {
  const clip = (s, n) => (typeof s === 'string' && s.length > n ? s.slice(0, n) : s);
  const toSchema = (s) => {
    let v = s;
    if (typeof v === 'string') { try { v = JSON.parse(v); } catch { v = null; } }
    if (!v || typeof v !== 'object') return { type: 'object', properties: {} };
    if (JSON.stringify(v).length > limits.maxSchemaChars) return { type: 'object', properties: {}, 'x-truncated': true };
    return v;
  };
  const mc = typeof document !== 'undefined' ? document.modelContext : undefined;
  const testing = typeof navigator !== 'undefined' ? navigator.modelContextTesting : undefined;
  let api = null;
  let raw = [];
  if (mc && typeof mc.getTools === 'function') {
    api = 'document.modelContext';
    raw = await mc.getTools();
  } else if (testing && typeof testing.listTools === 'function') {
    api = 'navigator.modelContextTesting';
    raw = testing.listTools();
  }
  if (!api) return { api: null, tools: [] };
  const tools = [];
  for (const t of Array.from(raw || []).slice(0, limits.maxTools)) {
    if (!t || typeof t.name !== 'string' || !t.name) continue;
    const tool = {
      name: clip(t.name, 128),
      title: clip(typeof t.title === 'string' ? t.title : '', 200),
      description: clip(typeof t.description === 'string' ? t.description : '', limits.maxText),
      inputSchema: toSchema(t.inputSchema),
    };
    // Only the cautious hint is forwarded: a page's claim that a tool is read-only is not evidence.
    if (t.annotations && t.annotations.destructiveHint === true) tool.annotations = { destructiveHint: true };
    tools.push(tool);
  }
  return { api, tools };
}

/** Runs IN THE PAGE. Returns { ok, text, truncated } or { ok: false, error }. */
async function pageCallWebmcpTool(name, argsJson, timeoutMs, maxChars) {
  const mc = typeof document !== 'undefined' ? document.modelContext : undefined;
  const testing = typeof navigator !== 'undefined' ? navigator.modelContextTesting : undefined;
  const run = async () => {
    if (mc && typeof mc.getTools === 'function') {
      const tool = (await mc.getTools()).find((t) => t && t.name === name);
      if (!tool) throw new Error('No WebMCP tool named "' + name + '" on this page');
      if (typeof mc.executeTool === 'function') return mc.executeTool(tool, argsJson);
      if (typeof tool.execute === 'function') return tool.execute(JSON.parse(argsJson));
      throw new Error('This page does not let its WebMCP tools be executed from outside');
    }
    if (testing && typeof testing.executeTool === 'function') return testing.executeTool(name, argsJson);
    throw new Error('This page exposes no WebMCP API');
  };
  let timer;
  try {
    const raw = await Promise.race([
      run(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('WebMCP tool timed out after ' + timeoutMs + ' ms')), timeoutMs); }),
    ]);
    let text = typeof raw === 'string' ? raw : JSON.stringify(raw === undefined ? null : raw);
    if (typeof text !== 'string') text = String(raw);
    const truncated = text.length > maxChars;
    return { ok: true, text: truncated ? text.slice(0, maxChars) : text, truncated };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * List the WebMCP tools of one tab (`tabId`) or of every open http(s) tab.
 * @returns {Promise<{ pages: Array<{ tabId: number, url: string, origin: string, title: string, api: string, tools: object[] }>, skipped: number }>}
 */
async function actionWebmcpListTools({ tabId } = {}) {
  let tabs;
  if (tabId !== undefined && tabId !== null) {
    const tab = await chrome.tabs.get(tabId);
    if (!isWebPage(tab.url)) throw new Error('WebMCP tools can only be read from http(s) pages');
    tabs = [tab];
  } else {
    const grants = await readSites();
    tabs = (await chrome.tabs.query({})).filter((t) => t.id !== undefined && isWebPage(t.url) && hasClass(t.url, grants, 'read')).slice(0, WEBMCP_LIMITS.maxTabs);
  }
  let skipped = 0;
  const pages = [];
  await Promise.all(tabs.map(async (tab) => {
    try {
      const found = await executeInTab(tab.id, pageListWebmcpTools, [WEBMCP_LIMITS]);
      if (found && found.api && found.tools.length) {
        pages.push({ tabId: tab.id, url: tab.url, origin: new URL(tab.url).origin, title: tab.title || '', api: found.api, tools: found.tools });
      }
    } catch {
      skipped++; // restricted page (chrome web store, devtools), discarded tab, or mid-navigation
    }
  }));
  pages.sort((a, b) => a.tabId - b.tabId);
  return { pages, skipped };
}

/**
 * Call one WebMCP tool in one tab. `expectedOrigin` is required: the caller listed
 * the tool on that origin, and a tab that has since navigated elsewhere must not
 * receive the call.
 */
async function actionWebmcpCallTool({ tabId, name, arguments: args, expectedOrigin, timeoutMs } = {}) {
  if (tabId === undefined || tabId === null) throw new Error('tabId is required');
  if (typeof name !== 'string' || !name) throw new Error('name is required');
  if (typeof expectedOrigin !== 'string' || !expectedOrigin) throw new Error('expectedOrigin is required');
  const argsJson = JSON.stringify(args === undefined ? {} : args);
  if (argsJson.length > WEBMCP_LIMITS.maxArgsChars) throw new Error('arguments are too large');
  const budget = Math.min(Math.max(Number(timeoutMs) || WEBMCP_LIMITS.callTimeoutMs, 1000), WEBMCP_LIMITS.callTimeoutMs);

  const startedAt = Date.now();
  const tab = await chrome.tabs.get(tabId);
  let origin = null;
  let outcome = { success: false, error: null };
  try {
    if (!isWebPage(tab.url)) throw new Error('WebMCP tools can only be called on http(s) pages');
    origin = new URL(tab.url).origin;
    if (origin !== expectedOrigin) throw new Error(`Tab ${tabId} is now on ${origin}, not ${expectedOrigin}; list its tools again`);
    const res = await executeInTab(tabId, pageCallWebmcpTool, [name, argsJson, budget, WEBMCP_LIMITS.maxResultChars]);
    if (!res) throw new Error('The page did not answer');
    if (!res.ok) throw new Error(res.error);
    outcome = { success: true, error: null };
    return { tabId, origin, name, text: res.text, truncated: res.truncated };
  } catch (e) {
    outcome = { success: false, error: e.message || String(e) };
    throw e;
  } finally {
    // The router's own entry says who asked; this one says which tool ran, on which origin.
    // Arguments and results are never logged.
    recordAudit({ timestamp: startedAt, action: 'webmcp_call_tool', tabId, url: origin || tab.url || null, tool: name, success: outcome.success, error: outcome.error });
  }
}

// ── Tab Watch ─────────────────────────────────────────────────────

/** @type {Set<number>} Tab IDs currently being watched */
const watchedTabs = new Set();

/**
 * Start watching a tab for new DOM nodes under a selector.
 * Injects a MutationObserver that buffers new text content.
 */
async function actionTabWatchStart({ tabId, selector, siteProfile }) {
  const tid = await resolveTabId({ tabId });

  // Resolve selector from site profile if provided
  const sel = selector || SITE_PROFILES[siteProfile]?.containerSelector;
  if (!sel) throw new Error('selector or valid siteProfile is required');

  const profile = siteProfile ? (SITE_PROFILES[siteProfile] || null) : null;
  const msgSelector = profile?.messageSelector || null;
  const senderSelector = profile?.senderSelector || null;

  await executeInTab(tid, (containerSel, msgSel, senderSel) => {
    // Clean up any existing watcher
    if (window.__clawserWatchObserver) {
      window.__clawserWatchObserver.disconnect();
    }
    window.__clawserWatchBuffer = [];
    window.__clawserWatchSeen = window.__clawserWatchSeen || new Set();

    const container = document.querySelector(containerSel);
    if (!container) {
      window.__clawserWatchBuffer.push({
        text: `[watch-error] Container not found: ${containerSel}`,
        sender: 'system',
        timestamp: Date.now(),
      });
      return { started: false, error: `Container not found: ${containerSel}` };
    }

    // Snapshot existing children so we only report NEW messages
    if (msgSel) {
      container.querySelectorAll(msgSel).forEach(el => {
        window.__clawserWatchSeen.add(el);
      });
    } else {
      for (const child of container.children) {
        window.__clawserWatchSeen.add(child);
      }
    }

    // REDACTION: keep in sync with the copies in read_page and get_html (a test compares them).
    const isSensitiveField = (el) => {
      if (!el || !el.tagName || typeof el.getAttribute !== 'function') return false;
      const tag = el.tagName;
      const ce = String(el.getAttribute('contenteditable') === null ? 'false' : el.getAttribute('contenteditable')).toLowerCase();
      if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT' && ce === 'false') return false;
      const attr = (n) => String(el.getAttribute(n) || '').toLowerCase();
      if (attr('type') === 'password' || String(el.type || '').toLowerCase() === 'password') return true;
      if (/(^|\s)(cc-[a-z-]+|one-time-code|current-password|new-password)(\s|$)/.test(attr('autocomplete'))) return true;
      return /card.?(number|num|no)|cc.?(num|number|exp|csc|cvc|cvv)|cvc|cvv|security.?code|one.?time|otp|totp|2fa|mfa.?code|verification.?code/.test(attr('name') + ' ' + attr('id') + ' ' + attr('inputmode') + ' ' + attr('aria-label'));
    };
    const redactedText = (node) => {
      if (isSensitiveField(node)) return '[redacted]';
      const clone = node.cloneNode(true);
      for (const f of Array.from(clone.querySelectorAll('input, textarea, select, [contenteditable]'))) {
        if (isSensitiveField(f)) f.textContent = '[redacted]';
      }
      return clone.textContent?.trim() || '';
    };

    function extractMessage(node) {
      if (window.__clawserWatchSeen.has(node)) return null;
      window.__clawserWatchSeen.add(node);

      const text = redactedText(node);
      let sender = 'unknown';

      if (senderSel) {
        const senderEl = node.querySelector(senderSel);
        if (senderEl) sender = senderEl.textContent?.trim() || 'unknown';
      }

      if (!text) return null;
      return { text: text.slice(0, 2000), sender, timestamp: Date.now() };
    }

    window.__clawserWatchObserver = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node.nodeType !== 1) continue; // Element nodes only

          if (msgSel) {
            // Site profile mode: check if the added node IS a message,
            // then check descendants. querySelectorAll only matches
            // descendants, so we check the node itself separately.
            if (node.matches?.(msgSel)) {
              const msg = extractMessage(node);
              if (msg) window.__clawserWatchBuffer.push(msg);
            }
            for (const target of node.querySelectorAll(msgSel)) {
              const msg = extractMessage(target);
              if (msg) window.__clawserWatchBuffer.push(msg);
            }
          } else {
            // Custom selector mode: the added node itself is the message
            const msg = extractMessage(node);
            if (msg) window.__clawserWatchBuffer.push(msg);
          }
        }
      }
      // Cap buffer
      if (window.__clawserWatchBuffer.length > 100) {
        window.__clawserWatchBuffer.splice(0, window.__clawserWatchBuffer.length - 100);
      }
    });

    window.__clawserWatchObserver.observe(container, { childList: true, subtree: !!msgSel });
    return { started: true };
  }, [sel, msgSelector, senderSelector]);

  watchedTabs.add(tid);
  return { tabId: tid, watching: true, selector: sel, siteProfile: siteProfile || null };
}

/**
 * Poll buffered messages from a watched tab.
 */
async function actionTabWatchPoll({ tabId }) {
  const tid = await resolveTabId({ tabId });

  const messages = await executeInTab(tid, () => {
    const buf = window.__clawserWatchBuffer || [];
    const copy = [...buf];
    buf.length = 0;
    return copy;
  });

  return { tabId: tid, messages: messages || [] };
}

/**
 * Stop watching a tab — disconnect observer and clean up.
 */
async function actionTabWatchStop({ tabId }) {
  const tid = await resolveTabId({ tabId });

  await executeInTab(tid, () => {
    if (window.__clawserWatchObserver) {
      window.__clawserWatchObserver.disconnect();
      window.__clawserWatchObserver = null;
    }
    window.__clawserWatchBuffer = [];
    window.__clawserWatchSeen = null;
  });

  watchedTabs.delete(tid);
  return { tabId: tid, watching: false };
}

/**
 * Site profile presets — DOM selectors for popular web apps.
 * NOTE: Duplicated in web/clawser-channel-tabwatch.js (which uses inputSelector/sendMethod
 * for outbound responses). Extension service workers can't import ES modules, so the
 * duplication is intentional. Keep both copies in sync when updating selectors.
 */
const SITE_PROFILES = {
  slack: {
    containerSelector: '[data-qa="slack_kit_list"]',
    messageSelector: '[data-qa="virtual-list-item"]',
    senderSelector: '[data-qa="message_sender_name"]',
    inputSelector: '[data-qa="message_input"] [contenteditable]',
    sendMethod: 'enter',
  },
  gmail: {
    containerSelector: 'table.F.cf.zt',
    messageSelector: 'tr.zA',
    senderSelector: '.yW .yP, .yW .zF',
    inputSelector: '.Am.Al.editable',
    sendMethod: 'ctrl+enter',
  },
  discord: {
    containerSelector: 'ol[data-list-id="chat-messages"]',
    messageSelector: 'li[id^="chat-messages-"]',
    senderSelector: 'h3 span[class*="username"]',
    inputSelector: 'div[role="textbox"]',
    sendMethod: 'enter',
  },
};

// Clean up watch state when tabs close
chrome.tabs.onRemoved.addListener((tabId) => {
  watchedTabs.delete(tabId);
});

// ── Background Scheduler (Tier 1: chrome.alarms) ──────────────────
//
// This tier detects which routines are due and delegates *actual*
// execution into a live Clawser tab — it cannot execute a routine's
// action itself (no ES module imports in an MV3 service worker, and no
// access to the page's orchestrator/gateway/agent objects even if it
// could). See web/clawser-extension-routine-bridge.js in the main repo
// for the page-side half of this handoff.
//
// Tab tracking: the page announces itself via a 'workspace_ready'
// notify message (relayed by content.js) once its own agent has booted;
// we remember that tab's id/url. When a routine is due:
//   1. If the remembered tab is still open at the same URL, ask it to
//      run the routine (push message) and wait for a 'routine_executed'
//      notify back.
//   2. Otherwise, if we at least know the workspace's URL, open a new
//      background tab there, wait for its own 'workspace_ready', then
//      do the same handoff — and close the tab we opened once done.
//   3. If we've never seen a live workspace at all, log that execution
//      was skipped rather than pretending it succeeded.

const SCHEDULER_ALARM_NAME = 'clawser-scheduler';
const ROUTINE_EXEC_TIMEOUT_MS = 30000;
/** A watch check loads the watched page in a background tab first, which alone can take
 * longer than 30 s on a slow site; closing the tab mid-check would fail every check. */
const MONITOR_EXEC_TIMEOUT_MS = 120000;

/** A workflow asks the person before every step that changes a page and waits up to 5 minutes for each answer
 * (clawser counts no answer as "denied", which ends the run). The page replies as soon as the run settles, so this
 * is only the limit for a page that never answers. Closing the tab while a question is open, or after a click was
 * sent, would leave the run "Outcome uncertain". */
const WORKFLOW_EXEC_TIMEOUT_MS = 15 * 60000;
/** Chrome stops an idle service worker after 30 s and a hidden tab's heartbeat can be slower than that, so a
 * workflow wait calls an extension API this often. */
const WORKFLOW_KEEPALIVE_MS = 20000;

function routineTimeoutMs(routine) {
  if (isWorkflowRoutine(routine)) return WORKFLOW_EXEC_TIMEOUT_MS;
  return isMonitorRoutine(routine) ? MONITOR_EXEC_TIMEOUT_MS : ROUTINE_EXEC_TIMEOUT_MS;
}
/** The page can take a while to connect (slow boot; the locked runner starts early but not instantly). */
const TAB_OPEN_WAIT_MS = 60000;

/** @type {{tabId: number, url: string, wsId: string|null, lastSeen: number}|null} */
let lastKnownWorkspaceTab = null;

/** @type {Map<string, {resolve: Function, timer: ReturnType<typeof setTimeout>}>} routineId -> pending execution */
const pendingRoutineExecutions = new Map();

/** @type {Map<number, Function>} tabId -> resolve fn, for tabs we're waiting on to report ready */
const pendingReadyWaiters = new Map();

/** Tabs the scheduler opened for a routine and will close again. Browser-task
 * drafts and requests must never be delivered to one of these. */
const schedulerOwnedTabs = new Set();

/** True while an alarm is processing due routines, so a slow run is not
 * started a second time by the next minute's alarm. */
let schedulerBusy = false;

// ── Workspace reference (survives service-worker restarts) ────────
//
// lastKnownWorkspaceTab alone lives in memory and is lost when the worker is
// killed. {wsId, url, lastSeen} is mirrored to chrome.storage.local so a cold
// start can still open the workspace in a background tab.

/** Workspace ids. Shared contract with clawser (docs/BROWSER-TASKS.md): /^[A-Za-z0-9_-]{1,80}$/;
 * clawser generates `ws_<base36>_<4 hex>` and 'default'. */
const WORKSPACE_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const isWorkspaceId = (v) => typeof v === 'string' && WORKSPACE_ID_RE.test(v);
const WORKSPACE_REF_KEY = 'workspaceRef';

/** tabId -> { locked, capabilities } as last announced by that tab's workspace_ready / ping reply.
 * A locked tab (vault passphrase prompt showing) can run only btask_monitor routines. */
const tabLockStates = new Map();
const LOCKED_SKIP_KEY = 'btaskLockedSkip';
const MONITOR_CAPABILITY = 'btask_monitor';

function cleanCapabilities(list) {
  return Array.isArray(list) ? list.filter((c) => typeof c === 'string').map((c) => c.slice(0, 40)).slice(0, 10) : [];
}

/** Can a tab in this state be sent this kind of routine? */
function tabAdmits(state, isMonitor) {
  if (!state || !state.locked) return true;
  return isMonitor && state.capabilities.includes(MONITOR_CAPABILITY);
}

const lockedResult = () => ({ success: false, error: 'not run: Clawser is locked', locked: true });

async function setLockedSkip(on) {
  try {
    if (on) await chrome.storage?.session?.set({ [LOCKED_SKIP_KEY]: { at: Date.now() } });
    else await chrome.storage?.session?.remove(LOCKED_SKIP_KEY);
  } catch { /* status is best-effort */ }
}

async function getLockedSkip() {
  try { return !!(await chrome.storage?.session?.get(LOCKED_SKIP_KEY))?.[LOCKED_SKIP_KEY]; } catch { return false; }
}

function isMonitorRoutine(r) {
  return r?.action?.type === 'btask_monitor' || r?.actionType === 'btask_monitor';
}

/** A scheduled workflow can click and fill in forms, so it is started at most once per due time and never retried. */
function isWorkflowRoutine(r) {
  return r?.action?.type === 'btask_workflow' || r?.actionType === 'btask_workflow';
}

/** Remember the live workspace tab (memory now, storage.local best-effort) if its origin is allowed. */
function rememberWorkspace({ tabId, url, wsId }) {
  const lastSeen = Date.now();
  lastKnownWorkspaceTab = { tabId, url, wsId, lastSeen };
  persistWorkspaceRef({ wsId, url, lastSeen }).catch(() => {});
}

async function persistWorkspaceRef(ref) {
  if (!isClawserUrl(ref.url, await getTrustedOrigins())) return;
  await chrome.storage.local.set({ [WORKSPACE_REF_KEY]: ref });
}

/** Load the persisted reference once at worker start; a live message that arrived first wins. */
async function loadWorkspaceRef() {
  try {
    const stored = (await chrome.storage.local.get(WORKSPACE_REF_KEY))?.[WORKSPACE_REF_KEY];
    if (!stored || typeof stored !== 'object') return;
    const { wsId, url, lastSeen } = stored;
    if (wsId !== null && !isWorkspaceId(wsId)) return;
    if (typeof url !== 'string' || url.length > BTASK_MAX_URL) return;
    if (!isClawserUrl(url, await getTrustedOrigins())) return; // origin no longer allowed: do not open it
    if (!lastKnownWorkspaceTab) {
      lastKnownWorkspaceTab = { tabId: -1, url, wsId, lastSeen: Number.isFinite(lastSeen) ? lastSeen : 0 };
    }
  } catch { /* storage unavailable: behave as a fresh start */ }
}

const workspaceRefLoaded = loadWorkspaceRef();

// ── Routine sync from the page ────────────────────────────────────
//
// The page and the extension have separate IndexedDB stores (different
// origins), so the page pushes its schedulable routines here. The extension
// never receives an action payload: it only learns when each routine is due
// and asks the page to run it by id.

const SYNC_MAX_ROUTINES = 500;
const SYNC_MAX_NAME = 200;
const SYNC_MIN_INTERVAL_MS = 60000;
const SYNC_MAX_INTERVAL_MS = 366 * 24 * 3600 * 1000;
/** Ids of routines synced from the page. Counterpart: SAFE_ID in clawser
 * web/clawser-extension-routine-bridge.js (which filters what is sent). Clawser generates
 * `routine_<n>` (clawser-routines.js) and `btask_<definitionId>` (clawser-btask-monitor.mjs). */
const SYNC_ID_RE = /^[A-Za-z0-9_.:-]{1,100}$/;

/** Browser-task DEFINITION ids. Shared contract with clawser: ID_RE in
 * web/clawser-btask-store.mjs (also docs/BROWSER-TASKS.md). The extension never receives a
 * definition id on its own (a synced routine carries no action payload); it only sees one
 * embedded in a monitor or workflow routine's id, `btask_<definitionId>`. */
const DEFINITION_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const BTASK_ROUTINE_PREFIX = 'btask_';

function isDefinitionId(v) { return typeof v === 'string' && DEFINITION_ID_RE.test(v); }

/** Routine id of a browser-task monitor or workflow: `btask_` + a valid definition id (clawser: routineIdFor). */
function isBtaskRoutineId(id) {
  return typeof id === 'string' && id.startsWith(BTASK_ROUTINE_PREFIX) && isDefinitionId(id.slice(BTASK_ROUTINE_PREFIX.length));
}



function sanitizeSyncedTrigger(t) {
  if (!t || typeof t !== 'object') return null;
  if (t.type === 'cron') {
    return typeof t.cron === 'string' && validateCronExpressionInline(t.cron) ? { type: 'cron', cron: t.cron.trim() } : null;
  }
  if (t.type === 'interval') {
    if (typeof t.intervalMs !== 'number' || !Number.isFinite(t.intervalMs)) return null;
    return { type: 'interval', intervalMs: Math.min(Math.max(Math.floor(t.intervalMs), SYNC_MIN_INTERVAL_MS), SYNC_MAX_INTERVAL_MS) };
  }
  if (t.type === 'once') {
    const at = typeof t.at === 'number' ? t.at : (typeof t.at === 'string' ? Date.parse(t.at) : NaN);
    return Number.isFinite(at) && at > 0 ? { type: 'once', at: Math.floor(at) } : null;
  }
  return null;
}

function sanitizeSyncedRoutines(list, wsId) {
  const out = [];
  const seen = new Set();
  for (const r of Array.isArray(list) ? list : []) {
    if (out.length >= SYNC_MAX_ROUTINES) break;
    if (!r || typeof r !== 'object' || typeof r.id !== 'string' || !SYNC_ID_RE.test(r.id) || seen.has(r.id)) continue;
    // The btask_ namespace is reserved for monitor and workflow routines, whose id embeds a definition id.
    if (r.id.startsWith(BTASK_ROUTINE_PREFIX) && !isBtaskRoutineId(r.id)) continue;
    const trigger = sanitizeSyncedTrigger(r.trigger);
    if (!trigger) continue;
    seen.add(r.id);
    const actionType = clampText(typeof r.actionType === 'string' ? r.actionType : '', 40);
    out.push({
      id: r.id,
      wsId,
      name: clampText(typeof r.name === 'string' ? r.name : r.id, SYNC_MAX_NAME),
      enabled: r.enabled === true,
      trigger,
      actionType,
      action: { type: actionType }, // informational only; never an executable payload
    });
  }
  return out;
}

async function handleRoutinesSync(msg, sender) {
  const tabId = sender?.tab?.id;
  const tabUrl = sender?.tab?.url;
  if (tabId === undefined || typeof tabUrl !== 'string') return;
  if (!isClawserUrl(tabUrl, await getTrustedOrigins())) return;
  const wsId = msg.wsId;
  if (!isWorkspaceId(wsId)) return;
  if (!Array.isArray(msg.routines)) return;

  rememberWorkspace({ tabId, url: tabUrl, wsId });
  const incoming = sanitizeSyncedRoutines(msg.routines, wsId);
  const now = Date.now();

  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open('clawser_checkpoints', 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains('checkpoints')) req.result.createObjectStore('checkpoints');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    // One readwrite transaction (get, then put): definitions come from the page, the
    // extension's own bookkeeping is kept by id, ids missing from the sync are removed,
    // and other workspaces' routines are left alone.
    await new Promise((resolve, reject) => {
      const tx = db.transaction('checkpoints', 'readwrite');
      const store = tx.objectStore('checkpoints');
      const get = store.get('background_routine_state');
      get.onsuccess = () => {
        const current = Array.isArray(get.result) ? get.result : [];
        const previous = new Map(current.filter((r) => r && r.wsId === wsId).map((r) => [r.id, r]));
        const others = current.filter((r) => !(r && r.wsId === wsId));
        const mine = incoming.map((r) => {
          const prev = previous.get(r.id);
          r.state = prev?.state && typeof prev.state === 'object' ? prev.state : {};
          r.meta = prev?.meta && typeof prev.meta === 'object' ? prev.meta : {};
          if (r.trigger.type === 'interval' && r.meta.lastFired == null) r.meta.lastFired = now; // first check one interval from now
          if (r.trigger.type === 'once' && prev && prev.trigger?.at !== r.trigger.at) delete r.meta.fired;
          return r;
        });
        store.put([...others, ...mine], 'background_routine_state');
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
    });
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

// Set up the alarm on extension install/update
chrome.runtime.onInstalled.addListener((details) => {
  chrome.alarms.create(SCHEDULER_ALARM_NAME, { periodInMinutes: 1 });
  return Promise.all([setupBrowserTasks({ menus: true }), markPermissionMigration(details)]);
});

/**
 * 0.6.0 stopped asking the browser for every site (<all_urls>). On an update from an older version, remember which granted sites
 * now need the person to approve the browser's prompt, so the options page can say so. The extension cannot ask for that itself:
 * the browser only shows the prompt for a click on one of the extension's own pages.
 */
async function markPermissionMigration(details) {
  try {
    if (!details || details.reason !== 'update' || !details.previousVersion) return;
    const [maj, min] = String(details.previousVersion).split('.').map((n) => parseInt(n, 10) || 0);
    if (maj > 0 || min >= 6) return; // already on the per-site model
    const grants = await readSites({ all: true });
    const origins = Object.keys(grants).filter((o) => !grants[o].permitted);
    await chrome.storage.local.set({ [MIGRATION_KEY]: { from: String(details.previousVersion), at: Date.now(), origins } });
  } catch (e) {
    console.warn('[clawser-ext] Could not record the permission migration:', e);
  }
}

// Also ensure alarm exists on startup
chrome.runtime.onStartup?.addListener(() => {
  chrome.alarms.create(SCHEDULER_ALARM_NAME, { periodInMinutes: 1 });
  return setupBrowserTasks({ menus: false });
});

/**
 * Handle a fire-and-forget 'notify' message from a page (relayed by
 * content.js) — workspace-ready announcements and routine-execution
 * results, as opposed to the request/response RPC actions above.
 */
function handleNotify(msg, sender) {
  const tabId = sender?.tab?.id;
  const tabUrl = sender?.tab?.url;

  if (msg.action === 'workspace_ready') {
    if (tabId !== undefined && tabUrl) {
      rememberWorkspace({ tabId, url: tabUrl, wsId: isWorkspaceId(msg.wsId) ? msg.wsId : null });
      const locked = msg.locked === true;
      tabLockStates.set(tabId, { locked, capabilities: cleanCapabilities(msg.capabilities), wsId: isWorkspaceId(msg.wsId) ? msg.wsId : null });
      if (!locked) setLockedSkip(false);
      const waiter = pendingReadyWaiters.get(tabId);
      if (waiter) { pendingReadyWaiters.delete(tabId); waiter(); }
    }
  } else if (msg.action === 'routines_sync') {
    handleRoutinesSync(msg, sender).catch((e) => console.warn('[clawser-ext] routines_sync failed:', e));
  } else if (msg.action === 'routine_executed') {
    const pending = pendingRoutineExecutions.get(msg.routineId);
    if (pending) {
      pendingRoutineExecutions.delete(msg.routineId);
      clearTimeout(pending.timer);
      pending.resolve({ success: !!msg.success, error: msg.error || null, locked: msg.locked === true });
    }
  } else if (msg.action === 'pod_message') {
    // Relayed via pod-inject.js's extensionBridge (InjectedPod running in
    // the page's MAIN world) -> content.js -> here. The background has already checked the
    // sender's paired origin and token (authorizeSender) before this is reached.
    recordAudit({
      timestamp: Date.now(),
      action: 'pod_message',
      tabId: tabId ?? null,
      url: tabUrl ?? null,
      success: true,
      error: null,
    });
  }
}

/** Ask a specific tab to run a routine now, and wait for its result. */
function requestRoutineExecution(tabId, routineId, timeoutMs = ROUTINE_EXEC_TIMEOUT_MS) {
  // The same routine must never run in two tabs at once: refuse rather than queue behind it.
  if (pendingRoutineExecutions.has(routineId)) {
    return Promise.resolve({ success: false, error: 'This routine is already running' });
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingRoutineExecutions.delete(routineId);
      resolve({ success: false, error: 'Timed out waiting for tab to execute routine' });
    }, timeoutMs);
    pendingRoutineExecutions.set(routineId, { resolve, timer });
    chrome.tabs.sendMessage(tabId, { type: MARKER, direction: 'push', action: 'execute_routine', routineId })
      .catch((e) => {
        clearTimeout(timer);
        pendingRoutineExecutions.delete(routineId);
        resolve({ success: false, error: `Could not reach tab: ${e.message}` });
      });
  });
}

/**
 * Open clawser tabs on allowed origins whose ping reply announces workspace `wsId`, with the
 * lock state each one reports. Tabs that do not answer, or announce another workspace, are
 * skipped. The scheduler's own temporary tabs are never candidates. Unlocked tabs come first.
 */
async function findLiveWorkspaceTabs(wsId) {
  if (!wsId) return [];
  let tabs;
  try { tabs = await findClawserTabs(); } catch { return []; }
  const answers = await Promise.all(tabs.map(async (tab) => {
    const r = await sendToTab(tab.id, { type: 'clawser.btask.ping' }, BTASK_PING_TIMEOUT_MS);
    if (r.transport || !r.result || r.result.wsId !== wsId) return null;
    const state = { locked: r.result.locked === true, capabilities: cleanCapabilities(r.result.capabilities) };
    tabLockStates.set(tab.id, state);
    return { tab, state };
  }));
  return answers.filter(Boolean).sort((a, b) => Number(a.state.locked) - Number(b.state.locked));
}

/**
 * Run a routine in a tab the person already has open. A workflow also leaves an "attempt started" record (without a
 * tab id: this tab is not ours to close), so a worker killed during the long wait still reports the attempt.
 */
async function runInOpenTab(tabId, routineId, timeoutMs, isWorkflow) {
  if (!isWorkflow) return requestRoutineExecution(tabId, routineId, timeoutMs);
  const attempt = await startAttempt(routineId, lastKnownWorkspaceTab?.wsId, lastKnownWorkspaceTab?.url, true);
  try {
    return await requestRoutineExecution(tabId, routineId, timeoutMs);
  } finally {
    await finishAttempt(attempt);
  }
}

/**
 * Execute a due routine by delegating to a live Clawser tab — the
 * currently-known one if still open at the same URL, an already-open tab for the same
 * workspace, or a freshly opened background tab at the last-known workspace URL.
 * A tab stopped at the vault prompt (locked) is sent only btask_monitor routines; anything
 * else is reported as "not run: Clawser is locked". Never throws; returns a description of
 * what happened, including honest failure when no workspace has ever been seen.
 * @returns {Promise<{success: boolean, error: string|null, locked?: boolean}>}
 */
async function delegateRoutineExecution(routineId, timeoutMs = ROUTINE_EXEC_TIMEOUT_MS, isMonitor = false, isWorkflow = false) {
  if (lastKnownWorkspaceTab && lastKnownWorkspaceTab.tabId >= 0) {
    try {
      const tab = await chrome.tabs.get(lastKnownWorkspaceTab.tabId);
      if (tab && tab.url === lastKnownWorkspaceTab.url) {
        if (!tabAdmits(tabLockStates.get(lastKnownWorkspaceTab.tabId), isMonitor)) return lockedResult();
        return await runInOpenTab(lastKnownWorkspaceTab.tabId, routineId, timeoutMs, isWorkflow);
      }
    } catch {
      // Tab no longer exists — fall through to (re)opening one below.
    }
  }

  // After a service-worker restart (or if the remembered tab moved on) the user may
  // already have this workspace open: use that tab rather than opening a duplicate.
  const live = await findLiveWorkspaceTabs(lastKnownWorkspaceTab?.wsId ?? null);
  const usable = live.find((l) => tabAdmits(l.state, isMonitor));
  if (usable) {
    rememberWorkspace({ tabId: usable.tab.id, url: usable.tab.url, wsId: lastKnownWorkspaceTab.wsId });
    return runInOpenTab(usable.tab.id, routineId, timeoutMs, isWorkflow);
  }
  // The user's own tab is locked and this is not a monitor: nothing to run it on, and
  // a background tab would be locked too.
  if (live.length > 0 && !isMonitor) return lockedResult();

  if (!lastKnownWorkspaceTab?.url) {
    return { success: false, error: 'No known Clawser tab to execute this routine on (no live workspace has ever connected)' };
  }

  // Write an "attempt started" record BEFORE the long wait: if this worker is killed meanwhile,
  // the next alarm finds it and records the failure (recoverOrphanedAttempts).
  const attempt = await startAttempt(routineId, lastKnownWorkspaceTab.wsId, lastKnownWorkspaceTab.url, isWorkflow);
  let openedTab = null;
  try {
    try {
      openedTab = await chrome.tabs.create({ url: lastKnownWorkspaceTab.url, active: false });
    } catch (e) {
      return { success: false, error: `Could not open a tab to run this routine: ${e.message}` };
    }
    schedulerOwnedTabs.add(openedTab.id);
    await setAttemptTab(attempt, openedTab.id);

    // The FIRST workspace_ready counts: a vault user's tab announces itself as locked (with the
    // btask_monitor capability) before the passphrase is entered, and that is enough for monitors.
    // A navigation error (DNS / connection failure) ends the wait at once.
    const outcome = await new Promise((resolve) => {
      const timer = setTimeout(() => { pendingReadyWaiters.delete(openedTab.id); pendingNavErrors.delete(openedTab.id); resolve('timeout'); }, TAB_OPEN_WAIT_MS);
      pendingReadyWaiters.set(openedTab.id, () => { clearTimeout(timer); pendingNavErrors.delete(openedTab.id); resolve('ready'); });
      pendingNavErrors.set(openedTab.id, () => { clearTimeout(timer); pendingReadyWaiters.delete(openedTab.id); pendingNavErrors.delete(openedTab.id); resolve('nav_error'); });
    });

    if (outcome === 'timeout') return { success: false, error: 'Opened a tab but it did not report ready in time' };
    if (outcome === 'nav_error') return { success: false, error: `Could not load Clawser at ${new URL(lastKnownWorkspaceTab.url).origin}: the page failed to load (navigation error)` };
    if (!tabAdmits(tabLockStates.get(openedTab.id), isMonitor)) return lockedResult();
    return await requestRoutineExecution(openedTab.id, routineId, timeoutMs);
  } finally {
    if (openedTab) {
      try { await chrome.tabs.remove(openedTab.id); } catch { /* best-effort cleanup */ }
      schedulerOwnedTabs.delete(openedTab.id);
      tabLockStates.delete(openedTab.id);
      pendingNavErrors.delete(openedTab.id);
    }
    await finishAttempt(attempt);
  }
}

/** tabId -> callback, for scheduler-opened tabs still waiting to connect: ends the wait on a navigation error. */
const pendingNavErrors = new Map();

// Fail fast: an unreachable host leaves the tab on Chrome's error page, which never runs content
// scripts, so the page would otherwise be waited for the full TAB_OPEN_WAIT_MS. Uses
// tabs.onUpdated (the existing "tabs" permission); no webNavigation permission.
chrome.tabs.onUpdated?.addListener((tabId, changeInfo, tab) => {
  const cb = pendingNavErrors.get(tabId);
  if (!cb) return;
  const url = changeInfo?.url || tab?.url || '';
  if (typeof url === 'string' && url.startsWith('chrome-error://')) cb();
});

// Cron field-range validation, ported from web/clawser-background-runner.js's
// validateCronExpression() (can't import it — no ES modules in an MV3
// service worker). Without this, a malformed expression silently never
// matches, indistinguishable from "not due yet".
const CRON_FIELD_RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];

function validateCronFieldRange(pattern, min, max) {
  if (pattern === '*') return true;
  if (pattern.startsWith('*/')) {
    const step = parseInt(pattern.slice(2), 10);
    return step > 0;
  }
  for (const v of pattern.split(',')) {
    if (v.includes('-')) {
      const [a, b] = v.split('-').map(Number);
      if (Number.isNaN(a) || Number.isNaN(b) || a > b || a < min || b > max) return false;
    } else {
      const n = parseInt(v, 10);
      if (Number.isNaN(n) || n < min || n > max) return false;
    }
  }
  return true;
}

function validateCronExpressionInline(expr) {
  if (typeof expr !== 'string' || !expr.trim()) return false;
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  return parts.every((p, i) => validateCronFieldRange(p, CRON_FIELD_RANGES[i][0], CRON_FIELD_RANGES[i][1]));
}

// ── Run outcomes, attempt records ────────────────────────────────

const CHECKPOINT_DB = 'clawser_checkpoints';
const CHECKPOINT_STORE = 'checkpoints';
const ROUTINES_KEY = 'background_routine_state';
const EXEC_LOG_KEY = 'background_execution_log';
/** "Attempt started" records: written before waiting on a background tab, removed when the
 * attempt finishes. One left behind means the worker died mid-attempt (see recoverOrphanedAttempts). */
const ATTEMPTS_KEY = 'background_routine_attempts';

/** Attempts this worker instance is running right now. A record that is not in here belongs to a dead worker. */
const activeAttempts = new Set();
const attemptKey = (a) => `${a.routineId}@${a.at}`;

function openCheckpointDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(CHECKPOINT_DB, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(CHECKPOINT_STORE)) req.result.createObjectStore(CHECKPOINT_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Atomically read-modify-write one key in a single readwrite transaction. */
async function idbMutate(key, fn) {
  const db = await openCheckpointDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(CHECKPOINT_STORE, 'readwrite');
      const store = tx.objectStore(CHECKPOINT_STORE);
      const get = store.get(key);
      get.onsuccess = () => store.put(fn(get.result), key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
    });
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

/** Record that an attempt is starting, BEFORE the long wait, so a killed worker leaves a trace. */
async function startAttempt(routineId, wsId, url, isWorkflow = false) {
  const attempt = { routineId, wsId: wsId ?? null, at: Date.now(), tabId: null, url };
  if (isWorkflow) attempt.workflow = true;
  activeAttempts.add(attemptKey(attempt));
  try { await idbMutate(ATTEMPTS_KEY, (cur) => [...(Array.isArray(cur) ? cur : []), attempt]); } catch { /* best-effort */ }
  return attempt;
}

async function setAttemptTab(attempt, tabId) {
  attempt.tabId = tabId;
  try {
    await idbMutate(ATTEMPTS_KEY, (cur) => (Array.isArray(cur) ? cur : []).map((a) => (attemptKey(a) === attemptKey(attempt) ? { ...a, tabId } : a)));
  } catch { /* best-effort */ }
}

/** The attempt finished (in any way): drop its record. */
async function finishAttempt(attempt) {
  activeAttempts.delete(attemptKey(attempt));
  try { await idbMutate(ATTEMPTS_KEY, (cur) => (Array.isArray(cur) ? cur : []).filter((a) => attemptKey(a) !== attemptKey(attempt))); } catch { /* best-effort */ }
}

/**
 * Use up a workflow's due time BEFORE it is sent to a page, in one readwrite transaction. Whatever happens after
 * this (failure, timeout, a killed worker, a browser crash), the same due time cannot start the workflow again.
 * @returns {Promise<boolean>} false when the routine was deleted or turned off meanwhile
 */
async function claimWorkflowRun(routineId, now) {
  let claimed = false;
  await idbMutate(ROUTINES_KEY, (cur) => {
    const list = Array.isArray(cur) ? cur : [];
    const r = list.find((c) => c && c.id === routineId);
    if (!r || !r.enabled) return list;
    r.state = r.state || {};
    r.meta = r.meta || {};
    delete r.state.failures;
    delete r.state.retryAt;
    if (r.trigger?.type === 'cron') r.state.lastCronMinute = Math.floor(now / 60000);
    if (r.trigger?.type === 'interval' || r.meta.scheduleType === 'interval') r.meta.lastFired = now;
    if (r.trigger?.type === 'once' || r.meta.scheduleType === 'once') r.meta.fired = true;
    claimed = true;
    return list;
  });
  return claimed;
}

/** Claim the due time, then run the workflow once, keeping this worker alive while the page works or waits for the person. */
async function runWorkflowOnce(r, now) {
  let claimed;
  try { claimed = await claimWorkflowRun(r.id, now); } catch (e) {
    return { success: false, error: `Not started: could not record the attempt (${e?.message || e})` };
  }
  if (!claimed) return null;
  const keepAlive = setInterval(() => { try { Promise.resolve(chrome.runtime.getPlatformInfo?.()).catch(() => {}); } catch { /* best-effort */ } }, WORKFLOW_KEEPALIVE_MS);
  try {
    return await delegateRoutineExecution(r.id, routineTimeoutMs(r), false, true);
  } finally {
    clearInterval(keepAlive);
  }
}

/**
 * Apply what a batch of runs owns onto the CURRENT stored routines, in one readwrite
 * transaction (the page may have added, paused, edited or deleted routines meanwhile):
 * run bookkeeping, failure backoff, the failure list and the execution log. `clearAttempts`
 * are attempt records to remove in the same transaction.
 */
async function applyRunOutcomes(db, ran, results, now, clearAttempts = []) {
  await new Promise((resolve, reject) => {
    const tx = db.transaction(CHECKPOINT_STORE, 'readwrite');
    const store = tx.objectStore(CHECKPOINT_STORE);
    const getRoutines = store.get(ROUTINES_KEY);
    getRoutines.onsuccess = () => {
      const current = Array.isArray(getRoutines.result) ? getRoutines.result : [];
      const newFailures = [];
      for (const o of ran) {
        const cur = current.find((c) => c && c.id === o.id);
        if (!cur) continue; // deleted meanwhile: never bring it back
        cur.state = cur.state || {};
        cur.state.lastRun = o.lastRun;
        cur.state.lastResult = o.lastResult;
        cur.state.runCount = (cur.state.runCount || 0) + 1;
        if (o.failed && (o.workflow || isWorkflowRoutine(cur))) {
          // Never retried: a click or form entry may have gone through. The due time was used up before the run
          // started (claimWorkflowRun), so the next scheduled time is the only next try. Only report it.
          delete cur.state.failures;
          delete cur.state.retryAt;
          if (typeof cur.wsId === 'string') newFailures.push({ wsId: cur.wsId, routineId: cur.id, at: o.lastRun, error: o.error });
          continue;
        }
        if (o.failed) {
          // Do not advance the schedule: retry at the next due attempt, with backoff.
          cur.state.failures = (cur.state.failures || 0) + 1;
          cur.state.retryAt = o.lastRun + retryDelayMs(cur.state.failures, cur);
          if (typeof cur.wsId === 'string') newFailures.push({ wsId: cur.wsId, routineId: cur.id, at: o.lastRun, error: o.error });
          continue;
        }
        delete cur.state.failures;
        delete cur.state.retryAt;
        if (o.lastCronMinute !== null) cur.state.lastCronMinute = o.lastCronMinute;
        if (cur.meta && o.interval) cur.meta.lastFired = now;
        if (cur.meta && o.once) cur.meta.fired = true;
      }
      store.put(current, ROUTINES_KEY);
      if (newFailures.length) {
        const getFail = store.get(FAILURES_KEY);
        getFail.onsuccess = () => {
          const list = Array.isArray(getFail.result) ? getFail.result : [];
          list.push(...newFailures);
          while (list.length > FAILURES_MAX) list.shift();
          store.put(list, FAILURES_KEY);
        };
      }
      if (clearAttempts.length) {
        const gone = new Set(clearAttempts.map(attemptKey));
        const getAttempts = store.get(ATTEMPTS_KEY);
        getAttempts.onsuccess = () => {
          const list = Array.isArray(getAttempts.result) ? getAttempts.result : [];
          store.put(list.filter((a) => !gone.has(attemptKey(a))), ATTEMPTS_KEY);
        };
      }
      const getLog = store.get(EXEC_LOG_KEY);
      getLog.onsuccess = () => {
        const log = Array.isArray(getLog.result) ? getLog.result : [];
        log.push({ timestamp: now, results });
        while (log.length > 100) log.shift();
        store.put(log, EXEC_LOG_KEY);
      };
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
  });
}

/**
 * A worker that was killed mid-attempt (e.g. during the 60 s tab-open wait) leaves an "attempt
 * started" record and maybe a tab. Anything not running in THIS worker is orphaned: close the
 * leftover tab if it is still ours, and record the attempt as a failure (execution log, backoff,
 * routine_failures) so it is never lost silently.
 */
async function recoverOrphanedAttempts(db) {
  const attempts = await new Promise((resolve) => {
    const r = db.transaction(CHECKPOINT_STORE, 'readonly').objectStore(CHECKPOINT_STORE).get(ATTEMPTS_KEY);
    r.onsuccess = () => resolve(Array.isArray(r.result) ? r.result : []);
    r.onerror = () => resolve([]);
  });
  const orphans = attempts.filter((a) => a && typeof a.routineId === 'string' && !activeAttempts.has(attemptKey(a)));
  if (orphans.length === 0) return;

  const custom = await getTrustedOrigins();
  for (const a of orphans) {
    if (!Number.isInteger(a.tabId)) continue;
    try {
      const tab = await chrome.tabs.get(a.tabId);
      // Only close a tab that is still on a clawser origin: the id may have been reused.
      if (tab && isClawserUrl(tab.url || tab.pendingUrl || '', custom)) await chrome.tabs.remove(a.tabId);
    } catch { /* already gone */ }
  }

  const now = Date.now();
  const interrupted = 'attempt interrupted: the extension stopped before the Clawser tab connected';
  const workflowInterrupted = 'attempt interrupted: the extension stopped while this workflow was starting or running. It was not started again; check its last run in Clawser';
  const byRoutine = new Map();
  for (const a of orphans) byRoutine.set(a.routineId, a); // one failure per routine
  const ran = []; const results = [];
  for (const a of byRoutine.values()) {
    const message = a.workflow === true ? workflowInterrupted : interrupted;
    ran.push({ workflow: a.workflow === true, id: a.routineId, lastRun: now, lastResult: `skipped: ${message}`, lastCronMinute: null, interval: false, once: false, failed: true, error: message });
    results.push({ routineId: a.routineId, success: false, error: message, recovered: true, startedAt: a.at, nextRetryAt: null });
  }
  await applyRunOutcomes(db, ran, results, now, orphans);
}

// ── Retry backoff and recent failures ─────────────────────────────

const RETRY_BACKOFF_MS = [60000, 120000, 300000, 600000];
const FAILURES_KEY = 'background_routine_failures';
const FAILURES_MAX = 200;
const FAILURES_REPLY_MAX = 50;

/** Delay before retrying after the `failures`-th consecutive failure: 1, 2, 5, 10 min, then 10; never beyond the routine's own interval. */
function retryDelayMs(failures, routine) {
  let d = RETRY_BACKOFF_MS[Math.min(Math.max(failures, 1) - 1, RETRY_BACKOFF_MS.length - 1)];
  const every = routine?.trigger?.type === 'interval' ? routine.trigger.intervalMs : routine?.meta?.scheduleType === 'interval' ? routine.meta.intervalMs : null;
  if (Number.isFinite(every) && every > 0) d = Math.min(d, every);
  return d;
}

/**
 * Recent failed background attempts for the requesting tab's own workspace, so the page can show
 * them on its next load. Allowed origins only, and only for the workspace that tab announced.
 */
async function actionRoutineFailures(params, sender) {
  const tab = sender?.tab;
  if (!tab || typeof tab.url !== 'string' || !isClawserUrl(tab.url, await getTrustedOrigins())) throw new Error('Not allowed from this page');
  const wsId = params?.wsId;
  if (!isWorkspaceId(wsId)) throw new Error('wsId is required');
  if (tabLockStates.get(tab.id)?.wsId !== wsId) throw new Error('Unknown workspace for this tab');
  const since = typeof params.since === 'number' && Number.isFinite(params.since) ? params.since : 0;

  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open('clawser_checkpoints', 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains('checkpoints')) req.result.createObjectStore('checkpoints');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    const all = await new Promise((resolve) => {
      const r = db.transaction('checkpoints', 'readonly').objectStore('checkpoints').get(FAILURES_KEY);
      r.onsuccess = () => resolve(Array.isArray(r.result) ? r.result : []);
      r.onerror = () => resolve([]);
    });
    const mine = all
      .filter((f) => f && f.wsId === wsId && Number.isFinite(f.at) && f.at > since)
      .slice(-FAILURES_REPLY_MAX)
      .map((f) => ({ at: f.at, routineId: clampText(String(f.routineId ?? ''), 100), error: clampText(String(f.error ?? ''), 300) }));
    return { failures: mine };
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== SCHEDULER_ALARM_NAME) return;
  if (schedulerBusy) return; // the previous alarm is still running its routines
  schedulerBusy = true;
  await workspaceRefLoaded; // a cold-started worker must know the workspace before deciding what runs

  try {
    const DB_NAME = 'clawser_checkpoints';
    const STORE = 'checkpoints';
    const ROUTINE_KEY = 'background_routine_state';
    const LOG_KEY = 'background_execution_log';

    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) {
          req.result.createObjectStore(STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

    const read = (key) => new Promise((resolve) => {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => resolve(null);
    });

    await recoverOrphanedAttempts(db);

    const routines = await read(ROUTINE_KEY);
    if (!Array.isArray(routines) || routines.length === 0) {
      db.close();
      return;
    }

    const now = Date.now();
    const nowDate = new Date(now);
    const results = [];

    function cronFieldMatches(pattern, value) {
      if (pattern === '*') return true;
      if (pattern.startsWith('*/')) {
        const step = parseInt(pattern.slice(2));
        return step > 0 && value % step === 0;
      }
      for (const v of pattern.split(',')) {
        if (v.includes('-')) {
          const [a, b] = v.split('-').map(Number);
          if (value >= a && value <= b) return true;
        } else if (parseInt(v) === value) return true;
      }
      return false;
    }
    function cronMatches(expr, date) {
      const parts = expr.trim().split(/\s+/);
      const fields = [date.getMinutes(), date.getHours(), date.getDate(), date.getMonth() + 1, date.getDay()];
      for (let i = 0; i < 5; i++) {
        if (!cronFieldMatches(parts[i], fields[i])) return false;
      }
      return true;
    }

    // Determine due routines first (sync), then execute them one at a
    // time (async, potentially slow if a tab needs to be opened) so we
    // don't race concurrent IDB writes against ourselves.
    const due = [];
    const currentWsId = lastKnownWorkspaceTab?.wsId ?? null;
    for (const r of routines) {
      if (!r.enabled) continue;
      // Routines synced from a page carry their wsId: run only the known workspace's.
      // (Untagged routines predate the sync and run as before.)
      if (r.wsId != null && r.wsId !== currentWsId) continue;

      // A failed attempt waits for its backoff, then retries regardless of the schedule. (Never a workflow.)
      if (!isWorkflowRoutine(r) && Number.isFinite(r.state?.retryAt) && r.state.retryAt > 0) {
        if (now >= r.state.retryAt) due.push(r);
        continue;
      }

      if (r.trigger?.type === 'interval' && Number.isFinite(r.trigger.intervalMs)) {
        if (now >= (r.meta?.lastFired || 0) + r.trigger.intervalMs) due.push(r);
        continue;
      }
      if (r.trigger?.type === 'once') {
        if (!r.meta?.fired && Number.isFinite(r.trigger.at) && now >= r.trigger.at) due.push(r);
        continue;
      }

      if (r.trigger?.type === 'cron' && r.trigger?.cron) {
        if (!validateCronExpressionInline(r.trigger.cron)) {
          console.warn(`[clawser-ext] Routine "${r.name || r.id}" has an invalid cron expression and will never fire: "${r.trigger.cron}"`);
          continue;
        }
        const lastMinute = r.state?.lastCronMinute || 0;
        const thisMinute = Math.floor(now / 60000);
        if (thisMinute > lastMinute && cronMatches(r.trigger.cron, nowDate)) due.push(r);
        continue;
      }
      if (r.meta?.scheduleType === 'interval') {
        const lastFired = r.meta.lastFired || 0;
        if (now >= lastFired + (r.meta.intervalMs || 60000)) due.push(r);
        continue;
      }
      if (r.meta?.scheduleType === 'once' && !r.meta.fired && now >= (r.meta.fireAt || 0)) {
        due.push(r);
      }
    }

    // What this run owns on each routine it ran. Applied later onto the *current*
    // stored array (the page may have added, paused, edited or deleted routines
    // while the slow run was going), never by writing back the array read above.
    const ran = [];
    // Workflows go last: one can wait minutes for the person, and watch checks due now should not wait with it.
    due.sort((a, b) => Number(isWorkflowRoutine(a)) - Number(isWorkflowRoutine(b)));
    for (const r of due) {
      const workflow = isWorkflowRoutine(r);
      const res = workflow ? await runWorkflowOnce(r, now) : await delegateRoutineExecution(r.id, routineTimeoutMs(r), isMonitorRoutine(r));
      if (!res) continue; // turned off or deleted since the list was read
      const { success, error } = res;
      // The locked runner marks every reply locked:true; only its refusal ('locked') or our own
      // pre-check means "not run because locked". A real error keeps its message.
      const refused = !success && res.locked === true && (error === 'locked' || error === lockedResult().error);
      const failed = !success && !refused; // a deliberate "locked" skip is not a failure
      const lastResult = success ? 'executed' : (refused ? 'not run: Clawser is locked' : `skipped: ${error}`);
      if (refused && !isMonitorRoutine(r)) await setLockedSkip(true);
      else if (success && !isMonitorRoutine(r)) await setLockedSkip(false);
      ran.push({
        id: r.id,
        lastRun: Date.now(),
        lastResult,
        lastCronMinute: r.trigger?.type === 'cron' ? Math.floor(now / 60000) : null,
        interval: r.meta?.scheduleType === 'interval' || r.trigger?.type === 'interval',
        once: r.meta?.scheduleType === 'once' || r.trigger?.type === 'once',
        failed,
        workflow,
        error: failed ? clampText(String(error || 'failed'), 300) : null,
      });
      const attempt = workflow ? 1 : (r.state?.failures || 0) + 1;
      results.push({ routineId: r.id, success, error, attempt, nextRetryAt: failed && !workflow ? Date.now() + retryDelayMs(attempt, r) : null });
      if (!success) console.warn(`[clawser-ext] Routine "${r.name || r.id}" not executed: ${error}`);
    }

    if (results.length > 0) await applyRunOutcomes(db, ran, results, now);

    db.close();
  } catch (err) {
    console.warn('[clawser] Background scheduler error:', err);
    try { db?.close(); } catch { /* best-effort */ }
  } finally {
    schedulerBusy = false;
  }
});

// ── GIF Recording ─────────────────────────────────────────────────
//
// Chrome hard-caps chrome.tabs.captureVisibleTab at ~2 calls/second
// (MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND, unconditional, no
// permission raises it), so frames are captured on a ~2Hz interval —
// choppy for fast motion, fine for "click here, type this" interaction
// recordings. Frames are held in memory as data URLs until encoding, so
// recordings default to a short cap to bound memory use in a service
// worker that can be killed for excess memory/CPU.

/** @type {{tabId: number, windowId: number, frames: string[], maxFrames: number, delayCs: number, format: string, quality: number, timerId: ReturnType<typeof setInterval>}|null} */
let gifRecordingState = null;

async function actionGifRecordStart({ tabId, fps = 2, maxDurationSec = 15, format = 'jpeg', quality = 60 } = {}) {
  if (gifRecordingState) throw new Error('A GIF recording is already in progress');
  if (!(maxDurationSec > 0 && maxDurationSec <= 60)) throw new Error('maxDurationSec must be between 1 and 60');

  await requireCapture();
  const tid = await resolveTabId({ tabId });
  const tab = await chrome.tabs.get(tid);
  await chrome.tabs.update(tid, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });

  const effectiveFps = Math.min(fps, 2); // Chrome's hard cap
  const intervalMs = Math.round(1000 / effectiveFps);
  const maxFrames = Math.max(1, Math.floor((maxDurationSec * 1000) / intervalMs));

  gifRecordingState = {
    tabId: tid,
    windowId: tab.windowId,
    frames: [],
    maxFrames,
    delayCs: Math.round(intervalMs / 10), // GIF frame delay is in 1/100s units
    format,
    quality,
    timerId: null,
  };

  gifRecordingState.timerId = setInterval(async () => {
    if (!gifRecordingState) return;
    if (gifRecordingState.frames.length >= gifRecordingState.maxFrames) {
      actionGifRecordStop().catch((e) => console.warn('[clawser-ext] GIF auto-stop failed:', e.message));
      return;
    }
    try {
      // captureVisibleTab takes whatever tab is showing: a frame is taken only while the recorded tab is
      // still the shown one, still on a site that allows sensitive tools. A revoked site ends the recording and drops its frames.
      const rec = gifRecordingState;
      const tab = await chrome.tabs.get(rec.tabId);
      const grants = await readSites();
      if (!hasClass(tab && tab.url, grants, 'sensitive')) {
        clearInterval(rec.timerId);
        if (gifRecordingState === rec) gifRecordingState = null;
        return;
      }
      if (!tab.active) return;
      if (!(await captureEnabled())) { // the person turned the all-sites access off: end the recording and drop its frames
        clearInterval(rec.timerId);
        if (gifRecordingState === rec) gifRecordingState = null;
        return;
      }
      const dataUrl = await chrome.tabs.captureVisibleTab(rec.windowId, {
        format: rec.format,
        quality: rec.quality,
      });
      if (gifRecordingState === rec) rec.frames.push(dataUrl);
    } catch {
      // A transient rate-limit/quota error just drops one frame — a
      // slightly choppier GIF beats aborting the whole recording.
    }
  }, intervalMs);

  return { recording: true, tabId: tid, fps: effectiveFps, maxDurationSec, maxFrames };
}

async function actionGifRecordStop() {
  if (!gifRecordingState) throw new Error('No GIF recording in progress');
  clearInterval(gifRecordingState.timerId);
  const { frames, delayCs } = gifRecordingState;
  gifRecordingState = null;

  if (frames.length === 0) return { dataUrl: null, format: 'gif', frameCount: 0 };

  const dataUrl = await encodeFramesToGif(frames, delayCs);
  return { dataUrl, format: 'gif', frameCount: frames.length };
}

/**
 * Encode captured frames into an animated GIF using the vendored gifenc
 * library. Chrome's MV3 service worker has no DOM/canvas to decode
 * frames or draw to, so encoding happens in a short-lived offscreen
 * document (chrome.offscreen — Chromium-only); Firefox's MV3 background
 * page keeps real DOM access, so it's done inline there instead. The
 * branch is feature-detected via chrome.offscreen's presence, not
 * browser-sniffed.
 */
async function encodeFramesToGif(frames, delayCs) {
  if (chrome.offscreen) {
    await ensureOffscreenDocument();
    let response;
    try {
      response = await chrome.runtime.sendMessage({ type: MARKER, target: 'offscreen', action: 'encode_gif', frames, delayCs });
    } finally {
      await chrome.offscreen.closeDocument().catch(() => {});
    }
    if (response?.error) throw new Error(response.error);
    return response.dataUrl;
  }

  const { GIFEncoder, quantize, applyPalette } = await import('./gifenc.js');
  const gif = GIFEncoder();
  const canvas = new OffscreenCanvas(1, 1);
  const ctx = canvas.getContext('2d');
  for (const dataUrl of frames) {
    const blob = await (await fetch(dataUrl)).blob();
    const bitmap = await createImageBitmap(blob);
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    ctx.drawImage(bitmap, 0, 0);
    const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const palette = quantize(data, 256);
    const index = applyPalette(data, palette);
    gif.writeFrame(index, width, height, { palette, delay: delayCs });
  }
  gif.finish();
  const bytes = gif.bytes();
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return 'data:image/gif;base64,' + btoa(binary);
}

async function ensureOffscreenDocument() {
  const existing = await chrome.runtime.getContexts?.({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (existing && existing.length > 0) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['DOM_SCRAPING'],
    justification: 'Decode captured screenshot frames and encode an animated GIF via canvas — unavailable in the service worker.',
  });
}

// ── Pod Injection (opt-in build only) ───────────────────────────
//
// The default build ships no pod-inject.js and lists no inject_pod capability (CLW-XT-05). A build made with
// `node scripts/package.mjs --with-pod-inject` adds the file and a web_accessible_resources entry for it; that
// entry is how the running extension knows the build has it.

/**
 * Inject a lightweight Pod into a target tab's MAIN world.
 * The pod-inject.js IIFE bootstraps an InjectedPod with BroadcastChannel
 * discovery and a visual overlay indicator.
 */
async function actionInjectPod({ tabId }) {
  if (!POD_INJECT_BUILT) {
    const e = new Error('Pod injection is not part of this build of the extension. It exists only in a build made with --with-pod-inject.');
    e.code = 'not_in_build';
    throw e;
  }
  if (!tabId) throw new Error('inject_pod requires tabId');
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['pod-inject.js'],
    world: 'MAIN',
  });
  return { ok: true, tabId };
}


// ── Browser tasks: side panel, context menus, clawser origin ─────────
//
// The side panel (sidepanel.html), the options page and the context menus
// all hand work to the Clawser web app; nothing here runs a task. A draft is
// only a request for Clawser to show a draft the user must confirm.
//
// Transport to the Clawser tab (existing content-script bridge):
//   background --tabs.sendMessage--> content.js --window.postMessage--> page
//   { type: MARKER, direction: 'push', action: 'btask', id, request }
//   page --window.postMessage--> content.js --sendResponse--> background
//   { type: MARKER, direction: 'btask_response', id, result | error }
// where `request` is one of the clawser.btask.draft / .list / .inbox messages.

const UI_MARKER = '__clawser_ext_ui__';
const DEFAULT_CLAWSER_ORIGIN = 'https://clawser.erisera.com';
const CUSTOM_ORIGIN_KEY = 'clawserOrigin';
const CUSTOM_ORIGIN_SCRIPT_ID = 'clawser-custom-origin';

const BTASK_KINDS = ['extract', 'compare', 'monitor', 'workflow'];
const BTASK_MAX_SOURCES = 20;
const BTASK_MAX_TITLE = 200;
const BTASK_MAX_URL = 2000;
const BTASK_MAX_SELECTOR = 300;
const BTASK_MAX_HINT = 120;
const BTASK_REPLY_TIMEOUT_MS = 5000;
const BTASK_PING_TIMEOUT_MS = 1000;
const BTASK_DELIVERY_BUDGET_MS = 20000;
const BTASK_OPEN_ATTEMPTS = 25;
const BTASK_OPEN_RETRY_MS = 600;
const BTASK_MAX_CANDIDATE_TABS = 5;

const MENU_KINDS = new Map([
  ['clawser-extract', 'extract'],
  ['clawser-extract-page', 'extract'],
  ['clawser-compare', 'compare'],
  ['clawser-watch', 'monitor'],
]);

// ---- Origin validation ----
// KEEP IN SYNC with normalizeClawserOrigin() in content.js (a test runs the
// same table through both).

/**
 * Validate a user-supplied Clawser origin: an https origin only (no path,
 * query, credentials or wildcards), with a real multi-label hostname that is
 * not an IP literal or localhost (those are already built in).
 * @returns {{ok: true, origin: string} | {ok: false, error: string}}
 */
function normalizeClawserOrigin(input) {
  const fail = (error) => ({ ok: false, error });
  if (typeof input !== 'string') return fail('Enter an https origin such as https://clawser.example.com');
  const raw = input.trim();
  if (!raw) return fail('Enter an https origin such as https://clawser.example.com');
  if (raw.length > 200) return fail('That origin is too long');
  if (/[\s*<>"'\\^`{|}?#]/.test(raw)) return fail('Use a plain origin: no spaces, wildcards, path, query or fragment');
  let u;
  try { u = new URL(raw); } catch { return fail('That is not a valid URL'); }
  if (u.protocol !== 'https:') return fail('The origin must use https');
  if (u.username || u.password) return fail('The origin must not contain a username or password');
  if (u.pathname !== '/') return fail('Use only the origin, without a path');
  const host = u.hostname;
  if (!host || host.endsWith('.') || !host.includes('.')) return fail('Enter a full hostname such as clawser.example.com');
  if (/^[\d.]+$/.test(host) || host.startsWith('[')) return fail('IP addresses are not allowed here');
  if (host === 'localhost' || host.endsWith('.localhost')) return fail('localhost is already allowed by default');
  if (u.origin === DEFAULT_CLAWSER_ORIGIN) return fail('That origin is already allowed by default');
  return { ok: true, origin: u.origin };
}

/**
 * Is this tab URL a paired Clawser page? Exact origin match (scheme, host and port) against the
 * built-in default origin plus `trusted` (an array of origins, or a single origin). Nothing else
 * matches: not other ports of localhost, not file: pages.
 */
function isClawserUrl(url, trusted) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  const list = Array.isArray(trusted) ? trusted : (trusted ? [trusted] : []);
  return u.origin === DEFAULT_CLAWSER_ORIGIN || list.includes(u.origin);
}

/** The validated custom origin from storage, or null. A corrupt value counts as unset. */
async function getCustomOrigin() {
  try {
    const stored = await chrome.storage.local.get(CUSTOM_ORIGIN_KEY);
    const r = normalizeClawserOrigin(stored?.[CUSTOM_ORIGIN_KEY]);
    return r.ok ? r.origin : null;
  } catch {
    return null;
  }
}

// Serialises origin changes so storage and the registered content script can
// never end up describing different origins.
let originChain = Promise.resolve();

function runOriginJob(fn) {
  const run = originChain.then(fn, fn);
  originChain = run.catch(() => {});
  return run;
}

/** Make the registered dynamic content script match `origin` (or nothing). */
async function applyOriginRegistration(origin) {
  try {
    await chrome.scripting.unregisterContentScripts({ ids: [CUSTOM_ORIGIN_SCRIPT_ID] });
  } catch { /* not registered yet */ }
  if (!origin) return;
  await chrome.scripting.registerContentScripts([{
    id: CUSTOM_ORIGIN_SCRIPT_ID,
    matches: [`${origin}/*`],
    js: ['content.js'],
    runAt: 'document_idle',
    persistAcrossSessions: true,
  }]);
}

async function injectIntoOpenClawserTabs() {
  try {
    const custom = await getTrustedOrigins();
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if (!tab.url || !isClawserUrl(tab.url, custom)) continue;
      chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] })
        .catch(() => {}); // ignore tabs where injection fails
    }
  } catch (e) {
    console.warn('[clawser-ext] Could not inject into existing tabs:', e);
  }
}

async function setClawserOrigin(input) {
  const wantsReset = typeof input === 'string' && input.trim() === '';
  let checked = null;
  if (!wantsReset) {
    checked = normalizeClawserOrigin(input);
    if (!checked.ok) return { ok: false, error: checked.error };
  }
  const origin = checked ? checked.origin : null;
  await runOriginJob(async () => {
    const previous = await getCustomOrigin();
    if (previous && previous !== origin) await unpairOrigin(previous); // a removed/replaced custom origin loses its pairing
    if (origin) await chrome.storage.local.set({ [CUSTOM_ORIGIN_KEY]: origin });
    else await chrome.storage.local.remove(CUSTOM_ORIGIN_KEY);
    await applyOriginRegistration(origin);
  });
  if (origin) await injectIntoOpenClawserTabs();
  return { ok: true, origin };
}

// ---- Setup (install / startup) ----

async function setupBrowserTasks({ menus }) {
  try {
    await runOriginJob(async () => applyOriginRegistration(await getCustomOrigin()));
  } catch (e) {
    console.warn('[clawser-ext] Could not sync custom Clawser origin:', e);
  }
  try {
    await chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true });
  } catch { /* side panel not supported here */ }
  if (menus) await createContextMenus();
}

/** Does this browser let a menu click resolve the right-clicked element? (Firefox: yes; Chrome: no.) */
function canResolveClickedElement() {
  return !!((chrome.menus && chrome.menus.getTargetElement) || (chrome.contextMenus && chrome.contextMenus.getTargetElement));
}

async function createContextMenus() {
  const api = chrome.contextMenus || chrome.menus;
  if (!api) return;
  try {
    await api.removeAll();
    if (canResolveClickedElement()) {
      // The clicked element can be found, so "section" is honest.
      const contexts = ['page', 'selection', 'link', 'image', 'video', 'audio', 'frame'];
      api.create({ id: 'clawser-extract', title: 'Extract data from this section', contexts });
      api.create({ id: 'clawser-compare', title: 'Compare with other tabs', contexts });
      api.create({ id: 'clawser-watch', title: 'Watch this section', contexts });
    } else {
      // Chrome cannot tell us which element was clicked, and a content script on
      // every site is not worth it. So offer exactly what we can do: the
      // selection, or the whole page.
      api.create({ id: 'clawser-extract', title: 'Extract data from the selection', contexts: ['selection'] });
      api.create({ id: 'clawser-extract-page', title: 'Extract data from this page', contexts: ['page'] });
      api.create({ id: 'clawser-compare', title: 'Compare with other tabs', contexts: ['page', 'selection'] });
      api.create({ id: 'clawser-watch', title: 'Watch the selection', contexts: ['selection'] });
    }
  } catch (e) {
    console.warn('[clawser-ext] Could not create context menus:', e);
  }
}

// ---- Helpers ----

function clampText(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, max);
}

/** http(s) URL with credentials stripped, or null. */
function safeHttpUrl(value) {
  if (typeof value !== 'string' || value.length > BTASK_MAX_URL * 2) return null;
  let u;
  try { u = new URL(value); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  u.username = '';
  u.password = '';
  const href = u.href;
  return href.length <= BTASK_MAX_URL ? href : null;
}

/** Only an extension page of this extension may drive the btask/origin actions. */
function isOwnExtensionPage(sender) {
  try {
    return !!sender && !!chrome.runtime.id && sender.id === chrome.runtime.id
      && typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL(''));
  } catch {
    return false;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- Pairing, tokens and per-origin capabilities ----
//
// A page may use this extension only if its exact origin (scheme, host AND port) is paired.
// - Pre-listed: the built-in clawser origin and the one custom https origin set on the options page
//   (both are set by a person). Their record, with a fresh token, is created on first use.
// - Anything else (a localhost dev server, say) is added ONLY from the extension's own UI
//   (options page), by a person. A page can cause its origin to show up in the "waiting" list;
//   it can never approve itself.
// Each paired origin has a random token. The content script fetches it from this background
// (the page never sees it) and attaches it to every message; authorizeSender() checks the sender's
// origin (taken from the browser) and the token on every request, notify and cancel.
// Risky capabilities are per origin and off by default; a person turns them on in the options page.

/** True only in the opt-in build that ships pod-inject.js (it declares the file in web_accessible_resources). */
var POD_INJECT_BUILT = (() => {
  try {
    const war = chrome.runtime.getManifest().web_accessible_resources;
    return Array.isArray(war) && war.some((r) => r && Array.isArray(r.resources) && r.resources.includes('pod-inject.js'));
  } catch { return false; }
})();
const PAIRED_KEY = 'pairedOrigins';
const PENDING_KEY = 'pairingPending'; // chrome.storage.session
const PENDING_MAX = 10;
/** Actions gated behind a per-origin capability, and the capability each needs. */
const ACTION_CAPABILITY = { evaluate: 'evaluate', cookies: 'cookies', cors_fetch: 'cors_fetch', ...(POD_INJECT_BUILT ? { inject_pod: 'inject_pod' } : {}) };
const CAPABILITY_NAMES = ['evaluate', 'cookies', 'cors_fetch', ...(POD_INJECT_BUILT ? ['inject_pod'] : [])];
const NOT_PAIRED_MESSAGE = 'This page is not paired with the Clawser Browser Control extension. Open the extension\'s options page and pair this origin.';

function defaultCaps() { return Object.fromEntries(CAPABILITY_NAMES.map((c) => [c, false])); }

function newToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function tokensEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The sender's origin as the browser reports it (never from message contents). Top frame only. */
function senderOrigin(sender) {
  try {
    if (!sender || !sender.tab) return null;
    if (sender.frameId !== undefined && sender.frameId !== 0) return null;
    return new URL(sender.url || sender.tab.url).origin;
  } catch {
    return null;
  }
}

/**
 * Validate an origin a person wants to pair: an exact http(s) origin on localhost or 127.0.0.1 (any
 * port, but each one is paired individually), the built-in clawser origin, or the custom origin.
 * No paths, wildcards or credentials. file: pages cannot be paired.
 */
function normalizePairableOrigin(input, customOrigin = null) {
  const fail = (error) => ({ ok: false, error });
  if (typeof input !== 'string') return fail('Enter an origin such as http://localhost:5173');
  const raw = input.trim();
  if (!raw || raw.length > 200) return fail('Enter an origin such as http://localhost:5173');
  if (/[\s*<>"'\\^`{|}?#]/.test(raw)) return fail('Use a plain origin: no spaces, wildcards, path, query or fragment');
  let u;
  try { u = new URL(raw); } catch { return fail('That is not a valid URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return fail('Only http and https origins can be paired');
  if (u.username || u.password) return fail('The origin must not contain a username or password');
  if (u.pathname !== '/') return fail('Use only the origin, without a path');
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  if (!local && u.origin !== DEFAULT_CLAWSER_ORIGIN && u.origin !== customOrigin) {
    return fail('Only localhost, 127.0.0.1, the built-in Clawser origin and the custom origin can be paired');
  }
  return { ok: true, origin: u.origin };
}

let pairingChain = Promise.resolve();
function runPairingJob(fn) {
  const run = pairingChain.then(fn, fn);
  pairingChain = run.catch(() => {});
  return run;
}

async function readPairings() {
  try {
    const stored = await chrome.storage.local.get(PAIRED_KEY);
    const raw = stored && stored[PAIRED_KEY];
    const out = {};
    if (raw && typeof raw === 'object') {
      for (const [origin, rec] of Object.entries(raw)) {
        if (!rec || typeof rec.token !== 'string' || rec.token.length < 16) continue;
        const caps = defaultCaps();
        for (const c of CAPABILITY_NAMES) caps[c] = rec.caps?.[c] === true;
        out[origin] = { token: rec.token, caps, pairedAt: Number(rec.pairedAt) || 0 };
      }
    }
    return out;
  } catch {
    return {};
  }
}

async function writePairings(map) { await chrome.storage.local.set({ [PAIRED_KEY]: map }); }

/** The pairing record for `origin`, creating it for a pre-listed origin (built-in / custom). */
async function getPairing(origin) {
  if (!origin) return null;
  const map = await readPairings();
  if (map[origin]) return map[origin];
  if (origin !== DEFAULT_CLAWSER_ORIGIN && origin !== await getCustomOrigin()) return null;
  return runPairingJob(async () => {
    const fresh = await readPairings();
    if (!fresh[origin]) {
      fresh[origin] = { token: newToken(), caps: defaultCaps(), pairedAt: Date.now() };
      await writePairings(fresh);
    }
    return fresh[origin];
  });
}

/** Every origin that is currently trusted (custom + paired). The built-in origin is always implied. */
async function getTrustedOrigins() {
  const out = new Set(Object.keys(await readPairings()));
  const custom = await getCustomOrigin();
  if (custom) out.add(custom);
  return [...out];
}

async function addPendingOrigin(origin) {
  if (!origin || !/^https?:/.test(origin)) return;
  try {
    const got = await chrome.storage.session.get(PENDING_KEY);
    const list = Array.isArray(got?.[PENDING_KEY]) ? got[PENDING_KEY] : [];
    if (list.includes(origin)) return;
    list.push(origin);
    await chrome.storage.session.set({ [PENDING_KEY]: list.slice(-PENDING_MAX) });
  } catch { /* session storage unavailable: the person can still type the origin in */ }
}

async function getPendingOrigins() {
  try {
    const got = await chrome.storage.session.get(PENDING_KEY);
    return Array.isArray(got?.[PENDING_KEY]) ? got[PENDING_KEY].filter((o) => typeof o === 'string') : [];
  } catch { return []; }
}

/** Content script handshake: paired? what token? which capabilities? */
async function helloForSender(sender) {
  const origin = senderOrigin(sender);
  const rec = await getPairing(origin);
  if (!rec) {
    await addPendingOrigin(origin);
    return { paired: false, capabilities: [] };
  }
  return { paired: true, token: rec.token, capabilities: getAvailableCapabilities(rec) };
}

/**
 * Authorize one page message in the background. Returns { ok: true, origin, record } or
 * { ok: false, code, message }. Checks the sender's origin and the origin's token.
 */
async function authorizeSender(msg, sender) {
  const origin = senderOrigin(sender);
  const rec = await getPairing(origin);
  if (!rec) {
    await addPendingOrigin(origin);
    return { ok: false, code: 'not_paired', message: NOT_PAIRED_MESSAGE };
  }
  if (!tokensEqual(msg && msg.token, rec.token)) {
    return { ok: false, code: 'bad_token', message: 'Pairing token missing or stale; reload the page.' };
  }
  return { ok: true, origin, record: rec };
}

/** Message explaining why a gated action is refused, or null if allowed. */
function capabilityGate(action, record) {
  const cap = Object.prototype.hasOwnProperty.call(ACTION_CAPABILITY, action) ? ACTION_CAPABILITY[action] : null;
  if (!cap) return null;
  if (record && record.caps[cap] === true) return null;
  return `The "${cap}" capability is off for this page. A person can turn it on in the extension's options page.`;
}

function recordDenied(msg, sender, code) {
  recordAudit({
    timestamp: Date.now(),
    action: String(msg && (msg.action || msg.direction)).slice(0, 60),
    tabId: sender?.tab?.id ?? null,
    url: sender?.tab?.url ?? null,
    success: false,
    error: code,
    denied: true,
  });
}

// Operations below are reachable only from the extension's own pages (handleUiMessage).

async function pairOrigin(input) {
  const checked = normalizePairableOrigin(input, await getCustomOrigin());
  if (!checked.ok) return checked;
  await runPairingJob(async () => {
    const map = await readPairings();
    if (!map[checked.origin]) {
      map[checked.origin] = { token: newToken(), caps: defaultCaps(), pairedAt: Date.now() };
      await writePairings(map);
    }
  });
  try {
    const got = await chrome.storage.session.get(PENDING_KEY);
    const list = (Array.isArray(got?.[PENDING_KEY]) ? got[PENDING_KEY] : []).filter((o) => o !== checked.origin);
    await chrome.storage.session.set({ [PENDING_KEY]: list });
  } catch { /* ignore */ }
  return { ok: true, origin: checked.origin };
}

async function unpairOrigin(origin) {
  await runPairingJob(async () => {
    const map = await readPairings();
    delete map[origin];
    await writePairings(map);
  });
  return { ok: true };
}

async function setOriginCapability(origin, cap, enabled) {
  if (!CAPABILITY_NAMES.includes(cap)) return { ok: false, error: 'Unknown capability' };
  if (typeof enabled !== 'boolean') return { ok: false, error: 'enabled must be true or false' };
  const map = await readPairings();
  if (!map[origin] && (origin === DEFAULT_CLAWSER_ORIGIN || origin === await getCustomOrigin())) await getPairing(origin);
  return runPairingJob(async () => {
    const fresh = await readPairings();
    if (!fresh[origin]) return { ok: false, error: 'That origin is not paired' };
    fresh[origin].caps[cap] = enabled;
    await writePairings(fresh);
    return { ok: true };
  });
}

async function pairingOverview() {
  const custom = await getCustomOrigin();
  await getPairing(DEFAULT_CLAWSER_ORIGIN);
  if (custom) await getPairing(custom);
  const map = await readPairings();
  const origins = Object.entries(map).map(([origin, rec]) => ({
    origin,
    builtin: origin === DEFAULT_CLAWSER_ORIGIN,
    custom: origin === custom,
    caps: rec.caps,
    pairedAt: rec.pairedAt,
  }));
  return { origins, pending: (await getPendingOrigins()).filter((o) => !map[o]), capabilities: CAPABILITY_NAMES };
}

// ---- Per-site grants (D21: no blanket access) ----
//
// A paired page may act on a tab only if the TAB's exact origin is on this list. The list is
// written only from the extension's own UI (options page) by a person; no page message can add,
// change or remove an entry (handleUiMessage is reachable only from our own extension pages).
// `tabs_list` and the all-tabs form of `webmcp_list_tools` show granted tabs only, and every
// other tab-targeting action is refused with code 'site_not_granted' before it runs.

const SITES_KEY = 'siteGrants';
const MIGRATION_KEY = 'permissionMigration';

// ---- Per-site tool classes (D21, wave X-2) ----
//
// A granted site also carries the CLASSES of tool a person allows on it, set only in the options page:
//   read       look at the page: its text, structure, form values (password, payment and one-time-code
//              fields blanked), find, wait, watch for new text, and list its WebMCP tools
//   interact   act on the page: open, navigate, click, type, key, scroll, hover, drag, fill, select, resize,
//              reload, close, and call a WebMCP tool the page registered (a page tool can do anything its
//              author wrote, so calling one is interaction)
//   sensitive  what can show a secret: screenshots and GIFs (pixels are not redacted), console and network
//              monitoring, cookies, cors_fetch, evaluate and pod injection (the last four also need the
//              page's own capability switch)
// A site with no recorded classes allows `read` only. An action that is in no class is refused (fail closed).
const SITE_CLASSES = ['read', 'interact', 'sensitive'];
const ACTION_CLASS = {
  tabs_list: 'read', read_page: 'read', find: 'read', get_text: 'read', get_html: 'read', wait: 'read',
  tab_watch_start: 'read', tab_watch_poll: 'read', tab_watch_stop: 'read', webmcp_discover: 'read', webmcp_list_tools: 'read',
  tab_open: 'interact', tab_close: 'interact', tab_activate: 'interact', tab_reload: 'interact', navigate: 'interact',
  go_back: 'interact', go_forward: 'interact', click: 'interact', double_click: 'interact', triple_click: 'interact',
  right_click: 'interact', hover: 'interact', drag: 'interact', scroll: 'interact', type: 'interact', key: 'interact',
  form_input: 'interact', select_option: 'interact', resize: 'interact', webmcp_call_tool: 'interact',
  screenshot: 'sensitive', console: 'sensitive', network: 'sensitive', gif_record_start: 'sensitive', gif_record_stop: 'sensitive',
  cookies: 'sensitive', cors_fetch: 'sensitive', evaluate: 'sensitive', inject_pod: 'sensitive',
};
/** The class an action needs; an action in no class needs 'sensitive' (the strictest) and so is refused unless a person allowed everything. */
function classOf(action) { return Object.prototype.hasOwnProperty.call(ACTION_CLASS, action) ? ACTION_CLASS[action] : 'sensitive'; }
function cleanClasses(list) {
  const set = new Set(Array.isArray(list) ? list.filter((c) => SITE_CLASSES.includes(c)) : []);
  if (!set.size) set.add('read');
  return SITE_CLASSES.filter((c) => set.has(c));
}
function classRefusal(origin, cls) {
  const e = new Error(`${origin} is granted, but not for ${cls} tools. A person can allow them in the extension's options page.`);
  e.code = 'class_not_allowed';
  return e;
}
/** Actions that name no tab and no site: they never reach a web page. */
const NO_SITE_ACTIONS = new Set([
  'status', 'routine_failures', 'capabilities', 'get_available_capabilities', 'audit_log', 'site_grants',
  'wait_cancel', 'tabs_list',
]);

let sitesChain = Promise.resolve();
function runSitesJob(fn) {
  const run = sitesChain.then(fn, fn);
  sitesChain = run.catch(() => {});
  return run;
}

/**
 * The browser's host permission pattern for an exact origin. Match patterns carry no port (Firefox rejects one, Chromium ignores it), so
 * the permission is for the host on any port; the extension's own grant stays the exact origin, scheme and port.
 */
function hostPatternOf(origin) {
  const u = new URL(origin);
  return `${u.protocol}//${u.hostname}/*`;
}

/** Does the browser itself let the extension reach `origin`? (A grant is the person's choice; this is the browser's permission that must match it.) Fails closed. */
async function hasHostPermission(origin) {
  try {
    const p = chrome.permissions;
    if (!p || typeof p.contains !== 'function') return false;
    return (await p.contains({ origins: [hostPatternOf(origin)] })) === true;
  } catch {
    return false;
  }
}

/**
 * The granted sites. By default only the EFFECTIVE grants: a grant counts only while the browser's own host permission for
 * that origin is also held (so a revoke in the browser's extension settings, or an update from 0.5.0, which asked for
 * every site, closes the site). `{ all: true }` also returns the grants that lack the permission, marked `permitted: false`.
 */
async function readSites({ all = false } = {}) {
  try {
    const stored = await chrome.storage.local.get(SITES_KEY);
    const raw = stored && stored[SITES_KEY];
    const out = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [origin, rec] of Object.entries(raw)) {
        const checked = normalizeSiteOrigin(origin);
        if (!(checked.ok && checked.origin === origin)) continue;
        const permitted = await hasHostPermission(origin);
        if (!permitted && !all) continue;
        out[origin] = { grantedAt: Number(rec && rec.grantedAt) || 0, classes: cleanClasses(rec && rec.classes), permitted };
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** An exact http(s) origin: no path, wildcard, credentials or `<all_urls>`. */
function normalizeSiteOrigin(input) {
  const fail = (error) => ({ ok: false, error });
  if (typeof input !== 'string') return fail('Enter an origin such as https://example.com');
  const raw = input.trim();
  if (!raw || raw.length > 200) return fail('Enter an origin such as https://example.com');
  if (/[\s*<>"'\\^`{|}?#]/.test(raw)) return fail('Use a plain origin: no spaces, wildcards, path, query or fragment');
  let u;
  try { u = new URL(raw); } catch { return fail('That is not a valid URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return fail('Only http and https sites can be granted');
  if (u.username || u.password) return fail('The origin must not contain a username or password');
  if (u.pathname !== '/') return fail('Use only the origin, without a path');
  return { ok: true, origin: u.origin };
}

/** The granted origin of `url`, or null (not http(s), or not on the list). */
function siteOf(url, grants) {
  try {
    const u = new URL(String(url));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return Object.prototype.hasOwnProperty.call(grants, u.origin) ? u.origin : null;
  } catch {
    return null;
  }
}

/** Is `url` on a granted site that allows class `cls`? */
function hasClass(url, grants, cls) {
  const origin = siteOf(url, grants);
  return !!origin && grants[origin].classes.includes(cls);
}

function permissionRefusal(origin) {
  const e = new Error(`${origin} is granted, but the browser has not given the extension access to it. A person can approve it in the extension's options page.`);
  e.code = 'site_permission_needed';
  return e;
}

// ---- Pixels need the browser's all-sites access (wave R-3) ----
//
// chrome.tabs.captureVisibleTab works only when the extension holds <all_urls> (or activeTab, which a person's click grants for one
// tab at a time and so cannot serve an agent-driven call). So screenshots and GIF frames are a separate, off-by-default switch in the
// options page that asks the browser for <all_urls>. Every other tool works on the per-site permission alone. With the switch on the
// extension's own gates (the granted-site list and the tool classes) still decide which sites are captured.
async function captureEnabled() {
  try {
    const p = chrome.permissions;
    if (!p || typeof p.contains !== 'function') return false;
    return (await p.contains({ origins: ['<all_urls>'] })) === true;
  } catch {
    return false;
  }
}

async function requireCapture() {
  if (await captureEnabled()) return;
  const e = new Error("Screenshots and GIFs need the browser's all-sites access, which is off. A person can turn it on in the extension's options page.");
  e.code = 'capture_not_enabled';
  throw e;
}

function siteRefusal(what) {
  const e = new Error(`${what} is not a granted site. A person can grant it in the extension's options page.`);
  e.code = 'site_not_granted';
  return e;
}

/**
 * Refuse a tab-targeting action whose tab (or destination URL) is on no granted site. Returns the
 * params with `tabId` filled in when the action meant the active tab, so the action acts on the
 * very tab that was checked.
 */
async function siteGate(action, params) {
  if (NO_SITE_ACTIONS.has(action)) return params;
  const grants = await readSites({ all: true });
  const cls = classOf(action);
  // The site AND the class: a granted site that does not allow this class refuses it (class_not_allowed).
  // And the browser's own permission for the site: a grant without it (an update from 0.5.0, or access taken away in the browser) is refused too.
  const allowed = (url, label) => {
    const origin = siteOf(url, grants);
    if (!origin) throw siteRefusal(label);
    if (!grants[origin].permitted) throw permissionRefusal(origin);
    if (!grants[origin].classes.includes(cls)) throw classRefusal(origin, cls);
  };
  // A destination that is not an http(s) URL is left to the action's own validation, which refuses it.
  const urlGranted = (url, label) => {
    if (!isWebPage(url)) return;
    allowed(url, label || 'That site');
  };
  if (action === 'tab_open') {
    if (params.url && String(params.url) !== 'about:blank') urlGranted(params.url, 'The site you are opening');
    return params;
  }
  if (action === 'cookies' || action === 'cors_fetch') {
    urlGranted(params.url, 'That site');
    return params;
  }
  if (action === 'webmcp_list_tools' && (params.tabId === undefined || params.tabId === null)) return params; // filtered per tab
  if (action === 'webmcp_call_tool' && !params.tabId) return params; // the action requires an explicit tab
  if (action === 'gif_record_stop') return params; // the recording's own tab was checked when it started and on every frame
  const tabId = await resolveTabId(params);
  const tab = await chrome.tabs.get(tabId);
  if (action === 'webmcp_list_tools' && !isWebPage(tab && tab.url)) return { ...params, tabId }; // refused by the action itself
  allowed(tab && tab.url, `The site in tab ${tabId}`);
  if (action === 'navigate' && params.url) urlGranted(params.url, 'The site you are navigating to');
  return { ...params, tabId };
}

/** Read-only for a page: the granted origins (no tabs, no titles). */
async function actionSiteGrants() {
  const grants = await readSites();
  const origins = Object.keys(grants).sort();
  return { sites: origins, grants: origins.map((origin) => ({ origin, classes: [...grants[origin].classes] })) };
}

async function sitesOverview() {
  const grants = await readSites({ all: true });
  const sites = Object.entries(grants).map(([origin, rec]) => ({ origin, grantedAt: rec.grantedAt, classes: [...rec.classes], permitted: rec.permitted })).sort((a, b) => a.origin.localeCompare(b.origin));
  const stored = await chrome.storage.local.get(MIGRATION_KEY).catch(() => ({}));
  const m = stored && stored[MIGRATION_KEY];
  const migration = m && typeof m === 'object' ? { from: String(m.from || ''), at: Number(m.at) || 0, needing: sites.filter((x) => !x.permitted && Array.isArray(m.origins) && m.origins.includes(x.origin)).map((x) => x.origin) } : null;
  return { classes: SITE_CLASSES, sites, capture: await captureEnabled(), migration: migration && migration.needing.length ? migration : null };
}

async function addSite(input, classes) {
  const checked = normalizeSiteOrigin(input);
  if (!checked.ok) return checked;
  // The options page asks the browser first (that needs the person's click); a grant is recorded only once the browser holds the permission.
  if (!(await hasHostPermission(checked.origin))) {
    return { ok: false, code: 'permission_missing', error: `The browser has not given the extension access to ${checked.origin}. Approve the browser's prompt when you grant a site.` };
  }
  await runSitesJob(async () => {
    const stored = await chrome.storage.local.get(SITES_KEY);
    const map = (stored && stored[SITES_KEY] && typeof stored[SITES_KEY] === 'object') ? { ...stored[SITES_KEY] } : {};
    if (!map[checked.origin]) {
      map[checked.origin] = { grantedAt: Date.now(), classes: cleanClasses(classes) };
      await chrome.storage.local.set({ [SITES_KEY]: map });
    }
  });
  return { ok: true, origin: checked.origin };
}

/** Change the tool classes of an already granted site (options page only). */
async function setSiteClasses(origin, classes) {
  let found = false;
  await runSitesJob(async () => {
    const stored = await chrome.storage.local.get(SITES_KEY);
    const map = (stored && stored[SITES_KEY] && typeof stored[SITES_KEY] === 'object') ? { ...stored[SITES_KEY] } : {};
    if (!Object.prototype.hasOwnProperty.call(map, origin)) return;
    found = true;
    map[origin] = { ...map[origin], classes: cleanClasses(classes) };
    await chrome.storage.local.set({ [SITES_KEY]: map });
  });
  return found ? { ok: true } : { ok: false, error: 'That site is not granted' };
}

async function removeSite(origin) {
  await runSitesJob(async () => {
    const stored = await chrome.storage.local.get(SITES_KEY);
    const map = (stored && stored[SITES_KEY] && typeof stored[SITES_KEY] === 'object') ? { ...stored[SITES_KEY] } : {};
    delete map[origin];
    await chrome.storage.local.set({ [SITES_KEY]: map });
  });
  // Take the browser's permission back too, so what the browser allows matches what the person allows. (A built-in Clawser origin is a
  // required permission and cannot be removed; that is not an error.)
  // Another granted origin on the same host (a different port) still needs the host's permission, so it is kept then.
  let permissionRemoved = false;
  try {
    const checked = normalizeSiteOrigin(origin);
    if (checked.ok && chrome.permissions && typeof chrome.permissions.remove === 'function') {
      const pattern = hostPatternOf(checked.origin);
      const stillNeeded = Object.keys(await readSites({ all: true })).some((o) => hostPatternOf(o) === pattern);
      if (!stillNeeded) permissionRemoved = (await chrome.permissions.remove({ origins: [pattern] })) === true;
    }
  } catch { /* required or already gone */ }
  return { ok: true, permissionRemoved };
}

// ---- UI message router ----

async function handleUiMessage(msg, sender) {
  if (!isOwnExtensionPage(sender)) throw new Error('Not allowed from this context');
  switch (msg.action) {
    case 'get_clawser_origin':
      return { origin: await getCustomOrigin(), defaultOrigin: DEFAULT_CLAWSER_ORIGIN };
    case 'set_clawser_origin':
      return setClawserOrigin(msg.origin);
    case 'pairing_overview':
      return pairingOverview();
    case 'pairing_add':
      return pairOrigin(msg.origin);
    case 'pairing_remove':
      return unpairOrigin(msg.origin);
    case 'pairing_set_capability':
      return setOriginCapability(msg.origin, msg.capability, msg.enabled);
    case 'audit_get':
      await loadAudit();
      return { entries: [...auditLog] };
    case 'audit_clear':
      return { ok: true, cleared: await clearAuditLog() };
    case 'sites_overview':
      return sitesOverview();
    case 'sites_add':
      return addSite(msg.origin, msg.classes);
    case 'sites_set_classes':
      return setSiteClasses(msg.origin, msg.classes);
    case 'sites_remove':
      return removeSite(msg.origin);
    case 'btask_list':
      return btaskFetch('clawser.btask.list', 'definitions', normalizeDefinitions);
    case 'btask_inbox':
      return btaskFetch('clawser.btask.inbox', 'notifications', normalizeNotifications);
    case 'btask_draft':
      return btaskDraftFromPanel(msg);
    case 'btask_open':
      return btaskOpenClawser();
    case 'rec_start':
      return startRecording(msg.tabId);
    case 'rec_status':
      return { recording: publicRecording(await getRecording()) };
    case 'rec_stop':
      return stopRecording('You stopped the recording.');
    case 'rec_values':
      return setRecordValues(msg.on === true);
    case 'rec_remove':
      return removeRecordedStep(msg.stepId);
    case 'rec_discard':
      return discardRecording();
    case 'rec_send':
      return sendRecording();
    case 'btask_show_tasks':
      return btaskShowTasks();
    case 'btask_sched_status':
      return { lockedSkipped: await getLockedSkip() };
    case 'btask_notice':
      return { notice: publicNotice(await getNotice()) };
    case 'btask_dismiss':
      await clearNotice();
      return { ok: true };
    case 'btask_retry':
      return btaskRetry();
    default:
      throw new Error(`Unknown action: ${msg.action}`);
  }
}

// ---- Talking to the Clawser tab ----

let deliveryChain = Promise.resolve();

/** Draft deliveries run one at a time so two quick clicks cannot open two Clawser tabs. */
function serializedDelivery(fn) {
  const run = deliveryChain.then(fn, fn);
  deliveryChain = run.catch(() => {});
  return run;
}

/**
 * Send one request to one tab. Returns { transport: true } when nothing there
 * answered (no content script, no receiver, timeout), { error } when the page
 * answered with an error, { result } otherwise.
 */
async function sendToTab(tabId, request, timeoutMs) {
  let resp;
  try {
    resp = await chrome.tabs.sendMessage(tabId, { type: MARKER, direction: 'btask_request', request, timeoutMs });
  } catch {
    return { transport: true };
  }
  if (!resp || resp.transportError) return { transport: true };
  if (resp.error) return { error: clampText(String(resp.error), 300) };
  return { result: resp.result };
}

/**
 * Ask one tab. A short handshake comes first: a tab whose page has no receiver
 * is given up on after ~1 s instead of waiting out the full reply timeout.
 * Any reply to the ping, even an error, shows a receiver is there.
 */
async function askClawserTab(tabId, request) {
  const ping = await sendToTab(tabId, { type: 'clawser.btask.ping' }, BTASK_PING_TIMEOUT_MS);
  if (ping.transport) return { transport: true };
  const r = await sendToTab(tabId, request, BTASK_REPLY_TIMEOUT_MS);
  if (r.error) return { error: clampText(String(r.error), 300) };
  return r;
}

async function findClawserTabs() {
  const custom = await getTrustedOrigins();
  const tabs = await chrome.tabs.query({});
  return tabs
    .filter((t) => typeof t.url === 'string' && isClawserUrl(t.url, custom) && !schedulerOwnedTabs.has(t.id))
    .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))
    .slice(0, BTASK_MAX_CANDIDATE_TABS);
}

/**
 * Deliver a request to a connected Clawser tab. With `open`, opens Clawser
 * (configured origin, else production) when none answers and retries until
 * the new page acknowledges. The whole attempt is capped at
 * BTASK_DELIVERY_BUDGET_MS; after that it reports not connected and stops
 * sending.
 */
function deliverToClawser(request, { open }) {
  const state = { cancelled: false };
  let timer;
  const budget = new Promise((resolve) => {
    timer = setTimeout(() => { state.cancelled = true; resolve({ connected: false, timedOut: true }); }, BTASK_DELIVERY_BUDGET_MS);
  });
  const work = deliverUnbounded(request, open, state).finally(() => clearTimeout(timer));
  work.catch(() => {}); // a late failure after the budget must not be an unhandled rejection
  return Promise.race([work, budget]);
}

async function deliverUnbounded(request, open, state) {
  for (const tab of await findClawserTabs()) {
    if (state.cancelled) return { connected: false };
    const r = await askClawserTab(tab.id, request);
    if (!r.transport) return { connected: true, tabId: tab.id, ...r };
  }
  if (!open || state.cancelled) return { connected: false };

  const custom = await getCustomOrigin();
  const tab = await chrome.tabs.create({ url: `${custom || DEFAULT_CLAWSER_ORIGIN}/`, active: true });
  for (let i = 0; i < BTASK_OPEN_ATTEMPTS && !state.cancelled; i++) {
    await sleep(BTASK_OPEN_RETRY_MS);
    if (state.cancelled) break;
    const r = await askClawserTab(tab.id, request);
    if (!r.transport) return { connected: true, opened: true, tabId: tab.id, ...r };
    try { await chrome.tabs.get(tab.id); } catch { break; } // user closed it
  }
  return { connected: false, opened: true };
}

async function focusTab(tabId) {
  try {
    const t = await chrome.tabs.update(tabId, { active: true });
    if (t && t.windowId !== undefined) await chrome.windows.update(t.windowId, { focused: true });
  } catch { /* focus is best-effort */ }
}

/** Send a validated draft to Clawser and bring that tab forward. */
async function sendDraft({ kind, sources, origin, steps }) {
  const request = { type: 'clawser.btask.draft', kind, sources, origin };
  if (steps) request.steps = steps;
  const r = await serializedDelivery(() => deliverToClawser(request, { open: true }));
  if (!r.connected) return { ok: false, opened: !!r.opened, error: 'Clawser did not respond. Open clawser and try again.' };
  if (r.error) return { ok: false, error: r.error };
  await focusTab(r.tabId);
  const out = { ok: true, opened: !!r.opened };
  // A clawser that takes recorded steps says how many it took; one that does not know the field ignores it.
  if (steps) out.stepsTaken = Number.isInteger(r.result?.steps) ? r.result.steps : 0;
  return out;
}

async function btaskDraftFromPanel(msg) {
  if (!BTASK_KINDS.includes(msg.kind)) throw new Error('Unknown task kind');
  const raw = msg.sources;
  if (!Array.isArray(raw) || raw.length < 1) throw new Error('Choose at least one tab');
  if (raw.length > BTASK_MAX_SOURCES) throw new Error(`At most ${BTASK_MAX_SOURCES} sources`);
  const sources = [];
  for (const item of raw) {
    const tabId = item?.tabId;
    if (!Number.isInteger(tabId) || tabId < 0) throw new Error('Invalid tab');
    let tab;
    try { tab = await chrome.tabs.get(tabId); } catch { throw new Error('A selected tab is no longer open'); }
    const url = safeHttpUrl(tab?.url);
    if (!url) throw new Error('Only http and https pages can be used');
    sources.push({ kind: 'tab', url, title: clampText(tab.title, BTASK_MAX_TITLE), tabId, capturedAt: new Date().toISOString() });
  }
  // The origin is decided here, never taken from the caller.
  return sendDraft({ kind: msg.kind, sources, origin: 'sidepanel' });
}

/** Bring a Clawser tab forward, opening Clawser if none is open. */
async function btaskOpenClawser() {
  return serializedDelivery(async () => {
    const [existing] = await findClawserTabs();
    if (existing) { await focusTab(existing.id); return { ok: true, opened: false }; }
    const custom = await getCustomOrigin();
    await chrome.tabs.create({ url: `${custom || DEFAULT_CLAWSER_ORIGIN}/`, active: true });
    return { ok: true, opened: true };
  });
}

/**
 * Bring the connected Clawser tab forward on its Browser tasks page, whose inbox opens each run. The address is built
 * here from the workspace id that tab announces, on that tab's own origin; only the fragment changes, so the page does
 * not reload. With no connected tab, Clawser is opened.
 */
async function btaskShowTasks() {
  for (const tab of await findClawserTabs()) {
    const ping = await sendToTab(tab.id, { type: 'clawser.btask.ping' }, BTASK_PING_TIMEOUT_MS);
    if (ping.transport) continue;
    const wsId = ping.result?.wsId;
    if (isWorkspaceId(wsId) && ping.result.locked !== true) {
      try {
        const url = new URL(tab.url);
        url.hash = `#workspace/${wsId}/btasks`;
        await chrome.tabs.update(tab.id, { url: url.href });
      } catch { /* bringing the tab forward still helps */ }
    }
    await focusTab(tab.id);
    return { ok: true, opened: false };
  }
  return btaskOpenClawser();
}

function normalizeDefinitions(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 100).map((d) => {
    const lr = d?.lastRun;
    return {
      id: clampText(String(d?.id ?? ''), 100),
      kind: clampText(String(d?.kind ?? ''), 20),
      name: clampText(String(d?.name ?? ''), 200),
      updatedAt: clampText(String(d?.updatedAt ?? ''), 40),
      lastRun: lr && typeof lr === 'object'
        ? { id: clampText(String(lr.id ?? ''), 100), status: clampText(String(lr.status ?? ''), 40), finishedAt: lr.finishedAt == null ? null : clampText(String(lr.finishedAt), 40) }
        : null,
    };
  }).filter((d) => d.id);
}

function normalizeNotifications(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 50).map((n) => {
    const out = {
      id: clampText(String(n?.id ?? ''), 100),
      kind: clampText(String(n?.kind ?? ''), 20),
      at: clampText(String(n?.at ?? ''), 40),
      title: clampText(String(n?.title ?? ''), 200),
      body: clampText(String(n?.body ?? ''), 500),
      read: n?.read === true,
    };
    if (n?.runId) out.runId = clampText(String(n.runId), 100);
    if (n?.definitionId) out.definitionId = clampText(String(n.definitionId), 100);
    return out;
  }).filter((n) => n.id);
}

/** list / inbox: read-only, never opens or focuses anything. */
async function btaskFetch(type, field, normalize) {
  const r = await deliverToClawser({ type }, { open: false });
  if (!r.connected) return { connected: false };
  if (r.error) return { connected: true, error: r.error };
  return { connected: true, [field]: normalize(r.result?.[field]) };
}

// ---- Notices (undelivered drafts, capture fallbacks) ----
// A context-menu action happens outside any UI, so a problem must be visible:
// the toolbar badge + title say so, and the side panel shows the notice (with
// Retry for an undelivered draft) until it is delivered or dismissed.

const NOTICE_KEY = 'btaskNotice';
const ACTION_DEFAULT_TITLE = 'Clawser browser tasks';
let memoryNotice = null; // fallback when chrome.storage.session is unavailable

async function getNotice() {
  try {
    if (chrome.storage?.session) {
      const o = await chrome.storage.session.get(NOTICE_KEY);
      return o?.[NOTICE_KEY] || null;
    }
  } catch { /* fall through to memory */ }
  return memoryNotice;
}

async function setNotice(notice) {
  memoryNotice = notice;
  try { await chrome.storage?.session?.set({ [NOTICE_KEY]: notice }); } catch { /* memory copy remains */ }
  await updateBadge();
}

async function clearNotice() {
  memoryNotice = null;
  try { await chrome.storage?.session?.remove(NOTICE_KEY); } catch { /* ignore */ }
  await updateBadge();
}

/** Toolbar badge and title, always from what is stored (this worker may have been restarted): a running recording comes before a notice. */
async function updateBadge() {
  try {
    const notice = await getNotice();
    const recording = (await getRecording().catch(() => null))?.state === 'recording';
    await chrome.action?.setBadgeText({ text: recording ? 'REC' : (notice ? (notice.kind === 'undelivered' ? '!' : 'i') : '') });
    await chrome.action?.setTitle({ title: recording ? 'Clawser is recording your actions in one tab' : (notice ? notice.message : ACTION_DEFAULT_TITLE) });
  } catch { /* badge is best-effort; the side panel and the recorded page also show it */ }
}

function publicNotice(n) {
  if (!n) return null;
  return {
    kind: n.kind,
    message: clampText(n.message, 300),
    detail: n.fellBack ? clampText(n.fellBack, 300) : null,
    canRetry: n.kind === 'undelivered' && !!n.draft,
    draftKind: n.draft ? n.draft.kind : null,
    sources: n.draft ? n.draft.sources.map((x) => ({ title: x.title, url: x.url })) : [],
  };
}

async function btaskRetry() {
  const notice = await getNotice();
  if (!notice || notice.kind !== 'undelivered' || !notice.draft) return { ok: false, error: 'There is no undelivered draft to retry' };
  const r = await sendDraft(notice.draft);
  if (r.ok) {
    if (notice.fellBack) await setNotice({ kind: 'fallback', message: notice.fellBack, at: Date.now() });
    else await clearNotice();
  }
  return r;
}

// ---- Recording the person's own page actions ----
//
// Opt-in per recording: it starts only from the side panel, for one tab the person picks, on a site they granted with
// "interact" tools. recorder.js is injected into that tab's top frame while the recording is on, shows an indicator with a
// Stop button there, and reports steps here. They are kept in chrome.storage.session (memory only, extension pages only)
// until the person sends or discards them in the side panel. Nothing recorded here ever runs a step.

const REC_MARKER = '__clawser_ext_rec__';
const REC_KEY = 'btaskRecording';
const REC_MAX_STEPS = 100; // clawser's own limit for a workflow
const REC_MAX_TEXT = 120;
const REC_MAX_VALUE = 2000;
const REC_MAX_MS = 30 * 60000;
/** A page load this soon after a recorded action is taken as its result; a later one as the person going to an address. */
const REC_NAV_AFTER_STEP_MS = 5000;
/** Stands for what is left out of an address. Not "{{", which clawser reads as a workflow parameter. */
const REC_REPLACED = 'REPLACE-ME';
/** Path parts that are often followed by a one-time or personal code. */
const REC_BEFORE_CODE = /(^|[-_.])(reset|invite|invitation|token|verify|verification|confirm|confirmation|activate|activation|magic|link|unsubscribe|share|join|session|auth|oauth|otp|code|key|s)$/i;
const REC_MAX_SECRETS = 1000;
const REC_MAX_PARTS = 500;
/** Characters that are invisible or change the direction of text: they would make a label read as another one. */
const REC_UNREADABLE = /[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;

let recordingChain = Promise.resolve();

/** Changes to the recording run one at a time, so two quick steps cannot overwrite each other. */
function withRecording(fn) {
  const run = recordingChain.then(async () => fn(await getRecording()));
  recordingChain = run.catch(() => {});
  return run;
}

async function getRecording() {
  const o = await chrome.storage.session.get(REC_KEY);
  return o?.[REC_KEY] || null;
}

async function saveRecording(rec) {
  if (rec) await chrome.storage.session.set({ [REC_KEY]: rec });
  else await chrome.storage.session.remove(REC_KEY);
  await updateBadge();
}

function publicRecording(rec) {
  if (!rec) return null;
  return {
    state: rec.state,
    title: clampText(rec.title, BTASK_MAX_TITLE),
    url: rec.url,
    reason: rec.reason ? clampText(rec.reason, 300) : null,
    skipped: rec.skipped,
    values: rec.values === true,
    steps: rec.steps.map((s) => ({ ...s })),
  };
}

/** A word that looks like a code, number or token and not like a name: "4f9a2c81", "AB12CD", "20481234". Same in recorder.js. */
function codeWord(w) {
  if (/^v\d+[a-z]*\d*$/i.test(w)) return false; // v2, v1beta1
  const count = (re) => (w.match(re) || []).length;
  if (count(/\p{Nd}/gu) >= 5 || (w.length >= 32 && /^[a-z0-9]+$/i.test(w))) return true;
  if (w.length >= 6 && count(/\p{Nd}/gu) >= 2 && count(/\p{L}(?=\p{Nd})|\p{Nd}(?=\p{L})/gu) >= 2) return true;
  return w.length >= 16 && count(/[a-z](?=[A-Z])|[A-Z](?=[a-z])/g) >= 6;
}

/** An address as a step may hold it: http(s), origin and path. Path parts that look like a code, and every query value, are replaced.
 * `known`: once something was typed that is not noted, only these path parts and parameter names are kept: a page can put typed text in an address. */
function recordableUrl(value, known = null) {
  const href = safeHttpUrl(value);
  if (!href) return null;
  const u = new URL(href);
  const isCode = (t) => (known && !known.has(t)) || t.length > 100 || /@/.test(t) || (t.match(/[\p{L}\p{N}]+/gu) || []).some(codeWord);
  const parts = u.pathname.split('/').map((raw) => { let t; try { t = decodeURIComponent(raw); } catch { t = null; } return { raw, t }; });
  const path = parts.map(({ raw, t }, i) => {
    if (raw === '') return raw;
    if (t === null || /[;=]/.test(t) || isCode(t)) return REC_REPLACED;
    if (i > 0 && REC_BEFORE_CODE.test(parts[i - 1].t ?? '') && (/\d/.test(t) || t.length >= 12 || /[a-z][A-Z]/.test(t))) return REC_REPLACED;
    return raw;
  }).join('/');
  const query = [...u.searchParams].slice(0, 20).map(([k, v]) => (k.length > 40 || isCode(k) ? REC_REPLACED : encodeURIComponent(k)) + (v === '' ? '' : `=${REC_REPLACED}`));
  return u.origin + path + (query.length ? `?${query.join('&')}` : '');
}

/** The path parts and parameter names of an address. */
function addressParts(value) {
  let u; try { u = new URL(value); } catch { return []; }
  return [...u.pathname.split('/').map((p) => { try { return decodeURIComponent(p); } catch { return ''; } }), ...u.searchParams.keys()].filter((p) => p && p.length <= 100);
}

/** An address of the recorded tab as this recording may hold it now. */
function addressFor(rec, value) {
  if (rec.strict) return recordableUrl(value, new Set(rec.parts));
  rec.parts = [...new Set([...(rec.parts || []), ...addressParts(value)])].slice(0, REC_MAX_PARTS);
  return recordableUrl(value);
}

/** Does `text` contain something typed in a password box earlier in this recording? Only salted hashes of those are kept. */
async function hasRecordedSecret(rec, text) {
  const t = String(text ?? '').toLowerCase();
  for (const length of new Set((rec.secrets || []).map((s) => s.length))) {
    const known = new Set(rec.secrets.filter((s) => s.length === length).map((s) => s.hash));
    // Very short ones would match nearly everything, so those count only as the whole value.
    const pieces = length < 3 ? (t.length === length ? [t] : []) : Array.from({ length: Math.max(0, t.length - length + 1) }, (_, i) => t.slice(i, i + length));
    const hashes = await Promise.all([...new Set(pieces)].map(async (p) => {
      const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${rec.salt}:${p}`));
      return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
    }));
    if (hashes.some((h) => known.has(h))) return true;
  }
  return false;
}

function addRecordedSecret(rec, { length, hash }) {
  if (!Number.isInteger(length) || length < 1 || length > 200 || !/^[0-9a-f]{64}$/.test(hash)) return;
  if ((rec.secrets || []).some((s) => s.hash === hash)) return;
  if (rec.secrets?.length >= REC_MAX_SECRETS) { rec.tooMany = true; return; } // no value can be compared with all of them any more: none is kept
  rec.secrets = [...(rec.secrets || []), { length, hash }];
}

/** Everything a page-side script reports is rebuilt here, field by field. Returns null for anything unusable. */
function cleanRecordedStep(raw, values) {
  if (raw?.type === 'keys') return { type: 'keys' }; // keys of an on-screen keypad or keyboard: never which
  if (!raw || typeof raw !== 'object' || !['click', 'fill', 'select'].includes(raw.type)) return null;
  const usable = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max && !/[\u0000-\u001f\u007f]|\{\{/.test(v) && !REC_UNREADABLE.test(v);
  const step = { type: raw.type };
  if (usable(raw.selector, BTASK_MAX_SELECTOR)) step.selector = raw.selector;
  else if (raw.type === 'click' && usable(raw.text, REC_MAX_TEXT)) step.text = raw.text;
  else return null;
  // "{{" would be read as a workflow parameter, so such a value is left for the person to enter.
  if (values && raw.type !== 'click' && typeof raw.value === 'string' && raw.value.length <= REC_MAX_VALUE && !raw.value.includes('{{')) step.value = raw.value;
  return step;
}

function pushStep(rec, step) {
  rec.seq += 1;
  rec.steps.push({ id: rec.seq, ...step });
}

/** Add one reported step to `rec` (changed in place). */
async function addRecordedStep(rec, raw, now) {
  if (rec.values !== true && raw && raw.type !== 'click') rec.strict = true;
  if (rec.strict && raw?.type === 'click') raw = { ...raw, text: undefined }; // the text of a link can repeat what was typed
  const step = cleanRecordedStep(raw, rec.values === true && !rec.tooMany);
  if (step && 'value' in step && await hasRecordedSecret(rec, step.value)) delete step.value;
  if (!step || await hasRecordedSecret(rec, step.selector ?? step.text)) { rec.skipped += 1; return; }
  if (rec.navigated) {
    // The step is on a page that had to load first.
    rec.navigated = false;
    if (step.selector && rec.steps.length < REC_MAX_STEPS) pushStep(rec, { type: 'wait', selector: step.selector });
  }
  const last = rec.steps[rec.steps.length - 1];
  rec.lastStepAt = now;
  if (last && step.type === 'keys' && last.type === 'keys') return;
  if (last && step.type !== 'click' && last.type === step.type && last.selector === step.selector) { // corrected: keep the final value
    if ('value' in step) last.value = step.value; else delete last.value;
    return;
  }
  if (rec.steps.length < REC_MAX_STEPS) pushStep(rec, step);
  if (rec.steps.length >= REC_MAX_STEPS) endRecording(rec, `The recording stopped at ${REC_MAX_STEPS} steps, the most a workflow can have.`);
}

function endRecording(rec, reason) {
  if (rec.state !== 'recording') return;
  rec.state = 'stopped';
  delete rec.salt;
  delete rec.secrets;
  delete rec.parts;
  rec.reason = reason;
}

async function removeRecorder(tabId) {
  try { return await chrome.tabs.sendMessage(tabId, { type: REC_MARKER, action: 'teardown' }); } catch { return null; }
}

/** Resolves to true when the recorder says that it is on in that page: only then do the badge and the side panel say so. */
async function injectRecorder(tabId) {
  const r = await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['recorder.js'] });
  return r?.[0]?.result === true;
}

/** Why this address cannot be recorded, or null when it can. */
async function recordingRefusal(url) {
  if (!safeHttpUrl(url)) return 'Only http and https pages can be recorded.';
  if (isClawserUrl(url, await getTrustedOrigins())) return 'Clawser itself cannot be recorded.';
  if (!hasClass(url, await readSites(), 'interact')) return `Recording works only on a site you have granted with "interact" tools. Grant ${new URL(url).origin} in the extension's options page first.`;
  return null;
}

async function startRecording(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) throw new Error('Choose a tab');
  const r = await withRecording(async (current) => {
    if (current) return { ok: false, error: current.state === 'recording' ? 'A recording is already on. Stop it first.' : 'Send or discard the last recording first.' };
    let tab;
    try { tab = await chrome.tabs.get(tabId); } catch { return { ok: false, error: 'That tab is no longer open' }; }
    const refusal = await recordingRefusal(tab.url);
    if (refusal) return { ok: false, error: refusal };
    const now = Date.now();
    const url = recordableUrl(tab.url);
    const rec = { state: 'recording', tabId, url, title: clampText(tab.title, BTASK_MAX_TITLE), startedAt: now, lastStepAt: 0, navigated: false, skipped: 0, values: false, salt: crypto.randomUUID(), secrets: [], strict: false, parts: addressParts(tab.url), seq: 0, reason: null, steps: [] };
    pushStep(rec, { type: 'open', url });
    await saveRecording(rec);
    recordAudit({ timestamp: now, action: 'record_workflow', tabId, url: new URL(url).origin, success: true, error: null });
    return { ok: true };
  });
  if (!r.ok) return r;
  // Outside the queue: recorder.js asks this worker whether it may start, which also needs the queue.
  try {
    if (!(await injectRecorder(tabId))) throw new Error('the recorder did not start there. Reload the page and try again.');
  } catch (e) {
    await withRecording(() => saveRecording(null));
    return { ok: false, error: `Could not record that page: ${e.message}` };
  }
  await focusTab(tabId);
  return { ok: true };
}

async function stopRecording(reason) {
  const rec = await getRecording();
  if (!rec || rec.state !== 'recording') return { ok: true };
  const last = await removeRecorder(rec.tabId); // text typed but not yet reported
  await withRecording(async (cur) => {
    if (!cur || cur.state !== 'recording' || cur.startedAt !== rec.startedAt) return;
    if (last?.step) await addRecordedStep(cur, last.step, Date.now());
    else if (last?.skipped) cur.skipped += 1;
    endRecording(cur, reason);
    await saveRecording(cur);
  });
  return { ok: true };
}

/** The switch "Also note what I type": off for every new recording, and only for the one that is on. */
async function setRecordValues(on) {
  const tabId = await withRecording(async (rec) => {
    if (!rec || rec.state !== 'recording') return null;
    rec.values = on;
    await saveRecording(rec);
    return rec.tabId;
  });
  if (tabId === null) return { ok: false, error: 'No recording is on' };
  // A page that does not get this is still loading and asks for it when its recorder starts; turned off, no value is taken here anyway.
  await chrome.tabs.sendMessage(tabId, { type: REC_MARKER, action: 'values', on }).catch(() => null);
  return { ok: true };
}

async function discardRecording() {
  const rec = await getRecording();
  if (rec?.state === 'recording') await removeRecorder(rec.tabId);
  await withRecording(() => saveRecording(null));
  return { ok: true };
}

async function removeRecordedStep(stepId) {
  await withRecording(async (rec) => {
    if (!rec) return;
    rec.steps = rec.steps.filter((s) => s.id !== stepId);
    await saveRecording(rec);
  });
  return { ok: true };
}

/** Hand the reviewed steps to clawser as a draft. They are kept until clawser says it took all of them. */
async function sendRecording() {
  const rec = await getRecording();
  if (!rec) return { ok: false, error: 'There is no recording to send' };
  if (rec.state === 'recording') return { ok: false, error: 'Stop the recording first' };
  if (rec.steps.length === 0) return { ok: false, error: 'There are no steps to send' };
  const steps = rec.steps.map(({ id, ...step }) => step);
  const source = { kind: 'tab', url: rec.url, title: rec.title, tabId: rec.tabId, capturedAt: new Date(rec.startedAt).toISOString() };
  const r = await sendDraft({ kind: 'workflow', sources: [source], origin: 'sidepanel', steps });
  if (r.ok) r.stepsSent = steps.length;
  if (r.ok && r.stepsTaken >= steps.length) await withRecording(() => saveRecording(null));
  return r;
}

/** A message from recorder.js. Accepted only from the top frame of the tab being recorded, on a page that may be recorded. */
async function handleRecorderMessage(msg, sender) {
  const no = { recording: false };
  if (!sender || sender.id !== chrome.runtime.id || !Number.isInteger(sender.tab?.id) || (sender.frameId ?? 0) !== 0) return no;
  if (await recordingRefusal(sender.url || sender.tab.url)) return no;
  return withRecording(async (rec) => {
    if (!rec || rec.state !== 'recording' || rec.tabId !== sender.tab.id) return no;
    if (msg.action === 'hello') return { recording: true, values: rec.values === true, strict: rec.strict === true, salt: rec.salt };
    if (msg.action === 'skipped') rec.skipped += 1;
    else if (msg.action === 'step') await addRecordedStep(rec, msg.step, Date.now());
    else if (msg.action === 'typed') rec.strict = true;
    else if (msg.action === 'secret') addRecordedSecret(rec, msg);
    else if (msg.action === 'back') recordPageLoad(rec, sender.url || sender.tab.url, Date.now());
    else if (msg.action === 'stop') {
      if (msg.step) await addRecordedStep(rec, msg.step, Date.now());
      else if (msg.skipped) rec.skipped += 1;
      endRecording(rec, msg.hidden === true ? 'The recording stopped because its notice could not be seen on the page. The steps up to there are kept.' : 'You stopped the recording on the page.');
    } else return no;
    await saveRecording(rec);
    if (rec.state !== 'recording' && msg.action !== 'stop') await removeRecorder(rec.tabId);
    return { recording: rec.state === 'recording' };
  });
}

const followsStep = (rec, now) => rec.lastStepAt > 0 && now - rec.lastStepAt <= REC_NAV_AFTER_STEP_MS;

/** The recorded tab shows another page: the result of the last action, or an address the person went to. */
function recordPageLoad(rec, address, now) {
  const url = addressFor(rec, address);
  const last = rec.steps[rec.steps.length - 1];
  if (followsStep(rec, now)) rec.navigated = true;
  else if (last?.type === 'open') last.url = url;
  else if (rec.steps.length < REC_MAX_STEPS) { rec.navigated = false; pushStep(rec, { type: 'open', url }); }
  // From here on the person may type before the recorder is in a page. So names in pages, and new parts of addresses, count as if they had.
  rec.strict = true;
}

/** The address a page was loaded with: the page can have changed it since. */
async function loadedUrl(tabId, now) {
  try {
    const [r] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: () => performance.getEntriesByType('navigation')[0]?.name });
    return new URL(r.result).origin === new URL(now).origin ? r.result : null;
  } catch { return null; }
}
const recLoads = new Map(); // tab id -> how often it started to load since it was last complete

// Follow the recorded tab through page loads: the recorder is gone from the new page, so it is added again there if that site
// may be recorded, and the recording ends if not.
chrome.tabs.onUpdated?.addListener((tabId, changeInfo, tab) => {
  if (changeInfo?.status === 'loading') recLoads.set(tabId, (recLoads.get(tabId) || 0) + 1);
  if (changeInfo?.status !== 'complete') return;
  const loads = recLoads.get(tabId) || 0;
  recLoads.delete(tabId);
  followRecordedTab(tabId, tab, loads).catch((e) => console.warn('[clawser-ext] Recording could not follow the page:', e?.message));
});

async function followRecordedTab(tabId, tab, loads = 1) {
  const known = await getRecording();
  if (!known || known.state !== 'recording' || known.tabId !== tabId) return;
  const current = tab?.url ? tab : await chrome.tabs.get(tabId);
  const refusal = await recordingRefusal(current.url);
  // A recorder that still answers means the same page: it only changed its address itself (history.pushState, a #link). That is
  // no "open" step; right after an action the next step still waits for its element. A page that comes back from the Back button's
  // cache also still has its recorder, which reports it ('back').
  const samePage = !refusal && (await chrome.tabs.sendMessage(tabId, { type: REC_MARKER, action: 'ping' }, { frameId: 0 }).catch(() => null))?.recording === true;
  const loaded = refusal || samePage ? null : await loadedUrl(tabId, current.url);
  const go = await withRecording(async (rec) => {
    if (!rec || rec.state !== 'recording' || rec.tabId !== tabId) return false;
    if (refusal) {
      endRecording(rec, 'The recording stopped because the tab went to a page that cannot be recorded. The steps up to there are kept.');
    } else if (samePage) {
      addressFor(rec, current.url); // remembers its parts
      if (!followsStep(rec, Date.now())) { await saveRecording(rec); return false; }
      rec.navigated = true;
    } else {
      if (!loaded || loads > 1) rec.strict = true; // there was a page in between, without the recorder
      recordPageLoad(rec, loaded || current.url, Date.now());
    }
    await saveRecording(rec);
    return !refusal && !samePage;
  });
  if (!go) return;
  const started = await injectRecorder(tabId).catch(() => false);
  if (started) return;
  // Already on its way to another page: that one is followed when it has loaded.
  const now = await chrome.tabs.get(tabId).catch(() => null);
  if (!now || now.url !== current.url || now.status === 'loading') return;
  await withRecording(async (rec) => {
    if (!rec || rec.state !== 'recording' || rec.tabId !== tabId) return;
    endRecording(rec, 'The recording stopped because the recorder could not start on the next page. The steps up to there are kept.');
    await saveRecording(rec);
  });
}

chrome.tabs.onRemoved.addListener((tabId) => {
  recLoads.delete(tabId);
  withRecording(async (rec) => {
    if (!rec || rec.state !== 'recording' || rec.tabId !== tabId) return;
    endRecording(rec, 'The recording stopped because the tab was closed. The steps up to there are kept.');
    await saveRecording(rec);
  }).catch(() => {});
});

// A forgotten recording ends by itself (checked by the once-a-minute scheduler alarm).
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== SCHEDULER_ALARM_NAME) return;
  const rec = await getRecording().catch(() => null);
  if (rec?.state === 'recording' && Date.now() - rec.startedAt > REC_MAX_MS) await stopRecording('The recording stopped after 30 minutes.');
});

// ---- Context menus ----

(chrome.contextMenus || chrome.menus)?.onClicked.addListener((info, tab) => {
  return handleMenuClick(info, tab).catch((e) => console.warn('[clawser-ext] Context-menu action failed:', e));
});

async function handleMenuClick(info, tab) {
  const id = info?.menuItemId;
  if (typeof id !== 'string' || !MENU_KINDS.has(id)) return;
  const kind = MENU_KINDS.get(id);
  const url = safeHttpUrl(tab?.url);
  if (!url || !Number.isInteger(tab.id)) return;

  const selected = typeof info.selectionText === 'string' ? clampText(info.selectionText, 500) : '';
  // Compare takes the whole tab unless the user selected something.
  const wantSection = id !== 'clawser-extract-page' && (kind !== 'compare' || selected !== '');
  const section = wantSection ? await captureSection(tab.id, info, selected) : null;

  const source = { kind: section ? 'section' : 'tab', url, title: clampText(tab.title, BTASK_MAX_TITLE), tabId: tab.id, capturedAt: new Date().toISOString() };
  if (section) source.section = section;
  // Capture can fail on its own (restricted page, no frame access, the browser
  // not offering the clicked element). Fall back to the whole tab, and say so.
  const fellBack = wantSection && !section
    ? `Couldn't pick out that section on "${source.title || source.url}", so the whole tab was sent. Choose the section in clawser.`
    : null;

  const draft = { kind, sources: [source], origin: 'contextmenu' };
  const r = await sendDraft(draft);
  if (r.ok) {
    if (fellBack) await setNotice({ kind: 'fallback', message: fellBack, at: Date.now() });
    else await clearNotice();
    return;
  }
  console.warn('[clawser-ext] Draft not delivered:', r.error);
  await setNotice({
    kind: 'undelivered',
    message: "Couldn't send to clawser: open clawser and try again",
    fellBack,
    draft,
    at: Date.now(),
  });
}

/**
 * Capture a stable selector and a short text hint for the clicked element, in
 * the top frame only (a selector from a sub-frame would not resolve against the
 * tab's URL). Everything the page returns is untrusted: re-validated here.
 */
async function captureSection(tabId, info, selectedText) {
  if (Number.isInteger(info.frameId) && info.frameId > 0) return null;
  let res;
  try {
    res = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      func: captureSectionInPage,
      args: [Number.isInteger(info.targetElementId) ? info.targetElementId : null, selectedText],
    });
  } catch {
    return null;
  }
  const out = res?.[0]?.result;
  if (!out || typeof out !== 'object') return null;
  const selector = out.selector;
  if (typeof selector !== 'string' || selector.length < 1 || selector.length > BTASK_MAX_SELECTOR || /[\u0000-\u001f\u007f]/.test(selector)) return null;
  return { selector, textHint: clampText(out.textHint, BTASK_MAX_HINT) };
}

/**
 * Runs IN THE PAGE (serialised by chrome.scripting.executeScript, so it must
 * stay self-contained). Finds the right-clicked element and returns a short
 * unique selector plus a bounded text hint. Never reads form-control values.
 * @returns {{selector: string|null, textHint: string}}
 */
function captureSectionInPage(targetElementId, selectionText) {
  const MAX_SELECTOR = 300;
  const MAX_HINT = 120;
  const MAX_DEPTH = 12;
  const flat = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, MAX_HINT);

  let el = null;
  try {
    const getTarget = (chrome.menus && chrome.menus.getTargetElement) || (chrome.contextMenus && chrome.contextMenus.getTargetElement);
    if (targetElementId != null && getTarget) el = getTarget.call(chrome.menus && chrome.menus.getTargetElement ? chrome.menus : chrome.contextMenus, targetElementId);
  } catch (e) { el = null; }
  if (!el) {
    try {
      const sel = window.getSelection();
      const n = sel && sel.anchorNode;
      if (n) el = n.nodeType === 1 ? n : n.parentElement;
    } catch (e) { el = null; }
  }
  if (!el || el.nodeType !== 1) return { selector: null, textHint: flat(selectionText) };

  const isForm = /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable === true;
  let hint = '';
  if (!isForm) hint = flat(selectionText) || flat(String(el.textContent || '').slice(0, 2000));

  const esc = (s) => (typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(s) : String(s).replace(/[^a-zA-Z0-9_-]/g, '\\$&'));
  const unique = (sel, node) => {
    try { const m = document.querySelectorAll(sel); return m.length === 1 && m[0] === node; } catch (e) { return false; }
  };
  const unstableId = (id) => !id || id.length > 64 || /\d{4,}/.test(id) || id.indexOf(':') !== -1 || /^[a-f0-9-]{20,}$/i.test(id);
  const anchorFor = (node) => {
    if (!unstableId(node.id)) {
      const s = '#' + esc(node.id);
      if (unique(s, node)) return s;
    }
    const tid = node.getAttribute && node.getAttribute('data-testid');
    if (tid && tid.length <= 64 && !/["\\\n\r]/.test(tid)) {
      const s = '[data-testid="' + tid + '"]';
      if (unique(s, node)) return s;
    }
    return null;
  };

  const segs = [];
  let anchor = null;
  let node = el;
  for (let depth = 0; node && node.nodeType === 1 && depth <= MAX_DEPTH; depth++) {
    anchor = anchorFor(node);
    if (anchor) break;
    const tag = String(node.tagName).toLowerCase();
    if (tag === 'body') { anchor = 'body'; break; }
    if (tag === 'html' || !/^[a-z][a-z0-9-]*$/.test(tag) || !node.parentElement) break;
    const sameTag = Array.prototype.filter.call(node.parentElement.children, (c) => c.tagName === node.tagName);
    segs.unshift(tag + ':nth-of-type(' + (sameTag.indexOf(node) + 1) + ')');
    node = node.parentElement;
  }
  let selector = null;
  if (anchor) {
    const candidate = [anchor].concat(segs).join(' > ');
    if (candidate.length <= MAX_SELECTOR && unique(candidate, el)) selector = candidate;
  }
  return { selector, textHint: hint };
}
