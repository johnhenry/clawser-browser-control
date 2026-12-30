// Run with: node --test test/background-recording.test.mjs
// Recording the person's page actions: who may start and report, what is kept, and what clawser is sent.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadBackground } from './_load-background.mjs';

const REC = '__clawser_ext_rec__';
const PANEL = { id: 'ext-id', url: 'chrome-extension://ext-id/sidepanel.html' };
const SHOP = 'https://shop.test/cart';
const plain = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };

function boot({ url = SHOP, classes = ['read', 'interact'], draftReply = { accepted: true }, storage, inject, starts = true, last, pending = null, restartOf } = {}) {
  const page = { alive: false }; // the recorder still sits in the page (nothing was loaded)
  const injected = []; const torn = []; const drafts = [];
  let current = { id: 3, windowId: 1, url, title: 'Cart' };
  const b = loadBackground({
    tabs: {
      get: async (id) => { if (id !== 3) throw new Error('gone'); return { ...current }; },
      query: async () => [{ id: 9, url: 'https://clawser.erisera.com/#workspace/ws1' }],
      sendMessage: async (tabId, m) => {
        if (m.type === REC && m.action === 'ping') { if (!page.alive) throw new Error('Could not establish connection'); return { recording: true }; }
        if (m.type === REC) { torn.push(tabId); return last ?? { step: pending }; }
        if (m.request.type === 'clawser.btask.ping') return { result: { pong: true, wsId: 'ws1' } };
        drafts.push(plain(m.request));
        return { result: draftReply };
      },
    },
    scripting: { executeScript: async (o) => { if (inject) throw new Error(inject); if (o.files?.[0] === 'recorder.js') injected.push(plain(o)); return [{ result: page.starts ?? starts }]; } },
  }, { sessionStore: restartOf?.b.sessionStore, badge: restartOf?.b.badge, storage: storage ?? { siteGrants: { 'https://shop.test': { grantedAt: 1, classes }, 'https://a.test': { grantedAt: 1, classes } } } });
  const ui = async (action, extra) => { const r = await b.sendUi({ action, ...extra }, PANEL); return plain(r.result ?? r); };
  const from = (action, extra = {}, sender = {}) => new Promise((res) => { b.hooks.listener({ type: REC, action, ...extra }, { id: 'ext-id', frameId: 0, tab: { id: 3, url: current.url }, url: current.url, ...sender }, (r) => res(plain(r))); });
  const go = async (to) => { current = { ...current, url: to }; b.tabUpdated(3, { status: 'complete' }, { ...current }); await settle(); };
  const rec = async () => (await ui('rec_status')).recording;
  const steps = async () => (await rec()).steps.map(({ id, ...s }) => s);
  return { b, page, ui, from, go, rec, steps, injected, torn, drafts };
}
const click = (selector) => ({ step: { type: 'click', selector } });
const fill = (selector, value) => ({ step: { type: 'fill', selector, value } });

