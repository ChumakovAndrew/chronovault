import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getArgs } from '../helpers/args.helper.js'
import { archive } from '../utils/archive.js'
import { closeMetadataReader } from '../utils/readMetadata.js'
import {
    checkMounts, availableBytes, findMountPoint, inspectMount, inspectSpace, storageTopology, recommendMove,
    hardLinkSupport, buildStoragePlan
} from '../utils/storage.js'

test('storage plan combines source reads, destination verification and shared copy limits', () => {
    const host = { cpus: 8, memoryBytes: 8 * 1024 ** 3 }
    const fast = { disk: 'nvme0n1', type: 'NVMe', transport: 'PCIe' }
    const slow = { disk: 'sdb', type: 'HDD', transport: 'SATA' }
    const source = { path: '/a', mountPoint: '/a', filesystem: 'ext4', blockDevices: [fast] }
    const second = { ...source, path: '/b', mountPoint: '/b', blockDevices: [slow], readOnly: true }
    const dest = { path: '/out', mountPoint: '/out', filesystem: 'ext4',
        blockDevices: [{ disk: 'sda', type: 'SSD', transport: 'SATA' }] }
    const plan = buildStoragePlan([source, second], dest, host)
    assert.equal(plan.sources[0].move, 'verified-copy')
    assert.equal(plan.sources[1].move, 'blocked-source')
    assert.equal(plan.concurrency.maxCopies, 2)
    assert.deepEqual(plan.sources.map(item => item.limits), [
        { metadata: 4, hashing: 4, copying: 2, verification: 2 },
        { metadata: 1, hashing: 1, copying: 1, verification: 2 }
    ])
    const mixed = buildStoragePlan([{ ...source, blockDevices: [fast, slow] }], dest, host)
    assert.equal(mixed.sources[0].limits.copying, 1)
    assert.equal(mixed.sources[0].limits.hashing, 1)
})

test('storage plan distinguishes blocked writes from unconfirmed support', () => {
    const source = { path: '/src', blockDevices: [] }
    for (const [filesystem, readOnly, expected] of [
        ['ext4', true, 0], ['exfat', false, 0], ['fuseblk', false, null], ['ext4', false, 1]
    ]) {
        const dest = { path: '/dest', filesystem, readOnly, blockDevices: [] }
        assert.equal(buildStoragePlan([source], dest).sources[0].limits.copying, expected)
    }
})

test('hard link estimates distinguish known limitations from unverified filesystems', () => {
    for (const fs of ['ext2', 'ext3', 'ext4', 'xfs', 'btrfs']) assert.equal(hardLinkSupport(fs), 'expected')
    for (const fs of ['vfat', 'msdos', 'exfat']) assert.equal(hardLinkSupport(fs), 'unsupported')
    for (const fs of ['fuseblk', 'nfs4', 'cifs']) assert.equal(hardLinkSupport(fs), 'unknown')
})

test('move advice distinguishes mount boundaries from shared hardware', () => {
    const root = { filesystem: 'ext4', mountPoint: '/', deviceId: '8:1', readOnly: false }
    assert.equal(recommendMove(root, { ...root }), 'local')
    assert.equal(recommendMove(root, { ...root, mountPoint: '/bind' }), 'verified-copy')
    assert.equal(recommendMove(root, { ...root, mountPoint: '/data', deviceId: '8:2' }), 'verified-copy')
    const home = { ...root, filesystem: 'btrfs', deviceId: '0:33', mountPoint: '/home' }
    assert.equal(recommendMove(home, { ...home, mountPoint: '/' }), 'verified-copy')
})

test('move advice respects read-only mounts and uncertain destination capabilities', () => {
    const root = { filesystem: 'xfs', mountPoint: '/', deviceId: '8:1', readOnly: false }
    const ro = { ...root, mountPoint: '/usb', readOnly: true }
    assert.equal(recommendMove(ro, root), 'blocked-source')
    assert.equal(recommendMove(root, ro), 'blocked-destination')
    assert.equal(recommendMove(ro, ro), 'blocked-destination')
    for (const filesystem of ['vfat', 'msdos', 'exfat']) {
        assert.equal(recommendMove(root, { ...root, filesystem }), 'no-hard-links')
    }
    assert.equal(recommendMove(root, { ...root, filesystem: 'fuseblk' }), 'unknown')
    assert.equal(recommendMove(ro, { ...root, filesystem: 'fuseblk' }), 'blocked-source')
    assert.equal(recommendMove({ ...root, mountPoint: '/usb', filesystem: 'exfat' }, root), 'verified-copy')
})

