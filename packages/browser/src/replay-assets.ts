import { createHash } from 'node:crypto';
import type {
  BrowserContext,
  Frame,
  Page,
  Request,
  Response,
} from 'playwright';

/**
 * The images, fonts and stylesheets a recorded page loaded, saved by content.
 *
 * rrweb records the DOM, not the bytes behind it: a replay asks the target for
 * every image and font again. From the LocalQA page that fails twice over —
 * the app CSP only allows 'self', and cross-origin fonts also need CORS headers
 * the target does not send — and it breaks for good once the target redeploys
 * and its hashed asset names change. So the browser keeps what it already
 * downloaded, the worker stores it once per project, and the player points the
 * recorded URLs at those copies.
 *
 * Only static resources are kept (no documents, XHR or media), only GET 200
 * responses, and never a URL that carries a saved credential.
 */

/** One file above this is not kept; the replay falls back to the target URL. */
export const REPLAY_ASSET_MAX_BYTES = 10 * 1024 * 1024;
/** Distinct bytes one task may keep. */
export const REPLAY_ASSETS_MAX_TOTAL_BYTES = 60 * 1024 * 1024;
/** URLs one task may map (ReplayAssetManifest maxItems). */
export const REPLAY_ASSETS_MAX_URLS = 2000;
const MAX_URL_LENGTH = 8192;

const RESOURCE_TYPES = new Set(['image', 'font', 'stylesheet']);

/** The media types the store accepts (migration 038 checks the same list). */
export const REPLAY_ASSET_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/svg+xml',
  'image/x-icon',
  'image/bmp',
  'font/woff',
  'font/woff2',
  'font/ttf',
  'font/otf',
  'application/vnd.ms-fontobject',
  'text/css',
]);

const ALIASES: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'image/vnd.microsoft.icon': 'image/x-icon',
  'image/ico': 'image/x-icon',
  'application/font-woff': 'font/woff',
  'application/x-font-woff': 'font/woff',
  'application/font-woff2': 'font/woff2',
  'application/x-font-woff2': 'font/woff2',
  'application/x-font-ttf': 'font/ttf',
  'application/x-font-truetype': 'font/ttf',
  'application/font-sfnt': 'font/ttf',
  'font/sfnt': 'font/ttf',
  'application/x-font-otf': 'font/otf',
  'application/x-font-opentype': 'font/otf',
  'application/font-otf': 'font/otf',
};

const BY_EXTENSION: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  eot: 'application/vnd.ms-fontobject',
};

/** Servers often label fonts (and some images) as generic bytes. */
const GENERIC = new Set([
  '',
  'application/octet-stream',
  'binary/octet-stream',
  'application/unknown',
  'text/plain',
]);

const fitsResource = (mediaType: string, resourceType: string): boolean =>
  resourceType === 'stylesheet'
    ? mediaType === 'text/css'
    : resourceType === 'image'
      ? mediaType.startsWith('image/')
      : mediaType.startsWith('font/') ||
        mediaType === 'application/vnd.ms-fontobject';

/**
 * The stored media type of one response, or null when it is not a replayable
 * image/font/stylesheet. A stylesheet must say text/css (browsers refuse it
 * otherwise); images and fonts labelled as generic bytes go by extension.
 */
export function replayAssetMediaType(
  contentType: string | null | undefined,
  url: string,
  resourceType: string,
): string | null {
  if (!RESOURCE_TYPES.has(resourceType)) return null;
  const declared = (contentType ?? '').split(';')[0]!.trim().toLowerCase();
  const normalized = ALIASES[declared] ?? declared;
  if (REPLAY_ASSET_MEDIA_TYPES.has(normalized))
    return fitsResource(normalized, resourceType) ? normalized : null;
  if (resourceType === 'stylesheet' || !GENERIC.has(normalized)) return null;
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return null;
  }
  const extension = (path.split('.').pop() ?? '').toLowerCase();
  const guessed = BY_EXTENSION[extension];
  return guessed && fitsResource(guessed, resourceType) ? guessed : null;
}

export interface ReplayAssetFile {
  sha256: string;
  mediaType: string;
  data: Buffer;
}

export interface ReplayAssetCapture {
  /** Every recorded URL (redirect sources included) and the bytes it served. */
  urls: Array<{ url: string; sha256: string }>;
  files: ReplayAssetFile[];
  /** Assets that were not kept because of a cap. */
  skipped: number;
}

