import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { main } from '@/cli';
import { htmlPage } from './helpers';

// A command that exits 0 on failure hides it, so each exit status is pinned.

const run = async (argv: string[], env: Record<string, string | undefined> = {}) => {
  const io = { out: vi.fn(), err: vi.fn(), env };
  return { code: await main(argv, io), out: io.out.mock.calls.join('\n'), err: io.err.mock.calls.join('\n') };
};

const stubNetwork = (page: (url: string) => Response) => {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('dns-query')) {
      return new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '93.184.216.34' }] }), { status: 200 });
    }
    return page(url);
  }) as typeof fetch;
};

afterEach(() => vi.restoreAllMocks());

test('scrape prints the page as Markdown and exits 0', async () => {
  stubNetwork((url) =>
    url.endsWith('/robots.txt') ? new Response('User-agent: *\nAllow: /', { status: 200 }) : htmlPage('<p>Cli page body text for the reader.</p>'),
  );
  const { code, out } = await run(['scrape', 'https://example.com/']);
  expect(code).toBe(0);
  expect(out).toContain('Cli page body text');
});

test('scrape with --field prints each named field as JSON, and a field that matches nothing is listed as not found', async () => {
  stubNetwork((url) =>
    url.endsWith('/robots.txt')
      ? new Response('User-agent: *\nAllow: /', { status: 200 })
      : htmlPage('<h2>Summer Concert</h2><span class="price">$25</span>'),
  );
  const { code, out } = await run(['scrape', 'https://example.com/fields', '--field', 'title=h2', '--field', 'price=.price', '--field', 'date=.date']);
  expect(code).toBe(0);
  expect(JSON.parse(out)).toEqual({ fields: { title: 'Summer Concert', price: '$25', date: '' }, notFound: ['date'], flagged: [] });
});

test('scrape of a page robots.txt refuses prints the reason and exits 1', async () => {
  stubNetwork((url) =>
    url.endsWith('/robots.txt') ? new Response('User-agent: *\nDisallow: /', { status: 200 }) : htmlPage('<p>never read</p>'),
  );
  const { code, out, err } = await run(['scrape', 'https://example.com/']);
  expect(code).toBe(1);
  expect(out).toBe('');
  expect(err).toContain('blocked');
});

test('scrape of a private address is refused with exit 1', async () => {
  const { code, err } = await run(['scrape', 'http://169.254.169.254/latest/meta-data']);
  expect(code).toBe(1);
  expect(err).not.toBe('');
});

test('search with an order that names no usable provider says what to set and exits 1', async () => {
  const { code, err } = await run(['search', 'concerts'], { OLIVERCRAWL_SEARCH_ORDER: 'serper' });
  expect(code).toBe(1);
  expect(err).toContain('OLIVERCRAWL_SEARXNG_URL');
});

test('search --read prints each result page and lists the page it cannot read with the reason', async () => {
  stubNetwork((url) => {
    if (url.startsWith('http://localhost:8080/')) {
      return new Response(
        JSON.stringify({
          results: [
            { title: 'Venue', content: 'Events.', url: 'https://venue.example.com/events' },
            { title: 'Private', content: 'Tickets.', url: 'https://other.example.com/private/tickets' },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.endsWith('/robots.txt')) return new Response(url.includes('other.') ? 'User-agent: *\nDisallow: /private' : 'User-agent: *\nAllow: /', { status: 200 });
    return htmlPage('<p>Venue events page text for the reader.</p>');
  });
  const { code, out, err } = await run(['search', 'venue events', '--read'], { OLIVERCRAWL_SEARXNG_URL: 'http://localhost:8080/' });
  expect(code).toBe(0);
  expect(out).toContain('# https://venue.example.com/events');
  expect(out).toContain('Venue events page text');
  expect(out).not.toContain('other.example.com');
  expect(err).toContain('https://other.example.com/private/tickets: blocked');
});

test('map lists the site URLs and crawl prints its pages', async () => {
  stubNetwork((url) => {
    if (url.endsWith('/robots.txt')) return new Response('User-agent: *\nAllow: /', { status: 200 });
    if (url.endsWith('/sitemap.xml'))
      return new Response('<urlset><url><loc>https://example.com/a</loc></url></urlset>', { status: 200, headers: { 'content-type': 'application/xml' } });
    return htmlPage('<p>Site page text for the crawl.</p>');
  });
  const map = await run(['map', 'https://example.com/']);
  expect(map.code).toBe(0);
  expect(map.out).toContain('https://example.com/a');
  const crawl = await run(['crawl', 'https://example.com/', '--max-pages', '2']);
  expect(crawl.code).toBe(0);
  expect(crawl.out).toContain('Site page text');
});

test('an unknown command prints usage and exits 2', async () => {
  const { code, err } = await run(['frobnicate']);
  expect(code).toBe(2);
  expect(err).toContain('Usage');
});

test.each([
  ['a fill with no value', ['scrape', 'https://example.com/', '--action', 'fill:.search']],
  ['an unknown step', ['scrape', 'https://example.com/', '--action', 'hover:.menu']],
  ['a step on crawl', ['crawl', 'https://example.com/', '--action', 'click:.more']],
  ['a field with no selector', ['scrape', 'https://example.com/', '--field', 'title']],
  ['a field name given twice', ['scrape', 'https://example.com/', '--field', 'a=h1', '--field', 'a=h2']],
  ['a field on crawl', ['crawl', 'https://example.com/', '--field', 'a=h1']],
  ['a read flag on crawl', ['crawl', 'https://example.com/', '--read']],
])('%s is a bad command line and exits 2', async (_case, argv) => {
  const { code, err } = await run(argv);
  expect(code).toBe(2);
  expect(err).toContain(argv.find((arg) => arg.startsWith('--'))!);
});

test('scrape with a step and no local browser exits 1 and says how to install one', async () => {
  // Without the browser the crawl would skip the step silently, so the command refuses first.
  const { code, err } = await run(['scrape', 'https://example.com/', '--action', 'click:.more']);
  expect(code).toBe(1);
  expect(err).toContain('npx playwright install chromium');
});

test.each([
  ['a robots.txt that refuses the page', 'User-agent: *\nDisallow: /', 'blocked'],
  ['no local browser', 'User-agent: *\nAllow: /', 'npx playwright install chromium'],
])('screenshot with %s prints the reason, writes no file and exits 1', async (_case, robots, reason) => {
  const dir = mkdtempSync(join(tmpdir(), 'shot-'));
  try {
    stubNetwork((url) => (url.endsWith('/robots.txt') ? new Response(robots, { status: 200 }) : htmlPage('<p>x</p>')));
    const file = join(dir, 'page.png');
    const { code, err } = await run(['screenshot', 'https://example.com/', file]);
    expect(code).toBe(1);
    expect(err).toContain(reason);
    expect(existsSync(file)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
