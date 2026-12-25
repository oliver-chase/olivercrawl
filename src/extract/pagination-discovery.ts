// ─── Listing pagination following ────────────────────────────────
//
// A paginated calendar/listing page ("page 1 of 4", "Older events ›") has
// content past its first page. This follows the seed page's own "next page"
// link up to a small cap, adding each followed page as an extra seed beside
// the sitemap URLs. Page 3's URL only exists in page 2's HTML, so this walks
// one page at a time.
//
// It walks the RAW HTML with a plain fetch, free and deterministic whatever
// the source's crawl lane. A "next page" link that exists only in the
// client-rendered DOM is not found, and that fails soft to zero followed
// pages: paying for a render just to discover a link is not a good trade.

import { lazyPooledFetchFor } from '../fetch/default-fetch.js';
import { safeFetch } from '../fetch/safe-fetch.js';
import { dropBody, readBodyCapped } from '../fetch/http-mechanics.js';
import { hostsMatchAllowingWww } from '../fetch/host-policy.js';
import type { DnsLookupFn } from '../core/types.js';

// Capped at 3 pages: the seed page and 2 followed pages.
const MAX_ADDITIONAL_PAGES = 2;
const MAX_HTML_BYTES = 1_500_000;

// Conservative on purpose: an exact (trimmed, case-insensitive) label match,
// not "label contains next" — a substring match would false-positive on a
// real event titled "Next Level Comedy Night" or "The Next Chapter Tour".
// rel="next" (checked first, below) is the unambiguous signal; this list is
// the narrow fallback for sites that only use link text.
const NEXT_PAGE_LABELS = new Set([
  'next', 'next »', 'next ›', 'next >', 'next page', '»', '›', '>>',
  'older', 'older events', 'older posts',
  'more events', 'view more events', 'view more', 'load more', 'load more events',
  'see more events', 'more', 'show more',
]);

/** rel="next" on an `<a>` (or a `<link rel="next">` in the head) is the
 *  unambiguous HTML pagination signal (WHATWG-documented convention) —
 *  checked before any text-label heuristic. */