export interface ReplayAssetCollectorOptions {
  /** True when a URL carries a saved credential; such a URL is never kept. */
  isSensitiveUrl: (url: string) => boolean;
  /** Optional page-origin isolation predicate; responses from disallowed pages are dropped. */
  isPageAllowed?: ((page: Page) => boolean) | undefined;
  /** Optional URL-origin isolation predicate used for child iframes and frame-less responses. */
  isUrlAllowed?: ((url: string) => boolean) | undefined;
  maxAssetBytes?: number;
  maxTotalBytes?: number;
  maxUrls?: number;
}

/** The URL and every URL that redirected to it, as the page referenced them. */
function requestUrls(request: Request, finalUrl: string): string[] {
  const urls = [finalUrl];
  let previous = request.redirectedFrom();
  for (let hops = 0; previous && hops < 20; hops += 1) {
    urls.push(previous.url());
    previous = previous.redirectedFrom();
  }
  return urls;
}

export class ReplayAssetCollector {
  readonly #byUrl = new Map<string, string>();
  readonly #files = new Map<string, ReplayAssetFile>();
  readonly #pending = new Set<Promise<void>>();
  #context: BrowserContext | null = null;
  readonly #onResponse = (response: Response): void =>
    this.#collectResponse(response);
  readonly #isSensitiveUrl: (url: string) => boolean;
  readonly #isPageAllowed: ((page: Page) => boolean) | undefined;
  readonly #isUrlAllowed: ((url: string) => boolean) | undefined;
  readonly #maxAssetBytes: number;
  readonly #maxTotalBytes: number;
  readonly #maxUrls: number;
  #totalBytes = 0;
  #skipped = 0;
  #stopped = false;
  #generation = 0;

  constructor(options: ReplayAssetCollectorOptions) {
    this.#isSensitiveUrl = options.isSensitiveUrl;
    this.#isPageAllowed = options.isPageAllowed;
    this.#isUrlAllowed = options.isUrlAllowed;
    this.#maxAssetBytes = options.maxAssetBytes ?? REPLAY_ASSET_MAX_BYTES;
    this.#maxTotalBytes =
      options.maxTotalBytes ?? REPLAY_ASSETS_MAX_TOTAL_BYTES;
    this.#maxUrls = options.maxUrls ?? REPLAY_ASSETS_MAX_URLS;
  }

