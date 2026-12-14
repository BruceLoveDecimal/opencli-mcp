// Log in to DreamFace with an email and password, so every other dreamface command (and the page itself) runs as that
// account. It drives the site's own login dialog rather than calling /dw-server/user/login, because the site runs a
// reCAPTCHA before that call and writes the session (userInfo + loginSecretKey) into localStorage itself afterwards;
// the adapter only fills the form and waits for the stored session.
//
// A real reCAPTCHA is never solved here: only Google's published test key on testm/tmp is ticked (see captcha.js).
// Otherwise, when it asks for a check, the command waits up to `captcha_wait_sec` for a person to complete it in the
// same page (an embedded view the user can see), and fails with `captcha_required` after that.
import { AdapterError, defineAdapter, errors } from 'opencli-mcp/adapter-sdk';
import { captchaState } from './captcha.js';
import { LOGIN_SECRET_KEY, ORIGIN_ARG, USER_INFO_KEY, closeOverlays, headers, isIntercepted, siteOrigin, storedSession } from './_shared.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sameAccount = (s, email) => Boolean(s?.email) && s.email.trim().toLowerCase() === email.trim().toLowerCase();
const DIALOG = '[role=dialog]';
/** How long a submitted form may sit idle (see STATE_JS) before it is submitted again. */
const IDLE_MS = 3_000;
/** Rounds of ticking the test key: its widget can load late or be redrawn under the click. */
const TICK_ROUNDS = 3;

/** Login dialog state, read from the page: open, captcha shown, error text under the form. */
const STATE_JS = `(() => {
  const dialog = [...document.querySelectorAll(${JSON.stringify(DIALOG)})].find((d) => d.querySelector('input[name=email], input[name=password]'));
  const box = document.getElementById('recaptcha-email-form');
  const challenge = [...document.querySelectorAll('iframe[src*="recaptcha/api2/bframe"], iframe[src*="recaptcha/enterprise/bframe"]')]
    .some((f) => { const r = f.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(f).visibility !== 'hidden'; });
  const error = dialog ? [...dialog.querySelectorAll('[class*=error i], [class*=status i], [class*=message i]')]
    .map((e) => e.innerText.trim()).filter(Boolean).join(' ').slice(0, 200) : '';
  const toast = [...document.querySelectorAll('[class*=toast i], [role=status], [role=alert]')]
    .map((e) => e.innerText.trim()).filter((t) => /登录失败|Login failed|密码错误|Wrong password|suspend|expired|停用|过期/i.test(t)).join(' ').slice(0, 200);
  const submit = dialog?.querySelector('form button[type=submit]');
  return {
    dialog: Boolean(dialog), captcha: Boolean(box && !box.classList.contains('hidden')) || challenge, error: error || toast,
    // The site gave up loading Google's script, which it needs before it can log in. It tries www.google.com and then
    // www.recaptcha.net for 10 seconds each, and ignores a submit meanwhile; the script tag is there while it tries.
    script: typeof window.grecaptcha !== 'undefined',
    idle: Boolean(box && submit && !submit.disabled && typeof window.grecaptcha === 'undefined' && !document.querySelector('script[src*="/recaptcha/"]')),
  };
})()`;

function result(s, origin, loggedInNow) {
  return {
    account: s.email,
    user_id: s.userId,
    account_id: s.accountId,
    logged_in_now: loggedInNow,
    // For a caller that sends the site's API requests itself (e.g. an acceptance run's HTTP tests).
    headers: headers(s),
    origin,
  };
}

/** Close dialogs that are not the login one (see closeOverlays in _shared.js). */
async function dismissOverlays(tab) {
  await closeOverlays(tab);
}

/** Runs one form step, closing a banner that opened over the login dialog meanwhile. The promotion carousel opens
 * several seconds after load (later than the first check above), so it can cover the dialog between two steps. */
async function unblocked(tab, step) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await step();
    } catch (error) {
      if (!isIntercepted(error) || attempt >= 4) throw error;
      await dismissOverlays(tab);
    }
  }
}

/** Open the site's home page; a connection that timed out is tried once more (opening it changes nothing). */
async function openHome(tab, origin) {
  const open = () => tab.goto(`${origin}/zh/home`, { waitUntil: 'load' });
  try {
    await open();
  } catch (error) {
    if (error?.code !== 'page_not_loaded') throw error;
    await open();
  }
}

/** The check's box shows before Google's widget has loaded in it: wait for the widget (its site key), then tick it
 * when captcha.js allows (the test key on testm/tmp). Returns the last state with `passed`, or why it did not pass. */
async function passTestKey(tab, origin, deadline) {
  for (let i = 0; i < 10 && Date.now() < deadline; i++) {
    try {
      const state = await captchaState(tab, origin);
      if (state.sitekey && !state.passable) return { ...state, reason: 'not a test key that may be ticked here' };
      if (state.sitekey && state.shown) {
        const ticked = await captchaState(tab, origin, { pass: true });
        return ticked.passed ? ticked : { ...ticked, reason: 'the ticked checkbox did not complete' };
      }
    } catch (error) {
      return { passable: true, reason: String(error?.message ?? error).slice(0, 200) };
    }
    await sleep(1000);
  }
  return { passable: true, reason: 'the widget did not load' };
}

/** Open the login dialog from "登录/注册", closing the banner first; a click it intercepts is retried. */
async function openLoginDialog(tab) {
  for (let attempt = 1; ; attempt++) {
    await dismissOverlays(tab);
    if ((await tab.evaluate(STATE_JS)).dialog) return;
    try {
      await tab.act({ action: 'click', target: { text: '登录/注册' }, timeoutMs: 8_000 });
      await tab.expect({ selector: `${DIALOG} input[name=email]` }, { timeoutMs: 8_000 });
      return;
    } catch (error) {
      if (attempt >= 4) throw error;
      await sleep(1000);
    }
  }
}

