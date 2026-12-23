import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createAppServer, fillPage, peerUrl, resolvePath, server } from '../server.js'

test('paths cannot leave the public folder', () => {
    assert.match(resolvePath('/'), /public\/index\.html$/)
    assert.match(resolvePath('/app.js?x=1'), /public\/app\.js$/)
    for (const bad of ['/../server.js', '/%2e%2e/server.js', '/..%2fpackage.json', '/%00', '/%E0%A4%A']) {
        const file = resolvePath(bad)
        assert.ok(file === null || !/server\.js|package\.json/.test(file), bad)
    }
})

test('serves pages with security headers and refuses other methods', async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    after(() => server.close())
    const base = `http://127.0.0.1:${server.address().port}`
    const page = await fetch(base + '/')
    assert.equal(page.status, 200)
    assert.match(page.headers.get('content-security-policy'), /connect-src 'self' https:\/\/zonai\.skland\.com;/)
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff')
    assert.equal((await fetch(base + '/../server.js')).status, 404)
    assert.equal((await fetch(base + '/', { method: 'POST' })).status, 405)
})

test('each site serves its own files; the Stronghold site never serves the rogue folder', () => {
    // Shared files the rogue page loads come from public/, its own files from public/rogue/.
    for (const name of ['styles.css', 'theme.js', 'i18n.js', 'slider.js', 'layout.js', 'skland.js', 'qr-poll.js']) {
        assert.match(resolvePath('/' + name, 'rogue'), new RegExp(`public/${name.replace('.', '\\.')}$`), name)
    }
    assert.match(resolvePath('/intro.js', 'rogue'), /public\/rogue\/intro\.js$/)
    for (const path of ['/rogue./app.js', '/rogue%20/app.js', '/rogue../index.html', '/app.js.', '/index.html%20']) {
        assert.equal(resolvePath(path), null, path)
        assert.equal(resolvePath(path, 'rogue'), null, path)
    }
    assert.equal(resolvePath('/rogue/'), null)
    assert.equal(resolvePath('/rogue/app.js'), null)
    assert.equal(resolvePath('/%72ogue/core.js'), null)
    assert.equal(resolvePath('/Rogue/app.js'), null)
    assert.equal(resolvePath('/ROGUE/'), null)
    assert.equal(resolvePath('/', 'other'), null)
    assert.match(resolvePath('/', 'rogue'), /public\/rogue\/index\.html$/)
    assert.match(resolvePath('/app.js', 'rogue'), /public\/rogue\/app\.js$/)
    assert.match(resolvePath('/rogue-strings.js', 'rogue'), /public\/rogue\/rogue-strings\.js$/)
    // Shared files come from src/public; nothing else of the Stronghold site does.
    assert.match(resolvePath('/strings.js', 'rogue'), /public\/strings\.js$/)
    assert.match(resolvePath('/skland.js', 'rogue'), /public\/skland\.js$/)
    assert.doesNotMatch(resolvePath('/vault.js', 'rogue'), /public\/vault\.js$/)
    assert.doesNotMatch(resolvePath('/../index.html', 'rogue') ?? '', /public\/index\.html$/)
    for (const bad of ['/../server.js', '/../../server.js', '/%2e%2e/%2e%2e/server.js', '/..%2f..%2fpackage.json']) {
        const file = resolvePath(bad, 'rogue')
        assert.ok(file === null || !/server\.js|package\.json/.test(file), bad)
    }
})

test('the link to the other site: checked address, escaped, or left out', () => {
    assert.equal(peerUrl(''), '')
    assert.equal(peerUrl(undefined), '')
    assert.equal(peerUrl('https://rogue.example.com'), 'https://rogue.example.com/')
    assert.equal(peerUrl('http://localhost:3002/'), 'http://localhost:3002/')
    for (const bad of ['http://rogue.example.com/', 'javascript:alert(1)', 'https://user:pw@example.com/', 'not a url', 'ftp://example.com/']) {
        assert.equal(peerUrl(bad), null, bad)
    }
    const page = '<p><!--peer--><a href="__PEER_URL__">x</a><!--/peer--></p>'
    assert.equal(fillPage(page, ''), '<p></p>')
    assert.equal(fillPage(page, 'https://example.com/?a=1&b="2"'), '<p><a href="https://example.com/?a=1&amp;b=&quot;2&quot;">x</a></p>')
    // Replacement patterns stay literal: $' would otherwise paste the rest of the page in.
    const tricky = peerUrl("https://example.com/$'$&$$")
    assert.equal(fillPage(page, tricky), `<p><a href="https://example.com/$&#39;$&amp;$$">x</a></p>`)
    assert.throws(() => createAppServer({ peer: 'javascript:alert(1)' }))
})

test('the rogue site: its page at the root, the link filled in, no backups', async () => {
    assert.throws(() => createAppServer({ site: 'other' }))
    const rogue = createAppServer({ site: 'rogue', peer: 'https://main.example.com/', vaults: {}, calibration: {} })
    await new Promise(resolve => rogue.listen(0, '127.0.0.1', resolve))
    after(() => {
        rogue.closeAllConnections()
        rogue.close()
    })
    const base = `http://127.0.0.1:${rogue.address().port}`
    const page = await fetch(base + '/')
    assert.equal(page.status, 200)
    const html = await page.text()
    assert.match(html, /href="https:\/\/main\.example\.com\/" data-i18n="site\.stronghold"/)
    assert.doesNotMatch(html, /__PEER_URL__|<!--\/?peer-->/)
    assert.match(page.headers.get('content-security-policy'), /script-src 'self'/)
    const styles = await fetch(base + '/styles.css')
    assert.equal(styles.status, 200)
    await styles.arrayBuffer()
    assert.equal((await fetch(base + '/archive-db.js')).status, 404)
    // A store was passed in, but this site keeps none.
    const vault = await fetch(base + '/api/vault', { headers: { 'X-Vault-Id': 'a'.repeat(64) } })
    assert.equal(vault.status, 503)
    await vault.arrayBuffer()
    // Writes are refused too, before the body is read or the origin checked.
    for (const method of ['PUT', 'DELETE']) {
        const write = await fetch(base + '/api/vault', { method, headers: { 'X-Vault-Id': 'a'.repeat(64), 'Content-Type': 'application/octet-stream' }, body: 'x' })
        assert.equal(write.status, 503, method)
        await write.arrayBuffer()
    }
    for (const method of ['POST', 'DELETE']) {
        const upload = await fetch(base + '/api/calibration', { method, headers: { 'Content-Type': 'application/json' }, body: '{}' })
        assert.equal(upload.status, 503, method)
        await upload.arrayBuffer()
    }
})

test('the Stronghold site without PEER_URL leaves the link out', async () => {
    const main = createAppServer()
    await new Promise(resolve => main.listen(0, '127.0.0.1', resolve))
    after(() => {
        main.closeAllConnections() // fetch keeps the connection open
        main.close()
    })
    const base = `http://127.0.0.1:${main.address().port}`
    const html = await (await fetch(base + '/')).text()
    assert.doesNotMatch(html, /site-link|__PEER_URL__/)
    assert.equal((await fetch(base + '/rogue/')).status, 404)
})
