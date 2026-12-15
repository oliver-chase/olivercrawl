import { describe, expect, test } from 'vitest';
import { createCrawler } from '@/index';
import type { CrawlPage, CrawlTarget } from '@/core/types';
import { htmlResponse as html, publicDns } from '../helpers';

// PAGE-SHAPE-1: every rung must return a COMPLETE and self-consistent page.
//
// A missing field surfaces as worse extraction that looks like a site problem,
// so these tests check what is in each page as well as that it arrived.
//
// Each rung below is driven end to end and checked against the same contract,
// so a change to any constructor fails here, before a consumer sees it.

const target: CrawlTarget = { baseUrl: 'https://site.example.com', robotsPolicy: 'allow', active: true };

const HTML =
  '<html><head><title>Catalogue</title></head><body><nav><a href="/x">Nav</a></nav>' +
  '<main><h2>Products</h2><p>The full catalogue with supplier details and weekly additions.</p>' +
  '<a href="/item/1">First item detail page</a></main></body></html>';

const JINA_BODY =
  'Title: Catalogue\nURL Source: https://site.example.com/x\n\nMarkdown Content:\n' +
  'The full catalogue with supplier details and weekly additions. '.repeat(4);

const ICS = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'SUMMARY:A listing', 'END:VCALENDAR'].join('\n');

/**
 * The contract every page satisfies regardless of which rung produced it.
 *
 * `derivedFromHtml` is the axis that actually varies: a rung that parsed HTML
 * can offer structure, one that received prose cannot. The honesty rule is
 * that the second reports empty — a rung change must
 * never look like a content change.
 */
function assertPageShape(page: CrawlPage, expected: { rung: string; lane: string; derivedFromHtml: boolean }) {
  // Identity and provenance
  expect(typeof page.url).toBe('string');
  expect(page.url.length).toBeGreaterThan(0);
  expect(page.rung).toBe(expected.rung);
  expect(page.lane).toBe(expected.lane);
  expect(page.extractorVersion).toBeTruthy();

  // Content: text is the universal field, always present on a successful page.
  expect(typeof page.text).toBe('string');
  expect(page.text.length).toBeGreaterThan(0);

  // The always-comparable change signal. Empty here would silently disable
  // unchanged-detection for this rung.
  expect(page.textSha256).toMatch(/^[a-f0-9]{64}$/);
  expect(page.bodySha256).toMatch(/^[a-f0-9]{64}$/);

  // Fields that must exist as the right TYPE even when empty — a consumer
  // iterating them must not have to null-check per rung.
  expect(Array.isArray(page.jsonLd)).toBe(true);
  expect(Array.isArray(page.links)).toBe(true);
  expect(Array.isArray(page.outboundHosts)).toBe(true);
  expect(Array.isArray(page.embeddedFrames)).toBe(true);
  expect(Array.isArray(page.candidateContentImages)).toBe(true);
  expect(typeof page.likelyEmptyState).toBe('boolean');
  // GUARD-TELEMETRY-1: present on every rung, because a consumer storing crawl
  // provenance cannot recover either number later.
  expect(typeof page.redactionCount).toBe('number');
  expect(typeof page.truncated).toBe('boolean');
  expect(page.structuredData).toBeDefined();
  expect(Array.isArray(page.structuredData.contentTypes)).toBe(true);
  expect(typeof page.structuredData.hasContentData).toBe('boolean');

  if (expected.derivedFromHtml) {
    // Structure was available, so it must be delivered.
    expect(page.markdown.length).toBeGreaterThan(0);
    expect(page.contentRegionSha256).toMatch(/^[a-f0-9]{64}$/);
  } else {
    // No HTML to derive from: left empty (CRAWL-HASH-1).
    expect(page.contentRegionSha256).toBe('');
  }
}

function serve(handler: (url: string) => Response) {
  globalThis.fetch = (async (input: RequestInfo | URL) => handler(String(input))) as typeof fetch;
}

