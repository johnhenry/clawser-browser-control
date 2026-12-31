// Run with: node --test test/recorder.test.mjs
// recorder.js: only the person's own actions are recorded, and secret values never leave the page.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import vm from 'node:vm';

const SRC = readFileSync(new URL('../recorder.js', import.meta.url), 'utf8');
const tick = () => new Promise((r) => setImmediate(r));
const plain = (v) => JSON.parse(JSON.stringify(v));

/** What the recorder needs of the DOM. As in a browser, the properties are on the prototypes and an own property can hide them. */
class El {
  #tag; #attrs; #kids = []; #parent = null; #text;
  constructor(tag, attrs = {}, kids = [], text = '') {
    this.#tag = tag.toUpperCase(); this.#attrs = { ...attrs }; this.#text = text;
    this.value = attrs.value ?? ''; this.labels = []; this.listeners = {}; this.shadow = null;
    for (const k of kids) this.appendChild(k);
  }
  get attrs() { return this.#attrs; }
  get nodeType() { return this.#tag === '#TEXT' ? 3 : 1; }
  #sibling(d) { const k = this.#parent ? this.#parent.#kids : []; return k[k.indexOf(this) + d] || null; }
  get previousSibling() { return this.#sibling(-1); }
  get nextSibling() { return this.#sibling(1); }
  get tagName() { return this.#tag; }
  get children() { return this.#kids; }
  get parentElement() { return this.#parent; }
  get parentNode() { return this.#parent; }
  get shadowRoot() { return null; }
  get isContentEditable() { return 'contenteditable' in this.#attrs; }
  get isConnected() { let n = this; while (n.#parent) n = n.#parent; return n.#tag === 'HTML'; }
  get id() { return this.#attrs.id || ''; }
  get type() { return this.#tag === 'INPUT' ? (this.#attrs.type || 'text') : this.#tag === 'BUTTON' ? (this.#attrs.type || 'submit') : undefined; }
  get textContent() { return this.#text + this.#kids.map((c) => c.textContent).join(''); }
  set textContent(v) { this.#text = v; }
  getAttribute(n) { return n in this.#attrs ? String(this.#attrs[n]) : null; }
  setAttribute(n, v) { this.#attrs[n] = String(v); }
  removeAttribute(n) { delete this.#attrs[n]; }
  appendChild(c) { c.remove(); c.#parent = this; this.#kids.push(c); return c; }
  remove() { if (this.#parent) this.#parent.#kids = this.#parent.#kids.filter((x) => x !== this); this.#parent = null; }
  getRootNode() { return {}; }
  addEventListener(t, fn) { this.listeners[t] = fn; }
  attachShadow() { this.shadow = new El('shadow'); return this.shadow; }
  getBoundingClientRect() { const [w, h] = this.notRendered ? [0, 0] : this.size || [60, 24]; return { left: 0, top: 0, right: w, bottom: h, width: w, height: h }; }
  checkVisibility() { return !this.transparent; }
  matches(sel) { return sel === ':popover-open' ? !!this.popoverOpen : false; }
  showPopover() { this.popoverOpen = true; this.shown = (this.shown || 0) + 1; }
  hidePopover() { this.popoverOpen = false; }
  is(sel) {
    if (sel === '*') return true;
    const m = /^([a-z]*)(?:\[([a-z-]+)(?:="([^"]*)"(?: i)?)?\])?(:modal)?$/.exec(sel);
    if (!m) throw new Error('selector not supported here: ' + sel);
    return (!m[1] || this.#tag === m[1].toUpperCase()) && (!m[2] || (m[3] === undefined ? m[2] in this.#attrs : String(this.#attrs[m[2]] ?? '').toLowerCase() === m[3])) && (!m[4] || this.modal === true);
  }
  closest(sel) { for (let n = this; n; n = n.#parent) if (sel.split(', ').some((x) => n.is(x))) return n; return null; }
  querySelectorAll(sel) { return this.all().filter((n) => sel.split(', ').some((x) => n.is(x))); }
  all() { return this.#kids.flatMap((c) => [c, ...c.all()]); }
}
const el = (...a) => new El(...a);

/** `values`: the side panel's switch "Also note what I type". On here, so that most tests are about what is left out even then. */
async function boot(kids, { recording = true, values = true, salt = null, strict = false, watch = false, before = () => {}, reply = { recording: true }, globals = {}, documentProps = {} } = {}) {
  const body = el('body', {}, kids);
  const html = el('html', {}, [body]);
  const page = { active: null, full: null, top: null, visibility: 'visible', host: () => html.all().find((c) => c.shadow) };
  const sent = []; const win = {}; let onMessage = null; const intervals = []; const timers = new Map();
  let clock = 1e6; const moves = []; const sights = [];
  /** Told by the test: page.moved() and page.sight(true or false). */
  class Moves { constructor(fn) { this.fn = fn; moves.push(this); } observe() { this.live = true; } disconnect() { this.live = false; } }
  class Sights extends Moves { constructor(fn) { super(fn); moves.pop(); sights.push(this); } unobserve() {} }
  page.moved = () => { for (const m of moves) if (m.live) m.fn([]); };
  page.sight = (isVisible) => { for (const s of sights) if (s.live) s.fn([{ isVisible, intersectionRatio: 1 }]); };
  const own = (n, k) => Object.getOwnPropertyDescriptor(El.prototype, k).get.call(n);
  const match = (n, sel) => {
    let m;
    if ((m = /^#(.+)$/.exec(sel))) return own(n, 'id') === m[1];
    if ((m = /^([a-z]*)\[([a-z-]+)="(.*)"\]$/.exec(sel))) return (!m[1] || own(n, 'tagName').toLowerCase() === m[1]) && El.prototype.getAttribute.call(n, m[2]) === m[3];
    if ((m = /^([a-z]+)\[type="([a-z]+)"\]\[role="([a-z]+)"\]$/.exec(sel))) return own(n, 'tagName').toLowerCase() === m[1] && n.attrs.type === m[2] && n.attrs.role === m[3];
    if ((m = /^:nth-child\((\d+)\)$/.exec(sel))) return own(n, 'parentElement') && own(own(n, 'parentElement'), 'children').indexOf(n) + 1 === Number(m[1]);
    if ((m = /^([a-z0-9]+):nth-of-type\((\d+)\)$/.exec(sel))) return own(n, 'tagName').toLowerCase() === m[1] && own(own(n, 'parentElement'), 'children').filter((c) => own(c, 'tagName') === own(n, 'tagName')).indexOf(n) + 1 === Number(m[2]);
    return own(n, 'tagName').toLowerCase() === sel;
  };
  const query = (sel) => {
    if (sel === '*' || sel === 'input[type="password" i]' || sel.includes(', ')) return html.querySelectorAll(sel);
    const parts = sel.split(' > ');
    return html.all().filter((n) => { let x = n; for (let i = parts.length - 1; i >= 0; i--) { if (!x || !match(x, parts[i])) return false; x = own(x, 'parentElement'); } return true; });
  };
  const listeners = [];
  const relist = () => { for (const t of Object.keys(win)) delete win[t]; for (const [t] of listeners) win[t] = (ev) => { for (const [x, fn] of [...listeners]) if (x === t) fn({ type: t, ...ev }); }; };
  const window = {
    innerWidth: 100, innerHeight: 100, getComputedStyle: (n) => n.css || {}, ...globals,
    addEventListener: (t, fn) => { listeners.push([t, fn]); relist(); },
    removeEventListener: (t, fn) => { const i = listeners.findIndex((l) => l[0] === t && l[1] === fn); if (i >= 0) listeners.splice(i, 1); relist(); },
  };
  class Doc {
    get documentElement() { return html; }
    get activeElement() { return page.active; }
    get fullscreenElement() { return page.full; }
    get visibilityState() { return page.visibility; }
    createElement(t) { return el(t); }
    querySelectorAll(sel) { return query(sel); }
    getElementById(id) { return html.all().find((n) => n.id === id) || null; }
    elementFromPoint() { return page.top ? page.top() : page.host(); }
  }
  before(page);
  const started = vm.runInContext(SRC, vm.createContext({
    window, MutationObserver: Moves, ...(watch ? { IntersectionObserver: Sights } : {}), Date: { now: () => clock }, setInterval: (fn) => { intervals.push(() => { clock += 1000; fn(); }); return 1; }, clearInterval() {}, setTimeout: (fn) => { timers.set(timers.size + 1, fn); return timers.size; }, clearTimeout: (id) => { timers.delete(id); }, crypto: globalThis.crypto, TextEncoder,
    document: Object.assign(new Doc(), documentProps), Document: Doc, Node: El, Element: El, HTMLElement: El,
    chrome: { runtime: { id: 'ext', sendMessage: async (m) => { sent.push(m); return m.action === 'hello' && sent.length === 1 ? { recording, values, strict, salt } : reply; }, onMessage: { addListener: (fn) => { onMessage = fn; }, removeListener: () => { onMessage = null; } } } },
  }));
  await tick();
  const fire = (type, target, extra = {}) => win[type]?.({ isTrusted: true, target, composedPath: () => [target], ...extra });
  const key = (node, k = 'a') => fire('keydown', node, { key: k });
  const typeIn = (node, value) => { fire('focusin', node); key(node); node.value = value; fire('input', node); fire('change', node); };
  const later = () => { for (const [id, fn] of [...timers]) { timers.delete(id); fn(); } };
  const count = (action) => sent.filter((m) => m.action === action).length;
  const steps = () => plain(sent.filter((m) => m.action === 'step').map((m) => m.step));
  const host = page.host;
  return { page, started, key, html, body, sent, win, window, fire, typeIn, later, count, steps, host, intervals, message: (m, sender = { id: 'ext' }) => { let r; onMessage?.(m, sender, (x) => { r = x; }); return r; } };
}

describe('recorder: nothing happens unless this tab is being recorded', () => {
  it('no listeners and no indicator without a yes from the background', async () => {
    const p = await boot([], { recording: false });
    assert.deepEqual(Object.keys(p.win), []);
    assert.equal(p.host(), undefined);
  });
  it('stops listening once the background says the recording is over', async () => {
    const b = el('button', { id: 'b' });
    const p = await boot([b], { reply: { recording: false } });
    assert.ok(p.host());
    p.fire('click', b); await tick();
    assert.deepEqual(Object.keys(p.win), []);
    assert.equal(p.host(), undefined);
  });
});

describe('recorder: ordinary steps', () => {
  it('click, fill and select, with id, data-testid, aria-label, then a short path', async () => {
    const btn = el('button', { id: 'go' }, [el('span', {}, [], 'Go')]);
    const field = el('input', { 'data-testid': 'city' });
    const sel = el('select', { 'aria-label': 'Size' });
    const link = el('a', { href: '#' }, [], 'More');
    const p = await boot([btn, field, sel, el('div', { id: 'box' }, [el('a', { href: '#' }), link])]);
    p.typeIn(field, 'Paris');
    sel.value = 'L'; p.fire('change', sel);
    p.fire('click', btn.children[0]);
    p.fire('click', link);
    assert.deepEqual(p.steps(), [
      { type: 'fill', selector: '[data-testid="city"]', value: 'Paris' },
      { type: 'select', selector: 'select[aria-label="Size"]', value: 'L' },
      { type: 'click', selector: '#go' },
      { type: 'click', selector: '#box > a:nth-of-type(2)' },
    ]);
  });
  it('clicking into a field is not a step; text typed before a click is reported first', async () => {
    const field = el('input', { id: 'q' }); const btn = el('button', { id: 'go' });
    const p = await boot([field, btn]);
    p.fire('click', field);
    p.key(field); field.value = 'x'; p.fire('input', field);
    p.fire('click', btn);
    assert.deepEqual(p.steps().map((s) => s.type), ['fill', 'click']);
  });
  it('rich text is noted without its text', async () => {
    const ed = el('div', { id: 'ed', contenteditable: '' });
    const p = await boot([ed]); ed.textContent = 'private note';
    p.key(ed); p.fire('input', ed); p.fire('focusout', ed);
    assert.deepEqual(p.steps(), [{ type: 'fill', selector: '#ed' }]);
  });
});

describe('recorder: the Enter key', () => {
  const enter = { key: 'Enter' };
  const setup = async (kids) => {
    const field = el('input', { id: 'q' }); const form = el('form', {}, [field, ...kids]); field.form = form;
    const p = await boot([form]);
    p.fire('focusin', field); p.key(field); field.value = 'tea'; p.fire('input', field);
    return { field, p };
  };
  it('reports the text before the page can empty the field, and that no step stands for the key', async () => {
    const { field, p } = await setup([]);
    p.fire('keydown', field, enter);
    field.value = ''; p.fire('change', field);
    assert.deepEqual(p.steps(), [{ type: 'fill', selector: '#q', value: 'tea' }]);
    assert.equal(p.count('skipped'), 1);
  });
  it('is the click on the submit button when the browser makes one', async () => {
    const btn = el('button', { id: 'go' });
    const { field, p } = await setup([btn]);
    p.fire('keydown', field, enter); p.fire('change', field); p.fire('click', btn);
    p.later();
    assert.deepEqual(p.steps().at(-1), { type: 'click', selector: '#go' });
    assert.equal(p.steps()[0].value, 'tea');
    assert.equal(p.count('skipped'), 0);
  });
  it('is not recorded when the page handles it itself, or the submit button is disabled', async () => {
    const { field, p } = await setup([el('button', { type: 'button' }), el('button', { id: 'go' })]);
    p.fire('keydown', field, enter);
    assert.equal(p.count('skipped'), 0);
    p.later();
    assert.equal(p.count('skipped'), 1);
    const off = el('button', { id: 'go' }); off.disabled = true;
    const b = await setup([off]);
    b.p.fire('keydown', b.field, enter);
    assert.equal(b.p.count('skipped'), 1);
  });
  it('other keys, page-made keys, text being composed and a multi-line field are left alone', async () => {
    const { field, p } = await setup([]);
    for (const x of [{ key: 'a' }, { ...enter, isTrusted: false }, { ...enter, isComposing: true }]) p.fire('keydown', field, x);
    const area = el('textarea', { id: 't' }); p.body.appendChild(area); p.fire('keydown', area, enter);
    assert.equal(p.sent.length, 1, 'only the hello');
  });
  it('a field emptied by the person after Enter is reported empty', async () => {
    const { field, p } = await setup([]);
    p.fire('keydown', field, enter);
    field.value = ''; p.fire('input', field); p.fire('change', field);
    assert.equal(p.steps().at(-1).value, '');
  });
  it('a secret stays secret', async () => {
    const f = el('input', { id: 'pw', type: 'password' });
    const p = await boot([f]);
    p.key(f); f.value = 'hunter22'; p.fire('input', f); p.fire('keydown', f, enter);
    assert.deepEqual(p.steps(), [{ type: 'fill', selector: '#pw' }]);
  });
});

describe('recorder: the same page or another one', () => {
  it('answers a ping while it records, and reports a page that came back', async () => {
    const p = await boot([]);
    assert.deepEqual(plain(p.message({ type: '__clawser_ext_rec__', action: 'ping' })), { recording: true });
    p.win.pageshow({ persisted: false });
    assert.equal(p.count('back'), 0);
    p.win.pageshow({ persisted: true });
    assert.equal(p.count('back'), 1);
  });
});

describe('recorder: the page cannot act for the person', () => {
  it('events made by the page are ignored', async () => {
    const btn = el('button', { id: 'go' }); const field = el('input', { id: 'f', value: 'x' });
    const p = await boot([btn, field]);
    p.fire('click', btn, { isTrusted: false });
    p.fire('input', field, { isTrusted: false }); p.fire('change', field, { isTrusted: false });
    assert.equal(p.sent.length, 1, 'only the hello');
  });
  it('a page-made click on Stop does nothing; a real one stops', async () => {
    const p = await boot([]);
    const stop = p.host().shadow.children[0].children[1];
    stop.listeners.click({ isTrusted: false });
    assert.ok(p.host());
    stop.listeners.click({ isTrusted: true });
    assert.equal(p.sent.at(-1).action, 'stop');
    assert.equal(p.host(), undefined);
    assert.deepEqual(Object.keys(p.win), []);
  });
  it('a removed or hidden indicator comes back', async () => {
    const p = await boot([]);
    const h = p.host();
    h.remove(); h.setAttribute('style', 'display:none'); h.setAttribute('hidden', '');
    p.intervals[0]();
    assert.equal(p.host(), h);
    assert.match(h.getAttribute('style'), /display: block !important/);
    assert.equal(h.getAttribute('hidden'), null);
  });
});

describe('recorder: secret values never leave the page', () => {
  const SECRET = 'S3cret-value-123';
  const cases = {
    'password box': { type: 'password' },
    'autocomplete current-password': { autocomplete: 'section-a current-password' },
    'autocomplete new-password': { autocomplete: 'new-password' },
    'autocomplete cc-number': { autocomplete: 'cc-number' },
    'autocomplete cc-exp': { autocomplete: 'billing cc-exp' },
    'autocomplete one-time-code': { autocomplete: 'one-time-code' },
    'name cardNumber': { name: 'cardNumber' },
    'name user[passwd]': { name: 'user[passwd]' },
    'name otp': { name: 'otp' },
    'label SSN': { 'aria-label': 'SSN' },
    'placeholder CVC': { placeholder: 'CVC' },
    'name apiKey': { name: 'apiKey' },
    'account number': { name: 'account_number' },
    'PIN': { name: 'user-pin' },
    'one box per digit': { maxlength: '1' },
  };
  for (const [name, attrs] of Object.entries(cases)) {
    it(name, async () => {
      const f = el('input', { 'data-testid': 'f', ...attrs });
      const p = await boot([f]);
      p.typeIn(f, SECRET);
      assert.deepEqual(p.steps(), [{ type: 'fill', selector: '[data-testid="f"]' }]);
      assert.ok(!JSON.stringify(p.sent).includes(SECRET));
    });
  }
  it('a <label> naming the field counts', async () => {
    const f = el('input', { id: 'x' }); f.labels = [el('label', {}, [], 'Security answer')];
    const p = await boot([f]);
    p.typeIn(f, SECRET);
    assert.equal('value' in p.steps()[0], false);
  });
  it('a password box switched to plain text ("show password") stays secret', async () => {
    const f = el('input', { id: 'x', type: 'password' });
    const p = await boot([f]);
    p.fire('focusin', f); f.attrs.type = 'text';
    p.key(f); f.value = SECRET; p.fire('input', f); p.fire('change', f);
    assert.equal('value' in p.steps()[0], false);
  });
  it('a card number typed into an unmarked field is left out', async () => {
    const f = el('input', { id: 'x' });
    const p = await boot([f]);
    p.typeIn(f, '4242 4242 4242 4242');
    assert.deepEqual(p.steps(), [{ type: 'fill', selector: '#x' }]);
  });
  it('a key of a number pad is one general step', async () => {
    const b = el('button', { id: 'k7' }, [], '7');
    const p = await boot([el('div', { class: 'pin-pad' }, [b])]);
    p.fire('click', b);
    assert.deepEqual(p.steps(), [{ type: 'keys' }]);
  });
  it('the text still being typed when the recording is stopped follows the same rule', async () => {
    const f = el('input', { id: 'x', type: 'password' });
    const p = await boot([f]);
    p.key(f); f.value = SECRET; p.fire('input', f);
    assert.deepEqual(plain(p.message({ type: '__clawser_ext_rec__', action: 'teardown' })), { step: { type: 'fill', selector: '#x' } });
    assert.equal(p.host(), undefined);
  });
  it('a text box put in the place of a password box is treated like it', async () => {
    for (const attrs of [{ name: 'login' }, { id: 'login' }, {}]) {
      const old = el('input', { type: 'password', ...attrs }); const box = el('div', { id: 'box' }, [old]); const eye = el('button', { id: 'eye' });
      const p = await boot([box, eye]);
      p.fire('click', eye);
      old.remove(); const now = el('input', { type: 'text', ...attrs }); box.appendChild(now);
      p.typeIn(now, SECRET);
      assert.equal('value' in p.steps().at(-1), false, JSON.stringify(attrs));
      assert.ok(!JSON.stringify(p.sent).includes(SECRET));
    }
  });
  it('codes and card data, by the words around the field and in several languages', async () => {
    const fields = [
      [{ name: 'code' }], [{ id: 'x' }, 'Enter the 6-digit code'], [{ id: 'x' }, 'Enter the 6-digit code we sent to your phone'], [{ name: 'code' }, 'Enter the 6-digit code'],
      [{ name: 'exp-month' }], [{ name: 'exp-year' }], [{ name: 'expYear' }], [{ placeholder: 'MM/YY' }], [{ placeholder: 'MM / YYYY' }], [{ placeholder: 'MM.JJ' }], [{ placeholder: 'MM/AA' }],
      [{ id: 'x' }, 'Bestätigungscode'], [{ id: 'x' }, '6-stelliger Code'], [{ id: 'x' }, 'Kennwort'], [{ id: 'x' }, 'Mot de passe'], [{ id: 'x' }, 'Contraseña'], [{ id: 'x' }, 'Código de verificación'],
      [{ id: 'x' }, 'Code à 6 chiffres'], [{ id: 'x' }, 'Numéro de carte'], [{ id: 'x' }, 'Número de tarjeta'], [{ id: 'x' }, 'Kartennummer'], [{ id: 'x' }, 'Пароль'], [{ id: 'x' }, 'Код подтверждения'], [{ id: 'x' }, 'Срок действия'],
      [{ id: 'x' }, 'パスワード'], [{ id: 'x' }, '認証コード'], [{ id: 'x' }, '验证码'], [{ id: 'x' }, '비밀번호'], [{ id: 'x' }, 'Senha'],
    ];
    for (const [attrs, label] of fields) {
      const f = el('input', attrs); if (label) f.labels = [el('label', {}, [], label)];
      const p = await boot([f]);
      p.typeIn(f, '123456');
      assert.equal('value' in p.steps()[0], false, JSON.stringify([attrs, label]));
    }
  });
  it('the text before a field without a label counts when it asks for a code', async () => {
    const f = el('input', { id: 'x' });
    const p = await boot([el('div', {}, [el('p', {}, [], 'Enter the 6-digit code we sent you'), el('div', {}, [f])])]);
    p.typeIn(f, '123456');
    assert.equal('value' in p.steps()[0], false);
  });
  it('more ordinary codes and dates are recorded', async () => {
    for (const attrs of [{ name: 'zip_code' }, { name: 'countryCode' }, { placeholder: 'Promo code' }, { placeholder: 'Code postal' }, { placeholder: 'MM/DD/YYYY' }, { placeholder: 'DD.MM.YYYY' }, { name: 'productCode' }, { placeholder: '5-digit ZIP code' }, { name: 'encoder' }]) {
      const f = el('input', { id: 'x', ...attrs });
      const p = await boot([f]);
      p.typeIn(f, '12345');
      assert.equal(p.steps()[0].value, '12345', JSON.stringify(attrs));
    }
  });
  it('a card number is left out with any separators and inside other text; other long numbers are not', async () => {
    for (const [v, kept] of [['4242.4242.4242.4242', false], ['4242-4242-4242-4242', false], ['card 4242 4242 4242 4242 exp 12/30', false], ['tel 5551234 card:4242424242424242.', false], ['order 1234567890123', true], ['+49 170 1234567', true]]) {
      const f = el('textarea', { id: 'x' });
      const p = await boot([f]);
      p.typeIn(f, v);
      assert.equal('value' in p.steps()[0], kept, v);
    }
  });
  it('no kind of number pad or keyboard key is told apart, by a label or a selector', async () => {
    const pad = (n) => el('div', { id: 'pad' }, Array.from({ length: n }, () => el('button', {}, [el('img')])));
    const named = (k) => el('div', { class: 'keypad' }, [k]).children[0];
    const keys = [
      named(el('input', { type: 'button', id: 'k7', value: '7' })), el('button', { id: 'k2' }, [], '2 ABC'), el('button', { id: 'a' }, [el('span', {}, [], '9'), el('span', {}, [], 'wxyz')]),
      el('button', { id: 'b' }, [el('img', { src: '/img/key-5.png' })]), named(el('button', { id: 'c' }, [el('img', { alt: '5' })])), el('input', { type: 'image', id: 'd', src: '5.svg' }), el('button', { 'data-testid': 'digit-4' }),
      ...['Press 5', '5, JKL', 'Number 5 JKL', 'Taste 5', 'Appuyez sur 5', 'Key A', '数字5', 'five'].map((l) => el('button', { id: 'l', 'aria-label': l })),
      named(el('button', { id: 'q' }, [], 'q')), named(el('button', { id: 'r' }, [], 'Я')), el('button', { 'data-key': 'KeyA', name: 'key-a' }),
      el('button', { id: 'e', 'aria-label': 'Digit 3' }), el('div', { 'data-value': '8' }), pad(12).children[4],
    ];
    for (const k of keys) {
      const p = await boot([k.parentElement || k]);
      p.fire('click', k.children[1] || k);
      assert.deepEqual(p.steps(), [{ type: 'keys' }], JSON.stringify([k.attrs, k.textContent]));
      assert.equal(p.count('skipped'), 0);
    }
  });
  it('ordinary buttons with numbers in their names are recorded', async () => {
    for (const k of [el('button', { id: 'button2' }, [], 'Save'), el('button', { id: 'x' }, [], '2 items'), el('button', { id: 'x', 'aria-label': 'Menu' }, [el('img')]), el('button', { id: 'x', 'data-value': '3' }, [], 'Medium'), el('button', { id: 'x' }, [], '15'), el('button', { id: 'x' }, [], '5 €'), el('button', { id: 'x' }, [], 'OK')]) {
      const p = await boot([k]);
      p.fire('click', k);
      assert.equal(p.steps().length, 1, JSON.stringify([k.attrs, k.textContent]));
    }
  });
  it('ordinary words that only look similar are recorded', async () => {
    for (const name of ['shipping', 'opinion', 'city', 'keyword', 'discount']) {
      const f = el('input', { id: 'x', name });
      const p = await boot([f]);
      p.typeIn(f, 'v');
      assert.equal(p.steps()[0].value, 'v', name);
    }
  });
});

describe('recorder: what is typed is noted only with the switch on', () => {
  const say = (p, on) => plain(p.message({ type: '__clawser_ext_rec__', action: 'values', on }));
  it('without it, a step says which field and nothing else', async () => {
    const q = el('input', { id: 'q' }); const s = el('select', { id: 's' });
    const p = await boot([q, s], { values: false });
    p.typeIn(q, 'tea with milk'); s.value = 'Large'; p.fire('change', s);
    assert.deepEqual(p.steps(), [{ type: 'fill', selector: '#q' }, { type: 'select', selector: '#s' }]);
    assert.ok(!/milk|Large/.test(JSON.stringify(p.sent)));
  });
  it('turned on, only what is typed after that is noted, and the notice says so', async () => {
    const [q, r] = [el('input', { id: 'q' }), el('input', { id: 'r' })];
    const p = await boot([q, r], { values: false });
    const text = () => p.host().shadow.children[0].children[0].textContent;
    p.key(q); q.value = 'before'; p.fire('input', q);
    assert.doesNotMatch(text(), /type/);
    assert.deepEqual(say(p, true), { recording: true });
    assert.match(text(), /do and type/);
    assert.deepEqual(p.steps(), [{ type: 'fill', selector: '#q' }], 'reported at once, without its text');
    p.typeIn(q, 'before and after');
    assert.equal('value' in p.steps().at(-1), false);
    p.typeIn(r, 'after'); assert.equal(p.steps().at(-1).value, 'after');
    q.value = ''; p.fire('input', q); p.typeIn(q, 'new'); assert.equal(p.steps().at(-1).value, 'new');
    say(p, false); p.typeIn(r, 'later'); assert.equal('value' in p.steps().at(-1), false);
  });
});

describe('recorder: password boxes', () => {
  const field = (attrs) => el('input', { id: 'x', ...attrs });
  it('what was typed in one is left out of every later value, selector and label', async () => {
    const pw = field({ id: 'pw', type: 'password' }); const note = field({ id: 'note' });
    const chip = el('button', { 'aria-label': 'Remove Hunter22' }, [], 'x y');
    const p = await boot([pw, note, chip]);
    p.typeIn(pw, 'hunter22'); assert.equal(p.count('typed'), 1); p.typeIn(note, 'my HUNTER22!'); p.fire('click', chip);
    assert.deepEqual(p.steps(), [{ type: 'fill', selector: '#pw' }, { type: 'fill', selector: '#note' }, { type: 'click', selector: 'body > button:nth-of-type(1)' }]);
    p.typeIn(note, 'something else'); assert.equal(p.steps().at(-1).value, 'something else');
  });
  it('the background gets a salted hash of it, never the text', async () => {
    const pw = field({ id: 'pw', type: 'password' });
    const p = await boot([pw], { salt: 'salt' });
    p.typeIn(pw, 'hunter22');
    const hash = (v) => createHash('sha256').update('salt:' + v).digest('hex');
    assert.deepEqual(plain(p.sent.filter((x) => x.action === 'secret')), [{ type: '__clawser_ext_rec__', action: 'secret', length: 8, hash: hash('hunter22') }]);
    assert.ok(!JSON.stringify(p.sent).includes('hunter22'));
    for (const v of ['a', 'päss wörd', '密码'.repeat(20), ...[49, 50, 51, 58, 59, 60, 122, 123, 199].map((n) => 'q'.repeat(n))]) {
      p.typeIn(pw, v); assert.equal(p.sent.filter((x) => x.action === 'secret').at(-1).hash, hash(v), String(v.length));
    }
  });
  it('a text box that is new after the box went away is taken for it, wherever it is; one that was there before is not', async () => {
    const pw = field({ id: 'pw', type: 'password' }); const user = field({ id: 'user' }); const far = el('div', { id: 'far' });
    const p = await boot([el('div', { id: 'a' }, [user, pw]), far]);
    p.fire('focusin', pw); pw.remove();
    const now = field({ id: 'other', name: 'field7' }); far.appendChild(now);
    p.typeIn(now, 'plainly'); p.typeIn(user, 'ann');
    assert.deepEqual(p.steps(), [{ type: 'fill', selector: '#other' }, { type: 'fill', selector: '#user', value: 'ann' }]);
  });
  it('a text box beside a box that the page hid is taken for it', async () => {
    const pw = field({ id: 'a1', type: 'password' }); const twin = field({ id: 'b1' });
    const p = await boot([el('div', {}, [el('div', {}, [pw, twin])])]);
    for (const hide of ['notRendered', 'transparent']) {
      pw.notRendered = pw.transparent = false; pw[hide] = true;
      p.typeIn(twin, 'plainly');
      assert.equal('value' in p.steps().at(-1), false, hide);
    }
  });
  it('a text box that shows dots is one', async () => {
    for (const css of [{ webkitTextSecurity: 'disc' }, { fontFamily: '"text-security-disc"' }]) {
      const f = field(); f.css = css; const note = field({ id: 'note' });
      const p = await boot([f, note], { salt: 's' });
      p.typeIn(f, 'plainly'); p.typeIn(note, 'so plainly');
      assert.deepEqual(p.steps(), [{ type: 'fill', selector: '#x' }, { type: 'fill', selector: '#note' }]);
      assert.equal(p.count('secret'), 1);
    }
  });
  it('is known to the background also when the page leaves while it is typed', async () => {
    const pw = field({ type: 'password' }); const p = await boot([pw], { salt: 's' });
    p.key(pw); pw.value = 'hunter22'; p.fire('input', pw);
    assert.equal(p.count('secret'), 0);
    p.win.pagehide({ isTrusted: true });
    assert.equal(p.count('secret'), 1); assert.deepEqual(p.steps(), [{ type: 'fill', selector: '#x' }]);
  });
  it('an earlier one is not forgotten for a later one', async () => {
    const pw = field({ id: 'pw', type: 'password' }); const note = field({ id: 'note' }); const p = await boot([pw, note]);
    for (const v of ['hunter2', 'hunter2b', ...Array.from({ length: 60 }, (_, i) => `other${i}x`)]) p.typeIn(pw, v);
    p.typeIn(note, 'hunter2'); assert.equal('value' in p.steps().at(-1), false);
  });
});

describe('recorder: more fields that are left out with the switch on', () => {
  it('names such as otpcode, pin1, pass and pw, and labels in more languages', async () => {
    const all = [...['otpcode', 'smsotp', 'pin1', 'pin_2', 'userpin', 'pass', 'pass2', 'userpass', 'pw', 'newPw', 'pw1', 'psw'].map((name) => ({ name })),
      ...['Hasło', 'Lozinka', 'Adgangskode', 'Kodeord', 'Парола', 'รหัสผ่าน', 'رمز عبور', 'Συνθηματικό', 'Geheimzahl', 'Code secret', '动态码'].map((l) => ({ 'aria-label': l }))];
    for (const attrs of all) {
      const f = el('input', { id: 'x', ...attrs });
      const p = await boot([f]);
      p.typeIn(f, 'abc');
      assert.equal('value' in p.steps()[0], false, JSON.stringify(attrs));
    }
  });
  it('text beside a field that has no label: before or after it, bare text too, but not text that belongs to another field', async () => {
    const text = (t) => el('#text', {}, [], t);
    const f = () => el('input', { id: 'x' });
    for (const [make, kept] of [
      [(x) => el('form', {}, [text('PIN: '), x]), false], [(x) => el('div', {}, [x, el('span', {}, [], 'Password')]), false],
      [(x) => el('div', {}, [el('div', {}, [text('Your code')]), el('div', {}, [x])]), false],
      [(x) => el('div', {}, [text('Password'), el('input', { id: 'other' }), text('City'), x]), true],
    ]) {
      const x = f(); const p = await boot([make(x)]);
      p.typeIn(x, 'abc');
      assert.equal('value' in p.steps()[0], kept, make(f()).textContent);
    }
    const x = el('input', { id: 'x', placeholder: 'City' }); const p = await boot([el('div', {}, [text('Forgot your password?'), x])]);
    p.typeIn(x, 'Paris'); assert.equal(p.steps()[0].value, 'Paris', 'its own label counts');
  });
  it('a pad whose keys are named in a language the extension does not know; a calendar is no pad', async () => {
    const set = (n, say) => el('div', { id: 'pad' }, Array.from({ length: n }, (_, i) => el('button', { 'aria-label': say(i) })));
    const p = await boot([set(10, (i) => `Pindutin ang ${i}`)]);
    p.fire('click', p.body.children[0].children[4]);
    assert.deepEqual(p.steps(), [{ type: 'keys' }]);
    const c = await boot([set(31, (i) => `${i + 1} January`)]);
    c.fire('click', c.body.children[0].children[4]);
    assert.equal(c.steps()[0].type, 'click');
  });
});

describe('recorder: selectors and labels show no numbers, codes or typed text', () => {
  it('such a name is passed over for the next one', async () => {
    for (const name of ['Card 4242 4242', 'Order 20481234', 'Code AB12CD', 'ann@example.org', 'Call 555-0199', 'Delete milk']) {
      const f = el('input', { id: 'q' }); const b = el('button', { 'aria-label': name }, [], 'Go');
      const p = await boot([f, b], { values: false });
      p.typeIn(f, 'milk'); p.fire('click', b);
      assert.deepEqual(p.steps().at(-1), { type: 'click', selector: 'body > button:nth-of-type(1)' }, name);
    }
    const b = el('button', { 'aria-label': 'Open menu 2' }); const p = await boot([b]);
    p.fire('click', b); assert.equal(p.steps()[0].selector, 'button[aria-label="Open menu 2"]');
  });
  it('a click that could only be told by such a label is counted', async () => {
    const links = [1, 2].map(() => el('a', { href: '#' }, [], 'Ticket 48213377'));
    let deep = el('div', {}, links); for (let i = 0; i < 14; i++) deep = el('div', {}, [deep]);
    const p = await boot([deep]);
    p.fire('click', links[0]);
    assert.deepEqual(p.steps(), []); assert.equal(p.count('skipped'), 1);
  });
});

describe('recorder: names in the page that hide built-in properties', () => {
  /** A form whose fields are called like DOM properties. */
  const oddForm = (kids) => {
    const field = el('input', { type: 'hidden', name: 'id' });
    const form = el('form', {}, [field, ...kids]);
    for (const n of ['id', 'tagName', 'children', 'parentElement', 'nodeType', 'getAttribute', 'closest', 'querySelectorAll', 'textContent', 'isContentEditable']) Object.defineProperty(form, n, { value: field });
    return form;
  };
  it('steps in such a form are recorded', async () => {
    const q = el('input', { name: 'q' }); const b = el('button', { type: 'button' }, [], 'Go');
    const p = await boot([el('div', { id: 'box' }, [oddForm([q, b])])]);
    p.typeIn(q, 'tea'); p.fire('click', b);
    assert.deepEqual(p.steps(), [
      { type: 'fill', selector: '#box > form:nth-of-type(1) > input:nth-of-type(2)', value: 'tea' },
      { type: 'click', selector: '#box > form:nth-of-type(1) > button:nth-of-type(1)' },
    ]);
  });
  it('typed text that is no step any more is counted when the recording stops, and the notice goes away', async () => {
    const f = el('input', { id: 'x' });
    const p = await boot([f]);
    p.key(f); f.value = 'a'; p.fire('input', f);
    Object.defineProperty(f, 'value', { get() { throw new Error('odd'); } });
    assert.deepEqual(plain(p.message({ type: '__clawser_ext_rec__', action: 'teardown' })), { skipped: true });
    assert.equal(p.host(), undefined);
    assert.deepEqual(Object.keys(p.win), []);
  });
  it('an action that fails to become a step is counted', async () => {
    const f = el('select', { id: 'x' });
    const p = await boot([f]);
    Object.defineProperty(f, 'value', { get() { throw new Error('odd'); } });
    p.fire('change', f);
    assert.deepEqual(p.steps(), []);
    assert.equal(p.count('skipped'), 1);
  });
  it('named elements of the document do not get in the way, and one called like the flag does not stop the recorder', async () => {
    const other = el('img'); const b = el('button', { id: 'b' });
    const p = await boot([b], { globals: { __clawserRecorder: other }, documentProps: { querySelectorAll: other, getElementById: other, createElement: other } });
    assert.equal(await p.started, true);
    p.fire('click', b);
    assert.deepEqual(p.steps(), [{ type: 'click', selector: '#b' }]);
  });
  it('says whether it started', async () => {
    assert.equal(await (await boot([])).started, true);
    assert.equal(await (await boot([], { recording: false })).started, false);
    assert.equal(await (await boot([], { globals: { __clawserRecorder: true } })).started, true, 'already here');
  });
});

describe('recorder: text that the person did not write', () => {
  const filledIn = (p, f, v, extra = { inputType: 'insertText' }) => { f.value = v; p.fire('input', f, extra); p.fire('change', f); };
  it('is no step, and is counted once', async () => {
    const f = el('input', { id: 'x' });
    const p = await boot([f]);
    filledIn(p, f, 'a'); filledIn(p, f, 'ab', {});
    assert.deepEqual(p.steps(), []);
    assert.equal(p.count('skipped'), 1);
  });
  it('keys that write nothing, and keys in another field, do not count', async () => {
    const f = el('input', { id: 'x' }); const g = el('input', { id: 'y' });
    const p = await boot([f, g]);
    p.key(g);
    for (const x of [{ key: 'Tab' }, { key: 'Shift' }, { key: 'c', ctrlKey: true }, { key: 'c', metaKey: true }, { key: 'a', isTrusted: false }]) p.fire('keydown', f, x);
    filledIn(p, f, 'a');
    assert.deepEqual(p.steps(), []);
  });
  it('a key, paste, drop or composition in the field does', async () => {
    for (const type of ['keydown', 'paste', 'drop', 'compositionstart']) {
      const f = el('input', { id: 'x' });
      const p = await boot([f]);
      p.fire(type, f, { key: 'a' }); filledIn(p, f, 'v');
      assert.equal(p.steps()[0]?.value, 'v', type);
    }
  });
  it('a date picked with the mouse is recorded', async () => {
    const f = el('input', { id: 'x', type: 'date' });
    const p = await boot([f]);
    filledIn(p, f, '2027-01-02', {});
    assert.equal(p.steps()[0].value, '2027-01-02');
  });
});

describe('recorder: the notice stays on top', () => {
  it('is raised again when something covers it, and goes into a modal dialog', async () => {
    const dialog = el('dialog', { open: '' });
    const p = await boot([dialog]);
    const box = p.host().shadow.children[0];
    assert.equal(box.popoverOpen, true);
    const before = box.shown;
    p.win.toggle({}); assert.equal(box.shown, before, 'left alone while it is visible');
    p.page.top = () => (p.host().parentElement === dialog ? p.host() : dialog); dialog.modal = true;
    p.win.toggle({});
    assert.ok(box.shown > before);
    assert.equal(p.host().parentElement, dialog);
    dialog.remove(); p.page.top = null;
    p.intervals[0]();
    assert.equal(p.html.children.some((c) => c.shadow), true, 'back on the page');
  });
});

describe('recorder: a notice that cannot be seen ends the recording', () => {
  it('after some seconds, not at once, and not in a background tab', async () => {
    const p = await boot([]);
    const stops = () => p.sent.filter((m) => m.action === 'stop');
    p.page.top = () => p.body;
    p.page.visibility = 'hidden'; for (let i = 0; i < 9; i++) p.intervals[0]();
    p.page.visibility = 'visible'; for (let i = 0; i < 4; i++) p.intervals[0]();
    assert.equal(stops().length, 0);
    p.intervals[0]();
    assert.equal(stops().length, 1); assert.equal(stops()[0].hidden, true);
    assert.deepEqual(Object.keys(p.win), []);
  });
});

describe('recorder: the notice in full screen', () => {
  it('goes into the full-screen element, but not into a video', async () => {
    for (const [tag, inside] of [['div', true], ['video', false]]) {
      const f = el(tag);
      const p = await boot([f]);
      p.page.full = f; p.page.top = () => (p.host().parentElement === f ? p.host() : f);
      p.win.fullscreenchange({});
      assert.equal(p.host().parentElement === f, inside, tag);
    }
  });
});

describe('recorder: other things that are counted or cleaned', () => {
  it('going into a frame is counted', async () => {
    const p = await boot([el('iframe')]);
    p.page.active = p.body.children[0];
    p.win.blur({ isTrusted: true, target: p.window });
    p.later();
    assert.equal(p.count('skipped'), 1);
    p.page.active = p.body;
    p.win.blur({ isTrusted: true, target: p.window });
    p.later();
    assert.equal(p.count('skipped'), 1);
  });
  it('invisible and direction characters are left out of labels', async () => {
    const links = [1, 2].map(() => el('a', { href: '#', 'aria-label': 'Pay\u202eon' }, [], '\u202eyaP\u200b'));
    let deep = el('div', {}, links); for (let i = 0; i < 14; i++) deep = el('div', {}, [deep]);
    const p = await boot([deep]);
    p.fire('click', links[0]);
    assert.deepEqual(p.steps(), [{ type: 'click', text: 'yaP' }]);
  });
});

describe('recorder: once something was typed that is not noted', () => {
  const page = () => { const q = el('input', { id: 'q' }); const b = el('button', { id: 'go', 'aria-label': 'Search' }); return { q, b, list: el('div', {}, [q, b]) }; };
  it('names that came after it are not used, names from before are', async () => {
    const { q, b, list } = page(); const p = await boot([list], { values: false });
    p.typeIn(q, 'divorce lawyer');
    for (const attrs of [{ 'aria-label': 'Remove divorce lawyer' }, { id: 'tag-divorce-lawyer' }, { 'aria-label': 'Delete Divorce lawy\u2026' }, { 'data-testid': 'del-Divorce%20lawyer' }, { 'aria-label': 'reywal ecrovid' }]) {
      const chip = el('button', attrs); list.appendChild(chip); p.fire('click', chip); chip.remove();
      assert.deepEqual(p.steps().at(-1), { type: 'click', selector: 'body > div:nth-of-type(1) > button:nth-of-type(2)' });
    }
    p.fire('click', b); assert.equal(p.steps().at(-1).selector, '#go');
    assert.ok(!/ivorce|ecrovid/.test(JSON.stringify(p.sent)));
    assert.equal(p.count('typed'), 1);
  });
  it('the background hears it with the first key, also when no field is known', async () => {
    const { q, list } = page(); const p = await boot([list], { values: false });
    p.fire('keydown', q, { key: 'Tab' }); p.fire('keydown', p.body, { key: ' ' }); assert.equal(p.count('typed'), 0);
    p.key(p.body); assert.equal(p.count('typed'), 1); assert.equal(p.steps().length, 0);
  });
  it('on a later page only tags, known types and roles, and positions are used, and no text', async () => {
    const own = el('my-divorce-list', {}, [el('a', { href: '#' }, [], 'left'), el('a', { href: '#' }, [], 'right')]);
    const other = el('button', { id: 'divorce', type: 'button', role: 'tab' }); const odd = el('i', { id: 'lawyer', role: 'lawyer' });
    const p = await boot([own, other, odd], { values: false, strict: true });
    for (const n of [other, odd, own.children[1]]) p.fire('click', n);
    assert.deepEqual(p.steps().map((s) => s.selector), ['body > button:nth-of-type(1)', 'body > i:nth-of-type(1)', 'body > :nth-child(1) > a:nth-of-type(2)']);
    let deep = el('div', {}, [el('a', { href: '#' }, [], 'divorce'), el('a', { href: '#' }, [], 'lawyer')]); for (let i = 0; i < 40; i++) deep = el('div', {}, [deep]);
    const d = await boot([deep], { values: false, strict: true }); d.fire('click', d.html.all().find((n) => n.tagName === 'A'));
    assert.ok(!/divorce|lawyer/.test(JSON.stringify(d.sent)));
  });
  it('names are not used when a field was filled in, or a frame had the focus, before or during the recording', async () => {
    const late = async (kids, setup, act = () => {}) => { const b = el('button', { id: 'blue' }); const p = await boot([b, ...kids], { values: true, before: setup }); act(p); p.fire('click', b); return [p.count('typed'), p.steps().at(-1).selector]; };
    const f = () => { const i = el('input', { id: 'x', value: 'a' }); i.value = 'blue'; return i; };
    assert.deepEqual(await late([f()]), [1, 'body > button:nth-of-type(1)']);
    assert.deepEqual(await late([el('div', { contenteditable: '' }, [], 'blue')]), [1, 'body > button:nth-of-type(1)']);
    assert.deepEqual(await late([el('input', { value: 'a' })]), [0, '#blue']);
    const frame = el('iframe'); assert.deepEqual(await late([frame], (page) => { page.active = frame; }), [1, 'body > button:nth-of-type(1)']);
    const b = el('button', { id: 'was' }); const g = el('iframe'); const p = await boot([b, g]);
    p.page.active = g; p.intervals[1](); p.page.active = p.body;
    const now = el('button', { id: 'tag-blue' }); p.body.appendChild(now); p.fire('click', now); p.fire('click', b);
    assert.deepEqual(p.steps().map((s) => s.selector), ['body > button:nth-of-type(2)', '#was']);
  });
  it('text still being typed is reported before the names on the page are read', async () => {
    const f = el('input', { id: 'x', name: 'otp' }); const p = await boot([f]);
    p.key(f); f.value = 'blue'; p.fire('input', f); const chip = el('button', { id: 'tag-blue-horse' }); p.body.appendChild(chip);
    p.fire('click', chip); assert.equal(p.steps().at(-1).selector, 'body > button:nth-of-type(1)');
  });
  it('a password counts too, also with the switch on', async () => {
    const pw = el('input', { id: 'pw', type: 'password' }); const p = await boot([pw]);
    p.typeIn(pw, 'Blue Horse'); const chip = el('button', { id: 'tag-blue-horse' }); p.body.appendChild(chip); p.fire('click', chip);
    assert.equal(p.steps().at(-1).selector, 'body > button:nth-of-type(1)');
  });
  it('a box to tick is no typing; an option, a file and a value left out with the switch on are', async () => {
    const run = async (n, values, act) => { const p = await boot([n], { values }); act(p, n); return p.count('typed'); };
    const pick = (p, n) => { p.fire('click', n); p.fire('input', n); p.fire('change', n); };
    assert.equal(await run(el('input', { type: 'checkbox' }), false, pick), 0);
    assert.equal(await run(el('input', { type: 'file' }), true, pick), 1);
    assert.equal(await run(el('select'), false, pick), 1);
    assert.equal(await run(el('input', { id: 'x' }), true, (p, n) => p.typeIn(n, 'tea')), 0);
    assert.equal(await run(el('input', { id: 'x', name: 'otp' }), true, (p, n) => p.typeIn(n, 'tea')), 1);
  });
});

describe('recorder: a page that works against the notice', () => {
  const stops = (p) => p.sent.filter((m) => m.action === 'stop' && m.hidden === true).length;
  it('the recording ends after it was taken away five times, however soon it is back', async () => {
    const p = await boot([]); const h = p.host();
    for (let i = 0; i < 4; i++) { h.remove(); p.page.moved(); assert.equal(h.parentElement, p.html); }
    assert.equal(stops(p), 0);
    p.body.appendChild(h); p.page.moved();
    assert.equal(stops(p), 1); assert.equal(p.host(), undefined);
  });
  it('and when the browser says that it is covered, or when it is made too small', async () => {
    const p = await boot([], { watch: true });
    p.page.sight(true); for (let i = 0; i < 20; i++) p.intervals[0]();
    assert.equal(stops(p), 0);
    p.page.sight(false); for (let i = 0; i < 5; i++) p.intervals[0]();
    assert.equal(stops(p), 1);
    const q = await boot([]); q.host().shadow.children[0].size = [6, 2]; for (let i = 0; i < 6; i++) q.intervals[0]();
    assert.equal(stops(q), 1);
  });
  it('one that is hidden most of the time adds up; one that is covered now and then does not', async () => {
    for (const [hidden, shown, ends] of [[2, 1, 1], [1, 9, 0]]) {
      const p = await boot([]);
      for (let i = 0; i < 12 && !stops(p); i++) { p.page.top = () => p.body; for (let k = 0; k < hidden; k++) p.intervals[0](); p.page.top = null; for (let k = 0; k < shown; k++) p.intervals[0](); }
      assert.equal(stops(p), ends);
    }
  });
  it('a browser that cannot tell is not taken as covered', async () => {
    const p = await boot([], { watch: true });
    p.page.sight(undefined); for (let i = 0; i < 20; i++) p.intervals[0]();
    assert.equal(stops(p), 0);
  });
});

describe('recorder: more names, and buttons that are no keys', () => {
  it('codes of cards and banks', async () => {
    for (const attrs of [...['cvn', 'mpin', 'smscode', 'authcode', 'verifycode'].map((name) => ({ name })), ...['Card verification value', 'Card security number', '3 digits on the back of your card'].map((l) => ({ 'aria-label': l }))]) {
      const f = el('input', { id: 'x', ...attrs }); const p = await boot([f]);
      p.typeIn(f, '123'); assert.equal('value' in p.steps()[0], false, JSON.stringify(attrs));
    }
  });
  it('a close button, a bold button, page numbers and days are clicks', async () => {
    const pages = el('nav', { class: 'pagination' }, Array.from({ length: 12 }, (_, i) => el('button', {}, [], String(i + 1))));
    const one = (t, attrs) => { const b = el('button', { id: 'b', ...attrs }, [], t); return [b, b]; };
    const days = el('div', {}, [0, 1, 2, 3, 4].map((w) => el('div', {}, Array.from({ length: w < 4 ? 7 : 3 }, (_, i) => el('button', {}, [], String(w * 7 + i + 1))))));
    const cart = el('button', { id: 'cart' }, [el('span', {}, [], 'Cart'), el('span', {}, [], '2')]);
    for (const [root, k] of [one('X'), one('B', { 'aria-label': 'Bold' }), [pages, pages.children[1]], [days, days.children[0].children[4]], [cart, cart.children[1]]]) {
      const p = await boot([root]); p.fire('click', k); assert.equal(p.steps()[0].type, 'click', k.textContent);
    }
  });
  const kinds = () => {
    const of = (tag, extra = []) => el('div', {}, [...[...'8315079246'].map((t) => el(tag, {}, [], t)), ...extra]);
    const say = (t) => el('p', {}, [], t);
    const radios = el('div', {}, [...'839416'].map((t) => { const i = el('input', { type: 'radio' }); const l = el('label', {}, [i], t); i.labels = [l]; return l; }));
    return [of('div'), of('span'), of('pin-key'), of('button', [say('Resend in 30 s')]), of('button', [say('Help 24/7')]), of('li'),
      el('div', {}, [...'839416'].map((t) => el('button', {}, [], t))), el('table', {}, ['123', '456', '789', '*0#'].map((r) => el('tr', {}, [...r].map((t) => el('td', {}, [], t))))).children[1],
      { children: radios.children.map((l) => l.children[0]), textContent: 'radio', root: radios }];
  };
  it('one key alone, and keys straight in <body>, whatever the button beside them', async () => {
    const all = [...'83150792'].map((t) => el('button', {}, [], t)); const p = await boot(all);
    p.fire('click', all[3]); assert.deepEqual(p.steps(), [{ type: 'keys' }]);
    const x = el('button', {}, [], 'X'); const q = await boot([...'qwertzuiop'].map((t) => el('span', {}, [], t)).concat(x));
    q.fire('click', x); assert.deepEqual(q.steps(), [{ type: 'keys' }]);
  });
  it('the digits of a pad without a name are keys, also when shuffled or two on a key', async () => {
    const pad = (labels) => el('div', {}, labels.map((t) => el('button', {}, [], t)));
    for (const x of [pad([...'8315079246']), pad(['1 or 7', '3 or 9', '0 or 4', '2 or 5', '6 or 8']), pad([...'123456789', '00', '0']), pad([...'qwertzuiopasdfghjkl']), ...kinds()]) {
      const p = await boot([x.root || x.parentElement || x]); p.fire('click', x.children[2]); assert.deepEqual(p.steps(), [{ type: 'keys' }], x.textContent);
    }
  });
  it('the text of a script is no label', async () => {
    const links = [1, 2].map(() => el('a', { href: '#' }, [el('script', {}, [], 'track("ann")'), el('span', {}, [], 'More')]));
    let deep = el('div', {}, links); for (let i = 0; i < 14; i++) deep = el('div', {}, [deep]);
    const p = await boot([deep]); p.fire('click', links[0]);
    assert.deepEqual(p.steps(), [{ type: 'click', text: 'More' }]);
  });
});
