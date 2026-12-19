import { exiftool } from 'exiftool-vendored'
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
    const tags = await exiftool.readRaw(path, { readArgs })
    if (tags['ExifTool:Error']) throw new Error(tags['ExifTool:Error'])
    return { tags, capture: resolveCaptureDate(tags, path) }
}

// Call once after all files in the batch have been processed.
export function closeMetadataReader() {
    return exiftool.end()
}
