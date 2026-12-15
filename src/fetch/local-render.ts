// ─── Local Chromium render rung (free) ──────────────────────────────────────
//
// Renders a JS-only page with a LOCAL headless Chromium — no service, no vendor,
// no per-call cost. Once a machine has run `npx playwright install chromium`, the
// whole render story is free; the remote service and vendor lane become fallbacks
// for environments that cannot run a browser.
//
// Three guards, and failing any of them no-ops to null so the crawl continues to
// the remote render service, then Jina: a real Node runtime (workerd cannot spawn
// Chromium), an explicit `localRender: true` so a consumer deploying to both a
// laptop and a worker chooses where rendering happens and never finds out by
// crash, and playwright actually importing — it is never a dependency here.

import { assertHostResolvesToPublicAddress, assertRedirectUrlAllowedForHost } from './host-policy.js';
import {
  acquireBrowser,
  MAX_RENDER_BODY_BYTES,
  pinnedRequest,
  releaseBrowser,
  RENDER_TIMEOUT_MS,
  type ChromiumLike,
  type RenderBrowser,
  type RenderRoute,
} from './render-transport.js';
import { pooledFetchFor } from './connection-pool.js';
import type { DnsLookupFn } from '../core/types.js';
import { optionalImport } from '../core/optional-import.js';

/**
 * Redirect hops followed inside the render rung before the chain is refused.
 * A library constant that callers cannot set: the ceiling exists so a redirect
 * loop cannot spin, and a caller who could raise it could restore the spin.
 */
const MAX_REDIRECT_HOPS = 5;

function hasNodeRuntime(): boolean {
  return typeof process !== 'undefined' && process.versions?.node != null;
}

async function importPlaywright(): Promise<{ chromium: unknown } | null> {
  const mod = await optionalImport<{ chromium?: unknown }>('playwright');
  return mod && mod.chromium ? { chromium: mod.chromium } : null;
}

export type RenderPage = {
  goto: (u: string, o: { waitUntil: string; timeout: number }) => Promise<unknown>;
  route: (pattern: string, handler: (route: RenderRoute) => unknown) => Promise<unknown>;
  content: () => Promise<string>;
  mainFrame: () => unknown;
  url: () => string;
  click: (selector: string, o: { timeout: number }) => Promise<unknown>;
  fill: (selector: string, value: string, o: { timeout: number }) => Promise<unknown>;
  $eval: (selector: string, fn: (el: { type?: unknown }) => unknown) => Promise<unknown>;
  waitForTimeout: (ms: number) => Promise<unknown>;
  evaluate: (fn: string) => Promise<unknown>;
  screenshot: (o: { fullPage: boolean; type: 'png' }) => Promise<Buffer>;
};

/**
 * PARITY-ACTIONS-1: steps to run before the page is captured.
 *
 * The case this exists for is a "Load more" button or an infinite-scroll
 * listing, where the first render genuinely does not contain the content and
 * the render rung otherwise returns a page that is technically correct and
 * practically empty.
 *
 * These instructions drive a real browser we control, so they are bounded on
 * purpose — see runActions for what is enforced and why.
 */
export type BrowserAction =
  | { type: 'click'; selector: string }
  | { type: 'fill'; selector: string; value: string }
  | { type: 'scroll'; times?: number }
  | { type: 'wait'; ms: number };

/** Hard ceilings. A caller cannot raise these. */
export const MAX_ACTIONS = 10;
export const MAX_ACTION_TOTAL_MS = 20_000;
const MAX_SINGLE_WAIT_MS = 5_000;
const ACTION_STEP_TIMEOUT_MS = 5_000;

/** Exported for tests: the security-relevant logic is here, and the
 *  playwright import seam is deliberately invisible to bundlers, so this
 *  cannot be reached by mocking the module. Returns the steps refused, so the
 *  caller can report them; the page is still captured without them. */
