import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { RelayError, clientAddress, createLimiter, createQrRelay, rateKey } from '../qr-relay.js'
import { createAppServer } from '../server.js'

const SCAN = 'a'.repeat(32)

/** A fake passport: answers by path, records what was asked. */
function passport(answers) {
    const calls = []
    const fetchImpl = async (url, options) => {
        const { pathname } = new URL(url)
        calls.push({ pathname, url, options })
        const answer = answers[pathname]
        if (answer instanceof Error) throw answer
        const body = typeof answer === 'function' ? answer(options) : answer
        return new Response(JSON.stringify(body ?? {}), { status: body === undefined ? 500 : 200 })
    }
    return { fetchImpl, calls }
}

const confirmed = {
    '/general/v1/gen_scan/login': { status: 0, data: { scanId: SCAN, scanUrl: 'ignored://x' } },
    '/general/v1/scan_status': { status: 0, data: { scanCode: 'scan-code' } },
    '/user/auth/v1/token_by_scan_code': { status: 0, data: { token: 'account-token' } },
    '/user/oauth2/v2/grant': { status: 0, data: { code: 'grant-code-123' } }
}

test('grant codes may be standard base64 and success may come as msg OK', async () => {
    const relay = createQrRelay({ fetchImpl: passport({ ...confirmed, '/user/oauth2/v2/grant': { msg: 'OK', data: { code: 'ab+c/d9EF==' } } }).fetchImpl })
    const { ticket } = await relay.start()
    assert.deepEqual(await relay.check(ticket), { status: 'confirmed', code: 'ab+c/d9EF==' })
})

test('start gives a fixed-scheme QR text and a signed ticket', async () => {
    const { fetchImpl, calls } = passport(confirmed)
    const relay = createQrRelay({ fetchImpl })
    const started = await relay.start()
    assert.equal(started.scanUrl, `hypergryph://scan_login?scanId=${SCAN}`)
    assert.match(started.ticket, /^[\w-]+\.[\w-]+$/)
    assert.deepEqual(JSON.parse(calls[0].options.body), { appCode: '4ca99fa6b56cc2ba' })
    assert.equal(calls[0].options.redirect, 'error')
})

test('start refuses an odd scanId', async () => {
    const relay = createQrRelay({ fetchImpl: passport({ '/general/v1/gen_scan/login': { status: 0, data: { scanId: '../x' } } }).fetchImpl })
    await assert.rejects(relay.start(), { status: 502, reason: 'upstream' })
})

test('check walks scan, token and grant, and returns only the code', async () => {
    const { fetchImpl, calls } = passport(confirmed)
    const relay = createQrRelay({ fetchImpl })
    const { ticket } = await relay.start()
    const result = await relay.check(ticket)
    assert.deepEqual(result, { status: 'confirmed', code: 'grant-code-123' })
    assert.equal(new URL(calls[1].url).searchParams.get('scanId'), SCAN)
    assert.deepEqual(JSON.parse(calls[3].options.body), { appCode: '4ca99fa6b56cc2ba', type: 0, token: 'account-token' })
    assert.ok(!JSON.stringify(result).includes('account-token'))
})

test('check reports waiting and scanned without going further', async () => {
    for (const [status, expected] of [[100, 'waiting'], [101, 'scanned'], [102, 'waiting']]) {
        const { fetchImpl, calls } = passport({ ...confirmed, '/general/v1/scan_status': { status } })
        const relay = createQrRelay({ fetchImpl })
        const { ticket } = await relay.start()
        assert.deepEqual(await relay.check(ticket), { status: expected })
        assert.equal(calls.length, 2)
    }
})

test('tickets are tamper-proof and expire', async () => {
    let time = 1_000_000
    const relay = createQrRelay({ fetchImpl: passport(confirmed).fetchImpl, now: () => time })
    const { ticket } = await relay.start()
    const [payload, mac] = ticket.split('.')
    const forged = Buffer.from(JSON.stringify({ s: 'b'.repeat(32), e: time + 1e9 })).toString('base64url')
    for (const bad of [undefined, 42, '', 'x', `${forged}.${mac}`, `${payload}.AAAA`, `${ticket}.extra`, 'a'.repeat(600)]) {
        await assert.rejects(relay.check(bad), { status: 400, reason: 'ticket' }, String(bad))
    }
    const other = createQrRelay({ fetchImpl: passport(confirmed).fetchImpl, now: () => time })
    await assert.rejects(other.check(ticket), { status: 400 })
    time += 100_001
    await assert.rejects(relay.check(ticket), { status: 410, reason: 'expired' })
})

