// Run with: node --test test/background-workflow-routines.test.mjs
// Scheduled workflows (btask_workflow) can click and fill in forms: they get a long timeout (the person may be
// answering an approval), are refused on a locked page, and are never started twice for one due time.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadBackground } from './_load-background.mjs';

const KEY = 'background_routine_state';
const FAIL_KEY = 'background_routine_failures';
const ATTEMPTS_KEY = 'background_routine_attempts';
const LOG_KEY = 'background_execution_log';
const URL_WS = 'https://clawser.erisera.com/#workspace/ws1';
const PANEL = { id: 'ext-id', url: 'chrome-extension://ext-id/sidepanel.html' };
const MIN = 60000;
const HOUR = 60 * MIN;
const flush = async (n = 60) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

const base = (id, type, trigger, extra = {}) => ({ id, wsId: 'ws1', name: id, enabled: true, trigger, actionType: type, action: { type }, state: {}, meta: {}, ...extra });
const wfInterval = (extra = {}) => base('btask_w1', 'btask_workflow', { type: 'interval', intervalMs: HOUR }, { meta: { lastFired: 0 }, ...extra });
const wfCron = (extra = {}) => base('btask_w1', 'btask_workflow', { type: 'cron', cron: '* * * * *' }, extra);
const wfOnce = (extra = {}) => base('btask_w1', 'btask_workflow', { type: 'once', at: 1 }, extra);

/** `mode`: 'ok' | 'fail' | 'silent' (page never answers) | 'create' (tab cannot open) | 'unreachable'. `live`: the person's own tab 5 is open. */
function boot(routines, { mode = 'ok', live = false, ready = {}, idbStore } = {}) {
  let now = 0; let seq = 0; const timers = [];
  const vt = {
    set: (fn, ms = 0) => { const id = ++seq; timers.push({ id, at: now + ms, fn }); return id; },
    clear: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        await flush();
        timers.sort((a, b) => a.at - b.at || a.id - b.id);
        if (!timers.length || timers[0].at > target) break;
        const t = timers.shift(); now = t.at; t.fn();
      }
      now = target; await flush();
    },
  };
  const created = []; const removed = []; const executed = []; const stateAtSend = [];
  let b;
  b = loadBackground({
    tabs: {
      get: async (id) => { if (live && id === 5) return { id: 5, windowId: 1, url: URL_WS }; throw new Error('gone'); },
      query: async () => [],
      create: async (o) => {
        if (mode === 'create') throw new Error('cannot open');
        const tab = { id: 900 + created.length, url: o.url };
        created.push({ ...tab, active: o.active });
        vt.set(() => b.notify('workspace_ready', { wsId: 'ws1', ...ready }, { tab: { id: tab.id, url: o.url } }), 5);
        return tab;
      },
      sendMessage: async (tabId, msg) => {
        if (msg.action !== 'execute_routine') return { transportError: 'no_response' };
        if (mode === 'unreachable') throw new Error('no receiver');
        executed.push({ tabId, id: msg.routineId });
        stateAtSend.push(structuredClone(b.idbStore.get(KEY)[0]));
        if (mode === 'silent') return undefined;
        vt.set(() => b.notify('routine_executed', { routineId: msg.routineId, success: mode === 'ok', error: mode === 'ok' ? null : 'boom' }, { tab: { id: tabId } }), 5);
        return undefined;
      },
      remove: async (id) => { removed.push(id); },
    },
  }, {
    setTimeoutImpl: vt.set,
    storage: { workspaceRef: { wsId: 'ws1', url: URL_WS, lastSeen: 1 } },
    idbStore: idbStore ?? new Map([[KEY, routines]]),
  });
  b.sandbox.clearTimeout = vt.clear;
  b.sandbox.setInterval = (fn, ms) => setInterval(fn, ms).unref(); // a "killed" worker never clears its own
  if (live) b.notify('workspace_ready', { wsId: 'ws1' }, { tab: { id: 5, url: URL_WS } });
  const alarm = async (ms = 1000) => { const p = b.fireAlarm(); await vt.advance(ms); await p; };
  return { b, vt, created, removed, executed, stateAtSend, alarm };
}
const rt = (b) => b.idbStore.get(KEY)[0];

