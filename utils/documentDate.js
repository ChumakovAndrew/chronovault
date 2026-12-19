import { execFile } from 'node:child_process'
import { extname, resolve } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const options = { timeout: 10000, maxBuffer: 1024 * 1024 }
const office = /^\.(?:doc[xm]|dot[xm]|xls[xmb]|xlt[xm]|ppt[xm]|pps[xm]|pot[xm])$/i

export function documentTag(path) {
    const ext = extname(path)
    if (ext.toLowerCase() === '.pdf') return 'PDF:CreateDate'
    if (office.test(ext)) return 'XML:CreateDate'
    return null
}

// Read only creation metadata, even if ExifTool lacks optional Perl modules.
export async function documentDate(path, tag) {
    const file = resolve(path)
    if (tag === 'PDF:CreateDate') {
        const { stdout } = await run('pdfinfo', ['-isodates', file], {
            ...options, env: { ...process.env, LC_ALL: 'C' }
        })
        return /^CreationDate:[ \t]+(\S+)/m.exec(stdout)?.[1]
    }

    const { stdout } = await run('unzip', ['-p', file, 'docProps/core.xml'], options)
    const query = 'string(/*/*[local-name()="created" and namespace-uri()="http://purl.org/dc/terms/"][1])'
    const task = run('xmllint', ['--nonet', '--xpath', query, '-'], options)
    // The child may exit before consuming stdin on malformed input.
    task.child.stdin?.on('error', () => {})
    task.child.stdin?.end(stdout)
    return (await task).stdout.trim()
}
