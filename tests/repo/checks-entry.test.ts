import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as checks from '@/checks';

const src = fileURLToPath(new URL('../../src', import.meta.url));

/** Every file reached by a static import or re-export, and the bare package names they name. */
function reached(entry: string): { files: Set<string>; packages: Set<string> } {
  const files = new Set<string>();
  const packages = new Set<string>();
  const walk = (file: string) => {
    if (files.has(file)) return;
    files.add(file);
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/^(?:import|export)\s(?!type\b)[^;]*?from\s+'([^']+)'/gms)) {
      const spec = m[1]!;
      if (spec.startsWith('.')) walk(resolve(dirname(file), spec.replace(/\.js$/, '.ts')));
      else packages.add(spec);
    }
  };
  walk(resolve(src, 'checks.ts'));
  return { files, packages };
}

const NAMES = [
  'evaluateRobotsForUrl', 'parseRobots', 'discoverSitemapUrls', 'discoverFeeds', 'parseFeedLinksFromHtml', 'candidateIcsUrls',
  'googleCalendarIcsCandidates', 'discoverIcsFeed', 'fetchViaJina', 'findNextPageUrl',
  'discoverPaginatedUrls', 'computeContentRegionHash', 'extractMainContentText', 'sanitizeCrawledText',
  'detectPromptInjectionSignals', 'extractInlineScriptContent', 'shouldRecoverFromScripts', 'urlDedupKey',
  'assertHostResolvesToPublicAddress', 'assertRedirectUrlAllowedForHost', 'safeFetch', 'readBodyCapped',
];

describe('the checks entry point', () => {
  it('exports every helper and reaches neither undici nor node:dns/promises', () => {
    for (const name of NAMES) expect(typeof (checks as Record<string, unknown>)[name], name).toBe('function');
    const { packages } = reached(resolve(src, 'checks.ts'));
    expect(packages.has('undici')).toBe(false);
    expect(packages.has('node:dns/promises')).toBe(false);
  });

  it('sends every request of three helpers through the caller fetch', async () => {
    const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];
    const seen: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response('User-agent: *\nAllow: /\n', { status: 200 });
    }) as typeof fetch;
    await checks.evaluateRobotsForUrl('https://site.example.com/page', { fetchImpl, dnsLookup: publicDns });
    await checks.discoverSitemapUrls({ baseUrl: 'https://site.example.com' } as never, { userAgent: 'T/1', fetchImpl, dnsLookup: publicDns });
    await checks.discoverPaginatedUrls('https://site.example.com/events', { fetchImpl, dnsLookup: publicDns });
    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(seen.some((u) => u.endsWith('/robots.txt'))).toBe(true);
    expect(seen.some((u) => u.includes('sitemap'))).toBe(true);
    expect(seen).toContain('https://site.example.com/events');
  });
});
