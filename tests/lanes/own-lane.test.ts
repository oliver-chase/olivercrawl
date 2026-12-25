import { describe, expect, test } from 'vitest';
import { createCrawler } from '@/index';
import type { CrawlTarget, UsageEvent } from '@/core/types';
import { htmlPage, htmlResponse, publicDns } from '../helpers';

// The own lane end-to-end, against a stubbed network. Everything here is
// offline and deterministic: fetch and DNS are both injected/stubbed, so
// these assert OUR logic (policy, parsing, guarding, lane selection) rather
// than the reachability of any real site.

const target: CrawlTarget = {
  name: 'Example Venue',
  baseUrl: 'https://venue.example.com',
  robotsPolicy: 'allow',
  active: true,
};

describe('own lane — happy path', () => {
  test('extracts text, title, JSON-LD, links and hashes', async () => {
    globalThis.fetch = (async () =>
      htmlResponse(
        `<html><head><title>Summer Series</title>
         <script type="application/ld+json">{"@type":"Event","name":"Night One"}</script>
         </head><body>
         <main><h1>Summer Series</h1><p>Every Friday at the park.</p>
         <a href="/events/night-one">Night One</a>
         <a href="https://tickets.example.net/buy">Tickets</a></main>
         <script>window.__DATA__ = 1;</script>
         </body></html>`,
        { headers: { etag: 'W/"abc"', 'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT' } },
      )) as typeof fetch;

    const crawler = createCrawler({ userAgent: 'TestBot/1.0', dnsLookup: publicDns });
    const result = await crawler.crawl(target, 'https://venue.example.com/events');

    expect(result.ok).toBe(true);
    if (!result.ok || result.notModified) throw new Error('expected pages');

    const page = result.pages[0]!;
    expect(page.title).toBe('Summer Series');
    expect(page.text).toContain('Every Friday at the park.');
    // <script> content must never leak into the text handed downstream.
    expect(page.text).not.toContain('__DATA__');
    expect(page.jsonLd).toHaveLength(1);
    expect(page.links.map((l) => l.url)).toContain('https://venue.example.com/events/night-one');
    expect(page.outboundHosts).toContain('tickets.example.net');
    expect(page.httpEtag).toBe('W/"abc"');
    expect(page.bodySha256).toMatch(/^[0-9a-f-]{16,}$/);
    expect(page.contentRegionSha256).toBeTruthy();
    expect(page.lane).toBe('own');
    expect(page.rung).toBe('fetch');
  });

  test('a 304 ends the crawl for free, distinctly from empty', async () => {
    globalThis.fetch = (async () => new Response(null, { status: 304 })) as typeof fetch;

    const crawler = createCrawler({ userAgent: 'TestBot/1.0', dnsLookup: publicDns });
    const result = await crawler.crawl(target, 'https://venue.example.com/events', {
      etag: 'W/"abc"',
    });

    expect(result).toMatchObject({ ok: true, notModified: true });
    if (!result.ok) throw new Error('expected ok');
    expect(result.pages).toHaveLength(0);
  });

  test('reports usage for a successful fetch at zero cost', async () => {
    globalThis.fetch = (async () => htmlResponse('<html><body><p>Some real content here.</p></body></html>')) as typeof fetch;

    const events: UsageEvent[] = [];
    const crawler = createCrawler({ userAgent: 'TestBot/1.0', dnsLookup: publicDns, onUsage: (e) => events.push(e) });
    await crawler.crawl(target, 'https://venue.example.com/events');

    const fetchEvent = events.find((e) => e.rung === 'fetch');
    expect(fetchEvent).toMatchObject({ lane: 'own', ok: true, costUsd: 0 });
  });

  test('a throwing usage sink never breaks the crawl', async () => {
    globalThis.fetch = (async () => htmlResponse('<html><body><p>Content survives a broken logger.</p></body></html>')) as typeof fetch;

    const crawler = createCrawler({
      userAgent: 'TestBot/1.0',
      dnsLookup: publicDns,
      onUsage: () => {
        throw new Error('sink exploded');
      },
    });

    const result = await crawler.crawl(target, 'https://venue.example.com/events');
    expect(result.ok).toBe(true);
  });
});

