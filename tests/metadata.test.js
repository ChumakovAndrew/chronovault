import { copyFileSafe } from '../utils/copyFileSafe.js'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { exiftool } from 'exiftool-vendored'
import { readMetadata, closeMetadataReader } from '../utils/readMetadata.js'
import { resolveCaptureDate } from '../helpers/resolveCaptureDate.js'

after(closeMetadataReader)

test('invalid dates and file timestamps do not establish a capture date', () => {
    for (const value of ['2023:02:29 00:00:00', '0000:00:00 00:00:00', '2024:01:01 24:01:00']) {
        assert.equal(resolveCaptureDate({
            'EXIF:DateTimeOriginal': value, 'File:FileModifyDate': '2026:01:01 12:00:00'
        }), null)
    }
})

test('video retains its local day and explicit zone', () => {
    assert.deepEqual(resolveCaptureDate({
        'QuickTime:CreationDate': '2023:12:31 23:59:59.010-07:00',
        'QuickTime:CreateDate': '2024:01:01 06:59:59'
    }), {
        source: 'QuickTime:CreationDate', date: '2023-12-31', time: '23:59:59',
        subsecond: '010', offset: '-07:00'
    })
})

test('fallback never borrows unrelated EXIF fields', () => {
    const capture = resolveCaptureDate({
        'EXIF:OffsetTimeOriginal': '+03:00', 'EXIF:SubSecTimeOriginal': '001',
        'EXIF:CreateDate': '2020:02:29 12:34:56'
    })
    assert.equal(capture.source, 'EXIF:CreateDate')
    assert.equal(capture.offset, null)
    assert.equal(capture.subsecond, null)
})

test('reads a real image before and after adding EXIF without changing bytes', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'metadata-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const path = join(dir, 'фото 1.png')
    await writeFile(path, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'))
    assert.equal((await readMetadata(path)).capture, null)
    await exiftool.write(path, {
        DateTimeOriginal: '2024:02:29 00:01:02', OffsetTimeOriginal: '+12:00',
        SubSecTimeOriginal: '007', Make: 'Test Camera', CreateDate: '2025:03:01 12:00:00'
    })
    const before = await readFile(path)
    const { tags, capture } = await readMetadata(path)
    assert.deepEqual(capture, {
        source: 'EXIF:DateTimeOriginal', date: '2024-02-29', time: '00:01:02',
        offset: '+12:00', subsecond: '007'
    })
    assert.equal(tags['EXIF:Make'], 'Test Camera')
    assert.equal(tags['File:FileType'], 'PNG')
    assert.deepEqual(await readFile(path), before)
    await writeFile(path, '')
    await assert.rejects(readMetadata(path))
})

test('JPEG copy retains EXIF, GPS and camera-local date without a timezone', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'metadata-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const source = join(dir, 'original.jpg')
    const target = join(dir, 'copy.jpg')
    await writeFile(source, Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==', 'base64'))
    await exiftool.write(source, {
        DateTimeOriginal: '2021:01:01 00:00:01', GPSLatitude: 50.5, GPSLongitude: 30.5
    })
    const original = await readMetadata(source)
    await copyFileSafe(source, target)
    const copy = await readMetadata(target)
    assert.equal(copy.capture.date, '2021-01-01')
    assert.equal(copy.capture.offset, null)
    assert.equal(Number(copy.tags['EXIF:GPSLatitude']), 50.5)
    assert.equal(Number(copy.tags['EXIF:GPSLongitude']), 30.5)
    assert.deepEqual(copy.capture, original.capture)
    assert.deepEqual(await readFile(target), await readFile(source))
})
