# Clawser Browser Control

Chrome extension that gives the [Clawser](https://github.com/johnhenry/clawser) agent real browser control: tabs, screenshots, DOM interaction, input automation, and network monitoring.

## Install

**[Install from Chrome Web Store](https://chromewebstore.google.com/detail/clawser-browser-control/dljchbfodafekojicopaboiegophjcbc)**

## What It Does

- **Tab management** — create, close, navigate, and switch tabs
- **Screenshots** — capture visible tab content
- **DOM access** — read page structure, find elements, extract text
- **Input automation** — click, type, scroll, keyboard shortcuts
- **Form filling** — set values on input/select/textarea elements
- **Network monitoring** — read console logs and network requests
- **GIF recording** — record browser interactions as animated GIFs
- **WebMCP in other tabs** — list and call the tools a page registers on `document.modelContext`, so the Clawser agent can use what other open tabs offer (`webmcp_list_tools`, `webmcp_call_tool`; see below)

## Architecture

- `background.js` — MV3 service worker handling tab orchestration, screenshots, input simulation, and the routine scheduler
- `content.js` — content script injected into matching pages, relaying page <-> extension RPC
- `pod-inject.js` — (opt-in build only, `--with-pod-inject`; not in the default build) script, injected into the page's MAIN world via `chrome.scripting.executeScript`, that boots an `InjectedPod` for page-side text/structured-data extraction, a visual overlay indicator, and BroadcastChannel peer discovery. It relays page-originated Pod messages up to the extension via `InjectedPod`'s `extensionBridge` constructor option: the boot wrapper (defined in `scripts/build-pod-inject.mjs`'s `BOOT_SECTION`, not the bundled npm package source) constructs a bridge whose `postMessage()` reuses `content.js`'s existing page → background `notify` relay (`window.postMessage({ type: '__clawser_ext__', direction: 'notify', action: 'pod_message', params: { msg } }, '*')`), which `content.js` forwards to `background.js` after checking its own origin allowlist. Generated from the `browsermesh-pod`/`browsermesh-primitives` npm packages by `scripts/build-pod-inject.mjs` (`npm run build:pod-inject`) — do not edit directly; bump the pinned versions in `package.json` and regenerate instead.
- WebMCP tab tools (`background.js`: `actionWebmcpListTools` / `actionWebmcpCallTool`) — there is deliberately **no content script on arbitrary pages**. When Clawser asks, the service worker injects a small function into the MAIN world of the requested tab(s) (`chrome.scripting.executeScript`, the same mechanism as `webmcp_discover`) that reads `document.modelContext.getTools()` or runs `executeTool(tool, jsonString)` (also `navigator.modelContextTesting` for older Chrome previews). Listing covers every open http(s) tab (capped at 50, 100 tools each). Calling requires the `expectedOrigin` the tool was listed on and refuses if the tab has since navigated elsewhere; arguments, results, descriptions and schemas are size-clamped; a page's `readOnlyHint` is dropped (only `destructiveHint` is forwarded) because a page's claim about itself is not evidence; each call is written to the audit log (tool name and origin only, never arguments or results). Capability name: `webmcp_tabs`. Approval of each call is Clawser's job (mcp-gate policy and its approval dialog), not the extension's.
- `sidepanel.html` / `sidepanel.js` / `sidepanel.css` — browser-tasks side panel (Chrome). Four entry actions (Compare tabs, Extract data, Watch page and Create workflow, which opens Clawser's workflow editor with the chosen page as the first step), an explicit tab picker, and the shared task list, inbox (change and attention messages are labelled in words) and last-run status. An inbox entry about a run has a button that brings Clawser forward on its Browser tasks page, whose inbox opens the run. The list and inbox are read from a connected Clawser tab with `{type:"clawser.btask.list"}` / `{type:"clawser.btask.inbox"}`; with no Clawser tab connected it says "Open clawser to see your tasks" and shows nothing else. It never runs a task: it hands Clawser a `clawser.btask.draft` message, which Clawser shows as a draft for the user to confirm.
- `recorder.js` and "Record workflow" in the side panel — turns what the person does on a page into draft workflow steps. It is opt-in for each recording and needs no extra permission:
  - It starts only from the side panel, for one tab the person picks, on a site they granted with "interact" tools. The background injects `recorder.js` into the top frame of that tab only, again after each page load; going to a site that is not granted, closing the tab, 100 steps or 30 minutes end it.
  - While it is on, the page shows "Clawser is recording what you do on this page" with a Stop button, the toolbar badge says `REC`, and the side panel says so too.
  - It notes clicks, typing and select changes that came from real input (`isTrusted`); a text field counts only after a key, paste, drop or composition event in it, so text that the page or the browser's autofill puts there is counted as "not recorded" instead. Nothing a page sends can start, stop or read a recording. A page that sends the tab to another granted address by itself, more than 5 seconds after your last action, looks like you going there and adds an "open" step. An address a page changes without loading (`history.pushState`) is no "open" step. Neither is a key: Enter is recorded as the click on the form's submit button when there is one, and is otherwise counted as "not recorded", as is going into a frame. Selectors are an id, `data-testid`, `aria-label` or a short CSS path.
  - The notice is in the browser's top layer and is put back above dialogs and full screen (it cannot be shown over a video or a frame in full screen, so that ends the recording after about five seconds). If the recorder cannot start on a page, the recording ends, so `REC` is shown only while something is recorded.
  - By default a step for a field says only that something was typed or chosen there (a `fill` or `select` step without `value`), and the person enters it in Clawser. "Also note what I type" in the side panel, off at the start of every recording, notes the values as well, from then on. The page's notice then says so.
  - A page can repeat typed text in the names of its buttons and in its addresses. So names are used only on the first page of a recording, and only until something is typed or chosen there that is not noted; names that were on that page before stay usable. If a field on it already differs from its default when the recording starts, or a frame has the focus then or later, names are not used, or no new ones. Every other step uses tags, known types and roles, and positions, on every later page too, because the person may have typed there before the recorder was ready. New parts of addresses follow the same rule: from the first typed text that is not noted, or after the first page load, an address keeps its origin and the path parts and parameter names that the recorded tab had before, and the rest becomes `REPLACE-ME`. This lasts until the recording ends, also when the switch is turned on later. The address the recording starts at is the first step; it is noted as described below, also if the page put something in it that was typed before the start.
  - What is typed in a password box is never noted, with the switch on or off, and neither is a later value that contains it. For that comparison the page script keeps the plain text in its memory until the recording ends or the page is left, and the background keeps a salted hash of it until the recording ends. A text box that shows dots, or that takes the place of a password box, is treated like one where the extension recognises it: by its style or font, or by its name, place and time. That can miss one. What is typed inside a frame or a web component is never noted, but a password typed there is not always known when it is typed again in an ordinary field: with the switch on, that value would be noted. After 1000 different passwords in one recording no more values are noted. With the switch on, these are left out too: payment, one-time-code and similar fields (by type, autocomplete, and words in many languages in the name, id, label, placeholder or the text beside the field), card numbers and rich text. **That part is a best effort**: no list of words is complete, which is why the switch is off by default and every step is listed for review.
  - Clicks on something whose whole text is one digit or letter (keypads, on-screen keyboards) become one general `keys` step that does not say which keys or how many. Page numbers in a navigation, days of a calendar, a lone "X" and buttons labelled as bold, close or the like are ordinary clicks. A selector or label with a long number, a code, an e-mail address or typed text that was left out in it is not used. Addresses keep their origin and path; path parts that look like a code, and all query values, become `REPLACE-ME`.
  - The recording ends when the notice on the page is found hidden, covered, moved away or much smaller for about five seconds in all (time in which it is seen takes a quarter of that back), or when the page removed or moved it five times. The check runs once a second, and in Chromium the browser also reports when something is drawn over the notice; Firefox does not, so there something that lets clicks through can cover it.
  - Steps are kept in `chrome.storage.session` (memory only) until the person sends or discards them. Each can be removed before sending. Sending is the normal `clawser.btask.draft` message with `kind: "workflow"` and an extra `steps` list (`{type: "open"|"wait"|"click"|"fill"|"select"|"keys", url?, selector?, text?, value?}`; a `fill` or `select` without `value`, a `keys` step and `REPLACE-ME` in an address are for the person to complete). A Clawser that takes them answers with `steps: <how many>`; the recording is deleted only when that is all of them. Without that number the side panel says this Clawser cannot take recorded steps yet.
- Context menus (`background.js`) — start a draft from the page you are on. Chrome cannot tell an extension which element was right-clicked (only Firefox offers `getTargetElement`, and a content script on every site is not worth it), so the menu says what it does. In Chrome: "Extract data from the selection", "Watch the selection" (both only when text is selected), "Extract data from this page", and "Compare with other tabs". In a browser that can resolve the clicked element (feature-detected): "Extract data from this section", "Compare with other tabs", "Watch this section". For a selection or section, the service worker runs a small function in the page (on demand, via `chrome.scripting`, top frame only) that returns a short unique selector and a text hint of at most 120 characters (never form-field values). The result is treated as untrusted and re-validated before it is sent. If no selector can be found the whole tab is sent and the side panel and toolbar badge say so. A draft that cannot be delivered within about 20 seconds sets a `!` badge and can be retried from the side panel.
- Scheduled checks (`background.js`, Background Scheduler) — clawser's watch checks are ordinary routines of type `btask_monitor`. The service worker decides when they are due and runs each in a live clawser tab or in a background tab opened with `active: false` and closed afterwards. It never focuses a window, never starts a routine again while the previous alarm is still running, and never delivers a draft to its own temporary tab. A watch check gets 120 seconds, any other routine 30.
- Scheduled workflows (`background.js`) — routines of type `btask_workflow`. A workflow can click and fill in forms, and Clawser asks the person before each such step (up to 5 minutes per question), so its tab is kept for up to 15 minutes, until the page reports the result. The scheduler handles one routine at a time, so workflows run after the watch checks due at the same time, and other routines wait while one is open. **A workflow is never retried**: its due time is used up in storage before the page is asked to run it, so a failed, timed-out or interrupted attempt is only reported (`routine_failures`) and the next scheduled time is the only next try. A locked page is never sent a workflow.
- Routine sync (`background.js`) — the Clawser page and the extension have separate IndexedDB stores (different origins), so the page pushes its schedulable routines with a `routines_sync` message (full list per workspace id, from an allowed origin only). The extension validates and clamps it, keeps its own run bookkeeping by routine id, drops ids missing from the sync, and never receives an action payload: it only asks the page to run a routine by id. The workspace reference (`wsId`, URL, last seen) is also kept in `chrome.storage.local`, so a restarted service worker can still run due routines, provided that URL's origin is still allowed. It first looks for an open clawser tab whose `clawser.btask.ping` reply announces the same `wsId` and runs the routine there; only if none answers does it open (and afterwards close) a background tab. A tab stopped at the vault passphrase prompt announces `workspace_ready` with `locked: true` and `capabilities: ['btask_monitor']`; the first announcement counts as ready, and such a tab is sent only `btask_monitor` routines. Any other routine is recorded as "not run: Clawser is locked" (no retry; the next due time applies) and the side panel says "Clawser is locked: open it to run scheduled routines" until a tab unlocks.
- Presence and retries — `content.js` answers a page `presence` `query` at once and keeps its heartbeat running while the tab is hidden (a scheduler-opened tab is hidden from birth and Clawser boots slowly). A routine whose run fails (except a workflow, see above) does not advance its schedule: it retries with a 1, 2, 5, 10 minute backoff (capped at its own interval) and each attempt is written to the execution log. The page can read recent failures for its own workspace with the `routine_failures` request (`{wsId, since}` -> `{failures: [{at, routineId, error}]}`, newest 50, oldest first). A scheduler-opened tab is given up to 60 seconds to connect, but a navigation error (host unreachable, shown as Chrome's error page; detected with `tabs.onUpdated`, no extra permission) fails the attempt within seconds. Before waiting, the worker writes an "attempt started" record; if the worker is killed mid-wait, the next alarm finds the orphaned record, closes the leftover tab if it is still on a clawser origin, and records the failure (execution log, backoff, `routine_failures`).\n- `options.html` / `options.js` — options page for the one extra Clawser origin (see below).
- `gifenc.js` — vendored GIF encoder (see THIRD-PARTY-LICENSES.md), used for GIF recording
- `offscreen.html` / `offscreen.js` — Chrome-only offscreen document that decodes captured frames and encodes them into a GIF (a service worker has no DOM/canvas to do this itself); Firefox's MV3 background page keeps DOM access, so it encodes inline instead
- `manifest.json` — Chrome MV3 manifest (minimum Chrome 135)
- `firefox/manifest.json` — Firefox MV3 manifest (minimum Firefox 128)

## Tool notes

- **`navigate` / `go_back` / `go_forward`** — `navigate` pushes a normal history entry (like following a link) and now waits until the navigation has *committed* (up to 10 s) before it returns `{tabId, url, committed}`; `url` is the committed URL, and `committed:false` means nothing committed in time (the requested URL is reported). Before this, `chrome.tabs.update` returned as soon as the navigation was requested, so a `go_back` straight afterwards found no earlier history entry and Chrome reported its own misleading "Cannot find a next page in history". `go_back` / `go_forward` also wait for their navigation to commit and return `{tabId, direction, url, committed}`. A back/forward/navigate issued while another navigation of the same tab is in flight waits for it. A tab that ends on Chrome's error page makes `navigate` fail with "Navigation failed". With nothing to go back to, the error is "No earlier page in this tab's history to go back to" (forward: "No later page ...").
- **Cancelling a request** — the page posts `{ type: '__clawser_ext__', direction: 'cancel', id }` with the `id` of an earlier `direction: 'request'` message (no reply of its own). The extension stops that request's work where it can (`wait` stops polling, `navigate` / `go_back` / `go_forward` stop waiting for the commit, `cors_fetch` aborts its fetch, a step not yet started is skipped) and answers the *original* request once with `{ direction: 'response', id, result: null, error: 'Cancelled', cancelled: true }`; it never sends a success reply for it afterwards. A cancel for an unknown or finished id is ignored, and only the tab that sent a request can cancel it. Support is advertised as the `cancel` entry in the presence announcement's `capabilities` (and in `status`'s `availableCapabilities`); a client that never sends `cancel` is unaffected. A step already handed to the page (a click, a fill, a screenshot) cannot be un-done: cancel stops the wait for it, not the browser action itself.
- **Pointer actions by text** (`click`, `double_click`, `triple_click`, `right_click`, `hover`) — `text` is resolved to an interactive target, never to a container: a control whose accessible name matches (aria-label, aria-labelledby, an associated `<label>` via `for=` or wrapping, button/link text, input value/alt/title/placeholder), or the control of a matching `<label>`; failing that, a leaf element with matching text. Exact (case-insensitive, whitespace-normalised) matches beat substring matches; several remaining matches return an "Ambiguous text" error listing selectors (use `selector`), and no match returns "Element not found". The result describes what was hit: `{clicked, text, element:{tag, role, name, selector}}`, plus `checked` (the state after the click) for checkboxes and radios.

## Browsers and stores

One codebase builds for Chrome, Edge (the same package as Chrome) and Firefox (`firefox/manifest.json`, no side panel). `node scripts/package.mjs --zip` stages and zips all three. [docs/STORES.md](docs/STORES.md) has the exact steps to submit to each store; `store/permission-justifications.txt` has the permission justifications (in terms of per-site grants and tool classes) and the listing copy, kept honest by `test/packaging.test.mjs`. The Safari Web Extension needs a person with a Mac and an Apple developer account.

## Permissions

Beyond the permissions used for browser control (`tabs`, `activeTab`, `scripting`, `userScripts`, `webRequest`, `cookies`, `storage`, `alarms`, `offscreen`, host access), the browser-tasks feature adds two:

- `sidePanel` — shows the browser-tasks panel (launcher, task list, inbox, last run) next to the page. The toolbar button opens it.
- `contextMenus` — adds the three right-click entries that start a draft from the page or section you clicked.

Neither grants access to page content by itself. Nothing is read from a page except when you choose a context-menu entry or send a draft, and a draft is only a message to your Clawser tab: Clawser shows it and nothing runs until you confirm there.

### Pairing, tokens and capabilities

The content script (the bridge between Clawser and the extension) is injected on `http(s)://localhost`, `http(s)://127.0.0.1`, `https://clawser.erisera.com` and the one optional custom https origin, but it relays nothing until that page's **exact origin** (scheme, host and port) is paired:

- `https://clawser.erisera.com` and the custom origin (set on the options page) are pre-listed.
- Any other origin, such as a localhost dev server on a specific port, is paired only by a person in the extension's **options page** ("Paired pages"). A page can make its origin appear in the "waiting" list; it cannot approve itself. `file:` pages cannot be paired.
- Each paired origin has a random token that the content script gets from the service worker and attaches to every message; the page never sees it. The service worker checks the sender's origin and the token on every request, notification and cancel.
- `evaluate`, `cookies` and `cors_fetch` (and `inject_pod`, in the opt-in build that has it) are off for every origin until a person turns them on in the options page. Presence announcements list only what is enabled.
- `wait` takes a `selector` or `text`; it never evaluates code.
- `read_page`, `get_html` and watch buffers redact password fields, `autocomplete` `cc-*` / `one-time-code` fields and fields whose name or id marks them as card, CVC or one-time-code inputs.
- The audit log is append-only. A page can read it (`audit_log`) but cannot clear it; it is cleared from the options page. Identical refused attempts in a row are collapsed into one entry with a `count`, so a page cannot flood earlier entries out.
- `navigate` and `tab_open` accept only `http(s)` URLs and `about:blank` (no `javascript:`, `data:`, `file:`, `blob:`, `view-source:` or `chrome:`).
- Redaction also covers `contenteditable` elements whose attributes mark them as sensitive, and `get_html` drops `iframe` `srcdoc`. Shadow roots and cross-document iframes are never read.

### Migrating from 0.5 (0.6.0 asks the browser for one site at a time)

0.5.0 declared `<all_urls>` as a required host permission, so the browser told you the extension could "read and change all your data on all websites", although the extension itself refused every site you had not granted. 0.6.0 makes the browser's permission match your grants:

- **`<all_urls>` is now optional.** Only the Clawser web app's own origins (`localhost`, `127.0.0.1`, `clawser.erisera.com`) are required. When you grant a site in the options page, the page asks the browser for access to just that origin and the browser shows its own prompt. Revoking the site takes that access back.
- **Two checks, both must pass.** A site works only while it is on your granted list AND the browser holds the permission for it. Take the permission away in the browser's extension settings and the extension refuses the site at once (`site_permission_needed`); an ungranted site is refused (`site_not_granted`) even if the browser somehow holds the permission.
- **After updating from 0.5.0** your granted sites stay on the list, but each needs the browser's approval again, and the extension cannot ask for it itself (the browser shows its prompt only for a click on one of the extension's own pages). Open the options page: a note at the top of "Granted sites" says how many sites need approval, each is marked, and **Approve** on each one asks the browser. Until you do, a call on that site fails with `site_permission_needed`, and the site is not listed in `tabs_list`.
- **Screenshots and GIFs are a separate switch.** The browser's screenshot API works only when the extension has access to all sites, so "Allow screenshots and GIFs" (options page, off by default) asks the browser for that, from your click. Until it is on, `screenshot` and `gif_record_start` fail with `capture_not_enabled`. With it on the extension still captures only granted sites that allow `sensitive` tools, but the browser's per-site check can no longer tell sites apart, so only the extension's own gate does. Turning it off takes the all-sites access back, and the browser then drops the per-site access it had folded into it: each granted site shows "needs approval" and one click on Approve restores it.
- **A custom Clawser origin** asks the browser for that origin when you save it.
- **`pod-inject.js` is no longer in the default build** (and no `inject_pod` switch is shown). A build made with `node scripts/package.mjs --with-pod-inject` includes it; in the default build `inject_pod` fails with `not_in_build`.

### Migrating from 0.4 (0.5.0 adds per-site grants)

0.5.0 adds two layers on top of pairing, both set only in the extension's options page:

- **Site grants.** A paired page can only reach tabs on sites you have granted, by exact origin. A call to any other tab fails with `site_not_granted`, and `tabs_list` shows only granted sites. After updating, open the options page and grant the sites you want the page to use.
- **Tool classes per site.** Each granted site allows `read`, `interact` and/or `sensitive` tools. A new grant allows `read` only; a call outside the site's classes fails with `capability_disabled`. `evaluate`, `cors_fetch`, `cookies` and `inject_pod` stay off by default, as in 0.4.0.

The audit log now survives a service-worker restart and can still be cleared only from the extension's own UI. Network entries drop credentials, query values and fragments, console text is scrubbed of bearer tokens and secret-looking values, and GIF recording captures frames only while a granted tab that allows `sensitive` tools is shown.

### Migrating from 0.3 (0.4.0 changes the protocol)

For page authors and the Clawser app:

1. **Pairing.** `https://clawser.erisera.com` and the custom origin work as before. Any other page (a localhost dev server, for instance) gets `{ error, code: 'not_paired' }` until a person pairs its exact origin (including the port) on the options page. `file:` pages no longer work. Errors now carry a `code` next to `error` on the page's response message: `not_paired`, `bad_token`, `capability_disabled`.
2. **`wait`.** Send `selector` or `text`. A `condition` expression is rejected with an error that names these two parameters; it is never evaluated.
3. **Opt-in capabilities.** `evaluate`, `cookies`, `cors_fetch` and `inject_pod` fail with `code: 'capability_disabled'` until a person turns them on for your origin on the options page. Check the `capabilities` action (`available`) rather than assuming.
4. **Presence.** The announcement now carries `paired: boolean`; `capabilities` is empty while unpaired.
5. **Navigation.** `navigate` and `tab_open` refuse non-`http(s)` URLs.

## Development

Load as an unpacked extension:

1. Open `chrome://extensions`
2. Enable "Developer mode"
3. Click "Load unpacked" and select this directory

### Tests

```
npm test
```

`background.js` and `content.js` are plain (non-module) scripts with no build
step, so `test/_load-background.mjs` and `test/_load-content.mjs` load the
real, unmodified source into an isolated `node:vm` context with a stubbed
`chrome` API per test — no browser or headless runner required. This is test
tooling only; the shipped extension has no runtime dependencies.

## Publishing

Releases are automated via GitHub Actions. Push a version tag to trigger a build, Chrome Web Store upload, and GitHub Release.

### First-time setup

You need Chrome Web Store API credentials. Get them from the [Chrome Web Store Developer Dashboard](https://developer.chrome.com/docs/webstore/using-api/):

1. Go to [Google Cloud Console](https://console.cloud.google.com/) → create or select a project
2. Enable the **Chrome Web Store API**
3. Create an **OAuth 2.0 Client ID** (type: Desktop app)
4. Note the **Client ID** and **Client Secret**
5. Get a **Refresh Token** by running the OAuth consent flow — follow [Google's guide](https://developer.chrome.com/docs/webstore/using-api/#get-keys)

Then set the secrets on this repo:

```bash
gh secret set CWS_CLIENT_ID --repo johnhenry/clawser-browser-control --body "$CWS_CLIENT_ID"
gh secret set CWS_CLIENT_SECRET --repo johnhenry/clawser-browser-control --body "$CWS_CLIENT_SECRET"
gh secret set CWS_REFRESH_TOKEN --repo johnhenry/clawser-browser-control --body "$CWS_REFRESH_TOKEN"
```

The upload uses Chrome Web Store API v2, which also needs your publisher ID (Developer Dashboard → Publisher → Settings). It is not secret, so it is a repository variable:

```bash
gh variable set CWS_PUBLISHER_ID --repo johnhenry/clawser-browser-control --body "<publisher id>"
```

### Releasing a new version

1. Bump the version in **both** `manifest.json` and `firefox/manifest.json` — keep them in sync
2. Commit and tag:

```bash
git add manifest.json firefox/manifest.json
git commit -m "release: v0.2.0"
git tag v0.2.0
git push origin main --tags
```

3. GitHub Actions will:
   - Stop if the tag does not match the version in both manifests
   - Build a zip (excluding store assets, tests, etc.)
   - Upload to Chrome Web Store and publish
   - Create a GitHub Release with the zip attached

### Manual publishing

If you need to publish manually (e.g. first submission before CI secrets are set):

```bash
# Build the zip (file list shared with CI/publish workflows)
zip -r clawser-browser-control.zip -@ -x "*.DS_Store" < scripts/dist-files.txt

# Upload at https://chrome.google.com/webstore/devconsole
```

## Store Assets

The `store/` directory contains Chrome Web Store listing assets:
- Screenshots and promotional images
- Privacy policy
- Permission justifications

## License

MIT
