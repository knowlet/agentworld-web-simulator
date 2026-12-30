import type { Spec } from '@json-render/core';
import { SharedFlights } from './shared-flight';
import { canonicalUrl, normalizePage, normalizeSearch, SearchInputError, type CompositionInfo, type Context, type Page, type Search, type Result, type Policy, type Site } from './domain';
import { composePage, composeSearch } from './composer';
import { Providers } from './providers';
import { key, type WorldStore } from './storage';
export type SearchDocument = Search & { query: string; policy: { intent: string; confidence: number; source: 'jev' | 'mock' } };
interface PageArtifact { document: Page; spec: Spec; composition: CompositionInfo }
interface SearchArtifact { document: SearchDocument; spec: Spec; composition: CompositionInfo }
interface CachedResult<T> { data: T; cached: boolean; mode: 'live' | 'mock'; generation: 'openai' | 'mock'; elapsedMs: number }

const MOCK_RESULT_HOSTS = ['atlas', 'journal', 'forum', 'archive', 'guide', 'lab'] as const;
// Zod `$ZodCheckMaxLength` compares `input.length` (UTF-16 code units). These
// are the documented maxima a literal mock URL is copied into. Percent-encoded
// length is not one of them: 200 "查" encode to 1800 ASCII units and still
// make `https://journal.simulated.test/topics/…` longer than the 600-unit summary.
const MAX_RESULT_URL = 2048;
const MAX_PAGE_TITLE = 200;
const MAX_PAGE_SUMMARY = 600;
const PAGE_SUMMARY_PREFIX = 'A fictional observation at ';
const PAGE_SUMMARY_SUFFIX = '.';
const MAX_LITERAL_RESULT_URL = Math.min(
  MAX_RESULT_URL,
  MAX_PAGE_SUMMARY - PAGE_SUMMARY_PREFIX.length - PAGE_SUMMARY_SUFFIX.length,
  MAX_RESULT_URL - '/topic-4'.length,
);

function bounded(value: string, max: number): string {
  if (value.length <= max) return value;
  const sliced = value.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
  return sliced || value.slice(0, 1);
}

function literalResultSlug(query: string): string | undefined {
  const encoded = encodeURIComponent(query);
  for (let i = 0; i < MOCK_RESULT_HOSTS.length; i++) {
    const url = `https://${MOCK_RESULT_HOSTS[i]}.simulated.test/topics/${encoded}-${i}`;
    // Measure the URL string schemas store. Do not compare percent-encoded length.
    if (url.length > MAX_LITERAL_RESULT_URL) return undefined;
  }
  return encoded;
}

