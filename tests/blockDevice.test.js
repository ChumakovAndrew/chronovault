import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveBlockDevice } from '../utils/blockDevice.js'

async function setup(t) {
    const sys = await mkdtemp(join(tmpdir(), 'chronovault-sys-'))
    t.after(() => rm(sys, { recursive: true, force: true }))
    await mkdir(join(sys, 'dev/block'), { recursive: true })
    async function add(id, path, type) {
        const node = join(sys, 'devices', path)
        await mkdir(node, { recursive: true })
        await writeFile(join(node, 'uevent'), 'DEVTYPE=' + type + '\n')
        await symlink(node, join(sys, 'dev/block', id))
    }
    return { sys, add }
}

test('resolves whole disks and sibling partitions by sysfs ancestry', async t => {
    const { sys, add } = await setup(t)
    const disk = 'pci/nvme/nvme0n1'
    await add('259:0', disk, 'disk')
    await add('259:1', disk + '/nvme0n1p1', 'partition')
    await add('259:2', disk + '/nvme0n1p2', 'partition')
    for (const [id, name] of [['259:0', 'nvme0n1'], ['259:1', 'nvme0n1p1'], ['259:2', 'nvme0n1p2']]) {
        assert.deepEqual(await resolveBlockDevice(id, sys), { name, disk: 'nvme0n1' })
    }
})

test('does not guess a disk for synthetic IDs, virtual devices or missing parents', async t => {
    const { sys, add } = await setup(t)
    await add('253:0', 'virtual/block/dm-0', 'disk')
    await add('8:1', 'pci/block/sda/sda1', 'partition')
    for (const id of ['0:33', '253:0', '8:1', '../invalid']) {
        assert.equal(await resolveBlockDevice(id, sys), null)
    }
})
