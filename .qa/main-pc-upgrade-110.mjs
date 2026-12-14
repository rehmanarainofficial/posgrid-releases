import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { appendFile, cp, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import { once } from 'node:events'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { _electron } from 'playwright-core'

assert.equal(process.platform, 'win32')
assert.equal(process.env.GITHUB_ACTIONS, 'true')
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted')
assert.equal(process.env.GITHUB_REPOSITORY, 'rehmanarainofficial/posgrid-releases')
assert.ok(!process.env.POSGRID_USER_DATA)

const exec = promisify(execFile)
const candidate = resolve('input/POS-Grid-1.0.10-Setup.exe')
const baseline = resolve('input/POS-Grid-1.0.9-Setup.exe')
const input = resolve('input')
const profile = join(process.env.APPDATA, 'POS Grid')
const installed = join(process.env.LOCALAPPDATA, 'Programs', 'pos-grid-desktop')
const executable = join(installed, 'pos-grid.exe')
const localServer = 'http://127.0.0.1:3311'
const dbPath = join(profile, 'posgrid.db')
const expectedOld = 'Z6oMFlv3cTAQt02UXqKZysoOwjutppAUbZF5C+X1A+KDN8SEMRWagKNTbQqt2DIWfhppyf04S7dqI4JOWaRNwA=='
const expectedNew = 'xFZZFsiS4zbPBoVLWh8Xb1nBu1UeHVcdWv7e43y2/DIyMfwY8e6vxeBwpmN/Z3w0ok0vQ6k2ve9zDx7vCQ2veQ=='
const tables = ['bills', 'bill_items', 'payments', 'products', 'product_variants', 'stock_levels', 'stock_movements', 'sync_outbox']
const username = 'qa-main-owner'
const pin = '482739'
const results = resolve('qa-results')
const requests = []
let app, restartedPid
let pausePush = false
let pausedPushes = 0

async function fileExists(path) {
  return stat(path).then(() => true, () => false)
}

async function sha512(path) {
  const hash = createHash('sha512')
  for await (const bytes of createReadStream(path)) hash.update(bytes)
  return hash.digest('base64')
}

async function until(check, reason, timeout = 60_000) {
  const end = Date.now() + timeout
  do {
    try {
      const value = await check()
      if (value) return value
    } catch (error) {
      // The upgraded app may be committing its accepted outbox item at the same instant.
      if (error.code !== 'ERR_SQLITE_ERROR' || ![5, 6].includes(error.errcode)) throw error
    }
    await delay(250)
  } while (Date.now() < end)
  throw new Error(reason)
}

function windows(script) {
  return exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, POSGRID_QA_EXE: executable }, timeout: 20_000, windowsHide: true
  })
}

async function processes() {
  const { stdout } = await windows(
    '$p = @(Get-Process -Name pos-grid -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $env:POSGRID_QA_EXE });' +
    'ConvertTo-Json -InputObject @($p | Select-Object Id,@{n="HasWindow";e={$_.MainWindowHandle -ne 0}}) -Compress'
  )
  return JSON.parse(stdout)
}

async function closeInstalled(pid) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0)
  await windows('$p = Get-Process -Id ' + pid + ' -ErrorAction SilentlyContinue;' +
    'if ($p -and $p.Path -eq $env:POSGRID_QA_EXE) { $null = $p.CloseMainWindow() }')
  await until(async () => !(await processes()).some(row => row.Id === pid), 'The test app did not close')
}

async function launch(version) {
  app = await _electron.launch({ executablePath: executable, timeout: 60_000 })
  const page = await app.firstWindow({ timeout: 60_000 })
  const info = await app.evaluate(({ app }) => ({
    version: app.getVersion(), packaged: app.isPackaged, data: app.getPath('userData')
  }))
  assert.equal(info.version, version)
  assert.equal(info.packaged, true)
  assert.equal(resolve(info.data).toLowerCase(), resolve(profile).toLowerCase())
  return page
}

async function closeApp() {
  if (app) await app.close()
  app = undefined
}

function sqlite(work) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try { db.exec('PRAGMA busy_timeout = 5000'); return work(db) } finally { db.close() }
}

function state(key) {
  return sqlite(db => {
    const row = db.prepare('SELECT value FROM local_state WHERE key=?').get(key)
    return row ? JSON.parse(row.value) : null
  })
}

function snapshot() {
  return sqlite(db => {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
    return Object.fromEntries(tables.map(table => [
      table, db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all()
    ]))
  })
}