test('groups shared disks across partitions and partially overlapping volumes', () => {
    const sources = [
        { path: '/a', blockDevices: [{ name: 'sda1', disk: 'sda' }, { name: 'sda2', disk: 'sda' }] },
        { path: '/b', blockDevices: [{ name: 'sda3', disk: 'sda' }, { name: 'sdb1', disk: 'sdb' }] },
        { path: '/c', blockDevices: [] }
    ]
    const dest = { path: '/archive', blockDevices: [{ disk: 'sdb' }, { disk: 'sdc' }] }
    assert.deepEqual(storageTopology(sources, dest), {
        shared: [{ disk: 'sda', paths: ['/a', '/b'] }, { disk: 'sdb', paths: ['/b', '/archive'] }],
        unknown: ['/c']
    })
    assert.deepEqual(storageTopology([sources[0]], dest), { shared: [], unknown: [] })
    assert.deepEqual(storageTopology([sources[2]], { path: '/archive', blockDevices: [] }), {
        shared: [], unknown: ['/c', '/archive']
    })
})

test('mount inspection respects both mount and superblock options', () => {
    const info = [
        '1 0 8:1 / / rw,relatime - ext4 /dev/a rw,errors=remount-ro',
        '2 1 0:33 /photos /my\\040photos ro,nosuid shared:1 master:2 - btrfs /dev/b rw,ssd',
        '3 1 0:45 / /net rw - nfs4 host:/photos ro,vers=4'
    ].join('\n')
    assert.deepEqual(inspectMount('/home', info), {
        mountPoint: '/', deviceId: '8:1', filesystem: 'ext4', mountSource: '/dev/a', readOnly: false
    })
    assert.deepEqual(inspectMount('/my photos/DCIM', info), {
        mountPoint: '/my photos', deviceId: '0:33', filesystem: 'btrfs', mountSource: '/dev/b', readOnly: true
    })
    assert.equal(inspectMount('/net', info).readOnly, true)
    assert.equal(inspectMount('/', ''), undefined)
})

test('mount inspection refuses ambiguous or incomplete attributes', () => {
    const root = '1 0 8:1 / / rw - ext4 /dev/a rw'
    assert.throws(() => inspectMount('/', root + '\n2 1 8:2 / / ro - ext4 /dev/b rw'), /Ambiguous/)
    assert.throws(() => inspectMount('/', '1 0 8:1 / / rw - ext4 /dev/a'), /Invalid mountinfo/)
    assert.throws(() => inspectMount('/', '1 0 8:1 / / rw - ext4 /dev/a unknown'), /Invalid mount mode/)
})

test('finds the deepest mount by path component regardless of mountinfo order', () => {
    const info = [
        '3 2 8:3 / /mnt/disk/my\\040photos rw - ext4 /dev/c rw',
        '1 0 8:1 / / rw - ext4 /dev/a rw',
        '2 1 8:2 / /mnt/disk rw - ext4 /dev/b rw'
    ].join('\n')
    assert.equal(findMountPoint('/mnt/disk/my photos/DCIM', info), '/mnt/disk/my photos')
    assert.equal(findMountPoint('/mnt/disk', info), '/mnt/disk')
    assert.equal(findMountPoint('/mnt/disk2/archive', info), '/')
    assert.equal(findMountPoint('/', info), '/')
    assert.equal(findMountPoint('/mnt/disk', ''), undefined)
    assert.throws(() => checkMounts(['/mnt/disk2/archive'], [], info), /No mount point/)
})

after(closeMetadataReader)

