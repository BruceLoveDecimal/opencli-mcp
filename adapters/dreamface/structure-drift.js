import { defineAdapter, errors } from 'opencli-mcp/adapter-sdk';
import { ORIGIN_ARG, siteOrigin, storedSession } from './_shared.js';
import { ROUTES } from './_sitemap.js';
import { BASELINE } from './_structure.js';

// Volatile items on DreamFace pages: user content and rotating copy. Matched against `role "name"`, links and requests.
const IGNORE = [
  '^(button|link) "[^"]{60,}', // long names are prompts and descriptions, not labels
  '^/(?:[a-z]{2}(?:-[A-Za-z]{2})?/)?(?:creation|work|share)/:id', // links into individual works
  '^/(?:[a-z]{2}(?:-[A-Za-z]{2})?/)?canvas\\?projectId=', // project cards
  '^/(?:[a-z]{2}(?:-[A-Za-z]{2})?/)?(?:image-templates|video-templates|blog)/', // marketing content cards
  '(google|facebook|doubleclick|clarity|sentry|hotjar|tiktok|bing)\\.|/skywalking-web/', // analytics and performance beacons
  '^button "(Upgrade Pro|升级专业版|Close)"$', // the promo banner and overlay close buttons come and go between visits
  '^link "API( .*)?"$|^https?://', // the sidebar API entry changes name when the sidebar collapses; off-site links are not routes
];
const LANG_PREFIX = /^\/[a-z]{2}(?:-[A-Za-z]{2})?(?=\/|$)/;
const MODES = ['diff', 'snapshot'];
const ROUTE_TIMEOUT_MS = 30_000;
/** A studio page shows its sidebar alone with more controls than this; fewer means it has not rendered. */
const MIN_STUDIO_CONTROLS = 5;
const KINDS = ['title', 'control', 'link'];
const key = (c) => `${c.kind}|${c.change}|${c.from ?? ''}|${c.item}`;

