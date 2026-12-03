import { createWriteStream, readFileSync } from 'node:fs'
import { mkdir, writeFile, stat } from 'node:fs/promises'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { resolve, join } from 'node:path'

const out = resolve('evidence/ios-simulator')
const journal = '/eight-journal'
const contact = '/contact/for-all'
const original = 'https://eightdesign.co.jp'
const local = 'http://127.0.0.1:8770'
const externalAppiumPort = process.env.APPIUM_SERVER_PORT
const port = externalAppiumPort || '4723'
const useLocal = process.env.INCLUDE_LOCAL === 'true'
const pinnedRuntime = process.env.IOS_SIMULATOR_RUNTIME

function chooseDevice(devices) {
  const runtimes = Object.keys(devices).filter(key =>
    key.startsWith('com.apple.CoreSimulator.SimRuntime.iOS-') &&
    (!pinnedRuntime || key === pinnedRuntime)).sort((a, b) =>
    b.localeCompare(a, undefined, { numeric: true }))
  for (const runtime of runtimes) {
    const device = devices[runtime].find(d => d.isAvailable && d.name === 'iPhone 16')
    if (device) return { ...device, runtime }
  }
  throw new Error(`No available iPhone 16 Simulator for ${pinnedRuntime || 'an installed iOS runtime'}`)
}

// This mode checks the selection logic without trying to run Apple software on Windows.
if (process.argv.includes('--select-device')) {
  const data = JSON.parse(readFileSync(0, 'utf8'))
  console.log(JSON.stringify(chooseDevice(data.devices)))
  process.exit(0)
}
if (process.platform !== 'darwin') throw new Error('Run on macOS with Xcode Simulator')

await mkdir(out, { recursive: true })
const run = (bin, args, timeout = 180_000) =>
  execFileSync(bin, args, { timeout, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
const xcrun = (...args) => run('xcrun', args)
const info = JSON.parse(xcrun('simctl', 'list', 'devices', 'available', '--json'))
const device = chooseDevice(info.devices)
const platformVersion = device.runtime.split('.iOS-')[1].replaceAll('-', '.')
const deviceCall = (action, ...args) => xcrun('simctl', action, device.udid, ...args)
const log = { environment: 'Apple iOS Simulator; not a physical iPhone',
  runtime: device.runtime, device: device.name, xcode: run('xcodebuild', ['-version']).trim(), cases: {} }
const saveLog = () => writeFile(join(out, 'result.json'), JSON.stringify(log, null, 2) + '\n')
await saveLog()
console.log(`Booting ${device.name} on iOS ${platformVersion} using ${log.xcode.replaceAll('\n', ', ')}`)
if (device.state !== 'Booted') deviceCall('boot')
deviceCall('bootstatus', '-b')
deviceCall('status_bar', 'override', '--time', '9:41')
console.log('Simulator boot completed')

function start(bin, args, logName) {
  const p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  const file = createWriteStream(join(out, logName))
  p.stdout.pipe(file, { end: false })
  p.stderr.pipe(file, { end: false })
  p.on('error', err => file.write(`${err}\n`))
  p.on('close', () => file.end())
  return p
}
async function until(f, message, timeout = 35_000) {
  const stop = Date.now() + timeout
  let cause
  while (Date.now() < stop) {
    try { const v = await f(); if (v) return v } catch (err) { cause = err }
    await sleep(500)
  }
  throw new Error(message, { cause })
}

const appium = externalAppiumPort ? undefined
  : start('appium', ['server', '--address', '127.0.0.1', '--port', port], 'appium.log')
let sid
let preview
async function api(path, verb = 'GET', body, timeout = 40_000) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: verb, headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeout),
  })
  const payload = await res.json()
  if (!res.ok || payload.value?.error) {
    const e = new Error(`${verb} ${path}: ${payload.value?.message || res.status}`)
    e.protocol = payload.value?.error
    throw e
  }
  return payload.value
}
const wd = (path, ...args) => api(`/session/${sid}${path}`, ...args)
const send = (path, body) => wd(path, 'POST', body)
const context = name => send('/context', { name })
const js = (script, args = []) => send('/execute/sync', { script, args })
const screenshot = file => xcrun('simctl', 'io', device.udid, 'screenshot', file)
const elementKey = 'element-6066-11e4-a52e-4f735466cecf'

