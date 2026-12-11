// structure-drift opens sitemap routes read-only, compares them with a baseline and names routes the map lacks.
import { expect, it } from 'vitest';
import drift from '../adapters/dreamface/structure-drift.js';
import { structureDiff } from '../src/api/structure.ts';

const origin = 'https://testm.facemojiapp.com';
function fakeTab(pages) {
  const visited = []; let current = null; let cursor = 0;
  const tab = {
    network: { start: async () => true, cursor: async () => cursor },
    async goto(url) { visited.push(url); current = url; cursor += 5; return { url, title: null }; },
    async url() { return current; },
    async evaluate(code) {
      if (code.includes('localStorage.getItem')) return { user: JSON.stringify({ token: 't', userId: 'u', accountId: 'a' }) };
      if (code === 'navigator.language') return 'zh-CN';
      if (code.includes('document.readyState')) return { href: current, state: 'complete' };
      throw new Error(`unexpected evaluate ${code}`);
    },
    async act() { throw new Error('structure-drift must never act on the page'); },
    async structure(opts) {
      const path = new URL(current).pathname + new URL(current).search;
      const page = pages[path];
      const structure = { url: current, ...(typeof page === 'function' ? page(visited.length) : page) };
      expect(opts.requestsAfter).toBe(cursor - 5);
      expect(opts.requestHosts).toEqual(['testm.facemojiapp.com']);
      return opts.baseline ? { structure, diff: structureDiff(opts.baseline, structure, opts.ignore, opts.compare) } : { structure };
    },
  };
  return { tab, visited };
}
const sidebar = ['button "All Tools"', 'button "Creations"', 'button "Explore"', 'button "Video"'];
const sound = { title: 'AI Sound', controls: [...sidebar, 'button "Generate"', 'textbox "Input Audio Description"'], links: ['/zh/apps/brand-new-tool', '/zh/image'], requests: ['testm.facemojiapp.com/dw-server/x'] };

it('snapshot returns fingerprints to store, with the login state and browser language they were taken in', async () => {
  const { tab, visited } = fakeTab({ '/apps/ai-sound': sound });
  const out = await drift.run({ tab, args: { mode: 'snapshot', route: '/apps/ai-sound', settle_ms: 0 } });
  expect(visited).toEqual([`${origin}/apps/ai-sound`, `${origin}/apps/ai-sound`]); // two loads, intersected
  expect(out.snapshot).toMatchObject({ origin, logged_in: true, lang: 'zh-CN', routes: { '/apps/ai-sound': { title: 'AI Sound', controls: sound.controls } } });
  expect(out.next_start).toBeNull();
  // a linked route the sitemap does not list is reported; a known one (/image) is not
  expect(out.unmapped_routes).toEqual([{ route: '/apps/brand-new-tool', linked_from: ['/apps/ai-sound'] }]);
});

it('diff reports what changed against the baseline and warns when the baseline was taken logged out', async () => {
  const { tab } = fakeTab({ '/apps/ai-sound': { ...sound, controls: [...sidebar, 'button "Create"', 'textbox "Input Audio Description"'] } });
  const baseline = { captured_at: '2026-12-01', logged_in: false, lang: 'zh-CN', routes: { '/apps/ai-sound': sound } };
  const out = await drift.run({ tab, args: { route: '/apps/ai-sound', settle_ms: 0, baseline } });
  expect(out.changed_routes).toEqual([expect.objectContaining({ route: '/apps/ai-sound', text: '~ control button "Generate" → button "Create"' })]);
  expect(out.warnings).toEqual([expect.stringContaining('logged out')]);
});

it('rejects a route the map does not have', async () => {
  const { tab } = fakeTab({});
  await expect(drift.run({ tab, args: { route: '/nope' } })).rejects.toMatchObject({ code: 'invalid_args' });
});

it('reports only changes a second load confirms, and does not compare API calls unless asked', async () => {
  // the first load shows a promo dialog the second does not; the API calls differ on every load
  const { tab, visited } = fakeTab({ '/apps/ai-sound': (n) => ({ ...sound, controls: n === 1 ? [...sound.controls, 'dialog "Promo"'] : sound.controls, requests: [`testm.facemojiapp.com/dw-server/x${n}`] }) });
  const baseline = { logged_in: true, lang: 'zh-CN', routes: { '/apps/ai-sound': sound } };
  const out = await drift.run({ tab, args: { route: '/apps/ai-sound', settle_ms: 0, baseline } });
  expect(visited).toHaveLength(2);
  expect(out.changed_routes).toEqual([]);
  expect(out.unchanged).toEqual(['/apps/ai-sound']);
});

it('lists a studio page that did not render as failed instead of reporting everything removed', async () => {
  const { tab, visited } = fakeTab({ '/apps/ai-sound': { ...sound, controls: ['button ""'] } });
  const baseline = { logged_in: true, lang: 'zh-CN', routes: { '/apps/ai-sound': sound } };
  const out = await drift.run({ tab, args: { route: '/apps/ai-sound', settle_ms: 0, baseline } });
  expect(visited).toHaveLength(2); // reloaded once
  expect(out.changed_routes).toEqual([]);
  expect(out.failed).toEqual([{ route: '/apps/ai-sound', error: expect.stringContaining('did not render') }]);
});
