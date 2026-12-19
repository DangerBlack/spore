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

## What it does and does not do

- The albums you add are kept in this site's storage, and only magnets are
  kept. An album's swarm is joined when you open it, not every time Mycelium
  starts.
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
