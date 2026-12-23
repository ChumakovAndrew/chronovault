import { label, printVerification } from './verificationReport.js'

const reasons = {
    'unverified-content': 'Group contains modified or unverified files',
    'date-conflict': 'Conflicting capture dates',
    'metadata-warning': 'Metadata could not be read reliably',
    'custom-folder': 'Nonstandard folder layout',
    'no-matching-original': 'No matching original',
    'multiple-originals': 'Multiple matching originals',
    'original-path-mismatch': 'Recorded original differs from the matching file',
    'shared-inode': 'Group contains hard links',
    'cross-mount': 'Move crosses a mount boundary',
    'unsafe-destination': 'Destination is inaccessible or unsafe',
    'already-organized': 'Already organized',
    'unknown-date': 'Unknown capture date'
}

export function printReorganization({ integrity, operations }, dryRun = true) {
    const status = printVerification(integrity)
    const counts = { move: 0, skip: 0, review: 0 }
    let renamed = 0
    for (const item of operations) {
        counts[item.action]++
        if (item.action === 'move') {
            if (item.renamed) renamed++
            console.log('MOVE', label(item.path), '->', label(item.target), '| Group date', item.date,
                item.renamed ? '| Name reserved or occupied' : '')
        } else {
            console.log(item.action.toUpperCase(), label(item.path), '|', reasons[item.reason])
        }
    }
    console.log('Moves:', counts.move, '| Renamed:', renamed, '| Skipped:', counts.skip, '| Review:', counts.review)
    if (dryRun) console.log('Dry run only. No files were changed.')
    return status || (counts.review ? 1 : 0)
}
