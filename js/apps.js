/**
 * A site asking to read another torrent — see spec/apps.md.
 *
 * The site sends `{ spore: 'app/open', magnet }` with a MessagePort, to the
 * gate (shared origin) or to its relay, which passes it on (isolation on).
 * Whoever received it has already decided which site is asking, from the frame
 * or from the origin. This module asks the reader, records the answer, joins
 * the torrent and replies on the port.
 *
 * What the reader is asked is the whole of the consent: from then on the site
 * reads the torrent's files through the worker like its own, under the grant
 * the worker (shared origin) or the gate's relay (isolation on) checks on every
 * request.
 */

import { TORRENT_PATH } from './config.js'
import { contentOrigin, encodePath, isolation } from './isolation.js'
import { InvalidSiteRef, magnetFor, parseSiteRef } from './magnet.js'
import { allowRead, allowTrackers, readAllowed, scriptsAllowed, trackersAllowed } from './policy.js'
import { SiteNotFound, openTorrent } from './swarm.js'

/** Enough for an album and then some; a paged listing is for later. */
export const MAX_LISTED_FILES = 5000

/** Sites the reader has said no to in this tab: they are not asked again. */
const refused = new Set()

/** Trackers said no to in this tab, as `site other url`: not asked again. */
const declinedTrackers = new Set()

/** At most this many of a magnet's trackers are offered to the reader. */
const MAX_TRACKERS = 8

/**
 * @param {object} request
 * @param {string} request.site      infohash of the asking site, established by the caller
 * @param {string} request.siteName  how to name it to the reader
 * @param {unknown} request.magnet   what the site asked for, unchecked
 * @param {MessagePort} request.port where the answer goes
 * @param {string} request.scope     the gate worker's scope, for URLs on the shared origin
 */
export async function answerOpen ({ site, siteName, magnet, port, scope }) {
  const reply = answer => { try { port.postMessage(answer) } catch {} }
  const no = reason => reply({ ok: false, reason })

  // Only a site with scripts on can ask at all; its grants go when they do.
  if (!scriptsAllowed(site)) return no('Only a site with scripts on can ask.')

  let parsed
  try {
    parsed = parseSiteRef(typeof magnet === 'string' ? magnet : '')
  } catch (err) {
    return no(err instanceof InvalidSiteRef ? err.message : 'That is not a magnet link or an infohash.')
  }
  // The reader is asked about one named torrent, and the grant is stored
  // against it, in hex. A base32 infohash (archive.org's magnets, say) is the
  // same 20 bytes written differently.
  const other = parsed.infoHash ?? base32InfoHash(parsed.magnetURI)
  if (!other) return no('That magnet has no infohash Spore can read.')
  if (other === site) return no('A site already reads its own files.')

  // The magnet's own trackers are where its seeders announce, so the reader
  // can have them. But each one sees the reader's IP, and its address is
  // whatever the site wrote, so each is asked about by name, and a tracker
  // not agreed to is never called.
  const offered = trackersIn(parsed.magnetURI)

  if (!readAllowed(site, other)) {
    if (refused.has(site)) return no('The reader said no.')
    // confirm() blocks the gate, so the questions a site sends in a burst come
    // one after another, and once the reader says no the rest are refused.
    if (!confirm(question(siteName, other, nameIn(parsed.magnetURI), offered))) {
      refused.add(site)
      return no('The reader said no.')
    }
    allowRead(site, other)
    allowTrackers(site, other, offered)
  } else {
    const agreed = trackersAllowed(site, other)
    const fresh = offered.filter(url => !agreed.includes(url) && !declinedTrackers.has(`${site} ${other} ${url}`))
    if (fresh.length > 0) {
      // Already granted; only the new trackers are in question. A no keeps
      // the grant and opens the torrent without them.
      if (confirm(trackerQuestion(siteName, other, fresh))) allowTrackers(site, other, fresh)
      else for (const url of fresh) declinedTrackers.add(`${site} ${other} ${url}`)
    }
  }

  // Built by the gate: its own trackers, and of the site's only those agreed
  // to. Nothing else the site put in its magnet (web seeds, peer addresses,
  // a torrent file's URL) is passed on.
  const agreed = trackersAllowed(site, other).filter(url => offered.includes(url))
  const magnetURI = [magnetFor(other), ...agreed.map(url => `tr=${encodeURIComponent(url)}`)].join('&')

  let torrent
  try {
    torrent = await openTorrent(magnetURI)
  } catch (err) {
    return no(err instanceof SiteNotFound ? 'No peer answered for that torrent.' : `It could not be opened: ${err.message}`)
  }

  const files = torrent.files.slice(0, MAX_LISTED_FILES).map(file => {
    const path = file.path.replace(/\\/g, '/')
    return { path, length: file.length, url: fileURL(site, other, path, scope) }
  })
  reply({
    ok: true,
    infoHash: other,
    name: torrent.name ?? other,
    files,
    truncated: torrent.files.length > files.length
  })
}

