import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, renameSync } from 'node:fs'
import { link, lstat, mkdir, mkdtemp, open, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectInventory, groupByContent, groupFilesBySize, hashCandidates } from '../utils/inventory.js'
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

async function candidates(t, data = 'abc') {
    const roots = await setup(t)
    const source = join(roots.sources[0], 'photo')
    const target = join(roots.dest, 'copy')
    await mkdir(roots.dest)
    await writeFile(source, data)
    await writeFile(target, data)
    return { roots, source, target }
}

test('groups identical source, archive and duplicate paths without choosing a primary copy', async t => {
    const { roots, source, target } = await candidates(t)
    const renamed = join(roots.sources[1], 'renamed')
    const other = join(roots.sources[1], 'other')
    const duplicate = join(roots.dest, 'duplicates', 'extra')
    await link(source, renamed)
    await writeFile(other, 'xyz')
    await mkdir(join(roots.dest, 'duplicates'))
    await writeFile(duplicate, 'abc')
    const inventory = await collectInventory(roots, options)
    const hashed = await hashCandidates(inventory, options)
    const { groups, failures } = groupByContent(hashed)
    assert.deepEqual(failures, [])
    assert.equal(groups.length, 2)
    const [copies, distinct] = groups
    assert.equal(copies.size, 3n)
    assert.equal(copies.sha256, hashed.files[0].sha256)
    assert.deepEqual(copies.members, hashed.files.filter(file => file.path !== other))
    assert.deepEqual(new Set(copies.members.map(file => file.path)), new Set([source, renamed, target, duplicate]))
    assert.equal(distinct.size, copies.size)
    assert.notEqual(distinct.sha256, copies.sha256)
    assert.deepEqual(distinct.members.map(file => file.path), [other])
})

test('keeps unhashed paths separate and compares exact sizes even with matching digests', () => {
    const sha256 = 'a'.repeat(64)
    const size = 2n ** 53n
    const files = [
        { path: 'a', size, sha256 },
        { path: 'b', size: 0n },
        { path: 'c', size: size + 1n, sha256 },
        { path: 'd', size: 0n },
        { path: 'e', size, sha256 }
    ]
    const { groups } = groupByContent({ files })
    assert.deepEqual(groups.map(group => group.members.map(file => file.path)), [['a', 'e'], ['b'], ['c'], ['d']])
    assert.equal(groups[1].sha256, null)
    assert.equal(groups[0].members[1], files[4])
})

test('preserves failures without creating groups for rejected files', () => {
    const failures = [{ source: 'missing', status: 'failed', error: 'unavailable' }]
    assert.deepEqual(groupByContent({ files: [], failures }), { groups: [], failures })
})

test('hashes only repeated sizes, preserving order, distinct content and previous failures', async t => {
    const { roots } = await candidates(t)
    const other = join(roots.sources[1], 'other')
    const single = join(roots.sources[1], 'video')
    await writeFile(other, 'xyz')
    await writeFile(single, 'longer')
    const input = await collectInventory(roots, options)
    input.failures.push({ source: 'missing', status: 'failed', error: 'unavailable' })
    await rm(single) // Any attempt to open the unique size would fail.
    const { files, failures } = await hashCandidates(input, options)
    assert.deepEqual(failures, input.failures)
    assert.deepEqual(files.map(file => file.path), input.files.map(file => file.path))
    const abc = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    assert.equal(files[0].sha256, abc)
    assert.equal(files.at(-1).sha256, abc)
    assert.notEqual(files.find(file => file.path === other).sha256, abc)
    assert.equal(files.find(file => file.path === single).sha256, undefined)
    assert.ok(input.files.every(file => !('sha256' in file)))
})

test('hashes empty files and rejects an archive copy changed since inventory', async t => {
    const { roots, target } = await candidates(t, '')
    const input = await collectInventory(roots, options)
    const { files } = await hashCandidates(input, options)
    assert.equal(files.length, 2)
    for (const file of files) {
        assert.equal(file.sha256, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    }
    await writeFile(target, 'new')
    await assert.rejects(hashCandidates(input, options), /changed before hashing/)
})

test('excludes a replaced source even when its size is unchanged', async t => {
    const { roots, source, target } = await candidates(t)
    const input = await collectInventory(roots, options)
    renameSync(source, source + '.old')
    await writeFile(source, 'xyz')
    const { files, failures } = await hashCandidates(input, options)
    assert.deepEqual(files.map(file => file.path), [target])
    assert.deepEqual(failures, [{ source, status: 'failed', error: 'File changed before hashing' }])
})

// Trigger the change on the first chunk, independent of disk speed.
async function onFirstChunk(t, path, action) {
    const handle = await open(path)
    const prototype = Object.getPrototypeOf(handle)
    await handle.close()
    const create = prototype.createReadStream
    t.mock.method(prototype, 'createReadStream', function (options) {
        const stream = create.call(this, options)
        stream.once('data', action)
        return stream
    }, { times: 1 })
}

test('discards a digest if the source grows during reading', async t => {
    const { roots, source, target } = await candidates(t, Buffer.alloc(256 * 1024))
    const input = await collectInventory(roots, options)
    await onFirstChunk(t, source, () => appendFileSync(source, 'more'))
    const { files, failures } = await hashCandidates(input, options)
    assert.deepEqual(files.map(file => file.path), [target])
    assert.deepEqual(failures, [{ source, status: 'failed', error: 'File changed during hashing' }])
})

test('rejects a changed path even when the open file is unchanged', async t => {
    const { roots, source } = await candidates(t)
    const input = await collectInventory(roots, options)
    const root = roots.sources[0]
    const replacement = root + '.new'
    await mkdir(replacement)
    await writeFile(join(replacement, 'photo'), 'xyz')
    await onFirstChunk(t, source, () => {
        renameSync(root, root + '.old')
        renameSync(replacement, root)
    })
    const { failures } = await hashCandidates(input, options)
    assert.deepEqual(failures, [{ source, status: 'failed', error: 'File changed during hashing' }])
})

test('storage failures and mid-read cancellation stop the entire hashing pass', async t => {
    const { roots, source } = await candidates(t, Buffer.alloc(256 * 1024))
    const input = await collectInventory(roots, options)
    await assert.rejects(hashCandidates(input, {
        check() { throw new Error('Storage changed') }
    }), /Storage changed/)
    const controller = new AbortController()
    await onFirstChunk(t, source, () => controller.abort())
    await assert.rejects(hashCandidates(input, { ...options, signal: controller.signal }), { name: 'AbortError' })
})
