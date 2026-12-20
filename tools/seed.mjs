#!/usr/bin/env node
/**
 * Seed Spore sites from a server — every version of each, not just the newest.
 *
 * A browser peer can only talk to other WebRTC peers, so an ordinary
 * BitTorrent client — transmission, rtorrent, a NAS — cannot serve a Spore
 * site no matter how correctly it seeds the same infohash. It has to be a
 * WebRTC-speaking seeder, which in practice means Node with a WebRTC
 * implementation attached. That is one line: WebTorrent picks up
 * `globalThis.WRTC` and hands it to the tracker client.
 *
 *   npm install webtorrent node-datachannel
 *
 * ## Why every version
 *
 * Content is the address, so editing a site mints a new magnet and the old one
 * keeps serving the old bytes. A signed successor is what carries readers
 * across — but it travels between peers, and only a peer holding the *old*
 * version can hand it to someone still reading that version. A seeder that
 * drops the previous version the moment it publishes a new one has nobody left
 * to tell.
 *
 * So each version is frozen into `<data>/<site>/versions/<seq>/` and seeded
 * from there for as long as it is kept. That also makes each magnet permanent
 * by construction: the bytes behind it never change again, whatever happens to
 * the live folder.
 *
 * ## Many sites, one key
 *
 * Every folder in the content directory is a site of its own:
 *
 *   /site/blog/   →  series "blog"   →  /data/blog/versions/…, versions.json
 *   /site/cv/     →  series "cv"     →  /data/cv/…
 *
 * The folder's name is the site's name and its series — the BEP 44 salt — so
 * each has its own history, and an update to one is never offered to readers
 * of another. They all sign with the one passphrase: a key is an author, and
 * an author has many sites (spec/mutable-sites.md, "One key, many sites").
 *
 * A content directory with an `index.html` of its own is the layout this tool
 * used before, one site per seeder. It is moved, once, into a folder named
 * after the site (or its series, when the name is not the series), and the
 * history in `/data` into `/data/<series>/`; the history, not the
 * environment, says which site it is,
 * so that a second site is one more folder. Mounted read-only, it cannot be
 * moved, and is served as a single site exactly as before.
 *
 * A folder that disappears stops publishing, and its history goes on being
 * seeded: the magnets already given out keep working, and readers on them can
 * still be told about its newest version. Delete `/data/<site>` to stop that.
 *
 * ## Configuration
 *
 * Everything comes from the environment, so a compose file needs no arguments
 * and secrets stay out of the command line — where they would be visible to
 * `docker inspect`, `ps`, and the shell history of whoever typed them.
 * Command-line flags still override, for one-off runs.
 *
 *   SPORE_NAME        the name your key claims for itself, shown to readers.
 *   SPORE_PASSPHRASE  your signing passphrase. Without it sites are published
 *                     unsigned and can never be updated.
 *   SPORE_CONTENT     folder holding your sites   (default /site)
 *   SPORE_DATA        where versions are kept     (default /data)
 *   SPORE_STATUS_PORT health endpoint            (default 8081, 0 disables)
 *   SPORE_STATUS_HOST what it listens on          (default 127.0.0.1)
 *   SPORE_WATCH_SECONDS  how often to look for edits (default 30, 0 disables)
 *   SPORE_KEEP_VERSIONS  how many to keep seeding, per site (default 10)
 *
 * Only for a content directory in the old one-site layout:
 *
 *   SPORE_SITE_NAME   what that site is called, when nothing is published yet.
 *                     Defaults to the folder name, which under Docker is the
 *                     mount point — so set it.
 *   SPORE_SITE        its series name. Defaults to SPORE_SITE_NAME.
 */

import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import {
  access, chmod, chown, cp, mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile
} from 'node:fs/promises'
import { constants as fsConstants, existsSync, openAsBlob } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'

import { DEFAULT_TRACKERS } from '../js/config.js'
import { formatSporePub, identityFromPassphrase, fingerprint, saltFor, normalizeSite }
  from '../js/identity.js'
import { signUpdate } from '../js/record.js'
import {
  SIGNATURE_FILE, manifestEntries, signManifest, skippedWhenWalking
} from '../js/manifest.js'
import { watchForUpdates } from '../js/updates.js'

/* -------------------------------------------------------------------------- */
/* Configuration                                                              */
/* -------------------------------------------------------------------------- */

const argv = process.argv.slice(2)
const flag = name => {
  const at = argv.indexOf(name)
  return at === -1 ? null : argv[at + 1]
}
const setting = (name, fallback) =>
  flag(`--${name.toLowerCase().replace(/^spore_/, '').replace(/_/g, '-')}`) ??
  (process.env[name] || null) ??
  fallback

if (argv.includes('--help') || argv.includes('-h')) {
  console.log(`Seed Spore sites, and every version of each, from this machine.

Every folder in the content directory is a site, named after the folder.
Configured by environment (see deploy/seeder/.env.example); flags override:

  --content <dir>     folder holding your sites  (SPORE_CONTENT, /site)
  --data <dir>        where versions are kept    (SPORE_DATA, /data)
  --name <name>       the name readers see       (SPORE_NAME)
  --status-port <n>   health endpoint            (SPORE_STATUS_PORT, 8081)
  --status-host <h>   what it listens on         (SPORE_STATUS_HOST, 127.0.0.1)
  --watch-seconds <n> how often to look for edits (SPORE_WATCH_SECONDS, 30)
  --keep-versions <n> how many to keep, per site (SPORE_KEEP_VERSIONS, 10)

A content directory with its own index.html is one site, the older layout. It
is moved into a folder of its own, once, named by:

  --site-name <name>  what the site is called    (SPORE_SITE_NAME)
  --site <name>       its series name            (SPORE_SITE)

The passphrase is read from SPORE_PASSPHRASE only, never from a flag: an
argument is visible in \`docker inspect\`, \`ps\`, and shell history.

Needs: npm install webtorrent node-datachannel`)
  process.exit(0)
}

const contentPath = resolve(setting('SPORE_CONTENT', '/site'))
const dataPath = resolve(setting('SPORE_DATA', '/data'))
const claimedName = setting('SPORE_NAME', null)
const statusPort = Number(setting('SPORE_STATUS_PORT', '8081'))
// Loopback by default. It used to bind every interface, which was invisible
// behind a port mapping and became a public endpoint the moment host
// networking was the right answer for WebRTC — a configuration change in one
// place silently publishing a service in another. Set 0.0.0.0 to expose it.
const statusHost = setting('SPORE_STATUS_HOST', '127.0.0.1')
const watchSeconds = Number(setting('SPORE_WATCH_SECONDS', '30'))
const keepVersions = Math.max(1, Number(setting('SPORE_KEEP_VERSIONS', '10')))
const announceSeconds = Math.max(15, Number(setting('SPORE_ANNOUNCE_SECONDS', '60')))

// Never a flag. An argument shows up in `docker inspect`, in `ps` output, and
// in the shell history of whoever started it; an environment variable at least
// stays in the process and the file that set it.
const passphrase = process.env.SPORE_PASSPHRASE || null

// Only a content directory in the one-site layout reads these, and only as
// set by the operator: a history already published says which site it is, and
// these are held against it rather than trusted over it.
const namedSiteName = setting('SPORE_SITE_NAME', null)
const namedSeriesSetting = setting('SPORE_SITE', null)

/** Where the one-site layout kept its history, before it had a folder per site. */
const legacyStatePath = join(dataPath, 'versions.json')
const legacyVersionsPath = join(dataPath, 'versions')
/** Where a one-site content directory is gathered while it is being moved. */
const MOVING = '.spore-moving'

if (!existsSync(contentPath)) {
  console.error(`Nothing at ${contentPath}. Set SPORE_CONTENT, or mount a folder there.`)
  process.exit(1)
}

// Checked up front, with an explanation. Every version is a copy written here,
// so a data directory this process cannot write to is fatal — and the failure
// it would otherwise produce is an EACCES stack trace several seconds later,
// from inside a copy, which says nothing about whose fault it is.
// Started as root under Docker so this can be sorted out without the operator
// being asked to. An earlier release ran as root and left /data owned by root;
// refusing to start and telling them to fix it by hand turned a permissions
// detail into a crash loop, and the fix suggested — deleting the directory —
// throws away the version history, which from 0.2.0 is the thing worth keeping.
//
// So: take ownership if we can, then drop. Nothing has touched the network or
// read a byte of content at this point.
const runAs = Number(setting('SPORE_UID', '1000'))
const runAsGroup = Number(setting('SPORE_GID', String(runAs)))

if (process.getuid?.() === 0) {
  try {
    await mkdir(dataPath, { recursive: true })
    await chownRecursive(dataPath, runAs, runAsGroup)
    process.setgid?.(runAsGroup)
    process.setuid?.(runAs)
  } catch (err) {
    console.error(`Could not drop from root to ${runAs}:${runAsGroup}: ${err.message}`)
    process.exit(1)
  }
}

try {
  // The data directory, and every history already in it: an earlier run of
  // this image as root is the obvious way for one of them to belong to
  // somebody else, in which case the parent is writable and the place that
  // matters is not. Only histories — a volume's own `lost+found` belongs to
  // root, and is none of this seeder's business.
  await mkdir(dataPath, { recursive: true })
  const dirs = [dataPath]
  for (const entry of await readdir(dataPath, { withFileTypes: true })) {
    const dir = join(dataPath, entry.name)
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    if (entry.name === 'versions') dirs.push(dir)
    // A history in the folder its series names. A copy kept beside it —
    // write-protected, as a backup sensibly is — is the operator's.
    else if (existsSync(join(dir, 'versions.json'))) {
      try {
        const { site } = JSON.parse(await readFile(join(dir, 'versions.json'), 'utf8'))
        if (encodeURIComponent(site ?? '') === entry.name) dirs.push(dir)
      } catch { /* unreadable: said, and blocked, once the seeder reads it */ }
    }
  }
  for (const dir of dirs) {
    const probe = join(dir, '.writable')
    try {
      await writeFile(probe, '')
    } catch (err) {
      err.message = `${dir}: ${err.message}`
      throw err
    }
    await rm(probe, { force: true })
  }
} catch (err) {
  console.error(
    `Cannot write to ${dataPath} as uid ${process.getuid?.() ?? '?'} ` +
    `(${err.code ?? ''} ${err.message}).\n\n` +
    'Every version published is kept there, so this is fatal.\n\n' +
    'This normally fixes itself: started as root, the seeder takes ownership of\n' +
    'the directory and drops privileges. It cannot when the container is already\n' +
    'running as a non-root user, so either drop `user:` from the compose file and\n' +
    'let it sort itself out, or give the directory to that user:\n\n' +
    `  sudo chown -R ${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000} data/\n\n` +
    'Do not delete data/ to get past this. It holds every version you have\n' +
    'published, and losing it means readers on an older version can never be\n' +
    'told about a newer one.')
  process.exit(1)
}

