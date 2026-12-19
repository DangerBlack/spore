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

import { DEFAULT_TRACKERS, TORRENT_PATH } from './config.js'
import { contentOrigin, encodePath, isolation } from './isolation.js'
import { InvalidSiteRef, base32ToHex, magnetFor, parseSiteRef } from './magnet.js'
import { allowRead, allowTrackers, readAllowed, scriptsAllowed, trackersAllowed } from './policy.js'
import { restoreOne } from './keep.js'
import { SiteNotFound, getClient, openTorrent } from './swarm.js'

/** Enough for an album and then some; a paged listing is for later. */
export const MAX_LISTED_FILES = 5000

/** At most this many of a magnet's trackers are offered to the reader. */
const MAX_TRACKERS = 8

/** Longer than this, a tracker address is not offered: the reader must be able to read all of it. */
const MAX_TRACKER_LENGTH = 200

/** Sites with a question on screen: one at a time each, the rest are told so. */
const asking = new Set()

/**
 * Which sites hold each torrent through a grant (infohash → sites), and which
 * of those torrents this module added to the client. One it added is closed
 * when no site holds it any more and the gate does not use it itself.
 */
const holders = new Map()
const addedHere = new Map() // infohash → the torrent instance this module added

/** Spore's own trackers, as URL parsing writes them, so a magnet's copy of one is not offered as the magnet's. */
const OWN_TRACKERS = new Set(DEFAULT_TRACKERS.map(t => { try { return new URL(t).href } catch { return t } }))

/**
 * @param {object} request
 * @param {string} request.site      infohash of the asking site, established by the caller
 * @param {string} request.siteName  how to name it to the reader
 * @param {unknown} request.magnet   what the site asked for, unchecked
 * @param {MessagePort} request.port where the answer goes
 * @param {string} request.scope     the gate worker's scope, for URLs on the shared origin
 * @param {(question: object) => Promise<'allow'|'deny'|'stop'>} request.ask
 *   shows the reader the gate's own question, outside the frame, without
 *   blocking the gate: the worker must still be answered while it is open.
 * @param {(infoHash: string) => boolean} request.inUse
 *   whether the gate itself uses a torrent, which is then never closed here;
 *   synchronous, so nothing can start using it between the check and the close
 */
