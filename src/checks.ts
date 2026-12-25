// Light entry point: the shared safety and discovery helpers, without the crawler. Nothing reached
// from here imports `undici` or `node:dns/promises`; the pooled fetch loads only when a call passes no fetch.
export { evaluateRobotsForUrl, parseRobots } from './fetch/robots-check.js';
export { discoverSitemapUrls } from './fetch/sitemap-discovery.js';
export { discoverFeeds, parseFeedLinksFromHtml, candidateIcsUrls, googleCalendarIcsCandidates, discoverIcsFeed } from './fetch/feed-discovery.js';
export { fetchViaJina } from './fetch/jina-fetch.js';
export { findNextPageUrl, discoverPaginatedUrls } from './extract/pagination-discovery.js';
export { computeContentRegionHash, extractMainContentText } from './extract/content-region-hash.js';
export { sanitizeCrawledText, detectPromptInjectionSignals } from './guard/prompt-injection-guard.js';
export { extractInlineScriptContent, shouldRecoverFromScripts } from './extract/spa-content-extract.js';
export { urlDedupKey } from './core/url-dedup-key.js';
export { assertHostResolvesToPublicAddress, assertRedirectUrlAllowedForHost } from './fetch/host-policy.js';
export { safeFetch } from './fetch/safe-fetch.js';
export { readBodyCapped } from './fetch/http-mechanics.js';
