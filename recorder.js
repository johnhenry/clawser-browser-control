// recorder.js — records what the PERSON does on a page as draft workflow steps.
//
// Injected by background.js (chrome.scripting, isolated world, top frame only) into the one tab the person started a
// recording in, and only while that recording is on. It reports clicks, typed text and select changes to the background,
// which keeps them until the person reviews, sends or discards them in the side panel. It never acts on the page.
//
// - Only real input counts: every handler ignores events the page made itself (`isTrusted` is false). The page cannot
//   reach this script, its messages, or the closed shadow root that holds the indicator and the Stop button.
// - The value of a password, payment, one-time-code or similar field never leaves this script: the step is reported
//   without a value, for the person to fill in later.
(() => {
  if (window.__clawserRecorder) return; // one per page (this flag is in the isolated world; the page cannot see it)
  window.__clawserRecorder = true;

  const REC = '__clawser_ext_rec__';
  const MAX_SELECTOR = 300;
  const MAX_TEXT = 120;
  const MAX_VALUE = 2000;
  const MAX_DEPTH = 12;
  let on = false;

  // ── What must never be recorded ──────────────────────────────

  /** Fields that were a password box at any time while recording ("show password" turns them into plain text). */
  const wasPassword = new WeakSet();
  const SECRET_AUTOCOMPLETE = /(^|\s)(cc-[a-z-]+|one-time-code|current-password|new-password)(\s|$)/;
  const SECRET_WORDS = new RegExp([
    'pass.?(word|code|phrase|wd)', '\\bpwd\\b', '\\bpin\\b', 'pin.?(code|number)', 'secret', 'token', 'api.?key', 'private.?key', 'seed.?phrase', 'recovery.?(code|key|phrase)',
    'card.?(number|num|no\\b)', '\\bcc.?(num|number|exp|csc|cvc|cvv)', 'cvc', 'cvv', '\\bcsc\\b', 'security.?(code|answer)', 'expir(y|ation)',
    'one.?time', '\\botp\\b', 'totp', '2fa', 'mfa', 'verification.?code',
    '\\bssn\\b', 'social.?security', 'national.?id', 'tax.?id', 'passport', 'driver.?s?.?licen[cs]e', '\\biban\\b', 'account.?(number|num|no\\b)', 'routing.?number', 'sort.?code',
  ].join('|'), 'i');

  const words = (s) => String(s == null ? '' : s).slice(0, 300).replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_\-.[\]]+/g, ' ');

  function labelText(el) {
    let t = '';
    try { for (const l of el.labels || []) t += ' ' + String(l.textContent || '').slice(0, 200); } catch (e) { /* not labelable */ }
    try {
      for (const id of String(el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).slice(0, 5)) {
        const l = document.getElementById(id);
        if (l) t += ' ' + String(l.textContent || '').slice(0, 200);
      }
    } catch (e) { /* ignore */ }
    return t;
  }

  /** 13 to 19 digits that pass the card-number check digit. */
  function looksLikeCard(value) {
    const d = String(value).replace(/[ -]/g, '');
    if (!/^\d{13,19}$/.test(d)) return false;
    let sum = 0;
    for (let i = 0; i < d.length; i++) {
      let n = Number(d[d.length - 1 - i]);
      if (i % 2 === 1) { n *= 2; if (n > 9) n -= 9; }
      sum += n;
    }
    return sum % 10 === 0;
  }

  function isSensitiveField(el) {
    const attr = (n) => String(el.getAttribute(n) || '');
    if (attr('type').toLowerCase() === 'password' || String(el.type || '').toLowerCase() === 'password') { wasPassword.add(el); return true; }
    if (wasPassword.has(el)) return true;
    if (SECRET_AUTOCOMPLETE.test(attr('autocomplete').toLowerCase())) return true;
    if (Number(attr('maxlength')) === 1) return true; // one box per digit: a code
    return SECRET_WORDS.test(['name', 'id', 'aria-label', 'placeholder', 'title', 'data-testid'].map((n) => words(attr(n))).join(' | ') + ' | ' + words(labelText(el)));
  }

  // ── Selectors: id, data-testid, aria-label, then a short path ─

  const esc = (s) => (typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(s) : String(s).replace(/[^a-zA-Z0-9_-]/g, '\\$&'));
  const unique = (sel, node) => {
    try { const m = document.querySelectorAll(sel); return m.length === 1 && m[0] === node; } catch (e) { return false; }
  };
  const unstableId = (id) => !id || id.length > 64 || /\d{4,}/.test(id) || id.indexOf(':') !== -1 || /^[a-f0-9-]{20,}$/i.test(id);

  function anchorFor(node) {
    if (!unstableId(node.id)) {
      const s = '#' + esc(node.id);
      if (unique(s, node)) return s;
    }
    for (const [name, max] of [['data-testid', 64], ['aria-label', 100]]) {
      const v = node.getAttribute(name);
      if (!v || v.length > max || /["\\\n\r]|\{\{/.test(v)) continue;
      const s = (name === 'aria-label' ? String(node.tagName).toLowerCase() : '') + '[' + name + '="' + v + '"]';
      if (unique(s, node)) return s;
    }
    return null;
  }

  function selectorFor(el) {
    const segs = [];
    let anchor = null;
    let node = el;
    for (let depth = 0; node && node.nodeType === 1 && depth <= MAX_DEPTH; depth++) {
      anchor = anchorFor(node);
      if (anchor) break;
      const tag = String(node.tagName).toLowerCase();
      if (tag === 'body') { anchor = 'body'; break; }
      if (tag === 'html' || !/^[a-z][a-z0-9-]*$/.test(tag) || !node.parentElement) break;
      const same = Array.prototype.filter.call(node.parentElement.children, (c) => c.tagName === node.tagName);
      segs.unshift(tag + ':nth-of-type(' + (same.indexOf(node) + 1) + ')');
      node = node.parentElement;
    }
    if (!anchor) return null;
    const s = [anchor].concat(segs).join(' > ');
    return s.length <= MAX_SELECTOR && unique(s, el) ? s : null;
  }

  // ── Steps ─────────────────────────────────────────────────────

  function send(action, extra) {
    try { return Promise.resolve(chrome.runtime.sendMessage({ type: REC, action, ...extra })).catch(() => null); } catch (e) { return Promise.resolve(null); }
  }
  /** Report something that happened; if the background says this tab is no longer recorded, stop listening. */
  function tell(action, extra) {
    send(action, extra).then((r) => { if (on && ((r && r.recording === false) || !(chrome.runtime && chrome.runtime.id))) teardown(); });
  }
  const skipped = () => tell('skipped');

  const tagOf = (el) => String(el.tagName || '').toUpperCase();
  const NOT_TYPED = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file', 'hidden', 'color', 'range']);
  const typeOf = (el) => String(el.type || 'text').toLowerCase();
  const isTextField = (el) => tagOf(el) === 'TEXTAREA' || (tagOf(el) === 'INPUT' && !NOT_TYPED.has(typeOf(el)));

  /** The step for a field whose value was changed, or null when it cannot be pointed at. */
  function fieldStep(el) {
    const selector = selectorFor(el);
    if (!selector) return null;
    const step = { type: tagOf(el) === 'SELECT' ? 'select' : 'fill', selector };
    if (el.isContentEditable === true && !isTextField(el) && tagOf(el) !== 'SELECT') return step; // rich text: the person adds the text later
    if (isSensitiveField(el)) return step;
    const value = String(el.value == null ? '' : el.value);
    if (value.length <= MAX_VALUE && !looksLikeCard(value)) step.value = value;
    return step;
  }

  let dirty = null; // a field typed in, not yet reported

  function report(el) {
    if (dirty === el) dirty = null;
    const step = fieldStep(el);
    if (step) tell('step', { step }); else skipped();
  }

  const real = (ev) => on && ev.isTrusted === true && ev.target && ev.target.nodeType === 1 && ev.target !== host;
  /** Inside a web component's shadow tree: no document selector reaches it. */
  const inShadow = (ev) => { const p = typeof ev.composedPath === 'function' ? ev.composedPath() : []; return p.length > 0 && p[0] !== ev.target; };
  const editableRoot = (el) => { let n = el; while (n.parentElement && n.parentElement.isContentEditable === true) n = n.parentElement; return n; };

  function onFocus(ev) {
    if (on && ev.target && ev.target.nodeType === 1 && tagOf(ev.target) === 'INPUT') isSensitiveField(ev.target); // remembers password boxes
  }

  function onInput(ev) {
    if (!real(ev)) return;
    const el = ev.target;
    if (tagOf(el) === 'INPUT') isSensitiveField(el);
    if (el === entered) entered = null;
    if (isTextField(el)) dirty = el;
    else if (el.isContentEditable === true) dirty = editableRoot(el);
  }

  // Enter in a one-line field usually sends it, and a page may empty the field right then: the text is reported first. The key
  // itself is no step a workflow has. Where the browser answers it with a click on the form's submit button, that click is
  // recorded; otherwise the action is counted as not recorded, so the person knows that one is missing.
  const ENTER_CLICK_MS = 300;
  let entered = null; // the field Enter was pressed in, until it is typed in again
  let enterTimer = null;

  function submitButton(form) {
    const all = form ? Array.from(form.querySelectorAll('button, input')) : [];
    return all.find((b) => typeOf(b) === 'submit' || (tagOf(b) === 'INPUT' && typeOf(b) === 'image'));
  }

  function onKeyDown(ev) {
    if (!real(ev) || ev.key !== 'Enter' || ev.isComposing === true || ev.repeat === true) return;
    if (inShadow(ev)) { skipped(); return; }
    const el = ev.target;
    if (tagOf(el) !== 'INPUT' || !isTextField(el)) return;
    if (dirty === el) { report(el); entered = el; }
    clearTimeout(enterTimer);
    enterTimer = null;
    const button = submitButton(el.form);
    if (button && !button.disabled) enterTimer = setTimeout(() => { enterTimer = null; if (on) skipped(); }, ENTER_CLICK_MS);
    else skipped(); // now: the page may be gone in a moment
  }

  function onChange(ev) {
    if (!real(ev)) return;
    if (inShadow(ev)) { skipped(); return; }
    if (ev.target === entered && ev.target.value === '') return; // emptied by the page, not by the person
    if (isTextField(ev.target) || tagOf(ev.target) === 'SELECT') report(ev.target);
  }

  function onFocusOut(ev) {
    if (!real(ev) || !dirty) return;
    if (dirty.isContentEditable === true && !isTextField(dirty) && editableRoot(ev.target) === dirty) report(dirty);
  }

  const CLICKABLE = 'a[href], button, summary, input, label, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="checkbox"], [role="radio"], [role="switch"], [role="option"]';

  function onClick(ev) {
    if (!real(ev)) return;
    clearTimeout(enterTimer); // the click an Enter led to
    enterTimer = null;
    if (inShadow(ev)) { skipped(); return; }
    const el = (ev.target.closest && ev.target.closest(CLICKABLE)) || ev.target;
    if (isTextField(el) || tagOf(el) === 'SELECT' || tagOf(el) === 'OPTION' || el.isContentEditable === true) return; // only moves the focus
    if (tagOf(el) === 'INPUT' && typeOf(el) === 'file') { skipped(); return; }
    if (tagOf(el) === 'INPUT' && (typeOf(el) === 'color' || typeOf(el) === 'range')) return;
    if (tagOf(el) === 'LABEL' && el.control) return; // the browser clicks the labelled control next
    const label = String(el.textContent || '').replace(/\s+/g, ' ').trim();
    if (/^\d$/.test(label) || /^\d$/.test(String(el.getAttribute('aria-label') || '').trim())) { skipped(); return; } // could be an on-screen PIN pad
    if (dirty) report(dirty); // typed text comes before the click that uses it
    const selector = selectorFor(el);
    if (selector) { tell('step', { step: { type: 'click', selector } }); return; }
    const named = /^(A|BUTTON|SUMMARY)$/.test(tagOf(el)) && label && label.length <= MAX_TEXT;
    if (named) tell('step', { step: { type: 'click', text: label } }); else skipped();
  }

  /** A page brought back by the Back button resumes with this script still in it: report it, which also asks whether the recording is still on. */
  function onPageShow(ev) { if (on && ev.persisted === true) tell('back'); }

  const LISTENERS = [['focusin', onFocus], ['input', onInput], ['change', onChange], ['focusout', onFocusOut], ['keydown', onKeyDown], ['click', onClick], ['pageshow', onPageShow]];

  // ── The indicator ─────────────────────────────────────────────

  const HOST_STYLE = 'all: initial !important; position: fixed !important; top: 12px !important; right: 12px !important; z-index: 2147483647 !important; display: block !important; visibility: visible !important; opacity: 1 !important; pointer-events: auto !important;';
  let host = null;
  let guard = null;

  function showIndicator() {
    host = document.createElement('div');
    host.setAttribute('style', HOST_STYLE);
    const root = host.attachShadow({ mode: 'closed' });
    const box = document.createElement('div');
    box.setAttribute('role', 'status');
    box.setAttribute('style', 'display:flex;gap:10px;align-items:center;font:14px/1.4 system-ui,sans-serif;background:#7f1d1d;color:#fff;border:2px solid #fff;border-radius:8px;padding:8px 12px;box-shadow:0 2px 10px rgba(0,0,0,.4)');
    const text = document.createElement('span');
    text.textContent = 'Clawser is recording what you do on this page';
    const stop = document.createElement('button');
    stop.setAttribute('type', 'button');
    stop.setAttribute('style', 'font:inherit;font-weight:600;background:#fff;color:#7f1d1d;border:0;border-radius:6px;padding:6px 10px;cursor:pointer');
    stop.textContent = 'Stop recording';
    stop.addEventListener('click', (ev) => { if (ev.isTrusted === true) stopHere(); });
    box.appendChild(text);
    box.appendChild(stop);
    root.appendChild(box);
    document.documentElement.appendChild(host);
    // A page that removes, moves or restyles the indicator gets it back.
    guard = setInterval(() => {
      if (!on) return;
      if (host.parentNode !== document.documentElement) document.documentElement.appendChild(host);
      if (host.getAttribute('style') !== HOST_STYLE) host.setAttribute('style', HOST_STYLE);
      if (host.getAttribute('hidden') !== null) host.removeAttribute('hidden');
    }, 1000);
  }

  function takePending() {
    const el = dirty;
    dirty = null;
    return el ? fieldStep(el) : null;
  }

  function teardown() {
    if (!on) return null;
    const pending = takePending();
    on = false;
    for (const [type, fn] of LISTENERS) window.removeEventListener(type, fn, true);
    clearInterval(guard);
    clearTimeout(enterTimer);
    if (host && host.parentNode) host.parentNode.removeChild(host);
    host = null;
    window.__clawserRecorder = false; // a later recording on this page may start again
    try { chrome.runtime.onMessage.removeListener(onMessage); } catch (e) { /* extension reloaded */ }
    return pending;
  }

  function stopHere() {
    const step = teardown();
    send('stop', step ? { step } : {});
  }

  function onMessage(msg, sender, sendResponse) {
    if (!msg || msg.type !== REC || (sender && sender.id !== chrome.runtime.id)) return false;
    if (msg.action === 'teardown') sendResponse({ step: teardown() });
    if (msg.action === 'ping') sendResponse({ recording: on });
    return false;
  }

  // The background says whether this tab is being recorded; without a yes nothing is listened to.
  chrome.runtime.onMessage.addListener(onMessage);
  send('hello').then((r) => {
    if (!r || r.recording !== true) { window.__clawserRecorder = false; chrome.runtime.onMessage.removeListener(onMessage); return; }
    on = true;
    for (const [type, fn] of LISTENERS) window.addEventListener(type, fn, true);
    for (const el of document.querySelectorAll('input[type="password"]')) wasPassword.add(el);
    showIndicator();
  });
})();
