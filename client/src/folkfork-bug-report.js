// Folkfork game kit 1.0.1. A copy: change it in multiverse_games/shared/game-kit.
// The Folkfork "Report a bug" form: one dialog, for every studio game.
// Source: multiverse_games/shared/game-kit/folkfork-bug-report.js. Change it there, then copy it to the games.
//
// Taken from Reclaim City's bug reporter. A report is only what the player types, the kind of bug, the
// screen the game names, and the version. No name, no email, no save, no chat, no screenshot. It goes to
// the studio's feedback service (POST /v2/report in feedback-api), which refuses anything that names a player.
//
// In classroom and kids mode, and while `allowed()` says no, there is no button and no form.

export const BUG_KINDS = [
  { slug: 'game_bug', emoji: '👾', label: 'Something broke' },
  { slug: 'design_bug', emoji: '🦋', label: 'Looks wrong' },
  { slug: 'connectivity_bug', emoji: '🕷️', label: 'Connection trouble' },
  { slug: 'general_annoying_bug', emoji: '🦟', label: 'Just annoying' },
  { slug: 'undocumented_feature', emoji: '🪲', label: 'Weird, but I like it' },
  { slug: 'newbie_question', emoji: '🐛', label: "Not sure it's a bug" },
];
export const MIN_TEXT = 10;
export const MAX_TEXT = 2000;
const TIMEOUT_MS = 15000;

/** The classroom or kids mode this page is in, or ''. Kept equal to folkfork-errors.js by a test. */
export function folkforkMode(win = globalThis) {
  const doc = win.document;
  const set = doc?.documentElement?.dataset?.folkforkMode;
  if (set) return set;
  let q;
  try { q = new URLSearchParams(win.location?.search || ''); } catch { q = new URLSearchParams(); }
  const on = (name) => /^(true|1)$/i.test(q.get(name) || '');
  if (on('kids')) return 'kids';
  const named = (q.get('mode') || '').toLowerCase();
  if (/^(classroom|kids)(-ai)?$/.test(named)) return named;
  if (on('classroom')) return 'classroom';
  let cookie = '';
  try { cookie = doc?.cookie || ''; } catch { /* a sandboxed frame has no cookies */ }
  return /(?:^|;\s*)folkfork_mode=((?:classroom|kids)(?:-ai)?)(?:;|$)/.exec(cookie)?.[1] || '';
}

/** The .xyz play address talks to the .xyz service, like the analytics do. */
export function feedbackHost(hostname = globalThis.location?.hostname || '') {
  return hostname.endsWith('multiversestudios.xyz') ? 'https://feedback.multiversestudios.xyz' : 'https://feedback.multiversegames.ai';
}