describe('GUARD-TELEMETRY-1 reports real values of the right types', () => {
  // page-shape asserted `typeof` only, so hardcoding redactionCount: 0 and
  // truncated: false — making the HTML lane tell the same lie the text rungs
  // told — left all tests green. A type assertion on a telemetry field proves
  // the field exists, which is not what anyone relies on it for.

  test('a capped page reports truncated', async () => {
    serve(() => html(`<html><head><title>Cal</title></head><body><main><p>${'Real venue copy about the show. '.repeat(200)}</p></main></body></html>`));
    const r = await createCrawler({ userAgent: 'T/1 (+https://t.example.com)', dnsLookup: publicDns }).crawl(
      target, 'https://site.example.com/x', { maxTextChars: 500 },
    );
    if (!r.ok || r.notModified) throw new Error('expected pages');
    expect(r.pages[0]!.truncated).toBe(true);
    expect(r.pages[0]!.text).toContain('[TRUNCATED]');
  });

  test('an ordinary page reports not truncated', async () => {
    serve(() => html('<html><head><title>Cal</title></head><body><main><p>A short listing for Saturday.</p></main></body></html>'));
    const r = await createCrawler({ userAgent: 'T/1 (+https://t.example.com)', dnsLookup: publicDns }).crawl(
      target, 'https://site.example.com/x',
    );
    if (!r.ok || r.notModified) throw new Error('expected pages');
    expect(r.pages[0]!.truncated).toBe(false);
    expect(r.pages[0]!.redactionCount).toBe(0);
  });

  test('markdown truncation counts as well as text', async () => {
    // Markdown is capped independently and is the field the README tells
    // consumers to feed a model. A link-heavy page grows markdown past text.
    // Short labels with long targets: the text fits the cap and only the Markdown passes it.
    const links = Array.from({ length: 60 }, (_, i) => `<a href="/events/${'long-path-segment-'.repeat(4)}${i}">E${i}</a>`).join(' ');
    serve(() => html(`<html><head><title>Cal</title></head><body><main>${links}</main></body></html>`));
    const r = await createCrawler({ userAgent: 'T/1 (+https://t.example.com)', dnsLookup: publicDns }).crawl(
      target, 'https://site.example.com/x', { maxTextChars: 4000 },
    );
    if (!r.ok || r.notModified) throw new Error('expected pages');
    expect(r.pages[0]!.text.length).toBeLessThan(4000);
    expect(r.pages[0]!.markdown.endsWith('[TRUNCATED]')).toBe(true);
    expect(r.pages[0]!.truncated).toBe(true);
  });
});

// A venue that publishes only a calendar frame or a poster is still a page with content: its frame addresses and
// poster images are returned on the page.
describe('embedded calendars and poster-only pages are reported', () => {
  const FRAME = 'https://calendar.example.net/embed/venue-42';
  const POSTER = 'https://site.example.com/uploads/summer-poster.jpg';
  /** Crawls a site whose only page is `body`; every other host answers 503. */
  const crawlSitePage = (body: string) => {
    serve((url) => (url.startsWith('https://site.example.com') ? html(body) : new Response('no', { status: 503 })));
    return createCrawler({ userAgent: 'T/1 (+https://t.example.com)', dnsLookup: publicDns }).crawl(target, 'https://site.example.com/x');
  };

  test('a calendar frame beside text lists its address', async () => {
    const r = await crawlSitePage(
      `<html><head><title>Events</title></head><body><main><h2>Upcoming</h2><p>Season listings are in the calendar below.</p><iframe src="${FRAME}"></iframe></main></body></html>`,
    );
    if (!r.ok || r.notModified) throw new Error('expected pages');
    expect(r.pages[0]!.embeddedFrames).toEqual([FRAME]);
  });

  test('a page whose only content is a calendar frame is returned, not empty', async () => {
    const r = await crawlSitePage(`<html><head><title>Events</title></head><body><iframe src="${FRAME}"></iframe></body></html>`);
    if (!r.ok || r.notModified) throw new Error('expected pages');
    expect(r.pages[0]!.embeddedFrames).toEqual([FRAME]);
  });

  test('a page whose only content is a poster is returned, with the poster image', async () => {
    const r = await crawlSitePage(
      '<html><head><title>Summer</title></head><body><main><img src="/uploads/summer-poster.jpg" width="800" height="1100" alt="Summer season poster for the riverside stage"></main></body></html>',
    );
    if (!r.ok || r.notModified) throw new Error('expected pages');
    expect(r.pages[0]!.candidateContentImages[0]!.url).toBe(POSTER);
  });
});