describe('starting', () => {
  it('starts with an open step, puts the recorder in that tab only (top frame), and shows it on the toolbar', async () => {
    const t = boot();
    assert.deepEqual(await t.ui('rec_start', { tabId: 3 }), { ok: true });
    assert.deepEqual(t.injected, [{ target: { tabId: 3, frameIds: [0] }, files: ['recorder.js'] }]);
    assert.deepEqual(await t.steps(), [{ type: 'open', url: SHOP }]);
    assert.equal(t.b.badge.text, 'REC');
    assert.deepEqual(await t.from('hello'), { recording: true });
  });
  it('needs a granted site with "interact" tools, never records clawser or a browser page', async () => {
    for (const [o, re] of [[{ classes: ['read'] }, /interact/], [{ storage: { siteGrants: {} } }, /Grant https:\/\/shop\.test/], [{ url: 'https://clawser.erisera.com/' }, /Clawser itself/], [{ url: 'chrome://settings' }, /http/]]) {
      const t = boot(o);
      const r = await t.ui('rec_start', { tabId: 3 });
      assert.equal(r.ok, false); assert.match(r.error, re);
      assert.deepEqual(t.injected, []);
      assert.equal(await t.rec(), null);
    }
  });
  it('one recording at a time, and an unsent one is not overwritten', async () => {
    const t = boot();
    await t.ui('rec_start', { tabId: 3 });
    assert.match((await t.ui('rec_start', { tabId: 3 })).error, /already on/);
    await t.ui('rec_stop');
    assert.match((await t.ui('rec_start', { tabId: 3 })).error, /Send or discard/);
  });
  it('a page that cannot be injected leaves nothing behind', async () => {
    const t = boot({ inject: 'blocked' });
    assert.match((await t.ui('rec_start', { tabId: 3 })).error, /blocked/);
    assert.equal(await t.rec(), null);
    assert.equal(t.b.badge.text, '');
  });
  it('is on only when the recorder says so, on the first page and on the next one', async () => {
    const t = boot({ starts: false });
    assert.match((await t.ui('rec_start', { tabId: 3 })).error, /did not start/);
    assert.equal(await t.rec(), null);
    assert.equal(t.b.badge.text, '');
    const u = boot();
    await u.ui('rec_start', { tabId: 3 });
    await u.from('step', click('#next'));
    u.page.starts = false;
    await u.go('https://shop.test/pay');
    assert.equal((await u.rec()).state, 'stopped');
    assert.match((await u.rec()).reason, /could not start/);
    assert.equal(u.b.badge.text, '');
  });
  it('text that could not become a step when the recording stopped is counted', async () => {
    const t = boot({ last: { skipped: true } });
    await t.ui('rec_start', { tabId: 3 }); await t.ui('rec_stop');
    assert.equal((await t.rec()).skipped, 1);
    const u = boot();
    await u.ui('rec_start', { tabId: 3 }); await u.from('stop', { skipped: true });
    assert.equal((await u.rec()).skipped, 1);
  });
  it('a web page or content script cannot start, stop, read or send a recording', async () => {
    const t = boot();
    for (const action of ['rec_start', 'rec_status', 'rec_stop', 'rec_discard', 'rec_remove', 'rec_send']) {
      const r = await t.b.sendUi({ action, tabId: 3 }, { id: 'ext-id', tab: { id: 3 }, url: SHOP });
      assert.ok(r.error, action);
      assert.ok((await t.b.send(action, { tabId: 3 })).error, action);
    }
    assert.equal(await t.rec(), null);
  });
});

describe('reports from the page', () => {
  it('count only from the top frame of the recorded tab on a site that may be recorded', async () => {
    const t = boot();
    assert.deepEqual(await t.from('step', click('#a')), { recording: false });
    await t.ui('rec_start', { tabId: 3 });
    for (const s of [{ id: 'other-ext' }, { tab: { id: 4, url: SHOP } }, { frameId: 2 }, { tab: undefined }, { url: 'https://ungranted.example/' }]) {
      assert.deepEqual(await t.from('step', click('#a'), s), { recording: false }, JSON.stringify(s));
    }
    assert.equal((await t.steps()).length, 1);
  });
  it('are rebuilt field by field; unusable ones are counted, not kept', async () => {
    const t = boot();
    await t.ui('rec_start', { tabId: 3 });
    await t.from('step', { step: { type: 'click', selector: '#a', approved: true, sideEffect: false, value: 'x' } });
    for (const step of [{ type: 'evaluate', selector: '#a' }, { type: 'open', url: 'https://evil.example' }, { type: 'click' }, { type: 'click', selector: 'x'.repeat(301) }, { type: 'click', selector: '[aria-label="{{p}}"]' }, { type: 'click', text: 'Pay\u202eon' }, null]) await t.from('step', { step });
    await t.from('step', fill('#b', '{{param}}'));
    assert.deepEqual((await t.steps()).slice(1), [{ type: 'click', selector: '#a' }, { type: 'fill', selector: '#b' }]);
    assert.equal((await t.rec()).skipped, 7);
  });
  it('correcting a field keeps only its final value, also when that one is secret', async () => {
    const t = boot();
    await t.ui('rec_start', { tabId: 3 });
    await t.from('step', fill('#q', 'one')); await t.from('step', fill('#q', 'two'));
    assert.deepEqual((await t.steps()).at(-1), { type: 'fill', selector: '#q', value: 'two' });
    await t.from('step', { step: { type: 'fill', selector: '#q' } });
    assert.deepEqual((await t.steps()).slice(1), [{ type: 'fill', selector: '#q' }]);
  });
  it('two steps at once are both kept, and 100 steps end the recording', async () => {
    const t = boot();
    await t.ui('rec_start', { tabId: 3 });
    await Promise.all([t.from('step', click('#a')), t.from('step', click('#b'))]);
    assert.equal((await t.steps()).length, 3);
    for (let i = 0; i < 100; i++) await t.from('step', click(`#c${i}`));
    const r = await t.rec();
    assert.equal(r.steps.length, 100); assert.equal(r.state, 'stopped'); assert.match(r.reason, /100 steps/);
  });
});

