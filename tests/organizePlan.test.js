import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { archive } from '../utils/archive.js'
import { planReorganization } from '../utils/organizePlan.js'
import { closeMetadataReader } from '../utils/readMetadata.js'
import { auditJournals } from '../utils/auditJournals.js'
import { recoveryState } from '../utils/recovery.js'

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

async function datedArchive(t) {
    const { root } = await setup(t)
    const src = join(root, '..', 'phone')
    await mkdir(src)
    await writeFile(join(src, 'family.txt'), 'same')
    await archive(src, root, undefined, { dedup: true })
    await writeFile(join(src, '2022-09-04_123.txt'), 'same')
    await archive(src, root, undefined, { dedup: true })
    await rm(src, { recursive: true })
    return root
}

function organize(root, input) {
    return spawnSync(executable, ['--organize', '-dest', root], { input, timeout: 15000, encoding: 'utf8' })
}

test('CLI previews the exact move for a newly dated group twice without writing or prompting', async t => {
    const root = await datedArchive(t)
    const before = await snapshot(root)
    await chmod(root, 0o555)
    try {
        const result = cli('--organize', '--dry-run', '-dest', root)
        assert.equal(result.status, 0, result.stderr + result.stdout)
        assert.match(result.stdout, /MOVE ".*unknown\/family.txt" -> ".*2022\/09\/family.txt"/)
        assert.match(result.stdout, /Group date 2022-09-04/)
        assert.match(result.stdout, /Moves: 1 .* Skipped: 1 .* Review: 0/)
        assert.doesNotMatch(result.stdout, /yes\/no|Rechecking/)
        assert.equal(cli('-dest', root, '--dry-run', '--organize').stdout, result.stdout)
        assert.deepEqual(await snapshot(root), before)
    } finally {
        await chmod(root, 0o755)
    }
})

test('CLI refuses mixed modes and never applies an incomplete plan', async t => {
    const { root } = await setup(t)
    await writeFile(join(root, 'manual.txt'), 'same')
    for (const flags of [['--organize', '--organize'], ['--dry-run'], ['--audit', '--organize', '--dry-run']]) {
        assert.match(cli(...flags, '-dest', root).stderr, /Usage: chronovault/)
    }
    const result = cli('--organize', '--dry-run', '-dest', root)
    assert.equal(result.status, 2)
    assert.match(result.stdout, /REVIEW .*unverified/)
    assert.match(result.stdout, /Moves: 0/)
    const apply = organize(root, 'yes\n')
    assert.equal(apply.status, 2)
    assert.doesNotMatch(apply.stdout, /yes\/no/)
    assert.deepEqual(await readdir(root), ['manual.txt'])
})

test('decline, invalid input and EOF keep all files and journals intact', async t => {
    const root = await datedArchive(t)
    const before = await snapshot(root)
    for (const input of ['no\n', 'y\n', '']) {
        const result = organize(root, input)
        assert.equal(result.status, 0, result.stderr + result.stdout)
        assert.match(result.stdout, /MOVE .*family.txt[\s\S]*yes\/no[\s\S]*cancelled/)
        assert.doesNotMatch(result.stdout, /Dry run only|Rechecking/)
        assert.deepEqual(await snapshot(root), before)
    }
})

test('confirmation applies only the displayed moves and the next run needs no confirmation', async t => {
    const root = await datedArchive(t)
    const manual = join(root, 'manual.txt')
    await writeFile(manual, 'unregistered')
    const preview = cli('--organize', '--dry-run', '-dest', root)
    const result = organize(root, 'yes\n')
    assert.equal(result.status, 1, result.stderr + result.stdout)
    assert.equal(result.stdout.match(/^MOVE .*/m)[0], preview.stdout.match(/^MOVE .*/m)[0])
    assert.match(result.stdout, /REVIEW .*manual.txt/)
    assert.match(result.stdout, /Moves completed: 1[\s\S]*Rechecking[\s\S]*Remaining moves: 0 \| Review: 1/)
    assert.equal(await readFile(manual, 'utf8'), 'unregistered')
    assert.equal(await readFile(join(root, '2022/09/family.txt'), 'utf8'), 'same')
    await assert.rejects(readFile(join(root, 'unknown/family.txt')), { code: 'ENOENT' })
    await rm(manual)
    const repeat = organize(root, '')
    assert.equal(repeat.status, 0, repeat.stderr)
    assert.match(repeat.stdout, /No moves to apply/)
    assert.doesNotMatch(repeat.stdout, /yes\/no|Rechecking/)
    assert.equal(cli('--verify', '-dest', root).status, 0)
})

