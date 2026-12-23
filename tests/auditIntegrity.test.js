import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { archive } from '../utils/archive.js'
import { auditIntegrity } from '../utils/auditIntegrity.js'
import { closeMetadataReader } from '../utils/readMetadata.js'

after(closeMetadataReader)

async function setup(t) {
    const dir = await mkdtemp(join(tmpdir(), 'audit-integrity-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const source = join(dir, 'phone')
    const root = join(dir, 'archive')
    await mkdir(source)
    await writeFile(join(source, 'a.txt'), 'same')
    await writeFile(join(source, 'b.txt'), 'same')
    await writeFile(join(source, 'unique.txt'), 'alone')
    await archive(source, root, undefined, { dedup: true })
    await rm(source, { recursive: true })
    return { root, main: join(root, 'unknown'), manifest: join(root, 'manifest.jsonl'),
        report: join(root, 'duplicates.jsonl') }
}

const hash = value => createHash('sha256').update(value).digest('hex')

test('hashes all originals and duplicates, detects one changed byte, loss and manual additions', async t => {
    const { root, main, manifest, report } = await setup(t)
    const initial = await auditIntegrity(root)
    assert.equal(initial.files.length, 3)
    assert.ok(initial.files.every(file => file.status === 'verified'))
    const copy = initial.files.find(file => file.origin === 'duplicate')
    const unique = join(main, 'unique.txt')
    const added = join(root, 'manual.txt')
    await writeFile(unique, 'alOne')
    await rm(copy.path)
    await writeFile(added, '')
    const before = await Promise.all([readFile(manifest), readFile(report)])
    const result = await auditIntegrity(root)
    assert.deepEqual(result.failures, [])
    assert.deepEqual(result.missing.map(item => item.path), [copy.path])
    const files = new Map(result.files.map(file => [file.path, file]))
    assert.equal(files.get(unique).status, 'modified')
    assert.equal(files.get(unique).sha256, hash('alOne'))
    assert.equal(files.get(unique).expected.sha256, hash('alone'))
    assert.equal(files.get(added).status, 'unregistered')
    assert.equal(files.get(added).sha256, hash(''))
    assert.deepEqual(await Promise.all([readFile(manifest), readFile(report)]), before)
    assert.equal(await readFile(unique, 'utf8'), 'alOne')
})

test('hashes files without journals but cannot verify their historical contents', async t => {
    const root = await mkdtemp(join(tmpdir(), 'audit-no-history-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    await writeFile(join(root, 'photo'), 'photo')
    const { files } = await auditIntegrity(root)
    assert.equal(files[0].status, 'unverified')
    assert.equal(files[0].sha256, hash('photo'))
    assert.deepEqual(await readdir(root), ['photo'])
    await assert.rejects(auditIntegrity(root, { signal: AbortSignal.abort() }), { name: 'AbortError' })
})

test('does not report a linked directory or its contents as missing or follow its target', async t => {
    const { root, main } = await setup(t)
    const outside = join(root, '..', 'outside')
    await rename(main, outside)
    await symlink(outside, main)
    const { files, failures, missing } = await auditIntegrity(root)
    assert.deepEqual(missing, [])
    assert.deepEqual(failures.map(item => [item.path, item.status]), [[main, 'unreadable']])
    assert.equal(files.length, 1)
    assert.equal(files[0].origin, 'duplicate')
})

test('does not trust conflicting duplicate checksums or incomplete history', async t => {
    const { root, manifest, report } = await setup(t)
    const [header, row] = (await readFile(report, 'utf8')).trim().split('\n')
    await writeFile(report, header + '\n' + JSON.stringify({ ...JSON.parse(row), sha256: hash('else') }) + '\n')
    const { files } = await auditIntegrity(root)
    assert.equal(files.find(file => file.origin === 'duplicate').status, 'unverified')
    assert.ok(files.filter(file => file.origin === 'archive').every(file => file.status === 'verified'))
    await appendFile(manifest, '{"unfinished"')
    const result = await auditIntegrity(root)
    assert.equal(result.journals.manifest.status, 'incomplete')
    assert.ok(result.files.every(file => file.status === 'unverified'))
})

test('flags pending operations without replaying or clearing them', async t => {
    const { root } = await setup(t)
    const pending = join(root, '.archiver/temporary/pending.json')
    await writeFile(pending, 'pending')
    const result = await auditIntegrity(root)
    assert.equal(result.pending, true)
    assert.ok(result.files.every(file => file.status === 'unverified'))
    assert.equal(await readFile(pending, 'utf8'), 'pending')
})