describe('moving between pages', () => {
  it('a page that loads right after a click is recorded again, and the next step waits for its element', async () => {
    const t = boot();
    await t.ui('rec_start', { tabId: 3 });
    await t.from('step', click('#next'));
    await t.go('https://shop.test/pay');
    assert.equal(t.injected.length, 2);
    await t.from('step', click('#ok'));
    assert.deepEqual((await t.steps()).slice(1), [{ type: 'click', selector: '#next' }, { type: 'wait', selector: '#ok' }, { type: 'click', selector: '#ok' }]);
  });
  it('an address the person went to becomes an open step, without credentials or secret parameters', async () => {
    const t = boot();
    await t.ui('rec_start', { tabId: 3 });
    await t.from('step', click('#x'));
    t.b.sessionStore.btaskRecording.lastStepAt -= 60000;
    await t.go('https://a.test/r?keyword=tea&access_token=abc&code=42&reset_key=1&email=a@b.c&x=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.x#access_token=zzz');
    assert.deepEqual((await t.steps()).at(-1), { type: 'open', url: 'https://a.test/r?keyword=tea' });
  });
  it('going to a site that is not granted ends the recording and keeps the steps', async () => {
    const t = boot();
    await t.ui('rec_start', { tabId: 3 });
    await t.from('step', click('#login'));
    await t.go('https://ungranted.example/login?user=me');
    const r = await t.rec();
    assert.equal(r.state, 'stopped'); assert.equal(r.steps.length, 2); assert.equal(t.injected.length, 1);
    assert.ok(!JSON.stringify(r).includes('ungranted'));
    assert.equal(t.b.badge.text, '');
  });
  it('an address the page changes without loading is no step, however late', async () => {
    const t = boot();
    await t.ui('rec_start', { tabId: 3 });
    await t.from('step', click('#x'));
    t.b.sessionStore.btaskRecording.lastStepAt -= 60000;
    t.page.alive = true;
    await t.go('https://shop.test/cart?page=2');
    assert.equal(t.injected.length, 1);
    assert.deepEqual((await t.steps()).slice(1), [{ type: 'click', selector: '#x' }]);
  });
  it('right after a click such a change still makes the next step wait for its element', async () => {
    const t = boot();
    await t.ui('rec_start', { tabId: 3 });
    await t.from('step', click('#x'));
    t.page.alive = true;
    await t.go('https://shop.test/item');
    await t.from('step', click('#y'));
    assert.equal(t.injected.length, 1);
    assert.deepEqual((await t.steps()).slice(1), [{ type: 'click', selector: '#x' }, { type: 'wait', selector: '#y' }, { type: 'click', selector: '#y' }]);
  });
  it('a page that comes back from the Back button\'s cache is an open step once', async () => {
    const t = boot();
    await t.ui('rec_start', { tabId: 3 });
    await t.from('step', click('#x'));
    t.b.sessionStore.btaskRecording.lastStepAt -= 60000;
    t.page.alive = true;
    await t.go('https://shop.test/list');
    assert.deepEqual(await t.from('back'), { recording: true });
    assert.deepEqual((await t.steps()).slice(1), [{ type: 'click', selector: '#x' }, { type: 'open', url: 'https://shop.test/list' }]);
    await t.ui('rec_stop');
    assert.deepEqual(await t.from('back'), { recording: false });
  });
  it('a page that kept its recorder but may not be recorded any more ends the recording', async () => {
    const t = boot();
    await t.ui('rec_start', { tabId: 3 });
    t.page.alive = true;
    t.b.localStore.siteGrants = {};
    await t.go('https://shop.test/cart#2');
    assert.equal((await t.rec()).state, 'stopped');
  });
  it('other tabs are never touched', async () => {
    const t = boot();
    await t.ui('rec_start', { tabId: 3 });
    t.b.tabUpdated(4, { status: 'complete' }, { id: 4, url: 'https://a.test/' }); await settle();
    assert.equal(t.injected.length, 1);
  });
});

