import { createWriteStream, readFileSync } from 'node:fs'
import { mkdir, writeFile, stat } from 'node:fs/promises'
import { spawn, execFile } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { resolve, join } from 'node:path'
import { createServer } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { createHash } from 'node:crypto'
import { setDefaultResultOrder } from 'node:dns'

setDefaultResultOrder('ipv4first')

const out = resolve('evidence/ios-simulator')
const original = 'https://eightdesign.co.jp'
const loopback = 'http://127.0.0.1:8770'
const journal = '/eight-journal'
const contact = '/contact/for-all'
const pinnedRuntime = process.env.IOS_SIMULATOR_RUNTIME
const targetDevice = process.env.IOS_SIMULATOR_DEVICE || 'iPhone 16'
const [portraitWidth, portraitHeight] = targetDevice === 'iPhone 17' ? [402, 874] : [393, 852]
const caseFilter = process.env.CAPTURE_CASE || 'all'
const includeLocal = process.env.INCLUDE_LOCAL === 'true'
const focusedRetry = ['text-keyboard', 'menu-only'].includes(caseFilter)
const relayHeaders = new Set(['range', 'rsc', 'next-router-state-tree', 'next-url',
  'next-router-prefetch', 'next-router-segment-prefetch', 'x-deployment-id', 'if-none-match'])
const eagerFont = /<link\b(?=[^>]*\brel="preload")(?=[^>]*\bas="font")[^>]*>/gi

