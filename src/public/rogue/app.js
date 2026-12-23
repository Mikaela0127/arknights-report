// The Integrated Strategies (集成战略) site: a site of its own (the server runs it with
// SITE=rogue, at the root of its own domain), sharing the Skland client, the login relay
// and the look with the Stronghold Protocol site. Login works as there (paste a Cred,
// scan a QR code, or an official-site token); the Cred is held in memory only. Runs go to
// this site's own IndexedDB database.
// Shared modules are imported as '../x.js': in the browser that resolves to '/x.js' at
// the site root, where the server serves the shared file; in the repo it names the file.
import { LANGUAGES, initialLanguage, saveLanguage } from '../i18n.js'
import { PLATFORMS, buildSnippet, detectPlatform, platformNames } from '../platform.js'
import { SklandError, createClient, credFromCode, normalizeCred, readAccountToken } from '../skland.js'
import { encodeQr, qrPath } from '../qr-code.js'
import { waitForScan } from '../qr-poll.js'
import { trackLayout } from '../layout.js'
import { attachSlider } from '../slider.js'
import { BOOTSTRAP_TOPIC, collectRogue, runsFromResponse, topicInfoFrom, topicOrder } from './core.js'
import { openRogueStore } from './db.js'
import { rogueTranslate } from './rogue-strings.js'
import { renderRogueReport } from './view.js'

const $ = id => document.getElementById(id)
const THEME_KEY = 'abr.theme' // shared with the Stronghold page
const ROLE_KEY = 'abr.rogue.role' // role shown and updated here
const TOPIC_KEY = 'abr.rogue.topic' // theme last shown
const RUN_LIMIT = 20
const SVG_NS = 'http://www.w3.org/2000/svg'

const storage = {
    get: key => { try { return globalThis.localStorage?.getItem(key) ?? '' } catch { return '' } },
    set: (key, value) => {
        try {
            if (value) globalThis.localStorage?.setItem(key, value)
            else globalThis.localStorage?.removeItem(key)
        } catch { /* not kept */ }
    }
}

const isPhone = () => detectPlatform({ userAgent: navigator.userAgent, maxTouchPoints: navigator.maxTouchPoints }) === 'mobile'

const state = {
    language: initialLanguage(globalThis.localStorage, navigator),
    platform: detectPlatform({ userAgent: navigator.userAgent, maxTouchPoints: navigator.maxTouchPoints }),
    // Phones have no console and cannot scan their own screen: start on the official-site method.
    method: isPhone() ? 'token' : 'cred',
    client: null, // holds the Cred; memory only
    roles: [], // roles of the bound account
    uid: '', // role used for updating
    viewUid: storage.get(ROLE_KEY), // role shown in the report
    topicId: storage.get(TOPIC_KEY),
    showAll: false,
    busy: false,
    store: undefined, // undefined while opening, null if this browser cannot store
    updating: null, // the client an update is running for
    // An update is still running, even one an unbind left behind: a new one waits for it,
    // so a quick unbind and rebind never has two updates asking Skland at once.
    running: false,
    storedRoles: [],
    viewSeq: 0
}
const t = (key, params) => rogueTranslate(state.language, key, params)

// ---------- language and theme ----------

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
    storage.set(THEME_KEY, theme)
    renderTheme()
    // The entry animation doubles as the transition between themes (intro.js).
    document.dispatchEvent(new Event('abr:replay-intro'))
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
    for (const id of ['copy-status', 'update-status', 'token-status']) $(id).textContent = ''
    for (const id of ['bind-error', 'update-error', 'qr-error', 'token-error']) showError(id, '')
    stopQr()
    renderLanguages()
    renderTheme()
    renderMethod()
    renderRoles()
    renderAccountButton()
    void refreshView()
}

// ---------- account button and binding guide ----------

/** Unbound: a prominent bind button. Bound: a small round badge with the role's initial. */
function renderAccountButton() {
    const button = $('account-button')
    const role = state.roles.find(item => item.uid === state.uid)
    const bound = Boolean(state.client)
    const label = bound ? t('account.menu', { name: role?.name || role?.uid || '—' }) : t('account.bind')
    button.classList.toggle('bound', bound)
    button.textContent = bound ? Array.from(role?.name || '?')[0] : label
    button.setAttribute('aria-label', label)
    button.title = bound ? label : ''
    $('bind').hidden = bound
    $('account').hidden = !bound
    $('account-menu').setAttribute('aria-labelledby', bound ? 'roles-heading' : 'bind-heading')
}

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
    $('platform-pick').replaceChildren(...PLATFORMS.map(id => {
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
    // Do not keep a pasted Cred or token behind another tab.
    $('cred').value = ''
    $('token-input').value = ''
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
        unsupported: t('err.unsupported')
    }[error.kind] ?? t('err.server')
}

function showError(id, text) {
    $(id).textContent = text
    $(id).hidden = !text
}

const NO_ROLES = new Error('no roles')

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
        if (error === NO_ROLES || (error instanceof SklandError && error.kind === 'rejected')) input.value = ''
        showError('bind-error', error === NO_ROLES ? t('err.noRoles') : errorText(error))
    } finally {
        setBusy(false)
    }
}

