/*
 * Mycelium — a music player that is itself a Spore site.
 *
 * It holds no music. Each album is a torrent of its own, published by anyone,
 * and Mycelium asks Spore to read it (spec/apps.md in the Spore repository):
 *
 *   parent.postMessage({ spore: 'app/open', magnet }, '*', [port])
 *
 * and, to have an album stay on this device and play with nobody seeding it,
 * `app/keep` (and `app/forget` to undo it): Spore asks the reader each time.
 *
 * Spore answers `{ pending: true }` at once when it has to ask the reader, then
 * joins the torrent and answers on the port with its files and a URL for each,
 * which an <audio> element can play and seek.
 *
 * Things a Spore site has to live with, and that this file works around:
 *  - No <form> submits: sites run in a sandbox without allow-forms. Buttons
 *    and the Enter key are handled directly.
 *  - Nothing outside the torrents: no fonts, images or requests from the web.
 *  - Text from torrents (names, paths) is somebody else's: it only ever goes
 *    into textContent, never into HTML.
 */

'use strict'

const STORAGE_KEY = 'mycelium.library'
const SHUFFLE_KEY = 'mycelium.shuffle'
const LIBRARY_FORMAT = 1
const MAX_IMPORT = 1000
const AUDIO = /\.(mp3|m4a|aac|ogg|oga|opus|flac|wav|webm)$/i
const IMAGE = /\.(jpe?g|png|webp|gif)$/i
const COVER_NAMES = /^(cover|folder|front|album|art)\.[a-z]+$/i
const OPEN_TIMEOUT_MS = 180_000

const $ = id => document.getElementById(id)

// Getting this far means scripts run.
$('scripts-off').remove()
$('app').hidden = false

/* -------------------------------------------------------------------------- */
/* Talking to Spore                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Ask the gate for a torrent. Resolves with `{ infoHash, name, files }`, each
 * file `{ path, length, url }`; rejects with the gate's reason.
 */
function sporeOpen (magnet) {
  return sporeAsk('app/open', magnet)
}

/** `app/open`, `app/keep` or `app/forget`: the same conversation with Spore. */
function sporeAsk (kind, magnet) {
  if (window.parent === window) {
    return Promise.reject(new Error('Mycelium has to be opened through a Spore gate.'))
  }
  return new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel()
    const timer = setTimeout(() => {
      port1.close()
      reject(new Error('Spore did not answer. Is anyone seeding this album?'))
    }, OPEN_TIMEOUT_MS)
    port1.onmessage = ({ data }) => {
      // Spore says it is asking the reader; the answer comes later.
      // No deadline while the reader decides: Spore answers once they have,
      // and joining after that ends within about a minute.
      if (data && data.pending) {
        clearTimeout(timer)
        return say('Spore is asking you in its own dialog…')
      }
      clearTimeout(timer)
      port1.close()
      if (data && data.ok) resolve(data)
      else reject(new Error((data && data.reason) || 'Spore refused.'))
    }
    window.parent.postMessage({ spore: kind, magnet }, '*', [port2])
  })
}

/* -------------------------------------------------------------------------- */
/* Library: what was added, kept in this site's storage                       */
/* -------------------------------------------------------------------------- */

function loadLibrary () {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]')
    return Array.isArray(stored) ? stored.filter(e => e && typeof e.infoHash === 'string') : []
  } catch {
    return []
  }
}

const NOT_SAVED = 'Your library could not be saved in this browser: it will be gone after a reload.'

/** Store the library; false, and nothing said, when this browser refuses. */
function saveLibrary () {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(library))
    return true
  } catch {
    return false
  }
}

let library = loadLibrary()

/** Torrents opened in this visit: infoHash → albums found in them. */
const opened = new Map()

/* -------------------------------------------------------------------------- */
/* From a file list to albums                                                 */
/* -------------------------------------------------------------------------- */

const naturally = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

/**
 * One album per folder that holds audio. A torrent of one album gives one; a
 * whole discography gives one per folder.
 */
