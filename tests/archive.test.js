import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exiftool } from 'exiftool-vendored'
import { archive } from '../utils/archive.js'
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
    await assert.rejects(archive(src, src), /пересекаться/)
    await assert.rejects(archive(src, join(src, 'nested')), /пересекаться/)
    await assert.rejects(archive(src, join(src, '..')), /пересекаться/)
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
    assert.match(result.stdout, /вложенных путей: 2/)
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
