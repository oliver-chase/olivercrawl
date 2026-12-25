import { describe, expect, test } from 'vitest';
import { candidateIcsUrls, discoverFeeds, discoverIcsFeed, googleCalendarIcsCandidates } from '@/fetch/feed-discovery';
import { publicDns } from '../helpers';

const ICS = 'BEGIN:VCALENDAR\nVERSION:2.0\nEND:VCALENDAR';
const html = (body: string) => new Response(body, { status: 200, headers: { 'content-type': 'text/html' } });

describe('discoverFeeds', () => {
  test('a page linking an RSS feed and an ICS calendar returns both with their kind', () => {
    const page =
      '<head><link rel="alternate" type="application/rss+xml" href="/rss">' +
      '<link rel="alternate" type="text/calendar" href="https://x.com/feed.ics">' +
      '<link rel="alternate" href="/b.ics?x=1"><link rel="stylesheet" href="/a.css"><link rel="canonical" href="/p"></head>';
    expect(discoverFeeds(page, 'https://x.com/events/')).toEqual([
      { url: 'https://x.com/rss', kind: 'feed' },
      { url: 'https://x.com/feed.ics', kind: 'calendar' },
      { url: 'https://x.com/b.ics?x=1', kind: 'calendar' },
    ]);
  });

  test('an embedded Google calendar adds its public ICS address, once', () => {
    const page = '<iframe src="https://calendar.google.com/calendar/embed?height=600&amp;src=abc%40group.calendar.google.com&amp;ctz=UTC"></iframe>';
    const ics = 'https://calendar.google.com/calendar/ical/abc%40group.calendar.google.com/public/basic.ics';
    expect(discoverFeeds(page, 'https://x.com/')).toEqual([{ url: ics, kind: 'calendar' }]);
    expect(discoverFeeds(`${page}<a href="${ics}">cal</a>`, 'https://x.com/')).toHaveLength(1);
  });

  test('several src params give one candidate each; a plain page gives none', () => {
    const page = '<iframe src="https://calendar.google.com/calendar/embed?src=one%40gmail.com&src=two%40group.calendar.google.com"></iframe>';
    expect(googleCalendarIcsCandidates(page)).toHaveLength(2);
    expect(discoverFeeds('<html>nothing</html>', 'https://x.com/')).toEqual([]);
  });
});

describe('candidateIcsUrls', () => {
  test('lists platform paths, and none for an invalid URL', () => {
    const c = candidateIcsUrls('https://venue.com/whats-on/');
    expect(c).toContain('https://venue.com/whats-on/?ical=1');
    expect(c).toContain('https://venue.com/events?ical=1');
    expect(c).toContain('https://venue.com/whats-on/?format=ical');
    expect(c).toContain('https://venue.com/events.ics');
    expect(candidateIcsUrls('nonsense')).toEqual([]);
  });
});

describe('discoverIcsFeed', () => {
  test('a candidate that answers with HTML is dropped, and every request goes through safeFetch', async () => {
    const seen: string[] = [];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      seen.push(url.toString());
      // safeFetch walks redirects itself, so each request is sent with redirect: manual.
      expect(init?.redirect).toBe('manual');
      return url.toString() === 'https://venue.com/real.ics' ? new Response(ICS, { status: 200, headers: { 'content-type': 'text/calendar' } })
        : url.toString() === 'https://venue.com/events' ? html('<link rel="alternate" type="text/calendar" href="/fake.ics"><link rel="alternate" href="/real.ics">')
        : html('<html>not a calendar</html>');
    }) as typeof fetch;
    const r = await discoverIcsFeed('https://venue.com/events', { fetchImpl, dnsLookup: publicDns });
    expect(r.feedUrl).toBe('https://venue.com/real.ics');
    expect(seen).toEqual(['https://venue.com/events', 'https://venue.com/fake.ics', 'https://venue.com/real.ics']);
  });

  test('the page itself is returned when it already serves ICS', async () => {
    const fetchImpl = (async () => new Response(ICS, { status: 200, headers: { 'content-type': 'text/calendar' } })) as typeof fetch;
    expect((await discoverIcsFeed('https://venue.com/feed.ics', { fetchImpl, dnsLookup: publicDns })).feedUrl).toBe('https://venue.com/feed.ics');
  });

  test('falls back to a platform path that serves ICS as text/plain', async () => {
    const fetchImpl = (async (url: string | URL) =>
      url.toString() === 'https://venue.com/events?ical=1' ? new Response(ICS, { status: 200, headers: { 'content-type': 'text/plain' } })
        : url.toString() === 'https://venue.com/events' ? html('<html>no link</html>')
        : new Response('nope', { status: 404 })) as typeof fetch;
    expect((await discoverIcsFeed('https://venue.com/events', { fetchImpl, dnsLookup: publicDns })).feedUrl).toBe('https://venue.com/events?ical=1');
  });

  test('no feed anywhere is null', async () => {
    const fetchImpl = (async () => new Response('not found', { status: 404 })) as typeof fetch;
    expect((await discoverIcsFeed('https://venue.com/events', { fetchImpl, dnsLookup: publicDns })).feedUrl).toBeNull();
  });

  test('a private address is refused without a request', async () => {
    let calls = 0;
    const fetchImpl = (async () => { calls += 1; return new Response(ICS, { status: 200 }); }) as typeof fetch;
    const privateDns = async () => [{ address: '10.0.0.5', family: 4 as const }];
    const r = await discoverIcsFeed('https://intranet.example.com/events', { fetchImpl, dnsLookup: privateDns });
    expect(r.feedUrl).toBeNull();
    expect(calls).toBe(0);
  });
});
