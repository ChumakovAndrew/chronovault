import { open } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

const usage = 'Запуск: node main.js -src /photos [-src /camera] [-sources paths.txt] -dest /archive'

export async function getArgs(args) {
    const sources = []
    let dest
    for (let i = 2; i < args.length; i += 2) {
        const option = args[i]
        const value = args[i + 1]
        if (!value?.trim() || value.startsWith('-')) throw new Error(usage)
        if (option === '-dest' && !dest) dest = value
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
    return { sources, dest }
}
