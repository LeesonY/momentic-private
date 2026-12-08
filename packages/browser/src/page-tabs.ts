import { randomUUID } from 'node:crypto';
import type { BrowserContext, Frame, Page } from 'playwright';
import type { OpenPageSummary } from '@localqa/contracts';
import { STABLE_REASON_CODES, type StableReasonCode } from './types.js';
import type { PolicyInterceptor } from './policy.js';
import { sanitizeText, sanitizeUrl } from './redaction.js';
import { normalizeMainDocumentOrigin } from './snapshot.js';

const MAX_OPEN_PAGES = 20;
const NEW_PAGE_URL_WAIT_MS = 400;
const NEW_PAGE_DOM_WAIT_MS = 400;
const SWITCH_PAGE_URL_WAIT_MS = 500;
const SWITCH_PAGE_DOM_WAIT_MS = 5000;
/** A background tab whose renderer is busy (or wedged) must not hold every
 * snapshot of the active page: page.title() has no timeout of its own. */
const TAB_TITLE_READ_MS = 1000;

export function isPageClosed(page: Page | null | undefined): boolean {
  if (!page) return true;
  if (typeof (page as { isClosed?: unknown }).isClosed === 'function') {
    try {
      return page.isClosed();
    } catch {
      return true;
    }
  }
  return false;
}

export function safePageUrl(page: Page | null | undefined): string {
  if (!page || typeof (page as { url?: unknown }).url !== 'function') return '';
  try {
    return page.url() || '';
  } catch {
    return '';
  }
}

export function isTargetClosedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /target.*closed|page.*closed|browser.*closed|execution context was destroyed|frame was detached/i.test(
    message,
  );
}

function formatAllowedDisplayUrl(
  rawUrl: string,
  redact: (value: string) => string,
): string {
  let cleaned = rawUrl;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = '';
      parsed.password = '';
      cleaned = parsed.toString();
    }
  } catch {
    // Keep rawUrl for sanitizeUrl fallback.
  }
  return redact(sanitizeUrl(cleaned)).slice(0, 8192);
}

function formatBlockedDisplayUrl(
  rawUrl: string,
  redact: (value: string) => string,
): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed === 'about:blank') return 'about:blank';
  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol === 'http:' || protocol === 'https:') {
      return redact(parsed.origin).slice(0, 8192);
    }
    if (protocol === 'about:' && parsed.pathname.toLowerCase() === 'blank') {
      return 'about:blank';
    }
    return protocol || '[non-http]';
  } catch {
    return '[non-http]';
  }
}

export interface PageTabManagerOptions {
  context: BrowserContext;
  initialPage: Page;
  initialPageId: string;
  policy: PolicyInterceptor;
  redactText?: ((value: string) => string) | undefined;
  onPageRegistered?: ((page: Page, pageId: string) => void) | undefined;
  onPageClosed?:
    ((closedPageId: string, activeChanged: boolean) => void) | undefined;
}

export interface CollectOpenPagesOptions {
  includeOpenedByAction?: boolean | undefined;
  skipWait?: boolean | undefined;
  signal?: AbortSignal | undefined;
  activeTitle?: string | null | undefined;
}

export type SwitchPageResult =
  | { status: 'succeeded'; pageId: string; page: Page; previousPageId: string }
  | { status: 'failed' | 'denied'; reasonCode: StableReasonCode };

export class PageTabManager {
  private readonly pages = new Map<string, Page>();
  private readonly pageIds = new Map<Page, string>();
  private readonly openerPageIds = new Map<string, string | null>();
  private readonly activeHistory: string[] = [];
  private readonly openedDuringAction = new Set<string>();
  private readonly policy: PolicyInterceptor;
  private readonly redactText: ((value: string) => string) | undefined;
  private readonly onPageRegistered:
    ((page: Page, pageId: string) => void) | undefined;
  private readonly onPageClosed:
    ((closedPageId: string, activeChanged: boolean) => void) | undefined;
  private _activePageId: string;
  private _activePage: Page;

