// ─── HTML to Markdown ───────────────────────────────────────────────────────
//
// VENDOR-PARITY-1: markdown is an ACCURACY lever. Plain
// text flattens a schedule table into unlabelled tokens; markdown keeps the
// columns, headings and link targets the page's author already encoded, which
// is the difference between an extractor reading and guessing.
//
// Scoped to the main content region, so nav, footers and cookie banners never
// reach the model.
//
// Hand-written, with no Turndown dependency: the tag set that matters for
// extraction is small, and a dependency would need the same injection and
// ReDoS audit as everything else here.

import type { CheerioAPI, Cheerio } from 'cheerio';
import type { AnyNode } from 'domhandler';
import { CHROME_SELECTOR, isInputForm, selectMainRegion } from './main-region.js';
import { isSafeHttpUrl } from '../core/url-safety.js';

/** Escape the characters that would otherwise be read as markdown syntax. */
function escapeInline(text: string): string {
  return text.replace(/([\\`*_[\]])/g, '\\$1');
}

function collapse(text: string): string {
  return text.replace(/[ \t\r\n]+/g, ' ');
}

/**
 * Elements and text nodes walked per page. Past this, the rest of the page is dropped and the Markdown is
 * marked cut. shortcut: a fixed node count, so output is the same on every machine; upgrade to a time
 * budget only if node count stops predicting cost.
 */
const MAX_NODES = 20_000;

const TRUNCATED = '\n[TRUNCATED]';

/**
 * Convert a page's main content region to Markdown.
 *
 * Mutates nothing the caller can see: chrome is removed from a CLONE, because
 * `buildPage` goes on to read links from the same tree and would otherwise
 * lose every nav link — which is exactly how a site's calendar link
 * disappears.
 */
export function htmlToMarkdown($: CheerioAPI, options: { maxChars?: number; baseUrl?: string } = {}): string {
  const region = selectMainRegion($);
  if (region.length === 0) return '';

  // Clone before stripping — see the note above.
  const scope = region.clone();
  const walk: Walk = { $, baseUrl: options.baseUrl, visited: 0, cut: false };
  prune(walk, scope.get(0)!);

  const blocks: string[] = [];
  renderChildren($, scope, blocks, { listDepth: 0 });

  const out = blocks
    .join('\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const capped = capMarkdown(out, options.maxChars);
  return walk.cut && !capped.endsWith(TRUNCATED) ? `${capped}${TRUNCATED}` : capped;
}

type Walk = { $: CheerioAPI; baseUrl?: string; visited: number; cut: boolean };

/**
 * One walk of the clone that strips chrome, hidden elements and input forms and makes link and image URLs
 * absolute, so the cost follows the node budget and the size of the page does not matter. A cheerio find()
 * per selector rescans the whole subtree, and on a 30,000-paragraph page those scans alone took seconds.
 *
 * Hidden text is not shown to a visitor, so it does not reach the model: an old, withdrawn listing is the
 * usual case. Links and images leave as absolute http(s) URLs or as their label or alt text. A javascript:
 * or private-address href in the Markdown would reach whatever renders it, and a data: image is left for
 * inlineImage, which emits only its alt text.
 */
function prune(walk: Walk, parent: AnyNode): void {
  const { $ } = walk;
  const kids = (parent as { children?: AnyNode[] }).children ?? [];
  const kept: AnyNode[] = [];
  for (const child of kids) {
    if (walk.visited >= MAX_NODES) {
      walk.cut = true;
      break;
    }
    walk.visited++;
    if (child.type !== 'tag') {
      kept.push(child);
      continue;
    }
    const $child = $(child) as Cheerio<AnyNode>;
    if ($child.is(CHROME_SELECTOR) || ($child.is('form') && isInputForm($child)) || isHidden($child)) continue;
    const tag = (child as { name: string }).name.toLowerCase();
    const urlAttrs = tag === 'a' ? ['href'] : tag === 'img' ? ['src', 'data-src'] : [];
    for (const attr of urlAttrs) {
      const raw = $child.attr(attr);
      if (raw === undefined || (tag === 'img' && /^data:/i.test(raw.trim()))) continue;
      const url = safeUrl(raw, walk.baseUrl);
      if (url) $child.attr(attr, url);
      else $child.removeAttr(attr);
    }
    prune(walk, child);
    kept.push(child);
  }
  if (kept.length !== kids.length) (parent as { children: AnyNode[] }).children = kept;
}

function isHidden($el: Cheerio<AnyNode>): boolean {
  return $el.attr('hidden') !== undefined || HIDDEN_STYLE.test($el.attr('style') ?? '');
}

function safeUrl(raw: string, baseUrl: string | undefined): string | null {
  if (!raw) return null;
  try {
    const resolved = new URL(raw.trim(), baseUrl).toString();
    return isSafeHttpUrl(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

/** Cut Markdown to `cap` characters and mark the cut, the one form every truncated page takes. */
export function capMarkdown(markdown: string, cap?: number): string {
  return cap && markdown.length > cap ? `${markdown.slice(0, cap)}${TRUNCATED}` : markdown;
}

type Ctx = { listDepth: number };

/** Inline styles that hide an element from a visitor. */
const HIDDEN_STYLE = /display\s*:\s*none|visibility\s*:\s*hidden/i;

/** The Markdown mark that wraps an emphasised or struck-through element's text. */
const EMPHASIS_MARK: Record<string, string> = { strong: '**', b: '**', em: '*', i: '*', s: '~~', del: '~~', strike: '~~' };

/** Elements that read as part of a sentence. Consecutive ones, with the text between them, form one paragraph. */
const INLINE_TAGS = new Set(['a', 'abbr', 'b', 'code', 'del', 'em', 'i', 'img', 'mark', 's', 'small', 'span', 'strike', 'strong', 'sub', 'sup', 'time', 'u']);

function isInlineNode(el: AnyNode): boolean {
  return el.type === 'text' || (el.type === 'tag' && INLINE_TAGS.has((el as { name: string }).name.toLowerCase()));
}

/**
 * Renders a container's children. Text and inline elements that sit side by side are one paragraph,
 * so a sentence with bold text and a link inside a div stays whole. A run that holds only links or
 * images (a bare link list) keeps one block per item.
 */
function renderChildren($: CheerioAPI, node: Cheerio<AnyNode>, blocks: string[], ctx: Ctx): void {
  let run: AnyNode[] = [];
  const flush = () => {
    const pending = run;
    run = [];
    if (pending.length === 0) return;
    const meaningful = pending.filter((el) => el.type !== 'text' || $(el).text().trim() !== '');
    const onlyLinksOrImages = meaningful.every((el) => el.type === 'tag' && ['a', 'img'].includes((el as { name: string }).name.toLowerCase()));
    if (onlyLinksOrImages) {
      for (const el of meaningful) renderNode($, $(el) as Cheerio<AnyNode>, el, blocks, ctx);
      return;
    }
    const text = inlineNodes($, $(pending) as Cheerio<AnyNode>);
    if (text) blocks.push(text);
  };
  node.contents().each((_, el) => {
    if (isInlineNode(el)) {
      run.push(el);
      return;
    }
    flush();
    renderNode($, $(el) as Cheerio<AnyNode>, el, blocks, ctx);
  });
  flush();
}

function renderNode($: CheerioAPI, $el: Cheerio<AnyNode>, el: AnyNode, blocks: string[], ctx: Ctx): void {
  if (el.type !== 'tag') return;

  const tag = (el as { name: string }).name.toLowerCase();

  switch (tag) {
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6': {
      const level = Number(tag[1]);
      const text = inline($, $el);
      if (text) blocks.push(`${'#'.repeat(level)} ${text}`);
      return;
    }

    case 'p': {
      const text = inline($, $el);
      if (text) blocks.push(text);
      return;
    }

    case 'div':
    case 'section': {
      // A div is a layout box with no semantic meaning, so recurse: nested headings, lists and tables
      // are still recognised and stay unflattened.
      renderChildren($, $el, blocks, ctx);
      return;
    }

    case 'blockquote': {
      const inner: string[] = [];
      renderChildren($, $el, inner, ctx);
      if (inner.length) {
        blocks.push(
          inner
            .join('\n\n')
            .split('\n')
            .map((line) => (line ? `> ${line}` : '>'))
            .join('\n'),
        );
      }
      return;
    }

    case 'ul':
    case 'ol': {
      const lines = renderList($, $el, ctx.listDepth);
      if (lines.length) blocks.push(lines.join('\n'));
      return;
    }

    case 'table': {
      const rendered = renderTable($, $el);
      if (rendered) blocks.push(rendered);
      return;
    }

    case 'pre': {
      const code = $el.text().replace(/\s+$/, '');
      if (code.trim()) blocks.push(`\`\`\`\n${code}\n\`\`\``);
      return;
    }

    case 'a': {
      // MARKDOWN-BLOCKLINK-1: a link that is a direct child of a container, outside a paragraph, as in
      // search results and link lists. Rendered from the anchor itself, since inline() walks an element's
      // children and would keep the label without the href.
      const label = inline($, $el).trim();
      const href = $el.attr('href') || '';
      if (label) blocks.push(href ? `[${label}](${escapeHref(href)})` : label);
      return;
    }

    case 'img': {
      // A block-level image outside any paragraph. Common for flyers,
      // and its alt text is often the only description of the event — the
      // default branch would recurse into a childless node and emit nothing.
      const rendered = inlineImage($el);
      if (rendered) blocks.push(rendered);
      return;
    }

    case 'hr':
      blocks.push('---');
      return;

    case 'br':
      return;

    default:
      renderChildren($, $el, blocks, ctx);
  }
}