async function webPage(url, selector) {
  const want = new URL(url)
  await until(async () => {
    await context('NATIVE_APP')
    const names = await wd('/contexts')
    for (const name of names.filter(n => typeof n === 'string' && n.startsWith('WEBVIEW'))) {
      await context(name)
      const state = await js(`return { origin:location.origin,path:location.pathname,
        ready:document.readyState, found:!!document.querySelector(arguments[0]) }`, [selector])
      if (state.origin === want.origin && state.path === want.pathname &&
          state.ready === 'complete' && state.found) return true
    }
    return false
  }, `Safari did not reach ${want.host}${want.pathname}`, 75_000)
}

async function touch(x, startY, endY, ms = 260) {
  await send('/actions', { actions: [{ type: 'pointer', id: 'finger', parameters: { pointerType: 'touch' },
    actions: [
      { type: 'pointerMove', duration: 0, x, y: startY, origin: 'viewport' },
      { type: 'pointerDown', button: 0 }, { type: 'pause', duration: 80 },
      { type: 'pointerMove', duration: ms, x, y: endY, origin: 'viewport' },
      { type: 'pointerUp', button: 0 },
    ] }] })
}
async function dismissSafariTour(rect) {
  const tree = await wd('/source')
  if (!String(tree).includes('View Bookmarks, Share Menu, and Open Tabs')) return
  const close = await send('/element', {
    using: '-ios predicate string',
    value: '(type == "XCUIElementTypeButton") AND (name == "Close" OR name == "Dismiss") AND visible == 1',
  }).catch(() => null)
  if (close) {
    await send(`/element/${close[elementKey]}/click`, {})
  } else {
    // XCUITest does not always expose the button for this Safari tip.
    // These normalized coordinates match the tip close button on the pinned
    // iPhone 16 in portrait, after confirming that its text is present.
    const x = Math.round(rect.width * .905)
    const y = Math.round(rect.height * .702)
    await touch(x, y, y, 40)
  }
  await sleep(500)
  if (String(await wd('/source')).includes('View Bookmarks, Share Menu, and Open Tabs')) {
    throw new Error('Safari first-launch tip still obscures the page')
  }
}
async function video(name, perform) {
  const file = join(out, `${name}.mp4`)
  const recorder = start('xcrun', ['simctl', 'io', device.udid, 'recordVideo', '--codec=h264', file], `${name}.log`)
  const finished = once(recorder, 'close')
  try {
    await sleep(850)
    await perform()
  } finally {
    recorder.kill('SIGINT')
    await finished
  }
  if ((await stat(file)).size < 4096) throw new Error(`Video too small: ${name}`)
}

async function journalVideo(label, base, evidence) {
  const url = base + journal
  deviceCall('openurl', url)
  await webPage(url, 'h1')
  await context('NATIVE_APP')
  const rect = await wd('/window/rect')
  if (rect.width >= rect.height) throw new Error('Expected portrait before swipes')
  await dismissSafariTour(rect)
  const x = Math.round(rect.width * 0.48)
  const hi = Math.round(rect.height * 0.28)
  const lo = Math.round(rect.height * 0.73)
  const snap = name => screenshot(join(out, `${label}-${name}.png`))
  await video(`${label}-safari-gestures`, async () => {
    snap('portrait-before')
    for (let i = 0; i < 3; i++) {
      await touch(x, lo, hi)
      await sleep(350)
    }
    snap('portrait-after-down')
    for (let i = 0; i < 3; i++) {
      await touch(x, hi, lo)
      await sleep(300)
    }
    snap('portrait-after-up')
    await send('/orientation', { orientation: 'LANDSCAPE' })
    evidence.orientation = await wd('/orientation')
    if (evidence.orientation !== 'LANDSCAPE') throw new Error('Landscape not reported by XCUITest')
    await sleep(900)
    snap('landscape')
    await send('/orientation', { orientation: 'PORTRAIT' })
  })
}

