import type { DnsLookupFn } from '../core/types.js';

// Read when this file loads, before the pool does, so a host that replaces globalThis.fetch later is still told apart from the runtime's own.
const RUNTIME_FETCH = globalThis.fetch;

/**
 * The fetch used when a caller brings none: the pooled fetch, loaded on the first request. The pool
 * imports `undici` and `node:dns/promises`, so a caller that passes its own fetch never loads them.
 */
export function lazyPooledFetchFor(dnsLookup?: DnsLookupFn): typeof fetch {
  return async (input, init) => (await import('./connection-pool.js')).pooledFetchFor(dnsLookup, RUNTIME_FETCH)(input, init);
}
