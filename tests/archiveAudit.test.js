import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, link, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { exiftool } from 'exiftool-vendored'
import { archive } from '../utils/archive.js'
import { auditArchive } from '../utils/archiveAudit.js'
import { closeMetadataReader } from '../utils/readMetadata.js'

after(closeMetadataReader)

const executable = fileURLToPath(new URL('../main.js', import.meta.url))
const cli = (...args) => spawnSync(executable, args, { timeout: 15000, encoding: 'utf8' })

async function setup(t) {
    const dir = await mkdtemp(join(tmpdir(), 'archive-audit-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const root = join(dir, 'archive')
    const src = join(dir, 'phone')
    await mkdir(src)
    await mkdir(root)
    return { root, src }
}

async function snapshot(root) {
    const entries = await readdir(root, { recursive: true, withFileTypes: true })
    const tree = new Map()
    for (const entry of entries) {
        const path = join(entry.parentPath, entry.name)
        tree.set(path, entry.isFile() ? await readFile(path) : null)
    }
    return tree
}

test('audits a read-only archive, sharing the Telegram date without moving or rewriting files', async t => {
    const { src, root } = await setup(t)
    const original = join(src, 'family.txt')
    await writeFile(original, 'same')
    await archive(src, root, undefined, { dedup: true })
    await writeFile(join(src, 'photo_1000@16-11-2024_11-24-53_thumb.txt'), 'same')
    await archive(src, root, undefined, { dedup: true })
    await rm(src, { recursive: true })
    const before = await snapshot(root)
    await chmod(root, 0o555)
    try {
        const result = cli('--audit', '-dest', root)
        assert.equal(result.status, 1, result.stderr + result.stdout)
        assert.match(result.stdout, /Verified: 2/)
        assert.match(result.stdout, /Duplicate groups: 1/)
        assert.match(result.stdout, /2024-11-16 FileName/)
        assert.match(result.stdout, /Suggested folder changes: 1/)
        assert.match(result.stdout, /unknown\/family.txt" -> ".*\/2024\/11"/)
        assert.doesNotMatch(result.stdout, /yes\/no/)
        assert.deepEqual(await snapshot(root), before)
    } finally {
        await chmod(root, 0o755)
    }
})

test('reports multiple originals, hard links, conflicting dates and custom folders without guessing', async t => {
    const { root } = await setup(t)
    await mkdir(join(root, 'unknown'))
    const a = join(root, 'unknown/2022-09-04_123.txt')
    await writeFile(a, 'same')
    await link(a, join(root, 'unknown/2023-01-01_123.txt'))
    await writeFile(join(root, 'custom.txt'), 'different')
    const { findings, totals, groups } = await auditArchive(root)
    assert.equal(groups.length, 2)
    assert.equal(totals.unknownDates, 1)
    assert.equal(totals.conflicts, 1)
    assert.equal(totals.folders, 0)
    assert.deepEqual(findings.map(item => item.code).sort(),
        ['custom-folder', 'date-conflict', 'multiple-originals', 'shared-inode'])
    assert.equal(findings.find(item => item.code === 'shared-inode').copies, 1)
})

test('EXIF wins over the filename for both folders and the evidence stays visible', async t => {
    const { root } = await setup(t)
    await mkdir(join(root, '2023/01'), { recursive: true })
    await mkdir(join(root, 'duplicates/unknown'), { recursive: true })
    const photo = join(root, '2023/01/2023-01-01_123.png')
    await writeFile(photo, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'))
    await exiftool.write(photo, { DateTimeOriginal: '2020:07:31 23:59:59' }, ['-overwrite_original'])
    await writeFile(join(root, 'duplicates/unknown/b.png'), await readFile(photo))
    const { findings } = await auditArchive(root)
    const decision = findings.find(item => item.code === 'date-disagreement')
    assert.equal(decision.date, '2020-07-31')
    assert.equal(decision.evidence[0].source, 'EXIF:DateTimeOriginal')
    assert.deepEqual(findings.filter(item => item.folder).map(item => item.folder).sort(),
        [join(root, '2020/07'), join(root, 'duplicates/2020/07')])
})

test('a healthy group passes, then deletion of the original leaves a duplicate without a match', async t => {
    const { root, src } = await setup(t)
    for (const name of ['a.txt', 'b.txt']) await writeFile(join(src, name), 'same')
    await archive(src, root, undefined, { dedup: true })
    const clean = cli('-dest', root, '--audit')
    assert.equal(clean.status, 0, clean.stdout + clean.stderr)
    assert.match(clean.stdout, /Audit passed/)
    const [original] = await readdir(join(root, 'unknown'))
    await rm(join(root, 'unknown', original))
    const result = cli('--audit', '-dest', root)
    assert.equal(result.status, 1)
    assert.match(result.stdout, /Missing: 1/)
    assert.match(result.stdout, /No matching original outside duplicates/)
})

test('incomplete integrity takes precedence, mixed modes are rejected and cancellation propagates', async t => {
    const { root } = await setup(t)
    await writeFile(join(root, 'manual\nfile.txt'), 'same')
    const result = cli('--audit', '-dest', root)
    assert.equal(result.status, 2)
    assert.match(result.stdout, /Audit incomplete/)
    assert.ok(result.stdout.includes('manual\\nfile.txt'))
    for (const flag of ['--verify', '--inspect', '--audit', '-dedup', '-src']) {
        assert.match(cli('--audit', '-dest', root, flag).stderr, /Usage: chronovault/)
    }
    await assert.rejects(auditArchive(root, { signal: AbortSignal.abort() }), { name: 'AbortError' })
})
