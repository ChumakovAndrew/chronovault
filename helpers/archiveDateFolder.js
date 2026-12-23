import { dirname, join, relative } from 'node:path'
import { captureDirectoryParts } from './resolveCaptureDate.js'

// A custom layout needs manual review. Never infer a move to unknown/ from missing evidence.
export function archiveDateFolder(file, capture) {
    const base = file.origin === 'duplicate' ? join(file.root, 'duplicates') : file.root
    const current = dirname(file.path)
    if (!/^(?:unknown|\d{4}\/(?:0[1-9]|1[0-2]))$/.test(relative(base, current))) {
        return { code: 'custom-folder', path: file.path }
    }
    if (!capture.date) return
    const folder = join(base, ...captureDirectoryParts(capture))
    if (folder !== current) return { code: 'review-date-folder', path: file.path, folder, date: capture.date }
}
