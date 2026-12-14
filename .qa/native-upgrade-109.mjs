import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomUUID, scryptSync } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { appendFile, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { _electron } from 'playwright-core'

assert.equal(process.platform, 'win32')
assert.equal(process.env.GITHUB_ACTIONS, 'true')
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted')
assert.equal(process.env.GITHUB_REPOSITORY?.toLowerCase(), 'rehmanarainofficial/posgrid-releases')
assert.ok(!process.env.POSGRID_USER_DATA, 'Use a disposable Windows VM with the normal app profile')

const input = resolve('input')
const installed = join(process.env.LOCALAPPDATA, 'Programs', 'pos-grid-desktop')
const executable = join(installed, 'pos-grid.exe')
const profile = join(process.env.APPDATA, 'POS Grid')
const dbPath = join(profile, 'posgrid.db')
const logDir = resolve('qa-results')
const oldFile = 'POS-Grid-1.0.8-Setup.exe'
const newFile = 'POS-Grid-1.0.9-Setup.exe'
const oldHash = 'Ej9v5CDc+EtQIacBZAqYrZs4NGmCwiS2HGvQ/5HUFvem6zsTHDz0dLfCUEcQ23cAM6EbqgGFwPlGcGRXv+ONEw=='
const newHash = 'Z6oMFlv3cTAQt02UXqKZysoOwjutppAUbZF5C+X1A+KDN8SEMRWagKNTbQqt2DIWfhppyf04S7dqI4JOWaRNwA=='
const exec = promisify(execFile)
const username = 'qa-update-owner'
const pin = '3748'
const ids = Object.fromEntries(['branch', 'counter', 'owner', 'product', 'red', 'black'].map(key => [key, randomUUID()]))
const dataTables = ['users', 'bills', 'bill_items', 'payments', 'returns', 'return_items', 'customers', 'products', 'product_variants', 'stock_levels', 'stock_movements', 'sync_outbox']
const requests = []
let app
let oldWindow
let restartedPid

async function sha512(file) {
  const hash = createHash('sha512')
  for await (const data of createReadStream(file)) hash.update(data)
  return hash.digest('base64')
}

async function until(check, description, timeout = 30_000) {
  const deadline = Date.now() + timeout
  do {
    const value = await check()
    if (value) return value
    await delay(300)
  } while (Date.now() < deadline)
  throw new Error(description)
}

function windows(script) {
  return exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { env: { ...process.env, POSGRID_QA_EXE: executable }, windowsHide: true, timeout: 20_000 })
}

async function processes() {
  const { stdout } = await windows(
    '$p = @(Get-Process -Name pos-grid -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $env:POSGRID_QA_EXE });' +
    'ConvertTo-Json -InputObject @($p | Select-Object Id,MainWindowTitle,@{n="HasWindow";e={$_.MainWindowHandle -ne 0}}) -Compress'
  )
  return JSON.parse(stdout.trim())
}

async function closeInstalled(pid) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0)
  await windows('$p = Get-Process -Id ' + pid + ' -ErrorAction SilentlyContinue;' +
    'if ($p -and $p.Path -eq $env:POSGRID_QA_EXE) { $null = $p.CloseMainWindow() }')
  await until(async () => !(await processes()).some(p => p.Id === pid), 'POS Grid did not close after the test')
}

function withDb(work, readOnly = false) {
  const db = new DatabaseSync(dbPath, { readOnly })
  try {
    return work(db)
  } finally {
    db.close()
  }
}

