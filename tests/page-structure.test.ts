// Page structure fingerprints: stable shape only, and diffs that read as "sidebar lost X / button renamed".
import { expect, it } from 'vitest';
import { normalizeLink, normalizeName, normalizeRequest, parseAriaStructure, structureDiff, type PageStructure } from '../src/api/structure.js';

const ARIA = [
  '- banner:',
  '  - button "升级专业版" [ref=e4]:',
  '  - button "Close" [ref=e8]',
  '- navigation:',
  '  - button "Explore" [ref=e14] [cursor=pointer]',
  '  - button "Canvas" [ref=e15] [cursor=pointer]',
  '  - link "API Access our AI tools" [ref=e37] [cursor=pointer]:',
  '    - /url: https://api.newportai.com/?referer=dreamface',
  '- main:',
  '  - heading "What will you create today?" [level=1] [ref=e40]',
  '  - textbox "Add your ideas" [ref=e60]',
  '  - button "发送" [disabled] [ref=e73]',
  '  - link "AI Image" [ref=e79] [cursor=pointer]:',
  '    - /url: /zh/image',
  '  - link "Seedance 2.5" [ref=e94]:',
  '    - /url: /zh/video?model=Seedance+2.5',
  '  - button [ref=e109]',
  '  - button [ref=e119]',
  '  - text: 15988 credits',
  '  - img "avatar"',
].join('\n');

it('keeps controls by role and name, once each, with link targets relative to the page', () => {
  const s = parseAriaStructure(ARIA, 'https://testm.facemojiapp.com/zh/home');
  expect(s.controls).toEqual([
    'button ""', 'button "Canvas"', 'button "Close"', 'button "Explore"', 'button "升级专业版"', 'button "发送"',
    'heading "What will you create today?"', 'link "AI Image"', 'link "API Access our AI tools"', 'link "Seedance #"', 'textbox "Add your ideas"',
  ]);
  expect(s.links).toEqual(['/zh/image', '/zh/video?model=Seedance+2.5', 'https://api.newportai.com/?referer=dreamface']);
});

it('folds what changes between visits: digits, ids in paths, query strings of requests, static files', () => {
  expect(normalizeName('  Credits   15,988 left on 2026-12-11 ')).toBe('Credits # left on #');
  expect(normalizeLink('/creation/123456?x=1', 'https://a.test/home')).toBe('/creation/:id?x=1');
  expect(normalizeLink('mailto:x@y', 'https://a.test/')).toBeNull();
  expect(normalizeRequest('https://a.test/dw-server/work/get_user_running_works/987654?t=1')).toBe('a.test/dw-server/work/get_user_running_works/:id');
  expect(normalizeRequest('https://cdn.test/seo/material/45d3eee8-ed8f-4160-87eb-0a8c081e97d9.jpg')).toBeNull();
});

const page = (over: Partial<PageStructure> = {}): PageStructure => ({
  url: 'https://a.test/image', title: 'AI Image', controls: ['button "Canvas"', 'button "Explore"', 'button "Generate"', 'textbox "Prompt"'],
  links: ['/apps/ai-filter'], requests: ['a.test/api/models'], ...over,
});

it('reports removed, added and renamed items and nothing for an identical page', () => {
  expect(structureDiff(page(), page())).toEqual({ changed: false, changes: [], text: '' });
  const d = structureDiff(page(), page({
    controls: ['button "Create"', 'button "Explore"', 'textbox "Prompt"', 'switch "HD"'],
    links: ['/apps/ai-filter', '/apps/social-media-tools'],
    requests: ['a.test/api/models', 'a.test/api/v2/models'],
  }));
  expect(d.changes).toEqual([
    { kind: 'control', change: 'removed', item: 'button "Canvas"' },
    { kind: 'control', change: 'removed', item: 'button "Generate"' },
    { kind: 'control', change: 'added', item: 'button "Create"' },
    { kind: 'control', change: 'added', item: 'switch "HD"' },
    { kind: 'link', change: 'added', item: '/apps/social-media-tools' },
    { kind: 'request', change: 'added', item: 'a.test/api/v2/models' },
  ]);
  // one removed and one added control of the same role read as a rename
  const renamed = structureDiff(page(), page({ controls: ['button "Canvas"', 'button "Explore"', 'button "Create"', 'textbox "Prompt"'] }));
  expect(renamed.changes).toEqual([{ kind: 'control', change: 'renamed', item: 'button "Create"', from: 'button "Generate"' }]);
  expect(renamed.text).toBe('~ control button "Generate" → button "Create"');
});

it('applies ignore patterns to both sides, so a rule added later also silences an old baseline', () => {
  const base = page({ controls: [...page().controls, 'button "My cat video from yesterday"'] });
  expect(structureDiff(base, page(), ['^button "My ']).changed).toBe(false);
  expect(structureDiff(page(), page({ title: 'AI Image Generator' })).changes).toEqual([{ kind: 'title', change: 'renamed', item: 'AI Image Generator', from: 'AI Image' }]);
});
