import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { auditJournals } from '../utils/auditJournals.js'
import { archive } from '../utils/archive.js'
import { archiveIdentity, decodeRecord, encodeRecord } from '../utils/archivePaths.js'
import { createDuplicateIndex } from '../utils/duplicateIndex.js'
import { closeMetadataReader } from '../utils/readMetadata.js'

after(closeMetadataReader)

async function setup(t) {
    const dir = await mkdtemp(join(tmpdir(), 'portable-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const src = join(dir, 'camera')
    const dest = join(dir, 'archive')
    await mkdir(src)
    await mkdir(dest)
    return { dir, src, dest }
}

const run = (source, dest) => archive(source, dest, undefined, { dedup: true })
const read = path => readFile(path, 'utf8')

test('move and rerun with portable journal paths', async t => {
    const { dir, src, dest } = await setup(t)
    await writeFile(join(src, 'a.txt'), 'same')
    await writeFile(join(src, 'b.txt'), 'same')
    assert.equal((await run(src, dest)).duplicates, 1)
    const id = await archiveIdentity(dest)
    assert.match(id, /^[a-f0-9-]{36}$/)
    for (const name of ['manifest.jsonl', 'duplicates.jsonl']) {
        const [, ...rows] = (await read(join(dest, name))).trim().split('\n').map(JSON.parse)
        for (const row of rows) {
            assert.equal(row.archiveId, id)
            assert.ok((row.source ?? row.duplicateSource).startsWith(src))
            for (const key of ['target', 'originalTarget', 'duplicateTarget']) {
                if (row[key]) assert.match(row[key], /^(duplicates\/)?unknown\/[ab]\.txt$/)
            }
        }
    }
    const before = await read(join(dest, 'manifest.jsonl'))
    const report = await read(join(dest, 'duplicates.jsonl'))
    const moved = join(dir, 'новий диск')
    await rename(dest, moved)
    const totals = await run(src, moved)
    assert.equal(totals.skipped, 2)
    assert.equal(totals.copied + totals.duplicates + totals.failed, 0)
    assert.equal(await archiveIdentity(moved), id)
    const manifest = await read(join(moved, 'manifest.jsonl'))
    assert.ok(manifest.startsWith(before))
    assert.equal(JSON.parse(manifest.trim().split('\n').at(-1)).archiveId, id)
    assert.equal(await read(join(moved, 'duplicates.jsonl')), report)
    assert.equal((await readdir(join(moved, 'duplicates', 'unknown'))).length, 1)
    const audit = await auditJournals(moved)
    assert.equal(audit.manifest.status, 'ok')
    assert.equal(audit.duplicates.status, 'ok')
    assert.equal(audit.manifest.entries.size, 2)
    assert.equal(audit.duplicates.entries.size, 1)
    const [copy] = audit.duplicates.entries.values()
    assert.deepEqual(audit.manifest.entries.get(copy.path), copy)
    assert.ok(audit.manifest.entries.has(copy.originalTarget))
    assert.deepEqual(audit.conflicts, [])
})

test('rejects escaping names, foreign records and linked metadata directories', async t => {
    const { src, dest } = await setup(t)
    for (const target of ['../other', 'unknown/../../outside', '.archiver/archive.json', '/tmp/photo']) {
        assert.throws(() => decodeRecord(dest, 'id', { target, archiveId: 'id' }))
    }
    assert.throws(() => encodeRecord(dest, 'id', { target: join(src, 'outside') }))
    assert.throws(() => decodeRecord(dest, 'id', { target: 'unknown/file', archiveId: 'foreign' }))
    await symlink(src, join(dest, '.archiver'))
    await assert.rejects(archiveIdentity(dest), /Unsafe/)
    assert.deepEqual(await readdir(src), [])
})

test('archive metadata never becomes a duplicate candidate', async t => {
    const { src, dest } = await setup(t)
    await archiveIdentity(dest)
    const path = join(src, 'same.json')
    await writeFile(path, await read(join(dest, '.archiver', 'archive.json')))
    assert.equal(await (await createDuplicateIndex(dest)).find(path, await lstat(path, { bigint: true })), null)
})

test('recover identity from journals after a copy without hidden files', async t => {
    const { src, dest } = await setup(t)
    await writeFile(join(src, 'original.txt'), 'one')
    await run(src, dest)
    const id = await archiveIdentity(dest)
    await rm(join(dest, '.archiver'), { recursive: true })
    assert.equal((await run(src, dest)).skipped, 1)
    assert.equal(await archiveIdentity(dest), id)
})

test('conflicting IDs do not create an archive identity', async t => {
    const { dest } = await setup(t)
    const ids = ['11111111', '22222222'].map(prefix => prefix + '-0000-4000-8000-000000000000')
    await writeFile(join(dest, 'manifest.jsonl'), ids.map(archiveId => JSON.stringify({ archiveId })).join('\n'))
    await assert.rejects(archiveIdentity(dest), /archive IDs/)
    assert.deepEqual(await readdir(join(dest, '.archiver')), [])
})
