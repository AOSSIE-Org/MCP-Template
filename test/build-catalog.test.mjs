import assert from 'node:assert/strict';
import { spawnSync as run } from 'node:child_process';
import { cp, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

async function fixture(t, frontMatter) {
    const dir = await mkdtemp(join(tmpdir(), 'aossie-catalog-test-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await mkdir(join(dir, 'scripts'), { recursive: true });
    await mkdir(join(dir, 'catalog', 'sources', 'guides'), { recursive: true });
    await cp(join(root, 'scripts', 'build-catalog.mjs'), join(dir, 'scripts', 'build-catalog.mjs'));
    await writeFile(
        join(dir, 'catalog', 'catalog.meta.json'),
        JSON.stringify({ categories: [{ id: 'guides', name: 'Guides' }] })
    );
    await writeFile(
        join(dir, 'catalog', 'sources', 'guides', 'entry.md'),
        `---\n${frontMatter}\n---\n\nEntry body.\n`
    );
    return dir;
}

function build(dir) {
    return run(process.execPath, [join(dir, 'scripts', 'build-catalog.mjs'), '--check'], {
        encoding: 'utf8'
    });
}

test('catalog builder rejects an invalid item url', async t => {
    const dir = await fixture(t, [
        'title: Broken link',
        'summary: Entry with an invalid url.',
        'url: not-a-url'
    ].join('\n'));
    const result = build(dir);

    assert.equal(result.status, 1, result.stderr);
    assert.ok(
        result.stderr.includes(`${join('guides', 'entry.md')}: url "not-a-url" is not a valid URL`),
        result.stderr
    );
});

test('catalog builder accepts a valid item url', async t => {
    const dir = await fixture(t, [
        'title: Working link',
        'summary: Entry with a valid url.',
        'url: https://example.org/guide'
    ].join('\n'));
    const result = build(dir);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /--check passed/);
});
