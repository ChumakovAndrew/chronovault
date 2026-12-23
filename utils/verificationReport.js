// Escape control characters so a filename or journal error cannot forge extra output lines.
export function label(value) {
    return JSON.stringify(value).replace(/\p{Cf}/gu, '?')
}

export function printVerification({ root, journals, pending, files, missing, failures }) {
    const { manifest, duplicates, conflicts } = journals
    console.log('Archive:', label(root))
    for (const journal of [manifest, duplicates]) {
        console.log(journal.name, journal.status)
        for (const issue of journal.issues) {
            const line = issue.line ? ' line ' + issue.line : ''
            console.log(' ', issue.code + line, issue.error ? label(issue.error) : '')
        }
    }
    if (pending) console.log('Unfinished archive operation detected.')
    for (const path of conflicts) console.log('Journal conflict:', label(path))

    const counts = { verified: 0, modified: 0, unregistered: 0, unverified: 0 }
    for (const file of files) {
        counts[file.status]++
        if (file.status !== 'verified') console.log(file.status, label(file.path))
    }
    for (const file of missing) console.log('missing', label(file.path))
    for (const failure of failures) {
        console.log('unreadable', label(failure.path), label(failure.error ?? failure.code))
    }
    console.log('Files hashed:', files.length)
    console.log('Verified:', counts.verified, '| Modified:', counts.modified, '| Missing:', missing.length)
    console.log('Unregistered:', counts.unregistered, '| Unverified:', counts.unverified, '| Unreadable:', failures.length)

    // A normal import without deduplication does not create duplicates.jsonl.
    if (pending || manifest.status !== 'ok' || !['ok', 'missing'].includes(duplicates.status) ||
        conflicts.length || failures.length || counts.unverified) {
        console.log('Verification incomplete.')
        return 2
    }
    if (counts.modified || counts.unregistered || missing.length) {
        console.log('Verification found differences.')
        return 1
    }
    console.log('Verification passed.')
    return 0
}