/* -------------------------------------------------------------------------- */

let WebTorrent, wrtc
try {
  wrtc = await import('node-datachannel/polyfill')
  WebTorrent = (await import('webtorrent')).default
} catch (err) {
  console.error(
    `\nMissing dependencies. This tool is not part of the gate, so they are ` +
    `not installed by default:\n\n  npm install webtorrent node-datachannel\n\n${err.message}`)
  process.exit(1)
}

// Read by WebTorrent's constructor and passed to the tracker client, which is
// what lets this process answer a browser. Without it the seeder announces
// happily and no browser can ever reach it.
globalThis.WRTC = wrtc

const client = new WebTorrent()
client.on('error', err => {
  console.error('client error:', err.message)
  process.exit(1)
})

const announceList = DEFAULT_TRACKERS.map(tracker => [tracker])
const startedAt = Date.now()

/** @type {{publicKey: Uint8Array, privateKey: CryptoKey, hex: string}|null} */
let identity = null
if (passphrase) {
  process.stdout.write('Deriving your key… ')
  identity = await identityFromPassphrase(passphrase)
  console.log(`${await fingerprint(identity.publicKey)}${claimedName ? ` — “${claimedName}”` : ''}`)
} else {
  console.log(
    'No SPORE_PASSPHRASE, so these sites are unsigned. They will be served, but\n' +
    'never updated: readers have no key to check a successor against.')
}

/** infoHash → torrent, for everything currently being seeded, every site. */
const seeding = new Map()
/** series → Site, every site this seeder holds a history for. */
const sites = new Map()

// Declared with the rest of the module state, not beside the functions that
// use them: `startAnnouncing()` runs near the top of the file, and a `let`
// declared further down is in its temporal dead zone — a ReferenceError at
// startup rather than an undefined. The container caught it; reading did not.
/** When we last asked the trackers to introduce us, and when one last replied. */
let lastAnnounceAt = null
let lastTrackerReplyAt = null
let lastAnnounceError = null

/* -------------------------------------------------------------------------- */
/* Which sites there are                                                      */
/* -------------------------------------------------------------------------- */

/**
 * True when the content directory is one site that could not be given a folder
 * of its own — mounted read-only, typically. It is then served exactly as this
 * tool always served it, and nothing else is looked for.
 */
let oneSite = false
/** The site a one-site content directory holds: its series and its name. */
let theOneSite = null
/** The folder a one-site directory was just moved into, and the site's name. */
let movedSiteName = null

/**
 * Series whose history exists and could not be taken up: unreadable, or in a
 * folder that cannot be put right. Never started afresh — a new history would
 * leave every reader of the old one behind — and reported as not complete.
 */
const blocked = new Set()
/**
 * Set when any history cannot be read. Which site it belongs to may not be
 * knowable from its folder's name, so while it is, no folder starts a history
 * of its own: it could be that site, under another name, starting over.
 */
let unreadableHistory = null
/** Series whose folders currently clash: nothing is published for them. */
const clashingNow = new Set()

/** series → the content signature of its folder when it was last looked at. */
const signatures = new Map()

/** What has already been said about a folder, so a rescan does not repeat it. */
const said = new Set()
const sayOnce = (key, line) => {
  if (said.has(key)) return
  said.add(key)
  console.log(line)
}

/**
 * The folder a site's history lives in, under the data directory.
 *
 * Its series, escaped: a series name may hold a slash, and must not become a
 * path. `versions` and `versions.json` are what the one-site layout kept at the
 * top of the data directory, so no site may be called that.
 */
function historyFolderFor (series) {
  const name = encodeURIComponent(series ?? '')
  if (name === '' || name === '.' || name === '..' ||
      name === 'versions' || name === 'versions.json') return null
  return name
}

/** A name that can be a folder in the content directory, and a site's name. */
function usableFolderName (name) {
  return typeof name === 'string' && name !== '' && !/[/\\\0]/.test(name) &&
    name !== '..' && !skippedWhenWalking(name)
}

/**
 * The history a one-site seeder left at the top of the data directory, checked.
 *
 * Read, and every reason to refuse it tested, before anything is moved — in
 * `site/` or in `data/`. It is also what names the site: the series its
 * readers are on is the one recorded here, whatever the environment says now.
 */
async function readOneSiteHistory () {
  if (!existsSync(legacyStatePath)) return null

  let state
  try {
    state = JSON.parse(await readFile(legacyStatePath, 'utf8'))
  } catch (err) {
    console.error(`${legacyStatePath} cannot be read (${err.message}).\n` +
      'It is the history of the site this seeder published, so it is not touched. ' +
      'Repair it, or move it aside if you mean to start over.')
    process.exit(1)
  }

  const series = state.site ?? null
  const folder = historyFolderFor(series)
  if (!folder) {
    console.error(`${legacyStatePath} does not say which site it belongs to, ` +
      `or names one that cannot have a folder (“${series ?? ''}”).\n` +
      `Move it and ${legacyVersionsPath} into ${join(dataPath, '<site>')}/ ` +
      'yourself: see "Moving to one folder per site" in the README.')
    process.exit(1)
  }
  refuseAnotherKey(state.key, legacyStatePath)

  const target = join(dataPath, folder)
  const versions = (Array.isArray(state.versions) ? state.versions : []).map(version => ({
    ...version,
    // Recorded as absolute paths into the old place; now relative to the
    // site's own folder, so moving the data directory again breaks nothing.
    dir: isAbsolute(version.dir) ? join('versions', basename(version.dir)) : version.dir
  }))
  const legacy = {
    state,
    series,
    name: state.siteName ?? series,
    versions,
    target,
    targetState: join(target, 'versions.json'),
    targetVersions: join(target, 'versions'),
    // Set when a move was interrupted after the new state file was written:
    // the same history is in both places, and only the old file is left to go.
    finished: false
  }

  const sameHistory = async () => {
    try {
      const there = JSON.parse(await readFile(legacy.targetState, 'utf8'))
      return JSON.stringify((there.versions ?? []).map(v => v.infoHash)) ===
        JSON.stringify(versions.map(v => v.infoHash))
    } catch {
      return false
    }
  }
  if (existsSync(legacyVersionsPath) && existsSync(legacy.targetVersions)) {
    refuseBoth(legacy)
  }
  if (existsSync(legacy.targetState)) {
    if (existsSync(legacyVersionsPath) || !await sameHistory()) refuseBoth(legacy)
    legacy.finished = true
  }
  return legacy
}

function refuseBoth ({ series, target }) {
  console.error(`Both ${legacyStatePath} and ${target} hold a history of “${series}”. ` +
    'Neither is touched; keep the one you mean and move the other aside.')
  process.exit(1)
}

/**
 * Which site a content directory with an `index.html` of its own is.
 *
 * The history decides: the one at the top of the data directory, or the only
 * one in a folder of its own (a read-only seeder that has run since, or a move
 * interrupted halfway). Only a seeder with no history at all is named by the
 * environment. An environment that names another series than the history is
 * refused: following it would publish to nobody, and following the history
 * silently would hide that the configuration is wrong.
 *
 * It is also where a stray is caught. An `index.html` at the top beside sites
 * that are already folders, or beside other histories, is not the one-site
 * layout, and moving it would sweep every site into one and publish the lot to
 * one site's readers, under its signature.
 */
