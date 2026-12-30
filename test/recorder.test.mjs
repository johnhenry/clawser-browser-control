// Run with: node --test test/recorder.test.mjs
// recorder.js: only the person's own actions are recorded, and secret values never leave the page.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SRC = readFileSync(new URL('../recorder.js', import.meta.url), 'utf8');
const tick = () => new Promise((r) => setImmediate(r));
const plain = (v) => JSON.parse(JSON.stringify(v));

class El {
  constructor(tag, attrs = {}, kids = [], text = '') {
    this.nodeType = 1; this.tagName = tag.toUpperCase(); this.attrs = { ...attrs }; this.children = []; this._text = text;
    this.value = attrs.value ?? ''; this.labels = []; this.parentElement = null; this.isContentEditable = 'contenteditable' in attrs; this.listeners = {};
    for (const k of kids) this.appendChild(k);
  }
  get id() { return this.attrs.id || ''; }
  get type() { return this.tagName === 'INPUT' ? (this.attrs.type || 'text') : this.tagName === 'BUTTON' ? (this.attrs.type || 'submit') : undefined; }
  get parentNode() { return this.parentElement; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { this._text = v; }
  getAttribute(n) { return n in this.attrs ? String(this.attrs[n]) : null; }
  setAttribute(n, v) { this.attrs[n] = String(v); }
  removeAttribute(n) { delete this.attrs[n]; }
  appendChild(c) { c.parentElement = this; this.children.push(c); return c; }
  removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentElement = null; }
  addEventListener(t, fn) { this.listeners[t] = fn; }
  attachShadow() { this.shadow = new El('shadow'); return this.shadow; }
  closest() { for (let n = this; n; n = n.parentElement) if (['A', 'BUTTON', 'INPUT', 'LABEL', 'SUMMARY'].includes(n.tagName) || n.attrs.role) return n; return null; }
  querySelectorAll(sel) { const tags = sel.toUpperCase().split(', '); return this.all().filter((n) => tags.includes(n.tagName)); } // tag lists only
  all() { return this.children.flatMap((c) => [c, ...c.all()]); }
}
const el = (...a) => new El(...a);

async function boot(kids, { recording = true, reply = { recording: true } } = {}) {
  const body = el('body', {}, kids);
  const html = el('html', {}, [body]);
  const sent = []; const win = {}; let onMessage = null; const intervals = []; const timers = new Map();
  const match = (n, sel) => {
    let m;
    if ((m = /^#(.+)$/.exec(sel))) return n.id === m[1];
    if ((m = /^([a-z]*)\[([a-z-]+)="(.*)"\]$/.exec(sel))) return (!m[1] || n.tagName.toLowerCase() === m[1]) && n.getAttribute(m[2]) === m[3];
    if ((m = /^([a-z0-9]+):nth-of-type\((\d+)\)$/.exec(sel))) return n.tagName.toLowerCase() === m[1] && n.parentElement.children.filter((c) => c.tagName === n.tagName).indexOf(n) + 1 === Number(m[2]);
    return n.tagName.toLowerCase() === sel;
  };
  const query = (sel) => {
    const parts = sel.split(' > ');
    return html.all().filter((n) => { let x = n; for (let i = parts.length - 1; i >= 0; i--) { if (!x || !match(x, parts[i])) return false; x = x.parentElement; } return true; });
  };
  const window = { addEventListener: (t, fn) => { win[t] = fn; }, removeEventListener: (t) => { delete win[t]; } };
  vm.runInContext(SRC, vm.createContext({
    window, setInterval: (fn) => { intervals.push(fn); return 1; }, clearInterval() {}, setTimeout: (fn) => { timers.set(timers.size + 1, fn); return timers.size; }, clearTimeout: (id) => { timers.delete(id); },
    document: { documentElement: html, createElement: (t) => el(t), querySelectorAll: query, getElementById: (id) => html.all().find((n) => n.id === id) || null },
    chrome: { runtime: { id: 'ext', sendMessage: async (m) => { sent.push(m); return m.action === 'hello' && sent.length === 1 ? { recording } : reply; }, onMessage: { addListener: (fn) => { onMessage = fn; }, removeListener: () => { onMessage = null; } } } },
  }));
  await tick();
  const fire = (type, target, extra = {}) => win[type]?.({ isTrusted: true, target, composedPath: () => [target], ...extra });
  const typeIn = (node, value) => { fire('focusin', node); node.value = value; fire('input', node); fire('change', node); };
  const later = () => { for (const [id, fn] of [...timers]) { timers.delete(id); fn(); } };
  const count = (action) => sent.filter((m) => m.action === action).length;
  const steps = () => plain(sent.filter((m) => m.action === 'step').map((m) => m.step));
  const host = () => html.children.find((c) => c.shadow);
  return { html, body, sent, win, window, fire, typeIn, later, count, steps, host, intervals, message: (m, sender = { id: 'ext' }) => { let r; onMessage?.(m, sender, (x) => { r = x; }); return r; } };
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
    field.value = 'x'; p.fire('input', field);
    p.fire('click', btn);
    assert.deepEqual(p.steps().map((s) => s.type), ['fill', 'click']);
  });
  it('rich text is noted without its text', async () => {
    const ed = el('div', { id: 'ed', contenteditable: '' }, [], 'private note');
    const p = await boot([ed]);
    p.fire('input', ed); p.fire('focusout', ed);
    assert.deepEqual(p.steps(), [{ type: 'fill', selector: '#ed' }]);
  });
});

describe('recorder: the Enter key', () => {
  const enter = { key: 'Enter' };
  const setup = async (kids) => {
    const field = el('input', { id: 'q' }); const form = el('form', {}, [field, ...kids]); field.form = form;
    const p = await boot([form]);
    p.fire('focusin', field); field.value = 'tea'; p.fire('input', field);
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
    f.value = 'hunter22'; p.fire('input', f); p.fire('keydown', f, enter);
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
    p.html.removeChild(h); h.setAttribute('style', 'display:none'); h.setAttribute('hidden', '');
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
    f.value = SECRET; p.fire('input', f); p.fire('change', f);
    assert.equal('value' in p.steps()[0], false);
  });
  it('a card number typed into an unmarked field is left out', async () => {
    const f = el('input', { id: 'x' });
    const p = await boot([f]);
    p.typeIn(f, '4242 4242 4242 4242');
    assert.deepEqual(p.steps(), [{ type: 'fill', selector: '#x' }]);
  });
  it('buttons of a number pad are not recorded', async () => {
    const b = el('button', { id: 'k7' }, [], '7');
    const p = await boot([b]);
    p.fire('click', b);
    assert.deepEqual(p.steps(), []);
    assert.equal(p.sent.at(-1).action, 'skipped');
  });
  it('the text still being typed when the recording is stopped follows the same rule', async () => {
    const f = el('input', { id: 'x', type: 'password' });
    const p = await boot([f]);
    f.value = SECRET; p.fire('input', f);
    assert.deepEqual(plain(p.message({ type: '__clawser_ext_rec__', action: 'teardown' })), { step: { type: 'fill', selector: '#x' } });
    assert.equal(p.host(), undefined);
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
