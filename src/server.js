// Server for one of two sites, chosen by SITE: 'stronghold' (default) serves src/public,
// 'rogue' serves the Integrated Strategies site from src/public/rogue at the root of its
// own domain, plus the shared files it loads. Each site links to the other at PEER_URL
// (optional; the link is left out without it). Then: the login relay (qr-relay.js) under
// /api/qr/ and /api/token/, when VAULT_DIR is set, encrypted recovery-code backups
// (vault-store.js) under /api/vault, and, when CALIBRATION_DIR is set, opt-in anonymous
// calibration summaries (calibration-store.js, checked by calibration-validate.js) under
// /api/calibration. No logs of requests, no third-party dependencies. Every Skland call
// with a Cred happens in the player's browser.
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { RelayError, clientAddress, createLimiter, createQrRelay, rateKey } from './qr-relay.js'
import { VAULT_ID, VaultError, createVaultStore } from './vault-store.js'
import { CalibrationError, createCalibrationStore } from './calibration-store.js'
import { SECRET, validatePayload } from './calibration-validate.js'

const root = join(fileURLToPath(new URL('.', import.meta.url)), 'public')
const rogueRoot = join(root, 'rogue')
export const SITES = ['stronghold', 'rogue']
// Files of the Stronghold site that the rogue site loads too, at the same root paths.
const SHARED = new Set(['styles.css', 'theme.js', 'i18n.js', 'strings.js', 'platform.js', 'skland.js', 'md5.js', 'qr-code.js', 'qr-poll.js', 'slider.js', 'layout.js'])
const host = process.env.HOST || '127.0.0.1'
const port = Number(process.env.PORT || 3001)

const types = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.json': 'application/json; charset=utf-8'
}

export const securityHeaders = {
    'Content-Security-Policy': [
        "default-src 'none'",
        "script-src 'self'",
        "style-src 'self'",
        "img-src 'self' data: https://*.hycdn.cn https://*.hypergryph.com https://*.skland.com",
        "connect-src 'self' https://zonai.skland.com",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'"
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Cache-Control': 'no-cache'
}

/**
 * Map a URL path to the file a site serves, or null if there is none to serve. The
 * Stronghold site never serves src/public/rogue; the rogue site serves its own folder
 * and, from src/public, only the shared files.
 */
export function resolvePath(urlPath, site = 'stronghold') {
    let path
    try { path = decodeURIComponent(urlPath.split('?')[0]) } catch { return null }
    if (path.includes('\0')) return null
    if (path.endsWith('/')) path += 'index.html'
    const file = normalize(join(root, path))
    if (!file.startsWith(root + sep)) return null
    const name = file.slice(root.length + 1)
    // Windows drops a trailing dot or space from a name, so /rogue./ would reach rogue/.
    if (name.split(sep).some(part => /[. ]$/.test(part))) return null
    if (site === 'stronghold') {
        // Lower case: on a case-insensitive disk (a Mac in development) /Rogue/ is the same folder.
        const lower = name.toLowerCase()
        return lower === 'rogue' || lower.startsWith('rogue' + sep) ? null : file
    }
    if (site !== 'rogue') return null
    if (SHARED.has(name)) return file
    const own = normalize(join(rogueRoot, name))
    return own.startsWith(rogueRoot + sep) ? own : null
}

/** PEER_URL checked: '' when unset, the normalised URL, or null when it is not usable. */
export function peerUrl(value) {
    if (!value) return ''
    let url
    try { url = new URL(value) } catch { return null }
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return null
    if (url.username || url.password) return null
    return url.href
}

/** Fills the other site's address into a page, or drops the link when there is none. */
export function fillPage(html, peer) {
    if (!peer) return html.replace(/<!--peer-->[\s\S]*?<!--\/peer-->/g, '')
    const attribute = peer.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
        .replace(/</g, '&lt;').replace(/>/g, '&gt;')
    // A function, so `$'`, `$&` and `$$` in the address are never read as replacement patterns.
    return html.replaceAll('__PEER_URL__', () => attribute).replace(/<!--\/?peer-->/g, '')
}

const MAX_BODY = 2048
const MAX_IN_FLIGHT = 64 // relay calls waiting on Hypergryph at once
const MINUTE = 60_000
const TOO_LARGE = Symbol('too large')

/** Reads a small JSON body: the value, TOO_LARGE, or null if it is not JSON. */
async function readJson(req, max = MAX_BODY) {
    let size = 0
    const chunks = []
    // destroyOnReturn: false keeps the socket for the 413 reply when we stop early.
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length
        if (size > max) return TOO_LARGE
        chunks.push(chunk)
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { return null }
}

/** Reads a binary body up to max bytes: a Buffer, or TOO_LARGE. */
async function readBytes(req, max) {
    const declared = Number(req.headers['content-length'])
    if (declared > max) return TOO_LARGE
    let size = 0
    const chunks = []
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length
        if (size > max) return TOO_LARGE
        chunks.push(chunk)
    }
    return Buffer.concat(chunks)
}

