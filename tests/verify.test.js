import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const executable = fileURLToPath(new URL('../main.js', import.meta.url))
const cli = (...args) => spawnSync(executable, args, { encoding: 'utf8', timeout: 15000, input: 'yes\n' })

async function setup(t) {
    const dir = await mkdtemp(join(tmpdir(), 'verify-cli-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const root = join(dir, 'archive')
    const src = join(dir, 'source')
    await mkdir(src)
    return { src, root }
}

test('verifies a read-only archive without a duplicate journal, sources or confirmation', async t => {
    const { src, root } = await setup(t)
    await writeFile(join(src, 'photo.txt'), 'same')
    assert.equal(cli('-src', src, '-dest', root).status, 0)
    await rm(src, { recursive: true })
    const before = await readdir(root, { recursive: true })
    const manifest = join(root, 'manifest.jsonl')
    const original = await readFile(manifest)
    await chmod(root, 0o555)
    try {
        const result = cli('--verify', '-dest', root)
        assert.equal(result.status, 0, result.stderr)
        assert.match(result.stdout, /Verified: 1/)
        assert.match(result.stdout, /Verification passed/)
        assert.doesNotMatch(result.stdout, /yes\/no/)
        assert.deepEqual(await readdir(root, { recursive: true }), before)
        assert.deepEqual(await readFile(manifest), original)
    } finally {
        await chmod(root, 0o755)
    }
})

test('reports differences with escaped paths and leaves the archive untouched', async t => {
    const { src, root } = await setup(t)
    for (const name of ['a.txt', 'b.txt']) await writeFile(join(src, name), 'same')
    assert.equal(cli('-src', src, '-dest', root, '-dedup').status, 0)
    const [main] = await readdir(join(root, 'unknown'))
    const [copy] = await readdir(join(root, 'duplicates/unknown'))
    await writeFile(join(root, 'unknown', main), 'Same')
    await rm(join(root, 'duplicates/unknown', copy))
    await writeFile(join(root, 'new\nfile'), 'new')
    const result = cli('-dest', root, '--verify')
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stdout, /Modified: 1 \| Missing: 1/)
    assert.match(result.stdout, /Unregistered: 1/)
    assert.ok(result.stdout.includes('new\\nfile'))
    assert.ok(result.stdout.includes('duplicates/unknown/' + copy))
    assert.equal(await readFile(join(root, 'unknown', main), 'utf8'), 'Same')
})

test('missing history, unsafe paths and a broken journal cannot pass verification', async t => {
    const { root } = await setup(t)
    await mkdir(root)
    await writeFile(join(root, 'file'), 'content')
    await symlink('file', join(root, 'alias'))
    const result = cli('--verify', '-dest', root)
    assert.equal(result.status, 2)
    assert.match(result.stdout, /Unverified: 1 \| Unreadable: 1/)
    assert.match(result.stdout, /Verification incomplete/)
    const path = join(root, 'manifest.jsonl')
    const data = '{"format":"archiver-v1"}\n{bad}\n'
    await writeFile(path, data)
    const broken = cli('--verify', '-dest', root)
    assert.equal(broken.status, 2)
    assert.match(broken.stdout, /invalid-json line 2/)
    assert.equal(await readFile(path, 'utf8'), data)
})

test('rejects import options and missing destinations without creating an archive', async t => {
    const { src, root } = await setup(t)
    for (const extra of [['-src', src], ['-dedup'], ['--inspect'], ['--verify']]) {
        const result = cli('--verify', '-dest', root, ...extra)
        assert.equal(result.status, 2)
        assert.match(result.stderr, /Usage: chronovault/)
    }
    assert.equal(cli('--verify').status, 2)
    assert.equal(cli('--verify', '-dest', root).status, 2)
    await assert.rejects(readdir(root), { code: 'ENOENT' })
})

test('SIGINT interrupts verification without reporting success', async t => {
    const { root } = await setup(t)
    await mkdir(root)
    await writeFile(join(root, 'large'), '')
    await truncate(join(root, 'large'), 128 * 1024 * 1024)
    const child = spawn(executable, ['--verify', '-dest', root], { timeout: 10000 })
    const closed = once(child, 'close')
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.stdout.once('data', () => child.kill('SIGINT'))
    assert.deepEqual(await closed, [130, null])
    assert.doesNotMatch(output, /Verification passed/)
})
