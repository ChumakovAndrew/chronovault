import { copyFileSafe } from '../utils/copyFileSafe.js'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'
import { tmpdir } from 'node:os'
import { exiftool } from 'exiftool-vendored'
import { readMetadata, closeMetadataReader } from '../utils/readMetadata.js'
import {
    collectCaptureDates, genericDateFromFilename, preferredCaptureDates, resolveCaptureDate
} from '../helpers/resolveCaptureDate.js'
import { describeGroupDate } from '../helpers/resolveGroupDate.js'
import { checksum } from '../utils/checksum.js'
import { analyzeInventory } from '../utils/inventory.js'
import { resolveArchivePaths } from '../utils/archive.js'

after(closeMetadataReader)

const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')

const options = { check: async () => {} }

async function collection(t) {
    const dir = await mkdtemp(join(tmpdir(), 'collection-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const sources = [join(dir, 'phone'), join(dir, 'backup')]
    for (const source of sources) await mkdir(source)
    return resolveArchivePaths(sources, join(dir, 'archive'))
}

test('inventory shares a later filename date with archived copies and reports conflicting names', async t => {
    const roots = await collection(t)
    const source = join(roots.sources[0], 'vacation.png')
    const dated = join(roots.sources[1], '2022-09-04_123.png')
    const archived = join(roots.dest, 'unknown', 'photo.png')
    await mkdir(join(roots.dest, 'unknown'), { recursive: true })
    await writeFile(source, pixel)
    await copyFile(source, dated)
    await copyFile(source, archived)
    const reader = t.mock.method(exiftool, 'readRaw')
    const { groups, failures } = await analyzeInventory(roots, options)
    assert.deepEqual(failures, [])
    assert.equal(groups.length, 1)
    assert.equal(reader.mock.callCount(), 1)
    assert.deepEqual(groups[0].capture, { status: 'resolved', date: '2022-09-04' })
    assert.deepEqual(groups[0].members.map(file => file.path), [source, dated, archived])
    assert.deepEqual(describeGroupDate(groups[0].members).evidence.map(item => item.path), [dated])
    await mkdir(join(roots.dest, 'duplicates'))
    await copyFile(source, join(roots.dest, 'duplicates', '2023-01-01_456.png'))
    const repeated = await analyzeInventory(roots, options)
    assert.deepEqual(repeated.groups[0].capture, { status: 'conflict', date: null })
    assert.equal(reader.mock.callCount(), 2)
    assert.deepEqual(await readFile(archived), pixel)
})

test('inventory preserves EXIF priority and keeps an unrelated singleton undated', async t => {
    const roots = await collection(t)
    const camera = join(roots.sources[0], 'camera.png')
    await writeFile(camera, pixel)
    await exiftool.write(camera, { DateTimeOriginal: '2021:08:15 00:01:00' }, ['-overwrite_original'])
    await copyFile(camera, join(roots.sources[1], 'IMG_20220904_123456.png'))
    await writeFile(join(roots.sources[1], 'other.png'), pixel)
    const { groups } = await analyzeInventory(roots, options)
    assert.equal(groups.length, 2)
    assert.deepEqual(groups[0].capture, { status: 'resolved-by-priority', date: '2021-08-15' })
    assert.deepEqual(groups[1].capture, { status: 'unknown', date: null })
    assert.equal(groups[1].sha256, null)
})

test('metadata failures preserve filename evidence and are not reused for another copy', async t => {
    const roots = await collection(t)
    for (const root of roots.sources) await writeFile(join(root, '2022-09-04_123.png'), pixel)
    t.mock.method(exiftool, 'readRaw', async () => { throw new Error('Unreadable tags') }, { times: 1 })
    const { groups, failures } = await analyzeInventory(roots, options)
    assert.deepEqual(failures, [])
    assert.deepEqual(groups[0].capture, { status: 'resolved', date: '2022-09-04' })
    assert.deepEqual(groups[0].members.map(file => file.warning), ['Unreadable tags', undefined])
})

test('a changed source cannot supply a date or cached tags to the remaining copy', async t => {
    const roots = await collection(t)
    const dated = join(roots.sources[0], '2022-09-04_123.png')
    const other = join(roots.sources[1], 'other.png')
    await writeFile(dated, pixel)
    await copyFile(dated, other)
    t.mock.method(exiftool, 'readRaw', async () => {
        await writeFile(dated, 'changed')
        return { 'EXIF:DateTimeOriginal': '2021:08:15 00:01:00' }
    }, { times: 1 })
    const { groups, failures } = await analyzeInventory(roots, options)
    assert.deepEqual(failures.map(row => row.source), [dated])
    assert.deepEqual(groups[0].members.map(file => file.path), [other])
    assert.deepEqual(groups[0].capture, { status: 'unknown', date: null })
})

async function analyzeCopies(paths, expectedHash) {
    const members = []
    for (const path of paths) {
        assert.equal(await checksum(path), expectedHash)
        const { tags } = await readMetadata(path)
        members.push({ path, dates: collectCaptureDates(tags, path) })
    }
    const record = describeGroupDate(members)
    for (const path of paths) assert.equal(await checksum(path), expectedHash)
    return record
}

test('real PNG copies gain a date from a later filename and retain conflicting evidence', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'group-date-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const a = join(dir, 'vacation.png')
    const b = join(dir, '2022-09-04_281474976710741.png')
    const c = join(dir, 'another_photo.png')
    await writeFile(a, pixel)
    const hash = await checksum(a)
    assert.deepEqual(await analyzeCopies([a], hash), { status: 'unknown', date: null, evidence: [] })
    await copyFile(a, b)
    await copyFile(a, c)
    const expected = {
        status: 'resolved', date: '2022-09-04',
        evidence: [{ path: b, source: 'ArchiveFileName', priority: 14, date: '2022-09-04',
            time: null, offset: null, subsecond: null }]
    }
    for (const paths of [[a, b, c], [a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]]) {
        assert.deepEqual(await analyzeCopies(paths, hash), expected)
    }
    const d = join(dir, '2023-05-12_456.png')
    await copyFile(a, d)
    const conflict = await analyzeCopies([a, b, c, d], hash)
    assert.equal(conflict.status, 'conflict')
    assert.equal(conflict.date, null)
    assert.deepEqual(conflict.evidence.map(item => item.path), [b, d])
})

test('EXIF on identical PNG copies wins over the filename and preserves camera wall time', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'group-exif-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const a = join(dir, 'camera.png')
    const b = join(dir, 'IMG_20220904_123456.png')
    await writeFile(a, pixel)
    await exiftool.write(a, {
        DateTimeOriginal: '2021:08:15 00:01:00', OffsetTimeOriginal: '+03:00', SubSecTimeOriginal: '007'
    }, ['-overwrite_original'])
    const hash = await checksum(a)
    await copyFile(a, b)
    const record = await analyzeCopies([a, b], hash)
    assert.equal(record.status, 'resolved-by-priority')
    assert.equal(record.date, '2021-08-15')
    const originals = record.evidence.filter(item => item.source === 'EXIF:DateTimeOriginal')
    assert.deepEqual(originals.map(item => item.path).sort(), [a, b].sort())
    for (const item of originals) {
        assert.equal(item.time, '00:01:00')
        assert.equal(item.offset, '+03:00')
        assert.equal(item.subsecond, '007')
    }
    assert.ok(record.evidence.some(item => item.path === b && item.source === 'FileName' && item.date === '2022-09-04'))
    assert.deepEqual(await analyzeCopies([b, a], hash), record)
})

