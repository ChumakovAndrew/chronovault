import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createDirectoryPlanner } from '../helpers/planDirectories.js'
import { collectCaptureDates } from '../helpers/resolveCaptureDate.js'
import { analyzeGroupDate } from '../helpers/resolveGroupDate.js'

const dest = '/archive'
const plan = createDirectoryPlanner({ sources: ['/phone', '/telegram', '/backup'], dest })

function file(root, name, origin = 'source', tags = {}) {
    const path = join(root, name)
    return Object.freeze({ root, path, origin, dates: collectCaptureDates(tags, path) })
}

function group(...members) {
    return Object.freeze({ members: Object.freeze(members), capture: analyzeGroupDate(members) })
}

const phone = file('/phone', 'vacation.jpg')
const dated = file('/telegram', '2022-09-04_123.jpg')
const backup = file('/backup', 'another.jpg')

test('all new copies share a month even when the primary has no date', () => {
    const expected = new Map([
        [phone.path, '/archive/2022/09'],
        [dated.path, '/archive/duplicates/2022/09'],
        [backup.path, '/archive/duplicates/2022/09']
    ])
    for (const files of [[phone, dated, backup], [backup, dated, phone], [dated, phone, backup]]) {
        const { primary, directories } = plan(group(...files))
        assert.equal(primary, phone)
        assert.deepEqual(directories, expected)
    }
})

test('uses the local EXIF month for a group resolved by priority', () => {
    const camera = file('/phone', 'camera.jpg', 'source', {
        'EXIF:DateTimeOriginal': '2024:01:01 00:05:00+03:00'
    })
    const input = group(camera, dated)
    assert.equal(input.capture.status, 'resolved-by-priority')
    const { directories } = plan(input)
    assert.equal(directories.get(camera.path), '/archive/2024/01')
    assert.equal(directories.get(dated.path), '/archive/duplicates/2024/01')
})

test('missing and conflicting dates keep new main and duplicate copies under unknown', () => {
    const other = file('/phone', '2023-05-12_456.jpg')
    for (const input of [group(phone, backup), group(other, dated)]) {
        const { directories } = plan(input)
        assert.equal(directories.get(input.members[0].path), '/archive/unknown')
        assert.equal(directories.get(input.members[1].path), '/archive/duplicates/unknown')
    }
})

test('a later date affects only incoming paths and never relocates archived files', () => {
    const existing = file(dest, 'unknown/original.jpg', 'archive')
    const duplicate = file(dest, 'duplicates/unknown/copy.jpg', 'duplicate')
    const { primary, directories } = plan(group(dated, existing, duplicate))
    assert.equal(primary, existing)
    assert.deepEqual(directories, new Map([[dated.path, '/archive/duplicates/2022/09']]))
    assert.equal(plan(group(existing, duplicate)).directories.size, 0)
    assert.equal(plan(group(duplicate)).directories.size, 0)
    assert.equal(plan(group(duplicate, dated)).directories.get(dated.path), '/archive/2022/09')
})

test('invalid group dates cannot introduce path components', () => {
    for (const date of ['../../other', '2024-02-31', '2024-01-01/../other']) {
        assert.throws(() => plan({ members: [phone], capture: { date } }), /Invalid capture date/)
    }
})
