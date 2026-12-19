import { createInterface } from 'node:readline/promises'
import { getArgs } from './helpers/args.helper.js'
import { archive } from './utils/archive.js'
import { closeMetadataReader } from './utils/readMetadata.js'

async function main() {
    const { src, dest } = getArgs(process.argv)
    if (typeof src !== 'string' || !src.trim() || typeof dest !== 'string' || !dest.trim()) {
        throw new Error('Запуск: node main.js -src /photos -dest /archive')
    }

    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
        const answer = await rl.question('Копировать ' + src + ' → ' + dest + '? (yes/no) ')
        if (answer.trim().toLowerCase() !== 'yes') return
    } finally {
        rl.close()
    }

    const totals = await archive(src, dest)
    console.log(totals)
    if (totals.failed) process.exitCode = 1
}

try {
    await main()
} catch (error) {
    console.error(error.message)
    process.exitCode = 1
} finally {
    await closeMetadataReader()
}