  attach(context: BrowserContext): void {
    if (this.#context === context) return;
    if (this.#context) this.#context.off('response', this.#onResponse);
    this.#context = context;
    context.on('response', this.#onResponse);
  }

  /** No new responses are kept; reads already started still finish. */
  stop(): void {
    this.#stopped = true;
  }

  /** Prevent in-flight body reads from publishing material after a privacy reset. */
  clear(): void {
    this.#stopped = true;
    this.#generation += 1;
    this.#byUrl.clear();
    this.#files.clear();
    this.#totalBytes = 0;
    this.#skipped = 0;
  }

  /** Release all task-owned asset state and detach from its browser context. */
  dispose(): void {
    this.clear();
    try {
      if (this.#context) this.#context.off('response', this.#onResponse);
    } catch {
      // A closing context must not prevent its in-memory assets being released.
    }
    this.#context = null;
    this.#pending.clear();
  }

  /** Wait for the bodies being read (callers bound this with a timeout). */
  async settle(): Promise<void> {
    while (this.#pending.size > 0) await Promise.allSettled([...this.#pending]);
  }

  snapshot(): ReplayAssetCapture {
    return {
      urls: [...this.#byUrl].map(([url, sha256]) => ({ url, sha256 })),
      files: [...this.#files.values()],
      skipped: this.#skipped,
    };
  }

  #isBlankOrSrcdocUrl(url: string): boolean {
    return /^about:(?:blank|srcdoc)(?:[?#].*)?$/i.test(url.trim());
  }

  #checkUrlAllowed(url: string): boolean {
    if (!this.#isUrlAllowed) return true;
    try {
      return this.#isUrlAllowed(url);
    } catch {
      return false;
    }
  }

  #checkPageAllowed(page: Page): boolean {
    if (this.#isPageAllowed) {
      try {
        return this.#isPageAllowed(page);
      } catch {
        return false;
      }
    }
    if (this.#isUrlAllowed) {
      try {
        const pageUrl =
          typeof (page as { url?: unknown }).url === 'function'
            ? page.url()
            : '';
        return Boolean(pageUrl) && this.#checkUrlAllowed(pageUrl);
      } catch {
        return false;
      }
    }
    return true;
  }

  #isResponseAllowed(response: Response, finalUrl: string): boolean {
    if (!this.#isPageAllowed && !this.#isUrlAllowed) return true;
    if (typeof (response as { frame?: unknown }).frame === 'function') {
      let frame: Frame;
      try {
        frame = response.frame();
      } catch {
        // Fail closed when Playwright cannot attribute a response to a live
        // frame (detached frame or newly opened popup navigation race).
        return false;
      }
      if (!frame) return false;
      let page: Page | null;
      try {
        page =
          typeof (frame as { page?: unknown }).page === 'function'
            ? frame.page()
            : null;
      } catch {
        return false;
      }
      if (page) {
        if (!this.#checkPageAllowed(page)) return false;
        let mainFrame: Frame | null;
        try {
          mainFrame =
            typeof (page as { mainFrame?: unknown }).mainFrame === 'function'
              ? page.mainFrame()
              : null;
        } catch {
          return false;
        }
        if (mainFrame && frame !== mainFrame && this.#isUrlAllowed) {
          const visited = new Set<Frame>();
          let cursor: Frame | null = frame;
          while (cursor && cursor !== mainFrame && !visited.has(cursor)) {
            visited.add(cursor);
            let frameUrl: string;
            try {
              frameUrl =
                typeof (cursor as { url?: unknown }).url === 'function'
                  ? cursor.url()
                  : '';
            } catch {
              return false;
            }
            if (
              !this.#isBlankOrSrcdocUrl(frameUrl) &&
              !this.#checkUrlAllowed(frameUrl)
            ) {
              return false;
            }
            try {
              cursor =
                typeof (cursor as { parentFrame?: unknown }).parentFrame ===
                'function'
                  ? cursor.parentFrame()
                  : null;
            } catch {
              return false;
            }
          }
        }
        return true;
      }
      if (
        this.#isUrlAllowed &&
        typeof (frame as { url?: unknown }).url === 'function'
      ) {
        try {
          return this.#checkUrlAllowed(frame.url());
        } catch {
          return false;
        }
      }
      return false;
    }
    return this.#isUrlAllowed ? this.#checkUrlAllowed(finalUrl) : true;
  }

  #collectResponse(response: Response): void {
    if (this.#stopped) return;
    try {
      const request = response.request();
      const resourceType = request.resourceType();
      if (request.method() !== 'GET' || !RESOURCE_TYPES.has(resourceType))
        return;
      if (response.status() !== 200) return;
      const finalUrl = response.url();
      if (!this.#isResponseAllowed(response, finalUrl)) return;
      const urls = requestUrls(request, finalUrl).filter(
        (url) =>
          /^https?:\/\//i.test(url) &&
          url.length <= MAX_URL_LENGTH &&
          !this.#byUrl.has(url),
      );
      if (urls.length === 0) return;
      if (urls.some((url) => this.#isSensitiveUrl(url))) return;
      const mediaType = replayAssetMediaType(
        response.headers()['content-type'],
        finalUrl,
        resourceType,
      );
      if (!mediaType) return;
      const declared = Number(response.headers()['content-length']);
      if (Number.isFinite(declared) && declared > this.#maxAssetBytes) {
        this.#skipped += 1;
        return;
      }
      const generation = this.#generation;
      const read = this.#keep(response, urls, mediaType, generation);
      this.#pending.add(read);
      void read.finally(() => this.#pending.delete(read));
    } catch {
      // Evidence collection never fails the browser task.
    }
  }

  async #keep(
    response: Response,
    urls: string[],
    mediaType: string,
    generation: number,
  ): Promise<void> {
    let data: Buffer;
    try {
      data = await response.body();
    } catch {
      return;
    }
    if (
      data.byteLength === 0 ||
      this.#stopped ||
      generation !== this.#generation
    )
      return;
    if (data.byteLength > this.#maxAssetBytes) {
      this.#skipped += 1;
      return;
    }
    const sha256 = createHash('sha256').update(data).digest('hex');
    if (!this.#files.has(sha256)) {
      if (this.#totalBytes + data.byteLength > this.#maxTotalBytes) {
        this.#skipped += 1;
        return;
      }
      this.#files.set(sha256, { sha256, mediaType, data });
      this.#totalBytes += data.byteLength;
    }
    for (const url of urls) {
      if (this.#byUrl.has(url)) continue;
      if (this.#byUrl.size >= this.#maxUrls) {
        this.#skipped += 1;
        return;
      }
      this.#byUrl.set(url, sha256);
    }
  }
}
