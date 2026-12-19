# Mycelium

A music player that is itself a Spore site. It holds no music: each album is a
torrent of its own, published by anyone, and Mycelium asks Spore to read it.
See "Sites that read other torrents" in the Spore README and `spec/apps.md`.

## Try it

1. Open a Spore gate and drop a folder of music onto it: mp3, m4a, ogg, opus,
   flac or wav. A `cover.jpg` (or `folder.jpg`, or any image) beside the tracks
   becomes the album's cover, and a folder of folders becomes several albums.
   Copy the magnet you get.
2. Go back to the gate's start page and drop this folder, `example-music/`.
3. Turn scripts on for it with the switch in Spore's bar.
4. Paste the album's magnet into "Add an album". Spore asks whether Mycelium
   may read that torrent; say yes.

Keep the tab that published the album open: it is the album's only seed until
someone else listens to it.

## What it does

- **Library.** The albums you add are kept in this site's storage, and only
  magnets are kept, never music. After a reload they are all still listed; an
  album's swarm is joined again, and its music fetched again, when you click
  it, not every time Mycelium starts.
- **Tags.** For mp3s, the ID3 tag (v2.2–2.4) gives the title, artist, album,
  year, track order and, if the folder has no image, the cover. Only the front
  of each file is fetched for it, with a Range request (`tags.js`).
- **Shuffle**, from the button left of "previous". The track you pick plays
  first, then every other track once. The choice is remembered.
- **Copy magnet** on an album, to send it to someone: from the album's page,
  or from the library with a right click on an album (or its ⋯), where
  **Remove from library** is too, without opening it.
- **Keep on this device**, from the same menu: Spore asks you, then stores the
  album here, so it plays after a reload with nobody seeding it, and seeds it
  whenever Spore runs. Kept albums say "on this device"; **Forget from this
  device** undoes it, and so does Spore's own Kept list. Inside Spore's sandbox
  the clipboard may be refused; then the magnet is shown, selected, to copy by
  hand.
- **Export · Import** shows the library as JSON: copy it, or paste one and
  import it, or import a `.json` file. To share a library through the swarm,
  save it as `library.json` and publish it with Spore: pasting that magnet into
  "Add an album" imports it. An imported album is not opened until you click
  it, and Spore asks you first, as for any album.

  ```json
  { "mycelium": 1, "albums": [{ "name": "…", "magnet": "magnet:?xt=urn:btih:…" }] }
  ```

## What it does not do

- Music is not kept on this device: after a reload it comes from the swarm
  again, so someone has to be seeding it. Keeping albums offline is for later.
- No download of the library file: Spore's sandbox refuses downloads, so it is
  copied as text instead.
- Spore remembers that Mycelium may read an album until you turn Mycelium's
  scripts off. "Remove from library" only takes it off the list.
- With content isolation on, the library belongs to this exact version of
  Mycelium: a new version is a new torrent, with a new address and an empty
  library. This is a proof of concept.
- Everything comes from torrents: no fonts, images or requests from the web,
  which Spore would refuse anyway.

## Writing your own Spore app

The parts of `app.js` worth copying:

- `sporeOpen()`: the whole protocol with the gate, in twenty lines. Spore
  answers `{ pending: true }` first when it has to ask the reader: wait on,
  with no deadline, until the real answer comes.
- No `<form>`: Spore shows sites in a sandbox without `allow-forms`, so a
  form never submits and its `submit` event never fires. Handle the button's
  click and the Enter key instead.
- The banner in `index.html` that `app.js` removes: it is the only way to
  tell a reader that scripts are off, because nothing of yours runs until
  they are on.
- Names and paths come from strangers' torrents: put them in `textContent`,
  never in `innerHTML`.
