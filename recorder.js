// recorder.js — records what the PERSON does on a page as draft workflow steps.
//
// Injected by background.js (chrome.scripting, isolated world, top frame only) into the one tab the person started a
// recording in, and only while that recording is on. It reports clicks, typed text and select changes to the background,
// which keeps them until the person reviews, sends or discards them in the side panel. It never acts on the page.
//
// - Only real input counts: every handler ignores events the page made itself (`isTrusted` is false). The page cannot
//   reach this script, its messages, or the closed shadow root that holds the indicator and the Stop button.
// - A step for a field says that something was typed or chosen there, not what: the person fills that in later. Only while the
//   switch "Also note what I type" in the side panel is on, which it never is at the start, are values reported too.
// - Even then the value of a password, payment, one-time-code or similar field never leaves this script. Recognising such a field
//   is a best effort, except for password boxes: those are never reported, nor is a later value that contains what was typed in one.
//   For that comparison this script keeps their text in its own memory until the recording ends or the page is left.
// - A page can repeat typed text in names (<button aria-label="Remove ...">). So a selector uses names only on the first page
//   of a recording, and there only names from before anything was typed that is not noted. Otherwise it is made of tags, known types and
//   roles, and positions. On a later page the person may have typed before this script was there.
// - The keys of an on-screen keypad or keyboard are not told apart.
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
  let values = false; // the switch in the side panel
  let salt = null; // of this recording, for the hashes the background keeps
  let strict = false; // something was typed in this recording that is not noted, or this is not its first page

  // ── Reading the page ─────────────────────────────────────────
  // A form's fields, and named elements of the document, hide the built-in properties of the same name: with
  // <input name="id">, form.id is that input. So the built-in ones are used directly.

  const getter = (C, name) => { const { get } = Object.getOwnPropertyDescriptor(C.prototype, name); return (n) => get.call(n); };
  const method = (C, name) => { const fn = C.prototype[name]; return (n, ...args) => fn.apply(n, args); };
  const parentOf = getter(Node, 'parentElement');
  const typeOfNode = getter(Node, 'nodeType');
  const previousOf = getter(Node, 'previousSibling');
  const nextOf = getter(Node, 'nextSibling');
  const isAttached = getter(Node, 'isConnected');
  const rawText = (n) => String(getter(Node, 'textContent')(n) || '');
  const NOT_SHOWN = 'script, style, template, noscript';
  /** The text of a node, without scripts and the like. */
  function textOf(n) {
    let t = rawText(n);
    if (typeOfNode(n) !== 1) return t;
    if (/^(SCRIPT|STYLE|TEMPLATE|NOSCRIPT)$/.test(tagOf(n))) return '';
    for (const x of allIn(n, NOT_SHOWN)) { const own = rawText(x); if (own) t = t.replace(own, () => ' '); }
    return t;
  }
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
    'pass.?(word|code|phrase|wd|nr|no\\b)', '\\b(user|login|my|new|old|confirm)? ?(pass|pw|pwd|psw|pswd|passwd)( ?\\d+)?\\b', '\\b(user|login|my|new|old|sms)? ?pin( ?\\d+)?\\b', 'pin.?(code|number|nr)', 'secret', 'token', 'api.?key', 'private.?key', 'seed.?phrase', 'recovery.?(code|key|phrase)',
    'card.?(number|num|no\\b)', '\\bcc.?(num|number|exp|csc|cvc|cvv)', 'cvc', 'cvv', '\\bcvn', '\\bcid\\b', '\\bsms\\b', 'authenticator', '\\bmpin', '(sms|auth|verify|verif|login|signin|confirm) ?code', 'card (verification|security|validation)', 'verification (value|number)', '\\bdigits? (on|from|at) the (back|front)', '\\bcsc\\b', 'security.?(code|answer)', 'expir(y|ation|e)', '\\bexp\\b', '\\bexp ?(month|year|date|mm|yy)',
    'one.?time', '\\b[th]?otp', 'otp\\b', '\\bmtan', '2fa', 'mfa', 'verification.?code',
    '\\bssn\\b', 'social.?security', 'national.?id', 'tax.?id', 'passport', "driver.?s?.?licen[cs]e", '\\biban\\b', 'account.?(number|num|no\\b)', 'routing.?number', 'sort.?code',
    // Passwords
    'passwor[td]', 'kennwort', 'contrasena', '\\bclave\\b', 'mot de passe', '\\bsenha\\b', 'palavra.?passe', '\\bparola\\b', 'wachtwoord', 'losenord', 'adgangskode', 'passord', 'salasana', '\\bhaslo\\b', '\\bheslo\\b', 'jelszo', '\\bsifre',
    'пароль', 'κωδικο', '密码', '密碼', 'パスワード', '暗証番号', '비밀번호', 'كلمة المرور', 'كلمة السر', 'סיסמ', 'पासवर्ड', 'mật khẩu', 'mat khau', 'kata sandi', '\\bsandi\\b', 'kata laluan', 'hasło', 'kodeord', 'lozinka', '\\bgeslo\\b', 'parool', '\\bparole\\b', 'slaptazodis', 'парола', 'лозинка', 'συνθηματικ', 'รหัส', 'رمز عبور', 'گذرواژه', 'الرقم السري', 'পাসওয়ার্ড', 'கடவுச்சொல்', 'nenosiri', 'contrasenya', 'contrasinal', 'pasahitza', 'lykilord', 'fjalekalim', 'პაროლი', 'գաղտնաբառ', '口令', '비번', 'geheimzahl', 'geheimnummer',
    // Codes
    '(einmal|bestatigungs|sicherheits|verifizierungs|zugangs|freigabe)(code|kennwort|passwort)', 'prufziffer', 'prufnummer', '\\b(m|sms|photo|push|i)? ?tan\\b', 'verificatie', 'verifikation', '(codigo|codice|code) (de |di |d |da )?(verif|segur|secur|sicur|confirm|conferma|acces)', 'kode verifikasi',
    '(code|codigo|codice) (secret|segreto|confident|personal|personnel)', '动态码', '動態碼', 'код(а)? (подтвержд|безопас|из)', 'смс.?код', 'пин.?код', '验证码', '驗證碼', '校验码', '認証コード', '確認コード', '認証番号', '인증', '보안 ?코드', 'رمز التحقق', 'קוד אימות',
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

  const FIELDS = 'input, select, textarea';
  /** The text beside a field: before and after it, up to three levels up, only short texts, and not past another field. */
  function textBeside(el) {
    let t = '';
    for (let n = el, i = 0; n && i < 3 && !/^(BODY|HTML|FORM)$/.test(tagOf(n)); i++, n = parentOf(n)) {
      for (const next of [previousOf, nextOf]) {
        for (let x = next(n), k = 0; x && k < 4; x = next(x), k++) {
          if (typeOfNode(x) === 1 && (closest(x, FIELDS) === x || allIn(x, FIELDS).length)) break;
          const text = typeOfNode(x) === 1 || typeOfNode(x) === 3 ? textOf(x) : '';
          if (text.length <= 200) t += ' ' + text;
        }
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

  // Fields that were a password box at any time while recording. "Show password" turns the box into plain text, or puts a text box
  // in its place, elsewhere, or beside it while the box itself is hidden. So its name, id and place are remembered, and which
  // other fields there were next to it: one that is new after the box went away is taken for its replacement.
  const wasPassword = new WeakSet();
  const passwordKeys = new Set();
  let boxes = new Set(); // on the current address
  let boxAddress = null;
  const wasShown = new WeakSet();
  const knownFields = new WeakSet();
  const address = () => window.location && window.location.pathname;
  const styleOf = (el) => { try { return window.getComputedStyle(el); } catch (e) { return {}; } };
  /** Can the person see it? Not when it has no size, is transparent, or lies outside the page. */
  function isShown(el) {
    const r = method(Element, 'getBoundingClientRect')(el);
    if (!(r.width > 2) || !(r.height > 2) || r.right + (window.scrollX || 0) <= 0 || r.bottom + (window.scrollY || 0) <= 0 || r.left >= window.innerWidth) return false;
    const s = styleOf(el);
    if (/^(inset\(([5-9]\d|100)|circle\(0|polygon\(0(px|%)? 0(px|%)?, 0(px|%)? 0)/.test(String(s.clipPath || '')) || /^rect\((0px,? 0px|1px,? 1px)/.test(String(s.clip || ''))) return false;
    const check = Element.prototype.checkVisibility;
    return typeof check !== 'function' || check.call(el, { opacityProperty: true, visibilityProperty: true });
  }
  /** A text box that shows dots, by its style or by a font made of dots. */
  function isMasked(el) {
    const s = styleOf(el);
    return (!!s.webkitTextSecurity && s.webkitTextSecurity !== 'none') || /text-?security|password|dots?font/i.test(String(s.fontFamily || ''));
  }
  const boxGone = () => Array.from(boxes).some((b) => !isAttached(b));

  function keysOf(el) {
    const keys = ['name', 'id'].filter((n) => attrOf(el, n)).map((n) => n + ':' + attrOf(el, n));
    const selector = selectorFor(el);
    return selector ? keys.concat('at:' + selector) : keys;
  }
  function rememberPassword(el) {
    if (boxAddress !== address()) { boxes = new Set(); boxAddress = address(); }
    if (!wasPassword.has(el)) for (const k of keysOf(el)) passwordKeys.add(k);
    wasPassword.add(el);
    boxes.add(el);
    if (isShown(el)) wasShown.add(el);
  }
  function rememberPasswords() {
    for (const el of allInPage('input[type="password" i]')) rememberPassword(el);
    for (const el of Array.from(allInPage('input, textarea')).slice(0, 300)) if (isTextField(el) && isMasked(el)) rememberPassword(el);
    if (boxes.size && !boxGone()) for (const el of allInPage('input, textarea')) knownFields.add(el);
  }
  function standsInForBox(el) {
    if (!boxes.size || boxAddress !== address()) return false;
    if (boxGone() && !knownFields.has(el)) return true;
    return Array.from(boxes).some((b) => {
      if (b === el || !isAttached(b) || !wasShown.has(b) || isShown(b)) return false;
      const near = parentOf(b) && parentOf(parentOf(b));
      return !!near && Array.from(allIn(near, 'input, textarea')).includes(el);
    });
  }
  function isPasswordField(el) {
    if (attrOf(el, 'type').toLowerCase() === 'password' || (tagOf(el) === 'INPUT' && typeOf(el) === 'password') || isMasked(el)) { rememberPassword(el); return true; }
    return wasPassword.has(el) || (passwordKeys.size > 0 && keysOf(el).some((k) => passwordKeys.has(k))) || standsInForBox(el);
  }

  // What was typed in password boxes stays in this script, to leave out later values that contain it. For the pages after this one
  // the background gets only a salted hash and the length. The hash is made here, in one go: a page can be gone the next moment, and
  // crypto.subtle is asynchronous and missing on plain http.
  const secrets = new Set();
  let draft = ''; // being typed
  function addSecret(v) {
    if (!v || secrets.has(v)) return;
    secrets.add(v);
    if (on && salt) tell('secret', { length: v.length, hash: sha256(salt + ':' + v) });
  }
  function noteSecret(el, final) {
    const v = String(el.value == null ? '' : el.value).toLowerCase().slice(0, 200);
    if (v && !v.startsWith(draft) && !draft.startsWith(v)) { addSecret(draft); draft = v; } else if (v.length > draft.length) draft = v;
    if (final) { addSecret(draft); addSecret(v); draft = ''; }
  }
  function sha256(text) {
    const bytes = Array.from(new TextEncoder().encode(text));
    const bits = bytes.length * 8;
    bytes.push(0x80);
    while (bytes.length % 64 !== 56) bytes.push(0);
    for (let i = 7; i >= 0; i--) bytes.push(i > 3 ? 0 : (bits >>> (i * 8)) & 255);
    const h = []; const k = []; // the first 32 bits of the fractional parts of the square and cube roots of the first 64 primes
    const part = (x) => ((x - Math.floor(x)) * 0x100000000) | 0;
    for (let n = 2; k.length < 64; n++) {
      let prime = true;
      for (let d = 2; d * d <= n; d++) if (n % d === 0) { prime = false; break; }
      if (prime) { if (h.length < 8) h.push(part(Math.sqrt(n))); k.push(part(Math.cbrt(n))); }
    }
    const rot = (x, n) => (x >>> n) | (x << (32 - n));
    for (let at = 0; at < bytes.length; at += 64) {
      const w = [];
      for (let i = 0; i < 64; i++) {
        if (i < 16) { const j = at + i * 4; w.push((bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3]); continue; }
        const a = w[i - 15]; const b = w[i - 2];
        w.push((w[i - 16] + (rot(a, 7) ^ rot(a, 18) ^ (a >>> 3)) + w[i - 7] + (rot(b, 17) ^ rot(b, 19) ^ (b >>> 10))) | 0);
      }
      let [a, b, c, d, e, f, g, l] = h;
      for (let i = 0; i < 64; i++) {
        const t1 = (l + (rot(e, 6) ^ rot(e, 11) ^ rot(e, 25)) + ((e & f) ^ (~e & g)) + k[i] + w[i]) | 0;
        const t2 = ((rot(a, 2) ^ rot(a, 13) ^ rot(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
        l = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      [a, b, c, d, e, f, g, l].forEach((x, i) => { h[i] = (h[i] + x) | 0; });
    }
    return h.map((x) => (x >>> 0).toString(16).padStart(8, '0')).join('');
  }
  /** Very short ones would match nearly everything, so those count only as the whole value. */
  const hasSecret = (value) => { const t = String(value).toLowerCase(); return [draft, ...secrets].some((s) => s && (s.length >= 3 ? t.includes(s) : t === s)); };

  function isSensitiveField(el) {
    if (isPasswordField(el)) return true;
    if (SECRET_AUTOCOMPLETE.test(attrOf(el, 'autocomplete').toLowerCase())) return true;
    if (Number(attrOf(el, 'maxlength')) === 1) return true; // one box per digit: a code
    const label = ['aria-label', 'placeholder', 'title'].map((n) => plain(attrOf(el, n))).join(' | ') + ' | ' + plain(labelText(el));
    const own = ['name', 'id', 'data-testid'].map((n) => plain(attrOf(el, n))).join(' | ') + ' | ' + label;
    if (SECRET_WORDS.test(own)) return true;
    const beside = plain(textBeside(el));
    const unlabelled = !/[\p{L}\p{N}]/u.test(label);
    if (unlabelled && SECRET_WORDS.test(beside)) return true;
    const said = unlabelled ? own + ' | ' + beside : own;
    if (ORDINARY_CODE.test(said)) return false;
    return CODE.test(said) || CODE_REQUEST.test(own + ' | ' + beside);
  }

  // ── Selectors: id, data-testid, aria-label, then a short path ─

  const esc = (s) => (typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(s) : String(s).replace(/[^a-zA-Z0-9_-]/g, '\\$&'));
  /** Without characters that are invisible or change the direction of text: they would make a label read as another one. */
  const readable = (t) => String(t).replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '');
  const unique = (sel, node) => {
    try { const m = allInPage(sel); return m.length === 1 && m[0] === node; } catch (e) { return false; }
  };
  // Text that was left out of a step with the switch on: names on this page that contain it are passed over too.
  const typed = [];
  function rememberTyped(value) {
    const v = flat(value).toLowerCase().slice(0, 200);
    if (v.length >= 3 && !typed.includes(v)) typed.push(v);
    if (typed.length > 50) typed.shift();
  }
  /** A word that looks like a code, number or token and not like a name: "4f9a2c81", "AB12CD", "20481234". Same in background.js. */
  function codeWord(w) {
    if (/^v\d+[a-z]*\d*$/i.test(w)) return false; // v2, v1beta1
    const count = (re) => (w.match(re) || []).length;
    if (count(/\p{Nd}/gu) >= 5 || (w.length >= 32 && /^[a-z0-9]+$/i.test(w))) return true;
    if (w.length >= 6 && count(/\p{Nd}/gu) >= 2 && count(/\p{L}(?=\p{Nd})|\p{Nd}(?=\p{L})/gu) >= 2) return true;
    return w.length >= 16 && count(/[a-z](?=[A-Z])|[A-Z](?=[a-z])/g) >= 6;
  }
  /** A name that may not be shown in a step: it has a long number, a code, an e-mail address or something the person typed in it. */
  function isPrivateName(t) {
    const s = String(t).normalize('NFKC');
    if (/\p{Nd}(?:[\s.\-\u2010-\u2015_/·]{0,3}\p{Nd}){3,}|[^\s@]@[^\s@]/u.test(s) || (s.match(/[\p{L}\p{N}]+/gu) || []).some(codeWord)) return true;
    return hasSecret(s) || typed.some((v) => flat(s).toLowerCase().includes(v));
  }
  // Names that were on this page before anything was typed in this recording cannot repeat it.
  const NAMES = ['id', 'data-testid', 'aria-label'];
  const namesBefore = new Set();
  function rememberNames() {
    watchFrames();
    if (strict || dirty) return; // the text being typed is reported first
    for (const n of allInPage('[id], [data-testid], [aria-label]')) for (const name of NAMES) { const v = attrOf(n, name); if (v && v.length <= 100) namesBefore.add(v); }
  }
  /** Something is typed, or may have been: said before the page can do anything with it. With the switch on only when it is left out. */
  function typing(leftOut) {
    if (strict || (values && !leftOut)) return;
    strict = true;
    tell('typed');
  }
  // What is typed in a frame is not seen here, only that a frame has the focus.
  const shadowOf = (el) => { try { return chrome.dom.openOrClosedShadowRoot(el); } catch (e) { try { return getter(Element, 'shadowRoot')(el); } catch (x) { return null; } } };
  function inFrame() {
    let el = getter(Document, 'activeElement')(document);
    for (let i = 0; el && i < 20; i++) {
      if (/^(I?FRAME|FENCEDFRAME|OBJECT|EMBED)$/.test(tagOf(el))) return true;
      const root = shadowOf(el);
      el = root && root.activeElement;
    }
    return false;
  }
  function watchFrames() { if (on && !strict && inFrame()) typing(true); }
  /** Was something typed or chosen on this page before the recording? Also when there is too much on the page to tell. */
  function filledBefore() {
    let left = 20000;
    const look = (all) => {
      for (const n of all) {
        if (--left < 0) return true;
        const tag = tagOf(n);
        if (isTextField(n) && String(n.value == null ? '' : n.value) !== (tag === 'TEXTAREA' ? rawText(n) : attrOf(n, 'value'))) return true;
        if (tag === 'INPUT' && typeOf(n) === 'file' && n.files && n.files.length) return true;
        if (tag === 'SELECT') {
          const options = Array.from(n.options || []);
          if (options.some((o) => o.defaultSelected) ? options.some((o) => o.selected !== o.defaultSelected) : options.some((o, i) => o.selected && (i > 0 || n.multiple))) return true;
        }
        if (isEditable(n) && rawText(n).trim()) return true;
        const root = shadowOf(n);
        if (root && look(root.querySelectorAll('*'))) return true;
      }
      return false;
    };
    return look(allInPage('*'));
  }
  const mayShow = (name) => !strict || namesBefore.has(name);
  const unstableId = (id) => !id || id.length > 64 || /\d{4,}/.test(id) || id.indexOf(':') !== -1 || /^[a-f0-9-]{20,}$/i.test(id);

  function anchorFor(node) {
    const id = attrOf(node, 'id');
    if (!unstableId(id) && mayShow(id) && !isPrivateName(id)) {
      const s = '#' + esc(id);
      if (unique(s, node)) return s;
    }
    for (const [name, max] of [['data-testid', 64], ['aria-label', 100]]) {
      const v = attrOf(node, name);
      if (!v || v.length > max || /["\\\n\r]|\{\{/.test(v) || v !== readable(v) || !mayShow(v) || isPrivateName(v)) continue;
      const s = (name === 'aria-label' ? tagOf(node).toLowerCase() : '') + '[' + name + '="' + v + '"]';
      if (unique(s, node)) return s;
    }
    return null;
  }

  // A page can make up tags, types and roles as well, so only the known ones are used where names are not.
  const KNOWN_TAG = /^(a|abbr|address|article|aside|audio|b|body|button|canvas|caption|cite|code|dd|details|dialog|div|dl|dt|em|embed|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|i|iframe|img|input|label|legend|li|main|menu|nav|object|ol|optgroup|option|output|p|picture|pre|progress|section|select|small|span|strong|sub|summary|sup|svg|table|tbody|td|textarea|tfoot|th|thead|tr|u|ul|video)$/;
  const KNOWN_TYPE = /^(button|checkbox|color|date|datetime-local|email|file|image|month|number|password|radio|range|reset|search|submit|tel|text|time|url|week)$/;
  const KNOWN_ROLE = /^(alert|alertdialog|banner|button|cell|checkbox|combobox|complementary|contentinfo|dialog|form|grid|gridcell|group|heading|img|link|list|listbox|listitem|main|menu|menubar|menuitem|menuitemcheckbox|menuitemradio|navigation|option|radio|radiogroup|region|row|search|searchbox|slider|spinbutton|switch|tab|table|tablist|tabpanel|textbox|toolbar|tree|treeitem)$/;

  /** A node by its tag and its position in its parent. */
  function segment(node, parent) {
    const tag = tagOf(node).toLowerCase();
    const all = Array.from(childrenOf(parent));
    if (strict && !KNOWN_TAG.test(tag)) return ':nth-child(' + (all.indexOf(node) + 1) + ')';
    if (!/^[a-z][a-z0-9-]*$/.test(tag)) return null;
    return tag + ':nth-of-type(' + (all.filter((c) => tagNameOf(c) === tagNameOf(node)).indexOf(node) + 1) + ')';
  }

  function selectorFor(el) {
    const segs = [];
    let anchor = null;
    let node = el;
    for (let depth = 0; node && depth <= MAX_DEPTH; depth++) {
      anchor = anchorFor(node);
      if (anchor) break;
      const parent = parentOf(node);
      if (tagOf(node) === 'BODY') { anchor = 'body'; break; }
      const seg = tagOf(node) !== 'HTML' && parent ? segment(node, parent) : null;
      if (!seg) break;
      segs.unshift(seg);
      node = parent;
    }
    const s = anchor && [anchor].concat(segs).join(' > ');
    if (s && s.length <= MAX_SELECTOR && unique(s, el)) return s;
    return strict ? structureFor(el) : null;
  }

  /** The shortest selector made of known tags, types and roles, and positions. */
  function structureFor(el) {
    const tag = tagOf(el).toLowerCase();
    const type = attrOf(el, 'type').toLowerCase();
    const role = attrOf(el, 'role').toLowerCase();
    if (KNOWN_TAG.test(tag)) {
      const kind = tag + (KNOWN_TYPE.test(type) ? '[type="' + type + '"]' : '') + (KNOWN_ROLE.test(role) ? '[role="' + role + '"]' : '');
      if (unique(kind, el)) return kind;
    }
    let s = '';
    for (let node = el, parent = parentOf(el); parent; node = parent, parent = parentOf(node)) {
      if (tagOf(node) === 'BODY') { s = 'body > ' + s; break; }
      const seg = segment(node, parent);
      s = seg + (s && ' > ' + s);
      if (!seg || s.length > MAX_SELECTOR) return null;
      if (unique(s, el)) return s;
    }
    return s && s.length <= MAX_SELECTOR && unique(s, el) ? s : null;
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

  const fieldSelectors = new WeakMap(); // the first one: what is typed later can change which names may be shown
  const typedWhileOff = new WeakSet(); // fields with text from before the switch was turned on

  /** The step for a field whose value was changed, or null when it cannot be pointed at. */
  function fieldStep(el) {
    let selector = fieldSelectors.get(el);
    if (!selector || !unique(selector, el)) selector = selectorFor(el);
    if (!selector) return null;
    fieldSelectors.set(el, selector);
    const step = { type: tagOf(el) === 'SELECT' ? 'select' : 'fill', selector };
    if (isEditable(el) && !isTextField(el) && tagOf(el) !== 'SELECT') { rememberTyped(rawText(el)); typing(true); return step; } // rich text: never with its text
    if (isPasswordField(el)) { noteSecret(el, true); typing(true); return step; }
    const value = String(el.value == null ? '' : el.value);
    if (values && !typedWhileOff.has(el) && !isSensitiveField(el) && value.length <= MAX_VALUE && !containsCard(value) && !hasSecret(value)) step.value = value;
    else if (value) {
      rememberTyped(value);
      typing(true);
      if (isPrivateName(selector)) { // the page put it in the field's own name
        fieldSelectors.delete(el);
        step.selector = selectorFor(el);
        if (!step.selector) return null;
      }
    }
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
    const field = fieldOf(ev.target);
    if (ev.type === 'keydown' && ((ev.ctrlKey && !ev.altKey) || ev.metaKey || !(ev.key.length === 1 || /^(Backspace|Delete|Process|Unidentified|Dead)$/.test(ev.key)))) return;
    if (field || inShadow(ev) || ev.key !== ' ') typing(!!field && (!isTextField(field) || isSensitiveField(field))); // a page can also take keys without a field
    if (field) written.add(field);
  }
  function countOnce(field) {
    if (!unwritten.has(field)) { unwritten.add(field); typing(true); skipped(); }
  }
  /** Did the person write in this field? A date or number can also be picked with the mouse, which gives an event without a kind. */
  function byPerson(ev, field) {
    if (!written.has(field) && !ev.inputType && tagOf(field) === 'INPUT' && /^(date|datetime-local|month|week|time|number)$/.test(typeOf(field))) written.add(field);
    if (written.has(field)) return true;
    countOnce(field); // filled in by the page or by the browser (autofill)
    return false;
  }

  function onFocus(ev) {
    if (!on || !isElement(ev.target)) return;
    rememberNames();
    if (tagOf(ev.target) === 'INPUT') rememberPasswords();
  }

  /** A box to tick has no text. */
  const isTick = (el) => isElement(el) && tagOf(el) === 'INPUT' && /^(checkbox|radio)$/.test(typeOf(el));

  function onInput(ev) {
    if (!real(ev)) return;
    if (!isTick(pathOf(ev)[0] || ev.target)) typing(); // also when the browser or a page function filled it in
    const el = ev.target;
    if (inShadow(ev)) {
      const inner = pathOf(ev)[0];
      if (isElement(inner) && tagOf(inner) === 'INPUT' && typeOf(inner) === 'password') noteSecret(inner);
      countOnce(inner);
      return;
    }
    const field = fieldOf(el);
    if (field && isTextField(field) && isPasswordField(field)) noteSecret(field);
    if (field && !strict && (!isTextField(field) || isSensitiveField(field))) typing(true); // now: the page can change its address with each key
    if (!field || !byPerson(ev, field)) return;
    if (!values) typedWhileOff.add(field); else if (field.value === '') typedWhileOff.delete(field);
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
    if (inShadow(ev)) { if (!isTick(pathOf(ev)[0])) typing(true); skipped(); return; }
    if (tagOf(ev.target) === 'SELECT' || isTextField(ev.target)) typing();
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
    watchFrames();
    setTimeout(() => {
      const el = on ? getter(Document, 'activeElement')(document) : null;
      if (el && /^I?FRAME$/.test(tagOf(el))) { typing(true); skipped(); }
    }, 0);
  }

  // Keypads and keyboards on the page: a step may say that keys were pressed, but not which, nor point at one of them.
  const KEY_WORDS = new Set(('press push tap type enter dial digit number numeric num no nr key keypad button letter character pin the '
    + 'taste ziffer zahl nummer buchstabe drucke drucken druck wahle wahlen touche chiffre numero lettre appuyez appuyer tapez sur la le '
    + 'tecla cifra digito letra pulse pulsa presione presiona oprima marque marcar el tasto premi premere lettera pressione aperte prima '
    + 'toets cijfer letter druk op knop tast ciffer siffra tal tryk trykk tryck pa knapp numer cyfra klawisz przycisk litera nacisnij '
    + 'klavesa cislo cislice stisknete tus rakam basin цифра число кнопка клавиша буква нажмите 数字 键 数字键 按 按键 キー 数字キー を押す 숫자 버튼 번').split(' '));
  const KEY_LETTERS = /^(?:abc|def|ghi|jkl|mno|pqrs?|prs|tuv|wxyz?|wxy|oper)$/;
  const ONE_KEY = /^(?:\p{Nd}|\p{L}|zero|one|two|three|four|five|six|seven|eight|nine|null|eins|zwei|drei|vier|funf|sechs|sieben|acht|neun|un|deux|trois|quatre|cinq|sept|huit|neuf|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve)$/u;
  const wordsOf = (t) => plain(t).replace(/(\p{Nd})(?=\p{L})|(\p{L})(?=\p{Nd})/gu, '$& ').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  /** "5", "2 ABC", "Press 5", "5, JKL", "Key A": one digit or letter, and words that only say that it is a key. */
  function isKeyLabel(t) {
    if (t.length > 60 || /[^\p{L}\p{M}\p{N}\s,.;:()'"\-+*#/_[\]]/u.test(t)) return false; // "5 €" is no key
    const left = wordsOf(t).filter((w) => !KEY_WORDS.has(w) && !KEY_LETTERS.test(w));
    return left.length === 1 && ONE_KEY.test(left[0]);
  }
  /** The single digits in a label, also one in a language that is not in the list above. None if there is a longer number. */
  function digitsIn(t) {
    const numbers = wordsOf(t).filter((w) => /\p{Nd}/u.test(w));
    return numbers.every((w) => /^\p{Nd}$/u.test(w)) ? numbers : [];
  }
  /** One digit or letter and nothing else: a key, unless it is clearly something else. */
  const isBare = (t) => wordsOf(t).length === 1 && /^(\p{Nd}|\p{L})$/u.test(wordsOf(t)[0]);
  const PAD_NAME = /(key|num|pin|dial|number)[ ]?(pad|board|code)|\b(digit|key|keys|pin|osk)\b/;
  const calledPad = (n) => PAD_NAME.test(plain(['id', 'class', 'name', 'data-testid', 'aria-label'].map((a) => attrOf(n, a)).join(' | ')));
  const isBigNumber = (t) => /^\d{2,}$/.test(plain(t).trim()) && !/^0+$/.test(t);
  /** What is written on the controls in `n`, and on everything in it that has nothing further inside. Of <body> only what is directly in it. */
  function labelsIn(n) {
    const all = tagOf(n) === 'BODY' ? Array.from(childrenOf(n)) : Array.from(allIn(n, '*'));
    const controls = new Set(tagOf(n) === 'BODY' ? all : Array.from(allIn(n, PAD_CONTROLS)));
    return all.slice(0, 600).filter((c) => controls.has(c) || !childrenOf(c).length).flatMap(captions);
  }
  const around = (el, max) => { const out = []; for (let n = parentOf(el), i = 0; n && i < max && tagOf(n) !== 'HTML'; i++, n = parentOf(n)) out.push(n); return out; };
  /** Four digits or five letters of their own near it: a pad or keyboard. */
  const amongKeys = (el) => around(el, 6).some((n) => {
    const bare = new Set(labelsIn(n).filter(isBare).map((t) => wordsOf(t)[0]));
    const digits = Array.from(bare).filter((t) => /\p{Nd}/u.test(t)).length;
    return digits >= 4 || bare.size - digits >= 5;
  });
  /** Nine or more digits together, also two on one key. Not a calendar or a list of pages: those have larger numbers of their own. */
  const inPad = (el) => around(el, 6).some((n) => {
    const labels = labelsIn(n);
    return new Set(labels.flatMap(digitsIn)).size >= 9 && !labels.some(isBigNumber) && labels.filter((t) => /\p{Nd}{2}/u.test(t) && !/^0+$/.test(t)).length < 5;
  });
  const PAGER = /\b(pagination|paginator|pager)\b/;
  /** A page number, a day in a calendar, or a button that says what it is. */
  function isNoKey(el) {
    const above = [el].concat(around(el, 6));
    if (above.some(calledPad)) return false;
    const digitsOf = (n) => new Set(labelsIn(n).filter(isBare).map((t) => wordsOf(t)[0]).filter((t) => /\p{Nd}/u.test(t)));
    const pager = above.find((n) => tagOf(n) === 'NAV' || attrOf(n, 'role') === 'navigation' || PAGER.test(plain(attrOf(n, 'class') + ' | ' + attrOf(n, 'aria-label'))));
    if (pager && !digitsOf(pager).has('0') && closest(el, 'a, button') && !inPad(el)) return true;
    if (above.some((n) => tagOf(n) !== 'BODY' && Array.from(digitsOf(n)).sort().join('') === '123456789' && new Set(labelsIn(n).filter(isBigNumber)).size >= 15)) return true;
    const said = captions(el);
    return (said.some((t) => /^(x|bold|italic|underline|close|dismiss|(go to )?page \d+)$/i.test(t)) || above.some((n) => attrOf(n, 'role') === 'toolbar')) && !amongKeys(el);
  }
  const KEY_IMAGE = /(?:^|[^\d])\d(?:@\dx)?\.(?:png|svg|gif|jpe?g|webp|avif)(?:$|[?#])/i;
  const KEY_NAME = /(?:^|[^a-z])(?:digit|key|keypad|pin|pinpad|num|numpad|number|btn|button|k|n|d)[-_ ]?\d$|^\d$|(?:^|[^a-z])(?:key|letter|char)[-_ ][a-z]$/i;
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
    if (said.some((t) => isKeyLabel(t) && !isBare(t))) return true;
    const own = flat(isButton(el) ? String(el.value || '') : textOf(el).slice(0, 300));
    if ((own ? [own, ...['aria-label', 'title', 'alt'].map((n) => attrOf(el, n))] : said).some(isBare)) return !isNoKey(el);
    if (said.length) return false;
    // Nothing readable on it: a picture. Its file name or its own names can tell.
    if ([el].concat(Array.from(allIn(el, 'img, input, use')).slice(0, 3)).some((x) => ['src', 'href', 'xlink:href'].some((n) => KEY_IMAGE.test(attrOf(x, n))))) return true;
    return ['id', 'name', 'class', 'data-testid', 'data-value', 'data-key', 'data-digit', 'data-num', 'data-number', 'value'].some((n) => attrOf(el, n).split(/\s+/).some((v) => KEY_NAME.test(v)));
  }
  function isPinKey(el) {
    for (let n = el, i = 0; n && i < 3 && !/^(BODY|HTML|FORM|TABLE|TR|UL|OL)$/.test(tagOf(n)); i++, n = parentOf(n)) {
      if (isDigitKey(n)) return true;
    }
    const said = captions(el);
    if (said.some((t) => digitsIn(t).length) && inPad(el)) return true;
    if (said.length) return false;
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
    if (dirty && fieldOf(ev.target) !== dirty) report(dirty); // typed text comes before the click that uses it
    rememberNames();
    if (inShadow(ev)) { skipped(); return; }
    const el = closest(ev.target, CLICKABLE) || ev.target;
    if (isTextField(el) || tagOf(el) === 'SELECT' || tagOf(el) === 'OPTION' || isEditable(el)) return; // only moves the focus
    if (tagOf(el) === 'INPUT' && typeOf(el) === 'file') { typing(true); skipped(); return; } // a page shows the name of the file
    if (tagOf(el) === 'INPUT' && (typeOf(el) === 'color' || typeOf(el) === 'range')) return;
    if (tagOf(el) === 'LABEL' && el.control) return; // the browser clicks the labelled control next
    // A number in a longer button, such as "Cart 2", is no key.
    const whole = () => /^(A|BUTTON|SUMMARY)$/.test(tagOf(el)) && captions(el).length > 0 && !inPad(ev.target);
    const key = isPinKey(el) || (el !== ev.target && isPinKey(ev.target) && !whole());
    const label = flat(textOf(el));
    if (key) { typing(true); tell('step', { step: { type: 'keys' } }); return; } // several in a row become one step
    const selector = selectorFor(el);
    if (selector) { tell('step', { step: { type: 'click', selector } }); return; }
    const named = !strict && /^(A|BUTTON|SUMMARY)$/.test(tagOf(el)) && label && label.length <= MAX_TEXT && !isPrivateName(label);
    if (named) tell('step', { step: { type: 'click', text: label } }); else skipped();
  }

  /** A page brought back by the Back button resumes with this script still in it: report it, which also asks whether the recording is still on. */
  function onPageShow(ev) { if (on && ev.persisted === true) { strict = true; tell('back'); } }

  /** The page is left, perhaps by itself while something is being typed. */
  function onPageHide(ev) {
    if (!on || ev.isTrusted !== true) return;
    if (dirty) report(dirty);
    addSecret(draft); // also from a password box inside a web component
  }

  /** An action that cannot be turned into a step is counted, never lost silently. */
  const counted = (fn) => (ev) => { try { fn(ev); } catch (e) { if (on && ev.isTrusted === true) skipped(); } };
  const LISTENERS = [
    ['pointerdown', watchFrames], ['focus', watchFrames],
    ['focusin', onFocus], ['keydown', onWrite], ['paste', onWrite], ['drop', onWrite], ['compositionstart', onWrite], ['input', onInput], ['change', onChange], ['focusout', onFocusOut],
    ['keydown', onKeyDown], ['click', onClick], ['blur', onBlur], ['pageshow', onPageShow], ['pagehide', onPageHide],
  ].map(([type, fn]) => [type, counted(fn)]);

  // ── The indicator ─────────────────────────────────────────────

  const HOST_STYLE = 'all: initial !important; position: fixed !important; top: 12px !important; right: 12px !important; z-index: 2147483647 !important; display: block !important; visibility: visible !important; opacity: 1 !important; pointer-events: auto !important;';
  let host = null;
  let box = null; // in the closed shadow root
  let notice = null; // its text
  let guard = null;
  let frameGuard = null;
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
  // What the browser itself says about the notice (Chromium): this also sees something drawn over it that lets clicks through, which
  // elementFromPoint does not. null: not known, as before the first answer or after the notice was put somewhere again.
  let reallySeen = null;
  let seenWatch = null;
  /** On the screen, uncovered, and not much smaller than it was made. */
  function visible() {
    const at = middle();
    if (!at) return false;
    const r = box.getBoundingClientRect();
    const zoom = Number(box.currentCSSZoom) || 1;
    if (r.height < 20 || r.width < Math.min(160, window.innerWidth * 0.4) || zoom < 0.6 || zoom > 3) return false;
    if (Math.min(r.right, window.innerWidth) - Math.max(r.left, 0) < r.width * 0.8 || Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0) < r.height * 0.8) return false;
    return elementAt(at[0], at[1]) === host;
  }
  const isSeen = () => !!host && getter(Node, 'isConnected')(host) && parentOf(host) === home && visible() && (seenWatch === null || reallySeen === true);

  // How long the notice was out of sight: time in sight takes a quarter of it back. A tab in the background shows nothing at all, and
  // nobody works in it, so that time does not count.
  const MAX_UNSEEN_MS = 5000;
  const MAX_REMOVED = 5;
  let unseen = 0;
  let checkedAt = 0;
  let wasSeen = true;
  let removed = 0;
  /** Look before anything is put back. Returns false when the recording was ended here. */
  function checkSeen() {
    const now = Date.now();
    const passed = Math.min(Math.max(0, now - checkedAt), 2000);
    checkedAt = now;
    if (getter(Document, 'visibilityState')(document) === 'visible') {
      const seen = isSeen();
      unseen = wasSeen && seen ? Math.max(0, unseen - passed / 4) : unseen + passed;
      wasSeen = seen;
    }
    if (unseen < MAX_UNSEEN_MS && removed < MAX_REMOVED) return true;
    send('stop', { ...teardown(), hidden: true });
    return false;
  }
  function watchSeen() {
    if (typeof IntersectionObserver !== 'function') return;
    const w = new IntersectionObserver((list) => {
      const e = list[list.length - 1];
      if (typeof e.isVisible !== 'boolean') { w.disconnect(); seenWatch = null; return; } // this browser cannot tell
      reallySeen = e.isVisible && e.intersectionRatio >= 0.8;
      if (on && host && checkSeen() && !reallySeen) raise();
    }, { threshold: [0, 0.8, 1], trackVisibility: true, delay: 100 });
    seenWatch = w;
    w.observe(box);
  }
  /** The page took the notice away or put it somewhere else. Said of each time, however soon it is put back. */
  function onMoved() {
    if (!on || !host || parentOf(host) === home) return;
    removed += 1;
    if (checkSeen()) putIn(pageRoot());
  }
  function raise() {
    if (typeof box.showPopover !== 'function') return;
    try { if (box.matches(':popover-open')) box.hidePopover(); box.showPopover(); } catch (e) { /* its place is not rendered */ }
  }
  let home = null; // where the notice is
  let homeWatch = null;
  function putIn(parent) {
    home = parent;
    method(Node, 'appendChild')(parent, host);
    if (homeWatch) { homeWatch.disconnect(); homeWatch.observe(parent, { childList: true }); }
    if (seenWatch) { reallySeen = null; seenWatch.unobserve(box); seenWatch.observe(box); } // ask again
    raise();
    return visible();
  }
  function place() {
    if (!on || !host) return;
    if (!getter(Node, 'isConnected')(host) || parentOf(host) !== home) putIn(pageRoot());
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

  function showWhat() {
    notice.textContent = values ? 'Clawser is recording what you do and type on this page' : 'Clawser is recording what you do on this page';
  }
  /** The switch in the side panel. What was typed before it was turned on stays unreported. */
  function setValues(now) {
    if (now === values) return;
    if (now && dirty) report(dirty);
    values = now;
    if (notice) showWhat();
  }

  function showIndicator() {
    unseen = 0; removed = 0; wasSeen = true; checkedAt = Date.now();
    host = create('div');
    host.setAttribute('style', HOST_STYLE);
    const root = host.attachShadow({ mode: 'closed' });
    box = create('div');
    box.setAttribute('role', 'status');
    box.setAttribute('popover', 'manual');
    box.setAttribute('style', 'position:fixed;inset:12px 12px auto auto;margin:0;width:max-content;height:auto;max-width:calc(100vw - 24px);box-sizing:border-box;overflow:visible;display:flex;gap:10px;align-items:center;font:14px/1.4 system-ui,sans-serif;background:#7f1d1d;color:#fff;border:2px solid #fff;border-radius:8px;padding:8px 12px;box-shadow:0 2px 10px rgba(0,0,0,.4)');
    notice = create('span');
    showWhat();
    const stop = create('button');
    stop.setAttribute('type', 'button');
    stop.setAttribute('style', 'font:inherit;font-weight:600;background:#fff;color:#7f1d1d;border:0;border-radius:6px;padding:6px 10px;cursor:pointer');
    stop.textContent = 'Stop recording';
    stop.addEventListener('click', (ev) => { if (ev.isTrusted === true) stopHere(); });
    box.appendChild(notice);
    box.appendChild(stop);
    root.appendChild(box);
    if (typeof MutationObserver === 'function') homeWatch = new MutationObserver(onMoved);
    putIn(pageRoot());
    watchSeen();
    for (const type of PLACE_EVENTS) window.addEventListener(type, place, true);
    if (typeof MutationObserver === 'function') {
      watcher = new MutationObserver(place);
      watcher.observe(pageRoot(), { subtree: true, attributes: true, attributeFilter: ['open'] });
    }
    // A page that removes, moves or restyles the notice gets it back, but not for long: the recording ends.
    guard = setInterval(() => {
      if (!on) return;
      if (parentOf(host) !== home) removed += 1;
      if (!checkSeen()) return;
      if (host.getAttribute('style') !== HOST_STYLE) host.setAttribute('style', HOST_STYLE);
      if (host.getAttribute('hidden') !== null) host.removeAttribute('hidden');
      place();
      if (reallySeen === false) raise();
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
    for (const w of [watcher, homeWatch, seenWatch]) if (w) w.disconnect();
    homeWatch = null;
    seenWatch = null;
    clearInterval(guard);
    clearInterval(frameGuard);
    clearTimeout(enterTimer);
    try { if (host) method(Element, 'remove')(host); } catch (e) { /* already gone */ }
    host = null;
    box = null;
    notice = null;
    home = null;
    secrets.clear();
    draft = '';
    namesBefore.clear();
    typed.length = 0;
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
    if (msg.action === 'values') { if (on) setValues(msg.on === true); sendResponse({ recording: on }); }
    return false;
  }

  // The background says whether this tab is being recorded; without a yes nothing is listened to.
  chrome.runtime.onMessage.addListener(onMessage);
  return send('hello').then((r) => {
    if (!r || r.recording !== true) { window.__clawserRecorder = false; chrome.runtime.onMessage.removeListener(onMessage); return false; }
    on = true;
    values = r.values === true;
    strict = r.strict === true;
    salt = typeof r.salt === 'string' ? r.salt : null;
    for (const [type, fn] of LISTENERS) window.addEventListener(type, fn, true);
    try { if (inFrame() || filledBefore()) typing(true); } catch (e) { typing(true); }
    try { rememberNames(); rememberPasswords(); } catch (e) { /* each is remembered when it is used */ }
    showIndicator();
    frameGuard = setInterval(watchFrames, 250); // a frame can also get the focus without any event here
    return true;
  });
})();