/** Parentheses and spaces in a URL would end a Markdown link early, so they are percent-encoded. */
function escapeHref(href: string): string {
  return href.replace(/ /g, '%20').replace(/\(/g, '%28').replace(/\)/g, '%29');
}

/** One list as lines, each nested list indented one level deeper than its item. */
function renderList($: CheerioAPI, $list: Cheerio<AnyNode>, depth: number): string[] {
  const ordered = (($list.get(0) as { name?: string } | undefined)?.name ?? '').toLowerCase() === 'ol';
  const lines: string[] = [];
  $list.children('li').each((index, li) => {
    const own = $(li).contents().filter((_, child) => !(child.type === 'tag' && ['ul', 'ol'].includes((child as { name: string }).name.toLowerCase())));
    const text = inlineNodes($, own as Cheerio<AnyNode>);
    const marker = ordered ? `${index + 1}.` : '-';
    if (text) lines.push(`${'  '.repeat(depth)}${marker} ${text}`);
    $(li)
      .children('ul, ol')
      .each((_, nested) => {
        lines.push(...renderList($, $(nested) as Cheerio<AnyNode>, depth + 1));
      });
  });
  return lines;
}

/**
 * Render one <img> as markdown. Shared by the block and inline paths.
 *
 * MARKDOWN-DATAURI-1: a `data:` src is never emitted. Lazy-loading libraries
 * put a 1x1 base64 PNG in `src`, and that blob trips the injection guard's
 * encoded-payload rule. A data URI carries nothing an extractor can read, and
 * the alt text is kept, since it is frequently the only description.
 */