function albumsIn (torrent) {
  const folders = new Map()
  for (const file of torrent.files) {
    const cut = file.path.lastIndexOf('/')
    const folder = cut === -1 ? '' : file.path.slice(0, cut)
    const name = file.path.slice(cut + 1)
    if (!folders.has(folder)) folders.set(folder, { audio: [], images: [] })
    if (AUDIO.test(name)) folders.get(folder).audio.push({ ...file, name })
    else if (IMAGE.test(name)) folders.get(folder).images.push({ ...file, name })
  }

  const albums = []
  for (const [folder, { audio, images }] of folders) {
    if (audio.length === 0) continue
    audio.sort((a, b) => naturally.compare(a.name, b.name))
    const cover = images.find(i => COVER_NAMES.test(i.name)) || images[0] || null
    const title = folder ? folder.split('/').pop() : torrent.name
    albums.push({
      id: `${torrent.infoHash}/${folder}`,
      infoHash: torrent.infoHash,
      title,
      cover: cover ? cover.url : null,
      tracks: audio.map((file, index) => ({
        title: trackTitle(file.name),
        number: index + 1,
        url: file.url,
        path: file.path,
        length: file.length,
        album: title
      })),
      artist: '',
      year: ''
    })
  }
  return albums.sort((a, b) => naturally.compare(a.title, b.title))
}

/** "03 - Some Song.mp3" → "Some Song". */
function trackTitle (name) {
  return name.replace(/\.[^.]+$/, '').replace(/^\s*\d{1,3}\s*[-._)\]]?\s*/, '').trim() || name
}

/* -------------------------------------------------------------------------- */
/* Screens                                                                    */
/* -------------------------------------------------------------------------- */

let shownAlbum = null

function renderLibrary () {
  refreshExport()
  const list = $('library')
  list.replaceChildren()
  $('library-empty').hidden = library.length > 0

  for (const entry of library) {
    const albums = opened.get(entry.infoHash)
    const rows = albums && albums.length ? albums.map(a => ({ label: a.title, album: a })) : [{ label: entry.name, album: null }]
    for (const row of rows) {
      const item = document.createElement('li')
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'library-item'
      if (shownAlbum && row.album && shownAlbum.id === row.album.id) button.classList.add('current')
      if (queue && row.album && queue.album.id === row.album.id) button.classList.add('playing')
      button.append(coverElement(row.album && row.album.cover, 'cover cover--tiny'))
      const text = document.createElement('span')
      text.className = 'library-text'
      const title = document.createElement('span')
      title.className = 'library-title'
      title.textContent = row.label
      const sub = document.createElement('span')
      sub.className = 'library-sub'
      sub.textContent = [
        row.album ? [row.album.artist, `${row.album.tracks.length} tracks`].filter(Boolean).join(' · ') : 'Click to connect',
        entry.kept ? 'on this device' : ''
      ].filter(Boolean).join(' · ')
      text.append(title, sub)
      button.append(text)
      button.addEventListener('click', () => row.album ? showAlbum(row.album) : connect(entry))
      button.addEventListener('contextmenu', event => {
        event.preventDefault()
        openMenu(entry, event.clientX, event.clientY)
      })
      const more = document.createElement('button')
      more.type = 'button'
      more.className = 'library-more'
      more.title = 'More'
      more.setAttribute('aria-label', `More for ${row.label}`)
      more.setAttribute('aria-haspopup', 'menu')
      more.textContent = '⋯'
      more.addEventListener('click', event => {
        event.stopPropagation()
        const box = more.getBoundingClientRect()
        openMenu(entry, box.left, box.bottom + 4)
      })
      item.className = 'library-row'
      item.append(button, more)
      list.append(item)
    }
  }
}

function coverElement (url, className) {
  const box = document.createElement('div')
  box.className = className
  setCover(box, url)
  return box
}

function setCover (box, url) {
  box.replaceChildren()
  if (url) {
    const img = document.createElement('img')
    img.alt = ''
    img.src = url
    box.append(img)
  } else {
    box.textContent = '♪'
  }
}

function showView (id) {
  for (const view of ['welcome', 'album-view', 'library-file']) $(view).hidden = view !== id
}