function findRelNextHrefs(html: string): string[] {
  const hrefs: string[] = [];
  const anchorPattern = /<(?:a|link)\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = anchorPattern.exec(html)) !== null) {
    const tag = match[0];
    // Whitespace before "rel" keeps out data-rel="next", which carousel
    // plugins use for the next slide, since a hyphen is a word boundary.
    if (!/\srel\s*=\s*["']?[^"'>]*\bnext\b/i.test(tag)) continue;
    const hrefMatch = tag.match(/\shref\s*=\s*(?:["']([^"'#][^"']*)["']|([^\s"'>#][^\s>]*))/i);
    const href = hrefMatch?.[1] ?? hrefMatch?.[2];
    if (href) hrefs.push(href);
  }
  return hrefs;
}

const MONTHS = 'january|february|march|april|may|june|july|august|september|october|november|december';
const ARROW = '[›»>→▶]';
// A month name with an arrow after it ("January ›") leads forward; an arrow before it leads back.
const MONTH_FORWARD = new RegExp(`^(?:next month|(?:${MONTHS})(?:\\s+\\d{4})?\\s*${ARROW}+)$`);
const LOAD_MORE_LABELS = /^(?:load more|show more|view more|more events|see more events)(?: events)?$/;

type Anchor = { href: string | null; label: string; attrs: string };

function readAnchors(html: string): Anchor[] {
  const anchors: Anchor[] = [];
  const pattern = /<(a|button)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    const attrs = match[2] ?? '';
    const href = attrs.match(/\s(?:href|data-href|data-url|data-next-url)\s*=\s*(?:["']([^"'#][^"']*)["']|([^\s"'>#][^\s>]*))/i);
    const label = (match[3] ?? '').replace(/<[^>]*>/g, ' ').replace(/&(?:rsaquo|raquo|rarr|gt);/g, (e) => (e === '&gt;' ? '>' : e === '&rarr;' ? '→' : e === '&rsaquo;' ? '›' : '»')).replace(/\s+/g, ' ').trim().toLowerCase();
    anchors.push({ href: (href?.[1] ?? href?.[2] ?? '').trim() || null, label, attrs: ` ${attrs}` });
  }
  return anchors;
}

/** The link to the page after the current numbered one: the current page is marked
 *  (aria-current, or an active/current/selected class) and the next number links on. */
function findNumberedHref(anchors: Anchor[]): string | null {
  const current = anchors.find((a) => /^\d{1,4}$/.test(a.label) && /\saria-current\b|\sclass\s*=\s*["'][^"']*\b(?:active|current|selected)\b/i.test(a.attrs));
  if (!current) return null;
  const nextLabel = String(Number(current.label) + 1);
  return anchors.find((a) => a.label === nextLabel && a.href)?.href ?? null;
}

export type NextPage = { url: string; kind: 'month' | 'page' };

/** True when the page offers a load-more control that has no address to follow
 *  (it loads by script), so its later items are out of reach of a plain fetch. */
export function hasScriptOnlyLoadMore(html: string): boolean {
  return readAnchors(html).some((a) => LOAD_MORE_LABELS.test(a.label) && !a.href);
}

/** Finds this page's "next page", or null when there isn't one. */
export function findNextPage(html: string, pageUrl: string): NextPage | null {
  const anchors = readAnchors(html);
  const hrefWhere = (test: (a: Anchor) => boolean) => anchors.find((a) => a.href && test(a))?.href;
  const candidates: Array<[string | null | undefined, NextPage['kind']]> = [
    ...findRelNextHrefs(html).map((h): [string, NextPage['kind']] => [h, 'page']),
    [hrefWhere((a) => NEXT_PAGE_LABELS.has(a.label)), 'page'],
    [hrefWhere((a) => MONTH_FORWARD.test(a.label)), 'month'],
    [findNumberedHref(anchors), 'page'],
  ];
  for (const [href, kind] of candidates) {
    if (!href) continue;
    try {
      const resolved = new URL(href, pageUrl);
      if (resolved.protocol === 'http:' || resolved.protocol === 'https:') return { url: resolved.toString(), kind };
    } catch {
      // an unusable candidate: try the next one
    }
  }
  return null;
}

/** Finds this page's "next page" URL, or null when there isn't one. */
export function findNextPageUrl(html: string, pageUrl: string): string | null {
  return findNextPage(html, pageUrl)?.url ?? null;
}

/**
 * Walks a seed page's "next page" link up to MAX_ADDITIONAL_PAGES hops,
 * returning the followed page URLs (page 2, page 3, excluding the seed page
 * itself, which is already crawled separately). Stops on: no next link, a
 * fetch failure, or a link that loops back to an already-visited page (a
 * same-site nav quirk). Fail-soft: never throws — a
 * broken/absent pagination link just means the seed page crawls alone, as
 * it does today.
 */
export async function discoverPaginatedUrls(
  seedUrl: string,
  opts?: { fetchImpl?: typeof fetch; userAgent?: string; dnsLookup?: DnsLookupFn },
): Promise<string[]> {
  const doFetch = opts?.fetchImpl ?? lazyPooledFetchFor(opts?.dnsLookup);
  const visited = new Set<string>([seedUrl]);
  const discovered: string[] = [];
  let currentUrl = seedUrl;

  try {
    for (let hop = 0; hop < MAX_ADDITIONAL_PAGES; hop++) {
      const res = await safeFetch(currentUrl, doFetch, 'text/html,application/xhtml+xml', {
        sameSiteAs: seedUrl,
        ...(opts?.userAgent ? { userAgent: opts.userAgent } : {}),
        ...(opts?.dnsLookup ? { dnsLookup: opts.dnsLookup } : {}),
      });
      if (!res?.ok) {
        if (res) dropBody(res);
        break;
      }
      const html = await readBodyCapped(res, MAX_HTML_BYTES).then((body) => body.text).catch(() => '');
      const nextUrl = findNextPageUrl(html, currentUrl);
      // A next link is page content, so it may not lead off the seed's site.
      if (!nextUrl || visited.has(nextUrl) || !hostsMatchAllowingWww(new URL(nextUrl).hostname, new URL(seedUrl).hostname)) break;
      visited.add(nextUrl);
      discovered.push(nextUrl);
      currentUrl = nextUrl;
    }
  } catch {
    return discovered; // whatever was found before the failure is still valid
  }

  return discovered;
}
