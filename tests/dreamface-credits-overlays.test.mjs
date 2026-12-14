import { describe, expect, it, vi } from 'vitest';
import { bucketsOf, changesSince } from '../adapters/dreamface/credits.js';
import { closeOverlays } from '../adapters/dreamface/_shared.js';
import captcha, { GOOGLE_TEST_SITEKEY } from '../adapters/dreamface/captcha.js';

const before = { paid: 15378, free: 0, free_expires: null, free_uses_left: 5, free_uses_total: 5, quotas: [{ category: 'AI_VIDEO', used: 0, total: 150, remaining: 150 }] };

describe('DreamFace credits buckets', () => {
  it('puts every balance in one shape', () => {
    expect(bucketsOf(before).map((b) => [b.key, b.remaining])).toEqual([['paid', 15378], ['free', 0], ['free_uses', 5], ['quota:AI_VIDEO', 150]]);
  });

  it('names the bucket a generation drew from, whichever it is', () => {
    const after = { ...before, quotas: [{ category: 'AI_VIDEO', used: 1, total: 150, remaining: 149 }] };
    expect(changesSince({ ...before, buckets: bucketsOf(before) }, bucketsOf(after))).toEqual([{ key: 'quota:AI_VIDEO', before: 150, after: 149, delta: -1 }]);
    // a baseline from an older engine without buckets is still understood
    expect(changesSince(before, bucketsOf({ ...before, paid: 15358 }))).toEqual([{ key: 'paid', before: 15378, after: 15358, delta: -20 }]);
  });
});

describe('DreamFace popups', () => {
  it('waits for a late carousel and closes it with its own button', async () => {
    let open = false;
    const clicks = [];
    setTimeout(() => { open = true; }, 300);
    const tab = {
      async evaluate() { return open ? ['Close 战斗画面 try now'] : []; },
      async act(args) { clicks.push(args.target?.selector ?? args.action); open = false; },
    };
    const result = await closeOverlays(tab, { waitMs: 3000 });
    expect(result).toEqual({ closed: ['Close 战斗画面 try now'], remaining: [] });
    expect(clicks).toHaveLength(1);
    expect(clicks[0]).toContain('button[class*="close" i]');
    expect(clicks[0]).toContain(':not(:has(input[name=email], input[name=password]))');
  });

  it('falls back to a DOM click when the popup intercepts the real click', async () => {
    let open = true;
    const calls = [];
    const tab = {
      async evaluate() { return open ? ['Close 33333 战斗画面 try now'] : []; },
      async act(args) {
        calls.push(`${args.action}:${args.method ?? 'cdp'}`);
        if (!args.method) throw Object.assign(new Error('<div data-dialog-overlay> intercepts the click point'), { code: 'intercepted' });
        open = false;
      },
    };
    expect(await closeOverlays(tab)).toEqual({ closed: ['Close 33333 战斗画面 try now'], remaining: [] });
    expect(calls).toEqual(['click:cdp', 'click:dom']);
  });

  it('presses Escape on the popup when its close button cannot be clicked', async () => {
    let open = true;
    const presses = [];
    const tab = {
      async evaluate() { return open ? ['notice'] : []; },
      async act(args) {
        if (args.action === 'click') throw new Error('no element matches');
        presses.push(args);
        open = false;
      },
    };
    expect(await closeOverlays(tab)).toEqual({ closed: ['notice'], remaining: [] });
    expect(presses).toHaveLength(1);
    expect(presses[0]).toMatchObject({ action: 'press', value: 'Escape' });
    expect(presses[0].target.selector).toContain(':not(:has(input[name=email], input[name=password]))');
  });

  it('does nothing when no popup opens', async () => {
    const tab = { async evaluate() { return []; }, async act() { throw new Error('should not act'); } };
    expect(await closeOverlays(tab)).toEqual({ closed: [], remaining: [] });
  });
});