function showAlbum (album) {
  shownAlbum = album
  showView('album-view')
  // Only the album looked at: each tag read fetches a piece from the swarm.
  if (!album.tagged) readTags([album])
  $('album-title').textContent = album.title
  const bytes = album.tracks.reduce((sum, t) => sum + t.length, 0)
  $('album-detail').textContent = [album.artist, album.year, `${album.tracks.length} tracks`, size(bytes)]
    .filter(Boolean).join(' · ')
  setCover($('album-cover'), album.cover)
  tintFrom(album.cover)

  const list = $('tracks')
  list.replaceChildren()
  album.tracks.forEach((track, index) => {
    const item = document.createElement('li')
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'track'
    button.dataset.url = track.url
    const number = document.createElement('span')
    number.className = 'track-number'
    const digits = document.createElement('span')
    digits.className = 'digits'
    digits.textContent = String(track.number)
    const bars = document.createElement('span')
    bars.className = 'eq'
    bars.append(document.createElement('i'), document.createElement('i'), document.createElement('i'))
    number.append(digits, bars)
    const title = document.createElement('span')
    title.className = 'track-title'
    title.textContent = track.title
    if (track.artist && track.artist !== album.artist) {
      const artist = document.createElement('span')
      artist.className = 'track-artist'
      artist.textContent = track.artist
      title.append(artist)
    }
    const length = document.createElement('span')
    length.className = 'track-size'
    length.textContent = size(track.length)
    button.append(number, title, length)
    button.addEventListener('click', () => play(album, index, true))
    item.append(button)
    list.append(item)
  })
  markPlaying()
  playingState()
  renderLibrary()
}

/**
 * Colour the top of the page after the cover, as music players do. The cover
 * is served from this site's own origin, so a canvas can read it.
 */
function tintFrom (url) {
  const main = $('main')
  main.style.removeProperty('--tint')
  if (!url) return
  const img = new Image()
  img.onload = () => {
    try {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 8
      const g = canvas.getContext('2d')
      g.drawImage(img, 0, 0, 8, 8)
      const px = g.getImageData(0, 0, 8, 8).data
      let r = 0; let gr = 0; let b = 0
      for (let i = 0; i < px.length; i += 4) { r += px[i]; gr += px[i + 1]; b += px[i + 2] }
      const n = px.length / 4
      if (shownAlbum && shownAlbum.cover === url) main.style.setProperty('--tint', `${Math.round(r / n)} ${Math.round(gr / n)} ${Math.round(b / n)}`)
    } catch {}
  }
  img.src = url
}

function say (text) {
  $('status').replaceChildren(text)
}

function size (bytes) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/* -------------------------------------------------------------------------- */
/* Adding and connecting                                                      */
/* -------------------------------------------------------------------------- */

async function add () {
  const magnet = $('add-magnet').value.trim()
  if (!magnet) return
  $('add-button').disabled = true
  say('Asking Spore… looking for peers can take up to a minute.')
  try {
    const torrent = await sporeOpen(magnet)
    const albums = albumsIn(torrent)
    if (albums.length === 0) {
      if (await importFromTorrent(torrent)) {
        $('add-magnet').value = ''
        return
      }
      say(noMusic(torrent))
      return
    }
    let saved = true
    if (!library.some(e => e.infoHash === torrent.infoHash)) {
      library.push({ infoHash: torrent.infoHash, magnet: magnetFor(torrent, magnet), name: torrent.name, added: Date.now(), kept: Boolean(torrent.kept) })
      saved = saveLibrary()
    } else {
      noteKept(torrent.infoHash, torrent.kept)
    }
    opened.set(torrent.infoHash, albums)
    $('add-magnet').value = ''
    say((albums.length === 1 ? `Added “${albums[0].title}”.` : `Added ${albums.length} albums.`) + (saved ? '' : ` ${NOT_SAVED}`))
    showAlbum(albums[0])
  } catch (err) {
    say(err.message)
  } finally {
    $('add-button').disabled = false
  }
}

