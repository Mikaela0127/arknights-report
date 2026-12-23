import { LANGUAGES, initialLanguage, saveLanguage, translate } from './i18n.js'
import { PLATFORMS, buildSnippet, detectPlatform, platformNames } from './platform.js'
import { SklandError, createClient, credFromCode, normalizeCred, readAccountToken } from './skland.js'
import { encodeQr, qrPath } from './qr-code.js'
import { waitForScan } from './qr-poll.js'
import { buildExport, missingVersions, parseArchive, toStoredMatch } from './archive-core.js'
import { openArchive } from './archive-db.js'
import { nameIndex } from './report-core.js'
import { renderMatchCards, renderReport } from './report-view.js'
import { drawShareCard } from './share-card.js'
import { trackLayout } from './layout.js'
import { attachSlider } from './slider.js'
import { MAX_SEALED, createVaultApi, deriveVault, formatRecoveryCode, newRecoveryCode, readRecoveryCode, seal, unseal } from './vault.js'
import {
    CONSENT_KEY, MIN_RATED, agree, calibrationPayload, createCalibrationApi, decline, needsConsent, ratedCount,
    readConsent, shouldUpload, writeConsent
} from './calibration.js'

const $ = id => document.getElementById(id)
const MAX_IMPORT_BYTES = 200 * 1024 * 1024
const RECENT_LIMIT = 30
// Earlier versions remembered the report range here; it now always opens on 30 days.
try { globalThis.localStorage?.removeItem('abr.range') } catch { /* storage blocked */ }
const THEME_KEY = 'abr.theme'
const PICK_KEY = 'abr.role' // the role this browser updates; a uid already in the archive
const VAULT_KEY = 'abr.vault' // the recovery code, while backup is on in this browser
const VAULT_AT_KEY = 'abr.vault.at' // time of the last backup
const SVG_NS = 'http://www.w3.org/2000/svg'


const state = {
    language: initialLanguage(globalThis.localStorage, navigator),
    platform: detectPlatform({ userAgent: navigator.userAgent, maxTouchPoints: navigator.maxTouchPoints }),
    // 'cred' | 'qr' | 'token'. Phones have no console and cannot scan their own screen,
    // so they start on the official-site method.
    method: detectPlatform({ userAgent: navigator.userAgent, maxTouchPoints: navigator.maxTouchPoints }) === 'mobile' ? 'token' : 'cred',
    client: null, // holds the Cred; memory only
    roles: [], // roles of the bound account
    uid: '', // role used for fetching
    storedRoles: [], // roles known from the archive, bound or not
    pickedUid: '', // stored role chosen for updating: binding then fetches it at once
    viewUid: '', // role shown in the match list; '' = all
    showAll: false,
    range: 'month', // every visit opens on the last 30 days
    mode: 'all', // solo / team filter of the report; every visit opens on both
    reportData: { matches: [], resources: [], names: nameIndex([]) },
    busy: false,
    syncing: null, // the client a sync is running for
    // A sync is still running, even one an unbind left behind: a new one waits for it,
    // so a quick unbind and rebind never has two syncs asking Skland at once.
    running: false,
    syncAfterRun: false, // a sync asked for while an abandoned one was still running
    archive: null,
    viewSeq: 0
}
const t = (key, params) => translate(state.language, key, params)

// ---------- language ----------

function renderLanguages() {
    $('language-pick').replaceChildren(...LANGUAGES.map(({ code, name }) => {
        const option = document.createElement('option')
        option.value = code
        option.lang = code
        option.textContent = name
        option.selected = code === state.language
        return option
    }))
}

// ---------- theme and header ----------

function renderTheme() {
    const dark = document.documentElement.dataset.theme === 'dark'
    const button = $('theme-button')
    button.textContent = '☾'
    button.setAttribute('aria-pressed', String(dark))
    button.setAttribute('aria-label', t('theme.dark'))
    button.title = t('theme.dark')
}

function toggleTheme() {
    const theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'
    document.documentElement.dataset.theme = theme
    try { globalThis.localStorage?.setItem(THEME_KEY, theme) } catch { /* not saved */ }
    renderTheme()
    // The entry animation doubles as the transition between themes (intro.js).
    document.dispatchEvent(new Event('abr:replay-intro'))
}

/** Unbound: a prominent bind button. Bound: a small round badge with the role's initial. */
const pickedRole = () => state.storedRoles.find(role => role.uid === state.pickedUid)

function setPick(uid) {
    state.pickedUid = uid
    try {
        if (uid) globalThis.localStorage?.setItem(PICK_KEY, uid)
        else globalThis.localStorage?.removeItem(PICK_KEY)
    } catch { /* not remembered */ }
}

function renderAccountButton() {
    const button = $('account-button')
    const role = state.roles.find(item => item.uid === state.uid)
    const bound = Boolean(state.client)
    const picked = !bound && pickedRole()
    const label = bound ? t('account.menu', { name: role?.name || role?.uid || '—' }) : picked ? t('account.update') : t('account.bind')
    button.classList.toggle('bound', bound)
    button.textContent = bound ? Array.from(role?.name || '?')[0] : label
    button.setAttribute('aria-label', label)
    button.title = bound ? label : ''
    $('bind').hidden = bound
    $('account').hidden = !bound
    // Bound but not yet asked: the consent card stands in for the roles and sync controls.
    const asking = bound && consentPending
    $('consent').hidden = !asking
    $('account-main').hidden = asking
    $('account-menu').setAttribute('aria-labelledby', !bound ? 'bind-heading' : asking ? 'consent-heading' : 'roles-heading')
    $('bind-heading').textContent = picked ? t('known.updateHeading') : t('bind.heading')
    renderKnown()
}

/** Without a bound account: offer the roles already in this browser, or show the one picked. */
function renderKnown() {
    const picked = pickedRole()
    const offer = !state.client && !picked && state.storedRoles.length > 0
    $('known-accounts').hidden = !offer
    $('update-banner').hidden = Boolean(state.client) || !picked
    if (picked) $('update-text').textContent = t('known.updateBody', { name: picked.name || '—', uid: picked.uid })
    if (!offer) return
    $('known-list').replaceChildren(...state.storedRoles.map(role => {
        const item = document.createElement('li')
        const name = document.createElement('strong')
        name.textContent = role.name || '—'
        const meta = document.createElement('span')
        meta.className = 'note'
        meta.textContent = t('roles.uid', { uid: role.uid })
        const button = document.createElement('button')
        button.type = 'button'
        button.className = 'secondary'
        button.textContent = t('known.pick')
        button.addEventListener('click', () => {
            setPick(role.uid)
            state.viewUid = role.uid
            renderAccountButton()
            void refreshArchiveView()
        })
        item.append(name, meta, button)
        return item
    }))
}