describe('own lane — policy refusals happen before any network call', () => {
  test('refuses an off-domain URL without fetching', async () => {
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return htmlResponse('<html><body>nope</body></html>');
    }) as typeof fetch;

    const crawler = createCrawler({ userAgent: 'TestBot/1.0', dnsLookup: publicDns });
    const result = await crawler.crawl(target, 'https://evil.example.net/events');

    expect(result).toMatchObject({ ok: false, reason: 'blocked' });
    expect(called).toBe(false);
  });

  test('refuses a host that resolves to a private address (DNS rebinding)', async () => {
    const crawler = createCrawler({
      userAgent: 'TestBot/1.0',
      dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
    });
    const result = await crawler.crawl(target, 'https://venue.example.com/events');
    expect(result).toMatchObject({ ok: false, reason: 'blocked' });
    if (result.ok) throw new Error('expected refusal');
    expect(result.detail).toMatch(/private IPv4/i);
  });
});

describe('own lane — redirects are re-validated per hop', () => {
  test('refuses to follow a redirect off-domain', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/events')) {
        return new Response(null, { status: 302, headers: { location: 'https://evil.example.net/landing' } });
      }
      return htmlResponse('<html><body>should never be reached</body></html>');
    }) as typeof fetch;

    const crawler = createCrawler({ userAgent: 'TestBot/1.0', dnsLookup: publicDns });
    const result = await crawler.crawl(target, 'https://venue.example.com/events');

    // Refused, and never silently downgraded into a successful crawl of the
    // attacker's page.
    expect(result.ok).toBe(false);
  });

  test('follows the apex/www redirect on the same site', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://venue.example.com/events') {
        return new Response(null, { status: 301, headers: { location: 'https://www.venue.example.com/events' } });
      }
      return htmlResponse('<html><body><p>Moved but same site.</p></body></html>', { url });
    }) as typeof fetch;

    const crawler = createCrawler({ userAgent: 'TestBot/1.0', dnsLookup: publicDns });
    const result = await crawler.crawl(target, 'https://venue.example.com/events');

    expect(result.ok).toBe(true);
    if (!result.ok || result.notModified) throw new Error('expected pages');
    expect(result.pages[0]!.text).toContain('Moved but same site.');
  });
});

describe('lane selection', () => {
  test('a policy refusal does not escalate to the paid lane', async () => {
    let vendorCalled = false;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes('firecrawl')) {
        vendorCalled = true;
        return new Response(JSON.stringify({ data: { markdown: 'paid content' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return htmlResponse('<html><body>x</body></html>');
    }) as typeof fetch;

    const crawler = createCrawler({
      userAgent: 'TestBot/1.0',
      dnsLookup: publicDns,
      vendor: { firecrawl: 'fc-test-key-long-enough' },
    });

    // Off-domain is a POLICY refusal — paying a vendor to fetch it anyway
    // would be buying a way around our own guard.
    const result = await crawler.crawl(target, 'https://evil.example.net/x', { lanes: ['own', 'vendor'] });

    expect(result).toMatchObject({ ok: false, reason: 'blocked' });
    expect(vendorCalled).toBe(false);
  });

  test('escalates to the vendor lane when the own lane cannot reach the page', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('api.firecrawl.dev')) {
        return new Response(JSON.stringify({ data: { markdown: 'Rendered by the vendor.', metadata: { title: 'Vendor Title' } } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('r.jina.ai')) return new Response('', { status: 500 });
      return new Response('server error', { status: 503 });
    }) as typeof fetch;

    const crawler = createCrawler({
      userAgent: 'TestBot/1.0',
      dnsLookup: publicDns,
      vendor: { firecrawl: 'fc-test-key-long-enough' },
    });

    const result = await crawler.crawl(target, 'https://venue.example.com/events', { lanes: ['own', 'vendor'] });

    expect(result.ok).toBe(true);
    if (!result.ok || result.notModified) throw new Error('expected pages');
    expect(result.pages[0]!.lane).toBe('vendor');
    expect(result.pages[0]!.text).toContain('Rendered by the vendor.');
  });

  test('budget veto blocks the paid call', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes('r.jina.ai')) return new Response('', { status: 500 });
      return new Response('server error', { status: 503 });
    }) as typeof fetch;

    const crawler = createCrawler({
      userAgent: 'TestBot/1.0',
      dnsLookup: publicDns,
      vendor: { firecrawl: 'fc-test-key-long-enough' },
      checkBudget: () => false,
    });

    const result = await crawler.crawl(target, 'https://venue.example.com/events', { lanes: ['own', 'vendor'] });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.detail).toMatch(/budget/i);
  });
});

