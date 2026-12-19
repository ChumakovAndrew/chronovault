// Preserve camera wall time. A missing offset does not imply the host timezone.
const candidates = [
    'EXIF:DateTimeOriginal', 'XMP:DateTimeOriginal', 'QuickTime:CreationDate',
    'QuickTime:DateTimeOriginal', 'EXIF:CreateDate', 'XMP:CreateDate',
    'QuickTime:CreateDate', 'QuickTime:MediaCreateDate', 'QuickTime:TrackCreateDate'
]

function validOffset(value) {
    return /^[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00)$/.test(value)
}

export function resolveCaptureDate(tags) {
    for (const source of candidates) {
        const match = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d\d:\d\d)?$/.exec(tags[source])
        if (!match) continue
        const [, year, month, day, time, fraction, zone] = match
        const date = [year, month, day].join('-')
        const local = date + 'T' + time
        const check = new Date(local + 'Z')
        if (year === '0000' || !Number.isFinite(check.getTime()) ||
            !check.toISOString().startsWith(local)) continue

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
    return null
}
