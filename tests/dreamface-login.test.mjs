import { describe, expect, it, vi } from 'vitest';
import login from '../adapters/dreamface/login.js';

// The form refuses password entry before its asynchronous email step, mirroring the released UI.
function form(twoStep, { bannerAt = Infinity } = {}) {
  let stage = 'email';
  let acts = 0;
  let banner = false;
  let closes = 0;
  let signedIn = false;
  let submits = 0;
  return {
    get submits() { return submits; },
    get closes() { return closes; },
    async goto() {},
    async evaluate(source) {
      if (source.includes('localStorage.getItem')) return signedIn ? { user: JSON.stringify({ token: 'private', userId: 'u', accountId: 'a', thirdId: 'test@example.com' }), clientId: 'client' } : { user: null };
      if (source.includes('const dialog')) return { dialog: true, captcha: false, error: '' };
      if (source.includes(':not(:has')) return banner ? ['promo'] : [];
      if (source.includes('input[name=password]')) return !twoStep || stage === 'password';
      throw new Error('Unexpected read');
    },
    async act(args) {
      // The promotion carousel opens a few seconds after load, over the login dialog.
      if (++acts === bannerAt) banner = true;
      if (args.target?.selector?.includes('close')) { closes++; banner = false; return; }
      if (banner) throw Object.assign(new Error('<div data-dialog-overlay> intercepts the fill point'), { code: 'intercepted' });
      if (args.action === 'fill' && args.target.selector.includes('password') && twoStep && stage !== 'password') throw new Error('Password is not mounted');
      if (args.action === 'click' && args.target.selector.includes('submit')) {
        submits++;
        if (twoStep && stage === 'email') stage = 'password';
        else signedIn = true;
      }
    },
    async expect() { if (twoStep && stage !== 'password') throw new Error('No password screen'); },
  };
}
describe('DreamFace host login forms', () => {
  for (const twoStep of [true, false]) it(`authenticates ${twoStep ? 'two-step' : 'combined'} forms without replaying login`, async () => {
    const tab = form(twoStep);
    const value = await login.run({ tab, args: { origin: 'https://testm.facemojiapp.com', email: 'test@example.com', password: 'secret', captcha_wait_sec: 0, timeout_sec: 10 } });
    expect(value.logged_in_now).toBe(true);
    expect(tab.submits).toBe(twoStep ? 2 : 1);
  });
  it('opens the home page once more when the connection timed out, and no more than that', async () => {
    for (const failures of [1, 2]) {
      const tab = form(true);
      let opened = 0;
      tab.goto = async () => { if (++opened <= failures) throw Object.assign(new Error('net::ERR_TIMED_OUT'), { code: 'page_not_loaded' }); };
      const run = login.run({ tab, args: { origin: 'https://testm.facemojiapp.com', email: 'test@example.com', password: 'secret', captcha_wait_sec: 0, timeout_sec: 10 } });
      if (failures === 1) expect((await run).logged_in_now).toBe(true);
      else await expect(run).rejects.toMatchObject({ code: 'page_not_loaded' });
      expect(opened).toBe(2);
    }
  });
  it('closes a banner that opens over the login dialog between two steps', async () => {
    const tab = form(true, { bannerAt: 2 });
    const value = await login.run({ tab, args: { origin: 'https://testm.facemojiapp.com', email: 'test@example.com', password: 'secret', captcha_wait_sec: 0, timeout_sec: 10 } });
    expect(value.logged_in_now).toBe(true);
    expect(tab.closes).toBe(1);
  });
});

// After the password, the site shows a reCAPTCHA; its own callback sends the login once the check is solved. Google's
// widget loads into the box a moment after the box shows (`loadAfter` reads with no site key yet).
function captchaForm(sitekey, { loadAfter = 0 } = {}) {
  let solved = false;
  let signedIn = false;
  let reads = 0;
  return {
    clicks: [],
    async goto() {},
    async evaluate(source) {
      if (source.includes('localStorage.getItem')) return signedIn ? { user: JSON.stringify({ token: 'private', userId: 'u', accountId: 'a', thirdId: 'test@example.com' }), clientId: 'client' } : { user: null };
      if (source.includes('g-recaptcha-response')) {
        const loaded = ++reads > loadAfter;
        return { present: true, shown: !solved, challenge: false, solved, kind: loaded ? 'checkbox' : null, sitekey: loaded ? sitekey : null, host: 'testm.facemojiapp.com' };
      }
      if (source.includes('const dialog')) return { dialog: true, captcha: !solved, error: '' };
      if (source.includes(':not(:has')) return [];
      if (source.includes('input[name=password]')) return true;
      throw new Error('Unexpected read');
    },
    async act(args) {
      this.clicks.push(args.target?.selector);
      if (args.target?.frame) solved = signedIn = true;
    },
    async expect() {},
  };
}

