import { preferredCaptureDates } from './resolveCaptureDate.js'

function* groupDates(members) {
    for (const member of members) yield* member.dates
}

// Members already belong to one content group. Preserve the local calendar day.
export function resolveGroupDate(members) {
    const preferred = preferredCaptureDates(groupDates(members))
    if (!preferred.length) return null
    const day = preferred[0].date
    return preferred.every(candidate => candidate.date === day) ? day : null
}