async function http(path, { token, method = 'GET', body, status = 200 } = {}) {
  const reply = await fetch(localServer + path, {
    method,
    headers: { ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(6000)
  })
  assert.equal(reply.status, status, method + ' ' + path.split('?')[0])
  return reply.json().catch(() => null)
}

const proxy = createServer((req, res) => {
  const target = new URL(req.url, localServer)
  if (pausePush && req.method === 'POST' && target.pathname === '/sync/push') {
    pausedPushes++
    req.resume()
    res.writeHead(503, { 'content-type': 'application/json' })
    res.end('{"message":"QA pause for pending offline sale"}')
    return
  }
  const upstream = httpRequest(target, { method: req.method, headers: req.headers }, reply => {
    res.writeHead(reply.statusCode, reply.headers)
    reply.pipe(res)
  })
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(503, { 'content-type': 'application/json' })
    res.end('{"message":"QA server is restarting"}')
  })
  req.pipe(upstream)
})

const feed = createServer(async (req, res) => {
  const name = new URL(req.url, 'http://127.0.0.1').pathname.slice(1)
  if (!['latest.yml', 'POS-Grid-1.0.10-Setup.exe'].includes(name)) return res.writeHead(404).end()
  requests.push(name)
  const file = join(input, name)
  res.writeHead(200, { 'content-length': (await stat(file)).size })
  if (req.method === 'HEAD') res.end()
  else createReadStream(file).pipe(res)
})

async function ownerLogin() {
  const result = await http('/auth/login', { method: 'POST', body: { username, pin } })
  assert.ok(result.accessToken)
  return result
}

async function desktopLogin(page) {
  await page.getByLabel('Username', { exact: true }).fill(username)
  await page.getByLabel('PIN', { exact: true }).fill(pin)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
}

async function seed(owner) {
  const device = state('device')
  const red = randomUUID(), black = randomUUID()
  const now = new Date().toISOString()
  const changes = [
    { id: randomUUID(), type: 'product.upsert', payload: {
      product: { id: randomUUID(), name: 'Upgrade QA Purse', has_variants: true, updated_at: now },
      variants: [{ id: red, sku: 'QA-RED', attributes: { colour: 'Red' }, cost: 80000, price: 120000, updated_at: now },
        { id: black, sku: 'QA-BLACK', attributes: { colour: 'Black' }, cost: 80000, price: 120000, updated_at: now }]
    } },
    ...[[red, 10], [black, 12]].map(([id, qty]) => ({ id: randomUUID(), type: 'stock.movement', payload: {
      id: randomUUID(), variant_id: id, qty_change: qty, reason: 'opening', user_id: owner.user.id, created_at: now
    } }))
  ]
  const result = await http('/sync/push', { token: device.token, method: 'POST', body: { appVersion: '1.0.9', changes } })
  assert.deepEqual(result.rejected, [])
  assert.deepEqual(result.accepted, changes.map(change => change.id))
  return { red, black }
}

async function sale(page, variantId, qty) {
  const r = await page.evaluate(({ variantId, qty }) => window.posgrid.billing.save({
    lines: [{ variantId, qty, discount: 0 }], billDiscount: 0,
    payments: [{ method: 'cash', amount: qty * 120000 }]
  }), { variantId, qty })
  assert.equal(r.ok, true, r.error)
  return r.value
}

async function cloudData(token, billNo, colors) {
  const bill = await http('/bills/lookup?' + new URLSearchParams({ billNo }), { token })
  const stock = await http('/stock/search?q=Upgrade%20QA%20Purse', { token })
  return { bill, stock: Object.fromEntries(stock.filter(r => Object.values(colors).includes(r.variantId)).map(r => [r.variantId, r.stock])) }
}

async function repairBaseline() {
  const deps = join(installed, 'resources', 'api', 'node_modules')
  const broken = join(deps, '@nestjs', 'common', 'decorators', 'index.js')
  assert.equal(await fileExists(broken), false, 'The exact published 1.0.9 should show the known missing dependency')
  const seven = join(process.env.ProgramFiles, '7-Zip', '7z.exe')
  const repair = join(input, 'repair')
  // The outer file is an NSIS executable. The verified candidate contains this inner 7z archive.
  const installer = await readFile(candidate)
  const archiveOffset = 246625
  assert.equal(installer.subarray(archiveOffset, archiveOffset + 6).toString('hex'), '377abcaf271c')
  const payloadSize = 32 + Number(installer.readBigUInt64LE(archiveOffset + 12)) + Number(installer.readBigUInt64LE(archiveOffset + 20))
  assert.equal(payloadSize, 178450623)
  const payload = join(input, 'candidate-payload.7z')
  await writeFile(payload, installer.subarray(archiveOffset, archiveOffset + payloadSize))
  await exec(seven, ['x', '-y', '-o' + repair, payload, 'resources\\api\\node_modules\\*', '-r'], {
    maxBuffer: 100000, timeout: 180000, windowsHide: true
  })
  const source = join(repair, 'resources', 'api', 'node_modules')
  assert.ok(await fileExists(join(source, '@nestjs', 'common', 'decorators', 'index.js')))
  await rename(deps, join(process.env.LOCALAPPDATA, 'pos-grid-qa-original-1.0.9-api-dependencies'))
  await cp(source, deps, { recursive: true })
  console.log('Repaired only the known-broken 1.0.9 API dependencies on this disposable runner. Its Windows app and updater are the published 1.0.9.')
}

