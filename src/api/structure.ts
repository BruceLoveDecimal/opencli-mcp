/**
 * Page structure fingerprint: the stable shape of a page (its controls by role + name, the links it offers and the
 * API endpoints it calls while loading), stored as a baseline and compared later to notice that a site changed —
 * a sidebar entry gone, a new route linked, a button renamed — without diffing content that changes on every visit.
 *
 * Items are sets, not counts: a feed of 20 cards and one of 18 have the same structure. Names have digits folded to
 * `#` so counters, prices and dates do not register as changes; anything else that varies (user content, rotating
 * hints) is dropped with `ignore` patterns.
 */
export interface PageStructure {
  url: string | null;
  title: string;
  /** `role "name"` of interactive controls, headings and dialogs; unnamed controls appear once as `role ""`. */
  controls: string[];
  /** Same-origin link targets as path + search (absolute URL for other origins). */
  links: string[];
  /** `host/path` of fetch / XHR / beacon / EventSource requests made by the page, ids folded to `:id`. */
  requests: string[];
}

export type StructureKind = 'title' | 'control' | 'link' | 'request';
export interface StructureChange { kind: StructureKind; change: 'added' | 'removed' | 'renamed'; item: string; from?: string }
export interface StructureDiff { changed: boolean; changes: StructureChange[]; text: string }

const ROLES = 'button|link|textbox|searchbox|combobox|checkbox|radio|switch|tab|menuitem|menuitemcheckbox|menuitemradio|slider|spinbutton|heading|dialog|alertdialog';
const LINE = new RegExp(`^(\\s*)- (${ROLES})(?: "((?:[^"\\\\]|\\\\.)*)")?(?=[\\s:\\[]|$)`);
const URL_LINE = /^\s*- \/url: (.+)$/;
const MAX_NAME = 80;

/** Fold the parts of a visible name that change between visits: whitespace, digit runs, very long text. */
export function normalizeName(name: string): string {
  const n = name.replace(/\\"/g, '"').replace(/\s+/g, ' ').trim().replace(/\d+(?:[.,:/-]\d+)*/g, '#');
  return n.length > MAX_NAME ? `${n.slice(0, MAX_NAME)}…` : n;
}

/** A link target relative to the page's origin; ids in the path folded, query keys kept with their values. */
export function normalizeLink(href: string, pageUrl: string | null): string | null {
  let u: URL;
  try { u = new URL(href, pageUrl ?? undefined); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  let origin = '';
  try { if (!pageUrl || new URL(pageUrl).origin !== u.origin) origin = u.origin; } catch { origin = u.origin; }
  return `${origin}${foldPath(u.pathname)}${u.search}`;
}

/** `host/path` of an API request URL, ids folded and the query dropped; files (a path ending in `.ext`) are not API calls. */
export function normalizeRequest(url: string): string | null {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol) || /\.[a-z0-9]{2,5}$/i.test(u.pathname)) return null;
    return `${u.host}${foldPath(u.pathname)}`;
  } catch { return null; }
}

function foldPath(path: string): string {
  return path.split('/').map((seg) => /^\d+$|^[0-9a-f]{16,}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$|^[A-Za-z0-9_-]{24,}$/i.test(seg) ? ':id' : seg).join('/');
}

/** Controls and links from a Playwright aria snapshot (the text `tab.observe()` returns, uncollapsed). */
export function parseAriaStructure(aria: string, pageUrl: string | null): { controls: string[]; links: string[] } {
  const controls = new Set<string>(); const links = new Set<string>();
  const lines = aria.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = LINE.exec(lines[i]);
    if (!m) continue;
    controls.add(`${m[2]} "${normalizeName(m[3] ?? '')}"`);
    if (m[2] !== 'link') continue;
    // the link's target is a `- /url:` child line, one level deeper
    const indent = m[1].length;
    for (let j = i + 1; j < lines.length; j++) {
      const depth = lines[j].length - lines[j].trimStart().length;
      if (depth <= indent) break;
      const u = URL_LINE.exec(lines[j]);
      if (u) { const link = normalizeLink(u[1].trim().replace(/^"|"$/g, ''), pageUrl); if (link) links.add(link); break; }
    }
  }
  return { controls: [...controls].sort(), links: [...links].sort() };
}

function compile(ignore: Array<string | RegExp> = []): RegExp[] {
  return ignore.map((p) => (p instanceof RegExp ? p : new RegExp(p)));
}

/** Drop the items matching any `ignore` pattern (matched against `role "name"`, a link or a request). */
export function filterStructure(s: PageStructure, ignore: Array<string | RegExp> = []): PageStructure {
  const res = compile(ignore);
  const keep = (items: string[]) => items.filter((it) => !res.some((r) => r.test(it)));
  return { ...s, controls: keep(s.controls), links: keep(s.links), requests: keep(s.requests) };
}

/**
 * What changed from `base` to `next`. Both sides are filtered with `ignore` first, so a pattern added later also
 * silences an old baseline. Within one role, a single removed and a single added control are reported as a rename.
 * `kinds` limits what is compared: the API calls a page makes while loading vary from visit to visit on many sites.
 */
export function structureDiff(base: PageStructure, next: PageStructure, ignore: Array<string | RegExp> = [], kinds: StructureKind[] = ['title', 'control', 'link', 'request']): StructureDiff {
  const a = filterStructure(base, ignore); const b = filterStructure(next, ignore);
  const changes: StructureChange[] = [];
  if (kinds.includes('title') && normalizeName(a.title ?? '') !== normalizeName(b.title ?? '')) changes.push({ kind: 'title', change: 'renamed', item: b.title, from: a.title });
  const all: Array<[StructureKind, string[], string[]]> = [['control', a.controls, b.controls], ['link', a.links, b.links], ['request', a.requests ?? [], b.requests ?? []]];
  const sets = all.filter(([kind]) => kinds.includes(kind));
  for (const [kind, before, after] of sets) {
    const was = new Set(before); const now = new Set(after);
    const removed = before.filter((x) => !now.has(x)); const added = after.filter((x) => !was.has(x));
    if (kind === 'control') {
      const role = (c: string) => c.slice(0, c.indexOf(' '));
      for (const r of new Set([...removed, ...added].map(role))) {
        const gone = removed.filter((c) => role(c) === r); const come = added.filter((c) => role(c) === r);
        if (gone.length === 1 && come.length === 1) {
          changes.push({ kind, change: 'renamed', item: come[0], from: gone[0] });
          removed.splice(removed.indexOf(gone[0]), 1); added.splice(added.indexOf(come[0]), 1);
        }
      }
    }
    for (const item of removed) changes.push({ kind, change: 'removed', item });
    for (const item of added) changes.push({ kind, change: 'added', item });
  }
  const mark = { added: '+', removed: '-', renamed: '~' } as const;
  const text = changes.map((c) => `${mark[c.change]} ${c.kind} ${c.from !== undefined ? `${c.from} → ${c.item}` : c.item}`).join('\n');
  return { changed: changes.length > 0, changes, text };
}

/** Page-side script: request URLs from the Resource Timing buffer made by fetch / XHR / beacon / EventSource. */
export const REQUESTS_JS = `(() => performance.getEntriesByType('resource').filter((e) => ['fetch', 'xmlhttprequest', 'beacon', 'eventsource'].includes(e.initiatorType)).map((e) => e.name))()`;
