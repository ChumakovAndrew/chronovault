import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exiftool } from 'exiftool-vendored'
import { archive, resolveArchivePaths } from '../utils/archive.js'
import { analyzeInventory } from '../utils/inventory.js'
import { monitorStorage } from '../utils/storage.js'
import { closeMetadataReader } from '../utils/readMetadata.js'

after(closeMetadataReader)

async function setup(t) {
    const dir = await mkdtemp(join(tmpdir(), 'archive-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const src = join(dir, 'мои фото')
    const dest = join(dir, 'archive')
    await mkdir(src)
    return { src, dest }
}

function cli(src, dest, input = 'yes\n') {
    return multiCli(['-src', src, '-dest', dest], input)
}

test('CLI confirmation, EXIF, conflicts, duplicate, symlink, unknown and restart', async t => {
    const { src, dest } = await setup(t)
    const photo = join(src, 'camera.png')
    await writeFile(photo, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'))
    await exiftool.write(photo, { DateTimeOriginal: '2024:02:29 00:01:02' }, ['-overwrite_original'])
    const bytes = await readFile(photo)
    await utimes(photo, 1600000000, 1700000000)
    await symlink(src, join(src, 'loop'))
    for (const [name, data] of [['a', 'aaa'], ['b', 'bbb'], ['c', 'aaa']]) {
        await mkdir(join(src, name))
        await writeFile(join(src, name, 'same.txt'), data)
    }
    await writeFile(join(src, 'empty.jpg'), '')
    assert.equal(cli(src, dest, '\n').status, 0)
    await assert.rejects(stat(dest), { code: 'ENOENT' })
    const result = cli(src, dest)
    assert.equal(result.status, 0, result.stderr)
    const copy = join(dest, '2024', '02', 'camera.png')
    assert.equal((await stat(copy)).atimeMs, 1600000000000)
    assert.deepEqual(await readFile(copy), bytes)
    assert.deepEqual(await readFile(photo), bytes)
    const unknown = join(dest, 'unknown')
    assert.deepEqual((await readdir(unknown)).sort(), ['empty.jpg', 'same.txt', 'same_1.txt'])
    const second = cli(src, dest)
    assert.equal(second.status, 0, second.stderr)
    const [, ...records] = (await readFile(join(dest, 'manifest.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
    assert.equal(records.length, 10)
    assert.equal(records.filter(r => r.status === 'copied').length, 4)
    assert.ok(records.slice(5).every(r => r.status === 'skipped'))
    assert.ok(records.find(r => r.source.endsWith('empty.jpg')).warning)
    assert.equal(records.find(r => r.source === photo).capture.date, '2024-02-29')
})

test('rejects overlap and unrelated manifest, handles empty source', async t => {
    const { src, dest } = await setup(t)
    await assert.rejects(archive(src, src), /overlap/)
    await assert.rejects(archive(src, join(src, 'nested')), /overlap/)
    await assert.rejects(archive(src, join(src, '..')), /overlap/)
    assert.deepEqual(await readdir(src), [])
    assert.equal((await archive(src, dest)).copied, 0)
    const manifest = join(dest, 'manifest.jsonl')
    await writeFile(manifest, 'existing')
    await assert.rejects(archive(src, dest), /manifest/)
    assert.equal(await readFile(manifest, 'utf8'), 'existing')
})

test('refuses linked output directory and reports file errors', async t => {
    const { src, dest } = await setup(t)
    await mkdir(dest)
    await symlink(src, join(dest, 'unknown'))
    await writeFile(join(src, 'a.txt'), 'original')
    await writeFile(join(src, 'b.txt'), 'original')
    const result = cli(src, dest)
    assert.equal(result.status, 1)
    assert.match(result.stdout, /failed: 2/)
    assert.deepEqual((await readdir(src)).sort(), ['a.txt', 'b.txt'])
})

test('interrupted writer leaves only a temporary file and CLI can retry', async t => {
    const { src, dest } = await setup(t)
    const source = join(src, 'original.txt')
    const folder = join(dest, 'unknown')
    const target = join(folder, 'original.txt')
    await mkdir(folder, { recursive: true })
    await writeFile(source, 'original')
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import { open } from 'node:fs/promises'
        import { copyFileSafe } from './utils/copyFileSafe.js'
        const file = await open(process.argv[1])
        const prototype = Object.getPrototypeOf(file)
        const write = prototype.writeFile
        prototype.writeFile = async function (chunk) {
            await write.call(this, chunk.subarray(0, 1))
            process.kill(process.pid, 'SIGKILL')
        }
        await copyFileSafe(process.argv[1], process.argv[2])
    `, source, target], { timeout: 10000 })
    assert.equal(child.signal, 'SIGKILL')
    assert.deepEqual((await readdir(folder)).map(name => name.endsWith('.part')), [true])
    assert.equal(await readFile(source, 'utf8'), 'original')
    const result = cli(src, dest)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(await readFile(target, 'utf8'), 'original')
})

function multiCli(args, input = 'yes\n') {
    return spawnSync(process.execPath, ['main.js', ...args], {
        input, encoding: 'utf8', timeout: 20000
    })
}

test('mixed sources preserve order, collapse nested paths and share one manifest', async t => {
    const { src, dest } = await setup(t)
    const parent = join(src, '..')
    const child = join(src, 'child')
    const second = join(parent, 'мои фото 2')
    const third = join(parent, 'third')
    const list = join(parent, 'paths.txt')
    for (const dir of [child, second, third]) await mkdir(dir)
    await writeFile(join(child, 'same.txt'), 'aaa')
    await writeFile(join(second, 'same.txt'), 'bbb')
    await writeFile(join(third, 'same.txt'), 'aaa')
    await writeFile(list, '\uFEFFмои фото\r\n\r\nмои фото 2\r\nthird\r\n')
    const args = ['-src', child, '-src', src, '-sources', list, '-dest', dest]
    const result = multiCli(args)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.split('(yes/no)').length, 2)
    assert.match(result.stdout, /nested paths: 2/)
    assert.match(result.stdout, /copied: 2, skipped: 1, failed: 0/)
    assert.equal(await readFile(join(dest, 'unknown', 'same.txt'), 'utf8'), 'aaa')
    assert.equal(await readFile(join(dest, 'unknown', 'same_1.txt'), 'utf8'), 'bbb')
    const retry = multiCli(['-sources', list, '-dest', dest])
    assert.equal(retry.status, 0, retry.stderr)
    assert.match(retry.stdout, /copied: 0, skipped: 3/)
    const lines = (await readFile(join(dest, 'manifest.jsonl'), 'utf8')).trim().split('\n')
    assert.equal(lines.length, 7)
})

test('missing source is logged without blocking other roots', async t => {
    const { src, dest } = await setup(t)
    const missing = join(src, '..', 'missing')
    await writeFile(join(src, 'file.txt'), 'hello')
    const result = multiCli(['-src', missing, '-src', src, '-dest', dest])
    assert.equal(result.status, 1)
    assert.match(result.stdout, /copied: 1, skipped: 0, failed: 1/)
    const lines = (await readFile(join(dest, 'manifest.jsonl'), 'utf8')).trim().split('\n')
    assert.equal(JSON.parse(lines[1]).source, missing)
    assert.equal(await readFile(join(dest, 'unknown', 'file.txt'), 'utf8'), 'hello')
})

test('invalid list, unavailable roots and late overlap cause no writes', async t => {
    const { src, dest } = await setup(t)
    const list = join(src, 'empty.txt')
    await writeFile(list, '  \n\r\n')
    const missing = join(src, 'missing')
    for (const args of [['-sources', list], ['-sources', missing], ['-src', missing],
        ['-src', src, '-src', join(src, '..')], ['-src', src, '-src']]) {
        const result = multiCli([...args, '-dest', dest])
        assert.equal(result.status, 1, result.stderr)
        assert.doesNotMatch(result.stdout, /yes\/no/)
        await assert.rejects(stat(dest), { code: 'ENOENT' })
    }
})

async function inspectCollection(sources, dest) {
    const roots = await resolveArchivePaths(sources, dest)
    const storage = await monitorStorage(roots.sources, roots.dest, [])
    const { groups, failures } = await analyzeInventory(roots, storage)
    assert.deepEqual(failures, [])
    return groups
}

test('inventory shares a generic date while the CLI sorts individual files and records its source', async t => {
    const { src, dest } = await setup(t)
    const dated = 'Відпочинок_2024-07-15.txt'
    const ambiguous = 'photo_03-04-2024.txt'
    for (const name of [dated, ambiguous]) await writeFile(join(src, name), 'same content')
    const groups = await inspectCollection(src, dest)
    assert.equal(groups.length, 1)
    assert.deepEqual(groups[0].capture, { status: 'resolved', date: '2024-07-15' })

    const result = cli(src, dest)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(await readFile(join(dest, '2024', '07', dated), 'utf8'), 'same content')
    assert.equal(await readFile(join(dest, 'unknown', ambiguous), 'utf8'), 'same content')
    const rows = (await readFile(join(dest, 'manifest.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
    const record = rows.find(row => row.source === join(src, dated))
    assert.equal(record.capture.source, 'GenericFileName')
    assert.equal(record.capture.date, '2024-07-15')
})

test('inventory retains all paths and the shared date across repeated dedup imports', async t => {
    const { src, dest } = await setup(t)
    const sources = [join(src, 'phone'), join(src, 'backup')]
    for (const root of sources) await mkdir(root)
    const first = join(sources[0], 'notes.txt')
    const dated = join(sources[1], '2022-09-04_123.txt')
    for (const path of [first, dated]) await writeFile(path, 'same notes')
    const before = await inspectCollection(sources, dest)
    assert.equal(before.length, 1)
    assert.deepEqual(before[0].capture, { status: 'resolved', date: '2022-09-04' })
    await assert.rejects(stat(dest), { code: 'ENOENT' })

    const imported = await archive(sources, dest, undefined, { dedup: true })
    assert.equal(imported.copied, 1)
    assert.equal(imported.duplicates, 1)
    const groups = await inspectCollection(sources, dest)
    assert.equal(groups.length, 1)
    assert.equal(groups[0].sha256, before[0].sha256)
    assert.deepEqual(groups[0].capture, before[0].capture)
    assert.deepEqual(groups[0].members.map(file => file.origin).sort(), ['archive', 'duplicate', 'source', 'source'])
    assert.deepEqual(new Set(groups[0].members.map(file => file.path)), new Set([
        first, dated, join(dest, 'unknown', 'notes.txt'), join(dest, 'duplicates', '2022', '09', '2022-09-04_123.txt')
    ]))

    const retry = await archive(sources, dest, undefined, { dedup: true })
    assert.equal(retry.skipped, 2)
    assert.equal(retry.failed, 0)
    assert.deepEqual(await inspectCollection(sources, dest), groups)
})

test('a later source dates an existing archive copy without moving files or writing journals', async t => {
    const { src, dest } = await setup(t)
    const first = join(src, 'original.txt')
    await writeFile(first, 'notes')
    await archive(src, dest, undefined, { dedup: true })
    const archived = join(dest, 'unknown', 'original.txt')
    const names = ['manifest.jsonl', 'duplicates.jsonl']
    const journals = () => Promise.all(names.map(name => readFile(join(dest, name))))
    const previous = await journals()
    const paths = await readdir(dest, { recursive: true })
    const initial = await inspectCollection(src, dest)
    assert.deepEqual(initial[0].capture, { status: 'unknown', date: null })
    await writeFile(join(src, '2022-09-04_123.txt'), 'notes')
    const updated = await inspectCollection(src, dest)
    assert.equal(updated.length, 1)
    assert.equal(updated[0].members.length, 3)
    assert.deepEqual(updated[0].capture, { status: 'resolved', date: '2022-09-04' })
    assert.equal(await readFile(archived, 'utf8'), 'notes')
    assert.deepEqual(await readdir(dest, { recursive: true }), paths)
    assert.deepEqual(await journals(), previous)
})

test('dedup separates physical copies, logs paths and skips repeat runs', async t => {
    const { src, dest } = await setup(t)
    const roots = ['a', 'b', 'c', 'd'].map(name => join(src, name))
    for (const folder of roots) await mkdir(folder)
    const paths = roots.map((folder, i) => join(folder, i === 0 ? 'first.txt' : 'other.txt'))
    for (const [i, path] of paths.entries()) await writeFile(path, i === 3 ? 'world' : 'hello')
    const list = join(src, 'list.txt')
    await writeFile(list, roots.slice(1).join('\n'))
    const args = ['-src', roots[0], '-sources', list, '-dest', dest, '-dedup']
    const result = multiCli(args)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /duplicates: 2/)
    assert.match(result.stdout, /duplicateBytes: 10/)
    assert.match(result.stdout, /uniqueBytes: 10/)
    const main = join(dest, 'unknown', 'first.txt')
    assert.equal(await readFile(join(dest, 'unknown', 'other.txt'), 'utf8'), 'world')
    const report = join(dest, 'duplicates.jsonl')
    const before = await readFile(report, 'utf8')
    const rows = before.trim().split('\n').map(JSON.parse).slice(1)
    assert.equal(rows.length, 2)
    const inodes = new Set([(await stat(main)).ino])
    for (const [i, row] of rows.entries()) {
        assert.equal(row.originalSource, paths[0])
        assert.equal(row.originalTarget, 'unknown/first.txt')
        assert.equal(row.duplicateSource, paths[i + 1])
        assert.equal(row.duplicateTarget, join('duplicates', 'unknown', i ? 'other_1.txt' : 'other.txt'))
        assert.equal(await readFile(join(dest, row.duplicateTarget), 'utf8'), 'hello')
        inodes.add((await stat(join(dest, row.duplicateTarget))).ino)
        assert.equal(row.bytes, 5)
        assert.match(row.sha256, /^[0-9a-f]{64}$/)
    }
    assert.equal(inodes.size, 3)
    const retry = multiCli(args)
    assert.equal(retry.status, 0, retry.stderr)
    assert.match(retry.stdout, /skipped: 4/)
    assert.equal(await readFile(report, 'utf8'), before)
    await rm(join(dest, rows[0].duplicateTarget))
    const partial = multiCli(['-src', roots[2], '-dest', dest, '-dedup'])
    assert.equal(partial.status, 0, partial.stderr)
    assert.match(partial.stdout, /skipped: 1/)
    await assert.rejects(stat(join(dest, rows[0].duplicateTarget)), { code: 'ENOENT' })
    await writeFile(join(dest, rows[1].duplicateTarget), 'edited')
    assert.equal(await readFile(main, 'utf8'), 'hello')
    assert.equal(await readFile(paths[2], 'utf8'), 'hello')
})

test('dedup can match existing unlogged files and protects occupied names', async t => {
    const { src, dest } = await setup(t)
    await mkdir(join(dest, 'duplicates', 'unknown'), { recursive: true })
    const occupied = join(dest, 'duplicates', 'unknown', 'phone.txt')
    await writeFile(occupied, 'occupied')
    await writeFile(join(dest, 'old.txt'), 'same')
    await writeFile(join(src, 'phone.txt'), 'same')
    const result = multiCli(['-dedup', '-src', src, '-dest', dest])
    assert.equal(result.status, 0, result.stderr)
    assert.equal(await readFile(occupied, 'utf8'), 'occupied')
    const row = JSON.parse((await readFile(join(dest, 'duplicates.jsonl'), 'utf8')).trim().split('\n')[1])
    assert.equal(row.originalSource, null)
    assert.equal(row.originalTarget, 'old.txt')
    assert.equal(row.duplicateTarget, join('duplicates', 'unknown', 'phone_1.txt'))
})

test('dedup refuses linked duplicate folders and unrelated reports before copying', async t => {
    const { src, dest } = await setup(t)
    await mkdir(dest)
    await writeFile(join(src, 'file.txt'), 'hello')
    const args = ['-dedup', '-src', src, '-dest', dest]
    const folder = join(dest, 'duplicates')
    await symlink(src, folder)
    assert.equal(multiCli(args).status, 1)
    await rm(folder)
    const report = join(dest, 'duplicates.jsonl')
    await writeFile(report, 'user file')
    assert.equal(multiCli(args).status, 1)
    assert.equal(await readFile(report, 'utf8'), 'user file')
    await assert.rejects(stat(join(dest, 'unknown')), { code: 'ENOENT' })
})

test('dedup preserves EXIF month on a later import, default CLI stays unchanged', async t => {
    const { src, dest } = await setup(t)
    const photo = join(src, 'first.png')
    await writeFile(photo, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'))
    await exiftool.write(photo, { DateTimeOriginal: '2020:07:31 23:59:59' }, ['-overwrite_original'])
    const first = cli(src, dest)
    assert.equal(first.status, 0, first.stderr)
    assert.deepEqual((await readdir(dest)).sort(), ['.archiver', '2020', 'manifest.jsonl'])
    const bytes = await readFile(photo)
    await writeFile(join(src, 'second.png'), bytes)
    const second = multiCli(['-src', src, '-dedup', '-dest', dest])
    assert.equal(second.status, 0, second.stderr)
    assert.match(second.stdout, /skipped: 1/)
    assert.deepEqual(await readFile(join(dest, 'duplicates', '2020', '07', 'second.png')), bytes)
    assert.deepEqual(await readdir(join(dest, '2020', '07')), ['first.png'])
    const records = (await readFile(join(dest, 'manifest.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
    assert.equal(records.filter(r => r.status === 'duplicate').length, 1)
})

test('dedup recognizes every source already copied before dedup was enabled', async t => {
    const { src, dest } = await setup(t)
    for (const name of ['one.txt', 'two.txt']) await writeFile(join(src, name), 'same')
    assert.equal(cli(src, dest).status, 0)
    const result = multiCli(['-dedup', '-src', src, '-dest', dest])
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /skipped: 2/)
    assert.deepEqual(await readdir(join(dest, 'duplicates')), [])
})
