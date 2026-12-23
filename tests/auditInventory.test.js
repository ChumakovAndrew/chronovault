import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, link, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { auditInventory } from '../utils/auditInventory.js'
import { monitorArchive } from '../utils/storage.js'

async function setup(t) {
    const dir = await mkdtemp(join(tmpdir(), 'audit-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const root = join(dir, 'archive')
    await mkdir(root)
    return root
}

test('counts readable paths and logical bytes without requiring or creating journals', async t => {
    const root = await setup(t)
    assert.deepEqual(await auditInventory(root), { root, files: [], failures: [], totalBytes: 0n })
    const main = join(root, 'photo.jpg')
    const copy = join(root, 'duplicates', 'photo.jpg')
    await mkdir(join(root, 'duplicates'))
    await writeFile(main, 'abc')
    await link(main, copy)
    await chmod(root, 0o555)
    const { files, failures, totalBytes } = await auditInventory(root).finally(() => chmod(root, 0o755))
    assert.deepEqual(failures, [])
    assert.equal(files.length, 2)
    assert.equal(totalBytes, 6n)
    assert.equal(files.find(file => file.path === main).origin, 'archive')
    assert.equal(files.find(file => file.path === copy).origin, 'duplicate')
    assert.deepEqual((await readdir(root)).sort(), ['duplicates', 'photo.jpg'])
})

test('excludes archive internals without repairing journals or hiding nested user files', async t => {
    const root = await setup(t)
    await mkdir(join(root, '.archiver'))
    await mkdir(join(root, 'custom'))
    for (const name of ['manifest.jsonl', 'duplicates.jsonl', '.archiver/state',
        '.12345678-1234-1234-1234-123456789abc.part', 'custom/manifest.jsonl']) {
        await writeFile(join(root, name), 'broken')
    }
    const before = await readdir(root, { recursive: true })
    const { files, failures } = await auditInventory(root)
    assert.deepEqual(files.map(file => file.path), [join(root, 'custom/manifest.jsonl')])
    assert.deepEqual(failures, [])
    assert.deepEqual(await readdir(root, { recursive: true }), before)
    for (const name of ['manifest.jsonl', 'duplicates.jsonl']) {
        assert.equal(await readFile(join(root, name), 'utf8'), 'broken')
    }
})

test('reports links without entering linked directories or opening linked files', async t => {
    const root = await setup(t)
    const external = join(root, '..', 'outside')
    await writeFile(external, 'outside')
    await symlink(external, join(root, 'file'))
    await symlink(root, join(root, 'loop'))
    await symlink('..', join(root, 'duplicates'))
    const { files, failures } = await auditInventory(root)
    assert.deepEqual(files, [])
    assert.deepEqual(failures.map(item => item.code).sort(),
        ['invalid-duplicates-directory', 'symbolic-link', 'symbolic-link'])
})

test('reports inaccessible files and directories while counting other files',
    { skip: process.getuid() === 0 }, async t => {
        const root = await setup(t)
        const folder = join(root, 'closed')
        const file = join(root, 'private')
        await mkdir(folder, { mode: 0 })
        await writeFile(file, 'private', { mode: 0 })
        await writeFile(join(root, 'visible'), 'ok')
        const { files, failures, totalBytes } = await auditInventory(root)
        assert.deepEqual(files.map(item => item.path), [join(root, 'visible')])
        assert.equal(totalBytes, 2n)
        assert.deepEqual(failures.map(item => item.path).sort(), [folder, file])
        assert.ok(failures.every(item => item.code === 'EACCES'))
    })

test('rejects missing, linked and replaced archive roots and honors cancellation', async t => {
    const root = await setup(t)
    const moved = join(root, '..', 'moved')
    await assert.rejects(auditInventory(moved), { code: 'ENOENT' })
    await assert.rejects(auditInventory(root, { signal: AbortSignal.abort() }), { name: 'AbortError' })
    const check = await monitorArchive(root)
    await rename(root, moved)
    await mkdir(root)
    await assert.rejects(check(), { code: 'ESTALE' })
    const alias = join(root, 'link')
    await symlink(moved, alias)
    await assert.rejects(auditInventory(alias), /archive directory/)
})
