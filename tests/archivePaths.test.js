import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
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

for (const legacy of [false, true]) {
    test('move and rerun with ' + (legacy ? 'v1 absolute' : 'portable') + ' journal paths', async t => {
        const { dir, src, dest } = await setup(t)
        await writeFile(join(src, 'a.txt'), 'same')
        await writeFile(join(src, 'b.txt'), 'same')
        assert.equal((await run(src, dest)).duplicates, 1)
        const id = await archiveIdentity(dest)
        assert.match(id, /^[a-f0-9-]{36}$/)
        for (const name of ['manifest.jsonl', 'duplicates.jsonl']) {
            const path = join(dest, name)
            const [header, ...rows] = (await read(path)).trim().split('\n').map(JSON.parse)
            for (const row of rows) {
                assert.equal(row.archiveId, id)
                assert.ok((row.source ?? row.duplicateSource).startsWith(src))
                for (const key of ['target', 'originalTarget', 'duplicateTarget']) {
                    if (!row[key]) continue
                    assert.match(row[key], /^(duplicates\/)?unknown\/[ab]\.txt$/)
                    row[key] = join(dest, row[key])
                }
                delete row.archiveId
            }
            if (legacy) await writeFile(path, [header, ...rows].map(v => JSON.stringify(v)).join('\n') + '\n')
        }
        if (legacy) await rm(join(dest, '.archiver'), { recursive: true })
        const before = await read(join(dest, 'manifest.jsonl'))
        const report = await read(join(dest, 'duplicates.jsonl'))
        const moved = join(dir, 'новый диск')
        await rename(dest, moved)
        const totals = await run(src, moved)
        assert.equal(totals.skipped, 2)
        assert.equal(totals.copied + totals.duplicates + totals.failed, 0)
        const currentId = await archiveIdentity(moved)
        if (!legacy) assert.equal(currentId, id)
        const manifest = await read(join(moved, 'manifest.jsonl'))
        assert.ok(manifest.startsWith(before))
        assert.equal(JSON.parse(manifest.trim().split('\n').at(-1)).archiveId, currentId)
        assert.equal(await read(join(moved, 'duplicates.jsonl')), report)
        assert.equal((await readdir(join(moved, 'duplicates', 'unknown'))).length, 1)
    })
}

test('legacy capture dates and unlogged main files relocate with the duplicate report', () => {
    const row = decodeRecord('/new', null, {
        originalTarget: '/old/raw/name.jpg', duplicateTarget: '/old/duplicates/2024/02/file.jpg'
    })
    assert.equal(row.originalTarget, '/new/raw/name.jpg')
    assert.equal(row.duplicateTarget, '/new/duplicates/2024/02/file.jpg')
    assert.equal(decodeRecord('/new', null, { target: '/old/2024/02/name.jpg' }).target, '/new/2024/02/name.jpg')
})

test('rejects escaping names, foreign records and linked metadata directories', async t => {
    const { src, dest } = await setup(t)
    for (const target of ['../other', 'unknown/../../outside', '.archiver/archive.json', '/tmp/photo']) {
        assert.throws(() => decodeRecord(dest, 'id', { target, archiveId: 'id' }))
    }
    assert.throws(() => encodeRecord(dest, 'id', { target: join(src, 'outside') }))
    assert.throws(() => decodeRecord(dest, 'id', { target: 'unknown/file', archiveId: 'foreign' }))
    await symlink(src, join(dest, '.archiver'))
    await assert.rejects(archiveIdentity(dest), /Небезопасный/)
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
    await assert.rejects(archiveIdentity(dest), /идентификаторы/)
    assert.deepEqual(await readdir(join(dest, '.archiver')), [])
})