export async function sendReport(body, { fetchImpl = globalThis.fetch, host = feedbackHost() } = {}) {
  let res;
  // Not AbortSignal.timeout: older phones don't have it.
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), TIMEOUT_MS);
  try {
    res = await fetchImpl(`${host}/v2/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: stop.signal,
    });
  } catch {
    return { ok: false, message: "That didn't send. Check your connection and try again. Your words are still here." };
  } finally {
    clearTimeout(timer);
  }
  if (res.ok) return { ok: true };
  if (res.status === 429) return { ok: false, message: "That's a lot of bugs at once. Try again in a little while." };
  return { ok: false, message: "That didn't send. Try again in a little while. Your words are still here." };
}

const CSS = `
.ff-bug{margin:auto;inset:0;box-sizing:border-box;width:min(480px,calc(100vw - 24px));max-height:calc(100dvh - 24px);overflow:auto;padding:20px;
 background:var(--ff-bug-bg,#14161c);color:var(--ff-bug-text,#eceef2);border:1px solid var(--ff-bug-line,#4a4f5c);border-radius:10px;
 font:16px/1.45 var(--ff-bug-font,system-ui,sans-serif);text-align:left;user-select:text;-webkit-user-select:text;cursor:auto;z-index:2147483000}
.ff-bug::backdrop{background:rgba(0,0,0,.65)}
.ff-bug *{box-sizing:border-box;font-family:inherit;letter-spacing:normal;text-transform:none}
.ff-bug h2{margin:0 48px 4px 0;font-size:20px;line-height:1.25;color:inherit}
.ff-bug p{margin:0 0 12px;font-size:15px;color:inherit}
.ff-bug button{min-height:44px;cursor:pointer;color:inherit;background:transparent;border:1px solid var(--ff-bug-line,#4a4f5c);border-radius:8px;font-size:15px}
.ff-bug button:focus-visible,.ff-bug textarea:focus-visible{outline:3px solid var(--ff-bug-accent,#ffd166);outline-offset:2px}
.ff-bug .ff-x{padding:0;text-align:center;position:absolute;top:12px;right:12px;width:44px;font-size:22px;line-height:1}
.ff-bug .ff-kinds{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:0 0 14px;padding:0;border:0}
.ff-bug .ff-kinds legend{padding:0;margin:0 0 8px;font-size:15px}
.ff-bug .ff-kinds button{padding:8px 10px;text-align:left}
.ff-bug .ff-kinds button[aria-pressed=true]{border-color:var(--ff-bug-accent,#ffd166);box-shadow:inset 0 0 0 1px var(--ff-bug-accent,#ffd166)}
.ff-bug label{display:block;margin:0 0 6px;font-size:15px}
.ff-bug textarea{display:block;width:100%;min-height:110px;padding:10px;resize:vertical;font-size:16px;line-height:1.45;
 color:inherit;background:var(--ff-bug-field,#0b0c10);border:1px solid var(--ff-bug-line,#4a4f5c);border-radius:8px}
.ff-bug .ff-small{margin:8px 0 12px;font-size:13px;opacity:.85}
.ff-bug .ff-error{margin:0 0 12px;font-size:15px;color:var(--ff-bug-error,#ffb4a8)}
.ff-bug .ff-send{width:100%;text-align:center;font-weight:600;color:var(--ff-bug-on-accent,#14161c);background:var(--ff-bug-accent,#ffd166);border-color:transparent}
.ff-bug .ff-send[aria-disabled=true]{opacity:.55;cursor:default}
.ff-bug [hidden]{display:none!important}
@media (max-width:380px){.ff-bug .ff-kinds{grid-template-columns:1fr}}`;

let nextId = 0;

/**
 * Put the form on the page. Any element with `data-bug-report`, added at any time, opens it.
 * @param {{ game: string, version?: string, screen?: () => string, allowed?: () => boolean, note?: string,
 *   onOpen?: () => void, onClose?: () => void, onSent?: (kind: string) => void, doc?: Document, send?: typeof sendReport }} o
 *   game: the slug feedback-api knows. screen: a fixed name for where the player is, never text they typed.
 *   note: one more sentence for the form, such as what not to write in this game.
 *   onOpen/onClose: pause and resume. onSent: count it.
 * @returns {{ available: () => boolean, open: () => boolean, close: () => void, remove: () => void }}
 */
export function mountBugReport({ game, version = '', screen = () => '', allowed = () => true, note = '',
  onOpen, onClose, onSent, doc = globalThis.document, send = sendReport }) {
  const win = doc.defaultView || globalThis;
  let dialog = null;
  let kind = null;
  let busy = false;
  let shown = false;

  const available = () => {
    if (folkforkMode(win)) return false;
    try { return allowed() !== false; } catch { return false; }
  };
  const where = () => { try { return String(screen() || '').split('?')[0].slice(0, 200); } catch { return ''; } };
  const el = (tag, props = {}, ...kids) => {
    const n = Object.assign(doc.createElement(tag), props);
    n.append(...kids);
    return n;
  };

  function build() {
    const id = `ff-bug-${++nextId}`;
    const x = el('button', { type: 'button', className: 'ff-x', textContent: '×' });
    x.setAttribute('aria-label', 'Close');
    const kinds = el('fieldset', { className: 'ff-kinds' }, el('legend', { textContent: 'What kind of bug is it?' }));
    for (const k of BUG_KINDS) {
      const b = el('button', { type: 'button', textContent: `${k.emoji} ${k.label}` });
      b.dataset.kind = k.slug;
      b.setAttribute('aria-pressed', 'false');
      kinds.append(b);
    }
    const text = el('textarea', { id: `${id}-text`, maxLength: MAX_TEXT, rows: 4, placeholder: 'What you did, and what happened' });
    const label = el('label', { textContent: 'What happened?' });
    label.htmlFor = text.id;
    const small = el('p', { className: 'ff-small', id: `${id}-small` });
    text.setAttribute('aria-describedby', small.id);
    const error = el('p', { className: 'ff-error', hidden: true });
    error.setAttribute('role', 'alert');
    const go = el('button', { type: 'button', className: 'ff-send', textContent: 'Send the bug report' });
    const form = el('div', {}, kinds, label, text, small, error, go);
    const done = el('p', { hidden: true, tabIndex: -1, textContent: '🐞 Sent. Thank you! A person at the studio will read it.' });
    done.setAttribute('role', 'status');
    dialog = el('dialog', { className: 'ff-bug' }, el('style', { textContent: CSS }), x,
      el('h2', { id: `${id}-h`, textContent: 'Report a bug' }), form, done);
    dialog.setAttribute('aria-labelledby', `${id}-h`);

    const ready = () => kind && text.value.trim().length >= MIN_TEXT && !busy;
    const refresh = () => go.setAttribute('aria-disabled', String(!ready()));
    const say = (msg) => { error.textContent = msg; error.hidden = !msg; };

    dialog.reset = () => {
      if (!done.hidden) { text.value = ''; kind = null; } // a report that wasn't sent is still there next time
      for (const b of kinds.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.kind === kind));
      form.hidden = false;
      done.hidden = true;
      say('');
      const at = where();
      small.textContent = `We get only what you type, the kind of bug${at ? `, the screen you're on (${at})` : ''}${version ? ` and the game version (${version})` : ''}. No name or email. `
        + `Please leave out passwords and anything personal.${note ? ` ${note}` : ''}`;
      refresh();
    };

    x.addEventListener('click', close);
    dialog.addEventListener('click', (e) => { if (e.target === dialog) close(); });
    dialog.addEventListener('close', ended);
    kinds.addEventListener('click', (e) => {
      const b = e.target.closest?.('button');
      if (!b) return;
      kind = b.dataset.kind;
      for (const o of kinds.querySelectorAll('button')) o.setAttribute('aria-pressed', String(o === b));
      say('');
      refresh();
    });
    text.addEventListener('input', () => { say(''); refresh(); });
    go.addEventListener('click', async () => {
      if (busy) return;
      if (!kind) return say('Pick what kind of bug it is first.');
      if (text.value.trim().length < MIN_TEXT) { say('Tell us a little more, at least a few words.'); return text.focus(); }
      if (!available()) return close();
      busy = true;
      go.textContent = 'Sending…';
      refresh();
      const body = { game, category: kind, text: text.value.trim() };
      const at = where();
      if (at) body.page = at;
      if (/^[0-9A-Za-z.+-]{1,40}$/.test(version)) body.version = version;
      const result = await send(body);
      busy = false;
      go.textContent = 'Send the bug report';
      refresh();
      if (!result.ok) return say(result.message);
      form.hidden = true;
      done.hidden = false;
      done.focus();
      try { onSent?.(kind); } catch { /* counting is never worth an error here */ }
    });
    // Games listen for keys, clicks and touches on the whole page: typing "w" must not walk.
    // A game that listens in the capture phase still sees them, so it has to check isOpen().
    for (const type of ['keydown', 'keyup', 'keypress', 'pointerdown', 'pointerup', 'pointermove', 'mousedown', 'mouseup',
      'mousemove', 'click', 'wheel', 'touchstart', 'touchmove', 'touchend', 'contextmenu', 'paste']) {
      dialog.addEventListener(type, (e) => {
        e.stopPropagation();
        if (type === 'keydown' && e.key === 'Escape') { e.preventDefault(); close(); }
      });
    }
    (doc.body || doc.documentElement).append(dialog);
  }

  function ended() {
    if (!shown) return;
    shown = false;
    try { onClose?.(); } catch (e) { win.console?.error(e); }
  }

  function open() {
    if (!available()) return false;
    if (shown) return true;
    if (!dialog) build();
    dialog.reset();
    if (doc.pointerLockElement) doc.exitPointerLock?.();
    shown = true;
    try { onOpen?.(); } catch (e) { win.console?.error(e); }
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    return true;
  }
  function close() {
    if (!dialog) return;
    if (typeof dialog.close === 'function') { if (dialog.open) dialog.close(); } else dialog.removeAttribute('open');
    ended();
  }

  const onClick = (e) => {
    if (!e.target.closest?.('[data-bug-report]')) return;
    e.preventDefault();
    open();
  };
  doc.addEventListener('click', onClick);
  return {
    available, open, close,
    isOpen: () => shown,
    remove() { doc.removeEventListener('click', onClick); close(); dialog?.remove(); dialog = null; },
  };
}
