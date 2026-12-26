import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { SNAPSHOT } from '../generated/runtime.js';
import { config } from './config.js';
import { CatalogUnavailableError } from './errors.js';
import { log } from './logger.js';
import { parseCatalog } from './schemas.js';
import type { Catalog, CatalogStatus, CatalogSource } from './types.js';

/**
 * Loads the catalog and keeps it in memory for the life of the process.
 *
 * The subprocess lives as long as the client session, so a plain Map with a TTL
 * is the whole cache. Disk caching is deliberately absent: it buys almost
 * nothing here and costs path-resolution and permission bugs across Windows,
 * macOS and Linux.
 *
 * Degradation ladder, in order: fresh remote -> unexpired memory -> stale memory
 * -> bundled snapshot. The server answers stale-but-useful rather than dying
 * when GitHub Pages has a bad minute.
 */

interface CacheEntry {
    catalog: Catalog;
    fetchedAt: number;
    etag: string | null;
    target: string | null;
    /** URL that actually answered with `etag`, after any redirects from `target`. */
    etagUrl: string | null;
    source: CatalogSource;
}

/** A conditional request's validator and the one URL it may be sent to. */
interface Validator {
    etag: string;
    url: string;
}

const MAX_REDIRECTS = 5;

let entry: CacheEntry | null = null;
let inFlight: Promise<Catalog> | null = null;
let lastError: string | null = null;

const isFresh = (e: CacheEntry): boolean =>
    Date.now() - e.fetchedAt < config.catalog.cacheTtlSeconds * 1000;

/** `fetch` has no file: handler in Node, and local paths are handy in dev/CI. */
function asLocalPath(target: string): string | null {
    if (target.startsWith('file:')) return fileURLToPath(target);
    if (/^https?:/i.test(target)) return null;
    return target;
}

/**
 * Never log a target verbatim: `config.catalog.url` is project-configurable and
 * may carry credentials or a signed query token (a private/gated catalog
 * source). Logs get the origin only — enough to diagnose which host failed.
 */
function redactTarget(target: string): string {
    try {
        return new URL(target).origin;
    } catch {
        return 'local';
    }
}

async function loadOnce(
    target: string,
    validator: Validator | null
): Promise<{ raw: unknown; etag: string | null; url: string } | 'not-modified'> {
    const localPath = asLocalPath(target);
    if (localPath) {
        return { raw: JSON.parse(await readFile(localPath, 'utf8')), etag: null, url: target };
    }

    // Redirects are followed by hand so the cached validator only reaches the
    // URL that issued it. With `redirect: 'follow'` the header would travel down
    // the whole chain, and a new redirect destination could answer 304 to
    // another source's ETag, keeping that source's catalog as fresh.
    const signal = AbortSignal.timeout(config.catalog.fetchTimeoutMs);
    let url = target;
    for (let hop = 0; ; hop += 1) {
        const conditional = validator !== null && validator.url === url;
        const headers: Record<string, string> = { accept: 'application/json' };
        if (conditional) headers['if-none-match'] = validator.etag;

        const res = await fetch(url, { headers, signal, redirect: 'manual' });

        const location = res.headers.get('location');
        if (res.status >= 300 && res.status < 400 && res.status !== 304 && location) {
            await res.body?.cancel();
            if (hop >= MAX_REDIRECTS) throw new Error(`too many redirects (more than ${MAX_REDIRECTS})`);
            url = new URL(location, url).toString();
            continue;
        }

        if (res.status === 304) {
            await res.body?.cancel();
            if (!conditional) throw new Error('HTTP 304 for a request without a matching validator');
            return 'not-modified';
        }
        if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);

        return { raw: await res.json(), etag: res.headers.get('etag'), url };
    }
}

async function loadWithRetry(target: string, validator: Validator | null) {
    const attempts = Math.max(0, config.catalog.fetchRetries) + 1;
    let lastFailure: unknown;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
            return await loadOnce(target, validator);
        } catch (err) {
            lastFailure = err;
            if (attempt === attempts) break;
            const backoffMs = 250 * 2 ** (attempt - 1);
            log.debug(`catalog fetch attempt ${attempt}/${attempts} failed, retrying`, {
                target: redactTarget(target),
                backoffMs,
                error: String(err)
            });
            await new Promise(resolve => setTimeout(resolve, backoffMs));
        }
    }
    throw lastFailure;
}

async function refresh(): Promise<Catalog> {
    const targets = [config.catalog.localFallbackUrl, config.catalog.url].filter(
        (t): t is string => typeof t === 'string' && t.length > 0
    );

    for (const target of targets) {
        try {
            const cached = entry?.target === target ? entry : null;
            const validator =
                cached?.etag && cached.etagUrl ? { etag: cached.etag, url: cached.etagUrl } : null;
            const result = await loadWithRetry(target, validator);

            if (result === 'not-modified') {
                if (!cached?.etag) throw new Error('HTTP 304 without a matching cached catalog');
                entry = { ...cached, fetchedAt: Date.now(), source: 'remote' };
                lastError = null;
                log.debug('catalog unchanged (304)', { target: redactTarget(target) });
                return entry.catalog;
            }

            const catalog = parseCatalog(result.raw);
            entry = {
                catalog,
                fetchedAt: Date.now(),
                etag: result.etag,
                target,
                etagUrl: result.etag ? result.url : null,
                source: asLocalPath(target) ? 'local' : 'remote'
            };
            lastError = null;
            log.info('catalog loaded', {
                target: redactTarget(target),
                items: catalog.items.length,
                generatedAt: catalog.generatedAt ?? null
            });
            return catalog;
        } catch (err) {
            lastError = String(err instanceof Error ? err.message : err);
            log.warn('catalog source failed', { target: redactTarget(target), error: lastError });
        }
    }

    // Stale is better than nothing: the data was valid, it is just old.
    if (entry) {
        log.warn('serving stale catalog', { ageSeconds: Math.round((Date.now() - entry.fetchedAt) / 1000) });
        entry = { ...entry, source: 'stale' };
        return entry.catalog;
    }

    try {
        const catalog = parseCatalog(SNAPSHOT);
        entry = { catalog, fetchedAt: Date.now(), etag: null, target: null, etagUrl: null, source: 'snapshot' };
        log.warn('serving bundled snapshot', { items: catalog.items.length });
        return catalog;
    } catch (err) {
        throw new CatalogUnavailableError(config.catalog.url, lastError ?? String(err));
    }
}

/** Single-flight: concurrent tool calls on a cold cache trigger one fetch. */
export async function getCatalog(): Promise<Catalog> {
    if (entry && isFresh(entry)) return entry.catalog;
    if (inFlight) return inFlight;

    inFlight = refresh().finally(() => {
        inFlight = null;
    });
    return inFlight;
}

export function getStatus(): CatalogStatus {
    return {
        source: entry?.source ?? 'snapshot',
        url: config.catalog.url,
        fetchedAt: entry ? new Date(entry.fetchedAt).toISOString() : null,
        itemCount: entry?.catalog.items.length ?? 0,
        categoryCount: entry?.catalog.categories.length ?? 0,
        generatedAt: entry?.catalog.generatedAt ?? null,
        lastError
    };
}

/** Test seam. */
export function resetCatalogCache(): void {
    entry = null;
    inFlight = null;
    lastError = null;
}