export async function runActions(page: RenderPage, actions: BrowserAction[], origin: string): Promise<string[]> {
  const deadline = Date.now() + MAX_ACTION_TOTAL_MS;
  const refused: string[] = [];

  // Every timed step is clamped to the time left, so the last one cannot run past the budget.
  const left = (ms: number) => Math.max(0, Math.min(ms, deadline - Date.now()));

  for (const action of actions.slice(0, MAX_ACTIONS)) {
    if (Date.now() >= deadline) return refused;

    try {
      if (action.type === 'click') {
        await page.click(action.selector, { timeout: left(ACTION_STEP_TIMEOUT_MS) });
      } else if (action.type === 'fill') {
        // A password field is never typed into: a script has no business with a login, so the check runs before any text does.
        // shortcut: the check and the fill are two calls, so a page could retype the field between them, upgrade: a single call that checks and fills the element.
        // Passed as a function: playwright serializes it and calls it on the matched element, which returns its type.
        const kind = await page.$eval(action.selector, (el) => el.type);
        if (kind === 'password') refused.push(`refused fill of ${action.selector}: a password field is never typed into`);
        else await page.fill(action.selector, action.value, { timeout: left(ACTION_STEP_TIMEOUT_MS) });
      } else if (action.type === 'scroll') {
        const times = Math.min(Math.max(1, action.times ?? 1), 10);
        for (let i = 0; i < times; i++) {
          if (Date.now() >= deadline) return refused;
          await page.evaluate('window.scrollTo(0, document.body.scrollHeight)');
          await page.waitForTimeout(left(500));
        }
      } else {
        await page.waitForTimeout(left(Math.min(Math.max(0, action.ms), MAX_SINGLE_WAIT_MS)));
      }
    } catch {
      // A missing selector usually means the list is fully loaded already. A failed click may still
      // have navigated, so the origin check below runs either way.
    }

    // A click can navigate. If it left the origin, stop before running
    // anything else against a page we did not vet.
    try {
      if (new URL(page.url()).origin !== origin) return refused;
    } catch {
      return refused;
    }
  }
  return refused;
}

/**
 * RENDER-REDIRECT-1: where did the browser actually land?
 *
 * The caller builds the page with the URL it ASKED for, so without this check an origin could bounce the
 * browser to any host, including a private address, and have that content returned under the original URL.
 *
 * Exported for tests: playwright's import is deliberately invisible to
 * bundlers, so the surrounding function cannot be mocked.
 */
export async function assertLandedSameSite(
  finalUrl: string,
  requestedUrl: string,
  dnsLookup?: DnsLookupFn,
): Promise<void> {
  const requested = new URL(requestedUrl);
  // The same guard every other rung uses, which also refuses a cross-port landing, an https-to-http
  // downgrade and a credentialed landing URL.
  assertRedirectUrlAllowedForHost(requested.hostname, requested.port || '', finalUrl);
  // Then the resolution check: a same-named host can still resolve somewhere
  // private between the policy check and the browser's own lookup.
  await assertHostResolvesToPublicAddress(new URL(finalUrl).hostname, dnsLookup);
}

/**
 * Follow a redirect chain one hop at a time, running `check` on each hop before its request, and return the
 * final answer, or null once the chain passes MAX_REDIRECT_HOPS. A Location resolves against the current hop,
 * the way the browser resolves it. A failed check throws and stops the chain before that hop's request.
 *
 * Exported for tests: the route handlers around it need a real browser.
 */
export async function followRedirects<T extends { location: string | null }>(
  start: string,
  check: (hopUrl: string) => Promise<void>,
  fetchHop: (hopUrl: string) => Promise<T>,
): Promise<T | null> {
  let hopUrl = start;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    await check(hopUrl);
    const answer = await fetchHop(hopUrl);
    if (!answer.location) return answer;
    hopUrl = new URL(answer.location, hopUrl).toString();
  }
  return null;
}

/**
 * Can the local render rung actually run here?
 *
 * Exists because a CONSUMER cannot answer this correctly. Inferring it with
 * require.resolve('playwright') from the consumer's own module gives a wrong
 * answer when playwright is installed under a sub-package: it resolves there
 * while this module's own import still fails.
 *
 * Uses the SAME import seam the rung uses, so the answer is the rung's answer
 * and no guess that happens to agree most of the time.
 */
