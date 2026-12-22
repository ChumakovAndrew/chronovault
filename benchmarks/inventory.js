// Run each sample in a fresh process: node --expose-gc benchmarks/inventory.js 10000 100
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveArchivePaths } from '../utils/archive.js'
import { analyzeInventory } from '../utils/inventory.js'
import { closeMetadataReader } from '../utils/readMetadata.js'
import { monitorStorage } from '../utils/storage.js'

const count = Number(process.argv[2] ?? 1000)
const unique = Number(process.argv[3] ?? 100)
assert.ok(global.gc, 'Run with --expose-gc')
assert.ok(Number.isSafeInteger(count) && count > 0, 'Expected a positive file count')
assert.ok(Number.isSafeInteger(unique) && unique > 0 && unique <= count, 'Invalid group count')

const dir = await mkdtemp(join(tmpdir(), 'inventory-memory-'))
try {
    const src = join(dir, 'source')
    await mkdir(src)
    // Equal byte lengths exercise hashing even for distinct content.
    for (let i = 0; i < count; i++) {
        const content = String(i % unique).padStart(16, '0')
        await writeFile(join(src, '2022-09-04_' + i + '.txt'), content)
    }
    const roots = await resolveArchivePaths(src, join(dir, 'archive'))
    const storage = await monitorStorage(roots.sources, roots.dest, [])
    global.gc()
    const baseline = process.memoryUsage()
    const { groups, failures } = await analyzeInventory(roots, storage)
    global.gc()
    const retained = process.memoryUsage()
    // Linux maxRSS can include a peak from before exec. VmHWM tracks this process image.
    const status = await readFile('/proc/self/status', 'utf8')
    const peak = Number(/^VmHWM:\s+(\d+)\s+kB$/m.exec(status)?.[1])
    assert.ok(peak > 0, 'Missing Linux peak RSS')
    // Keep the entire result live across GC and validate the measured workload.
    assert.deepEqual(failures, [])
    assert.equal(groups.length, unique)
    assert.equal(groups.reduce((sum, group) => sum + group.members.length, 0), count)
    assert.ok(groups.every(group => group.capture.date === '2022-09-04'))
    const mib = bytes => Number((bytes / 2 ** 20).toFixed(2))
    console.log({
        node: process.version, files: count, groups: unique,
        heapGrowthMiB: mib(retained.heapUsed - baseline.heapUsed),
        baselineRssMiB: mib(baseline.rss),
        peakProcessRssMiB: mib(peak * 1024)
    })
} finally {
    await rm(dir, { recursive: true, force: true })
    await closeMetadataReader()
}