describe('ending', () => {
  it('stop takes the recorder out of the page and adds the text still being typed', async () => {
    const t = boot({ pending: { type: 'fill', selector: '#q', value: 'half' } });
    await t.ui('rec_start', { tabId: 3 });
    await t.ui('rec_stop');
    assert.deepEqual(t.torn, [3]);
    assert.deepEqual((await t.steps()).at(-1), { type: 'fill', selector: '#q', value: 'half' });
    assert.deepEqual(await t.from('step', click('#late')), { recording: false });
    assert.equal(t.b.badge.text, '');
    assert.deepEqual(t.drafts, [], 'nothing is sent by stopping');
  });
  it('the Stop button on the page works too', async () => {
    const t = boot();
    await t.ui('rec_start', { tabId: 3 });
    assert.deepEqual(await t.from('stop'), { recording: false });
    assert.equal((await t.rec()).state, 'stopped');
  });
  it('a forgotten recording ends after 30 minutes', async () => {
    const t = boot();
    await t.ui('rec_start', { tabId: 3 });
    t.b.sessionStore.btaskRecording.startedAt -= 31 * 60000;
    await t.b.fireAlarm();
    assert.match((await t.rec()).reason, /30 minutes/);
  });
  it('discard forgets everything, and nothing is written to disk', async () => {
    const t = boot();
    await t.ui('rec_start', { tabId: 3 });
    await t.from('step', fill('#q', 'typed-words'));
    await t.ui('rec_discard');
    assert.equal(await t.rec(), null);
    assert.equal(t.b.sessionStore.btaskRecording, undefined);
    assert.ok(!JSON.stringify(t.b.localStore).includes('typed-words'));
  });
});

describe('the toolbar badge', () => {
  it('goes away when the recording ends after the service worker was restarted', async () => {
    const t = boot();
    await t.ui('rec_start', { tabId: 3 });
    const again = boot({ restartOf: t });
    assert.equal(again.b.badge.text, 'REC');
    await again.ui('rec_stop');
    assert.equal(again.b.badge.text, '');
    assert.equal(again.b.badge.title, 'Clawser browser tasks');
  });
  it('stays while recording when a notice comes or goes, also after a restart, and shows the notice afterwards', async () => {
    const t = boot();
    await t.ui('rec_start', { tabId: 3 });
    const again = boot({ restartOf: t });
    await again.b.sandbox.clearNotice();
    assert.equal(again.b.badge.text, 'REC');
    await again.b.sandbox.setNotice({ kind: 'undelivered', message: 'Not delivered' });
    assert.equal(again.b.badge.text, 'REC');
    await again.ui('rec_stop');
    assert.deepEqual(plain(again.b.badge), { text: '!', title: 'Not delivered' });
  });
});

describe('handing over', () => {
  const recorded = async (o) => {
    const t = boot(o);
    await t.ui('rec_start', { tabId: 3 });
    await t.from('step', fill('#q', 'tea')); await t.from('step', click('#go'));
    return t;
  };
  it('refuses while recording; sends the reviewed steps as a workflow draft; forgets them once clawser took them', async () => {
    const t = await recorded({ draftReply: { accepted: true, steps: 2 } });
    assert.match((await t.ui('rec_send')).error, /Stop the recording/);
    await t.ui('rec_stop');
    const [, first] = (await t.rec()).steps;
    await t.ui('rec_remove', { stepId: first.id });
    assert.deepEqual(await t.ui('rec_send'), { ok: true, opened: false, stepsTaken: 2, stepsSent: 2 });
    const [d] = t.drafts;
    assert.equal(d.type, 'clawser.btask.draft'); assert.equal(d.kind, 'workflow'); assert.equal(d.origin, 'sidepanel');
    assert.equal(d.sources[0].url, SHOP);
    assert.deepEqual(d.steps, [{ type: 'open', url: SHOP }, { type: 'click', selector: '#go' }]);
    assert.equal(await t.rec(), null);
  });
  it('a clawser that took only some of them: they are all kept', async () => {
    const t = await recorded({ draftReply: { accepted: true, steps: 2 } });
    await t.ui('rec_stop');
    const r = await t.ui('rec_send');
    assert.equal(r.stepsTaken, 2); assert.equal(r.stepsSent, 3);
    assert.equal((await t.rec()).steps.length, 3);
  });
  it('a clawser that does not know recorded steps: they are kept, and the reply says none were taken', async () => {
    const t = await recorded();
    await t.ui('rec_stop');
    assert.equal((await t.ui('rec_send')).stepsTaken, 0);
    assert.equal((await t.rec()).steps.length, 3);
  });
});
