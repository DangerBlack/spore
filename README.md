# Spore

A browser inside the browser. Static sites live in torrents; opening one helps
host it.

Spore is a single static page — the **gate**. Paste a magnet link and the site
inside it renders, fetched from the swarm by peers rather than from a server.
Give the gate a folder, a `.zip` of one, or a single page, and it becomes a
torrent that your tab seeds, with a link you can share. No account and no
backend — your files go to readers, not
to a host.

The name: a spore is self-contained, spreads, survives dormant, and any one of
them can regrow the whole organism — which is exactly what a content-addressed
site is.

## Try it

```sh
node tools/serve.mjs          # http://localhost:8080/
```

Any static host over HTTPS works just as well; `tools/serve.mjs` exists only
because service workers need a secure context and `file://` is not one
(`localhost` is exempt).

### Hosting it

Any static host over HTTPS will do, because the gate is only files. GitHub
Pages is the least-effort option:

1. Push this repository to GitHub.
2. Settings → Pages → Source: *Deploy from a branch*, branch `main`, folder
   `/ (root)`.

Or run it yourself, behind your own TLS:

```sh
cd deploy/gate
docker compose up -d      # http://localhost:8080
```

Those are two of the three ways to host, and they do different jobs —
[`deploy/`](deploy/) says which is which. In short: **`deploy/gate/` serves the
page people browse with; `deploy/seeder/` keeps one published site alive.** A
compose file at the repository root would have implied that starting "the
project" meant one specific thing, and it does not.

That is the whole deployment. There is no build step to configure, and nothing
in the bundle assumes a particular hostname or path — verified running from a
subpath, which is what a project page (`https://you.github.io/spore/`) gives
you: the service worker takes its scope from wherever it was registered.

Two details that matter on a static host:

- `.nojekyll` is committed so Pages serves the files as they are.
- The worker is registered with `updateViaCache: 'none'`. Pages serves assets
  with a ten-minute `max-age`, and a cached `sw.js` outliving a fix is a bug
  that looks exactly like the fix never happened.

One caveat once you are on HTTPS: a magnet whose trackers are `ws://` rather
than `wss://` is blocked as mixed content, and the site will never find a peer.
Spore's own default trackers are `wss://`.

### Testing on a phone, or any other device

```sh
node tools/serve.mjs 8080 --tls    # prints the LAN URLs to type
```

`--tls` is not optional here, and the reason is worth knowing before you file a
bug against a browser. A service worker requires a **secure context**, and
`localhost` is the only insecure origin browsers exempt. Reaching the dev server
at `http://192.168.x.x` therefore gets you no service worker at all — the API is
switched off entirely — and Spore serves every site through one. Mobile Firefox
and Chrome will report exactly this under **Diagnostics**.

The certificate is self-signed, so each device accepts the warning once. After
that the origin is a secure context and everything behaves normally.

**In production this is a non-issue**: served over HTTPS from any static host,
mobile browsers get a service worker like desktop ones do.

Then drop `example-site/` onto the page to publish it. That folder is the
Spore whitepaper — what it is, why adoption is the mechanism rather than the
scoreboard, who it is for, and what it refuses to promise. It is also the test
fixture, which is deliberate: every claim it makes about the security model is
demonstrated live on the page, so a broken guarantee shows up as a broken
document.

## How it works

```
  ┌─ gate (this bundle) ─────────────────────────────────┐
  │  address bar, controls, publish            page JS   │
  │                                        WebTorrent ───┼── WebRTC ── peers
  │  ┌─ <iframe sandbox> ──────────────┐         ▲       │
  │  │  the site, from the swarm       │         │       │
  │  │  GET /webtorrent/<hash>/…  ─────┼──► service worker│
  │  └─────────────────────────────────┘                 │
  └──────────────────────────────────────────────────────┘
```

- **The magnet lives in the URL fragment** (`https://gate/#<magnet>`). Browsers
  never send a fragment to the server, so whoever hosts the gate does not learn
  what you are reading.
- **WebTorrent runs in the page**, not in the service worker — a worker cannot
  open WebRTC connections.