async function whichOneSite (legacy) {
  const moving = existsSync(join(contentPath, MOVING))
  const histories = await historiesOnDisk()
  const here = join(contentPath, 'index.html')
  const stray = reason => {
    console.error(`${here} is the one-site layout, but ${reason}.\n` +
      'Nothing is moved and nothing is published. Move that index.html, and ' +
      'whatever came with it, into the folder of the site it belongs to.')
    process.exit(1)
  }
  const listed = list => list.map(h => `“${h.series}”`).join(', ')

  let series, name, from, published
  if (legacy) {
    ({ series, name } = legacy)
    from = legacyStatePath
    const others = histories.filter(history => history.series !== series)
    if (others.length > 0) stray(`this seeder already holds other sites (${listed(others)})`)
    published = await foldersPublishedIn(legacy.state, dataPath)
  } else if (histories.length === 1 && histories[0].oneSite) {
    // Written by a seeder that served this directory as one site, read-only.
    const [history] = histories
    ;({ series, name } = history)
    from = history.path
    refuseAnotherKey(history.key, from)
    published = await foldersPublishedIn(history.state, history.base)
  } else if (histories.length > 0 || blocked.size > 0) {
    // Sites in folders of their own: an index.html at the top is not one of
    // them, and none of their histories may claim it. Nothing is moved and
    // nothing at the top is published, so the sites go on being served — one
    // mis-copied file is not a reason to take them all down.
    console.error(`${here} is ignored: this seeder holds sites in folders of their ` +
      `own (${listed(histories)}), and a page at the top belongs to none of them. ` +
      'Move it into the folder of the site it belongs to.\n')
    return null
  } else {
    name = namedSiteName ?? basename(contentPath)
    try {
      series = normalizeSite(namedSeriesSetting ?? name)
    } catch (err) {
      console.error(`SPORE_SITE: ${err.message}`)
      process.exit(2)
    }
    if (!series || !historyFolderFor(series)) {
      console.error(`SPORE_SITE: “${series ?? ''}” cannot name a site's history.`)
      process.exit(2)
    }
    from = null
    published = new Set()
  }

  if (from) {
    let named = null
    try {
      named = namedSeriesSetting == null ? null : normalizeSite(namedSeriesSetting)
    } catch { named = namedSeriesSetting }
    if (named != null && named !== series) {
      console.error(`SPORE_SITE is “${namedSeriesSetting}”, but ${from} is the history of ` +
        `“${series}”. Its readers are on “${series}”: publishing as anything else ` +
        'would never reach them. Set SPORE_SITE to that, or leave it unset.')
      process.exit(1)
    }
    // A name is only what the torrent is called, so the operator may change it.
    if (namedSiteName != null) name = namedSiteName
  }

  // Read-only, nothing will be moved and the directory is served whole, as it
  // always was; there is nothing to sweep, so nothing to refuse.
  let canMove = true
  try {
    await access(contentPath, fsConstants.W_OK)
  } catch {
    canMove = false
  }

  // A folder holding a page of its own is either one of this site's pages or
  // a site. The newest version says which: what it published is the site's,
  // and anything else may be a site that moving would sweep into this one.
  if (!moving && canMove) {
    const strangers = (await readdir(contentPath, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && !skippedWhenWalking(entry.name) &&
        existsSync(join(contentPath, entry.name, 'index.html')) && !published.has(entry.name))
      .map(entry => entry.name)
    if (strangers.length > 0) {
      stray(from
        ? `${strangers.join(', ')} hold${strangers.length === 1 ? 's' : ''} pages of ` +
          `${strangers.length === 1 ? 'its' : 'their'} own that “${series}” never ` +
          'published, so may be sites of their own'
        : `folders beside it hold pages of their own (${strangers.join(', ')}), and ` +
          'with nothing published yet there is no telling which this is. If it is ' +
          `one site, put all of it in a folder of its own, ${join(contentPath, '<name>')}/`)
    }
  }
  return { series, name, canMove }
}

/**
 * A one-site layout whose page at the top is missing, for now.
 *
 * A volume mounted late, or a deploy that empties the folder and copies it
 * back, can start the seeder on a content directory with no index.html at the
 * top. Read as folders, its sub-pages would become sites of their own and the
 * site itself a history nobody publishes to again. So while its history says
 * it is served from the top — the old layout's, or one marked as one-site —
 * and no folder of its own holds it, it waits: nothing is published, every
 * version is still seeded, and the page is published when it is back.
 */
async function oneSiteMissingItsPage (legacy) {
  const histories = await historiesOnDisk()
  const candidate = legacy
    ? { series: legacy.series, name: legacy.name }
    : histories.find(history => history.oneSite)
  if (!candidate) return null
  const ownFolder = (await readdir(contentPath, { withFileTypes: true })).some(entry => {
    if (!entry.isDirectory() || !existsSync(join(contentPath, entry.name, 'index.html'))) return false
    if (foldName(entry.name) === foldName(candidate.name)) return true
    try {
      return normalizeSite(entry.name) === candidate.series
    } catch {
      return false
    }
  })
  if (ownFolder) return null // moved into a folder of its own, by hand
  console.error(`${join(contentPath, 'index.html')} is missing. This is the site ` +
    `“${candidate.series}”, served from the top of ${contentPath}: nothing is published ` +
    'until its page is back, and what it published is still seeded.\n' +
    'If that site is gone for good and the folders here are sites of their own, ' +
    `move ${join(dataPath, historyFolderFor(candidate.series) ?? '')} aside — or, for the ` +
    `old layout, ${legacyStatePath} and ${legacyVersionsPath} — and restart.\n`)
  return { series: candidate.series, name: candidate.name, canMove: false }
}

/** The folder a one-site content directory moves into. */
function oneSiteFolderName ({ series, name }) {
  // Its own name when that is a usable folder that keeps the series, so a site
  // published as “Blog” is still called “Blog”; otherwise its series name.
  try {
    if (usableFolderName(name) && normalizeSite(name) === series) return name
  } catch { /* not a series name: use the series */ }
  return series
}

/**
 * Move a one-site content directory into a folder of its own, once.
 *
 * The one-site layout put a site's files directly in the content directory, so
 * a second site had nowhere to go. Its files are gathered into a hidden folder
 * first and that is renamed into place, rather than moved straight to
 * `<content>/<name>/`: the site may itself hold a folder of that name, and an
 * interrupted move leaves the hidden folder behind, which the next start
 * finishes.
 *
 * It needs the content directory writable, and the site's files in it rather
 * than mounted into it one by one. Otherwise nothing is moved and the site is
 * served as one site, as before — not refused: a seeder that worked yesterday
 * must not stop because it was upgraded.
 */
async function gatherOneSite (one) {
  const moving = join(contentPath, MOVING)
  if (!one.canMove) {
    // A move interrupted earlier holds part of the site; publishing what is
    // left at the top would offer readers a site with pages missing.
    if (existsSync(moving)) {
      console.error(`${moving} holds part of the site, from a move that was ` +
        `interrupted, and ${contentPath} cannot be written to finish it. Nothing is ` +
        'published. Mount it writable to let the move finish, or move what is in ' +
        `${MOVING} back yourself.`)
      process.exit(1)
    }
    oneSite = true
    console.log(`The site in ${contentPath} stays where it is (it cannot be written), ` +
      'and is served as one site, as before.\n' +
      `To seed more than one site from here, mount ${contentPath} writable and ` +
      'restart: this site will be moved into a folder of its own, and another site ' +
      'is then one more folder beside it.\n')
    return
  }
  const folderName = oneSiteFolderName(one)
  if (!usableFolderName(folderName)) {
    oneSite = true
    console.log(`The site in ${contentPath} stays where it is: “${folderName}” cannot ` +
      'be a folder name. It is served as one site, as before.\n')
    return
  }
  const target = join(contentPath, folderName)

  const moved = []
  try {
    await mkdir(moving, { recursive: true })
    for (const entry of await readdir(contentPath)) {
      if (entry === MOVING) continue
      await rename(join(contentPath, entry), join(moving, entry))
      moved.push(entry)
    }
    await rename(moving, target)
  } catch (err) {
    // Put back everything gathered, by this attempt or an interrupted one, so
    // the folder is as the operator left it before any move began.
    const gathered = await readdir(moving).catch(() => moved)
    for (const entry of gathered) {
      await rename(join(moving, entry), join(contentPath, entry)).catch(() => {})
    }
    await rmdir(moving).catch(() => {})
    if (existsSync(moving)) {
      console.error(`Could not put everything in ${moving} back (${err.code ?? err.message}). ` +
        'Nothing is published: move what is left there back yourself.')
      process.exit(1)
    }
    // Permissions, a read-only mount, or a file mounted into the folder on its
    // own: all things the operator set up, and all served as before.
    if (!['EACCES', 'EPERM', 'EROFS', 'EBUSY', 'EXDEV'].includes(err.code)) {
      console.error(`Could not move the site in ${contentPath} into ${target} ` +
        `(${err.code ?? err.message}); it is left as it was. Nothing is published.`)
      process.exit(1)
    }
    oneSite = true
    console.log(`The site in ${contentPath} stays where it is (${err.code ?? err.message}), ` +
      'and is served as one site, as before.\n' +
      `To seed more than one site from here, mount ${contentPath} writable and ` +
      `restart: this site will be moved into ${target}, and another site is then ` +
      'one more folder beside it.\n')
    return
  }
  // The folder may be named after the series where the site was not; the
  // torrent keeps the site's name, as a history would have recorded it.
  movedSiteName = { folder: target, name: one.name }
  console.log(`Moved the site in ${contentPath} into ${target}, so another site ` +
    'is one more folder beside it. This happens once.\n')
}

/**
 * Move the one-site history into the site's own folder, once.
 *
 * The one-site layout kept `versions.json` and `versions/` at the top of the
 * data directory. They are moved to `<data>/<series>/`, which keeps every
 * frozen version byte for byte: the magnets stay what they were, and readers
 * on them go on being offered the newest.
 *
 * In order, so an interrupted move finishes on the next start: the versions
 * first, then the new state file, written whole or not at all, and the old one
 * last.
 */
async function adoptOneSiteHistory (legacy, one) {
  if (!legacy.finished) {
    await mkdir(legacy.target, { recursive: true })
    if (existsSync(legacyVersionsPath)) await rename(legacyVersionsPath, legacy.targetVersions)
    await writeAtomically(legacy.targetState, JSON.stringify({
      ...legacy.state,
      // The torrent's name, kept: a new name is a new magnet for the next
      // version, and that should be the operator's choice, not the move's.
      siteName: one?.series === legacy.series ? one.name : legacy.name,
      ...(oneSite && one?.series === legacy.series ? { layout: 'one-site' } : {}),
      versions: legacy.versions
    }, null, 2) + '\n')
  }
  await rm(legacyStatePath)
  console.log(`Moved the history of “${legacy.series}” (${legacy.versions.length} version` +
    `${legacy.versions.length === 1 ? '' : 's'}) into ${legacy.target}. This happens once.\n`)
}

/** Give every folder under `dir` to its owner to write in. */
async function writableFolders (dir) {
  await chmod(dir, 0o755)
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) await writableFolders(join(dir, entry.name))
  }
}

/** Write a file so that it is either the old one or the new one, never half. */
async function writeAtomically (path, contents) {
  const partial = `${path}.partial`
  await writeFile(partial, contents)
  await rename(partial, path)
}

/**
 * Refuse to go on under a key other than the one that signed a history.
 *
 * Its readers accept a successor only under the key their version declared. A
 * seeder started with another passphrase would publish versions nobody on the
 * old ones is ever offered, and say it was doing fine. At startup that stops
 * the seeder; for a folder that turns up while it runs, only that site is left
 * out, since the others are being served correctly.
 */