/** The infohash of a magnet carrying it in base32 (RFC 4648), as hex; or null. */
function base32InfoHash (magnetURI) {
  const value = /[?&]xt=urn:btih:([a-z2-7]{32})(?:&|$)/i.exec(magnetURI)?.[1]
  if (!value) return null
  let bits = ''
  for (const c of value.toUpperCase()) bits += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')
  return bits.match(/.{4}/g).map(nibble => parseInt(nibble, 2).toString(16)).join('')
}

/**
 * Where the asking site reaches a file of the other torrent: on its own
 * origin, which is the gate's or, with isolation on, its own.
 */
function fileURL (site, other, path, scope) {
  const at = `${TORRENT_PATH}/${other}/${encodePath(path)}`
  return isolation ? new URL(`/${at}`, contentOrigin(site)).href : new URL(at, scope).href
}

/**
 * The trackers a magnet names that a browser can reach: `ws://` and `wss://`.
 * A browser cannot use HTTP or UDP trackers, so those are not offered at all.
 */
function trackersIn (magnetURI) {
  const urls = []
  for (const [, value] of magnetURI.matchAll(/[?&]tr=([^&]+)/gi)) {
    let url
    try {
      url = new URL(decodeURIComponent(value))
    } catch {
      continue
    }
    if (url.protocol !== 'wss:' && url.protocol !== 'ws:') continue
    if (url.username || url.password) continue
    if (!urls.includes(url.href)) urls.push(url.href)
  }
  return urls.slice(0, MAX_TRACKERS)
}

/** The `dn=` a magnet carries, if any: the torrent's own claim about itself. */
function nameIn (magnetURI) {
  try {
    return new URLSearchParams(magnetURI.slice(magnetURI.indexOf('?') + 1)).get('dn')
  } catch {
    return null
  }
}

/**
 * A name someone else chose, made fit for one line of the gate's own text: a
 * newline in it could otherwise pass for a line of the question.
 */
function oneLine (text) {
  return String(text).replace(/\s+/g, ' ').trim().slice(0, 120)
}

function question (siteName, other, claimed, trackers) {
  const what = claimed ? `${other}\n(it calls itself “${oneLine(claimed)}”)` : other
  const through = trackers.length === 0
    ? "through Spore's own trackers"
    : `through Spore's own trackers and the ones its magnet names:\n${trackers.map(t => `  • ${oneLine(t)}`).join('\n')}\n`
  return `Let “${oneLine(siteName)}” open another torrent?

It asks to read:
${what}

Spore will join that torrent's swarm, ${through}. Its peers and those trackers
see your IP address, and what you download is shared on, as with any torrent.

The site will be able to read every file in it. To take this back, turn the
site's scripts off.`
}

function trackerQuestion (siteName, other, trackers) {
  return `“${oneLine(siteName)}” asks Spore to also use these trackers for
${other}, which you already let it read:

${trackers.map(t => `  • ${oneLine(t)}`).join('\n')}

Each of them would see your IP address. If you say no, Spore opens the torrent
with its own trackers only.`
}
