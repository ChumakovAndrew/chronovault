import { lstat, readFile, statfs } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { resolveBlockDevice, resolveBtrfsDevices } from './blockDevice.js'
import { recommendConcurrency } from './concurrency.js'

const fatalCodes = new Set(['ENOSPC', 'EDQUOT', 'EROFS', 'EIO', 'ENODEV', 'ENXIO', 'ESTALE', 'ENOTCONN'])

export function rethrowStorageError(error) {
    if (fatalCodes.has(error.code)) throw error
}

function contains(root, path) {
    return root === path || path.startsWith(root + '/')
}

// Linux escapes whitespace and backslashes in mountinfo as octal sequences.
function mountPoints(mountinfo) {
    const mounts = new Map()
    for (const line of mountinfo.split('\n')) {
        if (!line) continue
        const point = line.split(' ', 5)[4].replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)))
        // A stacked mount needs additional evidence to identify the visible layer.
        mounts.set(point, mounts.has(point) ? null : line)
    }
    return mounts
}

function closestMount(path, mounted) {
    let point = path
    while (!mounted.has(point)) {
        if (point === '/') return undefined
        point = dirname(point)
    }
    return point
}

// The caller supplies a canonical absolute path. No filesystem access is needed.
export function findMountPoint(path, mountinfo) {
    return closestMount(resolve(path), mountPoints(mountinfo))
}

// Capture mount boundaries once for the read-only reorganization pass.
export async function archiveMountLookup() {
    const mounts = mountPoints(await readFile('/proc/self/mountinfo', 'utf8'))
    return path => closestMount(path, mounts)
}

// deviceId is the filesystem's major:minor, not a physical drive identifier.
export function inspectMount(path, mountinfo) {
    return mountDetails(path, mountPoints(mountinfo))
}

function mountDetails(path, mounts) {
    const mountPoint = closestMount(resolve(path), mounts)
    if (!mountPoint) return undefined
    const line = mounts.get(mountPoint)
    if (!line) throw new Error('Ambiguous mount point: ' + mountPoint)
    const fields = line.split(' ')
    const separator = fields.indexOf('-', 6)
    const deviceId = fields[2]
    if (separator < 0 || !fields[separator + 3] || !/^\d+:\d+$/.test(deviceId)) {
        throw new Error('Invalid mountinfo for ' + mountPoint)
    }
    const modes = [fields[5], fields[separator + 3]].map(options => options.split(',')[0])
    if (modes.some(mode => mode !== 'ro' && mode !== 'rw')) {
        throw new Error('Invalid mount mode for ' + mountPoint)
    }
    return {
        mountPoint, deviceId, filesystem: fields[separator + 1],
        mountSource: fields[separator + 2], readOnly: modes.includes('ro')
    }
}

export function checkMounts(paths, required, mountinfo) {
    const mounted = mountPoints(mountinfo)
    for (const point of required) {
        const path = resolve(point)
        if (path === '/' || !paths.some(item => contains(path, item))) {
            throw new Error('Specify a mount point for the source or archive: ' + path)
        }
        if (!mounted.has(path)) throw new Error('Drive is not mounted: ' + path)
    }
    for (const path of paths) {
        const base = ['/mnt', '/media', '/run/media'].find(root => contains(root, path))
        if (!base) continue
        const point = closestMount(path, mounted)
        if (!point || !contains(base, point)) throw new Error('No mount point found for ' + path)
    }
}

async function measureSpace(path) {
    const { blocks, bfree, bavail, bsize } = await statfs(path, { bigint: true })
    // Reserved blocks are free but may be unavailable to ordinary users.
    return {
        blockSize: bsize,
        totalBytes: blocks * bsize,
        usedBytes: (blocks - bfree) * bsize,
        availableBytes: bavail * bsize
    }
}

export async function inspectSpace(path) {
    const { totalBytes, usedBytes, availableBytes } = await measureSpace(path)
    return { totalBytes, usedBytes, availableBytes }
}

// Take one mount snapshot for the plan and measure each existing parent only once.
export async function createSpaceProbe() {
    const mounts = mountPoints(await readFile('/proc/self/mountinfo', 'utf8'))
    const measurements = new Map()
    return async function probe(folder) {
        const parent = await existingParent(folder)
        if (!measurements.has(parent)) {
            if (!(await lstat(parent)).isDirectory()) throw new Error('Expected a directory: ' + parent)
            const mount = mountDetails(parent, mounts)
            if (!mount) throw new Error('No mount point found for ' + parent)
            measurements.set(parent, { ...mount, ...await measureSpace(parent) })
        }
        return measurements.get(parent)
    }
}

export async function availableBytes(path, needed = 0n) {
    const { availableBytes: free } = await inspectSpace(path)
    if (free < needed) {
        throw Object.assign(new Error('ENOSPC: insufficient space at ' + path +
            '. Free space: ' + free + ' bytes, file size: ' + needed + ' bytes'), { code: 'ENOSPC' })
    }
    return free
}

async function identify(path) {
    const { dev, ino } = await lstat(path, { bigint: true })
    return { path, dev, ino }
}

async function verify({ path, dev, ino }) {
    const current = await identify(path)
    if (current.dev !== dev || current.ino !== ino) {
        throw Object.assign(new Error('Directory replaced or drive disconnected: ' + path), { code: 'ESTALE' })
    }
}

// An audit only needs a stable existing directory, including on read-only media.
export async function monitorArchive(path) {
    const stats = await lstat(path, { bigint: true })
    if (!stats.isDirectory()) throw new Error('Expected an archive directory: ' + path)
    const root = { path, dev: stats.dev, ino: stats.ino }
    return () => verify(root)
}

