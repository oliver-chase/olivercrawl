import { beforeEach, describe, expect, test } from 'vitest';
import { createCrawler } from '@/index';
import { crawlSite, type CrawlProgress } from '@/crawl-site';
import { createMemoryCrawlStore } from '@/crawl-store';
import type { CrawlTarget } from '@/core/types';
import { htmlPage as page, publicDns } from '../helpers';

// The multi-page orchestrator. Everything it does that a single page cannot
// decide for itself: which URLs, how many, retry policy, dedup, and reporting
// per-URL outcomes without one bad page sinking the run.

const target: CrawlTarget = {
  name: 'Venue',
  baseUrl: 'https://venue.example.com',
  robotsPolicy: 'allow',
  active: true,
};


function crawler() {
  return createCrawler({ userAgent: 'T/1', dnsLookup: publicDns });
}

describe('crawlSite — seeds', () => {
  test('crawls every seed and returns one result for the run', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => page(`Content of ${String(input)}`)) as typeof fetch;

    const result = await crawlSite(crawler(), target, {
      seeds: ['https://venue.example.com/a', 'https://venue.example.com/b'],
    });

    expect(result.pages).toHaveLength(2);
    expect(result.failures).toHaveLength(0);
    expect(result.truncated).toBe(false);
    expect(result.startedAt).toBeTruthy();
    expect(result.finishedAt).toBeTruthy();
  });

  test('falls back to the target baseUrl when no seeds are given', async () => {
    globalThis.fetch = (async () => page('Base page content.')) as typeof fetch;
    const result = await crawlSite(crawler(), target);
    expect(result.pages).toHaveLength(1);
    expect(result.pages[0]!.url).toContain('venue.example.com');
  });

  test('an off-site seed is reported as its own failure, others still crawl', async () => {
    globalThis.fetch = (async () => page('Fine.')) as typeof fetch;

    const result = await crawlSite(crawler(), target, {
      seeds: ['https://evil.example.net/x', 'https://venue.example.com/ok'],
    });

    expect(result.pages).toHaveLength(1);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]!.url).toBe('https://evil.example.net/x');
    expect(result.failures[0]!.reason).toBe('blocked');
  });

  test('an ineligible target fails once for all seeds', async () => {
    let fetched = false;
    globalThis.fetch = (async () => {
      fetched = true;
      return page('x');
    }) as typeof fetch;

    const result = await crawlSite(crawler(), { ...target, robotsPolicy: 'disallow' }, {
      seeds: ['https://venue.example.com/a', 'https://venue.example.com/b', 'https://venue.example.com/c'],
    });

    expect(result.failures).toHaveLength(1);
    expect(result.pages).toHaveLength(0);
    expect(fetched).toBe(false);
  });
});

describe('crawlSite — results stay true at the edges', () => {
  test('a page whose crawl throws is one failure and the run continues', async () => {
    const throwing = {
      ...crawler(),
      crawl: async (t: CrawlTarget, url: string) => {
        if (url.endsWith('/bad')) throw new Error('boom');
        return crawler().crawl(t, url);
      },
    };
    globalThis.fetch = (async () => page('Fine content for this page.')) as typeof fetch;
    const result = await crawlSite(throwing, target, { seeds: ['https://venue.example.com/bad', 'https://venue.example.com/ok'] });
    expect(result.pages).toHaveLength(1);
    expect(result.failures).toEqual([{ url: 'https://venue.example.com/bad', reason: 'unreachable', detail: 'boom' }]);
  });

  test('a refused target leaves the stored snapshot unchanged', async () => {
    const store = createMemoryCrawlStore();
    const progress = { queue: ['https://venue.example.com/next'], visited: [], depths: {}, collected: 1 };
    const key = 'https://venue.example.com';
    await store.save(key, { progress } as never);
    await crawlSite(crawler(), { ...target, active: false }, { store, targetId: key });
    expect((await store.load(key))?.progress).toEqual(progress);
  });

  test('an empty seed list falls back to the base URL', async () => {
    globalThis.fetch = (async () => page('Base page content.')) as typeof fetch;
    const result = await crawlSite(crawler(), target, { seeds: [] });
    expect(result.pages).toHaveLength(1);
  });

  test('an exclude pattern with the g flag matches every time', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) =>
      new URL(String(input)).pathname === '/'
        ? page('Home. <a href="/skip-a">a</a> <a href="/skip-b">b</a> <a href="/keep">k</a>')
        : page(`Content of ${String(input)} with enough words to stand alone.`)) as typeof fetch;
    const result = await crawlSite(crawler(), target, { followLinks: true, maxDepth: 1, excludePatterns: [/skip/g], nearDuplicateDistance: -1 });
    expect(result.pages.map((p) => new URL(p.url).pathname).sort()).toEqual(['/', '/keep']);
  });
});