function inlineImage($img: Cheerio<AnyNode>): string {
  const alt = ($img.attr('alt') || '').trim();
  const rawSrc = ($img.attr('src') || '').trim();
  // Prefer the real URL a lazy-loader parked in data-src over its placeholder.
  const src = /^data:/i.test(rawSrc) ? ($img.attr('data-src') || '').trim() : rawSrc;

  if (/^data:/i.test(src) || (!alt && !src)) return alt ? escapeInline(alt) : '';
  if (!src) return escapeInline(alt);
  return `![${escapeInline(alt)}](${escapeHref(src)})`;
}

/** Inline-render an element's contents: links, emphasis and images kept. */
function inline($: CheerioAPI, $el: Cheerio<AnyNode>): string {
  return inlineNodes($, $el.contents());
}

/** Inline-render a set of sibling nodes. */
function inlineNodes($: CheerioAPI, nodes: Cheerio<AnyNode>): string {
  const parts: string[] = [];

  nodes.each((_, node) => {
    if (node.type === 'text') {
      parts.push(escapeInline(collapse($(node).text())));
      return;
    }
    if (node.type !== 'tag') return;

    const $node = $(node) as Cheerio<AnyNode>;
    const tag = (node as { name: string }).name.toLowerCase();

    switch (tag) {
      case 'a': {
        const href = $node.attr('href') || '';
        const text = inline($, $node).trim();
        // A link with no text carries nothing an extractor can use.
        if (!text) return;
        parts.push(href ? `[${text}](${escapeHref(href)})` : text);
        return;
      }
      case 'img': {
        // Alt text is often the ONLY description of a flyer image, and event
        // pages lean on it heavily — keep it and do not drop the node.
        parts.push(inlineImage($node));
        return;
      }
      case 'strong':
      case 'b':
      case 'em':
      case 'i':
      case 's':
      case 'del':
      case 'strike': {
        // Struck-through text marks a cancelled item, so it does not read as current.
        const mark = EMPHASIS_MARK[tag] ?? '';
        const text = inline($, $node).trim();
        if (text) parts.push(`${mark}${text}${mark}`);
        return;
      }
      case 'time': {
        // The machine date carries the year that the visible text often leaves out.
        const text = inline($, $node).trim();
        const datetime = ($node.attr('datetime') || '').trim();
        if (datetime && !text.includes(datetime)) parts.push(text ? `${text} (${escapeInline(datetime)})` : escapeInline(datetime));
        else if (text) parts.push(text);
        return;
      }
      case 'code': {
        const text = $node.text().trim();
        if (text) parts.push(`\`${text}\``);
        return;
      }
      case 'br':
        parts.push(' ');
        return;
      case 'script':
      case 'style':
      case 'noscript':
        return;
      case 'p':
      case 'div':
      case 'li':
      case 'blockquote':
        // Block elements inside inline text keep a space around them, so words do not fuse.
        parts.push(' ', inline($, $node), ' ');
        return;
      default:
        parts.push(inline($, $node));
    }
  });

  return collapse(parts.join('')).trim();
}

