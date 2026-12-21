import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveBlockDevice, resolveBtrfsDevices } from '../utils/blockDevice.js'

async function setup(t) {
    const sys = await mkdtemp(join(tmpdir(), 'chronovault-sys-'))
    t.after(() => rm(sys, { recursive: true, force: true }))
    await mkdir(join(sys, 'dev/block'), { recursive: true })
    async function add(id, path, type) {
        const node = join(sys, 'devices', path)
        await mkdir(node, { recursive: true })
        await writeFile(join(node, 'dev'), id + '\n')
        await writeFile(join(node, 'uevent'), 'DEVTYPE=' + type + '\n')
        await symlink(node, join(sys, 'dev/block', id))
    }
    async function controller(path, subsystem) {
        const device = join(sys, 'devices', path, 'device')
        const target = join(sys, 'bus', subsystem)
        await mkdir(device, { recursive: true })
        await mkdir(target, { recursive: true })
        await symlink(target, join(device, 'subsystem'))
    }
    return { sys, add, controller }
}

test('resolves whole disks and sibling partitions by sysfs ancestry', async t => {
    const { sys, add, controller } = await setup(t)
    const disk = 'pci/nvme/nvme0n1'
    await add('259:0', disk, 'disk')
    await controller(disk, 'nvme')
    const transport = join(sys, 'devices', disk, 'device/transport')
    assert.equal((await resolveBlockDevice('259:0', sys)).transport, 'unknown')
    await writeFile(transport, 'tcp\n')
    assert.equal((await resolveBlockDevice('259:0', sys)).transport, 'unknown')
    await writeFile(transport, 'pcie\n')
    await add('259:1', disk + '/nvme0n1p1', 'partition')
    await add('259:2', disk + '/nvme0n1p2', 'partition')
    for (const [id, name] of [['259:0', 'nvme0n1'], ['259:1', 'nvme0n1p1'], ['259:2', 'nvme0n1p2']]) {
        assert.deepEqual(await resolveBlockDevice(id, sys), { name, disk: 'nvme0n1', type: 'NVMe', transport: 'PCIe' })
    }
})

test('classifies direct ATA disks using the parent queue and refuses ambiguous media', async t => {
    const { sys, add, controller } = await setup(t)
    const link = join(sys, 'class/ata_link/link3')
    await mkdir(link, { recursive: true })
    await writeFile(join(link, 'sata_spd'), '6.0 Gbps\n')
    for (const [bus, rotation, kind, expected] of [
        ['ata3', '1', '0', 'HDD'], ['ata4', '0', '0', 'SSD'],
        ['ata5', '2', '0', 'unknown'], ['ata6', '1', '5', 'unknown'],
        ['usb1', '0', '0', 'unknown']
    ]) {
        const path = 'pci/' + bus + '/block/sda'
        const id = '8:' + bus.slice(-1)
        await add(id, path + '/sda1', 'partition')
        const disk = join(sys, 'devices', path)
        await writeFile(join(disk, 'uevent'), 'DEVTYPE=disk\n')
        await controller(path, 'scsi')
        await writeFile(join(disk, 'device/type'), kind)
        await mkdir(join(disk, 'queue'))
        await writeFile(join(disk, 'queue/rotational'), rotation + '\n')
        const device = await resolveBlockDevice(id, sys)
        assert.equal(device.type, expected, bus)
        assert.equal(device.transport, { ata3: 'SATA', usb1: 'USB' }[bus] ?? 'unknown', bus)
    }
})

test('Btrfs resolves all members and rejects missing or ambiguous mappings', async t => {
    const { sys, add } = await setup(t)
    await add('8:0', 'pci/block/sda', 'disk')
    await add('8:1', 'pci/block/sda/sda1', 'partition')
    await add('8:16', 'pci/block/sdb', 'disk')
    async function member(volume, id, name, number) {
        const root = join(sys, 'fs/btrfs', volume)
        await mkdir(join(root, 'devices'), { recursive: true })
        await symlink(join(sys, 'dev/block', number), join(root, 'devices', name))
        const info = join(root, 'devinfo', id)
        await mkdir(info, { recursive: true })
        await writeFile(join(info, 'missing'), '0\n')
        return info
    }
    const volume = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    await member(volume, '1', 'sda1', '8:1')
    const first = { name: 'sda1', disk: 'sda', type: 'unknown', transport: 'unknown' }
    assert.deepEqual(await resolveBtrfsDevices('/dev/sda1', sys), [first])
    assert.equal(await resolveBtrfsDevices('/dev/sdb', sys), null)
    const second = await member(volume, '2', 'sdb', '8:16')
    assert.deepEqual(await resolveBtrfsDevices('/dev/sdb', sys), [
        first, { name: 'sdb', disk: 'sdb', type: 'unknown', transport: 'unknown' }
    ])
    await writeFile(join(second, 'missing'), '1\n')
    assert.equal(await resolveBtrfsDevices('/dev/sda1', sys), null)
    await writeFile(join(second, 'missing'), '0\n')
    await member('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', '1', 'sda1', '8:1')
    assert.equal(await resolveBtrfsDevices('/dev/sda1', sys), null)
})

test('does not guess a disk for synthetic IDs, virtual devices or missing parents', async t => {
    const { sys, add } = await setup(t)
    await add('253:0', 'virtual/block/dm-0', 'disk')
    await add('8:1', 'pci/block/sda/sda1', 'partition')
    for (const id of ['0:33', '253:0', '8:1', '../invalid']) {
        assert.equal(await resolveBlockDevice(id, sys), null)
    }
})