test('collects matching and conflicting evidence without changing the first capture date', () => {
    const tags = Object.freeze({
        'XMP:DateTimeOriginal': '2021-08-15T23:59:59Z',
        'EXIF:DateTimeOriginal': '2021:08:15 23:59:59',
        'EXIF:OffsetTimeOriginal': '+03:00',
        'EXIF:SubSecTimeOriginal': '007',
        'EXIF:CreateDate': '2022:02:29 10:00:00'
    })
    const path = '2022-09-04_281474976710741.jpg'
    const dates = collectCaptureDates(tags, path)
    assert.deepEqual(dates, [
        { source: 'EXIF:DateTimeOriginal', date: '2021-08-15', time: '23:59:59', subsecond: '007', offset: '+03:00' },
        { source: 'XMP:DateTimeOriginal', date: '2021-08-15', time: '23:59:59', subsecond: null, offset: '+00:00' },
        { source: 'ArchiveFileName', date: '2022-09-04', time: null, subsecond: null, offset: null }
    ])
    assert.deepEqual(resolveCaptureDate(tags, path), dates[0])
})

test('collects filename-only dates and ignores invalid dates and filesystem timestamps', () => {
    const tags = { 'File:FileModifyDate': '2026:01:01 12:00:00', 'PDF:CreateDate': 'invalid' }
    assert.deepEqual(collectCaptureDates(tags), [])
    assert.deepEqual(collectCaptureDates(tags, 'IMG_20230229_123456.jpg'), [])
    const path = 'IMG_20240229_123456.jpg'
    assert.deepEqual(collectCaptureDates(tags, path), [resolveCaptureDate(tags, path)])
})

