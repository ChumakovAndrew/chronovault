#!/usr/bin/env node
import pkg from './package.json' with { type: 'json' }
import { createInterface } from 'node:readline/promises'
import { bytes, createProgress } from './utils/progress.js'
import { getArgs, help } from './helpers/args.helper.js'
import { archive, resolveArchivePaths } from './utils/archive.js'
import { inspectStorage } from './utils/storage.js'
import { closeMetadataReader } from './utils/readMetadata.js'
import { auditIntegrity } from './utils/auditIntegrity.js'
import { label, printVerification } from './utils/verificationReport.js'
import { readPendingOperation } from './utils/recovery.js'
import { auditArchive } from './utils/archiveAudit.js'
import { printAudit } from './utils/auditReport.js'
import { previewReorganization } from './utils/organizePlan.js'
import { printReorganization } from './utils/organizeReport.js'
import { relocateArchive } from './utils/relocateArchive.js'

function printStorage(label, report) {
    console.log(label + ':', report.path)
    if (report.measuredAt !== report.path) console.log('  Measured at:', report.measuredAt)
    console.log('  Mount point:', report.mountPoint)
    console.log('  Filesystem:', report.filesystem)
    console.log('  Hard links (by filesystem type):', report.hardLinks)
    console.log('  Device ID:', report.deviceId)
    const devices = report.blockDevices.map(device => device.name)
    const disks = new Map(report.blockDevices.map(device => [device.disk, device]))
    function diskValues(field) {
        return [...disks].map(([disk, device]) =>
            disks.size > 1 ? disk + ' (' + device[field] + ')' : device[field]
        ).join(', ') || 'unknown'
    }
    console.log('  Block device:', devices.join(', ') || 'unknown')
    console.log('  Backing disk:', [...disks.keys()].join(', ') || 'unknown')
    console.log('  Disk type:', diskValues('type'))
    console.log('  Transport:', diskValues('transport'))
    console.log('  Mount mode:', report.readOnly ? 'read-only' : 'read-write')
    console.log('  Total:', bytes(Number(report.totalBytes)))
    console.log('  Used:', bytes(Number(report.usedBytes)))
    console.log('  Available:', bytes(Number(report.availableBytes)))
}

const moveAdvice = {
    'blocked-destination': 'Unavailable (destination mounted read-only)',
    'no-hard-links': 'Unavailable (destination lacks hard links)',
    'blocked-source': 'Move unavailable (source mounted read-only)',
    unknown: 'Unknown (destination capabilities unconfirmed)',
    'verified-copy': 'Copy and verify (different mounts or filesystems)',
    local: 'Local move candidate (same mount, check each file)'
}

function printStageLimits(label, { metadata, hashing, copying, verification }) {
    console.log('  ' + label + ':', 'metadata', metadata, '| hashing', hashing,
        '| copying', copying ?? 'unknown', '| verification', verification)
}

function printConcurrency({ cpus, memoryBytes, maxTasks, maxCopies, disks }) {
    console.log('Available CPU parallelism:', cpus)
    console.log('Available memory:', bytes(memoryBytes))
    console.log('Suggested limits across all disks: tasks', maxTasks, '| copies', maxCopies)
    console.log('Suggested concurrent tasks per disk (one stage at a time):')
    for (const limits of disks) printStageLimits(limits.disk ?? 'Unknown storage', limits)
}

function printStoragePlan({ sources, concurrency }) {
    console.log('Storage plan (recommendations only):')
    sources.forEach(({ move, limits }, i) => {
        printStageLimits('Source ' + (i + 1), limits)
        console.log('    Move recommendation:', moveAdvice[move])
    })
    console.log('Hardware limits before destination checks:')
    printConcurrency(concurrency)
}

function printTopology({ sources, destination, topology }) {
    const labels = new Map(sources.map((source, i) => [source.path, 'Source ' + (i + 1)]))
    labels.set(destination.path, 'Destination')
    const describe = paths => paths.map(path => labels.get(path)).join(', ')
    console.log('Shared backing disks:')
    for (const { disk, paths } of topology.shared) {
        console.log('  ' + disk + ':', describe(paths))
        if (paths.includes(destination.path)) {
            console.log('  Warning: The archive shares this disk with source data. Keep a separate backup.')
        }
    }
    if (topology.unknown.length) console.log('  Unknown backing disk for:', describe(topology.unknown))
    else if (!topology.shared.length) console.log('  None detected')
}

