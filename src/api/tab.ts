/**
 * Tab — one browser tab of a session: observe (aria snapshot + semantic diff), find, act, expect, evaluate, screenshot,
 * network/console/dialog/webmcp/frames. A Tab owns the page object bound to its identity; operations are serialized per tab.
 */
import type { RuntimePage } from '../backends/page-types.js';
import { ActionError } from './errors.js';
import { ariaDiff } from './diff.js';
import { networkDetail, networkSummary } from './network.js';
import { ARIA_BUDGET, collapseAria } from '../shared/aria-collapse.js';
import { targetToSelector, fallbackSelector, stableLocator } from '../shared/engine.js';
import type { FindEntry, FindResult, QueryFindResult, ElementAtResult, Expectation, CheckResult, ReadTextResult } from '../shared/page-contract.js';
import type { DialogInfo, DownloadWaitResult, FrameStep } from '../protocol.js';
import type { SessionContext } from './context.js';
import { pageRequest, type PageRequestOptions, type PageResponse } from './page-request.js';
import { inspectUploadFiles } from './upload-files.js';
import { parseAriaStructure, normalizeRequest, filterStructure, structureDiff, REQUESTS_JS, type PageStructure, type StructureDiff, type StructureKind } from './structure.js';

/** Same document address: default ports and a bare trailing "/" path are ignored; query and hash must match. */
export function sameDocumentUrl(a: string, b: string): boolean {
  const norm = (u: string): string => {
    try { const p = new URL(u); return `${p.protocol}//${p.hostname}${p.port ? `:${p.port}` : ''}${p.pathname === '/' ? '' : p.pathname}${p.search}${p.hash}`; } catch { return u; }
  };
  return norm(a) === norm(b);
}

export type Target = ({ frame?: FrameStep | FrameStep[]; /** container (css/selector/eN) to resolve inside */ within?: string }) & (
  | { ref: number | string }
  | { selector: string; nth?: number }
  | { role?: string; name?: string; label?: string; text?: string; testid?: string; nth?: number }
  | { x: number; y: number });

export type ActAction = 'click' | 'dblclick' | 'hover' | 'focus' | 'fill' | 'type' | 'press' | 'select' | 'check' | 'uncheck' | 'upload' | 'drag' | 'scroll' | 'back' | 'forward' | 'reload';

export interface ActOptions { target?: Target; action: ActAction; value?: string; files?: string[]; to?: Target; direction?: 'up' | 'down' | 'left' | 'right'; amount?: number; timeoutMs?: number; settleMs?: number; /** click only. `dom` runs HTMLElement.click() and sends no mouse event. Default is a real mouse event. */ method?: 'cdp' | 'dom' }

export interface ObserveOptions { mode?: 'state' | 'screenshot' | 'both'; /** Return a diff only against this exact snapshot id; otherwise return the full state. */ since?: string; /** only the subtree on screen right now (what a screenshot shows). Not a page of the full tree. */ viewport?: boolean; /** open one branch of the action map (`eN` from a collapsed line). Ignores viewport. */ ref?: string; /** overlay eN labels on the screenshot */ annotate?: boolean; fullPage?: boolean }

export interface ReadOptions { /** stop after this many characters. Default 60000. */ maxChars?: number; /** character offset returned as nextStart by a previous read */ start?: number; /** capture id returned by that same read */ readId?: string }

export interface ImageValue { __image: true; mimeType: string; base64: string }