export async function answerOpen ({ site, siteName, magnet, port, scope, ask, inUse }) {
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
  const other = parsed.infoHash ?? base32ToHex(/[?&]xt=urn:btih:([^&]+)/i.exec(parsed.magnetURI)?.[1] ?? '')
  if (!other) return no('That magnet has no infohash Spore can read.')
  if (other === site) return no('A site already reads its own files.')

  // The magnet's own trackers are where its seeders announce, so the reader
  // can have them. But each one sees the reader's IP, and its address is
  // whatever the site wrote, so each is asked about by its full address, and a
  // tracker not agreed to is never called.
  // A torrent already running keeps the trackers it was added with: Spore can
  // add none to it. Trackers it lacks are not offered, because they would
  // never be called; once it ends (an open nobody answers is closed), they are.
  const running = await getClient().get(other)
  const offered = trackersIn(parsed.magnetURI)
    .filter(url => !running || (running.announce ?? []).includes(url))
  const granted = readAllowed(site, other)
  const fresh = granted ? offered.filter(url => !trackersAllowed(site, other).includes(url)) : offered

  // Asked every time something is not agreed to yet: a no is not remembered,
  // because asking again must stay possible. A site that will not stop is
  // held to one question at a time, and "Stop this site asking" ends it.
  if (!granted || fresh.length > 0) {
    if (asking.has(site)) return no('Spore is already asking the reader something for this site. Ask again when it is answered.')
    asking.add(site)
    reply({ pending: true })
    let answer
    try {
      answer = await ask({
        site,
        ...(granted ? trackerQuestion(siteName, other, fresh) : question(siteName, other, nameIn(parsed.magnetURI), offered))
      })
    } finally {
      asking.delete(site)
    }
    // The answer may come long after: the site's scripts may be off by now.
    if (!scriptsAllowed(site)) return no('The site\'s scripts were turned off.')
    if (answer === 'stop') return no('The reader stopped this site from asking.')
    if (!granted) {
      if (answer !== 'allow') return no('The reader said no to that torrent.')
      allowRead(site, other)
      allowTrackers(site, other, offered)
    } else if (answer === 'allow') {
      allowTrackers(site, other, fresh)
    }
    // Already granted and the trackers refused: opened without them.
  }

  // Built by the gate: its own trackers, and of the site's only those agreed
  // to. Nothing else the site put in its magnet (web seeds, peer addresses,
  // a torrent file's URL) is passed on.
  const agreed = trackersAllowed(site, other).filter(url => offered.includes(url))
  const magnetURI = [magnetFor(other), ...agreed.map(url => `tr=${encodeURIComponent(url)}`)].join('&')

  // Held from before the first wait, so a revocation meanwhile finds it.
  hold(site, other)
  let torrent
  try {
    // A torrent kept on this device comes back from disk first, as the gate
    // does for a site: it must open with nobody seeding, and must not be
    // taken for one this module added.
    await restoreOne(getClient(), other)
    const before = await getClient().get(other)
    torrent = await openTorrent(magnetURI, joined => { if (!before) addedHere.set(other, joined) })
  } catch (err) {
    await release(site, other, inUse)
    if (!readAllowed(site, other)) return no('The permission to read it was taken back.')
    return no(err instanceof SiteNotFound ? 'No peer answered for that torrent.' : `It could not be opened: ${err.message}`)
  }
  // Taken back while it was joining: let go of it, and say so.
  if (!readAllowed(site, other)) {
    await release(site, other, inUse)
    return no('The permission to read it was taken back.')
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

function hold (site, other) {
  if (!holders.has(other)) holders.set(other, new Set())
  holders.get(other).add(site)
}

/** `site` no longer holds `other`: closed if nobody else does and the gate does not use it. */
async function release (site, other, inUse) {
  const sites = holders.get(other)
  sites?.delete(site)
  if (sites?.size) return
  holders.delete(other)
  const mine = addedHere.get(other)
  if (!mine) return
  const torrent = await getClient().get(other)
  // The one this module added, still: one closed meanwhile, and another added
  // since under the same infohash by someone else, are not ours to close.
  if (torrent !== mine || mine.destroyed) {
    if (addedHere.get(other) === mine) addedHere.delete(other)
    return
  }
  // Checked after the last wait, with none between it and the destroy:
  // something may have started using the torrent meanwhile.
  if (holders.has(other) || inUse(other)) return
  addedHere.delete(other)
  torrent.destroy()
}

/**
 * The site's scripts went off, and its grants with them: let go of every
 * torrent it holds, so the trackers the reader agreed to for it stop hearing
 * from this tab.
 *
 * @param {string} site
 * @param {(infoHash: string) => boolean} inUse  whether the gate itself still uses a torrent; synchronous
 */
export async function forgetSite (site, inUse) {
  for (const [other, sites] of [...holders]) {
    if (sites.has(site)) await release(site, other, inUse)
  }
}

/**
 * Scripts were turned off in another tab of this gate: the grants there are
 * gone here too, being in shared storage, but this tab's torrents are its own
 * to let go of.
 */
export async function forgetRevoked (inUse) {
  // By grant, not by the scripts switch alone: a tab frozen while scripts went
  // off and on again elsewhere sees them on, but the grants were erased.
  for (const [other, sites] of [...holders]) {
    for (const site of [...sites]) {
      if (!readAllowed(site, other)) await release(site, other, inUse)
    }
  }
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
 * The trackers a magnet names that this gate can reach: `wss://`, and `ws://`
 * on a plain-http gate.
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
    // ws:// only where the gate itself is plain http (a local one): from an
    // https gate the browser refuses it as mixed content, and asking about a
    // tracker that will never be called is no consent at all.
    if (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && location.protocol === 'http:')) continue
    if (url.username || url.password || url.href.length > MAX_TRACKER_LENGTH) continue
    if (OWN_TRACKERS.has(url.href)) continue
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
  // Format characters (bidi overrides among them) and quotation marks out: a
  // name must not be able to close the gate's quote and speak in its voice.
  return String(text)
    .replace(/[\p{Cf}“”„‟«»"]/gu, '')
    .replace(/\s+/g, ' ').trim().slice(0, 120)
}

/**
 * A question for the gate's dialog. Tracker addresses are listed whole: what
 * the reader agrees to is exactly what will be called.
 */
function question (siteName, other, claimed, trackers) {
  return {
    title: `Let “${oneLine(siteName)}” open another torrent?`,
    paragraphs: [
      `It asks to read the torrent ${other}` + (claimed ? `, which calls itself “${oneLine(claimed)}”.` : '.'),
      trackers.length === 0
        ? "Spore will join that torrent's swarm through its own trackers."
        : "Spore will join that torrent's swarm through its own trackers and these, which its magnet names:",
    ],
    trackers,
    after: [
      'Its peers and those trackers see your IP address, and what you download is shared on, as with any torrent.',
      "The site will be able to read every file in it. To take this back, turn the site's scripts off."
    ],
    allow: 'Let it read'
  }
}

function trackerQuestion (siteName, other, trackers) {
  return {
    title: `Let “${oneLine(siteName)}” use more trackers?`,
    paragraphs: [`It already reads the torrent ${other}, and asks Spore to also announce it to:`],
    trackers,
    after: ['Each of them would see your IP address. If you say no, Spore opens the torrent with its own trackers only.'],
    allow: 'Use them'
  }
}