function refuseAnotherKey (key, where, { fatal = true } = {}) {
  if (!key || key === identity?.hex) return false
  const line = `${where} was signed by the key ${key.slice(0, 16)}…, and ` +
    (identity ? `this passphrase gives ${identity.hex.slice(0, 16)}….` : 'no passphrase is set.') +
    '\nPublishing under it would leave every reader of that site on the version ' +
    'they have, with nobody able to tell them about another. Start with the ' +
    'passphrase that signed it, or move its history aside if you mean to start over.'
  if (!fatal) {
    sayOnce(`key:${where}`, `Not published: ${line}\n`)
    return true
  }
  console.error(line)
  process.exit(1)
}

/**
 * The sites in the content directory: every folder holding an `index.html`.
 *
 * A folder's name is its site's series, so it has to be one: no spaces, at
 * most 64 bytes. Case is folded, which makes `Blog` and `blog` the same series;
 * two folders that are the same series are neither published, because signing
 * one as the next version of the other is the trap the series name exists to
 * prevent.
 */
async function siteFolders () {
  if (oneSite) {
    return [{ name: theOneSite.name, series: theOneSite.series, folder: contentPath, fixedName: true }]
  }

  // A folder named exactly what a history recorded as its site's name is that
  // site, whatever series its own name would make: an operator who moved a
  // one-site seeder by hand put it in a folder named after SPORE_SITE_NAME,
  // which need not be its series. Read as a series of its own, it would start
  // a new history and leave every reader of the old one behind.
  const histories = await historiesOnDisk()
  const ownHistory = new Set(histories.map(history => history.series))
  // Which folder is which site. A folder named after a series that has a
  // history is that series. Otherwise, a folder a history records it is
  // published from is that history's site; and before a history records one,
  // a folder named what it recorded as the site's name (SPORE_SITE_NAME, for a
  // seeder moved by hand) is too. Anything else is the series its name makes.
  // Names are compared without case, as series are.
  //
  // Two folders that come out as one site are neither published. Picking one
  // was tried, both ways round, and each way a plausible rename made the other
  // folder's content the next version of a site it had nothing to do with.
  const recordedFolder = new Map()
  const recordedName = new Map()
  const ambiguous = new Set()
  for (const history of histories) {
    if (history.folder) {
      const key = foldName(history.folder)
      if (recordedFolder.has(key) && recordedFolder.get(key) !== history.series) ambiguous.add(key)
      recordedFolder.set(key, history.series)
    } else if (history.name && seriesOfName(history.name) !== history.series) {
      recordedName.set(foldName(history.name), history.series)
    }
  }

  const found = new Map()
  const clashing = new Set()
  const entries = await readdir(contentPath, { withFileTypes: true })
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || skippedWhenWalking(entry.name)) continue
    const folder = join(contentPath, entry.name)
    if (!existsSync(join(folder, 'index.html'))) {
      sayOnce(`no-index:${entry.name}`,
        `Not a site: ${folder} has no index.html.\n`)
      continue
    }
    let own = null
    let problem = null
    try {
      own = normalizeSite(entry.name)
    } catch (err) {
      problem = err
    }
    const key = foldName(entry.name)
    let series
    if (own && ownHistory.has(own) && recordedFolder.has(key) && recordedFolder.get(key) !== own) {
      // Its own name is one site's series, and another site's history records
      // it as that site's folder. Either reading could be the wrong one.
      sayOnce(`two-ways:${entry.name}`, `Not published: “${entry.name}” is the series of ` +
        `one site and the recorded folder of “${recordedFolder.get(key)}”. Move aside the ` +
        'history that is not this folder\'s.\n')
      continue
    } else if (own && ownHistory.has(own)) {
      series = own
    } else if (ambiguous.has(key)) {
      sayOnce(`ambiguous:${entry.name}`, 'Not published: more than one history records ' +
        `“${entry.name}” as its folder. Move aside the one that is not this site's.\n`)
      continue
    } else if (recordedFolder.has(key) || recordedName.has(key)) {
      series = recordedFolder.get(key) ?? recordedName.get(key)
      if (series !== own) {
        sayOnce(`named:${entry.name}`, `${folder} is the site “${series}”, as its ` +
          'history records.\n')
      }
    } else if (problem) {
      sayOnce(`bad-name:${entry.name}`, `Not published: “${entry.name}” — ${problem.message}.\n`)
      continue
    } else {
      series = own
    }
    if (!historyFolderFor(series)) {
      sayOnce(`reserved:${entry.name}`, `Not published: “${entry.name}” is a name ` +
        'this seeder keeps for itself. Call the folder something else.\n')
      continue
    }
    if (blocked.has(series)) {
      sayOnce(`blocked:${entry.name}`, `Not published: “${entry.name}” has a history ` +
        'this seeder could not take up (said above). Starting another would leave ' +
        'its readers behind.\n')
      continue
    }
    const name = movedSiteName?.folder === folder ? movedSiteName.name : entry.name
    if (found.has(series)) clashing.add(series)
    else found.set(series, { name, series, folder })
  }

  clashingNow.clear()
  for (const series of clashing) {
    const folders = entries.filter(entry => {
      const key = foldName(entry.name)
      return seriesOfName(entry.name) === series ||
        recordedFolder.get(key) === series || recordedName.get(key) === series
    }).map(entry => entry.name)
    const history = histories.find(h => h.series === series)
    const from = history?.folder ?? (history ? history.name : null)
    found.delete(series)
    clashingNow.add(series)
    sayOnce(`clash:${series}`, 'Not published: more than one folder is the site ' +
      `“${series}” (${folders.join(', ')}). ` +
      (from
        ? `Its history is published from “${from}”: rename the other, and it is published as a site of its own.\n`
        : 'Rename the one that is not, and it is published as a site of its own.\n'))
  }
  if (unreadableHistory) {
    for (const [series, site] of found) {
      if (ownHistory.has(series)) continue
      found.delete(series)
      sayOnce(`unreadable-wait:${site.name}`, `Not published yet: “${site.name}” would ` +
        `start a history of its own while ${unreadableHistory} cannot be read, and it may ` +
        'be that site under another name. Repair that file and restart.\n')
    }
  }
  return [...found.values()]
}

/** A folder or site name as compared: without case, like a series. */
function foldName (name) {
  return String(name).normalize('NFC').toLowerCase()
}

/** The series a folder's own name makes, or null when it makes none. */
function seriesOfName (name) {
  try {
    return normalizeSite(name)
  } catch {
    return null
  }
}

/** Every history in the data directory, whether or not its folder is still here. */
/**
 * Put every history in the folder its series names, before anything reads them.
 *
 * A history moved by hand may land in a folder named after the site rather
 * than its series — `data/Blog/` for the series `blog`, which is what the
 * README's own wording invited. Read as-is it would be skipped, and the site's
 * folder would start a fresh history beside it, leaving every reader of the
 * old one behind with nothing logged as wrong. So it is renamed, which loses
 * nothing; and when it cannot be — unreadable, or the right folder is taken —
 * its series is blocked rather than started over.
 */
async function tidyHistories () {
  for (const entry of await readdir(dataPath, { withFileTypes: true })) {
    // Hidden folders are the operator's: a backup, a history moved aside.
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const path = join(dataPath, entry.name, 'versions.json')
    if (!existsSync(path)) continue
    let state
    try {
      state = JSON.parse(await readFile(path, 'utf8'))
    } catch (err) {
      // Only the folder a series names speaks for it; a damaged copy beside
      // it says nothing about the real one.
      const guess = seriesOfFolder(entry.name)
      if (guess && historyFolderFor(guess) === entry.name) blocked.add(guess)
      unreadableHistory = path
      console.error(`${path} cannot be read (${err.message}). Its site is not seeded, ` +
        'and not started over either: repair it.\n')
      continue
    }
    const proper = historyFolderFor(state.site)
    if (proper === entry.name) continue
    // Only the series' own name spelled another way — `Blog` for `blog` — or
    // the site's recorded name, which is what a folder moved by hand after
    // SPORE_SITE_NAME is called, is a misplaced history. Anything else (`blog.bak`, `blog-old`) is a copy the
    // operator put there, and is theirs: left alone, never seeded, and never
    // allowed to stand in the way of the real one.
    if (!proper ||
        (seriesOfFolder(entry.name) !== state.site &&
          foldName(entry.name) !== foldName(state.siteName ?? ''))) {
      console.log(`${join(dataPath, entry.name)} holds a copy of the history of ` +
        `“${state.site ?? ''}”; it is left alone and not seeded.\n`)
      continue
    }
    if (existsSync(join(dataPath, proper))) {
      console.error(`Both ${join(dataPath, entry.name)} and ${join(dataPath, proper)} ` +
        `hold a history of “${state.site}”. ${join(dataPath, proper)} is the one ` +
        'seeded; keep the one you mean there, and move the other aside.\n')
      continue
    }
    await rename(join(dataPath, entry.name), join(dataPath, proper))
    console.log(`Moved the history of “${state.site}” from ${join(dataPath, entry.name)} ` +
      `to ${join(dataPath, proper)}, the folder its series names.\n`)
  }
}

/** The series a history folder's name stands for, when it can be read as one. */
function seriesOfFolder (name) {
  try {
    return normalizeSite(decodeURIComponent(name))
  } catch {
    return null
  }
}