describe('crawlSite — budget and dedup', () => {
  test('stops at maxPages and reports truncated', async () => {
    globalThis.fetch = (async () => page('Content.')) as typeof fetch;

    const result = await crawlSite(crawler(), target, {
      seeds: ['https://venue.example.com/1', 'https://venue.example.com/2', 'https://venue.example.com/3'],
      maxPages: 2,
    });

    expect(result.pages).toHaveLength(2);
    expect(result.truncated).toBe(true);
  });

  test('the crawler default sets the budget, and an explicit maxPages wins', async () => {
    globalThis.fetch = (async () => page('Content.')) as typeof fetch;
    const seeds = ['https://venue.example.com/1', 'https://venue.example.com/2', 'https://venue.example.com/3'];
    const configured = createCrawler({
      userAgent: 'T/1',
      dnsLookup: publicDns,
      defaults: { maxTextChars: 50_000, timeoutMs: 10_000, maxPages: 1 },
    });

    expect((await crawlSite(configured, target, { seeds })).pages).toHaveLength(1);
    expect((await crawlSite(configured, target, { seeds, maxPages: 3 })).pages).toHaveLength(3);
  });

  test('a duplicate seed is fetched once', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return page('Content.');
    }) as typeof fetch;

    const result = await crawlSite(crawler(), target, {
      seeds: ['https://venue.example.com/same', 'https://venue.example.com/same'],
    });

    expect(calls).toBe(1);
    expect(result.pages).toHaveLength(1);
  });

  test('304s count toward the page budget but are not failures', async () => {
    globalThis.fetch = (async () => new Response(null, { status: 304 })) as typeof fetch;

    const result = await crawlSite(crawler(), target, {
      seeds: ['https://venue.example.com/a', 'https://venue.example.com/b'],
      priorValidators: {
        'https://venue.example.com/a': { etag: 'W/"1"' },
        'https://venue.example.com/b': { etag: 'W/"2"' },
      },
    });

    expect(result.notModified).toHaveLength(2);
    expect(result.pages).toHaveLength(0);
    expect(result.failures).toHaveLength(0);

    // They spend the budget: with room for one page, the second seed is not requested.
    const limited = await crawlSite(crawler(), target, {
      seeds: ['https://venue.example.com/a', 'https://venue.example.com/b'],
      priorValidators: {
        'https://venue.example.com/a': { etag: 'W/"1"' },
        'https://venue.example.com/b': { etag: 'W/"2"' },
      },
      maxPages: 1,
    });
    expect(limited.notModified).toHaveLength(1);
    expect(limited.truncated).toBe(true);
  });
});

