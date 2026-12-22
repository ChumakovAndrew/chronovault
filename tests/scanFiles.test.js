import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scanFiles } from '../utils/scanFiles.js'

async function setup(t) {
    const root = await mkdtemp(join(tmpdir(), 'scan-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const files = []
    const options = {
        check: async () => {},
        onFile: path => files.push(path),
        onDirectoryError: (_, error) => { throw error }
    }
    return { root, files, options }
}

test('visits hidden and nested files once and skips file and directory symlinks', async t => {
    const { root, files, options } = await setup(t)
    const nested = await mkdir(join(root, '.hidden'), { recursive: true })
    const paths = [join(root, '.photo'), join(nested, 'photo')]
    for (const path of paths) await writeFile(path, 'photo')
    await symlink(root, join(nested, 'loop'))
    await symlink(paths[0], join(root, 'link'))
    await scanFiles(root, options)
    assert.deepEqual(files.sort(), paths.sort())
})

test('awaits the current file and stops traversal after cancellation', async t => {
    const { root, files, options } = await setup(t)
    for (const name of ['a', 'b']) await writeFile(join(root, name), '')
    const controller = new AbortController()
    let checks = 0
    await scanFiles(root, {
        ...options,
        signal: controller.signal,
        check: () => { checks++ },
        async onFile(path) {
            await new Promise(resolve => setImmediate(resolve))
            files.push(path)
            controller.abort()
        }
    })
    assert.equal(files.length, 1)
    assert.equal(checks, 2)
})

test('rechecks storage before reporting a missing directory', async t => {
    const { root, options } = await setup(t)
    const missing = join(root, 'missing')
    const events = []
    await scanFiles(missing, {
        ...options,
        check: () => events.push('check'),
        onDirectoryError: (path, error) => events.push(path, error.code)
    })
    assert.deepEqual(events, ['check', 'check', missing, 'ENOENT'])
})

test('propagates storage and file handler failures without reporting a directory error', async t => {
    const { root, options } = await setup(t)
    await writeFile(join(root, 'photo'), '')
    for (const handler of ['check', 'onFile']) {
        const failure = new Error(handler)
        await assert.rejects(scanFiles(root, {
            ...options,
            [handler]: async () => { throw failure },
            onDirectoryError: () => assert.fail('unexpected directory error')
        }), error => error === failure)
    }
})