describe('DreamFace login and reCAPTCHA', () => {
  const args = { origin: 'https://testm.facemojiapp.com', email: 'test@example.com', password: 'secret', captcha_wait_sec: 0, timeout_sec: 15 };

  it("passes on its own where testm uses Google's test key", async () => {
    const tab = captchaForm('6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI');
    expect((await login.run({ tab, args })).logged_in_now).toBe(true);
    expect(tab.clicks).toContain('#recaptcha-anchor');
    // The site's callback sends the login: the form is submitted once, before the check, not again after it.
    expect(tab.clicks.filter((c) => c?.includes('submit'))).toHaveLength(1);
  });

  it("waits for Google's widget to load before deciding", async () => {
    const tab = captchaForm('6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI', { loadAfter: 2 });
    expect((await login.run({ tab, args })).logged_in_now).toBe(true);
    expect(tab.clicks).toContain('#recaptcha-anchor');
  });

  const settle = async (run, ms) => {
    vi.useFakeTimers();
    try {
      const outcome = run().then((value) => ({ value }), (error) => ({ error }));
      await vi.advanceTimersByTimeAsync(ms);
      return await outcome;
    } finally { vi.useRealTimers(); }
  };

  it('ticks again in a new round when the click fails, and names the reason when every round does', async () => {
    for (const failures of [1, Infinity]) {
      const tab = captchaForm('6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI');
      const act = tab.act;
      let left = failures;
      tab.act = async function (a) { if (a.target?.frame && left-- > 0) throw new Error('the checkbox moved'); return act.call(tab, a); };
      const { value, error } = await settle(() => login.run({ tab, args: { ...args, timeout_sec: 60 } }), 70_000);
      if (failures === 1) expect(value.logged_in_now).toBe(true);
      else expect(error).toMatchObject({ code: 'captcha_required', message: expect.stringContaining('the checkbox moved') });
    }
  });

  // Google's script failed to load: the site drops the submit without a check, a request or an error.
  for (const [what, loadsOn] of [['submits again', 2], ['says so when it never loads', Infinity]]) it(`without Google's script ${what}`, async () => {
    const tab = captchaForm('6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI');
    const evaluate = tab.evaluate;
    const submits = () => tab.clicks.filter((c) => c?.includes('submit')).length;
    let since = 0;
    const act = tab.act;
    tab.act = async function (a) { if (a.target?.selector?.includes('submit')) since = Date.now(); return act.call(tab, a); };
    const loading = () => Date.now() - since < 20_000; // the site's two hosts, 10 seconds each
    tab.evaluate = async function (source) {
      if (source.includes('const dialog') && submits() < loadsOn) return { dialog: true, captcha: false, error: '', script: false, idle: !loading() };
      return evaluate.call(tab, source);
    };
    const { value, error } = await settle(() => login.run({ tab, args: { ...args, timeout_sec: 60 } }), 70_000);
    if (loadsOn === 2) {
      expect(value.logged_in_now).toBe(true);
      expect(submits()).toBe(2);
    } else {
      expect(error.message).toContain('reCAPTCHA script did not load');
      expect(submits()).toBeGreaterThan(2); // keeps trying, but never while the site is still loading the script
      expect(submits()).toBeLessThanOrEqual(3);
    }
  });

  it('leaves a real key to a person', async () => {
    const tab = captchaForm('6LdRealKeyForProduction');
    await expect(login.run({ tab, args })).rejects.toMatchObject({ code: 'captcha_required' });
    expect(tab.clicks).not.toContain('#recaptcha-anchor');
  });
});