describe('DreamFace captcha', () => {
  const page = (state) => {
    const clicks = [];
    let current = { present: true, shown: true, challenge: false, solved: false, kind: 'checkbox', ...state };
    return {
      clicks,
      async evaluate() { return current; },
      async act(args) { clicks.push(args.target); current = { ...current, solved: true }; },
    };
  };

  it('only reads when not asked to pass', async () => {
    const tab = page({ sitekey: GOOGLE_TEST_SITEKEY, host: 'testm.facemojiapp.com' });
    expect(await captcha.run({ tab, args: { origin: 'https://testm.facemojiapp.com' } })).toMatchObject({ shown: true, solved: false, test_key: true, passable: true, passed: false });
    expect(tab.clicks).toEqual([]);
  });

  it("ticks Google's test key on a test-only host", async () => {
    const tab = page({ sitekey: GOOGLE_TEST_SITEKEY, host: 'testm.facemojiapp.com' });
    const value = await captcha.run({ tab, args: { origin: 'https://testm.facemojiapp.com', pass_test_key: true } });
    expect(value).toMatchObject({ solved: true, passed: true });
    expect(tab.clicks).toEqual([{ frame: expect.stringContaining('recaptcha/api2/anchor'), selector: '#recaptcha-anchor' }]);
  });

  it('retries with a DOM click when the mouse event does not reach the frame, and again when a click is ignored', async () => {
    let current = { present: true, shown: true, challenge: false, solved: false, kind: 'checkbox', sitekey: GOOGLE_TEST_SITEKEY, host: 'testm.facemojiapp.com' };
    const calls = [];
    const tab = {
      async evaluate() { return current; },
      async act(args) {
        calls.push(args.method ?? 'cdp');
        if (!args.method) throw Object.assign(new Error('the click did not reach the page — no pointerdown or mousedown fired'), { code: 'not_delivered' });
        // The first DOM click comes before Google binds its handler; the second one ticks and the site hides the box.
        if (calls.length > 2) current = { ...current, shown: false };
      },
    };
    vi.useFakeTimers();
    try {
      const run = captcha.run({ tab, args: { origin: 'https://testm.facemojiapp.com', pass_test_key: true } });
      await vi.advanceTimersByTimeAsync(40_000);
      expect(await run).toMatchObject({ passed: true });
    } finally { vi.useRealTimers(); }
    expect(calls).toEqual(['cdp', 'dom', 'cdp', 'dom']);
  });

  it('does not click again while Google is still checking the first tick', async () => {
    const tab = page({ sitekey: GOOGLE_TEST_SITEKEY, host: 'testm.facemojiapp.com' });
    const act = tab.act;
    tab.act = async (args) => { tab.clicks.push(args.target); setTimeout(() => act(args), 7000); };
    vi.useFakeTimers();
    try {
      const run = captcha.run({ tab, args: { origin: 'https://testm.facemojiapp.com', pass_test_key: true } });
      await vi.advanceTimersByTimeAsync(6900);
      expect(tab.clicks).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(5000);
      expect(await run).toMatchObject({ passed: true });
    } finally { vi.useRealTimers(); }
  });

  for (const [why, state, origin] of [
    ['a real key on a test host', { sitekey: '6LdRealKeyForProduction', host: 'testm.facemojiapp.com' }, 'https://testm.facemojiapp.com'],
    ['the test key off the test hosts', { sitekey: GOOGLE_TEST_SITEKEY, host: 'www.facemojiapp.com' }, 'https://www.facemojiapp.com'],
    ['a page on another host than the one named', { sitekey: GOOGLE_TEST_SITEKEY, host: 'www.facemojiapp.com' }, 'https://testm.facemojiapp.com'],
  ]) it(`leaves ${why} to a person`, async () => {
    const tab = page(state);
    await expect(captcha.run({ tab, args: { origin, pass_test_key: true } })).rejects.toThrow(/left for a person/);
    expect(tab.clicks).toEqual([]);
  });
});
