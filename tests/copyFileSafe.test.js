import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, createHash } from 'node:crypto'
import { mkdtemp, open, readFile, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { copyFileSafe } from '../utils/copyFileSafe.js'

async function fixture(t, data = 'original') {
    const dir = await mkdtemp(join(tmpdir(), 'archiver-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const source = join(dir, 'source')
    const target = join(dir, 'target')
    await writeFile(source, data)
    return { dir, source, target }
}

for (const size of [0, 2 * 1024 * 1024 + 17]) {
    test('independent verified copy of ' + size + ' bytes', async t => {
        const data = randomBytes(size)
        const { source, target, dir } = await fixture(t, data)
        await utimes(source, 1600000000, 1700000000)
        const result = await copyFileSafe(source, target)
        assert.deepEqual(result, {
            bytes: size,
            sha256: createHash('sha256').update(data).digest('hex')
        })
        const metadata = await stat(target)
        assert.equal(metadata.atimeMs, 1600000000000)
        assert.equal(metadata.mtimeMs, 1700000000000)
        assert.notEqual(metadata.ino, (await stat(source)).ino)
        assert.deepEqual(await readFile(target), data)
        await writeFile(target, 'changed')
        assert.deepEqual(await readFile(source), data)
        assert.deepEqual((await readdir(dir)).sort(), ['source', 'target'])
    })
}

test('existing destination survives and temporary copy is removed', async t => {
    const { source, target, dir } = await fixture(t)
    await writeFile(target, 'existing')
    await assert.rejects(copyFileSafe(source, target), { code: 'EEXIST' })
    assert.equal(await readFile(target, 'utf8'), 'existing')
    assert.deepEqual((await readdir(dir)).sort(), ['source', 'target'])
})

test('only one concurrent writer can publish', async t => {
    const { source, target } = await fixture(t)
    const results = await Promise.allSettled([copyFileSafe(source, target), copyFileSafe(source, target)])
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
    assert.equal(results.find(r => r.status === 'rejected').reason.code, 'EEXIST')
    assert.equal(await readFile(target, 'utf8'), 'original')
})

test('rejects symlinks, directories and missing destination folders', async t => {
    const { source, target, dir } = await fixture(t)
    const alias = join(dir, 'alias')
    await symlink(source, alias)
    await assert.rejects(copyFileSafe(alias, target), { code: 'ELOOP' })
    await assert.rejects(copyFileSafe(dir, target), /regular file/)
    await assert.rejects(copyFileSafe(source, join(target, 'file')), { code: 'ENOENT' })
    assert.equal(await readFile(source, 'utf8'), 'original')
    assert.deepEqual((await readdir(dir)).sort(), ['alias', 'source'])
})

for (const failure of ['disk full', 'corruption', 'source changed']) {
    test('no publication after ' + failure, async t => {
        const { source, target, dir } = await fixture(t)
        const handle = await open(source)
        const prototype = Object.getPrototypeOf(handle)
        await handle.close()
        const write = prototype.writeFile
        t.mock.method(prototype, 'writeFile', async function (chunk) {
            if (failure === 'disk full') throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
            if (failure === 'source changed') await utimes(source, 1, 1)
            if (failure === 'corruption') chunk[0] ^= 1
            return write.call(this, chunk)
        }, { times: 1 })

        const expected = {
            'disk full': { code: 'ENOSPC' },
            'source changed': /Source changed/,
            corruption: /verification failed/
        }
        await assert.rejects(copyFileSafe(source, target), expected[failure])
        assert.deepEqual(await readdir(dir), ['source'])
        assert.equal(await readFile(source, 'utf8'), 'original')
    })
}