export async function isLocalRenderAvailable(): Promise<boolean> {
  if (!hasNodeRuntime()) return false;
  return (await importPlaywright()) !== null;
}

/**
 * Whether a render failure was a SECURITY refusal, as opposed to the rung simply
 * being unavailable. Only the first kind is reported (RENDER-SILENT-1): a
 * missing browser, a timeout or a dead render service are ordinary and already
 * visible as a skipped rung, while a blocked redirect is an operator's only
 * signal that something is attacking the crawl. Reporting both would train the
 * operator to ignore the signal.
 *
 * Matching on message TEXT couples this to how the guards word themselves.
 * render-wiring.test.ts pins the coupling by throwing from the REAL guards and
 * asserting each message still matches.
 */
export function isSecurityRefusal(reason: string): boolean {
  // Chromium's own ERR_BLOCKED_* family is ordinary browser behaviour — an
  // ad blocker, CORB, a client rule — though it contains the word "blocked".
  if (/net::ERR_BLOCKED/i.test(reason)) return false;
  return (
    /Blocked|redirect hop|off-domain|cross-port/i.test(reason) ||
    // Fail-closed DNS refusals ARE security refusals, worded nothing like the others.
    /DNS lookup returned (no addresses|invalid address)/i.test(reason) ||
    // Scoped to OUR credentialed-URL refusal. A bare /credential/ also matched
    // a site's own "invalid credentials" body text.
    /credentialed (crawl|redirect) URL/i.test(reason)
  );
}

/**
 * Render a URL with local headless Chromium and return the post-JS HTML, or
 * null when the rung cannot run (wrong runtime, not opted in, playwright
 * absent) or the render failed.
 *
 * Null is not always silent: a refusal on SECURITY grounds calls `onBlocked`,
 * because an active redirect attack must not look like a missing browser. A step
 * the page refused (a password field) also calls it, and the page still renders.
 *
 * Returns HTML, with no extracted text, so the caller feeds it through the
 * SAME buildPage path as every other rung — one parser, one guard, one shape.
 */
export async function renderViaLocalChromium(
  url: string,
  enabled: boolean,
  actions: BrowserAction[] = [],
  dnsLookup?: DnsLookupFn,
  /**
   * Called when the rung refused for a SECURITY reason, so an active redirect attack does not look like a
   * missing browser.
   */
  onBlocked?: (reason: string) => void,
): Promise<string | null> {
  if (!enabled) return null;
  return renderGuarded(url, actions, dnsLookup, onBlocked, async (page) => {
    const html = await page.content();
    return html && html.length > 0 ? html : null;
  });
}

/**
 * A full-page PNG of the page the local browser loads, through the same guards as renderViaLocalChromium.
 * Opting in is the call itself, so there is no `enabled` flag. Null means the same as for the HTML render:
 * the browser is missing or the render failed, and a security refusal reaches `onBlocked`.
 */
export async function screenshotViaLocalChromium(
  url: string,
  dnsLookup?: DnsLookupFn,
  onBlocked?: (reason: string) => void,
): Promise<Buffer | null> {
  return renderGuarded(url, [], dnsLookup, onBlocked, (page) => page.screenshot({ fullPage: true, type: 'png' }));
}

/**
 * The guarded render both public renders share: one navigation and subresource screen, the landing checks,
 * the browser actions, then `capture` reads the loaded page. Returns null when the rung cannot run or fails.
 */