async function connectLocalPreview() {
  const secret = process.env.EIGHT_PREVIEW_HANDOFF
  if (!secret) throw new Error('The authenticated local preview handoff is missing')
  let remote
  try { remote = new URL(secret) } catch { throw new Error('Private handoff address is invalid') }
  if (remote.protocol !== 'https:' || !/^\/__eight_audit\/[\w-]+$/.test(remote.pathname))
    throw new Error('Private handoff address is invalid')
  let cookie
  let lastError = 'no HTTP response'
  for (const budget of [32_000, 45_000, 50_000]) {
    let response
    try {
      response = await fetch(remote, { redirect: 'manual', signal: AbortSignal.timeout(budget),
        headers: { 'ngrok-skip-browser-warning': '1' } })
    } catch (err) {
      lastError = [err.name, err.cause?.code].filter(Boolean).join('/')
      console.log(`Private handoff connection attempt: ${lastError}`)
      continue
    }
    if (response.status === 303) {
      cookie = response.headers.get('set-cookie')?.split(';', 1)[0]
      if (!/^__Host-eight_audit=[\w-]+$/.test(cookie)) throw new Error('Private handoff omitted the authenticated cookie')
      break
    }
    lastError = `HTTP ${response.status}`
    console.log(`Private handoff received ${lastError}`)
    if (response.status >= 400 && response.status < 500) break
  }
  if (!cookie) throw new Error(`Private Windows preview handoff did not authenticate (${lastError})`)
  const trace = []
  const server = createServer((req, res) => {
    const path = req.url?.split('?', 1)[0] || '/'
    const item = { path, method: req.method, origin: /iPhone|Mobile/.test(req.headers['user-agent'] || '') ? 'Safari' : 'host',
      alias: req.headers.host === 'localhost:8770' ? 'localhost' : '127.0.0.1',
      startMs: Date.now(), bytes: 0 }
    if (trace.length < 600) trace.push(item)
    res.once('finish', () => { item.finishedMs = Date.now() - item.startMs; item.status = res.statusCode })
    if (req.method === 'GET' && path === '/__local_check') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end('<!doctype html><meta name="viewport" content="width=device-width"><h1>EIGHT PREVIEW TEST</h1>')
      return
    }
    if (!['GET', 'HEAD'].includes(req.method) || !req.url?.startsWith('/') || req.url.startsWith('//') ||
        req.url.startsWith('/__eight_audit/')) {
      res.writeHead(405).end()
      return
    }
    const headers = { 'ngrok-skip-browser-warning': '1', cookie }
    for (const h of relayHeaders) if (req.headers[h] !== undefined) headers[h] = req.headers[h]
    const proxy = httpsRequest(remote.origin, { method: req.method, path: req.url, headers }, upstream => {
      item.upstreamStatus = upstream.statusCode
      item.upstreamBytes = upstream.headers['content-length'] ?? null
      item.upstreamType = upstream.headers['content-type'] ?? null
      item.upstreamMs = Date.now() - item.startMs
      const passthrough = { ...upstream.headers }
      for (const h of ['connection','keep-alive','transfer-encoding','set-cookie','proxy-authenticate']) delete passthrough[h]
      if (path.startsWith('/_next/static/immutable/') && upstream.statusCode === 200) {
        // Reuse the approved immutable bytes during this one encrypted audit session.
        passthrough['cache-control'] = 'private, max-age=600'
      }
      if (req.method === 'GET' && item.origin === 'Safari' && upstream.statusCode === 200 &&
          /^text\/html\b/i.test(item.upstreamType ?? '') && !upstream.headers['content-encoding'] &&
          Number(item.upstreamBytes) > 0 && Number(item.upstreamBytes) < 2_000_000) {
        // Safari fetches 360 eager font hints before it gets to the CSS on the slow relay.
        // Remove only HTML hints in the recording transport, never CSS @font-face or font files.
        const chunks = []
        upstream.on('data', b => chunks.push(b))
        upstream.once('end', () => {
          const raw = Buffer.concat(chunks)
          item.sourceBytes = raw.length
          let count = 0
          const body = Buffer.from(raw.toString('utf8').replace(eagerFont, () => { count++; return '' }))
          item.deferredFontHints = count
          item.bytes = body.length
          passthrough['content-length'] = String(body.length)
          res.writeHead(200, passthrough)
          res.end(body)
        })
        upstream.once('error', () => { if (!res.headersSent) res.writeHead(502).end(); else res.destroy() })
        return
      }
      res.writeHead(upstream.statusCode ?? 502, passthrough)
      res.flushHeaders()
      upstream.on('data', chunk => { item.bytes += chunk.length })
      upstream.pipe(res)
      upstream.on('error', () => res.destroy())
      res.on('close', () => { item.closedMs = Date.now() - item.startMs; if (!res.writableFinished) upstream.destroy() })
    })
    proxy.setTimeout(35_000, () => proxy.destroy())
    proxy.on('error', () => { if (!res.headersSent) res.writeHead(502).end(); else res.destroy() })
    proxy.end()
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(8770, '127.0.0.1', resolve))
  try {
    const probe = await fetch(loopback + journal, { signal: AbortSignal.timeout(35_000) })
    const fingerprint = probe.headers.get('x-snapshot-sha256')
    const html = await probe.text()
    if (!probe.ok || !/^[a-f0-9]{64}$/.test(fingerprint) || !/<!doctype html/i.test(html) ||
        !html.includes('/__snapshot/overlay.js')) throw new Error()
    const assets = [...html.matchAll(/(?:src|href)="(\/_next\/static\/[^"]+\.(?:js|css))"/g)].map(m => m[1])
    const paths = ['/__snapshot/overlay.js', assets.find(p => p.endsWith('.css')), assets.find(p => p.endsWith('.js'))].filter(Boolean)
    const hostAssets = await Promise.all(paths.map(async path => {
      const response = await fetch(loopback + path, { signal: AbortSignal.timeout(35_000) })
      const body = await response.arrayBuffer()
      return { path, status: response.status, bytes: body.byteLength, contentType: response.headers.get('content-type') }
    }))
    log.localPreview = { transport: 'authenticated read-only relay', path: journal, snapshotSHA256: fingerprint,
      documentBytes: Buffer.byteLength(html), documentSHA256: createHash('sha256').update(html).digest('hex'), hostAssets }
    console.log(`Host received complete Windows document (${Buffer.byteLength(html)} bytes) and sampled ${paths.length} assets`)
    return { server, trace }
  } catch {
    server.close()
    throw new Error('Private relay did not return the expected local journal fingerprint')
  }
}