function setLanguage(code) {
    state.language = code
    saveLanguage(globalThis.localStorage, code)
    applyLanguage()
}

function applyLanguage() {
    document.documentElement.lang = state.language
    document.title = t('app.title')
    for (const node of document.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n)
    for (const node of document.querySelectorAll('[data-i18n-placeholder]')) node.placeholder = t(node.dataset.i18nPlaceholder)
    for (const node of document.querySelectorAll('[data-i18n-label]')) node.setAttribute('aria-label', t(node.dataset.i18nLabel))
    // Status lines were written in the previous language; drop them.
    for (const id of ['copy-status', 'sync-status', 'archive-status', 'token-status', 'backup-status']) $(id).textContent = ''
    for (const id of ['bind-error', 'sync-error', 'qr-error', 'token-error', 'backup-error']) showError(id, '')
    stopQr()
    renderLanguages()
    renderTheme()
    renderMethod()
    renderRoles()
    renderAccountButton()
    renderBackup()
    renderCalibration()
    void refreshArchiveView()
}

// ---------- binding guide ----------

let placeMethodPill = null

function renderMethod() {
    for (const tab of document.querySelectorAll('.method-tab')) {
        const selected = tab.dataset.method === state.method
        tab.setAttribute('aria-selected', String(selected))
        tab.tabIndex = selected ? 0 : -1
    }
    placeMethodPill ??= attachSlider(document.querySelector('.method-tabs'), 'method')
    placeMethodPill(true)
    $('method-qr').hidden = state.method !== 'qr'
    $('method-token').hidden = state.method !== 'token'
    $('method-steps').hidden = state.method !== 'cred'
    $('step1-title').textContent = t('step1.title')
    $('step1-body').textContent = t('step1.body')
    $('step1-link').textContent = t('step1.button')
    $('step1-link').href = 'https://www.skland.com/'
    $('step3-body').textContent = t('step3.body')
    const pick = $('platform-pick')
    pick.replaceChildren(...PLATFORMS.map(id => {
        const { browser, os } = platformNames(id)
        const option = document.createElement('option')
        option.value = id
        option.textContent = id === 'mobile' ? os : `${browser} · ${os}`
        option.selected = id === state.platform
        return option
    }))
    const detected = detectPlatform({ userAgent: navigator.userAgent, maxTouchPoints: navigator.maxTouchPoints })
    $('platform-detected').textContent = t('step2.detected', platformNames(detected))
    $('platform-instruction').textContent = t(`step2.${state.platform}`, { site: 'skland.com' })
    $('snippet').textContent = buildSnippet(t('console.ok'), t('console.missing'))
    $('copy-status').textContent = ''
}

function setMethod(method) {
    if (method === state.method) return
    stopQr()
    state.method = method
    for (const id of ['bind-error', 'token-error']) showError(id, '')
    $('token-status').textContent = ''
    $('token-input').value = '' // do not keep a pasted token behind another tab
    renderMethod()
}

async function copySnippet() {
    try {
        await navigator.clipboard.writeText($('snippet').textContent)
        $('copy-status').textContent = t('step3.copied')
    } catch {
        // Clipboard refused: select the text so the player can copy it by hand.
        const range = document.createRange()
        range.selectNodeContents($('snippet'))
        getSelection().removeAllRanges()
        getSelection().addRange(range)
    }
}

function errorText(error) {
    if (!(error instanceof SklandError)) return t('err.server')
    return {
        rejected: t('err.rejected'),
        network: t('err.network'),
        signature: t('err.clock'),
        unsupported: t('err.unsupported'),
        noSeason: t('sync.noSeason')
    }[error.kind] ?? t('err.server')
}

function showError(id, text) {
    $(id).textContent = text
    $(id).hidden = !text
}

async function bind() {
    if (state.busy || qrPhase === 'binding') return
    // Clear the clipboard while the click still counts as a user gesture.
    navigator.clipboard?.writeText('').catch(() => {})
    const input = $('cred')
    const cred = normalizeCred(input.value)
    if (!cred) return showError('bind-error', t('err.format'))
    showError('bind-error', '')
    setBusy(true)
    try {
        await bindCred(cred)
        input.value = ''
    } catch (error) {
        if (error instanceof SklandError && error.kind === 'rejected') input.value = ''
        showError('bind-error', error === NO_ROLES ? t('err.noRoles') : errorText(error))
    } finally {
        setBusy(false)
    }
}

const NO_ROLES = new Error('no roles')

/**
 * Checks the Cred with Skland and makes it the bound account. Throws on failure.
 * Returns false, changing nothing, if isCurrent() turned false while Skland answered.
 */
async function bindCred(cred, isCurrent = () => true) {
    const client = createClient(cred)
    const roles = await client.roles()
    if (!isCurrent()) return false
    if (!roles.length) throw NO_ROLES
    // Updating a stored role: use it if this login has it, then fetch at once.
    const wanted = pickedRole()
    const update = wanted && roles.some(role => role.uid === wanted.uid)
    state.client = client
    state.roles = roles
    state.uid = update ? wanted.uid : roles[0].uid
    state.viewUid = state.uid
    $('token-input').value = ''
    $('sync-status').textContent = wanted && !update ? t('known.notInAccount', { name: wanted.name || wanted.uid }) : ''
    showError('sync-error', '')
    setPick(state.uid)
    // No choice stored yet for this consent version: the first import waits for one.
    consentPending = needsConsent(consent)
    syncAfterConsent = consentPending
    keepStorage()
    await state.archive?.putRoles(roles)
    await loadStoredRoles()
    renderRoles()
    renderAccountButton()
    await refreshArchiveView()
    // After the caller's finally has cleared the busy flag.
    if (update && !consentPending) setTimeout(() => void sync(), 0)
    return true
}

// ---------- QR login ----------

class RelayFailure extends Error {
    constructor(reason) {
        super(reason)
        this.reason = reason
    }
}

let qrRun = 0 // bumping it ends the scan that is still running
// 'idle', 'polling' (code shown) or 'binding' (confirmed in the app). A confirmed login
// has used up its one-time code, so only unbind() cancels it, not closing the menu.
let qrPhase = 'idle'