async function renderGuarded<T>(
  url: string,
  actions: BrowserAction[],
  dnsLookup: DnsLookupFn | undefined,
  onBlocked: ((reason: string) => void) | undefined,
  capture: (page: RenderPage) => Promise<T | null>,
): Promise<T | null> {
  if (!url || !hasNodeRuntime()) return null;
  const pw = await importPlaywright();
  if (!pw) return null;

  const chromium = pw.chromium as ChromiumLike;
  let context: Awaited<ReturnType<RenderBrowser['newContext']>> | null = null;
  try {
    const browser = await acquireBrowser(chromium);
    // page.route never sees service-worker or WebSocket traffic, so neither is allowed to start.
    context = await browser.newContext({ serviceWorkers: 'block' });
    await context.addInitScript('delete window.WebSocket; delete window.WebSocketStream;');
    const page = await context.newPage();
    // RENDER-HOP-1: validate every NAVIGATION hop, including where the chain ended. A chain such as
    // `site -> 127.0.0.1:P -> site` lands home, while the request to the private server is itself the leak.
    const blockedHops: string[] = [];
    const pinnedFetch = pooledFetchFor(dnsLookup);
    await page.route('**/*', async (route) => {
      const request = route.request();
      const fetchHop = (hopUrl: string) => pinnedRequest(pinnedFetch, request, hopUrl);
      // An iframe's navigation is checked like a subresource, since a page may embed another public site.
      if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) {
        // RENDER-SUBRESOURCE-1: a page's own JavaScript can fetch a service on a private address and land
        // the response in the DOM, which then leaves in `page.content()`. Subresources may come from any
        // public host, such as a CDN, so only the private-address check applies, on every hop. A refused
        // one is aborted and the page still renders.
        try {
          const sub = await followRedirects(
            request.url(),
            (hopUrl) => assertHostResolvesToPublicAddress(new URL(hopUrl).hostname, dnsLookup),
            fetchHop,
          );
          if (!sub || sub.capped) {
            await route.abort();
            return;
          }
          await route.fulfill({ status: sub.status, headers: sub.headers, body: sub.body });
        } catch {
          await route.abort();
        }
        return;
      }
      // RENDER-HOP-2: follow the redirect chain OURSELVES, with each hop checked before its request,
      // so an off-site or private hop is refused ahead of the fact.
      let current = request.url();
      let final: Awaited<ReturnType<typeof pinnedRequest>> | null = null;
      try {
        final = await followRedirects(
          current,
          (hopUrl) => {
            current = hopUrl;
            return assertLandedSameSite(hopUrl, url, dnsLookup);
          },
          fetchHop,
        );
      } catch (error) {
        blockedHops.push(`${current}: ${error instanceof Error ? error.message : String(error)}`);
        await route.abort();
        return;
      }
      if (!final) {
        blockedHops.push(`${current}: redirect chain exceeded ${MAX_REDIRECT_HOPS} hops`);
        await route.abort();
        return;
      }
      if (final.capped) {
        blockedHops.push(`${current}: body passes the ${MAX_RENDER_BODY_BYTES} byte cap`);
        await route.abort();
        return;
      }
      await route.fulfill({ status: final.status, headers: final.headers, body: final.body });
    });

    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: RENDER_TIMEOUT_MS });
    } catch (navError) {
      // Aborting the navigation request IS how a hop is refused, so Chromium reports it as a generic
      // `net::ERR_FAILED`. Our own record of why we aborted wins, so the refusal is reported.
      if (blockedHops.length > 0) throw new Error(`Render blocked a redirect hop — ${blockedHops[0]}`);
      throw navError;
    }
    if (blockedHops.length > 0) throw new Error(`Render blocked a redirect hop — ${blockedHops[0]}`);
    // RENDER-REDIRECT-1: the browser followed the chain; check where it ended.
    await assertLandedSameSite(page.url(), url, dnsLookup);
    if (actions.length > 0) {
      // A refused step is reported through onBlocked, and the page is still captured without it.
      for (const refusal of await runActions(page, actions, new URL(url).origin)) onBlocked?.(refusal);
    }
    // Actions can navigate too, so the check repeats after they run.
    await assertLandedSameSite(page.url(), url, dnsLookup);
    if (blockedHops.length > 0) throw new Error(`Render blocked a redirect hop — ${blockedHops[0]}`);
    return await capture(page);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (isSecurityRefusal(reason)) onBlocked?.(reason);
    return null;
  } finally {
    if (context) await context.close().catch(() => {});
    releaseBrowser();
  }
}