- **The service worker serves the site** at `/webtorrent/<infoHash>/<path>`, so
  every request a site makes — stylesheets, images, fonts, nested frames —
  passes through one chokepoint. Nothing is rewritten and no custom tags are
  invented; there is nothing for the gate to miss.
- **The site renders in a sandboxed iframe** and is governed by a
  Content-Security-Policy that the worker attaches to every response. See
  [SECURITY.md](SECURITY.md) — it is the heart of the project, not a detail.

WebKit refuses to serve a sandboxed frame, so on iOS that layer is unavailable
and Spore asks before showing sites without it. The cost is narrow and
measured: a clicked link can open an outside tab that sees your IP. Scripts and
off-torrent requests stay blocked either way.

## Publishing

Three ways in, because a folder cannot always be chosen:

- **Drop a folder**, or pick one — the fastest path where it exists.
- **Pick a `.zip`** of that folder. It is unpacked in your browser, with no
  library, and never held whole: files stored without compression — video,
  audio, anything already compressed — are handed to the swarm straight out of
  the archive rather than copied into memory. A zip is a folder that fits
  through an ordinary file picker, which on some devices is the only picker
  there is.

  One ceiling that a dropped folder does not have: an archive over four
  gigabytes is written in the zip64 format, which Spore does not read, so it is
  refused by name. Drop the folder instead, or zip it in parts.
- **Pick a page and its files.** A picker reports no relative paths, so
  everything lands at the top of the site: a flat page publishes, and anything
  in a subdirectory needs the zip.

Relative links inside, and an `index.html` if you have one — a single page under
any name works too, and a set of files with no entry page publishes as a
browsable file list, which Spore says before it seeds anything rather than
after.

The site is the torrent's root folder: `index.html` lives there, and so do
`spore.pub` and `spore.sig` if the site is signed. Nothing is searched for
deeper down. A single page is published as `index.html` whatever you called it,
and `__MACOSX/` is dropped, so a folder compressed on a Mac opens as a site.

Republishing somebody else's site has two outcomes and no third: if it still
verifies exactly as it arrived its files go out untouched and it stays theirs,
and otherwise its key and signature are thrown away and you sign your own.

Files an operating system leaves in a folder — `.DS_Store`, `__MACOSX/`,
`._` thumbnails — are left out, and you are told which. They are not part of
anybody's site, and signing them produces a site that reports itself as
altered.

The files are hashed in your browser and never sent to a server. You get
a magnet and a shareable link, and your tab becomes the site's first seed.

Every reader who opens the link seeds it too, for as long as their tab is open.

### Large sites

A site up to 50 MB is downloaded whole by everyone who opens it, so every
reader becomes a complete copy. A larger one — an archive, a big wiki — is
fetched only as it is read: the page you open, its images, the pages you
follow. The status bar says "fetched as you read" instead of a percentage.