test('upstream failures become 502 without detail', async () => {
    for (const answers of [
        { ...confirmed, '/general/v1/scan_status': new Error('net') },
        { ...confirmed, '/user/auth/v1/token_by_scan_code': { status: 1, msg: 'no' } },
        { ...confirmed, '/user/oauth2/v2/grant': { status: 0, data: { code: 'bad code!' } } },
        { ...confirmed, '/user/oauth2/v2/grant': undefined },
        { ...confirmed, '/user/oauth2/v2/grant': { msg: 'OK', data: {} } },
        { ...confirmed, '/user/oauth2/v2/grant': { status: 1, msg: 'OK', data: { code: 'grant-code-123' } } }
    ]) {
        const relay = createQrRelay({ fetchImpl: passport(answers).fetchImpl })
        const { ticket } = await relay.start()
        await assert.rejects(relay.check(ticket), error => error instanceof RelayError && error.status === 502)
    }
})

const TOKEN = 'Ab+cD/eF12gH34iJ56kL=='

test('exchange trades a pasted account token for a code; refusals are rejected', async () => {
    const { fetchImpl, calls } = passport(confirmed)
    const relay = createQrRelay({ fetchImpl })
    assert.deepEqual(await relay.exchange(TOKEN), { code: 'grant-code-123' })
    assert.deepEqual(JSON.parse(calls[0].options.body), { appCode: '4ca99fa6b56cc2ba', type: 0, token: TOKEN })
    for (const bad of [undefined, 42, 'short', 'Unauthorized', 'has space here', 'abc=def0123456789xyz', 'x'.repeat(513)]) {
        await assert.rejects(relay.exchange(bad), { status: 400, reason: 'token' }, String(bad))
    }
    const refusing = createQrRelay({ fetchImpl: passport({ '/user/oauth2/v2/grant': { status: 3, msg: 'token expired' } }).fetchImpl })
    await assert.rejects(refusing.exchange(TOKEN), { status: 502, reason: 'rejected' })
    const expired = createQrRelay({ fetchImpl: async () => new Response('{"msg":"expired","status":3}', { status: 401 }) })
    await assert.rejects(expired.exchange(TOKEN), { status: 502, reason: 'rejected' })
    for (const status of [403, 429, 503]) {
        const down = createQrRelay({ fetchImpl: async () => new Response('', { status }) })
        await assert.rejects(down.exchange(TOKEN), { status: 502, reason: 'upstream' }, String(status))
    }
})

test('limiter counts per key and resets each window', () => {
    let time = 0
    const limiter = createLimiter({ limit: 2, windowMs: 1000, now: () => time, maxKeys: 2 })
    assert.equal(limiter.allow('a'), true)
    assert.equal(limiter.allow('a'), true)
    assert.equal(limiter.allow('a'), false)
    assert.equal(limiter.available('b'), true)
    assert.equal(limiter.allow('b'), true)
    assert.equal(limiter.available('b'), true) // available() does not count
    assert.equal(limiter.available('c'), false)
    assert.equal(limiter.allow('c'), false) // key table full
    time = 1000
    assert.equal(limiter.allow('a'), true)
    assert.equal(limiter.allow('c'), true)
})

test('IPv6 clients share a key per /64, IPv4 per address', () => {
    assert.equal(rateKey('2001:db8:1:2:aaaa::1'), '2001:db8:1:2::/64')
    assert.equal(rateKey('2001:DB8:1:2:ffff:ffff:ffff:ffff'), '2001:db8:1:2::/64')
    assert.equal(rateKey('2001:db8::5'), '2001:db8:0:0::/64')
    assert.equal(rateKey('fe80::1%eth0'), 'fe80:0:0:0::/64')
    assert.equal(rateKey('::1'), '0:0:0:0::/64')
    assert.equal(rateKey('2001:0db8:0001:0002::1'), '2001:db8:1:2::/64')
    assert.equal(rateKey('2001:db8:1::192.0.2.1'), '2001:db8:1:0::/64')
    assert.equal(rateKey('::'), '0:0:0:0::/64')
    assert.equal(clientAddress('127.0.0.1', '::FFFF:198.51.100.7'), '198.51.100.7')
    assert.equal(rateKey('203.0.113.9'), '203.0.113.9')
})