describe('every rung returns a complete page', () => {
  test('fetch (HTML)', async () => {
    serve(() => html(HTML));
    const r = await createCrawler({ userAgent: 'T/1 (+https://t.example.com)', dnsLookup: publicDns }).crawl(
      target,
      'https://site.example.com/x',
    );
    if (!r.ok || r.notModified) throw new Error('expected pages');
    assertPageShape(r.pages[0]!, { rung: 'fetch', lane: 'own', derivedFromHtml: true });
    // HTML rungs additionally carry what only HTML can give.
    expect(r.pages[0]!.title).toBe('Catalogue');
    expect(r.pages[0]!.links.length).toBeGreaterThan(0);
  });

  test('fetch (calendar document)', async () => {
    serve(() => new Response(ICS, { status: 200, headers: { 'content-type': 'text/calendar' } }));
    const r = await createCrawler({ userAgent: 'T/1 (+https://t.example.com)', dnsLookup: publicDns }).crawl(
      target,
      'https://site.example.com/events.ics',
    );
    if (!r.ok || r.notModified) throw new Error('expected pages');
    assertPageShape(r.pages[0]!, { rung: 'fetch', lane: 'own', derivedFromHtml: false });
    expect(r.pages[0]!.contentKind).toBe('calendar');
  });

  test('jina', async () => {
    serve((url) => (url.includes('r.jina.ai') ? new Response(JINA_BODY, { status: 200 }) : new Response('no', { status: 503 })));
    const r = await createCrawler({ userAgent: 'T/1 (+https://t.example.com)', dnsLookup: publicDns }).crawl(
      target,
      'https://site.example.com/x',
    );
    if (!r.ok || r.notModified) throw new Error('expected pages');
    assertPageShape(r.pages[0]!, { rung: 'jina', lane: 'own', derivedFromHtml: false });
  });

  test('browser-render', async () => {
    serve((url) =>
      url.includes('render.example.com')
        ? new Response(JSON.stringify({ html: HTML }), { status: 200, headers: { 'content-type': 'application/json' } })
        : new Response('no', { status: 503 }),
    );
    const r = await createCrawler({
      userAgent: 'T/1 (+https://t.example.com)',
      dnsLookup: publicDns,
      browserRender: { url: 'https://render.example.com' },
    }).crawl(target, 'https://site.example.com/x');
    if (!r.ok || r.notModified) throw new Error('expected pages');
    assertPageShape(r.pages[0]!, { rung: 'browser-render', lane: 'own', derivedFromHtml: true });
  });

  test('archive', async () => {
    serve((url) => {
      if (url.includes('/cdx/search/cdx')) {
        return new Response(JSON.stringify([['timestamp', 'original'], ['20260601120000', 'https://site.example.com/x']]), { status: 200 });
      }
      if (url.includes('web.archive.org/web/')) return html(HTML);
      if (url.includes('r.jina.ai')) return new Response('', { status: 500 });
      throw new Error('ECONNREFUSED');
    });
    const r = await createCrawler({
      userAgent: 'T/1 (+https://t.example.com)',
      dnsLookup: publicDns,
      useArchiveFallback: true,
    }).crawl(target, 'https://site.example.com/x');
    if (!r.ok || r.notModified) throw new Error('expected pages');
    assertPageShape(r.pages[0]!, { rung: 'archive', lane: 'own', derivedFromHtml: true });
  });

  // local-render and pdf are not covered here, and cannot be. Both need a real
  // browser or a real optional peer driven at a real URL, and the host guard
  // refuses the private addresses a local test server binds to. Asserting the
  // shape of a rung that never ran is the exact failure this file exists to
  // catch, so they are driven in `npm run live` instead. Removing them from
  // there removes the only coverage they have.

  test('vendor', async () => {
    // The rung whose dropped field prompted this file.
    serve((url) =>
      url.includes('api.firecrawl.dev')
        ? new Response(JSON.stringify({ data: { markdown: '## Catalogue\n\nSupplier details and weekly additions.' } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        : new Response('no', { status: 503 }),
    );
    const r = await createCrawler({
      userAgent: 'T/1 (+https://t.example.com)',
      dnsLookup: publicDns,
      vendor: { firecrawl: 'fc-key-long-enough' },
    }).crawl(target, 'https://site.example.com/x', { lanes: ['vendor'] });

    if (!r.ok || r.notModified) throw new Error('expected pages');
    const page = r.pages[0]!;
    assertPageShape(page, { rung: 'firecrawl', lane: 'vendor', derivedFromHtml: false });
    // Vendors are ASKED for markdown, so theirs must be populated even though
    // no HTML was parsed here.
    expect(page.markdown.length).toBeGreaterThan(0);
    expect(page.markdown).toBe(page.text);
  });
});
