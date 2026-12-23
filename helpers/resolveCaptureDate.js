import { parse } from 'node:path'

// Preserve camera wall time. A missing offset does not imply the host timezone.
const candidates = [
    'EXIF:DateTimeOriginal', 'XMP:DateTimeOriginal', 'QuickTime:CreationDate',
    'QuickTime:DateTimeOriginal', 'PNG:CreationTime', 'EXIF:CreateDate', 'XMP:CreateDate',
    'QuickTime:CreateDate', 'QuickTime:MediaCreateDate', 'QuickTime:TrackCreateDate',
    'PDF:CreateDate', 'XML:CreateDate'
]

// Lower ranks win. Reuse the existing metadata order for group analysis.
const metadataRank = new Map(candidates.map((source, index) => [source, index]))

export function dateRank({ source, time }) {
    if (metadataRank.has(source)) return metadataRank.get(source)
    if (source === 'FileName' && time) return candidates.length
    if (source === 'FileName' || source === 'ArchiveFileName') return candidates.length + 1
    if (source === 'UnixFileName') return candidates.length + 2
    if (source === 'GenericFileName') return candidates.length + 3
    return null
}

// Keep all ties, including conflicting days, for the group resolver.
export function rankCaptureDates(dates) {
    const preferred = []
    let best = Infinity
    let firstDay
    let disagreement = false
    for (const date of dates) {
        const rank = dateRank(date)
        if (rank === null) continue
        firstDay ??= date.date
        if (date.date !== firstDay) disagreement = true
        if (rank > best) continue
        if (rank < best) {
            preferred.length = 0
            best = rank
        }
        preferred.push(date)
    }
    return { preferred, disagreement }
}

export function preferredCaptureDates(dates) {
    return rankCaptureDates(dates).preferred
}

function validOffset(value) {
    return /^[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00)$/.test(value)
}

const months = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ')
const offsets = { EET: '+02:00', EEST: '+03:00', GMT: '+00:00', UTC: '+00:00' }

function normalizePng(value) {
    // GNOME screenshots use local wall time, e.g. Sat 05 Oct 2024 05:22:40 PM EEST.
    const match = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(\d{1,2})\s+([A-Z][a-z]{2}) (\d{4}) (\d{1,2}):(\d\d:\d\d) (AM|PM)(?: ([A-Z]{2,5}))?$/.exec(value)
    if (!match) return value
    const [, day, month, year, hour, minutes, period, zone] = match
    if (+hour < 1 || +hour > 12) return null
    const mm = String(months.indexOf(month) + 1).padStart(2, '0')
    const hh = String(+hour % 12 + (period === 'PM' ? 12 : 0)).padStart(2, '0')
    return year + ':' + mm + ':' + day.padStart(2, '0') + ' ' + hh + ':' + minutes + (offsets[zone] ?? '')
}

function validDate(date, time) {
    const local = date + 'T' + (time ?? '00:00:00')
    const check = new Date(local + 'Z')
    return !date.startsWith('0000') && Number.isFinite(check.getTime()) &&
        check.toISOString().startsWith(local)
}

// Search only the basename. Look ahead so overlapping dates are checked too.
export function genericDateFromFilename(path) {
    return genericDateFromStem(parse(path).name)
}

function genericDateFromStem(name) {
    // Only the Telegram parser can validate the identifier, timestamp and suffix together.
    if (/^photo_[^@]*@/i.test(name)) return null
    const pattern = /(?<!\p{N})(?=(\d{4}|\d{2})([._-])(\d{2})\2(\d{4}|\d{2})(?!\p{N}))/gu
    let found = null
    for (const match of name.matchAll(pattern)) {
        const [, first, separator, month, last] = match
        if (first.length === last.length) continue
        const end = match.index + 10
        // Reject a date embedded in a longer dotted version number.
        if (separator === '.' && (/\d\./.test(name.slice(Math.max(0, match.index - 2), match.index)) ||
            /\.\d/.test(name.slice(end, end + 2)))) {
            return null
        }
        const [year, day] = first.length === 4 ? [first, last] : [last, first]
        // A trailing year can mean DD-MM-YYYY or MM-DD-YYYY.
        if (last.length === 4 && Number(day) <= 12 && day !== month) return null
        const date = [year, month, day].join('-')
        const clock = /^[ T_-](\d{2})([-:.]?)(\d{2})\2(\d{2})(?!\d)/i.exec(name.slice(end, end + 10))
        const time = clock ? [clock[1], clock[3], clock[4]].join(':') : null
        if (!validDate(date, time) || (found && found !== date)) return null
        found = date
    }
    return found
}