export class World {
  private flights = new SharedFlights();
  private siteTails = new Map<string, Promise<unknown>>();
  constructor(readonly store: WorldStore, readonly providers: Providers) {}
  private async materialize<T>(kind: string, k: string, generate: (signal?: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<CachedResult<T>> {
    signal?.throwIfAborted();
    const started = Date.now(); const id = `${kind}:${k}`;
    let data = this.store.get<T>(kind, k); let cached = data !== undefined;
    if (data === undefined) {
      if (this.flights.has(id)) cached = true;
      data = await this.flights.run<T>(id, async taskSignal => {
        const work = async () => {
          taskSignal.throwIfAborted();
          // Another tab may have committed while this flight waited for its lock.
          const stored = this.store.get<T>(kind, k);
          if (stored !== undefined) { cached = true; return stored; }
          const generated = await generate(taskSignal);
          taskSignal.throwIfAborted();
          return this.store.put(kind, k, generated);
        };
        return this.store.exclusive ? this.store.exclusive(work, taskSignal) : work();
      }, signal);
    }
    signal?.throwIfAborted();
    return { data, cached, mode: this.providers.config.mode,
      generation: this.providers.config.mode === 'mock' ? 'mock' : 'openai', elapsedMs: Date.now() - started };
  }
  async page(urlInput: string, fromInput = '', ctx = '', signal?: AbortSignal): Promise<Result<Page>> {
    const url = canonicalUrl(urlInput); const from = fromInput ? canonicalUrl(fromInput) : undefined;
    const result = await this.materialize<PageArtifact>('page', key(url), async (taskSignal) => {
      const host = new URL(url).hostname;
      const previousTail = this.siteTails.get(host) ?? Promise.resolve();
      const task = previousTail.catch(() => {}).then(async () => {
        taskSignal?.throwIfAborted();
        const site = this.store.get<Site>('site', host);
        const previous = from ? this.store.get<PageArtifact>('page', key(from))?.document.summary : undefined;
        const context: Context = { url, from, ctx: ctx.slice(0, 200), previous, site };
        const mock = this.providers.config.mode === 'mock';
        const policy: Policy = await this.providers.pagePolicy(context, taskSignal);
        taskSignal?.throwIfAborted();
        const draft = mock ? {
          title: bounded(ctx || decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || host), MAX_PAGE_TITLE),
          siteName: host, summary: bounded(`A fictional observation at ${url}.`, MAX_PAGE_SUMMARY), imageAlt: 'Simulated scene — no external image loaded',
          sections: [
            { heading: 'Overview', kind: 'text' as const, body: `This is a deterministic MOCK fixture for ${url}. No external model has been called.` },
            { heading: 'Explore this world', kind: 'text' as const, body: previous || 'Every link stays inside the simulator and materializes another fictional page.' },
          ],
          links: [1, 2, 3, 4].map(i => ({ label: `Explore topic ${i}`, url: `${url.replace(/\?.*$/, '').replace(/\/$/, '')}/topic-${i}` })),
        } : await this.providers.page(context, policy, taskSignal);
        taskSignal?.throwIfAborted();
        const normalized = normalizePage(draft, url, policy, site);
        const proposedSite: Site = site ?? { name: normalized.siteName, palette: normalized.policy.palette };
        const page = { ...normalized, siteName: proposedSite.name, policy: { ...normalized.policy, palette: proposedSite.palette } };
        const composed = await composePage(page, this.providers.compositionEvaluator(), this.providers.config, taskSignal);
        taskSignal?.throwIfAborted();
        const savedSite = this.store.put<Site>('site', host, proposedSite);
        return { document: { ...page, siteName: savedSite.name, policy: { ...page.policy, palette: savedSite.palette } }, ...composed };
      });
      this.siteTails.set(host, task);
      try { return await task; }
      finally { if (this.siteTails.get(host) === task) this.siteTails.delete(host); }
    }, signal);
    return { ...result, data: result.data.document, spec: result.data.spec, composition: result.data.composition };
  }
  async search(input: string, signal?: AbortSignal): Promise<Result<SearchDocument>> {
    const query = input.trim().replace(/\s+/g, ' ');
    if (!query || query.length > 500) throw new SearchInputError('Search must contain 1–500 characters');
    // TextEncoder replaces a lone surrogate with U+FFFD when hashing;
    // reject malformed strings before lookup, not after a cache hit or provider call.
    if (/[\uD800-\uDFFF]/u.test(query)) throw new SearchInputError('Search must contain valid Unicode characters');
    const generate = async (taskSignal?: AbortSignal): Promise<SearchArtifact> => {
      const mock = this.providers.config.mode === 'mock';
      const policy = await this.providers.searchPolicy(query, taskSignal);
      taskSignal?.throwIfAborted();
      // Keep the full query as the observation identity, but fit mock labels
      // within the tighter generated-document limits (including suffixes).
      const labelQuery = query.length > 171
        ? `${query.slice(0, 170).replace(/[\uD800-\uDBFF]$/, '')}…` : query;
      // A separate path segment prevents collision with a literal digest query.
      // Literal slugs are kept only when the stored URL's UTF-16 length fits
      // every documented field that will contain it. Over-long valid queries
      // still succeed via the hash path; they are not input errors.
      const slug = mock ? (literalResultSlug(query) ?? `_sha256/${key(query)}`) : '';
      const draft = mock ? {
        results: ['atlas', 'journal', 'forum', 'archive', 'guide', 'lab'].map((host, i) => ({
          title: `${labelQuery} — ${host}`, url: `https://${host}.simulated.test/topics/${slug}-${i}`,
          snippet: `MOCK result ${i + 1}: a fictional entry about ${query}.`,
        // A truncated label can reproduce the current query (following
        // "<170 chars>… history" yields the same label again); never link a
        // search page back to itself.
        })), related: [`${labelQuery} history`, `${labelQuery} examples`]
          .filter(suggestion => suggestion.trim().replace(/\s+/g, ' ') !== query),
      } : await this.providers.search(query, policy.intent, taskSignal);
      taskSignal?.throwIfAborted();
      const document: SearchDocument = { ...normalizeSearch(draft), query, policy };
      const composed = await composeSearch(query, document, this.providers.compositionEvaluator(), this.providers.config, taskSignal);
      return { document, ...composed };
    };
    const searchKey = key(query);
    let result = await this.materialize('search', searchKey, generate, signal);
    if (result.data.document.query !== query) {
      // Older live builds could persist malformed UTF-16 at the same UTF-8
      // digest as a valid query. Preserve immutable history, but never serve
      // it as another query. A non-hex key cannot collide with a normal digest.
      result = await this.materialize('search', `unicode-recovery:${searchKey}`, generate, signal);
      if (result.data.document.query !== query) throw new Error('Search cache identity mismatch');
    }
    return { ...result, data: result.data.document, spec: result.data.spec, composition: result.data.composition };
  }
}
