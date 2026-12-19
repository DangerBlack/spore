/**
 * Everything that is a policy decision rather than logic.
 * Nothing here may name a specific host for the gate itself: the bundle must
 * behave identically from any mirror.
 */

/**
 * Browsers can only reach WebRTC peers, which means `wss://` trackers. These
 * are the WebTorrent defaults; they are the one unavoidable piece of shared
 * infrastructure in the MVP, so keep them visible rather than buried.
 */
export const DEFAULT_TRACKERS = [
  'wss://tracker.openwebtorrent.com',
  'wss://tracker.webtorrent.dev'
]

// Dropped: wss://tracker.btorrent.xyz. It is in WebTorrent's default list but
// refuses connections (ECONNREFUSED), so every publish shipped a tracker that
// could only produce a console error and a slower start.

/** Path prefix the service worker answers on, relative to the gate's scope. */
export const TORRENT_PATH = 'webtorrent'

/**
 * Show each site on an origin of its own: `<infohash>.<content>`.
 *
 * Off, and it must stay off unless the mirror really runs what it needs: a
 * wildcard DNS record and a wildcard certificate for `*.<content>`, and a host
 * that serves this bundle's own files there and nothing else. A plain static
 * host — GitHub Pages without a domain of your own — cannot, and a gate that
 * turns this on without them shows no site at all.
 *
 * The one exception to "nothing here names a host", and deliberately: this is
 * the mirror operator describing their own infrastructure, which no bundle can
 * guess. Turning it on also means adding `<scheme>//*.<content>` to
 * `frame-src` in the policy at the top of index.html.
 *
 * What it buys, and why it is worth the trouble where it can be had: a site
 * whose scripts the reader enables no longer shares an origin with Spore, so it
 * cannot reach what Spore stores for other sites. See
 * spec/second-origin-isolation.md.
 *
 * The content domain must be a different registrable domain from the gate's —
 * `spore-content.example`, not `content.spore.example`. Under the gate's own,
 * a site could set cookies the gate receives, and Chromium may run it in the
 * gate's process; the gate refuses that configuration outright. Better still,
 * put the content domain on the Public Suffix List, as github.io is: otherwise
 * all sites share one registrable domain between themselves, and two of them
 * with scripts on can use cookies to recognise the same reader.
 *
 * @type {null | { gate: string, content: string }}
 *   `gate` is this gate's own origin, e.g. `https://spore.example`;
 *   `content` the domain sites live under, e.g. `spore-content.example`.
 */
export const CONTENT_ISOLATION = null

/**
 * How long to wait for a torrent's metadata, expressed as two clocks.
 *
 * A single deadline was wrong, and wrong in a way that made live sites look
 * dead. A browser cannot dial a peer: it meets whoever a tracker introduces it
 * to, by brokering WebRTC offers between whoever happens to be announcing at
 * the same moment. So a reader can spend the entire budget connected to a peer
 * that has nothing — another reader who has also just arrived, most easily —
 * while the seeder sits there perfectly healthy, waiting to be introduced on a
 * later announce that never gets a chance to happen. Observed exactly that way:
 * one useless peer, thirty seconds, "This site could not be found", and the
 * seeder's own log showing it up the whole time.
 *
 * So: QUIET is how long to tolerate nothing new happening before asking the
 * trackers for a different set of peers, and DEADLINE caps the whole attempt.
 * A swarm that has produced no peer at all is still abandoned early — that is
 * the ordinary shape of a site nobody is seeding, and making its 404 slow to
 * arrive helps no one.
 */
export const METADATA_QUIET_MS = 15_000
export const METADATA_DEADLINE_MS = 60_000

/**
 * How long to wait when nobody has answered at all.
 *
 * Deliberately the same as the old single timeout, so the ordinary "nobody is
 * seeding this" case reports just as promptly as it always did. Only a swarm
 * that has produced at least one peer earns the longer deadline, because only
 * then is there something to be introduced to.
 */
export const METADATA_SILENT_MS = 30_000