/**
 * Checks the Cred with Skland and makes it the bound account. Throws on failure.
 * Returns false, changing nothing, if isCurrent() turned false while Skland answered.
 * Binding reads only the role list; runs are read when the player chooses Update.
 */
async function bindCred(cred, isCurrent = () => true) {
    const client = createClient(cred)
    const roles = await client.roles()
    if (!isCurrent()) return false
    if (!roles.length) throw NO_ROLES
    state.client = client
    state.roles = roles
    // The role shown before, if this login has it; else the account's first.
    state.uid = roles.some(role => role.uid === state.viewUid) ? state.viewUid : roles[0].uid
    setViewUid(state.uid)
    $('cred').value = ''
    $('token-input').value = ''
    $('update-status').textContent = ''
    showError('update-error', '')
    await state.store?.putRoles(roles).catch(() => {})
    renderRoles()
    renderAccountButton()
    await refreshView()
    return true
}

function unbind() {
    stopQr({ force: true })
    // An update still running sees state.client change and stops before its next request.
    state.client = null
    state.roles = []
    state.uid = ''
    $('cred').value = ''
    $('token-input').value = ''
    renderAccountButton()
    $('update-status').textContent = ''
    showError('update-error', '')
    // An update for this client never releases the lock once unbound: release it here.
    // A delete or login in progress keeps it until it finishes.
    if (state.updating) {
        state.updating = null
        setBusy(false)
    } else setBusy(state.busy)
    void refreshView()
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

/** POSTs to this site's login relay; throws RelayFailure with the relay's reason. */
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
    setBusy(state.busy) // the paste-Cred and token buttons wait on a confirmed QR login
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
        // An update or a delete may have started while the code was shown: let it finish.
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
        setBusy(state.busy)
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

// ---------- busy lock and roles ----------

function setBusy(busy) {
    state.busy = busy
    $('bind-button').disabled = busy || qrPhase === 'binding'
    $('token-button').disabled = busy || qrPhase === 'binding'
    $('qr-start').disabled = busy || qrPhase !== 'idle'
    $('update-button').disabled = busy || state.running || !state.client || !state.uid || !state.store
    $('update-button').hidden = !state.client
    $('clear-button').disabled = busy || !state.store
    $('role-pick').disabled = busy
    for (const button of $('roles').querySelectorAll('button')) button.disabled = busy || button.dataset.uid === state.uid
}

function setViewUid(uid) {
    state.viewUid = uid
    storage.set(ROLE_KEY, uid)
}

/** The bound account's roles in the account menu; choosing one updates and shows it. */
function renderRoles() {
    $('roles').replaceChildren(...state.roles.map(role => {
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
            setViewUid(role.uid)
            $('update-status').textContent = ''
            showError('update-error', '')
            renderRoles()
            renderAccountButton()
            void refreshView()
        })
        item.append(name, meta, button)
        return item
    }))
    setBusy(state.busy)
}

// ---------- report ----------

/** Roles to offer in the report: the bound ones, then any with stored runs. */
function roleChoices(uids) {
    const names = new Map([...state.storedRoles, ...state.roles].map(role => [role.uid, role.name]))
    return [...new Set([...state.roles.map(role => role.uid), ...uids])].map(uid => ({ uid, name: names.get(uid) || '' }))
}

function renderRoleFilter(choices, shown) {
    $('role-filter').hidden = choices.length < 2
    $('role-pick').replaceChildren(...choices.map(({ uid, name }) => {
        const option = document.createElement('option')
        option.value = uid
        option.textContent = `${name || '—'} · ${t('roles.uid', { uid })}`
        option.selected = uid === shown
        return option
    }))
}

/** Redraws the report; a storage failure shows the "cannot store" note instead of throwing. */
function refreshView() {
    return drawView().catch(() => {
        $('welcome').hidden = true
        $('rogue').hidden = false
        $('rogue-report').replaceChildren()
        $('rogue-empty').textContent = t('rogue.unavailable')
        $('rogue-empty').hidden = false
    })
}

async function drawView() {
    setBusy(state.busy)
    const seq = ++state.viewSeq
    if (state.store === undefined) return // still opening: start() redraws
    if (!state.store) throw new Error('no store')
    const [uids, storedRoles] = await Promise.all([state.store.uids(), state.store.roles()])
    state.storedRoles = storedRoles
    const choices = roleChoices(uids)
    const uid = choices.some(choice => choice.uid === state.viewUid) ? state.viewUid : state.uid || uids[0] || ''
    const [stored, infos] = uid ? await Promise.all([state.store.runs(uid), state.store.topics(uid)]) : [[], []]
    if (seq !== state.viewSeq) return // a newer redraw started meanwhile
    const nothing = !stored.length && !infos.length
    // Nothing stored and no account: the welcome card says what this site does.
    $('welcome').hidden = !nothing || Boolean(state.client)
    $('rogue').hidden = nothing && !state.client
    renderRoleFilter(choices, uid)
    $('rogue-empty').hidden = !nothing
    $('rogue-empty').textContent = nothing ? t(state.client ? 'rogue.emptyBound' : 'rogue.empty') : ''
    const shown = renderRogueReport($('rogue-report'), {
        stored, infos, topicId: state.topicId, limit: state.showAll ? 0 : RUN_LIMIT, t, language: state.language,
        onTopic: id => {
            state.topicId = id
            storage.set(TOPIC_KEY, id)
            state.showAll = false
            void refreshView()
        },
        onShowAll: () => {
            state.showAll = true
            void refreshView()
        }
    })
    if (shown) state.topicId = shown
}