Such readers seed only the pieces they have, so a large site still needs
somebody holding all of it: its publisher's tab, a
[seeder](#seeding-from-a-server), or a reader who keeps it on their device.

### Linking to a page

A link can open a page other than the home page — a new post, say. Add
`x.sp=<path>` to the magnet, where the path is relative to the site's root
(where `index.html` is):

```
https://any-gate/#magnet:?xt=urn:btih:<infohash>&dn=blog&tr=…&x.sp=posts/new-post.html
```

You rarely need to write one by hand. As you follow links inside a site, the
address bar keeps up with the page you are on, and **Share** hands over a link
to that page rather than to the home page.

`x.` is the prefix BitTorrent sets aside for extensions, so other clients
ignore the parameter, and the link names no gate: it opens the same page on any
mirror. The page has to be one of the site's own files. A link to a page the
site does not have opens its home page and says so, and a path that climbs out
of the site (`..`) is refused.

### Links out of a site

Links to the ordinary web work: a click asks first, names where it goes and
says that site will see your IP address, then opens it in a new tab with no
referrer. A link to another Spore site — a `magnet:`, or a link through any
gate — asks too, and opens on the gate you are using, not the one the author
wrote. Images, fonts and other things a page loads by itself still never leave
the torrent; see [SECURITY.md](SECURITY.md).

### Sites that read other torrents

A site with scripts on can ask to read another torrent. A music player, for
example, can play an album that was published on its own:

```js
const { port1, port2 } = new MessageChannel()
port1.onmessage = ({ data }) => {
  // { pending: true } while the reader is being asked, then
  // { ok, infoHash, name, files: [{ path, length, url }], truncated } or { ok: false, reason }
  if (data.ok) document.querySelector('audio').src = data.files[0].url
}
parent.postMessage({ spore: 'app/open', magnet: 'magnet:?xt=urn:btih:…' }, '*', [port2])
```

Spore asks the reader first, in its own dialog, and says that the torrent's
swarm, and each `wss://` tracker its magnet names, will see their IP address.
The reader can agree to the torrent and to those trackers, say no (asking again
asks again), or stop the site asking at all. Once the reader agrees, the site reads the files at the URLs it was
given, with byte ranges, so audio and video can seek. Turning the site's
scripts off withdraws the permission. With content isolation on, the browser
enforces this. On a gate that shows every site from its own address, a site
with scripts on can already do far more, so there it is a courtesy. See
[spec/apps.md](spec/apps.md) and [SECURITY.md](SECURITY.md).

A site can also ask Spore to keep a torrent it reads on this device
(`app/keep`, undone with `app/forget`), so an album plays with nobody seeding
it. Spore asks the reader each time.

[`example-music/`](example-music/) is a complete one: **Mycelium**, a music
player that keeps a library of albums, each a torrent of its own, and plays
them from the swarm. Drop it onto a gate like any site; its README says how
to try it and what an app has to do differently (no `<form>`, and a banner
for when scripts are off).

## Updating a site

A magnet is the hash of its content, so editing a site gives it a new address.
That is not a limitation to route around — it is what makes a site verifiable
without trusting anyone. What it costs is continuity: readers holding the old
link have no way to learn the new one.

Signing fixes the continuity without giving up the verification.

**Drop your folder, and Spore asks whether to sign it** before anything is
hashed. Signing is a decision about that publication, not a login: a site
published without a key is a perfectly good site that simply can never be
updated.

Say yes and you give a name and a passphrase. **The name is what readers see** —
it goes into the site's `spore.pub` as the name your key claims for itself, and
it is what your password manager files the passphrase under. Leave it blank to
publish under the key alone. The passphrase *is* the key —
it is derived here, never stored, never sent, and there is nothing to back up
and nobody who can reset it. Spore then shows you the key it derived, as a
picture and a fingerprint, before signing anything with it. That step is the
only check that exists: there is no account to be wrong at, so a mistyped
passphrase produces a *different valid identity* rather than an error. Compare
it to what you saw last time; the second time on the same browser it greets you
by the name you gave it.

Then you say **which site this is** — `blog`, `notes` — picking from what you
have published before or naming a new one. This matters more than it looks: a
key is an *author*, and an author has many sites. The name goes in the site's
`spore.pub` and is what an update actually addresses, so publishing your CV
never announces itself as the new version of your blog. Type the same name on
another machine and you are publishing the same site.

Your folder then gets a `spore.pub` naming your public key and that site, so the
site says who it belongs to and which of their sites it is.

You can tick **keep this key on this device** to stop retyping. What gets stored
is the key itself in a form the browser will sign with but will not hand back —
not your passphrase — so it cannot be copied out. It can still be *used* by
anything running on Spore's origin, which includes a site you grant scripts to,
and there is no revocation. Don't do it in a browser where you enable scripts
for sites you don't trust. The full reasoning is in
[SECURITY.md](SECURITY.md#keeping-a-publishing-key-on-this-device).

Publish again later, same key and same site name, and Spore signs a small record
saying "the newest `blog` from this key is at *this* infohash" and offers it to
peers still on the old version. A reader there sees:

> **"Lara from work" has published a newer version.**
> Published 11 September 2026, signed by `2317-e451-c8f8-2b8c` — the same key as
> the version you are reading. **[Open it]** [Not now]

They are offered it. They are never moved. A signature proves *who* wrote a
version, not that the reader wants to be taken to it — and silently swapping
the page would hand anyone who ever stole the key control over what everyone is
currently reading.

Three things worth being plain about:

- **The name is a claim.** Anyone can put `name=Lara Croft` in their
  `spore.pub`. The key cannot be faked; the name is decoration. That is why the
  fingerprint is shown next to it.
- **It travels between peers, not through the DHT.** BEP 46 resolves successors
  over the DHT, which is UDP, which a browser cannot open at all. The record is
  the identical BEP 44 item — a seeder with UDP can put the same bytes in the
  DHT and an ordinary BEP 46 client resolves it — but in a browser it moves over
  the wire between peers. So an update reaches someone only if a peer they
  connect to holds it. **Keep the old version seeded.**
- **Versions are timestamps, so your clock matters.** There is no counter to
  keep, which is what lets you publish from any machine — but a clock running
  far ahead burns the series until real time catches up.

## Checking who published something

A signed site shows its author in the status bar — their avatar and either the
name *you* gave them or, in quotes, the name the key claims for itself. Click it
and you get the whole picture: the fingerprint, the full public key, which of
their sites you are reading, when this version was published, and whether this
browser has ever seen the key before.

You can give the author your own name for them. It is stored only in your
browser, never published, and it replaces their self-declared name everywhere
you see them. This is the answer to two people both calling themselves Lara: one
becomes "Lara from work" because you said so, and the other stays a claim in
quotes.

**Be clear about what the key proves, because it is less than it looks.**
`spore.pub` is an ordinary file in the torrent. Anyone can put any public key in
a folder and publish it, so its presence does not show that whoever built the
site holds the matching private key. Nothing signs the content itself.

What it names is the only key whose *successors* this site will accept, and the
signature lives on the update record rather than on the page. So a first version
is unauthenticated, trust on first use; someone can copy a site, swap in their
own key and keep the claimed name, producing a different site at a different
address that the protocol cannot tell you is a copy; but nobody can update a
site they do not hold the declared key for, because an update is refused unless
its key matches the one already in front of the reader.

A site that also ships **`spore.sig`** closes most of that. It lists every other
file with the hash of its bytes and signs the list, so copying somebody's key
into a folder of your own text no longer passes: the gate shows **verified**
only when every file matches what that key signed, **declared** when a key is
claimed with nothing behind it, and **broken** when they disagree. It is checked
offline, from the torrent alone, on a first read. Publishing from the gate or
with `tools/seed.mjs` writes it automatically.

What is left is narrow: *whoever holds the key a site declared is exactly who
can move that site's readers forward, and a verified site is exactly the bytes
that key signed.* Whether it is the key you meant to follow
is settled out of band, by comparing the fingerprint with one you got from
somewhere you already trust. That is what the fingerprint and the petname are
for, and it is why a declared `name=Lara Croft` is shown in quotes as a claim
rather than as a fact.

Sites nobody signed say **unsigned** rather than showing nothing, because a
missing signature and a page that has not finished loading should not look the
same.

The design, the threat model and what is deliberately not built are in
[spec/mutable-sites.md](spec/mutable-sites.md).

## Seeding from a server

A browser seeds only while its tab is open. To keep a site up regardless, run a
seeder that stays running — but it has to speak **WebRTC**, because that is the
only transport a browser peer can use. An ordinary BitTorrent client
(transmission, rtorrent, a NAS) cannot serve a Spore site no matter how
correctly it seeds the same infohash. That single fact is what most guides on
this are really working around.

Modern WebTorrent does WebRTC in Node directly, so it takes one dependency and
one line — `webtorrent-hybrid`, which older guides install, is no longer
needed.

### With Docker

There is a published image, so this needs no clone:

```sh
mkdir spore-seeder && cd spore-seeder
mkdir -p site/my-site data && cp -r /path/to/your-website/. site/my-site/

curl -O https://raw.githubusercontent.com/DangerBlack/spore/main/deploy/seeder/.env.example
cp .env.example .env && $EDITOR .env     # name, site, passphrase
chmod 600 .env                           # it holds your signing passphrase

docker run -d --name spore-seeder --restart unless-stopped \
  --env-file .env -v "$PWD/site:/site" -v "$PWD/data:/data" \
  -p 127.0.0.1:8081:8081 dangerblack/spore-seeder:latest

docker logs spore-seeder                 # the magnet is printed at startup
curl -s localhost:8081                   # is it actually serving?
```

`linux/amd64` and `linux/arm64`, so a Raspberry Pi 5 is a perfectly good
seeder. Or from a clone, with compose:

```sh
cd deploy/seeder
cp .env.example .env && $EDITOR .env
mkdir -p site/my-site data && cp -r your-website/. site/my-site/
docker compose up -d
```

Everything is configured in `.env`, so there are no arguments to get wrong and
the passphrase never reaches a command line — where `docker inspect`, `ps`, and
shell history would all have it.

`site/` holds your websites, one folder each, and the folder's name is the
site's name. `data/` holds, per site, a frozen copy of every version published,
plus `versions.json`. **Keep `data/`.** It is what makes each magnet permanent
and what lets readers on an old version ever hear about a new one.

### More than one site

Every folder in `site/` with an `index.html` is a site of its own, all signed
with the one passphrase:

```
site/blog/   →  data/blog/versions/…   the series "blog"
site/cv/     →  data/cv/versions/…     the series "cv"
```

The folder's name is the site's series — what an update addresses — so each has
its own versions and its own successors, and readers of the blog are never
offered the CV. That makes the name part of the site: do not rename a folder
once its site is out, or its readers stay on the version they have. Case does
not count — `Blog` and `blog` are the same series — and the torrent keeps the
name it was first published under, so changing only the case changes nothing
readers see. No spaces, at most 64 bytes, and not `versions`. Two folders that
are the same series are neither published.

A new folder is published at the next look, without a restart. A folder you
remove stops publishing, and what it already published goes on being seeded:
those magnets were handed out, and their readers can still be told about the
newest version. Delete `data/<site>/` to stop that too.

### Moving to one folder per site

A seeder from before this kept one site's files directly in `site/` and its
history directly in `data/`. It moves both itself, once, on the first start of
the new image:

- `site/*` into `site/<name>/`;
- `data/versions.json` and `data/versions/` into `data/<series>/`,

where the series and the name are the `site` and `siteName` recorded in
`data/versions.json` — the ones its readers are on — not whatever `.env` says
now. (The folder takes the series instead of the name when the name is not the
series itself — `My Blog`, or `docs` for the series `blog`; the torrent keeps
the name.) A
`SPORE_SITE` that names another series is refused rather than followed.

Every frozen version moves byte for byte, so every magnet stays what it was and
readers on an old one are still offered the newest. After that `SPORE_SITE` and
`SPORE_SITE_NAME` are not read again, and a second site is one more folder.

It needs `site/` mounted writable, as the compose file now does. Mounted
read-only, nothing in it is moved, the history still is, and the site is
served exactly as before; it says so at startup, and on every start after.

Every check comes before `site/` or the old history is moved, so a seeder that
refuses leaves them as it found them, and an interrupted move finishes on the
next start. (The one thing done earlier is putting a history whose folder is
its series spelled another way — `data/Blog/` for `blog` — where it belongs;
nothing is lost by it.)

It refuses rather than guess:

- a history signed by another key than the passphrase gives — publishing under
  it would leave its readers where they are;
- a `SPORE_SITE` naming another series than the history;
- an `index.html` at the top beside a folder holding a page of its own that the
  site never published — moving it might sweep another site into this one;
- a history in both places.

A site served from the top that starts without its `index.html` there — a
volume mounted late, a deploy that empties `site/` and refills it — waits for
it: nothing is published, its sections are not taken for sites, and the page
is published when it is back.

Once any site has a folder of its own, an `index.html` at the top of `site/` is
not the old layout. It is ignored, with a line in the log saying so, and the
sites go on being served. Copies of a history kept in `data/` — `data/blog.bak`,
a hidden `data/.blog-old` — are yours: left alone, and never seeded.

To do it by hand instead, stop the seeder, then:

```sh
mkdir site/my-site && mv site/* site/my-site/ 2>/dev/null   # everything but my-site itself
mkdir data/my-site && mv data/versions.json data/versions data/my-site/
```

where `my-site` is the `"site"` recorded in `data/versions.json`. Folders named
after the site instead — its `"siteName"`, which is what `SPORE_SITE_NAME` was,
even when that differs from `SPORE_SITE` — are recognised too: the history is
moved to the folder its series names, and the content folder is taken as that
site rather than a new one. The history then records that folder as the site's,
case aside, for as long as it is published from it; rename the folder after
the series and the old name is free again — a new folder called that is a new
site.

Two folders that come out as the same site — a folder named after the series
beside the one its history records, say — are neither published, and the log
names both. Rename the one that is not the site, and it is published as a site
of its own. Picking one would sign the other's content as the next version of
a site it may have nothing to do with. So is the series spelled in another case,
`data/My-Site/`. A slip here costs nothing. An
unreadable history is not seeded, its site is not started over, and the status
reports it under `blocked`. The old
`versions.json` names absolute paths under `/data/versions/`; the seeder finds
each version under its new folder by number, so the file needs no editing.

**Do not start a seeder from before this on the moved layout.** It would find
no history, publish all of `site/` as the first version of a new one, and the
readers of the old versions would hear about none of it.

Nothing needs to be exposed. WebRTC connections are established outbound
through the trackers, so there are no ports to forward. The only published port
is the status endpoint, on `127.0.0.1`.

### Editing the site

Change anything in a site's folder and within `SPORE_WATCH_SECONDS` the seeder hashes
it, publishes it as a new version, signs a successor with your key, and offers
that to anyone still reading an older version. You do not restart anything and
you do not hand out a new link — readers of the old one are told.

It keeps seeding the old versions, up to `SPORE_KEEP_VERSIONS`. That is not
politeness, it is the mechanism: the successor travels between peers, so only
something holding the version a reader is on can tell them there is a newer
one. Drop the old version and the news reaches nobody.

Without `SPORE_PASSPHRASE` the site is still served, and new versions are still
published — but nothing is signed, so nobody is ever told about them. Readers
have no key to check a successor against.

Verified end to end: a browser opened version 1 from this seeder, the file was
edited on the server, and the offer appeared in the browser a few seconds later
without touching the tab.

### Is it alive?

A seeder's characteristic failure is not crashing. It is staying up while
serving nothing, and every log line reading healthy while it happens. So it
answers on `SPORE_STATUS_PORT` with what actually matters:

```sh
curl -s localhost:8081
{
  "signed": true, "complete": true, "peers": 2, "uploaded": 15982,
  "sites": [
    { "site": "blog", "publishing": true, "current": "de1306c4…", "offering": 1,
      "versions": [ { "infoHash": "27f3c615…", "complete": true, "peers": 1 }, … ] },
    …
  ]
}
```

With one site, its `site`, `current`, `offering` and `versions` are also at the
top level, where a monitor written for a one-site seeder reads them. A history
that exists and could not be taken up is listed under `blocked`, and makes
`complete` false.

`complete: false` is the one to alert on: some version of some site does not
verify, or a site has nothing to serve. It is also the Docker `HEALTHCHECK`,
so `docker compose ps` reports `healthy` rather than merely `Up`.

That check exists because the failure was real and cost an afternoon: the
seeder was announcing a torrent it could not read a single byte of, reporting
itself complete the whole time, because `progress` comes from the piece map
built while hashing rather than from the disk. It now reads every file back
before announcing it, and refuses to publish a version it cannot read.

## Keeping a site

Spore writes nothing to disk by default — no cache, no history. **Keep offline**
is you deciding otherwise for one site: its contents are stored in IndexedDB, it
opens instantly with no peer online, and it is seeded from the moment Spore
starts rather than only once someone else turns up.

It asks before it does that, because it is not free: the site's contents sit on
your device where anyone using the browser profile can read them, and you
announce that you hold it every time Spore opens rather than only while reading.
**Forget** deletes the record and every stored byte. Full reasoning in
[SECURITY.md](SECURITY.md#keeping-a-site-on-this-device).

This is not the same as always-on availability: a kept site is still only
reachable while one of your tabs is open. For a site that stays up with no
browser open at all, run the seeder — see
[Seeding from a server](#seeding-from-a-server).

Keeping a site does not cost you the ability to pass it on. The list links to
the magnet the site was kept with — trackers and all — and **Share** in the
status bar hands you a link for whatever is on screen, however you got there.
A bare infohash is not a substitute: it names the content and says nothing
about where to ask for it, so it opens on the device that already has the
bytes and is useless to anybody else.

## Browser support

| | Chrome / Edge | Firefox | Safari (macOS, iOS) |
|---|---|---|---|
| **Open and publish sites** | **86** | **98** | **16** |
| Signatures: publishing signed, checking who signed | 137 | 129 | 17 |
| Publishing from a `.zip` | 103 | 113 | 16.4 |

Below the first row the gate does not start, and says so by name: a browser
missing something it needs gets "This browser is too old for Spore" and what
is missing, rather than a page stuck on "Starting…". Below the other rows the
gate still works and that one feature explains itself: without Ed25519 a signed
site reads as *cannot check here*, never as altered, and signing refuses before
deriving a key.

Where the numbers come from — worked out, not guessed, from what the code and
the vendored WebTorrent actually use, looked up in
[MDN's compatibility data](https://github.com/mdn/browser-compat-data):

- **Chrome 86** — `Element.replaceChildren`; the WebTorrent bundle's syntax
  (logical assignment, class fields) needs 85.
- **Firefox 98** — `<dialog>.showModal()`, which the gate's questions use.
- **Safari 16** — class fields in the WebTorrent bundle's syntax.
- **Ed25519 in WebCrypto** — Chrome 137, Firefox 129, Safari 17.
- **`DecompressionStream('deflate-raw')`** — Chrome 103, Firefox 113, Safari 16.4.

Without [`js/polyfills.js`](js/polyfills.js) the first row would be Chrome
140, Firefox 133, Safari 18.2: the bundle calls `Uint8Array.prototype.toHex`,
`toBase64` and `Uint8Array.fromHex`, all about a year old, and nothing opens
without them. It also calls `AbortSignal.timeout` (Chrome 124) when a magnet
names a web seed. The polyfills cover exactly those four, only where missing.

**Upgrading WebTorrent moves these numbers.** After replacing
`vendor/webtorrent.min.js`, look for built-ins newer than the table (the
bundle's method names survive minification, so a search works), and run
`node tools/e2e.mjs --only-older`, which simulates the older browsers in a
current one.

## What this is not

- **Not anonymity.** Peers in a swarm see each other's IP addresses. Spore
  protects *content* from being taken down; it does not hide who publishes or
  reads it. Do not use it as if it did.
- **Not persistent by itself.** A site is up only while somebody seeds it.
  Browser peers reach only other WebRTC peers, and a tab stops seeding when it
  closes: close every tab that has a site open and it goes dormant until
  someone with a copy opens it again. For a site that has to stay up, run the
  seeder on a machine that stays on — see
  [Seeding from a server](#seeding-from-a-server).
- **Not self-updating.** A magnet addresses fixed bytes, so an edited site is a
  new address. A signed site can offer its readers the newer version — see
  [Updating a site](#updating-a-site) — and they choose whether to follow it.
  An unsigned site stays exactly as it was published.
- **Not in search engines, and no link previews.** Crawlers and preview bots
  neither run the gate nor join a swarm, and the site is named in the URL
  fragment, which never reaches a server. That is the same property that keeps
  the gate's host from learning what you read, so it is not going to change.
  A publisher who wants to be found can also put a copy on an ordinary host,
  with the Spore link as the one that cannot be taken down.
- **Not a replacement for IPFS.** IPFS is the more capable system and solves a
  different problem: reading content without trusting the server that sent it.
  Spore is a bet on one difference — that a reader should become a host — and
  [WHY_IPFS.md](WHY_IPFS.md) measures how wide that difference is, including
  three things we believed about IPFS that turned out to be false.

## Checking it still works

The security model is a set of claims about what a browser will and will not
do, so it is checked in one rather than argued about:

```sh
npm install                    # dev dependencies, needed only for this
npm test                       # or: node tools/e2e.mjs --chrome /path/to/chrome
```

It publishes `example-site/`, opens it the way a reader would, and asserts each
guarantee: the site renders from the swarm with its stylesheet and images,
scripts stay dead until opted in, an off-site image is refused, and a site
cannot climb out of its own torrent into another one. Signing and updates are
driven through the gate's own UI across three browser contexts — one publisher,
one reader who is offered the successor, one who expects a different author and
must refuse it.

It runs a **local tracker** for the duration. The two public `wss://` trackers
are this project's most fragile dependency, and a suite that fails when one of
them is having a bad afternoon teaches nobody anything. What is exercised —
real WebRTC between real browser peers — is the same either way.

## Releases and the release key

The gate is code your browser runs, fetched from whoever hosts it, so it can
be no more trustworthy than that host — unless you can check it. Each release
lists every file a browser runs, with its SHA-256, in `release/SHA256SUMS`, and
that list is signed with the release key. With the list and the key you can
check a mirror, or your own copy, with `ssh-keygen`, `curl` and `sha256sum`
alone. How, and what that does and does not prove:
[SECURITY.md, Trusting the gate](SECURITY.md#trusting-the-gate).

### Release key

Not published yet: until it is, no release is signed, and no mirror can be
checked this way. When it is, it goes here as the one line `allowed_signers`
needs, and in places its holder controls independently of this repository:

    spore-release ssh-ed25519 <public key>

### Making a release (maintainer)

The key is held offline, on the maintainer's own machine, never in CI — the
way Tor signs its releases. A key held where the gate is built would fall with
the host it is meant to guard against.

```sh
# Once: the key.
ssh-keygen -t ed25519 -C spore-release -f ~/.ssh/spore-release

# Each release, after bumping GATE_VERSION, on the commit that will be served:
node tools/release-sums.mjs                 # writes release/SHA256SUMS
ssh-keygen -Y sign -f ~/.ssh/spore-release -n spore-gate release/SHA256SUMS
git add release/ && git commit -m "release: sign <GATE_VERSION>"
```

The list is kept current between releases, not only at them: the test suite
fails if `release/SHA256SUMS` does not match the gate's files, or does not name
exactly the files the gate loads. So a change to a gate file comes with
`node tools/release-sums.mjs`, and a release is then only the signature. A
signature left over from an older list no longer verifies, which is correct:
that code is not what was signed.

## Layout

```
index.html          the gate
app.css
sw.js               service worker: serves the swarm, sets each site's CSP
js/
  app.js            wiring: fragment routing, address bar, publish, status
  swarm.js          WebTorrent client and worker registration
  site.js           finds a torrent's entry page
  viewer.js         the sandboxed iframe
  policy.js         per-site script opt-in, and the bridge to the worker
  publish.js        a folder, a zip or loose files → seeded torrent
  zip.js            reads a .zip with DecompressionStream, no dependency
  keep.js           opt-in offline storage: keep, forget, restore on boot
  idb.js            IndexedDB — the only thing that writes to disk
  magnet.js         parsing whatever the user pasted
  config.js         trackers and timeouts
  identity.js       ed25519 keys from a passphrase, spore.pub, fingerprints
  record.js         BEP 44 signed records: sign, encode, verify
  bencode.js        canonical bencode, because a signature covers exact bytes
  updates.js        sp_update: moving signed successors between peers
  authors.js        keys this browser has met, and their highest version
  me.js             the identity signed in to this tab (memory only)
deploy/gate/        container that serves the gate (nginx)
deploy/seeder/      container that seeds one site, permanently
vendor/             WebTorrent, committed verbatim (see vendor/README.md)
tools/serve.mjs     dev server
tools/e2e.mjs       browser check of both MVP promises and the security model
tools/seed.mjs      seed sites from a server: signs, versions, health endpoint
tools/release-sums.mjs  the list of files a release signs (release/SHA256SUMS)
release/            that list, and its signature once the release key signs it
spec/               protocol drafts, for anyone writing a second gate
WHY_IPFS.md         how Spore differs from IPFS, measured rather than argued
example-site/       the Spore whitepaper, published through Spore
example-music/      Mycelium, a music player that reads albums from other torrents
```

There is no build step and no dependency to install. Clone it, serve the
directory, and it is the same gate — which is the point: any mirror runs it
identically.

`package.json` lists dev dependencies, and they are only for `tools/` and
`deploy/`: the browser check, the local tracker it runs, and the server seeder.
None of them is needed to host or mirror the gate.

## License

MIT.
