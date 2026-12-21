import test from 'node:test'
import assert from 'node:assert/strict'
import { recommendConcurrency } from '../utils/concurrency.js'

const sata = { disk: 'sda', type: 'SSD', transport: 'SATA' }
const nvme = { disk: 'nvme0n1', type: 'NVMe', transport: 'PCIe' }
const serial = { metadata: 1, hashing: 1, copying: 1, verification: 1 }

test('reports each disk once across partitions, sources and a multi-device destination', () => {
    const sources = [{ blockDevices: [sata, sata] }, { blockDevices: [sata] }]
    assert.deepEqual(recommendConcurrency(sources, { blockDevices: [nvme, sata] }), [
        { disk: 'sda', metadata: 2, hashing: 2, copying: 2, verification: 2 },
        { disk: 'nvme0n1', metadata: 4, hashing: 4, copying: 2, verification: 4 }
    ])
})

test('uses serial limits for HDD, USB, unknown devices and unconfirmed NVMe transport', () => {
    const devices = [
        { disk: 'sda', type: 'HDD', transport: 'SATA' },
        { disk: 'sdb', type: 'unknown', transport: 'USB' },
        { ...nvme, transport: 'unknown' }
    ]
    const unknown = { blockDevices: [] }
    assert.deepEqual(recommendConcurrency([unknown, { blockDevices: devices }], unknown), [
        { disk: null, ...serial }, ...devices.map(({ disk }) => ({ disk, ...serial }))
    ])
})

test('conflicting disk observations use the lower limits in either order', () => {
    const fast = { blockDevices: [sata] }
    const uncertain = { blockDevices: [{ ...sata, type: 'unknown' }] }
    const expected = [{ disk: 'sda', ...serial }]
    assert.deepEqual(recommendConcurrency([fast], uncertain), expected)
    assert.deepEqual(recommendConcurrency([uncertain], fast), expected)
})
