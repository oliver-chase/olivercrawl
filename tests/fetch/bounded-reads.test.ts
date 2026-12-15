import { describe, expect, test, vi } from 'vitest';
import { createCrawler } from '@/index';
import { discoverSitemapUrls } from '@/fetch/sitemap-discovery';
import { fetchViaJina } from '@/fetch/jina-fetch';
import { safeFetch } from '@/fetch/safe-fetch';
import type { CrawlTarget } from '@/core/types';
import { endlessBody, publicDns } from '../helpers';

// Every network read stops at its cap, redirects stay on the target's site, and the caller's
// user agent and resolver reach the wire.

const target: CrawlTarget = { name: 'Site', baseUrl: 'https://site.example.com', robotsPolicy: 'allow', active: true };

describe('bounded reads', () => {
  test('a sitemap that never ends is cut near the cap', async () => {
    const counter = { bytes: 0 };
    globalThis.fetch = (async () => endlessBody(counter)) as typeof fetch;
    await discoverSitemapUrls(target, { userAgent: 'T/1', dnsLookup: publicDns });
    // The 10 MB cap plus at most two 64 KB chunks, the one read and the one already buffered.
    expect(counter.bytes).toBeLessThanOrEqual(10_000_000 + 131_072);
  });

  test('a Jina response that never ends is cut near the cap', async () => {
    const counter = { bytes: 0 };
    await fetchViaJina('https://site.example.com/', { fetchImpl: (async () => endlessBody(counter)) as typeof fetch });
    // The 600 KB cap plus at most two 64 KB chunks.
    expect(counter.bytes).toBeLessThanOrEqual(600_000 + 131_072);
  });

  test('a page longer than the byte limit is marked truncated', async () => {
    const body = `<html><head><title>Long</title></head><body><main><p>${'Venue listing. '.repeat(100)}</p></main></body></html>`;
    globalThis.fetch = (async () => new Response(body, { status: 200, headers: { 'content-type': 'text/html' } })) as typeof fetch;
    const r = await createCrawler({ userAgent: 'T/1 (+https://t.example.com)', dnsLookup: publicDns, limits: { maxBodyBytes: 500 } }).crawl(target, 'https://site.example.com/x');
    if (!r.ok || r.notModified) throw new Error('expected pages');
    expect(r.pages[0]!.truncated).toBe(true);
  });
});

describe('sitemap redirects', () => {
  /** Answers 301 to `to`, and fetches `to` itself when the caller let the runtime follow redirects. */
  function redirectingFetch(to: string, seen: string[]): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(String(input));
      if (init?.redirect === 'manual') return new Response(null, { status: 301, headers: { location: to } });
      seen.push(to);
      return new Response('<urlset></urlset>', { status: 200 });
    }) as typeof fetch;
  }

  test('a redirect to a private address is refused and never requested', async () => {
    const seen: string[] = [];
    globalThis.fetch = redirectingFetch('http://169.254.169.254/latest/meta-data/', seen);
    await discoverSitemapUrls(target, { userAgent: 'T/1', dnsLookup: publicDns });
    expect(seen.some((url) => url.includes('169.254.169.254'))).toBe(false);
  });

  test('a redirect to another site is refused', async () => {
    const seen: string[] = [];
    globalThis.fetch = redirectingFetch('https://other.example.net/sitemap.xml', seen);
    await discoverSitemapUrls(target, { userAgent: 'T/1', dnsLookup: publicDns });
    expect(seen.some((url) => url.includes('other.example.net'))).toBe(false);
  });
});

describe('request shape', () => {
  test('safeFetch sends the caller user agent', async () => {
    let sent = '';
    const doFetch = (async (_url: string, init?: RequestInit) => {
      sent = String((init?.headers as Record<string, string>)['User-Agent']);
      return new Response('ok');
    }) as unknown as typeof fetch;
    await safeFetch('https://site.example.com/feed', doFetch, 'text/plain', { dnsLookup: publicDns, userAgent: 'MyBot/2 (+https://example.com/bot)' });
    expect(sent).toBe('MyBot/2 (+https://example.com/bot)');
  });

  test('Jina refuses a private or http target before any request', async () => {
    const doFetch = vi.fn();
    expect(await fetchViaJina('http://site.example.com/', { fetchImpl: doFetch as unknown as typeof fetch })).toBeNull();
    expect(await fetchViaJina('https://localhost/', { fetchImpl: doFetch as unknown as typeof fetch })).toBeNull();
    expect(await fetchViaJina('https://10.0.0.5/', { fetchImpl: doFetch as unknown as typeof fetch })).toBeNull();
    expect(doFetch).not.toHaveBeenCalled();
  });
});
