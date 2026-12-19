/**
 * Per-site script permission.
 *
 * Sites run with `script-src 'none'` until the reader says otherwise, one
 * infohash at a time. The decision is taken here, in the gate, and enforced in
 * `sw.js`, which is the only code that can set response headers. This module is
 * the bridge between the two: it owns the stored answer and replies when the
 * worker asks.
 *
 * Keying by infohash — not by name or by tracker — means a permission follows
 * exactly the bytes it was granted to. There is no way to swap the content
 * under a permission that has already been given.
 */

const STORAGE_KEY = 'spore.scripts-allowed'

/** @returns {Set<string>} infohashes the user has enabled scripts for */
function load () {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]')
    return new Set(Array.isArray(stored) ? stored : [])
  } catch {
    return new Set() // unreadable storage must not mean "allow"
  }
}

function save (allowed) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([...allowed]))
  } catch {
    // Private mode, quota, whatever: the in-memory decision still stands for
    // this session and the safe default returns on reload.
  }
}

export function scriptsAllowed (infoHash) {
  return load().has(infoHash)
}

/**
 * Persist the decision. Nothing has to be pushed to the worker: it asks on
 * every request, so the next fetch of the site already sees this.
 */
export function setScriptsAllowed (infoHash, allowed) {
  const set = load()
  if (allowed) set.add(infoHash)
  else set.delete(infoHash)
  save(set)
  // Only a site with scripts on can ask for another torrent, so the reads it
  // was granted go when its scripts do. See spec/apps.md.
  if (!allowed) forgetReads(infoHash)
}

/* -------------------------------------------------------------------------- */
/* Reading other torrents (spec/apps.md)                                       */
/* -------------------------------------------------------------------------- */

const READS_KEY = 'spore.reads-allowed'
const INFOHASH = /^[0-9a-f]{40}$/

/** @returns {Record<string, string[]>} site infohash → torrents it may read */
function loadReads () {
  try {
    const stored = JSON.parse(localStorage.getItem(READS_KEY) ?? '{}')
    return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {}
  } catch {
    return {} // unreadable storage must not mean "allow"
  }
}

function saveReads (reads) {
  try {
    localStorage.setItem(READS_KEY, JSON.stringify(reads))
  } catch {}
}

/**
 * Whether the site `site` may read the files of torrent `other`. Only while
 * its scripts are on: a grant is never worth more than the permission it was
 * asked under, whatever else cleared that permission.
 */
export function readAllowed (site, other) {
  if (!INFOHASH.test(site) || !INFOHASH.test(other)) return false
  if (!scriptsAllowed(site)) return false
  const granted = loadReads()[site]
  return Array.isArray(granted) && granted.includes(other)
}

export function allowRead (site, other) {
  if (!INFOHASH.test(site) || !INFOHASH.test(other)) return
  const reads = loadReads()
  const granted = Array.isArray(reads[site]) ? reads[site] : []
  if (!granted.includes(other)) reads[site] = [...granted, other]
  saveReads(reads)
}

export function forgetReads (site) {
  const reads = loadReads()
  if (site in reads) {
    delete reads[site]
    saveReads(reads)
  }
  const trackers = loadTrackers()
  if (site in trackers) {
    delete trackers[site]
    saveTrackers(trackers)
  }
}

/*
 * The trackers a torrent's magnet named, which the reader agreed the gate may
 * announce to on that site's behalf: `{ "<A>": { "<B>": ["wss://…"] } }`. They
 * see the reader's IP, so each one is asked about, and kept with the grant.
 */

const TRACKERS_KEY = 'spore.read-trackers'

function loadTrackers () {
  try {
    const stored = JSON.parse(localStorage.getItem(TRACKERS_KEY) ?? '{}')
    return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {}
  } catch {
    return {}
  }
}

function saveTrackers (trackers) {
  try {
    localStorage.setItem(TRACKERS_KEY, JSON.stringify(trackers))
  } catch {}
}

/** The trackers the reader let `site` have the gate use for torrent `other`. */
export function trackersAllowed (site, other) {
  if (!readAllowed(site, other)) return []
  const list = loadTrackers()[site]?.[other]
  return Array.isArray(list) ? list.filter(url => typeof url === 'string') : []
}

export function allowTrackers (site, other, urls) {
  if (!INFOHASH.test(site) || !INFOHASH.test(other) || urls.length === 0) return
  const trackers = loadTrackers()
  const forSite = trackers[site] && typeof trackers[site] === 'object' ? trackers[site] : {}
  const known = Array.isArray(forSite[other]) ? forSite[other] : []
  forSite[other] = [...new Set([...known, ...urls])]
  trackers[site] = forSite
  saveTrackers(trackers)
}

/** Answer the worker's policy questions. */
export function servePolicyQueries () {
  if (!navigator.serviceWorker) return

  navigator.serviceWorker.addEventListener('message', event => {
    if (event.data?.type === 'spore/policy-query') {
      event.ports[0]?.postMessage({ scripts: scriptsAllowed(event.data.infoHash) })
    }
    if (event.data?.type === 'spore/grant-query') {
      event.ports[0]?.postMessage({ read: readAllowed(event.data.site, event.data.infoHash) })
    }
  })

  // A container that only ever gets `addEventListener` keeps its message queue
  // dormant. Without this the worker's questions are delivered to nobody, it
  // times out, and a site the reader enabled quietly loses its scripts.
  navigator.serviceWorker.startMessages()
}