function chooseDevice(devices) {
  const runtimes = Object.keys(devices).filter(key =>
    key.startsWith('com.apple.CoreSimulator.SimRuntime.iOS-') &&
    (!pinnedRuntime || key === pinnedRuntime)).sort((a, b) =>
    b.localeCompare(a, undefined, { numeric: true }))
  for (const runtime of runtimes) {
    const device = devices[runtime].find(d => d.isAvailable && d.name === targetDevice)
    if (device) return { ...device, runtime }
  }
  throw new Error(`No available ${targetDevice} Simulator for ${pinnedRuntime || 'an installed runtime'}`)
}
if (process.argv.includes('--select-device')) {
  console.log(JSON.stringify(chooseDevice(JSON.parse(readFileSync(0, 'utf8')).devices)))
  process.exit(0)
}
if (process.platform !== 'darwin') throw new Error('Run on a Mac with Xcode Simulator')
const run = async (bin, args, timeout = 45_000) => {
  try {
    return (await promisify(execFile)(bin, args, { timeout, maxBuffer: 8 * 1024 * 1024 })).stdout.trim()
  } catch (err) {
    throw new Error(`${bin} ${args[0]}: ${err.killed ? `timed out after ${timeout / 1000}s; ` : ''}${(err.stderr || err.stdout || err.message).trim().slice(-1000)}`)
  }
}
await mkdir(out, { recursive: true })
let device
for (let attempt = 1; attempt <= 3; attempt++) {
  try {
    console.log(`Read Simulator device list (attempt ${attempt})`)
    device = chooseDevice(JSON.parse(await run('xcrun', ['simctl', 'list', 'devices', 'available', '--json'], 105_000)).devices)
    break
  } catch (err) {
    console.error(err.message)
    if (attempt === 3) {
      await writeFile(join(out, 'result.json'), JSON.stringify({ environment: 'Apple iOS Simulator', setupError: err.message }, null, 2) + '\n')
      throw err
    }
    await sleep(2000)
  }
}
const sim = (command, ...args) => run('xcrun', ['simctl', command, device.udid, ...args], 220_000)
const axe = (command, ...args) => run('axe', [command, '--udid', device.udid, ...args], 25_000)
const snap = file => sim('io', 'screenshot', join(out, `${file}.png`))
const tap = (x, y) => axe('tap', '-x', String(x), '-y', String(y), '--tap-style', 'physical')
const swipe = (from, to, x = 8, duration = '0.23') => axe('swipe', '--start-x', String(x), '--start-y', String(from), '--end-x', String(x), '--end-y', String(to), '--duration', duration)
const tmp = process.env.RUNNER_TEMP || '/tmp'
const ocrBin = join(tmp, 'eight-safari-ocr')
const log = { environment: 'Apple iOS Simulator; not a physical iPhone',
  runtime: device.runtime, device: device.name, cases: {} }
const save = () => writeFile(join(out, 'result.json'), JSON.stringify(log, null, 2) + '\n')

