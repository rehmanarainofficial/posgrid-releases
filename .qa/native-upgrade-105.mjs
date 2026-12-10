import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { createServer as createHttpServer } from 'node:http'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { createReadStream, createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { mkdtemp, writeFile, unlink, appendFile, readFile, readdir, mkdir, stat, rename } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

assert.equal(process.env.GITHUB_ACTIONS, 'true')
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted')
assert.equal(process.platform, 'win32')
assert.equal(process.env.POSGRID_USER_DATA, undefined)
const root = resolve(process.cwd())
const scratch = await mkdtemp(join(process.env.RUNNER_TEMP, 'posgrid-native-qa-'))
const profile = join(process.env.APPDATA, 'POS Grid')
assert.equal(await readdir(profile).then(() => true, () => false), false, 'Expected a fresh VM profile')
const installed = join(scratch, 'installed')
const payload = join(scratch, 'reference')
const oldInstaller = join(root, 'input', 'v104.exe')
const newInstaller = join(root, 'input', 'POS-Grid-1.0.5-Setup.exe')
const executablePath = join(installed, 'pos-grid.exe')
const apiRoot = join(payload, 'resources', 'api')
const { _electron } = createRequire(join(root, 'package.json'))('playwright-core')
const pgBin = join(payload, 'resources', 'pgsql', 'bin')
const pgData = join(profile, 'server', 'pgdata')
const testPassword = randomBytes(20).toString('hex')
const runFile = promisify(execFile)
const delay = ms => new Promise(done => setTimeout(done, ms))
async function sha(file) { const h = createHash('sha512'); for await (const c of createReadStream(file)) h.update(c); return h.digest('base64') }
assert.equal(await sha(oldInstaller), 'EcEv2OtZk8nF66wNX+pL0qSPrEJ/dcQNLqy56hTtJ0jeLtx/LkZ7nLFQOgYceIGhYNLpxTrzt9oG0LCdq6n0Tg==')
assert.equal(await sha(newInstaller), 'Ze+g/pMsKWrrjyug6u9uJKMSXmUaUgbrJaJ/Sjp0uzILeV84KLqKDjgtVsKsdupUEytUyN7NSqWIWVYRRtugXw==')
const archive = join(scratch, 'reference-app.7z')
// The published installer SHA-512 is checked above. Extract its known embedded app archive.
await pipeline(createReadStream(newInstaller, { start: 246626, end: 246626 + 178764785 - 1 }), createWriteStream(archive))
await runFile('7z.exe', ['x', '-t7z', archive, '-o' + payload, '-y', '-bso0', '-bsp0'], { windowsHide: true, timeout: 180000 })

const { Client } = createRequire(join(apiRoot, 'package.json'))('pg')
const manifest = await readFile(join(root, 'input', 'latest.yml'), 'utf8')
assert.match(manifest, /^version: 1\.0\.5\r?$/m)
assert.equal(manifest.match(/^sha512: (\S+)/m)[1], await sha(newInstaller))
const updateFeed = createHttpServer(async (req, res) => {
  const asset = new URL(req.url, 'http://127.0.0.1').pathname.slice(1)
  if (!['latest.yml', 'POS-Grid-1.0.5-Setup.exe'].includes(asset)) {
    res.writeHead(404).end()
    return
  }
  const file = join(root, 'input', asset)
  res.writeHead(200, { 'Content-Length': (await stat(file)).size })
  if (req.method === 'HEAD') res.end()
  else createReadStream(file).pipe(res)
})

async function installedProcesses(close = false) {
  const command = [
    "$procs = @(Get-Process -Name 'pos-grid' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $env:QA_POSGRID_EXE -and $_.MainWindowHandle -ne 0 })",
    '$procs.Id',
    close ? '$procs | ForEach-Object { $null = $_.CloseMainWindow() }' : ''
  ].filter(Boolean).join('; ')
  const output = await runFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, timeout: 12000, env: { ...process.env, QA_POSGRID_EXE: executablePath } })
  return output.stdout.trim().split(/\s+/).filter(Boolean).map(Number)
}