  constructor(options: PageTabManagerOptions) {
    this.policy = options.policy;
    this.redactText = options.redactText;
    this.onPageRegistered = options.onPageRegistered;
    this.onPageClosed = options.onPageClosed;

    this._activePageId = options.initialPageId;
    this._activePage = options.initialPage;
    this.pages.set(options.initialPageId, options.initialPage);
    this.pageIds.set(options.initialPage, options.initialPageId);
    this.openerPageIds.set(options.initialPageId, null);
    this.activeHistory.push(options.initialPageId);
    this.attachCloseListener(options.initialPageId, options.initialPage);

    if (typeof (options.context as { on?: unknown })?.on === 'function') {
      options.context.on('page', (newPage) => {
        this.registerPopupPage(newPage);
      });
    }
  }

  public get activePageId(): string {
    this.reconcileActivePage();
    return this._activePageId;
  }

  public get activePage(): Page {
    this.reconcileActivePage();
    return this._activePage;
  }

  public beginAction(): void {
    this.openedDuringAction.clear();
  }

  public getPageById(id: string): Page | undefined {
    const page = this.pages.get(id);
    return page && !isPageClosed(page) ? page : undefined;
  }

  public getPageId(page: Page): string | undefined {
    return this.pageIds.get(page);
  }

  public getPages(): Page[] {
    return [...this.pages.values()].filter((page) => !isPageClosed(page));
  }

  public isPageAlive(pageId: string): boolean {
    const page = this.pages.get(pageId);
    return Boolean(page && !isPageClosed(page));
  }

  public isPageAllowed(page: Page | null | undefined): boolean {
    if (!page || isPageClosed(page)) return false;
    const url = safePageUrl(page);
    return Boolean(url) && this.policy.checkNavigationUrl(url).allowed;
  }

  public reconcileActivePage(): { pageId: string; page: Page } | null {
    if (isPageClosed(this._activePage)) {
      this.handlePageClosed(this._activePageId, this._activePage);
    }
    return !isPageClosed(this._activePage)
      ? { pageId: this._activePageId, page: this._activePage }
      : null;
  }

  public restoreActivePage(pageId: string): boolean {
    const page = this.getPageById(pageId);
    if (!page) return false;
    this.setActive(pageId, page);
    return true;
  }

  private setActive(pageId: string, page: Page): void {
    this._activePageId = pageId;
    this._activePage = page;
    const idx = this.activeHistory.lastIndexOf(pageId);
    if (idx !== -1) this.activeHistory.splice(idx, 1);
    this.activeHistory.push(pageId);
  }

  private attachCloseListener(pageId: string, page: Page): void {
    if (typeof (page as { on?: unknown }).on === 'function') {
      page.on('close', () => {
        this.handlePageClosed(pageId, page);
      });
    }
  }

  private registerPopupPage(newPage: Page): void {
    if (!newPage || this.pageIds.has(newPage) || isPageClosed(newPage)) return;
    const newPageId = randomUUID();
    const fallbackOpenerId = this._activePageId;
    this.pages.set(newPageId, newPage);
    this.pageIds.set(newPage, newPageId);
    this.openerPageIds.set(newPageId, fallbackOpenerId);
    this.openedDuringAction.add(newPageId);

    if (typeof (newPage as { opener?: unknown }).opener === 'function') {
      void Promise.resolve()
        .then(() => newPage.opener())
        .then((opener) => {
          if (!opener || !this.pages.has(newPageId)) return;
          const openerId = this.pageIds.get(opener);
          if (openerId && openerId !== newPageId) {
            this.openerPageIds.set(newPageId, openerId);
          }
        })
        .catch(() => {});
    }

    this.onPageRegistered?.(newPage, newPageId);
    this.attachCloseListener(newPageId, newPage);

    if (isPageClosed(newPage)) {
      this.handlePageClosed(newPageId, newPage);
    }
  }

