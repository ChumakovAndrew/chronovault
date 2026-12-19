import { basename, dirname } from 'node:path'

function bytes(value) {
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
    let i = 0
    while (value >= 1024 && i < units.length - 1) {
        value /= 1024
        i++
    }
    return value.toFixed(i ? 1 : 0) + ' ' + units[i]
}

function elapsed(ms) {
    const seconds = Math.floor(ms / 1000)
    return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
        .map(part => String(part).padStart(2, '0')).join(':')
}

// Leave space for wide characters. Never print terminal control codes from a path.
function pathLabel(path, width) {
    const chars = Array.from(path.replace(/[\p{Cc}\p{Cf}]/gu, '?'))
    const limit = Math.max(2, Math.floor(width / 2))
    return chars.length > limit ? '…' + chars.slice(1 - limit).join('') : chars.join('')
}

export function createProgress(out = process.stderr, now = () => performance.now()) {
    if (!out.isTTY || process.env.TERM === 'dumb') return
    let timer, started, sampled, stage, source, size
    let position = 0
    let written = 0
    let copiedBytes = 0
    let totals = { copied: 0, skipped: 0, failed: 0 }
    let lines = 0

    function clear() {
        if (!lines) return
        out.write('\r' + (lines > 1 ? '\x1b[' + (lines - 1) + 'A' : '') + '\x1b[J')
        lines = 0
    }

    function render() {
        const time = now()
        const width = Math.max(1, (out.columns || 80) - 1)
        const speed = written * 1000 / Math.max(1, time - sampled)
        written = 0
        sampled = time
        const { copied, skipped, failed, duplicates = 0 } = totals
        const rows = []
        if (source) {
            rows.push('Источник: ' + pathLabel(dirname(source), width - 10))
            rows.push('Файл: ' + pathLabel(basename(source), width - 6))
        }
        if (size != null) {
            const percent = size ? Math.min(100, Math.floor(position * 100 / size)) : 100
            const filled = Math.floor(percent / 5)
            const bar = width >= 48 ? ' [' + '█'.repeat(filled) + '░'.repeat(20 - filled) + ']' : ''
            rows.push(stage + ' ' + percent + '%' + bar + '  ' + bytes(position) + ' / ' + bytes(size))
        } else rows.push(stage)
        rows.push('Обработано ' + (copied + duplicates + skipped + failed) + '  Копий ' + copied +
            '  Дубликатов ' + duplicates + '  Пропусков ' + skipped + '  Ошибок ' + failed)
        rows.push(elapsed(time - started) + '  Готовые копии ' + bytes(copiedBytes) + '  Запись ' + bytes(speed) + '/с')
        clear()
        const visible = rows.slice(-Math.max(1, (out.rows || 24) - 1))
        out.write(visible.map(row => row.slice(0, width)).join('\n'))
        lines = visible.length
    }

    return {
        start() {
            started = now()
        },
        stage(label, file, total) {
            stage = label
            source = file
            size = total
            position = 0
            if (!timer && started != null) {
                sampled = now()
                timer = setInterval(render, 250)
                timer.unref()
            }
        },
        advance(count, writing) {
            position += count
            if (writing) written += count
        },
        complete(record, counts) {
            totals = { ...counts }
            if (record.status === 'copied' || record.status === 'duplicate') copiedBytes += record.bytes
            this.stage('Обход каталогов')
        },
        clear,
        stop() {
            clearInterval(timer)
            timer = undefined
            clear()
            if (started != null) out.write('Записано ' + bytes(copiedBytes) + ' за ' + elapsed(now() - started) + '\n')
            started = undefined
        }
    }
}
