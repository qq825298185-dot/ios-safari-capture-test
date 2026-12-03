import { createWriteStream, readFileSync } from 'node:fs'
import { mkdir, writeFile, stat } from 'node:fs/promises'
import { spawn, execFile } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { resolve, join } from 'node:path'

const out = resolve('evidence/ios-simulator')
const original = 'https://eightdesign.co.jp'
const local = 'http://127.0.0.1:8770'
const journal = '/eight-journal'
const contact = '/contact/for-all'
const pinnedRuntime = process.env.IOS_SIMULATOR_RUNTIME
const caseFilter = process.env.CAPTURE_CASE || 'all'

function chooseDevice(devices) {
  const runtimes = Object.keys(devices).filter(key =>
    key.startsWith('com.apple.CoreSimulator.SimRuntime.iOS-') &&
    (!pinnedRuntime || key === pinnedRuntime)).sort((a, b) =>
    b.localeCompare(a, undefined, { numeric: true }))
  for (const runtime of runtimes) {
    const device = devices[runtime].find(d => d.isAvailable && d.name === 'iPhone 16')
    if (device) return { ...device, runtime }
  }
  throw new Error(`No available iPhone 16 Simulator for ${pinnedRuntime || 'an installed runtime'}`)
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
const swipe = (from, to) => axe('swipe', '--start-x', '8', '--start-y', String(from), '--end-x', '8', '--end-y', String(to), '--duration', '0.23')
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
const portraitPoint = row => [Math.round(row.x * 393), Math.round(row.y * 852)]
const journalTitle = /EIGHT\s*JOURNAL|^JOURNAL$|お知らせ\s*一覧/i
const tourText = /View Bookmarks|Share Menu|Open Tabs|You can now view these items/i
const hasTour = rows => rows.some(row => tourText.test(row.text))
async function foregroundSimulator() {
  const app = join(process.env.DEVELOPER_DIR, 'Applications/Simulator.app')
  await run('open', ['-a', app, '--args', '-CurrentDeviceUDID', device.udid], 35_000)
  await sleep(1800)
}
async function closeTip(file, rows) {
  if (!hasTour(rows)) return 'not observed'
  // This point was read from the first-launch Safari tip on iPhone 16 / iOS 26.2.
  // Plain automatic AXe tap translated through hit testing and failed in both prior runs.
  const actions = [
    ['raw touch', () => tap(356, 598)],
    ['short held touch', () => axe('tap', '-x', '356', '-y', '598', '--hold', '0.08')],
    ['Escape', () => axe('key', '41')],
  ]
  await snap(`${file}-tip-before`)
  for (const [i, [name, action]] of actions.entries()) {
    try { await action() } catch (e) { console.error(`${name}: ${e.message}`) }
    const checkpoint = `${file}-tip-attempt-${i+1}`
    await sleep(800)
    await snap(checkpoint)
    const after = await recognize(checkpoint)
    if (after.some(row => journalTitle.test(row.text) || /CONTACT\b|お問い合わせ/i.test(row.text)) &&
        !hasTour(after)) {
      await snap(`${file}-tip-cleared`)
      return name
    }
  }
  throw new Error('Safari tip still visible or screen could not be verified')
}
async function open(base, path, title, label) {
  console.log(`Opening ${label} (${path})`)
  await sim('openurl', base + path)
  const file = `${label}-loaded`
  const rows = await waitFor(async () => {
    await snap(file)
    const rows = await recognize(file)
    return rows.some(row => title.test(row.text)) && rows
  }, `Expected visible Safari content for ${path}`, 7)
  return closeTip(file, rows)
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
    for (let i = 0; i < 3; i++) { await swipe(624, 250); await sleep(300) }
    await snap(`${label}-portrait-after-down`)
    for (let i = 0; i < 3; i++) { await swipe(250, 624); await sleep(300) }
    await snap(`${label}-portrait-after-up`)
    await sleep(1000)
  })
  evidence.gestures = 'three upward and three downward touches sent; compare native Safari toolbar in video'
}
const fields = [
  ['text', 'お名前', /山田\s*太郎/],
  ['email', 'メールアドレス', /example\s*@\s*[8B]design\.com/i],
  ['tel', '電話番号', /090\s*[-−ー]\s*1234\s*[-−ー]\s*5678/],
]
async function keyboards(base, label, evidence) {
  evidence.keyboards = {}
  await open(base, contact, /^CONTACT\b|お問い合わせ/i, `${label}-contact`)
  await video(`${label}-safari-keyboards`, async () => {
    for (const [kind, labelText, name] of fields) {
      try {
        // Use a public text fragment as a scroll hint; still verify the field via the screenshot.
        await sim('openurl', `${base}${contact}#:~:text=${encodeURIComponent(labelText)}`)
        await sleep(1600)
        let match
        const checkpoint = `${label}-search-${kind}`
        for (let page = 0; page < 6; page++) {
          await snap(checkpoint)
          const rows = await recognize(checkpoint)
          match = rows.find(row => row.y > .16 && row.y < .84 && name.test(row.text))
          if (match) break
          await swipe(650, 315)
          await sleep(220)
        }
        if (!match) throw new Error(`Field ${kind} placeholder not visible in Safari screenshots`)
        console.log(`${kind}: visible placeholder ${match.text}`)
        // Only tap the matching, previously verified placeholder. Never type, press Return or submit.
        await tap(...portraitPoint(match))
        await sleep(950)
        await snap(`${label}-keyboard-${kind}`)
        evidence.keyboards[kind] = { observedPlaceholder: match.text, screen: `${label}-keyboard-${kind}.png` }
        await sleep(900)
        // A drag starting above the keyboard can dismiss it with Safari's interactive dismissal.
        await swipe(375, 710)
        await sleep(400)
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
  await video(`${label}-safari-landscape`, async () => {
    // AXe rotate supports Duo and physical devices. Use Simulator.app's rotation shortcut for iPhone 16.
    await run('open', ['-a', join(process.env.DEVELOPER_DIR, 'Applications/Simulator.app'), '--args', '-CurrentDeviceUDID', device.udid])
    await sleep(3000)
    await run('osascript', ['-e', 'tell application "Simulator" to activate', '-e',
      'tell application "System Events" to tell process "Simulator" to click menu item "Rotate Left" of menu 1 of menu bar item "Device" of menu bar 1'], 12_000)
    await sleep(2000)
    const display = await axe('displays')
    await snap(`${label}-landscape`)
    if (!/landscape/i.test(display)) throw new Error(`Landscape not reported by the Simulator: ${display}`)
    evidence.landscape = display
  })
}

let preview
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
  await foregroundSimulator()
  await waitFor(() => axe('displays'), 'AXe cannot read Simulator display')
  if (process.env.INCLUDE_LOCAL === 'true') {
    preview = processToFile('python3', ['-X', 'utf8', 'serve.py', '--port', '8770'], 'preview.log')
    await waitFor(async () => (await fetch(local + journal, { signal: AbortSignal.timeout(2500) })).ok, 'Local preview unavailable')
  }
  for (const [label, base] of Object.entries(process.env.INCLUDE_LOCAL === 'true' ? { original, local } : { original })) {
    const evidence = log.cases[label] = {}
    const steps = caseFilter === 'preflight' ? { preflight } : { gestures, keyboards, landscape }
    for (const [step, fn] of Object.entries(steps)) {
      if (caseFilter !== 'all' && step !== caseFilter) continue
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
  preview?.p.kill()
}