test('preferred dates follow the existing metadata order regardless of input order', () => {
    const dates = collectCaptureDates({
        'EXIF:DateTimeOriginal': '2020:01:01 10:00:00',
        'XMP:DateTimeOriginal': '2021:01:01 10:00:00',
        'QuickTime:CreationDate': '2022:01:01 10:00:00',
        'PDF:CreateDate': '2023:01:01 10:00:00'
    }, 'IMG_20240101_100000.jpg')
    assert.equal(dates.length, 5)
    for (let i = 0; i < dates.length; i++) {
        const remaining = Object.freeze(dates.slice(i).reverse())
        assert.deepEqual(preferredCaptureDates(remaining), [dates[i]])
    }
})

test('filename precision breaks ties but repeated names cannot outvote stronger evidence', () => {
    const [full] = collectCaptureDates({}, 'IMG_20240101_000000.jpg')
    const [archive] = collectCaptureDates({}, '2022-09-04_281474976710741.jpg')
    const [chat] = collectCaptureDates({}, 'IMG-20231001-WA1234.jpg')
    const [unix] = collectCaptureDates({}, '1662298522.jpg')
    assert.deepEqual(preferredCaptureDates([archive, archive, full, chat, unix]), [full])
    assert.deepEqual(preferredCaptureDates([unix, chat, archive]), [chat, archive])
    assert.deepEqual(preferredCaptureDates([archive, chat, archive]), [archive, chat, archive])
    assert.deepEqual(preferredCaptureDates([unix]), [unix])
})

test('unknown sources and filesystem timestamps cannot establish a preferred date', () => {
    assert.deepEqual(preferredCaptureDates([]), [])
    assert.deepEqual(preferredCaptureDates([
        { source: 'File:FileModifyDate', date: '2023-01-01' },
        { source: 'Other', date: '2024-01-01' }
    ]), [])
})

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
    await writeFile(path, pixel)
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
    const dates = collectCaptureDates(tags, path)
    assert.deepEqual(dates[0], capture)
    assert.ok(dates.some(item => item.source === 'EXIF:CreateDate' && item.date === '2025-03-01'))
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

test('PNG retains GNOME wall time across midnight, noon and seasonal offsets', () => {
    for (const [value, time, offset] of [
        ['Sat 05 Oct 2024 05:22:40 PM EEST', '17:22:40', '+03:00'],
        ['Wed 01 Jan 2025 12:00:01 AM EET', '00:00:01', '+02:00'],
        ['Wed  1 Jan 2025 12:00:01 PM EET', '12:00:01', '+02:00']
    ]) {
        const result = resolveCaptureDate({ 'PNG:CreationTime': value }, 'IMG_20200202_000001.png')
        assert.equal(result.source, 'PNG:CreationTime')
        assert.equal(result.time, time)
        assert.equal(result.offset, offset)
    }
    assert.equal(resolveCaptureDate({
        'EXIF:DateTimeOriginal': '2022:03:04 12:00:00',
        'PNG:CreationTime': '2020:01:01 12:00:00'
    }).source, 'EXIF:DateTimeOriginal')
})

test('finds a separated calendar date in an arbitrary basename', () => {
    for (const name of ['Відпочинок_2024-07-15.jpg', 'Birthday 15.07.2024.jpg',
        'Київ_2024_07_15_edited.jpg', 'family 2024.07.15.jpg', 'Документ від 15-07-2024.pdf']) {
        assert.equal(genericDateFromFilename(name), '2024-07-15', name)
    }
    assert.equal(genericDateFromFilename('/2020-01-01/album (29.02.2024).png'), '2024-02-29')
    assert.equal(genericDateFromFilename('2024-07-15 copy 15.07.2024.png'), '2024-07-15')
})

