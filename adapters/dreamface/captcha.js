// Reports the reCAPTCHA state of the current DreamFace page. Test scenarios use it to check that a verification
// appears where it should (for example on the login form) and whether a person has completed it.
//
// It never solves or skips a real check. The one thing it clicks is the checkbox of Google's published *test* site
// key, and only on DreamFace's test-only hosts: that key exists for automated tests (it always passes, shows no
// challenge, and its token verifies with the matching test secret), so a test environment configured with it is the
// site's own release mechanism. With any other key, or on any other host, the check is left for a person.
import { defineAdapter, errors } from 'opencli-mcp/adapter-sdk';
import { ORIGIN_ARG, siteOrigin } from './_shared.js';

/** DreamFace hosts that only serve tests; the test-key checkbox is clicked nowhere else. */
export const TEST_HOSTS = new Set(['testm.facemojiapp.com', 'tmp.facemojiapp.com']);
const ANCHOR = 'iframe[src*="/recaptcha/api2/anchor"], iframe[src*="/recaptcha/enterprise/anchor"]';
/** Google's round trip after the tick regularly takes 4 to 7 seconds; a second click meanwhile hits the pending check. */
const TICK_SETTLE_MS = 15_000;
const TICK_ATTEMPTS = 2;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const STATE_JS = `(() => {
  const visible = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const frames = [...document.querySelectorAll('iframe[src*="recaptcha/"]')];
  const anchor = frames.find((f) => /\\/anchor\\?/.test(f.src));
  const challenge = frames.filter((f) => /\\/bframe\\?/.test(f.src)).some(visible);
  const keyed = document.querySelector('[data-sitekey]');
  let sitekey = keyed?.getAttribute('data-sitekey') || null;
  if (!sitekey && anchor) { try { sitekey = new URL(anchor.src).searchParams.get('k'); } catch {} }
  const enterprise = frames.some((f) => f.src.includes('/enterprise/')) || Boolean(window.grecaptcha?.enterprise);
  const size = anchor ? (() => { try { return new URL(anchor.src).searchParams.get('size'); } catch { return null; } })() : null;
  const responses = [...document.querySelectorAll('textarea[name="g-recaptcha-response"]')].map((t) => t.value.length);
  const form = document.getElementById('recaptcha-email-form');
  return {
    present: Boolean(anchor || keyed || form),
    shown: Boolean(anchor && visible(anchor)) || challenge || Boolean(form && !form.classList.contains('hidden')),
    challenge,
    solved: responses.some((n) => n > 0),
    kind: enterprise ? 'enterprise' : size === 'invisible' ? 'invisible' : anchor ? 'checkbox' : null,
    sitekey,
    host: location.hostname,
  };
})()`;

/** Google's published test site key for reCAPTCHA v2: always passes, meant for automated tests. */
export const GOOGLE_TEST_SITEKEY = '6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI';

/** Whether the page's check may be passed by code: Google's test key, on a test-only host the caller also named. */
export function testKeyPassable(state, origin) {
  const named = (() => { try { return new URL(origin).hostname; } catch { return null; } })();
  return state.sitekey === GOOGLE_TEST_SITEKEY && TEST_HOSTS.has(state.host) && state.host === named;
}

/** Read the state, and with `pass` click the test-key checkbox when testKeyPassable; a real key is never touched. */
export async function captchaState(tab, origin, { pass = false } = {}) {
  let state = await tab.evaluate(STATE_JS);
  const passable = testKeyPassable(state, origin);
  let passed = false;
  if (pass && passable && state.shown && !state.solved) {
    const target = { frame: ANCHOR, selector: '#recaptcha-anchor' };
    const click = async (method) => {
      try {
        await tab.act({ action: 'click', target, timeoutMs: 8000, ...(method && { method }) });
      } catch (error) {
        const message = String(error?.message);
        // Once the check passes the site's callback takes the widget away, which can end the click's own wait.
        if (/No frame for given id/.test(message)) return;
        // Inside DreamFace's modal login dialog the mouse event does not reach Google's frame (`not_delivered`); the
        // engine's documented retry is a DOM click on the same checkbox, sent only when the first click never arrived.
        if (method || (error?.code !== 'not_delivered' && !/did not reach the page/.test(message))) throw error;
        await click('dom');
      }
    };
    // The checkbox is drawn a moment before Google binds its handler, and an early click is silently ignored: click
    // again only when the check is still shown and unsolved well after a click it took would have completed.
    for (let attempt = 0; attempt < TICK_ATTEMPTS && !passed; attempt++) {
      await click();
      for (let waited = 0; waited < TICK_SETTLE_MS; waited += 500) {
        await sleep(500);
        state = await tab.evaluate(STATE_JS);
        if (state.solved || !state.shown) break;
      }
      // Solved, or the site hid the box itself: its callback has the token and goes on with the login.
      passed = state.solved || !state.shown;
    }
  }
  return { ...state, test_key: state.sitekey === GOOGLE_TEST_SITEKEY, passable, passed };
}

export default defineAdapter({
  description: 'Read the reCAPTCHA state of the current DreamFace page: whether a check is present and shown, its kind and site key, whether a challenge is open and whether it has been completed. With pass_test_key it ticks the checkbox only when the page uses Google\'s published test key on a test-only host (testm/tmp); it never solves or skips a real check. （人机验证 状态）',
  access: 'write',
  domain: 'facemojiapp.com',
  args: [
    ORIGIN_ARG,
    { name: 'pass_test_key', type: 'boolean', default: false, help: 'Tick the checkbox when the site key is Google\'s test key and the page is on testm/tmp; otherwise only read' },
  ],
  result: { kind: 'value', description: 'reCAPTCHA state', fields: { present: 'boolean', shown: 'boolean', challenge: 'boolean', solved: 'boolean', kind: "'checkbox'|'invisible'|'enterprise'|null", sitekey: 'string|null', host: 'string', test_key: 'boolean (the site key is Google\'s published test key)', passable: 'boolean (test key on a test-only host)', passed: 'boolean (this call ticked the test-key checkbox and the check completed)' } },
  async run({ tab, args }) {
    const origin = siteOrigin(args);
    const state = await captchaState(tab, origin, { pass: Boolean(args.pass_test_key) });
    if (args.pass_test_key && state.shown && !state.solved && !state.passable) {
      const named = (() => { try { return new URL(origin).hostname; } catch { return null; } })();
      const reason = !state.test_key
        ? 'the page uses a real reCAPTCHA key'
        : !TEST_HOSTS.has(state.host)
          ? `${state.host} is not a test-only host`
          : `the page is on ${state.host}, not on the origin given (${named})`;
      throw errors.argument(
        `${reason}; the check is left for a person`,
        'Complete it in the page, or configure the test environment with Google\'s test key.',
      );
    }
    return state;
  },
});
