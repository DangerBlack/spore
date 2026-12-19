/*
 * Reading ID3 tags: title, artist, album, track number and the embedded cover
 * of an mp3, from the first bytes of the file.
 *
 * The bytes come through Spore like any other read, with a Range request, so
 * only the tag is fetched, not the song. Everything in a tag was written by
 * whoever made the file: it is returned as plain strings and a Blob, capped
 * in size, and never treated as HTML.
 *
 * ID3v2.2, v2.3 and v2.4. Not ID3v1, which sits at the end of the file and
 * would cost a second request for a 30-character title.
 */

'use strict'

const Tags = (() => {
  /** Text frames sit at the front; this much is read for them. */
  const TEXT_BYTES = 64 * 1024
  /** And this much when a cover is wanted: covers are big, songs bigger. */
  const COVER_BYTES = 2 * 1024 * 1024
  const MAX_TEXT = 300
  /** A frame bigger than what was read (a cover, say) is stepped over this many times at most. */
  const MAX_SKIPS = 4

  const FRAMES = {
    TIT2: 'title', TT2: 'title',
    TPE1: 'artist', TP1: 'artist',
    TALB: 'album', TAL: 'album',
    TRCK: 'track', TRK: 'track',
    TPOS: 'disc', TPA: 'disc',
    TYER: 'year', TYE: 'year', TDRC: 'year'
  }

  /** Bytes `from` to `to` inclusive, or fewer if the file is shorter. */
  async function bytes (url, from, to) {
    const res = await fetch(url, { headers: { Range: `bytes=${from}-${to}` } })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const want = to - from + 1
    // A server that ignores Range sends the whole file: read only what is needed.
    const skip = res.status === 206 ? 0 : from
    const reader = res.body.getReader()
    const out = new Uint8Array(want)
    let have = 0
    let seen = 0
    while (have < want) {
      const { done, value } = await reader.read()
      if (done) break
      const start = Math.max(0, skip - seen)
      seen += value.length
      if (start >= value.length) continue
      const part = value.subarray(start, start + want - have)
      out.set(part, have)
      have += part.length
    }
    reader.cancel().catch(() => {})
    return out.subarray(0, have)
  }

  const syncsafe = (b, at) => ((b[at] & 0x7f) << 21) | ((b[at + 1] & 0x7f) << 14) | ((b[at + 2] & 0x7f) << 7) | (b[at + 3] & 0x7f)
  const uint32 = (b, at) => ((b[at] << 24) >>> 0) + (b[at + 1] << 16) + (b[at + 2] << 8) + b[at + 3]

  /** Undo "unsynchronisation": every FF 00 was an FF. */
  function resync (b) {
    const out = []
    for (let i = 0; i < b.length; i++) {
      out.push(b[i])
      if (b[i] === 0xff && b[i + 1] === 0x00) i++
    }
    return Uint8Array.from(out)
  }

  function decode (b, encoding) {
    let label = 'windows-1252'
    if (encoding === 1) label = b[0] === 0xfe && b[1] === 0xff ? 'utf-16be' : 'utf-16le'
    else if (encoding === 2) label = 'utf-16be'
    else if (encoding === 3) label = 'utf-8'
    // A text frame may hold several values split by a null: the first is enough.
    const text = new TextDecoder(label).decode(b).replace(/^\ufeff/, '').split('\0')[0]
    return text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_TEXT)
  }

  /** Where a null terminator in this encoding ends, from `at`. */
  function afterNull (b, at, encoding) {
    const wide = encoding === 1 || encoding === 2
    for (let i = at; i < b.length; i += wide ? 2 : 1) {
      if (b[i] === 0 && (!wide || b[i + 1] === 0)) return i + (wide ? 2 : 1)
    }
    return b.length
  }

  function picture (data, v22) {
    const encoding = data[0]
    let at = 1
    let type
    if (v22) {
      const format = String.fromCharCode(data[1], data[2], data[3]).toLowerCase()
      type = format === 'png' ? 'image/png' : 'image/jpeg'
      at = 4
    } else {
      const end = afterNull(data, 1, 0)
      const mime = new TextDecoder('windows-1252').decode(data.subarray(1, end - 1)).toLowerCase()
      type = mime === 'image/png' || mime === 'png' ? 'image/png' : 'image/jpeg'
      at = end
    }
    at = afterNull(data, at + 1, encoding) // past the picture type, then the description
    const image = data.subarray(at)
    return image.length > 32 ? new Blob([image], { type }) : null
  }

  /**
   * The tag of the file at `url`, or null if it has none. With `cover`, also
   * its embedded picture, as `picture: Blob`.
   */
  async function read (url, { cover = false } = {}) {
    const head = await bytes(url, 0, 9)
    if (head.length < 10 || head[0] !== 0x49 || head[1] !== 0x44 || head[2] !== 0x33) return null
    const version = head[3]
    if (version < 2 || version > 4) return null
    const flags = head[5]
    const size = syncsafe(head, 6)
    const unsynced = Boolean(flags & 0x80) && version < 4
    const first = cover ? COVER_BYTES : TEXT_BYTES
    /** Where `body` starts within the tag, after its 10-byte header. */
    let offset = 0
    let body = await bytes(url, 10, 10 + Math.min(size, first) - 1)
    if (unsynced) body = resync(body)
    let skips = 0

    let at = 0
    if (flags & 0x40 && version > 2) {
      at = version === 4 ? syncsafe(body, 0) : uint32(body, 0) + 4
    }

    const tag = {}
    const v22 = version === 2
    const header = v22 ? 6 : 10
    while (at + header <= body.length) {
      const id = String.fromCharCode(...body.subarray(at, at + (v22 ? 3 : 4)))
      if (!/^[A-Z0-9]{3,4}$/.test(id)) break // padding
      const length = v22
        ? (body[at + 3] << 16) | (body[at + 4] << 8) | body[at + 5]
        : version === 4 ? syncsafe(body, at + 4) : uint32(body, at + 4)
      const frameFlags = v22 ? 0 : body[at + 9]
      let data = body.subarray(at + header, at + header + length)
      at += header + length
      if (length === 0) break
      if (data.length < length) {
        // Cut off by what was read: a big frame, often a cover written before
        // the text. Step over it and read on from the frame after, unless the
        // whole tag was unsynchronised (its offsets no longer match the file).
        const next = offset + at
        if (unsynced || next >= size || ++skips > MAX_SKIPS) break
        offset = next
        body = await bytes(url, 10 + next, 10 + Math.min(size, next + TEXT_BYTES) - 1)
        at = 0
        continue
      }
      if (version === 4 && frameFlags & 0x02) data = resync(data)
      if (version === 4 && frameFlags & 0x0d) continue // compressed or encrypted: not worth it here

      if (FRAMES[id]) {
        const value = decode(data.subarray(1), data[0])
        if (value && !tag[FRAMES[id]]) tag[FRAMES[id]] = value
      } else if (cover && !tag.picture && (id === 'APIC' || id === 'PIC')) {
        tag.picture = picture(data, v22)
      }
    }
    if (tag.year) tag.year = tag.year.slice(0, 4)
    if (tag.track) tag.track = parseInt(tag.track, 10) || undefined
    if (tag.disc) tag.disc = parseInt(tag.disc, 10) || undefined
    return tag
  }

  return { read }
})()
