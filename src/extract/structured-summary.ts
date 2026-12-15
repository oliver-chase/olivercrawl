// ─── What structured data does this page carry? ─────────────────────────────
//
// JSONLD-SIGNAL-1: the expensive part of a crawl pipeline is the model call
// after it, and a page publishing complete schema.org data needs no model at
// all — reading it is free, exact, and cannot hallucinate.
//
// `jsonLd.length > 0` is a misleading test, because most structured data in
// the wild is site furniture: a retailer emits WebSite, Organization and
// BreadcrumbList on pages with no Product on them. This reports what is
// actually about the CONTENT, and leaves domain sufficiency to the caller.

/**
 * schema.org types that describe the SITE or the page's furniture, with
 * no bearing on its content. Their presence tells you nothing about whether the page's
 * subject matter is machine-readable.
 */
const BOILERPLATE_TYPES = new Set(
  [
    'WebSite',
    'WebPage',
    'CollectionPage',
    'ItemPage',
    'AboutPage',
    'ContactPage',
    'SearchResultsPage',
    'ProfilePage',
    'BreadcrumbList',
    'SiteNavigationElement',
    'WPHeader',
    'WPFooter',
    'WPSideBar',
    'Organization',
    'ImageObject',
    'SearchAction',
    'EntryPoint',
    'ListItem',
    'PostalAddress',
    'ContactPoint',
    'GeoCoordinates',
    'OpeningHoursSpecification',
  ].map((t) => t.toLowerCase()),
);

/** One schema.org Event, each field present only when the page publishes it. */
export type StructuredEvent = {
  name?: string;
  /** `startDate` exactly as published, usually ISO 8601. */
  start?: string;
  /** The venue's name, or the `location` string when it is not a Place. */
  venue?: string;
  /** The offer's `price`, or `lowPrice` for a range, as published. */
  price?: string;
  currency?: string;
};

export type StructuredSummary = {
  /** Every distinct `@type` found anywhere in the page's JSON-LD. */
  types: string[];
  /**
   * The subset of `types` that describes the page's CONTENT, excluding the
   * site around it — Event, Product, Recipe, Article, LocalBusiness and so on.
   */
  contentTypes: string[];
  /** How many JSON-LD nodes were found in total (after flattening @graph). */
  nodeCount: number;
  /**
   * True when at least one content-bearing node exists.
   *
   * The practical test: `false` means an LLM is the only way to get anything
   * off this page. `true` means try the structured data FIRST — it is free
   * and exact — and fall back to a model only for what it did not answer.
   */
  hasContentData: boolean;
  /** Every Event node (MusicEvent and other subtypes included), in document order. */
  events: StructuredEvent[];
};

/** Pull every `@type` off a node, tolerating the string / array / absent forms. */
function typesOf(node: Record<string, unknown>): string[] {
  const raw = node['@type'];
  if (typeof raw === 'string') return [raw];
  if (Array.isArray(raw)) return raw.filter((t): t is string => typeof t === 'string');
  return [];
}

const asText = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : undefined;

const first = (v: unknown): unknown => (Array.isArray(v) ? v[0] : v);

function eventOf(node: Record<string, unknown>): StructuredEvent {
  const place = first(node.location);
  const offer = first(node.offers);
  const o = offer && typeof offer === 'object' ? (offer as Record<string, unknown>) : {};
  const event: StructuredEvent = {
    name: asText(node.name),
    start: asText(node.startDate),
    venue: asText(place && typeof place === 'object' ? (place as Record<string, unknown>).name : place),
    price: asText(o.price) ?? asText(o.lowPrice),
    currency: asText(o.priceCurrency),
  };
  for (const key of Object.keys(event) as Array<keyof StructuredEvent>) if (event[key] === undefined) delete event[key];
  return event;
}

/**
 * Flatten JSON-LD into a list of nodes.
 *
 * Real-world JSON-LD nests in three different shapes and a consumer that
 * handles only the top level misses most of it: a bare object, an array of
 * objects, or an `@graph` wrapper (which is what most CMS plugins emit).
 * Nested objects count too — an Event's `location` is a Place, and a page
 * whose only Event sits inside a `@graph` is still an Event page.
 */
function flattenNodes(value: unknown, out: Array<Record<string, unknown>>, depth = 0): void {
  // Bounded: JSON-LD is caller-untrusted input, and a deeply self-nested
  // document should cost bounded work and never blow the stack.
  if (depth > 8 || out.length > 500) return;

  if (Array.isArray(value)) {
    for (const item of value) flattenNodes(item, out, depth + 1);
    return;
  }
  if (!value || typeof value !== 'object') return;

  const node = value as Record<string, unknown>;
  if (typesOf(node).length > 0) out.push(node);

  for (const [key, child] of Object.entries(node)) {
    if (key === '@context' || key === '@type') continue;
    if (child && typeof child === 'object') flattenNodes(child, out, depth + 1);
  }
}

/**
 * Summarise a page's JSON-LD.
 *
 * ```ts
 * if (page.structuredData.hasContentData) {
 *   useJsonLd(page.jsonLd);        // free and exact
 * } else {
 *   await extractWithModel(page.markdown);  // the paid path
 * }
 * ```
 */
export function summarizeStructuredData(jsonLd: unknown[]): StructuredSummary {
  const nodes: Array<Record<string, unknown>> = [];
  for (const entry of jsonLd) flattenNodes(entry, nodes);

  const seen = new Set<string>();
  const contentSeen = new Set<string>();
  const events: StructuredEvent[] = [];

  for (const node of nodes) {
    let isEvent = false;
    for (const type of typesOf(node)) {
      // '@type' is sometimes a full IRI (http://schema.org/Event).
      const name = type.split(/[/#]/).pop() || type;
      if (!name) continue;
      if (name.endsWith('Event')) isEvent = true;
      seen.add(name);
      if (!BOILERPLATE_TYPES.has(name.toLowerCase())) contentSeen.add(name);
    }
    if (isEvent) events.push(eventOf(node));
  }

  const contentTypes = [...contentSeen].sort();
  return {
    types: [...seen].sort(),
    contentTypes,
    nodeCount: nodes.length,
    hasContentData: contentTypes.length > 0,
    events,
  };
}
