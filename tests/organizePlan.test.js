import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { archive } from '../utils/archive.js'
import { planReorganization } from '../utils/organizePlan.js'
import { closeMetadataReader } from '../utils/readMetadata.js'

after(closeMetadataReader)

const options = { check: async () => {}, mountFor: () => '/' }
const executable = fileURLToPath(new URL('../main.js', import.meta.url))
const cli = (...args) => spawnSync(executable, args, { timeout: 15000, encoding: 'utf8' })

async function setup(t) {
    const dir = await mkdtemp(join(tmpdir(), 'organize-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const root = join(dir, 'archive')
    await mkdir(root)
    const journals = { manifest: { entries: new Map() }, duplicates: { entries: new Map() } }
    return { root, journals }
}

function file(root, name, ino = 1) {
    const origin = name.startsWith('duplicates/') ? 'duplicate' : 'archive'
    return { root, path: join(root, name), origin, dev: 1, ino, status: 'verified', expected: {} }
}

function group(...members) {
    return { members, capture: { status: 'resolved', date: '2022-09-04' } }
}

test('reserves names for existing files, missing journal entries and other moves in stable order', async t => {
    const integrity = await setup(t)
    const { root, journals } = integrity
    const folder = join(root, '2022/09')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'a.jpg'), 'occupied')
    journals.manifest.entries.set(join(folder, 'a_2.jpg'), {})
    const groups = ['unknown/a.jpg', '2020/01/a.jpg', 'unknown/a_1.jpg'].map(name => group(file(root, name)))
    const { operations } = await planReorganization({ integrity, groups }, options)
    assert.deepEqual(operations.map(item => item.target), ['a_3.jpg', 'a_4.jpg', 'a_1.jpg'].map(name => join(folder, name)))
    assert.deepEqual(operations.map(item => item.renamed), [true, true, false])
    assert.deepEqual((await planReorganization({ integrity, groups: groups.reverse() }, options)).operations, operations)
    assert.deepEqual(await readdir(folder), ['a.jpg'])
})

test('preserves duplicate placement and sends the whole group to review on unsafe destinations', async t => {
    const integrity = await setup(t)
    const { root } = integrity
    const original = file(root, 'unknown/a.jpg')
    const duplicate = file(root, 'duplicates/unknown/b.jpg', 2)
    const audit = { integrity, groups: [group(original, duplicate)] }
    const { operations } = await planReorganization(audit, options)
    assert.deepEqual(operations.map(item => item.target), [join(root, 'duplicates/2022/09/b.jpg'), join(root, '2022/09/a.jpg')])
    const mountFor = path => path.includes('duplicates/2022') ? '/other' : '/'
    const cross = await planReorganization(audit, { ...options, mountFor })
    assert.deepEqual(cross.operations.map(item => item.reason), ['cross-mount', 'cross-mount'])
    await symlink('..', join(root, 'duplicates'))
    const unsafe = await planReorganization(audit, options)
    assert.ok(unsafe.operations.every(item => item.action === 'review' && item.reason === 'unsafe-destination'))
    assert.deepEqual(await readdir(root), ['duplicates'])
})

test('distinguishes unknown dates, conflicts, custom folders, missing originals and modified content', async t => {
    const integrity = await setup(t)
    const { root } = integrity
    const groups = [
        { members: [file(root, 'unknown/a')], capture: { status: 'unknown', date: null } },
        { members: [file(root, 'unknown/b')], capture: { status: 'conflict', date: null } },
        group(file(root, 'custom/c')),
        group(file(root, 'duplicates/unknown/d')),
        group({ ...file(root, 'unknown/e'), status: 'modified' })
    ]
    const { operations } = await planReorganization({ integrity, groups }, options)
    assert.deepEqual(operations.filter(item => item.action === 'skip').map(item => item.reason), ['unknown-date'])
    assert.deepEqual(operations.filter(item => item.action === 'review').map(item => item.reason),
        ['custom-folder', 'no-matching-original', 'date-conflict', 'unverified-content'])
    await assert.rejects(planReorganization({ integrity, groups }, { ...options, signal: AbortSignal.abort() }),
        { name: 'AbortError' })
})

async function snapshot(root) {
    const tree = new Map()
    for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
        const path = join(entry.parentPath, entry.name)
        tree.set(path, entry.isFile() ? await readFile(path) : null)
    }
    return tree
}

test('CLI previews the exact move for a newly dated group twice without writing or prompting', async t => {
    const { root } = await setup(t)
    const src = join(root, '..', 'phone')
    await mkdir(src)
    await writeFile(join(src, 'family.txt'), 'same')
    await archive(src, root, undefined, { dedup: true })
    await writeFile(join(src, '2022-09-04_123.txt'), 'same')
    await archive(src, root, undefined, { dedup: true })
    await rm(src, { recursive: true })
    const before = await snapshot(root)
    await chmod(root, 0o555)
    try {
        const result = cli('--organize', '--dry-run', '-dest', root)
        assert.equal(result.status, 0, result.stderr + result.stdout)
        assert.match(result.stdout, /MOVE ".*unknown\/family.txt" -> ".*2022\/09\/family.txt"/)
        assert.match(result.stdout, /Group date 2022-09-04/)
        assert.match(result.stdout, /Moves: 1 .* Skipped: 1 .* Review: 0/)
        assert.doesNotMatch(result.stdout, /yes\/no/)
        assert.equal(cli('-dest', root, '--dry-run', '--organize').stdout, result.stdout)
        assert.deepEqual(await snapshot(root), before)
    } finally {
        await chmod(root, 0o755)
    }
})

test('CLI refuses write mode and mixed modes, and never plans unverified files', async t => {
    const { root } = await setup(t)
    await writeFile(join(root, 'manual.txt'), 'same')
    for (const flags of [['--organize'], ['--dry-run'], ['--audit', '--organize', '--dry-run']]) {
        assert.match(cli(...flags, '-dest', root).stderr, /Usage: chronovault/)
    }
    const result = cli('--organize', '--dry-run', '-dest', root)
    assert.equal(result.status, 2)
    assert.match(result.stdout, /REVIEW .*unverified/)
    assert.match(result.stdout, /Moves: 0/)
    assert.deepEqual(await readdir(root), ['manual.txt'])
})