/** POSTs to this site's QR relay; throws RelayFailure with the relay's reason. */
async function relay(path, body = {}) {
    let response
    try {
        response = await fetch(path, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
            credentials: 'same-origin', cache: 'no-store', redirect: 'error'
        })
    } catch {
        throw new RelayFailure('network')
    }
    const data = await response.json().catch(() => null)
    if (!response.ok) throw new RelayFailure(response.status === 429 ? 'busy' : String(data?.error ?? 'server'))
    if (!data || typeof data !== 'object') throw new RelayFailure('server')
    return data
}

function drawQr(text) {
    const qr = encodeQr(text)
    const side = qr.size + 8
    const svg = document.createElementNS(SVG_NS, 'svg')
    svg.setAttribute('viewBox', `0 0 ${side} ${side}`)
    svg.setAttribute('role', 'img')
    svg.setAttribute('aria-label', t('qr.imageLabel'))
    svg.setAttribute('shape-rendering', 'crispEdges')
    const back = document.createElementNS(SVG_NS, 'rect')
    back.setAttribute('width', String(side))
    back.setAttribute('height', String(side))
    back.setAttribute('class', 'qr-light')
    const path = document.createElementNS(SVG_NS, 'path')
    path.setAttribute('d', qrPath(qr))
    path.setAttribute('class', 'qr-dark')
    svg.append(back, path)
    $('qr-box').replaceChildren(svg)
    $('qr-box').hidden = false
}

function clearQr() {
    $('qr-box').replaceChildren()
    $('qr-box').hidden = true
}

/** Ends the current scan and resets the panel; a confirmed login only if forced. */
function stopQr({ force = false } = {}) {
    if (qrPhase === 'binding' && !force) return
    qrRun++
    qrPhase = 'idle'
    clearQr()
    $('qr-status').textContent = ''
    showError('qr-error', '')
    $('qr-start').textContent = t('qr.start')
    renderLoginButtons() // the paste-Cred and token buttons wait on a confirmed QR login
}

function qrErrorText(error) {
    if (error === NO_ROLES) return t('err.noRoles')
    if (error instanceof SklandError) return error.kind === 'rejected' ? t('err.qrRejected') : errorText(error)
    return {
        busy: t('err.qrBusy'),
        network: t('err.qrNetwork'),
        expired: t('qr.expired')
    }[error?.reason] ?? `${t('err.qrFailed')} [${/^[a-z0-9_-]{1,20}$/i.test(String(error?.reason)) ? error.reason : 'client'}]`
}

const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

async function startQr() {
    if (state.busy || qrPhase !== 'idle') return
    stopQr()
    const run = qrRun
    const current = () => run === qrRun
    qrPhase = 'polling'
    $('qr-start').disabled = true
    $('qr-status').textContent = t('qr.loading')
    try {
        const { scanUrl, ticket, expiresIn } = await relay('/api/qr/start')
        if (!current()) return
        if (typeof scanUrl !== 'string' || !scanUrl.startsWith('hypergryph://scan_login?') || typeof ticket !== 'string') {
            throw new RelayFailure('server')
        }
        drawQr(scanUrl)
        $('qr-status').textContent = t('qr.waiting')
        const until = Date.now() + Math.min(Number(expiresIn) || 0, 120_000)
        const code = await waitForScan({
            check: () => relay('/api/qr/check', { ticket }),
            until, current, pause,
            onScanned: () => { $('qr-status').textContent = t('qr.scanned') },
            expired: () => new RelayFailure('expired')
        })
        if (!current()) return
        qrPhase = 'binding'
        setBusy(state.busy) // locks the paste-Cred button until this login is done
        clearQr()
        $('qr-status').textContent = t('qr.binding')
        const cred = await credFromCode(code)
        // A sync or import may have started while the code was shown: let it finish.
        while (state.busy && current()) await pause(250)
        if (!current()) return
        setBusy(true)
        try {
            if (!await bindCred(cred, current)) return
        } finally {
            // Always: an unbind during the last steps of bindCred() leaves the lock to it.
            setBusy(false)
        }
        if (current()) stopQr({ force: true })
    } catch (error) {
        if (!current()) return
        qrPhase = 'idle'
        clearQr()
        $('qr-status').textContent = ''
        showError('qr-error', qrErrorText(error))
        $('qr-start').textContent = t('qr.restart')
        renderLoginButtons()
    }
}

// ---------- official-site token ----------

function tokenErrorText(error) {
    if (error === NO_ROLES) return t('err.noRoles')
    if (error instanceof SklandError) return error.kind === 'rejected' ? t('err.tokenRejected') : errorText(error)
    return {
        rejected: t('err.tokenRejected'),
        token: t('err.tokenFormat'),
        busy: t('err.qrBusy'),
        network: t('err.qrNetwork')
    }[error?.reason] ?? `${t('err.tokenFailed')} [${/^[a-z0-9_-]{1,20}$/i.test(String(error?.reason)) ? error.reason : 'client'}]`
}

/** Official-site method: the relay trades the token for a code, the page the code for a Cred. */
async function bindToken() {
    if (state.busy || qrPhase === 'binding') return
    const input = $('token-input')
    const { token, error } = readAccountToken(input.value)
    if (!token) return showError('token-error', t(error === 'login' ? 'err.tokenLogin' : 'err.tokenFormat'))
    // Clear the clipboard while the click still counts as a user gesture.
    navigator.clipboard?.writeText('').catch(() => {})
    showError('token-error', '')
    $('token-status').textContent = t('token.binding')
    setBusy(true)
    try {
        const { code } = await relay('/api/token/exchange', { token })
        await bindCred(await credFromCode(code))
        input.value = ''
    } catch (failure) {
        // Keep the token for a retry only when the failure was not about the token itself.
        const spent = ['rejected', 'token'].includes(failure?.reason) || failure === NO_ROLES
            || (failure instanceof SklandError && failure.kind === 'rejected')
        if (spent) input.value = ''
        showError('token-error', tokenErrorText(failure))
    } finally {
        $('token-status').textContent = ''
        setBusy(false)
    }
}

function unbind() {
    stopQr({ force: true })
    // A sync still running sees state.client change and stops before its next request.
    state.client = null
    state.roles = []
    state.uid = ''
    consentPending = false
    syncAfterConsent = false
    $('cred').value = ''
    $('token-input').value = ''
    renderAccountButton()
    $('sync-status').textContent = ''
    showError('sync-error', '')
    // A sync for this client never releases the lock once unbound: release it here.
    // An import, delete, backup or login in progress keeps it until it finishes.
    state.syncAfterRun = false
    if (state.syncing) {
        state.syncing = null
        setBusy(false)
    } else setBusy(state.busy)
    void refreshArchiveView()
}