await mkdir(results, { recursive: true })
try {
  assert.ok(!await fileExists(installed) && !await fileExists(profile))
  assert.equal(await sha512(baseline), expectedOld)
  assert.equal(await sha512(candidate), expectedNew)
  const manifest = await readFile(join(input, 'latest.yml'), 'utf8')
  assert.match(manifest, /^version: 1\.0\.10\r?$/m)
  assert.equal(manifest.match(/^sha512: (\S+)/m)?.[1], expectedNew)
  await exec(baseline, ['/S'], { timeout: 180000, windowsHide: true })
  for (const p of await processes()) if (p.HasWindow) await closeInstalled(p.Id)
  await repairBaseline()
  const license = (await readFile(join(input, 'qa-main-activation.txt'), 'utf8')).trim()
  const fixture = JSON.parse(Buffer.from(license.split('.')[1], 'base64url').toString('utf8'))
  await mkdir(profile, { recursive: true })
  await writeFile(join(profile, 'install-code.txt'), fixture.clientId)
  feed.listen(0, '127.0.0.1')
  proxy.listen(0, '127.0.0.1')
  await Promise.all([once(feed, 'listening'), once(proxy, 'listening')])
  await writeFile(join(installed, 'resources', 'app-update.yml'),
    'provider: generic\nurl: http://127.0.0.1:' + feed.address().port + '\nupdaterCacheDirName: pos-grid-desktop-updater\n')

  const old = await launch('1.0.9')
  await old.getByRole('button', { name: /Main shop PC/i }).click()
  await old.getByLabel('License key', { exact: true }).fill(license)
  await old.getByText('Licensed to ' + fixture.shopName, { exact: true }).waitFor()
  await old.getByLabel("Owner's name", { exact: true }).fill('QA Main Owner')
  await old.getByLabel("Owner's username (for sign in)", { exact: true }).fill(username)
  await old.getByLabel("Owner's PIN (4 to 8 digits)", { exact: true }).fill(pin)
  await old.getByLabel('PIN again', { exact: true }).fill(pin)
  await old.getByRole('button', { name: 'Set up this PC', exact: true }).click()
  await old.getByLabel('Username', { exact: true }).waitFor({ timeout: 160_000 })
  assert.equal((await http('/health')).clientId, fixture.clientId)
  const owner = await ownerLogin()
  const licensed = await http('/config', { token: owner.accessToken })
  assert.equal(licensed.status, 'active')
  assert.equal(licensed.license.shopName, fixture.shopName)
  await http('/settings/shifts.required', { token: owner.accessToken, method: 'PUT', body: { value: false } })
  assert.equal(await old.evaluate(url => window.posgrid.server.set(url).then(() => true),
    'http://127.0.0.1:' + proxy.address().port), true)
  await desktopLogin(old)
  await old.getByRole('button', { name: 'Set up counter', exact: true }).click()
  await old.getByRole('button', { name: 'Admin', exact: true }).waitFor({ timeout: 60000 })
  const colors = await seed(owner)
  await until(async () => {
    const local = await old.evaluate(ids => window.posgrid.catalog.stockOf(ids), [colors.red, colors.black])
    return local[colors.red] === 10 && local[colors.black] === 12
  }, 'Opening stock did not reach the counter')
  const synced = await sale(old, colors.red, 1)
  await until(() => sqlite(db => db.prepare('SELECT synced FROM bills WHERE id=?').get(synced.id)?.synced === 1), 'First bill did not sync')
  const mainBefore = await cloudData(owner.accessToken, synced.billNo, colors)
  assert.equal(mainBefore.bill.bill.id, synced.id)
  assert.equal(mainBefore.bill.bill.total, 120000)
  assert.deepEqual(mainBefore.stock, { [colors.red]: 9, [colors.black]: 12 })
  pausePush = true
  const unsynced = await sale(old, colors.red, 2)
  await until(() => pausedPushes > 0, 'No pending sale was sent to the pause gate')
  await http('/bills/lookup?' + new URLSearchParams({ billNo: unsynced.billNo }), { token: owner.accessToken, status: 404 })
  const before = snapshot()
  assert.equal(before.sync_outbox.length, 1)
  assert.equal(before.sync_outbox[0].ref_id, unsynced.id)
  assert.equal(before.bills.find(b => b.id === unsynced.id).synced, 0)
  assert.deepEqual(await old.evaluate(ids => window.posgrid.catalog.stockOf(ids), [colors.red, colors.black]),
    { [colors.red]: 7, [colors.black]: 12 })
  console.log('1.0.9 Main Shop PC online: one synced bill, one pending in the real counter outbox, two colours in stock.')

  const oldPid = app.process().pid
  await old.getByRole('button', { name: 'Admin', exact: true }).click()
  await old.getByText('Settings', { exact: true }).click()
  await old.getByRole('button', { name: 'Check now', exact: true }).click()
  const restart = old.getByRole('button', { name: 'Restart to update', exact: true })
  await restart.waitFor({ timeout: 180000 })
  const update = await old.evaluate(() => window.posgrid.updates.status())
  assert.equal(update.version, '1.0.10')
  assert.ok(requests.includes('latest.yml') && requests.includes('POS-Grid-1.0.10-Setup.exe'))
  await restart.click()
  await old.getByRole('dialog', { name: 'Install the update' })
    .getByRole('button', { name: 'Restart now', exact: true }).click().catch(e => {
      if (!/Target.*closed|page has been closed/i.test(e.message)) throw e
    })
  await until(async () => !(await processes()).some(p => p.Id === oldPid), '1.0.9 did not shut down')
  app = undefined
  const reopened = await until(async () => {
    const p = (await processes()).find(p => p.Id !== oldPid && p.HasWindow)
    if (!p) return
    const v = (await windows('(Get-Item -LiteralPath $env:POSGRID_QA_EXE).VersionInfo.ProductVersion')).stdout.trim()
    return /^1\.0\.10(?:\.0)?$/.test(v) ? p : undefined
  }, 'Installer did not reopen 1.0.10', 180000)
  restartedPid = reopened.Id
  await until(async () => {
    const health = await http('/health').catch(() => null)
    return health?.version === '1.0.10' && health.clientId === fixture.clientId && health.db === 'up'
  }, 'The automatically reopened 1.0.10 Main Shop PC server did not start', 150000)
  const afterLogin = await ownerLogin()
  assert.equal((await http('/config', { token: afterLogin.accessToken })).status, 'active')
  assert.deepEqual(await cloudData(afterLogin.accessToken, synced.billNo, colors), mainBefore)
  await http('/bills/lookup?' + new URLSearchParams({ billNo: unsynced.billNo }), { token: afterLogin.accessToken, status: 404 })
  assert.deepEqual(snapshot(), before)
  console.log('1.0.10 opened automatically and started the licensed local API and PostgreSQL. The server bill and stock, both local bills and their payments, and the unsynced sale payload survived.')

  pausePush = false
  const secondBill = await until(() => http('/bills/lookup?' + new URLSearchParams({ billNo: unsynced.billNo }), {
    token: afterLogin.accessToken
  }).catch(() => null), 'The pending bill did not sync after opening the gate')
  assert.equal(secondBill.bill.id, unsynced.id)
  assert.equal(secondBill.bill.total, 240000)
  await until(() => sqlite(db => db.prepare('SELECT count(*) AS n FROM sync_outbox').get().n === 0), 'The counter did not clear the accepted outbox item')
  const final = await cloudData(afterLogin.accessToken, synced.billNo, colors)
  assert.deepEqual(final.bill, mainBefore.bill)
  assert.deepEqual(final.stock, { [colors.red]: 7, [colors.black]: 12 })
  await closeInstalled(restartedPid)
  restartedPid = undefined
  const summary = 'Main Shop PC 1.0.9 → Settings → Restart to update → 1.0.10 passed. The baseline required its missing API dependencies to be restored on the test machine. 1.0.10 reopened and started the licensed local server, preserving existing bills, payments, colour stock, and the SQLite outbox. The pending bill synced exactly once after connectivity was restored.'
  console.log(summary)
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary + '\n')
} catch (error) {
  const procs = await processes().catch(() => [])
  const diagnostics = await readFile(join(profile, 'server', 'logs', 'api.log'), 'utf8').catch(() => '')
  const errors = diagnostics.split(/\r?\n/).filter(line => /Error:|ERR_|EADDR|api exited|successfully started/.test(line)).slice(-12)
  await writeFile(join(results, 'main-pc-failure.txt'), String(error.stack ?? error) + '\n' +
    JSON.stringify({ requests, pausedPushes, procs, errors }, null, 2))
  throw error
} finally {
  await closeApp().catch(() => undefined)
  if (restartedPid) await closeInstalled(restartedPid).catch(() => undefined)
  for (const s of [proxy, feed]) {
    s.close()
    s.closeAllConnections()
  }
}