describe('workflow timeout', () => {
  it('the background tab stays open past a 5 minute approval, and the late success counts', async () => {
    const { b, vt, removed, executed } = boot([wfInterval()], { mode: 'silent' });
    const run = b.fireAlarm();
    await vt.advance(5 * MIN + 30000);
    assert.equal(executed.length, 1);
    assert.deepEqual(removed, [], 'closing it now would interrupt a step that was just approved');
    b.notify('routine_executed', { routineId: 'btask_w1', success: true, error: null }, { tab: { id: 900 } });
    await run;
    assert.equal(rt(b).state.lastResult, 'executed');
    assert.deepEqual(removed, [900]);
  });

  it('a page that never answers is given up on after 15 minutes, and its tab is closed', async () => {
    const { b, vt, removed } = boot([wfInterval()], { mode: 'silent' });
    const run = b.fireAlarm();
    await vt.advance(14 * MIN);
    assert.deepEqual(removed, []);
    await vt.advance(2 * MIN);
    await run;
    assert.deepEqual(removed, [900]);
    assert.match(rt(b).state.lastResult, /Timed out/);
  });

  it('watch checks due at the same time run before a workflow', async () => {
    const { executed, alarm } = boot([wfInterval(), base('btask_m1', 'btask_monitor', { type: 'cron', cron: '* * * * *' })]);
    await alarm();
    assert.deepEqual(executed.map((e) => e.id), ['btask_m1', 'btask_w1']);
  });
});

describe('a locked page never runs a workflow', () => {
  it('is refused even if the page claims it could, and the due time is used up', async () => {
    for (const capabilities of [['btask_monitor'], ['btask_monitor', 'btask_workflow']]) {
      const { b, executed, removed, alarm } = boot([wfInterval()], { ready: { locked: true, capabilities } });
      await alarm();
      assert.deepEqual(executed, []);
      assert.deepEqual(removed, [900]);
      assert.equal(rt(b).state.lastResult, 'not run: Clawser is locked');
      assert.ok(rt(b).meta.lastFired > 0);
    }
  });
});

