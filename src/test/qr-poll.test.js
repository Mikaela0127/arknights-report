import { test } from 'node:test'
import assert from 'node:assert/strict'
import { QR_POLL_MS, waitForScan } from '../public/qr-poll.js'

const fail = reason => Object.assign(new Error(reason), { reason })

/** Runs waitForScan over scripted answers (an Error is thrown) on a fake clock. */
async function run(answers, { until = 100_000, stopAfter = Infinity } = {}) {
    const seen = { checks: 0, scanned: 0, waits: [] }
    let clock = 0
    seen.result = await waitForScan({
        check: async () => {
            const answer = answers[Math.min(seen.checks++, answers.length - 1)]
            if (answer instanceof Error) throw answer
            return answer
        },
        until,
        current: () => seen.checks < stopAfter,
        onScanned: () => { seen.scanned++ },
        expired: () => fail('expired'),
        pause: async ms => { seen.waits.push(ms); clock += ms },
        now: () => clock
    }).catch(error => error.reason)
    return seen
}

const waiting = { status: 'waiting' }
const scanned = { status: 'scanned' }
const confirmed = { status: 'confirmed', code: 'code-1' }

test('returns the code once confirmed', async () => {
    const seen = await run([waiting, scanned, confirmed])
    assert.equal(seen.result, 'code-1')
    assert.equal(seen.scanned, 1)
})

test('a failed check does not end the scan', async () => {
    for (const reason of ['network', 'upstream', 'busy', 'server']) {
        assert.equal((await run([waiting, fail(reason), scanned, fail(reason), confirmed])).result, 'code-1', reason)
    }
})

test('asks less often after a rate limit, then at the usual pace', async () => {
    const seen = await run([fail('busy'), waiting, confirmed])
    assert.deepEqual(seen.waits, [QR_POLL_MS, 5000, QR_POLL_MS])
})

test('gives up after five failures in a row, counting afresh after an answer', async () => {
    const down = fail('upstream')
    const seen = await run([down])
    assert.deepEqual([seen.result, seen.checks], ['upstream', 5])
    assert.equal((await run([down, down, down, down, waiting, down, down, down, down, confirmed])).result, 'code-1')
})

test('failures about the scan itself end it at once', async () => {
    for (const reason of ['expired', 'ticket', 'login', 'grant', 'origin', 'internal']) {
        const seen = await run([fail(reason), confirmed])
        assert.deepEqual([seen.result, seen.checks], [reason, 1])
    }
})

test('ends as expired at the deadline and stays silent once cancelled', async () => {
    assert.equal((await run([waiting], { until: 10_000 })).result, 'expired')
    assert.equal((await run([waiting], { stopAfter: 2 })).result, null)
    assert.equal((await run([fail('ticket')], { stopAfter: 1 })).result, null)
})
