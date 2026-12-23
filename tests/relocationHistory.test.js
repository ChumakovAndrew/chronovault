import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { archive, resolveArchivePaths } from '../utils/archive.js'
import { encodeRecord } from '../utils/archivePaths.js'
import { auditJournals, requireHistory } from '../utils/auditJournals.js'
import { auditIntegrity } from '../utils/auditIntegrity.js'
import { auditArchive } from '../utils/archiveAudit.js'
import { analyzeInventory } from '../utils/inventory.js'
import { planOperations } from '../utils/planOperations.js'
import { closeMetadataReader } from '../utils/readMetadata.js'
import { recoveryState } from '../utils/recovery.js'
import { withArchiveLock } from '../utils/archiveLock.js'
import { recoverRelocation } from '../utils/relocationRecovery.js'

after(closeMetadataReader)

async function setup(t, dedup = true) {
    const dir = await mkdtemp(join(tmpdir(), 'relocations-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const root = join(dir, 'archive')
    const src = join(dir, 'phone')
    await mkdir(src)
    await writeFile(join(src, 'a.txt'), 'same')
    if (dedup) await writeFile(join(src, 'b.txt'), 'same')
    await archive(src, root, undefined, { dedup })
    const { manifest, duplicates, archiveId } = await auditJournals(root)
    const [main] = [...manifest.entries.values()].filter(entry => !entry.originalTarget)
    const [copy] = duplicates.entries.values()
    return { root, src, archiveId, main, copy }
}

function event(entry, target) {
    return {
        status: 'moved', operationId: randomUUID(), reason: 'group-date', movedAt: new Date().toISOString(),
        previousTarget: entry.path, target, bytes: Number(entry.bytes), sha256: entry.sha256
    }
}

// Simulate completed moves only in a disposable archive. No production move executor yet.
async function simulate({ root, archiveId, copy }, record) {
    await mkdir(dirname(record.target), { recursive: true })
    await rename(record.previousTarget, record.target)
    const line = encodeRecord(root, archiveId, record)
    await appendFile(join(root, 'manifest.jsonl'), line)
    if (copy) await appendFile(join(root, 'duplicates.jsonl'), line)
}

test('replays chained moves once, updates original references and skips both sources after relocating the archive', async t => {
    const fixture = await setup(t)
    const { root, main, copy, src, archiveId } = fixture
    const first = event(main, join(root, '2021/01/main.txt'))
    await simulate(fixture, first)
    const second = event({ ...main, path: first.target }, join(root, '2022/09/main_1.txt'))
    await simulate(fixture, second)
    const third = event(copy, join(root, 'duplicates/2022/09/copy_2.txt'))
    await simulate(fixture, third)
    for (const name of ['manifest.jsonl', 'duplicates.jsonl']) {
        await appendFile(join(root, name), encodeRecord(root, archiveId, first))
    }
    const moved = root + '-moved'
    await rename(root, moved)
    const audit = await auditArchive(moved)
    assert.deepEqual(audit.integrity.missing, [])
    assert.deepEqual(audit.integrity.journals.conflicts, [])
    assert.equal(audit.integrity.files.length, 2)
    assert.ok(audit.integrity.files.every(file => file.status === 'verified'))
    const original = join(moved, '2022/09/main_1.txt')
    const duplicate = join(moved, 'duplicates/2022/09/copy_2.txt')
    assert.equal(audit.integrity.journals.duplicates.entries.get(duplicate).originalTarget, original)
    const roots = await resolveArchivePaths(src, moved)
    const options = { check: async () => {} }
    const inventory = await analyzeInventory(roots, options)
    const plan = await planOperations(roots, inventory, options)
    assert.deepEqual(plan.operations.map(item => item.action), ['skip', 'skip'])
    assert.deepEqual(new Set(plan.operations.map(item => item.target)), new Set([original, duplicate]))
    const before = await readFile(join(moved, 'duplicates.jsonl'))
    const totals = await archive(src, moved, undefined, { dedup: true })
    assert.equal(totals.skipped, 2)
    assert.deepEqual(await readFile(join(moved, 'duplicates.jsonl')), before)
    assert.deepEqual(await readdir(join(moved, 'unknown')), [])
    assert.deepEqual((await auditIntegrity(moved)).missing, [])
})

test('normal imports recheck a moved copy and do not skip a stale checksum', async t => {
    const fixture = await setup(t, false)
    const { src, root, main } = fixture
    const move = event(main, join(root, '2024/03/a.txt'))
    await simulate(fixture, move)
    assert.equal((await archive(src, root)).skipped, 1)
    await writeFile(move.target, 'else')
    assert.equal((await archive(src, root)).copied, 1)
    assert.equal(await readFile(main.path, 'utf8'), 'same')
    assert.equal(await readFile(move.target, 'utf8'), 'else')
})

test('rejects unsafe paths, role changes, malformed move data and conflicting operation IDs', async t => {
    const fixture = await setup(t, false)
    const { root, archiveId, main } = fixture
    const move = event(main, join(root, '2024/03/a.txt'))
    for (const change of [{ previousTarget: join(root, '../outside') }, { target: main.path },
        { target: join(root, 'duplicates/unknown/a.txt') }, { bytes: -1 }, { movedAt: 'bad' },
        { operationId: 'bad' }, { reason: '' }, { sha256: 'bad' }]) {
        assert.throws(() => encodeRecord(root, archiveId, { ...move, ...change }))
    }
    await simulate(fixture, move)
    await appendFile(join(root, 'manifest.jsonl'), encodeRecord(root, archiveId, { ...move, reason: 'different' }))
    const history = await auditJournals(root)
    assert.throws(() => requireHistory(history), /Conflicting relocation ID/)
    assert.equal(history.manifest.entries.size, 0)
})

test('a one-sided duplicate move cannot be treated as a verified copy', async t => {
    const { root, archiveId, copy } = await setup(t)
    const move = event(copy, join(root, 'duplicates/2023/01/b.txt'))
    await appendFile(join(root, 'manifest.jsonl'), encodeRecord(root, archiveId, move))
    const history = await auditJournals(root)
    assert.deepEqual(history.conflicts, [copy.path, move.target])
    assert.throws(() => requireHistory(history), /Conflicting duplicate history/)
    const audit = await auditIntegrity(root)
    assert.equal(audit.files.find(file => file.path === copy.path).status, 'unverified')
    assert.deepEqual(audit.missing, [])
})

test('invalid content and occupied destinations cannot replace the current baseline', async t => {
    const { root, main, archiveId } = await setup(t, false)
    const path = join(root, 'manifest.jsonl')
    const before = await readFile(path, 'utf8')
    const move = event(main, join(root, '2023/01/next.txt'))
    const occupied = { status: 'copied', source: '/other', target: move.target, bytes: 4, sha256: main.sha256 }
    await appendFile(path, encodeRecord(root, archiveId, occupied) + encodeRecord(root, archiveId, move))
    const history = await auditJournals(root)
    assert.throws(() => requireHistory(history), /already registered/)
    await writeFile(path, before + encodeRecord(root, archiveId, { ...move, sha256: '0'.repeat(64) }))
    const invalid = await auditJournals(root)
    assert.throws(() => requireHistory(invalid), /does not match/)
})

async function interrupted(t, { duplicate = false, dedup = true } = {}) {
    const { root, main, copy, archiveId } = await setup(t, dedup)
    const empty = join(root, '..', 'empty')
    await mkdir(empty)
    const move = event(duplicate ? copy : main, join(root, duplicate ? 'duplicates' : '', '2024/02/photo.txt'))
    await mkdir(dirname(move.target), { recursive: true })
    const state = await recoveryState(root, archiveId)
    await state.prepare(move)
    await assert.rejects(state.prepare(move), /already|pending/)
    const pending = join(state.folder, 'pending.json')
    const manifest = join(root, 'manifest.jsonl')
    const report = join(root, 'duplicates.jsonl')
    const restart = () => archive(empty, root)
    return { root, pending, move, manifest, report, restart, archiveId, line: encodeRecord(root, archiveId, move) }
}

test('a pending intent before the move is cancelled only after verifying the original', async t => {
    const { root, pending, move, manifest, report, restart } = await interrupted(t, { dedup: false })
    const before = await readFile(manifest)
    const audit = await auditIntegrity(root)
    assert.equal(audit.pending, true)
    assert.equal(audit.files[0].status, 'unverified')
    assert.equal(JSON.parse(await readFile(pending)).status, 'moved')
    await restart()
    assert.deepEqual(await readFile(manifest), before)
    assert.equal(await readFile(move.previousTarget, 'utf8'), 'same')
    for (const path of [pending, report, move.target]) await assert.rejects(readFile(path), { code: 'ENOENT' })
})

for (const stage of ['before-journals', 'report-only', 'manifest-only', 'torn-manifest', 'both']) {
    test('restart reconciles a moved file exactly once at ' + stage, async t => {
        const { root, pending, move, manifest, report, line, restart } = await interrupted(t, {
            duplicate: stage === 'manifest-only' || stage === 'torn-manifest'
        })
        await rename(move.previousTarget, move.target)
        if (['report-only', 'torn-manifest', 'both'].includes(stage)) await appendFile(report, line)
        if (['manifest-only', 'both'].includes(stage)) await appendFile(manifest, line)
        if (stage === 'torn-manifest') await appendFile(manifest, line.slice(0, 40))
        await restart()
        await restart()
        await assert.rejects(readFile(pending), { code: 'ENOENT' })
        for (const path of [manifest, report]) {
            const rows = (await readFile(path, 'utf8')).trim().split('\n').map(JSON.parse)
            assert.deepEqual(rows.filter(row => row.operationId === move.operationId), [JSON.parse(line)])
        }
        const audit = await auditIntegrity(root)
        assert.equal(audit.files.length, 2)
        assert.ok(audit.files.every(file => file.status === 'verified'))
        assert.deepEqual(audit.missing, [])
        assert.deepEqual(audit.journals.conflicts, [])
    })
}

test('ambiguous, missing, replaced or linked files leave the intent and history intact', async t => {
    const { pending, move, manifest, report, restart } = await interrupted(t)
    const snapshot = () => Promise.all([pending, manifest, report].map(path => readFile(path)))
    const before = await snapshot()
    await writeFile(move.target, 'same')
    await assert.rejects(restart(), /Ambiguous relocation/)
    assert.equal(await readFile(move.previousTarget, 'utf8'), 'same')
    assert.equal(await readFile(move.target, 'utf8'), 'same')
    await rm(move.target)
    await rm(move.previousTarget)
    await assert.rejects(restart(), /Ambiguous relocation/)
    await writeFile(move.target, 'else')
    await assert.rejects(restart(), /checksum mismatch/)
    assert.equal(await readFile(move.target, 'utf8'), 'else')
    await rm(move.target)
    await symlink(manifest, move.target)
    await assert.rejects(restart(), /Unsafe relocation file/)
    assert.deepEqual(await snapshot(), before)
})

test('a conflicting recorded move prevents replay into the other journal', async t => {
    const { root, pending, move, archiveId, manifest, report, restart } = await interrupted(t)
    await rename(move.previousTarget, move.target)
    await appendFile(report, encodeRecord(root, archiveId, { ...move, reason: 'different' }))
    const before = await readFile(manifest)
    await assert.rejects(restart(), /Conflicting relocation ID/)
    assert.deepEqual(await readFile(manifest), before)
    assert.equal(JSON.parse(await readFile(pending)).operationId, move.operationId)
})

test('a storage failure during recovery preserves the intent and retry appends only the missing event', async t => {
    const { root, pending, move, archiveId, manifest, report, restart, line } = await interrupted(t)
    await rename(move.previousTarget, move.target)
    const before = await readFile(manifest)
    async function check() {
        if ((await readFile(report, 'utf8')).endsWith(line)) {
            throw Object.assign(new Error('Drive disconnected'), { code: 'ENODEV' })
        }
    }
    await assert.rejects(withArchiveLock(root, async () => {
        const recovery = await recoveryState(root, archiveId)
        await recoverRelocation(root, archiveId, recovery, check)
    }), { code: 'ENODEV' })
    assert.equal(JSON.parse(await readFile(pending)).operationId, move.operationId)
    assert.deepEqual(await readFile(manifest), before)
    const saved = await readFile(report)
    await restart()
    assert.deepEqual(await readFile(report), saved)
    assert.equal(await readFile(manifest, 'utf8'), before.toString() + line)
    await assert.rejects(readFile(pending), { code: 'ENOENT' })
})