/** Routes that can be opened as they are: no `<id>` placeholders, each path once. */
function checkableRoutes(prefix) {
  const seen = new Set();
  return ROUTES.filter((r) => !r.path.includes('<') && (!prefix || r.path === prefix || r.path.startsWith(`${prefix}/`) || r.path.startsWith(`${prefix}?`)) && !seen.has(r.path) && seen.add(r.path));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const same = (a, b) => a.controls.join('\n') === b.controls.join('\n') && a.links.join('\n') === b.links.join('\n');

/** Until the new document is complete; right after goto the tab may still report the previous one. */
async function untilLoaded(tab, before, target, maxMs = 15000) {
  for (const end = Date.now() + maxMs; Date.now() < end; await sleep(300)) {
    const now = await tab.evaluate('({ href: location.href, state: document.readyState })').catch(() => null);
    if (now?.state === 'complete' && (now.href !== before || before === target)) return;
  }
}

/** Pages keep rendering after load (skills, banners, feeds): fingerprint until two reads a second apart agree, up to 8s. */
async function settledStructure(tab, opts) {
  let prev = await tab.structure(opts);
  for (let waited = 0; waited < 8000; waited += 1000) {
    await sleep(1000);
    const next = await tab.structure(opts);
    if (same(prev.structure, next.structure)) return next;
    prev = next;
  }
  return prev;
}

/** A same-origin link as a sitemap path: language prefix and query dropped. */
function asRoute(link) {
  if (!link.startsWith('/')) return null;
  const path = link.split('?')[0].replace(LANG_PREFIX, '') || '/';
  return path;
}

export default defineAdapter({
  description: 'Detect DreamFace page changes: opens each sitemap route, fingerprints its structure (controls by role+name, link targets, API endpoints called while loading) and compares it with the stored baseline, reporting removed / added / renamed items and linked routes the sitemap does not know. Read-only: it opens pages and never clicks. mode=snapshot returns fingerprints to store as a new baseline. （改版检测 结构快照 站点地图过期）',
  access: 'read',
  domain: 'facemojiapp.com',
  args: [
    { name: 'route', type: 'string', help: 'Only this sitemap route and its children, e.g. /image; omit for all' },
    { name: 'mode', type: 'string', choices: MODES, default: 'diff', help: 'diff (default): compare with the baseline; snapshot: return fingerprints to save as the baseline' },
    { name: 'start', type: 'int', default: 0, min: 0, help: 'Index into the route list to continue from; pass the previous result\'s next_start' },
    { name: 'budget_sec', type: 'int', default: 25, min: 10, max: 600, help: 'Stop opening routes after this long and return next_start; keep it under the MCP client\'s call timeout (often 60s)' },
    { name: 'settle_ms', type: 'int', default: 1000, min: 0, max: 15000, help: 'Wait after each page load before fingerprinting' },
    { name: 'compare_requests', type: 'boolean', default: false, help: 'Also report API endpoints the page stopped or started calling. Off by default: which background calls fire while loading varies between visits' },
    { name: 'baseline', type: 'object', properties: {}, open: true, help: 'A baseline from an earlier mode=snapshot ({routes: {path: structure}}); defaults to the one stored with this adapter' },
    ORIGIN_ARG,
  ],
  result: { kind: 'value', description: 'Structure changes per route', fields: { checked: 'array', next_start: 'number|null', changed_routes: 'array', unmapped_routes: 'array', snapshot: 'object' } },
  async run({ tab, args }) {
    const origin = siteOrigin(args);
    const mode = args.mode || 'diff';
    const prefix = args.route ? `/${String(args.route).trim().replace(/^\/+|\/+$/g, '')}` : null;
    const routes = checkableRoutes(prefix);
    if (!routes.length) throw errors.argument(`no checkable route ${prefix} in the DreamFace map`, `Known routes: ${ROUTES.map((r) => r.path).join(', ')}`);
    const baseline = args.baseline?.routes ? args.baseline : BASELINE;
    const deadline = Date.now() + (args.budget_sec ?? 25) * 1000;
    const settleMs = args.settle_ms ?? 1000;
    // a sitemap path with <placeholders> matches any segment there
    const known = ROUTES.map((r) => new RegExp(`^${r.path.split('?')[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/<[^>]+>/g, '[^/]+')}$`));
    const isKnown = (route) => known.some((re) => re.test(route));

    const fingerprints = {}; const changed = []; const unchanged = []; const noBaseline = []; const failed = []; const unmapped = new Map();
    let loggedIn = null; let lang = null;
    await tab.network.start().catch(() => false);
    let i = args.start ?? 0;
    const host = new URL(origin).host;
    const compare = args.compare_requests ? [...KINDS, 'request'] : KINDS;
    /** Load the route and fingerprint it once it stops changing; a studio page that did not render gets one reload. */
    const capture = async (path, layer, base) => {
      for (let attempt = 1; ; attempt++) {
        const cursor = await tab.network.cursor();
        const before = await tab.url().catch(() => null);
        await tab.goto(`${origin}${path}`, { waitUntil: 'none' });
        await untilLoaded(tab, before, `${origin}${path}`);
        await sleep(settleMs);
        const got = await settledStructure(tab, { ignore: IGNORE, requestsAfter: cursor, requestHosts: [host], compare, ...(base && { baseline: base }) });
        if (layer !== 'studio' || got.structure.controls.length >= MIN_STUDIO_CONTROLS) return got;
        if (attempt === 2) throw new Error(`the page showed ${got.structure.controls.length} controls after two loads: it did not render, so it was not compared`);
      }
    };
    const check = async (path, layer) => {
      const base = mode === 'diff' ? baseline.routes?.[path] : undefined;
      let { structure, diff } = await capture(path, layer, base);
      if (loggedIn === null) {
        loggedIn = Boolean(await storedSession(tab).catch(() => null));
        lang = await tab.evaluate('navigator.language').catch(() => null);
      }
      if (diff?.changed) {
        // report only what a second load shows too: overlays, late widgets and A/B slots come and go
        const again = await capture(path, layer, base);
        const seen = new Set(again.diff.changes.map(key));
        const lines = diff.text.split('\n');
        const kept = diff.changes.map((c, n) => [c, lines[n]]).filter(([c]) => seen.has(key(c)));
        diff = { changed: kept.length > 0, changes: kept.map(([c]) => c), text: kept.map(([, line]) => line).join('\n') };
      } else if (mode === 'snapshot') {
        // a baseline keeps only what two loads agree on, so one-off overlays and late widgets do not become "removed" later
        const again = (await capture(path, layer)).structure;
        const both = (a, b) => a.filter((x) => b.includes(x));
        structure = { ...structure, controls: both(structure.controls, again.controls), links: both(structure.links, again.links), requests: both(structure.requests, again.requests) };
      }
      fingerprints[path] = { title: structure.title, controls: structure.controls, links: structure.links, requests: structure.requests, landed: structure.url };
      // only the studio's own navigation: the marketing site links to every blog post and template
      if (layer === 'studio') for (const link of structure.links) {
        const r = asRoute(link);
        if (r && !isKnown(r)) unmapped.set(r, [...(unmapped.get(r) ?? []), path]);
      }
      if (mode !== 'diff') return;
      if (!base) noBaseline.push(path);
      else if (diff.changed) changed.push({ route: path, landed: structure.url, changes: diff.changes, text: diff.text });
      else unchanged.push(path);
    };
    for (; i < routes.length; i++) {
      if (i > (args.start ?? 0) && Date.now() > deadline) break;
      const { path } = routes[i];
      const STUCK = Symbol('stuck');
      const outcome = await Promise.race([check(path, routes[i].layer).catch((e) => e), sleep(ROUTE_TIMEOUT_MS).then(() => STUCK)]);
      if (outcome === STUCK) {
        // a wedged tab answers nothing until the browser's own command timeout: return now rather than outlive the caller
        failed.push({ route: path, error: `no answer from the page within ${ROUTE_TIMEOUT_MS / 1000}s; this call stopped here. Retry the route later with route=${path}` });
        i++;
        break;
      }
      if (outcome instanceof Error) failed.push({ route: path, error: String(outcome.message ?? outcome) });
    }

    const out = {
      origin,
      mode,
      checked: routes.slice(args.start ?? 0, i).map((r) => r.path),
      next_start: i < routes.length ? i : null,
      remaining: routes.length - i,
      logged_in: loggedIn,
      lang,
      unmapped_routes: [...unmapped].map(([route, from]) => ({ route, linked_from: [...new Set(from)] })),
      failed,
    };
    if (mode === 'diff') {
      const warnings = [];
      if (!baseline.routes) warnings.push('No baseline is stored yet: run mode=snapshot and save its snapshot as adapters/dreamface/_structure.js.');
      if (baseline.logged_in !== undefined && loggedIn !== null && baseline.logged_in !== loggedIn) warnings.push(`The baseline was taken ${baseline.logged_in ? 'logged in' : 'logged out'} and this run is ${loggedIn ? 'logged in' : 'logged out'}: controls will differ for that reason alone.`);
      if (baseline.lang && lang && baseline.lang !== lang) warnings.push(`The baseline was taken with browser language ${baseline.lang} and this run uses ${lang}: names will differ for that reason alone.`);
      Object.assign(out, { baseline_captured: baseline.captured_at ?? null, changed_routes: changed, unchanged, no_baseline: noBaseline, warnings });
    } else {
      out.snapshot = { captured_at: new Date().toISOString(), origin, logged_in: loggedIn, lang, routes: fingerprints };
      out.note = out.next_start === null ? 'Save snapshot as the BASELINE in adapters/dreamface/_structure.js (merge routes from every page of the run).' : 'More routes remain: call again with start=next_start and merge snapshot.routes.';
    }
    return out;
  },
});