async function waitFor(check, description, attempts = 8) {
  let cause
  for (let n = 0; n < attempts; n++) {
    try { const result = await check(); if (result) return result } catch (e) { cause = e }
    await sleep(700)
  }
  throw new Error(`${description}${cause ? `: ${cause.message}` : ''}`)
}
function processToFile(bin, args, file) {
  const p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  const output = createWriteStream(join(out, file))
  p.stdout.pipe(output, { end: false })
  p.stderr.pipe(output, { end: false })
  p.on('error', e => output.write(`${e.message}\n`))
  const closed = new Promise(resolve => p.on('close', () => output.end(resolve)))
  return { p, closed }
}
async function video(name, actions) {
  const path = join(out, `${name}.mp4`)
  const { p, closed } = processToFile('xcrun', ['simctl', 'io', device.udid,
    'recordVideo', '--codec=h264', path], `${name}.log`)
  let error
  try { await sleep(1400); await actions() } catch (err) { error = err }
  finally { p.kill('SIGINT'); await closed }
  if (error) throw error
  if ((await stat(path)).size < 4096) throw new Error(`Video too small: ${name}`)
}
async function prepareOcr() {
  const source = join(tmp, 'eight-safari-ocr.swift')
  await writeFile(source, `
import Foundation
import Vision
let url = URL(fileURLWithPath: CommandLine.arguments[1])
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.recognitionLanguages = ["ja-JP", "en-US"]
request.usesCPUOnly = true
try VNImageRequestHandler(url: url, options: [:]).perform([request])
let rows: [[String: Any]] = (request.results ?? []).compactMap { obs in
  guard let text = obs.topCandidates(1).first?.string else { return nil }
  let b = obs.boundingBox
  return ["text": text, "x": Double(b.midX), "y": Double(1 - b.midY)]
}
FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: rows))
`)
  await run('xcrun', ['swiftc', '-O', source, '-o', ocrBin], 100_000)
}
async function recognize(file) {
  return JSON.parse(await run(ocrBin, [join(out, `${file}.png`)], 45_000))
}
const portraitPoint = row => [Math.round(row.x * portraitWidth), Math.round(row.y * portraitHeight)]
const journalTitle = /EIGHT\s*JOURNAL|^JOURNAL$|お知らせ\s*一覧/i
const tourText = /View Bookmarks|Share Menu|Open Tabs|You can now view these items/i
const hasTour = rows => rows.some(row => tourText.test(row.text))
async function foregroundSimulator() {
  const app = join(process.env.DEVELOPER_DIR, 'Applications/Simulator.app')
  await run('open', ['-a', app, '--args', '-CurrentDeviceUDID', device.udid], 35_000)
  await sleep(1800)
}
async function closeTip(file, rows, titlePattern) {
  if (!hasTour(rows)) return 'not observed'
  // This point was read from the first-launch Safari tip on iPhone 16 / iOS 26.2.
  // Plain automatic AXe tap translated through hit testing and failed in both prior runs.
  const x = portraitWidth - 37
  const title = rows.find(row => /View Bookmarks/i.test(row.text))
  const y = title ? Math.round(title.y * portraitHeight) : portraitHeight - 254
  const actions = [
    ['Escape', async () => {
      await foregroundSimulator()
      await axe('key', '41')
    }],
    ['raw touch', () => tap(x, y)],
    ['short held touch with Simulator open', async () => {
      await foregroundSimulator()
      await axe('tap', '-x', String(x), '-y', String(y), '--hold', '0.08')
    }],
  ]
  await snap(`${file}-tip-before`)
  for (const [i, [name, action]] of actions.entries()) {
    try { await action() } catch (e) { console.error(`${name}: ${e.message}`) }
    const checkpoint = `${file}-tip-attempt-${i+1}`
    await sleep(800)
    await snap(checkpoint)
    const after = await recognize(checkpoint)
    if (after.some(row => titlePattern.test(row.text)) && !hasTour(after)) {
      await snap(`${file}-tip-cleared`)
      return name
    }
  }
  throw new Error('Safari tip still visible or screen could not be verified')
}
async function openSafari(url) {
  let last
  for (const [i, timeout] of (focusedRetry ? [25_000] : [45_000, 65_000]).entries()) {
    try {
      await run('xcrun', ['simctl', 'openurl', device.udid, url], timeout)
      return
    } catch (e) {
      last = e
      console.log(`Simulator URL dispatch attempt ${i+1} did not return`)
      if (i === 0 && !focusedRetry) await run('xcrun', ['simctl', 'launch', device.udid, 'com.apple.mobilesafari'], 45_000).catch(() => {})
      await sleep(1600)
    }
  }
  try {
    const target = new URL(url)
    if (![new URL(original).origin, loopback, 'http://localhost:8770'].includes(target.origin))
      throw new Error('Unapproved address')
    await foregroundSimulator()
    await axe('key-combo', '--modifiers', '227', '--key', '15') // Command+L in Safari
    await sleep(700)
    await snap('address-editor-check')
    const editor = await recognize('address-editor-check')
    if (!editor.some(row => /Search or enter (?:a )?(?:website|web) address|^Cancel$/i.test(row.text)))
      throw new Error('Safari address editor was not confirmed')
    await axe('type', url)
    await axe('key', '40') // Return in Safari address field; never used to submit a form.
    console.log('Dispatched Safari navigation with address field fallback')
  } catch {
    throw last
  }
}
async function open(base, path, title, label) {
  console.log(`Opening ${label} (${path})`)
  await openSafari(base + path)
  const file = `${label}-loaded`
  const rows = await waitFor(async () => {
    await snap(file)
    const rows = await recognize(file)
    return rows.some(row => title.test(row.text)) && rows
  }, `Expected visible Safari content for ${path}`, base === original ? 7 : 15)
  return closeTip(file, rows, title)
}
async function preflight(base, label, evidence) {
  evidence.tip = await open(base, journal, journalTitle, `${label}-preflight`)
  await snap(`${label}-preflight-confirmed`)
  console.log(`Safari tip: ${evidence.tip}`)
}
async function gestures(base, label, evidence) {
  await open(base, journal, journalTitle, `${label}-journal`)
  await video(`${label}-safari-gestures`, async () => {
    await snap(`${label}-portrait-before`)
    for (const [i, [from, to]] of [[624, 250], [638, 265], [620, 245]].entries()) {
      try { await swipe(from, to) } catch (e) { console.log(`Upward swipe ${i + 1}: ${e.message}`) }
      await sleep(300)
    }
    await snap(`${label}-portrait-after-down`)
    for (const [i, [from, to]] of [[250, 626], [266, 628], [252, 620]].entries()) {
      try { await swipe(from, to) } catch (e) { console.log(`Downward swipe ${i + 1}: ${e.message}`) }
      await sleep(300)
    }
    await snap(`${label}-portrait-after-up`)
    await sleep(1000)
  })
  evidence.gestures = 'three upward and three downward touches sent; compare native Safari toolbar in video'
}
// Compact Safari leaves a small domain indicator below the full address controls.
// Use visual evidence to decide whether a swipe changed the toolbar; when it does not,
// record Safari's own Hide Toolbar command and bottom-edge restore separately.
async function toolbar(base, label, evidence) {
  if (caseFilter !== 'menu-only' || label !== 'local') await open(base, journal, journalTitle, `${label}-toolbar-journal`)
  const installedHost = new URL(base).hostname
  const prefix = `${label}-toolbar`
  const addressOnFullBar = r => r.y > .912 && r.y < .953 &&
    r.text.replace(/[^a-z0-9]/gi, '').toLowerCase().includes(installedHost.replace(/[^a-z0-9]/gi,''))
  const looksFull = rows => rows.some(addressOnFullBar)
  const pageMenu = rows => rows.some(r => /Hide Distracting Items|Translate to English|Hide\s+Tool\s*bar/i.test(r.text))
  const nativeTap = (x,y) => axe('tap', '-x', String(x), '-y', String(y), '--tap-style', 'simulator')
  await video(`${label}-safari-toolbar`, async () => {
    await snap(`${prefix}-expanded`)
    for (let i = 0; i < 3; i++) {
      try { await swipe(645, 302, 193, '0.38') } catch (err) { console.log(`Toolbar swipe down ${i+1}: ${err.message}`) }
      await sleep(620)
    }
    await snap(`${prefix}-swipe-down`)
    for (let i = 0; i < 2; i++) {
      try { await swipe(338, 555, 193, '0.40') } catch (err) { console.log(`Toolbar swipe back ${i+1}: ${err.message}`) }
      await sleep(620)
    }
    await snap(`${prefix}-swipe-back`)
    const swipeDown = await recognize(`${prefix}-swipe-down`)
    const current = await recognize(`${prefix}-swipe-back`)
    evidence.swipeOCR = { fullAfterScrollDown: looksFull(swipeDown), fullAfterScrollUp: looksFull(current) }
    if (!looksFull(current)) {
      // Restore from the bottom edge, not the center of the address editor.
      await tap(Math.round(portraitWidth / 2), Math.round(portraitHeight * .977))
      await sleep(750)
    }
    await snap(`${prefix}-before-menu`)
    const before = await recognize(`${prefix}-before-menu`)
    const domain = before.find(addressOnFullBar)
    // Calibrated against the simulator screenshot: Page Menu is centered near (114, 794) on iPhone 16.
    // The next screenshot must display the menu item before it can be used.
    const y = domain ? portraitPoint(domain)[1] : Math.round(portraitHeight * .932)
    const menuX = Math.round(portraitWidth * .29)
    await nativeTap(menuX, y).catch(err => console.log(`Page menu tap: ${err.message}`))
    await sleep(850)
    await snap(`${prefix}-page-menu`)
    let options = await recognize(`${prefix}-page-menu`)
    if (!pageMenu(options)) {
      await tap(menuX, y).catch(err => console.log(`Page menu physical tap: ${err.message}`))
      await sleep(650)
      await snap(`${prefix}-page-menu-retry`)
      options = await recognize(`${prefix}-page-menu-retry`)
    }
    let hide = options.find(r => /hide\s+tool\s*bar/i.test(r.text))
    if (!hide) {
      const more = options.find(r => r.y > .35 && /^(?:more|page settings|more settings)$/i.test(r.text))
      if (more || options.some(r => /Hide Distracting Items|Translate to English/i.test(r.text))) {
        // These menu labels identify the Page Menu. The ellipsis in its bottom-right corner has no OCR label.
        const [mx, my] = more ? portraitPoint(more) : [Math.round(portraitWidth * .881), Math.round(portraitHeight * .945)]
        await nativeTap(mx, my).catch(() => tap(mx, my)); await sleep(700)
        await snap(`${prefix}-more`); options = await recognize(`${prefix}-more`)
        hide = options.find(r => /hide\s+tool\s*bar/i.test(r.text))
      }
    }
    if (!hide) throw new Error('Hide Toolbar not visible in confirmed Safari page menu; see recorded swipe evidence')
    await nativeTap(...portraitPoint(hide)).catch(() => tap(...portraitPoint(hide)))
    await sleep(1250)
    await snap(`${prefix}-hidden`)
    await nativeTap(Math.round(portraitWidth / 2), Math.round(portraitHeight * .978)).catch(() => {})
    await sleep(1250)
    await snap(`${prefix}-restored`)
    let restored = looksFull(await recognize(`${prefix}-restored`))
    if (!restored) {
      // Restore by tapping the revealed compact domain, with the height confirmed visually in output.
      await nativeTap(Math.round(portraitWidth / 2), Math.round(portraitHeight * .958)).catch(() => {})
      await sleep(1000)
      await snap(`${prefix}-restored-retry`)
      restored = looksFull(await recognize(`${prefix}-restored-retry`))
    }
    evidence.toolbar = { method: 'Safari Page Menu > Hide Toolbar; bottom-edge tap to restore (verify visually)',
      restoredFullAddressOCR: restored }
    await sleep(650)
  })
}
const keyboardTip = /Speed up your typing|sliding your finger|letters to compose a word/i
async function clearKeyboardTip(prefix) {
  await snap(`${prefix}-focus-before`)
  const rows = await recognize(`${prefix}-focus-before`)
  const button = rows.find(r => r.y > .60 && /^Continue$/i.test(r.text.trim()))
  if (!rows.some(r => keyboardTip.test(r.text)) && !button) return 'not observed'
  // The first iOS keyboard hint is distinct from the Safari bookmarks hint.
  // Tap only the recognized Continue button or the position from its recorded screenshot.
  const [x, y] = button ? portraitPoint(button) : [Math.round(portraitWidth / 2), Math.round(portraitHeight * .953)]
  for (const [i, proceed] of [() => axe('tap', '-x', String(x), '-y', String(y), '--tap-style', 'simulator'),
    () => tap(x, y), () => axe('tap', '-x', String(x), '-y', String(y), '--hold', '0.08')].entries()) {
    try { await proceed() } catch (err) { console.log(`Keyboard Continue attempt ${i+1}: ${err.message}`) }
    await sleep(950)
    const point = `${prefix}-tip-attempt-${i+1}`
    await snap(point)
    const after = await recognize(point)
    if (!after.some(r => keyboardTip.test(r.text) || (r.y > .60 && /^Continue$/i.test(r.text.trim())))) {
      await snap(`${prefix}-tip-cleared`)
      return `dismissed (attempt ${i+1})`
    }
  }
  throw new Error('The first-use iOS keyboard Continue hint was not dismissed')
}
const fields = [
  ['text', 'お名前', /山田\s*太郎/],
  ['email', 'メールアドレス', /example\s*@\s*[8B]design\.com/i],
  ['tel', '電話番号', /090\s*[-−ー]\s*1234\s*[-−ー]\s*5678/],
]
async function keyboards(base, label, evidence) {
  evidence.keyboards = {}
  const textOnly = caseFilter === 'text-keyboard'
  await open(base, contact, /^CONTACT\b|お問い合わせ|お名前|山田\s*太郎/i, `${label}-contact`)
  await video(`${label}-safari-keyboards`, async () => {
    const selected = textOnly ? fields.slice(0, 1) : ['keyboard-only','followup'].includes(caseFilter) ? fields.slice(0, 2) : fields
    for (const [kind, labelText, name] of selected) {
      try {
        // Use a public text fragment as a scroll hint; still verify the field via the screenshot.
        if (!textOnly) {
          await openSafari(`${base}${contact}#:~:text=${encodeURIComponent(labelText)}`)
          await sleep(1600)
        }
        let match
        const checkpoint = `${label}-search-${kind}`
        for (let page = 0; page < (textOnly ? 8 : 6); page++) {
          await snap(checkpoint)
          const rows = await recognize(checkpoint)
          match = rows.find(row => row.y > .13 && row.y < .84 && name.test(row.text))
          if (match) break
          if (textOnly) await snap(`${checkpoint}-${page + 1}`)
          try { await swipe(643, 360, 191, '0.40') } catch (err) { console.log(`Field ${kind} scroll retry: ${err.message}`) }
          await sleep(650)
        }
        if (!match) throw new Error(`Field ${kind} placeholder not visible in Safari screenshots`)
        console.log(`${kind}: visible placeholder ${match.text}`)
        // Only tap the matching, previously verified placeholder. Never type, press Return or submit.
        const [x, y] = portraitPoint(match)
        const prefix = `${label}-keyboard-${kind}`
        const hostText = new URL(base).hostname.replace(/[^a-z0-9]/gi, '').toLowerCase()
        const softwareKeys = rows => {
          const lower = rows.filter(r => r.y >= .65)
          const keyText = lower.map(r => r.text).join(' ').replace(/\s/g,'').toLowerCase()
          const ordinaryBottomBar = lower.some(r => r.y > .912 && r.y < .953 &&
            r.text.replace(/[^a-z0-9]/gi,'').toLowerCase().includes(hostText))
          return !ordinaryBottomBar && (/qwert|asdfg|zxcvb|123|space|[a-z]\s*@/i.test(keyText))
        }
        const touchChoices = [
          () => axe('tap', '-x', String(x), '-y', String(y + 2), '--tap-style', 'simulator'),
          () => tap(Math.round(portraitWidth * .46), y + 3),
          () => axe('tap', '-x', String(x), '-y', String(y + 5), '--hold', '0.10'),
        ]
        let tip = 'not observed'
        let keys = []
        let caption = ''
        for (const [i, action] of touchChoices.entries()) {
          try { await action() } catch (err) { console.log(`Keyboard ${kind} focus attempt ${i+1}: ${err.message}`) }
          await sleep(1200)
          caption = `${prefix}-capture-${i+1}`
          await snap(caption)
          const visible = await recognize(caption)
          if (visible.some(r => keyboardTip.test(r.text) || (r.y > .60 && /^Continue$/i.test(r.text.trim()))))
            tip = await clearKeyboardTip(prefix)
          await snap(prefix)
          keys = await recognize(prefix)
          if (softwareKeys(keys)) break
        }
        evidence.keyboards[kind] = { observedPlaceholder: match.text, screen: `${prefix}.png`, checkpoint: `${caption}.png`, iosKeyboardTip: tip,
          possibleSoftwareKeys: softwareKeys(keys), lowerScreenOCR: keys.filter(r => r.y >= .67).map(r => r.text) }
        if (!softwareKeys(keys)) process.exitCode = 1
        await sleep(900)
        if (!['followup','keyboard-only','text-keyboard'].includes(caseFilter)) {
          // A drag starting above the keyboard can dismiss it with Safari's interactive dismissal.
          await swipe(375, 710).catch(err => console.log(`Keyboard dismissal: ${err.message}`))
          await sleep(400)
        }
      } catch (err) {
        evidence.keyboards[kind] = { error: err.message }
        console.error(err.message)
        process.exitCode = 1
      } finally { await save() }
    }
  })
}
async function landscape(base, label, evidence) {
  await open(base, journal, journalTitle, `${label}-rotation`)
  await snap(`${label}-landscape-portrait-reference`)
  await video(`${label}-safari-landscape`, async () => {
    const rotate = direction => run('osascript', ['-e', 'tell application "Simulator" to activate', '-e',
      `tell application "System Events" to tell process "Simulator" to click menu item "Rotate ${direction}" of menu 1 of menu bar item "Device" of menu bar 1`], 18_000)
    let rotated = false
    try {
      await foregroundSimulator()
      await sleep(2800)
      await rotate('Left')
      rotated = true
      await sleep(2400)
      await snap(`${label}-landscape`)
      evidence.landscape = 'Rotate Left invoked; compare Safari layout in PNG and MP4'
      await sleep(2600)
    } finally {
      if (rotated) {
        await rotate('Right')
        await sleep(1500)
        await snap(`${label}-landscape-restored`)
      }
    }
  })
}