// Both individual captures and group decisions carry a local calendar date.
export function captureDirectoryParts(capture) {
    const date = capture?.date
    if (date == null) return ['unknown']
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !validDate(date)) throw new Error('Invalid capture date')
    return date.split('-').slice(0, 2)
}

export function dateFromFilename(path) {
    const { name, ext } = parse(path)
    // Only interpret a complete numeric media basename as Unix seconds, in UTC.
    if (/^[1-9]\d{9}$/.test(name) && /^\.(?:jpe?g|png|webp|heic|mp4|mov)$/i.test(ext)) {
        const iso = new Date(Number(name) * 1000).toISOString()
        return {
            source: 'UnixFileName', date: iso.slice(0, 10), time: iso.slice(11, 19),
            subsecond: null, offset: '+00:00'
        }
    }

    const full = /^(?:Screenshot from |photo_)?(\d{4})-(\d{2})-(\d{2})[ _](\d{2})-(\d{2})-(\d{2})$/i.exec(name)
        ?? /^(?:(?:Screenshot|IMG|VID)_)?(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})(?:_\d{3})?$/i.exec(name)
        ?? /^Screenshot_(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})_.+$/i.exec(name)
        ?? /^Screenshot (\d{4})-(\d{2})-(\d{2}) (\d{2})(\d{2})(\d{2})$/i.exec(name)
    const telegram = /^photo_\d+@(\d{2})-(\d{2})-(\d{4})_(\d{2})-(\d{2})-(\d{2})(?:_thumb)?$/i.exec(name)
    const legacy = /^(\d{4})-(\d{2})-(\d{2})_\d+$/.exec(name)
    const match = full ?? telegram ?? legacy ?? /^IMG-(\d{4})(\d{2})(\d{2})-WA\d+$/i.exec(name)
    if (!match) {
        const date = genericDateFromStem(name)
        return date ? { source: 'GenericFileName', date, time: null, subsecond: null, offset: null } : null
    }
    const parts = match.slice(1, 4)
    if (telegram) parts.reverse() // Telegram exports use DD-MM-YYYY.
    const date = parts.join('-')
    const time = full || telegram ? match.slice(4).join(':') : null
    if (!validDate(date, time)) return null
    return { source: legacy ? 'ArchiveFileName' : 'FileName', date, time, subsecond: null, offset: null }
}

function* captureDates(tags, path) {
    for (const source of candidates) {
        const value = source === 'PNG:CreationTime' ? normalizePng(tags[source]) : tags[source]
        const match = /^(\d{4})([:-])(\d{2})\2(\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d\d(?::\d\d)?)?$/.exec(value)
        if (!match) continue
        const [, year, , month, day, time, fraction, zone] = match
        const date = [year, month, day].join('-')
        if (!validDate(date, time)) continue

        const original = source === 'EXIF:DateTimeOriginal'
        const exif = source.startsWith('EXIF:')
        const explicit = zone?.length === 3 ? zone + ':00' : zone
        const offset = explicit ?? (exif ? tags[original ? 'EXIF:OffsetTimeOriginal' : 'EXIF:OffsetTimeDigitized'] : null)
        const digits = fraction ?? (exif ? tags[original ? 'EXIF:SubSecTimeOriginal' : 'EXIF:SubSecTimeDigitized'] : null)
        yield {
            source, date, time,
            subsecond: /^\d+$/.test(digits) ? String(digits) : null,
            offset: offset === 'Z' ? '+00:00' : validOffset(offset) ? offset : null
        }
    }
    const filename = path && dateFromFilename(path)
    if (filename) yield filename
}

// Keep matching dates from different sources so group analysis can explain its choice.
export function collectCaptureDates(tags, path) {
    return [...captureDates(tags, path)]
}

export function resolveCaptureDate(tags, path) {
    return captureDates(tags, path).next().value ?? null
}