/** The three login buttons: locked while busy and while a confirmed QR login finishes. */
function renderLoginButtons() {
    $('bind-button').disabled = state.busy || qrPhase === 'binding'
    $('token-button').disabled = state.busy || qrPhase === 'binding'
    $('qr-start').disabled = state.busy || qrPhase !== 'idle'
}

function setBusy(busy) {
    state.busy = busy
    renderLoginButtons()
    $('sync-button').disabled = busy || state.running || consentPending || !state.client || !state.uid || !state.archive
    // The bind that raised the consent card is still finishing: an answer now would lose its import.
    $('consent-no').disabled = busy
    $('consent-yes').disabled = busy
    for (const button of $('roles').querySelectorAll('button')) button.disabled = busy || button.dataset.uid === state.uid
    const noArchive = !state.archive
    $('export-button').disabled = busy || noArchive
    $('clear-button').disabled = busy || noArchive
    $('import-file').disabled = busy || noArchive
    $('import-label').classList.toggle('disabled', busy || noArchive)
    renderBackup()
    if (!busy) drainBackup()
}

// ---------- roles and sync ----------

function renderRoles() {
    const list = $('roles')
    list.replaceChildren(...state.roles.map(role => {
        const item = document.createElement('li')
        item.className = role.uid === state.uid ? 'selected' : ''
        const name = document.createElement('strong')
        name.textContent = role.name || '—'
        const meta = document.createElement('span')
        meta.className = 'note'
        meta.textContent = [role.channel && t('roles.server', { channel: role.channel }), t('roles.uid', { uid: role.uid })]
            .filter(Boolean).join(' · ')
        const button = document.createElement('button')
        button.type = 'button'
        button.className = 'secondary'
        button.dataset.uid = role.uid
        button.textContent = t('roles.select')
        button.addEventListener('click', () => {
            if (state.busy) return
            state.uid = role.uid
            state.viewUid = role.uid
            setPick(role.uid)
            $('sync-status').textContent = ''
            showError('sync-error', '')
            renderRoles()
            renderAccountButton()
            void refreshArchiveView()
        })
        item.append(name, meta, button)
        return item
    }))
    setBusy(state.busy)
}

async function sync() {
    if (state.busy || consentPending || !state.client || !state.uid || !state.archive) return
    // A sync an unbind left behind is still running: this one (the sync after a bind;
    // the button is disabled meanwhile) runs once that one ends.
    if (state.running) { state.syncAfterRun = true; return }
    const { client, uid } = state
    const stillBound = () => state.client === client
    state.running = true
    setBusy(true)
    state.syncing = client
    showError('sync-error', '')
    $('sync-status').textContent = t('sync.running')
    try {
        const current = await client.resource(uid)
        if (!stillBound()) return
        const seasonId = String(current?.versionInfo?.seasonId ?? '')
        const versionId = String(current?.versionInfo?.versionId ?? '')
        if (!seasonId) throw new SklandError('noSeason')
        const records = await client.history(uid, seasonId)
        if (!stillBound()) return
        const seenAt = Date.now()
        const matches = records.map(raw => toStoredMatch(uid, raw, seenAt, seasonId)).filter(Boolean)
        const added = await state.archive.putMatches(matches)

        // Keep the metadata each stored version needs; older versions one at a time.
        const have = await state.archive.resourceKeys()
        const known = (season, version) => have.has(JSON.stringify([season, version]))
        const resources = []
        if (versionId && !known(seasonId, versionId)) resources.push({ seasonId, versionId, fetchedAt: seenAt, data: current })
        for (const version of missingVersions(seasonId, records, known)) {
            if (version === versionId) continue
            if (!stillBound()) return
            let older = null
            try {
                older = await client.resource(uid, seasonId, version)
            } catch (error) {
                // An old version Skland no longer serves is skipped; a lost connection or Cred stops the loop.
                if (!(error instanceof SklandError) || error.kind !== 'server') throw error
            }
            if (String(older?.versionInfo?.seasonId) === seasonId && String(older?.versionInfo?.versionId) === version) {
                resources.push({ seasonId, versionId: version, fetchedAt: Date.now(), data: older })
            }
        }
        if (!stillBound()) return
        await state.archive.putResources(resources)

        const total = await state.archive.countMatches(uid)
        if (stillBound() && state.uid === uid) $('sync-status').textContent = t('sync.done', { total, added })
        if (added || resources.length) requestBackup()
        requestCalibration()
    } catch (error) {
        if (stillBound() && state.uid === uid) {
            $('sync-status').textContent = ''
            showError('sync-error', errorText(error))
        }
    } finally {
        state.running = false
        if (stillBound()) {
            state.syncing = null
            setBusy(false)
        } else setBusy(state.busy) // an abandoned sync: the button may be used again
        if (state.syncAfterRun) {
            state.syncAfterRun = false
            setTimeout(() => void sync(), 0)
        }
        await loadStoredRoles()
        await refreshArchiveView()
    }
}

// ---------- archive ----------

async function loadStoredRoles() {
    if (!state.archive) return
    state.storedRoles = await state.archive.getRoles()
}

function knownRoles() {
    const roles = new Map(state.storedRoles.map(role => [role.uid, role]))
    for (const role of state.roles) roles.set(role.uid, role)
    return [...roles.values()]
}

function renderRoleFilter(roles) {
    const select = $('matches-role')
    const options = [{ uid: '', label: t('matches.allRoles') }, ...roles.map(role => ({
        uid: role.uid, label: `${role.name || '—'} · ${t('roles.uid', { uid: role.uid })}`
    }))]
    select.replaceChildren(...options.map(({ uid, label }) => {
        const option = document.createElement('option')
        option.value = uid
        option.textContent = label
        option.selected = uid === state.viewUid
        return option
    }))
    $('matches-filter').hidden = roles.length < 2
}

async function refreshArchiveView() {
    const seq = ++state.viewSeq
    if (!state.archive) {
        $('archive-count').textContent = t('archive.unavailable')
        setBusy(state.busy)
        return
    }
    const roles = knownRoles()
    if (state.viewUid && !roles.some(role => role.uid === state.viewUid)) state.viewUid = ''
    const viewUid = state.viewUid
    const [total, everything, resources] = await Promise.all([
        state.archive.countMatches(),
        state.archive.recentMatches(viewUid || null, 0),
        state.archive.getResources()
    ])
    if (seq !== state.viewSeq) return // a newer refresh started meanwhile
    const shownTotal = everything.length
    const matches = state.showAll ? everything : everything.slice(0, RECENT_LIMIT)
    state.reportData = { matches: everything, resources, names: nameIndex(resources) }
    renderReportView()
    $('archive-count').textContent = t('archive.count', { n: total })
    $('welcome').hidden = total > 0 || Boolean(state.client)
    renderRoleFilter(roles)
    const roleNames = new Map(roles.map(role => [role.uid, role.name || role.uid]))
    $('matches-empty').hidden = matches.length > 0
    renderMatchCards($('matches-list'), {
        matches, names: state.reportData.names, roleNames: !viewUid && roles.length > 1 ? roleNames : null, t, language: state.language
    })
    const limited = matches.length < shownTotal
    $('matches-limited').hidden = !limited
    $('matches-limited').textContent = limited ? t('matches.limited', { shown: matches.length, n: shownTotal }) : ''
    $('show-all').hidden = !limited
    setBusy(state.busy)
}

