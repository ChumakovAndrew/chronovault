import { readFile, realpath } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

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
        return { name: basename(node), disk: basename(disk) }
    } catch (error) {
        if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ENODEV'].includes(error.code)) return null
        throw error
    }
}
