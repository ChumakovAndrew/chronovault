import { open } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

const usage = 'Запуск: node main.js -src /photos [-src /camera] [-sources paths.txt] -dest /archive [-dedup] [-mount /mnt/backup]'

export async function getArgs(args) {
    const sources = []
    const mounts = []
    let dest
    let dedup = false
    for (let i = 2; i < args.length; i++) {
        const option = args[i]
        if (option === '-dedup' && !dedup) {
            dedup = true
            continue
        }
        const value = args[++i]
        if (!value?.trim() || value.startsWith('-')) throw new Error(usage)
        if (option === '-dest' && !dest) dest = value
        else if (option === '-mount') mounts.push(value)
        else if (option === '-src') sources.push(value)
        else if (option === '-sources') {
            const list = await open(value)
            try {
                for await (const line of list.readLines()) {
                    if (line.trim()) sources.push(resolve(dirname(value), line.trim()))
                }
            } finally {
                await list.close()
            }
        } else throw new Error(usage)
    }
    if (!dest || !sources.length) throw new Error(usage)
    return { sources, dest, dedup, mounts }
}
