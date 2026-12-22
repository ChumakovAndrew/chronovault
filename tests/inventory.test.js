import test from 'node:test'
import assert from 'node:assert/strict'
import { link, lstat, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectInventory, groupFilesBySize } from '../utils/inventory.js'
import { resolveArchivePaths } from '../utils/archive.js'

const options = { check: async () => {} }

test('groups empty files and keeps adjacent sizes beyond safe integer precision distinct', () => {
    assert.equal(groupFilesBySize([]).size, 0)
    const large = 2n ** 53n
    const files = [{ size: 0n }, { size: large }, { size: large + 1n }, { size: 0n }]
    const groups = groupFilesBySize(files)
    assert.deepEqual([...groups.keys()], [0n, large, large + 1n])
    assert.deepEqual(groups.get(0n), [files[0], files[3]])
    assert.deepEqual(groups.get(large), [files[1]])
    assert.deepEqual(groups.get(large + 1n), [files[2]])
})

async function setup(t) {
    const dir = await mkdtemp(join(tmpdir(), 'inventory-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const sources = ['phone', 'camera'].map(name => join(dir, name))
    for (const root of sources) await mkdir(root)
    return resolveArchivePaths(sources, join(dir, 'archive'))
}

test('groups inventory paths by size across sources and archive without assuming equal content', async t => {
    const roots = await setup(t)
    const { sources: [phone, camera], dest } = roots
    await mkdir(join(dest, 'duplicates'), { recursive: true })
    const paths = [join(phone, 'photo'), join(camera, 'other'), join(dest, 'copy'), join(dest, 'duplicates', 'extra')]
    for (const path of paths) await writeFile(path, path === paths[1] ? 'xyz' : 'abc')
    const single = join(phone, 'video')
    await writeFile(single, 'longer')
    const { files } = await collectInventory(roots, options)
    const original = [...files]
    const groups = groupFilesBySize(files)
    assert.deepEqual(files, original)
    assert.equal(groups.size, 2)
    assert.deepEqual(groups.get(6n).map(file => file.path), [single])
    const candidates = groups.get(3n)
    assert.deepEqual(candidates.map(file => file.path), original.filter(file => file.size === 3n).map(file => file.path))
    assert.deepEqual(new Set(candidates.map(file => file.path)), new Set(paths))
    for (const file of candidates) assert.ok(original.includes(file))
})

test('preserves source order, distinct hard link paths and exact file snapshots without creating an archive', async t => {
    const roots = await setup(t)
    const [phone, camera] = roots.sources
    const first = join(phone, 'photo')
    const second = join(camera, 'renamed')
    await writeFile(first, 'abc')
    await link(first, second)
    const { files, failures } = await collectInventory(roots, options)
    assert.deepEqual(failures, [])
    assert.deepEqual(files.map(file => file.path), [first, second])
    assert.deepEqual(files.map(file => file.root), roots.sources)
    for (const file of files) {
        assert.equal(file.origin, 'source')
        const stats = await lstat(file.path, { bigint: true })
        for (const field of ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs']) {
            assert.equal(file[field], stats[field])
        }
    }
    await assert.rejects(lstat(roots.dest), { code: 'ENOENT' })
})

test('excludes archive internals only in the archive and identifies existing duplicate copies', async t => {
    const roots = await setup(t)
    const { dest, sources: [source] } = roots
    const part = '.12345678-1234-1234-1234-123456789abc.part'
    for (const root of [source, dest]) {
        for (const dir of ['.archiver', 'duplicates', 'unknown']) {
            await mkdir(join(root, dir), { recursive: true })
        }
        for (const name of ['.archiver/archive.json', 'manifest.jsonl', 'duplicates.jsonl',
            'duplicates/photo', 'unknown/manifest.jsonl', 'unknown/photo.part', 'unknown/' + part]) {
            await writeFile(join(root, name), '')
        }
    }
    await symlink(source, join(dest, 'link'))
    const before = await readdir(dest, { recursive: true })
    const { files, failures } = await collectInventory(roots, options)
    assert.deepEqual(failures, [])
    assert.equal(files.filter(file => file.origin === 'source').length, 7)
    assert.deepEqual(files.filter(file => file.root === dest).map(file => [file.path, file.origin]).sort(), [
        [join(dest, 'duplicates/photo'), 'duplicate'],
        [join(dest, 'unknown/manifest.jsonl'), 'archive'],
        [join(dest, 'unknown/photo.part'), 'archive']
    ])
    assert.deepEqual(await readdir(dest, { recursive: true }), before)
})

test('keeps earlier failures and continues after a missing source', async t => {
    const roots = await setup(t)
    const [phone, camera] = roots.sources
    await rm(phone, { recursive: true })
    await writeFile(join(camera, 'photo'), '')
    roots.failures.push({ source: 'missing', status: 'failed', error: 'unavailable' })
    const result = await collectInventory(roots, options)
    assert.deepEqual(result.failures.map(row => row.source), ['missing', phone])
    assert.equal(roots.failures.length, 1)
    assert.deepEqual(result.files.map(file => file.path), [join(camera, 'photo')])
})

test('rejects an archive replaced by a symbolic link', async t => {
    const roots = await setup(t)
    await symlink(roots.sources[0], roots.dest)
    await assert.rejects(collectInventory(roots, options), /must be a directory/)
})

test('never returns a partial inventory after cancellation or a failed storage check', async t => {
    const roots = await setup(t)
    const controller = new AbortController()
    await assert.rejects(collectInventory(roots, {
        signal: controller.signal,
        check: () => controller.abort()
    }), { name: 'AbortError' })
    await assert.rejects(collectInventory(roots, {
        check(source) {
            if (!source) throw new Error('Destination drive changed')
        }
    }), /Destination drive changed/)
})
