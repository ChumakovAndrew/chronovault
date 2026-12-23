import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { collectCaptureDates } from '../helpers/resolveCaptureDate.js'
import { analyzeGroupDate } from '../helpers/resolveGroupDate.js'
import { reviewPlan } from '../utils/importPlan.js'

const space = { filesystems: new Map(), blocked: new Map() }
const storage = {
    destination: { path: '/archive', hardLinks: 'expected' },
    topology: { shared: [], unknown: [] }
}

function member(name, origin = 'source', tags = {}) {
    const root = origin === 'source' ? '/phone' : '/archive'
    const path = join(root, name)
    return { root, path, origin, dates: collectCaptureDates(tags, path) }
}

function group(...members) {
    return { members, capture: analyzeGroupDate(members) }
}

test('reports a conflict once per group and preserves evidence in either scan order', () => {
    const a = member('2022-09-04_123.jpg')
    const b = member('2023-01-01_456.jpg')
    const existing = member('unknown/photo.jpg', 'archive')
    const result = reviewPlan([group(a, b, existing)], space, storage)
    assert.deepEqual(result, reviewPlan([group(existing, b, a)], space, storage))
    assert.equal(result.warnings.length, 1)
    const [warning] = result.warnings
    assert.equal(warning.code, 'date-conflict')
    assert.equal(warning.date, null)
    assert.deepEqual(warning.evidence.map(item => item.date), ['2022-09-04', '2023-01-01'])
    assert.deepEqual(result.recommendations, [])
    assert.deepEqual(result.blockers, [])
})

test('distinguishes priority decisions, missing dates and metadata warnings', () => {
    const photo = member('family_2024-02-29.jpg', 'source', { 'EXIF:DateTimeOriginal': '2021:08:15 00:01:00' })
    const missing = { ...member('notes.txt'), warning: 'Unreadable tags' }
    const { warnings } = reviewPlan([group(missing), group(photo)], space, storage)
    assert.deepEqual(warnings.map(item => item.code), ['date-disagreement', 'unknown-date', 'metadata-warning'])
    assert.equal(warnings[0].date, '2021-08-15')
    assert.deepEqual(warnings[0].evidence.map(item => item.priority), [1, 16])
    assert.equal(warnings[2].message, missing.warning)
})

test('suggests only changed standard archive folders, preserving duplicate placement', () => {
    const dated = member('2022-09-04_123.jpg')
    const original = member('unknown/a.jpg', 'archive')
    const copy = member('duplicates/2021/05/b.jpg', 'duplicate')
    const current = member('2022/09/c.jpg', 'archive')
    const custom = member('custom/d.jpg', 'archive')
    const groups = [group(dated, original, copy, current, custom), group(member('unknown/other.jpg', 'archive'))]
    const result = reviewPlan(groups, space, storage)
    assert.deepEqual(result.warnings, [])
    assert.deepEqual(result.recommendations, [
        { code: 'review-date-folder', path: copy.path, folder: '/archive/duplicates/2022/09', date: '2022-09-04' },
        { code: 'review-date-folder', path: original.path, folder: '/archive/2022/09', date: '2022-09-04' }
    ])
})

test('keeps exact space deficits and mount blockers separate from storage warnings', () => {
    const shortfallBytes = 2n ** 60n + 1n
    const report = reviewPlan([], {
        filesystems: new Map([['8:1', { shortfallBytes }], ['8:2', { shortfallBytes: 0n }]]),
        blocked: new Map([['/archive/duplicates', 'cross-mount'], ['/archive/unknown', 'read-only']])
    }, {
        destination: { path: '/archive', hardLinks: 'unknown' },
        topology: {
            unknown: ['/camera'],
            shared: [{ disk: 'sda', paths: ['/phone', '/archive'] }, { disk: 'sdb', paths: ['/a', '/b'] }]
        }
    })
    assert.deepEqual(report.blockers, [
        { code: 'insufficient-space', deviceId: '8:1', shortfallBytes },
        { code: 'cross-mount', folder: '/archive/duplicates' },
        { code: 'read-only', folder: '/archive/unknown' }
    ])
    assert.deepEqual(report.warnings.map(item => item.code), ['unknown-hard-links', 'unknown-disk', 'shared-disk'])
})