export default defineAdapter({
  description: 'Log in to DreamFace with an email and password, replacing another account logged in to this browser. Returns the account and the API headers of its session. A reCAPTCHA check has to be completed by a person in the same page. （登录 账号 鉴权）',
  access: 'write',
  // run by the application hosting the agent, with credentials the agent never sees: not listed in sites_search
  audience: 'host',
  domain: 'facemojiapp.com',
  args: [
    ORIGIN_ARG,
    { name: 'email', type: 'string', required: true, help: 'Account email' },
    { name: 'password', type: 'string', required: true, help: 'Account password' },
    { name: 'captcha_wait_sec', type: 'int', default: 0, min: 0, max: 600, help: 'How long to wait for a person to complete a reCAPTCHA check in the page; 0 fails with captcha_required at once' },
    { name: 'timeout_sec', type: 'int', default: 60, min: 10, max: 900, help: 'Overall time for the login, including captcha_wait_sec' },
  ],
  result: { kind: 'value', description: 'The logged-in account (the login role of site.json)', fields: { account: 'string', user_id: 'string', account_id: 'string', logged_in_now: 'boolean', headers: 'object' } },
  async run({ tab, args }) {
    const origin = siteOrigin(args);
    const email = String(args.email).trim();
    if (!email || !args.password) throw errors.argument('email and password are required');
    const deadline = Date.now() + args.timeout_sec * 1000;
    const stepTimeout = () => Math.max(1, Math.min(8000, deadline - Date.now()));
    await openHome(tab, origin);

    const current = await storedSession(tab);
    if (sameAccount(current, email)) return result(current, origin, false);
    if (current) {
      // Another account: drop its stored session locally (no logout call, which would end it on the server too).
      await tab.evaluate(`(() => { localStorage.removeItem(${JSON.stringify(USER_INFO_KEY)}); localStorage.removeItem(${JSON.stringify(LOGIN_SECRET_KEY)}); return true; })()`, { allowWrite: true });
      await openHome(tab, origin);
    }

    await sleep(2500); // the banner opens a moment after load
    await openLoginDialog(tab);
    await unblocked(tab, () => tab.act({ action: 'fill', target: { selector: `${DIALOG} input[name=email]` }, value: email, timeoutMs: stepTimeout() }));
    // The current form checks the email first. Retain the legacy combined-form path without another submit.
    const passwordReady = await tab.evaluate(`Boolean(document.querySelector('${DIALOG} input[name=password]'))`);
    if (!passwordReady) {
      await unblocked(tab, () => tab.act({ action: 'click', target: { selector: `${DIALOG} button[type=submit]:visible` }, timeoutMs: stepTimeout() }));
      await tab.expect({ selector: `${DIALOG} input[name=password]` }, { timeoutMs: stepTimeout() });
    }
    await unblocked(tab, () => tab.act({ action: 'fill', target: { selector: `${DIALOG} input[name=password]` }, value: String(args.password), timeoutMs: stepTimeout() }));
    const submit = () => unblocked(tab, () => tab.act({ action: 'click', target: { selector: `${DIALOG} form button[type=submit]` }, timeoutMs: stepTimeout() }));
    await submit();

    let captchaSince = null;
    let tickRounds = 0;
    let tickReason = '';
    let idleSince = Date.now();
    while (Date.now() < deadline) {
      await sleep(1000);
      const s = await storedSession(tab);
      if (sameAccount(s, email)) return result(s, origin, true);
      const state = await tab.evaluate(STATE_JS);
      if (state.error) throw errors.auth(`DreamFace login failed: ${state.error}`, 'Check the account email and password.');
      // Without Google's script the site drops the submit silently: no check, no request, no error. Nothing was sent
      // yet, so submitting again cannot log in twice; it makes the site load the script again (until the deadline:
      // a connection to Google that hangs usually recovers within a minute).
      if (!state.idle || state.captcha) idleSince = Date.now();
      else if (Date.now() - idleSince >= IDLE_MS) {
        await submit();
        idleSince = Date.now();
        continue;
      }
      if (state.captcha && tickRounds < TICK_ROUNDS) {
        // Only Google's published test key on testm/tmp is ticked by code (see captcha.js); a real key waits below.
        const check = await passTestKey(tab, origin, deadline);
        // The site's own callback sends the login once the check passes, so nothing is submitted again here.
        if (check.passed) continue;
        tickReason = check.passable ? check.reason : '';
        tickRounds = check.passable ? tickRounds + 1 : TICK_ROUNDS;
        if (tickRounds < TICK_ROUNDS) continue;
      }
      if (state.captcha) {
        captchaSince ??= Date.now();
        if (Date.now() - captchaSince >= args.captcha_wait_sec * 1000) {
          throw new AdapterError(
            'captcha_required',
            (args.captcha_wait_sec ? `the reCAPTCHA check was not completed within ${args.captcha_wait_sec}s` : 'DreamFace asks for a reCAPTCHA check')
              + (tickReason && ` (ticking the test key failed: ${tickReason})`),
            'A person has to complete it in this page; run again with captcha_wait_sec in a browser they can see. A test environment configured with Google\'s test key on testm/tmp passes on its own.',
          );
        }
      }
    }
    const left = await tab.evaluate(STATE_JS).catch(() => null);
    const why = left?.dialog && !left.captcha && !tickReason && left.script === false ? "; Google's reCAPTCHA script did not load" : tickReason && `; ticking the test key failed: ${tickReason}`;
    throw errors.upstream(`DreamFace login did not finish within ${args.timeout_sec}s${why}`, 'Check that this machine reaches www.google.com/recaptcha, then look at the page: the dialog may need another step.');
  },
});