  private pickFallbackActivePage(
    closedPageId: string,
    parentOpener: string | null,
  ): { pageId: string; page: Page } | null {
    // Candidates in preference order: opener chain, most-recently-active
    // stack, then any remaining live page.
    const ordered: string[] = [];
    const visited = new Set<string>([closedPageId]);
    let cursor = parentOpener;
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      ordered.push(cursor);
      cursor = this.openerPageIds.get(cursor) ?? null;
    }
    for (let i = this.activeHistory.length - 1; i >= 0; i--)
      ordered.push(this.activeHistory[i]!);
    for (const id of this.pages.keys()) ordered.push(id);

    const live: Array<{ pageId: string; page: Page }> = [];
    const seen = new Set<string>([closedPageId]);
    for (const id of ordered) {
      if (seen.has(id)) continue;
      seen.add(id);
      const candidate = this.pages.get(id);
      if (candidate && !isPageClosed(candidate))
        live.push({ pageId: id, page: candidate });
    }
    // A close must never activate a page the agent could not switch_page to
    // (e.g. the cross-origin opener of an allowed popup): prefer pages inside
    // allowedOrigins at every step, and only fall back to another live page
    // when none is allowed.
    return (
      live.find((entry) => this.isPageAllowed(entry.page)) ?? live[0] ?? null
    );
  }

  private async readTitleBounded(page: Page): Promise<string> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        page.title().catch(() => ''),
        new Promise<string>((resolve) => {
          timer = setTimeout(() => resolve(''), TAB_TITLE_READ_MS);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private handlePageClosed(closedPageId: string, closedPage: Page): void {
    const tracked = this.pages.get(closedPageId);
    if (!tracked && this._activePageId !== closedPageId) return;

    if (tracked === closedPage) this.pages.delete(closedPageId);
    if (this.pageIds.get(closedPage) === closedPageId) {
      this.pageIds.delete(closedPage);
    }
    this.openedDuringAction.delete(closedPageId);

    for (let i = this.activeHistory.length - 1; i >= 0; i--) {
      if (this.activeHistory[i] === closedPageId) {
        this.activeHistory.splice(i, 1);
      }
    }

    const parentOpener = this.openerPageIds.get(closedPageId) ?? null;
    for (const [childId, openerId] of this.openerPageIds) {
      if (openerId === closedPageId) {
        this.openerPageIds.set(childId, parentOpener);
      }
    }
    this.openerPageIds.delete(closedPageId);

    let activeChanged = false;
    if (this._activePageId === closedPageId) {
      const fallback = this.pickFallbackActivePage(closedPageId, parentOpener);
      if (fallback) {
        this.setActive(fallback.pageId, fallback.page);
        activeChanged = true;
      }
    }

    this.onPageClosed?.(closedPageId, activeChanged);
  }

  private async waitForNonBlankUrl(
    page: Page,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted || isPageClosed(page)) return;
    const current = safePageUrl(page);
    if (current && current !== 'about:blank') return;
    if (typeof (page as { on?: unknown }).on !== 'function') return;

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (typeof (page as { off?: unknown }).off === 'function') {
          page.off('framenavigated', onNavigated);
          page.off('close', done);
        }
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const onNavigated = (frame: Frame) => {
        try {
          const isMain =
            typeof (page as { mainFrame?: unknown }).mainFrame === 'function'
              ? frame === page.mainFrame()
              : true;
          if (!isMain) return;
          const nextUrl = safePageUrl(page);
          if (nextUrl && nextUrl !== 'about:blank') done();
        } catch {
          // Ignore detached frames or non-standard mock objects.
        }
      };
      const timer = setTimeout(done, timeoutMs);
      page.on('framenavigated', onNavigated);
      page.on('close', done);
      signal?.addEventListener('abort', done, { once: true });

      // Re-check after attaching listeners to close any microtask race.
      const recheck = safePageUrl(page);
      if (
        isPageClosed(page) ||
        signal?.aborted ||
        (recheck && recheck !== 'about:blank')
      ) {
        done();
      }
    });
  }

  private async waitForDomContentLoaded(
    page: Page,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted || isPageClosed(page)) return;
    if (
      typeof (page as { waitForLoadState?: unknown }).waitForLoadState !==
      'function'
    ) {
      return;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        page
          .waitForLoadState('domcontentloaded', { timeout: timeoutMs })
          .catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs + 50);
          if (signal) {
            onAbort = () => resolve();
            signal.addEventListener('abort', onAbort, { once: true });
          }
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  public async collectOpenPages(
    options: CollectOpenPagesOptions = {},
  ): Promise<OpenPageSummary[] | undefined> {
    this.reconcileActivePage();

    const liveEntries: Array<[string, Page]> = [];
    for (const [pageId, page] of this.pages) {
      if (!isPageClosed(page)) liveEntries.push([pageId, page]);
    }
    if (liveEntries.length < 2) return undefined;

    let selected: Array<[string, Page]>;
    if (liveEntries.length <= MAX_OPEN_PAGES) {
      selected = liveEntries;
    } else {
      selected = liveEntries.slice(0, MAX_OPEN_PAGES);
      if (!selected.some(([id]) => id === this._activePageId)) {
        const activeEntry = liveEntries.find(
          ([id]) => id === this._activePageId,
        );
        if (activeEntry) {
          selected = [...liveEntries.slice(0, MAX_OPEN_PAGES - 1), activeEntry];
        }
      }
    }

    const includeOpenedByAction = options.includeOpenedByAction !== false;
    const skipWait = options.skipWait === true;
    const signal = options.signal;

    if (includeOpenedByAction && !skipWait && !signal?.aborted) {
      for (const [pageId, page] of selected) {
        if (!this.openedDuringAction.has(pageId)) continue;
        if (signal?.aborted || isPageClosed(page)) continue;
        let url = safePageUrl(page);
        if (!url || url === 'about:blank') {
          await this.waitForNonBlankUrl(page, NEW_PAGE_URL_WAIT_MS, signal);
          url = safePageUrl(page);
        }
        if (signal?.aborted || isPageClosed(page)) continue;
        // Stop immediately for cross-origin, non-HTTP, or restricted URLs:
        // never wait on DOM or read titles for non-switchable tabs.
        if (url && this.policy.checkNavigationUrl(url).allowed) {
          await this.waitForDomContentLoaded(
            page,
            NEW_PAGE_DOM_WAIT_MS,
            signal,
          );
        }
      }
    }

    const surviving = selected.filter(([, page]) => !isPageClosed(page));
    if (surviving.length < 2) return undefined;

    const activeOrigin = normalizeMainDocumentOrigin(
      safePageUrl(this._activePage),
    );
    const redact = (value: string) =>
      this.redactText ? this.redactText(value) : value;

    const summaries: OpenPageSummary[] = [];
    for (const [pageId, page] of surviving) {
      if (isPageClosed(page)) continue;
      const rawUrl = safePageUrl(page);
      const switchable =
        Boolean(rawUrl) && this.policy.checkNavigationUrl(rawUrl).allowed;
      const tabOrigin = normalizeMainDocumentOrigin(rawUrl);
      const sameOrigin =
        activeOrigin !== null &&
        tabOrigin !== null &&
        activeOrigin === tabOrigin;
      const active = pageId === this._activePageId;
      const openedByAction =
        includeOpenedByAction && this.openedDuringAction.has(pageId);

      if (!switchable) {
        summaries.push({
          pageId,
          displayUrl: formatBlockedDisplayUrl(rawUrl, redact),
          title: '',
          active,
          openedByAction,
          sameOrigin,
          switchable: false,
        });
        continue;
      }

      let displayUrl = formatAllowedDisplayUrl(rawUrl, redact);
      let title = '';
      if (active && typeof options.activeTitle === 'string') {
        title = redact(sanitizeText(options.activeTitle)).slice(0, 500);
      } else if (typeof (page as { title?: unknown }).title === 'function') {
        const rawTitle = await this.readTitleBounded(page);
        // Re-check policy after async title read against redirect races.
        const postUrl = safePageUrl(page);
        const stillAllowed =
          Boolean(postUrl) && this.policy.checkNavigationUrl(postUrl).allowed;
        if (!stillAllowed) {
          const postOrigin = normalizeMainDocumentOrigin(postUrl);
          summaries.push({
            pageId,
            displayUrl: formatBlockedDisplayUrl(postUrl, redact),
            title: '',
            active,
            openedByAction,
            sameOrigin:
              activeOrigin !== null &&
              postOrigin !== null &&
              activeOrigin === postOrigin,
            switchable: false,
          });
          continue;
        }
        displayUrl = formatAllowedDisplayUrl(postUrl, redact);
        title = redact(sanitizeText(rawTitle || '')).slice(0, 500);
      }

      summaries.push({
        pageId,
        displayUrl,
        title,
        active,
        openedByAction,
        sameOrigin,
        switchable: true,
      });
    }

    return summaries.length >= 2
      ? summaries.slice(0, MAX_OPEN_PAGES)
      : undefined;
  }

  public async switchPage(
    pageId: string,
    options: { signal?: AbortSignal | undefined } = {},
  ): Promise<SwitchPageResult> {
    const signal = options.signal;
    if (signal?.aborted) throw new Error(STABLE_REASON_CODES.USER_CANCELLED);

    this.reconcileActivePage();
    const targetPage = this.pages.get(pageId);
    if (!targetPage || isPageClosed(targetPage)) {
      return {
        status: 'failed',
        reasonCode: STABLE_REASON_CODES.TARGET_NOT_FOUND,
      };
    }

    const urlBeforeWait = safePageUrl(targetPage);
    if (!urlBeforeWait || urlBeforeWait === 'about:blank') {
      await this.waitForNonBlankUrl(
        targetPage,
        SWITCH_PAGE_URL_WAIT_MS,
        signal,
      );
      if (signal?.aborted) throw new Error(STABLE_REASON_CODES.USER_CANCELLED);
      if (isPageClosed(targetPage)) {
        return {
          status: 'failed',
          reasonCode: STABLE_REASON_CODES.TARGET_NOT_FOUND,
        };
      }
    }

    // First policy gate before touching DOM or waiting for load state.
    const firstUrl = safePageUrl(targetPage);
    const firstCheck = this.policy.checkNavigationUrl(firstUrl);
    if (!firstCheck.allowed) {
      return {
        status: 'denied',
        reasonCode:
          firstCheck.reasonCode ?? STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
      };
    }

    await this.waitForDomContentLoaded(
      targetPage,
      SWITCH_PAGE_DOM_WAIT_MS,
      signal,
    );
    if (signal?.aborted) throw new Error(STABLE_REASON_CODES.USER_CANCELLED);
    if (isPageClosed(targetPage)) {
      return {
        status: 'failed',
        reasonCode: STABLE_REASON_CODES.TARGET_NOT_FOUND,
      };
    }

    // Second policy gate after domcontentloaded (TOCTOU guard for redirects).
    const secondUrl = safePageUrl(targetPage);
    const secondCheck = this.policy.checkNavigationUrl(secondUrl);
    if (!secondCheck.allowed) {
      return {
        status: 'denied',
        reasonCode:
          secondCheck.reasonCode ?? STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
      };
    }

    const previousPageId = this._activePageId;
    this.setActive(pageId, targetPage);
    if (
      typeof (targetPage as { bringToFront?: unknown }).bringToFront ===
      'function'
    ) {
      await targetPage.bringToFront().catch(() => {});
    }

    if (isPageClosed(targetPage)) {
      this.reconcileActivePage();
      return {
        status: 'failed',
        reasonCode: STABLE_REASON_CODES.TARGET_NOT_FOUND,
      };
    }

    // Final policy gate after focus activation.
    const thirdUrl = safePageUrl(targetPage);
    const thirdCheck = this.policy.checkNavigationUrl(thirdUrl);
    if (!thirdCheck.allowed) {
      this.restoreActivePage(previousPageId);
      return {
        status: 'denied',
        reasonCode:
          thirdCheck.reasonCode ?? STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
      };
    }

    return {
      status: 'succeeded',
      pageId,
      page: targetPage,
      previousPageId,
    };
  }
}
