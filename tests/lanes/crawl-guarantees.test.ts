import { describe, expect, test, vi } from 'vitest';
import { createCrawler } from '@/index';
import { crawlSite, crawlSites } from '@/crawl-site';
import { createMemoryCrawlStore, type CrawlStore, type CrawlState } from '@/crawl-store';
import type { CrawlTarget, UsageEvent } from '@/core/types';
import { linkedDoc as doc, publicDns, site } from '../helpers';

// Behavior the first QA pass found unproven: eight in flight, Crawl-delay under concurrency, per-host reports
// across hosts, a store that holds only JSON, and no fetch once a host turns private.

const ua = 'T/1 (+https://t.example/bot)';
const html = { 'content-type': 'text/html; charset=utf-8' };

// A site whose root links to /a../d, each page with an ETag. Paths in `failing` answer 500.
const sitePages = (fetched: string[], failing: Set<string>) => (async (input: RequestInfo | URL) => {
  const url = new URL(String(input));
  if (url.pathname === '/robots.txt') return new Response('', { status: 404 });
  fetched.push(url.pathname);
  if (failing.has(url.pathname)) return new Response('no', { status: 500 });
  const links = url.pathname === '/' ? ['/a', '/b', '/c', '/d'] : [];
  return new Response(doc(links), { status: 200, headers: { ...html, etag: `"${url.pathname}"` } });
}) as typeof fetch;

describe('eight requests in flight', () => {
  test('one origin that allows eight runs eight together', async () => {
    let live = 0;
    let peak = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === '/robots.txt') return new Response('', { status: 404 });
      live++;
      peak = Math.max(peak, live);
      await new Promise((r) => setTimeout(r, 40));
      live--;
      const links = url.pathname === '/' ? Array.from({ length: 12 }, (_, i) => `/p${i}`) : [];
      return new Response(doc(links), { status: 200, headers: html });
    }) as typeof fetch;
    const run = await crawlSite(createCrawler({ userAgent: ua, dnsLookup: publicDns }), site('wide.example.com'), {
      followLinks: true,
      maxDepth: 1,
      maxPages: 20,
      concurrency: 8,
      perHostConcurrency: 8,
      nearDuplicateDistance: -1,
    });
    expect(run.pages.length).toBe(13);
    expect(peak).toBe(8);
  });
});

describe('Crawl-delay under concurrency', () => {
  test('requests to a host start at least the published delay apart', async () => {
    const starts: number[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === '/robots.txt') return new Response('User-agent: *\nAllow: /\nCrawl-delay: 0.08\n', { status: 200 });
      starts.push(Date.now());
      const links = url.pathname === '/' ? ['/a', '/b', '/c'] : [];
      return new Response(doc(links), { status: 200, headers: html });
    }) as typeof fetch;
    const run = await crawlSite(createCrawler({ userAgent: ua, dnsLookup: publicDns, autoRobots: true }), { ...site('slow.example.com'), robotsPolicy: 'unknown' }, {
      followLinks: true,
      maxDepth: 1,
      maxPages: 10,
      concurrency: 4,
      perHostConcurrency: 4,
      nearDuplicateDistance: -1,
    });
    expect(run.pages.length).toBe(4);
    // Four starts spaced by the 80 ms delay span 240 ms. A loaded machine shifts single timers, so the whole
    // span is checked, with room for that, and a crawl that ignored the delay would finish in a few ms.
    expect(starts.length).toBe(4);
    expect(starts[3]! - starts[0]!).toBeGreaterThanOrEqual(180);
  });
});

describe('a run across two hosts', () => {
  test('each host reports its own pages and block rate, and usage events carry a duration', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === '/robots.txt') return new Response('', { status: 404 });
      if (url.hostname === 'walled.example.com' && url.pathname !== '/') return new Response('no', { status: 403 });
      const links = url.pathname === '/' ? ['/a', '/b'] : [];
      return new Response(doc(links), { status: 200, headers: html });
    }) as typeof fetch;
    const events: UsageEvent[] = [];
    const crawler = createCrawler({ userAgent: ua, dnsLookup: publicDns, onUsage: (e) => events.push(e) });
    const out = await crawlSites(crawler, [site('open.example.com'), site('walled.example.com')], {
      followLinks: true,
      maxDepth: 1,
      maxPages: 10,
      maxRetries: 0,
      siteConcurrency: 2,
      nearDuplicateDistance: -1,
    });
    const open = out[0]!.result.hosts['open.example.com']!;
    const walled = out[1]!.result.hosts['walled.example.com']!;
    expect(open.pages).toBe(3);
    expect(open.blockRate).toBe(0);
    expect(walled.pages).toBe(1);
    expect(walled.blockRate).toBeGreaterThan(0);
    expect(events.length).toBeGreaterThan(0);
    for (const e of events) {
      expect(['open.example.com', 'walled.example.com']).toContain(e.host);
      expect(Number.isFinite(e.latencyMs)).toBe(true);
      expect(e.latencyMs).toBeGreaterThanOrEqual(0);
    }
  });
});