async function setup(t) {
    const root = await mkdtemp(join(tmpdir(), 'archiver-storage-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const src = join(root, 'src')
    await mkdir(src)
    return { root, src, dest: join(root, 'dest') }
}

test('mountinfo matches whole path components, escaped paths and multiple required disks', async () => {
    const info = '1 0 8:1 / / rw - ext4 /dev/a rw\n2 1 8:2 / /mnt/disk rw - ext4 /dev/b rw\n3 1 8:3 / /usb/my\\040photos rw - ext4 /dev/c rw\n'
    const args = await getArgs(['node', 'main.js', '-mount', '/usb/my photos', '-src', '/usb/my photos/DCIM',
        '-dest', '/mnt/disk/archive', '-mount', '/mnt/disk'])
    assert.deepEqual(args.mounts, ['/usb/my photos', '/mnt/disk'])
    checkMounts([...args.sources, args.dest], args.mounts, info)
    for (const path of ['/mnt/disk2', '/media/user/photos', '/run/media/me/archive']) {
        assert.throws(() => checkMounts([path], [], info), /mount point/)
    }
    assert.throws(() => checkMounts([args.dest], ['/mnt/disk/archive'], info), /not mounted/)
    assert.throws(() => checkMounts([args.dest], ['/usb/my photos'], info), /source or archive/)
})

function inspectCli(src, dest, ...args) {
    return spawnSync(process.execPath, ['main.js', '--inspect', '-src', src, '-dest', dest, ...args],
        { encoding: 'utf8', input: 'yes\n', timeout: 15000 })
}

test('--inspect reports sources and the existing destination ancestor without creating an archive', async t => {
    const { src, dest, root } = await setup(t)
    const list = join(root, 'list')
    await mkdir(join(root, 'my photos'))
    await writeFile(list, 'my photos\n')
    const result = inspectCli(src, join(dest, 'nested'), '-sources', list)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /Source 1: .*src\n/)
    assert.match(result.stdout, /Source 2: .*my photos\n/)
    assert.equal(result.stdout.match(/Move recommendation: (?!undefined).+/g)?.length, 2)
    assert.match(result.stdout, /Storage plan \(recommendations only\):\n  Source 1: metadata/)
    assert.match(result.stdout, /Source 2: metadata \d+ \| hashing \d+ \| copying (\d+|unknown) \| verification \d+/)
    assert.equal(result.stdout.match(/Hard links \(by filesystem type\): (expected|unsupported|unknown)\n/g)?.length, 3)
    assert.match(result.stdout, /Destination: .*dest\/nested\n/)
    assert.ok(result.stdout.includes('Measured at: ' + root + '\n'))
    assert.match(result.stdout, /Shared backing disks:\n  .*Source 1, Source 2, Destination/)
    assert.match(result.stdout, /Suggested limits across all disks: tasks \d+ \| copies 1\n/)
    assert.match(result.stdout, /Suggested concurrent tasks per disk .*\n  .+: metadata \d+ \| hashing \d+ \| copying \d+ \| verification \d+/)
    if (result.stdout.includes('Unknown backing disk for:')) {
        assert.doesNotMatch(result.stdout, /None detected|Warning:/)
    } else {
        assert.match(result.stdout, /Warning: The archive shares this disk/)
    }
    for (const label of ['Mount point', 'Filesystem', 'Device ID', 'Block device', 'Backing disk',
        'Disk type', 'Transport', 'Mount mode', 'Total', 'Used', 'Available']) {
        assert.equal(result.stdout.split('  ' + label + ': ').length, 4)
    }
    assert.doesNotMatch(result.stdout, /yes\/no/)
    await assert.rejects(stat(dest), { code: 'ENOENT' })
})

test('--inspect leaves existing files and malformed journals alone', async t => {
    const { src, dest } = await setup(t)
    await mkdir(dest)
    await writeFile(join(src, 'photo'), 'original')
    const manifest = join(dest, 'manifest.jsonl')
    await writeFile(manifest, 'incomplete')
    const result = inspectCli(src, dest)
    assert.equal(result.status, 0, result.stderr)
    assert.doesNotMatch(result.stdout, /Measured at:|yes\/no/)
    assert.deepEqual(await readdir(dest), ['manifest.jsonl'])
    assert.equal(await readFile(manifest, 'utf8'), 'incomplete')
    assert.equal(await readFile(join(src, 'photo'), 'utf8'), 'original')
})

test('--inspect rejects missing sources, unmounted paths and incompatible options', async t => {
    const { root, src, dest } = await setup(t)
    for (const [args, error] of [
        [['-src', join(root, 'missing')], /missing/],
        [['-mount', root], /not mounted/],
        [['-dedup'], /Usage/],
        [['--inspect'], /Usage/]
    ]) {
        const result = inspectCli(src, dest, ...args)
        assert.equal(result.status, 1)
        assert.match(result.stderr, error)
    }
    await assert.rejects(stat(dest), { code: 'ENOENT' })
})

function preflight(src, dest, info, input = 'no\n') {
    const script = `
        import fs from 'node:fs/promises'
        import { syncBuiltinESMExports } from 'node:module'
        const read = fs.readFile
        const real = fs.realpath
        const snapshots = JSON.parse(process.env.MOUNTS)
        fs.readFile = async (path, ...args) => path === '/proc/self/mountinfo'
            ? snapshots.length > 1 ? snapshots.shift() : snapshots[0]
            : read(path, ...args)
        fs.realpath = async (path, ...args) => {
            if (String(path).startsWith('/sys/')) throw Object.assign(new Error('No sysfs'), { code: 'ENOENT' })
            return real(path, ...args)
        }
        syncBuiltinESMExports()
        await import('./main.js')
    `
    return spawnSync(process.execPath, ['--input-type=module', '-e', script, 'main.js', '-src', src, '-dest', dest],
        { input, encoding: 'utf8', timeout: 15000, env: { ...process.env, MOUNTS: JSON.stringify(info) } })
}

test('normal import explains storage before confirmation even without sysfs and leaves no files on decline', async t => {
    const { src, dest } = await setup(t)
    const result = preflight(src, dest, ['1 0 8:1 / / rw - fuseblk /dev/a rw'])
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /Destination filesystem: fuseblk[\s\S]*Hard link support is unconfirmed/)
    assert.match(result.stdout, /Unknown backing disk for: Source 1, Destination[\s\S]*sequential copy[\s\S]*yes\/no/)
    await assert.rejects(stat(dest), { code: 'ENOENT' })
})

