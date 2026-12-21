import { readFile, readdir, realpath } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

function unavailable(error) {
    return ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ENODEV'].includes(error.code)
}

async function diskType(disk) {
    try {
        const subsystem = basename(await realpath(join(disk, 'device/subsystem')))
        if (subsystem === 'nvme' || subsystem === 'nvme-subsystem') return 'NVMe'
        // Flash drives can also report rotational=0. Only classify direct ATA disks here.
        if (subsystem !== 'scsi' || !/\/ata\d+\//.test(disk)) return 'unknown'
        if ((await readFile(join(disk, 'device/type'), 'utf8')).trim() !== '0') return 'unknown'
        const rotational = (await readFile(join(disk, 'queue/rotational'), 'utf8')).trim()
        if (rotational === '1') return 'HDD'
        if (rotational === '0') return 'SSD'
        return 'unknown'
    } catch (error) {
        if (unavailable(error)) return 'unknown'
        throw error
    }
}

async function diskTransport(disk, type, sys) {
    // PCI ancestors are common to both USB and SATA controllers.
    if (/\/usb\d+\//.test(disk)) return 'USB'
    try {
        if (type === 'NVMe') {
            const transport = await readFile(join(disk, 'device/transport'), 'utf8')
            return transport.trim() === 'pcie' ? 'PCIe' : 'unknown'
        }
        const port = disk.match(/\/ata(\d+)\//)
        if (port) {
            const speed = await readFile(join(sys, 'class/ata_link', 'link' + port[1], 'sata_spd'), 'utf8')
            if (/^\d+(?:\.\d+)? Gbps$/.test(speed.trim())) return 'SATA'
        }
        return 'unknown'
    } catch (error) {
        if (unavailable(error)) return 'unknown'
        throw error
    }
}

// Resolve a directly mapped disk or partition. Filesystem IDs can also be synthetic.
export async function resolveBlockDevice(deviceId, sys = '/sys') {
    if (!/^\d+:\d+$/.test(deviceId)) return null
    try {
        const node = await realpath(join(sys, 'dev/block', deviceId))
        const events = await readFile(join(node, 'uevent'), 'utf8')
        const partition = /^DEVTYPE=partition$/m.test(events)
        if (!partition && !/^DEVTYPE=disk$/m.test(events)) return null
        const disk = partition ? dirname(node) : node
        if (disk.startsWith(join(sys, 'devices/virtual') + '/')) return null
        if (partition && !/^DEVTYPE=disk$/m.test(await readFile(join(disk, 'uevent'), 'utf8'))) return null
        const type = await diskType(disk)
        const transport = await diskTransport(disk, type, sys)
        return { name: basename(node), disk: basename(disk), type, transport }
    } catch (error) {
        if (unavailable(error)) return null
        throw error
    }
}

// Btrfs mount IDs can be synthetic. Match the mount source to one filesystem
// and require a complete set of members before reporting its backing disks.
export async function resolveBtrfsDevices(source, sys = '/sys') {
    if (!/^\/dev\/[^/]+$/.test(source)) return null
    const root = join(sys, 'fs/btrfs')
    try {
        let match
        for (const id of await readdir(root)) {
            if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)) continue
            const folder = join(root, id)
            const names = await readdir(join(folder, 'devices'))
            if (!names.includes(basename(source))) continue
            if (match) return null
            match = { folder, names }
        }
        if (!match) return null
        const { folder, names } = match
        const ids = await readdir(join(folder, 'devinfo'))
        if (ids.length !== names.length) return null
        for (const id of ids) {
            const missing = await readFile(join(folder, 'devinfo', id, 'missing'), 'utf8')
            if (missing.trim() !== '0') return null
        }
        const devices = []
        for (const name of names.sort()) {
            const number = await readFile(join(folder, 'devices', name, 'dev'), 'utf8')
            const device = await resolveBlockDevice(number.trim(), sys)
            if (device?.name !== name) return null
            devices.push(device)
        }
        return devices
    } catch (error) {
        if (unavailable(error)) return null
        throw error
    }
}
