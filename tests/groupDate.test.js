import test from 'node:test'
import assert from 'node:assert/strict'
import { collectCaptureDates } from '../helpers/resolveCaptureDate.js'
import { resolveGroupDate } from '../helpers/resolveGroupDate.js'

function member(path, tags = {}) {
    return { path, dates: collectCaptureDates(tags, path) }
}

function checkOrders([a, b, c], expected) {
    for (const order of [[a, b, c], [a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]]) {
        assert.equal(resolveGroupDate(Object.freeze(order)), expected, order.map(item => item.path).join(', '))
    }
}

test('one filename supplies the group date in all six traversal orders', () => {
    checkOrders([
        member('Phone/IMG-b5e87d337156479c01360d129a0eb6b7-V.jpg'),
        member('Telegram/2022-09-04_281474976710741.jpg'),
        member('Backup/another_photo.jpg')
    ], '2022-09-04')
})

test('embedded capture day wins over conflicting filenames without UTC conversion', () => {
    const tags = { 'EXIF:DateTimeOriginal': '2021:08:15 00:01:00+03:00' }
    checkOrders([
        member('IMG_20220904_123456.jpg', tags),
        member('2023-05-12_123.jpg', tags),
        member('photo.jpg', tags)
    ], '2021-08-15')
})

test('times on the same calendar day agree', () => {
    assert.equal(resolveGroupDate([
        member('IMG_20240229_000000.jpg'), member('IMG_20240229_235959.jpg')
    ]), '2024-02-29')
})

test('repeated filenames cannot break a tie between equally ranked days', () => {
    checkOrders([
        member('Phone/2022-09-04_123.jpg'),
        member('Backup/2022-09-04_123.jpg'),
        member('Telegram/2023-05-12_456.jpg')
    ], null)
})

test('empty and undated groups have no date', () => {
    assert.equal(resolveGroupDate([]), null)
    assert.equal(resolveGroupDate([member('photo.jpg'), member('IMG_20230229_120000.jpg')]), null)
})
