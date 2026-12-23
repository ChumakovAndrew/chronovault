import { randomUUID } from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import { constants } from 'node:fs'
import { lstat, open, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { validateJournalRecord } from './archivePaths.js'
import { directory, syncDirectory, writeNew } from './durableFiles.js'

// Preserve raw bytes, including malformed UTF-8, in the backup. Do not buffer the whole journal.
async function* scan(file, name, header, state, rewrite = false) {
    let first = true
    let lineNumber = 0
    let tail = Buffer.alloc(0)
    function valid(line) {
        lineNumber++
        if (first) {
            first = false
            if (!line.equals(header)) throw new Error('Unrecognized file ' + name)
            return true
        }
        let row
        if (isUtf8(line)) {
            try {
                row = JSON.parse(line.toString())
            } catch (error) {
                if (!(error instanceof SyntaxError)) throw error
            }
        }
        if (!row || typeof row !== 'object' || Array.isArray(row)) {
            state.invalid++
            state.onIssue?.('invalid-json', lineNumber)
            return false
        }
        validateJournalRecord(state.archiveId, row)
        if (row.status === 'moved') state.hasMoves = true
        if (state.operationId && row.operationId === state.operationId) state.logged = true
        state.visit?.(row, lineNumber)
        return true
    }

    for await (const chunk of file.createReadStream({ start: 0, autoClose: false })) {
        state.signal?.throwIfAborted()
        const data = tail.length ? Buffer.concat([tail, chunk]) : chunk
        let start = 0
        let end
        const lines = []
        while ((end = data.indexOf(10, start)) !== -1) {
            if (valid(data.subarray(start, end)) && rewrite) lines.push(data.subarray(start, end + 1))
            start = end + 1
        }
        tail = data.subarray(start)
        if (lines.length) yield Buffer.concat(lines)
    }
    if (tail.length) {
        state.unterminated = true
        state.onIssue?.('unterminated-line', lineNumber + 1)
        if (valid(tail) && rewrite) yield Buffer.concat([tail, Buffer.from('\n')])
    }
    if (first) throw new Error('Empty journal ' + name)
}

// Validate existing records without creating a journal or repairing partial writes.
export async function visitJournal(root, name, format, archiveId, visit, signal, onIssue) {
    const path = join(root, name)
    const stats = await lstat(path).catch(error => {
        if (error.code !== 'ENOENT') throw error
    })
    if (!stats) return false
    if (!stats.isFile() || stats.nlink !== 1) throw new Error('Unsafe journal')
    const input = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
        const header = Buffer.from(JSON.stringify({ format }))
        const state = { archiveId, invalid: 0, visit, signal, onIssue }
        for await (const _ of scan(input, name, header, state)) { /* read only */ }
        if (!onIssue && (state.invalid || state.unterminated)) throw new Error('Journal requires recovery: ' + name)
        return true
    } finally {
        await input.close()
    }
}

async function repair(root, file, name, header, state) {
    const recovery = await directory(join(root, '.archiver', 'recovery'))
    const backup = join(recovery, name + '.' + randomUUID() + '.bak')
    await writeNew(backup, file.createReadStream({ start: 0, autoClose: false }))
    await syncDirectory(recovery)
    const temporary = join(recovery, randomUUID() + '.part')
    await writeNew(temporary, scan(file, name, header, { ...state }, true))
    await rename(temporary, join(root, name))
    await syncDirectory(root)
    await syncDirectory(recovery)
    console.warn('Recovered ' + name + '. Corrupt lines: ' + state.invalid + '. Backup: ' + backup)
}

// Must run under the archive lock before the duplicate index reads either journal.
export async function openJournal(root, name, format, archiveId, operationId) {
    const path = join(root, name)
    const header = Buffer.from(JSON.stringify({ format }))
    try {
        await writeNew(path, Buffer.concat([header, Buffer.from('\n')]))
        await syncDirectory(root)
    } catch (error) {
        if (error.code !== 'EEXIST') throw error
    }
    const stats = await lstat(path)
    if (!stats.isFile() || stats.nlink !== 1) throw new Error('Unsafe journal')
    const state = { archiveId, operationId, invalid: 0, unterminated: false, logged: false }
    const input = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
        for await (const _ of scan(input, name, header, state)) { /* validation only */ }
        if (state.invalid || state.unterminated) await repair(root, input, name, header, state)
    } finally {
        await input.close()
    }
    const file = await open(path, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW)
    return { file, logged: state.logged, hasMoves: Boolean(state.hasMoves) }
}