describe('a store that holds only JSON', () => {
  test('a new crawler continues from state that went through a string and back', async () => {
    const disk = new Map<string, string>();
    const store: CrawlStore = {
      load: (key) => (disk.has(key) ? (JSON.parse(disk.get(key)!) as CrawlState) : null),
      save: (key, state) => void disk.set(key, JSON.stringify(state)),
    };
    const fetched: string[] = [];
    globalThis.fetch = sitePages(fetched, new Set());
    const base = { followLinks: true, maxDepth: 1, storeIntervalMs: 0, nearDuplicateDistance: -1, store, recrawlMinIntervalMs: 3_600_000 };
    const first = await crawlSite(createCrawler({ userAgent: ua, dnsLookup: publicDns }), site('resume.example.com'), { ...base, maxPages: 3 });
    expect(first.truncated).toBe(true);
    const done = [...fetched];

    const second = await crawlSite(createCrawler({ userAgent: ua, dnsLookup: publicDns }), site('resume.example.com'), { ...base, maxPages: 10 });
    expect(fetched.slice(done.length).filter((p) => done.includes(p))).toEqual([]);
    expect(first.pages.length + second.pages.length).toBe(5);
  });
});

describe('a store across runs', () => {
  const runWith = (store: CrawlStore, host: string, extra: object) =>
    crawlSite(createCrawler({ userAgent: ua, dnsLookup: publicDns }), site(host), { followLinks: true, maxDepth: 1, storeIntervalMs: 0, nearDuplicateDistance: -1, store, recrawlMinIntervalMs: 3_600_000, ...extra });

  test('a run that stopped at maxPages fetches its remaining pages on the next run', async () => {
    const store = createMemoryCrawlStore();
    const fetched: string[] = [];
    globalThis.fetch = sitePages(fetched, new Set());
    const first = await runWith(store, 'budget.example.com', { maxPages: 3 });
    expect(first.truncated).toBe(true);
    const second = await runWith(store, 'budget.example.com', { maxPages: 3 });
    expect(second.pages.length).toBe(2);
    expect(fetched.length).toBe(5);
  });

  test('validators a run did not fetch again stay in the store', async () => {
    const store = createMemoryCrawlStore();
    const failing = new Set<string>();
    globalThis.fetch = sitePages([], failing);
    const target = site('validators.example.com');
    await runWith(store, 'validators.example.com', { maxPages: 10, maxRetries: 0, recrawlMinIntervalMs: 1 });
    const before = (await store.load(target.baseUrl))!.validators;
    expect(Object.keys(before).length).toBe(5);

    failing.add('/a');
    await new Promise((r) => setTimeout(r, 5));
    await runWith(store, 'validators.example.com', { maxPages: 10, maxRetries: 0, recrawlMinIntervalMs: 1 });
    const after = (await store.load(target.baseUrl))!.validators;
    expect(Object.keys(after).length).toBe(5);
    const aKey = Object.keys(before).find((k) => k.endsWith('/a'))!;
    expect(after[aKey]).toEqual(before[aKey]);
  });
});

describe('a host that turns private after its verdict expires', () => {
  test('the request is refused and no fetch is made', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let address = '93.184.216.34';
    const lookup = async () => [{ address, family: 4 }];
    const fetched: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      fetched.push(url.pathname);
      if (url.pathname === '/robots.txt') return new Response('', { status: 404 });
      return new Response(doc(), { status: 200, headers: html });
    }) as typeof fetch;
    const crawler = createCrawler({ userAgent: ua, dnsLookup: lookup });
    const target = site('rebind.example.com');
    const ok = await crawler.crawl(target, 'https://rebind.example.com/first');
    expect(ok.ok).toBe(true);

    vi.setSystemTime(Date.now() + 61_000);
    address = '10.0.0.5';
    fetched.length = 0;
    const refused = await crawler.crawl(target, 'https://rebind.example.com/second');
    expect(refused.ok).toBe(false);
    expect(fetched).toEqual([]);
  });
});