function startPg(command, args) {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { windowsHide: true, stdio: 'ignore' })
    const timer = setTimeout(() => { child.kill(); fail(new Error('Test PostgreSQL startup timed out')) }, 40000)
    child.once('error', error => { clearTimeout(timer); fail(error) })
    child.once('exit', code => { clearTimeout(timer); code === 0 ? done() : fail(new Error('Test PostgreSQL startup exited ' + code)) })
  })
}
function listen(server) {
  return new Promise((done, fail) => {
    server.once('error', fail)
    server.listen(0, '127.0.0.1', () => done(server.address().port))
  })
}
const closeSocket = server => new Promise(done => server.close(done))
async function freePort() {
  const socket = createServer()
  const port = await listen(socket)
  await closeSocket(socket)
  return port
}
async function until(check, description, timeout = 25000) {
  const end = Date.now() + timeout
  let last
  while (Date.now() < end) {
    try {
      const result = await check()
      if (result) return result
    } catch (error) { last = error.message }
    await delay(200)
  }
  throw new Error(description + (last ? ' (' + last + ')' : ''))
}
function result(response) {
  assert.equal(response.ok, true, response.error)
  return response.value
}

const pgPort = await freePort()
const apiPort = await freePort()
const base = 'http://127.0.0.1:' + apiPort
const configFile = join(scratch, 'client-config.json')
const databaseURL = 'postgres://posgrid:' + testPassword + '@127.0.0.1:' + pgPort + '/postgres'
const apiEnv = {
  ...process.env, NODE_ENV: 'test', PORT: String(apiPort), DATABASE_URL: databaseURL,
  CLIENT_CONFIG_PATH: configFile, JWT_SECRET: randomBytes(36).toString('hex'),
  LICENSE_PATH: '', ADMIN_TOKEN: '', CORS_ORIGINS: '', OWNER_APP_DIR: join(payload, 'resources', 'owner'),
  SALESMAN_PORTAL_ONLY: 'true', DB_MIGRATE_ON_BOOT: 'true', SHOP_TIMEZONE: 'Asia/Karachi'
}
const receipts = []
const printer = createServer(socket => {
  const chunks = []
  socket.on('data', data => chunks.push(data))
  socket.on('end', () => receipts.push(Buffer.concat(chunks).toString('latin1')))
})
let pgStarted = false
let service
let db
let app
let serverLog = ''
async function req(path, { json, token, ...opts } = {}) {
  const headers = new Headers()
  if (json !== undefined) headers.set('content-type', 'application/json')
  if (token) headers.set('authorization', 'Bearer ' + token)
  const response = await fetch(base + path, {
    ...opts, headers, body: json === undefined ? undefined : JSON.stringify(json),
    signal: AbortSignal.timeout(5000)
  })
  const body = await response.json().catch(() => ({}))
  return { status: response.status, body }
}
async function ok(path, opts) {
  const response = await req(path, opts)
  assert.ok(response.status >= 200 && response.status < 300, path + ' ' + response.status + ' ' + JSON.stringify(response.body))
  return response.body
}
try {
  await runFile(oldInstaller, ['/S', '/D=' + installed], { windowsHide: true, timeout: 180000 })
  console.log('Actual 1.0.4 Windows setup installed POS Grid on the VM.')
  await mkdir(join(profile, 'server'), { recursive: true })
  const printerPort = await listen(printer)
  const feedUrl = 'http://127.0.0.1:' + await listen(updateFeed)
  const pwfile = join(scratch, 'pg-password')
  await writeFile(pwfile, testPassword)
  await writeFile(configFile, JSON.stringify({ clientId: 'purse-release-qa', limits: { counters: 5, users: 5 } }))
  try {
    await runFile(join(pgBin, 'initdb.exe'), ['-D', pgData, '-U', 'posgrid', '--pwfile=' + pwfile, '-E', 'UTF8', '--locale=C', '-A', 'scram-sha-256'], { windowsHide: true, timeout: 90000 })
  } finally { await unlink(pwfile) }
  await startPg(join(pgBin, 'pg_ctl.exe'), ['-D', pgData, '-l', join(scratch, 'postgres.log'), '-w', '-t', '30', '-o', '-p ' + pgPort + ' -c listen_addresses=127.0.0.1', 'start'])
  pgStarted = true
  service = spawn(process.execPath, [join(apiRoot, 'dist', 'main.js')], { cwd: scratch, env: apiEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  service.stdout.on('data', d => { serverLog = (serverLog + d).slice(-24000) })
  service.stderr.on('data', d => { serverLog = (serverLog + d).slice(-24000) })
  await until(async () => (await req('/health')).status === 200, 'Real PostgreSQL shop API did not become ready', 40000)
  db = new Client({ connectionString: databaseURL })
  await db.connect()
  const { hashPin } = await import(pathToFileURL(join(apiRoot, 'dist', 'auth', 'pin.js')).href)
  const branch = randomUUID()
  await db.query('INSERT INTO branches (id,name,created_at,updated_at) VALUES ($1,$2,now(),now())', [branch, 'Test shop'])
  await db.query('INSERT INTO users (id,name,username,role,pin_hash,branch_id,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,now(),now())', [
    randomUUID(), 'QA Shop Owner', 'qa.owner', 'owner', await hashPin('8675'), branch
  ])
  await db.query('INSERT INTO settings (key,value,created_at,updated_at) VALUES ($1,$2::jsonb,now(),now())', ['shifts.required', 'false'])
  const owner = await ok('/auth/login', { method: 'POST', json: { username: 'qa.owner', pin: '8675' } })
  assert.equal((await req('/auth/login', { method: 'POST', json: { username: 'qa.owner', pin: '8675', portal: true } })).status, 403)
  const ali = await ok('/users', { method: 'POST', token: owner.accessToken, json: { username: 'qa.ali', pin: '6321', role: 'salesman', name: 'Ali Test', branchId: branch } })
  const shakeel = await ok('/users', { method: 'POST', token: owner.accessToken, json: { username: 'qa.shakeel', pin: '7621', role: 'salesman', name: 'Shakeel Test', branchId: branch } })
  console.log('Real PostgreSQL API migrated, owner enrolled, and salesman-only LAN mode verified.')

  app = await _electron.launch({ executablePath, args: [], timeout: 30000 })
  const counter = await app.firstWindow()
  const errors = []
  counter.on('pageerror', error => errors.push(error.message))
  await counter.waitForFunction(() => Boolean(window.posgrid))

  assert.equal((await app.evaluate(({ app }) => app.getPath('userData'))).toLowerCase(), profile.toLowerCase())
  // Pause the automatic timer during setup. The Settings click calls the original update check.
  const trace = join(scratch, 'updater.log')
  await app.evaluate((_, { trace, feedUrl }) => {
    const { createRequire } = process.mainModule.require('node:module')
    const { join } = process.mainModule.require('node:path')
    const packagedRequire = createRequire(join(process.resourcesPath, 'app.asar', 'out', 'main', 'index.js'))
    const { autoUpdater } = packagedRequire('electron-updater')
    const { appendFileSync } = process.mainModule.require('node:fs')
    const record = (...data) => appendFileSync(trace, data.map(value => String(value)).join(' ') + '\n')
    autoUpdater.logger = { debug: record, info: record, warn: record, error: record }
    autoUpdater.on('error', error => record('updater error', error))
    const { app } = process.mainModule.require('electron')
    for (const event of ['before-quit', 'will-quit', 'quit']) app.on(event, () => record('app lifecycle:', event))
    autoUpdater.setFeedURL({ provider: 'generic', url: feedUrl })
    autoUpdater.disableDifferentialDownload = true
    const check = autoUpdater.checkForUpdates.bind(autoUpdater)
    globalThis.allowUpdateCheck = false
    autoUpdater.checkForUpdates = () => globalThis.allowUpdateCheck ? check() : Promise.resolve(null)
  }, { trace, feedUrl })

  await counter.evaluate(async (url) => {
    localStorage.setItem('posgrid.connectChosen', '1')
    localStorage.setItem('posgrid.sidebar.collapsed', '0')
    await window.posgrid.server.set(url)
  }, base)
  await counter.reload({ waitUntil: 'domcontentloaded' })
  await counter.getByLabel('Username', { exact: true }).fill('qa.owner')
  await counter.getByLabel('PIN', { exact: true }).fill('8675')
  await counter.getByRole('button', { name: 'Sign in', exact: true }).click()
  await counter.getByRole('button', { name: 'Set up counter', exact: true }).click()
  await counter.getByRole('textbox', { name: 'Scan or search' }).waitFor({ timeout: 30000 })
  const pos = async (fn, args) => counter.evaluate(fn, args)
  await until(async () => (await pos(() => window.posgrid.billing.salesmen())).length === 2, 'Registered salesmen did not reach the counter')
  await pos((port) => window.posgrid.printing.setConfig({ mode: 'lan', lanHost: '127.0.0.1', lanPort: port, autoPrint: true, paperWidth: 80 }), printerPort)

  const nav = counter.getByRole('navigation', { name: 'Main' })
  await nav.getByRole('button', { name: 'Stock', exact: true }).click()
  assert.equal(await nav.getByRole('button', { name: 'Sales', exact: true }).getAttribute('aria-expanded'), 'false')
  await nav.getByRole('button', { name: 'Products', exact: true }).click()
  await counter.getByRole('button', { name: /Add product/ }).click()
  const form = counter.getByRole('dialog', { name: 'Add product' })
  await form.getByLabel('Name', { exact: true }).fill('Aurora Purse')
  await form.getByLabel('Colour', { exact: true }).fill('Black')
  await form.getByLabel('Sale price (Rs)', { exact: true }).fill('250')
  await form.getByLabel('Opening stock', { exact: true }).fill('5')
  assert.equal(await form.getByText('Other units and packs', { exact: true }).count(), 0)
  await form.getByRole('button', { name: 'Save', exact: true }).click()
  await form.waitFor({ state: 'hidden' })
  await counter.getByRole('button', { name: /Aurora Purse.*Black/ }).click()
  const editProduct = counter.getByRole('dialog', { name: 'Edit product' })
  await editProduct.getByRole('button', { name: 'Add colour to this design' }).click()
  const colourForm = counter.getByRole('dialog', { name: 'Add colour' })
  await colourForm.getByLabel('Colour', { exact: true }).fill('Brown')
  await colourForm.getByLabel('Opening stock', { exact: true }).fill('3')
  await colourForm.getByRole('button', { name: 'Save', exact: true }).click()
  await colourForm.waitFor({ state: 'hidden' })
  const variants = await pos(() => window.posgrid.catalog.list({ q: 'Aurora Purse', limit: 10 }))
  const black = variants.find(p => p.colour === 'Black')
  const brown = variants.find(p => p.colour === 'Brown')
  assert.equal(variants.length, 2)
  assert.equal(black.productId, brown.productId)
  assert.notEqual(black.variantId, brown.variantId)
  assert.notEqual(black.barcode, brown.barcode)
  
  const beforeStock = [black.variantId, brown.variantId]
  const stock = async () => { const rows = await pos(ids => window.posgrid.catalog.stockOf(ids), beforeStock); return beforeStock.map(id => rows[id]) }
  await until(async () => (await stock()).join(',') === '5,3', 'Old counter did not settle at the opening stock')

  const customer = result(await pos(() => window.posgrid.customers.save({ name: 'Existing Upgrade Customer', phone: null })))
  const sale = (variantId, customerId) => pos(input => window.posgrid.billing.save(input), {
    salesmanId: ali.id, customerId, billDiscount: 0,
    lines: [{ variantId, qty: 1, discount: 0 }], payments: [{ method: 'cash', amount: 25000 }]
  }).then(result)
  const oldBill = await sale(black.variantId, customer.id)
  await until(async () => {
    await pos(() => window.posgrid.sync.now())
    return (await db.query('SELECT COUNT(*)::int AS n FROM bills WHERE id=$1', [oldBill.id])).rows[0].n === 1
  }, 'The original bill never reached PostgreSQL')
  const token = owner.accessToken
  const supplier = await ok('/suppliers', { method: 'POST', token, json: { name: 'Existing Upgrade Supplier', opening: 300000 } })
  const purchase = await ok('/purchases', { method: 'POST', token, json: {
    supplierId: supplier.id, invoiceNo: 'Before-update-01', items: [{ variantId: black.variantId, qty: 3, cost: 12000 }], discount: 1000
  } })
  await until(async () => {
    await pos(() => window.posgrid.sync.now())
    return (await stock()).join(',') === '7,3'
  }, 'The original supplier purchase did not sync to the counter')
  const oldDevice = await db.query('SELECT id, bill_prefix FROM devices')
  const stopped = new Promise(done => service.once('exit', done))
  service.kill()
  await stopped
  const unsent = await sale(brown.variantId, customer.id)
  assert.deepEqual(await stock(), [7, 2])
  assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM bills WHERE id=$1', [unsent.id])).rows[0].n, 0)
  const before = new DatabaseSync(join(profile, 'posgrid.db'))
  try { before.prepare('VACUUM INTO ?').run(join(scratch, 'before-update.db')) } finally { before.close() }
  const savedPrinter = await pos(() => window.posgrid.printing.getConfig())
  assert.equal(await app.evaluate(({ app }) => app.getVersion()), '1.0.4')

  const updateNav = counter.getByRole('navigation', { name: 'Main' })
  await updateNav.getByRole('button', { name: 'Admin', exact: true }).click()
  await updateNav.getByRole('button', { name: 'Settings', exact: true }).click()
  const checkButton = counter.getByRole('button', { name: 'Check now', exact: true })
  await checkButton.waitFor({ timeout: 15000 })
  await app.evaluate(() => { globalThis.allowUpdateCheck = true })
  await checkButton.click()
  await counter.getByRole('button', { name: 'Restart to update', exact: true }).waitFor({ timeout: 200000 })
  const status = await counter.evaluate(() => window.posgrid.updates.status())
  assert.equal(status.state, 'ready')
  assert.equal(status.version, '1.0.5')
  console.log('Settings found and downloaded draft candidate 1.0.5 from the VM test feed; old synced and offline samples are ready.')
  await counter.screenshot({ path: join(scratch, 'settings-update-ready.png') })
  await counter.getByRole('button', { name: 'Restart to update', exact: true }).click()
  const oldProcess = app.process()
  const oldPid = oldProcess.pid
  const restart = counter.getByRole('dialog', { name: 'Install the update' }).getByRole('button', { name: 'Restart now', exact: true })
  await restart.click().catch(e => { if (!/Target .*closed/i.test(e.message)) throw e })
  console.log('Clicked the real Restart now confirmation. Old POS Grid PID: ' + oldPid)
  const expectedArchive = await sha(join(payload, 'resources', 'app.asar'))
  try {
    await until(async () => await sha(join(installed, 'resources', 'app.asar')) === expectedArchive,
      'The native Windows setup did not replace the 1.0.4 archive with the verified 1.0.5 archive', 190000)
  } finally {
    console.log('Native installer trace:\n' + (await readFile(trace, 'utf8').catch(() => 'Unavailable')).slice(-7000))
  }
  const oldExited = () => {
    if (oldProcess.exitCode !== null || oldProcess.signalCode !== null) return true
    try { process.kill(oldPid, 0); return false } catch (error) { return error.code === 'ESRCH' }
  }
  await until(oldExited, 'The original app process is still running', 45000)
  app = null
  const restartedPids = await until(async () => {
    const pids = await installedProcesses()
    return pids.length ? pids : null
  }, 'The Windows setup did not reopen POS Grid after installing it', 45000)
  console.log('Native Settings upgrade installed 1.0.5 in the existing folder and relaunched POS Grid. PID: ' + restartedPids.join(', '))
  await installedProcesses(true)
  await until(async () => (await installedProcesses()).length === 0, 'Could not close the relaunched test POS Grid')

  await db.end()
  db = null
  await runFile(join(pgBin, 'pg_ctl.exe'), ['-D', pgData, '-m', 'fast', '-w', 'stop'], { windowsHide: true, timeout: 25000 })
  pgStarted = false
  await writeFile(join(profile, 'server', 'server.json'), JSON.stringify({
    dbPassword: testPassword, jwtSecret: apiEnv.JWT_SECRET, clientId: 'purse-release-qa', pgPort
  }))
  await writeFile(join(profile, 'server', 'client-config.json'), await readFile(configFile))
  console.log('v1.0.4 closed with a synced bill, a supplier purchase, two colour stocks, and one offline bill still in its local outbox.')

  app = await _electron.launch({ executablePath, args: [], env: {
    ...process.env, POSGRID_SERVER_PORT: String(apiPort), POSGRID_PG_PORT: String(pgPort)
  }, timeout: 45000 })

  pgStarted = true
  const updated = await app.firstWindow()
  assert.equal(await app.evaluate(({ app }) => app.getVersion()), '1.0.5')
  assert.equal((await app.evaluate(({ app }) => app.getPath('userData'))).toLowerCase(), profile.toLowerCase())
  await updated.waitForFunction(() => Boolean(window.posgrid))
  await until(async () => (await updated.evaluate(() => window.posgrid.localServer.status())).ready, 'Packaged shop server did not reopen its existing PostgreSQL data', 45000)
  await updated.getByLabel('Username', { exact: true }).fill('qa.owner')
  await updated.getByLabel('PIN', { exact: true }).fill('8675')
  await updated.getByRole('button', { name: 'Sign in', exact: true }).click()
  await updated.getByRole('textbox', { name: 'Scan or search' }).waitFor({ timeout: 20000 })
  const verifyBill = (id) => updated.evaluate(id => window.posgrid.billing.get(id), id)
  for (const old of [oldBill, unsent]) {
    const actual = await verifyBill(old.id)
    assert.equal(actual.billNo, old.billNo)
    assert.equal(actual.total, 25000)
    assert.equal(actual.items[0].qty, 1)
  }
  assert.deepEqual(await updated.evaluate(() => window.posgrid.printing.getConfig()), savedPrinter)
  const copy = new DatabaseSync(join(scratch, 'before-update.db'), { readOnly: true })
  try {
    assert.equal(copy.prepare('SELECT bill_no FROM bills WHERE id = ?').get(unsent.id).bill_no, unsent.billNo)
    assert.ok(copy.prepare('SELECT COUNT(*) AS n FROM sync_outbox WHERE ref_id = ?').get(unsent.id).n > 0)
  } finally { copy.close() }
  const current = new DatabaseSync(join(profile, 'posgrid.db'), { readOnly: true })
  try {
    assert.ok(current.prepare('SELECT COUNT(*) AS n FROM sync_outbox WHERE ref_id = ?').get(unsent.id).n > 0, 'Offline bill still queued after install')
  } finally { current.close() }

  db = new Client({ connectionString: databaseURL })
  await db.connect()
  assert.deepEqual((await db.query('SELECT id, bill_prefix FROM devices')).rows, oldDevice.rows)
  assert.equal((await db.query('SELECT bill_no FROM bills WHERE id=$1', [oldBill.id])).rows[0].bill_no, oldBill.billNo)
  assert.equal((await db.query('SELECT name FROM customers WHERE id=$1', [customer.id])).rows[0].name, 'Existing Upgrade Customer')
  assert.equal((await db.query('SELECT balance::int AS balance FROM suppliers WHERE id=$1', [supplier.id])).rows[0].balance, 335000)
  assert.equal((await db.query('SELECT invoice_no FROM purchases WHERE id=$1', [purchase.id])).rows[0].invoice_no, 'Before-update-01')
  assert.deepEqual(await updated.evaluate(async (ids) => {
    const rows = await window.posgrid.catalog.stockOf(ids)
    return ids.map(id => rows[id])
  }, beforeStock), [7, 2])
  console.log('v1.0.5 reopened the same counter, unsynced bill, points of stock, printer settings and existing PostgreSQL shop records. Pre-update counter snapshot also contains the offline bill and outbox event.')
  await db.end()
  db = null
  await app.close()
  app = null
  const stillRunning = await runFile(join(pgBin, 'pg_ctl.exe'), ['-D', pgData, 'status'], { windowsHide: true }).then(() => true, () => false)
  assert.equal(stillRunning, false)
  pgStarted = false

  // Keep the same test shop and counter. Simulate the normal server reconnection.
  await rename(join(profile, 'server', 'server.json'), join(profile, 'server', 'server-tested.json'))
  await startPg(join(pgBin, 'pg_ctl.exe'), ['-D', pgData, '-l', join(scratch, 'postgres.log'), '-w', '-t', '30', '-o', '-p ' + pgPort + ' -c listen_addresses=127.0.0.1', 'start'])
  pgStarted = true
  service = spawn(process.execPath, [join(installed, 'resources', 'api', 'dist', 'main.js')], { cwd: scratch, env: apiEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  service.stdout.on('data', d => { serverLog = (serverLog + d).slice(-24000) })
  service.stderr.on('data', d => { serverLog = (serverLog + d).slice(-24000) })
  await until(async () => (await req('/health')).status === 200, 'Writable shop server did not restart', 40000)
  db = new Client({ connectionString: databaseURL })
  await db.connect()
  app = await _electron.launch({ executablePath, args: [], timeout: 30000 })
  const resumed = await app.firstWindow()
  await resumed.waitForFunction(() => Boolean(window.posgrid))
  await resumed.evaluate(async (url) => {
    await window.posgrid.server.set(url)
    await window.posgrid.sync.now()
  }, base)
  await until(async () => {
    await resumed.evaluate(() => window.posgrid.sync.now())
    return (await db.query('SELECT COUNT(*)::int n FROM bills WHERE id=$1', [unsent.id])).rows[0].n === 1
  }, 'Offline bill did not reach the server after the upgrade')
  await until(async () => {
    const status = await resumed.evaluate(() => window.posgrid.sync.status())
    return status.state === 'idle' && status.pending === 0 && status.failed === 0
  }, 'Counter did not finish clearing its queue')
  // Read the settled SQLite file after Electron has released its connections.
  await app.close()
  app = null
  const replayed = new DatabaseSync(join(profile, 'posgrid.db'), { readOnly: true })
  try {
    assert.equal(replayed.prepare('SELECT COUNT(*) n FROM sync_outbox WHERE ref_id = ?').get(unsent.id).n, 0)
  } finally { replayed.close() }
  assert.equal((await db.query('SELECT qty::float8 qty FROM stock_levels WHERE variant_id=$1 AND branch_id=$2', [brown.variantId, branch])).rows[0].qty, 2)
  assert.equal((await db.query('SELECT COUNT(*)::int n FROM bills WHERE id=$1', [unsent.id])).rows[0].n, 1)
  console.log('Native upgrade verified. Pending bill synced once after reconnecting and stock was not deducted twice.')

} catch (error) {
  if (serverLog) await appendFile(join(scratch, 'api.log'), serverLog)
  console.error('VM test failed:', error.message)
  throw error
} finally {
  if (app) await app.close().catch(() => {})
  if (db) await db.end().catch(() => {})
  if (service && service.exitCode === null) {
    const done = new Promise(resolve => service.once('exit', resolve))
    service.kill()
    await Promise.race([done, delay(2000)])
  }
  if (pgStarted) await runFile(join(pgBin, 'pg_ctl.exe'), ['-D', pgData, '-m', 'fast', '-w', 'stop'], { windowsHide: true, timeout: 25000 }).catch(error => console.error('Test PostgreSQL cleanup:', error.message))
  if (printer.listening) await closeSocket(printer)
  if (updateFeed.listening) await closeSocket(updateFeed)
  console.log('Isolated fixture:', scratch)
}