test('incompatible mounts stop import before prompting and are rechecked after confirmation', async t => {
    const { src, dest } = await setup(t)
    const writable = '1 0 8:1 / / rw - ext4 /dev/a rw'
    const readOnly = '1 0 8:1 / / ro - ext4 /dev/a rw'
    for (const [mount, message] of [[readOnly, /read-only/], ['1 0 8:1 / / rw - exfat /dev/a rw', /hard links/]]) {
        const result = preflight(src, dest, [mount], 'yes\n')
        assert.equal(result.status, 1)
        assert.match(result.stderr, message)
        assert.doesNotMatch(result.stdout, /yes\/no/)
    }
    const changed = preflight(src, dest, [writable, readOnly], 'yes\n')
    assert.equal(changed.status, 1)
    assert.match(changed.stdout, /yes\/no/)
    assert.match(changed.stderr, /read-only/)
    await assert.rejects(stat(dest), { code: 'ENOENT' })
})

test('a new mount under the inspected parent stops import before directory creation', async t => {
    const { src, dest } = await setup(t)
    const initial = '1 0 8:1 / / rw - ext4 /dev/a rw'
    const changed = initial + '\n2 1 8:2 / ' + dest + ' rw - ext4 /dev/b rw'
    const result = preflight(src, join(dest, 'nested'), [initial, changed], 'yes\n')
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Destination mount changed/)
    await assert.rejects(stat(dest), { code: 'ENOENT' })
})

test('unmounted custom path stops CLI before confirmation or archive creation', async t => {
    const { src, dest, root } = await setup(t)
    const result = spawnSync(process.execPath, ['main.js', '-src', src, '-dest', dest, '-mount', root],
        { encoding: 'utf8', input: 'yes\n', timeout: 15000 })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /not mounted/)
    assert.doesNotMatch(result.stdout, /Copy/)
    await assert.rejects(stat(dest), { code: 'ENOENT' })
})

for (const role of ['src', 'dest']) {
    test('rejects replaced ' + role + ' during confirmation', async t => {
        const paths = await setup(t)
        const { src, dest } = paths
        await mkdir(dest)
        await assert.rejects(archive(src, dest, async ({ free }) => {
            assert.equal(typeof free, 'bigint')
            await rename(paths[role], paths[role] + '-old')
            await mkdir(paths[role])
            return true
        }), { code: 'ESTALE' })
        assert.deepEqual(await readdir(dest), [])
    })
}