test('a successful move is followed by a fresh check of both original and duplicate', async t => {
    const root = await datedArchive(t)
    const result = organize(root, 'yes\n')
    assert.equal(result.status, 0, result.stderr + result.stdout)
    const final = result.stdout.split('Rechecking the entire archive')[1]
    assert.match(final, /Files hashed: 2\nVerified: 2/)
    assert.match(final, /Verification passed.\nRemaining moves: 0 \| Review: 0/)
    assert.doesNotMatch(final, /yes\/no|SKIP/)
})

async function confirmAfter(root, change) {
    const child = spawn(executable, ['--organize', '-dest', root], { timeout: 15000 })
    const closed = once(child, 'close')
    let output = ''
    let error = ''
    child.stderr.on('data', chunk => { error += chunk })
    for await (const chunk of child.stdout) {
        output += chunk
        if (output.includes('yes/no') && !child.stdin.writableEnded) {
            await change()
            child.stdin.end('yes\n')
        }
    }
    const [status, signal] = await closed
    assert.equal(signal, null)
    return { status, output, error }
}

test('a target created while waiting for confirmation is preserved', async t => {
    const root = await datedArchive(t)
    const folder = join(root, '2022/09')
    const target = join(folder, 'family.txt')
    const { status, output, error } = await confirmAfter(root, async () => {
        await mkdir(folder, { recursive: true })
        await writeFile(target, 'other')
    })
    assert.equal(status, 2)
    assert.doesNotMatch(output, /Rechecking/)
    assert.match(error, /already exists/)
    assert.equal(await readFile(target, 'utf8'), 'other')
    assert.equal(await readFile(join(root, 'unknown/family.txt'), 'utf8'), 'same')
})

test('the final check detects changed content outside the approved move group', async t => {
    const root = await datedArchive(t)
    const src = join(root, '..', 'other')
    await mkdir(src)
    await writeFile(join(src, 'notes.txt'), 'abcd')
    await archive(src, root, undefined, { dedup: true })
    const result = await confirmAfter(root, () => writeFile(join(root, 'unknown/notes.txt'), 'dcba'))
    assert.equal(result.status, 1, result.error + result.output)
    assert.match(result.output, /Moves completed: 1[\s\S]*modified .*notes.txt[\s\S]*Files hashed: 3/)
})

test('a new move discovered in the final check is reported without applying it', async t => {
    const root = await datedArchive(t)
    const src = join(root, '..', 'later')
    await mkdir(src)
    await writeFile(join(src, 'notes.txt'), 'notes')
    await archive(src, root, undefined, { dedup: true })
    const result = await confirmAfter(root, async () => {
        await writeFile(join(src, '2023-03-05.txt'), 'notes')
        await archive(src, root, undefined, { dedup: true })
    })
    assert.equal(result.status, 1, result.error + result.output)
    assert.match(result.output, /Moves completed: 1[\s\S]*MOVE .*notes.txt[\s\S]*Remaining moves: 1/)
    assert.equal(result.output.match(/yes\/no/g).length, 1)
    assert.equal(await readFile(join(root, 'unknown/notes.txt'), 'utf8'), 'notes')
})

test('an incomplete final check returns 2 even after a successful move', async t => {
    const root = await datedArchive(t)
    const result = await confirmAfter(root, () => symlink('absent', join(root, 'link.txt')))
    assert.equal(result.status, 2, result.error + result.output)
    assert.match(result.output, /Moves completed: 1[\s\S]*unreadable .*link.txt[\s\S]*Verification incomplete/)
})

test('interrupted relocation needs separate consent and invalidates the preview', async t => {
    const root = await datedArchive(t)
    const { manifest, archiveId } = await auditJournals(root)
    const previousTarget = join(root, 'unknown/family.txt')
    const entry = manifest.entries.get(previousTarget)
    const target = join(root, '2022/09/family.txt')
    await mkdir(join(root, '2022/09'), { recursive: true })
    const recovery = await recoveryState(root, archiveId)
    await recovery.prepare({ status: 'moved', operationId: randomUUID(), reason: 'group-date',
        movedAt: new Date().toISOString(), previousTarget, target, bytes: Number(entry.bytes), sha256: entry.sha256 })
    await rename(previousTarget, target)
    const before = await snapshot(root)
    const decline = organize(root, 'no\n')
    assert.match(decline.stdout, /Recovery cancelled/)
    assert.deepEqual(await snapshot(root), before)
    const accept = organize(root, 'yes\n')
    assert.equal(accept.status, 2, accept.stderr)
    assert.match(accept.stdout, /Relocation reconciled/)
    assert.doesNotMatch(accept.stdout, /Moves completed/)
    assert.equal(cli('--verify', '-dest', root).status, 0)
})
