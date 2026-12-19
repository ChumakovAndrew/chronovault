import { createInterface } from 'node:readline/promises'
import { createProgress } from './utils/progress.js'
import { getArgs } from './helpers/args.helper.js'
import { archive } from './utils/archive.js'
import { closeMetadataReader } from './utils/readMetadata.js'

const stop = new AbortController()
const progress = createProgress()
function interrupt(signal) {
    if (stop.signal.aborted) return
    progress?.clear()
    process.exitCode = signal === 'SIGINT' ? 130 : 143
    console.error('Остановка после текущей операции. Дождитесь закрытия журналов.')
    stop.abort()
}
process.on('SIGINT', interrupt)
process.on('SIGTERM', interrupt)

async function confirm({ sources, dest, omitted, dedup, free }) {
    console.log('Источники (' + sources.length + ')')
    for (const source of sources) console.log('  ' + source)
    console.log('Доступно на диске назначения (байт):', String(free))
    if (omitted) console.log('Исключено повторных и вложенных путей:', omitted)
    if (dedup) console.log('Дубликаты будут скопированы в duplicates/')
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    rl.on('SIGINT', () => interrupt('SIGINT'))
    try {
        const answer = await rl.question('Копировать в ' + dest + '? (yes/no) ', { signal: stop.signal })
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
