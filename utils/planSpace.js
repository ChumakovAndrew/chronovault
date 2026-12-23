import { dirname, join } from 'node:path'
import { createSpaceProbe, hardLinkSupport } from './storage.js'

// Estimate ordinary file data only. Journals, directory metadata and quotas may need extra space.
export function summarizeSpace(operations, temporary, folders) {
    const filesystems = new Map()
    const blocked = new Map()
    let requiredBytes = 0n
    for (const { action, target, size } of operations) {
        if (action === 'skip') continue
        if (action !== 'copy' && action !== 'duplicate') throw new Error('Unknown operation: ' + action)
        const folder = dirname(target)
        const { deviceId, mountPoint, blockSize, availableBytes, readOnly, filesystem } = folders.get(folder)
        if (blockSize <= 0n || size < 0n) throw new Error('Invalid allocation size')
        if (readOnly || temporary.readOnly) blocked.set(folder, 'read-only')
        else if (deviceId !== temporary.deviceId || mountPoint !== temporary.mountPoint) {
            blocked.set(folder, 'cross-mount')
        } else if (hardLinkSupport(filesystem) === 'unsupported') blocked.set(folder, 'no-hard-links')

        if (!filesystems.has(deviceId)) {
            filesystems.set(deviceId, { copyBytes: 0n, duplicateBytes: 0n, requiredBytes: 0n, availableBytes })
        }
        const volume = filesystems.get(deviceId)
        if (availableBytes < volume.availableBytes) volume.availableBytes = availableBytes
        if (action === 'copy') volume.copyBytes += size
        else volume.duplicateBytes += size
        // The final hard link shares the temporary file's blocks. Peak equals final allocation.
        const allocated = (size + blockSize - 1n) / blockSize * blockSize
        volume.requiredBytes += allocated
        requiredBytes += allocated
    }
    let sufficient = true
    for (const [deviceId, volume] of filesystems) {
        if (deviceId === temporary.deviceId && temporary.availableBytes < volume.availableBytes) {
            volume.availableBytes = temporary.availableBytes
        }
        const balance = volume.availableBytes - volume.requiredBytes
        volume.remainingBytes = balance > 0n ? balance : 0n
        volume.shortfallBytes = balance < 0n ? -balance : 0n
        if (balance < 0n) sufficient = false
    }
    return { filesystems, requiredBytes, sufficient, blocked }
}

export async function planSpace(dest, { operations }, { check, signal }) {
    signal?.throwIfAborted()
    await check()
    const probe = await createSpaceProbe()
    const temporary = await probe(join(dest, '.archiver', 'temporary'))
    const folders = new Map()
    for (const { action, target } of operations) {
        if (action === 'skip') continue
        const folder = dirname(target)
        if (folders.has(folder)) continue
        signal?.throwIfAborted()
        folders.set(folder, await probe(folder))
    }
    await check()
    signal?.throwIfAborted()
    return summarizeSpace(operations, temporary, folders)
}
