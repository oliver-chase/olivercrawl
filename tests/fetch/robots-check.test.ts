import { describe, expect, test, vi } from 'vitest';

// The fetch-layer tests exercise robots parsing only; the SSRF/DNS guard is covered elsewhere —
// stub the public-host check so they don't make a real DNS lookup.
vi.mock('@/fetch/host-policy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/fetch/host-policy')>()),
  assertHostResolvesToPublicAddress: vi.fn().mockResolvedValue(undefined),
}));

import { parseRobots, evaluateRobotsForUrl, userAgentToken } from '@/fetch/robots-check';

const UA = 'examplebot';

describe('parseRobots', () => {
  const adminOnly = 'User-agent: *\nDisallow: /admin';
  const longestMatch = 'User-agent: *\nDisallow: /events\nAllow: /events/public';
  const pdfAnchor = 'User-agent: *\nDisallow: /*.pdf$';
  test.each([
    ['empty robots.txt = allow', '', '/events', 'allow'],
    ['User-agent: * Allow: / = allow (wildcard allow)', 'User-agent: *\nAllow: /\n\nUser-agent: GPTBot\nDisallow: /', '/events-concerts/', 'allow'],
    ['named AI-bot disallow does not affect the configured bot', 'User-agent: ClaudeBot\nDisallow: /\nUser-agent: GPTBot\nDisallow: /\nUser-agent: *\nAllow: /', '/whatever', 'allow'],
    ['global Disallow: / = disallow', 'User-agent: *\nDisallow: /', '/events', 'disallow'],
    ['empty Disallow means allow everything', 'User-agent: *\nDisallow:', '/events', 'allow'],
    ['path-specific disallow blocks that path', adminOnly, '/admin/secret', 'disallow'],
    ['path-specific disallow leaves other paths', adminOnly, '/events', 'allow'],
    ['a longer Allow overrides a shorter Disallow via longest-match', longestMatch, '/events/public/x', 'allow'],
    ['the shorter Disallow still holds outside the Allow', longestMatch, '/events/private', 'disallow'],
    ['an agent-specific group wins over *', 'User-agent: *\nDisallow: /\nUser-agent: ExampleBot\nAllow: /', '/events', 'allow'],
    ['$ end-anchor honored on an exact match', pdfAnchor, '/a/b.pdf', 'disallow'],
    ['$ end-anchor honored when a query follows', pdfAnchor, '/a/b.pdf?x=1', 'allow'],
    ['comments and non-standard directives ignored', '# hello\nContent-Signal: search=yes\nSitemap: https://x/sitemap.xml\nUser-agent: *\nAllow: / # inline', '/events', 'allow'],
  ])('%s', (_name, txt, path, expected) => {
    expect(parseRobots(txt, UA, path).policy).toBe(expected);
  });

  test('a rule with many wildcards answers quickly on a long path (#155)', () => {
    // 40 wildcards and a literal that never occurs: a backtracking regex takes exponential time here.
    const rule = `/${'a*'.repeat(40)}b`;
    const txt = `User-agent: *\nDisallow: ${rule}`;
    const t0 = performance.now();
    const result = parseRobots(txt, UA, `/${'a'.repeat(3000)}`);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(result.policy).toBe('allow');
  });
});

describe('evaluateRobotsForUrl (fetch layer)', () => {
  test('200 with Allow: / = allow', async () => {
    const fetchImpl = (async () => new Response('User-agent: *\nAllow: /', { status: 200 })) as unknown as typeof fetch;
    const r = await evaluateRobotsForUrl('https://example.com/events', { fetchImpl });
    expect(r.policy).toBe('allow');
  });

  test('follows a 301 redirect and reads the real robots.txt (redirect to the real file)', async () => {
    let call = 0;
    const fetchImpl = (async (url: string | URL) => {
      call += 1;
      const u = url.toString();
      if (u === 'https://example.com/robots.txt') {
        return new Response('', { status: 301, headers: { location: 'https://www.example.com/robots.txt' } });
      }
      return new Response('User-agent: *\nAllow: /', { status: 200 });
    }) as unknown as typeof fetch;
    const r = await evaluateRobotsForUrl('https://example.com/events', { fetchImpl });
    expect(call).toBe(2);
    expect(r.policy).toBe('allow');
  });

  test('a redirect loop past the hop cap = unknown', async () => {
    const fetchImpl = (async () =>
      new Response('', { status: 302, headers: { location: 'https://example.com/robots.txt?x' } })) as unknown as typeof fetch;
    const r = await evaluateRobotsForUrl('https://example.com/events', { fetchImpl });
    expect(r.policy).toBe('unknown');
  });

  test('a robots rule naming this crawler is refused under the default identity', async () => {
    const fetchImpl = (async () =>
      new Response('User-agent: OliverCrawl\nDisallow: /\n\nUser-agent: *\nAllow: /', { status: 200 })) as unknown as typeof fetch;
    expect((await evaluateRobotsForUrl('https://example.com/events', { fetchImpl })).policy).toBe('disallow');
  });

  test('invalid / non-http URL = unknown', async () => {
    expect((await evaluateRobotsForUrl('ftp://example.com')).policy).toBe('unknown');
    expect((await evaluateRobotsForUrl('not a url')).policy).toBe('unknown');
  });
});

// The crawler's robots identity is derived from its configured User-Agent,
// so a consumer's robots group actually matches the UA
// it sends. Untested when first ported — added with the change.
describe('userAgentToken', () => {
  test('takes the product token before the version', () => {
    expect(userAgentToken('MyBot/1.0 (+https://example.com/bot)')).toBe('mybot');
    expect(userAgentToken('OliverCrawl/0.1 (+https://github.com/x)')).toBe('olivercrawl');
  });

  test('lowercases, so robots group matching is case-insensitive', () => {
    expect(userAgentToken('ExampleBot/2.0')).toBe('examplebot');
  });

  test('handles a bare name with no version', () => {
    expect(userAgentToken('SimpleBot')).toBe('simplebot');
  });

  // The derived token must actually match a robots group naming that bot —
  // this is the end-to-end property the derivation exists for.
  test('the derived token matches its own robots group', () => {
    const txt = 'User-agent: *\nDisallow: /\n\nUser-agent: MyBot\nDisallow:';
    expect(parseRobots(txt, userAgentToken('MyBot/1.0'), '/events').policy).toBe('allow');
    expect(parseRobots(txt, userAgentToken('OtherBot/1.0'), '/events').policy).toBe('disallow');
  });
});

describe('user-agent group matching', () => {
  test('a group named with one letter does not capture a longer agent that contains it', () => {
    const robots = 'User-agent: a\nDisallow: /\n\nUser-agent: *\nAllow: /';
    expect(parseRobots(robots, 'banana', '/').policy).toBe('allow');
  });

  test('the group that names the agent exactly applies', () => {
    const robots = 'User-agent: mybot\nDisallow: /\n\nUser-agent: *\nAllow: /';
    expect(parseRobots(robots, 'mybot', '/').policy).toBe('disallow');
  });
});

describe('rules that match the query string', () => {
  const robots = 'User-agent: *\nDisallow: /*?print=\n';
  const fetchImpl = (async () => new Response(robots, { status: 200 })) as unknown as typeof fetch;

  test('a URL whose query matches a Disallow pattern is refused', async () => {
    expect((await evaluateRobotsForUrl('https://example.com/page?print=1', { fetchImpl })).policy).toBe('disallow');
  });

  test('the same path without that query is allowed', async () => {
    expect((await evaluateRobotsForUrl('https://example.com/page', { fetchImpl })).policy).toBe('allow');
  });
});