function seed() {
  withDb(db => {
    const now = new Date().toISOString()
    const salt = Buffer.from('POS Grid test user')
    const hash = 'scrypt$16384$8$1$' + salt.toString('base64') + '$' + scryptSync(pin, salt, 32).toString('base64')
    db.exec('BEGIN')
    db.prepare('INSERT INTO users (id,name,username,role,pin_hash,branch_id,updated_at) VALUES (?,?,?,?,?,?,?)')
      .run(ids.owner, 'QA Update Owner', username, 'owner', hash, ids.branch, now)
    db.prepare('INSERT INTO products (id,name,has_variants,updated_at) VALUES (?,?,?,?)')
      .run(ids.product, 'QA Purse', 1, now)
    const variant = db.prepare('INSERT INTO product_variants (id,product_id,barcode,attributes,cost,price,updated_at) VALUES (?,?,?,?,?,?,?)')
    const stock = db.prepare('INSERT INTO stock_levels (variant_id,branch_id,qty,updated_at) VALUES (?,?,?,?)')
    variant.run(ids.red, ids.product, '900001', JSON.stringify({ color: 'Red' }), 80000, 120000, now)
    variant.run(ids.black, ids.product, '900002', JSON.stringify({ color: 'Black' }), 80000, 120000, now)
    stock.run(ids.red, ids.branch, 10, now)
    stock.run(ids.black, ids.branch, 12, now)
    const state = db.prepare('INSERT OR REPLACE INTO local_state(key,value) VALUES (?,?)')
    state.run('serverUrl', JSON.stringify('http://127.0.0.1:1'))
    state.run('device', JSON.stringify({
      id: ids.counter, name: 'QA Counter', billPrefix: 'QA107', branchId: ids.branch, token: 'qa-not-a-real-token'
    }))
    state.run('settings', JSON.stringify({ 'shifts.required': false, 'shop.name': 'Upgrade QA' }))
    state.run('printer', JSON.stringify({ mode: 'none' }))
    db.exec('COMMIT')
  })
}

function simulateSynced(bill) {
  withDb(db => {
    db.exec('BEGIN')
    db.prepare('UPDATE bills SET synced=1 WHERE id=?').run(bill.id)
    db.prepare('UPDATE stock_movements SET synced=1 WHERE ref_id=?').run(bill.id)
    db.prepare('UPDATE stock_levels SET qty=9 WHERE variant_id=?').run(ids.red)
    db.prepare('DELETE FROM sync_outbox WHERE ref_id=?').run(bill.id)
    db.exec('COMMIT')
  })
}

function snapshot() {
  return withDb(db => {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
    return Object.fromEntries(dataTables.map(table => [table, db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all().map(row => table === 'bills' ? billRow(row) : row)]))
  }, true)
}

function billRow({ amount_revision, ...row }) { return row }

async function launch(version) {
  app = await _electron.launch({ executablePath: executable, timeout: 60_000 })
  const page = await app.firstWindow({ timeout: 60_000 })
  const info = await app.evaluate(({ app }) => ({
    path: app.getPath('userData'), version: app.getVersion(), packaged: app.isPackaged
  }))
  assert.equal(info.version, version)
  assert.equal(info.packaged, true)
  assert.equal(resolve(info.path).toLowerCase(), resolve(profile).toLowerCase())
  return page
}

async function closeApp() {
  if (!app) return
  await app.close()
  app = undefined
}

async function login(page) {
  await page.getByLabel('Username', { exact: true }).fill(username)
  await page.getByLabel('PIN', { exact: true }).fill(pin)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.getByRole('button', { name: 'Admin', exact: true }).waitFor()
  assert.equal(await page.evaluate(async () => (await window.posgrid.auth.session())?.offline), true)
}

async function sale(page, qty) {
  const result = await page.evaluate(({ variantId, qty }) => window.posgrid.billing.save({
    lines: [{ variantId, qty, discount: 0 }],
    billDiscount: 0,
    payments: [{ method: 'cash', amount: qty * 120000 }],
  }), { variantId: ids.red, qty })
  assert.equal(result.ok, true, result.error)
  return result.value
}

