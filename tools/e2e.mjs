#!/usr/bin/env node
/**
 * End-to-end check of both MVP promises and the security model behind them.
 *
 * The guarantees in SECURITY.md are claims about browser behaviour, so they are
 * checked in a browser rather than reasoned about. It drives a real Chrome:
 * publishes `example-site/`, opens it through the normal fragment route, and
 * inspects what the site is allowed to do.
 *
 *   npm install puppeteer-core        # the only dependency, and only for this
 *   node tools/e2e.mjs [--headful] [--chrome /path/to/chrome]
 *
 * Nothing in the gate itself needs this: it is a static bundle with no build
 * step and no dependencies to install.
 */

import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const flag = name => args.includes(name)
const option = (name, fallback) => {
  const i = args.indexOf(name)
  return i === -1 ? fallback : args[i + 1]
}

const CHROME = option('--chrome', process.env.CHROME ?? '/usr/bin/google-chrome')
const SITE = 'example-site'
const SITE_FILES = ['index.html', 'about.html', 'probe.js', 'css/site.css', 'css/leaf.svg']
/** Sites the link checks point at; nobody seeds them, and nobody needs to. */
const OTHER_SITE = 'd'.repeat(40)
const VIA_GATE = 'e'.repeat(40)

/** A .zip whose trailing comment contains the end-of-directory signature. */
const COMMENTED_ZIP = 'UEsDBBQAAAAIABqSLV25AlbGEgAAABIAAAAKAAAAaW5kZXguaHRtbLPJMLRzzs/NTc0rSU2x0QfyAFBLAQIUAxQAAAAIABqSLV25AlbGEgAAABIAAAAKAAAAAAAAAAAAAACAAQAAAABpbmRleC5odG1sUEsFBgAAAAABAAEAOAAAADoAAAAiAFBLBQYAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='

/** A .zip carrying two entries at the same path, with different contents. */
const DUPLICATE_PATHS = 'UEsDBBQAAAAIABqSLV2DkPvYDgAAAA4AAAAKAAAAaW5kZXguaHRtbLPJMLQrKMrMzbfRB7IAUEsDBBQAAAAIABqSLV2hhW+pEAAAABAAAAAKAAAAaW5kZXguaHRtbLPJMLQrTk3Oz0vJt9EHsgFQSwECFAMUAAAACAAaki1dg5D72A4AAAAOAAAACgAAAAAAAAAAAAAAgAEAAAAAaW5kZXguaHRtbFBLAQIUAxQAAAAIABqSLV2hhW+pEAAAABAAAAAKAAAAAAAAAAAAAACAATYAAABpbmRleC5odG1sUEsFBgAAAAACAAIAcAAAAG4AAAAAAA=='

/**
 * Archives that must be refused, with the reason each must be refused for.
 *
 * These are the security boundary of the archive reader, and until this table
 * existed the browser check exercised exactly one valid archive: every refusal
 * below could have been deleted and the suite would still have passed.
 */
const REFUSED_ARCHIVES = [
  { name: 'TRAVERSAL', file: 'traversal.zip', because: 'points outside the archive', base64: 'UEsDBBQAAAAIAAOULV1b+fQWBgAAAAQAAAAQAAAALi4vLi4vZXRjL3Bhc3N3ZCvKzy8BAFBLAQIUAxQAAAAIAAOULV1b+fQWBgAAAAQAAAAQAAAAAAAAAAAAAACAAQAAAAAuLi8uLi9ldGMvcGFzc3dkUEsFBgAAAAABAAEAPgAAADQAAAAAAA==' },
  { name: 'ABSOLUTE', file: 'absolute.zip', because: 'is an absolute path', base64: 'UEsDBBQAAAAIAAOULV2DFtyMAwAAAAEAAAALAAAAL2V0Yy9zaGFkb3erAABQSwECFAMUAAAACAADlC1dgxbcjAMAAAABAAAACwAAAAAAAAAAAAAAgAEAAAAAL2V0Yy9zaGFkb3dQSwUGAAAAAAEAAQA5AAAALAAAAAAA' },
  { name: 'BACKSLASH', file: 'backslash.zip', because: 'uses backslashes', base64: 'UEsDBBQAAAAIAAOULV1ZcYfiCAAAAAYAAAANAAAAY3NzXHN0eWxlLmNzc0vKT6msrgUAUEsBAhQDFAAAAAgAA5QtXVlxh+IIAAAABgAAAA0AAAAAAAAAAAAAAIABAAAAAGNzc1xzdHlsZS5jc3NQSwUGAAAAAAEAAQA7AAAAMwAAAAAA' },
  { name: 'SYMLINK', file: 'symlink.zip', because: 'is a symbolic link', base64: 'UEsDBBQAAAAAAAAAIQBjGzOSDAAAAAwAAAAJAAAAbGluay5odG1sLi4vLi4vc2VjcmV0UEsBAhQDFAAAAAAAAAAhAGMbM5IMAAAADAAAAAkAAAAAAAAAAAAAAP+hAAAAAGxpbmsuaHRtbFBLBQYAAAAAAQABADcAAAAzAAAAAAA=' },
  { name: 'ENCRYPTED', file: 'encrypted.zip', because: 'is encrypted', base64: 'UEsDBBQAAAAIAAOULV1SQcz9CgAAAAoAAAAKAAAAaW5kZXguaHRtbLPJMLSrsNEHkgBQSwECFAMUAAEACAADlC1dUkHM/QoAAAAKAAAACgAAAAAAAAAAAAAAgAEAAAAAaW5kZXguaHRtbFBLBQYAAAAAAQABADgAAAAyAAAAAAA=' },
  { name: 'CORRUPT', file: 'corrupt.zip', because: 'could not be decompressed', base64: 'UEsDBBQAAAAIAAOULV1khh0oGgAAABkAAAAKAAAAaW5kZXguaHRtbEzJMLRLTEpOSU1Lz8jMys7JzcsvsNEHCgIAUEsBAhQDFAAAAAgAA5QtXWSGHSgaAAAAGQAAAAoAAAAAAAAAAAAAAIABAAAAAGluZGV4Lmh0bWxQSwUGAAAAAAEAAQA4AAAAQgAAAAAA' },
  { name: 'UNKNOWN_METHOD', file: 'unknown-method.zip', because: 'compression method Spore does not read', base64: 'UEsDBBQAAAAJAAOULV1SQcz9CgAAAAoAAAAKAAAAaW5kZXguaHRtbLPJMLSrsNEHkgBQSwECFAMUAAAACQADlC1dUkHM/QoAAAAKAAAACgAAAAAAAAAAAAAAgAEAAAAAaW5kZXguaHRtbFBLBQYAAAAAAQABADgAAAAyAAAAAAA=' },
  { name: 'NOT_UTF8', file: 'not-utf8.zip', because: 'not UTF-8', base64: 'UEsDBBQAAAgIAPGYLV1SQcz9CgAAAAoAAAALAAAAaW5kZXj/Lmh0bWyzyTC0q7DRB5IAUEsBAhQDFAAACAgA8ZgtXVJBzP0KAAAACgAAAAsAAAAAAAAAAAAAAIABAAAAAGluZGV4/y5odG1sUEsFBgAAAAABAAEAOQAAADMAAAAAAA==' },
  { name: 'NOT_A_ZIP', file: 'not-a-zip.zip', because: 'not a zip archive', base64: 'PGh0bWw+bm90IGFuIGFyY2hpdmUgYXQgYWxsPC9odG1sPg==' },
  { name: 'DOT_SEGMENT', file: 'dot-segment.zip', because: 'is not a plain path', base64: 'UEsDBBQAAAAIAFKYLV1SQcz9CgAAAAoAAAARAAAAc2l0ZS8uL2luZGV4Lmh0bWyzyTC0q7DRB5IAUEsBAhQDFAAAAAgAUpgtXVJBzP0KAAAACgAAABEAAAAAAAAAAAAAAIABAAAAAHNpdGUvLi9pbmRleC5odG1sUEsFBgAAAAABAAEAPwAAADkAAAAAAA==' },
  { name: 'EMPTY_SEGMENT', file: 'empty-segment.zip', because: 'is not a plain path', base64: 'UEsDBBQAAAAIAFKYLV1SQcz9CgAAAAoAAAAQAAAAc2l0ZS8vaW5kZXguaHRtbLPJMLSrsNEHkgBQSwECFAMUAAAACABSmC1dUkHM/QoAAAAKAAAAEAAAAAAAAAAAAAAAgAEAAAAAc2l0ZS8vaW5kZXguaHRtbFBLBQYAAAAAAQABAD4AAAA4AAAAAAA=' },
  { name: 'LEGACY_NAME', file: 'legacy-name.zip', because: 'legacy character set', base64: 'UEsDBBQAAAAIAFKYLV1SQcz9CgAAAAoAAAAMAAAAaW5kZXjDqS5odG1ss8kwtKuw0QeSAFBLAQIUAxQAAAAIAFKYLV1SQcz9CgAAAAoAAAAMAAAAAAAAAAAAAACAAQAAAABpbmRleMOpLmh0bWxQSwUGAAAAAAEAAQA6AAAANAAAAAAA' },
  { name: 'C1_CONTROL', file: 'c1-control.zip', because: 'control characters', base64: 'UEsDBBQAAAgIAGWYLV1SQcz9CgAAAAoAAAAMAAAAaW5kZXjCny5odG1ss8kwtKuw0QeSAFBLAQIUAxQAAAgIAGWYLV1SQcz9CgAAAAoAAAAMAAAAAAAAAAAAAACAAQAAAABpbmRleMKfLmh0bWxQSwUGAAAAAAEAAQA6AAAANAAAAAAA' },
  { name: 'TRUNCATED_INDEX', file: 'truncated-index.zip', because: 'index is truncated', base64: 'UEsDBBQAAAAIAFKYLV1SQcz9CgAAAAoAAAAKAAAAaW5kZXguaHRtbLPJMLSrsNEHkgBQSwECFAMUAAAACABSmC1dUkHM/QoAAAAKAAAA9AEAAAAAAAAAAAAAgAEAAAAAaW5kZXguaHRtbFBLBQYAAAAAAQABADgAAAAyAAAAAAA=' },
  { name: 'TRAILING_DOT', file: 'trailing-dot.zip', because: 'is not a plain path', base64: 'UEsDBBQAAAAIAPebLV2DFtyMAwAAAAEAAAAGAAAAc2l0ZS8uqwAAUEsBAhQDFAAAAAgA95stXYMW3IwDAAAAAQAAAAYAAAAAAAAAAAAAAIABAAAAAHNpdGUvLlBLBQYAAAAAAQABADQAAAAnAAAAAAA=' },
  { name: 'ZIP64', file: 'zip64.zip', because: 'zip64 format', base64: 'UEsDBBQAAAAIALdrL11SQcz9CgAAAAoAAAAKAAAAaW5kZXguaHRtbLPJMLSrsNEHkgBQSwECFAMUAAAACAC3ay9dUkHM/QoAAAAKAAAACgAAAAAAAAAAAAAAgAEAAAAAaW5kZXguaHRtbFBLBQYAAAAAAQABADgAAAD/////AAA=' },
  { name: 'DRIVE_LETTER', file: 'drive-letter.zip', because: 'names a drive', base64: 'UEsDBBQAAAAIALdrL11SQcz9CgAAAAoAAAANAAAAQzovaW5kZXguaHRtbLPJMLSrsNEHkgBQSwECFAMUAAAACAC3ay9dUkHM/QoAAAAKAAAADQAAAAAAAAAAAAAAgAEAAAAAQzovaW5kZXguaHRtbFBLBQYAAAAAAQABADsAAAA1AAAAAAA=' },
  { name: 'EXPANSION_BOMB', file: 'expansion-bomb.zip', because: 'expand more than 2000-fold', base64: 'UEsDBBQAAAAIAARxL12PXQ5eBgAAAGQAAAAKAAAAaW5kZXguaHRtbKuooD0AAFBLAQIUAxQAAAAIAARxL12PXQ5eBgAAAAAoa+4KAAAAAAAAAAAAAACAAQAAAABpbmRleC5odG1sUEsFBgAAAAABAAEAOAAAAC4AAAAAAA==' },
  { name: 'TOO_MUCH_TO_HOLD', file: 'too-much-to-hold.zip', because: 'more than 256 MB of compressed files', base64: 'UEsDBBQAAAAIAARxL12AFwsGCwAAAOgDAAAHAAAAcDAuaHRtbGNgGAWjYBQMdwAAUEsDBBQAAAAIAARxL12AFwsGCwAAAOgDAAAHAAAAcDEuaHRtbGNgGAWjYBQMdwAAUEsDBBQAAAAIAARxL12AFwsGCwAAAOgDAAAHAAAAcDIuaHRtbGNgGAWjYBQMdwAAUEsDBBQAAAAIAARxL12AFwsGCwAAAOgDAAAHAAAAcDMuaHRtbGNgGAWjYBQMdwAAUEsBAhQDFAAAAAgABHEvXYAXCwZAQg8AgEpdBQcAAAAAAAAAAAAAAIABAAAAAHAwLmh0bWxQSwECFAMUAAAACAAEcS9dgBcLBkBCDwCASl0FBwAAAAAAAAAAAAAAgAEwAAAAcDEuaHRtbFBLAQIUAxQAAAAIAARxL12AFwsGQEIPAIBKXQUHAAAAAAAAAAAAAACAAWAAAABwMi5odG1sUEsBAhQDFAAAAAgABHEvXYAXCwZAQg8AgEpdBQcAAAAAAAAAAAAAAIABkAAAAHAzLmh0bWxQSwUGAAAAAAQABADUAAAAwAAAAAAA' },
  { name: 'PREFIXED', file: 'prefixed.zip', because: 'something in front of its index', base64: 'TVoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABQSwMEFAAAAAgAUZwvXVJBzP0KAAAACgAAAAoAAABpbmRleC5odG1ss8kwtKuw0QeSAFBLAQIUAxQAAAAIAFGcL11SQcz9CgAAAAoAAAAKAAAAAAAAAAAAAACAAQAAAABpbmRleC5odG1sUEsFBgAAAAABAAEAOAAAADIAAAAAAA==' }
]

/**
 * A .zip whose central directory lists `nested/index.html` before `index.html`.
 *
 * Readers open the shallowest page; signing used to take the first one it found
 * in array order, which an archive chooses.
 */
const ORDERED_ZIP = 'UEsDBBQAAAAIAPCVLV1qlh8DKAAAADMAAAARAAAAbmVzdGVkL2luZGV4Lmh0bWyzUUzJTy6pLEhVyCjJzbGzKcksyUm1y0stLklNsdGH8GwyDOEiQCYAUEsDBBQAAAAIAPCVLV20QKIBKwAAADUAAAAKAAAAaW5kZXguaHRtbLNRTMlPLqksSFXIKMnNsbMpySzJSbUrzkjMyckvt9GHcG0yDO2CYUJANgBQSwECFAMUAAAACADwlS1dapYfAygAAAAzAAAAEQAAAAAAAAAAAAAAgAEAAAAAbmVzdGVkL2luZGV4Lmh0bWxQSwECFAMUAAAACADwlS1dtECiASsAAAA1AAAACgAAAAAAAAAAAAAAgAFXAAAAaW5kZXguaHRtbFBLBQYAAAAAAgACAHcAAACqAAAAAAA='

/**
 * What macOS's own "Compress" produces: the folder, and `__MACOSX/` beside it.
 *
 * Two top levels, and the second one is not part of the site. Signing hashed it
 * anyway while verification never looked there, so an ordinary Mac-made archive
 * published a site that accused itself of having been altered.
 */
const MAC_STYLE_ZIP = 'UEsDBBQAAAAIAPebLV1MPnfMXAAAAGsAAAAPAAAAc2l0ZS9pbmRleC5odG1sLYsxDoMwEAS/4riHiC7F4R/wCMssOsSZIN+m4PcBJdWMRhp5zO/C80BQVktSwRyK5ubgGD9culdMwpWGVHOR50/F1n0LDTZG52lwBRiDNiz/0hf369QhTfd28QtQSwMEFAAAAAgA95stXRfKoaoXAAAAFQAAAA4AAABzaXRlL3N0eWxlLmNzc8swrE7Oz8kvsipKT9Kw1LE00LHUrAUAUEsDBBQAAAAIAPebLV1SI2NAFgAAABYAAAAaAAAAX19NQUNPU1gvc2l0ZS8uX2luZGV4Lmh0bWwrSi3OLy1KTlVIyy/KVsjLzytOBSIAUEsBAhQDFAAAAAgA95stXUw+d8xcAAAAawAAAA8AAAAAAAAAAAAAAIABAAAAAHNpdGUvaW5kZXguaHRtbFBLAQIUAxQAAAAIAPebLV0XyqGqFwAAABUAAAAOAAAAAAAAAAAAAACAAYkAAABzaXRlL3N0eWxlLmNzc1BLAQIUAxQAAAAIAPebLV1SI2NAFgAAABYAAAAaAAAAAAAAAAAAAACAAcwAAABfX01BQ09TWC9zaXRlLy5faW5kZXguaHRtbFBLBQYAAAAAAwADAMEAAAAaAQAAAAA='

/** A .zip of a two-file site, for the picker check far below. */
const ZIPPED_SITE = 'UEsDBBQAAAAIABuKLV3689fJZgAAAHcAAAAWAAAAemlwcGVkLXNpdGUvaW5kZXguaHRtbCWMQQ7CMAwEvxJ8h4obBye/4AFRupWjuiWKzaG8vgFuMyPt8mV+FT8agvimiTd4DkVyN3ikty/XByX26or0qa1h5ulvrHVfQ4dGMj8UJoBTkI4lUjGbfvU2aBzIPT33lsv63Q85AVBLAwQUAAAACAAbii1dy2v6BhkAAAAXAAAAGQAAAHppcHBlZC1zaXRlL2Nzcy9zdHlsZS5jc3PLMKxOzs/JL7IqSk/SMDTSMTbRMTXTrAUAUEsBAhQDFAAAAAgAG4otXfrz18lmAAAAdwAAABYAAAAAAAAAAAAAAIABAAAAAHppcHBlZC1zaXRlL2luZGV4Lmh0bWxQSwECFAMUAAAACAAbii1dy2v6BhkAAAAXAAAAGQAAAAAAAAAAAAAAgAGaAAAAemlwcGVkLXNpdGUvY3NzL3N0eWxlLmNzc1BLBQYAAAAAAgACAIsAAADqAAAAAAA='

let puppeteer
try {
  puppeteer = (await import('puppeteer-core')).default
} catch {
  console.error('This check needs puppeteer-core:\n\n  npm install puppeteer-core\n')
  process.exit(2)
}

/* -------------------------------------------------------------------------- */

const results = []
/** Every confirm() the gate raised, newest run of checks clearing it as it goes. */
const prompts = []
const check = (name, pass, detail = '') => {
  results.push({ name, pass })
  console.log(`${pass ? '  ok  ' : ' FAIL '}${name}${detail ? ` — ${detail}` : ''}`)
}
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

const port = await freePort()

// A tracker of our own, for the same reason the gate ships its own service
// worker: the two public wss trackers are the most fragile thing this project
// depends on, and a suite that fails when one of them is having a bad afternoon
// teaches nobody anything. Peer discovery here is local, instant and
// deterministic; what it exercises — WebRTC between browser peers — is the real
// thing either way.
const trackerPort = await freePort()
const tracker = await startTracker(trackerPort)
const trackerURL = `ws://localhost:${trackerPort}`

const server = spawn(process.execPath, [
  fileURLToPath(new URL('serve.mjs', import.meta.url)), String(port),
  ...(tracker ? ['--trackers', trackerURL] : [])
], { stdio: 'ignore' })
const origin = `http://localhost:${port}`

/**
 * An error and everything it was caused by. Puppeteer's "Waiting failed" is a
 * wrapper whose only useful content is its `cause`, and printing the stack
 * alone hid the reason for the suite's one intermittent failure for as long
 * as it has existed.
 */
function describeBreak (err) {
  const parts = []
  for (let e = err; e; e = e.cause) parts.push(parts.length ? `caused by: ${e.stack ?? e.message ?? e}` : (e.stack ?? e.message ?? String(e)))
  return parts.join('\n')
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: flag('--headful') ? false : 'new',
  // Above the longest wait in this file (120 s). A waitForFunction is one
  // protocol call that lasts until its condition holds, so at 30 s every wait
  // declared longer was silently cut to 30 — which is what the suite's one
  // intermittent failure turned out to be: keeping a site outlasting 30 s on
  // a slow runner, inside a wait that said 120.
  protocolTimeout: 150_000,
  args: ['--no-sandbox', '--disable-dev-shm-usage']
})

try {
  if (!flag('--only-isolation') && !flag('--only-older')) {
    try {
      await run()
    } catch (err) {
      console.error('\nThe check itself broke:', describeBreak(err))
      results.push({ name: 'suite completed', pass: false })
    }
  }
  // Separate, so a failure in one cannot hide the others.
  if (!flag('--only-older') && !flag('--only-seeder')) {
    try {
      await runIsolated()
    } catch (err) {
      console.error('\nThe isolation check itself broke:', describeBreak(err))
      results.push({ name: 'isolation suite completed', pass: false })
    }
  }
  if (!flag('--only-isolation') && !flag('--only-apps') && !flag('--only-seeder')) try {
    await runOlderBrowsers()
  } catch (err) {
    console.error('\nThe older-browser check itself broke:', describeBreak(err))
    results.push({ name: 'older-browser suite completed', pass: false })
  }
} finally {
  await browser.close()
  server.kill()
  tracker?.close?.()
}

const failed = results.filter(r => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exit(failed.length ? 1 : 0)

/* -------------------------------------------------------------------------- */

async function run () {
  // The seeder is Node alone; nothing of the gate is needed to check it.
  if (flag('--only-seeder')) return checkTheSeederSurvivesARestart()

  const page = await browser.newPage()
  const console_ = []
  page.on('console', m => console_.push(m.text()))
  page.on('pageerror', e => console_.push('pageerror: ' + e.message))

  // One handler for the whole run: the gate asks before granting anything, and
  // each check clears the flag before the click it cares about.
  page.on('dialog', async dialog => { prompts.push(dialog.message()); await dialog.accept() })

  await page.goto(origin + '/', { waitUntil: 'load' })
  await page.waitForFunction(() => !!navigator.serviceWorker.controller, { timeout: 20_000 })
  check('the service worker takes control of the gate', true)

  await page.waitForFunction(
    () => document.getElementById('status').textContent === 'Nothing open',
    { timeout: 20_000 })
  check('the gate boots and the swarm client starts', true)
  if (flag('--only-apps')) {
    await checkApps(origin, '')
    await checkFramedGate(origin)
    return checkMusicExample(origin)
  }

  // The viewer must fill the window and the status bar must sit on the bottom
  // edge. A `grid-template-rows` list once handed the free space to the status
  // bar instead, collapsing the viewer to the height of its content.
  const layout = await page.evaluate(() => {
    const box = selector => {
      const { top, height } = document.querySelector(selector).getBoundingClientRect()
      return { top: Math.round(top), height: Math.round(height) }
    }
    return { window: window.innerHeight, stage: box('.stage'), statusbar: box('.statusbar') }
  })
  check('the viewer fills the window and the status bar sits at the bottom',
    layout.stage.height > layout.window / 2 &&
    Math.abs(layout.statusbar.top + layout.statusbar.height - layout.window) <= 1,
    JSON.stringify(layout))

  // With nothing open, the viewer must take up no room at all. `.viewer` sets
  // `display: block`, which silently overrode the browser's own
  // `[hidden] { display: none }` — so a blank white iframe filled the page and
  // pushed the welcome screen below the fold, where nobody would find it.
  const home = await page.evaluate(() => {
    const viewer = document.getElementById('viewer')
    const stage = document.querySelector('.stage').getBoundingClientRect()
    const welcome = document.getElementById('welcome').getBoundingClientRect()
    return {
      viewerDisplay: getComputedStyle(viewer).display,
      viewerHeight: Math.round(viewer.getBoundingClientRect().height),
      welcomeStartsInView: Math.round(welcome.top - stage.top),
      choices: document.querySelectorAll('#welcome .choice').length
    }
  })
  check('with nothing open the viewer takes up no space',
    home.viewerDisplay === 'none' && home.viewerHeight === 0, JSON.stringify(home))
  check('the landing page starts at the top of the stage, not below the fold',
    home.welcomeStartsInView === 0, JSON.stringify(home))
  check('the landing page offers both ways in', home.choices === 2, JSON.stringify(home))

  // --- publish -------------------------------------------------------------
  // Feeding the files in directly rather than through a drag-and-drop, which
  // no automation API can synthesise; publish() sees exactly what a drop gives.
  const infoHash = await page.evaluate(async (site, paths) => {
    const files = []
    for (const path of paths) {
      const res = await fetch(`/${site}/${path}`)
      const file = new File([await res.blob()], path.split('/').pop())
      file.fullPath = `${site}/${path}`
      files.push(file)
    }
    const { publish } = await import('/js/publish.js')
    return (await publish(files, site)).infoHash
  }, SITE, SITE_FILES)
  check('a dropped folder is seeded and yields an infohash', /^[0-9a-f]{40}$/.test(infoHash), infoHash)

  // --- open ----------------------------------------------------------------
  await page.evaluate(hash => { location.hash = hash }, infoHash)
  await page.waitForFunction(() => {
    const frame = document.getElementById('viewer')
    return !frame.hidden && frame.src.includes('/webtorrent/')
  }, { timeout: 20_000 })

  const src = await page.$eval('#viewer', f => f.src)
  const entry = src.slice(src.indexOf(infoHash) + infoHash.length + 1)
  check('the viewer opens the entry page the worker serves',
    src.startsWith(`${origin}/webtorrent/${infoHash}/`) && src.endsWith('index.html'), src)

  const sandbox = await page.$eval('#viewer', f => f.getAttribute('sandbox'))
  check('the sandbox grants nothing but same-origin by default',
    sandbox.trim() === 'allow-same-origin', sandbox)

  const site = await siteFrame(page)
  const rendered = await site.evaluate(() => ({
    heading: document.querySelector('h1')?.textContent,
    headingColour: getComputedStyle(document.querySelector('h1')).color,
    imageLoaded: document.images[0]?.complete && document.images[0]?.naturalWidth > 0,
    probe: document.getElementById('probe')?.textContent
  }))
  check('the page renders out of the swarm', rendered.heading === 'Spore', rendered.heading)
  check('a relative stylesheet loads', rendered.headingColour === 'rgb(47, 143, 69)', rendered.headingColour)
  check('a relative image loads', rendered.imageLoaded === true)
  check('scripts do not run by default', rendered.probe === 'Scripts are off.', rendered.probe)

  const rows = await diagnosticsRows(page)
  check('Diagnostics says content isolation is off on a gate that has not set it up',
    /^off — /.test(rows['Content isolation'] ?? ''), rows['Content isolation'])
  check('and still checks what the worker returns for the viewer',
    /^200 text\/html/.test(rows['Viewer response'] ?? ''), rows['Viewer response'])

  // --- the policy on the wire ----------------------------------------------
  const headers = await fetchHeaders(page, infoHash, entry)
  const csp = headers['content-security-policy'] ?? ''
  check('CSP: everything is denied unless named', csp.includes("default-src 'none'"))
  check('CSP: no scripts by default', csp.includes("script-src 'none'"))
  check('CSP: no network egress by default', csp.includes("connect-src 'none'"))
  check('CSP: same-origin loads only, so nothing external can be reached',
    csp.includes("img-src 'self' data: blob:") && !/https?:\/\/(?!localhost)/.test(csp))
  check('CSP: the gate may frame the site (WebTorrent would forbid it)',
    csp.includes(`frame-ancestors ${origin}`), csp.match(/frame-ancestors [^;]*/)?.[0])
  check('the entry page is served inline, not as a download',
    !(headers['content-disposition'] ?? '').includes('attachment'), headers['content-disposition'])
  check('the entry page is served as HTML', (headers['content-type'] ?? '').includes('text/html'),
    headers['content-type'])

  // --- egress --------------------------------------------------------------
  // The probes are static markup in example-site: no script is involved, which
  // is the threat this is about. CSP refusals surface as console errors.
  const refusals = console_.filter(line => line.includes('Content Security Policy'))
  check('an off-site image is refused, so plain markup cannot leak the reader',
    refusals.some(line => line.includes('example.invalid')), `${refusals.length} refusals`)
  // The static probe that points into another torrent must come back empty.
  // Its refusal now comes from the worker rather than from a CSP path, and a
  // scriptless page cannot fetch() to inspect the status — that is checked
  // below, once scripts are on and connect-src permits a request at all.
  check('neither probe image loaded',
    await site.evaluate(() => [...document.images].slice(1).every(img => img.naturalWidth === 0)))

  // --- navigation ----------------------------------------------------------
  await site.evaluate(() => document.querySelector('a[href="about.html"]').click()).catch(() => {})
  await wait(3000)
  const second = await (await siteFrame(page)).evaluate(() => document.querySelector('h1')?.textContent)
  check('a relative link opens a second page from the torrent', second === 'How it works', second)

  await page.evaluate(() => {
    const frame = document.getElementById('viewer')
    frame.src = frame.src.replace('about.html', 'index.html')
  })
  await wait(3000)

  // --- opting in to scripts -------------------------------------------------
  prompts.length = 0
  await page.click('#scripts-toggle')
  await wait(500)
  check('turning scripts on asks first',
    prompts.some(text => text.includes("Run this site's scripts?")), prompts[0]?.split('\n')[0])
  // Sites share the gate's origin here, so the question must say that the risk
  // reaches every site and a kept key — not that it stays with this one.
  const warning = prompts.find(text => text.includes("Run this site's scripts?")) ?? ''
  check('and says the risk reaches every site, not just this one',
    /every site/.test(warning) && /publishing key/.test(warning) &&
      !/does not apply to any other site/.test(warning),
    warning.split('\n')[2])

  // Opting in reloads the frame, so poll rather than guess how long that takes.
  const after = await settle(page, () => document.getElementById('probe')?.textContent,
    text => text === 'Scripts are on for this site.')
  check('the script runs once the reader opts in', after === 'Scripts are on for this site.', after)

  // On this shared origin a scripted site can register the gate's own worker
  // script with a `?gate=` query. That query selects content mode on a site's
  // own origin; on the gate's it must do nothing, or the gate's worker would
  // refuse every request from every tab. Put back afterwards either way.
  const hijack = await (await siteFrame(page)).evaluate(async (hash, file) => {
    const until = async (ok, ms = 10_000) => {
      for (const started = Date.now(); Date.now() - started < ms;) {
        if (await ok()) return true
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      return false
    }
    const active = async () => (await navigator.serviceWorker.getRegistration('/'))?.active?.scriptURL ?? ''
    const result = {}
    await navigator.serviceWorker.register(`/sw.js?gate=${encodeURIComponent('https://attacker.example')}`, { scope: '/' })
    result.took = await until(async () => (await active()).includes('attacker'))
    result.status = (await fetch(`/webtorrent/${hash}/${file}`, { cache: 'no-store' })).status
    await navigator.serviceWorker.register('/sw.js', { scope: '/' })
    result.restored = await until(async () => (await active()).endsWith('/sw.js'))
    return result
  }, infoHash, entry)
  check('a scripted site re-registering the gate\'s worker with ?gate= cannot turn it against the gate',
    hijack.took === true && hijack.status === 200 && hijack.restored === true, JSON.stringify(hijack))

  const sandboxAfter = await page.$eval('#viewer', f => f.getAttribute('sandbox'))
  // allow-same-origin is not a choice: a sandboxed opaque origin is never
  // served by a service worker. The opt-in adds allow-scripts and nothing else.
  check('the opt-in adds allow-scripts and nothing else',
    sandboxAfter.trim() === 'allow-same-origin allow-scripts', sandboxAfter)

  const cspAfter = (await fetchHeaders(page, infoHash, entry))['content-security-policy']
  check('CSP: egress stays on this origin even with scripts on',
    cspAfter.includes("connect-src 'self'"), cspAfter.match(/connect-src [^;]*/)?.[0])

  // ...for the site's own requests. On this origin it can borrow the gate's,
  // which may open a WebSocket to any host, because trackers live anywhere:
  // the reason the warning says a scripted site can send the reader's IP
  // anywhere. The local tracker stands in for a third party (another port is
  // another origin). Recorded so the warning stays true, not as a defence.
  if (tracker) {
    const borrowed = await (await siteFrame(page)).evaluate(url => {
      const attempt = make => new Promise(resolve => {
        let socket
        try { socket = make() } catch (err) { return resolve('refused: ' + err.name) }
        socket.onopen = () => { socket.close(); resolve('open') }
        socket.onerror = () => resolve('refused')
        setTimeout(() => resolve('timeout'), 5000)
      })
      return Promise.all([attempt(() => new WebSocket(url)), attempt(() => new parent.WebSocket(url))])
    }, trackerURL)
    check('a scripted site cannot open a socket elsewhere itself', borrowed[0] !== 'open', borrowed[0])
    check('but through the gate it shares an origin with, it can — as the shared-origin warning says',
      borrowed[1] === 'open' && /IP address/.test(warning), borrowed[1])
  }

  // Cross-torrent isolation, checked at its enforcement point. With scripts on
  // the site may fetch its own origin, so this is the strongest case: the
  // worker still has to refuse a read into a torrent that is not this one.
  const scripted = await siteFrame(page)
  const cross = await scripted.evaluate(async () => {
    const other = '0000000000000000000000000000000000000000'
    const own = await fetch('css/site.css').then(r => r.status, e => 'ERR ' + e.message)
    const theirs = await fetch(`../../${other}/pixel.png`).then(r => r.status, e => 'ERR ' + e.message)
    return { own, theirs }
  })
  check('a scripted site may read its own torrent', cross.own === 200, JSON.stringify(cross))
  check('the worker refuses a scripted read into another torrent',
    cross.theirs === 403, JSON.stringify(cross))

  // --- the address bar ------------------------------------------------------
  // Navigating by pasting a magnet must not reload the gate: the fragment is
  // the whole of the navigation, and the swarm client has to survive it.
  const gateLoadedAt = await page.evaluate(() => {
    window.__spore_marker = Date.now()
    return window.__spore_marker
  })
  await page.$eval('#address', (input, value) => { input.value = value }, infoHash)
  await page.click('#address-form button')
  await wait(2000)
  check('the address bar navigates without reloading the gate',
    (await page.evaluate(() => window.__spore_marker)) === gateLoadedAt)

  // --- the permission is stored, and bound to the infohash ------------------
  // Not tested across a page reload: reloading kills this tab's client, and it
  // is the only seed here, so there would be no site left to re-open. What can
  // be checked is that the decision is persisted under the right key and that
  // re-opening the site honours it without asking again.
  const stored = await page.evaluate(() => localStorage.getItem('spore.scripts-allowed'))
  check('the permission is stored against the infohash, not a name',
    JSON.parse(stored ?? '[]').includes(infoHash), stored)

  prompts.length = 0
  await page.evaluate(() => { location.hash = '' })
  await wait(1000)
  await page.evaluate(hash => { location.hash = hash }, infoHash)
  const reopened = await settle(page, () => document.getElementById('probe')?.textContent,
    text => text === 'Scripts are on for this site.')
  check('re-opening the site keeps scripts on without asking again',
    reopened === 'Scripts are on for this site.' && prompts.length === 0, reopened)

  await checkApps(origin, '')
  await checkFramedGate(origin)
  await checkMusicExample(origin)
  await checkKeepingOffline(page, infoHash)
  await checkPublishingByDrop(page)
  await checkPublishingFromThePicker(page)
  await checkSignatureLandsWhereReadersLook()
  await checkAFolderCompressedOnAMac()
  await checkRepublishing()
  await checkEveryShapeAgrees()
  await checkTheSeederSurvivesARestart()
  await checkOurSha256()
  await checkJunkRulesMatchTheLibrary()
  await checkShapesNobodyChose()
  await checkAnArchiveWithTooManyFiles()
  await checkAnArchiveTooBigToHold()
  await checkSurvivesDeadStorage(page)
  await checkSiteDataBlocked()
  await checkWhatTheGateLoads()
  await checkOtherWorkerRefusals()
  await checkStuckViewerIsDetected(page)
  await checkUncontrolledPageRecovers(page)
  await checkMissingSiteAndHome(page)
  await checkKeptSiteSurvivesReload(page)
  await checkTorrentWithoutIndex(page)
  await checkPagesInsideASite(page, infoHash)
  await checkLinksOutOfASite(page)
  await checkLargeSitesFetchedAsRead()
  await checkSigningCore(page)
  await checkUpdateOverTheWire()
  await checkUpdateOffer()
  await checkPublishingASuccessor()
  await checkRememberedKey()
  await checkSlowSwarm()
  await checkMobileLayout()
  await checkLateFailureIsVisible()
  await checkContentSignature()
  await checkKeptSiteHearsUpdates()
  await checkReadersPassItOn()
  await checkWorkerIsPutBack()
  await checkSandboxProbe()
}

/**
 * The other two ways in: an ordinary file picker, and a .zip through it.
 *
 * This is the path that exists on devices with no directory picker at all, so
 * it is checked in a browser rather than reasoned about — and the archive is
 * unpacked by the gate's own reader, with `DecompressionStream`, no library.
 *
 * It also pins down the rule that publishing and reading now share. The gate
 * used to refuse to publish anything without an `index.html`, while the viewer
 * was perfectly happy to render a lone page under any other name: it would not
 * let you publish a site it could open. One page under any name publishes; a
 * set with no entry asks first, because it renders as a list of files.
 */

async function checkPublishingFromThePicker (page) {
  await page.evaluate(() => { location.hash = '' })
  await page.waitForFunction(() => !document.getElementById('welcome').hidden, { timeout: 10_000 })

  check('the landing page offers a file picker beside the folder one',
    await page.$eval('#files-input', input => input.type === 'file' && input.multiple &&
      !input.hasAttribute('webkitdirectory')))

  // Measured at the width this runs at, because the phone check passed while
  // the desktop layout had the two buttons overlapping by eight pixels: padding
  // on an inline element paints outside its line box without making the line
  // taller, which is invisible until there are two of them.
  const pickers = await page.evaluate(() => [...document.querySelectorAll('.pick .button')]
    .map(el => {
      const box = el.getBoundingClientRect()
      return { top: Math.round(box.top), bottom: Math.round(box.bottom), w: Math.round(box.width) }
    }))
  check('the two pickers are a column of equal buttons that do not touch',
    pickers.length === 2 && pickers[1].top - pickers[0].bottom >= 4 &&
    pickers[0].w === pickers[1].w, JSON.stringify(pickers))

  // Reachable without a mouse. `hidden` on the input took both pickers out of
  // the focus order entirely: the label is not focusable and a span is not a
  // control, so a keyboard could not open either one and a screen reader was
  // offered nothing to press.
  const reachable = await page.evaluate(() => {
    const out = []
    for (const id of ['folder-input', 'files-input']) {
      const input = document.getElementById(id)
      input.focus()
      const label = input.closest('label')
      out.push({
        id,
        focused: document.activeElement === input,
        named: (label?.textContent ?? '').trim().length > 0,
        painted: getComputedStyle(label).outlineStyle !== 'none'
      })
    }
    return out
  })
  check('both pickers can be reached and pressed without a mouse',
    reachable.every(r => r.focused && r.named), JSON.stringify(reachable))
  check('and focusing one is visible, since the label is what looks like a button',
    reachable.every(r => r.painted), JSON.stringify(reachable))

  // Every reader downloads the gate and most never publish anything, so the
  // archive reader is meant to arrive only when an archive does. Checked rather
  // than asserted in a comment, because a static import would satisfy every
  // other check in this file while quietly making it a lie.
  const loadedBefore = await page.evaluate(() => performance.getEntriesByType('resource')
    .some(entry => entry.name.endsWith('/js/zip.js')))
  check('the archive reader is not in a reader\u2019s module graph', !loadedBefore)

  // --- a .zip, with a folder inside it --------------------------------------
  const before = await page.$eval('#share-link', input => input.value)
  await pick(page, [{ name: 'zipped-site.zip', type: 'application/zip', base64: ZIPPED_SITE }])

  await page.waitForFunction(
    () => document.getElementById('signin-dialog').open, { timeout: 20_000 })
  check('an archive is unpacked and reaches the signing question, like a folder', true)
  await page.click('#signin-skip')

  const link = await settled(page, before)
  check('a .zip publishes and yields a shareable link',
    link.includes('#magnet:?xt=urn:btih:') && link !== before, link.slice(0, 70))

  const unpacked = await (await siteFrame(page)).evaluate(() => ({
    heading: document.querySelector('h1')?.textContent,
    colour: getComputedStyle(document.querySelector('h1')).color
  }))
  check('the unpacked site renders out of the swarm', unpacked.heading === 'Unpacked', unpacked.heading)
  check('and it arrived the moment an archive did',
    await page.evaluate(() => performance.getEntriesByType('resource')
      .some(entry => entry.name.endsWith('/js/zip.js'))))
  // The archive's root folder must be stripped exactly as a drop strips it, or
  // `css/style.css` resolves one level too deep and the page loads unstyled.
  check('a subdirectory inside the archive survives, so relative links resolve',
    unpacked.colour === 'rgb(12, 34, 56)', unpacked.colour)

  // --- one page, named whatever its author called it ------------------------
  await page.evaluate(() => { location.hash = '' })
  await page.waitForFunction(() => !document.getElementById('welcome').hidden, { timeout: 10_000 })

  await pick(page, [{ name: 'il-mio-post.html', type: 'text/html', text: '<h1>Un post</h1>' }])
  await page.waitForFunction(
    () => document.getElementById('signin-dialog').open, { timeout: 20_000 })
  check('a single page under any name publishes, as the viewer always rendered it',
    !(await page.$eval('#no-entry-dialog', d => d.open)))
  await page.click('#signin-skip')

  await settled(page, '')
  check('and it opens as the site, not as a file list',
    await (await siteFrame(page)).evaluate(() => document.querySelector('h1')?.textContent) === 'Un post')

  // --- an archive whose comment looks like the end of the archive -----------
  await page.evaluate(() => { location.hash = '' })
  await page.waitForFunction(() => !document.getElementById('welcome').hidden, { timeout: 10_000 })

  const beforeComment = await page.$eval('#share-link', input => input.value)
  await pick(page, [{ name: 'commented.zip', type: 'application/zip', base64: COMMENTED_ZIP }])
  await page.waitForFunction(
    () => document.getElementById('signin-dialog').open, { timeout: 20_000 })
  await page.click('#signin-skip')
  await settled(page, beforeComment)
  check('a trailing comment containing the end-of-directory signature does not fool the reader',
    await (await siteFrame(page)).evaluate(() => document.querySelector('h1')?.textContent) === 'Commented')

  // --- two entries at one path ---------------------------------------------
  await page.evaluate(() => { location.hash = '' })
  await page.waitForFunction(() => !document.getElementById('welcome').hidden, { timeout: 10_000 })

  await pick(page, [{ name: 'duplicate.zip', type: 'application/zip', base64: DUPLICATE_PATHS }])
  await page.waitForFunction(
    () => !document.getElementById('error').hidden, { timeout: 20_000 })
  const refused = await page.$eval('#error-detail', el => el.textContent)
  // Not a layout complaint: spore.sig would list the path twice with two
  // hashes, a verifier would check the first and the worker could serve the
  // second, and the site would read as verified while showing unchecked bytes.
  check('two entries at one path are refused before anything can be signed',
    refused.includes('index.html twice'), refused.slice(0, 80))
  check('and the signing question was never asked',
    await page.$eval('#signin-dialog', d => !d.open))

  // The same thing without an archive. A picker can be talked into handing over
  // two files of one name, so the guard lives where every way in passes, not
  // only in the zip reader.
  await page.click('#error-home')
  await page.waitForFunction(() => !document.getElementById('welcome').hidden, { timeout: 10_000 })
  await pick(page, [
    { name: 'index.html', type: 'text/html', text: '<h1>primo</h1>' },
    { name: 'index.html', type: 'text/html', text: '<h1>secondo</h1>' }
  ])
  await page.waitForFunction(
    () => !document.getElementById('error').hidden, { timeout: 20_000 })
  check('and two picked files of one name are refused too, archive or not',
    (await page.$eval('#error-detail', el => el.textContent)).includes('two files called index.html'))

  // A refused publish leaves the error page up, and clearing an already-empty
  // fragment fires no hashchange, so the way back is the button that is there
  // for it. Clicking it is also the only way to know the button works.
  await page.click('#error-home')
  await page.waitForFunction(() => !document.getElementById('welcome').hidden, { timeout: 10_000 })
  check('the way back from a refused archive is one click', true)

  // --- everything the reader must refuse, and why ---------------------------
  for (const archive of REFUSED_ARCHIVES) {
    await page.click('#error-home').catch(() => {})
    await page.evaluate(() => { location.hash = '' })
    await page.waitForFunction(() => !document.getElementById('welcome').hidden, { timeout: 10_000 })

    await pick(page, [{ name: archive.file, type: 'application/zip', base64: archive.base64 }])
    await page.waitForFunction(
      () => !document.getElementById('error').hidden, { timeout: 20_000 })

    const said = await page.$eval('#error-detail', el => el.textContent)
    check(`an archive is refused: ${archive.name.toLowerCase().replace(/_/g, ' ')}`,
      said.includes(archive.because) &&
      await page.$eval('#signin-dialog', d => !d.open),
      said.slice(0, 70))
  }

  // --- a refused archive dropped rather than picked -------------------------
  await page.click('#error-home')
  await page.waitForFunction(() => !document.getElementById('welcome').hidden, { timeout: 10_000 })

  const corrupt = REFUSED_ARCHIVES.find(a => a.name === 'CORRUPT')
  await page.evaluate(b64 => {
    const data = new DataTransfer()
    data.items.add(new File([Uint8Array.from(atob(b64), c => c.charCodeAt(0))],
      'corrupt.zip', { type: 'application/zip' }))
    document.body.dispatchEvent(
      new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }))
  }, corrupt.base64)
  // The drop handler unpacks too, and that rejection used to go unhandled: the
  // page did nothing at all, which is the worst of the available answers.
  await page.waitForFunction(
    () => !document.getElementById('error').hidden, { timeout: 20_000 })
  check('a refused archive says so when it is dropped, not only when it is picked',
    (await page.$eval('#error-detail', el => el.textContent)).includes(corrupt.because))

  // --- backing out of signing hands the screen back -------------------------
  await page.click('#error-home')
  await page.waitForFunction(() => !document.getElementById('welcome').hidden, { timeout: 10_000 })

  await pick(page, [{ name: 'cancelled.html', type: 'text/html', text: '<h1>nope</h1>' }])
  await page.waitForFunction(
    () => document.getElementById('signin-dialog').open, { timeout: 20_000 })
  await page.click('#signin-cancel')
  await page.waitForFunction(() => !document.getElementById('welcome').hidden, { timeout: 10_000 })
  check('cancelling the signing question gives the drop zone back',
    await page.$eval('#notice', el => el.hidden))

  // --- no entry page at all: a question, not a refusal ----------------------

  await pick(page, [
    { name: 'one.html', type: 'text/html', text: '<h1>one</h1>' },
    { name: 'two.html', type: 'text/html', text: '<h1>two</h1>' }
  ])
  await page.waitForFunction(
    () => document.getElementById('no-entry-dialog').open, { timeout: 20_000 })
  check('files with no entry page raise a warning before anything is hashed', true)
  check('the warning names the files it is talking about',
    (await page.$eval('#no-entry-files', list => list.textContent)).includes('one.html'))

  const unchanged = await page.$eval('#share-link', input => input.value)
  await page.click('#no-entry-cancel')
  await page.waitForFunction(() => !document.getElementById('welcome').hidden, { timeout: 10_000 })

  // Going back must cost nothing: no signature asked for, no torrent made, and
  // the landing page — which is also the drop zone — back in reach.
  await wait(1500)
  const after = await page.evaluate(() => ({
    signing: document.getElementById('signin-dialog').open,
    welcome: !document.getElementById('welcome').hidden,
    link: document.getElementById('share-link').value
  }))
  check('going back publishes nothing and leaves the drop zone in reach',
    !after.signing && after.welcome && after.link === unchanged, JSON.stringify(after).slice(0, 90))

  // --- and the other answer, which is a real thing to publish ---------------
  await pick(page, [
    { name: 'one.html', type: 'text/html', text: '<h1>one</h1>' },
    { name: 'two.html', type: 'text/html', text: '<h1>two</h1>' }
  ])
  await page.waitForFunction(
    () => document.getElementById('no-entry-dialog').open, { timeout: 20_000 })
  await page.click('#no-entry-accept')

  // Signing is not offered here, and that is the point: a reader's check reads
  // the signature from beside the entry page, and there is none, so a signed
  // file list would read as unsigned to everyone including its author.
  await wait(1500)
  check('a file list is not offered a signature nobody could check',
    await page.$eval('#signin-dialog', d => !d.open))

  await page.waitForFunction(
    () => !document.getElementById('listing').hidden, { timeout: 40_000 })
  const listed = await page.evaluate(() => ({
    files: [...document.querySelectorAll('#listing-files a, #listing-files li')]
      .map(el => el.textContent.trim()).join(' '),
    summary: document.getElementById('listing-summary').textContent
  }))
  check('publishing it as a file list really produces one, and readers get it',
    listed.files.includes('one.html') && listed.files.includes('two.html'),
    JSON.stringify(listed).slice(0, 100))
}

/**
 * Wait for a publish to land, and say what went wrong if it does not.
 *
 * A bare wait for the viewer reports "30000ms exceeded", which names the
 * symptom and hides every cause. Publishing ends in one of three places, and
 * two of them are on screen already.
 */
async function settled (page, before) {
  for (let attempt = 0; attempt < 300; attempt++) {
    const state = await page.evaluate(previous => {
      const link = document.getElementById('share-link').value
      const shown = !document.getElementById('share').hidden && link !== previous
      const frame = document.getElementById('viewer')
      if (shown && !frame.hidden && frame.src.includes('/webtorrent/')) return { link }

      if (!document.getElementById('error').hidden) {
        return {
          failed: `${document.getElementById('error-title').textContent}: ` +
            document.getElementById('error-detail').textContent
        }
      }
      return null
    }, before)

    if (state?.failed) throw new Error(`publishing failed — ${state.failed}`)
    if (state) return state.link
    await wait(200)
  }
  const stuck = await page.evaluate(() => ({
    notice: document.getElementById('notice').hidden ? null : document.getElementById('notice').textContent,
    share: document.getElementById('share').hidden,
    link: document.getElementById('share-link').value.slice(0, 70),
    frame: document.getElementById('viewer').src.slice(0, 70),
    listing: !document.getElementById('listing').hidden,
    hash: location.hash.slice(0, 70)
  }))
  throw new Error(`publishing never settled — ${JSON.stringify(stuck)}`)
}

/** Put files into the ordinary picker the way a person would. */
async function pick (page, files) {
  await page.evaluate(async items => {
    const data = new DataTransfer()
    for (const item of items) {
      const bytes = item.base64
        ? Uint8Array.from(atob(item.base64), c => c.charCodeAt(0))
        : item.text
      data.items.add(new File([bytes], item.name, { type: item.type }))
    }
    const input = document.getElementById('files-input')
    input.files = data.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
  }, files)
}

/**
 * Where a signature is put has to match where a reader looks for it.
 *
 * `spore.pub` and `spore.sig` sit beside the entry page, and `readSporePub`
 * derives that from the page the viewer actually opened — the shallowest
 * `index.html`. Signing derived its own root separately, from the first
 * `index.html` in array order, and an archive controls that order. The two
 * agreed on every folder anyone had tried and disagreed on this one, which
 * publishes a correctly signed site that reads as unsigned to everybody,
 * its author included.
 */
async function checkSignatureLandsWhereReadersLook () {
  const page = await browser.createBrowserContext().then(c => c.newPage())
  await page.goto(origin + '/', { waitUntil: 'load' })
  await page.waitForFunction(
    () => document.getElementById('status').textContent === 'Nothing open', { timeout: 30_000 })

  await pick(page, [{ name: 'ordered.zip', type: 'application/zip', base64: ORDERED_ZIP }])
  await page.waitForFunction(
    () => document.getElementById('signin-dialog').open, { timeout: 20_000 })

  await page.type('#signin-label', 'Ordered')
  await page.type('#signin-passphrase', 'a phrase long enough to be a real one')
  await page.click('#signin-continue')
  await page.waitForFunction(
    () => !document.getElementById('signin-step-confirm').hidden, { timeout: 30_000 })
  await page.click('#signin-use')
  await page.waitForFunction(
    () => !document.getElementById('signin-step-choose').hidden, { timeout: 30_000 })
  await page.select('#signin-series', '\u0000new')
  await page.type('#signin-new-series', 'ordered')
  await page.click('#signin-use-known')

  const link = await settled(page, '')
  const hash = /btih:([0-9a-f]{40})/.exec(link ?? '')?.[1]

  const paths = await page.evaluate(async infoHash => {
    const { getClient } = await import('/js/swarm.js')
    return (await getClient().get(infoHash)).files.map(file => file.path)
  }, hash)

  const entry = await page.evaluate(async infoHash => {
    const { getClient } = await import('/js/swarm.js')
    const { findEntry } = await import('/js/site.js')
    return findEntry(await getClient().get(infoHash))
  }, hash)

  const rootOf = path => path.slice(0, path.lastIndexOf('/') + 1)
  const signature = paths.find(path => /spore\.pub$/.test(path))

  check('the signature is written beside the page readers actually open',
    signature && rootOf(signature) === rootOf(entry),
    JSON.stringify({ entry, signature }))

  // And the reader agrees, which is the thing that was broken: the key was
  // present in the torrent and invisible to everyone.
  const named = await page.evaluate(async infoHash => {
    const { getClient } = await import('/js/swarm.js')
    const { findEntry, readSporePub } = await import('/js/site.js')
    const torrent = await getClient().get(infoHash)
    return Boolean(await readSporePub(torrent, findEntry(torrent)))
  }, hash)
  check('so a reader opening it finds a key rather than "unsigned"', named)

  await page.close()
}

/**
 * A folder compressed on a Mac, which is two top levels rather than one.
 *
 * `__MACOSX/` is resource forks, not content, and macOS writes it beside
 * anything its Compress command touches. Left in, the archive has no
 * `index.html` in its root, so a folder compressed the ordinary way on the
 * commonest desktop would open as a list of files instead of as a site. It is
 * dropped by name — the one piece of rubbish common enough to earn a rule.
 */
async function checkAFolderCompressedOnAMac () {
  const page = await browser.createBrowserContext().then(c => c.newPage())
  await page.goto(origin + '/', { waitUntil: 'load' })
  await page.waitForFunction(
    () => document.getElementById('status').textContent === 'Nothing open', { timeout: 30_000 })

  await pick(page, [{ name: 'site.zip', type: 'application/zip', base64: MAC_STYLE_ZIP }])
  await page.waitForFunction(
    () => document.getElementById('signin-dialog').open, { timeout: 20_000 })

  await page.type('#signin-label', 'Mac')
  await page.type('#signin-passphrase', 'another long enough phrase to sign with')
  await page.click('#signin-continue')
  await page.waitForFunction(
    () => !document.getElementById('signin-step-confirm').hidden, { timeout: 30_000 })
  await page.click('#signin-use')
  await page.waitForFunction(
    () => !document.getElementById('signin-step-choose').hidden, { timeout: 30_000 })
  await page.select('#signin-series', '\u0000new')
  await page.type('#signin-new-series', 'mac')
  await page.click('#signin-use-known')

  const link = await settled(page, '')
  const hash = /btih:([0-9a-f]{40})/.exec(link ?? '')?.[1]

  const paths = await page.evaluate(async infoHash => {
    const { getClient } = await import('/js/swarm.js')
    return (await getClient().get(infoHash)).files.map(file => file.path)
  }, hash)

  check('a folder compressed on a Mac opens as a site, not as a list of files',
    paths.some(path => /^[^/]+\/index\.html$/.test(path)), JSON.stringify(paths))
  check('and the resource forks are not published with it',
    !paths.some(path => path.includes('__MACOSX')), JSON.stringify(paths))

  await page.waitForFunction(
    () => !document.getElementById('author').hidden, { timeout: 30_000 })
  await page.waitForFunction(
    () => document.getElementById('author').dataset.state !== 'checking', { timeout: 30_000 })
  check('and it reads as verified, not as tampered with',
    await page.$eval('#author', el => el.dataset.state) === 'verified',
    await page.$eval('#author', el => el.dataset.state))

  await page.close()
}

/**
 * What the gate does with a publication that arrives already claiming an author.
 *
 * Two outcomes and no third: either it verifies exactly as it stands and is
 * republished untouched — still its author's, which is what a mirror is — or
 * its key and signature are thrown away and the publisher signs their own.
 * Everything in between produced a site that accused itself of being altered.
 */
async function checkRepublishing () {
  const page = await browser.createBrowserContext().then(c => c.newPage())
  await page.goto(origin + '/', { waitUntil: 'load' })
  await page.waitForFunction(
    () => document.getElementById('status').textContent === 'Nothing open', { timeout: 30_000 })

  // --- the rules a site is held to, asked directly ---------------------------
  // One rule, not a search: `index.html` in the site's root and nowhere else,
  // and a single page becomes it whatever the author called it. What used to be
  // here looked for the shallowest index.html anywhere in the tree, and that
  // flexibility was where the publisher and the reader learned to disagree.
  const rules = await page.evaluate(async () => {
    const { asSite, entryFor } = await import('/js/site.js')
    const file = path => Object.assign(new File(['x'], path.split('/').pop(),
      { type: 'text/html' }), { fullPath: path })

    const ask = paths => {
      const site = asSite(paths.map(file))
      return { entry: entryFor(site.files), renamed: site.renamed?.to ?? null }
    }
    return {
      folder: ask(['site/index.html', 'site/css/a.css']),
      onePage: ask(['il-mio-post.html']),
      pageAndAsset: ask(['post.html', 'photo.jpg']),
      nested: ask(['site/docs/index.html', 'site/a.css']),
      wrapped: ask(['site/docs/index.html', 'site/docs/a.css']),
      twoPages: ask(['one.html', 'two.html']),
      twoFolders: ask(['site/index.html', 'other/x.txt'])
    }
  })

  // Always bare: `asSite` has made every path relative to the site's root, which
  // is what leaves `create-torrent` nothing to strip and therefore leaves the
  // list that gets signed and the list that gets published identical.
  check('a folder with index.html at its top is the site, at the top',
    rules.folder.entry === 'index.html', JSON.stringify(rules.folder))
  check('a single page becomes index.html, whatever it was called',
    rules.onePage.entry === 'index.html' && rules.onePage.renamed === 'index.html',
    JSON.stringify(rules.onePage))
  check('and so does a page with its own images beside it',
    rules.pageAndAsset.entry === 'index.html', JSON.stringify(rules.pageAndAsset))
  // A folder that wraps *everything* comes off; one that wraps only the page
  // does not, because a sibling is already at the root. So this is a list, and
  // the reader agrees — which is the only thing that has to be true.
  check('an index.html deeper than its siblings is not the entry',
    rules.nested.entry === null, JSON.stringify(rules.nested))
  check('but folders wrapping the whole site come off, however many',
    rules.wrapped.entry === 'index.html', JSON.stringify(rules.wrapped))
  check('two pages and no index is a list of files, not a guess',
    rules.twoPages.entry === null, JSON.stringify(rules.twoPages))

  // Two folders dropped at once. BitTorrent wraps them in a third, so the entry
  // ends up two deep and the reader shows a list — and the publisher used to
  // see an entry here and sign something nobody would ever check.
  check('and two folders at once agree with what the reader will see: a list',
    rules.twoFolders.entry === null, JSON.stringify(rules.twoFolders))

  // --- a folder that was nothing but leftovers --------------------------------
  // checkPublishable runs before the junk is dropped, so a folder holding only
  // a .DS_Store used to pass it, reach an empty "there is no page" dialog, and
  // fail at "Hashing 0 files…" — the late failure the early check exists to
  // prevent.
  await page.click('#error-home').catch(() => {})
  await page.evaluate(() => { location.hash = '' })
  await page.waitForFunction(() => !document.getElementById('welcome').hidden, { timeout: 10_000 })

  await pick(page, [{ name: '.DS_Store', type: 'application/octet-stream', text: 'Bud1' }])
  await page.waitForFunction(
    () => !document.getElementById('error').hidden, { timeout: 20_000 })
  const onlyJunk = await page.$eval('#error-detail', el => el.textContent)
  check('a folder that held nothing but leftovers says so at once',
    onlyJunk.includes('.DS_Store') && onlyJunk.includes('nothing else here'),
    onlyJunk.slice(0, 80))
  check('and it never reached the signing question',
    await page.$eval('#signin-dialog', d => !d.open))

  // --- two publications at once -----------------------------------------------
  // Drops are wired to the window and an open dialog does not make it inert, so
  // a folder dropped onto the signing question started a second publish, called
  // showModal on an already-open dialog, threw, and left the first waiting on a
  // promise that could never settle.
  await page.click('#error-home')
  await page.waitForFunction(() => !document.getElementById('welcome').hidden, { timeout: 10_000 })

  await pick(page, [{ name: 'first.html', type: 'text/html', text: '<h1>first</h1>' }])
  await page.waitForFunction(
    () => document.getElementById('signin-dialog').open, { timeout: 20_000 })

  await page.evaluate(() => {
    const data = new DataTransfer()
    data.items.add(new File(['<h1>second</h1>'], 'index.html', { type: 'text/html' }))
    document.body.dispatchEvent(
      new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }))
  })
  await wait(800)

  const both = await page.evaluate(() => ({
    stillAsking: document.getElementById('signin-dialog').open,
    told: document.getElementById('notice').hidden ? '' : document.getElementById('notice').textContent
  }))
  check('a second publication started over the first is refused, not tangled with it',
    both.stillAsking && both.told.includes('already on its way'), JSON.stringify(both).slice(0, 90))

  await page.click('#signin-dismiss')
  await page.waitForFunction(() => !document.getElementById('welcome').hidden, { timeout: 10_000 })
  check('and the first one can still be answered afterwards',
    await page.$eval('#signin-dialog', d => !d.open))

  // --- the size a signature may be, agreed on both sides ---------------------
  // The reader refuses a spore.sig too large to be one, because it is reading a
  // stranger's torrent. The publisher has to refuse to make one, or an honest
  // site with thousands of files goes out correctly signed and shows as
  // unsigned to everybody, with nothing anywhere saying why. The old reader
  // limit was half a megabyte, which a photo gallery passes.
  const manifest = await page.evaluate(async () => {
    const { manifestWouldExceed, MAX_MANIFEST_BYTES } = await import('/js/manifest.js')
    const paths = (n, len) => Array.from({ length: n }, (_, i) => `p/${i}`.padEnd(len, 'x'))
    return {
      cap: MAX_MANIFEST_BYTES,
      gallery: manifestWouldExceed(paths(5_000, 30)),
      bigSite: manifestWouldExceed(paths(40_000, 22)),
      absurd: manifestWouldExceed(paths(100_000, 20))
    }
  })
  check('a site with thousands of files can still be signed',
    !manifest.gallery && !manifest.bigSite, JSON.stringify(manifest))
  check('and one whose signature no reader would open is not offered the chance',
    manifest.absurd, JSON.stringify(manifest))

  // The arithmetic, at its own boundary. The estimate allowed 256 bytes for the
  // header and the real one is up to 244, and the caller adds a `spore.pub`
  // line after asking — so fifty-odd thousand short paths passed the check and
  // produced a signature a hair over four million, which every reader refuses
  // on size. Signed, and silently unsigned. What has to hold is not "the
  // estimate is close" but "the estimate is never optimistic".
  const boundary = await page.evaluate(async () => {
    const { manifestWouldExceed, signManifest, MAX_MANIFEST_BYTES } =
      await import('/js/manifest.js')
    const { identityFromPassphrase } = await import('/js/identity.js')
    const me = await identityFromPassphrase('a passphrase for the boundary check')

    const fits = n => !manifestWouldExceed(
      [...Array.from({ length: n }, (_, i) => `p/${i}`), 'spore.pub', 'spore.sig'])

    let low = 1000
    let high = 200_000
    while (low < high) {
      const mid = (low + high) >> 1
      if (fits(mid)) low = mid + 1; else high = mid
    }

    const paths = Array.from({ length: low - 1 }, (_, i) => `p/${i}`).concat('spore.pub')
    const signature = await signManifest(me.privateKey, {
      key: me.hex,
      site: 's'.repeat(60), // the longest series name the format allows for
      entries: paths.map(path => ({ path, hash: 'a'.repeat(64) }))
    })
    return { accepted: low - 1, bytes: signature.length, cap: MAX_MANIFEST_BYTES }
  })

  check('the largest set the gate will sign really does fit what a reader reads',
    boundary.bytes <= boundary.cap,
    `${boundary.accepted} files -> ${boundary.bytes} of ${boundary.cap}`)

  // The publisher's "does this already verify?" has to apply the reader's own
  // limits, or it republishes untouched a site every reader shows as unsigned.
  const limits = await page.evaluate(async () => {
    const { MAX_KEY_BYTES } = await import('/js/identity.js')
    const { MAX_MANIFEST_BYTES } = await import('/js/manifest.js')
    const source = await (await fetch('/js/app.js')).text()
    const fn = source.slice(source.indexOf('async function verifiesAsItStands'))
      .slice(0, source.slice(source.indexOf('async function verifiesAsItStands')).indexOf('\n}\n'))
    return {
      key: MAX_KEY_BYTES,
      manifest: MAX_MANIFEST_BYTES,
      applied: fn.includes('MAX_KEY_BYTES') && fn.includes('MAX_MANIFEST_BYTES')
    }
  })
  check('and the publisher weighs a signature by the reader\u2019s limits, not its own',
    limits.applied && limits.key === 4096 && limits.manifest === 4_000_000,
    JSON.stringify(limits))

  // --- somebody else's key, without a signature that stands up ---------------
  // Two outcomes and no third. This is the second one: the declaration does not
  // verify, so it is thrown away and the publisher's own takes its place. The
  // first outcome — a publication that verifies exactly as it arrived — is
  // checked below, on a site this suite actually signed.
  const theirKey = 'f'.repeat(64)
  await pick(page, [
    { name: 'index.html', type: 'text/html', text: '<h1>a mirror</h1>' },
    { name: 'spore.pub', type: 'text/plain', text: `${theirKey}\nname=Somebody Else\n` }
  ])

  await page.waitForFunction(
    () => document.getElementById('signin-dialog').open, { timeout: 20_000 })
  await page.type('#signin-label', 'Mirroring')
  await page.type('#signin-passphrase', 'a passphrase belonging to whoever mirrors')
  await page.click('#signin-continue')
  await page.waitForFunction(
    () => !document.getElementById('signin-step-confirm').hidden, { timeout: 30_000 })
  await page.click('#signin-use')
  await page.waitForFunction(
    () => !document.getElementById('signin-step-choose').hidden, { timeout: 30_000 })
  await page.select('#signin-series', '\u0000new')
  await page.type('#signin-new-series', 'mirror')
  await page.click('#signin-use-known')

  const mirrored = await settled(page, '')
  const declared = await page.evaluate(async link => {
    const { getClient } = await import('/js/swarm.js')
    const torrent = await getClient().get(/btih:([0-9a-f]{40})/.exec(link)[1])
    const file = torrent.files.find(f => /spore\.pub$/.test(f.path))
    return {
      paths: torrent.files.map(f => f.path),
      key: new TextDecoder().decode(new Uint8Array(await file.arrayBuffer()))
    }
  }, mirrored)

  check('a key that carries no signature that stands up is thrown away',
    !declared.key.includes(theirKey), declared.key.split('\n')[0].slice(0, 20))
  check('and the publisher signs it as their own instead',
    declared.paths.some(path => /spore\.sig$/.test(path)), JSON.stringify(declared.paths))

  // --- and the first outcome: a publication that still verifies ---------------
  // Taken out of the torrent the check above just signed, and handed back in.
  // This is the round trip a mirror is: nobody is asked for a passphrase,
  // because the site is already somebody's and is not about to become anybody
  // else's.
  const theirs = await page.evaluate(async link => {
    const { getClient } = await import('/js/swarm.js')
    const torrent = await getClient().get(/btih:([0-9a-f]{40})/.exec(link)[1])
    const out = []
    for (const file of torrent.files) {
      out.push({
        name: file.path.slice(file.path.indexOf('/') + 1),
        bytes: [...new Uint8Array(await file.arrayBuffer())]
      })
    }
    return out
  }, mirrored)

  await page.evaluate(files => {
    document.getElementById('share-unsigned').hidden = true
    const data = new DataTransfer()
    for (const file of files) {
      data.items.add(new File([new Uint8Array(file.bytes)], file.name))
    }
    const input = document.getElementById('files-input')
    input.files = data.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
  }, theirs)

  // Not a new link: an identical one. A publication that is not touched hashes
  // to what it hashed before, which is the strongest thing a mirror can say —
  // the copy is the original, not a copy of it.
  await page.waitForFunction(
    () => !document.getElementById('share-unsigned').hidden, { timeout: 40_000 })

  const untouched = await page.evaluate(async link => {
    const { getClient } = await import('/js/swarm.js')
    const torrent = await getClient().get(/btih:([0-9a-f]{40})/.exec(link)[1])
    const file = torrent.files.find(f => /spore\.pub$/.test(f.path))
    return {
      asked: document.getElementById('signin-dialog').open,
      said: document.getElementById('share-unsigned').textContent,
      link: document.getElementById('share-link').value,
      key: new TextDecoder().decode(new Uint8Array(await file.arrayBuffer()))
    }
  }, mirrored)

  check('a publication that still verifies is republished without being asked about',
    !untouched.asked, String(untouched.asked))
  // Identical here because both publishes reach the torrent by the same route
  // and so compute the same torrent name, which is part of the infohash. The
  // files are what is guaranteed untouched; the hash follows only when the name
  // does too.
  check('and its files are untouched, so by this route it hashes the same',
    untouched.link === mirrored, `${untouched.link.slice(-20)} vs ${mirrored.slice(-20)}`)
  check('and it keeps the key it arrived with, rather than the publisher\u2019s',
    untouched.key.split('\n')[0] === declared.key.split('\n')[0],
    untouched.key.split('\n')[0].slice(0, 20))
  check('and the publisher is told it stayed its author\u2019s',
    untouched.said.includes('still its author'), untouched.said.slice(0, 60))

  // --- a folder the Finder has touched ---------------------------------------
  // `.DS_Store` sits in essentially every folder macOS has ever opened, and
  // create-torrent drops it silently — after `spore.sig` has already hashed it.
  // The manifest then described a file the torrent did not contain, and every
  // reader, the author included, was told the site had been altered.
  const withJunk = await page.$eval('#share-link', input => input.value)
  await pick(page, [
    { name: 'index.html', type: 'text/html', text: '<h1>touched by finder</h1>' },
    { name: '.DS_Store', type: 'application/octet-stream', text: 'Bud1\u0000junk' }
  ])
  await page.waitForFunction(
    () => !document.getElementById('signin-step-choose').hidden, { timeout: 20_000 })
  await page.select('#signin-series', '\u0000new')
  await page.type('#signin-new-series', 'finder')
  await page.click('#signin-use-known')

  const tidied = await settled(page, withJunk)
  const kept = await page.evaluate(async link => {
    const { getClient } = await import('/js/swarm.js')
    const torrent = await getClient().get(/btih:([0-9a-f]{40})/.exec(link)[1])
    return torrent.files.map(f => f.path)
  }, tidied)
  check('a folder the Finder has touched publishes without its leftovers',
    !kept.some(path => path.includes('.DS_Store')), JSON.stringify(kept))

  await page.waitForFunction(
    () => !document.getElementById('author').hidden, { timeout: 30_000 })
  await page.waitForFunction(
    () => document.getElementById('author').dataset.state !== 'checking', { timeout: 30_000 })
  check('and it reads as verified rather than as tampered with',
    await page.$eval('#author', el => el.dataset.state) === 'verified',
    await page.$eval('#author', el => el.dataset.state))
  check('and the publisher is told what was left out',
    (await page.$eval('#share-unsigned', el => el.hidden ? '' : el.textContent)).includes('.DS_Store'))

  // --- a site that has already been signed once ------------------------------
  // The folder somebody re-publishes is the one they downloaded, or the one a
  // seeder wrote its version into, and both carry a spore.sig. Signing appended
  // a second one beside it, two files landed at one path, and the duplicate
  // guard refused the whole publish: a site that had ever been signed could
  // never be published again.
  await page.evaluate(() => { location.hash = '' })
  await page.waitForFunction(() => !document.getElementById('welcome').hidden, { timeout: 10_000 })

  const beforeAgain = await page.$eval('#share-link', input => input.value)
  await pick(page, [
    { name: 'index.html', type: 'text/html', text: '<h1>again</h1>' },
    { name: 'spore.sig', type: 'text/plain', text: 'spore-sig/1\nkey=' + 'a'.repeat(64) + '\nsig=b\n' }
  ])
  // This tab is signed in already, so the dialog opens at the step that asks
  // which site this is, not at the one that asks who you are.
  await page.waitForFunction(
    () => !document.getElementById('signin-step-choose').hidden, { timeout: 20_000 })
  await page.select('#signin-series', '\u0000new')
  await page.type('#signin-new-series', 'again')
  await page.click('#signin-use-known')

  // Waited for the link to *change*: a share panel left open by the publish
  // before this one made "published" true before anything had happened, and the
  // check then read the previous torrent and failed for the wrong reason.
  let againLink = null
  let refusedWhy = null
  try {
    againLink = await settled(page, beforeAgain)
  } catch (err) {
    refusedWhy = err.message
  }
  check('a site that was already signed can be published again',
    Boolean(againLink), refusedWhy ?? '')
  // The wording matters: a refused publish used to be announced as a site
  // failing to open, to somebody who had not asked for a site.
  if (refusedWhy) {
    check('and a refused publish is described as a publish, not as a failed read',
      !refusedWhy.includes('could not be opened'), refusedWhy.slice(0, 70))
  }

  const resigned = againLink === null ? [] : await page.evaluate(async link => {
    const { getClient } = await import('/js/swarm.js')
    const torrent = await getClient().get(/btih:([0-9a-f]{40})/.exec(link)[1])
    return torrent.files.map(f => f.path)
  }, againLink)
  check('and it carries one signature, not the old one and a new one',
    resigned.filter(path => /spore\.sig$/.test(path)).length === 1, JSON.stringify(resigned))

  await page.close()
}

/**
 * The thing a BitTorrent client is for: something too big to hold.
 *
 * The reader used to read the whole archive with `arrayBuffer()` and then
 * materialise every entry, so it needed a ceiling — and the ceiling was a
 * number that would have refused a film, in a client whose own file listing
 * exists so that "a video plays". The ceiling was covering an implementation,
 * not protecting anybody: the folder and picker paths never had one, because
 * WebTorrent reads a File from disk in pieces.
 *
 * A stored entry is the author's bytes verbatim, so it is handed over as a
 * slice of the file on disk and never becomes memory. The archive built here is
 * larger than every cap this branch ever carried.
 */
async function checkAnArchiveTooBigToHold () {
  const page = await browser.createBrowserContext().then(c => c.newPage())
  await page.goto(origin + '/', { waitUntil: 'load' })
  await page.waitForFunction(
    () => document.getElementById('status').textContent === 'Nothing open', { timeout: 60_000 })

  // Built in the page rather than shipped: seventy megabytes of base64 does not
  // belong in a source file, and a stored zip is a header, the bytes, and an
  // index, which is short enough to write here.
  const built = await page.evaluate(async megabytes => {
    const table = new Uint32Array(256)
    for (let i = 0; i < 256; i++) {
      let c = i
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      table[i] = c >>> 0
    }
    const crc32 = bytes => {
      let crc = 0xffffffff
      for (let i = 0; i < bytes.length; i++) crc = table[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8)
      return (crc ^ 0xffffffff) >>> 0
    }

    // Incompressible on purpose, which is also why a real mp4 is stored.
    const movie = new Uint8Array(megabytes * 1024 * 1024)
    for (let i = 0; i < movie.length; i++) movie[i] = (i * 2654435761) & 0xff

    const page = new TextEncoder().encode(
      '<!doctype html><meta charset="utf-8"><title>film</title><h1>Film</h1>')

    const parts = []
    const central = []
    let offset = 0

    for (const [name, bytes] of [['film/index.html', page], ['film/movie.mp4', movie]]) {
      const nameBytes = new TextEncoder().encode(name)
      const crc = crc32(bytes)

      const local = new DataView(new ArrayBuffer(30))
      local.setUint32(0, 0x04034b50, true)
      local.setUint16(4, 20, true)
      local.setUint16(8, 0, true) // stored
      local.setUint32(14, crc, true)
      local.setUint32(18, bytes.length, true)
      local.setUint32(22, bytes.length, true)
      local.setUint16(26, nameBytes.length, true)

      const entry = new DataView(new ArrayBuffer(46))
      entry.setUint32(0, 0x02014b50, true)
      entry.setUint16(4, 20, true)
      entry.setUint16(6, 20, true)
      entry.setUint16(10, 0, true) // stored
      entry.setUint32(16, crc, true)
      entry.setUint32(20, bytes.length, true)
      entry.setUint32(24, bytes.length, true)
      entry.setUint16(28, nameBytes.length, true)
      entry.setUint32(42, offset, true)

      parts.push(new Uint8Array(local.buffer), nameBytes, bytes)
      central.push(new Uint8Array(entry.buffer), nameBytes)
      offset += 30 + nameBytes.length + bytes.length
    }

    const indexSize = central.reduce((sum, part) => sum + part.length, 0)
    const end = new DataView(new ArrayBuffer(22))
    end.setUint32(0, 0x06054b50, true)
    end.setUint16(8, 2, true)
    end.setUint16(10, 2, true)
    end.setUint32(12, indexSize, true)
    end.setUint32(16, offset, true)

    const archive = new File([...parts, ...central, new Uint8Array(end.buffer)],
      'film.zip', { type: 'application/zip' })

    window.__film = archive
    const { filesFromZip } = await import('/js/zip.js')
    const unpacked = await filesFromZip(archive)
    return {
      archive: archive.size,
      files: unpacked.files.map(file => ({ path: file.fullPath, size: file.size }))
    }
  }, 70)

  const movie = built.files.find(file => file.path.endsWith('.mp4'))
  check('an archive far larger than any cap this branch ever had is accepted',
    built.archive > 70_000_000, `${Math.round(built.archive / 1e6)} MB`)
  check('and the stored file comes out whole',
    movie && movie.size === 70 * 1024 * 1024, JSON.stringify(built.files))

  // And it can be signed, which is the half that was still false: signing read
  // every file into memory at once to hash it, so a site with a film in it died
  // during "Hashing 2 files…" — defeating the very ceiling this branch removed.
  await page.evaluate(() => {
    const data = new DataTransfer()
    data.items.add(window.__film)
    const input = document.getElementById('files-input')
    input.files = data.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })

  await page.waitForFunction(
    () => document.getElementById('signin-dialog').open, { timeout: 60_000 })
  await page.type('#signin-label', 'Film')
  await page.type('#signin-passphrase', 'a passphrase for something with a film in it')
  await page.click('#signin-continue')
  await page.waitForFunction(
    () => !document.getElementById('signin-step-confirm').hidden, { timeout: 60_000 })
  await page.click('#signin-use')
  await page.waitForFunction(
    () => !document.getElementById('signin-step-choose').hidden, { timeout: 60_000 })
  await page.select('#signin-series', '\u0000new')
  await page.type('#signin-new-series', 'film')
  await page.click('#signin-use-known')

  const link = await settled(page, '')
  const seeded = await page.evaluate(async magnet => {
    const { getClient } = await import('/js/swarm.js')
    const torrent = await getClient().get(/btih:([0-9a-f]{40})/.exec(magnet)[1])
    return torrent.files.map(f => ({ path: f.path, length: f.length }))
  }, link)

  check('a site with a film in it can be signed without the tab dying',
    seeded.some(f => f.path.endsWith('.mp4') && f.length === 70 * 1024 * 1024),
    JSON.stringify(seeded.map(f => `${f.path} ${Math.round(f.length / 1e6)}MB`)))
  check('and the signature covers it',
    seeded.some(f => /spore\.sig$/.test(f.path)), JSON.stringify(seeded.map(f => f.path)))

  // The half that matters, and the one the suite was missing: a reader checking
  // it. Seventy-three megabytes is past the size the platform's digest takes in
  // one go, so this verdict is reached by streaming the film out of the torrent
  // through our own hash — the path that did not exist an hour ago, and the one
  // that used to make a gate tell an author their film had been altered.
  await page.waitForFunction(
    () => !document.getElementById('author').hidden, { timeout: 60_000 })
  await page.waitForFunction(
    () => document.getElementById('author').dataset.state !== 'checking', { timeout: 120_000 })
  check('and a reader checks the film itself, streaming it, and says verified',
    await page.$eval('#author', el => el.dataset.state) === 'verified',
    await page.$eval('#author', el => el.dataset.state))

  // The other side of it: there is no size at which a reader stops being able
  // to check a site. A file larger than the platform's digest will take is
  // streamed through our own, so a verdict of "altered" can never come from a
  // limit that is ours.
  const verdicts = await page.evaluate(async () => {
    const source = await (await fetch('/js/app.js')).text()
    const from = source.indexOf('async function verifyContent')
    const body = source.slice(from, from + source.slice(from).indexOf('\n}\n'))
    return {
      hasNoCap: !body.includes('MAX_HASHABLE_BYTES'),
      neverAccuses: !/status: 'broken'[\s\S]{0,80}could not be read/.test(body)
    }
  })
  check('a file too large for one buffer is streamed, not refused or blamed',
    verdicts.hasNoCap && verdicts.neverAccuses, JSON.stringify(verdicts))

  // The cost of that — verification pulling a whole large site off the swarm
  // to fill in a chip — is checked for real, not by reading the source, in
  // checkLargeSitesFetchedAsRead: a signed site past WHOLE_SITE_BYTES stays
  // fetched as it is read, and reads as unverified.

  await page.close()
}

/**
 * Every shape of input, published for real, and the two answers compared.
 *
 * This is the branch's one real hazard written down as a table. The publisher
 * decides what a site is before a torrent exists; the reader decides after,
 * from paths BitTorrent has rearranged — it wraps a multi-file torrent in one
 * folder, strips at most one shared level, and for a single file keeps only the
 * basename. Every serious defect here was those two answers differing on a
 * shape nobody had tried, so the shapes are tried.
 */
async function checkEveryShapeAgrees () {
  const page = await browser.createBrowserContext().then(c => c.newPage())
  await page.goto(origin + '/', { waitUntil: 'load' })
  await page.waitForFunction(
    () => document.getElementById('status').textContent === 'Nothing open', { timeout: 30_000 })

  const shapes = [
    ['a folder', ['site/index.html', 'site/a.css'], 'site'],
    ['a folder holding one file', ['site/index.html'], 'site'],
    ['a page nested on its own', ['site/docs/index.html'], 'site'],
    ['a page nested with a sibling', ['site/docs/index.html', 'site/docs/a.css'], 'site'],
    ['loose files', ['index.html', 'a.css'], null],
    ['one page', ['post.html'], null],
    ['one page, nested', ['site/docs/post.html'], null],
    ['two folders at once', ['site/index.html', 'other/x.txt'], null]
  ]

  const answers = await page.evaluate(async cases => {
    const { publish } = await import('/js/publish.js')
    const { asSite, entryFor, findEntry } = await import('/js/site.js')

    const out = []
    for (const [label, paths, folder] of cases) {
      const files = paths.map(path => {
        const file = new File(['x'], path.split('/').pop(), { type: 'text/html' })
        file.fullPath = path
        return file
      })
      const site = asSite(files)
      const publisher = entryFor(site.files)
      const torrent = await publish(site.files, folder ?? site.name)
      out.push({ label, publisher, reader: findEntry(torrent) })
    }
    return out
  }, shapes)

  for (const answer of answers) {
    check(`publisher and reader agree about ${answer.label}`,
      Boolean(answer.publisher) === Boolean(answer.reader),
      `${answer.publisher ?? 'a list'} / ${answer.reader ?? 'a list'}`)
  }

  await page.close()
}

/**
 * Our two ideas of a junk file, against the library's two, on real input.
 *
 * `create-torrent` has two rules and applies them to two kinds of input. Handed
 * a *list of files* it drops names that begin with a dot and match its list.
 * Handed a *directory* it walks it, dropping every hidden entry and every name
 * on the list whether or not it begins with a dot — and that one cannot be
 * turned off, because `filterJunkFiles` never reaches a path.
 *
 * The gate hands over a list and the seeder hands over a directory, so both
 * rules are copied and both have to be exact. Too broad and the torrent carries
 * a file the signature never covered; too narrow and the signature covers a
 * file the torrent never carried. Both read to a reader as tampering.
 *
 * Checked against the library itself rather than against the list it was copied
 * from, because a copy verified only against its own origin is not verified.
 */
async function checkJunkRulesMatchTheLibrary () {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const createTorrent = (await import('create-torrent')).default
  const { isJunkPath, skippedWhenWalking } =
    await import(`file://${process.cwd()}/js/manifest.js`)

  const names = [
    'index.html', 'photo.jpg', '.DS_Store', '._preview.jpg', '.gitignore',
    'Thumbs.db', '.hidden', 'npm-debug.log', '.swap.swp', 'desktop.ini'
  ]
  const build = opts => new Promise((resolve, reject) =>
    createTorrent(opts.input, opts.options ?? {}, (err, buf) => err ? reject(err) : resolve(buf)))

  // --- the rule for a directory, which is the seeder's ------------------------
  const dir = await mkdtemp(join(tmpdir(), 'spore-junk-'))
  try {
    for (const name of names) await writeFile(join(dir, name), 'x')
    const walked = new Set((await parseTorrentFile(await build({ input: dir })))
      .files.map(file => file.path.split('/').slice(1).join('/')))

    const wrong = names.filter(name => skippedWhenWalking(name) === walked.has(name))
    check('the seeder skips exactly what the library skips walking a directory',
      wrong.length === 0, wrong.length ? `disagreed about ${wrong.join(', ')}` : `${names.length} names`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }

  // --- and the rule for a list of files, which is the gate's -------------------
  const listed = names.map(name => {
    const buffer = Buffer.from('x')
    buffer.name = name
    buffer.fullPath = `site/${name}`
    return buffer
  })
  const inTorrent = new Set((await parseTorrentFile(await build({
    input: listed, options: { name: 'site' }
  }))).files.map(file => file.path.split('/').slice(1).join('/')))

  const off = names.filter(name => isJunkPath(name) === inTorrent.has(name))
  check('and the gate drops exactly what the library drops from a list',
    off.length === 0, off.length ? `disagreed about ${off.join(', ')}` : `${names.length} names`)
}

/** parse-torrent, which is CommonJS-ish depending on the version. */
async function parseTorrentFile (buffer) {
  const mod = await import('parse-torrent')
  return (mod.default ?? mod)(buffer)
}

/**
 * The agreement, on shapes nobody chose.
 *
 * `checkEveryShapeAgrees` tries eight layouts I thought of, which is exactly the
 * weakness every defect on this branch exploited: the publisher and the reader
 * agreed on everything anyone had tried. This tries a hundred and twenty nobody
 * tried, building each torrent for real so the comparison is against what
 * `create-torrent` actually does rather than against my reading of it.
 *
 * Seeded, so a failure is reproducible: the seed is printed with the result.
 */
async function checkShapesNobodyChose () {
  const createTorrent = (await import('create-torrent')).default
  const { asSite, entryFor, findEntry } = await import(`file://${process.cwd()}/js/site.js`)

  const seed = Number(process.env.SPORE_SHAPES_SEED ?? 20260915)
  let state = seed
  const random = () => (state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
  const pick = list => list[Math.floor(random() * list.length)]

  const folders = ['site', 'docs', 'a', 'b', 'assets']
  const leaves = ['index.html', 'post.html', 'a.css', 'photo.jpg', 'notes.txt']
  const shape = () => [...Array(Math.floor(random() * 3))]
    .map(() => pick(folders)).concat(pick(leaves)).join('/')

  const disagreed = []
  for (let i = 0; i < 120; i++) {
    const paths = [...new Set([...Array(1 + Math.floor(random() * 4))].map(shape))]
    const files = paths.map(path => {
      const file = new File(['x'], path.split('/').pop())
      file.fullPath = path
      return file
    })

    const site = asSite(files)
    const publisher = entryFor(site.files)
    const options = site.files.length === 1
      ? { filterJunkFiles: false }
      : { name: site.name ?? 'site', filterJunkFiles: false }

    const torrent = await parseTorrentFile(await new Promise((resolve, reject) =>
      createTorrent(site.files, options, (err, buf) => err ? reject(err) : resolve(buf))))
    // Through `findEntry`, which is the function the viewer itself calls, on a
    // torrent-shaped object. The rule underneath is not exported: a second
    // entry rule reachable from outside is the thing most likely to be picked
    // up by mistake later.
    const reader = findEntry({ files: torrent.files.map(file => ({ path: file.path })) })

    if (Boolean(publisher) !== Boolean(reader)) {
      disagreed.push(`${JSON.stringify(paths)} -> ${publisher} / ${reader}`)
    }
  }

  check('publisher and reader agree on a hundred and twenty shapes nobody chose',
    disagreed.length === 0,
    disagreed.length ? `seed ${seed}: ${disagreed[0]}` : `seed ${seed}`)
}

/**
 * A real archive with more files in it than the reader will take.
 *
 * Built here rather than shipped, because a forged count is a different thing:
 * an end record claiming forty thousand entries that holds one is simply a
 * damaged archive, and refusing it as damaged is correct. What has to be
 * refused *by name* is an archive that really does carry more files than a
 * browser should turn into that many Files, torrent entries, manifest lines and
 * rows in a list.
 */
async function checkAnArchiveWithTooManyFiles () {
  const { filesFromZip, ZipError } =
    await import(`file://${process.cwd()}/js/zip.js`)
  const { ZIP_MAX_ENTRIES } = await import(`file://${process.cwd()}/js/config.js`)

  const archive = storedZip([...Array(ZIP_MAX_ENTRIES + 500)]
    .map((_, i) => [`f${i}.txt`, new TextEncoder().encode('x')]))

  let refused = null
  try {
    await filesFromZip(new File([archive], 'many.zip', { type: 'application/zip' }))
  } catch (err) {
    refused = err
  }
  check('an archive really holding more files than the reader takes is refused by name',
    refused instanceof ZipError && refused.message.includes(`more than ${ZIP_MAX_ENTRIES}`),
    refused?.message?.slice(0, 70) ?? 'it was accepted')
}

/** A zip with every entry stored, which is all these checks need. */
function storedZip (entries) {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[i] = c >>> 0
  }
  const crc32 = bytes => {
    let crc = 0xffffffff
    for (let i = 0; i < bytes.length; i++) crc = table[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8)
    return (crc ^ 0xffffffff) >>> 0
  }

  const parts = []
  const central = []
  let offset = 0

  for (const [name, bytes] of entries) {
    const nameBytes = new TextEncoder().encode(name)
    const crc = crc32(bytes)

    const local = new DataView(new ArrayBuffer(30))
    local.setUint32(0, 0x04034b50, true)
    local.setUint16(4, 20, true)
    local.setUint32(14, crc, true)
    local.setUint32(18, bytes.length, true)
    local.setUint32(22, bytes.length, true)
    local.setUint16(26, nameBytes.length, true)

    const record = new DataView(new ArrayBuffer(46))
    record.setUint32(0, 0x02014b50, true)
    record.setUint16(4, 20, true)
    record.setUint16(6, 20, true)
    record.setUint32(16, crc, true)
    record.setUint32(20, bytes.length, true)
    record.setUint32(24, bytes.length, true)
    record.setUint16(28, nameBytes.length, true)
    record.setUint32(42, offset, true)

    parts.push(new Uint8Array(local.buffer), nameBytes, bytes)
    central.push(new Uint8Array(record.buffer), nameBytes)
    offset += 30 + nameBytes.length + bytes.length
  }

  const indexSize = central.reduce((sum, part) => sum + part.length, 0)
  const end = new DataView(new ArrayBuffer(22))
  end.setUint32(0, 0x06054b50, true)
  end.setUint16(8, entries.length, true)
  end.setUint16(10, entries.length, true)
  end.setUint32(12, indexSize, true)
  end.setUint32(16, offset, true)

  return new Blob([...parts, ...central, new Uint8Array(end.buffer)])
}

/**
 * Our SHA-256, against the published vectors and against the platform's.
 *
 * Writing a hash is usually a bad idea and this is the narrow case where it is
 * not: it is completely specified, completely testable, has no key and no
 * secret, and a mistake produces numbers that do not match rather than a
 * signature somebody can forge. What makes it defensible is this check — not
 * that it was written carefully, but that it is compared against
 * `crypto.subtle.digest` at every boundary that matters, on every run.
 *
 * It exists because the platform has no streaming digest, and without one there
 * was a size above which a site could not be signed, could not be verified, and
 * was reported to its readers as altered.
 */
async function checkOurSha256 () {
  const { Sha256, digestBlob } = await import(`file://${process.cwd()}/js/sha256.js`)
  const hex = bytes => [...bytes].map(b => b.toString(16).padStart(2, '0')).join('')
  const utf8 = new TextEncoder()

  // FIPS 180-4 / RFC 6234.
  const vectors = [
    ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
    ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
    ['abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1']
  ]
  const wrong = vectors.filter(([input, want]) =>
    hex(new Sha256().update(utf8.encode(input)).digest()) !== want)

  const million = new Sha256()
  for (let i = 0; i < 1000; i++) million.update(utf8.encode('a'.repeat(1000)))
  const millionOk = hex(million.digest()) ===
    'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0'

  check('our SHA-256 produces the published vectors',
    wrong.length === 0 && millionOk,
    wrong.length ? `wrong for ${JSON.stringify(wrong[0][0].slice(0, 20))}` : 'four of four')

  // Every length where the block and padding arithmetic changes behaviour.
  const sizes = [0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129, 1000, 65_536, 1_000_003]
  const differed = []
  for (const size of sizes) {
    const bytes = new Uint8Array(size)
    for (let i = 0; i < size; i++) bytes[i] = (i * 31) & 0xff
    const ours = hex(new Sha256().update(bytes).digest())
    const theirs = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))
    if (ours !== theirs) differed.push(size)
  }
  check('and agrees with the platform at every boundary that matters',
    differed.length === 0,
    differed.length ? `differed at ${differed.join(', ')}` : `${sizes.length} sizes`)

  // Fed in pieces of uneven size, which is how a stream actually arrives.
  const big = new Uint8Array(3_000_000)
  for (let i = 0; i < big.length; i++) big[i] = (i * 7) & 0xff
  const uneven = new Sha256()
  for (let at = 0; at < big.length;) {
    const step = 1 + ((at * 13) % 100_000)
    uneven.update(big.subarray(at, Math.min(at + step, big.length)))
    at += step
  }
  const native = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', big)))
  check('and arrives at the same answer in uneven pieces, and through a Blob',
    hex(uneven.digest()) === native && hex(await digestBlob(new Blob([big]))) === native)
}

/**
 * Reading a site must not depend on being able to store one.
 *
 * Browsers set to block site data give a failing or hanging IndexedDB, and the
 * gate used to take that personally: `render()` awaited `isKept()`, and an
 * unopenable database turned into "Spore is broken" rather than "offline
 * storage is unavailable". Simulated here by making `indexedDB.open` hang, the
 * worst case, since a promise that never settles is what actually wedged it.
 */
async function checkSurvivesDeadStorage (page) {
  const wedged = await browser.createBrowserContext()
  const victim = await wedged.newPage()

  await victim.evaluateOnNewDocument(() => {
    indexedDB.open = () => ({ // never fires an event, either way
      set onsuccess (_) {}, set onerror (_) {}, set onblocked (_) {}, set onupgradeneeded (_) {}
    })
  })

  await victim.goto(origin + '/', { waitUntil: 'load' })
  await victim.waitForFunction(
    () => document.getElementById('status').textContent === 'Nothing open',
    { timeout: 30_000 }).catch(() => {})
  check('the gate finishes booting even when IndexedDB never answers',
    (await victim.$eval('#status', el => el.textContent)) === 'Nothing open',
    await victim.$eval('#status', el => el.textContent))

  const hash = await victim.evaluate(async (site, paths) => {
    const files = []
    for (const path of paths) {
      const res = await fetch(`/${site}/${path}`)
      const file = new File([await res.blob()], path.split('/').pop())
      file.fullPath = `${site}/${path}`
      files.push(file)
    }
    const { publish } = await import('/js/publish.js')
    return (await publish(files, site)).infoHash
  }, SITE, SITE_FILES)

  await victim.evaluate(h => { location.hash = h }, hash)
  const shown = await victim.waitForFunction(() => {
    const frame = document.getElementById('viewer')
    return !frame.hidden && frame.src.includes('/webtorrent/')
  }, { timeout: 30_000 }).then(() => true, () => false)
  check('a site still opens when offline storage is unavailable', shown,
    await victim.$eval('#notice', el => el.textContent.slice(0, 80)))

  await wedged.close()
}

/**
 * Publishing through the actual UI, not by calling publish() directly.
 *
 * This is the path a reader uses and it was broken while every other check
 * passed: the drop was only handled on the dashed box, so a folder dropped
 * anywhere else fell through to the browser, which navigated away from the
 * gate to open the file.
 *
 * A real folder drag cannot be synthesised — `webkitGetAsEntry` needs one from
 * the OS — so this covers the wiring and the flat-file fallback around it.
 */
async function checkPublishingByDrop (page) {
  await page.evaluate(() => { location.hash = '' })
  await page.waitForFunction(() => !document.getElementById('welcome').hidden, { timeout: 10_000 })

  const handled = await page.evaluate(() => {
    const data = new DataTransfer()
    data.items.add(new File(['<h1>dropped</h1>'], 'index.html', { type: 'text/html' }))

    const dropOn = target => {
      const event = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data })
      target.dispatchEvent(event)
      return event.defaultPrevented
    }
    return {
      dropzone: dropOn(document.getElementById('dropzone')),
      body: dropOn(document.body),
      header: dropOn(document.querySelector('.chrome'))
    }
  })
  check('a folder dropped on the drop zone is handled', handled.dropzone)
  check('a folder dropped anywhere else on the page is handled too, not opened by the browser',
    handled.body && handled.header, JSON.stringify(handled))

  // Publishing now asks whether to sign first. This check is about the drop, so
  // it answers the question the way a publisher in a hurry would.
  await page.waitForFunction(
    () => document.getElementById('signin-dialog').open, { timeout: 20_000 })
  await page.click('#signin-skip')

  await page.waitForFunction(() => !document.getElementById('share').hidden, { timeout: 30_000 })
  const link = await page.$eval('#share-link', input => input.value)
  check('dropping publishes and offers a shareable link', link.includes('#magnet:?xt=urn:btih:'), link.slice(0, 60))

  // Dragging must announce itself across the whole window, or readers aim at
  // the dashed box, miss, and conclude that dropping does not work.
  const overlay = await page.evaluate(() => {
    const data = new DataTransfer()
    data.items.add(new File([''], 'x.html'))
    document.body.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: data }))
    const shown = getComputedStyle(document.getElementById('drop-overlay')).display
    document.body.dispatchEvent(new DragEvent('dragleave', { bubbles: true, cancelable: true, dataTransfer: data }))
    return { shown, hidden: getComputedStyle(document.getElementById('drop-overlay')).display }
  })
  check('dragging a file over the page shows where it can be dropped',
    overlay.shown === 'flex' && overlay.hidden === 'none', JSON.stringify(overlay))
}

/**
 * Keeping a site is the only thing that writes to disk, so it gets checked the
 * same way: nothing stored until asked, and everything gone when forgotten.
 */
async function checkKeepingOffline (page, infoHash) {
  const stored = () => page.evaluate(async () => {
    const { listSites } = await import('/js/idb.js')
    return (await listSites()).map(s => s.infoHash)
  })

  check('nothing is on disk before the reader asks', (await stored()).length === 0)

  prompts.length = 0
  await page.click('#keep-toggle')
  await page.waitForFunction(() => !document.getElementById('kept').hidden, { timeout: 30_000 })
  check('keeping a site on this device asks first',
    prompts.some(text => text.includes('Keep this site on this device?')), prompts[0]?.split('\n')[0])
  check('the site is stored under its infohash', (await stored()).includes(infoHash))
  check('the kept site is listed with a way to forget it',
    await page.$eval('#kept-list', list => list.children.length === 1 &&
      !!list.querySelector('button')))

  // Keeping a site must not cost you the ability to pass it on. The list used
  // to link to a bare infohash, which opens here — the bytes are already on
  // disk — and is useless to anyone else, because it names the content and
  // says nothing about where to ask for it.
  const keptLink = await page.$eval('#kept-list a', a => a.getAttribute('href'))
  check('a kept site is listed by a link a friend could actually open',
    keptLink.startsWith('#magnet:?xt=urn:btih:') && keptLink.includes('tr='),
    keptLink.slice(0, 70))

  // And any open site can be handed over, however it was reached.
  await page.click('#share-open')
  await page.waitForFunction(() => !document.getElementById('share').hidden, { timeout: 10_000 })
  const shared = await page.$eval('#share-link', input => input.value)
  check('any site on screen offers a shareable link, not just a freshly published one',
    shared.includes('#magnet:?xt=urn:btih:' + infoHash) && shared.includes('tr='),
    shared.slice(0, 80))
  check('and it does not claim the reader just published it',
    !/Published\./.test(await page.$eval('#share-intro', el => el.textContent)),
    await page.$eval('#share-intro', el => el.textContent.trim().slice(0, 40)))
  await page.click('#share-dismiss')

  // The payoff: a kept site comes back complete, with no peer to ask.
  const restored = await page.evaluate(async hash => {
    const { restoreAll } = await import('/js/keep.js')
    const { getClient } = await import('/js/swarm.js')
    const client = getClient()
    const torrent = await client.get(hash)
    await torrent.destroy()                    // as if the tab had been closed
    const result = await restoreAll(client)
    const back = await client.get(hash)
    return { ...result, done: !!back?.done, progress: back?.progress }
  }, infoHash)
  check('a kept site reloads from disk, complete, with no peers',
    restored.restored === 1 && restored.done === true,
    `restored ${restored.restored}, progress ${restored.progress}`)

  // Kept sites are managed from the welcome screen, so go back to it first.
  await page.evaluate(() => { location.hash = '' })
  await page.waitForFunction(() => !document.getElementById('welcome').hidden, { timeout: 10_000 })
  check('the welcome screen reports what is being seeded from disk',
    (await page.$eval('#peers', el => el.textContent)).includes('1 kept site'),
    await page.$eval('#peers', el => el.textContent))

  await page.click('#kept-list button')
  await page.waitForFunction(() => document.getElementById('kept').hidden, { timeout: 10_000 })
  check('forgetting a site removes it from disk', (await stored()).length === 0)

  const chunks = await page.evaluate(() => new Promise(resolve => {
    const open = indexedDB.open('spore')
    open.onsuccess = () => {
      const count = open.result.transaction('chunks').objectStore('chunks').count()
      count.onsuccess = () => resolve(count.result)
    }
    open.onerror = () => resolve(-1)
  }))
  check('forgetting deletes the stored bytes, not just the record', chunks === 0, `${chunks} chunks left`)

  // The copy restored from disk read its pieces from what was just deleted:
  // it is closed, not left serving pieces that are gone.
  const stillOpen = await page.evaluate(async hash => Boolean(await (await import('/js/swarm.js')).getClient().get(hash)), infoHash)
  check('forgetting closes the copy that read from disk', !stillOpen)

  // Published again, from the same files and so under the same infohash, for
  // the checks after this one, as a reader would to share it once more.
  const again = await page.evaluate(async (site, paths) => {
    const files = []
    for (const path of paths) {
      const res = await fetch(`/${site}/${path}`)
      const file = new File([await res.blob()], path.split('/').pop())
      file.fullPath = `${site}/${path}`
      files.push(file)
    }
    const { publish } = await import('/js/publish.js')
    return (await publish(files, site)).infoHash
  }, SITE, SITE_FILES)
  check('(the same files published again are the same site)', again === infoHash, again)
}

/**
 * A site nobody seeds gets a page, and the logo gets you out of it.
 *
 * An infohash with no seeder is the swarm's version of a dead URL, so it earns
 * what a web server gives one: a 404 that explains itself. Uses a hash nothing
 * can possibly be seeding, and a shortened timeout so the check does not sit
 * through the full minute the gate allows a real swarm.
 */
async function checkMissingSiteAndHome (page) {
  const missing = 'ffffffffffffffffffffffffffffffffffffffff'

  // A magnet with a typo in it must be refused at once, not waited on. This is
  // the shape a reader actually hits: one wrong character in a pasted link,
  // which WebTorrent accepts without complaint and then waits out in full.
  await page.evaluate(() => {
    location.hash = 'magnet:?xt=urn:btih:ba62786619c7e7b0ccfdqdd1c660cd24c53e6d8b&dn=x'
  })
  await wait(2500)
  const typo = await page.evaluate(() => ({
    hidden: document.getElementById('error').hidden,
    code: document.getElementById('error-code').textContent,
    detail: document.getElementById('error-detail').textContent.slice(0, 60)
  }))
  check('a magnet with a typo is refused immediately, not waited on',
    typo.hidden === false && typo.code === '???', JSON.stringify(typo))

  // Deliberately the slow path. An earlier version of this check faked the
  // failure by emitting an error on the torrent, which took the generic branch
  // and never exercised the 404 at all — it passed while proving nothing. This
  // waits out the real timeout so the real error travels the real route.
  await page.evaluate(hash => { location.hash = hash }, missing)

  // Polled in short steps rather than one long waitForFunction: the browser is
  // launched with a 30s protocolTimeout, which aborts any single CDP call that
  // outlives it — including a wait. That is what made an earlier version of
  // this check read the page's defaults and report a passing 404 it had never
  // actually seen.
  let shown = false
  for (let waited = 0; waited < 90_000 && !shown; waited += 2000) {
    await wait(2000)
    shown = await page.evaluate(() => !document.getElementById('error').hidden)
  }

  const view = await page.evaluate(() => ({
    code: document.getElementById('error-code').textContent,
    title: document.getElementById('error-title').textContent,
    ref: document.getElementById('error-ref').textContent,
    welcomeHidden: document.getElementById('welcome').hidden,
    viewerHidden: document.getElementById('viewer').hidden
  }))
  check('a site nobody is seeding gets a 404 page, not a red line',
    shown && view.code === '404' && view.viewerHidden, JSON.stringify(view))
  check('the missing-site page names the address that failed',
    view.ref === missing, view.ref)

  // The landing page's own field is the primary call to action, so it has to
  // navigate exactly like the address bar in the chrome does.
  await page.click('#home')
  await page.waitForFunction(() => !document.getElementById('welcome').hidden, { timeout: 10_000 })
  await page.$eval('#visit', (input, value) => { input.value = value }, missing)
  await page.click('#visit-form button')
  await wait(1500)
  check('the landing page field opens what it is given',
    (await page.evaluate(() => location.hash)) === '#' + missing,
    await page.evaluate(() => location.hash))

  // The logo is the way back, and it should leave a clean URL behind it.
  await page.click('#home')
  await page.waitForFunction(() => !document.getElementById('welcome').hidden, { timeout: 10_000 })
  const home = await page.evaluate(() => ({
    hash: location.hash,
    welcome: !document.getElementById('welcome').hidden,
    error: document.getElementById('error').hidden
  }))
  check('the logo goes home, leaving no stray fragment behind',
    home.welcome && home.error && home.hash === '', JSON.stringify(home))

  // And the browser's own back button still works across that transition.
  await page.goBack()
  await wait(1500)
  check('back returns to the address that was open',
    (await page.evaluate(() => location.hash)) === '#' + missing,
    await page.evaluate(() => location.hash))
  await page.evaluate(() => history.pushState(null, '', location.pathname))
  await page.evaluate(() => { location.hash = '' })
}

/**
 * One peer tells another that a site has a newer version.
 *
 * The point of the whole slice, and it cannot be faked: two independent
 * browser contexts, two WebTorrent clients, a real swarm, and a signed record
 * crossing a real wire through the BEP 10 extension handshake.
 *
 * The publisher seeds v1 and holds a record naming v2. The reader opens v1,
 * connects, and must end up with v2's infohash — having verified it against
 * the key carried inside v1's own content.
 */
async function checkUpdateOverTheWire () {
  const publisher = await browser.createBrowserContext().then(c => c.newPage())
  const reader = await browser.createBrowserContext().then(c => c.newPage())

  for (const page of [publisher, reader]) {
    await page.goto(origin + '/', { waitUntil: 'load' })
    await page.waitForFunction(
      () => document.getElementById('status').textContent === 'Nothing open', { timeout: 30_000 })
  }

  // The publisher makes an identity, publishes v1 carrying its spore.pub, then
  // publishes v2 and signs a record naming it.
  const published = await publisher.evaluate(async () => {
    const { createIdentity, formatSporePub } = await import('/js/identity.js')
    const { signUpdate } = await import('/js/record.js')
    const { seedTorrent } = await import('/js/swarm.js')
    const { watchForUpdates } = await import('/js/updates.js')

    const me = await createIdentity()
    const pub = formatSporePub(me.hex, 'Test Author')

    const version = async (body, name) => {
      const files = [
        new File([body], 'index.html', { type: 'text/html' }),
        new File([pub], 'spore.pub', { type: 'text/plain' })
      ]
      files[0].fullPath = `${name}/index.html`
      files[1].fullPath = `${name}/spore.pub`
      return await seedTorrent(files, { name })
    }

    const v1 = await version('<h1>version one</h1>', 'site-v1')
    const v2 = await version('<h1>version two</h1>', 'site-v2')

    const record = await signUpdate(me.privateKey, me.publicKey, v2.infoHash, 2)

    // Offer it to anyone who joins v1's swarm — the seeder's whole job here.
    watchForUpdates(v1, {
      publicKey: () => me.publicKey,
      offer: () => record,
      onUpdate: () => {}
    })

    return { key: me.hex, v1: v1.infoHash, v2: v2.infoHash, magnet: v1.magnetURI }
  })
  check('the publisher seeded two versions and signed a successor',
    /^[0-9a-f]{40}$/.test(published.v1) && published.v1 !== published.v2, published.v2)

  // Joining v1's swarm with a watcher installed, expecting `keyHex` to be the
  // author. Records land in `window.__seen`, refusals in `window.__rejected`.
  //
  // The watcher goes on through openTorrent's join hook, which runs the moment
  // the torrent is added — before metadata, and so before any peer handshakes.
  // Attaching after the await would be too late: the wire would already exist
  // and would never have advertised sp_update, so the publisher, which decides
  // what to send from the peer's handshake, would never send us one.
  const joinAndWatch = async (page, magnet, keyHex) => page.evaluate(async (magnet, keyHex) => {
    const { fromHex } = await import('/js/bencode.js')
    const { openTorrent } = await import('/js/swarm.js')
    const { watchForUpdates } = await import('/js/updates.js')

    window.__seen = null
    window.__rejected = []

    let torrent
    // Started, never awaited. Joining a swarm takes as long as it takes, and an
    // evaluate that outlives the browser's protocolTimeout is killed mid-wait —
    // which the suite then reports as a failure of whatever it was testing.
    window.__joined = openTorrent(magnet, joined => watchForUpdates(torrent = joined, {
      // In the gate this comes from the site's own spore.pub; passed in here so
      // the check does not also depend on reading a file out of the torrent.
      publicKey: () => fromHex(keyHex),
      offer: () => null,
      currentInfoHash: () => torrent.infoHash,
      onRejected: reason => window.__rejected.push(reason),
      onUpdate: update => { window.__seen = update }
    }))
  }, magnet, keyHex)

  // Polled from the outside in short calls: a single evaluate that waits half a
  // minute outruns the browser's protocolTimeout and is killed mid-wait, which
  // looks exactly like failure.
  const settle = async (page, read, ms = 40_000) => {
    let value = await page.evaluate(read)
    for (let waited = 0; waited < ms; waited += 2000) {
      if (Array.isArray(value) ? value.length : value) break
      await wait(2000)
      value = await page.evaluate(read)
    }
    return value
  }

  // The reader joins v1 knowing only its magnet, and must learn v2 from a peer.
  await joinAndWatch(reader, published.magnet, published.key)
  const learned = await settle(reader, () => window.__seen)
  check('a reader on the old version learns the new one from a peer',
    learned?.infoHash === published.v2 && learned?.seq === 2,
    JSON.stringify(learned ?? await reader.evaluate(() => window.__rejected.slice(0, 3))))

  // The same exchange for a peer expecting a different author. It needs its own
  // browser context rather than a second watcher on the reader's torrent: the
  // publisher offers its record once, when a peer's handshake tells it the peer
  // speaks sp_update, so only a peer that joins fresh is ever sent one.
  const stranger = await browser.createBrowserContext().then(c => c.newPage())
  await stranger.goto(origin + '/', { waitUntil: 'load' })
  // Waited for, like the other two. `load` only means the HTML arrived; the
  // swarm client is started during boot, and joining before that produces a
  // page that quietly never joins anything.
  await stranger.waitForFunction(
    () => document.getElementById('status').textContent === 'Nothing open', { timeout: 30_000 })

  const otherKey = await stranger.evaluate(async () => {
    const { createIdentity } = await import('/js/identity.js')
    return (await createIdentity()).hex
  })
  await joinAndWatch(stranger, published.magnet, otherKey)

  const refused = await settle(stranger, () => window.__rejected, 30_000)
  check('a record signed by anyone but the key the reader expects is refused',
    refused.some(r => /different key/.test(r)) && !(await stranger.evaluate(() => window.__seen)),
    JSON.stringify(refused.slice(0, 2)))
  await closeContexts(publisher, reader, stranger)
}

/**
 * The whole loop, through the gate's own UI.
 *
 * The publisher ships a `spore.pub` beside its index, so the site names its own
 * author; the reader opens it the way a person would, by putting the magnet in
 * the fragment. Nothing about the update is typed in: the reader learns the key
 * by reading it out of the torrent and the successor by hearing it from a peer.
 *
 * The banner is the point. An update that applied itself would be a page
 * swapped under someone mid-read on the authority of a key that might since
 * have been stolen, so it is offered and the click is the reader's.
 */
async function checkUpdateOffer () {
  const publisher = await browser.createBrowserContext().then(c => c.newPage())
  const reader = await browser.createBrowserContext().then(c => c.newPage())

  for (const page of [publisher, reader]) {
    await page.goto(origin + '/', { waitUntil: 'load' })
    await page.waitForFunction(
      () => document.getElementById('status').textContent === 'Nothing open', { timeout: 30_000 })
  }

  const published = await publisher.evaluate(async () => {
    const { createIdentity, formatSporePub } = await import('/js/identity.js')
    const { signUpdate } = await import('/js/record.js')
    const { seedTorrent } = await import('/js/swarm.js')
    const { watchForUpdates } = await import('/js/updates.js')

    const me = await createIdentity()
    const pub = formatSporePub(me.hex, 'Lara from work')

    const version = async (body, name) => {
      const files = [
        new File([body], 'index.html', { type: 'text/html' }),
        new File([pub], 'spore.pub', { type: 'text/plain' })
      ]
      files[0].fullPath = `${name}/index.html`
      files[1].fullPath = `${name}/spore.pub`
      return await seedTorrent(files, { name })
    }

    const v1 = await version('<h1>version one</h1>', 'offered-v1')
    const v2 = await version('<h1>version two</h1>', 'offered-v2')
    const record = await signUpdate(me.privateKey, me.publicKey, v2.infoHash, 7)

    watchForUpdates(v1, { publicKey: () => me.publicKey, offer: () => record, onUpdate: () => {} })
    return { v1: v1.infoHash, v2: v2.infoHash, magnet: v1.magnetURI }
  })

  // Opened the way a reader opens anything: the magnet goes in the fragment.
  await reader.evaluate(magnet => { location.hash = magnet }, published.magnet)

  let shown = false
  for (let waited = 0; waited < 60_000 && !shown; waited += 2000) {
    await wait(2000)
    shown = await reader.$eval('#update', el => !el.hidden)
  }
  check('the gate offers a signed successor rather than following it',
    shown && (await reader.evaluate(() => location.hash)).includes(published.v1),
    shown ? 'offered, still on v1' : 'no banner')

  const said = await reader.$eval('#update-title', el => el.textContent)
  check('the offer names the key\'s claim as a claim',
    /Lara from work/.test(said), said)

  // Only the reader's click moves them.
  await reader.click('#update-open')
  await reader.waitForFunction(
    hash => location.hash.includes(hash), { timeout: 20_000 }, published.v2).catch(() => {})
  check('taking the offer navigates to the signed version',
    (await reader.evaluate(() => location.hash)).includes(published.v2),
    await reader.evaluate(() => location.hash))
  await closeContexts(publisher, reader)
}

/**
 * The publisher's half, through the UI a publisher actually uses.
 *
 * Everything before this drove the modules directly and hand-signed the record.
 * Here nobody signs anything on purpose: a person types a passphrase, drops a
 * folder, drops a second folder, and a reader on the first one is offered the
 * second. If the gate is not putting `spore.pub` in the folder, or is numbering
 * versions wrong, or is announcing to the wrong swarm, this is what notices.
 */
async function checkPublishingASuccessor () {
  const publisher = await browser.createBrowserContext().then(c => c.newPage())
  await publisher.goto(origin + '/', { waitUntil: 'load' })
  await publisher.waitForFunction(
    () => document.getElementById('status').textContent === 'Nothing open', { timeout: 30_000 })

  // The real input, with a real change event: this is the path that raises the
  // signing question, adds spore.pub and signs successors. Calling publish()
  // directly skips all of it.
  const dropFolder = async body => publisher.evaluate(body => {
    const data = new DataTransfer()
    data.items.add(new File([body], 'index.html', { type: 'text/html' }))
    const input = document.getElementById('folder-input')
    input.files = data.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
  }, body)

  const settled = async since => {
    for (let waited = 0; waited < 60_000; waited += 1000) {
      await wait(1000)
      const hash = await publisher.evaluate(() => location.hash)
      if (hash.length > 1 && hash !== since) return hash
    }
    return null
  }

  // --- the question is asked before anything is hashed ----------------------
  await dropFolder('<h1>first</h1>')
  await publisher.waitForFunction(
    () => document.getElementById('signin-dialog').open, { timeout: 20_000 })
  check('dropping a folder asks whether to sign it, before publishing anything',
    await publisher.$eval('#signin-step-enter', el => !el.hidden))

  // --- and backing out leaves a page you can still publish from -------------
  // The bug this is here for: the dialog used to be raised after busy(), which
  // hides the landing page, so cancelling — or signing in at all — left no drop
  // zone and no way to publish anything ever again.
  await publisher.click('#signin-cancel')
  await wait(500)
  check('cancelling leaves the landing page, and the way to publish, intact',
    await publisher.evaluate(() => {
      const welcome = document.getElementById('welcome')
      return !welcome.hidden && getComputedStyle(welcome).display !== 'none' &&
        !!document.getElementById('dropzone')
    }))

  // --- every step can be left ----------------------------------------------
  // The choose step had no cancel of any kind: once a key was known, Esc was
  // the only exit from a modal covering the page.
  await dropFolder('<h1>first</h1>')
  await publisher.waitForFunction(
    () => document.getElementById('signin-dialog').open, { timeout: 20_000 })
  await publisher.click('#signin-dismiss')
  await wait(500)
  check('the signing dialog can always be dismissed',
    await publisher.evaluate(() => !document.getElementById('signin-dialog').open))

  // --- publish signed -------------------------------------------------------
  await dropFolder('<h1>first</h1>')
  await publisher.waitForFunction(
    () => document.getElementById('signin-dialog').open, { timeout: 20_000 })
  await publisher.type('#signin-label', 'Lara from work')
  await publisher.type('#signin-passphrase', 'correct horse battery staple hunter2')
  await publisher.click('#signin-continue')
  await publisher.waitForFunction(
    () => !document.getElementById('signin-step-confirm').hidden, { timeout: 30_000 })

  const shownFingerprint = await publisher.$eval('#signin-fingerprint', el => el.textContent)
  check('the key is shown before anything is signed with it',
    /^[0-9a-f]{4}(-[0-9a-f]{4}){3}$/.test(shownFingerprint), shownFingerprint)
  check('a key this browser has not seen is described plainly, not as an error',
    /New to this browser/.test(
      await publisher.$eval('#signin-recognised', el => el.textContent)))

  await publisher.click('#signin-use')

  // Confirming the key does not publish: which site this is comes next.
  await publisher.waitForFunction(
    () => !document.getElementById('signin-step-choose').hidden, { timeout: 30_000 })
  await publisher.select('#signin-series', '\u0000new')
  await publisher.type('#signin-new-series', 'blog')
  await publisher.click('#signin-use-known')

  const first = await settled('')
  check('publishing while signed in yields a magnet', Boolean(first), String(first))

  const v1 = /btih:([0-9a-f]{40})/.exec(first ?? '')?.[1]
  const contents = await publisher.evaluate(async hash => {
    const { getClient } = await import('/js/swarm.js')
    return (await getClient().get(hash)).files.map(f => f.path)
  }, v1)
  check('the published folder carries the signed-in key',
    contents.some(path => /(^|\/)spore\.pub$/.test(path)), JSON.stringify(contents))

  // --- the second publish should not ask again ------------------------------
  await dropFolder('<h1>second, and different</h1>')
  await publisher.waitForFunction(
    () => document.getElementById('signin-dialog').open, { timeout: 20_000 })
  const greeting = await publisher.$eval('#signin-known-label', el => el.textContent)
  const declared = await publisher.evaluate(async hash => {
    const { getClient } = await import('/js/swarm.js')
    const torrent = await getClient().get(hash)
    const file = torrent.files.find(f => /spore\.pub$/.test(f.path))
    return new TextDecoder().decode(new Uint8Array(await file.arrayBuffer()))
  }, v1)
  check('the name the publisher gave is the name the site declares',
    /\nname=Lara from work\n/.test(declared), JSON.stringify(declared))

  check('a key already in use is offered back by the name it was given',
    /Lara from work/.test(greeting), greeting)
  const offeredSeries = await publisher.$$eval('#signin-series option', els =>
    els.map(el => el.textContent))
  check('a site already published is offered as something to update',
    offeredSeries.includes('blog'), JSON.stringify(offeredSeries))
  await publisher.select('#signin-series', 'blog')
  await publisher.click('#signin-use-known')

  const second = await settled(first)
  const v2 = /btih:([0-9a-f]{40})/.exec(second ?? '')?.[1]
  check('publishing again yields a different site', Boolean(v2) && v2 !== v1, `${v1} → ${v2}`)

  const note = await publisher.$eval(
    '#share-successor', el => el.hidden ? '' : el.textContent)
  check('the publisher is told which site the successor is for, and where it reaches',
    /new version of “blog”/.test(note) && /previous version/.test(note), note.slice(0, 90))

  // --- unsigned publishing must still work ----------------------------------
  await dropFolder('<h1>anonymous</h1>')
  await publisher.waitForFunction(
    () => document.getElementById('signin-dialog').open, { timeout: 20_000 })
  await publisher.click('#signin-skip-known')
  const third = await settled(second)
  const v3 = /btih:([0-9a-f]{40})/.exec(third ?? '')?.[1]
  const bare = await publisher.evaluate(async hash => {
    const { getClient } = await import('/js/swarm.js')
    return (await getClient().get(hash)).files.map(f => f.path)
  }, v3)
  check('publishing unsigned publishes no key at all',
    Boolean(v3) && !bare.some(path => /spore\.pub$/.test(path)), JSON.stringify(bare))

  // --- the proof ------------------------------------------------------------
  // Someone still on the first version, who was never told anything by us,
  // hears about the second from the publisher's tab.
  const reader = await browser.createBrowserContext().then(c => c.newPage())
  await reader.goto(origin + '/', { waitUntil: 'load' })
  await reader.waitForFunction(
    () => document.getElementById('status').textContent === 'Nothing open', { timeout: 30_000 })
  await reader.evaluate(hash => { location.hash = hash }, first)

  let offered = false
  for (let waited = 0; waited < 60_000 && !offered; waited += 2000) {
    await wait(2000)
    offered = await reader.$eval('#update', el => !el.hidden)
  }
  const detail = offered ? await reader.$eval('#update-detail', el => el.textContent) : ''
  check('a reader on the first version is offered the second',
    offered && /Published today/.test(detail), detail || 'no banner')

  // --- the reader can actually check the authorship -------------------------
  const chip = await reader.evaluate(() => ({
    shown: !document.getElementById('author').hidden,
    text: document.getElementById('author-chip-name').textContent
  }))
  check('a signed site says so in a way you can click', chip.shown, JSON.stringify(chip))

  await reader.click('#author')
  await reader.waitForFunction(
    () => document.getElementById('author-dialog').open, { timeout: 10_000 })
  const panel = await reader.evaluate(() => ({
    fingerprint: document.getElementById('author-fingerprint').textContent,
    facts: [...document.querySelectorAll('#author-facts dt')].map(dt => dt.textContent),
    values: [...document.querySelectorAll('#author-facts dd')].map(dd => dd.textContent)
  }))
  check('the author panel shows the key, not just that one exists',
    /^[0-9a-f]{4}(-[0-9a-f]{4}){3}$/.test(panel.fingerprint) &&
    panel.values.some(v => /^[0-9a-f]{64}$/.test(v)),
    panel.fingerprint)
  check('it names the site and marks the declared name as a claim',
    panel.values.includes('blog') &&
    panel.values.some(v => /Lara from work.*their own claim/.test(v)),
    JSON.stringify(panel.values.slice(0, 2)))

  // A petname is the reader's answer to two people calling themselves Lara.
  await reader.type('#author-label', 'Lara from work')
  await reader.click('#author-close')
  await wait(300)
  // Contains rather than equals: the chip also carries a mark for whether the
  // content signature checked out, which is a different claim from the name.
  check('naming an author replaces their self-declared claim in the chip',
    (await reader.$eval('#author-chip-name', el => el.textContent)).includes('Lara from work') &&
    !(await reader.$eval('#author-chip-name', el => el.textContent)).includes('“'),
    await reader.$eval('#author-chip-name', el => el.textContent))

  // --- and a second site under the same key must not replace the first ------
  // The bug this exists for: history was keyed by public key alone, so
  // publishing anything else under one identity signed it as the successor to
  // whatever came before. A blog would be replaced by an unrelated page.
  await publisher.evaluate(() => {
    const data = new DataTransfer()
    data.items.add(new File(['<h1>notes, a different site</h1>'], 'index.html',
      { type: 'text/html' }))
    const input = document.getElementById('folder-input')
    input.files = data.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await publisher.waitForFunction(
    () => document.getElementById('signin-dialog').open, { timeout: 20_000 })
  await publisher.select('#signin-series', '\u0000new')
  await publisher.type('#signin-new-series', 'notes')
  await publisher.click('#signin-use-known')
  await settled(third)

  // The blog reader is holding the offer for blog v2. A record for "notes" is
  // authentic, signed by the same key, and about something else — so it must
  // neither be shown nor quietly swap the offer that is up.
  await wait(6000)
  const still = await reader.$eval('#update-detail', el => el.textContent)
  const stillOnBlog = await reader.evaluate(() => location.hash)
  check('a second site under the same key does not replace the first',
    still === detail && stillOnBlog.includes(v1), `${still.slice(0, 60)} | ${stillOnBlog.slice(0, 30)}`)
  await closeContexts(publisher, reader)
}

/**
 * The gate must find out for itself whether a sandboxed frame is reachable.
 *
 * WebKit will not let a service worker serve one, which is why nothing rendered
 * on iOS: the frame's request skipped the worker, went to the network, and the
 * host answered 404. Measured with two frames differing only in the attribute —
 * WebKit served the plain one and 404'd the sandboxed one, Chrome served both.
 *
 * Here the answer must be yes, and the sandbox must therefore still be applied:
 * this check exists to make sure the fallback never triggers on an engine that
 * does not need it, because it costs real isolation.
 */
async function checkSandboxProbe () {
  const page = await browser.createBrowserContext().then(c => c.newPage())
  await page.goto(origin + '/', { waitUntil: 'load' })
  await page.waitForFunction(
    () => document.getElementById('status').textContent === 'Nothing open', { timeout: 30_000 })

  const served = await page.waitForFunction(async () => {
    const { sandboxWorks } = await import('/js/viewer.js')
    return sandboxWorks() !== null ? { verdict: sandboxWorks() } : null
  }, { timeout: 25_000 }).then(h => h.jsonValue()).catch(() => ({ verdict: 'timed out' }))
  check('the gate works out whether sandboxed frames reach the worker',
    served.verdict === true, JSON.stringify(served))

  // The probe endpoint is the worker's, so it must not be reachable without one.
  const direct = await page.evaluate(async prefix => {
    const res = await fetch(prefix + '/probe/')
    const body = await res.text()
    // The whole body, not a prefix of it: the marker sits after the doctype,
    // and slicing it off made this check fail on a worker that was answering
    // perfectly well.
    return { status: res.status, served: body.includes('served'), length: body.length }
  }, `${origin}/webtorrent`)
  check('the worker answers the probe', direct.status === 200 && direct.served,
    JSON.stringify(direct))

  // And with a working engine the sandbox is still there, unweakened.
  const magnet = await page.evaluate(async () => {
    const { publish } = await import('/js/publish.js')
    const index = new File(['<h1>sandboxed</h1>'], 'index.html', { type: 'text/html' })
    index.fullPath = 'sandboxed/index.html'
    const style = new File(['body{color:#111}'], 'style.css', { type: 'text/css' })
    style.fullPath = 'sandboxed/style.css'
    return (await publish([index, style], 'sandboxed')).magnetURI
  })
  await page.evaluate(m => { location.hash = m }, magnet)
  await page.waitForFunction(
    () => !document.getElementById('viewer').hidden, { timeout: 30_000 })
  check('a capable engine keeps the sandbox',
    (await page.$eval('#viewer', el => el.getAttribute('sandbox'))) === 'allow-same-origin',
    await page.$eval('#viewer', el => el.getAttribute('sandbox')))

  await page.close()
}

/**
 * A browser that throws the service worker away must not leave a dead page.
 *
 * Reported from an iPhone, and the diagnostics were unambiguous: worker not
 * controlling, no registrations at all, and a viewer response of 404 with 9379
 * bytes, which is the host's own error page. WebKit evicts registrations under
 * memory pressure mid-session. Spore checked for a controller once, when
 * opening the site, so nothing noticed and the reader was left with a white
 * page and a panel full of green.
 *
 * Unregistering here stands in for the eviction. A browser cannot be made to
 * drop a worker on demand, but the state that follows is the same one, and it
 * is the state that has to be survivable.
 */
async function checkWorkerIsPutBack () {
  const page = await browser.createBrowserContext().then(c => c.newPage())
  await page.goto(origin + '/', { waitUntil: 'load' })
  await page.waitForFunction(
    () => document.getElementById('status').textContent === 'Nothing open', { timeout: 30_000 })

  const magnet = await page.evaluate(async () => {
    const { publish } = await import('/js/publish.js')
    const index = new File(['<h1>worker watchdog</h1>'], 'index.html', { type: 'text/html' })
    index.fullPath = 'watchdog/index.html'
    const style = new File(['body{color:#111}'], 'style.css', { type: 'text/css' })
    style.fullPath = 'watchdog/style.css'
    return (await publish([index, style], 'watchdog')).magnetURI
  })
  await page.evaluate(m => { location.hash = m }, magnet)
  await page.waitForFunction(
    () => !document.getElementById('viewer').hidden, { timeout: 30_000 })

  // The eviction.
  await page.evaluate(async () => {
    for (const registration of await navigator.serviceWorker.getRegistrations()) {
      await registration.unregister()
    }
  })
  check('the registration really went away',
    (await page.evaluate(() => navigator.serviceWorker.getRegistrations().then(r => r.length))) === 0)

  // The watchdog runs on a timer, so this waits rather than polls once.
  const back = await page.waitForFunction(
    () => navigator.serviceWorker.getRegistrations().then(r => r.length > 0),
    { timeout: 60_000 }).then(() => true).catch(() => false)
  check('the gate notices and registers it again', back)

  const showing = await page.waitForFunction(() => {
    const frame = document.getElementById('viewer')
    return !frame.hidden && frame.src.includes('/webtorrent/')
  }, { timeout: 60_000 }).then(() => true).catch(() => false)
  check('and the site is showing again afterwards', showing,
    showing ? '' : await page.$eval('#status', el => el.textContent))

  await page.close()
}

/**
 * Having been told is what qualifies you to tell.
 *
 * A swarm's publisher is one peer among many, and a reader holding a complete
 * copy is rarely introduced to it: measured against a live swarm, a complete
 * client sat with two peers for two minutes and never met the seeder, however
 * often it re-announced. If the publisher is the only source of the news, those
 * readers never get it.
 *
 * They should not have to. A reader who has taken an update holds the record,
 * and handing it on costs nothing. Until this check existed the opposite
 * happened: taking an update tore down the watcher on the version it replaced,
 * so a reader stopped telling anyone the moment they had been told.
 *
 * Staged with the publisher gone, which is the case that matters.
 */
async function checkReadersPassItOn () {
  const publisher = await browser.createBrowserContext().then(c => c.newPage())
  const first = await browser.createBrowserContext().then(c => c.newPage())
  const second = await browser.createBrowserContext().then(c => c.newPage())

  for (const page of [publisher, first, second]) {
    await page.goto(origin + '/', { waitUntil: 'load' })
    await page.waitForFunction(
      () => document.getElementById('status').textContent === 'Nothing open', { timeout: 30_000 })
  }

  const published = await publisher.evaluate(async () => {
    const { createIdentity, formatSporePub, saltFor } = await import('/js/identity.js')
    const { seedTorrent } = await import('/js/swarm.js')
    const { signUpdate } = await import('/js/record.js')
    const { watchForUpdates } = await import('/js/updates.js')

    const me = await createIdentity()
    const pub = formatSporePub(me.hex, 'Relay Author', 'relay')
    const version = async (body, name) => {
      const files = [
        new File([body], 'index.html', { type: 'text/html' }),
        new File([pub], 'spore.pub', { type: 'text/plain' })
      ]
      files[0].fullPath = `${name}/index.html`
      files[1].fullPath = `${name}/spore.pub`
      return await seedTorrent(files, { name })
    }
    const v1 = await version('<h1>relay one</h1>', 'relay-v1')
    const v2 = await version('<h1>relay two</h1>', 'relay-v2')
    const record = await signUpdate(
      me.privateKey, me.publicKey, v2.infoHash, Date.now(), saltFor('relay'))

    watchForUpdates(v1, {
      publicKey: () => me.publicKey,
      salt: () => saltFor('relay'),
      offer: () => record,
      currentInfoHash: () => v1.infoHash,
      onUpdate: () => {}
    })
    return { magnet: v1.magnetURI, v1: v1.infoHash, v2: v2.infoHash }
  })

  // The first reader hears it from the publisher, and takes it.
  await first.evaluate(m => { location.hash = m }, published.magnet)
  let told = false
  for (let waited = 0; waited < 60_000 && !told; waited += 2000) {
    await wait(2000)
    told = await first.$eval('#update', el => !el.hidden).catch(() => false)
  }
  check('the first reader is told by the publisher', told)
  if (told) await first.click('#update-open')
  await wait(3000)

  // Now the publisher leaves. Everything anyone learns from here comes from a
  // reader who was told.
  await publisher.close()
  await wait(2000)

  await second.evaluate(m => { location.hash = m }, published.magnet)
  let passed = false
  for (let waited = 0; waited < 90_000 && !passed; waited += 2000) {
    await wait(2000)
    passed = await second.$eval('#update', el => !el.hidden).catch(() => false)
  }
  check('a reader who took an update passes it to the next reader',
    passed,
    passed ? '' : await second.evaluate(() => ({
      status: document.getElementById('status').textContent,
      hash: location.hash.slice(0, 30)
    })).then(JSON.stringify))

  // The contexts, not only the pages: see closeContexts. The publisher's page
  // is already closed; its context is not.
  await closeContexts(publisher, first, second)
}

/**
 * A site kept offline must still hear that a newer version exists.
 *
 * Reported: "if I have a page saved locally I never find out there is a new
 * version." True, and the cause was ordering. Restoring a kept site adds it to
 * the client, peers connect and exchange BEP 10 handshakes at once, and the
 * update watcher was attached afterwards. Those peers never learned this
 * browser spoke sp_update, so they never sent it one.
 *
 * Keeping a site is where this matters most: it is what a reader does with a
 * page they mean to come back to.
 */
async function checkKeptSiteHearsUpdates () {
  const publisher = await browser.createBrowserContext().then(c => c.newPage())
  const reader = await browser.createBrowserContext().then(c => c.newPage())
  reader.on('dialog', d => d.accept())

  for (const page of [publisher, reader]) {
    await page.goto(origin + '/', { waitUntil: 'load' })
    await page.waitForFunction(
      () => document.getElementById('status').textContent === 'Nothing open', { timeout: 30_000 })
  }

  // Publishes two versions and offers the second to anyone on the first.
  const published = await publisher.evaluate(async () => {
    const { createIdentity, formatSporePub, saltFor } = await import('/js/identity.js')
    const { seedTorrent } = await import('/js/swarm.js')
    const { signUpdate } = await import('/js/record.js')
    const { watchForUpdates } = await import('/js/updates.js')

    const me = await createIdentity()
    const pub = formatSporePub(me.hex, 'Kept Author', 'kept')

    const version = async (body, name) => {
      const files = [
        new File([body], 'index.html', { type: 'text/html' }),
        new File([pub], 'spore.pub', { type: 'text/plain' })
      ]
      files[0].fullPath = `${name}/index.html`
      files[1].fullPath = `${name}/spore.pub`
      return await seedTorrent(files, { name })
    }

    const v1 = await version('<h1>kept one</h1>', 'kept-v1')
    const v2 = await version('<h1>kept two</h1>', 'kept-v2')

    const record = await signUpdate(
      me.privateKey, me.publicKey, v2.infoHash, Date.now(), saltFor('kept'))

    watchForUpdates(v1, {
      publicKey: () => me.publicKey,
      salt: () => saltFor('kept'),
      offer: () => record,
      currentInfoHash: () => v1.infoHash,
      onUpdate: () => {}
    })

    return { magnet: v1.magnetURI, v1: v1.infoHash, v2: v2.infoHash }
  })

  // The reader opens it and keeps it.
  await reader.evaluate(m => { location.hash = m }, published.magnet)
  await reader.waitForFunction(
    () => !document.getElementById('viewer').hidden, { timeout: 30_000 })
  await reader.click('#keep-toggle')
  // The suite's one intermittent failure lived here, always this line, as
  // "Waiting failed". Its cause, printed since the suite prints causes, was a
  // protocol timeout — and a waitForFunction is a single protocol call that
  // lasts until its condition holds. So this 120-second wait had only ever had
  // the 30 seconds protocolTimeout allowed, and keeping took longer than that
  // on a loaded runner. Reproduced on an idle page with a condition that
  // simply comes true late. protocolTimeout is now above every wait here.
  // Earlier checks also left fifteen gate pages seeding by the time this ran,
  // which is what made the runner slow enough; they close theirs now.
  await reader.waitForFunction(
    () => !document.getElementById('kept').hidden, { timeout: 120_000 })

  // Then throws the live torrent away, so reopening has to come off disk. That
  // is a reader coming back tomorrow, which is the case that was broken.
  await reader.evaluate(async hash => {
    const { getClient } = await import('/js/swarm.js')
    location.hash = ''
    await (await getClient().get(hash)).destroy()
  }, published.v1)
  await wait(2000)

  await reader.evaluate(m => { location.hash = m }, published.magnet)

  // Polled rather than waited on in stages: reopening a kept site reads every
  // chunk back out of IndexedDB, which under a loaded suite can take longer
  // than any single timeout worth hard-coding. The offer is the thing being
  // measured, so wait for that and let the rendering happen when it happens.
  let offered = false
  for (let waited = 0; waited < 120_000 && !offered; waited += 2000) {
    await wait(2000)
    offered = await reader.$eval('#update', el => !el.hidden).catch(() => false)
  }
  check('a site kept offline is still told when a newer version exists',
    offered,
    offered ? '' : await reader.evaluate(() => ({
      status: document.getElementById('status').textContent,
      viewer: !document.getElementById('viewer').hidden,
      error: document.getElementById('error').hidden ? null
        : document.getElementById('error-title').textContent
    })).then(JSON.stringify))

  await publisher.close()
  await reader.close()
}

/**
 * Declaring a key must not be the same as holding one.
 *
 * Asked plainly by a reader of the spec: "anyone can download a .pub file, put
 * it with other files and publish under my name?" They could, and nothing
 * caught it. A copied `spore.pub` declares a real key, so a reader comparing
 * the fingerprint against the real person's got a match, and the site passed
 * every check Spore had.
 *
 * `spore.sig` signs every other file, so the three cases below are now
 * distinguishable: signed and intact, declared but unproven, and contradicted.
 */
async function checkContentSignature () {
  const page = await browser.createBrowserContext().then(c => c.newPage())
  page.on('dialog', d => d.accept('a phrase for the signing check'))
  await page.goto(origin + '/', { waitUntil: 'load' })
  await page.waitForFunction(
    () => document.getElementById('status').textContent === 'Nothing open', { timeout: 30_000 })

  // --- an honestly published site ------------------------------------------
  const real = await page.evaluate(async () => {
    const { identityFromPassphrase, formatSporePub } = await import('/js/identity.js')
    const { manifestEntries, signManifest } = await import('/js/manifest.js')
    const { seedTorrent } = await import('/js/swarm.js')

    const me = await identityFromPassphrase('a phrase for the signing check')
    const pub = formatSporePub(me.hex, 'The Real Author', 'signed-site')
    const enc = new TextEncoder()
    const described = [
      { path: 'index.html', bytes: enc.encode('<h1>the real thing</h1>') },
      { path: 'style.css', bytes: enc.encode('body{color:#111}') },
      { path: 'spore.pub', bytes: enc.encode(pub) }
    ]
    const sig = await signManifest(me.privateKey, {
      key: me.hex, site: 'signed-site', entries: await manifestEntries(described)
    })

    const files = described.map(d => {
      const f = new File([d.bytes], d.path.split('/').pop(), { type: 'text/plain' })
      f.fullPath = `signed-site/${d.path}`
      return f
    })
    const sigFile = new File([sig], 'spore.sig', { type: 'text/plain' })
    sigFile.fullPath = 'signed-site/spore.sig'

    const torrent = await seedTorrent([...files, sigFile], { name: 'signed-site' })
    return { magnet: torrent.magnetURI, key: me.hex, pub, sig }
  })

  await page.evaluate(m => { location.hash = m }, real.magnet)
  await page.waitForFunction(
    () => document.getElementById('author')?.dataset.state &&
          document.getElementById('author').dataset.state !== 'checking',
    { timeout: 40_000 })
  check('a site whose files match its signature reads as verified',
    await page.$eval('#author', el => el.dataset.state === 'verified'),
    await page.$eval('#author', el => el.dataset.state))

  // --- the impersonation: somebody else's spore.pub, their own words -------
  const fake = await page.evaluate(async pub => {
    const { seedTorrent } = await import('/js/swarm.js')
    const files = [
      new File(['<h1>words the key never wrote</h1>'], 'index.html', { type: 'text/html' }),
      new File([pub], 'spore.pub', { type: 'text/plain' })
    ]
    files[0].fullPath = 'impostor/index.html'
    files[1].fullPath = 'impostor/spore.pub'
    return (await seedTorrent(files, { name: 'impostor' })).magnetURI
  }, real.pub)

  await page.evaluate(() => { location.hash = '' })
  await wait(500)
  await page.evaluate(m => { location.hash = m }, fake)
  await page.waitForFunction(
    () => document.getElementById('author')?.dataset.state &&
          document.getElementById('author').dataset.state !== 'checking',
    { timeout: 40_000 })
  check('a copied spore.pub with different content is not called verified',
    await page.$eval('#author', el => el.dataset.state === 'unverified'),
    await page.$eval('#author', el => el.dataset.state))

  // --- and the same trick carrying the real signature too -------------------
  const tampered = await page.evaluate(async ({ pub, sig }) => {
    const { seedTorrent } = await import('/js/swarm.js')
    const files = [
      // The signature is real, the bytes are not the ones it covers.
      new File(['<h1>the real thing, edited</h1>'], 'index.html', { type: 'text/html' }),
      new File(['body{color:#111}'], 'style.css', { type: 'text/css' }),
      new File([pub], 'spore.pub', { type: 'text/plain' }),
      new File([sig], 'spore.sig', { type: 'text/plain' })
    ]
    const names = ['index.html', 'style.css', 'spore.pub', 'spore.sig']
    files.forEach((f, i) => { f.fullPath = `tampered/${names[i]}` })
    return (await seedTorrent(files, { name: 'tampered' })).magnetURI
  }, { pub: real.pub, sig: real.sig })

  await page.evaluate(() => { location.hash = '' })
  await wait(500)
  await page.evaluate(m => { location.hash = m }, tampered)
  await page.waitForFunction(
    () => document.getElementById('author')?.dataset.state &&
          document.getElementById('author').dataset.state !== 'checking',
    { timeout: 40_000 })
  const state = await page.$eval('#author', el => el.dataset.state)
  check('altering a file under a real signature is caught and shown as broken',
    state === 'broken', state)

  // --- and the same trick by *adding* rather than changing --------------------
  // The defence that actually matters against a signed site smuggling unsigned
  // content: every byte a reader can be served has to be one the manifest
  // covers. The altered case above was checked and this one was not, which is
  // how a review came to believe there was a hole here.
  const smuggled = await page.evaluate(async ({ pub, sig }) => {
    const { seedTorrent } = await import('/js/swarm.js')
    const files = [
      // Untouched: the signature over these is genuinely valid.
      new File(['<h1>the real thing</h1>'], 'index.html', { type: 'text/html' }),
      new File(['body{color:#111}'], 'style.css', { type: 'text/css' }),
      new File([pub], 'spore.pub', { type: 'text/plain' }),
      new File([sig], 'spore.sig', { type: 'text/plain' }),
      // And one nobody signed, which the page could reach by relative link.
      new File(['body{background:url(http://tracker.example/x)}'], 'tracker.css',
        { type: 'text/css' })
    ]
    const names = ['index.html', 'style.css', 'spore.pub', 'spore.sig', 'extra/tracker.css']
    files.forEach((file, i) => { file.fullPath = `smuggled/${names[i]}` })
    return (await seedTorrent(files, { name: 'smuggled' })).magnetURI
  }, { pub: real.pub, sig: real.sig })

  await page.evaluate(() => { location.hash = '' })
  await wait(500)
  await page.evaluate(m => { location.hash = m }, smuggled)
  await page.waitForFunction(
    () => document.getElementById('author')?.dataset.state &&
          document.getElementById('author').dataset.state !== 'checking',
    { timeout: 40_000 })
  const smuggledState = await page.$eval('#author', el => el.dataset.state)
  check('a file nobody signed, added under a real signature, is caught too',
    smuggledState === 'broken', smuggledState)

  await page.close()
}

/**
 * A site that breaks after it opens must say so.
 *
 * Reported from an iPhone: a blank page, every diagnostic green, nothing to
 * quote. The cause was that `withMetadata` stops listening for `error` once
 * metadata arrives, so a torrent failing later — a storage layer refusing to
 * write is the realistic case, and WebKit throws exactly that — took the site
 * down silently. An unreportable failure is worse than a loud one.
 */
async function checkLateFailureIsVisible () {
  const page = await browser.createBrowserContext().then(c => c.newPage())
  await page.goto(origin + '/', { waitUntil: 'load' })
  await page.waitForFunction(
    () => document.getElementById('status').textContent === 'Nothing open', { timeout: 30_000 })

  const magnet = await page.evaluate(async () => {
    const { publish } = await import('/js/publish.js')
    const index = new File(['<h1>late failure</h1>'], 'index.html', { type: 'text/html' })
    index.fullPath = 'late-fail/index.html'
    const style = new File(['body{color:#111}'], 'style.css', { type: 'text/css' })
    style.fullPath = 'late-fail/style.css'
    return (await publish([index, style], 'late-fail')).magnetURI
  })
  await page.evaluate(m => { location.hash = m }, magnet)
  await page.waitForFunction(
    () => !document.getElementById('viewer').hidden, { timeout: 30_000 })

  // Exactly what WebKit produced when its storage gave up mid-read.
  await page.evaluate(async () => {
    const { getClient } = await import('/js/swarm.js')
    const torrent = getClient().torrents[getClient().torrents.length - 1]
    torrent.emit('error', new Error(
      'The operation failed for an unknown transient reason (e.g. out of memory).'))
  })
  await wait(500)

  const notice = await page.$eval('#notice', el => el.hidden ? '' : el.textContent)
  check('a site that fails after opening says so, quoting the error',
    /stopped working after it loaded/.test(notice) &&
    /unknown transient reason/.test(notice),
    notice.slice(0, 90))
  await page.close()
}

/**
 * The gate has to work on a phone, which nothing here checked until it did not.
 *
 * Reported as "page slides on the right, modals do not fit". Both were real: a
 * status bar that had quietly grown to seven items was 477px of content in a
 * 390px window and dragged the whole document sideways, and the dialogs were
 * sized in rem with no gutter and no height limit, so on a small screen they
 * touched both edges and ran off the bottom.
 *
 * Checked at three real widths rather than one, because 320 is where rem-sized
 * boxes stop fitting and 390 is not.
 */
async function checkMobileLayout () {
  for (const phone of [
    { width: 320, height: 568, name: 'small phone' },
    { width: 390, height: 844, name: 'typical phone' }
  ]) {
    const page = await browser.createBrowserContext().then(c => c.newPage())
    await page.setViewport({ ...phone, isMobile: true, hasTouch: true, deviceScaleFactor: 2 })
    await page.goto(origin + '/', { waitUntil: 'load' })
    await page.waitForFunction(
      () => document.getElementById('status').textContent === 'Nothing open', { timeout: 30_000 })

    // With a site open, so the status bar carries everything it ever carries.
    const magnet = await page.evaluate(async () => {
      const { publish } = await import('/js/publish.js')
      const index = new File(['<h1>phone</h1>'], 'index.html', { type: 'text/html' })
      index.fullPath = 'phone/index.html'
      const style = new File(['body{color:#222}'], 'style.css', { type: 'text/css' })
      style.fullPath = 'phone/style.css'
      return (await publish([index, style], 'phone')).magnetURI
    })
    await page.evaluate(m => { location.hash = m }, magnet)
    await page.waitForFunction(
      () => !document.getElementById('viewer').hidden, { timeout: 30_000 })
    await page.click('#share-open')
    await wait(400)

    const spill = await page.evaluate(() => {
      const width = document.documentElement.clientWidth
      const over = []
      for (const el of document.querySelectorAll('body *')) {
        const box = el.getBoundingClientRect()
        if (box.width === 0 && box.height === 0) continue
        if (box.right > width + 1 || box.left < -1) {
          over.push(el.id || el.tagName.toLowerCase())
        }
      }
      return { scroll: document.documentElement.scrollWidth, width, over: over.slice(0, 5) }
    })
    check(`nothing spills off the side of a ${phone.name}`,
      spill.scroll <= spill.width, JSON.stringify(spill))

    // Not spilling is not the same as being usable, and only the first was ever
    // asked. With a site open the address field is `flex: 1` against two
    // checkboxes and measured twenty-six pixels across — two characters, on the
    // device this path exists for — while this check passed happily.
    const address = await page.$eval('#address', el => Math.round(el.getBoundingClientRect().width))
    check(`the address field is wide enough to paste into on a ${phone.name}`,
      address >= 120, `${address}px`)

    // Every dialog: inside the screen, with a gutter, and scrollable to its
    // buttons rather than running off the bottom.
    for (const id of ['signin-dialog', 'author-dialog', 'diagnostics',
      'isolation-dialog', 'no-entry-dialog']) {
      const fit = await page.evaluate(dialogId => {
        if (dialogId === 'signin-dialog') {
          document.getElementById('signin-step-enter').hidden = false
        }
        const dialog = document.getElementById(dialogId)
        dialog.showModal()
        dialog.scrollTop = dialog.scrollHeight

        const box = dialog.getBoundingClientRect()
        const width = document.documentElement.clientWidth
        const height = document.documentElement.clientHeight
        // The visible step's buttons. signin-dialog carries one .dialog-actions
        // per step and only one is shown; measuring the first in DOM order
        // measures a hidden one, which is never "reachable".
        const shown = [...dialog.querySelectorAll('.dialog-actions')]
          .find(row => row.getBoundingClientRect().height > 0)
        const last = shown.querySelector('button:last-child')
        const lastBox = last.getBoundingClientRect()
        dialog.close()

        return {
          gutter: Math.round(box.left) > 0 && Math.round(box.right) < width,
          withinHeight: box.height <= height + 1,
          lastButtonReachable: lastBox.bottom <= box.bottom + 1 && lastBox.top >= box.top - 1,
          box: `${Math.round(box.left)},${Math.round(box.width)}x${Math.round(box.height)}`
        }
      }, id)
      check(`${id} fits a ${phone.name}, with its buttons reachable`,
        fit.gutter && fit.withinHeight && fit.lastButtonReachable, JSON.stringify(fit))
    }
    // Both ways to choose files are pressed with a thumb here, and the folder
    // picker is the one that does not work on the device this matters most on.
    const buttons = await page.evaluate(() => {
      document.getElementById('welcome').hidden = false
      return [...document.querySelectorAll('.pick .button')].map(el => {
        const box = el.getBoundingClientRect()
        return { w: Math.round(box.width), h: Math.round(box.height), top: Math.round(box.top) }
      })
    })
    check(`both pickers are full-width and stacked on a ${phone.name}`,
      buttons.length === 2 &&
      buttons.every(b => b.w > phone.width * 0.6 && b.h >= 40) &&
      buttons[0].top !== buttons[1].top,
      JSON.stringify(buttons))

    await page.close()
  }
}

/**
 * A reader who meets the wrong peer first must still get the site.
 *
 * This is the failure that prompted the two-clock wait, and it looked exactly
 * like a dead site: one peer connected, nothing arrived, "This site could not
 * be found" — while the seeder was up the whole time and its own log proved it.
 * A browser cannot dial anyone; it meets whoever a tracker introduces it to. So
 * a reader can spend the whole budget talking to another reader, who has
 * nothing to give either.
 *
 * Staged here by seeding a site, taking the seed away, letting a reader find a
 * peer that holds nothing, and bringing the seed back afterwards. Under a
 * single 30s deadline the reader had already given up.
 */
async function checkSlowSwarm () {
  const publisher = await browser.createBrowserContext().then(c => c.newPage())
  const useless = await browser.createBrowserContext().then(c => c.newPage())
  const reader = await browser.createBrowserContext().then(c => c.newPage())

  for (const page of [publisher, useless, reader]) {
    await page.goto(origin + '/', { waitUntil: 'load' })
    await page.waitForFunction(
      () => document.getElementById('status').textContent === 'Nothing open', { timeout: 30_000 })
  }

  // Published, then withdrawn: the magnet is live, the bytes are nowhere.
  // Two files, so this is a multi-file torrent and the paths keep their names.
  // A single file produces a single-file torrent whose one path *is* the
  // torrent name — no `.html`, so the gate correctly offers a file listing
  // rather than a page, and the check would be measuring the wrong thing.
  const magnet = await publisher.evaluate(async () => {
    const { seedTorrent, getClient } = await import('/js/swarm.js')
    const page = new File(['<h1>late arrival</h1>'], 'index.html', { type: 'text/html' })
    page.fullPath = 'late/index.html'
    const style = new File(['body{color:#333}'], 'site.css', { type: 'text/css' })
    style.fullPath = 'late/site.css'
    const torrent = await seedTorrent([page, style], { name: 'late' })
    const uri = torrent.magnetURI
    await getClient().remove(torrent.infoHash, { destroyStore: true })
    return uri
  })

  // A peer that joins and can offer nothing — the other reader in the story.
  await useless.evaluate(m => {
    import('/js/swarm.js').then(({ getClient }) => getClient().add(m))
  }, magnet)
  await wait(3000)

  await reader.evaluate(m => { location.hash = m }, magnet)

  // Past the old single deadline of 30s, so this measures the change rather
  // than the interval before it would have mattered.
  await wait(34_000)
  const midway = await reader.evaluate(() => ({
    failed: document.getElementById('error')?.hidden === false,
    peers: document.getElementById('peers')?.textContent
  }))
  check('a reader with a peer that has nothing keeps waiting past the old deadline',
    !midway.failed, JSON.stringify(midway))

  // The seed comes back. A re-announce should introduce them.
  await publisher.evaluate(async () => {
    const { seedTorrent } = await import('/js/swarm.js')
    const page = new File(['<h1>late arrival</h1>'], 'index.html', { type: 'text/html' })
    page.fullPath = 'late/index.html'
    const style = new File(['body{color:#333}'], 'site.css', { type: 'text/css' })
    style.fullPath = 'late/site.css'
    await seedTorrent([page, style], { name: 'late' })
  })

  let loaded = false
  for (let waited = 0; waited < 60_000 && !loaded; waited += 2000) {
    await wait(2000)
    loaded = await reader.evaluate(() => {
      const frame = document.getElementById('viewer')
      return !frame.hidden && frame.src.includes('/webtorrent/')
    })
  }
  check('and gets the site once a peer that has it turns up', loaded,
    loaded ? '' : await reader.$eval('#status', el => el.textContent))
  await closeContexts(publisher, useless, reader)
}

/**
 * A key kept on this device, which is the convenient option and the risky one.
 *
 * What is stored is a non-extractable CryptoKey, so the check that matters is
 * not "does it come back" but "does it come back *usable* without the
 * passphrase" — and, just as much, does forgetting it actually forget it.
 */
async function checkRememberedKey () {
  const page = await browser.createBrowserContext().then(c => c.newPage())
  const ready = async () => page.waitForFunction(
    () => document.getElementById('status').textContent === 'Nothing open', { timeout: 30_000 })

  await page.goto(origin + '/', { waitUntil: 'load' })
  await ready()

  await page.evaluate(() => {
    const data = new DataTransfer()
    data.items.add(new File(['<h1>kept key</h1>'], 'index.html', { type: 'text/html' }))
    const input = document.getElementById('folder-input')
    input.files = data.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await page.waitForFunction(
    () => document.getElementById('signin-dialog').open, { timeout: 20_000 })
  await page.type('#signin-label', 'kept on this device')
  await page.type('#signin-passphrase', 'a different long phrase entirely')
  await page.click('#signin-continue')
  await page.waitForFunction(
    () => !document.getElementById('signin-step-confirm').hidden, { timeout: 30_000 })

  const expected = await page.$eval('#signin-fingerprint', el => el.textContent)
  await page.click('#signin-remember')
  await page.click('#signin-use')
  await page.waitForFunction(
    () => !document.getElementById('signed-in').hidden, { timeout: 30_000 })

  // The whole point: a reload, and no passphrase.
  await page.reload({ waitUntil: 'load' })
  await ready()
  await page.waitForFunction(
    () => !document.getElementById('signed-in').hidden, { timeout: 30_000 }).catch(() => {})

  const restored = await page.evaluate(() => ({
    shown: !document.getElementById('signed-in').hidden,
    fingerprint: document.getElementById('me-fingerprint').textContent,
    name: document.getElementById('me-name').textContent
  }))
  check('a key kept on this device comes back after a reload, with no passphrase',
    restored.shown && restored.fingerprint === expected, JSON.stringify(restored))
  check('it comes back under the name it was given',
    /kept on this device/.test(restored.name), restored.name)

  // And it must still be able to sign, which a key that survived as bytes but
  // not as a usable CryptoKey would not.
  const signed = await page.evaluate(async () => {
    const { me } = await import('/js/me.js')
    const { signUpdate } = await import('/js/record.js')
    const identity = me()
    if (!identity) return 'no identity'
    const record = await signUpdate(
      identity.privateKey, identity.publicKey, 'a'.repeat(40), 1)
    return record.sig.length
  })
  check('the restored key can still sign', signed === 64, String(signed))

  // Waited for, not assumed. Forgetting deletes a record from IndexedDB, and
  // reloading the instant the button is clicked can outrun the transaction —
  // which fails as "the key came back", a far more alarming thing than the
  // timing bug it actually is.
  await page.click('#signout')
  await page.waitForFunction(async () => {
    const { isRemembered } = await import('/js/me.js')
    return !(await isRemembered())
  }, { timeout: 15_000 })

  await page.reload({ waitUntil: 'load' })
  await ready()
  await wait(1500)
  check('forgetting it actually forgets it',
    await page.$eval('#signed-in', el => el.hidden))
  await closeContexts(page)
}


/**
 * The signing core: bencode, BEP 44 records, identities.
 *
 * Run in the browser rather than in Node because that is where the code runs
 * and where WebCrypto's Ed25519 lives. Signatures are over exact bytes, so the
 * checks that matter are the ones a self-consistent implementation would still
 * fail: known-answer bencoding, and rejection of records that verify
 * cryptographically but should not be accepted.
 */
async function checkSigningCore (page) {
  const r = await page.evaluate(async () => {
    const { encode, decode, toHex, fromHex } = await import('/js/bencode.js')
    const { signUpdate, verifyUpdate, encodeRecord, decodeRecord, signableBytes } =
      await import('/js/record.js')
    const { createIdentity, identityFromPassphrase, identityFromSeed,
      parseSporePub, formatSporePub, fingerprint, avatar,
      normalizeSite, saltFor } = await import('/js/identity.js')

    const text = bytes => new TextDecoder().decode(bytes)
    const out = {}

    // --- bencode, against the values in the specification itself ------------
    out.bencodeKnown = [
      text(encode(42)) === 'i42e',
      text(encode(-1)) === 'i-1e',
      text(encode(0)) === 'i0e',
      text(encode('spam')) === '4:spam',
      text(encode(['spam', 42])) === 'l4:spami42ee',
      text(encode({ foo: 'bar' })) === 'd3:foo3:bare',
      // keys sorted by byte value, whatever order they were given in
      text(encode({ b: 1, a: 2 })) === 'd1:ai2e1:bi1ee'
    ].every(Boolean)

    out.bencodeRoundTrip = (() => {
      const value = { ih: new Uint8Array([1, 2, 3]), seq: 7, list: ['x', 9] }
      const back = decode(encode(value))
      return toHex(back.ih) === '010203' && back.seq === 7 &&
             text(back.list[0]) === 'x' && back.list[1] === 9
    })()

    out.bencodeRejectsTrailing = (() => {
      try { decode(new TextEncoder().encode('i42ejunk')); return false } catch { return true }
    })()

    // --- the signable buffer is BEP 44's, not a bencoded dictionary ---------
    // "3:seqi1e1:v" + bencoded v, with no enclosing d…e.
    out.signableShape = (() => {
      const v = { ih: fromHex('00'.repeat(20)) }
      const bytes = signableBytes({ seq: 1, v })
      const asText = text(bytes)
      return asText.startsWith('3:seqi1e1:vd2:ih20:') && !asText.startsWith('d')
    })()

    // --- identities ---------------------------------------------------------
    const alice = await createIdentity()
    out.publicKeyLength = alice.publicKey.length === 32 && /^[0-9a-f]{64}$/.test(alice.hex)

    const seed = new Uint8Array(32).fill(9)
    const a = await identityFromSeed(seed)
    const b = await identityFromSeed(seed)
    out.seedDeterministic = a.hex === b.hex

    const p1 = await identityFromPassphrase('correct horse battery staple gadget')
    const p2 = await identityFromPassphrase('correct horse battery staple gadget')
    const p3 = await identityFromPassphrase('correct horse battery staple gadgets')
    out.passphraseDeterministic = p1.hex === p2.hex
    out.passphraseTypoIsDifferentAuthor = p1.hex !== p3.hex

    // A derived key must actually be able to sign for its own public half.
    const derivedRecord = await signUpdate(p1.privateKey, p1.publicKey, 'ab'.repeat(20), 1)
    out.derivedKeySigns = (await verifyUpdate(derivedRecord, p1.publicKey)).ok === true

    // --- spore.pub ----------------------------------------------------------
    const parsed = parseSporePub(formatSporePub(alice.hex, 'Hacker One'))
    out.sporePubRoundTrip = parsed.hex === alice.hex && parsed.claimedName === 'Hacker One'
    out.sporePubNameOptional = parseSporePub(alice.hex + '\n').claimedName === null
    out.sporePubRejectsJunk = (() => {
      try { parseSporePub('not a key'); return false } catch { return true }
    })()

    // --- the record ---------------------------------------------------------
    const target = 'cd'.repeat(20)
    const record = await signUpdate(alice.privateKey, alice.publicKey, target, 2)
    const wire = decodeRecord(encodeRecord(record))

    out.verifies = (await verifyUpdate(wire, alice.publicKey)).ok === true
    out.returnsInfoHash = (await verifyUpdate(wire, alice.publicKey)).infoHash === target

    // Rule 2: signed by a key other than the one the site declares. This is
    // the one that stops a peer announcing a successor of its own.
    const mallory = await createIdentity()
    const forged = await signUpdate(mallory.privateKey, mallory.publicKey, 'ee'.repeat(20), 99)
    const wrongKey = await verifyUpdate(forged, alice.publicKey)
    out.rejectsOtherKey = wrongKey.ok === false && /different key/.test(wrongKey.reason)

    // The series. One key is one author, not one site: a record for the same
    // author's other site is authentic, correctly signed, and about something
    // else. Without this an author's second site announces itself as the
    // successor to their first.
    const blog = saltFor('blog')
    const notes = saltFor('notes')
    const forBlog = await signUpdate(
      alice.privateKey, alice.publicKey, 'ab'.repeat(20), 3, blog)

    out.acceptsMatchingSalt =
      (await verifyUpdate(forBlog, alice.publicKey, { salt: blog })).ok === true
    const crossed = await verifyUpdate(forBlog, alice.publicKey, { salt: notes })
    out.rejectsOtherSeries = crossed.ok === false && /different site/.test(crossed.reason)
    // An unsalted site must not accept a salted record either, nor the reverse.
    out.rejectsSaltedForUnsalted =
      (await verifyUpdate(forBlog, alice.publicKey)).ok === false
    out.rejectsUnsaltedForSalted =
      (await verifyUpdate(record, alice.publicKey, { salt: blog })).ok === false

    out.siteNamesAreCanonical =
      normalizeSite('  Blog  ') === 'blog' && normalizeSite('') === null
    out.siteNamesRefuseSpaces = (() => {
      try { normalizeSite('my blog'); return false } catch { return true }
    })()
    out.sporePubCarriesSite =
      parseSporePub(formatSporePub(alice.hex, 'Alice', 'Blog')).site === 'blog'

    // Rule 3: tampering with the payload after signing.
    const tampered = decodeRecord(encodeRecord(record))
    tampered.v.ih = fromHex('ff'.repeat(20))
    out.rejectsTamperedValue = (await verifyUpdate(tampered, alice.publicKey)).ok === false

    const bumped = decodeRecord(encodeRecord(record))
    bumped.seq = 500
    out.rejectsTamperedSeq = (await verifyUpdate(bumped, alice.publicKey)).ok === false

    // Rule 4 refuses what is older, and only what is older: a record equal to
    // the highest already seen still has to reach a reader who has gone back to
    // an older copy, or keeping a page means never hearing about its successor
    // again.
    const sameSeq = await verifyUpdate(wire, alice.publicKey,
      { knownSeq: 2, currentInfoHash: 'ab'.repeat(20) })
    out.offersWhatIsAlreadyKnown = sameSeq.ok === true

    // Rule 4: authentic but stale.
    const replay = await verifyUpdate(wire, alice.publicKey, { knownSeq: 5 })
    out.rejectsReplay = replay.ok === false && /is older than/.test(replay.reason)
    out.acceptsNewer = (await verifyUpdate(wire, alice.publicKey, { knownSeq: 1 })).ok === true

    // Rule 5: pointing at what is already open.
    out.rejectsSelfPointer =
      (await verifyUpdate(wire, alice.publicKey, { currentInfoHash: target })).ok === false

    // --- how a key is shown -------------------------------------------------
    out.fingerprint = await fingerprint(alice.publicKey)
    out.fingerprintStable = out.fingerprint === await fingerprint(alice.publicKey)
    out.fingerprintDiffers = out.fingerprint !== await fingerprint(mallory.publicKey)
    const svg = await avatar(alice.publicKey)
    out.avatarIsSvg = svg.startsWith('<svg') && svg.includes('viewBox="0 0 5 5"')
    out.avatarDiffers = svg !== await avatar(mallory.publicKey)

    return out
  })

  check('bencode matches the known values in the specification', r.bencodeKnown)
  check('bencode round-trips bytes, integers and nested values', r.bencodeRoundTrip)
  check('bencode refuses trailing junk', r.bencodeRejectsTrailing)
  check('the signed buffer is BEP 44 fields, not a bencoded dictionary', r.signableShape)
  check('a generated identity has a 32-byte public key', r.publicKeyLength)
  check('the same seed always gives the same identity', r.seedDeterministic)
  check('the same passphrase always gives the same identity', r.passphraseDeterministic)
  check('a mistyped passphrase silently gives a different author', r.passphraseTypoIsDifferentAuthor)
  check('a passphrase-derived key can sign for its own public half', r.derivedKeySigns)
  check('spore.pub round-trips a key and a claimed name', r.sporePubRoundTrip)
  check('spore.pub works without a claimed name', r.sporePubNameOptional)
  check('spore.pub refuses anything that is not a key', r.sporePubRejectsJunk)
  check('a signed update verifies and yields its infohash', r.verifies && r.returnsInfoHash)
  check('an update signed by another key is refused', r.rejectsOtherKey)
  check('an update for the same author\'s other site is refused', r.rejectsOtherSeries)
  check('a series and the default series are not interchangeable',
    r.acceptsMatchingSalt && r.rejectsSaltedForUnsalted && r.rejectsUnsaltedForSalted,
    JSON.stringify({ match: r.acceptsMatchingSalt, salted: r.rejectsSaltedForUnsalted, unsalted: r.rejectsUnsaltedForSalted }))
  check('site names are canonical, and refuse what would silently fork a series',
    r.siteNamesAreCanonical && r.siteNamesRefuseSpaces)
  check('spore.pub carries the series', r.sporePubCarriesSite)
  check('tampering with the infohash breaks the signature', r.rejectsTamperedValue)
  check('tampering with the sequence breaks the signature', r.rejectsTamperedSeq)
  check('an authentic but stale update is refused', r.rejectsReplay)
  check('a reader back on an older copy is told about the version they know',
    r.offersWhatIsAlreadyKnown)
  check('a newer update is accepted', r.acceptsNewer)
  check('an update pointing at the current version is refused', r.rejectsSelfPointer)
  check('a key has a stable, distinctive fingerprint',
    r.fingerprintStable && r.fingerprintDiffers, r.fingerprint)
  check('a key has a deterministic, distinctive avatar', r.avatarIsSvg && r.avatarDiffers)
}

/**
 * A torrent that is not a website still shows its contents.
 *
 * Most torrents in the world have no index.html — archives, albums, datasets.
 * Refusing them outright turned every one into a dead end, when their files are
 * perfectly serveable.
 */
async function checkTorrentWithoutIndex (page) {
  const hash = await page.evaluate(async () => {
    const files = [
      new File(['a movie would go here'], 'sintel.mp4', { type: 'video/mp4' }),
      new File(['some notes'], 'readme.txt', { type: 'text/plain' })
    ]
    files[0].fullPath = 'not-a-website/sintel.mp4'
    files[1].fullPath = 'not-a-website/readme.txt'

    const { seedTorrent } = await import('/js/swarm.js')
    const torrent = await seedTorrent(files, { name: 'not-a-website' })
    return torrent.infoHash
  })

  await page.evaluate(h => { location.hash = h }, hash)
  await page.waitForFunction(() => !document.getElementById('listing').hidden, { timeout: 30_000 })

  const listing = await page.evaluate(() => ({
    name: document.getElementById('listing-name').textContent,
    summary: document.getElementById('listing-summary').textContent,
    files: [...document.querySelectorAll('#listing-files .path')].map(el => el.textContent),
    errorHidden: document.getElementById('error').hidden,
    viewerHidden: document.getElementById('viewer').hidden
  }))
  check('a torrent with no index.html lists its files instead of failing',
    listing.files.length === 2 && listing.errorHidden && listing.viewerHidden,
    JSON.stringify(listing))
  check('the listing names the torrent and its size',
    listing.name === 'not-a-website' && listing.summary.includes('2 files'),
    `${listing.name} — ${listing.summary}`)

  // Picking a file opens it in the same sandboxed viewer a site would use.
  await page.click('#listing-files button')
  await page.waitForFunction(() => !document.getElementById('viewer').hidden, { timeout: 15_000 })
  const opened = await page.evaluate(() => ({
    src: document.getElementById('viewer').src,
    sandbox: document.getElementById('viewer').getAttribute('sandbox')
  }))
  check('a file from the listing opens in the viewer, still sandboxed',
    opened.src.includes(hash) && opened.sandbox.trim() === 'allow-same-origin',
    JSON.stringify(opened))

  await page.evaluate(() => { location.hash = '' })
  await wait(500)
}

/**
 * A link can name a page inside a site, and the address follows the reader.
 *
 * `x.sp=<path>` in the magnet opens that page instead of index.html; following
 * a link inside the site moves the address, the URL and the Share link onto the
 * page on screen without reopening anything. A page the site does not have
 * falls back to its home and says so; a path that could never be a page is
 * refused. The fixture's home page links to about.html.
 */
async function checkPagesInsideASite (page, infoHash) {
  const magnet = `magnet:?xt=urn:btih:${infoHash}`
  const { parseSiteRef } = await import('../js/magnet.js')
  const parse = link => { try { return parseSiteRef(link).page } catch (err) { return err.message } }

  // A tracker whose URL has its own query string: naming a page must keep it,
  // and everything after it.
  const { withPage } = await import('../js/magnet.js')
  const queried = withPage(`${magnet}&tr=wss://t.example/announce?key=1&tr=wss://u.example`, 'about.html')
  check('naming a page keeps a tracker URL that has a query string of its own',
    queried.includes('announce?key=1&tr=wss://u.example') && parse(queried) === 'about.html', queried.slice(-70))
  const viewerSrc = () => page.$eval('#viewer', f => f.src)

  await page.evaluate(h => { location.hash = h }, `${magnet}&x.sp=about.html`)
  await page.waitForFunction(() => document.getElementById('viewer').src.endsWith('/about.html'), { timeout: 20_000 })
    .catch(() => {})
  const src = await viewerSrc()
  check('a link naming a page opens that page, not the home page', src.endsWith('/about.html'), src)

  await page.click('#share-open')
  const shared = await page.$eval('#share-link', i => i.value)
  check('Share passes on the page on screen', shared.includes('x.sp=about.html'), shared.slice(-60))
  await page.$eval('#share', s => { s.hidden = true })

  // Scripts are on for this site from earlier. Turning them off and on again
  // reloads the page on screen, not the home page.
  const kept = []
  for (let flip = 0; flip < 2; flip++) {
    await page.click('#scripts-toggle')
    await wait(1500)
    kept.push(await viewerSrc())
  }
  const stayed = await page.evaluate(() => decodeURIComponent(location.hash))
  check('changing the scripts setting keeps the reader on the page they were reading',
    kept.every(src => src.endsWith('/about.html')) && stayed.includes('x.sp=about.html'),
    kept.map(src => src.split('/').pop()).join(', '))

  // Home, then along the site's own link.
  await page.evaluate(h => { location.hash = h }, magnet)
  await page.waitForFunction(() => /\/index\.html$/.test(document.getElementById('viewer').src), { timeout: 20_000 })
  const home = await viewerSrc()
  const steps = await page.evaluate(() => history.length)
  await (await siteFrame(page)).evaluate(() => document.querySelector('a[href="about.html"]').click())
  await page.waitForFunction(() => location.hash.includes('x.sp=about.html'), { timeout: 10_000 }).catch(() => {})
  const followed = await page.evaluate(() => ({
    hash: decodeURIComponent(location.hash),
    address: document.getElementById('address').value
  }))
  check('following a link inside the site moves the address onto that page',
    followed.hash.includes('x.sp=about.html') && followed.address.includes('x.sp=about.html'),
    followed.hash.slice(-40))
  // Reopening would point the frame's src at about.html; following leaves it.
  await wait(1000)
  check('and moves it without reopening the site', await viewerSrc() === home, await viewerSrc())
  // One step, the frame's own. A second, the gate's, would make Back return the
  // address to the home page while the frame stayed on the post.
  const stepped = await page.evaluate(() => history.length)
  check('and adds one step to the history, so Back walks the site\'s pages',
    stepped === steps + 1, `${steps} → ${stepped}`)

  await page.evaluate(h => { location.hash = h }, `${magnet}&x.sp=gone.html`)
  // For this notice, by its words: another can pass through the same element
  // on the way, and waiting for "a notice" caught that one.
  await page.waitForFunction(() => document.getElementById('notice').textContent.includes('gone.html') &&
    !document.getElementById('notice').hidden, { timeout: 20_000 }).catch(() => {})
  const missing = await page.evaluate(() => ({
    src: document.getElementById('viewer').src,
    notice: document.getElementById('notice').textContent
  }))
  check('a page the site does not have opens its home page, and says why',
    /\/index\.html$/.test(missing.src) && missing.notice.includes('gone.html'), missing.notice.slice(0, 80))
  const fellBack = await page.evaluate(() => decodeURIComponent(location.hash))
  check('and the address names the home page it opened, not the missing one',
    !fellBack.includes('gone.html'), fellBack.slice(-40))

  // Moving on to a page that does exist takes the notice about the missing one away.
  await (await siteFrame(page)).evaluate(() => document.querySelector('a[href="about.html"]').click())
  await page.waitForFunction(() => location.hash.includes('x.sp=about.html'), { timeout: 10_000 }).catch(() => {})
  check('and the notice goes once the reader moves on to another page',
    await page.$eval('#notice', n => n.hidden), await page.$eval('#notice', n => n.textContent.slice(0, 60)))

  await page.evaluate(h => { location.hash = h }, `${magnet}&x.sp=`)
  await page.waitForFunction(() => !document.getElementById('error').hidden, { timeout: 10_000 }).catch(() => {})
  const empty = await page.$eval('#error', e => e.hidden ? '' : e.textContent)
  check('an empty page in a link is refused, not taken for the home page',
    empty.includes('empty page'), empty.trim().slice(0, 80))

  // A page whose name holds an escaped `&`, which must not end the parameter.
  const ampersand = await page.evaluate(async () => {
    const index = new File(['<h1>home</h1><a href="a%26b.html">on</a>'], 'index.html', { type: 'text/html' })
    const other = new File(['<h1>a and b</h1>'], 'a&b.html', { type: 'text/html' })
    index.fullPath = 'amp/index.html'
    other.fullPath = 'amp/a&b.html'
    const { seedTorrent } = await import('/js/swarm.js')
    return (await seedTorrent([index, other], { name: 'amp' })).infoHash
  })
  await page.evaluate(h => { location.hash = h }, `magnet:?xt=urn:btih:${ampersand}&x.sp=a%26b.html`)
  await page.waitForFunction(() => document.getElementById('viewer').src.endsWith('/a%26b.html'), { timeout: 20_000 })
    .catch(() => {})
  const escaped = await viewerSrc()
  check('a page with an escaped & in its name opens that page', escaped.endsWith('/a%26b.html'), escaped.split('/').pop())

  await page.evaluate(h => { location.hash = h }, `magnet:?xt=urn:btih:${ampersand}`)
  await page.waitForFunction(() => /\/index\.html$/.test(document.getElementById('viewer').src), { timeout: 20_000 })
  await (await siteFrame(page)).evaluate(() => document.querySelector('a').click())
  await page.waitForFunction(() => location.hash.includes('x.sp=a%26b.html'), { timeout: 10_000 }).catch(() => {})
  await page.click('#share-open')
  const sharedAmp = await page.$eval('#share-link', i => i.value)
  await page.$eval('#share', s => { s.hidden = true })
  check('and following a link to it gives a link that opens it again',
    parse(sharedAmp) === 'a&b.html', sharedAmp.slice(-30))

  await page.evaluate(h => { location.hash = h }, `${magnet}&x.sp=../../sw.js`)
  await page.waitForFunction(() => !document.getElementById('error').hidden, { timeout: 10_000 }).catch(() => {})
  const refused = await page.$eval('#error', e => e.hidden ? '' : e.textContent)
  check('a path that climbs out of the site is refused as a link, not followed',
    refused.includes('not a page inside a site'), refused.trim().slice(0, 80))

  await page.evaluate(() => { location.hash = '' })
  await wait(500)
}

/**
 * Close the browser contexts these pages were opened in, and the pages with
 * them. Checks that left theirs open had fifteen gate pages seeding and
 * holding memory by the time `checkKeptSiteHearsUpdates` ran, which is where
 * the suite's intermittent failure lived.
 */
async function closeContexts (...pages) {
  for (const page of pages) await page.browserContext().close().catch(() => {})
}

/**
 * A browser set to block cookies and site data, which also turns off service
 * workers. Reported from the first launch as "The swarm client has not been
 * started": the same setting read three different ways depending on where
 * the reader clicked. Every way in now gets one page, naming this host and
 * what to change, and none of them offers a way on that cannot work.
 *
 * Needs its own browser: blocking site data is a profile setting.
 */
async function checkSiteDataBlocked () {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const profile = await mkdtemp(join(tmpdir(), 'spore-blocked-'))
  await mkdir(join(profile, 'Default'))
  await writeFile(join(profile, 'Default', 'Preferences'),
    JSON.stringify({ profile: { default_content_setting_values: { cookies: 2 } } }))

  const blocked = await puppeteer.launch({
    executablePath: CHROME, headless: 'new', userDataDir: profile, protocolTimeout: 60_000,
    args: ['--no-sandbox', '--disable-dev-shm-usage']
  })
  try {
    const page = await blocked.newPage()
    const shown = () => page.evaluate(() => ({
      title: document.getElementById('error').hidden ? null : document.getElementById('error-title').textContent,
      detail: document.getElementById('error-detail').textContent,
      publishInstead: !document.getElementById('error-home').hidden
    }))

    await page.goto(origin + '/', { waitUntil: 'load' })
    await page.waitForFunction(() => !document.getElementById('error').hidden, { timeout: 30_000 }).catch(() => {})
    const opened = await shown()
    check('a browser blocking site data is told so, naming this host and what to change',
      opened.title === 'This browser is blocking what Spore needs' &&
      opened.detail.includes('site data for localhost') && opened.detail.includes('reload'),
      `${opened.title} — ${opened.detail.slice(0, 70)}`)
    check('and is not offered a way on that cannot work', !opened.publishInstead)

    await page.evaluate(() => {
      const address = document.getElementById('address')
      address.value = 'magnet:?xt=urn:btih:' + 'a'.repeat(40)
      address.form.requestSubmit()
    })
    await wait(1500)
    const pasted = await shown()
    check('pasting a magnet there says the same, not "the swarm client has not been started"',
      pasted.title === 'This browser is blocking what Spore needs', pasted.title ?? pasted.detail)

    await page.evaluate(() => {
      history.pushState(null, '', location.pathname)
      const data = new DataTransfer()
      data.items.add(new File(['<h1>hi</h1>'], 'index.html', { type: 'text/html' }))
      const input = document.getElementById('files-input')
      input.files = data.files
      input.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await wait(1500)
    const published = await shown()
    check('and so does publishing, not "still starting up, try again in a moment"',
      published.title === 'This browser is blocking what Spore needs', published.title ?? published.detail)
  } finally {
    await blocked.close()
    await rm(profile, { recursive: true, force: true })
  }
}

/**
 * What the gate actually fetches, watched from the browser rather than read
 * from the source: whatever the mechanism — a quote style the static walk does
 * not know, a stylesheet's @import, a font — every file the gate's own origin
 * serves it must be one the release signs. Sites' files, under /webtorrent/,
 * are the swarm's and verified against their infohash instead.
 */
async function checkWhatTheGateLoads () {
  const { gateFiles } = await import('./release-sums.mjs')
  const signed = new Set(await gateFiles())
  const page = await browser.createBrowserContext().then(c => c.newPage())
  const fetched = new Set()
  page.on('request', request => {
    const url = new URL(request.url())
    if (url.origin !== origin || url.pathname.startsWith('/webtorrent/')) return
    // Asked for by the browser itself, for the tab, with no page naming it; an
    // icon runs nothing, and a host serving a different one gains nothing.
    if (url.pathname === '/favicon.ico') return
    fetched.add(url.pathname === '/' ? 'index.html' : url.pathname.slice(1))
  })
  try {
    await page.goto(origin + '/', { waitUntil: 'load' })
    await page.waitForFunction(() => document.getElementById('status').textContent === 'Nothing open', { timeout: 30_000 })
    await wait(1000)
  } finally {
    await closeContexts(page)
  }
  const unsigned = [...fetched].filter(path => !signed.has(path))
  check('everything the gate fetches from its own origin is a file the release signs',
    fetched.size > 5 && unsigned.length === 0,
    unsigned.length ? `fetched but not signed: ${unsigned.join(' ')}` : `${fetched.size} files fetched, all signed`)
}

/**
 * The other ways a worker can be refused, and the race that used to hide the
 * reason. Each in a context of its own, with the service worker API altered
 * before the gate's code runs:
 *
 *  - none at all here (not HTTPS, or a mode without them);
 *  - a refusal that is not about site data, shown with its own message;
 *  - a refusal that takes two seconds, with a magnet pasted meanwhile — which
 *    used to reach for a client that did not exist yet and say so, instead of
 *    the reason.
 */
async function checkOtherWorkerRefusals () {
  let early = null
  const attempt = async (alter, then, arg) => {
    const page = await browser.createBrowserContext().then(c => c.newPage())
    try {
      await page.evaluateOnNewDocument(alter, arg)
      await page.goto(origin + '/', { waitUntil: 'load' })
      if (then) await then(page)
      await page.waitForFunction(() => !document.getElementById('error').hidden, { timeout: 15_000 }).catch(() => {})
      await wait(500)
      return await page.evaluate(() => ({
        title: document.getElementById('error').hidden ? null : document.getElementById('error-title').textContent,
        detail: document.getElementById('error-detail').textContent
      }))
    } finally {
      await closeContexts(page)
    }
  }

  const none = await attempt(() => { delete Navigator.prototype.serviceWorker })
  check('a browser with no service workers here is told why, not shown an error from inside',
    none.title === 'Spore cannot run here' && /HTTPS/.test(none.detail), `${none.title} — ${none.detail.slice(0, 60)}`)

  const other = await attempt(() => {
    ServiceWorkerContainer.prototype.register = () => Promise.reject(new TypeError('the worker script failed to load'))
  })
  check('a refusal that is not about site data says so, with the browser\'s reason',
    other.title === 'Spore could not start' && other.detail.includes('failed to load'), `${other.title} — ${other.detail.slice(0, 80)}`)

  // Worded exactly like Chrome's site-data refusal, and as Firefox names one,
  // with storage working: it is not about site data, whatever it says, and
  // the reader must not be sent to change a setting that cannot help.
  for (const [label, name] of [['Chrome', 'NotSupportedError'], ['Firefox', 'SecurityError']]) {
    const lookalike = await attempt(name => {
      ServiceWorkerContainer.prototype.register = () =>
        Promise.reject(new DOMException('The user denied permission to use Service Worker.', name))
    }, undefined, name)
    check(`a ${label}-shaped refusal with storage working is not called blocked site data`,
      lookalike.title === 'Spore could not start', lookalike.title)
  }

  const raced = await attempt(() => {
    // Site data blocked, as the browser would have it: storage refused, and
    // the worker refused two seconds later.
    Storage.prototype.setItem = () => { throw new DOMException('Access is denied for this document.', 'SecurityError') }
    ServiceWorkerContainer.prototype.register = () => new Promise((resolve, reject) => setTimeout(() =>
      reject(new DOMException('The user denied permission to use Service Worker.', 'NotSupportedError')), 2000))
  }, async page => {
    // Pasted while the worker is still being registered — and looked at while
    // it still is: the wrong message used to show here, and was overwritten
    // two seconds later, which a check of the end state alone cannot see.
    await page.evaluate(() => {
      const address = document.getElementById('address')
      address.value = 'magnet:?xt=urn:btih:' + 'c'.repeat(40)
      address.form.requestSubmit()
    })
    await wait(700)
    early = await page.evaluate(() => document.getElementById('error').hidden ? null
      : `${document.getElementById('error-title').textContent}: ${document.getElementById('error-detail').textContent}`)
    await wait(2500)
  })
  check('a magnet pasted while Spore is still starting waits for it, rather than failing on its own',
    early === null, early ?? 'nothing shown yet')
  check('and then gets the real reason',
    raced.title === 'This browser is blocking what Spore needs', raced.title ?? raced.detail.slice(0, 80))
}

/**
 * A site up to WHOLE_SITE_BYTES is downloaded whole by whoever opens it, so
 * every reader becomes a full copy; a larger one only as it is read. Both
 * sites here carry a file their page never asks for: the small site's arrives
 * anyway, the large site's does not — and the status bar says why the large
 * one is not at 100%, instead of looking stuck.
 *
 * The large site is signed. Checking a signature means hashing every file, so
 * it must not be checked unasked — that would fetch it all in the background —
 * and it reads as unverified instead. Keeping it is asking for all of it: it
 * is fetched, then kept, where keeping once refused anything unfinished.
 */
async function checkLargeSitesFetchedAsRead () {
  const { WHOLE_SITE_BYTES, KEEP_IN_MEMORY_BYTES } = await import('../js/config.js')

  // The rule for when keeping is refused, on its own: no gigabyte torrent needed.
  const { keepRefusal } = await import('../js/keep.js')
  const big = KEEP_IN_MEMORY_BYTES * 4
  const cases = [
    ['a partly-read site past the cap, held in memory', { length: big, downloaded: 0, done: false, inMemory: true, free: big * 10 }, 'memory'],
    ['the same site where the torrent sits in OPFS, with room', { length: big, downloaded: 0, done: false, inMemory: false, free: big * 10 }, null],
    ['the same, with room for one copy but not the two it needs', { length: big, downloaded: 0, done: false, inMemory: false, free: big * 1.5 }, 'space'],
    ['a complete site, with room for its one copy', { length: big, downloaded: big, done: true, inMemory: true, free: big * 1.5 }, null],
    ['no estimate from the browser', { length: big, downloaded: 0, done: false, inMemory: false, free: null }, null]
  ]
  const wrong = cases.filter(([, site, kind]) => (keepRefusal(site)?.kind ?? null) !== kind).map(([label]) => label)
  check('keeping is refused where it cannot be done — too big to hold in memory, or no room — and only there',
    wrong.length === 0, wrong.join('; ') || `${cases.length} cases`)

  // Keep pressed between a site's metadata and its pieces being laid out: the
  // whole range is selected once there is one, not (0, -1) straight away.
  const { fetchWhole } = await import('../js/keep.js')
  const { EventEmitter } = await import('node:events')
  const early = Object.assign(new EventEmitter(), {
    ready: false, done: false, progress: 0, pieces: [], selected: [],
    select (from, to) { this.selected.push([from, to]) }
  })
  const fetched = fetchWhole(early)
  await wait(50)
  const beforeReady = early.selected.slice()
  early.pieces = [1, 2, 3]
  early.ready = true
  early.emit('ready')
  early.done = true
  early.emit('done')
  const settledEarly = await Promise.race([fetched.then(() => true), wait(1000).then(() => false)])
  check('keeping, pressed before a site\'s pieces are laid out, selects all of them once they are',
    beforeReady.length === 0 && JSON.stringify(early.selected) === '[[0,2]]' && settledEarly,
    `before ready ${JSON.stringify(beforeReady)}, then ${JSON.stringify(early.selected)}, settled ${settledEarly}`)

  // Every piece here, and `done` never said: WebTorrent decides it only as a
  // piece arrives, so keeping must see for itself that nothing is missing.
  const complete = Object.assign(new EventEmitter(), {
    ready: true, done: false, progress: 1, pieces: [1, 2, 3],
    bitfield: { get: () => true },
    select () {}
  })
  const fetchedWithoutDone = await Promise.race([fetchWhole(complete).then(() => true), wait(2000).then(() => false)])
  const counts = []
  const partial = Object.assign(new EventEmitter(), {
    ready: true, done: false, progress: 0.999, pieces: new Array(200).fill(0),
    bitfield: { get: i => i !== 199 },
    select () {}
  })
  const stillFetching = fetchWhole(partial, (have, total) => counts.push(`${have}/${total}`))
  const settledPartial = await Promise.race([stillFetching.then(() => true, () => true), wait(700).then(() => false)])
  partial.emit('close')
  const closedTells = await stillFetching.then(() => 'resolved', err => err.message)
  check('keeping ends once every piece is here, whether or not "done" comes, and not one piece before',
    fetchedWithoutDone && !settledPartial && counts.at(-1) === '199/200',
    `without done ${fetchedWithoutDone}, partial settled ${settledPartial}, counted ${counts.at(-1)}`)
  check('and a torrent closed while it is fetched ends the keeping with a reason', /closed/.test(closedTells), closedTells)

  // A swarm that stops sending: keeping gives up, rather than holding the
  // torrent, and every keep or forget of it, for the life of the tab.
  const stalled = Object.assign(new EventEmitter(), {
    ready: true, done: false, progress: 0.5, pieces: new Array(10).fill(0),
    bitfield: { get: i => i < 5 },
    select () {},
    deselect (from, to) { this.deselected = [from, to] }
  })
  const stallTells = await Promise.race([
    fetchWhole(stalled, () => {}, { stallMs: 300 }).then(() => 'resolved', err => err.message),
    wait(3000).then(() => 'hung')
  ])
  // A small torrent is taken whole whatever happens to a keep of it: giving
  // up on the keep must not take that selection with it.
  const small = Object.assign(new EventEmitter(), {
    ready: true, done: false, length: 1000, pieces: new Array(4).fill(0),
    bitfield: { get: i => i < 2 },
    select () {},
    deselect () { this.deselected = true }
  })
  await fetchWhole(small, () => {}, { stallMs: 300 }).catch(() => {})
  check('a keep that gives up on a small torrent leaves it taken whole', !small.deselected)

  // A slow peer, still sending one big piece: bytes arrive, whole pieces do
  // not, and that is no stall.
  let trickled = 0
  const slow = Object.assign(new EventEmitter(), {
    ready: true, done: false, pieces: new Array(4).fill(0),
    bitfield: { get: i => i < 1 },
    select () {},
    deselect () {}
  })
  Object.defineProperty(slow, 'downloaded', { get: () => (trickled += 10) })
  const slowTells = await Promise.race([
    fetchWhole(slow, () => {}, { stallMs: 300 }).then(() => 'resolved', err => err.message),
    wait(1500).then(() => 'still fetching')
  ])
  slow.emit('close')
  check('but not on a slow peer still sending a piece', slowTells === 'still fetching', slowTells)
  check('keeping gives up on a swarm that stops sending, and says so, and stops fetching it',
    /no peer sent the rest/.test(stallTells) && JSON.stringify(stalled.deselected) === '[0,9]', `${stallTells}; deselected ${JSON.stringify(stalled.deselected)}`)

  const publisher = await browser.createBrowserContext().then(c => c.newPage())
  const reader = await browser.createBrowserContext().then(c => c.newPage())
  try {
    for (const page of [publisher, reader]) {
      await page.goto(origin + '/', { waitUntil: 'load' })
      await page.waitForFunction(
        () => document.getElementById('status').textContent === 'Nothing open', { timeout: 30_000 })
    }
    const sites = await publisher.evaluate(async big => {
      const { seedTorrent } = await import('/js/swarm.js')
      const { createIdentity, formatSporePub } = await import('/js/identity.js')
      const { manifestEntries, signManifest } = await import('/js/manifest.js')
      const site = async (name, extra, signed, addedAfterSigning) => {
        const page = new TextEncoder().encode(`<h1>${name}</h1>`)
        const parts = [{ path: 'index.html', bytes: page }, { path: extra.name, bytes: extra.bytes }]
        if (signed) {
          const me = await createIdentity()
          const pub = new TextEncoder().encode(formatSporePub(me.hex, 'Large Author', null))
          parts.push({ path: 'spore.pub', bytes: pub })
          const sig = await signManifest(me.privateKey, { key: me.hex, site: null, entries: await manifestEntries(parts) })
          parts.push({ path: 'spore.sig', bytes: new TextEncoder().encode(sig) })
        }
        if (addedAfterSigning) parts.push({ path: addedAfterSigning, bytes: new TextEncoder().encode('slipped in') })
        const files = parts.map(part => {
          const file = new File([part.bytes], part.path.split('/').pop())
          file.fullPath = `${name}/${part.path}`
          return file
        })
        return (await seedTorrent(files, { name })).magnetURI
      }
      return {
        small: await site('small-site', { name: 'unread.bin', bytes: new Uint8Array(200_000) }),
        large: await site('large-site', { name: 'unread.bin', bytes: new Uint8Array(big) }, true),
        toKeep: await site('kept-large-site', { name: 'unread.bin', bytes: new Uint8Array(big) }),
        tampered: await site('tampered-large-site', { name: 'unread.bin', bytes: new Uint8Array(big) }, true, 'added.html')
      }
    }, WHOLE_SITE_BYTES + 2_000_000)

    // Waited on by infohash: both sites' pages are index.html, and a wait for
    // "a page called index.html" is satisfied by the one already showing.
    const open = async magnet => {
      const hash = /btih:([0-9a-f]{40})/.exec(magnet)[1]
      await reader.evaluate(m => { location.hash = m }, magnet)
      await reader.waitForFunction(h => document.getElementById('viewer').src.includes(`/${h}/`) &&
        document.getElementById('viewer').src.endsWith('/index.html'), { timeout: 60_000 }, hash)
    }
    const state = () => reader.evaluate(async () => {
      const { getClient } = await import('/js/swarm.js')
      const hash = /btih:([0-9a-f]{40})/.exec(decodeURIComponent(location.hash))[1]
      const torrent = await getClient().get(hash)
      return { done: torrent.done, downloaded: torrent.downloaded, length: torrent.length,
        progress: document.getElementById('progress').textContent }
    })

    await open(sites.small)
    let small
    for (let waited = 0; waited < 30_000; waited += 1000) {
      small = await state()
      if (small.done) break
      await wait(1000)
    }
    check('a small site is downloaded whole by whoever opens it, the file nobody asked for too',
      small.done, JSON.stringify(small))

    await open(sites.large)
    await wait(5000)
    const large = await state()
    check('a large site is fetched only as it is read, not whole',
      !large.done && large.downloaded < 5_000_000, `${large.downloaded} of ${large.length} bytes`)
    check('and the status bar says so rather than showing a stuck percentage',
      large.progress.includes('fetched as you read'), large.progress)
    const chip = await reader.$eval('#author', a => a.dataset.state)
    check('a large signed site is not checked unasked — that would fetch it all — and reads as unverified',
      chip === 'unverified' && !large.done, `chip ${chip}, ${large.downloaded} bytes`)

    // A file slipped into a large signed site after signing: the file list is
    // in the metadata, so that is caught at once, with nothing downloaded.
    await open(sites.tampered)
    await reader.waitForFunction(() => ['broken', 'unverified', 'verified'].includes(document.getElementById('author').dataset.state),
      { timeout: 20_000 }).catch(() => {})
    await wait(1000)
    const tamperedState = { chip: await reader.$eval('#author', a => a.dataset.state), ...(await state()) }
    check('a file added to a large signed site is caught at once, from its file list alone',
      tamperedState.chip === 'broken' && tamperedState.downloaded < 5_000_000,
      `chip ${tamperedState.chip}, ${tamperedState.downloaded} bytes`)
    await open(sites.large)

    // Read to the end — the gate fetches the file the page never asked for —
    // the site is all here, and its signature can be checked at no cost.
    await reader.evaluate(async magnet => {
      const hash = /btih:([0-9a-f]{40})/.exec(magnet)[1]
      await (await fetch(`/webtorrent/${hash}/large-site/unread.bin`)).arrayBuffer()
    }, sites.large)
    await reader.waitForFunction(() => document.getElementById('author').dataset.state === 'verified', { timeout: 60_000 })
      .catch(() => {})
    const readThrough = { chip: await reader.$eval('#author', a => a.dataset.state), done: (await state()).done }
    check('a large signed site read to the end is checked then, without being kept',
      readThrough.chip === 'verified' && readThrough.done, JSON.stringify(readThrough))

    // Keeping, on a large site nobody has read to the end.
    await open(sites.toKeep)
    await wait(2000)

    // Changed their mind while the browser was still being asked for its
    // storage estimate: no question afterwards, and nothing kept.
    const questions = []
    reader.on('dialog', d => { questions.push(d.message().slice(0, 40)); d.accept() })
    await reader.evaluate(() => {
      window.__estimate = StorageManager.prototype.estimate
      StorageManager.prototype.estimate = function () {
        return new Promise(resolve => setTimeout(() => resolve(window.__estimate.call(this)), 1500))
      }
    })
    await reader.click('#keep-toggle')
    await wait(300)
    await reader.click('#keep-toggle')
    await wait(2500)
    const changedMind = { questions: questions.length, checked: await reader.$eval('#keep-toggle', t => t.checked), done: (await state()).done }
    check('unticking Keep while the browser is still asked for room leaves no question and nothing kept',
      changedMind.questions === 0 && !changedMind.checked && !changedMind.done, JSON.stringify(changedMind))
    await reader.evaluate(() => { StorageManager.prototype.estimate = window.__estimate })

    // Asked with no room to keep it: told why before any question, and nothing
    // is fetched.
    await reader.evaluate(() => {
      StorageManager.prototype.estimate = async () => ({ usage: 0, quota: 1_000_000 })
    })
    await reader.click('#keep-toggle')
    await wait(3000)
    const refused = {
      notice: await reader.$eval('#notice', n => n.hidden ? '' : n.textContent),
      checked: await reader.$eval('#keep-toggle', t => t.checked),
      done: (await state()).done
    }
    check('with no room to keep it, the reader is told so first, and nothing is fetched',
      /needs about .* of storage/.test(refused.notice) && !refused.checked && !refused.done,
      JSON.stringify(refused).slice(0, 140))
    await reader.evaluate(() => { StorageManager.prototype.estimate = window.__estimate })

    // Keeping it is asking for all of it. The reader is slowed down so that
    // keeping lasts long enough to watch it, and to leave it running.
    const cdp = await reader.createCDPSession()
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 8 })
    const keptHash = /btih:([0-9a-f]{40})/.exec(sites.toKeep)[1]
    const keptState = () => reader.evaluate(async h => {
      const { getClient } = await import('/js/swarm.js')
      const { keptSites } = await import('/js/keep.js')
      const torrent = await getClient().get(h)
      return { done: !!torrent?.done, kept: (await keptSites()).some(site => site.infoHash === h) }
    }, keptHash)
    await reader.click('#keep-toggle')

    // While it runs on its own site, the status bar shows keeping's progress,
    // not the reading figure written over it.
    const shown = new Set()
    let sawKeeping = 0
    for (let waited = 0; waited < 60_000 && sawKeeping < 10; waited += 250) {
      await wait(250)
      const progress = await reader.$eval('#progress', p => p.textContent).catch(() => '')
      // From the first sign of keeping on: before it starts, the reading figure
      // is still the right thing to show.
      if (/fetching to keep|keeping/.test(progress) || shown.size > 0) {
        shown.add(progress.replace(/[\d.]+( ?[kMG]?B)?/g, '#'))
        sawKeeping++
      }
    }
    check('while a site is being kept, the status bar shows that, not the reading figure over it',
      [...shown].some(text => /fetching to keep/.test(text)) && ![...shown].some(text => /fetched as you read/.test(text)),
      [...shown].join(' | ').slice(0, 140))

    // Then the reader opens another site while it is still being kept: that
    // site's status bar is its own.
    const stillKeeping = !(await keptState()).kept
    await open(sites.small)
    const elsewhere = new Set()
    for (let waited = 0; waited < 3000; waited += 250) {
      await wait(250)
      elsewhere.add(await reader.$eval('#progress', p => p.textContent).catch(() => ''))
    }
    check('and a site opened meanwhile does not show another site\'s keeping in its status bar',
      stillKeeping && ![...elsewhere].some(text => /keep/.test(text)),
      `still keeping when left: ${stillKeeping}; shown: ${[...elsewhere].join(' | ').slice(0, 100)}`)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })

    let finished = { done: false, kept: false }
    for (let waited = 0; waited < 120_000 && !finished.kept; waited += 1000) {
      await wait(1000)
      finished = await keptState()
    }
    check('keeping a large site fetches the rest of it, and keeps it — even after it was left',
      finished.done && finished.kept, JSON.stringify(finished))
  } finally {
    await closeContexts(publisher, reader)
  }
}

/** A site whose links go everywhere a link can go, seeded from `page`. */
async function seedLinkSite (page) {
  return page.evaluate(async (other, viaGate) => {
    const index = new File([`<h1>links</h1>
      <p><a id="out" href="https://example.org/page?q=1">out</a></p>
      <p><a id="spore" href="magnet:?xt=urn:btih:${other}&dn=Other%20site">spore</a></p>
      <p><a id="gate" href="https://another-gate.example/#magnet:?xt=urn:btih:${viaGate}&dn=Via%20gate">via gate</a></p>
      <p><a id="inside" href="two.html">inside</a></p>
      <p><svg width="120" height="24"><a id="svgout" href="https://example.org/svg"><text x="0" y="16">svg link</text></a></svg></p>
      <p><a id="hexfrag" href="https://example.org/commit#${'a'.repeat(40)}">a commit</a></p>
      <p><a id="routed" href="https://example.org/routed">handled by the site</a></p>
      <p><a id="late" href="https://example.org/late">handled by a handler added later</a></p>
      <div id="shadowhost"><template shadowrootmode="open"><a id="inshadow" href="https://example.org/shadow">in a shadow root</a></template></div>
      <p><a id="gateenc" href="https://another-gate.example/#magnet%3A?xt=urn:btih:${viaGate}&dn=Encoded">escaped gate link</a></p>
      <p><a id="gatelet" href="https://another-gate.example/#%6Dagnet:?xt=urn:btih:${viaGate}&dn=Letters">letter-escaped gate link</a></p>
      <script>
        // A site's own router, on the window, as a single-page app would have it.
        addEventListener('click', e => {
          if (e.target.closest('#routed')) { e.preventDefault(); document.title = 'routed' }
        })
        // And one that arrives after the page has loaded, as after a fetch.
        addEventListener('load', () => setTimeout(() => addEventListener('click', e => {
          if (e.target.closest('#late')) { e.preventDefault(); document.title = 'late' }
        }), 200))
      </script>`], 'index.html', { type: 'text/html' })
    const two = new File(['<h1>two</h1>'], 'two.html', { type: 'text/html' })
    index.fullPath = 'links/index.html'
    two.fullPath = 'links/two.html'
    const { seedTorrent } = await import('/js/swarm.js')
    return (await seedTorrent([index, two], { name: 'links' })).infoHash
  }, OTHER_SITE, VIA_GATE)
}

/**
 * Close the link dialog the way a reader would, and make sure it closed: a
 * dialog left open is modal, and every click after it would fail for a reason
 * that has nothing to do with the check it lands in. If it does not close, it
 * says what the dialog did from the first close on — reopened, and when — which
 * is what a CI log needs to tell a slow click from a duplicate report.
 */
async function closeLinkDialog (page) {
  if (!(await page.$eval('#link-dialog', d => d.open))) return
  await page.evaluate(() => {
    if (window.__opens !== undefined) return
    window.__opens = []
    const show = HTMLDialogElement.prototype.showModal
    HTMLDialogElement.prototype.showModal = function () {
      if (this.id === 'link-dialog') window.__opens.push({ at: Math.round(performance.now()), url: document.getElementById('link-url').textContent })
      return show.call(this)
    }
    document.getElementById('link-dialog').addEventListener('close', () => window.__opens.push({ closed: Math.round(performance.now()) }))
  })
  // Two frames first. With content isolation the site's frame is another
  // process, and the browser routes a click by hit-test data that trails the
  // screen by a frame or so: clicked the instant the dialog appeared, the
  // click went to the frame beneath it. Seen in CI, and told apart from a
  // reopened dialog by the report below (nothing reopened; focus still in the
  // frame; the button in view). No reader clicks within a frame of it opening.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await page.click('#link-stay')
  try {
    await page.waitForFunction(() => !document.getElementById('link-dialog').open, { timeout: 5000 })
  } catch (err) {
    console.log('  [dialog] did not close:', JSON.stringify(await page.evaluate(() => ({
      opens: window.__opens, open: document.getElementById('link-dialog').open,
      active: document.activeElement?.id, stay: (() => { const r = document.getElementById('link-stay').getBoundingClientRect(); return [r.x, r.y, r.width, r.height, innerWidth, innerHeight] })()
    }))))
    throw err
  }
}

/** What the link dialog says, or null when it is not open. */
function linkDialog (page) {
  return page.evaluate(() => {
    const dialog = document.getElementById('link-dialog')
    if (!dialog.open) return null
    const leave = document.getElementById('link-leave')
    return {
      title: document.getElementById('link-title').textContent,
      what: document.getElementById('link-what').textContent,
      leave: leave.hidden ? null : { href: leave.href, target: leave.target, rel: leave.rel },
      open: !document.getElementById('link-open').hidden
    }
  })
}

/**
 * Links that leave a site: asked about, then followed — never silently dead.
 *
 * An outside link opens a dialog naming its host, whose way out is a real link
 * with no referrer and no opener; a link to another Spore site — a magnet, or
 * any gate's URL — opens on this gate. The site's own links are left alone, and
 * a click a script fakes is not the reader choosing to leave.
 */
async function checkLinksOutOfASite (page) {
  const hash = await seedLinkSite(page)
  await page.evaluate(h => { location.hash = h }, hash)
  await page.waitForFunction(() => /\/index\.html$/.test(document.getElementById('viewer').src), { timeout: 20_000 })
  let site = await siteFrame(page)

  await site.click('#out')
  await wait(300)
  const out = await linkDialog(page)
  check('a click on an outside link asks first, naming where it goes',
    out?.title === 'Leave Spore?' && out.what.includes('example.org'), JSON.stringify(out))
  check('and the way out is a real link: new tab, no referrer, no opener',
    out?.leave?.href === 'https://example.org/page?q=1' && out.leave.target === '_blank' &&
    /noopener/.test(out.leave.rel) && /noreferrer/.test(out.leave.rel), JSON.stringify(out?.leave))
  check('and the site stays where it was', site.url().endsWith('/index.html'), site.url())
  await closeLinkDialog(page)

  const faked = await site.evaluate(() => {
    const click = new MouseEvent('click', { bubbles: true, cancelable: true })
    document.getElementById('out').dispatchEvent(click)
    return click.defaultPrevented
  })
  await wait(500)
  check('a click the site\'s own script fakes does not ask', await linkDialog(page) === null)
  // Nor does it go anywhere: cancelled, rather than left to the frame's policy
  // to refuse, which would have replaced the site with an error page.
  let stayed = ''
  try { stayed = await site.evaluate(() => location.href) } catch (err) { stayed = err.message }
  check('and it is cancelled, so the site stays where it was', faked && stayed.endsWith('/index.html'),
    `cancelled: ${faked}, at ${stayed.split('/').pop()}`)

  await site.click('#inside')
  await page.waitForFunction(() => location.hash.includes('x.sp=two.html'), { timeout: 10_000 }).catch(() => {})
  check('the site\'s own links are left alone', await linkDialog(page) === null &&
    (await page.evaluate(() => location.hash)).includes('x.sp=two.html'))

  await page.evaluate(h => { location.hash = h }, hash)
  await page.waitForFunction(() => /\/index\.html$/.test(document.getElementById('viewer').src), { timeout: 20_000 })
  site = await siteFrame(page)
  await site.click('#spore')
  await wait(300)
  const spore = await linkDialog(page)
  check('a magnet link asks before opening another Spore site, by name',
    spore?.title === 'Open another Spore site?' && spore.what.includes('Other site') && spore.open && !spore.leave,
    JSON.stringify(spore))
  await page.click('#link-open')
  await page.waitForFunction(o => location.hash.includes(o), { timeout: 5000 }, OTHER_SITE).catch(() => {})
  check('and opens it on this gate', (await page.evaluate(() => location.hash)).includes(OTHER_SITE))

  await page.evaluate(h => { location.hash = h }, hash)
  await page.waitForFunction(() => /\/index\.html$/.test(document.getElementById('viewer').src), { timeout: 20_000 })
  site = await siteFrame(page)
  const before = await page.evaluate(() => location.origin)
  await site.click('#gate')
  await wait(300)
  const viaGate = await linkDialog(page)
  await page.click('#link-open').catch(() => {})
  await page.waitForFunction(o => location.hash.includes(o), { timeout: 5000 }, VIA_GATE).catch(() => {})
  const landed = await page.evaluate(() => ({ origin: location.origin, hash: location.hash }))
  check('a link to a site through another gate opens it here, not there',
    viaGate?.what.includes('Via gate') && landed.origin === before && landed.hash.includes(VIA_GATE),
    JSON.stringify({ what: viaGate?.what, ...landed }).slice(0, 120))

  // An SVG link's href is not a string, and must not be left out for it.
  await page.evaluate(h => { location.hash = h }, hash)
  await page.waitForFunction(() => /\/index\.html$/.test(document.getElementById('viewer').src), { timeout: 20_000 })
  site = await siteFrame(page)
  await site.click('#svgout text')
  await wait(300)
  const svg = await linkDialog(page)
  check('an outside link inside an SVG asks like any other',
    svg?.leave?.href === 'https://example.org/svg', JSON.stringify(svg?.leave ?? null))
  await closeLinkDialog(page)

  // Ctrl-click is the browser's own "open in a new tab", like the middle
  // click: on a web link it is left to the browser, on a Spore link it is not.
  // Any tab it opens is closed at once; nothing here needs example.org.
  const closeNewTabs = target => { target.page().then(p => p?.close()).catch(() => {}) }
  browser.on('targetcreated', closeNewTabs)
  try {
    await page.keyboard.down('Control')
    await site.click('#out')
    await page.keyboard.up('Control')
    await wait(300)
    const modifiedOut = await linkDialog(page)
    check('a Ctrl-click on a web link is left to the browser, like a middle click',
      modifiedOut === null && site.url().endsWith('/index.html'), JSON.stringify(modifiedOut))

    await page.keyboard.down('Control')
    await site.click('#spore')
    await page.keyboard.up('Control')
    await wait(300)
    const modifiedSpore = await linkDialog(page)
    check('but a Ctrl-click on a Spore link still opens on this gate, not elsewhere',
      modifiedSpore?.title === 'Open another Spore site?', JSON.stringify(modifiedSpore))
    await closeLinkDialog(page)

    // Both halves agree on what a Spore link is, however its fragment is escaped.
    await page.keyboard.down('Control')
    await site.click('#gatelet')
    await page.keyboard.up('Control')
    await wait(300)
    const letters = await linkDialog(page)
    check('a gate link escaped letter by letter is a Spore link to both halves of the rule',
      letters?.title === 'Open another Spore site?' && letters.what.includes('Letters'), JSON.stringify(letters))
    await closeLinkDialog(page)
  } finally {
    await page.keyboard.up('Control')
    browser.off('targetcreated', closeNewTabs)
  }

  // A gate URL whose fragment is escaped is still a gate URL.
  await site.click('#gateenc')
  await wait(300)
  const escapedGate = await linkDialog(page)
  check('a gate link with an escaped fragment is still a Spore link',
    escapedGate?.title === 'Open another Spore site?' && escapedGate.what.includes('Encoded'), escapedGate?.title)
  await closeLinkDialog(page)

  // A link inside a shadow root, declared in plain HTML.
  await site.click('pierce/#inshadow')
  await wait(300)
  const shadow = await linkDialog(page)
  check('an outside link inside a shadow root asks like any other',
    shadow?.leave?.href === 'https://example.org/shadow', JSON.stringify(shadow?.leave ?? null))
  await closeLinkDialog(page)

  // A web address whose fragment merely looks like an infohash is the web.
  await page.evaluate(() => { location.hash = '' })
  await wait(500)
  await page.evaluate(h => { location.hash = h }, hash)
  await page.waitForFunction(() => /\/index\.html$/.test(document.getElementById('viewer').src), { timeout: 20_000 })
  site = await siteFrame(page)
  await site.click('#hexfrag')
  await wait(300)
  const hexfrag = await linkDialog(page)
  check('a web link whose fragment looks like an infohash is treated as the web, not as Spore',
    hexfrag?.title === 'Leave Spore?', hexfrag?.title)
  await closeLinkDialog(page)

  // With scripts on, a site that handles a link itself is left to do so.
  await page.evaluate(h => {
    const allowed = JSON.parse(localStorage.getItem('spore.scripts-allowed') ?? '[]')
    localStorage.setItem('spore.scripts-allowed', JSON.stringify([...allowed, h]))
    location.hash = ''
  }, hash)
  await wait(500)
  await page.evaluate(h => { location.hash = h }, hash)
  await page.waitForFunction(() => /\/index\.html$/.test(document.getElementById('viewer').src), { timeout: 20_000 })
  site = await siteFrame(page)
  await site.click('#routed')
  await wait(300)
  const routed = { dialog: await linkDialog(page), title: await site.evaluate(() => document.title) }
  check('a link the site\'s own script handles, even on the window, is left to it',
    routed.dialog === null && routed.title === 'routed', JSON.stringify(routed).slice(0, 100))

  await wait(500)
  await site.click('#late')
  await wait(300)
  const late = { dialog: await linkDialog(page), title: await site.evaluate(() => document.title) }
  check('and so is one whose handler the site added after the page had loaded',
    late.dialog === null && late.title === 'late', JSON.stringify(late).slice(0, 100))
  await closeLinkDialog(page)

  await page.evaluate(() => { location.hash = '' })
  await wait(500)
}

/**
 * A kept site survives a reload with nobody seeding it.
 *
 * The reported sequence: keep a site, close the tab that published it, reload.
 * The site was lost — which is precisely what keeping it is supposed to
 * prevent. Reloading discards the client, so after it there is no peer
 * anywhere and the only possible source is IndexedDB.
 */
async function checkKeptSiteSurvivesReload (page) {
  const kept = await browser.createBrowserContext()
  const victim = await kept.newPage()
  victim.on('dialog', async dialog => { await dialog.accept() })

  await victim.goto(origin + '/', { waitUntil: 'load' })
  await victim.waitForFunction(
    () => document.getElementById('status').textContent === 'Nothing open', { timeout: 30_000 })

  const hash = await victim.evaluate(async (site, paths) => {
    const files = []
    for (const path of paths) {
      const res = await fetch(`/${site}/${path}`)
      const file = new File([await res.blob()], path.split('/').pop())
      file.fullPath = `${site}/${path}`
      files.push(file)
    }
    const { publish } = await import('/js/publish.js')
    return (await publish(files, site)).infoHash
  }, SITE, SITE_FILES)

  await victim.evaluate(h => { location.hash = h }, hash)
  await victim.waitForFunction(() => {
    const frame = document.getElementById('viewer')
    return !frame.hidden && frame.src.includes('/webtorrent/')
  }, { timeout: 30_000 })

  await victim.click('#keep-toggle')
  await victim.waitForFunction(() => !document.getElementById('kept').hidden, { timeout: 30_000 })

  // The reload throws the swarm client away. Nothing else has these bytes.
  await victim.reload({ waitUntil: 'load' })

  let rendered = false
  for (let waited = 0; waited < 45_000 && !rendered; waited += 2000) {
    await wait(2000)
    rendered = await victim.evaluate(() => {
      const frame = document.getElementById('viewer')
      return !frame.hidden && frame.src.includes('/webtorrent/')
    })
  }
  check('a kept site comes back after a reload with nobody seeding it', rendered,
    await victim.evaluate(() => document.getElementById('error-title').textContent ||
      document.getElementById('notice').textContent))

  if (rendered) {
    const frame = victim.frames().find(f => f.url().includes('/webtorrent/'))
    const heading = await frame?.evaluate(() => document.querySelector('h1')?.textContent)
    check('and it renders from disk, not from a peer', heading === 'Spore', heading)
  }

  await kept.close()
}

/**
 * An uncontrolled page must recover on its own.
 *
 * Reported from Chromium as `Worker controlling: NO` with a registration
 * present at `/` — the worker installed and simply never took this page over.
 * A hard reload produces exactly that state, and `clients.claim()` only runs on
 * activate, which happened long before. Asking the worker to claim is the fix;
 * this checks the ask works, starting from a genuinely uncontrolled page.
 */
async function checkUncontrolledPageRecovers (page) {
  const recovered = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration()
    const before = !!navigator.serviceWorker.controller

    const claimed = await new Promise(resolve => {
      const { port1, port2 } = new MessageChannel()
      const timer = setTimeout(() => resolve(null), 3000)
      port1.onmessage = ({ data }) => { clearTimeout(timer); resolve(data) }
      registration.active.postMessage({ type: 'spore/claim' }, [port2])
    })
    return { before, claimed, after: !!navigator.serviceWorker.controller }
  })

  // Honest about what this proves. A page that is genuinely uncontrolled
  // cannot be manufactured here — a hard reload is the way to get one and no
  // automation API performs one — so this covers the round-trip and the
  // resulting state, not the recovery itself. The recovery is the same call.
  check('the worker answers a request to claim this page',
    recovered.claimed?.claimed === true, JSON.stringify(recovered))
  check('the page is controlled after claiming', recovered.after === true, JSON.stringify(recovered))
}

/**
 * A viewer that never navigates must be detected, not left blank.
 *
 * Reported as "I see the frame of the website but not the content", with the
 * only trace a console line showing the frame still on about:blank. The silence
 * was as much the bug as the blank frame.
 *
 * Driving Viewer directly is deliberate. The obvious approach — blocking the
 * frame's request — cannot work, and finding out why was the useful part: the
 * service worker answers that request, so it never reaches the network layer an
 * automation tool can interfere with. A URL the gate's own `frame-src` refuses
 * leaves the frame exactly where the report described it.
 */
async function checkStuckViewerIsDetected (page) {
  const result = await page.evaluate(async () => {
    const { Viewer } = await import('/js/viewer.js')
    const frame = document.createElement('iframe')
    frame.src = 'about:blank'
    document.body.append(frame)
    const viewer = new Viewer(frame)

    const refused = await viewer.show('https://example.invalid/nope.html', { scripts: false })
    const accepted = await viewer.show(location.origin + '/example-site/index.html', { scripts: false })
    frame.remove()
    return { refused, accepted }
  })

  check('a viewer that never navigates is detected', result.refused === false, JSON.stringify(result))
  check('a viewer that does navigate is not falsely accused', result.accepted === true, JSON.stringify(result))
}

/**
 * Content isolation: each site on an origin of its own.
 *
 * A second gate, served with the option on. `spore.localhost` and
 * `<hash>.spore-content.localhost` reach the same local server: the browser
 * resolves `*.localhost` to loopback and treats it as a secure context, so no
 * certificate or DNS is involved. The content domain is on a different *site*
 * from the gate, as a real deployment's must be: a content domain under the
 * gate's could set cookies the gate receives. That makes every site frame a
 * third-party frame, which is the case storage partitioning applies to — and
 * the one measured to work. See spec/second-origin-isolation.md.
 *
 * What is checked is the boundary, not only that pages arrive: that a site
 * with scripts on cannot reach the gate's storage or worker, and that the gate
 * answers a content origin about its own torrent and no other.
 */
/**
 * A site reading another torrent: a player and an album, published apart
 * (spec/apps.md). Run on both halves with the same site code, which is the
 * point: the app asks its `parent`, and that is the gate on the shared origin
 * and the relay with isolation on.
 */
async function checkApps (gateOrigin, label) {
  // A context of its own: another gate tab on this origin would answer the
  // worker too, without the player's torrent.
  const context = await browser.createBrowserContext()
  const page = await context.newPage()
  page.on('dialog', dialog => dialog.accept()) // the scripts warning
  const questions = answerQuestions(page)
  const asked = questions.asked
  try {
    await page.goto(gateOrigin + '/', { waitUntil: 'load' })
    await page.waitForFunction(
      () => document.getElementById('status').textContent === 'Nothing open', { timeout: 30_000 })

    const { album, player } = await page.evaluate(async () => {
      // One second of a quiet tone, as a WAV any Chromium decodes.
      const rate = 8000
      const wav = new DataView(new ArrayBuffer(44 + rate * 2))
      const text = (at, s) => [...s].forEach((c, i) => wav.setUint8(at + i, c.charCodeAt(0)))
      text(0, 'RIFF'); wav.setUint32(4, 36 + rate * 2, true); text(8, 'WAVE'); text(12, 'fmt ')
      wav.setUint32(16, 16, true); wav.setUint16(20, 1, true); wav.setUint16(22, 1, true)
      wav.setUint32(24, rate, true); wav.setUint32(28, rate * 2, true); wav.setUint16(32, 2, true)
      wav.setUint16(34, 16, true); text(36, 'data'); wav.setUint32(40, rate * 2, true)
      for (let i = 0; i < rate; i++) wav.setInt16(44 + i * 2, Math.sin(i / 5) * 4000, true)

      const file = (parts, path, type) => {
        const f = new File(parts, path.split('/').pop(), { type })
        f.fullPath = path
        return f
      }
      const { seedTorrent } = await import('/js/swarm.js')
      const albumTorrent = await seedTorrent([
        file([wav.buffer], 'album/01.wav', 'audio/wav'),
        file(['<h1>a page of the album</h1>'], 'album/page.html', 'text/html'),
        file(["postMessage('ran as the album')"], 'album/w.js', 'text/javascript')
      ], { name: 'album' })
      const playerTorrent = await seedTorrent([
        file([`<h1>player</h1><p id="probe">off</p>
          <script>document.getElementById('probe').textContent = 'on'</script>`], 'player/index.html', 'text/html'),
        // Two files, or the torrent is a single file named after itself.
        file(['h1 { color: teal }'], 'player/player.css', 'text/css')
      ], { name: 'player' })
      return { album: albumTorrent.infoHash, player: playerTorrent.infoHash }
    })

    // What the player runs, in the frame, to ask its parent.
    // The answer, with how many "pending" notes came before it.
    const ask = (frame, magnet, kind = 'app/open') => frame.evaluate((magnet, kind) => new Promise(resolve => {
      const { port1, port2 } = new MessageChannel()
      let pending = 0
      port1.onmessage = ({ data }) => {
        if (data?.pending) { pending++; return }
        resolve(data && typeof data === 'object' ? { ...data, pending } : data)
      }
      parent.postMessage({ spore: kind, magnet }, '*', [port2])
      setTimeout(() => resolve('no answer'), 15_000)
    }), magnet, kind)
    const kept = h => page.evaluate(h => import('/js/keep.js').then(m => m.isKept(h)), h)
    const status = (frame, url, headers = {}) => frame.evaluate((url, headers) =>
      fetch(url, { headers, cache: 'no-store' }).then(r => r.status, e => 'ERR ' + e.message), url, headers)
    const tr = tracker ? `&tr=${encodeURIComponent(trackerURL)}` : ''
    const albumMagnet = `magnet:?xt=urn:btih:${album}&dn=album${tr}`

    // A second Spore tab, idle, as a reader has after a reload or two. It has
    // its own client without these torrents, and its 404 must not be the
    // answer the site gets.
    const idle = await context.newPage()
    await idle.goto(gateOrigin + '/', { waitUntil: 'load' })
    await idle.waitForFunction(
      () => document.getElementById('status').textContent === 'Nothing open', { timeout: 30_000 })
    // Back in front: Chrome holds a background tab's confirm() until it is.
    await page.bringToFront()

    await page.evaluate(h => { location.hash = h }, player)
    let site = await siteFrame(page)
    const shown = await settle(page, () => document.querySelector('h1')?.textContent, t => t === 'player')
    check(`${label}apps: with another Spore tab open, the site is shown, not that tab's 404`,
      shown === 'player', shown)
    const songURL = new URL(`/webtorrent/${album}/album/01.wav`, site.url()).href

    asked.length = 0
    await page.click('#scripts-toggle')
    const on = await settle(page, () => document.getElementById('probe')?.textContent, t => t === 'on')
    check(`${label}apps: (the player runs with scripts on)`, on === 'on', on)
    site = await siteFrame(page)

    check(`${label}apps: before asking, the player cannot read the album`,
      await status(site, songURL) === 403)

    asked.length = 0
    const granted = await ask(site, albumMagnet)
    const song = granted?.files?.find(f => f.path === 'album/01.wav')
    check(`${label}apps: asking opens the album and lists its files`,
      granted?.ok === true && granted.infoHash === album && song?.url === songURL, JSON.stringify(granted).slice(0, 200))
    check(`${label}apps: the reader is asked, and told the swarm sees their IP`,
      asked.length === 1 && /IP\s+address/.test(asked[0]) && asked[0].includes(album), asked[0]?.split('\n')[0])
    check(`${label}apps: the app hears at once that the reader is being asked`, granted?.pending === 1, String(granted?.pending))
    check(`${label}apps: Spore's own trackers are not offered as the magnet's`,
      !tracker || !asked[0].includes(trackerURL), asked[0])

    check(`${label}apps: the player reads the album's file once granted`,
      await status(site, songURL) === 200)
    check(`${label}apps: with byte ranges, so media can seek`,
      await status(site, songURL, { Range: 'bytes=0-99' }) === 206)
    const played = await site.evaluate(url => new Promise(resolve => {
      const audio = new Audio()
      audio.onloadedmetadata = () => resolve(audio.duration)
      audio.onerror = () => resolve('error ' + audio.error?.code)
      audio.src = url
      setTimeout(() => resolve('timeout'), 15_000)
    }), song?.url ?? songURL)
    check(`${label}apps: an <audio> in the player plays it`,
      typeof played === 'number' && played > 0.9, String(played))

    // A grant is for files, not for putting the album's pages in the player.
    const framed = await site.evaluate(url => new Promise(resolve => {
      const frame = document.createElement('iframe')
      frame.onload = () => {
        try { resolve(frame.contentDocument.body.textContent) } catch (err) { resolve('unreadable ' + err.name) }
      }
      frame.src = url
      document.body.append(frame)
      setTimeout(() => resolve('timeout'), 15_000)
    }), songURL.replace('01.wav', 'page.html'))
    check(`${label}apps: but cannot frame the album's pages inside itself`,
      /refused|can only ask/.test(framed) && !framed.includes('a page of the album'), framed.slice(0, 80))

    // Nor for running its scripts as a worker, which would count as the album.
    const worker = await site.evaluate(url => new Promise(resolve => {
      try {
        const w = new Worker(url)
        w.onmessage = ({ data }) => resolve(data)
        w.onerror = () => resolve('refused')
      } catch (err) { resolve('refused ' + err.name) }
      setTimeout(() => resolve('timeout'), 10_000)
    }), songURL.replace('01.wav', 'w.js'))
    check(`${label}apps: nor start the album's scripts as a worker`, /^refused/.test(worker), worker)

    asked.length = 0
    const again = await ask(site, albumMagnet)
    check(`${label}apps: asking again under a grant does not ask the reader again`,
      again?.ok === true && asked.length === 0, JSON.stringify(again).slice(0, 80))

    // A question on screen does not stop the gate: the granted album still
    // reads. And a second question from the same site waits its turn.
    questions.hold = true
    asked.length = 0
    const first = ask(site, `magnet:?xt=urn:btih:${'ab'.repeat(20)}`).catch(e => 'ERR ' + e.message)
    await page.waitForFunction(() => document.getElementById('app-dialog').open, { timeout: 10_000 }).catch(() => {})
    const readWhileAsking = await status(site, songURL, { Range: 'bytes=0-99' })
    const second = await ask(site, `magnet:?xt=urn:btih:${'cd'.repeat(20)}`)
    questions.answers.push('deny')
    questions.hold = false
    const firstAnswer = await first
    check(`${label}apps: while the reader is asked, the site's granted reads go on`, readWhileAsking === 206, String(readWhileAsking))
    check(`${label}apps: one question at a time per site; the next is told to wait`,
      second?.ok === false && /already asking/.test(second.reason) && firstAnswer?.ok === false && asked.length === 1,
      `${JSON.stringify(second)} / ${JSON.stringify(firstAnswer)}`)

    // The same album by a base32 infohash, as archive.org writes its magnets.
    let bits = ''
    for (const byte of Buffer.from(album, 'hex')) bits += byte.toString(2).padStart(8, '0')
    const base32 = bits.match(/.{5}/g).map(b => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[parseInt(b, 2)]).join('')
    asked.length = 0
    const byBase32 = await ask(site, `magnet:?xt=urn:btih:${base32}&dn=album`)
    check(`${label}apps: a base32 infohash is the same torrent, under the same grant`,
      byBase32?.ok === true && byBase32.infoHash === album && asked.length === 0, JSON.stringify(byBase32).slice(0, 120))

    // Keeping the album on this device: asked every time, only for a torrent
    // the site may read, and the reader's own once kept.
    const notGranted = await ask(site, `magnet:?xt=urn:btih:${'3c'.repeat(20)}`, 'app/keep')
    check(`${label}apps: keeping a torrent the site may not read is refused without a question`,
      notGranted?.ok === false && /read that torrent first/.test(notGranted.reason) && notGranted.pending === 0,
      JSON.stringify(notGranted))
    asked.length = 0
    questions.answers.push('deny')
    const keepRefused = await ask(site, albumMagnet, 'app/keep')
    check(`${label}apps: keeping asks the reader, saying how much, and a no keeps nothing`,
      keepRefused?.ok === false && asked.length === 1 && /seed it every time you open Spore/.test(asked[0]) &&
      /on this device: [\d.]+ [kKMG]?B\./.test(asked[0]) && !/which this torrent was opened with/.test(asked[0]) &&
      !(await kept(album)), JSON.stringify(keepRefused))
    asked.length = 0
    const keptNow = await ask(site, albumMagnet, 'app/keep')
    check(`${label}apps: once agreed to, the album is kept on this device`,
      keptNow?.ok === true && keptNow.kept === true && keptNow.pending === 1 && await kept(album), JSON.stringify(keptNow))
    const reopened = await ask(site, albumMagnet)
    check(`${label}apps: and opening it says so`, reopened?.kept === true, String(reopened?.kept))
    asked.length = 0
    questions.answers.push('deny')
    const forgetRefused = await ask(site, albumMagnet, 'app/forget')
    check(`${label}apps: forgetting asks the reader too, naming what was kept, and a no leaves it kept`,
      forgetRefused?.ok === false && asked.length === 1 && await kept(album) &&
      new RegExp(`delete “[^”]+” \\(${album}\\)`).test(asked[0]), `${JSON.stringify(forgetRefused)} ${asked[0]?.split('\n').slice(0, 3).join(' | ')}`)
    const forgotten = await ask(site, albumMagnet, 'app/forget')
    check(`${label}apps: once agreed to, it is forgotten`,
      forgotten?.ok === true && forgotten.kept === false && !(await kept(album)), JSON.stringify(forgotten))
    // A torrent opened with a tracker the reader let this site use: keeping
    // it announces there at every start, so the question names it.
    const siteTracker = 'wss://tracker.invalid/kept'
    const trackedAlbum = await page.evaluate(async (own, extra) => {
      const { seedTorrent } = await import('/js/swarm.js')
      const f = new File(['a song'], 'song.wav')
      f.fullPath = 'tracked/song.wav'
      return (await seedTorrent([f], { name: 'tracked', announceList: [...own.map(t => [t]), [extra]] })).infoHash
    }, await page.evaluate(() => import('/js/config.js').then(m => m.DEFAULT_TRACKERS)), siteTracker)
    await ask(site, `magnet:?xt=urn:btih:${trackedAlbum}&tr=${encodeURIComponent(siteTracker)}`)
    asked.length = 0
    questions.answers.push('deny')
    await ask(site, `magnet:?xt=urn:btih:${trackedAlbum}`, 'app/keep')
    check(`${label}apps: keeping names the trackers the site was let use, which hear of it at every start`,
      asked.length === 1 && asked[0].includes(siteTracker), asked[0]?.split('\n').slice(-6).join(' | '))

    // Kept again, to see that it outlives the site's scripts.
    await ask(site, albumMagnet, 'app/keep')

    // A magnet's own wss:// trackers are the reader's to agree to, by name:
    // asked about, then used; a new one under an old grant asked about again,
    // never used silently.
    const absent = 'd'.repeat(40)
    const tracked = `magnet:?xt=urn:btih:${absent}&tr=${encodeURIComponent('wss://tracker.invalid/album')}`
    asked.length = 0
    // Not awaited: nobody seeds it. The frame reloads later, ending the wait.
    ask(site, tracked).catch(() => {})
    const announced = await page.waitForFunction(async h => {
      const { getClient } = await import('/js/swarm.js')
      const torrent = await getClient().get(h)
      return torrent && JSON.stringify(torrent.announce ?? [])
    }, { timeout: 15_000 }, absent).then(h => h.jsonValue(), () => 'never joined')
    check(`${label}apps: the magnet's own trackers are named to the reader, and used once agreed to`,
      asked.length === 1 && asked[0].includes('wss://tracker.invalid/album') && announced.includes('tracker.invalid'),
      `asked ${asked.length}; ${announced}`)

    // A torrent already running keeps the trackers it was added with; one it
    // lacks would never be called, so the reader is not asked about it.
    asked.length = 0
    const newTracker = await ask(site, `${albumMagnet}&tr=${encodeURIComponent('wss://other.invalid/')}`)
    check(`${label}apps: a tracker a running torrent cannot use is not offered`,
      asked.length === 0 && newTracker?.ok === true, `asked ${asked.length}: ${JSON.stringify(newTracker).slice(0, 60)}`)

    // An address too long to read whole is not offered at all.
    asked.length = 0
    const long = `wss://tracker.invalid/${'x'.repeat(300)}`
    const longAsked = await ask(site, `${albumMagnet}&tr=${encodeURIComponent(long)}`)
    check(`${label}apps: a tracker address too long to show whole is not offered`,
      longAsked?.ok === true && asked.length === 0, `asked ${asked.length}`)

    // Agreed to after a first attempt nobody answered: the torrent is joined
    // again with them, not left on the trackers it was first added with.
    const late = 'ef'.repeat(20)
    const inClient = h => import('/js/swarm.js').then(async m => Boolean(await m.getClient().get(h)))
    asked.length = 0
    ask(site, `magnet:?xt=urn:btih:${late}`).catch(() => {})
    await page.waitForFunction(inClient, { timeout: 15_000 }, late).catch(() => {})
    // Nobody answers: the attempt fails (METADATA_SILENT_MS) and the torrent
    // it added is closed, not left announcing on Spore's trackers alone.
    const closedAfterFailing = await page.waitForFunction(async h => !(await import('/js/swarm.js').then(m => m.getClient().get(h))),
      { timeout: 90_000, polling: 1000 }, late).then(() => true, () => false)
    check(`${label}apps: a torrent joined for an app that nobody answers is closed when the attempt fails`, closedAfterFailing)
    ask(site, `magnet:?xt=urn:btih:${late}&tr=${encodeURIComponent('wss://late.invalid/')}`).catch(() => {})
    const lateAnnounce = await page.waitForFunction(async h => {
      const torrent = await (await import('/js/swarm.js')).getClient().get(h)
      const list = JSON.stringify(torrent?.announce ?? [])
      return list.includes('late.invalid') && list
    }, { timeout: 15_000 }, late).then(h => h.jsonValue(), () => 'not added')
    check(`${label}apps: trackers agreed to later reach a torrent nobody answered yet`,
      lateAnnounce !== 'not added' && asked.length === 2, `asked ${asked.length}; ${lateAnnounce}`)
    const both = await page.evaluate(async () => {
      const { openTorrent } = await import('/js/swarm.js')
      const magnet = `magnet:?xt=urn:btih:${'e'.repeat(40)}`
      const settled = Promise.all([openTorrent(magnet), openTorrent(magnet)]).then(() => 'joined', e => 'failed: ' + e.message)
      return Promise.race([settled, new Promise(resolve => setTimeout(() => resolve('both still joining'), 3000))])
    })
    check(`${label}apps: two opens of one torrent at once share the join`, both === 'both still joining', both)

    // A grant is worth no more than the scripts permission it was asked under,
    // whatever cleared that permission (Diagnostics' reset, say).
    const scriptsSet = await page.evaluate(() => localStorage.getItem('spore.scripts-allowed'))
    await page.evaluate(() => localStorage.removeItem('spore.scripts-allowed'))
    const withoutScripts = await status(site, songURL)
    await page.evaluate(v => localStorage.setItem('spore.scripts-allowed', v), scriptsSet)
    check(`${label}apps: a grant does not outlive the site's scripts permission`, withoutScripts === 403, String(withoutScripts))

    // A window of this origin that is no gate never answers the worker. A file
    // that is truly missing must not wait the full timeout for it.
    const other = await context.newPage()
    await other.goto(gateOrigin + '/README.md', { waitUntil: 'load' })
    await page.bringToFront()
    const started = Date.now()
    const missing = await status(site, new URL('nothing-here.css', site.url()).href)
    const took = Date.now() - started
    await other.close()
    check(`${label}apps: a missing file is a quick 404, with a tab that never answers open`,
      missing === 404 && took < 8000, `${missing} in ${took} ms`)

    // Only the viewer's site is heard. Asked for the album it holds a grant
    // for, so a request that got through would be answered at once. With
    // isolation on, the site writes to the gate directly, even as its relay;
    // on the shared origin, a window other than the site — the gate's own.
    const stranger = label
      ? await site.evaluate(m => new Promise(resolve => {
        const messages = [{ spore: 'app/open', magnet: m }, { spore: 'relay/open', relay: parent.location.href, magnet: m }]
        for (const message of messages) {
          const { port1, port2 } = new MessageChannel()
          port1.onmessage = ({ data }) => resolve(data)
          top.postMessage(message, '*', [port2])
        }
        setTimeout(() => resolve('no answer'), 3000)
      }), albumMagnet)
      : await page.evaluate(m => new Promise(resolve => {
        const { port1, port2 } = new MessageChannel()
        port1.onmessage = ({ data }) => resolve(data)
        window.postMessage({ spore: 'app/open', magnet: m }, '*', [port2])
        setTimeout(() => resolve('no answer'), 3000)
      }), albumMagnet)
    check(`${label}apps: a request from anything but the viewer's site is refused`,
      stranger === 'no answer' || stranger?.ok === false, JSON.stringify(stranger))

    // A grant erased in another tab of this gate (there, scripts off and on
    // again, while this tab slept): this tab lets go of the torrent too, and
    // the request still joining is told so at once.
    const pendingHere = '5a'.repeat(20)
    const hereAnswer = ask(site, `magnet:?xt=urn:btih:${pendingHere}`).catch(e => 'ERR ' + e.message)
    await page.waitForFunction(async h => Boolean(await (await import('/js/swarm.js')).getClient().get(h)), { timeout: 15_000 }, pendingHere).catch(() => {})
    const readsBefore = await page.evaluate(() => localStorage.getItem('spore.reads-allowed'))
    await idle.evaluate((p, h) => {
      const reads = JSON.parse(localStorage.getItem('spore.reads-allowed') ?? '{}')
      reads[p] = (reads[p] ?? []).filter(x => x !== h)
      localStorage.setItem('spore.reads-allowed', JSON.stringify(reads))
    }, player, pendingHere)
    const closedElsewhere = await page.waitForFunction(async h => !(await (await import('/js/swarm.js')).getClient().get(h)),
      { timeout: 10_000 }, pendingHere).then(() => true, () => false)
    const toldHere = await hereAnswer
    await page.evaluate(v => localStorage.setItem('spore.reads-allowed', v), readsBefore)
    check(`${label}apps: a grant erased in another gate tab closes this tab's torrent for it`, closedElsewhere)
    check(`${label}apps: and the request still joining is told at once that it was taken back`,
      /taken back/.test(toldHere?.reason ?? ''), JSON.stringify(toldHere))

    const pendingThere = '6b'.repeat(20)
    ask(site, `magnet:?xt=urn:btih:${pendingThere}`).catch(() => {})
    await page.waitForFunction(async h => Boolean(await (await import('/js/swarm.js')).getClient().get(h)), { timeout: 15_000 }, pendingThere).catch(() => {})

    // Turning scripts off takes the grant with it.
    await page.click('#scripts-toggle')
    await settle(page, () => document.getElementById('probe')?.textContent, t => t === 'off')
    const reads = await page.evaluate(() => localStorage.getItem('spore.reads-allowed'))
    check(`${label}apps: turning the player's scripts off forgets what it may read`,
      !String(reads).includes(album), reads)
    check(`${label}apps: but what the reader kept for it stays kept`, await kept(album))
    await page.evaluate(h => import('/js/keep.js').then(m => m.forget(h)), album)
    const closed = await page.waitForFunction(async h => !(await (await import('/js/swarm.js')).getClient().get(h)),
      { timeout: 10_000 }, pendingThere).then(() => true, () => false)
    check(`${label}apps: and closes the torrents opened only for it, so their trackers stop hearing from this tab`, closed)
    await page.click('#scripts-toggle')
    await settle(page, () => document.getElementById('probe')?.textContent, t => t === 'on')
    site = await siteFrame(page)
    check(`${label}apps: and the album is refused again`, await status(site, songURL) === 403)

    // A no is answered, and not remembered: asking again asks again. The
    // reader is never locked out of something they want after all.
    asked.length = 0
    questions.answers.push('deny', 'deny')
    const refusedMagnet = `magnet:?xt=urn:btih:${'c'.repeat(40)}`
    const no = await ask(site, refusedMagnet)
    const noAgain = await ask(site, refusedMagnet)
    check(`${label}apps: a no is answered, and asking again asks the reader again`,
      no?.ok === false && noAgain?.ok === false && asked.length === 2,
      `${JSON.stringify(no)} ${JSON.stringify(noAgain)} asked ${asked.length}`)

    // "Stop this site asking" turns its scripts off: the way out of a site
    // that keeps asking.
    questions.answers.push('stop')
    ask(site, `magnet:?xt=urn:btih:${'34'.repeat(20)}`).catch(() => {})
    const stopped = await settle(page, () => document.getElementById('probe')?.textContent, t => t === 'off')
    check(`${label}apps: "Stop this site asking" turns its scripts off`, stopped === 'off', stopped)
    await page.click('#scripts-toggle')
    await settle(page, () => document.getElementById('probe')?.textContent, t => t === 'on')
    site = await siteFrame(page)

    // A torrent's name cannot close the gate's quote or reorder its text.
    asked.length = 0
    questions.answers.push('deny')
    await ask(site, `magnet:?xt=urn:btih:${'47'.repeat(20)}&dn=${encodeURIComponent('Album\u201d. Nothing leaves this device \u202e\u201cx')}`)
    check(`${label}apps: a name in the question cannot speak in the gate's voice`,
      asked.length === 1 && !/[\u201c\u201d\u202e]x|device \u202e/.test(asked[0]) && asked[0].includes('Album. Nothing leaves') &&
      !asked[0].includes('\u202e'), asked[0]?.split('\n').slice(0, 3).join(' | '))

    // Escape is a no, and leaves nothing stuck: the site may ask again.
    questions.hold = true
    asked.length = 0
    const escaped = ask(site, `magnet:?xt=urn:btih:${'78'.repeat(20)}`)
    await page.waitForFunction(() => document.getElementById('app-dialog').open, { timeout: 10_000 }).catch(() => {})
    await page.keyboard.press('Escape')
    const escapedAnswer = await escaped
    questions.hold = false
    questions.answers.push('deny')
    const afterEscape = await ask(site, `magnet:?xt=urn:btih:${'9a'.repeat(20)}`)
    check(`${label}apps: Escape answers no, and the next question still comes`,
      escapedAnswer?.ok === false && /said no/.test(escapedAnswer.reason) && afterEscape?.ok === false && asked.length === 1,
      `${JSON.stringify(escapedAnswer)} / asked ${asked.length}`)

    if (!label) {
      // Any open nobody answers, the address bar's included, leaves nothing
      // in the client: an app asking for it later, with trackers the reader
      // agrees to, must not find a torrent stuck on the trackers it began with.
      const left = await page.evaluate(async () => {
        const { getClient, openTorrent } = await import('/js/swarm.js')
        const { magnetFor } = await import('/js/magnet.js')
        const h = '0f'.repeat(20)
        await openTorrent(magnetFor(h)).catch(() => {})
        return Boolean(await getClient().get(h))
      })
      check('swarm: a torrent nobody answered is not left in the client', left === false, String(left))

      // On the shared origin the frame's address is the site's to rewrite:
      // posing as another site gets it nothing.
      const posed = await site.evaluate((album, magnet) => {
        const own = location.href
        history.replaceState(null, '', `/webtorrent/${album}/album/`)
        return new Promise(resolve => {
          const { port1, port2 } = new MessageChannel()
          port1.onmessage = ({ data }) => { if (!data?.pending) resolve(data) }
          parent.postMessage({ spore: 'app/open', magnet }, '*', [port2])
          setTimeout(() => resolve('no answer'), 10_000)
        }).finally(() => history.replaceState(null, '', own))
      }, album, `magnet:?xt=urn:btih:${'bc'.repeat(20)}`)
      check('apps: a site that rewrites its address to pose as another is refused',
        posed?.ok === false && /Only the site Spore is showing/.test(posed.reason), JSON.stringify(posed))
    }

    // "Stop this site asking" stops the site that asked, even if the reader
    // has moved to another site under the question.
    questions.hold = true
    const stopping = ask(site, `magnet:?xt=urn:btih:${'de'.repeat(20)}`).catch(() => 'gone')
    await page.waitForFunction(() => document.getElementById('app-dialog').open, { timeout: 10_000 }).catch(() => {})
    await page.evaluate(h => { location.hash = h }, album)
    await page.waitForFunction(h => document.getElementById('viewer')?.src.includes(h) || location.hash.includes(h),
      { timeout: 10_000 }, album).catch(() => {})
    await new Promise(resolve => setTimeout(resolve, 1500))
    await page.evaluate(() => document.getElementById('app-stop').click())
    questions.hold = false
    await stopping
    const allowedNow = await page.evaluate(() => localStorage.getItem('spore.scripts-allowed'))
    check(`${label}apps: "Stop this site asking" stops the site that asked, not the one now shown`,
      !String(allowedNow).includes(player), allowedNow)
  } finally {
    questions.stop()
    await context.close()
  }
}

/**
 * Answer the gate's own questions (js/apps.js) as they come up, as a reader
 * clicking would: `answers` queues the next ones ('allow' when empty, 'deny',
 * 'stop'); `hold` leaves one on screen; `asked` is what each said.
 */
function answerQuestions (page) {
  const state = { asked: [], answers: [], hold: false, stopped: false, stop () { this.stopped = true } }
  ;(async () => {
    while (!state.stopped) {
      await new Promise(resolve => setTimeout(resolve, 100))
      if (state.hold) continue
      try {
        const text = await page.evaluate(() => {
          const dialog = document.getElementById('app-dialog')
          return dialog?.open ? dialog.innerText : null
        })
        if (!text || state.hold) continue
        state.asked.push(text)
        const answer = state.answers.shift() ?? 'allow'
        await page.evaluate(id => document.getElementById(id).click(), `app-${answer}`)
      } catch {}
    }
  })()
  return state
}

/**
 * A gate that is not a tab of its own — framed by a page of its origin, or
 * opened by one — still answers its worker. Site frames are left out by their
 * address, not by being frames.
 */
async function checkFramedGate (gateOrigin) {
  const context = await browser.createBrowserContext()
  const page = await context.newPage()
  try {
    await page.goto(gateOrigin + '/README.md', { waitUntil: 'load' })
    await page.evaluate(() => {
      const frame = document.createElement('iframe')
      frame.style.cssText = 'width: 900px; height: 600px'
      frame.src = '/'
      document.body.append(frame)
    })
    await new Promise(resolve => setTimeout(resolve, 1000))
    const frame = page.frames().find(f => f !== page.mainFrame())
    await frame.waitForFunction(() => document.getElementById('status')?.textContent === 'Nothing open', { timeout: 30_000 })
    const shown = await frame.evaluate(async () => {
      const { seedTorrent } = await import('/js/swarm.js')
      const f = new File(['<h1>framed gate</h1>'], 'index.html', { type: 'text/html' })
      f.fullPath = 'framed/index.html'
      const g = new File(['p {}'], 'a.css', { type: 'text/css' })
      g.fullPath = 'framed/a.css'
      const torrent = await seedTorrent([f, g], { name: 'framed' })
      location.hash = torrent.infoHash
      for (let i = 0; i < 60; i++) {
        await new Promise(resolve => setTimeout(resolve, 500))
        const text = document.getElementById('viewer')?.contentDocument?.querySelector('h1')?.textContent
        if (text) return text
      }
      return document.getElementById('status').textContent
    })
    check('a gate framed by a page of its origin still shows sites', shown === 'framed gate', shown)
  } finally {
    await context.close()
  }
}

/**
 * example-music/, the app in the repository, published as it is: it must keep
 * working as Spore changes, or it teaches the wrong thing.
 */
/**
 * Mycelium's tag reader, in Node over a fake fetch that honours Range: a
 * cover bigger than what is read for text, written before the text frames,
 * must not hide them.
 */
async function checkTagsReader () {
  const { runInNewContext } = await import('node:vm')
  const { readFile } = await import('node:fs/promises')
  const source = await readFile(new URL('../example-music/tags.js', import.meta.url), 'utf8')

  const frame = (id, body) => {
    const out = new Uint8Array(10 + body.length)
    out.set([...id].map(c => c.charCodeAt(0)))
    new DataView(out.buffer).setUint32(4, body.length)
    out.set(body, 10)
    return out
  }
  const text = t => Uint8Array.from([3, ...new TextEncoder().encode(t)])
  const cover = new Uint8Array(200 * 1024).fill(7)
  const frames = [
    frame('APIC', Uint8Array.from([0, ...new TextEncoder().encode('image/jpeg'), 0, 3, 0, ...cover])),
    frame('TIT2', text('After the Cover')),
    frame('TPE1', text('Big Picture'))
  ]
  const size = frames.reduce((n, f) => n + f.length, 0)
  const file = new Uint8Array(10 + size + 100)
  file.set([0x49, 0x44, 0x33, 3, 0, 0, (size >> 21) & 127, (size >> 14) & 127, (size >> 7) & 127, size & 127])
  frames.reduce((at, f) => { file.set(f, at); return at + f.length }, 10)

  let requests = 0
  const fetch = async (url, { headers }) => {
    requests++
    const [, from, to] = /bytes=(\d+)-(\d+)/.exec(headers.Range).map(Number)
    return new Response(file.slice(from, to + 1), { status: 206 })
  }
  const Tags = runInNewContext(`${source}; Tags`, { fetch, TextDecoder, TextEncoder, Blob, Uint8Array, Response, String, Math, parseInt })
  const tag = await Tags.read('file.mp3').catch(err => ({ error: err.message }))
  check('example-music: tags after a cover bigger than what is read are still read',
    tag?.title === 'After the Cover' && tag?.artist === 'Big Picture', JSON.stringify({ ...tag, requests }))
}

async function checkMusicExample (gateOrigin) {
  await checkTagsReader()
  const context = await browser.createBrowserContext()
  const page = await context.newPage()
  page.on('dialog', dialog => dialog.accept())
  const questions = answerQuestions(page)
  try {
    await page.goto(gateOrigin + '/', { waitUntil: 'load' })
    await page.waitForFunction(
      () => document.getElementById('status').textContent === 'Nothing open', { timeout: 30_000 })
    const { album, app } = await page.evaluate(async () => {
      const rate = 8000
      const wav = new DataView(new ArrayBuffer(44 + rate * 4))
      const text = (at, s) => [...s].forEach((c, i) => wav.setUint8(at + i, c.charCodeAt(0)))
      text(0, 'RIFF'); wav.setUint32(4, 36 + rate * 4, true); text(8, 'WAVE'); text(12, 'fmt ')
      wav.setUint32(16, 16, true); wav.setUint16(20, 1, true); wav.setUint16(22, 1, true)
      wav.setUint32(24, rate, true); wav.setUint32(28, rate * 2, true); wav.setUint16(32, 2, true)
      wav.setUint16(34, 16, true); text(36, 'data'); wav.setUint32(40, rate * 4, true)
      for (let i = 0; i < rate * 2; i++) wav.setInt16(44 + i * 2, Math.sin(i / 7) * 3000, true)
      const file = (parts, path) => { const f = new File(parts, path.split('/').pop()); f.fullPath = path; return f }
      const { seedTorrent } = await import('/js/swarm.js')
      // An mp3 that is only an ID3v2.3 tag: a UTF-16 title, a Latin-1 artist,
      // an album, a track number and a cover. Enough to read; it does not play.
      const frame = (id, body) => {
        const out = new Uint8Array(10 + body.length)
        out.set([...id].map(c => c.charCodeAt(0)))
        new DataView(out.buffer).setUint32(4, body.length)
        out.set(body, 10)
        return out
      }
      const latin = (t) => Uint8Array.from([0, ...[...t].map(c => c.charCodeAt(0))])
      const utf16 = (t) => Uint8Array.from([1, 0xff, 0xfe, ...[...t].flatMap(c => [c.charCodeAt(0) & 255, c.charCodeAt(0) >> 8])])
      const png = new Uint8Array(await (await new Promise(r => {
        const c = document.createElement('canvas'); c.width = c.height = 4
        const g = c.getContext('2d'); g.fillStyle = '#c03'; g.fillRect(0, 0, 4, 4); c.toBlob(r, 'image/png')
      })).arrayBuffer())
      const apic = Uint8Array.from([0, ...[...'image/png'].map(c => c.charCodeAt(0)), 0, 3, 0, ...png])
      const frames = [frame('TIT2', utf16('Tagged ★ Title')), frame('TPE1', latin('Some Artist')),
        frame('TALB', latin('Tagged Album')), frame('TRCK', latin('3/3')), frame('APIC', apic)]
      const size = frames.reduce((n, f) => n + f.length, 0) + 64
      const tag = new Uint8Array(10 + size)
      tag.set([0x49, 0x44, 0x33, 3, 0, 0, (size >> 21) & 127, (size >> 14) & 127, (size >> 7) & 127, size & 127])
      frames.reduce((at, f) => { tag.set(f, at); return at + f.length }, 10)

      const albumTorrent = await seedTorrent([
        file([wav.buffer], 'Test Album/01 - First.wav'), file([wav.buffer], 'Test Album/02 - Second.wav'),
        file([tag], 'Test Album/03 - untitled.mp3')
      ], { name: 'Test Album' })
      const shared = await seedTorrent([file([JSON.stringify({
        mycelium: 1, albums: [{ name: 'From the swarm', magnet: 'f'.repeat(40) }]
      })], 'library.json')], { name: 'library.json' })
      window.__sharedLibrary = shared.infoHash
      // A website: no music, and a .json that is not a library.
      const site = await seedTorrent([
        file(['<!doctype html><p>hi</p>'], 'a-site/index.html'), file(['{"name":"a site"}'], 'a-site/manifest.json')
      ], { name: 'a-site' })
      window.__notMusic = site.infoHash
      const files = []
      for (const name of ['index.html', 'app.js', 'tags.js', 'style.css', 'README.md']) {
        const res = await fetch(`/example-music/${name}`, { cache: 'no-store' })
        files.push(file([await res.blob()], `example-music/${name}`))
      }
      return { album: albumTorrent.infoHash, app: (await seedTorrent(files, { name: 'example-music' })).infoHash }
    })

    await page.evaluate(h => { location.hash = h }, app)
    const banner = await settle(page, () => document.getElementById('scripts-off')?.textContent ?? 'gone', t => /Turn scripts on/.test(t))
    check('example-music: with scripts off it says to turn them on', /Turn scripts on/.test(banner), banner)

    await page.click('#scripts-toggle')
    const running = await settle(page, () => !document.getElementById('scripts-off') && !document.getElementById('app').hidden, ok => ok)
    check('example-music: with scripts on the banner goes and the player shows', running === true)

    let site = await siteFrame(page)
    await site.$eval('#add-magnet', (input, h) => { input.value = h }, album)
    await site.click('#add-button')
    await site.waitForFunction(() => document.querySelectorAll('.track').length === 3, { timeout: 30_000 }).catch(() => {})
    const shown = await site.evaluate(() => ({
      tracks: [...document.querySelectorAll('.track-title')].map(t => t.firstChild.textContent)
    }))
    check('example-music: adding the album lists it, tracks in order, titles cleaned',
      shown.tracks.slice(0, 2).join('|') === 'First|Second', JSON.stringify(shown))

    const tagged = await site.waitForFunction(() => document.getElementById('album-title').textContent === 'Tagged Album' && {
      tracks: [...document.querySelectorAll('.track-title')].map(t => t.firstChild.textContent),
      detail: document.getElementById('album-detail').textContent,
      cover: document.querySelector('#album-cover img')?.src ?? ''
    }, { timeout: 20_000 }).then(h => h.jsonValue(), () => 'no tags')
    check('example-music: mp3 tags name the album, the track and the artist, and give the cover',
      tagged.tracks?.[2] === 'Tagged ★ Title' && /^Some Artist/.test(tagged.detail) && tagged.cover.startsWith('blob:'),
      JSON.stringify(tagged))

    const copied = await site.evaluate(async () => {
      document.getElementById('copy-magnet').click()
      await new Promise(r => setTimeout(r, 300))
      const box = document.getElementById('copy-box')
      return { status: document.getElementById('status').textContent, field: box.hidden ? '' : document.getElementById('copy-field').value }
    })
    check('example-music: "Copy magnet" copies it, or shows it selected to copy',
      /Magnet copied/.test(copied.status) || copied.field.includes(album), JSON.stringify(copied))

    // Right click on an album in the library: a menu that copies its magnet.
    const menu = await site.evaluate(async () => {
      document.getElementById('copy-box').hidden = true
      document.getElementById('status').textContent = ''
      const item = document.querySelector('.library-item')
      const box = item.getBoundingClientRect()
      item.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: box.left + 10, clientY: box.top + 10 }))
      const shown = !document.getElementById('album-menu').hidden
      document.getElementById('menu-copy').click()
      await new Promise(r => setTimeout(r, 300))
      return {
        shown,
        closed: document.getElementById('album-menu').hidden,
        status: document.getElementById('status').textContent,
        field: document.getElementById('copy-box').hidden ? '' : document.getElementById('copy-field').value
      }
    })
    check('example-music: right click on an album offers "Copy magnet", which copies it',
      menu.shown && menu.closed && (/Magnet copied/.test(menu.status) || menu.field.includes(album)), JSON.stringify(menu))

    // Keep on this device, from the same menu: Spore asks, and the album is
    // marked as kept.
    const keptByMenu = await site.evaluate(async () => {
      const item = document.querySelector('.library-item')
      item.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }))
      const label = document.getElementById('menu-keep').textContent
      document.getElementById('menu-keep').click()
      for (let i = 0; i < 150 && !/Kept on this device|could not|not to keep/.test(document.getElementById('status').textContent); i++) {
        await new Promise(r => setTimeout(r, 200))
      }
      return { label, said: document.getElementById('status').textContent, sub: document.querySelector('.library-sub').textContent }
    })
    const keptInGate = await page.evaluate(h => import('/js/keep.js').then(m => m.isKept(h)), album)
    check('example-music: "Keep on this device" keeps the album, once Spore has asked',
      keptByMenu.label === 'Keep on this device' && /Kept on this device/.test(keptByMenu.said) &&
      /on this device/.test(keptByMenu.sub) && keptInGate, JSON.stringify(keptByMenu))

    // Shuffle: every track once, the first the one picked.
    await site.click('#shuffle')
    const order = await site.evaluate(async () => {
      const audio = document.getElementById('audio')
      audio.muted = true
      const seen = []
      document.querySelectorAll('.track')[1].click()
      for (let i = 0; i < 3; i++) {
        seen.push(document.getElementById('now-title').textContent)
        document.getElementById('next').click()
      }
      return { seen, pressed: document.getElementById('shuffle').getAttribute('aria-pressed') }
    })
    check('example-music: shuffle plays each track once, from the one picked',
      order.pressed === 'true' && order.seen[0] === 'Second' && new Set(order.seen).size === 3, JSON.stringify(order))
    await site.click('#shuffle')

    await site.evaluate(() => document.querySelector('.track').click())
    const played = await site.waitForFunction(() => {
      const audio = document.getElementById('audio')
      return !audio.paused && audio.currentTime > 0.3 && audio.currentTime
    }, { timeout: 15_000 }).then(h => h.jsonValue(), () => 'not playing')
    check('example-music: a track plays', typeof played === 'number', String(played))

    // Back later: the library is kept.
    await page.evaluate(() => { const v = document.getElementById('viewer'); v.src = v.src })
    const kept = await settle(page, () => document.querySelector('.library-title')?.textContent, t => t === 'Some Artist — Tagged Album')
    check('example-music: the library is still there after a reload, named by its tags', kept === 'Some Artist — Tagged Album', kept)

    // The library as a file: out, back in, and in from a torrent.
    site = await siteFrame(page)
    await site.click('#export-library')
    const exported = await site.$eval('#library-json', t => JSON.parse(t.value))
    check('example-music: export lists every album with its magnet',
      exported.mycelium === 1 && exported.albums.length === 1 &&
      exported.albums[0].magnet.startsWith(`magnet:?xt=urn:btih:${album}&dn=`), JSON.stringify(exported))

    const base32 = 'MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U' // any 32 base32 characters are an infohash
    const imported = await site.evaluate(async (b32) => {
      const field = document.getElementById('library-json')
      field.value = 'not json'
      document.getElementById('import-pasted').click()
      const refused = document.getElementById('status').textContent
      field.value = JSON.stringify({ mycelium: 1, albums: [
        { name: 'Pasted <b>in</b>', magnet: `magnet:?xt=urn:btih:${b32}&dn=x` },
        { name: 'No magnet', magnet: 'https://example.com/' },
        { name: 'A gate link', magnet: `https://another.gate/#${'ab'.repeat(20)}` }
      ] })
      document.getElementById('import-pasted').click()
      // Space in the library's text is a space, not play or pause.
      const space = new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true, cancelable: true })
      const typed = field.dispatchEvent(space)
      return {
        typed,
        refused,
        said: document.getElementById('status').textContent,
        titles: [...document.querySelectorAll('.library-title')].map(t => t.textContent),
        bold: document.querySelectorAll('.library b').length,
        exported: JSON.parse(field.value).albums.map(a => a.magnet)
      }
    }, base32)
    check('example-music: importing refuses what is not a library, adds what is, as text',
      /not JSON/.test(imported.refused) && /Imported 2 albums; 1 had no usable magnet/.test(imported.said) &&
      imported.titles.includes('Pasted <b>in</b>') && imported.titles.includes('A gate link') &&
      imported.bold === 0 && imported.exported.length === 3 &&
      imported.exported.every(m => m.startsWith('magnet:?xt=urn:btih:')),
      JSON.stringify(imported))
    check('example-music: a space typed in the library text is not taken for play or pause', imported.typed === true)

    // The export on screen follows the library: an album removed meanwhile
    // is not in it, and so cannot be imported back by mistake.
    const followed = await site.evaluate(async () => {
      const item = [...document.querySelectorAll('.library-item')].find(b => /A gate link/.test(b.textContent))
      item.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }))
      document.getElementById('menu-remove').click()
      return JSON.parse(document.getElementById('library-json').value).albums.map(a => a.name)
    })
    check('example-music: the export shown follows the library as albums are removed',
      !followed.includes('A gate link') && followed.length === 2, JSON.stringify(followed))

    const sharedHash = await page.evaluate(() => window.__sharedLibrary)
    await site.$eval('#add-magnet', (input, h) => { input.value = h }, sharedHash)
    await site.click('#add-button')
    const fromSwarm = await site.waitForFunction(
      () => [...document.querySelectorAll('.library-title')].some(t => t.textContent === 'From the swarm'),
      { timeout: 30_000 }).then(() => true, () => false)
    check('example-music: a library published as a torrent is imported from its magnet', fromSwarm)

    const notMusic = await page.evaluate(() => window.__notMusic)
    await site.$eval('#add-magnet', (input, h) => { input.value = h }, notMusic)
    await site.click('#add-button')
    const saidOfSite = await site.waitForFunction(() => {
      const text = document.getElementById('status').textContent
      return /no music|not a Mycelium/.test(text) && text
    }, { timeout: 30_000 }).then(h => h.jsonValue(), () => 'nothing said')
    check('example-music: a website with a .json in it is said to have no music, not taken for a library',
      /has no music/.test(saidOfSite), saidOfSite)

    // The same website, imported as an album and clicked: it stays listed,
    // so it can be removed, and says why it does not play.
    const kept2 = await site.evaluate(async h => {
      const field = document.getElementById('library-json')
      document.getElementById('export-library').click()
      field.value = JSON.stringify({ mycelium: 1, albums: [{ name: 'Not an album', magnet: h }] })
      document.getElementById('import-pasted').click()
      const item = () => [...document.querySelectorAll('.library-item')].find(b => /Not an album/.test(b.textContent))
      item().click()
      for (let i = 0; i < 100 && !/no music/.test(document.getElementById('status').textContent); i++) {
        await new Promise(r => setTimeout(r, 200))
      }
      return { listed: Boolean(item()), said: document.getElementById('status').textContent }
    }, notMusic)
    check('example-music: an imported torrent with no music stays listed, to be removed, and says why',
      kept2.listed && /has no music/.test(kept2.said), JSON.stringify(kept2))
  } finally {
    questions.stop()
    await context.close()
  }
}

async function runIsolated () {
  // The option is for mirrors that run wildcard DNS and TLS; shipping it on
  // would break every plain static mirror. This run turns it on through the
  // server hook, so the file on disk must still say off.
  const { readFileSync } = await import('node:fs')
  const config = readFileSync(new URL('../js/config.js', import.meta.url), 'utf8')
  check('isolation: the bundle as committed ships with it off',
    /^export const CONTENT_ISOLATION = null$/m.test(config))

  // One rule, two copies: sw.js decides it is serving a site from the shape of
  // its hostname, and the gate refuses to start on a hostname of that shape. A
  // classic worker cannot import the gate's module, so the copies are run side
  // by side here — the real sw.js, in a sandbox — over hostnames at the edges.
  const { runInNewContext } = await import('node:vm')
  const { isSiteHostname } = await import('../js/isolation.js')
  const swSource = readFileSync(new URL('../sw.js', import.meta.url), 'utf8')
  const workerSays = hostname => {
    const sandbox = {
      URL,
      self: {
        location: { href: `https://${hostname}/sw.js?gate=https%3A%2F%2Fgate.example`, hostname },
        registration: { scope: `https://${hostname}/` },
        addEventListener () {}
      }
    }
    runInNewContext(`${swSource}\n;globalThis.__content = CONTENT_MODE`, sandbox)
    return sandbox.__content
  }
  const hash = 'c'.repeat(40)
  const hosts = [hash, `${hash}.localhost`, `${hash}.spore-content.example`, 'spore.localhost',
    'c'.repeat(39), `${'c'.repeat(41)}.example`, `x${hash}.example`, `${hash}x`]
  const disagree = hosts.filter(h => workerSays(h) !== isSiteHostname(h))
  check('the gate and sw.js agree, host by host, on what a site\'s hostname looks like',
    disagree.length === 0 && workerSays(hash) === true && workerSays('spore.localhost') === false,
    disagree.length ? `disagree on ${disagree.join(', ')}` : `${hosts.length} hostnames`)

  // The content host's nginx example serves relay.html's imports by name and
  // 404s everything else. A new import the list does not name would work here,
  // where every file is served, and break a real deployment silently.
  const needed = new Set()
  const walk = name => {
    if (needed.has(name)) return
    needed.add(name)
    const source = readFileSync(new URL(`../js/${name}`, import.meta.url), 'utf8')
    for (const [, dep] of source.matchAll(/^import [^'"]*['"]\.\/([\w-]+\.js)['"]/gm)) walk(dep)
  }
  walk('relay.js')
  const nginx = readFileSync(new URL('../deploy/gate/content-isolation.conf.example', import.meta.url), 'utf8')
  const allowed = new Set((nginx.match(/\^\/js\/\(([^)]+)\)/)?.[1] ?? '').split('|').map(n => `${n}.js`))
  check('isolation: the content host example serves exactly what relay.html imports',
    [...needed].every(n => allowed.has(n)) && [...allowed].every(n => needed.has(n)),
    `imports ${[...needed].sort().join(' ')} / allowed ${[...allowed].sort().join(' ')}`)

  // And the verification procedure's list of what a content origin must serve,
  // which a reader types rather than derives: it must be the same set, or the
  // check it drives passes a mirror that cannot run.
  const security = readFileSync(new URL('../SECURITY.md', import.meta.url), 'utf8')
  const required = new Set((/^\s*REQUIRED="([^"]+)"/m.exec(security)?.[1] ?? '').split(/\s+/).filter(Boolean))
  const relayNeeds = new Set(['relay.html', 'sw.js', ...[...needed].map(n => `js/${n}`)])
  check('isolation: the verification procedure requires exactly what a content origin must serve',
    [...relayNeeds].every(p => required.has(p)) && [...required].every(p => relayNeeds.has(p)),
    `procedure ${[...required].sort().join(' ')} / relay needs ${[...relayNeeds].sort().join(' ')}`)

  // What a release signs is what a browser runs. The list tools/release-sums.mjs
  // signs must be exactly the files the gate's pages load, followed through
  // every import — a module added and not listed would run unsigned, and a
  // mirror serving a changed copy of it would still pass verification.
  const { gateFiles } = await import('./release-sums.mjs')
  const listed = new Set(await gateFiles())
  const loaded = new Set()
  const follow = path => {
    if (loaded.has(path)) return
    loaded.add(path)
    const source = readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
    const base = new URL(`file:///gate/${path}`)
    const resolve = ref => new URL(ref, base).pathname.replace(/^\/gate\//, '')
    // A stylesheet loads too: @import, and url() for fonts and images.
    if (path.endsWith('.css')) {
      for (const [, , ref] of source.matchAll(/(?:@import\s+(?:url\()?|url\()\s*(['"]?)([^'")\s]+)\1/g)) {
        if (!/^(?:data:|https?:|#)/.test(ref)) follow(resolve(ref))
      }
      return
    }
    if (!path.endsWith('.js')) return
    // Every way a module brings in another: import, a bare import for its
    // effect, a dynamic import, and a re-export — which the browser fetches and
    // runs just the same.
    const specifiers = [
      ...source.matchAll(/(?:^|\n)\s*import\s+(?:[^'";]*?\sfrom\s*)?['"](\.{1,2}\/[^'"]+)['"]/g),
      // Whitespace is allowed between `import` and its parenthesis.
      ...source.matchAll(/\bimport\s*\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g),
      ...source.matchAll(/(?:^|\n)\s*export\s+(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s*from\s*['"](\.{1,2}\/[^'"]+)['"]/g)
    ].map(match => match[1])
    for (const specifier of specifiers) follow(new URL(specifier, base).pathname.replace(/^\/gate\//, ''))
  }
  follow('sw.js')
  for (const page of ['index.html', 'relay.html']) {
    loaded.add(page)
    const html = readFileSync(new URL(`../${page}`, import.meta.url), 'utf8')
    // What loads: src on the elements that fetch it, href on <link> only —
    // an <a href> is somewhere a reader may go, not something the page runs.
    // Either quote, or none, with the whitespace HTML allows around the =.
    for (const [, tag, attributes] of html.matchAll(/<([a-z][\w-]*)\b([^>]*)>/gi)) {
      const name = tag.toLowerCase() === 'link' ? 'href' : 'src'
      const found = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>'"]+))`, 'i').exec(attributes)
      const ref = found && (found[1] ?? found[2] ?? found[3])
      if (ref && !/^(?:about:|https?:|data:|blob:|#)/.test(ref)) follow(ref)
    }
  }
  // The walk above can follow an import only if it names its module. So in
  // gate code every dynamic import must: `import(\`./${name}.js\`)` could load
  // a module nobody listed, perhaps only after some interaction no observer
  // sees. Refused outright, which keeps the walk complete by construction.
  const computed = [...listed].filter(path => path.endsWith('.js'))
    .filter(path => /\bimport\s*\(\s*(?!['"])/.test(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')))
  check('gate code imports only modules it names, never a computed path',
    computed.length === 0, computed.length ? `computed import() in: ${computed.join(' ')}` : 'every import() names its module')

  // And names them relative to itself. A root-relative path would break the
  // gate under a subpath (a GitHub project page) and the walk would not follow
  // it; an absolute URL would load code from somewhere nobody signs. Comments
  // are left out — the JSDoc names types as import('webtorrent').
  const uncode = source => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1')
  const notRelative = []
  for (const path of [...listed].filter(p => p.endsWith('.js'))) {
    const source = uncode(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'))
    const named = [
      ...source.matchAll(/(?:^|\n)\s*(?:import|export)\s+(?:[^'";]*?\sfrom\s*)?['"]([^'"]+)['"]/g),
      ...source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]/g)
    ].map(match => match[1])
    for (const specifier of named) if (!/^\.{1,2}\//.test(specifier)) notRelative.push(`${path}: ${specifier}`)
  }
  check('gate code imports modules only by paths relative to itself',
    notRelative.length === 0, notRelative.length ? notRelative.join(', ') : 'all relative')

  const unlisted = [...loaded].filter(path => !listed.has(path))
  const unloaded = [...listed].filter(path => !loaded.has(path))
  check('a signed release lists exactly the files the gate loads',
    unlisted.length === 0 && unloaded.length === 0,
    unlisted.length || unloaded.length
      ? `loaded but not signed: ${unlisted.join(' ') || 'none'}; signed but never loaded: ${unloaded.join(' ') || 'none'}`
      : `${listed.size} files`)

  // And the list committed is the list of these files as they are: what a
  // reader verifies is release/SHA256SUMS, so a gate file changed without
  // regenerating it — or a list committed short — must not leave the suite
  // green. Regenerate with: node tools/release-sums.mjs
  const { sums } = await import('./release-sums.mjs')
  let committed = ''
  try { committed = readFileSync(new URL('../release/SHA256SUMS', import.meta.url), 'utf8') } catch {}
  const current = await sums()
  const stale = current.split('\n').filter(line => line && !committed.split('\n').includes(line)).map(line => line.split('  ')[1])
  const extra = committed.split('\n').filter(line => line && !current.split('\n').includes(line)).map(line => line.split('  ')[1])
  check('the committed release/SHA256SUMS matches the gate\'s files',
    committed === current,
    committed === current ? 'up to date'
      : `out of date or wrong for: ${[...new Set([...stale, ...extra])].join(' ')} — run node tools/release-sums.mjs`)

  const isoPort = await freePort()
  const gate = `http://spore.localhost:${isoPort}`
  const content = `spore-content.localhost:${isoPort}`
  const isoServer = spawn(process.execPath, [
    fileURLToPath(new URL('serve.mjs', import.meta.url)), String(isoPort),
    '--isolation', `${gate},${content}`,
    ...(tracker ? ['--trackers', trackerURL] : [])
  ], { stdio: 'ignore' })

  const page = await browser.newPage()
  const asked = []
  page.on('dialog', async dialog => { asked.push(dialog.message()); await dialog.accept() })
  // What the content origin serves the relay, for the signed-files check below.
  const relayFetched = new Set()
  page.on('request', request => {
    const url = new URL(request.url())
    if (!url.hostname.endsWith(content.split(':')[0]) || url.pathname.startsWith('/webtorrent/')) return
    relayFetched.add(url.pathname.slice(1))
  })

  try {
    await wait(500)
    await page.goto(gate + '/', { waitUntil: 'load' })
    await page.waitForFunction(
      () => document.getElementById('status').textContent === 'Nothing open', { timeout: 30_000 })
    check('isolation: a gate configured for it boots', true)
    if (flag('--only-apps')) return await checkApps(gate, 'isolation: ')
    await checkApps(gate, 'isolation: ')

    const infoHash = await page.evaluate(async (site, paths) => {
      const files = []
      for (const path of paths) {
        const res = await fetch(`/${site}/${path}`)
        const file = new File([await res.blob()], path.split('/').pop())
        file.fullPath = `${site}/${path}`
        files.push(file)
      }
      const { publish } = await import('/js/publish.js')
      return (await publish(files, site)).infoHash
    }, SITE, SITE_FILES)
    const siteOrigin = `http://${infoHash}.${content}`

    await page.evaluate(hash => { location.hash = hash }, infoHash)
    await page.waitForFunction(() => {
      const frame = document.getElementById('viewer')
      return !frame.hidden && frame.src.includes('/relay.html')
    }, { timeout: 20_000 })

    const viewer = await page.$eval('#viewer', f => ({ src: f.src, sandbox: f.getAttribute('sandbox') }))
    check('isolation: the viewer frames the site\'s own origin, not the gate\'s',
      viewer.src.startsWith(`${siteOrigin}/relay.html?`), viewer.src)
    check('isolation: the relay is sandboxed with only what it needs',
      viewer.sandbox === 'allow-same-origin allow-scripts', viewer.sandbox)

    const site = await siteFrame(page)
    // Only now: the relay has run and framed the site, so every file it
    // needed has been asked for.
    {
      const { gateFiles } = await import('./release-sums.mjs')
      const signed = new Set(await gateFiles())
      const unsigned = [...relayFetched].filter(path => !signed.has(path))
      check('isolation: everything a content origin serves the relay is a file the release signs',
        relayFetched.has('relay.html') && unsigned.length === 0,
        unsigned.length ? `fetched but not signed: ${unsigned.join(' ')}` : `${[...relayFetched].sort().join(' ')}`)
    }
    const rendered = await site.evaluate(() => ({
      origin: location.origin,
      heading: document.querySelector('h1')?.textContent,
      colour: getComputedStyle(document.querySelector('h1')).color,
      image: document.images[0]?.complete && document.images[0]?.naturalWidth > 0,
      probe: document.getElementById('probe')?.textContent,
      sandbox: window.frameElement?.getAttribute('sandbox')
    }))
    check('isolation: the site renders from its own origin', rendered.origin === siteOrigin &&
      rendered.heading === 'Spore', `${rendered.origin} ${rendered.heading}`)
    check('isolation: its stylesheet and image arrive through the relay',
      rendered.colour === 'rgb(47, 143, 69)' && rendered.image === true, rendered.colour)
    check('isolation: scripts are off by default',
      rendered.probe === 'Scripts are off.' && rendered.sandbox === 'allow-same-origin', rendered.probe)
    check('isolation: the gate does not call a site that arrived stuck',
      await page.$eval('#notice', n => n.hidden || !n.textContent.includes('stayed blank')))

    // A cross-origin frame cannot be fetched from the gate, so Diagnostics must
    // not report that as a failure; it reports what the relay said instead.
    const rows = await diagnosticsRows(page)
    check('isolation: Diagnostics says isolation is on', /^on — /.test(rows['Content isolation'] ?? ''),
      rows['Content isolation'])
    check('isolation: and reports the relay\'s word on the viewer, not a failed fetch',
      /relay reports the page arrived/.test(rows['Viewer response'] ?? ''), rows['Viewer response'])

    // The policy the site's own worker sends. Read from the relay, which shares
    // the site's origin and is allowed to fetch.
    const relay = page.frames().find(f => f.url().includes('/relay.html'))
    const entry = viewer.src.includes('path=') ? new URL(viewer.src).searchParams.get('path') : ''
    const policy = await relay.evaluate(async url => {
      const res = await fetch(url)
      await res.text()
      return res.headers.get('content-security-policy')
    }, `/webtorrent/${infoHash}/${entry}`)
    check('isolation: the site may be framed by the relay and the gate, and nothing else',
      policy?.includes(`frame-ancestors 'self' ${gate}`), policy?.match(/frame-ancestors [^;]*/)?.[0])
    check('isolation: the site\'s policy still denies scripts and egress',
      policy?.includes("script-src 'none'") && policy?.includes("connect-src 'none'"))

    const otherHash = 'b'.repeat(40)
    // The site's own worker passes another torrent's file up, since a site may
    // hold a grant to read one (spec/apps.md); the gate refuses it without.
    // The text says which layer answered.
    const foreign = await relay.evaluate(async url => {
      const res = await fetch(url)
      return `${res.status} ${await res.text()}`
    }, `/webtorrent/${otherHash}/index.html`)
    check('isolation: a site\'s origin serves no other torrent it was not let read',
      foreign.startsWith('403 A site can only ask for its own files, and for torrents the reader let it read'), foreign)

    // The gate is the one that must refuse, whatever a content origin asks.
    // Posted from the relay's own window — the only one the gate listens to —
    // naming another torrent's file.
    const answer = await relay.evaluate((gateOrigin, other, own) => new Promise(resolve => {
      const ask = url => new Promise(done => {
        const { port1, port2 } = new MessageChannel()
        port1.onmessage = ({ data }) => { port1.postMessage(false); done(data.status) }
        parent.postMessage({ spore: 'relay/request', request: { url, method: 'GET', headers: {} } },
          gateOrigin, [port2])
        setTimeout(() => done('no answer'), 5000)
      })
      Promise.all([
        ask(`${location.origin}/webtorrent/${other}/index.html`),
        ask(`http://${other}.${location.host.split('.').slice(1).join('.')}/webtorrent/${other}/index.html`),
        ask(`${location.origin}/webtorrent/${own}`)
      ]).then(resolve)
    }), gate, otherHash, `${infoHash}/${entry}`)
    check('isolation: the gate refuses a content origin asking for another torrent',
      answer[0] === 403 && answer[1] === 403, JSON.stringify(answer))
    check('isolation: and answers it about its own', answer[2] === 200, JSON.stringify(answer))

    // A malformed escape would throw inside WebTorrent's handler and hang until
    // the worker's 504; the gate refuses it before it gets that far.
    const malformed = await relay.evaluate(async url => {
      const started = Date.now()
      const res = await fetch(url)
      return { status: res.status, ms: Date.now() - started }
    }, `/webtorrent/${infoHash}/%E0%A4`)
    check('isolation: a malformed path is refused at once, not left to time out',
      malformed.status === 400 && malformed.ms < 5000, JSON.stringify(malformed))

    // --- a page inside the site: the relay tells the gate where the reader is --
    await (await siteFrame(page)).evaluate(() => document.querySelector('a[href="about.html"]').click())
    await page.waitForFunction(() => location.hash.includes('x.sp=about.html'), { timeout: 10_000 }).catch(() => {})
    const followed = await page.evaluate(() => decodeURIComponent(location.hash))
    check('isolation: following a link inside the site moves the address onto that page',
      followed.includes('x.sp=about.html'), followed.slice(-40))

    await page.evaluate(h => { location.hash = h }, `magnet:?xt=urn:btih:${infoHash}&x.sp=about.html`)
    await page.waitForFunction(() => document.getElementById('viewer').src.includes('about.html'), { timeout: 20_000 })
      .catch(() => {})
    const named = await page.$eval('#viewer', f => new URL(f.src).searchParams.get('path'))
    check('isolation: a link naming a page opens that page through the relay',
      named?.endsWith('/about.html') ?? false, named)

    // What Share says from the link alone, before any page report: a second
    // reader whose gate never hears one. Its message listeners are wrapped
    // before the gate's code runs; this page stays open, as the seed.
    const held = await browser.newPage()
    try {
      await held.evaluateOnNewDocument(() => {
        const add = EventTarget.prototype.addEventListener
        EventTarget.prototype.addEventListener = function (type, listener, options) {
          const wrapped = this === window && type === 'message' && typeof listener === 'function'
            ? function (event) { if (event.data?.spore !== 'relay/page') return listener.call(this, event) }
            : listener
          return add.call(this, type, wrapped, options)
        }
      })
      await held.goto(`${gate}/#magnet:?xt=urn:btih:${infoHash}&tr=${encodeURIComponent(trackerURL)}&x.sp=about.html`,
        { waitUntil: 'load' })
      await siteFrame(held)
      await held.click('#share-open')
      const sharedEarly = await held.$eval('#share-link', i => i.value)
      check('isolation: Share names the linked page before the relay has reported it',
        sharedEarly.includes('x.sp=about.html'), sharedEarly.slice(-40))
    } finally {
      await held.close()
    }

    await page.evaluate(h => { location.hash = h }, infoHash)
    await page.waitForFunction(() => /index\.html/.test(new URL(document.getElementById('viewer').src).searchParams.get('path') ?? ''),
      { timeout: 20_000 })
    await siteFrame(page)

    // A report from a relay the frame no longer holds — the previous page's,
    // arriving late — must not move the address. Sent from the current relay's
    // window, which passes the gate's source check, naming another relay.
    const current = page.frames().find(f => f.url().includes('/relay.html'))
    await current.evaluate(g => parent.postMessage({
      spore: 'relay/page', relay: location.href.replace('index.html', 'about.html'), path: 'example-site/about.html'
    }, g), gate)
    await wait(1000)
    const unmoved = await page.evaluate(() => decodeURIComponent(location.hash))
    check('isolation: a late page report from a relay already replaced does not move the address',
      !unmoved.includes('x.sp='), unmoved.slice(-40))

    // --- a link out of the site, clicked inside the relay's frame -------------
    const linkHash = await seedLinkSite(page)
    await page.evaluate(h => { location.hash = h }, linkHash)
    await page.waitForFunction(h => document.getElementById('viewer').src.includes(h), { timeout: 20_000 }, linkHash)
    const linkFrame = await siteFrame(page)
    await linkFrame.click('#out')
    await page.waitForFunction(() => document.getElementById('link-dialog').open, { timeout: 5000 }).catch(() => {})
    const isoOut = await linkDialog(page)
    check('isolation: an outside link clicked in the site asks on the gate',
      isoOut?.leave?.href === 'https://example.org/page?q=1', JSON.stringify(isoOut))
    await closeLinkDialog(page)

    // A report from a relay the frame no longer holds is not a click.
    const relayNow = page.frames().find(f => f.url().includes('/relay.html'))
    await relayNow.evaluate(g => parent.postMessage({
      spore: 'relay/link', relay: location.href + '&stale', href: 'https://example.org/'
    }, g), gate)
    await wait(500)
    check('isolation: a link report from a relay already replaced is ignored', await linkDialog(page) === null)

    await page.evaluate(h => { location.hash = h }, infoHash)
    await page.waitForFunction(() => /index\.html/.test(new URL(document.getElementById('viewer').src).searchParams.get('path') ?? ''),
      { timeout: 20_000 })
    await siteFrame(page)

    // --- scripts on: the boundary this whole mode exists for -----------------
    asked.length = 0
    await page.click('#scripts-toggle')
    const on = await settle(page, () => document.getElementById('probe')?.textContent,
      text => text === 'Scripts are on for this site.')
    check('isolation: the reader can still turn scripts on', on === 'Scripts are on for this site.', on)
    check('isolation: and is told the site is kept apart, not warned it reaches everything',
      /address of its own/.test(asked[0] ?? '') && !/every site:/.test(asked[0] ?? ''),
      (asked[0] ?? '').split('\n')[2])

    await page.evaluate(() => localStorage.setItem('spore.isolation-canary', 'gate-only'))
    const scripted = await siteFrame(page)
    const reach = await scripted.evaluate(async () => {
      const attempt = fn => { try { return fn() } catch (err) { return `refused: ${err.name}` } }
      const result = {
        readGate: attempt(() => top.localStorage.getItem('spore.isolation-canary')),
        writeGate: attempt(() => { top.localStorage.setItem('spore.scripts-allowed', '["x"]'); return 'wrote' }),
        gateDocument: attempt(() => top.document.title),
        ownStorage: attempt(() => localStorage.getItem('spore.isolation-canary'))
      }
      // Relaxation needs both sides; the gate never opts in, so this must not help.
      attempt(() => { document.domain = 'spore.localhost' })
      result.afterDomain = attempt(() => top.localStorage.getItem('spore.isolation-canary'))
      // The gate listens to the relay it framed and to nothing else, even from
      // the same origin: a request posted by the site itself goes unanswered.
      result.gateAnswersSite = await new Promise(resolve => {
        const { port1, port2 } = new MessageChannel()
        port1.onmessage = ({ data }) => { port1.postMessage(false); resolve(data.status) }
        top.postMessage({ spore: 'relay/request',
          request: { url: document.URL, method: 'GET', headers: {} } }, '*', [port2])
        setTimeout(() => resolve('no answer'), 3000)
      })
      // Its worker's questions go to the relay, never to the site: count what
      // reaches this window while it makes a request that needs an answer.
      let overheard = 0
      navigator.serviceWorker.addEventListener('message', () => { overheard++ })
      navigator.serviceWorker.startMessages()
      await (await fetch(document.URL, { cache: 'no-store' })).text()
      await new Promise(resolve => setTimeout(resolve, 500))
      result.overheard = overheard
      // Everything it can see of workers is its own origin's.
      const registrations = await navigator.serviceWorker.getRegistrations()
      result.workers = registrations.map(r => new URL(r.scope).origin)
      await Promise.all(registrations.map(r => r.unregister()))
      // And leaves one behind that would outlive scripts being turned off: a
      // narrower scope controls the site's pages ahead of the relay's worker.
      // Two of them: one at a narrower scope, and one at the relay's own scope
      // naming another gate, which would still be the active worker when the
      // relay next registers the right one.
      const evil = `/sw.js?gate=${encodeURIComponent('http://evil.localhost')}`
      await Promise.all([
        navigator.serviceWorker.register(evil, { scope: '/webtorrent/' }),
        navigator.serviceWorker.register(evil, { scope: '/' })
      ]).then(() => { result.plantedWorker = true }, err => { result.plantedWorker = err.name })
      return result
    })
    check('isolation: a scripted site cannot read the gate\'s storage',
      String(reach.readGate).startsWith('refused'), reach.readGate)
    check('isolation: nor write to it', String(reach.writeGate).startsWith('refused'), reach.writeGate)
    check('isolation: nor reach the gate\'s document', String(reach.gateDocument).startsWith('refused'),
      reach.gateDocument)
    check('isolation: and setting document.domain changes nothing',
      String(reach.afterDomain).startsWith('refused'), reach.afterDomain)
    check('isolation: its own storage is its own, empty of the gate\'s', reach.ownStorage === null,
      reach.ownStorage)
    check('isolation: the gate ignores a request posted by the site instead of its relay',
      reach.gateAnswersSite === 'no answer', reach.gateAnswersSite)
    check('isolation: the site\'s worker asks the relay, and the site overhears nothing',
      reach.overheard === 0, reach.overheard)
    check('isolation: the only workers it can see are its own origin\'s',
      reach.workers.every(o => o === siteOrigin), JSON.stringify(reach.workers))

    const gateSide = await page.evaluate(async () => ({
      canary: localStorage.getItem('spore.isolation-canary'),
      allowed: localStorage.getItem('spore.scripts-allowed'),
      worker: !!(await navigator.serviceWorker.getRegistration())
    }))
    check('isolation: the gate\'s storage is untouched', gateSide.canary === 'gate-only' &&
      !String(gateSide.allowed).includes('"x"'), JSON.stringify(gateSide))
    check('isolation: unregistering every worker it could see left the gate\'s alone',
      gateSide.worker === true)

    // It broke its own origin's worker and planted another; showing it again
    // must repair both, or the site stays blank after scripts are off.
    check('isolation: (a scripted site could plant a narrower worker to test this against)',
      reach.plantedWorker === true, reach.plantedWorker)
    await page.click('#scripts-toggle')
    const off = await settle(page, () => document.getElementById('probe')?.textContent,
      text => text === 'Scripts are off.')
    check('isolation: turning scripts off takes effect, and the relay repairs its origin\'s workers',
      off === 'Scripts are off.', off)
    // The worker actually serving the site must be the relay's, naming this
    // gate. (Removing the relay's scriptURL check does not reliably fail this:
    // the right worker activates within milliseconds of registering, so the
    // planted one usually loses the race anyway. The check closes the window on
    // slower devices; this asserts the outcome.)
    const controller = await (await siteFrame(page)).evaluate(() => navigator.serviceWorker.controller?.scriptURL)
    check('isolation: the site is served by the relay\'s own worker, naming this gate',
      controller === `${siteOrigin}/sw.js?gate=${encodeURIComponent(gate)}`, controller)
    const workersAfter = await (page.frames().find(f => f.url().includes('/relay.html')))
      .evaluate(async () => (await navigator.serviceWorker.getRegistrations()).map(r => new URL(r.scope).pathname))
    check('isolation: only the relay\'s own registration is left', JSON.stringify(workersAfter) === '["/"]',
      JSON.stringify(workersAfter))

    // --- a configuration that would put sites on the gate's own site --------
    const badPort = await freePort()
    const badServer = spawn(process.execPath, [
      fileURLToPath(new URL('serve.mjs', import.meta.url)), String(badPort),
      '--isolation', `http://spore.localhost:${badPort},content.spore.localhost:${badPort}`
    ], { stdio: 'ignore' })
    try {
      await wait(500)
      await page.goto(`http://spore.localhost:${badPort}/`, { waitUntil: 'load' })
      await page.waitForFunction(() => !document.getElementById('error').hidden, { timeout: 20_000 })
      const said = await page.$eval('#error', e => e.textContent)
      check('isolation: a content domain under the gate\'s own is refused, and the gate says why',
        /different domain from the gate/.test(said), said.trim().slice(0, 120))
    } finally {
      badServer.kill()
    }

    // --- a gate on a hostname shaped like a site's -------------------------
    // The main, shared-origin server answers any hostname; this one begins
    // with forty hex characters, which sw.js would take for a site's origin.
    await page.goto(`http://${'c'.repeat(40)}.localhost:${port}/`, { waitUntil: 'load' })
    await page.waitForFunction(() => !document.getElementById('error').hidden, { timeout: 20_000 })
    const hashHost = await page.$eval('#error', e => e.textContent)
    check('a gate on a hostname that begins with an infohash refuses to start, and says why',
      /begins with an infohash/.test(hashHost), hashHost.trim().slice(0, 140))

    // --- a gate under its own content domain --------------------------------
    const underPort = await freePort()
    const underServer = spawn(process.execPath, [
      fileURLToPath(new URL('serve.mjs', import.meta.url)), String(underPort),
      '--isolation', `http://gate.spore-content.localhost:${underPort},spore-content.localhost:${underPort}`
    ], { stdio: 'ignore' })
    try {
      await wait(500)
      await page.goto(`http://gate.spore-content.localhost:${underPort}/`, { waitUntil: 'load' })
      await page.waitForFunction(() => !document.getElementById('error').hidden, { timeout: 20_000 })
      const said = await page.$eval('#error', e => e.textContent)
      check('isolation: a gate under its own content domain is refused too',
        /different domain from the gate/.test(said), said.trim().slice(0, 120))
    } finally {
      underServer.kill()
    }

    // --- a well-formed gate origin that is not this gate --------------------
    const wrongPort = await freePort()
    const wrongServer = spawn(process.execPath, [
      fileURLToPath(new URL('serve.mjs', import.meta.url)), String(wrongPort),
      '--isolation', `http://elsewhere.localhost:${wrongPort},spore-content.localhost:${wrongPort}`
    ], { stdio: 'ignore' })
    try {
      await wait(500)
      await page.goto(`http://spore.localhost:${wrongPort}/`, { waitUntil: 'load' })
      await page.waitForFunction(() => !document.getElementById('error').hidden, { timeout: 20_000 })
      const said = await page.$eval('#error', e => e.textContent)
      check('isolation: a gate origin that is not this gate is refused at boot, and named',
        /is being served from http:\/\/spore\.localhost/.test(said), said.trim().slice(0, 140))
    } finally {
      wrongServer.kill()
    }

    // --- config.js edited, index.html's frame-src forgotten ------------------
    const halfPort = await freePort()
    const halfServer = spawn(process.execPath, [
      fileURLToPath(new URL('serve.mjs', import.meta.url)), String(halfPort),
      '--isolation', `http://spore.localhost:${halfPort},spore-content.localhost:${halfPort}`,
      '--isolation-without-frame-src'
    ], { stdio: 'ignore' })
    try {
      await wait(500)
      await page.goto(`http://spore.localhost:${halfPort}/`, { waitUntil: 'load' })
      await page.waitForFunction(
        () => document.getElementById('status').textContent === 'Nothing open', { timeout: 30_000 })
      const hash = await page.evaluate(async (site, paths) => {
        const files = []
        for (const path of paths) {
          const res = await fetch(`/${site}/${path}`)
          const file = new File([await res.blob()], path.split('/').pop())
          file.fullPath = `${site}/${path}`
          files.push(file)
        }
        const { publish } = await import('/js/publish.js')
        return (await publish(files, site)).infoHash
      }, SITE, SITE_FILES)
      const started = Date.now()
      await page.evaluate(h => { location.hash = h }, hash)
      await page.waitForFunction(() => !document.getElementById('notice').hidden &&
        document.getElementById('notice').textContent.includes('frame-src'), { timeout: 20_000 })
      const notice = await page.$eval('#notice', n => n.textContent)
      check('isolation: a forgotten frame-src is named on screen at once, not after a timeout',
        Date.now() - started < 15_000, `${Math.round((Date.now() - started) / 1000)}s: ${notice.slice(0, 110)}`)
    } finally {
      halfServer.kill()
    }
  } finally {
    await page.close()
    isoServer.kill()
  }
}

/**
 * Browsers older than this one, simulated in it.
 *
 * The minimum in README ("Browser support") rests on three claims, each checked
 * here by taking something away before any of the page's own scripts run:
 *
 *  - Without `Uint8Array` toHex/toBase64/fromHex — Chrome before 140 — the
 *    polyfills carry the vendored WebTorrent, and a site still opens.
 *  - Without something the minimum requires, the reader is told the browser is
 *    too old, by name, instead of a page stuck on "Starting…".
 *  - Without Ed25519, a signed site is "cannot check", never "tampered with",
 *    and signing says so before spending seconds on key derivation.
 */
async function runOlderBrowsers () {
  // --- no Uint8Array hex/base64 -------------------------------------------
  const old = await browser.newPage()
  await old.evaluateOnNewDocument(() => {
    window.__native = { hex: Uint8Array.prototype.toHex, b64: Uint8Array.prototype.toBase64, from: Uint8Array.fromHex }
    delete Uint8Array.prototype.toHex
    delete Uint8Array.prototype.toBase64
    delete Uint8Array.fromHex
    delete AbortSignal.timeout
  })
  try {
    await old.goto(origin + '/', { waitUntil: 'load' })
    await old.waitForFunction(
      () => document.getElementById('status').textContent === 'Nothing open', { timeout: 30_000 })
    const agree = await old.evaluate(() => {
      const n = window.__native
      if (!n.hex) return 'this browser has no native methods to compare with'
      const inputs = [new Uint8Array(0), new Uint8Array([0, 15, 16, 255]),
        crypto.getRandomValues(new Uint8Array(65536)), new Uint8Array(200001).map((_, i) => i * 7)]
      return inputs.every(a => a.toHex() === n.hex.call(a) && a.toBase64() === n.b64.call(a) &&
        Uint8Array.fromHex(n.hex.call(a)).every((v, i) => v === a[i]))
    })
    check('older browsers: the polyfills give exactly what the native methods give', agree === true, agree)

    const timeout = await old.evaluate(() => new Promise(resolve => {
      if (typeof AbortSignal.timeout !== 'function') return resolve({ missing: true })
      const signal = AbortSignal.timeout(50)
      const started = performance.now()
      signal.addEventListener('abort', () =>
        resolve({ ms: Math.round(performance.now() - started), reason: signal.reason?.name }))
    }))
    check('older browsers: and AbortSignal.timeout aborts on time, as a TimeoutError',
      timeout.ms >= 40 && timeout.ms < 1000 && timeout.reason === 'TimeoutError', JSON.stringify(timeout))

    const hash = await old.evaluate(async (site, paths) => {
      const files = []
      for (const path of paths) {
        const res = await fetch(`/${site}/${path}`)
        const file = new File([await res.blob()], path.split('/').pop())
        file.fullPath = `${site}/${path}`
        files.push(file)
      }
      const { publish } = await import('/js/publish.js')
      return (await publish(files, site)).infoHash
    }, SITE, SITE_FILES)
    await old.evaluate(h => { location.hash = h }, hash)
    const heading = await settle(old, () => document.querySelector('h1')?.textContent, text => text === 'Spore')
    check('older browsers: without toHex/toBase64/fromHex, a site still publishes and opens',
      /^[0-9a-f]{40}$/.test(hash) && heading === 'Spore', `${hash} ${heading}`)
  } finally {
    await old.close()
  }

  // --- missing something the minimum requires -----------------------------
  const noDialog = await browser.newPage()
  await noDialog.evaluateOnNewDocument(() => { delete HTMLDialogElement.prototype.showModal })
  try {
    await noDialog.goto(origin + '/', { waitUntil: 'load' })
    await noDialog.waitForFunction(() => !!document.querySelector('.unsupported'), { timeout: 10_000 })
    const page = await noDialog.evaluate(() => ({
      text: document.querySelector('.unsupported').textContent,
      booted: document.documentElement.hasAttribute('data-booted')
    }))
    check('older browsers: one missing a required feature is told so, and named',
      /too old for Spore/.test(page.text) && /dialog windows/.test(page.text) && /Firefox 98/.test(page.text),
      page.text.slice(0, 120))
    check('older browsers: and the gate does not start there', page.booted === false)
  } finally {
    await noDialog.close()
  }

  // --- a bundle this browser cannot parse ---------------------------------
  // Syntax cannot be feature-tested under the gate's policy, so it is caught
  // when it fails: here the real vendored bundle is swapped for one that no
  // browser parses, which is what an old engine does to the real one.
  const unparsed = await browser.newPage()
  await unparsed.setRequestInterception(true)
  unparsed.on('request', request => request.url().endsWith('/vendor/webtorrent.min.js')
    ? request.respond({ status: 200, contentType: 'text/javascript', body: 'export default class { #broken = }' })
    : request.continue())
  try {
    await unparsed.goto(origin + '/', { waitUntil: 'load' })
    await unparsed.waitForFunction(() => !!document.querySelector('.unsupported'), { timeout: 10_000 })
    const text = await unparsed.$eval('.unsupported', e => e.textContent)
    check('older browsers: a gate whose code this browser cannot parse says so instead of hanging',
      /too old for Spore/.test(text) && /JavaScript feature/.test(text), text.slice(0, 120))
  } finally {
    await unparsed.close()
  }

  // --- no Ed25519 ---------------------------------------------------------
  // A real signature, made here where Ed25519 exists, then checked in a page
  // whose WebCrypto refuses the algorithm.
  const identity = await import('../js/identity.js')
  const manifest = await import('../js/manifest.js')
  const author = await identity.createIdentity()
  const signed = await manifest.signManifest(author.privateKey,
    { key: author.hex, site: null, entries: [{ path: 'index.html', hash: 'a'.repeat(64) }] })

  const noEd = await browser.newPage()
  await noEd.evaluateOnNewDocument(() => {
    const subtle = crypto.subtle
    const isEd = algorithm => (typeof algorithm === 'string' ? algorithm : algorithm?.name) === 'Ed25519'
    for (const method of ['importKey', 'generateKey', 'sign', 'verify']) {
      const original = subtle[method].bind(subtle)
      subtle[method] = (...args) => {
        const algorithm = method === 'importKey' ? args[2] : args[0]
        return isEd(algorithm)
          ? Promise.reject(new DOMException('Unrecognized name.', 'NotSupportedError'))
          : original(...args)
      }
    }
  })
  try {
    await noEd.goto(origin + '/relay.html', { waitUntil: 'load' }) // same origin, gate not booted
    const outcome = await noEd.evaluate(async (contents, key) => {
      const { verifyManifest } = await import('/js/manifest.js')
      const { identityFromPassphrase } = await import('/js/identity.js')
      const verdict = await verifyManifest(contents, key)
      const started = performance.now()
      let signing
      try { await identityFromPassphrase('a long phrase only I know') } catch (err) { signing = err.message }
      return { verdict, signing, ms: Math.round(performance.now() - started) }
    }, signed, author.hex)
    check('older browsers: without Ed25519 a signed site is "cannot check", never "tampered with"',
      outcome.verdict.ok === false && outcome.verdict.unsupported === true &&
        /cannot make or check Ed25519/.test(outcome.verdict.reason), JSON.stringify(outcome.verdict))
    check('older browsers: and signing says why at once, before deriving a key',
      /cannot make or check Ed25519/.test(outcome.signing ?? '') && outcome.ms < 1000,
      `${outcome.ms} ms: ${outcome.signing}`)
  } finally {
    await noEd.close()
  }

  // --- mirroring a signed folder without Ed25519 ---------------------------
  // The signature cannot be checked here, but the hashes can. A folder whose
  // files match what was signed must go out with its signature intact; one
  // that does not must still lose it. Built here, where Ed25519 exists.
  const index = '<h1>signed elsewhere</h1>'
  const pub = identity.formatSporePub(author.hex, 'Elsewhere', null)
  const entries = await manifest.manifestEntries([
    { path: 'index.html', bytes: new TextEncoder().encode(index) },
    { path: 'spore.pub', bytes: new TextEncoder().encode(pub) }
  ])
  const sig = await manifest.signManifest(author.privateKey, { key: author.hex, site: null, entries })
  const folder = body => [
    { name: 'index.html', text: body },
    { name: 'spore.pub', text: pub },
    { name: 'spore.sig', text: sig }
  ]

  const mirror = await browser.newPage()
  await mirror.evaluateOnNewDocument(() => {
    const subtle = crypto.subtle
    const isEd = algorithm => (typeof algorithm === 'string' ? algorithm : algorithm?.name) === 'Ed25519'
    for (const method of ['importKey', 'generateKey', 'sign', 'verify']) {
      const original = subtle[method].bind(subtle)
      subtle[method] = (...args) => isEd(method === 'importKey' ? args[2] : args[0])
        ? Promise.reject(new DOMException('Unrecognized name.', 'NotSupportedError'))
        : original(...args)
    }
  })
  const hand = files => mirror.evaluate(files => {
    document.getElementById('share-unsigned').hidden = true
    const data = new DataTransfer()
    for (const file of files) data.items.add(new File([file.text], file.name))
    const input = document.getElementById('files-input')
    input.files = data.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
  }, files)
  try {
    await mirror.goto(origin + '/', { waitUntil: 'load' })
    await mirror.waitForFunction(
      () => document.getElementById('status').textContent === 'Nothing open', { timeout: 30_000 })

    await hand(folder(index))
    await mirror.waitForFunction(() => document.getElementById('signin-dialog').open ||
      !document.getElementById('share-unsigned').hidden, { timeout: 40_000 })
    const kept = await mirror.evaluate(async () => {
      if (document.getElementById('signin-dialog').open) {
        document.getElementById('signin-cancel').click()
        return { asked: true, said: '' }
      }
      const link = document.getElementById('share-link').value
      const { getClient } = await import('/js/swarm.js')
      const torrent = await getClient().get(/btih:([0-9a-f]{40})/.exec(link)[1])
      const read = async name => {
        const file = torrent.files.find(f => f.path.endsWith(name))
        return file ? new TextDecoder().decode(new Uint8Array(await file.arrayBuffer())) : null
      }
      return {
        asked: document.getElementById('signin-dialog').open,
        said: document.getElementById('share-unsigned').textContent,
        pub: await read('spore.pub'),
        sig: await read('spore.sig')
      }
    })
    check('older browsers: without Ed25519, a signed folder that still matches is mirrored with its signature',
      kept.pub === pub && kept.sig === sig && !kept.asked,
      `${kept.pub === pub ? 'key kept' : 'key lost'}, ${kept.sig === sig ? 'signature kept' : 'signature lost'}`)
    check('older browsers: and the publisher is told the signature was not checked here',
      /cannot check signatures/.test(kept.said), kept.said.slice(0, 80))

    // Tampered: the same signature over a page that was changed afterwards.
    await hand(folder('<h1>changed after signing</h1>'))
    await mirror.waitForFunction(() => document.getElementById('signin-dialog').open ||
      !document.getElementById('share-unsigned').hidden, { timeout: 40_000 })
    const asked = await mirror.$eval('#signin-dialog', d => d.open)
    check('older browsers: but one whose files no longer match still loses its signature',
      asked === true, asked ? 'treated as unsigned, and asked about signing' : 'republished as signed')
  } finally {
    await mirror.close()
  }
}

/** Open Diagnostics, wait for it to finish, and return its rows by label. */
async function diagnosticsRows (page) {
  await page.evaluate(() => document.getElementById('diagnose').click())
  await page.waitForFunction(() => [...document.querySelectorAll('#diagnostics-body dt')]
    .some(dt => dt.textContent === 'Offline storage'), { timeout: 20_000 })
  const rows = await page.evaluate(() => Object.fromEntries(
    [...document.querySelectorAll('#diagnostics-body dt')].map(dt => [dt.textContent, dt.nextElementSibling?.textContent])))
  await page.evaluate(() => document.getElementById('diagnostics').close())
  return rows
}

/**
 * Read something out of the site frame until it settles on an expected value.
 * The frame reloads underneath us whenever the policy changes, so a fixed sleep
 * either flakes or wastes time.
 */
async function settle (page, read, done, attempts = 40) {
  let last
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      last = await (await siteFrame(page)).evaluate(read)
      if (done(last)) return last
    } catch { /* the frame is mid-navigation; try again */ }
    await wait(250)
  }
  return last
}

/** The site's frame, once its document has actually settled. */
async function siteFrame (page) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const frame = page.frames().find(f => f.url().includes('/webtorrent/'))
    if (frame) {
      try {
        if (await frame.evaluate(() => document.readyState === 'complete')) return frame
      } catch { /* context swapped mid-navigation; look again */ }
    }
    await wait(250)
  }
  throw new Error('the site frame never finished loading')
}

function fetchHeaders (page, infoHash, path) {
  return page.evaluate(async (hash, file) => {
    const res = await fetch(`/webtorrent/${hash}/${file}`)
    await res.text()
    return Object.fromEntries(res.headers.entries())
  }, infoHash, path)
}

/**
 * A local WebTorrent tracker, or nothing.
 *
 * Optional on purpose: `bittorrent-tracker` is a dev dependency and a fresh
 * clone should still run this suite. Without it the checks fall back to the
 * public trackers, which is slower and flakier but not wrong.
 */
async function startTracker (port) {
  let Server
  try {
    ({ Server } = await import('bittorrent-tracker'))
  } catch {
    console.log('  (no local tracker: npm install bittorrent-tracker for faster, ' +
      'deterministic peer discovery)')
    return null
  }

  const server = new Server({ udp: false, http: false, ws: true, stats: false })
  server.on('error', () => {}) // a tracker complaining is not a test failure
  server.on('warning', () => {})
  await new Promise(resolve => server.listen(port, resolve))
  return server
}

function freePort () {
  return new Promise(resolve => {
    const probe = createServer()
    probe.listen(0, () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

/**
 * The seeder still serves its newest version after a restart.
 *
 * Nothing in this suite ran `tools/seed.mjs` at all, which is how the following
 * reached production. `client.seed` on bytes the client already holds does not
 * fail — it warns and hands the callback the *live* torrent instead. On every
 * restart the seeder re-seeded each version from disk, hashed the live folder,
 * found it identical to the newest, concluded there was nothing to publish, and
 * destroyed what it had been handed: the seed of the version whose magnet it
 * had just printed. It went on announcing, went on reporting three versions and
 * no errors, and answered nothing. Readers got "This site could not be found"
 * from a server that was up.
 *
 * So the check is the restart, and the assertion is the file count — the one
 * number that was wrong, and the one a monitor can watch.
 */
async function checkTheSeederSurvivesARestart () {
  const { mkdtemp, mkdir, writeFile, rm, readFile, readdir, rename } = await import('node:fs/promises')
  const { existsSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')

  const root = await mkdtemp(join(tmpdir(), 'spore-seeder-'))
  const site = join(root, 'site')
  await mkdir(site, { recursive: true })
  await writeFile(join(site, 'index.html'), '<h1>restarted</h1>')
  await writeFile(join(site, 'style.css'), 'body{color:#333}')

  const seeder = fileURLToPath(new URL('seed.mjs', import.meta.url))

  // Signed, because the second defect this guards is about offers, and there
  // are none without a key. Signing adds spore.pub and spore.sig to the two
  // written above, so the site the seeder publishes is four files.
  const FILES = 4
  const PASSPHRASE = 'a passphrase long enough to sign a site with'
  const data = join(root, 'data')
  const start = (extra = {}) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [seeder], {
      env: {
        ...process.env,
        SPORE_CONTENT: site,
        SPORE_DATA: data,
        SPORE_SITE_NAME: 'restart-me',
        SPORE_SITE: 'restart-me',
        SPORE_PASSPHRASE: PASSPHRASE,
        SPORE_STATUS_PORT: '0',
        SPORE_WATCH_SECONDS: '0',
        ...extra
      },
      stdio: ['ignore', 'pipe', 'pipe']
    })

    let out = ''
    let settled = false
    const finish = value => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.kill('SIGKILL')
      resolve(value)
    }
    const read = () => ({
      out,
      files: Number(/newest is (\d+) files/.exec(out)?.[1] ?? NaN),
      offering: Number(/Offering \w+ to readers of (\d+) older/.exec(out)?.[1] ?? NaN),
      exited: child.exitCode
    })
    const timer = setTimeout(() => finish(read()), 90_000)

    child.on('error', reject)
    // A refusal is an exit, and the opening report never comes.
    child.on('exit', () => finish(read()))
    child.stderr.on('data', data => { out += data })
    child.stdout.on('data', data => {
      out += data
      // "Leave this running" is the last line of the opening report, so it is
      // the point at which every number this check reads has been printed.
      if (/Leave this running/.test(out)) finish(read())
    })
  })

  const first = await start()
  check('the seeder serves its files on a first start', first.files === FILES,
    `${first.files} files`)

  // The one-site layout, which every seeder before many sites used: the
  // site's files directly in the content directory. It is given a folder of
  // its own, so that a second site can sit beside it.
  const own = join(site, 'restart-me')
  check('a one-site content directory is moved into a folder named after the site',
    existsSync(join(own, 'index.html')) && !existsSync(join(site, 'index.html')),
    JSON.stringify(await readdir(site)))

  // The same data directory, unchanged content: every version is restored from
  // disk and the live folder duplicates the newest. This is the shape that was
  // broken, and it is what every `docker compose up` does.
  const second = await start()
  check('and still serves them after a restart with the folder unchanged',
    second.files === FILES, `${second.files} files`)
  check('the restart is the duplicate path, not a different one',
    /same id is already being seeded/.test(second.out),
    second.out.split('\n').find(line => /same id/.test(line)) ?? 'no duplicate warning')

  // An edit, so there is an older version for the newest to be offered to.
  await writeFile(join(own, 'index.html'), '<h1>restarted, and edited</h1>')
  const third = await start()
  check('publishing a second version offers it to readers of the first',
    third.offering === 1, `offering ${third.offering}`)

  // And the restart again, which is where the offer used to disappear:
  // `refreshOffers` was reached only from the branch that publishes, and an
  // unchanged folder returns before it. The seeder went on holding the old
  // version and never mentioned the new one to anybody reading it.
  const fourth = await start()
  check('and still offers it after a restart with the folder unchanged',
    fourth.offering === 1, `offering ${fourth.offering}`)

  await checkTheSeederHoldsManySites({ site, own, data, start, root })
}

/**
 * Many sites under one key, and a seeder from before that moved to it.
 *
 * What matters is what readers of the old layout see after the move: the same
 * magnets, still served, and still offered the newest version. A history moved
 * badly looks fine from the server — it seeds, it reports — and strands every
 * one of them.
 */
async function checkTheSeederHoldsManySites ({ site, own, data, start, root }) {
  const { mkdir, writeFile, rm, readFile, readdir, rename } = await import('node:fs/promises')
  const { existsSync } = await import('node:fs')
  const { join } = await import('node:path')

  const history = join(data, 'restart-me')
  const hashes = async path =>
    JSON.parse(await readFile(path, 'utf8')).versions.map(version => version.infoHash)
  const before = await hashes(join(history, 'versions.json'))

  // Put it back exactly as a seeder from before many sites left it: the files
  // at the top of the content directory, and the history at the top of the
  // data directory, recorded under absolute paths and without folder names.
  for (const entry of await readdir(own)) await rename(join(own, entry), join(site, entry))
  await rm(own, { recursive: true })
  const state = JSON.parse(await readFile(join(history, 'versions.json'), 'utf8'))
  state.versions = state.versions.map(({ name, ...version }) => ({
    ...version, dir: join(data, 'versions', version.dir.split('/').pop())
  }))
  await writeFile(join(data, 'versions.json'), JSON.stringify(state))
  await rename(join(history, 'versions'), join(data, 'versions'))
  await rm(history, { recursive: true })

  // Refusals come before any move: the folders are left as they were found,
  // and a seeder from before would still read them correctly.
  const unmoved = () => existsSync(join(site, 'index.html')) &&
    existsSync(join(data, 'versions.json')) && !existsSync(own)
  const wrongKey = await start({ SPORE_PASSPHRASE: 'another passphrase, also long enough' })
  check('a refused move leaves both folders exactly as they were',
    wrongKey.exited === 1 && unmoved(), `exit ${wrongKey.exited}, ${JSON.stringify(await readdir(site))}`)
  const otherSeries = await start({ SPORE_SITE: 'something-else' })
  check('an SPORE_SITE naming another series than the history is refused',
    otherSeries.exited === 1 && /Its readers are on “restart-me”/.test(otherSeries.out) && unmoved(),
    otherSeries.out.split('\n').find(line => /SPORE_SITE/.test(line)) ?? `exit ${otherSeries.exited}`)

  // Started with the new .env.example, which leaves both names unset. The
  // history says which site this is; the mount point, "site", would have been
  // a new series that none of its readers is on.
  const moved = await start({ SPORE_SITE_NAME: '', SPORE_SITE: '' })
  check('the history names the site, not the environment',
    existsSync(join(own, 'index.html')) && !existsSync(join(site, 'site')) &&
      !existsSync(join(data, 'site')),
    `${JSON.stringify(await readdir(site))} ${JSON.stringify(await readdir(data))}`)
  check('an old history is moved into the site\'s own folder, once',
    !existsSync(join(data, 'versions.json')) && !existsSync(join(data, 'versions')) &&
      existsSync(join(history, 'versions.json')),
    JSON.stringify(await readdir(data)))
  const after = existsSync(join(history, 'versions.json'))
    ? await hashes(join(history, 'versions.json'))
    : []
  check('every magnet it held is still the same, and still served',
    JSON.stringify(after) === JSON.stringify(before) && moved.files === 4,
    `${JSON.stringify(after)} vs ${JSON.stringify(before)}, ${moved.files} files`)
  check('and readers of the older one are still offered the newest',
    moved.offering === 1, `offering ${moved.offering}`)

  // A second site is one more folder. It gets a history of its own, and the
  // first goes on exactly as it was.
  await mkdir(join(site, 'notes'))
  await writeFile(join(site, 'notes', 'index.html'), '<h1>notes</h1>')
  const two = await start()
  check('a second folder is a second site, with a history of its own',
    /Seeding “notes” — 1 version/.test(two.out) && existsSync(join(data, 'notes', 'versions.json')),
    two.out.split('\n').filter(line => /Seeding/.test(line)).join(' | '))
  check('and the first site keeps its versions and its offer',
    /Seeding “restart-me” — 2 versions/.test(two.out) && two.offering === 1,
    `offering ${two.offering}`)

  // The same series twice. Publishing either would make it the next version
  // of the other, so neither is published.
  await mkdir(join(site, 'Notes'))
  await writeFile(join(site, 'Notes', 'index.html'), '<h1>impostor</h1>')
  const clash = await start()
  check('two folders that are the same site are neither published',
    /more than one folder is the site “notes”/.test(clash.out) &&
      (await hashes(join(data, 'notes', 'versions.json'))).length === 1,
    clash.out.split('\n').find(line => /notes/i.test(line)) ?? 'nothing said')
  await rm(join(site, 'Notes'), { recursive: true })

  // An index.html left at the top after the move. Read as the one-site layout
  // it would sweep every site into one and publish it to that site's readers;
  // refused, one mis-copied file would take every site down. It is ignored.
  await writeFile(join(site, 'index.html'), '<h1>stray</h1>')
  const stray = await start()
  check('a stray index.html beside the sites is ignored: nothing moves, the sites are served',
    stray.exited === null && /is ignored/.test(stray.out) &&
      existsSync(join(site, 'index.html')) && existsSync(join(site, 'notes', 'index.html')) &&
      /Seeding “restart-me” — 2 versions/.test(stray.out) &&
      (await hashes(join(history, 'versions.json'))).length === 2,
    stray.out.split('\n').find(line => /ignored|one-site/.test(line)) ?? `exit ${stray.exited}`)
  await rm(join(site, 'index.html'))

  // Copies of a history kept beside it — a backup, one moved aside — are the
  // operator's. They must neither be seeded nor stand in the way of the real one.
  const { cp } = await import('node:fs/promises')
  await cp(join(data, 'notes'), join(data, 'notes.bak'), { recursive: true })
  await cp(join(data, 'notes'), join(data, '.notes-old'), { recursive: true })
  const backups = await start()
  check('a backup of a history beside it is left alone, and the real one served',
    backups.exited === null && /Seeding “notes” — 1 version/.test(backups.out) &&
      existsSync(join(data, 'notes.bak', 'versions.json')) &&
      existsSync(join(data, '.notes-old', 'versions.json')),
    backups.out.split('\n').filter(line => /notes/.test(line)).slice(0, 3).join(' | '))
  await rm(join(data, 'notes.bak'), { recursive: true })
  await rm(join(data, '.notes-old'), { recursive: true })

  // A history moved by hand into a folder named after the site, in its case,
  // rather than after its series. Skipped, the site's folder would start a
  // fresh history and leave every reader of the old one behind.
  await rename(join(data, 'notes'), join(data, 'NOTES'))
  const misplaced = await start()
  check('a history in a folder named in another case is put back, not started over',
    /Moved the history of “notes” from/.test(misplaced.out) &&
      existsSync(join(data, 'notes', 'versions.json')) && !existsSync(join(data, 'NOTES')) &&
      /Seeding “notes” — 1 version/.test(misplaced.out),
    misplaced.out.split('\n').filter(line => /notes|NOTES/.test(line)).join(' | '))

  // One site that cannot be read is that site's problem, not every site's.
  const { chmod } = await import('node:fs/promises')
  await writeFile(join(site, 'notes', 'secret.txt'), 'nobody may read this')
  await chmod(join(site, 'notes', 'secret.txt'), 0o000)
  const broken = await start()
  await chmod(join(site, 'notes', 'secret.txt'), 0o644)
  await rm(join(site, 'notes', 'secret.txt'))
  check('a site that cannot be copied leaves the others served',
    broken.exited === null && /Seeding “restart-me” — 2 versions/.test(broken.out) &&
      /Could not publish “notes”/.test(broken.out),
    `exit ${broken.exited}; ` + (broken.out.split('\n').find(line => /notes/.test(line)) ?? ''))

  // Another passphrase. Its versions would never be offered to anyone on the
  // ones already published, so the seeder will not start.
  const other = await start({ SPORE_PASSPHRASE: 'another passphrase, also long enough' })
  check('a history signed by another key is refused',
    other.exited === 1 && /was signed by the key/.test(other.out),
    `exit ${other.exited}`)

  // A first start, nothing published, an index.html at the top and folders
  // beside it holding pages of their own. Either it is one site with
  // sub-pages, or a landing page left beside sites; guessing the second wrong
  // publishes every site as one.
  const fresh = join(root, 'fresh')
  await mkdir(join(fresh, 'blog'), { recursive: true })
  await writeFile(join(fresh, 'index.html'), '<h1>landing</h1>')
  await writeFile(join(fresh, 'blog', 'index.html'), '<h1>blog</h1>')
  const ambiguous = await start({
    SPORE_CONTENT: fresh, SPORE_DATA: join(root, 'fresh-data'), SPORE_SITE_NAME: '', SPORE_SITE: ''
  })
  check('a first start that cannot tell one site from many refuses, and moves nothing',
    ambiguous.exited === 1 && existsSync(join(fresh, 'index.html')) &&
      existsSync(join(fresh, 'blog', 'index.html')) && !existsSync(join(fresh, 'site')),
    ambiguous.out.split('\n').find(line => /one-site/.test(line)) ?? `exit ${ambiguous.exited}`)

  // One site in a folder of its own, its folder renamed in case, and an
  // index.html dropped at the top. That history was never the one-site
  // layout's, so it may not claim the file — or sweep its own folder into it.
  await rm(join(fresh, 'index.html'))
  const single = await start({
    SPORE_CONTENT: fresh, SPORE_DATA: join(root, 'fresh-data'), SPORE_SITE_NAME: '', SPORE_SITE: ''
  })
  await rename(join(fresh, 'blog'), join(fresh, 'Blog'))
  await writeFile(join(fresh, 'index.html'), '<h1>stray</h1>')
  const swept = await start({
    SPORE_CONTENT: fresh, SPORE_DATA: join(root, 'fresh-data'), SPORE_SITE_NAME: '', SPORE_SITE: ''
  })
  check('an index.html beside the only site, which is in a folder, is not taken for it',
    /Seeding “blog” — 1 version/.test(single.out) && swept.exited === null &&
      /is ignored/.test(swept.out) &&
      existsSync(join(fresh, 'Blog', 'index.html')) && existsSync(join(fresh, 'index.html')),
    swept.out.split('\n').find(line => /ignored|one-site/.test(line)) ?? `exit ${swept.exited}`)

  // And with that folder gone altogether: new files at the top are not that
  // site's next version, only because its history is the only one here.
  await rename(join(fresh, 'Blog'), join(root, 'blog-away'))
  const claimed = await start({
    SPORE_CONTENT: fresh, SPORE_DATA: join(root, 'fresh-data'), SPORE_SITE_NAME: '', SPORE_SITE: ''
  })
  check('a history from a folder of its own never claims files at the top',
    /is ignored/.test(claimed.out) && existsSync(join(fresh, 'index.html')) &&
      !existsSync(join(fresh, 'blog')) && !/Moved the site/.test(claimed.out),
    claimed.out.split('\n').find(line => /ignored|one-site|Moved/.test(line)) ?? `exit ${claimed.exited}`)

  // Read-only, one site, served whole as before; then a section with a page
  // of its own is added. Nothing can be moved, so there is nothing to sweep,
  // and a restart must serve it as the running seeder would have.
  const ro = join(root, 'ro')
  await mkdir(ro)
  await writeFile(join(ro, 'index.html'), '<h1>read-only</h1>')
  const roEnv = { SPORE_CONTENT: ro, SPORE_DATA: join(root, 'ro-data'), SPORE_SITE_NAME: 'ro-site', SPORE_SITE: '' }
  await chmod(ro, 0o555)
  const roFirst = await start(roEnv)
  await chmod(ro, 0o755)
  await mkdir(join(ro, 'about'))
  await writeFile(join(ro, 'about', 'index.html'), '<h1>about</h1>')
  await chmod(ro, 0o555)
  const roAgain = await start(roEnv)
  await chmod(ro, 0o755)
  check('a read-only site that gained a section starts again, served whole',
    /Seeding “ro-site” — 1 version/.test(roFirst.out) && roAgain.exited === null &&
      /Seeding “ro-site” — 2 versions/.test(roAgain.out) && !existsSync(join(ro, 'ro-site')),
    roAgain.out.split('\n').find(line => /one-site|Seeding|stays/.test(line)) ?? `exit ${roAgain.exited}`)

  // The same read-only site started while its page at the top is missing — a
  // volume mounted late, a deploy that empties and refills the folder. Its
  // sections must not become sites, nor the site a history nobody publishes to.
  await chmod(ro, 0o755)
  await rename(join(ro, 'index.html'), join(root, 'ro-index.html'))
  await chmod(ro, 0o555)
  const roMissing = await start(roEnv)
  await chmod(ro, 0o755)
  await rename(join(root, 'ro-index.html'), join(ro, 'index.html'))
  await chmod(ro, 0o555)
  const roBack = await start(roEnv)
  await chmod(ro, 0o755)
  const roState = JSON.parse(await readFile(join(root, 'ro-data', 'ro-site', 'versions.json'), 'utf8'))
  check('a one-site layout missing its page waits for it, and takes it up again',
    /is missing/.test(roMissing.out) && !existsSync(join(root, 'ro-data', 'about')) &&
      /Seeding “ro-site” — 2 versions/.test(roBack.out) && roState.layout === 'one-site' &&
      !existsSync(join(root, 'ro-data', 'about')),
    (roMissing.out.split('\n').find(line => /missing|about/.test(line)) ?? '') + ' / ' +
      (roBack.out.split('\n').find(line => /Seeding/.test(line)) ?? `exit ${roBack.exited}`))

  // Moved by hand into folders named after SPORE_SITE_NAME, which is not the
  // series when SPORE_SITE says otherwise. Both folders are that site.
  const named = join(root, 'named')
  await mkdir(named)
  await writeFile(join(named, 'index.html'), '<h1>portfolio</h1>')
  const namedEnv = { SPORE_CONTENT: named, SPORE_DATA: join(root, 'named-data'), SPORE_SITE_NAME: 'Portfolio', SPORE_SITE: 'folio' }
  const namedFirst = await start(namedEnv)
  const namedBefore = (await readdir(join(root, 'named-data')))
  // As a history written before many sites reads: no folder recorded.
  const namedStatePath = join(root, 'named-data', 'folio', 'versions.json')
  const { folder: _, ...namedState } = JSON.parse(await readFile(namedStatePath, 'utf8'))
  await writeFile(namedStatePath, JSON.stringify(namedState))
  await rename(join(named, 'folio'), join(named, 'Portfolio'))
  // Spelled in another case than SPORE_SITE_NAME was: a slip that costs nothing.
  await rename(join(root, 'named-data', 'folio'), join(root, 'named-data', 'PORTFOLIO'))
  const namedAgain = await start({ ...namedEnv, SPORE_SITE_NAME: '', SPORE_SITE: '' })
  check('folders named after the site\'s recorded name are that site, not a new one',
    /Seeding “Portfolio” — 1 version/.test(namedFirst.out) &&
      JSON.stringify(namedBefore) === '["folio"]' &&
      /Seeding “Portfolio” — 1 version/.test(namedAgain.out) && /Site \(series\): folio/.test(namedAgain.out) &&
      JSON.stringify(await readdir(join(root, 'named-data'))) === '["folio"]',
    `${JSON.stringify(await readdir(join(root, 'named-data')))}; ` +
      namedAgain.out.split('\n').filter(line => /Seeding|series|Portfolio/.test(line)).slice(0, 3).join(' | '))

  const namedStill = await start({ ...namedEnv, SPORE_SITE_NAME: '', SPORE_SITE: '' })
  check('and stays that site on every restart after',
    /Site \(series\): folio/.test(namedStill.out) &&
      JSON.stringify(await readdir(join(root, 'named-data'))) === '["folio"]',
    namedStill.out.split('\n').filter(line => /series/.test(line)).join(' | '))

  // Its history damaged by a hand edit. The folder's own name is not its
  // series, so nothing but that file says which site it is: no new history
  // may start from it until the file is repaired.
  const goodState = await readFile(namedStatePath, 'utf8')
  await writeFile(namedStatePath, goodState.replace('{', '{,'))
  const damaged = await start({ ...namedEnv, SPORE_SITE_NAME: '', SPORE_SITE: '' })
  await writeFile(namedStatePath, goodState)
  check('an unreadable history starts no new one in its place',
    /Not published yet: “Portfolio”/.test(damaged.out) &&
      JSON.stringify(await readdir(join(root, 'named-data'))) === '["folio"]',
    `${JSON.stringify(await readdir(join(root, 'named-data')))}; ` +
      (damaged.out.split('\n').find(line => /Portfolio|cannot be read/.test(line)) ?? `exit ${damaged.exited}`))

  // A new, unrelated folder named after the series, beside the folder the
  // site is recorded as published from. The recorded one is the site; the
  // newcomer is never signed as its next version.
  await mkdir(join(named, 'folio'))
  await writeFile(join(named, 'folio', 'index.html'), '<h1>a different site</h1>')
  const newcomer = await start({ ...namedEnv, SPORE_SITE_NAME: '', SPORE_SITE: '' })
  const folioAfterNewcomer = JSON.parse(await readFile(namedStatePath, 'utf8'))
  check('a folder named after the series does not take over the recorded folder',
    /Not published: more than one folder is the site “folio”.*published from “Portfolio”/.test(newcomer.out) &&
      folioAfterNewcomer.versions.length === 1 && folioAfterNewcomer.folder === 'Portfolio' &&
      !/Offering/.test(newcomer.out),
    newcomer.out.split('\n').filter(line => /folio|Offering/.test(line)).slice(0, 3).join(' | '))
  await rm(join(named, 'folio'), { recursive: true })

  // Its case changed: still the same folder, the same site.
  await rename(join(named, 'Portfolio'), join(named, 'PORTFOLIO'))
  const recased = await start({ ...namedEnv, SPORE_SITE_NAME: '', SPORE_SITE: '' })
  await rename(join(named, 'PORTFOLIO'), join(named, 'Portfolio'))
  check('a recorded folder renamed only in case is still that site',
    /Site \(series\): folio/.test(recased.out) &&
      JSON.stringify(await readdir(join(root, 'named-data'))) === '["folio"]',
    `${JSON.stringify(await readdir(join(root, 'named-data')))}; ` +
      recased.out.split('\n').filter(line => /series/.test(line)).join(' | '))

  // Once the site is published from a folder named after its series, its old
  // name is free: a new folder called that is a new site, not its next version.
  await rename(join(named, 'Portfolio'), join(named, 'folio'))
  await start({ ...namedEnv, SPORE_SITE_NAME: '', SPORE_SITE: '' })

  // Renamed after its series, the site's old folder name is free while the
  // site goes on: a new folder called that is a new site beside it.
  await mkdir(join(named, 'Portfolio'))
  await writeFile(join(named, 'Portfolio', 'index.html'), '<h1>a new site</h1>')
  const beside = await start({ ...namedEnv, SPORE_SITE_NAME: '', SPORE_SITE: '' })
  const folioBeside = JSON.parse(await readFile(namedStatePath, 'utf8'))
  check('a folder with the old name beside the renamed site is a site of its own',
    /Site \(series\): portfolio/.test(beside.out) && /Site \(series\): folio/.test(beside.out) &&
      folioBeside.versions.length === 1 && folioBeside.folder === 'folio' && !/Offering/.test(beside.out),
    `folio ${folioBeside.versions.length} version(s), folder ${folioBeside.folder}; ` +
      beside.out.split('\n').filter(line => /series|Offering|Not published/.test(line)).join(' | '))
  await rm(join(named, 'Portfolio'), { recursive: true })
  await rm(join(root, 'named-data', 'portfolio'), { recursive: true, force: true })
  await rename(join(named, 'folio'), join(root, 'folio-away'))
  await mkdir(join(named, 'Portfolio'))
  await writeFile(join(named, 'Portfolio', 'index.html'), '<h1>something unrelated</h1>')
  const freed = await start({ ...namedEnv, SPORE_SITE_NAME: '', SPORE_SITE: '' })
  const folioVersions = JSON.parse(await readFile(join(root, 'named-data', 'folio', 'versions.json'), 'utf8')).versions.length
  check('an old name is not taken for the site once it has a folder of its own',
    /Site \(series\): portfolio/.test(freed.out) && folioVersions === 1 &&
      !/Offering \w+ to readers of 1 older version of “Portfolio”/.test(freed.out),
    `folio has ${folioVersions} version(s); ` +
      freed.out.split('\n').filter(line => /series|Offering/.test(line)).join(' | '))

  await rm(root, { recursive: true, force: true })
}

