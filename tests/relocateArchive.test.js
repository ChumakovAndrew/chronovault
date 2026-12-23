import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { link, lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { archive } from '../utils/archive.js'
import { withArchiveLock } from '../utils/archiveLock.js'
import { auditIntegrity } from '../utils/auditIntegrity.js'
import { previewReorganization } from '../utils/organizePlan.js'
import { closeMetadataReader } from '../utils/readMetadata.js'
import { relocateArchive } from '../utils/relocateArchive.js'

after(closeMetadataReader)

async function setup(t, extra = false) {
    const dir = await mkdtemp(join(tmpdir(), 'relocate-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const src = join(dir, 'phone')
    const root = join(dir, 'archive')
    await mkdir(src)
    await writeFile(join(src, 'сімейне фото.txt'), 'same')
    await archive(src, root, undefined, { dedup: true })
    if (extra) await writeFile(join(src, 'copy.txt'), 'same')
    await writeFile(join(src, '2022-09-04_123.txt'), 'same')
    await archive(src, root, undefined, { dedup: true })
    const plan = await previewReorganization(root)
    const moves = plan.operations.filter(item => item.action === 'move')
    assert.equal(moves.length, extra ? 2 : 1)
    return { root, src, plan, moves, pending: join(root, '.archiver/temporary/pending.json') }
}

test('moves originals and duplicates in place, syncs both journals and leaves no repeat work', async t => {
    const { root, src, plan, moves, pending } = await setup(t, true)
    const before = await Promise.all(moves.map(item => lstat(item.path, { bigint: true })))
    let next
    assert.equal(await relocateArchive(plan, {
        async afterMoves(count) {
            assert.equal(count, 2)
            await assert.rejects(withArchiveLock(root, async () => {}), /locked/)
            next = await previewReorganization(root)
        }
    }), 2)
    for (const [i, item] of moves.entries()) {
        const after = await lstat(item.target, { bigint: true })
        assert.equal(after.ino, before[i].ino)
        assert.equal(after.mtimeNs, before[i].mtimeNs)
        assert.equal(await readFile(item.target, 'utf8'), 'same')
        await assert.rejects(lstat(item.path), { code: 'ENOENT' })
    }
    await assert.rejects(lstat(pending), { code: 'ENOENT' })
    assert.deepEqual(next.integrity.missing, [])
    assert.equal(next.integrity.files.length, 3)
    assert.ok(next.integrity.files.every(file => file.status === 'verified'))
    assert.ok(next.operations.every(item => item.action === 'skip'))
    assert.equal((await archive(src, root, undefined, { dedup: true })).skipped, 3)
    await assert.rejects(relocateArchive(plan), /stale/)
})

test('rejects busy archives, cancelled runs, symlink parents, existing targets and replaced sources', async t => {
    const { root, plan, moves: [item], pending } = await setup(t)
    await withArchiveLock(root, () => assert.rejects(relocateArchive(plan), /locked/))
    await assert.rejects(relocateArchive(plan, { signal: AbortSignal.abort() }), { name: 'AbortError' })
    const year = join(root, '2022')
    await symlink('..', year)
    await assert.rejects(relocateArchive(plan), /Unsafe directory/)
    await rm(year)
    await mkdir(dirname(item.target), { recursive: true })
    await writeFile(item.target, 'occupied')
    await assert.rejects(relocateArchive(plan), /already exists/)
    assert.equal(await readFile(item.target, 'utf8'), 'occupied')
    await rm(item.target)
    await rename(item.path, item.path + '.saved')
    await writeFile(item.path, 'same')
    await assert.rejects(relocateArchive(plan), /source changed/)
    assert.equal(await readFile(item.path, 'utf8'), 'same')
    await assert.rejects(lstat(pending), { code: 'ENOENT' })
})

test('rejects additional hard links even when included in a fresh inventory', async t => {
    const { root, moves: [item], pending } = await setup(t)
    await link(item.path, join(root, '..', 'outside'))
    await assert.rejects(relocateArchive(await previewReorganization(root)), /linked/)
    assert.equal(await readFile(item.path, 'utf8'), 'same')
    await assert.rejects(lstat(pending), { code: 'ENOENT' })
})

test('rejects a stale group date when its already-organized duplicate changed after preview', async t => {
    const { plan, moves: [item], pending } = await setup(t)
    const evidence = plan.operations.find(operation => operation.action === 'skip')
    await writeFile(evidence.path, 'else')
    await assert.rejects(relocateArchive(plan), /source changed/)
    assert.equal(await readFile(item.path, 'utf8'), 'same')
    await assert.rejects(lstat(item.target), { code: 'ENOENT' })
    await assert.rejects(lstat(pending), { code: 'ENOENT' })
})

// Inject the failure in an isolated process between the prepared intent and journal writes.
function interrupt(root, target, mode) {
    const script = `
        import child from 'node:child_process'
        import { writeFileSync } from 'node:fs'
        import { syncBuiltinESMExports } from 'node:module'
        import { previewReorganization } from './utils/organizePlan.js'
        import { relocateArchive } from './utils/relocateArchive.js'
        import { closeMetadataReader } from './utils/readMetadata.js'
        const [, root, target, mode] = process.argv
        const plan = await previewReorganization(root)
        await closeMetadataReader()
        const spawn = child.spawnSync
        child.spawnSync = (command, args, options) => {
            if (!command.endsWith('python3') || args.includes('--check')) return spawn(command, args, options)
            if (mode === 'collision') writeFileSync(target, 'other', { flag: 'wx' })
            const result = spawn(command, args, options)
            if (mode === 'crash' && result.status === 0) process.kill(process.pid, 'SIGKILL')
            return result
        }
        syncBuiltinESMExports()
        await relocateArchive(plan)
    `
    return spawnSync(process.execPath, ['--input-type=module', '-e', script, root, target, mode],
        { encoding: 'utf8', timeout: 15000 })
}

test('kernel refuses a destination created after the final existence check', async t => {
    const { root, moves: [item], pending } = await setup(t)
    const result = interrupt(root, item.target, 'collision')
    assert.match(result.stderr, /Cannot rename without replacement/)
    assert.equal(await readFile(item.path, 'utf8'), 'same')
    assert.equal(await readFile(item.target, 'utf8'), 'other')
    assert.equal(JSON.parse(await readFile(pending)).status, 'moved')
})

test('a crash after rename leaves a recoverable intent and no second copy', async t => {
    const { root, src, moves: [item], pending } = await setup(t)
    const result = interrupt(root, item.target, 'crash')
    assert.equal(result.signal, 'SIGKILL', result.stderr)
    assert.equal((await auditIntegrity(root)).pending, true)
    await assert.rejects(lstat(item.path), { code: 'ENOENT' })
    assert.equal(await readFile(item.target, 'utf8'), 'same')
    assert.equal((await archive(src, root, undefined, { dedup: true })).skipped, 2)
    await assert.rejects(lstat(pending), { code: 'ENOENT' })
    assert.ok((await auditIntegrity(root)).files.every(file => file.status === 'verified'))
})
