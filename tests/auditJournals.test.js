import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { archiveIdentity } from '../utils/archivePaths.js'
import { auditJournals } from '../utils/auditJournals.js'
import { openJournal, visitJournal } from '../utils/journal.js'

const name = 'manifest.jsonl'
const format = 'archiver-v1'
const header = JSON.stringify({ format }) + '\n'
const archiveId = '11111111-0000-4000-8000-000000000000'
const row = {
    archiveId, status: 'copied', source: '/phone/a', target: 'unknown/a',
    bytes: 3, sha256: 'a'.repeat(64)
}

async function setup(t) {
    const root = await mkdtemp(join(tmpdir(), 'audit-journals-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    return root
}

test('missing journals stay missing, cancellation and linked journals are handled safely', async t => {
    const root = await setup(t)
    const result = await auditJournals(root)
    assert.equal(result.manifest.status, 'missing')
    assert.equal(result.duplicates.status, 'missing')
    assert.deepEqual(await readdir(root), [])
    await assert.rejects(auditJournals(root, { signal: AbortSignal.abort() }), { name: 'AbortError' })
    await symlink('missing', join(root, name))
    assert.equal((await auditJournals(root)).manifest.status, 'invalid')
})

test('malformed lines are reported without repairs or relaxing import checks', async t => {
    const root = await setup(t)
    const data = header + '{bad}\n' + JSON.stringify(row) + '\n' +
        JSON.stringify({ ...row, bytes: -1 }) + '\n{"partial"'
    await writeFile(join(root, name), data)
    const { manifest } = await auditJournals(root)
    assert.equal(manifest.status, 'incomplete')
    assert.equal(manifest.entries.get(join(root, row.target)).bytes, 3n)
    assert.deepEqual(manifest.issues.map(i => [i.code, i.line]), [
        ['invalid-json', 2], ['invalid-record', 4], ['unterminated-line', 5], ['invalid-json', 5]
    ])
    await assert.rejects(visitJournal(root, name, format, archiveId, () => {}), /requires recovery/)
    assert.equal(await readFile(join(root, name), 'utf8'), data)
    assert.deepEqual(await readdir(root), [name])
})

test('rejects records without IDs, absolute targets and traversal before using or appending history', async t => {
    const root = await setup(t)
    for (const change of [{ archiveId: undefined }, { target: '/old/unknown/a' }, { target: '../outside' }]) {
        const data = header + JSON.stringify(row) + '\n' + JSON.stringify({ ...row, ...change }) + '\n'
        await writeFile(join(root, name), data)
        const { manifest } = await auditJournals(root)
        assert.equal(manifest.status, 'invalid')
        assert.equal(manifest.entries.size, 0)
        await assert.rejects(visitJournal(root, name, format, archiveId, () => {}))
        await assert.rejects(openJournal(root, name, format, archiveId))
        assert.equal(await readFile(join(root, name), 'utf8'), data)
    }
})

test('does not assign a new identity to an incompatible journal', async t => {
    const root = await setup(t)
    const data = header + JSON.stringify({ ...row, archiveId: undefined, target: '/old/unknown/a' }) + '\n'
    await writeFile(join(root, name), data)
    await assert.rejects(archiveIdentity(root), /Missing archive ID/)
    assert.deepEqual(await readdir(join(root, '.archiver')), [])
    assert.equal(await readFile(join(root, name), 'utf8'), data)
})

test('a foreign journal cannot supply checksums for an identified archive', async t => {
    const root = await setup(t)
    await archiveIdentity(root)
    await writeFile(join(root, name), header + JSON.stringify(row) + '\n')
    const { manifest } = await auditJournals(root)
    assert.equal(manifest.status, 'invalid')
    assert.match(manifest.issues[0].error, /another archive/)
    assert.equal(manifest.entries.size, 0)
})

test('compares the latest completed duplicate with the report and ignores skips', async t => {
    const root = await setup(t)
    const copy = { ...row, target: 'duplicates/unknown/a', originalTarget: row.target, status: 'duplicate' }
    const newer = { ...copy, sha256: 'b'.repeat(64) }
    const records = [copy, newer, { ...copy, status: 'skipped' }]
    await writeFile(join(root, name), header + records.map(record => JSON.stringify(record)).join('\n') + '\n')
    const report = { archiveId, duplicateTarget: copy.target, originalTarget: row.target,
        duplicateSource: row.source, bytes: row.bytes, sha256: copy.sha256 }
    await writeFile(join(root, 'duplicates.jsonl'), '{"format":"archiver-duplicates-v1"}\n' + JSON.stringify(report) + '\n')
    const { manifest, conflicts } = await auditJournals(root)
    const path = join(root, copy.target)
    assert.equal(manifest.entries.get(path).sha256, newer.sha256)
    assert.deepEqual(conflicts, [path])
})