/** One manual update: the userId lookup, then one request per theme, a pause between them. */
async function update() {
    const { client, uid, store } = state
    if (state.busy || state.running || !client || !uid || !store) return
    const stillBound = () => state.client === client
    state.running = true
    setBusy(true)
    state.updating = client
    showError('update-error', '')
    $('update-status').textContent = t('rogue.running', { n: 1 })
    try {
        // The theme list comes from Skland's first answer; a stored list names the first theme to ask.
        const known = topicOrder(await store.topics(uid), [])
        if (!stillBound()) return
        const result = await collectRogue(client, uid, {
            firstTopic: known[0]?.id ?? BOOTSTRAP_TOPIC,
            stillCurrent: stillBound,
            onTopic: (id, index, total) => {
                if (!stillBound()) return
                $('update-status').textContent = total
                    ? t('rogue.runningOf', { n: index + 1, total })
                    : t('rogue.running', { n: index + 1 })
            }
        })
        if (!result || !stillBound()) return
        const seenAt = Date.now()
        const runs = []
        const infos = []
        let mismatched = 0
        for (const { topicId, data } of result.results) {
            const read = runsFromResponse(uid, topicId, data, seenAt)
            runs.push(...read.runs)
            mismatched += read.mismatched
            infos.push(topicInfoFrom(uid, topicId, data, seenAt))
        }
        // Role names again too, in case the stored runs were deleted while bound.
        await store.putRoles(state.roles)
        if (!stillBound()) return
        const added = await store.putRuns(runs)
        if (!stillBound()) return
        await store.putTopics(infos)
        const total = await store.countRuns(uid)
        if (!stillBound()) return
        setViewUid(uid) // show the role just updated
        $('update-status').textContent = [
            t('rogue.done', { topics: result.results.length, added, total }),
            result.failed.length ? t('rogue.failedTopics', { n: result.failed.length }) : null,
            mismatched ? t('rogue.mismatched', { n: mismatched }) : null
        ].filter(Boolean).join(' ')
    } catch (error) {
        if (stillBound()) {
            $('update-status').textContent = ''
            showError('update-error', errorText(error))
        }
    } finally {
        state.running = false
        if (stillBound()) {
            state.updating = null
            setBusy(false)
        } else setBusy(state.busy) // an abandoned update: the button may be used again
        await refreshView()
    }
}

async function clearRuns() {
    if (state.busy || !state.store) return
    if (!confirm(t('rogue.clearConfirm'))) return
    setBusy(true)
    showError('update-error', '')
    try {
        await state.store.clear()
        $('update-status').textContent = t('rogue.cleared')
    } catch {
        $('update-status').textContent = ''
        showError('update-error', t('rogue.clearFailed'))
    } finally {
        setBusy(false)
    }
    await refreshView()
}

// ---------- start ----------

async function start() {
    $('language-pick').addEventListener('change', event => setLanguage(event.target.value))
    // Menus open below the header and fit the visible area (layout.js).
    trackLayout()
    $('theme-button').addEventListener('click', toggleTheme)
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
    $('platform-pick').addEventListener('change', event => {
        state.platform = event.target.value
        renderMethod()
    })
    $('copy-snippet').addEventListener('click', () => void copySnippet())
    $('bind-button').addEventListener('click', () => void bind())
    $('cred').addEventListener('keydown', event => { if (event.key === 'Enter') void bind() })
    $('qr-start').addEventListener('click', () => void startQr())
    $('token-button').addEventListener('click', () => void bindToken())
    $('token-input').addEventListener('keydown', event => { if (event.key === 'Enter') void bindToken() })
    $('unbind-button').addEventListener('click', unbind)
    $('update-button').addEventListener('click', () => void update())
    $('clear-button').addEventListener('click', () => void clearRuns())
    $('role-pick').addEventListener('change', event => {
        setViewUid(event.target.value)
        state.showAll = false
        void refreshView()
    })
    // A scan still waiting stops when the menu closes; a confirmed one finishes.
    $('account-menu').addEventListener('toggle', event => { if (event.newState === 'closed') stopQr() })
    // Texts first: opening the store can wait on another tab that still holds an older version.
    applyLanguage()
    try {
        state.store = await openRogueStore()
    } catch {
        state.store = null
    }
    await refreshView()
}

void start()