describe('a workflow is never retried', () => {
  for (const mode of ['fail', 'silent', 'create', 'unreachable']) {
    for (const live of mode === 'create' ? [false] : [false, true]) {
      it(`${mode}${live ? ' (in the open tab)' : ''}: reported once, no retry set, not started by later alarms`, async () => {
        const { b, created, executed, alarm } = boot([wfInterval()], { mode, live });
        await alarm(16 * MIN);
        const sent = executed.length; const opened = created.length;
        const r = rt(b);
        assert.equal(r.state.retryAt, undefined);
        assert.equal(r.state.failures, undefined);
        assert.ok(r.meta.lastFired > 0, 'the interval counts from this attempt');
        assert.equal(b.idbStore.get(FAIL_KEY).length, 1);
        assert.equal(b.idbStore.get(LOG_KEY)[0].results[0].nextRetryAt, null);
        await alarm(); await alarm();
        assert.equal(executed.length, sent);
        assert.equal(created.length, opened);
        assert.equal(b.idbStore.get(FAIL_KEY).length, 1);
      });
    }
  }

  it('the next scheduled interval does start it', async () => {
    const { b, executed, alarm } = boot([wfInterval()], { mode: 'fail' });
    await alarm();
    const list = b.idbStore.get(KEY); list[0].meta.lastFired -= HOUR; b.idbStore.set(KEY, list);
    await alarm();
    assert.equal(executed.length, 2);
  });

  it('cron and one-time schedules are used up by a failed attempt', async () => {
    const c = boot([wfCron()], { mode: 'fail' });
    await c.alarm();
    assert.ok(rt(c.b).state.lastCronMinute > 0);
    const o = boot([wfOnce()], { mode: 'fail' });
    await o.alarm(); await o.alarm();
    assert.equal(rt(o.b).meta.fired, true);
    assert.equal(o.executed.length, 1);
  });

  it('a retry left behind by an earlier version is ignored', async () => {
    const { executed, alarm } = boot([wfInterval({ meta: { lastFired: Date.now() }, state: { failures: 2, retryAt: 1 } })]);
    await alarm();
    assert.equal(executed.length, 0);
  });

  it('the due time is used up before the page is asked to run it', async () => {
    const { stateAtSend, alarm } = boot([wfInterval()]);
    await alarm();
    assert.ok(stateAtSend[0].meta.lastFired > 0);
  });

  for (const live of [true, false]) {
    it(`a worker killed mid-run (${live ? 'open' : 'background'} tab) reports it and does not start it again`, async () => {
      const first = boot([wfInterval()], { mode: 'silent', live });
      first.b.fireAlarm();
      await first.vt.advance(MIN);
      assert.equal(first.executed.length, 1);
      assert.equal(first.b.idbStore.get(ATTEMPTS_KEY).length, 1);
      const second = boot(null, { mode: 'ok', live, idbStore: first.b.idbStore });
      await second.alarm();
      assert.equal(second.executed.length, 0);
      const fails = second.b.idbStore.get(FAIL_KEY);
      assert.equal(fails.length, 1);
      assert.match(fails[0].error, /not started again/);
      assert.equal(rt(second.b).state.retryAt, undefined);
      assert.deepEqual(second.b.idbStore.get(ATTEMPTS_KEY), []);
    });
  }

  it('if the attempt cannot be recorded, nothing is started', async () => {
    const { b, executed, created, alarm } = boot([wfInterval()]);
    b.sandbox.claimWorkflowRun = async () => { throw new Error('disk full'); };
    await alarm();
    assert.equal(executed.length, 0);
    assert.equal(created.length, 0);
    assert.match(b.idbStore.get(FAIL_KEY)[0].error, /could not record the attempt/);
  });

  it('other routines still retry', async () => {
    const { b, alarm } = boot([base('btask_m1', 'btask_monitor', { type: 'cron', cron: '* * * * *' })], { mode: 'fail' });
    await alarm();
    assert.ok(rt(b).state.retryAt > 0);
  });
});

describe('side panel: show the browser tasks page', () => {
  const load = (pong, tabs = [{ id: 7, url: 'https://clawser.erisera.com/?x=1#workspace/ws1/files', lastAccessed: 1 }]) => {
    const updates = []; const created = [];
    const b = loadBackground({
      tabs: {
        query: async () => tabs,
        update: async (id, o) => { updates.push({ id, ...o }); return { id, windowId: 1 }; },
        create: async (o) => { created.push(o.url); return { id: 8, url: o.url }; },
        sendMessage: async () => pong,
      },
    });
    return { b, updates, created };
  };

  it('moves the connected tab to its own workspace\'s Browser tasks page and brings it forward', async () => {
    const { b, updates } = load({ result: { pong: true, wsId: 'ws1' } });
    assert.deepEqual({ ...(await b.sendUi({ action: 'btask_show_tasks' }, PANEL)).result }, { ok: true, opened: false });
    assert.deepEqual(updates.map((u) => ({ ...u })), [{ id: 7, url: 'https://clawser.erisera.com/?x=1#workspace/ws1/btasks' }, { id: 7, active: true }]);
  });

  it('a locked tab, or one with an odd workspace id, is only brought forward', async () => {
    for (const result of [{ pong: true, wsId: 'ws1', locked: true }, { pong: true, wsId: '../evil' }, { pong: true }]) {
      const { b, updates } = load({ result });
      await b.sendUi({ action: 'btask_show_tasks' }, PANEL);
      assert.deepEqual(updates.map((u) => ({ ...u })), [{ id: 7, active: true }]);
    }
  });

  it('opens clawser when no tab is open; a web page cannot ask for it', async () => {
    const { b, created } = load(undefined, []);
    assert.equal((await b.sendUi({ action: 'btask_show_tasks' }, PANEL)).result.opened, true);
    assert.equal(created.length, 1);
    const r = await b.sendUi({ action: 'btask_show_tasks' }, { id: 'ext-id', tab: { id: 1 }, url: 'https://evil.example/' });
    assert.ok(!r || r.error);
    assert.equal(created.length, 1);
  });
});
