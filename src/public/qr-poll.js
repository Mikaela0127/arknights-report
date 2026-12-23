// Waiting for a QR login to be confirmed, shared by both sites. No DOM or network here,
// so the retry rules can be tested in Node.

export const QR_POLL_MS = 2000
const BUSY_PAUSE_MS = 5000 // after a rate limit, ask less often
const MAX_FAILURES = 5 // in a row; any answer starts the count again
// Failures that say nothing about the scan itself: the connection, the login service or
// a rate limit. The code on screen stays valid, so asking again can still succeed.
const TRANSIENT = new Set(['network', 'upstream', 'busy', 'server'])

/**
 * Asks check() every QR_POLL_MS until the login is confirmed and returns its one-time
 * code, or null once current() is false. A transient failure (by error.reason) is retried;
 * MAX_FAILURES of them in a row, any other failure, or expired() once `until` has passed,
 * ends the wait by throwing.
 */
export async function waitForScan({ check, until, current, onScanned, expired, pause, now = Date.now }) {
    let failures = 0
    let wait = QR_POLL_MS
    for (;;) {
        await pause(wait)
        if (!current()) return null
        if (now() >= until) throw expired()
        wait = QR_POLL_MS
        let result
        try {
            result = await check()
        } catch (error) {
            if (!current()) return null
            if (!TRANSIENT.has(error?.reason) || ++failures >= MAX_FAILURES) throw error
            if (error.reason === 'busy') wait = BUSY_PAUSE_MS
            continue
        }
        if (!current()) return null
        failures = 0
        if (result.status === 'scanned') onScanned()
        if (result.status === 'confirmed') return result.code
    }
}
