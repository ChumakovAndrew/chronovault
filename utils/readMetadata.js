import { exiftool } from 'exiftool-vendored'
import { documentDate, documentTag } from './documentDate.js'
import { resolveCaptureDate } from '../helpers/resolveCaptureDate.js'

// Keep tag groups distinct and preserve leading zeroes in fractional seconds.
const readArgs = [
    '-G0', '-n', '-api', 'StructFormat=JSONQ',
    '-DateTimeOriginal', '-SubSecTimeOriginal', '-OffsetTimeOriginal',
    '-CreateDate', '-SubSecTimeDigitized', '-OffsetTimeDigitized',
    '-CreationDate', '-CreationTime', '-MediaCreateDate', '-TrackCreateDate',
    '-GPSDateTime', '-GPSLatitude', '-GPSLongitude', '-GPSLatitudeRef', '-GPSLongitudeRef',
    '-Make', '-Model', '-Orientation', '-ImageWidth', '-ImageHeight', '-FileType',
    '-Warning', '-Error'
]

export async function readMetadata(path) {
    const tag = documentTag(path)
    let tags
    try {
        tags = await exiftool.readRaw(path, { readArgs })
        if (tags['ExifTool:Error']) throw new Error(tags['ExifTool:Error'])
    } catch (error) {
        if (!tag) throw error
        tags = { 'ExifTool:Warning': error.message }
    }
    if (tag && !resolveCaptureDate(tags)) {
        try {
            const value = await documentDate(path, tag)
            if (value) tags[tag] = value
        } catch (error) {
            const warning = 'Document date unavailable: ' + error.message.split('\n')[0]
            tags['ExifTool:Warning'] = [tags['ExifTool:Warning'], warning].filter(Boolean).join('; ')
        }
    }
    return { tags, capture: resolveCaptureDate(tags, path) }
}

// Call once after all files in the batch have been processed.
export function closeMetadataReader() {
    return exiftool.end()
}