test('generic date search rejects ambiguous, invalid, partial or conflicting dates', () => {
    for (const name of ['photo_03-04-2024.jpg', '2020-01-01_2024-01-01.zip', '2020-01-15-2024.txt',
        'photo_2024-02-31.jpg', '29.02.2023.png', 'photo_2024.jpg', 'report20240101.txt',
        'id_12024-07-15.txt', 'id_2024-07-159.txt', '2024-07_15.jpg', '/2024-07-15/photo.jpg']) {
        assert.equal(genericDateFromFilename(name), null, name)
    }
})

test('generic search validates adjacent times without treating the clock as a date', () => {
    for (const suffix of ['_23-59-59', 'T00:00:00', '-18-30-45', ' 112453']) {
        assert.equal(genericDateFromFilename('family_2024-07-15' + suffix + '.jpg'), '2024-07-15')
    }
    for (const suffix of ['_24-00-00', 'T12:60:00', '-18-30-60', ' 256000', '_25.00.00_edited']) {
        assert.equal(genericDateFromFilename('family_2024-07-15' + suffix + '.jpg'), null, suffix)
    }
})

test('generic search skips dotted version numbers and adjacent Unicode digits', () => {
    for (const name of ['v1.2024.11.16.2.txt', 'build_2024.11.16.1.zip', 'v3.15.07.2024.txt',
        'id_９2024-07-15.jpg', 'id_2024-07-15９.jpg']) {
        assert.equal(genericDateFromFilename(name), null, name)
    }
    assert.equal(genericDateFromFilename('album.2024.11.16.edited.jpg'), '2024-11-16')
})

test('generic dates remain secondary to embedded metadata and never rescue invalid known timestamps', () => {
    const tags = { 'EXIF:DateTimeOriginal': '2021:08:15 00:01:00' }
    const name = 'family_2024-07-15.jpg'
    assert.equal(resolveCaptureDate(tags, name).date, '2021-08-15')
    assert.deepEqual(collectCaptureDates(tags, name).map(item => item.source),
        ['EXIF:DateTimeOriginal', 'GenericFileName'])
    for (const invalid of ['photo_2024-07-15_25-00-00.jpg', '2024-02-31_123.jpg',
        '2020-01-01_2024-01-01.zip', 'v1.2024.11.16.2.txt']) {
        assert.equal(resolveCaptureDate({}, invalid), null, invalid)
    }
})

test('Telegram photo and thumbnail names supply local dates without overriding EXIF', () => {
    for (const name of ['photo_1000@16-11-2024_11-24-53.jpg', 'photo_1000@16-11-2024_11-24-53_thumb.jpg']) {
        const filename = {
            source: 'FileName', date: '2024-11-16', time: '11:24:53', offset: null, subsecond: null
        }
        assert.deepEqual(resolveCaptureDate({}, name), filename)
        const tags = { 'EXIF:DateTimeOriginal': '2021:08:15 00:01:00' }
        assert.equal(resolveCaptureDate(tags, name).source, 'EXIF:DateTimeOriginal')
        assert.deepEqual(collectCaptureDates(tags, name)[1], filename)
    }
    assert.equal(resolveCaptureDate({}, 'photo_7@03-04-2024_00-01-02.jpg').date, '2024-04-03')
})

test('rejects malformed Telegram names, impossible dates and invalid times', () => {
    for (const name of ['photo_1@29-02-2023_11-24-53.jpg', 'photo_1@16-11-2024_24-00-00_thumb.jpg',
        'photo_x@16-11-2024_11-24-53.jpg', 'photo_1@16-11-2024_11-24-53_extra.jpg',
        'photo_1@2024-11-16_11-24-53.jpg']) {
        assert.equal(resolveCaptureDate({}, name), null, name)
        assert.equal(genericDateFromFilename(name), null, name)
    }
})