/** Join a saved album's swarm: only when the listener picks it. */
async function connect (entry) {
  say(`Connecting to “${entry.name}”…`)
  try {
    const torrent = await sporeOpen(entry.magnet)
    // Removed while Spore was asking: leave it removed.
    if (!library.includes(entry)) return say('')
    const albums = albumsIn(torrent)
    if (albums.length === 0) {
      // Not an album after all: a shared library is imported in its place;
      // anything else stays listed, to be removed, and says why.
      if (await importFromTorrent(torrent)) {
        library = library.filter(e => e !== entry)
        saveLibrary()
        return renderLibrary()
      }
      return say(noMusic(torrent))
    }
    if (torrent.infoHash !== entry.infoHash) {
      // The magnet named one torrent and Spore opened another (an imported
      // magnet can be written to read both ways): file it under what opened.
      const twin = library.find(e => e.infoHash === torrent.infoHash)
      library = library.filter(e => e !== entry)
      if (!twin) library.push({ ...entry, infoHash: torrent.infoHash, magnet: magnetFor(torrent, entry.magnet) })
    } else {
      entry.magnet = magnetFor(torrent, entry.magnet) // older entries, kept as typed
      entry.kept = Boolean(torrent.kept)
    }
    saveLibrary()
    opened.set(torrent.infoHash, albums)
    say('')
    showAlbum(albums[0])
  } catch (err) {
    say(err.message)
  }
}

function removeShown () {
  if (shownAlbum) removeEntry(shownAlbum.infoHash)
}

/** Take a torrent, and every album in it, out of the library. */
function removeEntry (infoHash) {
  library = library.filter(e => e.infoHash !== infoHash)
  saveLibrary()
  opened.delete(infoHash)
  if (shownAlbum && shownAlbum.infoHash === infoHash) {
    shownAlbum = null
    showView('welcome')
  }
  say('Removed from your library. Spore still remembers it may be read; turn scripts off to forget that.')
  renderLibrary()
}

/* -------------------------------------------------------------------------- */
/* Keeping an album on this device                                            */
/* -------------------------------------------------------------------------- */

/** What Spore last said about whether an album is kept. */
function noteKept (infoHash, kept) {
  const entry = library.find(e => e.infoHash === infoHash)
  if (!entry || entry.kept === Boolean(kept)) return
  entry.kept = Boolean(kept)
  saveLibrary()
  renderLibrary()
}

/**
 * Ask Spore to keep an album on this device, so it plays with nobody seeding
 * it, or to forget it. Spore asks the reader either way; keeping needs the
 * album open, so it is opened first.
 */
async function setKept (entry, keep) {
  try {
    // Both need the album open, and readable: a grant taken back since it was
    // kept (scripts off and on) is asked for again by opening it.
    if (!opened.has(entry.infoHash)) {
      await connect(entry)
      if (!opened.has(entry.infoHash)) return // connect said why
    }
    say(keep ? 'Asking Spore to keep it on this device…' : 'Asking Spore to forget it…')
    const wasKept = Boolean(entry.kept)
    const answer = await sporeAsk(keep ? 'app/keep' : 'app/forget', entry.magnet)
    if (!keep && wasKept) {
      // Spore may close a forgotten album, which played from this device: its
      // tracks' addresses go with it. Clicking it in the library opens it
      // again, from the swarm.
      if (queue && queue.album.infoHash === answer.infoHash) {
        audio.pause()
        audio.removeAttribute('src')
        queue = null
        $('now-title').textContent = 'Nothing playing'
        $('now-album').textContent = ''
        setCover($('now-cover'), null)
      }
      opened.delete(answer.infoHash)
      if (shownAlbum && shownAlbum.infoHash === answer.infoHash) {
        shownAlbum = null
        showView('welcome')
      }
    }
    noteKept(answer.infoHash, answer.kept)
    say(answer.kept
      ? 'Kept on this device: it plays with nobody seeding it, and Spore seeds it whenever it runs.'
      : 'No longer kept on this device.')
  } catch (err) {
    say(err.message)
  }
}

/* -------------------------------------------------------------------------- */
/* The album menu: right click, or the ⋯ beside each album                    */
/* -------------------------------------------------------------------------- */

let menuEntry = null