describe('crawlSite — depth limit', () => {
  const site = (url: string) =>
    url.endsWith('/a') ? page('<a href="/a/1">1</a><a href="/a/2">2</a>') : url.endsWith('/') ? page('<a href="/a">A</a><a href="/b">B</a>') : page('Leaf.');
  const siteFetch = (async (input: RequestInfo | URL) => site(String(input))) as typeof fetch;
  beforeEach(() => {
    globalThis.fetch = siteFetch;
  });

  test('a depth-limited crawl reports the links it dropped and names the limit', async () => {
    const result = await crawlSite(crawler(), target, { seeds: ['https://venue.example.com/'], followLinks: true, maxDepth: 1 });

    expect(result.pages.map((p) => p.url).sort()).toEqual(['https://venue.example.com/', 'https://venue.example.com/a', 'https://venue.example.com/b']);
    expect(result.beyondDepth.sort()).toEqual(['https://venue.example.com/a/1', 'https://venue.example.com/a/2']);
    expect(result.incomplete).toEqual({ reason: 'depth-limit', maxDepth: 1 });
  });

  test('a crawl that follows every link it finds is not marked incomplete', async () => {
    const result = await crawlSite(crawler(), target, { seeds: ['https://venue.example.com/'], followLinks: true, maxDepth: 2 });

    expect(result.pages).toHaveLength(5);
    expect(result.beyondDepth).toEqual([]);
    expect(result.incomplete).toBeUndefined();
  });

  test('a resumed run still reports links dropped before the snapshot', async () => {
    let snapshot: CrawlProgress | undefined;
    const first = await crawlSite(crawler(), target, {
      seeds: ['https://venue.example.com/'], followLinks: true, maxDepth: 1, maxPages: 2,
      onProgress: (state) => { snapshot = state; },
    });
    expect(snapshot?.queue).toEqual(['https://venue.example.com/b']);

    const resumed = await crawlSite(crawler(), target, { followLinks: true, maxDepth: 1, resumeFrom: snapshot });

    expect(resumed.beyondDepth.sort()).toEqual(['https://venue.example.com/a/1', 'https://venue.example.com/a/2']);
    expect(resumed.incomplete).toEqual({ reason: 'depth-limit', maxDepth: 1 });
  });
});

describe('crawlSite — retries', () => {
  test('retries a transient failure and succeeds on the second attempt', async () => {
    let attempt = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes('r.jina.ai')) return new Response('', { status: 500 });
      attempt++;
      if (attempt === 1) return new Response('boom', { status: 503 });
      return page('Recovered on retry.');
    }) as typeof fetch;

    const result = await crawlSite(crawler(), target, { seeds: ['https://venue.example.com/flaky'], maxRetries: 1, retryBackoffMs: 0 });

    expect(result.pages).toHaveLength(1);
    expect(result.failures).toHaveLength(0);
  });

  // Retrying a policy refusal produces the identical refusal — spending the
  // budget on it is pure waste, so it must not be retried at all.
  test('does not retry a terminal (policy) failure', async () => {
    let policyChecks = 0;
    globalThis.fetch = (async () => {
      policyChecks++;
      return page('never reached');
    }) as typeof fetch;

    const result = await crawlSite(crawler(), target, {
      seeds: ['https://elsewhere.example.net/x'],
      maxRetries: 3,
      retryBackoffMs: 0,
    });

    expect(result.failures).toHaveLength(1);
    expect(policyChecks).toBe(0);
  });

  test('does not retry a structural failure that reached the origin', async () => {
    let fetches = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (new URL(String(input)).pathname !== '/robots.txt') fetches++;
      return new Response('gone', { status: 404 });
    }) as typeof fetch;

    const once = await crawlSite(crawler(), target, { seeds: ['https://venue.example.com/gone'], maxRetries: 0 });
    const asked = fetches;
    fetches = 0;
    const retried = await crawlSite(crawler(), target, { seeds: ['https://venue.example.com/gone'], maxRetries: 3, retryBackoffMs: 0 });
    expect(once.failures).toHaveLength(1);
    expect(retried.failures).toHaveLength(1);
    expect(fetches).toBe(asked);
  });

  test('maxRetries: 0 means try once', async () => {
    let calls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes('r.jina.ai')) return new Response('', { status: 500 });
      calls++;
      return new Response('down', { status: 503 });
    }) as typeof fetch;

    const result = await crawlSite(crawler(), target, { seeds: ['https://venue.example.com/x'], maxRetries: 0 });

    expect(calls).toBe(1);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]!.reason).toBe('unreachable');
  });

  test('one failing page does not sink the run', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('r.jina.ai')) return new Response('', { status: 500 });
      if (url.includes('/bad')) return new Response('down', { status: 500 });
      return page('Good page.');
    }) as typeof fetch;

    const result = await crawlSite(crawler(), target, {
      seeds: ['https://venue.example.com/good', 'https://venue.example.com/bad'],
      maxRetries: 0,
    });

    expect(result.pages).toHaveLength(1);
    expect(result.failures).toHaveLength(1);
  });
});