let preview
let local = loopback
let originalAvailable = true
try {
  log.xcode = await run('xcodebuild', ['-version'])
  log.axe = await run('axe', ['--version'])
  await save()
  await prepareOcr()
  await run('defaults', ['write', 'com.apple.iphonesimulator', 'ConnectHardwareKeyboard', '-bool', 'NO'])
  if (device.state !== 'Booted') await sim('boot')
  await sim('bootstatus', '-b')
  console.log(`Booted ${device.name} with ${log.xcode.replaceAll('\n', ', ')}; AXe ${log.axe}`)
  await sim('status_bar', 'override', '--time', '9:41').catch(() => {})
  await waitFor(() => axe('displays'), 'AXe cannot read Simulator display')
  if (includeLocal) {
    preview = await connectLocalPreview()
    log.cases.local = {}
    let verified = false
    for (const [index, base] of [loopback, 'http://localhost:8770'].entries()) {
      try {
        await open(base, '/__local_check', /EIGHT\s+PREVIEW\s+TEST/i, `local-connectivity-${index + 1}`)
        await open(base, journal, journalTitle, `local-render-${index + 1}`)
        local = base
        verified = true
        break
      } catch (e) {
        console.log(`Local Safari preflight ${index + 1}: ${e.message}`)
        log.cases.local[`preflight${index + 1}Error`] = e.message
      } finally { await writeFile(join(out, 'local-network.json'), JSON.stringify(preview.trace, null, 2) + '\n') }
    }
    if (!verified) {
      log.cases.local.renderPreflight = 'Local Safari did not display the actual journal title; no local recording'
      if (caseFilter !== 'menu-only') throw new Error(log.cases.local.renderPreflight)
      process.exitCode = 1
    } else {
      log.cases.local.renderPreflight = 'Safari displayed connectivity marker and actual journal title'
    }
    await save()
  }
  if (includeLocal && !['preflight','local-toolbar','menu-only'].includes(caseFilter)) {
    log.cases.original = {}
    try { await preflight(original, 'original', log.cases.original) } catch (e) {
      log.cases.original.preflightError = e.message
      originalAvailable = false
      process.exitCode = 1
    } finally { await save() }
  }
  if (caseFilter === 'local-toolbar' && !includeLocal) throw new Error('local-toolbar requires include_local=true')
  const sides = includeLocal ? (originalAvailable && caseFilter !== 'local-toolbar' ? (local ? { local, original } : { original }) : { local }) : { original }
  for (const label of Object.keys(sides)) log.cases[label] ??= {}
  const steps = ['keyboard-only','text-keyboard'].includes(caseFilter) ? { keyboards } : ['local-toolbar','toolbar-only','menu-only'].includes(caseFilter) ? { toolbar } : caseFilter === 'followup' ? { keyboards, toolbar } : caseFilter === 'preflight' ? (includeLocal ? {} : { preflight }) : { landscape, gestures, keyboards }
  for (const [step, fn] of Object.entries(steps)) {
    if (!['all', 'followup', 'local-toolbar', 'toolbar-only', 'keyboard-only', 'menu-only', 'text-keyboard'].includes(caseFilter) && step !== caseFilter) continue
    for (const [label, base] of Object.entries(sides)) {
      if (caseFilter === 'followup' && step === 'keyboards' && label !== 'original') continue
      const evidence = log.cases[label]
      try { console.log(`Start ${label} ${step}`); await fn(base, label, evidence) }
      catch (e) { evidence[`${step}Error`] = e.message; console.error(e.message); process.exitCode = 1 }
      finally { await save() }
    }
  }
} catch (e) {
  log.setupError = e.message
  await save()
  throw e
} finally {
  if (preview) {
    preview.server.close()
    preview.server.closeAllConnections()
    await writeFile(join(out, 'local-network.json'), JSON.stringify(preview.trace, null, 2) + '\n')
  }
}