const WRITE_EVAL_RE = /(\.click\s*\(|\.submit\s*\(|\blocation\s*(=|\.href\s*=|\.assign\s*\(|\.replace\s*\()|document\.write|\.remove\s*\(\)|localStorage\.(setItem|removeItem|clear)|\.value\s*=[^=])/;

export class Tab {
  /** A Tab owns the page object bound to its identity; `bound` lets an adapter pass an existing page. */
  /** Numeric Chrome tab id when claimed from a user tab; `id` is the session page handle. */
  readonly tabId?: number;
  constructor(readonly id: string, private readonly ctx: SessionContext, private readonly bound?: RuntimePage, tabId?: number) { this.tabId = tabId; }
  private closed = false;

  /** Run `fn` on this tab's own page object. Operations are serialized per tab, never across tabs. */
  async use<T>(fn: (page: RuntimePage) => Promise<T>): Promise<T> {
    const state = this.ctx.state;
    const prev = state.tabLocks.get(this.id) ?? Promise.resolve();
    let release!: () => void;
    state.tabLocks.set(this.id, new Promise<void>((r) => { release = r; }));
    try {
      await prev;
      if (this.closed) throw new ActionError('stale_page', `tab ${this.id} was closed`, 'This Tab object is dead; open or claim another tab.');
      if (state.finalized && !state.pages.has(this.id)) throw new ActionError('page_released', `tab ${this.id} was released by finalize`, 'finalize ends the session\'s control of its tabs; open a new tab or claim the tab again (browser.user.claimTab).');
      state.selected = this.id;
      const page = this.bound ?? await this.ctx.rt.pageFor(this.ctx.sessionId, this.id);
      return await fn(page);
    } finally { release(); }
  }

  /**
   * Load `url` in this tab. When the tab already shows exactly this URL the backends treat navigation as a no-op,
   * which would leave stale state (and skip any network mock set since the last load), so the page is reloaded
   * instead and the result carries `reloaded: true`. Pass `reload: false` to keep the old no-op behaviour.
   */
  async goto(url: string, opts: { waitUntil?: 'load' | 'none'; settleMs?: number; reload?: boolean } = {}): Promise<{ url: string | null; title: string | null; reloaded?: true }> {
    if (!/^(https?:\/\/|data:text\/html)/i.test(url)) throw new ActionError('invalid_url', 'Only http(s) (or data:text/html) URLs can be opened', 'Pass an absolute http:// or https:// URL');
    const { reload = true, ...gotoOpts } = opts;
    return this.use(async (page) => {
      const current = reload ? await page.getCurrentUrl().catch(() => null) : null;
      if (current && sameDocumentUrl(current, url)) {
        await page.history('reload');
        await this.harvest(page);
        return { ...(await this.info(page)), reloaded: true as const };
      }
      await page.goto(url, gotoOpts);
      await this.harvest(page);
      return this.info(page);
    });
  }

  /**
   * Pull captured requests into the session's bounded network log. Best effort — never fails a step.
   */
  private async harvest(page: RuntimePage): Promise<Array<Record<string, unknown> & { seq: number }>> {
    // best effort: harvesting must never fail the step that just succeeded
    try { const captured = await page.readNetworkCapture().catch(() => [] as unknown[]) as Array<Record<string, unknown>>; return this.logNetwork(captured); } catch { return []; }
  }
  private logNetwork(entries: Array<Record<string, unknown>>): Array<Record<string, unknown> & { seq: number }> {
    let log = this.ctx.state.netLog.get(this.id);
    if (!log) { log = { seq: 0, entries: [], seen: new Set(), bodyChars: 0 }; this.ctx.state.netLog.set(this.id, log); }
    const fresh: Array<Record<string, unknown> & { seq: number }> = [];
    for (const e of entries) {
      const key = String(e.requestId ?? `${e.method ?? 'GET'} ${e.url ?? e.name ?? ''} ${e.timestamp ?? e.startTime ?? e.ts ?? ''}`);
      if (log.seen.has(key)) continue;
      log.seen.add(key);
      const entry: Record<string, unknown> & { seq: number } = { ...e, seq: ++log.seq }; log.entries.push(entry); fresh.push(entry);
      log.bodyChars += String(entry.requestBodyPreview ?? '').length + String(entry.responsePreview ?? '').length;
    }
    while (log.entries.length > 2000 || log.bodyChars > 32_000_000 && log.entries.length > 1) {
      const oldest = log.entries.shift()! as Record<string, unknown>;
      log.bodyChars -= String(oldest.requestBodyPreview ?? '').length + String(oldest.responsePreview ?? '').length;
    }
    if (log.seen.size > 8000) log.seen.clear(); // bounded: the extension drains captured entries, so re-dup is rare
    return fresh;
  }
  private async info(page: RuntimePage): Promise<{ url: string | null; title: string | null }> {
    const url = await page.getCurrentUrl().catch(() => null);
    const title = await page.evaluate<string>('document.title').catch(() => null);
    return { url, title };
  }
  async url(): Promise<string | null> { return this.use((p) => p.getCurrentUrl()); }
  async title(): Promise<string | null> { return this.use((p) => p.evaluate<string>('document.title')); }
  async back(): Promise<void> { await this.use((p) => p.history('back')); }
  async forward(): Promise<void> { await this.use((p) => p.history('forward')); }
  async reload(): Promise<void> { await this.use((p) => p.history('reload')); }
  /** Close this tab, whether it was opened or claimed by this session. */
  async close(): Promise<void> { await this.use((p) => p.closeTab(this.id)); this.closed = true; this.ctx.rt.forgetPage(this.ctx.sessionId, this.id); }
  /** Keep this tab open and give up this session's control of it. */
  async release(): Promise<void> { await this.use((p) => p.releaseTab(this.id)); this.closed = true; this.ctx.rt.forgetPage(this.ctx.sessionId, this.id); }

  async observe(opts: ObserveOptions = {}): Promise<{ url: string | null; title: string | null; state?: string; snapshotId?: string; diff?: boolean; changed?: { added: number; removed: number; changed?: number }; image?: ImageValue }> {
    const mode = opts.mode ?? 'state';
    return this.use(async (page) => {
      const meta = await this.info(page);
      const out: { url: string | null; title: string | null; state?: string; snapshotId?: string; diff?: boolean; changed?: { added: number; removed: number; changed?: number }; image?: ImageValue } = { ...meta };
      if (mode === 'state' || mode === 'both') {
        const ready = await page.evaluate<boolean>('Boolean(document.body)');
        if (!ready) throw new ActionError('page_not_ready', 'The document body has not arrived yet.', 'Wait and observe this same tab again; do not replay the preceding action.');
        // one state source: Playwright's aria snapshot (credential values redacted); its [ref=eN] are the act targets
        let text = String(await page.pageCall('aria', { viewport: Boolean(opts.viewport) && !opts.ref, ...(opts.ref ? { ref: opts.ref } : {}) }));
        const key = `${this.id}:${opts.viewport && !opts.ref ? 'vp' : 'all'}:${opts.ref ?? ''}`;
        const prev = this.ctx.state.lastObserve.get(key);
        const snapshotId = `${++this.ctx.state.observationSeq}`;
        this.ctx.state.lastObserve.set(key, { id: snapshotId, text });
        out.snapshotId = snapshotId;
        const diffOn = Boolean(opts.since && prev?.id === opts.since);
        // the tail line ("Focused: …") is state, not structure: diff the tree, then re-append the current focus
        const split = (t: string) => { const i = t.lastIndexOf('\nFocused: '); return i >= 0 ? [t.slice(0, i), t.slice(i + 1)] : [t, '']; };
        const [tree, focus] = split(text); const [prevTree] = prev ? split(prev.text) : [''];
        if (diffOn && prev && prevTree !== tree) {
          const d = ariaDiff(prevTree, tree);
          if (d.changedRatio < 0.6) { out.diff = true; out.changed = { added: d.added, removed: d.removed, changed: d.changed }; text = `${d.text || '(no visible change)'}${focus ? `\n${focus}` : ''}`; }
        } else if (diffOn && prev && prevTree === tree) { out.diff = true; out.changed = { added: 0, removed: 0, changed: 0 }; text = `There has been no change since the last observe.${focus ? `\n${focus}` : ''}`; }
        // Diff compared the whole tree. Collapse only the copy the model sees, so a change inside a folded branch is not "no change".
        const unchanged = out.diff === true && out.changed?.added === 0 && out.changed?.removed === 0 && (out.changed?.changed ?? 0) === 0;
        out.state = unchanged ? text : collapseAria(text, ARIA_BUDGET).text;
      }
      if (mode === 'screenshot' || mode === 'both') out.image = await this.screenshotOn(page, { annotate: opts.annotate, fullPage: opts.fullPage });
      return out;
    });
  }

  /**
   * The page's structure fingerprint: controls by role + name, link targets and the API endpoints it has called
   * (see structure.ts). Store one as a baseline; pass it back as `baseline` to get what changed. `ignore` patterns
   * (regex sources) drop volatile items such as user content from both sides.
   */
  async structure(opts: { ignore?: string[]; baseline?: PageStructure; /** network cursor taken before loading the page (`network.cursor()` after `network.start()`): its fetch/XHR requests are included */ requestsAfter?: number; /** keep only requests to these hosts (e.g. the site's own API), dropping trackers */ requestHosts?: string[]; /** what the diff compares; default everything */ compare?: StructureKind[] } = {}): Promise<{ structure: PageStructure; diff?: StructureDiff }> {
    return this.use(async (page) => {
      const ready = await page.evaluate<boolean>('Boolean(document.body)');
      if (!ready) throw new ActionError('page_not_ready', 'The document body has not arrived yet.', 'Wait and call structure() again.');
      const { url, title } = await this.info(page);
      const aria = String(await page.pageCall('aria', { viewport: false }));
      // Resource Timing keeps only the first 250 entries, which script chunks can fill; the session's capture does not
      const urls = await page.evaluate<string[]>(REQUESTS_JS).catch(() => [] as string[]);
      const all = Array.isArray(urls) ? urls.map(String) : [];
      if (opts.requestsAfter !== undefined) {
        await this.harvest(page);
        for (const e of this.ctx.state.netLog.get(this.id)?.entries ?? []) if (e.seq > opts.requestsAfter && /^(fetch|xhr|eventsource)$/i.test(String(e.resourceType ?? ''))) all.push(String(e.url ?? ''));
      }
      const hosts = opts.requestHosts;
      const requests = [...new Set(all.map((u) => normalizeRequest(u)).filter((r): r is string => Boolean(r) && (!hosts || hosts.some((h) => r!.startsWith(`${h}/`)))))].sort();
      const structure = filterStructure({ url, title: title ?? '', ...parseAriaStructure(aria, url), requests }, opts.ignore);
      return opts.baseline ? { structure, diff: structureDiff(opts.baseline, structure, opts.ignore, opts.compare) } : { structure };
    });
  }

  async screenshot(opts: { fullPage?: boolean; annotate?: boolean; format?: 'png' | 'jpeg'; quality?: number } = {}): Promise<ImageValue> {
    return this.use((page) => this.screenshotOn(page, opts));
  }
  private async screenshotOn(page: RuntimePage, opts: { fullPage?: boolean; annotate?: boolean; format?: 'png' | 'jpeg'; quality?: number }): Promise<ImageValue> {
    // annotate = eN labels of the last aria snapshot drawn by the page module for the capture only
    if (opts.annotate) await page.pageCall('annotate');
    try {
      const b64 = await page.screenshot({ fullPage: opts.fullPage, format: opts.format, quality: opts.quality });
      return { __image: true, mimeType: opts.format === 'jpeg' ? 'image/jpeg' : 'image/png', base64: b64 };
    } finally { if (opts.annotate) await page.pageCall('unannotate').catch(() => {}); }
  }

  async inspectViewport(): Promise<Record<string, unknown>> {
    return this.use((page) => page.evaluate<Record<string, unknown>>('({ width: innerWidth, height: innerHeight, deviceScaleFactor: devicePixelRatio, pointerCoarse: matchMedia("(pointer: coarse)").matches })'));
  }
  /**
   * mobile:true sets Chrome's mobile metrics and enables touch emulation, so `(pointer: coarse)` and touch events match
   * a phone. `mobile` in the result is the emulation actually applied; `pointerCoarse` / `maxTouchPoints` are what the
   * page now observes (they stay false/0 if the backend refused touch emulation — see `touchEmulation`).
   */
  async viewport(opts: { width: number; height: number; mobile?: boolean }): Promise<Record<string, unknown>> {
    const mobile = opts.mobile ?? false;
    return this.use(async (page) => {
      await page.cdp('Emulation.setDeviceMetricsOverride', { width: opts.width, height: opts.height, deviceScaleFactor: 1, mobile });
      let touchEmulation: true | string = true;
      try { await page.cdp('Emulation.setTouchEmulationEnabled', mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false }); }
      catch (err) { touchEmulation = err instanceof Error ? err.message : String(err); }
      const seen = await page.evaluate<Record<string, unknown>>('({ width: innerWidth, height: innerHeight, pointerCoarse: matchMedia("(pointer: coarse)").matches, maxTouchPoints: navigator.maxTouchPoints })');
      return { requested: { width: opts.width, height: opts.height, mobile }, ...seen, mobile, ...(touchEmulation !== true && { touchEmulation: { applied: false, error: touchEmulation } }) };
    });
  }
  async resetViewport(): Promise<Record<string, unknown>> {
    return this.use(async (page) => {
      await page.cdp('Emulation.clearDeviceMetricsOverride', {});
      await page.cdp('Emulation.setTouchEmulationEnabled', { enabled: false }).catch(() => {});
      return { ...(await page.evaluate<Record<string, unknown>>('({ width: innerWidth, height: innerHeight, pointerCoarse: matchMedia("(pointer: coarse)").matches })')) };
    });
  }
  /** Drive Chrome's composition path instead of synthesizing an Enter key during IME candidate selection. */
  async ime(opts: { target: Target; text: string; action: 'compose' | 'commit' | 'cancel' }): Promise<Record<string, unknown>> {
    await this.act({ action: 'focus', target: opts.target });
    return this.use(async (page) => {
      if (opts.action === 'commit') await page.cdp('Input.insertText', { text: opts.text });
      else await page.cdp('Input.imeSetComposition', {
        text: opts.action === 'cancel' ? '' : opts.text,
        selectionStart: opts.action === 'cancel' ? 0 : opts.text.length,
        selectionEnd: opts.action === 'cancel' ? 0 : opts.text.length,
        ...(opts.action === 'compose' && { replacementStart: 0, replacementEnd: 0 }),
      });
      const state = await page.evaluate<Record<string, unknown>>('(() => { const e = document.activeElement; return { tag: e?.tagName ?? null, value: "value" in e ? e.value : e?.textContent ?? "" }; })()');
      return { action: opts.action, delivered: true, composition: 'cdp_command_accepted', state };
    });
  }

  async find(target: (Target & { limit?: number }) | { query: string; limit?: number }): Promise<FindResult | ElementAtResult | QueryFindResult> {
    return this.use(async (page) => {
      if ('query' in target) return await page.pageCall('findByQuery', { query: target.query, limit: target.limit ?? 20 }) as QueryFindResult;
      // a viewport point (screenshot coordinates) → the element there and its ancestors, as locators
      if ('x' in target) return await page.pageCall('elementAt', { x: target.x, y: target.y }) as ElementAtResult;
      // same engine and the same compiled selector as act: what find lists is exactly what act would resolve
      const spec = target as Record<string, unknown>;
      const selector = targetToSelector(spec);
      if (!selector) throw new ActionError('invalid_target', 'find needs a selector, an aria ref (eN), a semantic locator (role/name/label/text/testid), or a point {x,y}', 'Pass one of: {ref} from observe, {selector}, {role,name}, {label}, {text}, {testid}, or {x,y}.');
      return await page.pageCall('find', { selector, fallback: fallbackSelector(spec), limit: target.limit ?? 20 }) as FindResult;
    });
  }

  /**
   * Linear text of a bounded document. Scrolls to mount lazy content, retains repeated text from distinct nodes, restores the scroll position.
   * No refs. A feed that grows without a bottom returns reason `unbounded` and the head already read — do not call it again to finish the feed.
   */
  async read(opts: ReadOptions = {}): Promise<ReadTextResult> {
    return this.use(async (page) => {
      if (opts.start !== undefined && !opts.readId) throw new ActionError('invalid_args', 'Continuing a read requires both readId and start.', 'Copy readId and nextStart from the previous tab_read result.');
      const r = await page.pageCall('readText', opts) as ReadTextResult;
      if (r.reason === 'stale') throw new ActionError('stale_read', 'This page no longer has that text capture.', 'Call tab_read without readId to start a new capture.');
      return r;
    });
  }

  /** wait + act in one call at the runtime edge: locate → wait actionable → hit-test → real input → settle. `method:'dom'` skips the mouse event. */
  async act(opts: ActOptions): Promise<Record<string, unknown>> {
    const { action } = opts;
    return this.use(async (page) => {
      try {
        const capture = this.ctx.rt.hasFeature('network');
        if (capture) await this.harvest(page);
        const networkFrom = this.ctx.state.netLog.get(this.id)?.seq ?? 0;
        // use the page already held by this.use(): calling this.reload()/back()/forward() here would re-enter the session lock and deadlock
        if (action === 'back' || action === 'forward' || action === 'reload') {
          const h = await page.history(action);
          if (capture) await this.harvest(page);
          return { action, ...h, delivery: 'applied', controlState: 'unverified', ...(capture && { network: { afterSequence: networkFrom, cursor: this.ctx.state.netLog.get(this.id)?.seq ?? networkFrom } }) };
        }
        if (action === 'scroll' && !opts.target) {
          // no target: wheel at the viewport centre
          const vp = await page.evaluate<{ x: number; y: number }>('({ x: innerWidth / 2, y: innerHeight / 2 })');
          opts = { ...opts, target: { x: vp.x, y: vp.y } };
        }
        if (!opts.target) throw new ActionError('missing_target', `action "${action}" needs a target`, 'Pass a target: a {ref} from observe, or a selector/role+name/label/text/testid.');
        const uploadFiles = action === 'upload' ? await inspectUploadFiles(opts.files) : undefined;
        const r = await page.act({ kind: action, target: opts.target as Record<string, unknown>, value: opts.value, files: opts.files, to: opts.to as Record<string, unknown> | undefined, direction: opts.direction, amount: opts.amount, timeoutMs: opts.timeoutMs, settleMs: opts.settleMs ?? 600, cursor: this.ctx.rt.cursorEnabled, ...(opts.method ? { method: opts.method } : {}) });
        if (capture) await this.harvest(page);
        const delivery = r.method === 'dom' || ['fill', 'check', 'uncheck', 'select', 'upload', 'focus'].includes(action) ? 'applied' : action === 'click' || action === 'dblclick' ? 'received' : 'dispatched';
        const controlVerified = uploadFiles
          ? r.fileSelection?.length === uploadFiles.length && r.fileSelection.every((file, index) => file.name === uploadFiles[index].name && file.size === uploadFiles[index].size)
          : r.verified === true || (action === 'check' && r.checked === true) || (action === 'uncheck' && r.checked === false) || (action === 'select' && Array.isArray(r.selected) && r.selected.length > 0);
        // Return the outcome and the fields needed to choose the next action.
        return {
          action,
          delivery,
          controlState: controlVerified ? 'verified' : 'unverified',
          ...(capture && { network: { afterSequence: networkFrom, cursor: this.ctx.state.netLog.get(this.id)?.seq ?? networkFrom } }),
          ...(r.matches_n > 1 ? { matches_n: r.matches_n } : {}),
          ...(r.navigated ? { navigated: true, ...(r.url !== undefined && { url: r.url }) } : {}),
          ...(r.ref ? { ref: r.ref } : {}),
          // a semantic target for the acted element, for hosts that turn a passing run into a replayable flow
          ...(action !== 'scroll' ? { stableLocator: stableLocator(r.selector) } : {}),
          ...(r.filled !== undefined ? { filled: r.filled, verified: r.verified, actual: r.actual } : {}),
          ...(r.checked !== undefined ? { checked: r.checked, changed: r.changed } : {}),
          ...(r.selected !== undefined ? { selected: r.selected } : {}),
          ...(r.files !== undefined ? { files: r.files } : {}),
          ...(r.fileSelection !== undefined ? { fileSelection: r.fileSelection } : {}),
          ...(r.fileSelectionError ? { fileSelectionError: r.fileSelectionError } : {}),
          ...(r.openedTabs?.length ? { openedTabs: r.openedTabs.map(({ page, tabId, url, title, pending }) => ({ ...(page && { tab: page }), tabId, url, title, ...(pending && { pending }) })) } : {}),
          ...(r.download ? { download: r.download } : {}),
          ...(action === 'click' && r.method === 'dom' ? { method: 'dom' as const } : {}),
        };
      } catch (err) {
        if (err instanceof ActionError) throw err;
        const e = err as { code?: string; message?: string; hint?: string; data?: unknown };
        throw new ActionError(e.code ?? 'action_failed', e.message ?? String(err), e.hint, e.data && typeof e.data === 'object' ? e.data as Record<string, unknown> : undefined);
      }
    });
  }

  /** WebMCP: tools the page itself registers via navigator.modelContext (page-provided tool source). */
  readonly webmcp = {
    list: async (): Promise<Array<{ name: string; description?: string; inputSchema?: unknown }>> => this.use(async (p) => {
      const r = await p.evaluate(`(async () => { const mc = navigator.modelContext || document.modelContext; if (!mc || typeof mc.getTools !== 'function') return []; const tools = await mc.getTools(); return (tools || []).map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })); })()`);
      return Array.isArray(r) ? r as Array<{ name: string; description?: string; inputSchema?: unknown }> : [];
    }),
    call: async (name: string, input: Record<string, unknown> = {}): Promise<unknown> => this.use(async (p) => {
      return p.evaluateWithArgs(`(async () => { const mc = navigator.modelContext || document.modelContext; if (!mc) throw new Error('page exposes no modelContext'); if (typeof mc.executeTool === 'function') return await mc.executeTool(name, input); const tools = await mc.getTools(); const t = (tools || []).find(x => x.name === name); if (!t || typeof t.execute !== 'function') throw new Error('unknown page tool ' + name); return await t.execute(input); })()`, { name, input });
    }),
  };

  /** Assert what the page must show now (polled up to timeoutMs). */
  async expect(what: Expectation, opts: { timeoutMs?: number } = {}): Promise<CheckResult> {
    return this.use(async (page) => {
      try { return await page.expect(what, opts); }
      catch (err) { const e = err as { code?: string; message?: string; hint?: string; extra?: Record<string, unknown> }; throw new ActionError(e.code ?? 'expectation_failed', e.message ?? String(err), e.hint, e.extra); }
    });
  }

  /** Read-only page evaluation. */
  async evaluate(js: string, opts: { allowWrite?: boolean; frame?: number } = {}): Promise<unknown> {
    if (!opts.allowWrite && WRITE_EVAL_RE.test(js)) throw new ActionError('evaluate_read_only', 'evaluate is read-only; use act() for clicks, typing, navigation and form changes', 'Pass allowWrite:true only when the user explicitly wants a scripted page change.');
    return this.use(async (page) => {
      return opts.frame !== undefined ? page.evaluateInFrame(js, opts.frame) : page.evaluate(js);
    });
  }

  /** Native alert/confirm/prompt dialogs block the page; commands fail with `dialog_open` until answered. */
  readonly dialog = {
    get: async (): Promise<DialogInfo | null> => this.use(async (p) => (await p.dialog('get')).dialog),
    accept: async (text?: string): Promise<DialogInfo | null> => this.use(async (p) => (await p.dialog('accept', text)).dialog),
    dismiss: async (): Promise<DialogInfo | null> => this.use(async (p) => (await p.dialog('dismiss')).dialog),
  };

  /** Console messages and uncaught exceptions since the tab was attached (the plugin's tab.dev.logs); cursor-paged like network.read. */
  readonly console = {
    read: async (opts: { afterSequence?: number; limit?: number; levels?: Array<'debug' | 'info' | 'log' | 'warn' | 'error'>; filter?: string } = {}) => this.use((p) => p.consoleLogs(opts)),
  };

  readonly network = {
    /** Bounded prefixes of live fetch SSEs. Match requestId with the final cursor-scoped response. */
    streams: async (filter: string) => this.use(async page => {
      const rows = await page.readNetworkCapture(true) as Array<Record<string, unknown>>;
      return rows.filter(row => row.done === false && String(row.url).includes(filter)).map(row => ({
        requestId: row.requestId, status: row.responseStatus, prefix: row.responsePreview,
      }));
    }),
    start: async (pattern = ''): Promise<boolean> => this.use((p) => p.startNetworkCapture(pattern)),
    mock: async (spec: import('../protocol.js').NetworkMockSpec): Promise<unknown> => this.use((p) => p.networkMock(spec)),
    clearMock: async (): Promise<unknown> => this.use((p) => p.networkMock()),
    /** The sequence of the newest captured request; pass it later as `afterSequence` to read only what came after. */
    cursor: async (): Promise<number> => this.use(async (p) => { await this.harvest(p); return this.ctx.state.netLog.get(this.id)?.seq ?? 0; }),
    list: async (opts: { filter?: string; limit?: number; afterSequence?: number } = {}): Promise<{ cursor: number; entries: Record<string, unknown>[]; hasMore: boolean }> => {
      const raw = await this.network.read({ pattern: opts.filter, limit: opts.limit ?? 30, afterSequence: opts.afterSequence });
      return { ...raw, entries: (raw.entries as Array<Record<string, unknown> & { seq: number }>).map(networkSummary) };
    },
    detail: async (opts: { seq?: number; requestId?: string; part?: 'request' | 'response'; start?: number; maxChars?: number }): Promise<Record<string, unknown>> => this.use(async (p) => {
      await this.harvest(p);
      const log = this.ctx.state.netLog.get(this.id);
      const entry = log?.entries.find((e) => opts.seq !== undefined ? e.seq === opts.seq : opts.requestId !== undefined && e.requestId === opts.requestId);
      if (!entry) throw new ActionError('network_entry_not_found', 'No captured request matches this seq or requestId.', 'Call network.list() and copy its seq.');
      return networkDetail(entry, opts);
    }),
    /**
     * Cursor-paged read: pass `afterSequence` from the previous result to get only new requests. Returns network rows
     * only; endpoint candidates come from the explicit `recon.discover(tab)` (not a hidden side effect of reading).
     */
    read: async (opts: { pattern?: string; limit?: number; includeStatic?: boolean; afterSequence?: number } = {}): Promise<{ cursor: number; entries: unknown[]; hasMore: boolean }> => this.use(async (p) => {
      await this.harvest(p);
      let log = this.ctx.state.netLog.get(this.id);
      // Interactive tabs use CDP capture as the authoritative log. Adapter tabs are not armed by default,
      // so they may fall back to Performance entries when their capture is empty.
      if ((!log || !log.entries.length) && p.surface === 'adapter') { this.logNetwork(await p.networkRequests(opts.includeStatic ?? false).catch(() => []) as Array<Record<string, unknown>>); log = this.ctx.state.netLog.get(this.id)!; }
      const after = opts.afterSequence ?? 0;
      const matching = (log?.entries ?? []).filter((e) => e.seq > after && (!opts.pattern || String(e.url ?? e.name ?? '').includes(opts.pattern)));
      const limit = opts.limit ?? 100;
      const page = matching.slice(0, limit);
      return { cursor: page.length ? page[page.length - 1].seq : after, entries: page, hasMore: matching.length > limit };
    }),
  };
  async cookies(domain: string): Promise<unknown[]> { return this.use((p) => p.getCookies({ domain })); }
  /**
   * Read one cookie's value at run time — useful for per-request tokens an adapter needs (csrf/ct0/
   * csrftoken/XSRF-TOKEN). Defaults to the current page's host. Returns undefined when the cookie is absent.
   */
  async cookie(name: string, opts: { domain?: string } = {}): Promise<string | undefined> {
    let domain = opts.domain;
    if (!domain) { const u = await this.url().catch(() => null); try { domain = u ? new URL(u).hostname : undefined; } catch { domain = undefined; } }
    const list = await this.use((p) => p.getCookies(domain ? { domain } : {})) as Array<{ name?: string; value?: string }>;
    return list.find((c) => c?.name === name)?.value;
  }
  /** Fetch JSON through the page (its cookies and origin) after verifying the endpoint. */
  /** Send an HTTP request from this page with its login session (storage values filled into `${name}`, secrets masked). Without `request`, only checks the values resolve. */
  async request(opts: PageRequestOptions): Promise<PageResponse | { ready: true; origin: string }> { return this.use((p) => pageRequest(p, opts)); }
  async fetchJson(url: string, opts: Record<string, unknown> = {}): Promise<unknown> { return this.use((p) => p.fetchJson(url, opts as never)); }
  async frames(): Promise<Array<{ index: number; frameId: string; url: string; name: string; crossOrigin?: boolean; oopif?: boolean }>> { return this.use((p) => p.frames()); }
  /** Wait for the page download begun after a tab_act cursor, then check Chrome's file state. */
  async download(afterSequence: number, timeoutMs = 30_000): Promise<DownloadWaitResult> { return this.use((p) => p.waitForDownload(afterSequence, timeoutMs)); }
}
