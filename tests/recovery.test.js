import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { archive } from '../utils/archive.js'

async function setup(t) {
    const base = await mkdtemp(join(tmpdir(), 'archiver-recovery-'))
    t.after(() => rm(base, { force: true, recursive: true }))
    const src = join(base, 'src')
    const dest = join(base, 'archive')
    await mkdir(src)
    const run = () => archive(src, dest, undefined, { dedup: true })
    await run()
    return {
        src, dest, run,
        main: join(dest, 'manifest.jsonl'), report: join(dest, 'duplicates.jsonl'),
        pending: join(dest, '.archiver', 'temporary', 'pending.json'),
        backups: join(dest, '.archiver', 'recovery')
    }
}

const rows = async path => (await readFile(path, 'utf8')).trim().split('\n').slice(1).map(JSON.parse)

test('repairs both journals with exact backups, even across blocks, once', async t => {
    const { dest, main, report, backups, run } = await setup(t)
    const { id: archiveId } = JSON.parse(await readFile(join(dest, '.archiver/archive.json'), 'utf8'))
    const first = JSON.stringify({ archiveId, status: 'failed', source: 'я'.repeat(40000) })
    const last = JSON.stringify({ archiveId, status: 'failed', source: 'last' })
    const damaged = Buffer.concat([await readFile(main), Buffer.from(first + '\n{bad}\n'),
        Buffer.from([0xff, 10]), Buffer.from(last)])
    const partial = Buffer.concat([await readFile(report), Buffer.from('{"sha256":')])
    await writeFile(main, damaged)
    await writeFile(report, partial)
    await run()
    assert.deepEqual(await rows(main), [JSON.parse(first), JSON.parse(last)])
    assert.equal((await readFile(main, 'utf8')).endsWith('\n'), true)
    assert.deepEqual(await rows(report), [])
    await run()
    const files = await readdir(backups)
    assert.equal(files.length, 2)
    for (const name of files) {
        assert.deepEqual(await readFile(join(backups, name)), name.startsWith('manifest') ? damaged : partial)
    }
})

test('unsafe backup location blocks repair without altering damaged data', async t => {
    const { main, src, backups, run } = await setup(t)
    const data = (await readFile(main, 'utf8')) + '{"torn"'
    await writeFile(main, data)
    await symlink(src, backups)
    await assert.rejects(run, /Unsafe/)
    assert.equal(await readFile(main, 'utf8'), data)
    assert.deepEqual(await readdir(src), [])
})

// Inject failures into a child process only. Leave the production CLI unchanged.
function child(src, dest, mode = '') {
    const script = `
        import fs, { open } from 'node:fs/promises'
        import { syncBuiltinESMExports } from 'node:module'
        const file = await open('package.json')
        const proto = Object.getPrototypeOf(file)
        await file.close()
        const write = proto.writeFile
        const mode = process.env.TEST_STOP
        if (mode === 'before-link') {
            fs.link = async () => process.kill(process.pid, 'SIGKILL')
            syncBuiltinESMExports()
        }
        let sent = false
        let prepared = false
        proto.writeFile = async function(data, ...args) {
            if (!sent && Buffer.isBuffer(data) && data.toString() === 'test-data') {
                sent = true
                if (mode === 'partial') {
                    await write.call(this, data.subarray(0, 2))
                    process.kill(process.pid, 'SIGKILL')
                }
                if (mode.startsWith('SIG')) {
                    process.kill(process.pid, mode)
                    await new Promise(resolve => setTimeout(resolve, 50))
                }
            }
            if (typeof data === 'string' && data.includes('operationId')) {
                const row = JSON.parse(data)
                if (['after-link', 'after-manifest'].includes(mode) && row.status === 'copied') {
                    if (prepared && mode === 'after-manifest') await write.call(this, data)
                    if (prepared) process.kill(process.pid, 'SIGKILL')
                    prepared = true
                }
                if (mode === 'after-report' && row.duplicateTarget) {
                    await write.call(this, data)
                    process.kill(process.pid, 'SIGKILL')
                }
            }
            return write.call(this, data, ...args)
        }
        await import('./main.js')
    `
    return spawnSync(process.execPath, ['--input-type=module', '-e', script, 'main.js',
        '-src', src, '-dest', dest, '-dedup'], {
        input: 'yes\n', encoding: 'utf8', timeout: 15000, env: { ...process.env, TEST_STOP: mode }
    })
}