/** Every history in the data directory, whether or not its folder is still here. */
async function historiesOnDisk () {
  const found = []
  for (const entry of await readdir(dataPath, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const base = join(dataPath, entry.name)
    const path = join(base, 'versions.json')
    if (!existsSync(path)) continue
    let state
    try {
      state = JSON.parse(await readFile(path, 'utf8'))
    } catch {
      continue // said by tidyHistories, and blocked there
    }
    if (historyFolderFor(state.site) !== entry.name) continue // likewise
    if (blocked.has(state.site)) continue
    found.push({
      series: state.site,
      name: state.siteName ?? state.site,
      key: state.key ?? null,
      oneSite: state.layout === 'one-site',
      folder: state.folder ?? null,
      path,
      base,
      state
    })
  }
  return found
}

/**
 * The top-level folders of a history's newest version: what that site itself
 * published, as opposed to folders that turned up beside it since.
 */
async function foldersPublishedIn (state, base) {
  const versions = Array.isArray(state.versions) ? state.versions : []
  const newest = versions[versions.length - 1]
  if (!newest?.dir) return new Set()
  const dir = !isAbsolute(newest.dir)
    ? join(base, newest.dir)
    : existsSync(newest.dir) ? newest.dir : join(base, 'versions', basename(newest.dir))
  try {
    const root = join(dir, newest.name ?? await soleFolder(dir))
    return new Set((await readdir(root, { withFileTypes: true }))
      .filter(entry => entry.isDirectory()).map(entry => entry.name))
  } catch {
    return new Set()
  }
}

/** The one folder inside a version directory: the site, named as it was then. */
async function soleFolder (dir) {
  const inside = (await readdir(dir, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
  if (inside.length !== 1) throw new Error(`expected one folder in ${dir}, found ${inside.length}`)
  return inside[0].name
}

/* -------------------------------------------------------------------------- */
/* A site, and every version of it                                            */
/* -------------------------------------------------------------------------- */

class Site {
  /** @param {{name: string, series: string, folder: string|null}} found */
  constructor ({ name, series, folder, fixedName = false }) {
    this.name = name
    /** Named by the operator (the one-site layout's SPORE_SITE_NAME), not by its history. */
    this.fixedName = fixedName
    this.series = series
    /** Where it is edited; null once the folder is gone and only history is left. */
    this.folder = folder
    this.dataDir = join(dataPath, historyFolderFor(series))
    this.versionsDir = join(this.dataDir, 'versions')
    this.statePath = join(this.dataDir, 'versions.json')
    /** @type {{seq: number, infoHash: string, dir: string, name: string|null, createdAt: number}[]} */
    this.versions = []
    /** Watchers offering the newest record on older swarms; held so they live. */
    this.announcing = []
  }

  get newest () { return this.versions[this.versions.length - 1] }

  /** False when the history is under another key, and the site must be left out. */
  async load ({ fatal = true } = {}) {
    let state
    try {
      state = JSON.parse(await readFile(this.statePath, 'utf8'))
    } catch (err) {
      if (err.code === 'ENOENT') return true // no history yet: this run starts it
      // Unreadable is not absent. Starting over would write a one-version
      // history over the record of every version its readers are on.
      blocked.add(this.series)
      unreadableHistory = this.statePath
      sayOnce(`unreadable:${this.statePath}`, `Not published: ${this.statePath} cannot ` +
        `be read (${err.message}). Repair it; starting over would leave its readers behind.\n`)
      return false
    }
    if (refuseAnotherKey(state.key, this.statePath, { fatal })) return false
    // The torrent keeps the name it was published under. A folder renamed
    // only in case is the same site, and should not hand its readers a new
    // magnet with a new name for the same bytes.
    if (!this.fixedName && usableFolderName(state.siteName)) this.name = state.siteName
    this.flaggedOneSite = state.layout === 'one-site'
    this.recordedFolder = state.folder ?? null
    this.versions = (Array.isArray(state.versions) ? state.versions : []).map(version => ({
      ...version,
      // Relative to this site's folder. Older files recorded absolute paths,
      // which still work where they are; moved by hand, they are found under
      // this folder by their number.
      dir: !isAbsolute(version.dir)
        ? join(this.dataDir, version.dir)
        : existsSync(version.dir) ? version.dir : join(this.versionsDir, basename(version.dir)),
      name: version.name ?? null
    }))
    return true
  }

  async save () {
    await mkdir(this.dataDir, { recursive: true })
    await writeAtomically(this.statePath, JSON.stringify({
      site: this.series,
      siteName: this.name,
      // Served from the top of the content directory, read-only. Only such a
      // history may claim an index.html found there; see whichOneSite.
      ...(this.fixedName ? { layout: 'one-site' } : {}),
      // The folder it is published from, once it has one: from then on a
      // folder bearing its old name is not taken for it.
      ...(this.folder && !this.fixedName ? { folder: basename(this.folder) } : {}),
      key: identity?.hex ?? null,
      versions: this.versions.map(version => ({
        ...version, dir: relative(this.dataDir, version.dir).split(sep).join('/')
      }))
    }, null, 2) + '\n')
  }

  /** Re-seed everything this seeder published before, from its frozen copy. */
  async restore () {
    const alive = []
    for (const version of this.versions) {
      if (!existsSync(version.dir)) {
        console.error(`Version ${version.infoHash.slice(0, 8)} of “${this.name}” is in the ` +
          `state file but its files are gone (${version.dir}); dropping it.`)
        continue
      }
      let found
      try {
        found = await seedFrom(version.dir, version.name ?? await soleFolder(version.dir))
      } catch (err) {
        console.error(`Version ${version.infoHash.slice(0, 8)} of “${this.name}” cannot ` +
          `be seeded (${err.message}); dropping it.`)
        continue
      }
      const { torrent, ours } = found
      if (!ours) {
        // Two entries that hash the same. One torrent serves both, and the
        // history keeps the first.
        console.error(`Version ${version.infoHash.slice(0, 8)} holds the same bytes as a ` +
          'version already restored; keeping one of them.')
        continue
      }
      try {
        await verifyReadable(torrent)
      } catch (err) {
        console.error(`Version ${version.infoHash.slice(0, 8)} cannot be read from disk ` +
          `(${err.message}); dropping it.`)
        torrent.destroy()
        continue
      }
      if (torrent.infoHash !== version.infoHash) {
        // Content under a version directory is supposed to be frozen. If it is
        // not, this is no longer the version it claims to be, and seeding it
        // under the old magnet would serve different bytes at a verified address.
        console.error(`Version ${version.infoHash.slice(0, 8)} no longer hashes to itself ` +
          `(${version.dir} has been modified); dropping it.`)
        torrent.destroy()
        continue
      }
      seeding.set(torrent.infoHash, torrent)
      watchTrackerReplies(torrent)
      alive.push(version)
    }
    this.versions = alive
  }

  /**
   * Freeze the live folder as a new version, if it differs from the newest one.
   *
   * The copy is what gets seeded, never the folder itself. A magnet must keep
   * meaning the same bytes forever, and a folder somebody can edit cannot
   * promise that — the previous design re-hashed the live folder on every boot
   * and handed out a different magnet whenever anything had changed underneath it.
   */
  async publish ({ firstRun = false } = {}) {
    const seq = Date.now()
    const staging = join(this.versionsDir, String(seq))

    await mkdir(this.versionsDir, { recursive: true })
    await rm(staging, { recursive: true, force: true })

    // The directory is named after the site, and the torrent takes its name
    // from the directory. Overriding `name` instead looks equivalent and is
    // not: the torrent is built correctly, because create-torrent reads the
    // real files while hashing, but every read *after* that resolves to
    // `<parent>/<name>/…`, which does not exist. The seeder then reports itself
    // complete — the piece map is in memory — while serving nothing but ENOENT.
    // Peers fail the hash check and re-request forever, so upload climbs, the
    // logs look healthy, and the site never loads.
    try {
      await cp(this.folder, join(staging, this.name), {
        recursive: true,
        // The one-site layout's half-finished move, should one be in progress.
        filter: source => basename(source) !== MOVING
      })
      // `cp` keeps modes, and a torrent carries none. A folder that was
      // read-only where it is edited would make the copy one this seeder
      // cannot sign into, or remove when it turns out to be no new version.
      await writableFolders(staging)
      await this.declareIdentity(join(staging, this.name))
      await this.signContent(join(staging, this.name))
    } catch (err) {
      // A copy that failed partway is not a version. Left behind, a retry
      // every look would fill the disk with them.
      await rm(staging, { recursive: true, force: true })
      throw err
    }

    const { torrent, ours } = await seedFrom(staging, this.name)

    // Only what this call created may be destroyed. When the folder is
    // unchanged — the common case on every restart — `torrent` is the live seed
    // of the newest version, and throwing it away takes the site off the swarm.
    const release = () => { if (ours) torrent.destroy() }

    try {
      await verifyReadable(torrent)
    } catch (err) {
      // Refusing is the point. Announcing a torrent whose bytes cannot be read
      // is worse than publishing nothing: peers connect, fail, and retry.
      console.error(`Refusing to publish: the copy in ${staging} cannot be read ` +
        `back (${err.message}).`)
      release()
      await rm(staging, { recursive: true, force: true })
      return null
    }
    const newest = this.newest

    if (newest && torrent.infoHash === newest.infoHash) {
      // Same bytes. Mtimes move for all sorts of reasons that are not edits.
      release()
      await rm(staging, { recursive: true, force: true })
      return null
    }

    if (seeding.has(torrent.infoHash)) {
      // Reverted to an older version. It is already being seeded, and re-adding
      // it would be a duplicate; the history is what it is.
      console.log(`“${this.name}” now matches version ${torrent.infoHash.slice(0, 8)}, ` +
        'which is already being seeded. Nothing new to publish.')
      release()
      await rm(staging, { recursive: true, force: true })
      return null
    }

    seeding.set(torrent.infoHash, torrent)
    watchTrackerReplies(torrent)
    this.versions.push({ seq, infoHash: torrent.infoHash, dir: staging, name: this.name, createdAt: seq })
    await this.save()

    if (!firstRun) {
      console.log(`\n${new Date().toISOString().slice(0, 19)}Z  “${this.name}” changed — ` +
        `published ${torrent.infoHash}`)
      console.log(`  ${magnetFor(torrent)}`)
    }

    await this.refreshOffers()
    await this.prune()
    return torrent
  }

  /**
   * Put the key in the folder, so the site names its own author.
   *
   * A folder that already carries a `spore.pub` is left exactly as it is: the
   * operator may be re-seeding somebody else's site, or deliberately shipping a
   * key other than this one, and overwriting it would change who the site says
   * it belongs to without saying so.
   */
  async declareIdentity (dir) {
    if (!identity) return
    const target = join(dir, 'spore.pub')
    if (existsSync(target)) return
    await writeFile(target, formatSporePub(identity.hex, claimedName, this.series))
  }

  /**
   * Sign every file in the site, so that declaring a key stops being free.
   *
   * Without this, anyone can copy a `spore.pub` into a folder of their own text
   * and publish: the site declares a real key, a reader checking the
   * fingerprint against the real person's gets a match, and nothing anywhere
   * says otherwise. They still cannot sign a successor, so they cannot move
   * that person's readers, but they can put words under their name.
   *
   * `spore.sig` closes it. It lists every other file with the SHA-256 of its
   * bytes and signs the list, so altering, adding or removing anything breaks
   * verification. Paths are relative to the site root rather than to the
   * torrent, because the torrent's name is metadata and renaming a site should
   * not invalidate its signature.
   */
  async signContent (dir) {
    if (!identity) return

    const files = []
    const walk = async current => {
      for (const entry of await readdir(current, { withFileTypes: true })) {
        // Exactly what create-torrent skips while walking this same directory:
        // every hidden entry and every name on the junk list, directories
        // included. It does this whether or not it is asked to —
        // `filterJunkFiles` only reaches a list of files, never a path — so
        // hashing one of these here put a file in the signature that was never
        // in the torrent, and every reader was told the site had been altered.
        // Any directory that has been opened in the Finder has a `.DS_Store`.
        if (skippedWhenWalking(entry.name)) continue

        const full = join(current, entry.name)
        if (entry.isDirectory()) await walk(full)
        else if (entry.isFile()) {
          const path = relative(dir, full).split(sep).join('/')
          if (path === SIGNATURE_FILE) continue

          // A Blob over the file rather than its bytes, so `manifestEntries`
          // reads it a chunk at a time and a film is described without a film
          // ever being in memory.
          files.push({ path, bytes: await openAsBlob(full) })
        }
      }
    }
    await walk(dir)

    const entries = await manifestEntries(files)
    const contents = await signManifest(identity.privateKey, {
      key: identity.hex, site: this.series, entries
    })
    await writeFile(join(dir, SIGNATURE_FILE), contents)
  }

  /**
   * Offer the newest version to everyone still on an older one.
   *
   * This is the only reason old versions are kept. The record is a BEP 44
   * mutable item — the same bytes a DHT-capable client would resolve through
   * BEP 46 — and it reaches a browser over the wire because a browser cannot
   * speak UDP. It is salted with this site's series, so readers of one site
   * are never offered another.
   */
  async refreshOffers () {
    if (this.versions.length < 2) return
    if (!identity) {
      // Said once, where it matters: without a key there is nothing to sign an
      // offer with, so the old versions are seeded and permanently orphaned.
      console.log(`${this.versions.length - 1} older version` +
        `${this.versions.length === 2 ? '' : 's'} of “${this.name}” will never hear ` +
        'about the newest: no passphrase, so no key to sign an offer with.\n')
      return
    }

    const newest = this.newest
    const record = await signUpdate(
      identity.privateKey, identity.publicKey, newest.infoHash, newest.seq, saltFor(this.series))

    // Attachments are per wire and cannot be removed, so stale watchers on
    // older swarms are dropped and rebuilt rather than left offering a
    // superseded version alongside the current one.
    while (this.announcing.length > 0) this.announcing.pop()()

    for (const version of this.versions.slice(0, -1)) {
      const torrent = seeding.get(version.infoHash)
      if (!torrent) continue

      this.announcing.push(watchForUpdates(torrent, {
        publicKey: () => identity.publicKey,
        salt: () => saltFor(this.series),
        offer: () => record,
        currentInfoHash: () => torrent.infoHash,
        onUpdate: () => {}
      }))
    }

    console.log(`Offering ${newest.infoHash.slice(0, 8)} to readers of ` +
      `${this.announcing.length} older version${this.announcing.length === 1 ? '' : 's'}` +
      ` of “${this.name}”.\n`)
  }

  /** Old versions cost a full copy of the site each, so the history is bounded. */
  async prune () {
    while (this.versions.length > keepVersions) {
      const oldest = this.versions.shift()
      seeding.get(oldest.infoHash)?.destroy()
      seeding.delete(oldest.infoHash)
      await rm(oldest.dir, { recursive: true, force: true })
      console.log(`Stopped seeding version ${oldest.infoHash.slice(0, 8)} of “${this.name}” ` +
        `(keeping the newest ${keepVersions}).`)
    }
    await this.save()
  }

  report () {
    if (this.versions.length === 0) {
      console.log(`\n“${this.name}”: nothing published yet.\n`)
      return
    }
    const newest = seeding.get(this.newest.infoHash)
    console.log(`\nSeeding “${this.name}” — ${this.versions.length} version` +
      `${this.versions.length === 1 ? '' : 's'}, newest is ${newest.files.length} files, ` +
      `${format(newest.length)}`)
    if (this.series) console.log(`Site (series): ${this.series}`)
    if (!this.folder) {
      console.log('Its folder is gone, so nothing new is published; its history is ' +
        `seeded until ${this.dataDir} is deleted.`)
    }
    console.log(`\n  ${magnetFor(newest)}\n`)
    listFiles(newest)
    console.log('Open it with any Spore gate by putting that magnet in the fragment:')
    console.log(`  https://<your-gate>/#${magnetFor(newest)}\n`)

    if (this.versions.length > 1) {
      console.log('Still seeding, so readers on them can be offered the newest:')
      for (const version of this.versions.slice(0, -1)) {
        console.log(`  ${version.infoHash}  ${new Date(version.createdAt).toISOString().slice(0, 19)}`)
      }
      console.log()
    }

    if (!identity && this.versions.length > 1) {
      console.log('Nobody will be told about the newer versions: without a passphrase\n' +
        'there is no key to sign a successor with.\n')
    }
  }

  status () {
    const newest = this.newest
    return {
      site: this.series,
      name: this.name,
      // Whether its folder is still there to be published from.
      publishing: Boolean(this.folder) && existsSync(join(this.folder, 'index.html')),
      current: newest?.infoHash ?? null,
      magnetURI: newest ? magnetFor(seeding.get(newest.infoHash)) : null,
      // How many older swarms are being told about the newest version. Zero
      // with more than one version means readers on an old magnet are stranded.
      offering: this.announcing.length,
      versions: this.versions.map(version => {
        const torrent = seeding.get(version.infoHash)
        return {
          infoHash: version.infoHash,
          seq: version.seq,
          publishedAt: new Date(version.createdAt).toISOString(),
          complete: torrent ? torrent.progress === 1 && torrent.files.length > 0 : false,
          files: torrent?.files.length ?? 0,
          peers: torrent?.numPeers ?? 0
        }
      })
    }
  }
}

/**
 * Seed a version directory, saying whether this call is what created it.
 *
 * `client.seed` on bytes the client already holds does not fail. It warns — "A
 * torrent with the same id is already being seeded" — throws away the torrent
 * it was building, and hands the callback the *live* one instead:
 *
 *   const existingTorrent = await this.get(torrentBuf)
 *   if (existingTorrent) { torrent._destroy(); onseed(existingTorrent) }
 *
 * So the torrent that comes back may be one we are already serving, and every
 * refusal path here used to end in `torrent.destroy()`. That is how the newest
 * version of a site went dark in production: the seeder restarted, re-seeded
 * three versions from disk, hashed the live folder, found it identical to the
 * newest, said "nothing new to publish" — and destroyed the seed of the very
 * version whose magnet it had just printed. It kept announcing, kept the old
 * versions, and served nothing at the address anyone was given.
 *
 * `ours` is the thing that was missing: only the caller that made a torrent
 * may destroy it.
 */
function seedFrom (dir, name) {
  return new Promise((resolve_, reject) => {
    try {
      // No `name` option: see Site.publish. The name comes from the directory,
      // which is why the directory is named after the site.
      client.seed(join(dir, name), { announceList }, torrent => {
        resolve_({ torrent, ours: !seeding.has(torrent.infoHash) })
      })
    } catch (err) {
      reject(err)
    }
  })
}

/* -------------------------------------------------------------------------- */
/* Starting                                                                   */
/* -------------------------------------------------------------------------- */

// Here, below `class Site`, because a class is not hoisted: constructing one
// above its declaration is a ReferenceError at startup.
// Every check first, then the moves: a seeder that refuses must leave the
// folders exactly as it found them, or the operator who goes back to the
// previous image to get going again meets a layout it would misread.
await tidyHistories()
const legacy = await readOneSiteHistory()
if (existsSync(join(contentPath, 'index.html')) || existsSync(join(contentPath, MOVING))) {
  theOneSite = await whichOneSite(legacy)
  if (theOneSite) await gatherOneSite(theOneSite)
} else {
  theOneSite = await oneSiteMissingItsPage(legacy)
  if (theOneSite) oneSite = true
}
if (legacy) await adoptOneSiteHistory(legacy, theOneSite)

for (const found of await siteFolders()) sites.set(found.series, new Site(found))
// A history with no folder any more is still seeded: its magnets were given
// out, and readers on them can still be told about its newest version.
for (const kept of await historiesOnDisk()) {
  if (!sites.has(kept.series)) sites.set(kept.series, new Site({ ...kept, folder: null }))
}

if (sites.size === 0) {
  console.error(`No site in ${contentPath}. Put each site in a folder of its own, ` +
    `named after it —\n  ${join(contentPath, 'blog', 'index.html')}\n` +
    'or one site\'s files directly in it.')
  process.exit(1)
}

for (const site of [...sites.values()]) {
  if (!await site.load()) {
    sites.delete(site.series)
    continue
  }
  await site.restore()
  // Marks a one-site history as such, and unmarks one whose content has since
  // moved into a folder: a stale mark would let a stray index.html at the top
  // claim to be this site.
  if (((site.fixedName || site.folder) && site.fixedName !== Boolean(site.flaggedOneSite)) ||
      (site.folder && !site.fixedName && site.recordedFolder !== basename(site.folder))) {
    await site.save()
  }
  if (!site.folder && site.versions.length === 0) {
    // A history whose folder is gone and whose every version is gone with it:
    // nothing to serve, and nobody left to tell.
    console.log(`Nothing left of “${site.name}” in ${site.dataDir}; it is not seeded.\n`)
    sites.delete(site.series)
    continue
  }
  // Taken before publishing, so an edit made while the copy is being taken
  // is seen as an edit at the next look rather than folded into this one.
  let published = null
  try {
    if (site.folder && !existsSync(join(site.folder, 'index.html'))) {
      // Not a site any more, whatever is left in it: published, its readers
      // would be offered a version with no page to open.
      console.error(`${site.folder} has no index.html; nothing is published for ` +
        `“${site.name}” until it has one.\n`)
    } else if (site.folder) {
      signatures.set(site.series, await contentSignature(site.folder))
      published = await site.publish({ firstRun: true })
    }
  } catch (err) {
    // One site's unreadable file is that site's problem. The others are
    // served, this one reports itself incomplete, and the next look retries.
    signatures.delete(site.series)
    console.error(`Could not publish “${site.name}”: ${err.message}\n`)
  }
  // Offers are attached here, not only where a version is published. The
  // publish path returns early whenever the folder is unchanged — which is
  // every restart that is not also an edit, so the overwhelmingly common one —
  // and it used to take `refreshOffers` with it. The seeder then held every old
  // version and told nobody about the new one: a reader opening last week's
  // magnet was met by a peer that had the successor in memory and never
  // mentioned it.
  if (!published) await site.refreshOffers()
}

if ([...sites.values()].every(site => site.versions.length === 0)) {
  console.error('Nothing could be published. Are the folders empty?')
  process.exit(1)
}

report()
startStatusServer()
startHeartbeat()
startWatching()
startAnnouncing()
checkReachability()

process.on('SIGINT', () => {
  console.log('\nStopping.')
  client.destroy(() => process.exit(0))
})

/**
 * Read every file back before announcing it.
 *
 * `torrent.progress` is computed from the piece map WebTorrent built while
 * hashing, so a freshly seeded torrent reports itself complete whether or not
 * the bytes can still be found. That is not a hypothetical distinction: it hid
 * a mapping bug that made this seeder serve nothing at all while every
 * indicator, including its own health endpoint, said it was fine. A seeder
 * that cannot read its own files should refuse to claim it is serving them.
 */
async function verifyReadable (torrent) {
  for (const file of torrent.files) {
    await new Promise((resolve_, reject) => {
      const stream = file.createReadStream({ start: 0, end: 0 })
      stream.on('error', reject)
      stream.on('data', () => {})
      stream.on('end', resolve_)
    })
  }
}

function magnetFor (torrent) {
  return torrent.magnetURI
}

/**
 * Print what is actually being served, by name.
 *
 * The summary line above carries a file count, and a count is not enough. This
 * seeder once ran for hours announcing a magnet whose torrent had been
 * destroyed underneath it: the logs said “3 versions”, the heartbeat said no
 * peers, and the one number that gave it away — “newest is 0 files” — sat in
 * the middle of a sentence that otherwise read as healthy. Readers got “this
 * site could not be found” from a server that believed it was fine.
 *
 * A list is harder to misread than a count. An empty one is impossible to
 * misread, so it says so in as many words.
 */
function listFiles (torrent) {
  const strip = new RegExp(`^${torrent.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`)

  if (torrent.files.length === 0) {
    console.log('NOT SERVING ANYTHING. This version has no files — its magnet is\n' +
      'published and every reader who opens it will be told the site cannot be\n' +
      'found. Restart the seeder; if it persists, the version directory is gone.\n')
    return
  }

  console.log(`Serving ${torrent.files.length} file${torrent.files.length === 1 ? '' : 's'}:`)
  const width = Math.max(...torrent.files.map(file => strip[Symbol.replace](file.path, '').length))
  for (const file of torrent.files) {
    const path = strip[Symbol.replace](file.path, '')
    console.log(`  ${path.padEnd(width)}  ${format(file.length).padStart(8)}`)
  }
  console.log()
}

/* -------------------------------------------------------------------------- */
/* Saying what is going on                                                    */
/* -------------------------------------------------------------------------- */

function report () {
  for (const site of sites.values()) site.report()
  console.log(`Clock: ${new Date().toISOString()} (UTC — versions are numbered by it, ` +
    'so a server whose clock is genuinely wrong will number them wrong).')
  console.log('Leave this running. Ctrl+C stops seeding.\n')
}

/**
 * Keep announcing, or quietly stop being findable.
 *
 * A WebRTC tracker is a matchmaker, not a peer list. Announcing deposits a
 * batch of SDP offers; the tracker parks them and hands one to each peer that
 * turns up. They are consumed, and they expire. A seeder that announces once
 * and then waits for the tracker's suggested interval — 120 seconds, in
 * practice — runs its pool down and becomes impossible to introduce, while
 * staying connected and reporting itself perfectly healthy.
 *
 * Measured, not assumed: a seeder left alone was reachable at 5, 10 and 15
 * minutes and gave a 404 at 20, with uploads flatlining and every log line
 * still saying it was fine. That is the worst shape a failure can have.
 *
 * Announcing more often than the tracker asks is the point, so the floor is
 * 15s to keep this from being turned into something abusive.
 */
function startAnnouncing () {
  const announce = () => {
    for (const torrent of seeding.values()) {
      try {
        torrent.discovery?.tracker?.update()
      } catch (err) {
        // A tracker that will not take an announce is not fatal — the peers
        // already known stay connected — but it is why nobody new arrives.
        lastAnnounceError = err.message
      }
    }
    lastAnnounceAt = Date.now()
  }

  announce()
  setInterval(announce, announceSeconds * 1000).unref?.()
  console.log(`Re-announcing every ${announceSeconds}s, so the trackers keep ` +
    'offers to introduce readers with.\n')
}

/**
 * A tracker answering is the only evidence available that this seeder is
 * findable at all. Peer counts cannot tell "nobody wants it" from "nobody can
 * find it", which is the distinction that matters when a site goes quiet.
 */
function watchTrackerReplies (torrent) {
  try {
    torrent.discovery?.tracker?.on('update', () => { lastTrackerReplyAt = Date.now() })
  } catch {
    // Older or stubbed tracker clients simply do not report; the status
    // endpoint then says "unknown" rather than lying.
  }
}

function startHeartbeat () {
  // A terminal gets a line that rewrites itself; a log gets one complete line a
  // minute. `\r` with no newline never reaches `docker logs` at all, because
  // stdout to a pipe is buffered and Docker splits on newlines — a seeder under
  // compose used to have no observable heartbeat whatsoever.
  if (process.stdout.isTTY) {
    setInterval(() => process.stdout.write(`\r${heartbeat()}   `), 2000).unref?.()
  } else {
    setInterval(() => console.log(heartbeat()), 60_000).unref?.()
  }
}

function heartbeat () {
  const torrents = [...seeding.values()]
  const peers = torrents.reduce((n, t) => n + t.numPeers, 0)
  const uploaded = torrents.reduce((n, t) => n + t.uploaded, 0)
  const incomplete = torrents.filter(t => t.progress < 1).length
  // A torrent with no files is not incomplete, it is gone: `progress` on a
  // destroyed torrent still reads as finished, which is how this went unnoticed.
  const empty = torrents.filter(t => t.files.length === 0).length
  const files = torrents.reduce((n, t) => n + t.files.length, 0)
  const versions = [...sites.values()].reduce((n, site) => n + site.versions.length, 0)

  // Marked UTC, because it is. A container with no TZ logs in UTC while the
  // person reading the logs is somewhere else, and an unlabelled clock two
  // hours off their own reads as a broken server — which sends them looking
  // for a fault that is not there.
  return `${new Date().toISOString().slice(11, 19)}Z ` +
    (sites.size > 1 ? `${sites.size} sites  ` : '') +
    `${versions} version${versions === 1 ? '' : 's'}  ` +
    `${files} file${files === 1 ? '' : 's'}  ` +
    `${peers} peer${peers === 1 ? '' : 's'}  ↑ ${format(uploaded)}` +
    (empty ? `  NOT SERVING ${empty} — those magnets are published and answer nothing` : '') +
    (incomplete ? `  INCOMPLETE ${incomplete} — serving nothing for those` : '') +
    (trackersSilent() ? '  NO TRACKER REPLY — readers cannot be introduced' : '')
}

/** No tracker has answered for several announce cycles: nobody can find us. */
function trackersSilent () {
  if (!lastTrackerReplyAt) return Date.now() - startedAt > announceSeconds * 3000
  return Date.now() - lastTrackerReplyAt > announceSeconds * 3000
}

/**
 * What a monitor needs to tell the failure modes apart.
 *
 * `complete` false is the one worth alerting on: a version whose files no
 * longer verify is announced but cannot be served, which from the outside is
 * indistinguishable from being down.
 *
 * It used to be `progress === 1` alone, and a destroyed torrent reports exactly
 * that — finished, and holding nothing. So a seeder whose newest version had
 * been torn down under it answered this endpoint with `complete: true` while
 * every reader got "site could not be found". A file count cannot be faked that
 * way, so it is both reported and folded into `complete`.
 */
function status () {
  const torrents = [...seeding.values()]
  const list = [...sites.values()].map(site => site.status())
  return {
    // A seeder holding one site also answers as it always did, so a monitor
    // written for it keeps reading the same fields.
    ...(list.length === 1
      ? {
          site: list[0].site,
          name: list[0].name,
          current: list[0].current,
          magnetURI: list[0].magnetURI,
          offering: list[0].offering,
          versions: list[0].versions
        }
      : {}),
    key: identity?.hex ?? null,
    signed: Boolean(identity),
    // Every version of every site verifies, and every site being published
    // from a folder has one to serve.
    complete: torrents.every(t => t.progress === 1 && t.files.length > 0) &&
      [...sites.values()].every(site => !site.folder || site.versions.length > 0) &&
      blocked.size === 0,
    // Histories that exist and could not be taken up: see the log.
    ...(blocked.size > 0 ? { blocked: [...blocked] } : {}),
    files: torrents.reduce((n, t) => n + t.files.length, 0),
    peers: torrents.reduce((n, t) => n + t.numPeers, 0),
    uploaded: torrents.reduce((n, t) => n + t.uploaded, 0),
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    // Whether this seeder can still be *found*, which peer counts cannot say.
    lastAnnounceAt: lastAnnounceAt ? new Date(lastAnnounceAt).toISOString() : null,
    lastTrackerReplyAt: lastTrackerReplyAt ? new Date(lastTrackerReplyAt).toISOString() : null,
    trackerSilentSeconds: lastTrackerReplyAt
      ? Math.round((Date.now() - lastTrackerReplyAt) / 1000)
      : null,
    lastAnnounceError,
    sites: list
  }
}

function startStatusServer () {
  if (!statusPort) return
  if (!Number.isInteger(statusPort) || statusPort < 1 || statusPort > 65535) {
    console.error(`SPORE_STATUS_PORT must be a port number, not "${statusPort}"`)
    process.exit(2)
  }

  // Deliberately unauthenticated and read-only: it exposes nothing the magnet
  // does not already tell anyone, and requiring a secret to answer "are you
  // alive" is how health checks end up switched off. It does not report the
  // passphrase, and the public key is public.
  createServer((request, response) => {
    response.writeHead(200, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*'
    })
    response.end(JSON.stringify(status(), null, 2) + '\n')
  }).listen(statusPort, statusHost, () => {
    console.log(`Status on http://${statusHost}:${statusPort}/ — curl it to check this seeder.` +
      (statusHost === '127.0.0.1'
        // Worth saying here rather than leaving somebody to find it: a
        // published Docker port forwards to the container's own address, and
        // loopback inside the container is not that address. Under host
        // networking — what a seeder should be using anyway, since bridge
        // breaks WebRTC — this is the machine's own loopback and works.
        ? '\n  Loopback only, so a bridge network\'s port mapping will not reach it.' +
          '\n  Use host networking, or SPORE_STATUS_HOST=0.0.0.0.'
        : '\n  Reachable from the network, because SPORE_STATUS_HOST is not 127.0.0.1.'))
  })
}

/* -------------------------------------------------------------------------- */
/* Watching for edits                                                         */
/* -------------------------------------------------------------------------- */

/**
 * Poll a cheap signature of each tree rather than watching it.
 *
 * `fs.watch` fires several times for one save, differs across platforms, and
 * misses changes made by replacing a mount. Comparing sizes and mtimes costs a
 * `stat` per file every half minute and cannot be fooled into missing an edit
 * that a full re-hash would have caught — the re-hash still happens, this only
 * decides when to bother.
 *
 * The same pass looks for folders that were not there before: a new site is
 * published without a restart. A folder that has gone is left alone, and its
 * history is still seeded.
 */
function startWatching () {
  if (!watchSeconds) {
    return console.log('Not watching for edits (SPORE_WATCH_SECONDS=0).\n')
  }

  let busy = false
  const tick = async () => {
    if (busy) return
    busy = true
    try {
      if (!oneSite) await welcomeNewFolders()
      for (const site of sites.values()) {
        try {
          await look(site)
        } catch (err) {
          console.error(`Could not check “${site.name}” for changes:`, err.message)
        }
      }
    } catch (err) {
      console.error('Could not check the folders for changes:', err.message)
    } finally {
      busy = false
    }
  }

  setInterval(tick, watchSeconds * 1000).unref?.()
  console.log(`Watching ${contentPath} every ${watchSeconds}s; edits publish a new version` +
    (oneSite ? '.\n' : ', and a new folder is a new site.\n'))
}

/**
 * Publish a site's folder if it changed since it was last looked at.
 *
 * The signature is taken before the copy, never after: a folder still being
 * written — `cp -r` or `rsync` of a new site, `index.html` first — is then
 * published as far as it got and published again at the next look, rather
 * than published half and remembered as finished. A publish that fails
 * forgets the signature, so the next look tries again.
 */
async function look (site) {
  if (!site.folder) return
  if (clashingNow.has(site.series)) return // said by siteFolders: nothing published
  const gone = `gone:${site.series}:${site.folder}`
  if (!existsSync(join(site.folder, 'index.html'))) {
    sayOnce(gone, `${site.folder} is gone or has no index.html: nothing new is ` +
      `published for “${site.name}”, and what it already published is still seeded.\n`)
    return
  }
  said.delete(gone)
  const now = await contentSignature(site.folder)
  if (signatures.get(site.series) === now) return
  signatures.set(site.series, now)
  try {
    // Nothing published and nothing to serve: a copy that could not be read
    // back. Not remembered, so it is tried again.
    if (!await site.publish() && site.versions.length === 0) signatures.delete(site.series)
  } catch (err) {
    signatures.delete(site.series)
    throw err
  }
}

/**
 * Take in the folders that have appeared since the last look.
 *
 * Only registered here; `look` publishes them, the same way as an edit, so a
 * folder caught halfway through being copied in is finished at the next look.
 * One that cannot be taken in is left out of the list and tried again.
 */
async function welcomeNewFolders () {
  for (const found of await siteFolders()) {
    const known = sites.get(found.series)
    if (known) {
      // A folder put back after it had gone: publishing resumes from it, and
      // what it holds now is looked at like any edit.
      // Or renamed in case while running: the same site, in a new place.
      if (!known.folder ||
          (known.folder !== found.folder && !existsSync(join(known.folder, 'index.html')))) {
        known.folder = found.folder
        signatures.delete(found.series)
        // Recorded now, not at its next edit: until then a folder bearing its
        // old name would still be taken for it.
        await known.save()
        console.log(`“${known.name}” is in ${found.folder}; edits to it publish again.\n`)
      }
      continue
    }
    const site = new Site(found)
    try {
      if (!await site.load({ fatal: false })) continue
      await site.restore()
    } catch (err) {
      console.error(`Could not take in ${found.folder}: ${err.message}`)
      continue
    }
    sites.set(found.series, site)
    console.log(`\nA new folder: ${found.folder}, the site “${site.name}”.\n`)
  }
}

async function contentSignature (dir) {
  const parts = []

  const walk = async current => {
    const entries = await readdir(current, { withFileTypes: true })
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile()) {
        const info = await stat(full)
        parts.push(`${relative(dir, full)}\0${info.size}\0${info.mtimeMs}`)
      }
    }
  }

  await walk(dir)
  return createHash('sha256').update(parts.join('\n')).digest('hex')
}