function openMenu (entry, x, y) {
  menuEntry = entry
  $('menu-keep').textContent = entry.kept ? 'Forget from this device' : 'Keep on this device'
  const menu = $('album-menu')
  menu.hidden = false
  // Kept inside the window, whichever corner the click was near.
  const { width, height } = menu.getBoundingClientRect()
  menu.style.left = `${Math.max(4, Math.min(x, innerWidth - width - 4))}px`
  menu.style.top = `${Math.max(4, Math.min(y, innerHeight - height - 4))}px`
  $('menu-copy').focus()
}

function closeMenu () {
  $('album-menu').hidden = true
  menuEntry = null
}

/* -------------------------------------------------------------------------- */
/* Tags: titles, artists and covers from the mp3s themselves                  */
/* -------------------------------------------------------------------------- */

/**
 * Read the tags of each album's mp3s, one file at a time, and redraw. Only the
 * front of each file is fetched, and a whole tag only until one holds a cover,
 * and only when the folder has no image of its own.
 */
async function readTags (albums) {
  for (const album of albums) {
    if (album.tagged) continue
    album.tagged = true
    const tags = []
    let picture = Boolean(album.cover)
    for (const track of album.tracks) {
      if (!/\.mp3$/i.test(track.path)) { tags.push(null); continue }
      try {
        const tag = await Tags.read(track.url, { cover: !picture })
        if (tag && tag.picture) picture = true
        tags.push(tag)
      } catch {
        tags.push(null)
      }
    }
    applyTags(album, tags)
    // A torrent of one album is listed by what its tags call it from now on.
    const entry = library.find(e => e.infoHash === album.infoHash)
    if (entry && (opened.get(album.infoHash) || []).length === 1 && tags.some(Boolean)) {
      entry.name = [album.artist, album.title].filter(Boolean).join(' — ')
      saveLibrary()
    }
    if (shownAlbum === album) showAlbum(album)
    else renderLibrary()
    if (queue && queue.album === album) {
      const track = current()
      $('now-title').textContent = track.title
      $('now-album').textContent = [track.artist || album.artist, album.title].filter(Boolean).join(' — ')
      setCover($('now-cover'), album.cover)
    }
  }
}

function applyTags (album, tags) {
  const one = key => {
    const values = new Set(tags.map(t => t && t[key]).filter(Boolean))
    return values.size === 1 ? [...values][0] : ''
  }
  album.tracks.forEach((track, i) => {
    const tag = tags[i]
    if (!tag) return
    if (tag.title) track.title = tag.title
    if (tag.artist) track.artist = tag.artist
    track.tagNumber = tag.track
    track.disc = tag.disc || 1
  })
  album.artist = one('artist')
  album.year = one('year')
  if (one('album')) album.title = one('album')
  const picture = tags.find(t => t && t.picture)
  if (picture && !album.cover) album.cover = URL.createObjectURL(picture.picture)

  // Tag order wins over file names, but only when every track has a number.
  if (album.tracks.every(t => t.tagNumber)) {
    const playing = queue && queue.album === album ? current() : null
    const before = album.tracks.slice()
    album.tracks.sort((a, b) => a.disc - b.disc || a.tagNumber - b.tagNumber)
    if (playing && shuffle) {
      // The same order, under the new indexes: what played stays played.
      queue.order = queue.order.map(i => album.tracks.indexOf(before[i]))
    } else if (playing) {
      const index = album.tracks.indexOf(playing)
      queue.order = orderFor(album, index)
      queue.at = queue.order.indexOf(index)
    }
  }
  album.tracks.forEach((track, i) => { track.number = i + 1 })
}

/* -------------------------------------------------------------------------- */
/* Copying and sharing                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Put text on the clipboard. A site in Spore is a sandboxed frame, where the
 * clipboard may be refused; then the text is shown, selected, to copy by hand.
 */
async function copyText (text, done) {
  try {
    await navigator.clipboard.writeText(text)
    return say(done)
  } catch {}
  // Shown apart from the status line, which playing rewrites all the time,
  // and kept until the listener is done with it.
  const field = $('copy-field')
  field.value = text
  $('copy-box').hidden = false
  field.focus()
  field.select()
  let copied = false
  try { copied = document.execCommand('copy') } catch {}
  if (copied) {
    $('copy-box').hidden = true
    say(done)
  }
}