test('X-Forwarded-For is trusted only from a private peer', () => {
    assert.equal(clientAddress('::ffff:172.18.0.5', '1.2.3.4, 9.9.9.9'), '9.9.9.9')
    assert.equal(clientAddress('127.0.0.1', '5.6.7.8'), '5.6.7.8')
    assert.equal(clientAddress('8.8.8.8', '5.6.7.8'), '8.8.8.8')
    assert.equal(clientAddress('172.32.0.1', '5.6.7.8'), '172.32.0.1')
    assert.equal(clientAddress('10.0.0.1', ''), '10.0.0.1')
})

test('API: same-origin JSON POST only, rate limited, errors mapped', async () => {
    const relay = {
        start: async () => ({ scanUrl: 'hypergryph://scan_login?scanId=x', ticket: 't', expiresIn: 1 }),
        exchange: async token => ({ code: `code-for-${token.length}` }),
        check: async ticket => {
            if (ticket === 'boom') throw new Error('secret detail')
            if (ticket === 'old') throw new RelayError(410, 'expired')
            return { status: 'waiting' }
        }
    }
    const server = createAppServer({ relay })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    after(() => server.close())
    const base = `http://127.0.0.1:${server.address().port}`
    const post = (path, body, headers = {}) => fetch(base + path, {
        method: 'POST', body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json', Origin: base, ...headers }
    })

    const ok = await post('/api/qr/start', {})
    assert.equal(ok.status, 200)
    assert.equal(ok.headers.get('cache-control'), 'no-store')
    assert.ok(ok.headers.get('content-security-policy'))
    assert.equal((await ok.json()).ticket, 't')

    assert.equal((await fetch(base + '/api/qr/start')).status, 405)
    assert.equal((await post('/api/qr/start', {}, { Origin: 'https://evil.example' })).status, 403)
    assert.equal((await fetch(base + '/api/qr/start', { method: 'POST', body: '{}', headers: { 'Content-Type': 'text/plain', Origin: base } })).status, 415)
    assert.equal((await post('/api/qr/check', 'x'.repeat(5000))).status, 413)
    assert.equal((await post('/api/qr/check', {}, { Origin: base.replace('http:', 'ftp:') })).status, 403)
    assert.equal((await post('/api/qr/check', 'a JSON string, not an object')).status, 400)
    assert.deepEqual(await (await post('/api/qr/check', { ticket: 'old' })).json(), { error: 'expired' })
    const boom = await post('/api/qr/check', { ticket: 'boom' })
    assert.equal(boom.status, 500)
    assert.deepEqual(await boom.json(), { error: 'internal' })

    assert.deepEqual(await (await post('/api/token/exchange', { token: 'abcdefgh' })).json(), { code: 'code-for-8' })
    let last
    for (let i = 0; i < 12; i++) last = await post('/api/qr/start', {})
    assert.equal(last.status, 429)
})

test('API: token exchange has an hourly cap per client on top of the minute one', async () => {
    let time = 0
    const server = createAppServer({ relay: { exchange: async () => ({ code: 'c' }) }, now: () => time })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    after(() => server.close())
    const base = `http://127.0.0.1:${server.address().port}`
    const exchange = () => fetch(base + '/api/token/exchange', {
        method: 'POST', body: '{"token":"x"}', headers: { 'Content-Type': 'application/json', Origin: base }
    }).then(response => response.status)
    const statuses = []
    for (let minute = 0; minute < 6; minute++) {
        time = minute * 60_000
        for (let i = 0; i < 13; i++) statuses.push(await exchange())
    }
    // 12 a minute pass until 60 in the hour have been used.
    assert.equal(statuses.filter(status => status === 200).length, 60)
    assert.deepEqual(statuses.slice(0, 13), [...new Array(12).fill(200), 429])
    assert.ok(statuses.slice(65).every(status => status === 429))
    time = 60 * 60_000
    assert.equal(await exchange(), 200)
})
