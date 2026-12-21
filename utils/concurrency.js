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

export function recommendConcurrency(sources, destination) {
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
    return Array.from(disks, ([disk, limits]) => ({ disk, ...limits }))
}