function copyMagnet () {
  if (!shownAlbum) return
  const entry = library.find(e => e.infoHash === shownAlbum.infoHash)
  copyEntryMagnet(entry || { magnet: shownAlbum.infoHash })
}

function copyEntryMagnet (entry) {
  copyText(entry.magnet, 'Magnet copied. Anyone with Spore can add this album.')
}

/** The library as a file, the same shape importLibrary reads. */
function libraryFile () {
  return JSON.stringify({
    mycelium: LIBRARY_FORMAT,
    albums: library.map(({ name, magnet }) => ({ name, magnet }))
  }, null, 2)
}

/** What the export view last showed: refreshed as the library changes, unless edited. */
let shownExport = ''

function refreshExport () {
  const field = $('library-json')
  if ($('library-file').hidden || field.value !== shownExport) return
  field.value = shownExport = libraryFile()
}

function showLibraryFile () {
  shownAlbum = null
  showView('library-file')
  $('library-json').value = shownExport = libraryFile()
  say('')
  renderLibrary()
}

/** "magnet:?xt=urn:btih:…" or a bare infohash → lowercase hex, or null. */
function infoHashOf (magnet) {
  let text = String(magnet).trim()
  // A gate link, https://gate/#<magnet or infohash>: what follows the #.
  const hash = text.indexOf('#')
  if (!text.startsWith('magnet:') && hash !== -1) {
    try { text = decodeURIComponent(text.slice(hash + 1)).trim() } catch { return null }
  }
  const btih = /^magnet:/i.test(text) ? /[?&]xt=urn:btih:([0-9a-z]+)(?:&|$)/i.exec(text) : null
  if (/^magnet:/i.test(text) && !btih) return null
  const id = btih ? btih[1] : text
  if (/^[0-9a-f]{40}$/i.test(id)) return id.toLowerCase()
  if (!/^[a-z2-7]{32}$/i.test(id)) return null
  let bits = ''
  for (const c of id.toUpperCase()) bits += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')
  return bits.match(/.{4}/g).map(b => parseInt(b, 2).toString(16)).join('')
}

/**
 * The magnet to keep for a torrent: its infohash, its name, and the trackers
 * of the magnet it was added with. Whatever form was typed (a gate link, a
 * base32 infohash), this one any Spore and this app's import read back.
 */
function magnetFor (torrent, typed) {
  const parts = [`xt=urn:btih:${torrent.infoHash}`, `dn=${encodeURIComponent(torrent.name)}`]
  const query = /^magnet:\?(.*)$/i.exec(String(typed).trim())
  for (const pair of query ? query[1].split('&') : []) {
    if (/^tr=/i.test(pair) && parts.length < 12) parts.push(pair)
  }
  return `magnet:?${parts.join('&')}`
}

/**
 * Add the albums of a library file to this library. Nothing is opened: each
 * album is asked for, and Spore asks the reader, when it is first clicked.
 */
const noMusic = torrent => `“${torrent.name}” has no music in it that this browser can play.`

/**
 * A library shared as a torrent: a file named library.json, and only when it
 * reads as one. Imported, and true; false for any other torrent.
 */
async function importFromTorrent (torrent) {
  const shared = torrent.files.find(f => /(^|\/)library\.json$/i.test(f.path) && f.length < 1024 * 1024)
  const text = shared && await fetch(shared.url).then(res => res.ok ? res.text() : '', () => '')
  if (!text || !looksLikeLibrary(text)) return false
  importLibrary(text)
  return true
}

function looksLikeLibrary (text) {
  try {
    const file = JSON.parse(text)
    return Boolean(file) && file.mycelium === LIBRARY_FORMAT && Array.isArray(file.albums)
  } catch {
    return false
  }
}

