import { parse } from 'node:path'

// Preserve camera wall time. A missing offset does not imply the host timezone.
const candidates = [
    'EXIF:DateTimeOriginal', 'XMP:DateTimeOriginal', 'QuickTime:CreationDate',
    'QuickTime:DateTimeOriginal', 'PNG:CreationTime', 'EXIF:CreateDate', 'XMP:CreateDate',
    'QuickTime:CreateDate', 'QuickTime:MediaCreateDate', 'QuickTime:TrackCreateDate'
]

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

export function dateFromFilename(path) {
    const { name } = parse(path)
    const full = /^(?:Screenshot from )?(\d{4})-(\d{2})-(\d{2})[ _](\d{2})-(\d{2})-(\d{2})$/i.exec(name)
        ?? /^(?:Screenshot|IMG|VID)_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})$/i.exec(name)
    const match = full ?? /^IMG-(\d{4})(\d{2})(\d{2})-WA\d+$/i.exec(name)
    if (!match) return null
    const date = match.slice(1, 4).join('-')
    const time = full ? full.slice(4).join(':') : null
    if (!validDate(date, time)) return null
    return { source: 'FileName', date, time, subsecond: null, offset: null }
}

export function resolveCaptureDate(tags, path) {
    for (const source of candidates) {
        const value = source === 'PNG:CreationTime' ? normalizePng(tags[source]) : tags[source]
        const match = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d\d:\d\d)?$/.exec(value)
        if (!match) continue
        const [, year, month, day, time, fraction, zone] = match
        const date = [year, month, day].join('-')
        if (!validDate(date, time)) continue

        const original = source === 'EXIF:DateTimeOriginal'
        const exif = source.startsWith('EXIF:')
        const offset = zone ?? (exif ? tags[original ? 'EXIF:OffsetTimeOriginal' : 'EXIF:OffsetTimeDigitized'] : null)
        const digits = fraction ?? (exif ? tags[original ? 'EXIF:SubSecTimeOriginal' : 'EXIF:SubSecTimeDigitized'] : null)
        return {
            source, date, time,
            subsecond: /^\d+$/.test(digits) ? String(digits) : null,
            offset: offset === 'Z' ? '+00:00' : validOffset(offset) ? offset : null
        }
    }
    return path ? dateFromFilename(path) : null
}