/**
 * Render a table as a markdown pipe table.
 *
 * Worth the effort: schedules, lineups and opening hours are overwhelmingly
 * published as tables, and they are precisely the content whose meaning dies
 * in a flat text dump — the column a cell belonged to is the thing that says
 * whether "7:00 PM" is a start time or a door time.
 */
function renderTable($: CheerioAPI, $table: Cheerio<AnyNode>): string {
  const rows: string[][] = [];

  // Only this table's own rows: a table nested in a cell has its own.
  $table
    .find('tr')
    .filter((_, tr) => $(tr).closest('table').get(0) === $table.get(0))
    .each((_, tr) => {
    const cells: string[] = [];
    $(tr)
      .children('th, td')
      .each((__, cell) => {
        // Pipes inside a cell would break the table structure.
        cells.push(inline($, $(cell) as Cheerio<AnyNode>).replace(/\|/g, '\\|'));
      });
    if (cells.some((c) => c.trim())) rows.push(cells);
  });

  if (rows.length === 0) return '';

  const width = Math.max(...rows.map((r) => r.length));
  const pad = (row: string[]) => {
    const filled = [...row];
    while (filled.length < width) filled.push('');
    return `| ${filled.join(' | ')} |`;
  };

  // A single-row table is a layout hack — emit it as a plain line
  // so it does not masquerade as a headerless table.
  if (rows.length === 1) return rows[0]!.filter(Boolean).join(' ');

  const [header, ...body] = rows;
  return [pad(header!), `| ${Array.from({ length: width }, () => '---').join(' | ')} |`, ...body.map(pad)].join('\n');
}