/** Only pages of this site may call the API: the Origin must name this host. */
function sameOrigin(req) {
    try {
        const origin = new URL(req.headers.origin)
        return /^https?:$/.test(origin.protocol) && origin.host === String(req.headers.host ?? '').toLowerCase()
    } catch {
        return false
    }
}

const VAULT_MAX_BLOB = 1024 * 1024
// Blobs held in memory at once, inside a 128 MB container. A read keeps its slot until
// the reply has gone out, so slow readers cannot pile up buffers.
const VAULT_MAX_READS = 6
const VAULT_MAX_WRITES = 3
const VAULT_REPLY_MS = 60_000
const CALIBRATION_MAX_BODY = 4096
// Changes waiting for the store at once. Each rewrites the whole file, so a burst
// beyond this is turned away instead of queued.
const CALIBRATION_MAX_PENDING = 8
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const hasExactly = (object, keys) => Object.keys(object).length === keys.length && keys.every(key => Object.hasOwn(object, key))

/**
 * vaults: a store from createVaultStore, or null when this server keeps no backups
 * (every /api/vault call then answers 503). calibration: a store from
 * createCalibrationStore, or null when this server keeps no calibration data (every
 * /api/calibration call then answers 503).
 */
export function createAppServer({ relay = createQrRelay(), vaults = null, calibration = null, now = Date.now, site = 'stronghold', peer = '' } = {}) {
    if (!SITES.includes(site)) throw new Error(`unknown site ${site}`)
    peer = peerUrl(peer)
    if (peer === null) throw new Error('PEER_URL must be an https URL (http only for localhost)')
    // Backups and calibration belong to the Stronghold site only.
    if (site !== 'stronghold') {
        vaults = null
        calibration = null
    }
    const limits = {
        // Per address, but a campus or a phone carrier can put many players behind one: room
        // for about ten logging in at once (a waiting code asks 30 times a minute).
        start: [createLimiter({ limit: 12, windowMs: MINUTE, now }), createLimiter({ limit: 60, windowMs: MINUTE, now })],
        check: [createLimiter({ limit: 300, windowMs: MINUTE, now }), createLimiter({ limit: 1200, windowMs: MINUTE, now })],
        // A player binds once in a while; the hourly cap keeps token probing off the passport.
        token: [createLimiter({ limit: 12, windowMs: MINUTE, now }), createLimiter({ limit: 60, windowMs: MINUTE, now }),
            createLimiter({ limit: 60, windowMs: 60 * MINUTE, now })],
        vaultRead: [createLimiter({ limit: 30, windowMs: MINUTE, now }), createLimiter({ limit: 600, windowMs: MINUTE, now })],
        vaultWrite: [createLimiter({ limit: 10, windowMs: MINUTE, now }), createLimiter({ limit: 120, windowMs: MINUTE, now }),
            createLimiter({ limit: 60, windowMs: 60 * MINUTE, now })],
        // New vaults take disk space for 180 days, so one client may make only a few a day.
        vaultCreate: [createLimiter({ limit: 3, windowMs: 60 * MINUTE, now }), createLimiter({ limit: 120, windowMs: 60 * MINUTE, now }),
            createLimiter({ limit: 6, windowMs: 24 * 60 * MINUTE, now })],
        // A browser uploads at most weekly. Deletes have their own budget, so recent
        // uploads never stand in the way of withdrawing.
        calibrationPut: [createLimiter({ limit: 3, windowMs: HOUR, now }), createLimiter({ limit: 300, windowMs: HOUR, now }),
            createLimiter({ limit: 10, windowMs: DAY, now })],
        calibrationDelete: [createLimiter({ limit: 3, windowMs: HOUR, now }), createLimiter({ limit: 300, windowMs: HOUR, now }),
            createLimiter({ limit: 10, windowMs: DAY, now })]
    }
    let inFlight = 0
    let calibrationPending = 0
    const vaultSlots = { GET: 0, PUT: 0, DELETE: 0 }
    const vaultCaps = { GET: VAULT_MAX_READS, PUT: VAULT_MAX_WRITES, DELETE: VAULT_MAX_WRITES }

    const allowed = (req, action) => {
        const [perClient, overall, hourly] = limits[action]
        const client = rateKey(clientAddress(req.socket.remoteAddress, req.headers['x-forwarded-for']))
        // A full global window must not use up a client's own quota as well.
        return overall.available('all') && (!hourly || hourly.available(client))
            && perClient.allow(client) && (!hourly || hourly.allow(client)) && overall.allow('all')
    }

    const replyJson = (res, status, body, extra = {}) => {
        const text = JSON.stringify(body)
        res.writeHead(status, {
            ...securityHeaders, 'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store', ...extra
        }).end(text)
    }

    /**
     * GET, PUT or DELETE /api/vault, with the vault id in the X-Vault-Id header (kept out
     * of URLs, which access logs record). The blob is ciphertext made in the browser;
     * this only checks its size and the version condition. GET needs no Origin (browsers
     * send none on same-origin GETs): the id is a 256-bit secret, and other sites cannot
     * read the answer (no CORS headers, CORP same-origin); cross-site GETs are refused.
     */
    async function vault(req, res) {
        const reply = (status, body, extra) => replyJson(res, status, body, extra)
        const method = req.method
        if (!['GET', 'PUT', 'DELETE'].includes(method)) {
            res.writeHead(405, { Allow: 'GET, PUT, DELETE', ...securityHeaders }).end()
            return
        }
        const id = String(req.headers['x-vault-id'] ?? '')
        if (!VAULT_ID.test(id)) return reply(400, { error: 'id' })
        if (!vaults) return reply(503, { error: 'unavailable' })
        const site = req.headers['sec-fetch-site']
        const foreign = (site && site !== 'same-origin') || (req.headers.origin !== undefined && !sameOrigin(req))
        if (method === 'GET' ? foreign : !sameOrigin(req)) return reply(403, { error: 'origin' })
        if (method === 'PUT' && req.headers['content-type'] !== 'application/octet-stream') return reply(415, { error: 'type' })
        // Checked before the rate limits, so a full server does not use up a client's quota.
        if (vaultSlots[method] >= vaultCaps[method]) return reply(429, { error: 'busy' })
        const creating = method === 'PUT' && req.headers['if-none-match'] === '*'
        if (!allowed(req, method === 'GET' ? 'vaultRead' : 'vaultWrite') || (creating && !allowed(req, 'vaultCreate'))) {
            return reply(429, { error: 'busy' })
        }
        // The slot is released once the reply has gone out or the socket closed; a reply
        // that takes longer than VAULT_REPLY_MS is cut off.
        vaultSlots[method]++
        const timer = setTimeout(() => res.destroy(), VAULT_REPLY_MS)
        res.once('close', () => {
            clearTimeout(timer)
            vaultSlots[method]--
        })
        try {
            if (req.method === 'GET') {
                const found = await vaults.get(id)
                if (!found) return reply(404, { error: 'none' })
                res.writeHead(200, {
                    ...securityHeaders, 'Content-Type': 'application/octet-stream',
                    'Content-Length': found.data.length, 'Cache-Control': 'no-store', ETag: found.etag
                }).end(found.data)
                return
            }
            if (req.method === 'DELETE') return reply(200, { deleted: await vaults.delete(id) })
            const data = await readBytes(req, VAULT_MAX_BLOB)
            if (data === TOO_LARGE) {
                res.once('finish', () => req.destroy())
                return reply(413, { error: 'size' }, { Connection: 'close' })
            }
            const etag = await vaults.put(id, data, {
                ifMatch: String(req.headers['if-match'] ?? ''), ifNoneMatch: String(req.headers['if-none-match'] ?? '')
            })
            return reply(200, { etag }, { ETag: etag })
        } catch (error) {
            if (res.destroyed || res.writableEnded) return // the client went away mid-request
            return error instanceof VaultError ? reply(error.status, { error: error.reason }) : reply(500, { error: 'internal' })
        }
    }

    /**
     * POST /api/calibration {secret, payload} replaces the slot's row; DELETE
     * /api/calibration {secret} removes it. The secret travels in the body, never the
     * URL, and only its SHA-256 is kept. Nothing about the request is logged or stored.
     */
    async function calibrationRoute(req, res) {
        const reply = (status, body, extra) => replyJson(res, status, body, extra)
        const method = req.method
        if (method !== 'POST' && method !== 'DELETE') {
            res.writeHead(405, { Allow: 'POST, DELETE', ...securityHeaders }).end()
            return
        }
        if (!calibration) return reply(503, { error: 'unavailable' })
        if (!sameOrigin(req)) return reply(403, { error: 'origin' })
        if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return reply(415, { error: 'type' })
        // A burst turned away by the pending cap should not use up rate-limit budget too.
        if (calibrationPending >= CALIBRATION_MAX_PENDING) return reply(429, { error: 'busy' })
        if (!allowed(req, method === 'POST' ? 'calibrationPut' : 'calibrationDelete')) return reply(429, { error: 'busy' })
        let body = null
        try { body = await readJson(req, CALIBRATION_MAX_BODY) } catch { /* client went away mid-request */ }
        if (body === TOO_LARGE) {
            res.once('finish', () => req.destroy()) // stop reading the rest of the body
            return reply(413, { error: 'body' }, { Connection: 'close' })
        }
        if (!isRecord(body) || !hasExactly(body, method === 'POST' ? ['secret', 'payload'] : ['secret'])) return reply(400, { error: 'body' })
        if (typeof body.secret !== 'string' || !SECRET.test(body.secret)) return reply(400, { error: 'secret' })
        if (method === 'POST' && !validatePayload(body.payload)) return reply(400, { error: 'payload' })
        if (calibrationPending >= CALIBRATION_MAX_PENDING) return reply(429, { error: 'busy' })
        calibrationPending++
        try {
            if (method === 'DELETE') return reply(200, { deleted: await calibration.delete(body.secret) })
            await calibration.put(body.secret, body.payload)
            return reply(200, { ok: true })
        } catch (error) {
            if (res.destroyed || res.writableEnded) return // the client went away mid-request
            return error instanceof CalibrationError ? reply(error.status, { error: error.reason }) : reply(500, { error: 'internal' })
        } finally {
            calibrationPending--
        }
    }

    async function api(req, res, action) {
        const reply = (status, body, extra) => replyJson(res, status, body, extra)
        if (req.method !== 'POST') {
            res.writeHead(405, { Allow: 'POST', ...securityHeaders }).end()
            return
        }
        if (!sameOrigin(req)) return reply(403, { error: 'origin' })
        if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return reply(415, { error: 'type' })
        if (!allowed(req, action)) return reply(429, { error: 'busy' })
        let body = null
        try { body = await readJson(req) } catch { /* client went away mid-request */ }
        if (body === TOO_LARGE) {
            res.once('finish', () => req.destroy()) // stop reading the rest of the body
            return reply(413, { error: 'body' }, { Connection: 'close' })
        }
        if (!body || typeof body !== 'object') return reply(400, { error: 'body' })
        if (inFlight >= MAX_IN_FLIGHT) return reply(503, { error: 'busy' })
        inFlight++
        try {
            const result = action === 'start' ? await relay.start()
                : action === 'check' ? await relay.check(body.ticket)
                    : await relay.exchange(body.token)
            return reply(200, result)
        } catch (error) {
            return error instanceof RelayError ? reply(error.status, { error: error.reason }) : reply(500, { error: 'internal' })
        } finally {
            inFlight--
        }
    }

    const server = createServer(async (req, res) => {
        const path = (req.url || '/').split('?')[0]
        // api() handles its own errors; the catch only keeps a dropped socket from
        // becoming an unhandled rejection, which would stop the process.
        if (path === '/api/qr/start') return api(req, res, 'start').catch(() => res.destroy())
        if (path === '/api/qr/check') return api(req, res, 'check').catch(() => res.destroy())
        if (path === '/api/token/exchange') return api(req, res, 'token').catch(() => res.destroy())
        if (path === '/api/vault') return vault(req, res).catch(() => res.destroy())
        if (path === '/api/calibration') return calibrationRoute(req, res).catch(() => res.destroy())
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            res.writeHead(405, { Allow: 'GET, HEAD', ...securityHeaders }).end()
            return
        }
        const file = resolvePath(req.url || '/', site)
        const type = file && types[extname(file)]
        if (!type) {
            res.writeHead(404, securityHeaders).end()
            return
        }
        try {
            let body = await readFile(file)
            if (extname(file) === '.html') body = Buffer.from(fillPage(body.toString('utf8'), peer))
            res.writeHead(200, { 'Content-Type': type, 'Content-Length': body.length, ...securityHeaders })
            res.end(req.method === 'HEAD' ? undefined : body)
        } catch {
            res.writeHead(404, securityHeaders).end()
        }
    })
    // Node's defaults (60 s for headers, 5 min for a request) let slow clients hold
    // sockets; every request here is small.
    server.headersTimeout = 10_000
    server.requestTimeout = 30_000 // a 1 MB backup over a slow phone connection
    return server
}

export const server = createAppServer()

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const site = process.env.SITE || 'stronghold'
    if (!SITES.includes(site)) throw new Error(`SITE must be one of ${SITES.join(', ')}`)
    const peer = peerUrl(process.env.PEER_URL)
    if (peer === null) throw new Error('PEER_URL must be an https URL (http only for localhost)')
    let vaults = null
    if (process.env.VAULT_DIR && site === 'stronghold') {
        vaults = await createVaultStore({ dir: process.env.VAULT_DIR })
        const sweep = () => vaults.sweep().catch(() => {})
        void sweep()
        setInterval(sweep, 6 * 60 * MINUTE).unref()
    }
    let calibration = null
    if (process.env.CALIBRATION_DIR && site === 'stronghold') {
        calibration = await createCalibrationStore({ dir: process.env.CALIBRATION_DIR })
        const sweep = () => calibration.sweep().catch(() => {})
        void sweep()
        setInterval(sweep, 6 * 60 * MINUTE).unref()
    }
    createAppServer({ vaults, calibration, site, peer }).listen(port, host, () =>
        console.log(`${site} site listening on http://${host}:${port}${vaults ? ', backups on' : ''}${calibration ? ', calibration on' : ''}`))
}