function format (bytes) {
  const units = ['B', 'kB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++ }
  return `${value < 10 && unit > 0 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}

/**
 * Give a tree to one user, skipping the work when it already belongs to them.
 *
 * The check matters: `data/` grows a full copy of the site per version, and
 * walking all of it on every start to set ownership it already has would be a
 * silly thing to do to somebody keeping ten versions of a large site.
 */
async function chownRecursive (dir, uid, gid) {
  const info = await stat(dir)
  if (info.uid === uid && info.gid === gid) return

  await chown(dir, uid, gid)
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) await chownRecursive(full, uid, gid)
    else await chown(full, uid, gid).catch(() => {})
  }
}

/* -------------------------------------------------------------------------- */
/* Whether anyone can actually connect                                        */
/* -------------------------------------------------------------------------- */

/**
 * Say, at startup, whether this host's NAT allows WebRTC at all.
 *
 * A browser peer cannot dial anyone: a tracker introduces two peers and they
 * hole-punch. That works when the NAT gives a connection the same external port
 * whatever it is talking to. A NAT that picks a fresh port per destination — a
 * symmetric one — makes the address learned from a STUN server true only for
 * the STUN server, so every introduction ends in a connection that never opens.
 *
 * `network_mode: bridge` produces exactly that, because Docker's masquerade
 * allocates per flow. This seeder shipped with it. On a public VPS, announcing
 * happily, trackers replying within seconds, every version complete and
 * verified, it sat for eighteen minutes with zero peers and zero bytes uploaded
 * while readers were told the site could not be found. Nothing in its output
 * was wrong; the one thing that mattered was not in its output at all.
 *
 * Two STUN servers, and compare the port. It is the standard test, it costs one
 * UDP exchange, and it turns a silent misconfiguration into a line that names
 * the fix.
 */
async function checkReachability () {
  const ask = url => new Promise(resolve => {
    let pc
    try {
      // From the polyfill, not a global: Node has no WebRTC of its own, which
      // is the whole reason node-datachannel is a dependency here.
      pc = new wrtc.RTCPeerConnection({ iceServers: [{ urls: url }] })
    } catch {
      return resolve(null) // no WebRTC here at all; the seeder will say so louder
    }
    const seen = []
    pc.onicecandidate = event => { if (event.candidate) seen.push(event.candidate.candidate) }
    try {
      pc.createDataChannel('probe')
      pc.createOffer().then(offer => pc.setLocalDescription(offer)).catch(() => {})
    } catch { /* fall through to the timeout */ }
    setTimeout(() => {
      const reflexive = seen.find(candidate => candidate.includes('srflx'))
      try { pc.close() } catch { /* already gone */ }
      resolve(reflexive ? reflexive.split(' ').slice(4, 6).join(':') : null)
    }, 9000)
  })

  const [first, second] = await Promise.all([
    ask('stun:stun.l.google.com:19302'),
    ask('stun:global.stun.twilio.com:3478')
  ])

  if (!first || !second) {
    console.log('\nCannot tell whether readers can reach this seeder: no STUN server\n' +
      'answered. If it stays at 0 peers with the trackers replying, that is why.\n')
    return
  }

  const [address, port] = first.split(':')
  if (port === second.split(':')[1]) {
    console.log(`\nReachable at ${address}: readers introduced by a tracker can ` +
      'open a connection.\n')
    return
  }

  console.log(`\nNOBODY CAN CONNECT TO THIS SEEDER. The NAT in front of it gives every
destination a different port (${port} to one STUN server, ${second.split(':')[1]} to
another), so the address it advertises is true only for the server that told it.
Trackers will keep introducing readers and every connection will fail.

Under Docker this is \`network_mode: bridge\`. Use \`network_mode: host\`, which
needs no ports forwarded — WebRTC connects outbound — and gives this container
the machine's own address instead of one behind a masquerade.\n`)
}
