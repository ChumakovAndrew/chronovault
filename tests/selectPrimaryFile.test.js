import test from 'node:test'
import assert from 'node:assert/strict'
import { createPrimarySelector } from '../helpers/selectPrimaryFile.js'
import { analyzeGroupDate } from '../helpers/resolveGroupDate.js'
import { collectCaptureDates } from '../helpers/resolveCaptureDate.js'

function file(root, name, origin = 'source') {
    const path = root + '/' + name
    return Object.freeze({ root, path, origin, dates: collectCaptureDates({}, path) })
}

const phone = file('/phone', 'vacation.jpg')
const backup = file('/backup', '2022-09-04_123.jpg')
const archived = file('/archive', 'unknown/original.jpg', 'archive')
const duplicate = file('/archive', 'duplicates/2022/09/copy.jpg', 'duplicate')
const select = createPrimarySelector(['/phone', '/backup'])

function checkOrders([a, b, c], expected) {
    for (const order of [[a, b, c], [a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]]) {
        const members = Object.freeze(order)
        assert.equal(select({ members }), expected)
    }
}

test('keeps an existing main copy regardless of scan order or date', () => {
    checkOrders([backup, phone, archived], archived)
    const earlier = file('/archive', '2021/01/other.jpg', 'archive')
    checkOrders([archived, duplicate, earlier], earlier)
})

test('source priority can change the primary without changing the shared date', () => {
    const members = [backup, phone, duplicate]
    const group = { members, capture: analyzeGroupDate(members) }
    assert.deepEqual(group.capture, { status: 'resolved', date: '2022-09-04' })
    assert.equal(select(group), phone)
    assert.equal(createPrimarySelector(['/backup', '/phone'])(group), backup)
    checkOrders(members, phone)
})

test('breaks ties by full path within the highest priority source', () => {
    const earlier = file('/phone', 'album/z.jpg')
    checkOrders([phone, earlier, backup], earlier)
})

test('handles single files and never promotes an archived duplicate', () => {
    assert.equal(select({ members: [phone] }), phone)
    assert.equal(select({ members: [archived] }), archived)
    assert.equal(select({ members: [duplicate] }), null)
    assert.equal(select({ members: [] }), null)
    assert.equal(select({ members: [duplicate, backup] }), backup)
})

test('rejects a source missing from the resolved root order', () => {
    assert.throws(() => select({ members: [archived, file('/other', 'photo.jpg')] }), /Unknown source root/)
})
