import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { planTargets } from '../utils/planTargets.js'

const options = { check: async () => {} }

async function setup(t) {
    const dir = await mkdtemp(join(tmpdir(), 'targets-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    return { dest: join(dir, 'archive'), sources: ['/phone', '/backup'] }
}

function source(root, name) {
    return Object.freeze({ root, path: join(root, name), origin: 'source' })
}

function group(...members) {
    return { members: Object.freeze(members), capture: { status: 'resolved', date: '2022-09-04' } }
}

test('reserves original names before suffixes across groups in stable source order', async t => {
    const roots = await setup(t)
    const folder = join(roots.dest, '2022/09')
    const phone = source('/phone', 'photo.jpg')
    const backup = source('/backup', 'photo.jpg')
    const numbered = source('/backup', 'photo_1.jpg')
    const groups = [group(backup), group(phone), group(numbered)]
    const { targets } = await planTargets(roots, groups, options)
    assert.deepEqual(targets, new Map([
        [phone.path, join(folder, 'photo.jpg')],
        [numbered.path, join(folder, 'photo_1.jpg')],
        [backup.path, join(folder, 'photo_2.jpg')]
    ]))
    const reversed = await planTargets(roots, groups.reverse(), options)
    assert.deepEqual([...reversed.targets], [...targets])
    await assert.rejects(readdir(roots.dest), { code: 'ENOENT' })
})

test('files, directories and dangling symlinks occupy names without being modified', async t => {
    const roots = await setup(t)
    const folder = join(roots.dest, '2022/09')
    await mkdir(join(folder, 'photo_1.jpg'), { recursive: true })
    await writeFile(join(folder, 'photo.jpg'), 'existing')
    await symlink('missing', join(folder, 'photo_2.jpg'))
    const before = await readdir(folder)
    const file = source('/phone', 'photo.jpg')
    const { targets } = await planTargets(roots, [group(file)], options)
    assert.equal(targets.get(file.path), join(folder, 'photo_3.jpg'))
    assert.deepEqual(await readdir(folder), before)
})

test('reserves main and duplicate names independently, including hidden files and multiple extensions', async t => {
    const roots = await setup(t)
    for (const [name, suffixed] of [['.hidden', '.hidden_1'], ['notes', 'notes_1'], ['a.tar.gz', 'a.tar_1.gz']]) {
        const main = source('/phone', name)
        const a = source('/backup', 'a/' + name)
        const b = source('/backup', 'b/' + name)
        const { targets } = await planTargets(roots, [group(b, main, a)], options)
        assert.equal(targets.get(main.path), join(roots.dest, '2022/09', name))
        assert.equal(targets.get(a.path), join(roots.dest, 'duplicates/2022/09', name))
        assert.equal(targets.get(b.path), join(roots.dest, 'duplicates/2022/09', suffixed))
    }
})

test('rejects a linked archive root before reading journals even with no planned copies', async t => {
    const roots = await setup(t)
    const archived = { origin: 'archive', path: join(roots.dest, 'unknown/photo.jpg') }
    await assert.rejects(planTargets(roots, [group(archived)], options), /Archive disappeared/)
    await symlink('.', roots.dest)
    await assert.rejects(planTargets(roots, [], options), /Unsafe directory/)
})

test('rejects linked destination components and stops on cancellation', async t => {
    const roots = await setup(t)
    await mkdir(roots.dest)
    await symlink('..', join(roots.dest, '2022'))
    const groups = [group(source('/phone', 'photo.jpg'))]
    await assert.rejects(planTargets(roots, groups, options), /Unsafe directory/)
    await assert.rejects(planTargets(roots, groups, { ...options, signal: AbortSignal.abort() }), { name: 'AbortError' })
})
