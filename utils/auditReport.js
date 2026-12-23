import { label, printVerification } from './verificationReport.js'

const descriptions = {
    'shared-inode': 'Hard links detected. Independent files in this group',
    'no-matching-original': 'No matching original outside duplicates/',
    'multiple-originals': 'Identical files outside duplicates/',
    'custom-folder': 'Review nonstandard folder',
    'metadata-warning': 'Metadata warning',
    'date-conflict': 'Conflicting dates, no folder selected',
    'date-disagreement': 'Date selected by priority',
    'group-date': 'Shared capture date',
    'review-date-folder': 'Suggested folder'
}

export function printAudit({ integrity, findings, totals }) {
    const status = printVerification(integrity)
    console.log('\nArchive structure and capture dates')
    console.log('Content groups:', totals.groups, '| Duplicate groups:', totals.duplicateGroups,
        '| Extra identical paths:', totals.extraPaths)
    console.log('Groups without dates:', totals.unknownDates, '| Date conflicts:', totals.conflicts,
        '| Suggested folder changes:', totals.folders)
    for (const item of findings) {
        const title = descriptions[item.code]
        if (item.paths) {
            console.log(title, item.copies ?? '')
            for (const path of item.paths) console.log(' ', label(path))
        } else if (item.evidence) {
            console.log(title, item.date ?? '')
            for (const evidence of item.evidence) {
                console.log(' ', evidence.date, evidence.source, label(evidence.path))
            }
        } else if (item.folder) {
            console.log(title, label(item.path), '->', label(item.folder))
        } else {
            console.log(title, label(item.path), item.message ? label(item.message) : '')
        }
    }
    const code = status || (findings.length ? 1 : 0)
    console.log(['Audit passed.', 'Audit found items to review.', 'Audit incomplete.'][code])
    return code
}
