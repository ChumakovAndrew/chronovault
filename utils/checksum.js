import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'

export async function checksum(path) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
        const hash = createHash('sha256')
        for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk)
        return hash.digest('hex')
    } finally {
        await file.close()
    }
}
