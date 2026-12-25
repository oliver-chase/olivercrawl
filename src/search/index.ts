// ─── Search ─────────────────────────────────────────────────────────────────
//
// A DIFFERENT SHAPE from crawling, and kept deliberately separate from the lanes,
// not bolted on as a third lane: crawling is "here is a URL, read it"; search is
// "here is a question, find URLs". They share config, budgeting and usage
// reporting, but nothing else — a search provider has no target, no same-site
// rule, no robots posture, and no page to guard.
//
// SearXNG is the free rung: a metasearch server the owner runs, so its calls
// skip the budget check. Serper and Tavily are paid and need a key. DuckDuckGo
// needs neither, so a new install with no key and no server still gets answers.
// It is last, because its results page can challenge an automated reader.
// With no usable provider, search reports why, with no silent empty result (a
// caller cannot tell "found nothing" from "never ran" unless we say which).
//
// Providers are tried IN ORDER until one returns results — the same
// degrade-gracefully contract as the vendor crawl lane. SearXNG goes first
// when configured because it costs nothing; Serper is next because it costs
// less per call than Tavily and returns Google results.

import type { ResolvedConfig } from '../core/config.js';
import { emitUsage } from '../core/usage.js';
import { isSafeHttpUrl } from '../core/url-safety.js';
import { sanitizeCrawledText } from '../guard/prompt-injection-guard.js';
import { safeFetch } from '../fetch/safe-fetch.js';

export type SearchResult = {
  title: string;
  snippet: string;
  url: string;
  /**
   * True when the provider's title/snippet contained prompt-injection signals
   * and was withheld. The `url` is still returned and still safe to crawl —
   * only the provider-supplied prose was dropped.
   *
   * Worth surfacing: a result whose own meta description
   * is an injection payload is a strong hint about the page behind it.
   */
  injectionFiltered?: boolean;
};

export type SearchOutcome =
  | { ok: true; results: SearchResult[]; provider: string }
  | { ok: false; reason: 'no_provider_configured' | 'no_results' | 'budget_refused' | 'error'; detail: string };

const TAVILY_URL = 'https://api.tavily.com/search';
const SERPER_URL = 'https://google.serper.dev/search';
const SEARCH_TIMEOUT_MS = 10_000;
const MAX_SNIPPET_CHARS = 300;

export const DEFAULT_SEARCH_PROVIDER_ORDER = ['searxng', 'serper', 'tavily', 'duckduckgo'];

export type SearchOptions = {
  maxResults?: number;
  /** Restrict results to one site. Accepts a bare host or a full URL. */
  site?: string;
};

/** Accept 'example.com', 'https://example.com/x' or 'www.example.com' and
 *  produce the bare host a `site:` operator expects. */
