import { describe, expect, test, vi } from 'vitest';

vi.mock('@/fetch/host-policy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/fetch/host-policy')>()),
  assertHostResolvesToPublicAddress: vi.fn().mockResolvedValue(undefined),
}));

import { findNextPageUrl, hasScriptOnlyLoadMore, discoverPaginatedUrls } from '@/extract/pagination-discovery';

describe('findNextPageUrl', () => {
  test('finds an explicit rel="next" anchor (the unambiguous signal)', () => {
    const html = '<a href="/events?page=2" rel="next">Older Shows &raquo;</a>';
    expect(findNextPageUrl(html, 'https://site.example.com/events')).toBe('https://site.example.com/events?page=2');
  });

  test('finds a <link rel="next"> in the head (also a valid HTML5 pagination convention)', () => {
    const html = '<head><link rel="next" href="https://site.example.com/events?page=2"></head>';
    expect(findNextPageUrl(html, 'https://site.example.com/events')).toBe('https://site.example.com/events?page=2');
  });

  test('falls back to an exact label match ("Older Events") when no rel="next" exists', () => {
    const html = '<a href="/events?page=2">Older Events</a>';
    expect(findNextPageUrl(html, 'https://site.example.com/events')).toBe('https://site.example.com/events?page=2');
  });

  test('falls back to "Load More" as a known pagination phrase', () => {
    const html = '<a href="/events?page=2">Load More</a>';
    expect(findNextPageUrl(html, 'https://site.example.com/events')).toBe('https://site.example.com/events?page=2');
  });

  test('does not match a real event whose title happens to contain "Next" (the false-positive risk)', () => {
    const html = '<a href="/events/example-comedy-night">Example Comedy Night</a>';
    expect(findNextPageUrl(html, 'https://site.example.com/events')).toBeNull();
  });

  // A word-boundary check on "rel" also matches inside
  // data-rel (a hyphen is a word boundary too) — a real pattern from
  // carousel/slider JS plugins ("next slide"), wholly unrelated to page-level
  // pagination.
  test('does not mistake data-rel="next" (a carousel "next slide" control) for real pagination', () => {
    const html = '<a data-rel="next" class="carousel-control" href="/gallery/photo-2">Next photo</a>';
    expect(findNextPageUrl(html, 'https://site.example.com/events')).toBeNull();
  });

  test('follows a month arrow forward and ignores the one that leads back', () => {
    const html = '<a href="/cal?m=12">&lsaquo; December</a><a href="/cal?m=2">February &rsaquo;</a>';
    expect(findNextPageUrl(html, 'https://site.example.com/cal?m=1')).toBe('https://site.example.com/cal?m=2');
    expect(findNextPageUrl('<a href="/cal?m=12">‹ December</a>', 'https://site.example.com/cal')).toBeNull();
  });

  test('follows the number after the marked current page', () => {
    const html = '<a href="?p=1">1</a><a href="?p=2" aria-current="page">2</a><a href="?p=3">3</a>';
    expect(findNextPageUrl(html, 'https://site.example.com/e')).toBe('https://site.example.com/e?p=3');
    expect(findNextPageUrl('<a href="?p=1">1</a><a href="?p=2">2</a>', 'https://site.example.com/e')).toBeNull();
  });

  test('a load-more button with a data address is followed, one without is reported', () => {
    expect(findNextPageUrl('<button data-url="/e?more=2">Load more</button>', 'https://site.example.com/e')).toBe('https://site.example.com/e?more=2');
    expect(hasScriptOnlyLoadMore('<button class="m">Load more</button>')).toBe(true);
    expect(hasScriptOnlyLoadMore('<a href="/e?p=2">Load more</a>')).toBe(false);
  });

  test('no pagination link anywhere: null', () => {
    expect(findNextPageUrl('<a href="/about">About</a><a href="/contact">Contact</a>', 'https://site.example.com/events')).toBeNull();
  });

  test('resolves a relative href against the page URL', () => {
    const html = '<a href="page/2" rel="next">Next</a>';
    expect(findNextPageUrl(html, 'https://site.example.com/events/')).toBe('https://site.example.com/events/page/2');
  });
});

describe('discoverPaginatedUrls', () => {
  test('follows a real 3-page chain (page 1 -> 2 -> 3), returning pages 2 and 3', async () => {
    const fetchImpl = (async (url: string | URL) => {
      const u = String(url);
      if (u === 'https://site.example.com/events') return new Response('<a href="/events?page=2" rel="next">Older</a>', { status: 200 });
      if (u === 'https://site.example.com/events?page=2') return new Response('<a href="/events?page=3" rel="next">Older</a>', { status: 200 });
      if (u === 'https://site.example.com/events?page=3') return new Response('<p>no more pages</p>', { status: 200 });
      return new Response('nope', { status: 404 });
    }) as unknown as typeof fetch;
    const urls = await discoverPaginatedUrls('https://site.example.com/events', { fetchImpl });
    expect(urls).toEqual(['https://site.example.com/events?page=2', 'https://site.example.com/events?page=3']);
  });

  test('stops at the cap even if pagination keeps going past page 3', async () => {
    let calls = 0;
    const fetchImpl = (async (_url: string | URL) => {
      calls += 1;
      const n = calls + 1;
      return new Response(`<a href="/events?page=${n + 1}" rel="next">Older</a>`, { status: 200 });
    }) as unknown as typeof fetch;
    const urls = await discoverPaginatedUrls('https://site.example.com/events', { fetchImpl });
    expect(urls).toHaveLength(2); // MAX_ADDITIONAL_PAGES — seed + 2 = "capped 3 pages" per spec
  });

  test('a page that loops back to an already-visited URL stops (not an infinite/circular walk)', async () => {
    const fetchImpl = (async () => new Response('<a href="/events" rel="next">Next</a>', { status: 200 })) as unknown as typeof fetch;
    const urls = await discoverPaginatedUrls('https://site.example.com/events', { fetchImpl });
    expect(urls).toEqual([]); // page 1's own "next" link points back at itself
  });

  test('no pagination link on the seed page: empty without an error', async () => {
    const fetchImpl = (async () => new Response('<p>single page, no pagination</p>', { status: 200 })) as unknown as typeof fetch;
    expect(await discoverPaginatedUrls('https://site.example.com/events', { fetchImpl })).toEqual([]);
  });

  test('a fetch failure fails soft to whatever was found before it, never throws', async () => {
    const fetchImpl = (async (url: string | URL) => {
      const u = String(url);
      if (u === 'https://site.example.com/events') return new Response('<a href="/events?page=2" rel="next">Older</a>', { status: 200 });
      return new Response('server error', { status: 500 });
    }) as unknown as typeof fetch;
    await expect(discoverPaginatedUrls('https://site.example.com/events', { fetchImpl })).resolves.toEqual(['https://site.example.com/events?page=2']);
  });
});

describe('unquoted next links', () => {
  test('rel="next" with an unquoted href is found', () => {
    expect(findNextPageUrl('<a rel="next" href=/events/page/2>More</a>', 'https://site.example.com/events')).toBe('https://site.example.com/events/page/2');
  });

  test('a labelled link with an unquoted href is found', () => {
    expect(findNextPageUrl('<a href=/events?page=2>Next</a>', 'https://site.example.com/events')).toBe('https://site.example.com/events?page=2');
  });
});
