/*
 * Mycelium — a music player that is itself a Spore site.
 *
 * It holds no music. Each album is a torrent of its own, published by anyone,
 * and Mycelium asks Spore to read it (spec/apps.md in the Spore repository):
 *
 *   parent.postMessage({ spore: 'app/open', magnet }, '*', [port])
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
    window.parent.postMessage({ spore: 'app/open', magnet }, '*', [port2])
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

function saveLibrary () {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(library))
  } catch {
    say('Your library could not be saved in this browser.')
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
        length: file.length,
        album: title
      }))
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
  const list = $('library')
  list.replaceChildren()
  $('library-empty').hidden = library.length > 0

  for (const entry of library) {
    const albums = opened.get(entry.infoHash)
    const rows = albums ? albums.map(a => ({ label: a.title, album: a })) : [{ label: entry.name, album: null }]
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
      sub.textContent = row.album ? `${row.album.tracks.length} tracks` : 'Not connected yet'
      text.append(title, sub)
      button.append(text)
      button.addEventListener('click', () => row.album ? showAlbum(row.album) : connect(entry))
      item.append(button)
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

function showAlbum (album) {
  shownAlbum = album
  $('welcome').hidden = true
  $('album-view').hidden = false
  $('album-title').textContent = album.title
  const bytes = album.tracks.reduce((sum, t) => sum + t.length, 0)
  $('album-detail').textContent = `${album.tracks.length} tracks · ${size(bytes)}`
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
    const length = document.createElement('span')
    length.className = 'track-size'
    length.textContent = size(track.length)
    button.append(number, title, length)
    button.addEventListener('click', () => play(album, index))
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
  $('status').textContent = text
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
      say(`“${torrent.name}” has no music in it that this browser can play.`)
      return
    }
    if (!library.some(e => e.infoHash === torrent.infoHash)) {
      library.push({ infoHash: torrent.infoHash, magnet, name: torrent.name, added: Date.now() })
      saveLibrary()
    }
    opened.set(torrent.infoHash, albums)
    $('add-magnet').value = ''
    say(albums.length === 1 ? `Added “${albums[0].title}”.` : `Added ${albums.length} albums.`)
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
    const albums = albumsIn(torrent)
    opened.set(entry.infoHash, albums)
    say('')
    if (albums.length) showAlbum(albums[0])
    else renderLibrary()
  } catch (err) {
    say(err.message)
  }
}

function removeShown () {
  if (!shownAlbum) return
  const infoHash = shownAlbum.infoHash
  library = library.filter(e => e.infoHash !== infoHash)
  saveLibrary()
  opened.delete(infoHash)
  shownAlbum = null
  $('album-view').hidden = true
  $('welcome').hidden = false
  say('Removed from your library. Spore still remembers it may be read; turn scripts off to forget that.')
  renderLibrary()
}

/* -------------------------------------------------------------------------- */
/* Playing                                                                    */
/* -------------------------------------------------------------------------- */

const audio = $('audio')
let queue = null // { album, index }

function play (album, index) {
  queue = { album, index }
  const track = album.tracks[index]
  audio.src = track.url
  audio.play().catch(err => say(`It would not play: ${err.message}`))
  $('now-title').textContent = track.title
  $('now-album').textContent = album.title
  setCover($('now-cover'), album.cover)
  markPlaying()
  renderLibrary()
  mediaSession(track, album)
}

function step (by) {
  if (!queue) return
  const index = queue.index + by
  if (index >= 0 && index < queue.album.tracks.length) play(queue.album, index)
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
  const url = queue && queue.album.tracks[queue.index].url
  for (const button of document.querySelectorAll('.track')) {
    button.classList.toggle('playing', button.dataset.url === url)
  }
}

function mediaSession (track, album) {
  if (!('mediaSession' in navigator)) return
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title,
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
audio.addEventListener('error', () => say('This track could not be played. Is anyone seeding it?'))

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
  else play(shownAlbum, 0)
})
$('remove-album').addEventListener('click', removeShown)
$('add-button').addEventListener('click', add)
$('add-magnet').addEventListener('keydown', event => { if (event.key === 'Enter') add() })
document.addEventListener('keydown', event => {
  if (event.code === 'Space' && !(event.target instanceof HTMLInputElement) &&
    !(event.target instanceof HTMLButtonElement)) {
    event.preventDefault()
    toggle()
  }
})

setCover($('now-cover'), null)
renderLibrary()
