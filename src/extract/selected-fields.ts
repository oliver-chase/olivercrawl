import { sanitizeCrawledText } from '../guard/prompt-injection-guard.js';
import { loadPage } from './load-page.js';

export type FieldSelector = { name: string; selector: string };

export type SelectedFields = {
  /** Each name with its text; a field that is not found is ''. */
  fields: Record<string, string>;
  /** Names whose selector matched nothing, or matched only empty text. */
  notFound: string[];
  /** Names whose text carried a prompt-injection payload. Its value is the redacted text. */
  flagged: string[];
};

/**
 * The text of the first element each selector matches, screened by the injection guard. Throws on a malformed selector,
 * and with PageTooDeepError on a page nested past the limit.
 */
export function selectFields(html: string, selectors: FieldSelector[]): SelectedFields {
  const $ = loadPage(html);
  const out: SelectedFields = { fields: {}, notFound: [], flagged: [] };
  for (const { name, selector } of selectors) {
    const text = $(selector).first().text().replace(/\s+/g, ' ').trim();
    if (!text) {
      out.fields[name] = '';
      out.notFound.push(name);
      continue;
    }
    const guard = sanitizeCrawledText(text);
    if (guard.signals.length > 0) out.flagged.push(name);
    out.fields[name] = guard.text;
  }
  return out;
}