/** Draws the report from the data the last archive refresh read; no IndexedDB access. */
function renderReportView() {
    const { matches, resources, names } = state.reportData
    const root = $('report')
    root.hidden = matches.length === 0
    if (!matches.length) return root.replaceChildren()
    renderReport(root, {
        matches,
        resources,
        names,
        range: state.range,
        mode: state.mode,
        now: Date.now(),
        t,
        language: state.language,
        onShare: openShare,
        onRange: range => {
            state.range = range
            renderReportView()
        },
        onMode: mode => {
            state.mode = mode
            renderReportView()
        }
    })
}

// ---------- share image ----------

const isPhone = () => detectPlatform({ userAgent: navigator.userAgent, maxTouchPoints: navigator.maxTouchPoints }) === 'mobile'
let shareImage = null // { blob, name } of the image in the open preview

/** Draws the report as an image and shows it; saving waits for the player's click. */
async function openShare(card) {
    const dialog = $('share-dialog')
    const phone = isPhone()
    shareImage = null
    $('share-image').removeAttribute('src')
    $('share-image').alt = t('share.alt')
    $('share-save').textContent = t(phone ? 'share.save' : 'share.download')
    $('share-save').disabled = true
    $('share-hint').textContent = phone ? t('share.hintPhone') : ''
    $('share-hint').hidden = !phone
    $('share-status').textContent = t('share.drawing')
    showError('share-error', '')
    if (!dialog.open) dialog.showModal()
    try {
        await document.fonts?.ready
        const roles = knownRoles()
        const viewed = state.viewUid ? roles.find(role => role.uid === state.viewUid) : roles.length === 1 ? roles[0] : null
        const canvas = drawShareCard(document.createElement('canvas'), { ...card, name: viewed?.name && viewed.name !== viewed.uid ? viewed.name : '', host: location.host },
            { fontFamily: getComputedStyle(document.body).fontFamily })
        const blob = await new Promise((resolve, reject) => canvas.toBlob(value => (value ? resolve(value) : reject(new Error('blob'))), 'image/png'))
        // A data URL: the CSP allows data: images, not blob: ones.
        $('share-image').src = canvas.toDataURL('image/png')
        shareImage = { blob, name: `stronghold-report-${new Date().toISOString().slice(0, 10)}.png` }
        $('share-save').disabled = false
        $('share-status').textContent = ''
    } catch {
        $('share-status').textContent = ''
        showError('share-error', t('share.failed'))
    }
}

/** Phone: the system share sheet (Save Image puts it in the photo album); else a download. */
let sharing = false

async function saveShare() {
    if (!shareImage || sharing) return // a second tap while the share sheet is open
    sharing = true
    try {
        await exportShare(shareImage)
    } finally {
        sharing = false
    }
}