describe('crawlSite — pagination', () => {
  test('follows next-page links up to the budget', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/events')) {
        return page('Page one. <a href="/events/page/2">Next</a>');
      }
      if (url.endsWith('/events/page/2')) {
        return page('Page two. <a href="/events/page/3">Next</a>');
      }
      return page('Page three, last.');
    }) as typeof fetch;

    const result = await crawlSite(crawler(), target, {
      seeds: ['https://venue.example.com/events'],
      followPagination: true,
      maxPages: 3,
    });

    expect(result.pages).toHaveLength(3);
    expect(result.pages.map((p) => p.url)).toEqual([
      'https://venue.example.com/events',
      'https://venue.example.com/events/page/2',
      'https://venue.example.com/events/page/3',
    ]);
  });

  test('a whole listing returns every page and sub-page, and no menu page', async () => {
    const menu = '<nav><a href="/about">About</a><a href="/menu">Menu</a></nav>';
    const requested: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      requested.push(url.pathname);
      const n = Number(/^\/calendar\/page\/(\d)$/.exec(url.pathname)?.[1] ?? (url.pathname === '/calendar' ? 1 : 0));
      if (n === 0) {
        return new Response(`<html><head><title>T</title></head><body>${menu}<main>Sub-page ${url.pathname}. <a href="/event/deep">Deeper</a></main></body></html>`, { headers: { 'content-type': 'text/html' } });
      }
      const events = [1, 2, 3, 4, 5].map((e) => `<li><a href="/event/${n}-${e}">Event ${n}-${e}</a></li>`).join('');
      const next = n < 8 ? `<a href="/calendar/page/${n + 1}">Next</a>` : '';
      return new Response(`<html><head><title>T</title></head><body>${menu}<main>Listing ${n}.<ul>${events}</ul>${next}</main></body></html>`, { headers: { 'content-type': 'text/html' } });
    }) as typeof fetch;

    const result = await crawlSite(crawler(), target, { seeds: ['https://venue.example.com/calendar'], wholeListing: true });

    expect(result.pages).toHaveLength(48);
    expect(result.truncated).toBe(false);
    expect(requested.filter((p) => p.startsWith('/event/') && p !== '/event/deep')).toHaveLength(40);
    expect(requested).not.toContain('/about');
    expect(requested).not.toContain('/menu');
    expect(requested).not.toContain('/event/deep');
  });

  test('a month view is read until three months in a row add no events', async () => {
    const requested: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      requested.push(url.pathname);
      const m = Number(/^\/cal\/(\d+)$/.exec(url.pathname)?.[1] ?? (url.pathname === '/cal' ? 1 : 0));
      if (!m) return page('Event page');
      const events = m <= 6 ? `<li><a href="/event/m${m}">Event ${m}</a></li>` : '';
      return page(`<main>Month ${m}.<ul>${events}</ul><a href="/cal/${m + 1}">${['January','February','March','April','May','June','July','August','September','October','November','December'][m % 12]} &rsaquo;</a></main>`);
    }) as typeof fetch;

    await crawlSite(crawler(), target, { seeds: ['https://venue.example.com/cal'], wholeListing: true });

    expect(requested).toContain('/event/m6');
    expect(requested).toContain('/cal/9');
    expect(requested).not.toContain('/cal/10');
  });

  test('a load-more button that runs by script is reported as out of reach', async () => {
    globalThis.fetch = (async () => page('<main>Items.<button>Load more</button></main>')) as typeof fetch;

    const result = await crawlSite(crawler(), target, { seeds: ['https://venue.example.com/list'], wholeListing: true });

    expect(result.failures.map((f) => f.reason)).toContain('load-more-unreachable');
  });

  test('pagination is off by default', async () => {
    globalThis.fetch = (async () => page('Only page. <a href="/events/page/2">Next</a>')) as typeof fetch;

    const result = await crawlSite(crawler(), target, { seeds: ['https://venue.example.com/events'] });
    expect(result.pages).toHaveLength(1);
  });

  test('a next-page link that loops back is not re-crawled', async () => {
    let calls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls++;
      const url = String(input);
      if (url.endsWith('/events')) return page('One. <a href="/events/page/2">Next</a>');
      // page 2 points back at page 1 — a real pattern, and an infinite loop
      // if the orchestrator did not dedup.
      return page('Two. <a href="/events">Next</a>');
    }) as typeof fetch;

    const result = await crawlSite(crawler(), target, {
      seeds: ['https://venue.example.com/events'],
      followPagination: true,
      maxPages: 10,
    });

    expect(calls).toBe(2);
    expect(result.pages).toHaveLength(2);
    expect(result.truncated).toBe(false);
  });

  test('an off-site next link is ignored without an error', async () => {
    globalThis.fetch = (async () => page('One. <a href="https://other.example.net/page/2">Next</a>')) as typeof fetch;

    const result = await crawlSite(crawler(), target, {
      seeds: ['https://venue.example.com/events'],
      followPagination: true,
    });

    expect(result.pages).toHaveLength(1);
    expect(result.failures).toHaveLength(0);
  });
});