async function contactVideo(label, base, evidence) {
  evidence.keyboards = {}
  const url = base + contact
  await video(`${label}-safari-keyboards`, async () => {
    for (const kind of ['text', 'email', 'tel']) {
      // Reload the form between fields. Never type personal data, click Submit,
      // or press Return. This run records the native keyboard on focus only.
      deviceCall('openurl', url)
      const selector = `form input[type="${kind}"]`
      await webPage(url, selector)
      await js(`document.querySelector(arguments[0]).scrollIntoView({block:'center'})`, [selector])
      const el = await send('/element', { using: 'css selector', value: selector })
      await send(`/element/${el[elementKey]}/click`, {})
      const details = await js(`const e=document.activeElement;
        return {type:e?.type, name:e?.name, inputMode:e?.inputMode};`)
      if (details.type !== kind) throw new Error(`Expected ${kind} field to be focused`)
      await context('NATIVE_APP')
      await until(() => send('/element', { using: 'class name', value: 'XCUIElementTypeKeyboard' }),
        `No native software keyboard for ${kind}`, 8_000)
      screenshot(join(out, `${label}-keyboard-${kind}.png`))
      evidence.keyboards[kind] = details
      await sleep(1100)
    }
  })
}

try {
  if (useLocal) {
    preview = start('python3', ['-X', 'utf8', 'serve.py', '--port', '8770'], 'preview.log')
    await until(async () => (await fetch(local + journal, { signal: AbortSignal.timeout(2500) })).ok, 'Preview not listening')
  }
  await until(async () => (await api('/status', 'GET', undefined, 2500)).ready, 'Appium not ready')
  // Capture proof that the Simulator displayed Safari even if WebDriverAgent cannot start.
  // This PNG is only a startup check; the two videos still require interaction.
  deviceCall('openurl', original + journal)
  await sleep(3500)
  screenshot(join(out, 'original-safari-startup.png'))
  console.log('Opening XCUITest session')
  const session = await api('/session', 'POST', { capabilities: { alwaysMatch: {
    platformName: 'iOS', 'appium:platformVersion': platformVersion,
    'appium:automationName': 'XCUITest', 'appium:udid': device.udid,
    'appium:isHeadless': true, 'appium:simulatorStartupTimeout': 240_000,
    'appium:bundleId': 'com.apple.mobilesafari', 'appium:noReset': true,
    'appium:includeSafariInWebviews': true, 'appium:forceSimulatorSoftwareKeyboardPresence': true,
    'appium:connectHardwareKeyboard': false, 'appium:newCommandTimeout': 150,
    'appium:webviewConnectTimeout': 15_000,
    'appium:showXcodeLog': true, 'appium:wdaLaunchTimeout': 150_000,
    'appium:wdaStartupRetries': 1,
  } } }, 260_000)
  sid = session.sessionId
  if (!sid) throw new Error('Appium did not report a session ID')
  console.log('XCUITest ready')
  for (const [label, base] of Object.entries(useLocal ? { original, local } : { original })) {
    const evidence = log.cases[label] = {}
    for (const [step, fn] of Object.entries({ gestures: journalVideo, keyboards: contactVideo })) {
      try {
        await context('NATIVE_APP')
        await send('/orientation', { orientation: 'PORTRAIT' })
        await fn(label, base, evidence)
      } catch (err) {
        evidence[`${step}Error`] = `${err.message}${err.cause ? `; ${err.cause.message}` : ''}`
        console.error(`${label} ${step}: ${evidence[`${step}Error`]}`)
        process.exitCode = 1
      } finally {
        await saveLog()
      }
    }
  }
} catch (err) {
  log.setupError = `${err.message}${err.cause ? `; ${err.cause.message}` : ''}`
  await saveLog()
  throw err
} finally {
  if (sid) await wd('', 'DELETE', undefined, 12_000).catch(() => {})
  preview?.kill()
  appium?.kill()
}