async function exportShare({ blob, name }) {
    if (isPhone()) {
        const file = new File([blob], name, { type: 'image/png' })
        if (navigator.canShare?.({ files: [file] })) {
            try {
                await navigator.share({ files: [file] })
                return
            } catch (error) {
                if (error?.name === 'AbortError') return // the player closed the sheet
            }
        }
    }
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = name
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

async function exportArchive() {
    if (state.busy || !state.archive) return
    const data = buildExport(await state.archive.dump(), Date.now())
    const blob = new Blob([JSON.stringify(data)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `arknights-battle-report-${new Date().toISOString().slice(0, 10)}.json`
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

async function importArchive(event) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || state.busy || !state.archive) return
    setBusy(true)
    try {
        if (file.size > MAX_IMPORT_BYTES) throw new Error('too large')
        const { roles, matches, resources } = parseArchive(JSON.parse(await file.text()))
        const added = await state.archive.putMatches(matches)
        await state.archive.putRoles(roles)
        await state.archive.putResources(resources)
        $('archive-status').textContent = t('archive.imported', { added, skipped: matches.length - added })
        requestBackup()
    } catch {
        $('archive-status').textContent = t('archive.importError')
    } finally {
        setBusy(false)
    }
    await loadStoredRoles()
    renderAccountButton()
    await refreshArchiveView()
}

async function clearArchive() {
    if (state.busy || !state.archive) return
    if (!confirm(t('archive.clearConfirm'))) return
    setBusy(true)
    try {
        await state.archive.clear()
        setPick('')
        // Left on, the next visit would pull everything back from the backup.
        forgetVault()
    } finally {
        setBusy(false)
    }
    $('archive-status').textContent = ''
    await loadStoredRoles()
    renderAccountButton()
    await refreshArchiveView()
}

// ---------- recovery-code backup ----------

const vaultApi = createVaultApi()
let vault = null // { code, id, key } while backup is on
let pendingCode = '' // a new code shown but not yet confirmed
let backupQueued = false // new matches arrived while the archive was busy
// Backups take the same lock as sync, import and clear (state.busy), so a backup never
// uploads an archive that is being cleared or written.

const storage = {
    get: key => { try { return globalThis.localStorage?.getItem(key) ?? '' } catch { return '' } },
    set: (key, value) => { try { globalThis.localStorage?.setItem(key, value) } catch { /* not kept */ } },
    remove: key => { try { globalThis.localStorage?.removeItem(key) } catch { /* nothing */ } }
}

async function openVault(code) {
    const seed = await readRecoveryCode(code)
    if (!seed) return null
    return { code: await formatRecoveryCode(seed), ...await deriveVault(seed) }
}

function vaultErrorText(error) {
    const kind = error?.kind
    return t({
        network: 'backup.err.network', busy: 'backup.err.busy', unavailable: 'backup.err.unavailable', full: 'backup.err.full',
        size: 'backup.err.size', conflict: 'backup.err.busy', corrupt: 'backup.err.corrupt', notFound: 'backup.err.notFound',
        format: 'backup.err.format'
    }[kind] ?? 'backup.err.server')
}

function renderBackup() {
    const on = Boolean(vault)
    $('backup-off').hidden = on || Boolean(pendingCode)
    $('backup-new').hidden = !pendingCode
    $('backup-on').hidden = !on
    $('backup-new-code').textContent = pendingCode
    if (on) {
        const at = Number(storage.get(VAULT_AT_KEY))
        $('backup-state').textContent = at
            ? t('backup.onSince', { time: new Date(at).toLocaleString(state.language) })
            : t('backup.onNever')
    }
    const busy = state.busy || !state.archive
    for (const id of ['backup-create', 'backup-restore-button', 'backup-confirm', 'backup-now', 'backup-delete', 'backup-forget']) {
        $(id).disabled = busy
    }
}

/** Asks for a quiet backup; it runs once the archive is free. */
function requestBackup() {
    backupQueued = true
    drainBackup()
}

function drainBackup() {
    if (!backupQueued || state.busy) return
    backupQueued = false
    if (vault && state.archive) setTimeout(() => void backupNow({ quiet: true }), 0)
}

/** Turns backup off in this browser only; the backup on the server stays. */
function forgetVault() {
    vault = null
    backupQueued = false
    storage.remove(VAULT_KEY)
    storage.remove(VAULT_AT_KEY)
    $('backup-shown-code').hidden = true
    $('backup-shown-code').textContent = ''
    renderBackup()
}

/** A pulled backup's contents. A blob that fails to decrypt or parse is 'corrupt'. */
async function openBackup(current, remote) {
    try {
        return parseArchive(await unseal(current, remote.bytes))
    } catch {
        throw Object.assign(new Error('corrupt'), { kind: 'corrupt' })
    }
}

/** Adds a backup's contents to this browser's archive; returns how many matches were new. */
async function mergeBackup({ roles, matches, resources }) {
    const added = await state.archive.putMatches(matches)
    await state.archive.putRoles(roles)
    await state.archive.putResources(resources)
    return added
}

const counts = ({ roles, matches, resources }) => `${roles.length}/${matches.length}/${resources.length}`

/**
 * Uploads this browser's archive, unless the backup already holds all of it: after the
 * merge the archive contains the backup, so equal counts mean nothing is missing there.
 * Returns false when another browser wrote first (the version check failed).
 */
async function pushIfNeeded(current, remoteArchive, etag) {
    const dump = await state.archive.dump()
    if (remoteArchive && counts(dump) === counts(remoteArchive)) return true
    const local = buildExport(dump, Date.now())
    let sealed = await seal(current, local)
    // Game metadata can be fetched again; matches cannot. Drop it before failing.
    if (sealed.length > MAX_SEALED) sealed = await seal(current, { ...local, resources: [] })
    if (sealed.length > MAX_SEALED) throw Object.assign(new Error('size'), { kind: 'size' })
    try {
        await vaultApi.push(current.id, sealed, etag)
        return true
    } catch (error) {
        if (error?.kind === 'conflict') return false
        throw error
    }
}

async function refreshAfterMerge() {
    await loadStoredRoles()
    renderAccountButton()
    await refreshArchiveView()
}

/**
 * Pulls the backup, merges it into this browser, then uploads the merged archive if the
 * backup lacks anything. Another browser writing in between makes the upload fail its
 * version check, so it starts over from the newer backup. A backup that cannot be read
 * is never overwritten.
 */
async function backupNow({ quiet = false } = {}) {
    if (!vault || !state.archive) return
    if (state.busy) {
        if (quiet) backupQueued = true
        return
    }
    const current = vault
    setBusy(true)
    showError('backup-error', '')
    if (!quiet) $('backup-status').textContent = t('backup.running')
    let added = 0
    let merged = false
    try {
        for (let attempt = 0; ; attempt++) {
            const remote = await vaultApi.pull(current.id)
            if (vault !== current) return
            const remoteArchive = remote ? await openBackup(current, remote) : null
            if (remoteArchive) {
                added += await mergeBackup(remoteArchive)
                merged = true
            }
            if (await pushIfNeeded(current, remoteArchive, remote?.etag ?? '')) break
            if (attempt >= 2) throw Object.assign(new Error('conflict'), { kind: 'conflict' })
        }
        storage.set(VAULT_AT_KEY, String(Date.now()))
        // A quiet run with nothing new leaves the line as it is (it may hold a restore result).
        if (added) $('backup-status').textContent = t('backup.doneAdded', { added })
        else if (!quiet) $('backup-status').textContent = t('backup.done')
    } catch (error) {
        // An automatic run while offline or rate-limited stays silent; it runs again later.
        if (!quiet || !['network', 'busy'].includes(error?.kind)) {
            $('backup-status').textContent = ''
            showError('backup-error', vaultErrorText(error))
        }
    } finally {
        try {
            if (merged) await refreshAfterMerge()
        } finally {
            setBusy(false)
        }
    }
}

async function createBackup() {
    $('backup-status').textContent = ''
    showError('backup-error', '')
    try {
        pendingCode = await newRecoveryCode()
    } catch {
        showError('backup-error', t('backup.err.unavailable')) // no Web Crypto (not a secure context)
    }
    renderBackup()
}

async function confirmBackup() {
    if (!pendingCode || state.busy) return
    const code = pendingCode
    pendingCode = '' // taken at once, so a second click does nothing
    setBusy(true)
    try {
        vault = await openVault(code)
        storage.set(VAULT_KEY, vault.code)
        storage.remove(VAULT_AT_KEY)
    } catch {
        showError('backup-error', t('backup.err.unavailable'))
    } finally {
        setBusy(false)
    }
    await backupNow()
}

async function restoreBackup() {
    if (state.busy || !state.archive) return
    setBusy(true) // before the first await, so a second click does nothing
    showError('backup-error', '')
    $('backup-status').textContent = t('backup.restoring')
    let restored = false
    try {
        const opened = await openVault($('backup-code-input').value)
            .catch(() => { throw Object.assign(new Error('crypto'), { kind: 'unavailable' }) })
        if (!opened) throw Object.assign(new Error('format'), { kind: 'format' })
        const remote = await vaultApi.pull(opened.id)
        if (!remote) throw Object.assign(new Error('none'), { kind: 'notFound' })
        const archive = await openBackup(opened, remote)
        const added = await mergeBackup(archive)
        vault = opened
        storage.set(VAULT_KEY, opened.code)
        storage.remove(VAULT_AT_KEY)
        restored = true
        $('backup-code-input').value = ''
        $('backup-restore').hidden = true
        $('backup-status').textContent = t('backup.restored', { added })
        // Matches only this browser had go into the backup too; a conflict retries later.
        if (await pushIfNeeded(opened, archive, remote.etag)) storage.set(VAULT_AT_KEY, String(Date.now()))
        else backupQueued = true
    } catch (error) {
        if (!restored) $('backup-status').textContent = ''
        showError('backup-error', vaultErrorText(error))
    } finally {
        try {
            if (restored) await refreshAfterMerge()
        } finally {
            setBusy(false)
        }
    }
}

async function deleteBackup() {
    if (!vault || state.busy) return
    if (!confirm(t('backup.deleteConfirm'))) return
    setBusy(true)
    try {
        await vaultApi.remove(vault.id)
        forgetVault()
        $('backup-status').textContent = t('backup.deleted')
        showError('backup-error', '')
    } catch (error) {
        showError('backup-error', vaultErrorText(error))
    } finally {
        setBusy(false)
    }
}

function forgetBackup() {
    if (!vault || state.busy) return
    if (!confirm(t('backup.forgetConfirm'))) return
    forgetVault()
    $('backup-status').textContent = t('backup.forgotten')
    showError('backup-error', '')
}

// ---------- anonymous calibration sharing ----------

const calibApi = createCalibrationApi()
let consent = readConsent(globalThis.localStorage) // { version, choice, secret?, lastUpload?, lastCount? } or null
let consentPending = false // bound with no stored choice: the first import waits for one
let syncAfterConsent = false
// Uploads and deletions run one at a time, so a deletion always lands after an upload
// that started before it. They read the archive but never take its lock (state.busy).
let calibChain = Promise.resolve()
let calibNote = null // [key, params] for the Data menu's status line
let persistAsked = false

const saveConsent = next => {
    consent = next
    writeConsent(globalThis.localStorage, next)
}

/** Asks once per visit that the browser keep this site's storage; failures do not matter. */
function keepStorage() {
    if (persistAsked) return
    persistAsked = true
    try { navigator.storage?.persist?.().catch(() => {}) } catch { /* not supported */ }
}

/** The role whose matches are summarised: the bound or picked one, else the only one stored. */
function calibrationUid() {
    if (state.uid) return state.uid
    if (state.pickedUid) return state.pickedUid
    return state.storedRoles.length === 1 ? state.storedRoles[0].uid : ''
}

async function calibrationInput() {
    const uid = calibrationUid()
    if (!state.archive || !uid) return { stored: [], resources: [] }
    const [stored, resources] = await Promise.all([state.archive.recentMatches(uid, 0), state.archive.getResources()])
    return { stored, resources }
}

function calibErrorKey(error) {
    return { network: 'calibShare.err.network', busy: 'calibShare.err.network', unavailable: 'calibShare.err.unavailable' }[error?.kind]
        ?? 'calibShare.err.server'
}

function renderCalibration() {
    const on = consent?.choice === 'yes' && !needsConsent(consent)
    $('calib-toggle').checked = on
    $('calib-delete').hidden = !consent?.secret
    let text = ''
    if (calibNote) text = t(...calibNote)
    else if (on && consent.lastUpload) text = t('calibShare.since', { time: new Date(consent.lastUpload).toLocaleString(state.language) })
    else if (on) text = t('calibShare.waiting', { n: MIN_RATED })
    else text = t('calibShare.off')
    $('calib-status').textContent = text
}

/** Queues a quiet upload check; shouldUpload decides whether anything is sent. */
function requestCalibration() {
    if (needsConsent(consent) || consent.choice !== 'yes' || !state.archive) return
    calibChain = calibChain.then(uploadCalibration).catch(() => {})
}

async function uploadCalibration() {
    const current = consent
    if (current?.choice !== 'yes') return
    const { stored, resources } = await calibrationInput()
    const count = ratedCount(stored)
    const now = Date.now()
    if (!shouldUpload(current, count, now)) return
    const payload = calibrationPayload(stored, resources)
    // Withdrawn while the archive was read: the queued deletion follows this task.
    if (!payload || consent?.choice !== 'yes' || consent.secret !== current.secret) return
    try {
        await calibApi.upload(current.secret, payload)
        // Recorded only if the slot is still the one uploaded to.
        if (consent?.secret === current.secret) saveConsent({ ...consent, lastUpload: now, lastCount: count })
        calibNote = null
    } catch (error) {
        calibNote = [calibErrorKey(error)]
    }
    renderCalibration()
}

/** Deletes this browser's row, then forgets its secret. Uploads stop at once. */
function withdrawCalibration({ announce = true } = {}) {
    saveConsent(decline(consent))
    calibNote = null
    renderCalibration()
    calibChain = calibChain.then(async () => {
        const secret = consent?.secret
        if (!secret) return
        try {
            const deleted = await calibApi.remove(secret)
            // Switched back on meanwhile: start over with a new slot, and say nothing of the deletion.
            const again = consent?.choice === 'yes'
            if (consent?.secret === secret) {
                saveConsent(again ? agree(null) : decline(null))
                if (again) requestCalibration()
            }
            calibNote = announce && !again ? [deleted ? 'calibShare.deleted' : 'calibShare.nothing'] : null
        } catch {
            // The secret stays, so "Delete my contributed data" can try again. Switched
            // back on meanwhile, the same slot simply goes on being replaced.
            calibNote = consent?.choice === 'yes' ? null : ['calibShare.err.delete']
        }
        renderCalibration()
    }).catch(() => {})
}

/** A choice from the consent card, the Data-menu switch or the delete button. */
function chooseCalibration(yes, { announce = !consentPending } = {}) {
    if (yes) {
        saveConsent(agree(consent))
        calibNote = null
    } else if (consent?.secret) withdrawCalibration({ announce })
    else saveConsent(decline(consent))
    const continueImport = consentPending && syncAfterConsent
    consentPending = false
    syncAfterConsent = false
    renderAccountButton()
    renderCalibration()
    setBusy(state.busy)
    // Either answer continues the import; the upload check follows the new matches.
    if (continueImport && state.client) syncWhenIdle(state.client)
    else if (yes) requestCalibration()
}

/** Starts the held import once whatever holds the archive lock has finished. */
function syncWhenIdle(client) {
    if (state.client !== client) return
    if (state.busy) setTimeout(() => syncWhenIdle(client), 250)
    else void sync()
}

/** Deleting is also an answer to a pending consent question: no. */
function deleteContribution() {
    if (!consent?.secret) return
    if (!confirm(t('calibShare.deleteConfirm'))) return
    chooseCalibration(false, { announce: true })
}

/** Another tab changed the choice: follow it, so a withdrawal there stops uploads here. */
function followConsent(event) {
    if (event.key !== CONSENT_KEY && event.key !== null) return
    consent = readConsent(globalThis.localStorage)
    calibNote = null
    renderCalibration()
}

/**
 * Opens a dialog from a control, inside the same menu: a modal opened outside an open
 * popover would close that popover, and with it the consent card.
 */
function openDialog(dialog, opener) {
    const popover = opener?.closest('[popover]')
    // The menu was closed while the preview was being built: a modal inside a hidden
    // popover would not show, yet would leave the page inert.
    if (popover && !popover.matches(':popover-open')) return
    const host = popover ?? document.querySelector('main')
    if (dialog.parentElement !== host) host.append(dialog)
    if (!dialog.open) dialog.showModal()
}

async function openPreview(opener) {
    const dialog = $('preview-dialog')
    const { stored, resources } = await calibrationInput()
    const payload = calibrationPayload(stored, resources)
    $('preview-note').textContent = payload ? t('preview.note') : t('preview.none', { n: ratedCount(stored), min: MIN_RATED })
    $('preview-json').textContent = payload ? JSON.stringify(payload, null, 2) : ''
    $('preview-json').hidden = !payload
    openDialog(dialog, opener)
}

// ---------- start ----------

async function start() {
    $('language-pick').addEventListener('change', event => setLanguage(event.target.value))
    // Menus open below the header and fit the visible area (layout.js).
    trackLayout()
    $('theme-button').addEventListener('click', toggleTheme)
    $('platform-pick').addEventListener('change', event => {
        state.platform = event.target.value
        renderMethod()
    })
    const tabs = [...document.querySelectorAll('.method-tab')]
    for (const tab of tabs) {
        tab.addEventListener('click', () => setMethod(tab.dataset.method))
        tab.addEventListener('keydown', event => {
            const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key]
            if (!step) return
            event.preventDefault()
            const next = tabs[(tabs.indexOf(tab) + step + tabs.length) % tabs.length]
            setMethod(next.dataset.method)
            next.focus()
        })
    }
    $('qr-start').addEventListener('click', startQr)
    $('token-button').addEventListener('click', bindToken)
    $('token-input').addEventListener('keydown', event => {
        if (event.key === 'Enter') {
            event.preventDefault()
            void bindToken()
        }
    })
    // Closing the account menu ends a scan in progress.
    $('account-menu').addEventListener('toggle', event => {
        if (event.newState === 'closed') stopQr()
    })
    $('copy-snippet').addEventListener('click', copySnippet)
    $('bind-button').addEventListener('click', bind)
    $('cred').addEventListener('keydown', event => {
        if (event.key === 'Enter') {
            event.preventDefault()
            void bind()
        }
    })
    $('sync-button').addEventListener('click', sync)
    $('unbind-button').addEventListener('click', unbind)
    $('export-button').addEventListener('click', exportArchive)
    $('share-save').addEventListener('click', saveShare)
    $('share-close').addEventListener('click', () => $('share-dialog').close())
    // A click on the backdrop closes it too: the dialog has no padding of its own, so
    // only a click outside its box lands on the dialog element itself.
    $('share-dialog').addEventListener('click', event => { if (event.target === event.currentTarget) event.currentTarget.close() })
    $('import-file').addEventListener('change', importArchive)
    $('clear-button').addEventListener('click', clearArchive)
    $('matches-role').addEventListener('change', event => {
        state.viewUid = event.target.value
        state.showAll = false
        void refreshArchiveView()
    })
    $('show-all').addEventListener('click', () => {
        state.showAll = true
        void refreshArchiveView()
    })
    $('backup-create').addEventListener('click', () => void createBackup())
    $('backup-copy').addEventListener('click', () => {
        navigator.clipboard?.writeText(pendingCode).then(() => { $('backup-status').textContent = t('backup.copied') }, () => {})
    })
    $('backup-confirm').addEventListener('click', () => void confirmBackup())
    $('backup-cancel').addEventListener('click', () => {
        pendingCode = ''
        renderBackup()
    })
    $('backup-restore-open').addEventListener('click', () => {
        $('backup-restore').hidden = !$('backup-restore').hidden
        if ($('backup-restore').hidden) $('backup-code-input').value = ''
        else $('backup-code-input').focus()
    })
    $('backup-restore-button').addEventListener('click', () => void restoreBackup())
    $('backup-code-input').addEventListener('keydown', event => {
        if (event.key === 'Enter') {
            event.preventDefault()
            void restoreBackup()
        }
    })
    $('backup-now').addEventListener('click', () => void backupNow())
    $('backup-show').addEventListener('click', () => {
        const shown = $('backup-shown-code')
        shown.hidden = !shown.hidden
        shown.textContent = shown.hidden ? '' : vault?.code ?? ''
    })
    $('backup-delete').addEventListener('click', () => void deleteBackup())
    $('backup-forget').addEventListener('click', forgetBackup)
    $('update-other').addEventListener('click', () => {
        setPick('')
        renderAccountButton()
    })
    $('consent-no').addEventListener('click', () => chooseCalibration(false))
    $('consent-yes').addEventListener('click', () => chooseCalibration(true))
    $('calib-toggle').addEventListener('change', event => chooseCalibration(event.target.checked))
    $('calib-delete').addEventListener('click', deleteContribution)
    globalThis.addEventListener('storage', followConsent)
    for (const button of document.querySelectorAll('[data-calib-preview]')) button.addEventListener('click', () => void openPreview(button))
    for (const button of document.querySelectorAll('[data-privacy]')) button.addEventListener('click', () => openDialog($('privacy-dialog'), button))
    for (const dialog of [$('preview-dialog'), $('privacy-dialog')]) {
        dialog.addEventListener('click', event => { if (event.target === event.currentTarget) event.currentTarget.close() })
        for (const button of dialog.querySelectorAll('[data-close-dialog]')) button.addEventListener('click', () => dialog.close())
    }
    try {
        state.archive = await openArchive()
        await loadStoredRoles()
        let saved = ''
        try { saved = globalThis.localStorage?.getItem(PICK_KEY) ?? '' } catch { /* none */ }
        if (state.storedRoles.some(role => role.uid === saved)) {
            state.pickedUid = saved
            state.viewUid = saved
        }
    } catch {
        state.archive = null
    }
    vault = await openVault(storage.get(VAULT_KEY)).catch(() => null)
    applyLanguage()
    // Matches saved from another device arrive on open.
    if (vault) void backupNow({ quiet: true })
    requestCalibration()
}

void start()
