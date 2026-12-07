import type { BrowserContext, CDPSession, Page, Request } from 'playwright';
import type { BrowserWriteEvidence } from './port.js';

/**
 * Evidence for a classified business write that the click/Enter did not use
 * any write channel. It only ever lets a caller settle a write intent as
 * "no write happened"; it never relaxes a grant. Any doubt (a setup failure,
 * a non-GET request anywhere in the context, a new page, a native form
 * submission or a WebSocket frame) reports `mutationObserved: true`.
 */
export interface WriteEvidenceWatch {
  finish(): Promise<BrowserWriteEvidence>;
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function isMutatingRequest(request: Pick<Request, 'method'>): boolean {
  return !READ_METHODS.has(request.method().toUpperCase());
}

/**
 * Start before the first driver command. `socketFrames` counts frames sent
 * by every WebSocket of this browser context since its pages were created.
 */
export async function watchWriteEvidence(
  page: Page,
  socketFrames: () => number,
): Promise<WriteEvidenceWatch> {
  const context: BrowserContext = page.context();
  const knownPages = new Set(context.pages());
  let mutatingRequests = 0;
  let newPages = 0;
  let formSubmissions = 0;
  let unsure = false;
  const onRequest = (request: Request) => {
    if (isMutatingRequest(request)) mutatingRequests++;
  };
  const onPage = (candidate: Page) => {
    if (!knownPages.has(candidate)) newPages++;
  };
  context.on('request', onRequest);
  context.on('page', onPage);
  page.on('popup', onPage);
  const framesBefore = socketFrames();
  let cdp: CDPSession | undefined;
  try {
    cdp = await context.newCDPSession(page);
    cdp.on('Page.frameRequestedNavigation', (event) => {
      if (/^formSubmission/i.test(String(event.reason ?? '')))
        formSubmissions++;
    });
    await cdp.send('Page.enable');
  } catch {
    // No proof of the absence of a form submission: stay conservative.
    unsure = true;
  }
  let finished: Promise<BrowserWriteEvidence> | undefined;
  return {
    finish: () =>
      (finished ??= (async () => {
        context.off('request', onRequest);
        context.off('page', onPage);
        page.off('popup', onPage);
        await cdp?.detach().catch(() => {});
        const mutationObserved =
          unsure ||
          mutatingRequests > 0 ||
          newPages > 0 ||
          formSubmissions > 0 ||
          socketFrames() !== framesBefore;
        return { mutationObserved };
      })()),
  };
}