function importLibrary (text) {
  let file
  try {
    file = JSON.parse(text)
  } catch {
    return say('That is not a Mycelium library: it is not JSON.')
  }
  if (!file || file.mycelium !== LIBRARY_FORMAT || !Array.isArray(file.albums)) {
    return say('That is not a Mycelium library.')
  }
  let added = 0
  let skipped = 0
  for (const album of file.albums.slice(0, MAX_IMPORT)) {
    const magnet = album && typeof album.magnet === 'string' ? album.magnet.trim().slice(0, 4096) : ''
    const infoHash = magnet && infoHashOf(magnet)
    if (!infoHash) { skipped++; continue }
    if (library.some(e => e.infoHash === infoHash)) continue
    const name = typeof album.name === 'string' && album.name.trim() ? album.name.trim().slice(0, 200) : infoHash
    // Kept as a plain magnet, whatever the file held (a link to some gate,
    // say): what Copy magnet and Export hand on is always one.
    library.push({ infoHash, magnet: magnetFor({ infoHash, name }, magnet), name, added: Date.now() })
    added++
  }
  const saved = !added || saveLibrary()
  renderLibrary()
  if (!saved) return say(`${NOT_SAVED} (${added} album${added === 1 ? '' : 's'} imported for now.)`)
  say(`Imported ${added} album${added === 1 ? '' : 's'}` +
    (skipped ? `; ${skipped} had no usable magnet.` : '.') +
    (added ? ' Click one to connect: Spore will ask you first.' : ''))
  if (!$('library-file').hidden) $('library-json').value = shownExport = libraryFile()
}

/* -------------------------------------------------------------------------- */
/* Playing                                                                    */
/* -------------------------------------------------------------------------- */

const audio = $('audio')
/** What plays: the album, the order its tracks play in, and where we are in it. */
let queue = null // { album, order: [track index], at }
let shuffle = false
try { shuffle = localStorage.getItem(SHUFFLE_KEY) === 'on' } catch {}

const current = () => queue && queue.album.tracks[queue.order[queue.at]]

/** Track indexes in playing order, `first` first. */
function orderFor (album, first) {
  const order = album.tracks.map((_, i) => i)
  if (!shuffle) return order
  const rest = order.filter(i => i !== first)
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[rest[i], rest[j]] = [rest[j], rest[i]]
  }
  return [first, ...rest]
}

/** Play `album` from track `index`; `fresh` starts a new order. */
function play (album, index, fresh = true) {
  if (fresh || !queue || queue.album !== album) {
    const order = orderFor(album, index)
    queue = { album, order, at: order.indexOf(index) }
  } else {
    queue.at = queue.order.indexOf(index)
  }
  const track = album.tracks[index]
  audio.src = track.url
  audio.play().catch(err => say(`It would not play: ${err.message}`))
  $('now-title').textContent = track.title
  $('now-album').textContent = [track.artist || album.artist, album.title].filter(Boolean).join(' — ')
  setCover($('now-cover'), album.cover)
  markPlaying()
  renderLibrary()
  mediaSession(track, album)
}

function step (by) {
  if (!queue) return
  const at = queue.at + by
  if (at >= 0 && at < queue.order.length) play(queue.album, queue.order[at], false)
}

function setShuffle (on) {
  shuffle = on
  try { localStorage.setItem(SHUFFLE_KEY, on ? 'on' : 'off') } catch {}
  $('shuffle').setAttribute('aria-pressed', String(on))
  if (queue) {
    const playing = queue.order[queue.at]
    queue.order = orderFor(queue.album, playing)
    queue.at = queue.order.indexOf(playing)
  }
}

function toggle () {
  if (!queue) {
    if (shownAlbum) play(shownAlbum, 0)
    return
  }
  if (audio.paused) audio.play()
  else audio.pause()
}

function markPlaying () {
  const url = queue && current().url
  for (const button of document.querySelectorAll('.track')) {
    button.classList.toggle('playing', button.dataset.url === url)
  }
}

function mediaSession (track, album) {
  if (!('mediaSession' in navigator)) return
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title,
      artist: track.artist || album.artist,
      album: album.title,
      artwork: album.cover ? [{ src: album.cover }] : []
    })
    navigator.mediaSession.setActionHandler('previoustrack', () => step(-1))
    navigator.mediaSession.setActionHandler('nexttrack', () => step(1))
  } catch {
    // Not offered inside every frame; the buttons are enough.
  }
}

