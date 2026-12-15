import { describe, expect, test } from 'vitest';
import { createCrawler } from '@/index';
import { classifyContentType, refineKindByUrl } from '@/core/content-kind';
import { DEFAULT_MAX_TEXT_CHARS, type CrawlTarget } from '@/core/types';
import { publicDns } from '../helpers';

// CRAWL-FEED-1: an ICS feed beats scraping the page, so the fetch rung must read one.

const target: CrawlTarget = { baseUrl: 'https://venue.example.com', robotsPolicy: 'allow', active: true };

const ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'BEGIN:VEVENT',
  'SUMMARY:Test Band A',
  'DTSTART:20260711T190000Z',
  'LOCATION:Riverside Stage',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\n');

function serve(body: string, contentType: string) {
  globalThis.fetch = (async () =>
    new Response(body, { status: 200, headers: { 'content-type': contentType } })) as typeof fetch;
}

/** Serves one body and crawls it through the own lane. */
async function crawlFile(path: string, body: string, contentType: string) {
  serve(body, contentType);
  const crawler = createCrawler({ userAgent: 'T/1', dnsLookup: publicDns });
  return crawler.crawl(target, `https://venue.example.com/${path}`);
}

async function crawlFirstPage(path: string, body: string, contentType: string) {
  const result = await crawlFile(path, body, contentType);
  if (!result.ok || result.notModified) throw new Error('expected pages');
  return result.pages[0]!;
}

describe('classifyContentType', () => {
  test.each([
    ['text/html; charset=utf-8', 'html'],
    ['application/xhtml+xml', 'html'],
    ['text/calendar; charset=utf-8', 'calendar'],
    ['text/csv', 'csv'],
    ['application/json', 'json'],
    ['application/feed+json', 'json'],
    ['application/rss+xml', 'feed'],
    ['application/atom+xml', 'feed'],
    ['text/xml', 'feed'],
    ['text/plain', 'text'],
    ['application/pdf', 'pdf'],
  ])('%s -> %s', (header, expected) => {
    expect(classifyContentType(header)).toBe(expected);
  });

  test.each(['image/jpeg', 'video/mp4', 'application/octet-stream', ''])(
    'refuses %s',
    (header) => {
      // Still refused: HTML-parsing a JPEG produces confident nonsense.
      expect(classifyContentType(header)).toBeNull();
    },
  );
});

describe('refineKindByUrl only refines, never promotes a refusal', () => {
  test('an .ics served as text/plain is recognised', () => {
    expect(refineKindByUrl('text', 'https://site.example.com/events.ics')).toBe('calendar');
  });

  test('a .csv served as text/plain is recognised', () => {
    expect(refineKindByUrl('text', 'https://site.example.com/data.csv')).toBe('csv');
  });

  test('an extension cannot override a real content-type', () => {
    expect(refineKindByUrl('html', 'https://site.example.com/page.ics')).toBe('html');
  });
});

describe('a real ICS feed can now be crawled', () => {
  test('the calendar body reaches the caller verbatim', async () => {
    const page = await crawlFirstPage('events.ics', ICS, 'text/calendar; charset=utf-8');

    expect(page.contentKind).toBe('calendar');
    expect(page.text).toContain('BEGIN:VCALENDAR');
    expect(page.text).toContain('Test Band A');
    // No HTML to derive these from — left empty.
    expect(page.markdown).toBe('');
    expect(page.contentRegionSha256).toBe('');
    expect(page.links).toEqual([]);
    // textSha256 is the universally comparable change signal.
    expect(page.textSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  test('a long calendar keeps every event and its folded lines', async () => {
    // 200 events, each with a folded SUMMARY whose first line ends in a space (RFC 5545 folding, CRLF line ends).
    const events = Array.from({ length: 200 }, (_, index) => [
      'BEGIN:VEVENT',
      `SUMMARY:Band ${index} plays the riverside stage `,
      ' on a long evening of music',
      'END:VEVENT',
    ]).flat();
    const calendar = ['BEGIN:VCALENDAR', 'VERSION:2.0', ...events, 'END:VCALENDAR'].join('\r\n');
    expect(calendar.length).toBeGreaterThan(DEFAULT_MAX_TEXT_CHARS);
    const page = await crawlFirstPage('events.ics', calendar, 'text/calendar; charset=utf-8');
    expect(page.truncated).toBe(false);
    expect(page.text.endsWith('END:VCALENDAR')).toBe(true);
    expect(page.text).toContain('\r\n');
    const unfolded = page.text.replace(/\r\n[ \t]/g, '');
    expect(unfolded.match(/SUMMARY:Band \d+ plays the riverside stage on a long evening of music/g)).toHaveLength(200);
  });

  test('a JSON feed is delivered as json', async () => {
    const body = '{"events":[{"name":"Concert at the riverside stage on Friday"}]}';
    const page = await crawlFirstPage('feed.json', body, 'application/json');
    expect(page.contentKind).toBe('json');
    expect(page.text).toContain('Concert');
  });

  test('an image is still refused', async () => {
    const result = await crawlFile('flyer.png', 'PNG binary', 'image/png');

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal');
    expect(result.detail).toContain('Unsupported content-type');
  });
});
