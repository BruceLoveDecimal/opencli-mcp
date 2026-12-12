import { describe, expect, it } from 'vitest';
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

  it('leaves a real key to a person', async () => {
    const tab = captchaForm('6LdRealKeyForProduction');
    await expect(login.run({ tab, args })).rejects.toMatchObject({ code: 'captcha_required' });
    expect(tab.clicks).not.toContain('#recaptcha-anchor');
  });
});
