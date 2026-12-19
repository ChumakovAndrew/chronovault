import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { archive } from '../utils/archive.js'
import { createProgress } from '../utils/progress.js'
import { closeMetadataReader } from '../utils/readMetadata.js'

after(closeMetadataReader)

test('redirected output and dumb terminals have no progress renderer', t => {
    assert.equal(createProgress({ isTTY: false }), undefined)
    const term = process.env.TERM
    t.after(() => {
        if (term === undefined) delete process.env.TERM
        else process.env.TERM = term
    })
    process.env.TERM = 'dumb'
    assert.equal(createProgress({ isTTY: true }), undefined)
})

test('terminal refresh measures writes only, escapes paths and clears on stop', t => {
    const term = process.env.TERM
    process.env.TERM = 'xterm'
    t.after(() => {
        if (term === undefined) delete process.env.TERM
        else process.env.TERM = term
    })
    let time = 0
    const frames = []
    const out = { isTTY: true, columns: 80, rows: 24, write: text => frames.push(text) }
    const progress = createProgress(out, () => time)
    t.mock.timers.enable({ apis: ['setInterval'] })
    progress.start()
    const file = '/photos/a\n\x1b[2J.jpg'
    progress.stage('Копирование', file, 2048)
    progress.advance(1024, true)
    t.mock.timers.tick(249)
    assert.equal(frames.length, 0)
    time = 250
    t.mock.timers.tick(1)
    assert.match(frames.at(-1), /Копирование 50%/)
    assert.match(frames.at(-1), /4.0 KiB\/с/)
    assert.doesNotMatch(frames.at(-1), /\x1b/)
    assert.equal(frames.at(-1).split('\n').length, 5)
    progress.stage('Проверка SHA-256', file, 2048)
    progress.advance(2048, false)
    time += 250
    t.mock.timers.tick(250)
    assert.match(frames.at(-1), /Проверка SHA-256 100%/)
    assert.match(frames.at(-1), /Запись 0 B\/с/)
    progress.complete({ status: 'duplicate', bytes: 2048 }, { copied: 0, duplicates: 1, skipped: 2, failed: 1 })
    progress.stage('Копирование', file, 0)
    time += 250
    t.mock.timers.tick(250)
    assert.match(frames.at(-1), /Обработано 4.*Дубликатов 1.*Пропусков 2.*Ошибок 1/)
    assert.doesNotMatch(frames.at(-1), /NaN|Infinity/)
    assert.match(frames.at(-1), /Готовые копии 2.0 KiB/)
    progress.stop()
    assert.match(frames.at(-2), /\x1b\[J/)
    assert.match(frames.at(-1), /Записано 2.0 KiB за 00:00:00/)
    const length = frames.length
    t.mock.timers.tick(1000)
    assert.equal(frames.length, length)
})

test('archive reports both passes on physical copies and no transfer on repeat', async t => {
    const root = await mkdtemp(join(tmpdir(), 'progress-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const src = join(root, 'src')
    const dest = join(root, 'archive')
    await mkdir(src)
    const data = Buffer.alloc(1024 * 1024 + 17)
    for (const name of ['first.bin', 'second.bin']) await writeFile(join(src, name), data)
    const transfers = []
    const completed = []
    const progress = {
        start() {},
        clear() {},
        stage(label, file, size) {
            if (size != null) transfers.push({ label, size, bytes: 0 })
        },
        advance(bytes, writing) {
            const pass = transfers.at(-1)
            assert.equal(writing, pass.label === 'Копирование')
            pass.bytes += bytes
        },
        complete(record) { completed.push(record.status) }
    }
    await archive(src, dest, null, { dedup: true, progress })
    assert.deepEqual(completed, ['copied', 'duplicate'])
    assert.deepEqual(transfers.map(pass => pass.label), ['Копирование', 'Проверка SHA-256', 'Копирование', 'Проверка SHA-256'])
    for (const pass of transfers) {
        assert.equal(pass.size, data.length)
        assert.equal(pass.bytes, data.length)
    }
    await archive(src, dest, null, { dedup: true, progress })
    assert.equal(transfers.length, 4)
    assert.deepEqual(completed.slice(2), ['skipped', 'skipped'])
})
