// ─── One loader for every page the package reads ────────────────────────────
//
// Every reader of a page's HTML loads it here. The tree walkers that read a page (text, removal, Markdown) recurse
// once per nesting level, so a page nested deep enough overflows the call stack and ends the run that read it. This
// loader measures the depth with a walk over an explicit list, and refuses a page past the limit with a named error.

import * as cheerio from 'cheerio';
import type { CheerioAPI } from 'cheerio';

/** The deepest tag nesting a page may have. Browsers stop nesting at this depth too. */
export const MAX_NESTING_DEPTH = 512;

/** A page nested past MAX_NESTING_DEPTH tags. The message names the limit. */
export class PageTooDeepError extends Error {
  constructor() {
    super(`Page is nested more than ${MAX_NESTING_DEPTH} tags deep, past the nesting limit, and was refused`);
    this.name = 'PageTooDeepError';
  }
}

type Parent = { children: object[] };

/** Parse HTML for reading. Throws PageTooDeepError when a tag sits deeper than MAX_NESTING_DEPTH. */
export function loadPage(html: string): CheerioAPI {
  const $ = cheerio.load(html);
  const open: Array<{ node: Parent; depth: number }> = [{ node: $.root()[0] as unknown as Parent, depth: 0 }];
  for (let next = open.pop(); next; next = open.pop()) {
    for (const child of next.node.children) {
      // Text and comment nodes have no children, so they add no nesting.
      if (!('children' in child)) continue;
      if (next.depth + 1 > MAX_NESTING_DEPTH) throw new PageTooDeepError();
      open.push({ node: child as Parent, depth: next.depth + 1 });
    }
  }
  return $;
}
