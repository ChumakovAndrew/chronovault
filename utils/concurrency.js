import { availableParallelism } from 'node:os'

// Starting estimates for each stage in isolation, before host and workload limits.
function stageLimits(device) {
    if (device?.type === 'NVMe' && device.transport === 'PCIe') {
        return { metadata: 4, hashing: 4, copying: 2, verification: 4 }
    }
    if (device?.type === 'SSD' && device.transport === 'SATA') {
        return { metadata: 2, hashing: 2, copying: 2, verification: 2 }
    }
    return { metadata: 1, hashing: 1, copying: 1, verification: 1 }
}

function diskLimits(sources, destination) {
    const disks = new Map()
    for (const { blockDevices } of [...sources, destination]) {
        if (!blockDevices.length) disks.set(null, stageLimits(null))
        for (const device of blockDevices) {
            const limits = stageLimits(device)
            const previous = disks.get(device.disk)
            if (previous) {
                for (const key of Object.keys(limits)) limits[key] = Math.min(previous[key], limits[key])
            }
            disks.set(device.disk, limits)
        }
    }
    return disks
}

export function recommendConcurrency(sources, destination, {
    cpus = availableParallelism(), memoryBytes = process.availableMemory()
} = {}) {
    // Provisional budget: reserve three quarters of available memory for other work.
    const memorySlots = Math.floor(memoryBytes / 4 / (64 * 1024 ** 2))
    const maxTasks = Math.max(1, Math.min(cpus, memorySlots))
    const disks = diskLimits(sources, destination)
    const sourceDisks = new Set(sources.flatMap(root => root.blockDevices.map(device => device.disk)))
    const shared = destination.blockDevices.some(device => sourceDisks.has(device.disk))
    // An unresolved root could share the destination. Count each source disk only once.
    let maxCopies = 1
    if (!shared && !disks.has(null)) {
        let reads = 0
        for (const disk of sourceDisks) reads += disks.get(disk).copying
        maxCopies = Math.min(maxTasks, reads, ...destination.blockDevices.map(device => disks.get(device.disk).copying))
    }
    const limits = Array.from(disks, ([disk, stages]) => ({
        disk,
        metadata: Math.min(maxTasks, stages.metadata),
        hashing: Math.min(maxTasks, stages.hashing),
        copying: Math.min(maxCopies, stages.copying),
        verification: Math.min(maxTasks, stages.verification)
    }))
    return { cpus, memoryBytes, maxTasks, maxCopies, disks: limits }
}
