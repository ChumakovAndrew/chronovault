import { createInterface } from 'node:readline/promises'
import { getArgs } from './helpers/args.helper.js'
import { archive } from './utils/archive.js'
import { closeMetadataReader } from './utils/readMetadata.js'

async function confirm({ sources, dest, omitted, dedup }) {
    console.log('Источники (' + sources.length + ')')
    for (const source of sources) console.log('  ' + source)
    if (omitted) console.log('Исключено повторных и вложенных путей:', omitted)
    if (dedup) console.log('Дубликаты будут скопированы в duplicates/')
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
        const answer = await rl.question('Копировать в ' + dest + '? (yes/no) ')
        return answer.trim().toLowerCase() === 'yes'
    } finally {
        rl.close()
    }
}

try {
    const { sources, dest, dedup } = await getArgs(process.argv)
    const totals = await archive(sources, dest, confirm, { dedup })
    if (totals) {
        console.log(totals)
        if (totals.failed) process.exitCode = 1
    }
} catch (error) {
    console.error(error.message)
    process.exitCode = 1
} finally {
    await closeMetadataReader()
}
