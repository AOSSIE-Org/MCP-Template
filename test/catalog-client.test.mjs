import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';

import { getCatalog, resetCatalogCache } from '../dist/core/catalog-client.js';
import { config } from '../dist/core/config.js';

test('revalidates only the URL that provided the cached catalog', async t => {
    let preferredAvailable = false;
    const requests = [];
    const server = createServer((req, res) => {
        const preferred = req.url === '/preferred';
        const conditional = req.headers['if-none-match'];
        requests.push([req.url, conditional]);

        if (preferred && !preferredAvailable) {
            res.writeHead(503).end();
        } else if (conditional === '"v1"') {
            res.writeHead(304).end();
        } else {
            const id = preferred ? 'preferred' : 'fallback';
            res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"v1"' });
            res.end(JSON.stringify({ version: 1, items: [{ id, title: id }] }));
        }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
    }));

    const address = `http://127.0.0.1:${server.address().port}`;
    const originalConfig = { ...config.catalog };
    Object.assign(config.catalog, {
        localFallbackUrl: `${address}/preferred`,
        url: `${address}/fallback`,
        cacheTtlSeconds: 0,
        fetchRetries: 0
    });
    resetCatalogCache();
    t.after(() => {
        Object.assign(config.catalog, originalConfig);
        resetCatalogCache();
    });

    const fallback = await getCatalog();
    assert.equal(fallback.items[0].id, 'fallback');

    preferredAvailable = true;
    const preferred = await getCatalog();
    assert.equal(preferred.items[0].id, 'preferred');

    assert.equal(await getCatalog(), preferred);
    assert.deepEqual(requests, [
        ['/preferred', undefined],
        ['/fallback', undefined],
        ['/preferred', undefined],
        ['/preferred', '"v1"']
    ]);
});

test('sends a cached validator only to the URL that issued it, across redirects', async t => {
    let destination = '/x';
    const requests = [];
    const server = createServer((req, res) => {
        const conditional = req.headers['if-none-match'];
        requests.push([req.url, conditional]);

        if (req.url === '/entry') {
            res.writeHead(302, { Location: destination }).end();
        } else if (conditional !== undefined) {
            // Any validator, even another source's, is answered with 304.
            res.writeHead(304).end();
        } else {
            const id = req.url.slice(1);
            res.writeHead(200, { 'Content-Type': 'application/json', ETag: `"${id}1"` });
            res.end(JSON.stringify({ version: 1, items: [{ id, title: id }] }));
        }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
    }));

    const address = `http://127.0.0.1:${server.address().port}`;
    const originalConfig = { ...config.catalog };
    Object.assign(config.catalog, {
        localFallbackUrl: undefined,
        url: `${address}/entry`,
        cacheTtlSeconds: 0,
        fetchRetries: 0
    });
    resetCatalogCache();
    t.after(() => {
        Object.assign(config.catalog, originalConfig);
        resetCatalogCache();
    });

    const first = await getCatalog();
    assert.equal(first.items[0].id, 'x');

    // Same destination: the validator still revalidates the cached catalog.
    assert.equal(await getCatalog(), first);

    destination = '/y';
    const moved = await getCatalog();
    assert.equal(moved.items[0].id, 'y');

    assert.deepEqual(requests, [
        ['/entry', undefined],
        ['/x', undefined],
        ['/entry', undefined],
        ['/x', '"x1"'],
        ['/entry', undefined],
        ['/y', undefined]
    ]);
});
