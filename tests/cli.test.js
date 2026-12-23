import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import pkg from '../package.json' with { type: 'json' }

const executable = fileURLToPath(new URL('../' + pkg.bin.chronovault, import.meta.url))

function cli(...args) {
    return spawnSync(executable, args, { encoding: 'utf8', timeout: 10000 })
}

test('--help lists archive options without prompting', () => {
    const result = cli('--help')
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /Usage: chronovault/)
    assert.match(result.stdout, /--organize --dry-run -dest/)
    for (const option of ['-src', '-dest', '-mount', '-sources', '-dedup', '--inspect', '--verify', '--audit', '--version', '--help']) {
        assert.ok(result.stdout.includes(option))
    }
    assert.doesNotMatch(result.stdout, /yes\/no/)
})

test('--version prints the package version', () => {
    const result = cli('--version')
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), pkg.version)
})

test('invalid arguments print usage and fail', () => {
    const result = cli('--invalid')
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Usage: chronovault/)
})