function clock (seconds) {
  if (!Number.isFinite(seconds)) return '0:00'
  const s = Math.floor(seconds)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

let seeking = false
audio.addEventListener('timeupdate', () => {
  $('elapsed').textContent = clock(audio.currentTime)
  if (!seeking) $('position').value = String(audio.currentTime)
})
audio.addEventListener('durationchange', () => {
  $('duration').textContent = clock(audio.duration)
  $('position').max = String(Number.isFinite(audio.duration) ? audio.duration : 0)
})
function playingState () {
  const playing = !audio.paused
  document.body.classList.toggle('is-playing', playing)
  $('toggle').setAttribute('aria-label', playing ? 'Pause' : 'Play')
  const here = queue && shownAlbum && queue.album.id === shownAlbum.id
  $('play-album').classList.toggle('active', Boolean(here && playing))
}
audio.addEventListener('play', playingState)
audio.addEventListener('pause', playingState)
audio.addEventListener('ended', () => step(1))
audio.addEventListener('waiting', () => say('Fetching from the swarm…'))
audio.addEventListener('playing', () => say(''))
audio.addEventListener('error', () => {
  // Spore may have closed the album (forgotten from its Kept list, say): its
  // addresses are gone with it, and clicking it in the library opens it again.
  if (queue) opened.delete(queue.album.infoHash)
  say('This track could not be played. Click the album in your library to open it again.')
  renderLibrary()
})

$('position').addEventListener('input', () => { seeking = true })
$('position').addEventListener('change', () => {
  audio.currentTime = Number($('position').value)
  seeking = false
})
$('volume').addEventListener('input', () => { audio.volume = Number($('volume').value) })
audio.volume = Number($('volume').value)

$('toggle').addEventListener('click', toggle)
$('prev').addEventListener('click', () => step(-1))
$('next').addEventListener('click', () => step(1))
$('play-album').addEventListener('click', () => {
  if (!shownAlbum) return
  if (queue && queue.album.id === shownAlbum.id) toggle()
  else play(shownAlbum, shuffle ? Math.floor(Math.random() * shownAlbum.tracks.length) : 0)
})
$('shuffle').addEventListener('click', () => setShuffle(!shuffle))
$('copy-magnet').addEventListener('click', copyMagnet)
$('export-library').addEventListener('click', showLibraryFile)
$('import-pasted').addEventListener('click', () => importLibrary($('library-json').value))
$('import-file').addEventListener('change', async event => {
  const file = event.target.files[0]
  event.target.value = ''
  if (!file) return
  if (file.size > 1024 * 1024) return say('That file is too big to be a Mycelium library.')
  importLibrary(await file.text())
})
$('copy-library').addEventListener('click', () => copyText($('library-json').value, 'Library copied.'))
$('remove-album').addEventListener('click', removeShown)
$('copy-done').addEventListener('click', () => { $('copy-box').hidden = true })
$('menu-copy').addEventListener('click', () => { const entry = menuEntry; closeMenu(); if (entry) copyEntryMagnet(entry) })
$('menu-keep').addEventListener('click', () => { const entry = menuEntry; closeMenu(); if (entry) setKept(entry, !entry.kept) })
$('menu-remove').addEventListener('click', () => { const entry = menuEntry; closeMenu(); if (entry) removeEntry(entry.infoHash) })
document.addEventListener('pointerdown', event => {
  if (!$('album-menu').hidden && !$('album-menu').contains(event.target)) closeMenu()
})
document.addEventListener('keydown', event => { if (event.key === 'Escape' && !$('album-menu').hidden) closeMenu() })
addEventListener('blur', closeMenu)
addEventListener('resize', closeMenu)
document.addEventListener('scroll', closeMenu, true)
$('add-button').addEventListener('click', add)
$('add-magnet').addEventListener('keydown', event => { if (event.key === 'Enter') add() })
document.addEventListener('keydown', event => {
  const target = event.target
  const typing = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement ||
    target instanceof HTMLButtonElement || target.isContentEditable
  if (event.code === 'Space' && !typing) {
    event.preventDefault()
    toggle()
  }
})

setCover($('now-cover'), null)
setShuffle(shuffle)
renderLibrary()