async function inputs(src) {
    for (const name of ['a.txt', 'b.txt']) await writeFile(join(src, name), 'test-data')
}

for (const mode of ['partial', 'before-link', 'after-link', 'after-report', 'after-manifest']) {
    test('restart after crash at ' + mode, async t => {
        const { src, dest, main, report, backups, pending } = await setup(t)
        await inputs(src)
        const killed = child(src, dest, mode)
        assert.equal(killed.signal, 'SIGKILL', killed.stderr)
        if (mode === 'before-link') await rm(join(src, 'a.txt'))
        const retry = child(src, dest)
        assert.equal(retry.status, 0, retry.stderr)
        assert.equal((await rows(main)).filter(r => r.status === 'copied').length, 1)
        assert.equal((await rows(main)).filter(r => r.status === 'duplicate').length, 1)
        assert.equal((await rows(report)).length, 1)
        assert.deepEqual(await readdir(join(dest, 'unknown')), ['a.txt'])
        assert.deepEqual(await readdir(join(dest, 'duplicates', 'unknown')), ['b.txt'])
        await assert.rejects(readFile(pending), { code: 'ENOENT' })
        if (mode === 'partial') {
            const [name] = await readdir(backups)
            assert.equal(await readFile(join(backups, name), 'utf8'), 'te')
        }
    })
}

test('changed published file blocks replay without overwriting it', async t => {
    const { src, dest, pending, main, run } = await setup(t)
    await inputs(src)
    assert.equal(child(src, dest, 'after-link').signal, 'SIGKILL')
    const target = join(dest, 'unknown', 'a.txt')
    await writeFile(target, 'different')
    await assert.rejects(run, /verify/)
    assert.equal(await readFile(target, 'utf8'), 'different')
    assert.deepEqual(await rows(main), [])
    assert.ok(await readFile(pending))
})

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    test(signal + ' finishes the current file and releases the lock', async t => {
        const { src, dest, main, pending } = await setup(t)
        await inputs(src)
        const stopped = child(src, dest, signal)
        assert.equal(stopped.status, code, stopped.stderr)
        assert.deepEqual((await rows(main)).map(row => row.status), ['copied'])
        await assert.rejects(readFile(pending), { code: 'ENOENT' })
        assert.equal(child(src, dest).status, 0)
    })
}

test('torn duplicate report and complete manifest without newline survive a real repeat import', async t => {
    const { src, dest, main, report, backups } = await setup(t)
    await inputs(src)
    const first = child(src, dest)
    assert.equal(first.status, 0, first.stderr)
    const original = await readFile(report, 'utf8')
    await writeFile(report, original + '{"sha256":')
    await writeFile(main, (await readFile(main, 'utf8')).trimEnd())
    const retry = child(src, dest)
    assert.equal(retry.status, 0, retry.stderr)
    assert.match(retry.stdout, /skipped: 2/)
    assert.equal(await readFile(report, 'utf8'), original)
    assert.equal((await rows(main)).length, 4)
    assert.equal((await readdir(backups)).length, 2)
})

test('an unrelated .part file and foreign journal header are untouched', async t => {
    const { dest, main, run } = await setup(t)
    const userFile = join(dest, 'my.part')
    await writeFile(userFile, 'user data')
    await writeFile(main, '{"format":"other"}\n')
    await assert.rejects(run, /Unrecognized file/)
    assert.equal(await readFile(main, 'utf8'), '{"format":"other"}\n')
    assert.equal(await readFile(userFile, 'utf8'), 'user data')
})
