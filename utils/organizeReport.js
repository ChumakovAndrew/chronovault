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

export function printReorganization({ integrity, operations }, mode = 'dry-run') {
    const status = printVerification(integrity)
    const counts = { move: 0, skip: 0, review: 0 }
    let renamed = 0
    for (const item of operations) {
        counts[item.action]++
        if (mode === 'final' && item.action === 'skip') continue
        if (item.action === 'move') {
            if (item.renamed) renamed++
            console.log('MOVE', label(item.path), '->', label(item.target), '| Group date', item.date,
                item.renamed ? '| Name reserved or occupied' : '')
        } else {
            console.log(item.action.toUpperCase(), label(item.path), '|', reasons[item.reason])
        }
    }
    if (mode === 'final') {
        console.log('Remaining moves:', counts.move, '| Review:', counts.review)
        return status || (counts.move || counts.review ? 1 : 0)
    }
    console.log('Moves:', counts.move, '| Renamed:', renamed, '| Skipped:', counts.skip, '| Review:', counts.review)
    if (mode === 'dry-run') console.log('Dry run only. No files were changed.')
    return status || (counts.review ? 1 : 0)
}