async function inventoryAndBills(page, bills) {
  await until(async () => (await page.evaluate(() => window.posgrid.sync.status())).pending === 1,
    'The unsynced bill was missing from the POS Grid sync status')
  return page.evaluate(async ({ bills, colors }) => ({
    details: await Promise.all(bills.map(async id => {
      const { amountLock, amountPending, items, payments, ...bill } = await window.posgrid.billing.get(id)
      return { ...bill, items: items.map(({ id, ...line }) => line), payments: payments.map(({ id, ...payment }) => payment) }
    })),
    history: await window.posgrid.billing.list({}),
    stock: await window.posgrid.catalog.stockOf(colors),
  }), { bills, colors: [ids.red, ids.black] })
}

const feed = createServer(async (req, res) => {
  const name = new URL(req.url, 'http://127.0.0.1').pathname.slice(1)
  if (!['latest.yml', newFile].includes(name)) return res.writeHead(404).end()
  requests.push(name)
  const file = join(input, name)
  res.writeHead(200, { 'Content-Length': (await stat(file)).size })
  if (req.method === 'HEAD') res.end()
  else createReadStream(file).pipe(res)
})

await mkdir(logDir, { recursive: true })
try {
  assert.ok(!existsSync(profile) && !existsSync(installed), 'Runner must have no existing POS Grid')
  assert.equal(await sha512(join(input, oldFile)), oldHash)
  assert.equal(await sha512(join(input, newFile)), newHash)
  const manifest = await readFile(join(input, 'latest.yml'), 'utf8')
  assert.match(manifest, /^version: 1\.0\.9\r?$/m)
  assert.equal(manifest.match(/^sha512: (\S+)/m)?.[1], newHash)

  await exec(join(input, oldFile), ['/S'], { timeout: 180_000, windowsHide: true })
  assert.ok(existsSync(executable), '1.0.8 installer did not create the expected Windows executable')
  console.log('Installed the actual published 1.0.8 Windows setup on a clean runner')
  for (const p of await processes()) if (p.HasWindow) await closeInstalled(p.Id)

  feed.listen(0, '127.0.0.1')
  await once(feed, 'listening')
  await writeFile(join(installed, 'resources', 'app-update.yml'),
    'provider: generic\nurl: http://127.0.0.1:' + feed.address().port +
    '\nupdaterCacheDirName: pos-grid-desktop-updater\n')

  const initial = await launch('1.0.8')
  await initial.getByText('Main shop PC', { exact: false }).first().waitFor()
  await closeApp()
  seed()

  const first = await launch('1.0.8')
  await login(first)
  const synced = await sale(first, 1)
  await closeApp()
  simulateSynced(synced)

  oldWindow = await launch('1.0.8')
  await login(oldWindow)
  const unsynced = await sale(oldWindow, 2)
  const bills = [synced.id, unsynced.id]
  const before = await inventoryAndBills(oldWindow, bills)
  assert.equal(before.history.length, 2)
  assert.deepEqual(before.stock, { [ids.red]: 7, [ids.black]: 12 })
  const beforeDb = snapshot()
  assert.equal(beforeDb.bills.find(bill => bill.id === synced.id).synced, 1)
  assert.equal(beforeDb.bills.find(bill => bill.id === unsynced.id).synced, 0)
  assert.equal(beforeDb.sync_outbox.length, 1)
  assert.equal(beforeDb.sync_outbox[0].ref_id, unsynced.id)
  console.log('1.0.8 baseline: two bills, one in the outbox, red stock 7 and black stock 12')

  const oldPid = app.process().pid
  await oldWindow.getByRole('button', { name: 'Admin', exact: true }).click()
  await oldWindow.getByText('Settings', { exact: true }).click()
  await oldWindow.getByRole('button', { name: 'Check now', exact: true }).click()
  const restartToUpdate = oldWindow.getByRole('button', { name: 'Restart to update', exact: true })
  await restartToUpdate.waitFor({ timeout: 180_000 })
  const status = await oldWindow.evaluate(() => window.posgrid.updates.status())
  assert.equal(status.version, '1.0.9')
  assert.equal(status.state, 'ready')
  assert.ok(requests.includes('latest.yml') && requests.includes(newFile))
  await oldWindow.screenshot({ path: join(logDir, 'update-ready.png'), timeout: 12_000 }).catch(() => undefined)
  await restartToUpdate.click()
  await oldWindow.getByRole('dialog', { name: 'Install the update' })
    .getByRole('button', { name: 'Restart now', exact: true }).click().catch(error => {
      if (!/Target.*closed|page has been closed/i.test(error.message)) throw error
    })
  console.log('Clicked Restart now. Waiting for the original process to exit and the installer to open POS Grid.')
  await until(async () => !(await processes()).some(p => p.Id === oldPid), '1.0.8 did not exit after Restart now', 75_000)
  app = undefined
  const reopened = await until(async () => {
    const p = (await processes()).find(p => p.Id !== oldPid && p.HasWindow && p.MainWindowTitle === 'POS Grid')
    if (!p) return
    const version = (await windows('(Get-Item -LiteralPath $env:POSGRID_QA_EXE).VersionInfo.ProductVersion')).stdout.trim()
    return /^1\.0\.9(?:\.0)?$/.test(version) ? p : undefined
  }, 'The actual update did not automatically open a 1.0.9 POS Grid window', 180_000)
  restartedPid = reopened.Id
  assert.ok(existsSync(join(installed, 'resources/counter-runtime/node_modules/sqlite3/build/Release/node_sqlite3.node')))
  console.log('POS Grid 1.0.9 automatically opened, PID ' + restartedPid + ', without a second launch command')
  assert.deepEqual(snapshot(), beforeDb)
  withDb(db => {
    assert.ok(db.prepare('PRAGMA table_info(bills)').all().some(column => column.name === 'amount_revision'))
    assert.deepEqual(db.prepare('SELECT DISTINCT amount_revision FROM bills').all().map(row => row.amount_revision), [0])
  }, true)
  assert.ok(existsSync(join(installed, 'resources/api/dist/database/migrations/0015-bill-amount-revision.js')))
  const backupDir = join(profile, 'upgrade-backups')
  const backupName = (await readdir(backupDir)).find(name => name.startsWith('before-upgrade-') && name.endsWith('.db'))
  assert.ok(backupName, 'Automatic pre-upgrade database backup was not created')
  const backup = new DatabaseSync(join(backupDir, backupName), { readOnly: true })
  try {
    assert.equal(backup.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.deepEqual(backup.prepare('SELECT * FROM bills ORDER BY rowid').all().map(billRow), beforeDb.bills)
    assert.deepEqual(backup.prepare('SELECT * FROM sync_outbox ORDER BY rowid').all(), beforeDb.sync_outbox)
  } finally {
    backup.close()
  }

  // The installer opens its own window without a debugging connection. Reopen only
  // after observing that window and preserving proof of the unchanged database.
  await closeInstalled(restartedPid)
  restartedPid = undefined
  const updated = await launch('1.0.9')
  await login(updated)
  assert.deepEqual(await inventoryAndBills(updated, bills), before)
  await closeApp()
  assert.deepEqual(snapshot(), beforeDb)
  const summary = [
    'Actual 1.0.8 Windows install and Settings → Restart to update → 1.0.9 passed.',
    '1.0.9 opened automatically before any test relaunch.',
    'Both bills and their payments matched. Red stock stayed 7 and black stayed 12.',
    'One unsynced bill and its outbox payload survived. SQLite integrity check passed.',
  ]
  console.log(summary.join('\n'))
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, '## POS Grid 1.0.9 upgrade passed\n\n' + summary.join('\n\n') + '\n')
} catch (error) {
  const state = await processes().catch(() => [])
  await writeFile(join(logDir, 'failure.txt'), String(error.stack ?? error) + '\n' + JSON.stringify({ requests, state }, null, 2))
  throw error
} finally {
  await closeApp().catch(() => undefined)
  if (restartedPid) await closeInstalled(restartedPid).catch(() => undefined)
  feed.close()
  feed.closeAllConnections()
}