test('recognized basenames supply dates only as a fallback', () => {
    for (const name of ['Screenshot from 2024-02-29 17-22-40.png', '2024-02-29_17-22-40.jpg',
        'IMG_20240229_172240.jpg', 'VID_20240229_172240.mp4', 'Screenshot_20240229_172240.png']) {
        assert.deepEqual(resolveCaptureDate({ 'PNG:CreationTime': 'invalid' }, '/tmp/' + name), {
            source: 'FileName', date: '2024-02-29', time: '17:22:40', offset: null, subsecond: null
        })
    }
    assert.deepEqual(resolveCaptureDate({}, 'IMG-20240101-WA0001.jpg'), {
        source: 'FileName', date: '2024-01-01', time: null, offset: null, subsecond: null
    })
    for (const invalid of ['IMG_20230229_123456.jpg', 'VID_20240229_245959.mp4',
        'IMG_20240101_120000/other.png', 'report20240101.txt']) {
        assert.equal(resolveCaptureDate({}, invalid), null)
    }
})

test('ExifTool reads the PNG Creation Time text chunk before falling back to the name', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'png-date-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const path = join(dir, 'Screenshot from 2024-10-05 17-22-41.png')
    await writeFile(path, pixel)
    assert.equal((await readMetadata(path)).capture.source, 'FileName')

    // Insert a GNOME-style tEXt chunk before IEND, independently of ExifTool formatting.
    const text = Buffer.from('Creation Time\0Sat 05 Oct 2024 05:22:40 PM EEST')
    const chunk = Buffer.alloc(text.length + 12)
    chunk.writeUInt32BE(text.length)
    chunk.write('tEXt', 4)
    text.copy(chunk, 8)
    chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
    await writeFile(path, Buffer.concat([pixel.subarray(0, -12), chunk, pixel.subarray(-12)]))
    assert.deepEqual((await readMetadata(path)).capture, {
        source: 'PNG:CreationTime', date: '2024-10-05', time: '17:22:40',
        offset: '+03:00', subsecond: null
    })
})

test('archive inode is not a clock and a numeric media name uses Unix seconds in UTC', () => {
    assert.deepEqual(resolveCaptureDate({}, '2016-04-16_562949953423130.jpg'), {
        source: 'ArchiveFileName', date: '2016-04-16', time: null, subsecond: null, offset: null
    })
    assert.deepEqual(resolveCaptureDate({}, '1461916431.jpg'), {
        source: 'UnixFileName', date: '2016-04-29', time: '07:53:51', subsecond: null, offset: '+00:00'
    })
    for (const name of ['1461916431.txt', '123456.jpg', '2019-02-29_123.png', 'IMG_20200608_250001_512.jpg']) {
        assert.equal(resolveCaptureDate({}, name), null)
    }
})

test('camera, app and screenshot names preserve the local calendar and clock', () => {
    for (const name of ['IMG_20200608_193039_512.jpg', 'Screenshot_20200608-193039_Chrome.jpg',
        '20200608_193039.jpg', 'photo_2020-06-08_19-30-39.jpg', 'Screenshot 2020-06-08 193039.png']) {
        assert.deepEqual(resolveCaptureDate({}, name), {
            source: 'FileName', date: '2020-06-08', time: '19:30:39', subsecond: null, offset: null
        })
    }
})

test('document creation takes precedence over filename, but modification does not', () => {
    for (const tag of ['PDF:CreateDate', 'XML:CreateDate']) {
        const result = resolveCaptureDate({ [tag]: '2019-04-17T10:49:00Z' }, '2020-02-21_567.docx')
        assert.equal(result.source, tag)
        assert.equal(result.date, '2019-04-17')
        assert.equal(result.offset, '+00:00')
    }
    assert.equal(resolveCaptureDate({ 'PDF:ModifyDate': '2020:01:01 00:00:00' }), null)
    assert.equal(resolveCaptureDate({ 'PDF:CreateDate': '2019-04:17T10:49:00Z' }), null)
    assert.equal(resolveCaptureDate({ 'PDF:CreateDate': '2019-02-29T10:49:00Z' }, '2020-02-21_567.pdf').date, '2020-02-21')
})

test('pdfinfo shortened offsets do not cause fallback to the archive filename', () => {
    for (const zone of ['+03', '-05']) {
        const result = resolveCaptureDate({ 'PDF:CreateDate': '2021-12-31T23:58:59' + zone }, '2022-01-01_123.pdf')
        assert.equal(result.source, 'PDF:CreateDate')
        assert.equal(result.date, '2021-12-31')
        assert.equal(result.offset, zone + ':00')
    }
})