function normaliseSiteOperand(site: string): string {
  const trimmed = site.trim();
  try {
    return new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`).hostname;
  } catch {
    return trimmed;
  }
}

type SearchProvider = {
  name: string;
  /** Free calls skip the budget check. */
  free?: true;
  isConfigured: (config: ResolvedConfig) => boolean;
  run: (query: string, maxResults: number, config: ResolvedConfig) => Promise<SearchResult[]>;
};

/**
 * Normalise provider output across the trust boundary.
 *
 * A search provider is UNTRUSTED two ways, and both are handled here because
 * this is the only place every provider's output passes through.
 *
 * The `url` may not be a safe public http(s) URL — a `javascript:` href reaching
 * a caller's UI is an XSS, a private-network URL reaching the fetcher is an SSRF.
 *
 * SEARCH-INJECTION-1: `title` and `snippet` are attacker-influenceable prose, a
 * snippet usually being the target page's own meta description. Crawled page text
 * always went through the injection guard but these did not, so an identical
 * payload was blocked when we fetched the page and waved through when a search
 * engine quoted it — the shorter path to the model.
 *
 * A tripped snippet drops the prose but KEEPS the url, which is separately
 * validated and still useful. Discarding a real result because its meta
 * description was hostile would cost accuracy for no security gain.
 */
function normalizeResults(raw: Array<{ title?: string; snippet?: string; url?: string }>, maxResults: number): SearchResult[] {
  const seen = new Set<string>();
  const out: SearchResult[] = [];
  for (const item of raw) {
    const url = item.url || '';
    if (!url || seen.has(url) || !isSafeHttpUrl(url)) continue;
    seen.add(url);

    const title = item.title || '';
    const snippet = (item.snippet || '').slice(0, MAX_SNIPPET_CHARS);
    // Guarded together: an injection split across the two fields would pass a
    // check that only ever saw them apart.
    const checked = sanitizeCrawledText(`${title}\n${snippet}`, MAX_SNIPPET_CHARS * 2);

    out.push(
      checked.signals.length > 0
        ? { title: '', snippet: '', url, injectionFiltered: true }
        : { title, snippet, url },
    );
    if (out.length >= maxResults) break;
  }
  return out;
}

const tavily: SearchProvider = {
  name: 'tavily',
  isConfigured: (config) => Boolean(config.vendor?.tavily),
  async run(query, maxResults, config) {
    const response = await fetch(TAVILY_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${config.vendor?.tavily}` },
      body: JSON.stringify({ query, search_depth: 'basic', max_results: maxResults, include_answer: false }),
      signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Tavily HTTP ${response.status}`);
    const data = (await response.json()) as { results?: Array<{ title?: string; content?: string; url?: string }> };
    return normalizeResults(
      (data.results || []).map((r) => ({ title: r.title, snippet: r.content, url: r.url })),
      maxResults,
    );
  },
};

const serper: SearchProvider = {
  name: 'serper',
  isConfigured: (config) => Boolean(config.vendor?.serper),
  async run(query, maxResults, config) {
    const response = await fetch(SERPER_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': config.vendor?.serper ?? '' },
      body: JSON.stringify({ q: query, num: maxResults }),
      signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Serper HTTP ${response.status}`);
    const data = (await response.json()) as { organic?: Array<{ title?: string; snippet?: string; link?: string }> };
    return normalizeResults(
      (data.organic || []).map((r) => ({ title: r.title, snippet: r.snippet, url: r.link })),
      maxResults,
    );
  },
};

// A SearXNG server the owner runs. Its results are as untrusted as any
// provider's, so they go through normalizeResults like the rest. The server URL
// is the owner's own config, not provider output, so it is not URL-checked
// (a server on localhost is the normal case).
const searxng: SearchProvider = {
  name: 'searxng',
  free: true,
  isConfigured: (config) => Boolean(config.searxngUrl),
  async run(query, maxResults, config) {
    const url = new URL(`${config.searxngUrl!.replace(/\/+$/, '')}/search`);
    url.searchParams.set('q', query);
    url.searchParams.set('format', 'json');
    const response = await fetch(url, { signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS) });
    // A 403 is what a SearXNG server returns when its JSON output is off.
    if (!response.ok) {
      throw new Error(`SearXNG HTTP ${response.status}${response.status === 403 ? ' (JSON output off? see README)' : ''}`);
    }
    const data = (await response.json()) as { results?: Array<{ title?: string; content?: string; url?: string }> };
    return normalizeResults(
      (data.results || []).map((r) => ({ title: r.title, snippet: r.content, url: r.url })),
      maxResults,
    );
  },
};

// DuckDuckGo's lite results page, read through safeFetch like the other
// discovery URLs. The markup parsed below is the only dependency on the page.
// A challenge page is reported as an error, so a blocked reader shows its reason.
const DDG_LITE_URL = 'https://lite.duckduckgo.com/lite/';
const DDG_CHALLENGE = /anomaly-modal|bots use DuckDuckGo/i;