test('checks bytes available to the current user with bigint precision', async t => {
    const { root } = await setup(t)
    const space = await inspectSpace(root)
    assert.equal(typeof space.totalBytes, 'bigint')
    assert.equal(typeof space.usedBytes, 'bigint')
    assert.equal(typeof space.availableBytes, 'bigint')
    await assert.rejects(availableBytes(root, 2n ** 80n), { code: 'ENOSPC' })
})

test('reserved blocks are neither used nor available for copying', () => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import fs from 'node:fs/promises'
        import { syncBuiltinESMExports } from 'node:module'
        import assert from 'node:assert/strict'
        import { inspectSpace, availableBytes } from './utils/storage.js'
        fs.statfs = async () => ({ blocks: 2n ** 54n + 1n, bfree: 3n, bavail: 1n, bsize: 4096n })
        syncBuiltinESMExports()
        assert.deepEqual(await inspectSpace('/'), {
            totalBytes: (2n ** 54n + 1n) * 4096n,
            usedBytes: (2n ** 54n - 2n) * 4096n,
            availableBytes: 4096n
        })
        assert.equal(await availableBytes('/', 4096n), 4096n)
        await assert.rejects(availableBytes('/', 4097n), { code: 'ENOSPC' })
    `], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
})

// Fault injection is isolated to the CLI child. No real volume is filled or unmounted.
function run(src, dest, mode) {
    const script = `
        import fs from 'node:fs/promises'
        import { syncBuiltinESMExports } from 'node:module'
        const mode = process.env.FAULT
        const handle = await fs.open('package.json')
        const proto = Object.getPrototypeOf(handle)
        await handle.close()
        const write = proto.writeFile
        let count = 0
        proto.writeFile = async function(data, ...args) {
            if (Buffer.isBuffer(data) && data.toString() === 'payload' && ++count === 2) {
                if (mode === 'replace') {
                    const dest = process.argv.at(-1)
                    await fs.rename(dest, dest + '-old')
                    await fs.mkdir(dest)
                } else if (mode) {
                    throw Object.assign(new Error(mode), { code: mode })
                }
            }
            return write.call(this, data, ...args)
        }
        if (mode === 'low') {
            fs.statfs = async () => ({ blocks: 100n, bfree: 0n, bavail: 0n, bsize: 4096n })
            syncBuiltinESMExports()
        }
        await import('./main.js')
    `
    return spawnSync(process.execPath, ['--input-type=module', '-e', script, 'main.js', '-src', src, '-dest', dest],
        { input: 'yes\n', encoding: 'utf8', timeout: 20000, env: { ...process.env, FAULT: mode } })
}

for (const mode of ['ENOSPC', 'EIO', 'ENODEV', 'replace']) {
    test(mode + ' stops the batch, keeping the first copy and the sources', async t => {
        const { src, dest } = await setup(t)
        for (const name of ['a', 'b', 'c']) await writeFile(join(src, name), 'payload')
        const result = run(src, dest, mode)
        assert.equal(result.status, 1, result.stderr)
        assert.match(result.stderr, mode === 'replace' ? /drive disconnected/ : new RegExp(mode))
        const original = mode === 'replace' ? dest + '-old' : dest
        if (mode === 'replace') assert.deepEqual(await readdir(dest), [])
        const copies = await readdir(join(original, 'unknown'))
        assert.equal(copies.length, 1)
        assert.equal(await readFile(join(original, 'unknown', copies[0]), 'utf8'), 'payload')
        assert.equal((await readdir(src)).length, 3)
        if (mode === 'ENOSPC') {
            const retry = await archive(src, dest)
            assert.equal(retry.copied, 2)
            assert.equal(retry.skipped, 1)
        }
    })
}

test('zero available bytes allows a skip but blocks a new copy before writing it', async t => {
    const { src, dest } = await setup(t)
    await writeFile(join(src, 'a'), 'payload')
    await archive(src, dest)
    const repeat = run(src, dest, 'low')
    assert.equal(repeat.status, 0, repeat.stderr)
    assert.match(repeat.stdout, /skipped: 1/)
    await writeFile(join(src, 'b'), 'payload')
    const result = run(src, dest, 'low')
    assert.equal(result.status, 1)
    assert.match(result.stderr, /ENOSPC.*7 bytes/)
    assert.deepEqual(await readdir(join(dest, 'unknown')), ['a'])
    assert.deepEqual(await readdir(join(dest, '.archiver', 'temporary')), [])
})
