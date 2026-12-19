import { constants } from 'node:fs'
import { lstat, mkdir, open, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'

export async function syncDirectory(path) {
    const dir = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try {
        await dir.sync()
    } finally {
        await dir.close()
    }
}

export async function directory(path, mode = 0o700) {
    try {
        await mkdir(path, { mode })
    } catch (error) {
        if (error.code !== 'EEXIST') throw error
        if (!(await lstat(path)).isDirectory()) throw new Error('Небезопасный каталог ' + path)
        return path
    }
    await syncDirectory(dirname(path))
    return path
}

export async function writeNew(path, data) {
    const file = await open(path, 'wx', 0o600)
    try {
        await file.writeFile(data)
        await file.sync()
    } catch (error) {
        await unlink(path)
        throw error
    } finally {
        await file.close()
    }
}
