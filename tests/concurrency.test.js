import test from 'node:test'
import assert from 'node:assert/strict'
import { recommendConcurrency } from '../utils/concurrency.js'

const sata = { disk: 'sda', type: 'SSD', transport: 'SATA' }
const nvme = { disk: 'nvme0n1', type: 'NVMe', transport: 'PCIe' }
const serial = { metadata: 1, hashing: 1, copying: 1, verification: 1 }
const host = { cpus: 8, memoryBytes: 8 * 1024 ** 3 }

test('reports each disk once across partitions, sources and a multi-device destination', () => {
    const sources = [{ blockDevices: [sata, sata] }, { blockDevices: [sata] }]
    const plan = recommendConcurrency(sources, { blockDevices: [nvme, sata] }, host)
    assert.equal(plan.maxCopies, 1)
    assert.deepEqual(plan.disks, [
        { disk: 'sda', metadata: 2, hashing: 2, copying: 1, verification: 2 },
        { disk: 'nvme0n1', metadata: 4, hashing: 4, copying: 1, verification: 4 }
    ])
})

test('uses serial limits for HDD, USB, unknown devices and unconfirmed NVMe transport', () => {
    const devices = [
        { disk: 'sda', type: 'HDD', transport: 'SATA' },
        { disk: 'sdb', type: 'unknown', transport: 'USB' },
        { ...nvme, transport: 'unknown' }
    ]
    const unknown = { blockDevices: [] }
    assert.deepEqual(recommendConcurrency([unknown, { blockDevices: devices }], unknown, host).disks, [
        { disk: null, ...serial }, ...devices.map(({ disk }) => ({ disk, ...serial }))
    ])
})

test('conflicting disk observations use the lower limits in either order', () => {
    const fast = { blockDevices: [sata] }
    const uncertain = { blockDevices: [{ ...sata, type: 'unknown' }] }
    const expected = [{ disk: 'sda', ...serial }]
    assert.deepEqual(recommendConcurrency([fast], uncertain, host).disks, expected)
    assert.deepEqual(recommendConcurrency([uncertain], fast, host).disks, expected)
})

test('CPU and available memory cap all stages without reducing the minimum below one', () => {
    const src = { blockDevices: [nvme] }
    const dest = { blockDevices: [sata] }
    for (const [cpus, mib, expected] of [[1, 8192, 1], [8, 0, 1], [8, 511, 1], [8, 512, 2], [3, 8192, 3]]) {
        const plan = recommendConcurrency([src], dest, { cpus, memoryBytes: mib * 1024 ** 2 })
        assert.equal(plan.maxTasks, expected)
        assert.equal(plan.maxCopies, Math.min(2, expected))
        assert.equal(plan.disks[0].hashing, expected)
        if (expected === 1) assert.deepEqual(plan.disks[0], { disk: nvme.disk, ...serial })
    }
})

test('copy budget counts independent readers and respects the slowest destination disk', () => {
    const a = { blockDevices: [{ disk: 'sdb', type: 'HDD' }] }
    const b = { blockDevices: [{ disk: 'sdc', type: 'HDD' }] }
    const fast = { blockDevices: [nvme] }
    assert.equal(recommendConcurrency([a, a], fast, host).maxCopies, 1)
    assert.equal(recommendConcurrency([a, b], fast, host).maxCopies, 2)
    assert.equal(recommendConcurrency([fast], a, host).maxCopies, 1)
    assert.equal(recommendConcurrency([fast, { blockDevices: [] }], { blockDevices: [sata] }, host).maxCopies, 1)
})
