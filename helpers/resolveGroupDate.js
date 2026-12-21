import { dateRank, rankCaptureDates } from './resolveCaptureDate.js'

function* groupDates(members) {
    for (const member of members) yield* member.dates
}

// Members already belong to one content group. Preserve the local calendar day.
export function analyzeGroupDate(members) {
    return decideDate(groupDates(members))
}

function decideDate(dates) {
    const { preferred, disagreement } = rankCaptureDates(dates)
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

// Build a serializable explanation only when requested. Priority 1 is highest.
export function describeGroupDate(members) {
    const evidence = []
    for (const { path, dates } of members) {
        for (const candidate of dates) {
            const rank = dateRank(candidate)
            if (rank === null) continue
            evidence.push({ ...candidate, path, priority: rank + 1 })
        }
    }
    evidence.sort((a, b) => a.priority - b.priority || compare(a.path, b.path) ||
        compare(a.source, b.source) || compare(a.date, b.date))
    return { ...decideDate(evidence), evidence }
}

function compare(a, b) {
    return a < b ? -1 : a > b ? 1 : 0
}