/**
 * The version of `sw.js` this bundle expects to be talking to. Bump both
 * together. A worker from an older release keeps serving after the page has
 * been updated, and the symptom is that everything reports healthy while
 * nothing renders — so Diagnostics compares them and flags a mismatch.
 */
export const EXPECTED_WORKER_VERSION = '2026-12-19.1'

/**
 * Which build of the gate this is.
 *
 * There is no build step here on purpose, so nothing stamps a version into the
 * bundle: this is bumped by hand when a release goes out. It exists because
 * "am I running the current gate?" was unanswerable, and a reader whose browser
 * had cached an older one had no way to tell — they would report a bug that had
 * been fixed, and be right that it was still happening to them.
 *
 * Diagnostics compares this against the copy deployed at the origin the page
 * came from, which turns that question into one line.
 */
export const GATE_VERSION = '2026-09-27.3'

/**
 * The largest site a reader downloads whole just by opening it.
 *
 * Up to this, opening a site fetches all of it, as it always has: every reader
 * becomes a complete copy, which is what makes a site outlive its publisher's
 * tab. Above it, a reader fetches only what they read — the page, its images,
 * the pages they follow — so a large site, an archive or a wiki split into
 * many files, costs what is looked at rather than what exists. Such a reader
 * seeds only the pieces they have, so a large site still needs somebody
 * holding all of it: its publisher, a seeder, or a reader who keeps it.
 *
 * It is also as much as checking a signature fetches unasked. Checking means
 * hashing every file the signature covers, and hashing means downloading; a
 * site fetched as it is read must not be pulled down whole in the background
 * to fill in a chip saying who wrote the page. Above this a signed site reads
 * as unverified, with the size said out loud, until the reader has all of it —
 * by keeping it, for one.
 */
export const WHOLE_SITE_BYTES = 50_000_000

/**
 * The largest site this gate will fetch whole, to keep it, where the torrent
 * being fetched is held in memory until it is written to IndexedDB.
 *
 * WebTorrent keeps a torrent's pieces in the browser's private file system
 * (OPFS) where it can, and in memory where it cannot — Safari before 26 and
 * Firefox before 111, both inside Spore's supported range. There, keeping a
 * site of several gigabytes would run the tab out of memory before the first
 * byte was stored. A judgment rather than a measurement: well inside what a
 * phone gives one tab, and far above any site that opens whole anyway.
 */
export const KEEP_IN_MEMORY_BYTES = 500_000_000

/**
 * How long keeping waits with no new piece before it gives up. Keeping fetches
 * a whole torrent; a swarm whose last seeder left would otherwise hold it, and
 * every keep or forget of that torrent behind it, for as long as the tab is
 * open. Long enough for a slow peer to come back with the next piece.
 */
export const KEEP_STALL_MS = 3 * 60_000

/**
 * What a .zip may be.
 *
 * There is no limit on how large a published site may be, and there must not
 * be: this is a BitTorrent client, people will put films in it, and the folder
 * and file-picker paths have never had one — WebTorrent reads a `File` from
 * disk in pieces and never holds it whole.
 *
 * An archive is only different in the one way that matters: **bytes that get
 * decompressed have to be held, bytes that get copied do not.** An entry stored
 * without compression — which is what video, audio and already-compressed
 * images are — is handed to the swarm as a slice of the original file and never
 * enters memory, so nothing here constrains it. Only what actually inflates is
 * counted, and only because it has nowhere to live but RAM.
 *
 * `ZIP_MAX_EXPANSION` is the bomb guard, and it is the ratio rather than a size
 * because that is what a bomb is: 42 kilobytes claiming to be a terabyte. Real
 * text compresses by tens, pathological-but-honest text by hundreds; a bomb is
 * six figures or more.
 *
 * All three are still guesses. They should come from measuring a mid-range
 * phone, which has not been done.
 */
export const ZIP_MAX_INFLATED_BYTES = 256_000_000
export const ZIP_MAX_EXPANSION = 2_000
export const ZIP_MAX_ENTRIES = 2_000