describe('a site that refuses the crawler is left alone', () => {
  test.each([401, 403, 429, 451])('HTTP %i: no other service fetches the page, and the host is not asked again', async (status) => {
    const hosts: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const { hostname } = new URL(String(input));
      hosts.push(hostname);
      if (hostname === 'venue.example.com') return new Response('no', { status });
      // Every other service would succeed, so only the refusal stops the crawl.
      return htmlResponse('<html><body><p>Served by a fallback.</p></body></html>');
    }) as typeof fetch;

    const crawler = createCrawler({
      userAgent: 'TestBot/1.0',
      dnsLookup: publicDns,
      browserRender: { url: 'https://render.example.com' },
      vendor: { firecrawl: 'fc-test-key-long-enough' },
    });
    const result = await crawler.crawl(target, 'https://venue.example.com/events', { lanes: ['own', 'vendor'] });

    expect(result).toMatchObject({ ok: false, reason: 'blocked', failureClass: 'transient' });
    expect(hosts).toEqual(['venue.example.com']);

    // The host is left alone: another page on it is not requested at all.
    const again = await crawler.crawl(target, 'https://venue.example.com/other', { lanes: ['own', 'vendor'] });
    expect(again).toMatchObject({ ok: false, reason: 'blocked' });
    expect(hosts).toEqual(['venue.example.com']);
  });
});

describe('a page nested past the limit is a failed read, and the crawl goes on', () => {
  const deep = `<html><head><title>Deep</title></head><body>${'<div>'.repeat(5000)}Deep text${'</div>'.repeat(5000)}</body></html>`;

  test('a direct read returns a failed result that names the limit, and the next page is still read', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) =>
      String(input).endsWith('/deep') ? htmlResponse(deep) : htmlPage('Next page text')) as typeof fetch;

    const crawler = createCrawler({ userAgent: 'TestBot/1.0', dnsLookup: publicDns });
    const failed = await crawler.crawl(target, 'https://venue.example.com/deep');
    expect(failed).toMatchObject({ ok: false, reason: 'empty', lane: 'own' });
    expect(failed.ok ? '' : failed.detail).toMatch(/more than 512 tags/);

    const next = await crawler.crawl(target, 'https://venue.example.com/next');
    expect(next.ok).toBe(true);
  });

  test('a deep page served by the proxy rung is a failed read too', async () => {
    globalThis.fetch = (async () => new Response('Server error', { status: 500 })) as typeof fetch;
    const proxyFetch = (async () => htmlResponse(deep)) as typeof fetch;

    const crawler = createCrawler({ userAgent: 'TestBot/1.0', dnsLookup: publicDns, proxyFetch });
    const result = await crawler.crawl(target, 'https://venue.example.com/deep');
    expect(result).toMatchObject({ ok: false, reason: 'empty', lane: 'own' });
    expect(result.ok ? '' : result.detail).toMatch(/more than 512 tags/);
  });
});
