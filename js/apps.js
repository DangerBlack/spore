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
import { allowRead, readAllowed, scriptsAllowed } from './policy.js'
import { SiteNotFound, openTorrent } from './swarm.js'

/** Enough for an album and then some; a paged listing is for later. */
export const MAX_LISTED_FILES = 5000

/** Sites the reader has said no to in this tab: they are not asked again. */
const refused = new Set()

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
  const other = parsed.infoHash
  // The reader is asked about one named torrent, and the grant is stored
  // against it; a base32 hash cannot be named until after joining.
  if (!other) return no('Ask with a magnet carrying a hex infohash, or with the infohash itself.')
  if (other === site) return no('A site already reads its own files.')

  if (!readAllowed(site, other)) {
    if (refused.has(site)) return no('The reader said no.')
    // confirm() blocks the gate, so the questions a site sends in a burst come
    // one after another, and once the reader says no the rest are refused.
    if (!confirm(question(siteName, other, nameIn(parsed.magnetURI)))) {
      refused.add(site)
      return no('The reader said no.')
    }
    allowRead(site, other)
  }

  // Joined through the gate's own trackers, never the site's: a `tr=` or `ws=`
  // in the site's magnet would have Spore connect wherever the site likes, with
  // the reader's IP and whatever the site wrote into the address, and on later
  // requests the reader is not even asked.
  let torrent
  try {
    torrent = await openTorrent(magnetFor(other))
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

/**
 * Where the asking site reaches a file of the other torrent: on its own
 * origin, which is the gate's or, with isolation on, its own.
 */
function fileURL (site, other, path, scope) {
  const at = `${TORRENT_PATH}/${other}/${encodePath(path)}`
  return isolation ? new URL(`/${at}`, contentOrigin(site)).href : new URL(at, scope).href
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

function question (siteName, other, claimed) {
  const what = claimed ? `${other}\n(it calls itself “${oneLine(claimed)}”)` : other
  return `Let “${oneLine(siteName)}” open another torrent?

It asks to read:
${what}

Spore will join that torrent's swarm, through Spore's own trackers. Its peers
and those trackers see your IP address, and what you download is shared on, as
with any torrent.

The site will be able to read every file in it. To take this back, turn the
site's scripts off.`
}
