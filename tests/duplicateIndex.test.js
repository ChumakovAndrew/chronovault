import test from 'node:test'
import assert from 'node:assert/strict'
import { lstat, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createDuplicateIndex } from '../utils/duplicateIndex.js'
import { copyFileSafe } from '../utils/copyFileSafe.js'
import { checksum } from '../utils/checksum.js'

const archiveId = '11111111-0000-4000-8000-000000000000'
const header = '{"format":"archiver-v1"}\n'

async function setup(t) {
    const dir = await mkdtemp(join(tmpdir(), 'dedup-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const root = join(dir, 'archive')
    const source = join(dir, 'phone.jpg')
    const target = join(root, '2024', '02', 'camera.png')
    await mkdir(join(root, '2024', '02'), { recursive: true })
    await writeFile(source, 'photo')
    const stats = await lstat(source, { bigint: true })
    const sha256 = await checksum(source)
    const row = { source: '/camera/old.png', archiveId, target: '2024/02/camera.png', sha256, bytes: 5, status: 'copied' }
    const manifest = join(root, 'manifest.jsonl')
    return { root, source, stats, target, row, manifest }
}

test('does not read source content when size is unique', async t => {
    const { root, source, stats, target } = await setup(t)
    await writeFile(target, 'larger')
    const index = await createDuplicateIndex(root, archiveId)
    await unlink(source)
    assert.equal(await index.find(source, stats), null)
})

test('matches a renamed file and preserves original provenance across skips', async t => {
    const { root, source, stats, target, row, manifest } = await setup(t)
    await writeFile(target, 'photo')
    const skip = { ...row, source, status: 'skipped' }
    await writeFile(manifest, header + [JSON.stringify(row), JSON.stringify(skip), '{"partial":'].join('\n'))
    const index = await createDuplicateIndex(root, archiveId)
    assert.deepEqual(await index.find(source, stats), { source: row.source, target, sha256: row.sha256 })
    await writeFile(target, 'other')
    assert.equal(await index.find(source, stats), null)
})

test('stale hash cannot cause a false positive or hide a new match', async t => {
    const { root, source, stats, target, row, manifest } = await setup(t)
    await writeFile(target, 'other')
    await writeFile(manifest, header + JSON.stringify(row) + '\n')
    assert.equal(await (await createDuplicateIndex(root, archiveId)).find(source, stats), null)
    await writeFile(manifest, header + JSON.stringify({ ...row, sha256: await checksum(target) }) + '\n')
    await writeFile(target, 'photo')
    const index = await createDuplicateIndex(root, archiveId)
    assert.deepEqual(await index.find(source, stats), { source: null, target, sha256: row.sha256 })
})

test('unlogged files match, missing candidates are discarded', async t => {
    const { root, source, stats, target } = await setup(t)
    await writeFile(target, 'photo')
    const index = await createDuplicateIndex(root, archiveId)
    assert.equal((await index.find(source, stats)).target, target)
    await unlink(target)
    assert.equal(await index.find(source, stats), null)
})

test('excludes reports, duplicates, temporary files and links', async t => {
    const { root, source, stats, target, row, manifest } = await setup(t)
    const duplicates = join(root, 'duplicates')
    await mkdir(duplicates)
    const copy = join(duplicates, 'photo')
    await writeFile(copy, 'photo')
    await writeFile(join(root, 'duplicates.jsonl'), 'photo')
    await writeFile(join(root, '.12345678-abcd-1234-5678-123456789abc.part'), 'photo')
    await symlink(copy, target)
    await symlink(duplicates, join(root, 'linked'))
    await writeFile(manifest, header + JSON.stringify({ ...row, target: 'duplicates/photo' }) + '\n')
    assert.equal(await (await createDuplicateIndex(root, archiveId)).find(source, stats), null)
})

test('new verified copies become searchable in the same run, including empty files', async t => {
    const { root, source, target } = await setup(t)
    await writeFile(source, '')
    const stats = await lstat(source, { bigint: true })
    const index = await createDuplicateIndex(root, archiveId)
    const result = await copyFileSafe(source, target)
    await index.add({ source, target, ...result })
    const other = join(root, '..', 'other')
    await writeFile(other, '')
    assert.deepEqual(await index.find(other, await lstat(other, { bigint: true })),
        { source, target, sha256: result.sha256 })
    assert.equal((await index.find(source, stats)).target, target)
})
