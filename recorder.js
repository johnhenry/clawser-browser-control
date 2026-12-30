// recorder.js — records what the PERSON does on a page as draft workflow steps.
//
// Injected by background.js (chrome.scripting, isolated world, top frame only) into the one tab the person started a
// recording in, and only while that recording is on. It reports clicks, typed text and select changes to the background,
// which keeps them until the person reviews, sends or discards them in the side panel. It never acts on the page.
//
// - Only real input counts: every handler ignores events the page made itself (`isTrusted` is false). The page cannot
//   reach this script, its messages, or the closed shadow root that holds the indicator and the Stop button.
// - The value of a password, payment, one-time-code or similar field never leaves this script: the step is reported
//   without a value, for the person to fill in later. Recognising such a field is a best effort.
//
// The value of this script (executeScript waits for it) is true when the page is being recorded.
(() => {
  // One per page. The flag is in the isolated world, but an element with this id would also be found under this name.
  if (window.__clawserRecorder === true) return true;
  window.__clawserRecorder = true;

  const REC = '__clawser_ext_rec__';
  const MAX_SELECTOR = 300;
  const MAX_TEXT = 120;
  const MAX_VALUE = 2000;
  const MAX_DEPTH = 12;
  let on = false;

  // ── Reading the page ─────────────────────────────────────────
  // A form's fields, and named elements of the document, hide the built-in properties of the same name: with
  // <input name="id">, form.id is that input. So the built-in ones are used directly.

  const getter = (C, name) => { const { get } = Object.getOwnPropertyDescriptor(C.prototype, name); return (n) => get.call(n); };
  const method = (C, name) => { const fn = C.prototype[name]; return (n, ...args) => fn.apply(n, args); };
  const parentOf = getter(Node, 'parentElement');
  const typeOfNode = getter(Node, 'nodeType');
  const textOf = (n) => String(getter(Node, 'textContent')(n) || '');
  const childrenOf = getter(Element, 'children');
  const tagNameOf = getter(Element, 'tagName');
  const attribute = method(Element, 'getAttribute');
  const attrOf = (n, name) => String(attribute(n, name) || '');
  const closest = method(Element, 'closest');
  const allIn = method(Element, 'querySelectorAll');
  const allInPage = (sel) => method(Document, 'querySelectorAll')(document, sel);
  const byId = (id) => method(Document, 'getElementById')(document, id);
  const create = (tag) => method(Document, 'createElement')(document, tag);
  const pageRoot = () => getter(Document, 'documentElement')(document);
  const isElement = (n) => !!n && n !== window && n !== document && typeOfNode(n) === 1;
  const editableOf = getter(HTMLElement, 'isContentEditable');
  const isEditable = (n) => { try { return editableOf(n) === true; } catch (e) { return false; } }; // not an HTML element

  // ── What must never be recorded ──────────────────────────────

  /** Lower case, without accents, camelCase and separators as spaces. */
  const plain = (t) => String(t == null ? '' : t).slice(0, 2000).normalize('NFKC').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC').replace(/[_\-.[\]\s]+/g, ' ');
  const anyOf = (list) => new RegExp(list.map((w) => w.normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC')).join('|'), 'u');

  const SECRET_AUTOCOMPLETE = /(^|\s)(cc-[a-z-]+|one-time-code|current-password|new-password)(\s|$)/;
  /** Words for a password, code, card or identity number in a field's own names and labels. */
  const SECRET_WORDS = anyOf([
    'pass.?(word|code|phrase|wd)', '\\bpwd\\b', '\\bpin\\b', 'pin.?(code|number)', 'secret', 'token', 'api.?key', 'private.?key', 'seed.?phrase', 'recovery.?(code|key|phrase)',
    'card.?(number|num|no\\b)', '\\bcc.?(num|number|exp|csc|cvc|cvv)', 'cvc', 'cvv', '\\bcsc\\b', 'security.?(code|answer)', 'expir(y|ation|e)', '\\bexp\\b', '\\bexp ?(month|year|date|mm|yy)',
    'one.?time', '\\botp\\b', 'totp', '2fa', 'mfa', 'verification.?code',
    '\\bssn\\b', 'social.?security', 'national.?id', 'tax.?id', 'passport', "driver.?s?.?licen[cs]e", '\\biban\\b', 'account.?(number|num|no\\b)', 'routing.?number', 'sort.?code',
    // Passwords
    'passwor[td]', 'kennwort', 'contrasena', '\\bclave\\b', 'mot de passe', '\\bsenha\\b', 'palavra.?passe', '\\bparola\\b', 'wachtwoord', 'losenord', 'adgangskode', 'passord', 'salasana', '\\bhaslo\\b', '\\bheslo\\b', 'jelszo', '\\bsifre',
    'пароль', 'κωδικο', '密码', '密碼', 'パスワード', '暗証番号', '비밀번호', 'كلمة المرور', 'كلمة السر', 'סיסמ', 'पासवर्ड', 'mật khẩu', 'mat khau', 'kata sandi',
    // Codes
    '(einmal|bestatigungs|sicherheits|verifizierungs|zugangs|freigabe)(code|kennwort|passwort)', 'prufziffer', 'prufnummer', '\\b(m|sms|photo|push|i)? ?tan\\b', 'verificatie', 'verifikation', '(codigo|codice|code) (de |di |d |da )?(verif|segur|secur|sicur|confirm|conferma|acces)', 'kode verifikasi',
    'код(а)? (подтвержд|безопас|из)', 'пин.?код', '验证码', '驗證碼', '校验码', '認証コード', '確認コード', '認証番号', '인증', '보안 ?코드', 'رمز التحقق', 'קוד אימות',
    // Cards
    'kartennummer', 'kreditkarte', '(numero|n|no|num) ?(de |do |della |du |di )?(la |sa |votre |tu |su )?(tarjeta|carte|cartao|carta|cartella)', 'tarjeta', 'cartao', 'carte (bancaire|bleue|de credit)', 'carta di credito', 'kaartnummer', 'kortnummer', 'numer karty', 'kart numara', 'номер карты', '卡号', '卡號', 'カード番号', '카드 ?번호',
    'gultig bis', 'ablaufdatum', 'vencimiento', 'caducidad', 'validade', 'scadenza', 'vervaldatum', 'udlobsdato', 'срок действия', '有效期', '有効期限', '유효 ?기간',
    // Identity numbers
    'sozialversicherung', 'steuer.?(id|nummer)', 'personnummer', 'codice fiscale', '\\b(dni|cpf|bsn|nir)\\b', '身份证',
    // How a card's date is asked for: MM/YY and the same in other languages, not DD/MM/YY
    '(?<!(d|dd|j|jj|t|tt|g|gg|дд) ?[/ ] ?)(?<![\\p{L}])(mm|мм) ?/? ?(yy|yyyy|jj|jjjj|aa|aaaa|гг|гггг)(?![\\p{L}])(?! ?[/ ] ?(d|dd|j|jj|t|tt|g|gg|дд)\\b)',
  ]);
  /** "code" in several languages: a one-time code, unless the field also says that it is a more ordinary one. */
  const CODE = anyOf(['(?<![\\p{L}])(code|codigo|codice|codigos|kode|kod|koodi|код|קוד)(?![\\p{L}])', 'コード', '코드', '代码']);
  const CODE_WORD = '(code|codigo|codice|kode|kod|код)';
  const ORDINARY = '(zip|post|country|area|region|city|dial|promo|coupon|cupom|cupon|discount|descuento|desconto|rabatt|gutschein|voucher|reduction|sconto|product|item|article|artikel|currency|language|lang|source|colou?r|status|error|booking|referral|campaign|department|cost|project|airport|station|store|shop|branch|course|subject|class|qr|bar|pais|pays|почтов)';
  const ORDINARY_CODE = anyOf([ORDINARY + '\\p{L}* ?' + CODE_WORD, CODE_WORD + ' (de |du |di |do |da |d |des )?' + ORDINARY, '\\bzip\\b', '\\bplz\\b', 'postleitzahl', 'postcode', '\\bsku\\b', '郵便', '邮政', '우편']);
  /** Strict wording, also looked for in the text next to a field. */
  const CODE_REQUEST = anyOf([
    '\\b(\\d|four|five|six|seven|eight)[ -]?(digit|character|stellig\\p{L}*)( \\p{L}+){0,3} (code|pin|passcode|number)', '\\b(\\d|four|six|eight) (chiffres|digitos|cifre|cijfers|siffror|cyfr)',
    '(code|codigo|codice|kode|kod) (a|de|di|com|con|van|med) \\d', '\\d\\p{L}*\\W{0,2}(桁|位|자리)', '(\\d|x)[ -]?значн',
    '(one.?time|verification|authentication|authenticator|security|login|sign.?in|access|confirmation) (code|pin|password|passcode)', 'code (we|that we|was)( just)? sent', 'sent (you )?(a|the)( \\p{L}+)? code',
  ]);

  function labelText(el) {
    let t = '';
    try { for (const l of el.labels || []) t += ' ' + textOf(l).slice(0, 200); } catch (e) { /* not labelable */ }
    for (const name of ['aria-labelledby', 'aria-describedby']) {
      for (const id of attrOf(el, name).split(/\s+/).filter(Boolean).slice(0, 5)) {
        const l = byId(id);
        if (l) t += ' ' + textOf(l).slice(0, 200);
      }
    }
    return t;
  }

  /** The text just before a field that has no label of its own: up to three levels up, only short texts. */
  function textBefore(el) {
    let t = '';
    for (let n = el, i = 0; n && i < 3 && !/^(BODY|HTML|FORM)$/.test(tagOf(n)); i++, n = parentOf(n)) {
      const parent = parentOf(n);
      if (!parent) break;
      const before = Array.from(childrenOf(parent));
      for (const x of before.slice(Math.max(0, before.indexOf(n) - 2), before.indexOf(n))) {
        const text = textOf(x);
        if (text.length <= 200) t += ' ' + text;
      }
    }
    return t;
  }

  function passesLuhn(d) {
    let sum = 0;
    for (let i = 0; i < d.length; i++) {
      let n = Number(d[d.length - 1 - i]);
      if (i % 2 === 1) { n *= 2; if (n > 9) n -= 9; }
      sum += n;
    }
    return sum % 10 === 0;
  }

  /** 13 to 19 digits that pass the card-number check digit, on their own or inside other text, with or without separators. */
  function containsCard(value) {
    for (const run of String(value).normalize('NFKC').match(/\d(?:[\s.\-\u2010-\u2015_/·]{0,3}\d){12,}/g) || []) {
      const groups = run.split(/\D+/);
      for (let i = 0; i < groups.length; i++) {
        let d = '';
        for (let j = i; j < groups.length && d.length < 19; j++) {
          d += groups[j];
          if (d.length >= 13 && d.length <= 19 && passesLuhn(d)) return true;
        }
      }
    }
    return false;
  }

  // Fields that were a password box at any time while recording. "Show password" turns the box into plain text, or puts a new
  // text box in its place, so its name, id and place are remembered as well.
  const wasPassword = new WeakSet();
  const passwordKeys = new Set();

  function keysOf(el) {
    const keys = ['name', 'id'].filter((n) => attrOf(el, n)).map((n) => n + ':' + attrOf(el, n));
    const selector = selectorFor(el);
    return selector ? keys.concat('at:' + selector) : keys;
  }
  function rememberPassword(el) {
    if (!wasPassword.has(el)) for (const k of keysOf(el)) passwordKeys.add(k);
    wasPassword.add(el);
  }
  function rememberPasswords() {
    for (const el of allInPage('input[type="password" i]')) rememberPassword(el);
  }

  function isSensitiveField(el) {
    if (attrOf(el, 'type').toLowerCase() === 'password' || typeOf(el) === 'password') { rememberPassword(el); return true; }
    if (wasPassword.has(el) || keysOf(el).some((k) => passwordKeys.has(k))) return true;
    if (SECRET_AUTOCOMPLETE.test(attrOf(el, 'autocomplete').toLowerCase())) return true;
    if (Number(attrOf(el, 'maxlength')) === 1) return true; // one box per digit: a code
    const own = ['name', 'id', 'aria-label', 'placeholder', 'title', 'data-testid'].map((n) => plain(attrOf(el, n))).join(' | ') + ' | ' + plain(labelText(el));
    if (SECRET_WORDS.test(own)) return true;
    const near = own + ' | ' + plain(textBefore(el));
    if (ORDINARY_CODE.test(own)) return false;
    return CODE.test(own) || CODE_REQUEST.test(near);
  }

  // ── Selectors: id, data-testid, aria-label, then a short path ─

  const esc = (s) => (typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(s) : String(s).replace(/[^a-zA-Z0-9_-]/g, '\\$&'));
  /** Without characters that are invisible or change the direction of text: they would make a label read as another one. */
  const readable = (t) => String(t).replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '');
  const unique = (sel, node) => {
    try { const m = allInPage(sel); return m.length === 1 && m[0] === node; } catch (e) { return false; }
  };
  const unstableId = (id) => !id || id.length > 64 || /\d{4,}/.test(id) || id.indexOf(':') !== -1 || /^[a-f0-9-]{20,}$/i.test(id);

  function anchorFor(node) {
    const id = attrOf(node, 'id');
    if (!unstableId(id)) {
      const s = '#' + esc(id);
      if (unique(s, node)) return s;
    }
    for (const [name, max] of [['data-testid', 64], ['aria-label', 100]]) {
      const v = attrOf(node, name);
      if (!v || v.length > max || /["\\\n\r]|\{\{/.test(v) || v !== readable(v)) continue;
      const s = (name === 'aria-label' ? tagOf(node).toLowerCase() : '') + '[' + name + '="' + v + '"]';
      if (unique(s, node)) return s;
    }
    return null;
  }

  function selectorFor(el) {
    const segs = [];
    let anchor = null;
    let node = el;
    for (let depth = 0; node && depth <= MAX_DEPTH; depth++) {
      anchor = anchorFor(node);
      if (anchor) break;
      const tag = tagOf(node).toLowerCase();
      const parent = parentOf(node);
      if (tag === 'body') { anchor = 'body'; break; }
      if (tag === 'html' || !/^[a-z][a-z0-9-]*$/.test(tag) || !parent) break;
      const same = Array.from(childrenOf(parent)).filter((c) => tagNameOf(c) === tagNameOf(node));
      segs.unshift(tag + ':nth-of-type(' + (same.indexOf(node) + 1) + ')');
      node = parent;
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

  const tagOf = (el) => String(tagNameOf(el)).toUpperCase();
  const NOT_TYPED = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file', 'hidden', 'color', 'range']);
  /** For fields and buttons only: a form's own fields could stand in for its `type`. */
  const typeOf = (el) => String(el.type || 'text').toLowerCase();
  const isTextField = (el) => tagOf(el) === 'TEXTAREA' || (tagOf(el) === 'INPUT' && !NOT_TYPED.has(typeOf(el)));

  /** The step for a field whose value was changed, or null when it cannot be pointed at. */
  function fieldStep(el) {
    const selector = selectorFor(el);
    if (!selector) return null;
    const step = { type: tagOf(el) === 'SELECT' ? 'select' : 'fill', selector };
    if (isEditable(el) && !isTextField(el) && tagOf(el) !== 'SELECT') return step; // rich text: the person adds the text later
    if (isSensitiveField(el)) return step;
    const value = String(el.value == null ? '' : el.value);
    if (value.length <= MAX_VALUE && !containsCard(value)) step.value = value;
    return step;
  }

  let dirty = null; // a field typed in, not yet reported

  function report(el) {
    if (dirty === el) dirty = null;
    let step = null;
    try { step = fieldStep(el); } catch (e) { /* counted below */ }
    if (step) tell('step', { step }); else skipped();
  }

  const pathOf = (ev) => (typeof ev.composedPath === 'function' ? ev.composedPath() : []);
  const real = (ev) => on && ev.isTrusted === true && isElement(ev.target) && ev.target !== host && !pathOf(ev).includes(host);
  /** Inside a web component's shadow tree: no document selector reaches it. */
  const inShadow = (ev) => { const p = pathOf(ev); return p.length > 0 && p[0] !== ev.target; };
  const editableRoot = (el) => { let n = el; while (parentOf(n) && isEditable(parentOf(n))) n = parentOf(n); return n; };
  const fieldOf = (el) => (isTextField(el) ? el : isEditable(el) ? editableRoot(el) : null);

  // A page can put text in a field in a way that looks like typing (document.execCommand). So a field counts only after the person
  // pressed a key that writes, pasted, dropped or composed text in it.
  const written = new WeakSet();
  const unwritten = new WeakSet(); // counted once as not recorded

  function onWrite(ev) {
    if (!real(ev)) return;
    if (ev.type === 'keydown' && ((ev.ctrlKey && !ev.altKey) || ev.metaKey || !(ev.key.length === 1 || /^(Backspace|Delete|Process|Unidentified|Dead)$/.test(ev.key)))) return;
    const field = fieldOf(ev.target);
    if (field) written.add(field);
  }
  function countOnce(field) {
    if (!unwritten.has(field)) { unwritten.add(field); skipped(); }
  }
  /** Did the person write in this field? A date or number can also be picked with the mouse, which gives an event without a kind. */
  function byPerson(ev, field) {
    if (!written.has(field) && !ev.inputType && tagOf(field) === 'INPUT' && /^(date|datetime-local|month|week|time|number)$/.test(typeOf(field))) written.add(field);
    if (written.has(field)) return true;
    countOnce(field); // filled in by the page or by the browser (autofill)
    return false;
  }

  function onFocus(ev) {
    if (on && isElement(ev.target) && tagOf(ev.target) === 'INPUT') rememberPasswords();
  }

  function onInput(ev) {
    if (!real(ev)) return;
    const el = ev.target;
    if (inShadow(ev)) { countOnce(pathOf(ev)[0]); return; }
    if (tagOf(el) === 'INPUT' && typeOf(el) === 'password') rememberPassword(el);
    const field = fieldOf(el);
    if (!field || !byPerson(ev, field)) return;
    if (el === entered) entered = null;
    dirty = field;
  }

  // Enter in a one-line field usually sends it, and a page may empty the field right then: the text is reported first. The key
  // itself is no step a workflow has. Where the browser answers it with a click on the form's submit button, that click is
  // recorded; otherwise the action is counted as not recorded, so the person knows that one is missing.
  const ENTER_CLICK_MS = 300;
  let entered = null; // the field Enter was pressed in, until it is typed in again
  let enterTimer = null;

  function submitButton(form) {
    const all = form ? Array.from(allIn(form, 'button, input')) : [];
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
    if (tagOf(ev.target) === 'SELECT' || (isTextField(ev.target) && written.has(ev.target))) report(ev.target);
  }

  function onFocusOut(ev) {
    if (!real(ev) || !dirty) return;
    if (isEditable(dirty) && !isTextField(dirty) && editableRoot(ev.target) === dirty) report(dirty);
  }

  /** Tabbing or clicking into a frame: what is done in there is not seen, so that is counted once per visit. */
  function onBlur(ev) {
    if (!on || ev.isTrusted !== true || ev.target !== window) return;
    setTimeout(() => {
      const el = on ? getter(Document, 'activeElement')(document) : null;
      if (el && /^I?FRAME$/.test(tagOf(el))) skipped();
    }, 0);
  }

  // On-screen PIN pads: neither the digit nor a selector that tells it may be noted.
  const KEY_LABEL = /^(?:(?:digit|number|key|num|zahl|ziffer|taste|chiffre|touche|numero|cifra|tecla|tasto)\s*)?(?:\p{Nd}|zero|one|two|three|four|five|six|seven|eight|nine)(?:\s*(?:\+|abc|def|ghi|jkl|mno|pqrs?|prs|tuv|wxyz?|wxy|oper))?$/iu;
  const KEY_IMAGE = /(?:^|[^\d])\d(?:@\dx)?\.(?:png|svg|gif|jpe?g|webp|avif)(?:$|[?#])/i;
  const KEY_NAME = /(?:^|[^a-z])(?:digit|key|keypad|pin|pinpad|num|numpad|number|btn|button|k|n|d)[-_ ]?\d$|^\d$/i;
  const flat = (t) => readable(t).replace(/\s+/g, ' ').trim();
  const isButton = (el) => tagOf(el) === 'INPUT' && /^(button|submit|reset|image)$/.test(typeOf(el));
  const PAD_CONTROLS = 'button, input[type="button" i], input[type="submit" i], input[type="image" i], [role="button"], a, li, td, img';

  /** What a control says: its text, or else its labels. */
  function captions(el) {
    const own = flat(isButton(el) ? String(el.value || '') : textOf(el).slice(0, 300));
    const out = [own, attrOf(el, 'aria-label'), attrOf(el, 'title'), attrOf(el, 'alt')];
    if (tagOf(el) === 'INPUT') out.push(labelText(el));
    for (const x of Array.from(allIn(el, 'img, svg, [aria-label], [title]')).slice(0, 5)) out.push(attrOf(x, 'alt'), attrOf(x, 'aria-label'), attrOf(x, 'title'));
    return out.map(flat).filter(Boolean);
  }
  function isDigitKey(el) {
    const said = captions(el);
    if (said.some((t) => KEY_LABEL.test(t))) return true;
    if (said.length) return false;
    // Nothing readable on it: a picture. Its file name or its own names can tell.
    if ([el].concat(Array.from(allIn(el, 'img, input, use')).slice(0, 3)).some((x) => ['src', 'href', 'xlink:href'].some((n) => KEY_IMAGE.test(attrOf(x, n))))) return true;
    return ['id', 'name', 'class', 'data-testid', 'data-value', 'data-key', 'data-digit', 'data-num', 'data-number', 'value'].some((n) => attrOf(el, n).split(/\s+/).some((v) => KEY_NAME.test(v)));
  }
  function isPinKey(el) {
    for (let n = el, i = 0; n && i < 3 && !/^(BODY|HTML|FORM|TABLE|TR|UL|OL)$/.test(tagOf(n)); i++, n = parentOf(n)) {
      if (isDigitKey(n)) return true;
    }
    if (captions(el).length) return false;
    // One of ten or more pictures without a name: a pad drawn as images.
    for (let n = parentOf(el), i = 0; n && i < 4 && tagOf(n) !== 'BODY'; i++, n = parentOf(n)) {
      const blank = Array.from(allIn(n, PAD_CONTROLS)).slice(0, 200).filter((c) => !captions(c).length && !allIn(c, PAD_CONTROLS).length);
      if (blank.length >= 10) return true;
    }
    return false;
  }

  const CLICKABLE = 'a[href], button, summary, input, label, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="checkbox"], [role="radio"], [role="switch"], [role="option"]';

  function onClick(ev) {
    if (!real(ev)) return;
    rememberPasswords(); // before the page's own handler can replace one
    clearTimeout(enterTimer); // the click an Enter led to
    enterTimer = null;
    if (inShadow(ev)) { skipped(); return; }
    const el = closest(ev.target, CLICKABLE) || ev.target;
    if (isTextField(el) || tagOf(el) === 'SELECT' || tagOf(el) === 'OPTION' || isEditable(el)) return; // only moves the focus
    if (tagOf(el) === 'INPUT' && typeOf(el) === 'file') { skipped(); return; }
    if (tagOf(el) === 'INPUT' && (typeOf(el) === 'color' || typeOf(el) === 'range')) return;
    if (tagOf(el) === 'LABEL' && el.control) return; // the browser clicks the labelled control next
    if (isPinKey(el) || (el !== ev.target && isPinKey(ev.target))) { skipped(); return; }
    const label = flat(textOf(el));
    if (dirty) report(dirty); // typed text comes before the click that uses it
    const selector = selectorFor(el);
    if (selector) { tell('step', { step: { type: 'click', selector } }); return; }
    const named = /^(A|BUTTON|SUMMARY)$/.test(tagOf(el)) && label && label.length <= MAX_TEXT;
    if (named) tell('step', { step: { type: 'click', text: label } }); else skipped();
  }

  /** A page brought back by the Back button resumes with this script still in it: report it, which also asks whether the recording is still on. */
  function onPageShow(ev) { if (on && ev.persisted === true) tell('back'); }

  /** An action that cannot be turned into a step is counted, never lost silently. */
  const counted = (fn) => (ev) => { try { fn(ev); } catch (e) { if (on && ev.isTrusted === true) skipped(); } };
  const LISTENERS = [
    ['focusin', onFocus], ['keydown', onWrite], ['paste', onWrite], ['drop', onWrite], ['compositionstart', onWrite], ['input', onInput], ['change', onChange], ['focusout', onFocusOut],
    ['keydown', onKeyDown], ['click', onClick], ['blur', onBlur], ['pageshow', onPageShow],
  ].map(([type, fn]) => [type, counted(fn)]);

  // ── The indicator ─────────────────────────────────────────────

  const HOST_STYLE = 'all: initial !important; position: fixed !important; top: 12px !important; right: 12px !important; z-index: 2147483647 !important; display: block !important; visibility: visible !important; opacity: 1 !important; pointer-events: auto !important;';
  let host = null;
  let box = null; // in the closed shadow root
  let guard = null;
  let watcher = null;
  const PLACE_EVENTS = ['toggle', 'close', 'fullscreenchange'];

  // The notice is a popover, so it is in the browser's top layer, above everything the page draws. A dialog or full screen that
  // opens later goes above it, and both also switch off everything outside themselves, so then the notice is raised again and, if
  // that is not enough, put inside that dialog or full-screen element. A video or frame in full screen has no inside.

  const elementAt = (x, y) => {
    let n = method(Document, 'elementFromPoint')(document, x, y);
    for (let i = 0; n && n !== host && i < 20; i++) {
      const inner = getter(Element, 'shadowRoot')(n);
      const next = inner && inner.elementFromPoint(x, y);
      if (!next || next === n) break;
      n = next;
    }
    return n;
  };
  /** The modal dialog that `n` is in, also from inside a web component. */
  function modalOver(n) {
    for (let i = 0; n && i < 20; i++) {
      const dialog = closest(n, 'dialog:modal');
      if (dialog) return dialog;
      n = method(Node, 'getRootNode')(n).host;
    }
    return null;
  }
  const middle = () => { const r = box.getBoundingClientRect(); return r.width > 0 ? [r.left + r.width / 2, r.top + r.height / 2] : null; };
  function visible() {
    const at = middle();
    if (!at) return false;
    const n = elementAt(at[0], at[1]);
    return n === host || !n; // nothing at all: outside a very small window
  }
  function raise() {
    if (typeof box.showPopover !== 'function') return;
    try { if (box.matches(':popover-open')) box.hidePopover(); box.showPopover(); } catch (e) { /* its place is not rendered */ }
  }
  function putIn(parent) { method(Node, 'appendChild')(parent, host); raise(); return visible(); }
  function place() {
    if (!on || !host) return;
    if (!getter(Node, 'isConnected')(host)) putIn(pageRoot());
    if (visible()) return;
    raise();
    if (visible()) return;
    const at = middle() || [window.innerWidth / 2, window.innerHeight / 2];
    const under = elementAt(at[0], at[1]);
    for (const over of [under !== host && modalOver(under), getter(Document, 'fullscreenElement')(document)]) {
      if (over && over !== parentOf(host) && !/^(VIDEO|I?FRAME|IMG|CANVAS|OBJECT|EMBED)$/.test(tagOf(over)) && putIn(over)) return;
    }
    if (parentOf(host) !== pageRoot()) putIn(pageRoot());
  }

  function showIndicator() {
    host = create('div');
    host.setAttribute('style', HOST_STYLE);
    const root = host.attachShadow({ mode: 'closed' });
    box = create('div');
    box.setAttribute('role', 'status');
    box.setAttribute('popover', 'manual');
    box.setAttribute('style', 'position:fixed;inset:12px 12px auto auto;margin:0;width:max-content;height:auto;max-width:calc(100vw - 24px);box-sizing:border-box;overflow:visible;display:flex;gap:10px;align-items:center;font:14px/1.4 system-ui,sans-serif;background:#7f1d1d;color:#fff;border:2px solid #fff;border-radius:8px;padding:8px 12px;box-shadow:0 2px 10px rgba(0,0,0,.4)');
    const text = create('span');
    text.textContent = 'Clawser is recording what you do on this page';
    const stop = create('button');
    stop.setAttribute('type', 'button');
    stop.setAttribute('style', 'font:inherit;font-weight:600;background:#fff;color:#7f1d1d;border:0;border-radius:6px;padding:6px 10px;cursor:pointer');
    stop.textContent = 'Stop recording';
    stop.addEventListener('click', (ev) => { if (ev.isTrusted === true) stopHere(); });
    box.appendChild(text);
    box.appendChild(stop);
    root.appendChild(box);
    putIn(pageRoot());
    for (const type of PLACE_EVENTS) window.addEventListener(type, place, true);
    if (typeof MutationObserver === 'function') {
      watcher = new MutationObserver(place);
      watcher.observe(pageRoot(), { subtree: true, attributes: true, attributeFilter: ['open'] });
    }
    // A page that removes, moves or restyles the indicator gets it back.
    guard = setInterval(() => {
      if (!on) return;
      if (host.getAttribute('style') !== HOST_STYLE) host.setAttribute('style', HOST_STYLE);
      if (host.getAttribute('hidden') !== null) host.removeAttribute('hidden');
      place();
    }, 1000);
  }

  /** Text typed but not yet reported: its step, or that it cannot be one. */
  function takePending() {
    const el = dirty;
    dirty = null;
    if (!el) return {};
    let step = null;
    try { step = fieldStep(el); } catch (e) { /* counted below */ }
    return step ? { step } : { skipped: true };
  }

  function teardown() {
    if (!on) return {};
    const pending = takePending();
    on = false;
    for (const [type, fn] of LISTENERS) window.removeEventListener(type, fn, true);
    for (const type of PLACE_EVENTS) window.removeEventListener(type, place, true);
    if (watcher) watcher.disconnect();
    clearInterval(guard);
    clearTimeout(enterTimer);
    try { if (host) method(Element, 'remove')(host); } catch (e) { /* already gone */ }
    host = null;
    box = null;
    window.__clawserRecorder = false; // a later recording on this page may start again
    try { chrome.runtime.onMessage.removeListener(onMessage); } catch (e) { /* extension reloaded */ }
    return pending;
  }

  function stopHere() {
    send('stop', teardown());
  }

  function onMessage(msg, sender, sendResponse) {
    if (!msg || msg.type !== REC || (sender && sender.id !== chrome.runtime.id)) return false;
    if (msg.action === 'teardown') sendResponse(teardown());
    if (msg.action === 'ping') sendResponse({ recording: on });
    return false;
  }

  // The background says whether this tab is being recorded; without a yes nothing is listened to.
  chrome.runtime.onMessage.addListener(onMessage);
  return send('hello').then((r) => {
    if (!r || r.recording !== true) { window.__clawserRecorder = false; chrome.runtime.onMessage.removeListener(onMessage); return false; }
    on = true;
    for (const [type, fn] of LISTENERS) window.addEventListener(type, fn, true);
    try { rememberPasswords(); } catch (e) { /* each is remembered when it is used */ }
    showIndicator();
    return true;
  });
})();