function htmlText(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

/** A result link's target. DuckDuckGo wraps it in a redirect that carries the real URL in `uddg`. */
function ddgTarget(attributes: string): string {
  const href = (/href=["']([^"']+)["']/.exec(attributes)?.[1] ?? '').replace(/&amp;/g, '&');
  try {
    return new URL(href, DDG_LITE_URL).searchParams.get('uddg') ?? href;
  } catch {
    return href;
  }
}

const duckduckgo: SearchProvider = {
  name: 'duckduckgo',
  free: true,
  isConfigured: () => true,
  async run(query, maxResults, config) {
    const url = new URL(DDG_LITE_URL);
    url.searchParams.set('q', query);
    const response = await safeFetch(url.toString(), fetch, 'text/html', {
      dnsLookup: config.dnsLookup,
      userAgent: config.userAgent,
      timeoutMs: SEARCH_TIMEOUT_MS,
    });
    if (!response) throw new Error('no response (unreachable or refused by the address guard)');
    const html = await response.text();
    if (response.status === 202 || DDG_CHALLENGE.test(html)) throw new Error('answered with a challenge page');
    if (!response.ok) throw new Error(`DuckDuckGo HTTP ${response.status}`);
    // Each result is a title link followed by its snippet cell, in page order.
    const links = [...html.matchAll(/<a\s([^>]*class=['"]result-link['"][^>]*)>([\s\S]*?)<\/a>/g)];
    const snippets = [...html.matchAll(/<td[^>]*class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/g)];
    return normalizeResults(
      links.map((link, i) => ({
        title: htmlText(link[2] ?? ''),
        snippet: htmlText(snippets[i]?.[1] ?? ''),
        url: ddgTarget(link[1] ?? ''),
      })),
      maxResults,
    );
  },
};

const PROVIDERS: Record<string, SearchProvider> = { searxng, tavily, serper, duckduckgo };

/** Which search providers are usable with the current keys. */
export function availableSearchProviders(config: ResolvedConfig): string[] {
  const order = config.searchProviderOrder ?? DEFAULT_SEARCH_PROVIDER_ORDER;
  return order.filter((name) => PROVIDERS[name]?.isConfigured(config));
}

/**
 * Search the web, trying configured providers in order until one returns
 * results.
 *
 * Reports WHY it came back empty, with more than a bare array: a caller
 * building on this needs to distinguish "the web has nothing" from "you never
 * configured a key" or "your budget check said no", and an empty array
 * collapses all three into the same answer.
 */
export async function search(
  query: string,
  config: ResolvedConfig,
  options: SearchOptions = {},
): Promise<SearchOutcome> {
  const maxResults = Math.max(1, options.maxResults ?? 3);
  const usable = availableSearchProviders(config);

  if (!query.trim()) {
    return { ok: false, reason: 'error', detail: 'Empty search query.' };
  }

  // The providers accept Google's `site:` operator. Restricting a query to a
  // domain is the difference between "search the web about this venue" and
  // "find pages ON this venue's site" — the second is what a crawler usually
  // actually wants, and doing it by hand is easy to get subtly wrong.
  const effectiveQuery = options.site ? `site:${normaliseSiteOperand(options.site)} ${query}`.trim() : query;

  if (usable.length === 0) {
    return {
      ok: false,
      reason: 'no_provider_configured',
      detail:
        'No search provider is configured. Set OLIVERCRAWL_SEARXNG_URL (a SearXNG server you run, free), OLIVERCRAWL_SERPER_KEY or OLIVERCRAWL_TAVILY_KEY.',
    };
  }

  // SEARCH-DIAG-1: every provider's outcome is kept, so when Serper and
  // Tavily both fail the report names both, and the caller fixes the first one
  // tried.
  const failures: string[] = [];
  // Did any provider actually answer? Distinguishes "your query has no
  // matches" from "none of your providers are working".
  let anyProviderAnswered = false;

  for (const name of usable) {
    const provider = PROVIDERS[name];
    if (!provider) continue;

    // Paid providers are always budget-gated; a free one is not.
    if (config.checkBudget && !provider.free) {
      const allowed = await config.checkBudget();
      if (!allowed) return { ok: false, reason: 'budget_refused', detail: 'Budget check refused the search call.' };
    }

    const started = Date.now();
    try {
      const results = await provider.run(effectiveQuery, maxResults, config);
      const latencyMs = Date.now() - started;

      if (results.length > 0) {
        emitUsage(config, { lane: 'vendor', rung: name, kind: 'search', ok: true, latencyMs });
        return { ok: true, results, provider: name };
      }

      anyProviderAnswered = true;
      failures.push(`${name}: returned no results`);
      emitUsage(config, { lane: 'vendor', rung: name, kind: 'search', ok: true, latencyMs });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      failures.push(`${name}: ${detail}`);
      emitUsage(config, { lane: 'vendor', rung: name, kind: 'search', ok: false, latencyMs: Date.now() - started, error: detail });
      // Fall through to the next provider — one outage is not a dead end.
    }
  }

  // SEARCH-DIAG-2: 'no_results' means the search ran and the query matched
  // nothing — a normal, benign answer nobody should be paged for. When every
  // provider ERRORED, nothing ran, and reporting that as 'no_results' hides an
  // outage behind the one reason a caller is most likely to shrug at.
  return {
    ok: false,
    reason: anyProviderAnswered ? 'no_results' : 'error',
    detail: failures.join('; ') || 'no provider returned results',
  };
}

