import { rankCaptureDates } from './resolveCaptureDate.js'

function* groupDates(members) {
    for (const member of members) yield* member.dates
}

// Members already belong to one content group. Preserve the local calendar day.
export function analyzeGroupDate(members) {
    const { preferred, disagreement } = rankCaptureDates(groupDates(members))
    if (!preferred.length) return { status: 'unknown', date: null }
    const date = preferred[0].date
    if (preferred.some(candidate => candidate.date !== date)) {
        return { status: 'conflict', date: null }
    }
    return { status: disagreement ? 'resolved-by-priority' : 'resolved', date }
}

export function resolveGroupDate(members) {
    return analyzeGroupDate(members).date
}
