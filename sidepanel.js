// sidepanel.js — the Clawser browser-tasks side panel.
//
// This page never runs a task. It (a) shows what Clawser reports about the
// user's tasks and inbox, fetched through the background worker from a
// connected Clawser tab, and (b) hands a draft to Clawser, which shows it for
// confirmation. When no Clawser tab is connected it says so; it never shows
// invented data. All dynamic text is set with textContent (no HTML parsing).
(() => {
  const UI = '__clawser_ext_ui__';
  const REFRESH_MS = 15000;
  const $ = (id) => document.getElementById(id);

  const PICKERS = {
    compare: {
      title: 'Compare tabs',
      legend: 'Open tabs (choose two or more)',
      hint: 'Choose the tabs to compare. Clawser will show a draft with these sources before anything is read.',
      min: 2,
      multiple: true,
    },
    watch: {
      title: 'Watch page',
      legend: 'Open tabs (choose one)',
      hint: 'Choose the tab to watch. In clawser you pick the section, the condition and how often to check, and see the starting text before anything is saved.',
      min: 1,
      multiple: false,
    },
    extract: {
      title: 'Extract data',
      legend: 'Open tabs (choose one)',
      hint: 'Choose the tab that holds the table or list. Clawser will let you pick the exact section and fields.',
      min: 1,
      multiple: false,
    },
    workflow: {
      title: 'Create workflow',
      legend: 'Open tabs (choose one)',
      hint: 'Choose the page the workflow starts on. Clawser opens the workflow editor with that page as the first step. You add the other steps and review them there before anything is saved or run.',
      min: 1,
      multiple: false,
    },
    record: {
      title: 'Record workflow',
      legend: 'Open tabs (choose one)',
      hint: 'While recording is on, your clicks and the fields you fill in, in this one tab, are noted as steps, and the page shows that it is on. What you type is not noted, unless you turn that on after the start. Buttons are noted by their place in the page; names are used only on the first page, and only names from before you typed. New parts of addresses are replaced by REPLACE-ME once you typed or went to another page. That is because a page can repeat your text there. Nothing leaves the extension until you check the steps here and send them to clawser.',
      min: 1,
      multiple: false,
      submit: 'Start recording',
    },
  };

  const RETURN_FOCUS = { record: 'btn-record', compare: 'btn-compare', extract: 'btn-extract', watch: 'btn-watch', workflow: 'btn-workflow' };

  const KIND_LABELS = {
    change: 'Change detected',
    attention: 'Needs attention',
    run_finished: 'Run finished',
  };

  const STATUS_LABELS = {
    completed: 'Completed',
    completed_with_issues: 'Completed with issues',
    failed: 'Failed',
    cancelled: 'Cancelled',
    interrupted: 'Interrupted',
    running: 'Running',
    queued: 'Queued',
    waiting_approval: 'Waiting for approval',
    draft: 'Draft',
  };

  let mode = null;               // a PICKERS key, or null (picker closed)
  let openTabs = [];             // http(s) tabs offered in the picker
  let selected = [];             // tab ids, in the order chosen
  let refreshSeq = 0;            // ignore out-of-date refresh replies
  let sending = false;
  let shownInbox = null;         // JSON of the inbox entries on screen, null when the list is empty

  function say(text) { $('status').textContent = text; }

  function make(tag, props, ...kids) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'text') node.textContent = v;
      else node.setAttribute(k, v === true ? '' : String(v));
    }
    for (const kid of kids) node.appendChild(kid);
    return node;
  }

  async function call(action, extra) {
    const resp = await chrome.runtime.sendMessage({ type: UI, action, ...extra });
    if (!resp) throw new Error('The extension did not respond');
    if (resp.error) throw new Error(resp.error);
    return resp.result;
  }

  // ── Task list, last run, inbox ─────────────────────────────────

  function when(iso) {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleString();
  }

  function clearInbox() {
    shownInbox = null;
    $('inbox-list').replaceChildren();
  }

  function renderDisconnected() {
    $('tasks-state').textContent = 'Open clawser to see your tasks.';
    $('inbox-state').textContent = 'Open clawser to see your inbox.';
    $('last-run').textContent = 'Last run status is unavailable until clawser is open.';
    $('btn-open-clawser').hidden = false;
    $('task-list').replaceChildren();
    clearInbox();
  }

  function renderTasks(res) {
    if (res.error) {
      $('tasks-state').textContent = `Clawser could not list your tasks: ${res.error}`;
      $('task-list').replaceChildren();
      $('last-run').textContent = 'Last run status is unavailable.';
      return;
    }
    const defs = res.definitions || [];
    $('tasks-state').textContent = defs.length ? `${defs.length} saved ${defs.length === 1 ? 'task' : 'tasks'}.` : 'No saved tasks yet.';
    const items = defs.map((d) => {
      const lr = d.lastRun;
      const runText = lr ? `Last run: ${STATUS_LABELS[lr.status] || lr.status}${lr.finishedAt ? `, ${when(lr.finishedAt)}` : ''}` : 'Never run';
      return make('li', { class: 'task' },
        make('span', { class: 'title', text: d.name || '(unnamed task)' }),
        make('span', { class: 'meta', text: `${d.kind} - ${runText}` }));
    });
    $('task-list').replaceChildren(...items);

    let latest = null;
    for (const d of defs) {
      const lr = d.lastRun;
      if (!lr) continue;
      const t = Date.parse(lr.finishedAt || '') || 0;
      if (!latest || t > latest.t) latest = { t, d, lr };
    }
    if (!latest) {
      $('last-run').textContent = defs.length ? 'No task has finished a run yet.' : 'No runs yet.';
    } else {
      const label = STATUS_LABELS[latest.lr.status] || latest.lr.status;
      $('last-run').textContent = `${latest.d.name || '(unnamed task)'}: ${label}${latest.lr.finishedAt ? `, ${when(latest.lr.finishedAt)}` : ''}.`;
    }
  }

  function renderInbox(res) {
    if (res.error) {
      $('inbox-state').textContent = `Clawser could not read your inbox: ${res.error}`;
      clearInbox();
      return;
    }
    const notes = res.notifications || [];
    const unread = notes.filter((n) => !n.read).length;
    const changes = notes.filter((n) => n.kind === 'change').length;
    const attention = notes.filter((n) => n.kind === 'attention').length;
    const parts = [`${notes.length} ${notes.length === 1 ? 'message' : 'messages'}`, `${unread} unread`];
    if (changes) parts.push(`${changes} ${changes === 1 ? 'change' : 'changes'}`);
    if (attention) parts.push(`${attention} needs attention`);
    $('inbox-state').textContent = notes.length ? `${parts.join(', ')}.` : 'Your inbox is empty.';
    // Entries hold a button: rebuild only when they changed, so the periodic refresh does not drop keyboard focus.
    const key = JSON.stringify(notes);
    if (key === shownInbox) return;
    shownInbox = key;
    $('inbox-list').replaceChildren(...notes.map((n) => {
      const label = KIND_LABELS[n.kind];
      const li = make('li', { class: n.read ? 'note' : 'note unread' },
        make('span', { class: 'title', text: label ? `${label}: ${n.title || '(no title)'}` : (n.title || '(no title)') }),
        make('span', { class: 'meta', text: [n.body, when(n.at)].filter(Boolean).join(' - ') }));
      if (n.runId) {
        const open = make('button', { type: 'button', 'aria-label': `See the run in clawser: ${n.title || '(no title)'}`, text: 'See the run in clawser' });
        open.addEventListener('click', showTasks);
        li.appendChild(open);
      }
      return li;
    }));
  }

  /** Clawser has no address for a single run yet, so this opens its Browser tasks page, where the inbox opens the run. */
  async function showTasks() {
    try {
      const r = await call('btask_show_tasks');
      say(r && r.opened ? 'Opening clawser...' : 'Clawser is showing your browser tasks. Open the run from its inbox.');
    } catch (e) {
      say(`Could not open clawser: ${e.message}`);
    }
  }

  async function refreshNotice() {
    let n = null;
    try { n = (await call('btask_notice')).notice; } catch { return; }
    $('notice').hidden = !n;
    if (!n) return;
    $('notice-text').textContent = n.kind === 'undelivered'
      ? `${n.message}.${n.detail ? ` ${n.detail}` : ''}`
      : n.message;
    $('notice-sources').replaceChildren(...n.sources.map((x) => make('li', { class: 'note', text: `${x.title || x.url} (${x.url})` })));
    $('btn-retry').hidden = !n.canRetry;
  }

  async function refreshSchedulerStatus() {
    let st = null;
    try { st = await call('btask_sched_status'); } catch { return; }
    const on = !!(st && st.lockedSkipped);
    $('sched-status').hidden = !on;
    $('sched-status').textContent = on ? 'Clawser is locked: open it to run scheduled routines' : '';
  }

  async function refresh() {
    refreshNotice();
    refreshSchedulerStatus();
    refreshRecording();
    const seq = ++refreshSeq;
    let list;
    let inbox;
    try {
      [list, inbox] = await Promise.all([call('btask_list'), call('btask_inbox')]);
    } catch (e) {
      if (seq !== refreshSeq) return;
      $('tasks-state').textContent = `Could not reach the extension: ${e.message}`;
      return;
    }
    if (seq !== refreshSeq) return; // a newer refresh superseded this one
    if (!list.connected && !inbox.connected) { renderDisconnected(); return; }
    $('btn-open-clawser').hidden = true;
    if (list.connected) renderTasks(list);
    else { $('tasks-state').textContent = 'Open clawser to see your tasks.'; $('task-list').replaceChildren(); }
    if (inbox.connected) renderInbox(inbox);
    else { $('inbox-state').textContent = 'Open clawser to see your inbox.'; clearInbox(); }
  }

  // ── Tab picker ─────────────────────────────────────────────────

  function tabLabel(t) { return t.title || t.url; }

  let optionInputs = new Map(); // tab id -> its input element

  // The option list is built once when the picker opens. Toggling only updates
  // `.checked` and the selected list, so the focused control is never destroyed
  // (rebuilding it dropped keyboard focus to <body>).
  function buildOptions() {
    const cfg = PICKERS[mode];
    const type = cfg.multiple ? 'checkbox' : 'radio';
    optionInputs = new Map();
    $('tab-options-empty').hidden = openTabs.length > 0;
    $('tab-options').replaceChildren(...openTabs.map((t) => {
      const id = `tab-opt-${t.id}`;
      const input = make('input', { type, id, name: 'tab', value: String(t.id) });
      input.checked = selected.includes(t.id);
      input.addEventListener('change', () => onToggle(t.id, input.checked));
      optionInputs.set(t.id, input);
      return make('li', {}, make('label', { class: 'tab-label', for: id },
        input, make('span', { class: 't', text: ` ${tabLabel(t)}` }), make('span', { class: 'u', text: t.url })));
    }));
  }

  function renderPicker() {
    const cfg = PICKERS[mode];
    for (const [id, input] of optionInputs) {
      const want = selected.includes(id);
      if (input.checked !== want) input.checked = want;
    }

    const chosen = selected.map((id) => openTabs.find((t) => t.id === id)).filter(Boolean);
    $('selected-count').textContent = chosen.length
      ? `${chosen.length} selected.${chosen.length < cfg.min ? ` Choose at least ${cfg.min}.` : ''}`
      : `None selected. Choose ${cfg.multiple ? `at least ${cfg.min}` : 'one'}.`;
    $('selected-list').replaceChildren(...chosen.map((t) => {
      const rm = make('button', { type: 'button', 'aria-label': `Remove ${tabLabel(t)} from the selection`, text: 'Remove' });
      rm.addEventListener('click', () => {
        onToggle(t.id, false);
        const box = optionInputs.get(t.id);
        if (box) box.focus(); else $('btn-send').focus();
      });
      return make('li', {}, make('span', { text: `${tabLabel(t)} (${t.url}) ` }), rm);
    }));
    const ok = chosen.length >= cfg.min && !sending;
    if (ok) $('btn-send').removeAttribute('aria-disabled'); else $('btn-send').setAttribute('aria-disabled', 'true');
  }

  function onToggle(id, on) {
    const cfg = PICKERS[mode];
    if (!cfg.multiple) selected = on ? [id] : [];
    else if (on && !selected.includes(id)) selected = [...selected, id];
    else if (!on) selected = selected.filter((x) => x !== id);
    renderPicker();
  }

  async function openPicker(kind) {
    mode = kind;
    selected = [];
    const cfg = PICKERS[kind];
    $('picker-title').textContent = cfg.title;
    $('picker-legend').textContent = cfg.legend;
    $('picker-hint').textContent = cfg.hint;
    try {
      const tabs = await chrome.tabs.query({});
      openTabs = tabs.filter((t) => typeof t.url === 'string' && /^https?:\/\//i.test(t.url) && Number.isInteger(t.id));
      if (!cfg.multiple) {
        const active = openTabs.find((t) => t.active && t.lastFocusedWindow) || openTabs.find((t) => t.active);
        if (active) selected = [active.id];
      }
    } catch (e) {
      openTabs = [];
      say(`Could not list tabs: ${e.message}`);
    }
    $('btn-send').textContent = cfg.submit || 'Send draft to clawser';
    $('picker').hidden = false;
    buildOptions();
    renderPicker();
    $('picker-title').focus();
    say(`${cfg.title}: choose ${cfg.multiple ? 'two or more tabs' : 'a tab'}, then ${cfg.submit ? cfg.submit.toLowerCase() : 'send the draft to clawser'}.`);
  }

  function closePicker(returnFocusTo) {
    mode = null;
    selected = [];
    $('picker').hidden = true;
    if (returnFocusTo) $(returnFocusTo).focus();
  }

  async function sendDraft() {
    if (!mode || sending) return;
    const cfg = PICKERS[mode];
    if (selected.length < cfg.min) {
      say(`Choose ${cfg.multiple ? `at least ${cfg.min} tabs` : 'a tab'} first.`);
      return;
    }
    if (mode === 'record') { await startRecording(); return; }
    sending = true;
    renderPicker();
    say('Sending the draft to clawser...');
    const kind = mode;
    const draftKind = kind === 'watch' ? 'monitor' : kind;
    try {
      const r = await call('btask_draft', { kind: draftKind, sources: selected.map((tabId) => ({ kind: 'tab', tabId })) });
      if (r.ok) {
        say(r.opened ? 'Clawser was opened and has your draft. Confirm it there to run it.' : 'Clawser has your draft. Confirm it there to run it.');
        closePicker(RETURN_FOCUS[kind]);
      } else {
        say(`The draft was not delivered: ${r.error || 'unknown error'}`);
      }
    } catch (e) {
      say(`The draft was not delivered: ${e.message}`);
    } finally {
      sending = false;
      if (mode) renderPicker();
    }
  }

  // ── Recording ──────────────────────────────────────────────────

  let shownRecording = null; // JSON of the recording on screen

  function describeStep(s) {
    const readable = (t) => String(t).replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, ''); // nothing that turns the text around
    const where = readable(s.selector ? s.selector : `"${s.text}"`);
    if (s.type === 'open') return `Open ${s.url}`;
    if (s.type === 'wait') return `Wait for ${where}`;
    if (s.type === 'keys') return 'Press keys of an on-screen keypad or keyboard (which ones is not recorded)';
    if (s.type === 'click') return `Click ${where}`;
    const value = 'value' in s ? `"${readable(s.value)}"` : 'a value you enter in clawser (not recorded)';
    return s.type === 'select' ? `Choose ${value} in ${where}` : `Fill ${where} with ${value}`;
  }

  async function refreshRecording() {
    let rec = null;
    try { rec = (await call('rec_status')).recording ?? null; } catch { return; }
    const key = JSON.stringify(rec);
    if (key === shownRecording) return;
    shownRecording = key;
    $('recording').hidden = !rec;
    if (!rec) { $('rec-steps').replaceChildren(); return; }
    const on = rec.state === 'recording';
    $('rec-h').textContent = on ? 'Recording is on' : 'Recorded steps';
    $('rec-state').textContent = on
      ? `Recording your actions in "${rec.title || rec.url}".`
      : `${rec.reason || 'Stopped.'} Check the steps, remove any you do not want, then send them. Nothing has been sent yet.`;
    $('rec-values-row').hidden = !on;
    $('rec-values').checked = rec.values === true;
    $('rec-skipped').hidden = !rec.skipped;
    $('rec-skipped').textContent = rec.skipped ? `${rec.skipped} ${rec.skipped === 1 ? 'action was' : 'actions were'} not recorded: the extension could not point at the element, it was the Enter key or something inside a frame, the browser or the page filled in the field, or it was a file or something that could be private.` : '';
    $('btn-rec-stop').hidden = !on;
    $('btn-rec-send').hidden = on;
    $('rec-steps').replaceChildren(...rec.steps.map((s) => {
      const text = describeStep(s);
      const li = make('li', {}, make('span', { text: `${text} ` }));
      if (!on) {
        const rm = make('button', { type: 'button', 'aria-label': `Remove step: ${text}`, text: 'Remove' });
        rm.addEventListener('click', () => recordingAction('rec_remove', { stepId: s.id }, 'Step removed.', 'rec-h'));
        li.appendChild(rm);
      }
      return li;
    }));
  }

  async function recordingAction(action, extra, done, focusId) {
    try {
      const r = await call(action, extra);
      if (r && r.ok === false) { say(r.error || 'That did not work.'); return false; }
      say(done);
    } catch (e) { say(`That did not work: ${e.message}`); return false; }
    await refreshRecording();
    if (focusId) $(focusId).focus();
    return true;
  }

  async function startRecording() {
    sending = true;
    renderPicker();
    const ok = await recordingAction('rec_start', { tabId: selected[0] }, 'Recording is on. Do the steps in the page, then stop the recording.');
    sending = false;
    if (ok) { closePicker(); $('rec-h').focus(); } else if (mode) renderPicker();
  }

  async function sendRecording() {
    if (sending) return;
    sending = true;
    say('Sending the steps to clawser...');
    try {
      const r = await call('rec_send');
      if (!r.ok) say(`The draft was not delivered: ${r.error || 'unknown error'}`);
      else if (r.stepsTaken > 0 && r.stepsTaken < r.stepsSent) say(`Clawser took only ${r.stepsTaken} of the ${r.stepsSent} steps. All of them are still listed here, so you can compare and add the missing ones by hand.`);
      else if (r.stepsTaken > 0) { say(`Clawser has your draft with ${r.stepsTaken} ${r.stepsTaken === 1 ? 'step' : 'steps'}. Review it there before you save it.`); $('btn-record').focus(); }
      else say('Clawser opened a new workflow, but this version of clawser cannot take recorded steps yet. They are still listed here, so you can enter them by hand or send them again after clawser is updated.');
    } catch (e) {
      say(`The draft was not delivered: ${e.message}`);
    } finally {
      sending = false;
    }
    await refreshRecording();
  }

  // ── Wiring ─────────────────────────────────────────────────────

  $('btn-compare').addEventListener('click', () => openPicker('compare'));
  $('btn-extract').addEventListener('click', () => openPicker('extract'));
  $('btn-watch').addEventListener('click', () => openPicker('watch'));
  $('btn-workflow').addEventListener('click', () => openPicker('workflow'));
  $('btn-record').addEventListener('click', () => openPicker('record'));
  $('btn-rec-stop').addEventListener('click', () => recordingAction('rec_stop', {}, 'Recording stopped. Check the steps below.', 'rec-h'));
  $('rec-values').addEventListener('change', async () => {
    const on = $('rec-values').checked;
    const ok = await recordingAction('rec_values', { on }, on ? 'From now on the text you type is noted too.' : 'The text you type is no longer noted. What was noted before is still in the list.');
    if (!ok) { shownRecording = null; await refreshRecording(); }
  });
  $('btn-rec-send').addEventListener('click', sendRecording);
  $('btn-rec-discard').addEventListener('click', () => recordingAction('rec_discard', {}, 'Recording discarded.', 'btn-record'));
  chrome.storage?.onChanged?.addListener((changes, area) => { if (area === 'session' && 'btaskRecording' in changes) refreshRecording(); });
  $('btn-send').addEventListener('click', () => {
    if ($('btn-send').getAttribute('aria-disabled') === 'true') {
      const cfg = PICKERS[mode];
      say(`Choose ${cfg.multiple ? `at least ${cfg.min} tabs` : 'a tab'} first.`);
      return;
    }
    sendDraft();
  });
  $('btn-cancel').addEventListener('click', () => { closePicker(RETURN_FOCUS[mode]); say('Cancelled.'); });
  $('picker').addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') { ev.preventDefault(); $('btn-cancel').click(); }
  });
  $('btn-refresh').addEventListener('click', () => { say('Refreshing...'); refresh().then(() => say('Updated.')); });
  $('btn-retry').addEventListener('click', async () => {
    say('Retrying...');
    try {
      const r = await call('btask_retry');
      say(r.ok ? 'Clawser has your draft. Confirm it there to run it.' : `The draft was not delivered: ${r.error || 'unknown error'}`);
    } catch (e) {
      say(`The draft was not delivered: ${e.message}`);
    }
    await refreshNotice();
    if ($('notice').hidden) $('btn-compare').focus(); else $('btn-retry').focus();
  });
  $('btn-dismiss').addEventListener('click', async () => {
    try { await call('btask_dismiss'); } catch (e) { say(`Could not dismiss: ${e.message}`); return; }
    $('notice').hidden = true;
    say('Dismissed.');
    $('btn-compare').focus();
  });
  $('btn-open-clawser').addEventListener('click', async () => {
    try {
      await call('btask_open');
      say('Opening clawser...');
      setTimeout(refresh, 2500);
    } catch (e) {
      say(`Could not open clawser: ${e.message}`);
    }
  });

  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  setInterval(() => { if (!document.hidden) refresh(); }, REFRESH_MS);
  refresh();
})();