async function run() {
    const organizing = process.argv.includes('--organize', 2) || process.argv.includes('--dry-run', 2)
    const auditing = process.argv.includes('--audit', 2) || organizing
    const verifying = auditing || process.argv.includes('--verify', 2)
    const stop = new AbortController()
    const progress = createProgress()
    function interrupt(signal) {
        if (stop.signal.aborted) return
        progress?.clear()
        process.exitCode = signal === 'SIGINT' ? 130 : 143
        if (organizing) console.error('Stopping reorganization. Wait for any active operation to finish.')
        else if (verifying) console.error(auditing ? 'Audit interrupted.' : 'Verification interrupted.')
        else console.error('Stopping after the current operation. Wait for the journals to close.')
        stop.abort()
    }
    process.on('SIGINT', interrupt)
    process.on('SIGTERM', interrupt)

    async function askYes(prompt) {
        stop.signal.throwIfAborted()
        const rl = createInterface({ input: process.stdin, output: process.stdout })
        rl.on('SIGINT', () => interrupt('SIGINT'))
        try {
            const closed = new Promise(resolve => rl.once('close', () => resolve('')))
            const answer = await Promise.race([rl.question(prompt, { signal: stop.signal }), closed])
            stop.signal.throwIfAborted()
            return answer.trim().toLowerCase() === 'yes'
        } finally {
            rl.close()
        }
    }

    async function confirm({ sources, dest, omitted, dedup, free, plan }) {
        console.log('Sources (' + sources.length + ')')
        plan.sources.forEach((source, i) => console.log('  Source ' + (i + 1) + ':', source.path))
        console.log('Destination filesystem:', plan.destination.filesystem, 'at', plan.destination.mountPoint)
        console.log('Free space at destination (bytes):', String(free))
        if (plan.destination.hardLinks === 'unknown') {
            console.log('Warning: Hard link support is unconfirmed. Copying may fail.')
        }
        printTopology(plan)
        console.log('Import mode: sequential copy with SHA-256 verification. Originals stay in place.')
        if (omitted) console.log('Skipped duplicate and nested paths:', omitted)
        if (dedup) console.log('Duplicates will be copied to duplicates/')
        return askYes('Copy to ' + dest + '? (yes/no) ')
    }

    async function organizeArchive(dest, dryRun) {
        const options = { signal: stop.signal }
        console.log(dryRun ? 'Previewing archive reorganization (dry run)...' : 'Preparing archive reorganization...')
        const plan = await previewReorganization(dest, options)
        stop.signal.throwIfAborted()
        process.exitCode = printReorganization(plan, dryRun ? 'dry-run' : 'preview')
        if (dryRun) return
        if (plan.integrity.pending) {
            const { root, journals } = plan.integrity
            const pending = await readPendingOperation(root, journals.archiveId)
            if (!pending) throw new Error('Pending operation changed. Generate a new plan')
            if (pending.status !== 'moved') throw new Error('An import is pending. Resume the import first.')
            console.log('Interrupted move:', label(pending.previousTarget), '->', label(pending.target))
            if (await askYes('Reconcile this interrupted move only? (yes/no) ')) {
                await relocateArchive(plan, { ...options, recoveryId: pending.operationId })
                console.log('Relocation reconciled. Run --organize again for a fresh plan.')
            } else console.log('Recovery cancelled. No files were changed.')
            return
        }
        if (process.exitCode === 2) {
            console.error('Verification incomplete. No moves applied.')
            return
        }
        const count = plan.operations.filter(item => item.action === 'move').length
        if (!count) {
            console.log('No moves to apply.')
            return
        }
        if (!await askYes('Apply ' + count + ' planned move(s) to this archive? (yes/no) ')) {
            console.log('Reorganization cancelled. No files were changed.')
            return
        }
        await relocateArchive(plan, {
            ...options,
            async afterMoves(moved) {
                console.log('Moves completed:', moved)
                console.log('Rechecking the entire archive (SHA-256, journals and folders)...')
                const remaining = await previewReorganization(dest, options)
                stop.signal.throwIfAborted()
                if (remaining.integrity.journals.archiveId !== plan.integrity.journals.archiveId) {
                    throw new Error('Archive identity changed during final check')
                }
                process.exitCode = printReorganization(remaining, 'final')
            }
        })
    }

    try {
        const { sources, dest, dedup, mounts, inspect, verify, audit, organize, dryRun } = await getArgs(process.argv)
        if (organize) {
            return await organizeArchive(dest, dryRun)
        }
        if (audit) {
            console.log('Auditing SHA-256 checksums, duplicates, capture dates and folders...')
            const result = await auditArchive(dest, { signal: stop.signal })
            if (!stop.signal.aborted) process.exitCode = printAudit(result)
            return
        }
        if (verify) {
            console.log('Verifying archive files with SHA-256...')
            const result = await auditIntegrity(dest, { signal: stop.signal })
            if (!stop.signal.aborted) process.exitCode = printVerification(result)
            return
        }
        if (inspect) {
            const paths = await resolveArchivePaths(sources, dest)
            if (paths.failures.length) {
                for (const failure of paths.failures) console.error(failure.source, failure.error)
                process.exitCode = 1
                return
            }
            const report = await inspectStorage(paths.sources, paths.dest, mounts)
            report.sources.forEach((source, i) => printStorage('Source ' + (i + 1), source))
            if (paths.omitted) console.log('Skipped duplicate and nested paths:', paths.omitted)
            printStorage('Destination', report.destination)
            printTopology(report)
            printStoragePlan(report)
            return
        }
        const totals = await archive(sources, dest, confirm, { dedup, mounts, signal: stop.signal, progress })
            .finally(() => progress?.stop())
        if (totals) {
            console.log(totals)
            if (!stop.signal.aborted && totals.failed) process.exitCode = 1
        }
    } catch (error) {
        if (!stop.signal.aborted || error.name !== 'AbortError') {
            console.error(error.message)
            if (!stop.signal.aborted) process.exitCode = verifying ? 2 : 1
        }
    } finally {
        await closeMetadataReader()
    }
}

if (process.argv.length === 3 && ['--help', '--version'].includes(process.argv[2])) {
    console.log(process.argv[2] === '--help' ? help : pkg.version)
} else {
    await run()
}
