import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withArchiveLock } from '../utils/archiveLock.js'

async function setup(t) {
    const root = await mkdtemp(join(tmpdir(), 'archive-lock-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const src = join(root, 'source')
    const dest = join(root, 'archive')
    await mkdir(src)
    await mkdir(dest)
    return { src, dest }
}

function cli(src, dest, ...options) {
    return spawnSync(process.execPath, ['main.js', '-src', src, '-dest', dest, ...options], {
        input: 'yes\n', encoding: 'utf8', timeout: 10000
    })
}

test('competing CLI cannot start writing until the holder exits, even after SIGKILL', async t => {
    const { src, dest } = await setup(t)
    const holder = spawn(process.execPath, ['--input-type=module', '-e', `
        import { withArchiveLock } from './utils/archiveLock.js'
        await withArchiveLock(process.argv[1], async () => {
            process.stdout.write('ready')
            for await (const chunk of process.stdin) {}
        })
    `, dest])
    try {
        const ready = await Promise.race([
            once(holder.stdout, 'data').then(([data]) => data.toString()),
            once(holder, 'exit').then(() => 'premature exit'),
            once(AbortSignal.timeout(5000), 'abort').then(() => 'timeout')
        ])
        assert.equal(ready, 'ready')
        for (const options of [[], ['-dedup']]) {
            const result = cli(src, dest, ...options)
            assert.equal(result.status, 1, result.stderr)
            assert.match(result.stderr, /Архив уже занят/)
        }
        assert.deepEqual(await readdir(dest), ['.archiver'])
        assert.deepEqual(await readdir(join(dest, '.archiver')), ['archive.lock'])
    } finally {
        if (holder.exitCode === null && holder.signalCode === null) {
            const exit = once(holder, 'exit')
            holder.kill('SIGKILL')
            await exit
        }
    }
    const retry = cli(src, dest, '-dedup')
    assert.equal(retry.status, 0, retry.stderr)
})

test('locks are independent and released on both error and success', async t => {
    const { src, dest } = await setup(t)
    await assert.rejects(withArchiveLock(dest, async () => {
        await withArchiveLock(src, async () => {})
        await assert.rejects(withArchiveLock(dest, assert.fail), /Архив уже занят/)
        throw new Error('test failure')
    }), /test failure/)
    await withArchiveLock(dest, async () => {})
    assert.equal(cli(src, dest).status, 0)
})

test('rejects symlinks and hard links instead of locking another file', async t => {
    const { src, dest } = await setup(t)
    const dir = join(dest, '.archiver')
    await mkdir(dir)
    const original = join(src, 'data')
    const lock = join(dir, 'archive.lock')
    await writeFile(original, 'unchanged')
    await symlink(original, lock)
    await assert.rejects(withArchiveLock(dest, assert.fail), { code: 'ELOOP' })
    await rm(lock)
    await link(original, lock)
    await assert.rejects(withArchiveLock(dest, assert.fail), /Небезопасный/)
    assert.equal(await readFile(original, 'utf8'), 'unchanged')
})

test('CLI refuses to write without flock', async t => {
    const { src, dest } = await setup(t)
    const result = spawnSync(process.execPath, ['main.js', '-src', src, '-dest', dest], {
        input: 'yes\n', encoding: 'utf8', timeout: 10000, env: { ...process.env, PATH: src }
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /flock из util-linux/)
    assert.deepEqual(await readdir(dest), ['.archiver'])
})
