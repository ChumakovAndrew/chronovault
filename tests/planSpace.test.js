import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { planSpace, summarizeSpace } from '../utils/planSpace.js'
import { planOperations } from '../utils/planOperations.js'

const disk = {
    deviceId: '8:1', mountPoint: '/archive', filesystem: 'ext4',
    blockSize: 4096n, availableBytes: 12288n, readOnly: false
}
const copy = { action: 'copy', target: '/archive/unknown/a', size: 4097n }
const duplicate = { action: 'duplicate', target: '/archive/duplicates/unknown/b', size: 1n }
const skip = { action: 'skip', target: '/archive/2020/01/c', size: 2n ** 60n }

test('rounds each copy independently, counts hard-linked publication once and ignores skips', () => {
    const folders = new Map([['/archive/unknown', disk], ['/archive/duplicates/unknown', disk]])
    const result = summarizeSpace([copy, duplicate, skip], disk, folders)
    assert.equal(result.requiredBytes, 12288n)
    assert.equal(result.sufficient, true)
    assert.equal(result.blocked.size, 0)
    assert.deepEqual(result.filesystems.get('8:1'), {
        copyBytes: 4097n, duplicateBytes: 1n, requiredBytes: 12288n, availableBytes: 12288n,
        remainingBytes: 0n, shortfallBytes: 0n
    })
})

test('reports shortages per filesystem even when total free space would suffice', () => {
    const second = { ...disk, deviceId: '8:2', mountPoint: '/archive/duplicates', availableBytes: 0n }
    const folders = new Map([['/archive/unknown', disk], ['/archive/duplicates/unknown', second]])
    const result = summarizeSpace([copy, duplicate], disk, folders)
    assert.equal(result.sufficient, false)
    assert.equal(result.filesystems.get('8:1').remainingBytes, 4096n)
    assert.equal(result.filesystems.get('8:2').shortfallBytes, 4096n)
    assert.equal(result.blocked.get('/archive/duplicates/unknown'), 'cross-mount')
})

test('distinguishes publication barriers from space and shares capacity across bind mounts', () => {
    const folder = '/archive/duplicates/unknown'
    const bind = { ...disk, mountPoint: '/archive/duplicates' }
    const folders = new Map([['/archive/unknown', disk], [folder, bind]])
    const result = summarizeSpace([copy, duplicate], disk, folders)
    assert.equal(result.filesystems.size, 1)
    assert.equal(result.sufficient, true)
    assert.equal(result.blocked.get(folder), 'cross-mount')
    for (const [change, reason] of [[{ readOnly: true }, 'read-only'], [{ filesystem: 'exfat' }, 'no-hard-links']]) {
        folders.set(folder, { ...disk, ...change })
        assert.equal(summarizeSpace([duplicate], disk, folders).blocked.get(folder), reason)
    }
})

test('preserves bigint precision and requires no data blocks for empty files or skips', () => {
    const folders = new Map([['/archive/unknown', disk]])
    const huge = summarizeSpace([{ ...copy, size: 2n ** 60n + 1n }], disk, folders)
    assert.equal(huge.requiredBytes, 2n ** 60n + 4096n)
    assert.equal(huge.filesystems.get('8:1').shortfallBytes, huge.requiredBytes - disk.availableBytes)
    assert.equal(summarizeSpace([{ ...copy, size: 0n }], disk, folders).requiredBytes, 0n)
    assert.equal(summarizeSpace([skip], disk, new Map()).filesystems.size, 0)
})

test('measures a real operation plan using an existing ancestor without creating the archive', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'plan-space-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const roots = { dest: join(dir, 'future/archive'), sources: ['/phone'] }
    const members = ['photo.jpg', 'copy.jpg'].map(name => ({
        root: '/phone', path: join('/phone', name), origin: 'source', size: 1n
    }))
    const groups = [{ members, size: 1n, sha256: 'a'.repeat(64), capture: { status: 'unknown', date: null } }]
    const options = { check: async () => {} }
    const plan = await planOperations(roots, { groups }, options)
    const result = await planSpace(roots.dest, plan, options)
    assert.equal(result.requiredBytes, 2n * (await statfs(dir, { bigint: true })).bsize)
    assert.equal(result.filesystems.size, 1)
    assert.equal(result.blocked.size, 0)
    assert.deepEqual(await readdir(dir), [])
    await assert.rejects(planSpace(roots.dest, plan, { ...options, signal: AbortSignal.abort() }), { name: 'AbortError' })
})
