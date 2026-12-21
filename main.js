#!/usr/bin/env node
import pkg from './package.json' with { type: 'json' }
import { createInterface } from 'node:readline/promises'
import { createProgress } from './utils/progress.js'
import { getArgs, help } from './helpers/args.helper.js'
import { archive } from './utils/archive.js'
import { closeMetadataReader } from './utils/readMetadata.js'

if (process.argv.length === 3 && ['--help', '--version'].includes(process.argv[2])) {
    console.log(process.argv[2] === '--help' ? help : pkg.version)
} else {
    await run()
}

async function run() {
    const stop = new AbortController()
    const progress = createProgress()
    function interrupt(signal) {
        if (stop.signal.aborted) return
        progress?.clear()
        process.exitCode = signal === 'SIGINT' ? 130 : 143
        console.error('Stopping after the current operation. Wait for the journals to close.')
        stop.abort()
    }
    process.on('SIGINT', interrupt)
    process.on('SIGTERM', interrupt)

    async function confirm({ sources, dest, omitted, dedup, free }) {
        console.log('Sources (' + sources.length + ')')
        for (const source of sources) console.log('  ' + source)
        console.log('Free space at destination (bytes):', String(free))
        if (omitted) console.log('Skipped duplicate and nested paths:', omitted)
        if (dedup) console.log('Duplicates will be copied to duplicates/')
        const rl = createInterface({ input: process.stdin, output: process.stdout })
        rl.on('SIGINT', () => interrupt('SIGINT'))
        try {
            const answer = await rl.question('Copy to ' + dest + '? (yes/no) ', { signal: stop.signal })
            return answer.trim().toLowerCase() === 'yes'
        } finally {
            rl.close()
        }
    }

    try {
        const { sources, dest, dedup, mounts } = await getArgs(process.argv)
        const totals = await archive(sources, dest, confirm, { dedup, mounts, signal: stop.signal, progress })
            .finally(() => progress?.stop())
        if (totals) {
            console.log(totals)
            if (!stop.signal.aborted && totals.failed) process.exitCode = 1
        }
    } catch (error) {
        if (!stop.signal.aborted || error.name !== 'AbortError') {
            console.error(error.message)
            process.exitCode = 1
        }
    } finally {
        await closeMetadataReader()
    }
}