describe('crawlSite — validator round-trip (re-crawl efficiency)', () => {
  test('returns fresh validators for every crawled page and fires onSignals', async () => {
    globalThis.fetch = (async () =>
      new Response('<html><head><title>T</title></head><body><main>Fresh content.</main></body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html', etag: 'W/"v2"', 'last-modified': 'Thu, 02 Jan 2025 00:00:00 GMT' },
      })) as typeof fetch;

    let signalled: { id: string; validators: Record<string, unknown> } | null = null;
    const result = await crawlSite(crawler(), target, {
      seeds: ['https://venue.example.com/events'],
      targetId: 'source-42',
      onSignals: (id, validators) => {
        signalled = { id, validators };
      },
    });

    const v = result.validators['https://venue.example.com/events'];
    expect(v).toMatchObject({ etag: 'W/"v2"', lastModified: 'Thu, 02 Jan 2025 00:00:00 GMT' });
    expect(v!.bodySha256).toMatch(/^[0-9a-f-]{16,}$/);
    expect(signalled).not.toBeNull();
    expect(signalled!.id).toBe('source-42');
    expect(signalled!.validators['https://venue.example.com/events']).toBeTruthy();
  });

  test('a 304 carries the prior validators forward', async () => {
    globalThis.fetch = (async () => new Response(null, { status: 304 })) as typeof fetch;

    const result = await crawlSite(crawler(), target, {
      seeds: ['https://venue.example.com/events'],
      priorValidators: { 'https://venue.example.com/events': { etag: 'W/"v1"' } },
    });

    // Without this, one unchanged crawl would wipe the stored validator and
    // the NEXT run would pay a full fetch again — the opposite of the point.
    expect(result.validators['https://venue.example.com/events']).toMatchObject({ etag: 'W/"v1"' });
    expect(result.notModified).toEqual(['https://venue.example.com/events']);
  });

});

describe('crawlSite — sinks, limits and keys', () => {
  const okPage = () => new Response('<html><body><main>Content here for the venue.</main></body></html>', { status: 200, headers: { 'content-type': 'text/html' } });

  test('an onSignals sink that rejects does not raise an unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', listener);
    try {
      globalThis.fetch = (async () => okPage()) as typeof fetch;
      await crawlSite(crawler(), target, {
        seeds: ['https://venue.example.com/events'],
        onSignals: async () => {
          throw new Error('async sink exploded');
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      process.off('unhandledRejection', listener);
    }
    expect(unhandled).toEqual([]);
  });

  test('pages a resumed run already collected count against maxPages', async () => {
    globalThis.fetch = (async () => okPage()) as typeof fetch;
    const result = await crawlSite(crawler(), target, {
      seeds: ['https://venue.example.com/a', 'https://venue.example.com/b', 'https://venue.example.com/c'],
      maxPages: 3,
      resumeFrom: { queue: ['https://venue.example.com/a', 'https://venue.example.com/b', 'https://venue.example.com/c'], visited: [], depths: {}, collected: 2 },
    });
    expect(result.pages).toHaveLength(1);
    expect(result.truncated).toBe(true);
  });
});