async function existingParent(dest) {
    let parent = dest
    while (parent !== '/') {
        try {
            await lstat(parent)
            break
        } catch (error) {
            if (error.code !== 'ENOENT') throw error
            parent = dirname(parent)
        }
    }
    return parent
}

// Compare only the inspected roots. A multi-device volume can share just one disk.
export function storageTopology(sources, destination) {
    const disks = new Map()
    const unknown = []
    for (const root of [...sources, destination]) {
        const names = new Set(root.blockDevices.map(device => device.disk))
        if (!names.size) unknown.push(root.path)
        for (const name of names) {
            if (!disks.has(name)) disks.set(name, [])
            disks.get(name).push(root.path)
        }
    }
    const shared = []
    for (const [disk, paths] of disks) {
        if (paths.length > 1) shared.push({ disk, paths })
    }
    return { shared, unknown }
}

// A filesystem type can suggest support, but only link() can confirm it for a path.
export function hardLinkSupport(filesystem) {
    if (['vfat', 'msdos', 'exfat'].includes(filesystem)) return 'unsupported'
    if (['ext2', 'ext3', 'ext4', 'xfs', 'btrfs'].includes(filesystem)) return 'expected'
    return 'unknown'
}

// Root-level advice only. Permissions and per-file boundaries still need runtime checks.
export function recommendMove(source, destination) {
    if (destination.readOnly) return 'blocked-destination'
    const support = hardLinkSupport(destination.filesystem)
    if (support === 'unsupported') return 'no-hard-links'
    if (source.readOnly) return 'blocked-source'
    if (support === 'unknown') return 'unknown'
    // A bind mount can share a device number but still reject cross-mount renames.
    if (source.mountPoint !== destination.mountPoint || source.deviceId !== destination.deviceId) {
        return 'verified-copy'
    }
    return 'local'
}

// Per-source limits share the global budget. Verification reads the destination.
export function buildStoragePlan(sources, destination, resources) {
    const concurrency = recommendConcurrency(sources, destination, resources)
    const disks = new Map(concurrency.disks.map(limit => [limit.disk, limit]))
    function limitsFor(root) {
        if (!root.blockDevices.length) return [disks.get(null)]
        return root.blockDevices.map(device => disks.get(device.disk))
    }
    const targets = limitsFor(destination)
    const verification = Math.min(...targets.map(limit => limit.verification))
    const support = hardLinkSupport(destination.filesystem)
    const blocked = destination.readOnly || support === 'unsupported'
    const planned = sources.map(source => {
        const readers = limitsFor(source)
        const copyLimit = Math.min(...readers.map(limit => limit.copying))
        const limits = {
            metadata: Math.min(...readers.map(limit => limit.metadata)),
            hashing: Math.min(...readers.map(limit => limit.hashing)),
            copying: blocked ? 0 : support === 'unknown' ? null : copyLimit,
            verification
        }
        return { ...source, move: recommendMove(source, destination), limits }
    })
    return { sources: planned, destination, topology: storageTopology(sources, destination), concurrency }
}

export async function inspectStorage(sources, dest, mounts) {
    const info = await readFile('/proc/self/mountinfo', 'utf8')
    checkMounts([...sources, dest], mounts, info)
    const parent = await existingParent(dest)
    if (!(await lstat(parent)).isDirectory()) throw new Error('Expected a directory: ' + parent)
    async function describe(path, measuredAt = path) {
        const mount = inspectMount(measuredAt, info)
        if (!mount) throw new Error('No mount point found for ' + measuredAt)
        const blockDevices = mount.filesystem === 'btrfs'
            ? await resolveBtrfsDevices(mount.mountSource)
            : [await resolveBlockDevice(mount.deviceId)].filter(Boolean)
        return {
            path, measuredAt, ...mount, hardLinks: hardLinkSupport(mount.filesystem),
            blockDevices: blockDevices ?? [], ...await inspectSpace(measuredAt)
        }
    }
    const reports = []
    for (const source of sources) reports.push(await describe(source))
    const destination = await describe(dest, parent)
    return buildStoragePlan(reports, destination)
}

function checkDestination(mount) {
    if (mount.readOnly) throw new Error('Destination mounted read-only: ' + mount.mountPoint)
    if (hardLinkSupport(mount.filesystem) === 'unsupported') {
        throw new Error('Destination requires hard links, unsupported by ' + mount.filesystem)
    }
}

export async function monitorStorage(sources, dest, mounts) {
    const plan = await inspectStorage(sources, dest, mounts)
    checkDestination(plan.destination)
    const roots = new Map()
    for (const source of sources) roots.set(source, await identify(source))
    const parent = plan.destination.measuredAt
    let destination = await identify(parent)
    return {
        plan,
        free: plan.destination.availableBytes,
        async beforeCreate() {
            const info = await readFile('/proc/self/mountinfo', 'utf8')
            checkMounts([...sources, dest], mounts, info)
            const current = inspectMount(dest, info)
            if (!current || current.deviceId !== plan.destination.deviceId ||
                current.mountPoint !== plan.destination.mountPoint) throw new Error('Destination mount changed')
            checkDestination(current)
            await verify(destination)
            for (const root of roots.values()) await verify(root)
        },
        async bindArchive() {
            await verify(destination)
            const archive = await identify(dest)
            if (archive.dev !== destination.dev) throw new Error('Destination drive changed')
            destination = archive
        },
        async check(source) {
            await verify(destination)
            if (source) await verify(roots.get(source))
        }
    }
}
