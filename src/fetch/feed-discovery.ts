// ─── Feed discovery ─────────────────────────────────────────────────────────
//
// A site's feed is the cheapest complete read of it. Venue platforms (The Events Calendar,
// Squarespace, Google Calendar embeds) publish ICS calendars, and most sites link an RSS or Atom feed.
// `discoverFeeds` reads the feeds a page names; `discoverIcsFeed` confirms a calendar by fetching it.
// Fail-closed: a candidate is returned as found only after a read shows BEGIN:VCALENDAR.

import { lazyPooledFetchFor } from './default-fetch.js';
import { safeFetch } from './safe-fetch.js';
import { dropBody, readBodyCapped } from './http-mechanics.js';
import type { ContentKind, DnsLookupFn } from '../core/types.js';

export type FeedCandidate = { url: string; kind: Extract<ContentKind, 'feed' | 'calendar'> };
export type FeedDiscoveryResult = { feedUrl: string | null; reason: string };

const MAX_HTML_BYTES = 1_000_000;
const MAX_FEED_BYTES = 2_000_000;

/** Feed links the page's `<link rel="alternate">` tags declare: RSS/Atom as `feed`, text/calendar or `.ics` as `calendar`. */
export function parseFeedLinksFromHtml(html: string, pageUrl: string): FeedCandidate[] {
  const found = new Map<string, FeedCandidate['kind']>();
  for (const [tag] of html.matchAll(/<link\b[^>]*>/gi)) {
    if (!/rel\s*=\s*["']?[^"'>]*alternate/i.test(tag)) continue;
    const href = tag.match(/href\s*=\s*["']([^"']+)["']/i)?.[1];
    if (!href) continue;
    const kind = /type\s*=\s*["'][^"']*text\/calendar/i.test(tag) || /\.ics(\?|#|$)/i.test(href)
      ? 'calendar'
      : /type\s*=\s*["'][^"']*(?:rss|atom)\+xml/i.test(tag)
        ? 'feed'
        : null;
    if (!kind) continue;
    try {
      found.set(new URL(href, pageUrl).toString(), kind);
    } catch {
      // skip unresolvable href
    }
  }
  return [...found].map(([url, kind]) => ({ url, kind }));
}

/** The public ICS address of each Google calendar a page embeds, or links directly. Each is a derived guess to confirm. */
export function googleCalendarIcsCandidates(html: string): string[] {
  const out = new Set<string>();
  for (const [, rawQuery] of html.matchAll(/calendar\.google\.com\/calendar\/(?:u\/\d+\/)?embed\?([^"'<>\s]+)/gi)) {
    for (const src of new URLSearchParams(rawQuery!.replace(/&amp;/g, '&')).getAll('src')) {
      if (src) out.add(`https://calendar.google.com/calendar/ical/${encodeURIComponent(src)}/public/basic.ics`);
    }
  }
  for (const [direct] of html.matchAll(/https:\/\/calendar\.google\.com\/calendar\/ical\/[^"'<>\s]+\/public\/basic\.ics/gi)) {
    out.add(direct.replace(/&amp;/g, '&'));
  }
  return [...out];
}

/** Every feed a page's HTML points at: declared links first, then Google calendar addresses. Nothing is fetched. */
export function discoverFeeds(html: string, pageUrl: string): FeedCandidate[] {
  const declared = parseFeedLinksFromHtml(html, pageUrl);
  const known = new Set(declared.map((c) => c.url));
  const google = googleCalendarIcsCandidates(html).filter((url) => !known.has(url));
  return [...declared, ...google.map((url): FeedCandidate => ({ url, kind: 'calendar' }))];
}

/** Common platform ICS addresses to try when a page declares none. Each is a guess to confirm. */
export function candidateIcsUrls(pageUrl: string): string[] {
  let page: URL;
  try {
    page = new URL(pageUrl);
  } catch {
    return [];
  }
  const withParam = (base: string, key: string, value: string): string => {
    const c = new URL(base);
    c.searchParams.set(key, value);
    return c.toString();
  };
  const { origin } = page;
  return [...new Set([
    // The Events Calendar (WordPress): ?ical=1 on the page and on /events and /calendar.
    withParam(pageUrl, 'ical', '1'),
    withParam(`${origin}/events`, 'ical', '1'),
    withParam(`${origin}/calendar`, 'ical', '1'),
    // Squarespace event collections.
    withParam(pageUrl, 'format', 'ical'),
    `${origin}/events.ics`,
    `${origin}/calendar.ics`,
    `${origin}/?post_type=tribe_events&ical=1`,
  ])];
}

const looksLikeIcs = (body: string): boolean => /BEGIN:VCALENDAR/i.test(body.slice(0, 4_000));

type FetchOpts = { fetchImpl?: typeof fetch; userAgent?: string; dnsLookup?: DnsLookupFn };

/** Fetches `url` through safeFetch and returns its capped body, or null when it did not answer 200-range. */
async function readThroughSafeFetch(url: string, accept: string, maxBytes: number, doFetch: typeof fetch, opts?: FetchOpts) {
  const res = await safeFetch(url, doFetch, accept, {
    ...(opts?.userAgent ? { userAgent: opts.userAgent } : {}),
    ...(opts?.dnsLookup ? { dnsLookup: opts.dnsLookup } : {}),
  });
  if (!res) return null;
  if (!res.ok) {
    dropBody(res);
    return null;
  }
  const { text } = await readBodyCapped(res, maxBytes).catch(() => ({ text: '' }));
  return { text, contentType: res.headers.get('content-type') ?? '' };
}

/**
 * Probes a page for a confirmed ICS calendar: the page itself, then feeds it declares, then its Google
 * embeds, then common platform paths. A candidate that answers with anything but a calendar is dropped.
 * Every request goes through safeFetch, so a private address is refused.
 */
export async function discoverIcsFeed(baseUrl: string, opts?: FetchOpts): Promise<FeedDiscoveryResult> {
  const doFetch = opts?.fetchImpl ?? lazyPooledFetchFor(opts?.dnsLookup);
  const confirms = async (url: string): Promise<boolean> => {
    const read = await readThroughSafeFetch(url, 'text/calendar,text/plain', MAX_FEED_BYTES, doFetch, opts);
    // Some servers label ICS as text/plain, so the body marker is the gate, not the content type.
    return read !== null && looksLikeIcs(read.text);
  };

  const page = await readThroughSafeFetch(baseUrl, 'text/html,application/xhtml+xml,text/calendar', MAX_HTML_BYTES, doFetch, opts);
  if (page) {
    if (/text\/calendar/i.test(page.contentType) || looksLikeIcs(page.text)) {
      return { feedUrl: baseUrl, reason: 'the source URL is already an ICS feed' };
    }
    const declared = discoverFeeds(page.text, baseUrl).filter((c) => c.kind === 'calendar');
    for (const { url } of declared) {
      if (await confirms(url)) return { feedUrl: url, reason: 'found an ICS feed the page declares or embeds' };
    }
  }
  for (const url of candidateIcsUrls(baseUrl)) {
    if (await confirms(url)) return { feedUrl: url, reason: 'found an ICS feed at a common platform path' };
  }
  return { feedUrl: null, reason: 'no ICS feed found' };
}
