# Security model

Spore renders code and markup written by strangers. This document says what the
gate defends against, how, and — just as importantly — what it does not defend
against. Every claim here corresponds to something in the code; where a defence
is incomplete it is written down as incomplete rather than left implied.

## What we are protecting

1. **The reader's network identity from the *content*.** A site must not be able
   to make the browser touch anything outside its own torrent. This is the
   priority: it holds even when JavaScript is off, because an `<img>`, a
   `background-image`, a webfont or a form is enough to report a reader's IP
   address to a third party.
2. **The gate from the site.** A hostile site must not be able to reach the
   address bar and controls, or read another site's files.
3. **Integrity of what is shown.** A magnet addresses content by hash, and
   WebTorrent verifies every piece against it. Bytes that do not match are not
   rendered — there is nothing to trust about the peer that sent them.

## What we are *not* protecting

**Anonymity.** Peers in a swarm see each other's IP addresses; that is how
BitTorrent works. Spore makes content hard to take down. It does not hide who
published it or who is reading it, and it must never be described as if it did.

**The gate you load.** Every protection below is code the gate runs, and a
browser runs whatever the gate's host sends it. See
[Trusting the gate](#trusting-the-gate).

## The chokepoint

Everything a site loads is a request to `/webtorrent/<infoHash>/<path>` on the
gate's origin, answered by [`sw.js`](sw.js). A service worker sees *every*
request its clients make, which is why the gate does not rewrite HTML or invent
custom elements to fetch resources: there is no request it could overlook, and
response headers — where the policy actually lives — are ours to set.

## Layer 1 — Content-Security-Policy, per site

`sw.js` attaches a policy to every response:

```
default-src 'none';
base-uri 'none'; object-src 'none'; form-action 'none';
frame-ancestors <gate-origin>;
img-src     'self' data: blob:;
media-src   'self' blob:;
font-src    'self' data:;
style-src   'self' 'unsafe-inline';
frame-src   'self';
child-src   'self';
script-src  'none'  |  'self' 'unsafe-inline'   (opt-in)
connect-src 'none'  |  'self'                   (opt-in)
worker-src  'none'  |  'self'                   (opt-in)
```

Why it is written this way:

- **`default-src 'none'` with an explicit allowlist.** Anything we did not think
  of is denied rather than allowed. New CSP-governed features arrive denied.
- **No external origins anywhere.** This is the egress block, and it is the job
  CSP does here. It applies to images, stylesheets, fonts, media and frames, not
  only to scripts.

### Why isolation between torrents is *not* done with CSP

The first version pinned every source to `<gate-origin>/webtorrent/<infoHash>/`
and leaned on CSP path-prefix matching to keep one torrent out of another's
files. Chrome and Chromium enforce that correctly. Firefox refused a site's own
worker-served stylesheets and images under the same policy — `site.css` and
`leaf.svg` came back `NS_ERROR_CONTENT_BLOCKED`, and pages rendered unstyled
with broken images, while an identical path-scoped policy over plain HTTP
worked fine in Firefox. Adding `'self'` fixed it, which is what identified the
path-scoped source as the cause.

A boundary that one browser enforces and another over-enforces is in the wrong
place. The check moved into the worker, below.
- **`'unsafe-inline'` for styles.** Real static sites use `<style>` blocks and
  `style=` attributes, and forbidding them would break most of the web we want
  to host. A stylesheet cannot exfiltrate by itself: what it may *load* is still
  pinned to the torrent, and `form-action 'none'` closes the CSS-injection
  trick of submitting a form to a third party.
- **`form-action 'none'`.** A form is a network request a reader can be talked
  into making.

`Referrer-Policy: no-referrer` and `X-Content-Type-Options: nosniff` are set on
the same responses. The `Access-Control-Allow-Origin: *` that WebTorrent would
otherwise send is narrowed to the gate itself.

## Layer 2 — the worker refuses cross-torrent reads

Sites share the gate's origin (see below), so nothing in the platform separates
them by default. `sw.js` does it directly: before serving
`/webtorrent/<A>/<path>`, it works out which torrent is asking and refuses with
**403** if that is some other torrent `<B>`.

Who is asking comes from `event.clientId`, which names the document making the
request — the worker's own view of it, not anything the site can set. Navigation
requests arrive with no client, so the referrer stands in; that is why responses
carry `Referrer-Policy: same-origin` rather than `no-referrer`. Nothing leaks by
doing so, because a site cannot reach anything off this origin anyway.

This holds in the hardest case — a site with scripts enabled, whose
`connect-src 'self'` permits same-origin requests. It may read its own torrent
(`200`) and is refused another's (`403`), and `tools/e2e.mjs` asserts exactly
that pair. It behaves identically in every browser, because it is our code
rather than a policy feature we hoped was uniform.

The one exception is a grant the reader gives: a site with scripts on may ask
to read another torrent, and once the reader agrees, the worker serves it that
torrent's files. It still never serves them as a page. See "Sites that read
other torrents" below.

## Layer 3 — the sandboxed iframe

Sites render in an iframe whose sandbox grants only `allow-same-origin`
(plus `allow-scripts` when opted in). Everything else is withheld: no top-level
navigation, so a site cannot replace the gate; no popups, which would otherwise
be an egress channel CSP does not cover; no forms, no downloads, no plugins, no
pointer lock, no modals.

### Links out of a site: asked, then followed

The egress block is about what a site makes the browser load **without the
reader deciding**: an image, a font, a stylesheet, a `<meta http-equiv=refresh>`
redirect. All of those still leak the reader's IP address to a third party, and
all of them are still refused.

A link the reader clicks is a different thing: a choice to go somewhere. The
sandbox used to refuse those as well, silently, which made every link out of a
site dead (only a middle click got through). Now the gate handles them:

- **The gate listens for clicks in the site's frame.** On the shared origin the
  listener is the gate's own code, attached to the frame's document, so it runs
  whether or not the site may run any. With content isolation on, `relay.js`
  listens and hands the link to the gate. Both apply one rule, `linkLeaving` in
  `viewer.js`.
- **Only a real click counts** (`event.isTrusted`). A script can call `.click()`
  on a link, but that is not the reader choosing to leave, so it gets the old
  behaviour: nothing. The site's own links (anything under its torrent's
  prefix) are not touched.
- **An outside link opens a dialog** that names the host and shows the whole
  address, so a look-alike cannot hide in a truncated one. It says the site will
  see the reader's IP. The way out is a real link in the dialog, with
  `target=_blank rel="noopener noreferrer"`: a new tab, no referrer, no opener.
  It is not `window.open` after a `confirm()`, which a popup blocker stops if the
  reader takes a few seconds to decide.
- **A link to another Spore site** — a `magnet:`, or any gate's URL whose
  fragment holds one — asks as well, then opens **on this gate**. The gate the
  author wrote into the link is never used. Opening it joins that site's swarm,
  which is exactly what pasting its magnet would do, and the dialog says so.
- **Anything else is refused as before**: a same-origin page outside the
  torrent, `javascript:`, `mailto:`.

With content isolation on, the relay's report names the relay that sent it. The
gate acts only on the relay its frame holds now, the same rule as for page
reports. A site with scripts on shares the relay's origin, so it could post a
fake report. The most that does is open the dialog, which still needs the
reader's click.

Middle-click, Ctrl/Cmd/Shift-click and "open in new tab" belong to the
browser, not the page. On an ordinary web link they bypass the question
exactly as the middle click always did, so as not to intercept one form of the
same request and not the other. The tab they open receives no referrer:
responses carry `Referrer-Policy: same-origin`. On a link to another Spore
site a modifier is still intercepted, because the browser would hand it to the
operating system's torrent client, or open it on the gate its author wrote,
rather than on this one.

### WebKit will not serve a sandboxed frame

Measured with two frames in one document differing only in the attribute:
WebKit served the plain one and answered the sandboxed one with the host's 404;
Chrome and Firefox served both. Since every browser on iOS is WebKit, layer 3
is unavailable there, and a site shown inside it would never render.

Spore detects this by trying, not by reading the user agent, and asks the
reader before showing anything. What the fallback actually costs, measured the
same way: a clicked link can open an outside tab, and that site sees the
reader's IP. Nothing else moves. Scripts stay impossible, requests stay inside
the torrent, and a site still cannot navigate itself elsewhere — that last one
is held by the gate's own `frame-src 'self'`, not by the sandbox. The per-site
script permission is withdrawn entirely in this mode.

Declining is respected: the site is downloaded and verified, and not displayed.

### Why `allow-same-origin` is there — and why it cannot be removed

The design one would reach for first is a fully sandboxed frame with an opaque
origin. Chrome answers it directly:

> Service worker is disabled because the context is sandboxed and lacks the
> `allow-same-origin` flag.

A document with an opaque origin is never controlled by a service worker. Its
navigation is not intercepted and neither is any subresource, so the site loads
nothing at all — this is verified behaviour, not a guess. Serving the sandbox
flags through `Content-Security-Policy: sandbox` on the response fails the same
way one step later: the document itself arrives, then every stylesheet and image
inside it 404s.

So content shares the gate's origin, and isolation comes from the two layers
above rather than from the origin boundary.

**With scripts off — the default — this is sound.** There is no code inside the
site that could make use of the shared origin: scripts are blocked twice over,
by the sandbox and by `script-src 'none'`.

## The known hole: sites with scripts enabled

Scripts are off until the reader turns them on for one specific infohash, and
the gate states the trade-off before accepting.

A site running with scripts shares the gate's origin, so it can reach
`window.parent` and tamper with the gate's own chrome — the address bar above it
is no longer trustworthy. And because `localStorage`, IndexedDB and the service
worker registration belong to the origin, not to a site, the reach is not
limited to the site that was granted scripts:

- It can read and rewrite what Spore stores for **every** site: kept sites,
  which authors the reader trusts and how far each series has advanced (so it
  can make a genuine update from someone else look like a replay and be
  refused), and which other infohashes may run scripts.
- It can unregister the service worker every open Spore tab depends on, and
  keep doing so. The gate notices and re-registers, but a site that repeats
  the call can keep other tabs from rendering for as long as it stays open.
- If a publishing key is kept on this device, it can *use* that key — not
  export it — to sign whatever it likes. Signing is not network egress, so no
  CSP directive applies to it.

- It can reach the network after all, through the gate. Its own requests are
  held to its origin by `connect-src`, but `window.parent` is the gate, whose
  policy allows a WebSocket to any host (`connect-src … ws: wss:`), because
  trackers can be anywhere. `new parent.WebSocket('wss://anyone')` opens, and
  so does joining a swarm through the gate's client. So it can send the
  reader's IP address, and anything it read here, to whoever it likes.
  `tools/e2e.mjs` checks that this is so, to keep the warning true.

The question the gate asks before enabling scripts says all of this, because a
reader deciding whether to trust one site is in fact deciding whether to trust
it with all of the above. On a shared-origin gate, turning scripts on gives the
site everything Spore has, and the question says that too. What still holds:

- Its own loads stay on this origin: `connect-src` and every other fetch
  directive stop a script from loading anything off it directly. That
  matters for a site with scripts *off*, which has no `parent` to borrow
  from. With scripts on, the item above applies.
- It cannot read another torrent's files through the worker, unless the reader
  granted it that torrent (see "Sites that read other torrents"). On this
  origin it could write itself a grant, as it can rewrite anything else Spore
  stores.
- It cannot install a service worker of its own: a registration's script fetch
  bypasses the active worker and hits the network, and even if it did not, the
  scope of a script under `/webtorrent/<hash>/` is limited to that path because
  the gate never sends `Service-Worker-Allowed`.
- The permission is keyed by infohash, so it is bound to the exact bytes it was
  granted to and cannot be transferred to different content.

**The fix is a second origin for content**, which turns the shared-origin
problem into a real boundary. It has to be one origin *per infohash*, not one
shared second hostname, or sites would share an origin with each other instead
of with the gate — which means wildcard DNS, wildcard TLS and a cooperating
proxy, so it can only ever be an option for mirrors that run those, never the
default on a plain static host. What it takes is worked through in
[spec/second-origin-isolation.md](spec/second-origin-isolation.md).

This is also the reason the next section exists: anything a script can reach on
this origin includes whatever Spore has stored there.

### Content isolation, where a mirror turns it on

`CONTENT_ISOLATION` in `js/config.js` implements that fix as an option, off by
default. With it on, the gate frames `<infohash>.<content domain>/relay.html`,
which frames the site from the same origin, and the browser's origin boundary
separates the site from the gate and from every other site. What then holds,
each item checked by `tools/e2e.mjs`, and each check confirmed to fail when the
code behind it is removed:

- A site with scripts on cannot read or write the gate's `localStorage`, reach
  its document, or see its service worker — including after setting
  `document.domain`, which Firefox honours and Chromium ignores. The gate never
  sets `document.domain`, and must not: relaxation needs both sides.
- The site's origin serves one torrent, the one in its hostname. Its worker
  refuses any other; the gate independently refuses too.
- The gate answers only the relay frame it created, identified by
  `event.source`, and takes the infohash from `event.origin` — which a page
  cannot forge — never from the message.
- The site's worker asks the relay, not the site, for files and for the scripts
  policy, so a scripted site cannot answer those questions ahead of it.
- Relayed requests are served by WebTorrent's own `wrapRequest`, the same code
  as the shared-origin path, so ranges and streaming are not reimplemented.

- The relay removes any other service worker registration on its origin before
  showing the site, so one a scripted site planted cannot outlive the reader
  turning scripts off.
- Content mode in `sw.js` needs an infohash *hostname* as well as relay.html's
  `?gate=` query. A scripted site on the shared gate origin can register the
  worker with any query, but cannot change the gate's hostname, so it cannot
  turn the gate's worker into one that refuses every tab.
- The gate refuses to boot if `CONTENT_ISOLATION.gate` is not its own origin,
  rather than letting every relay answer to a page that is not listening.

**The content domain must be a different registrable domain from the gate's.**
The origin boundary holds either way, but the *site* boundary does not: under
the gate's domain a site could set cookies the gate receives (enough of them to
make the host refuse the gate's own requests), and Chromium isolates processes
per site, not per origin. The gate refuses a content domain under its own; a
sibling under a shared parent cannot be detected without the Public Suffix
List, so the documentation says it instead.

**Residual, unless the content domain is on the Public Suffix List:** every
site shares that one registrable domain with every other. Two sites with
scripts on can then set and read a cookie on it to recognise the same reader,
and one can fill it with cookies until the content host refuses requests,
blanking every isolated site for that reader until cookies are cleared.
Listing the domain, as `github.io` is, makes each site its own site and closes
both.

What it does not change: the relay is not a boundary between the site and
itself — a scripted site shares the relay's origin and can reach it, which
affects nothing but that site. Nor is a site stopped from sending the gate as
many requests for its own files as it likes; that costs the gate tab work and
reaches no one else's data, and a scripted page could burn its own tab anyway.
Egress, CSP and the sandbox are as before.

Beyond the suite, it has run on a real deployment behind Traefik with Let's
Encrypt certificates, opened from Firefox for Android and Firefox desktop.

Not yet verified: **WebKit.** Chromium 151 and Firefox 142 were measured;
whether WebKit registers and applies a service worker inside a third-party
cross-origin frame has not been, because no WebKit was available. Until it is,
treat isolation on iOS as unproven. The content host must also serve the relay
and nothing else (`deploy/gate/content-isolation.conf.example`), since a
worker registered from a torrent path is fetched from that host.

## Sites that read other torrents

A site may ask to read another torrent: a music player playing an album
published apart from it, say. The design, and what it leaves out, is in
[spec/apps.md](spec/apps.md). In short:

- Only a site with scripts on can ask. It posts `app/open` with a magnet to
  its `parent`, which is the gate, or the relay with isolation on. The gate
  hears only the viewer's own site. It takes the asking torrent from the frame
  (shared origin) or from the relay's origin (isolation on), never from the
  message.
- The gate asks the reader with its own dialog, a `<dialog>` in the gate's
  page and not `confirm()`, which would stop the gate answering its worker.
  The dialog names the site and the torrent, lists the magnet's trackers by
  their whole address, says that the swarm and those trackers will see the
  reader's IP address and that the site can read every file, and says how to
  take the permission back. Names lose format characters and quotation marks,
  so they cannot speak in the gate's voice. A no is not remembered; one
  question per site at a time, and **Stop this site asking** turns the site's
  scripts off.
- The grant is stored against both infohashes (`spore.reads-allowed`). It is
  forgotten when the site's scripts are turned off, and it counts only while
  they are on.
- The gate joins the torrent with a magnet it builds itself: the infohash, its
  own trackers, and those `wss://` trackers of the site's magnet that the
  reader agreed to, each named in the dialog. A tracker not agreed to is never
  called: under an existing grant, a new one is asked about again. Web seeds
  and anything else in the site's magnet are dropped.
- Taking a grant back (scripts off, in this tab or another) closes the
  torrents the gate joined only for that site, so the trackers agreed to for
  it stop hearing from the reader. A request still joining is told so.
- A site may ask to keep a torrent it reads on this device, or to forget one
  (`app/keep`, `app/forget`). The reader is asked every time, with what
  keeping costs (stored here, seeded at every start, announced again and
  again). There is no standing permission: a site that could keep at will
  could fill the disk and make the reader announce what it chose, and one
  that could forget at will could delete what the reader kept themselves.
  What is kept is the reader's: it stays when the site's grants go, and is
  forgotten from the gate's Kept list. It goes on announcing to the trackers
  the reader let the site use for it, at every start, so the question names
  each of them. A site reading a torrent can tell whether it is kept here,
  whoever kept it.
- The worker (shared origin) or the gate's `relayRequest` (isolation on)
  checks the grant on every request. It refuses another torrent's file when it
  would run: shown as a page (`document`, `iframe`, `frame`, `object`,
  `embed`) or started as a worker (`worker`, `sharedworker`,
  `serviceworker`). A grant never puts one torrent's pages on another's
  origin, and never lets a site borrow another's identity, and its grants,
  through a worker.

How much the grant holds depends on the mode, and nothing pretends otherwise:

- **With content isolation on** it is enforced. The site runs on its own
  origin and cannot reach the gate's storage, its dialogs or its client. The
  gate answers a content origin only about its own torrent and the ones it was
  granted, and the site's own worker cannot widen that, because the gate is
  what decides.
- **On the shared origin** it is an agreement with a well-behaved app, not a
  cage. A scripted site there can already join any swarm through the gate's
  client, or write itself a grant (see "The known hole"). Apps add no power it
  did not already have.

Either way, reading another torrent means joining its swarm, and its peers see
the reader's IP address. The dialog says so.

`tools/e2e.mjs` checks the following on both halves, each seen failing with
its check removed:
- the read is refused before the grant, after scripts go off, and when the
  scripts permission is gone some other way;
- the grant is not given for a page or a worker;
- the magnet's trackers are named and used only once agreed to, and a new
  one under an old grant is asked about;
- the gate ignores a request that comes from anything but the viewer's site.

## The gate's own policy

The gate declares its policy in a `<meta>` tag in `index.html`, because a static
host cannot be relied on to send headers and the policy has to travel with the
bundle to every mirror. `connect-src` there must allow arbitrary `wss:`: tracker
URLs come out of whatever magnet the reader pasted.

## Privacy of the address itself

The site reference lives in the URL fragment (`https://gate/#<magnet>`).
Browsers never send a fragment to the server, so whoever hosts or mirrors the
gate does not learn which site is being read. Navigating between sites only
rewrites the fragment; the gate is never reloaded.

Trackers are the exception: joining a swarm tells the tracker, and every peer,
which infohash you want. This is inherent to BitTorrent, not something the gate
can paper over.

**Reading a site also seeds it.** Once a site's pieces are verified, the gate
keeps offering them to the swarm — that is how a site survives its publisher
closing their tab, and it is objective, not a side effect. But it means you go
on announcing that you hold that infohash for as long as the tab is open, past
the point where you have navigated away to something else. Every site opened in
a tab is seeded until that tab closes.

If that announcement is a problem for a particular site, close the tab.

**A large site shows roughly what you read of it.** A site over 50 MB is
fetched only as it is read (`WHOLE_SITE_BYTES` in `js/config.js`), and
BitTorrent peers tell each other which pieces they hold. So the other peers of
a large site can work out, roughly, which of its files you have — which pages
you read. A reader of a small site downloads all of it and gives nothing away
about which pages they looked at. The cost of the alternative, making everyone
download all of a very large site to read one page of it, is what keeps this
the default above the threshold.

## Keeping a site on this device

By default Spore writes **nothing** to disk. A site you read lives in memory and
is gone when the tab closes. There is no cache, no history, no record of what
you opened.

"Keep offline" is the reader deliberately changing that, for one site, after
being told what it means. It is off by default, it is per infohash, and it is
never inferred from behaviour — visiting a site often does not start keeping it.

What it buys: the site opens instantly, works with no peer online, and is seeded
from the moment Spore starts rather than only once someone else shows up. For a
site you care about surviving, that is the difference between depending on a
stranger's open tab and depending on your own.

What it costs, and both are real:

- **The site's contents are written to this device**, in IndexedDB under the
  gate's origin. Anyone who can use this browser profile can read what you have
  kept. This is the only durable trace Spore leaves.
- **You announce it, repeatedly.** A kept site is seeded on every launch, not
  only while you are reading. Over time that is a much stronger signal to
  trackers and peers that this device holds this content than a single visit.
- **You are hosting it.** Whatever is in that torrent, your device serves to
  strangers who ask.

"Forget" deletes the record and every stored byte, and the code deletes chunks
by key range rather than relying on the record alone, so nothing is orphaned.
The gate asks the browser for persistent storage when you keep something; the
browser may refuse and may evict later, so a kept site is never promised to be
there forever.

The metadata (`.torrent`) is stored alongside the pieces, which is what lets a
kept site come back without asking a peer for it first.

## Keeping a publishing key on this device

Signing is optional, asked once per publication, and by default the key exists
only for as long as the passphrase sits in memory — it is derived, used, and
never written anywhere. A publisher can choose to keep it, so that everything
published from this browser is signed without retyping. That choice has a cost,
and the gate states it before accepting.

**What is stored is a non-extractable `CryptoKey`, not the passphrase and not
the key bytes.** It is imported with `extractable: false` and put in IndexedDB
by structured clone. The browser will sign with it and will not export it — not
to us, not to a script, not to anything. So it cannot be copied out and used on
another machine, and it cannot be exfiltrated and kept after the fact.

**It can still be used, in place, by anything running on this origin.** That is
not hypothetical here. The gate has to serve sites from its own origin — a
service worker cannot reach an opaque one — so a site the reader has granted
scripts to is same-origin with the gate and can reach its IndexedDB. Enabling
scripts for a hostile site while a key is kept means that site can sign as the
publisher for as long as it runs.

What follows from that:

- **There is no revocation.** A record signed while the key was reachable stays
  validly signed forever. Ed25519 signatures do not expire and there is no
  authority to complain to.
- **Forgetting actually ends it.** Because the key cannot leave the browser,
  deleting it is a real remedy rather than a gesture — unlike a stolen
  passphrase, which is compromised permanently the moment it is read.
- **The advice is specific**: do not keep a key in a browser where you enable
  scripts for sites you do not trust. Those are the same two switches, and they
  are dangerous together rather than apart.

The second origin for content closes this the same way it closes the section
above, and for the same reason.

## Trusting the gate

The gate is a web page, and it is the code that does everything on this list.
It reads the magnet from the fragment, draws the site, checks signatures,
paints the ✓, and signs with a key you let it remember. A gate whose host is
compromised, or dishonest, can therefore:

- see which sites you open;
- show you a forged site under a ✓, because the check that would catch it runs
  in the same code;
- **use** a publishing key remembered on the device. The key is a
  non-extractable `CryptoKey`, so it cannot be copied out and kept, but it can
  sign, in place, for as long as the gate runs — and that reaches past you. A
  signed update record, or a successor site signed with that key, is offered
  to every reader of your signed sites, on every gate, and a reader who takes
  the offer takes the forgery. See
  [Keeping a publishing key on this device](#keeping-a-publishing-key-on-this-device):
  there is no revocation.

What it cannot do is change what is already published. A magnet names fixed
bytes, and every peer checks pieces against the infohash, so the site at a
given link is the same site for everyone, on every gate. A compromised gate
misleads the people who use it about what they see; it cannot alter a site
under its existing link. The one way it reaches other readers is the one
above, through a key it was allowed to hold — which is a reason to publish
from a gate you run yourself, and not to keep a key on a mirror you do not.

### Why the browser cannot pin it

The web has no code signing for pages. Every visit runs what the server sends.
A service worker cannot guard against this either: the browser fetches
`sw.js` itself, straight from the network, and a worker never sees its own
update. So pinning the gate's hash in the worker at the first visit (the "TOFU"
idea in the roadmap) only holds until the host replaces `sw.js`. The version
Diagnostics shows is reported by the gate about itself, so a dishonest gate can
report whatever it likes. Nothing inside the page can vouch for the page.

### Trusting it less

**Run your own.** This is the strong answer. Clone the repository, check the
copy against a signed release (below), and serve it locally:

    git clone https://github.com/DangerBlack/spore && cd spore
    node tools/serve.mjs 8080        # then open http://localhost:8080

`localhost` is a secure context, so everything works, and the code that runs
is the code you have on disk — provided nothing else is already registered
there. A service worker left on `localhost:8080` by an older copy, or by any
other project, would answer the page before the files on disk do. Use a fresh
browser profile, or clear that origin's site data in the browser's own
settings first, or pick a port nothing has used. Not Diagnostics' reset: that
button is part of the page, and a worker already there would serve its own.

**Check a mirror against a signed release.** Each release ships
`release/SHA256SUMS`, the SHA-256 of every file a browser runs, made by
`tools/release-sums.mjs`. It is signed with the release key, which is held
offline by the maintainer and never by CI, the way Tor signs its releases: a
key held where the gate is built would fall with the host it is meant to guard
against. Checking needs standard tools and none of Spore's:

    GATE=https://some-mirror.example/spore
    curl -fsSO "$GATE/release/SHA256SUMS" && curl -fsSO "$GATE/release/SHA256SUMS.sig"
    ssh-keygen -Y verify -f allowed_signers -I spore-release -n spore-gate \
      -s SHA256SUMS.sig < SHA256SUMS
    while read -r sum path; do
      printf '%s  %s\n' "$(curl -fsS "$GATE/$path" | sha256sum | cut -d' ' -f1)" "$path"
    done < SHA256SUMS | diff - SHA256SUMS && echo 'This mirror serves the signed release.'

A mirror with content isolation on serves `relay.html` and its modules from its
content domain too, one origin per site, and those run as well. Check one of
them the same way. A content host serves only what the relay needs, so the
loop skips anything else it does not serve, and reports as MISSING any of the
files the relay cannot run without (the test suite keeps that list equal to
what the relay actually imports):

    SITE=https://$(printf 'a%.0s' $(seq 40)).spore-content.example   # any site's origin
    REQUIRED="relay.html sw.js js/relay.js js/config.js js/isolation.js js/policy.js js/viewer.js"
    while read -r sum path; do
      if ! curl -fsS -o served "$SITE/$path" 2>/dev/null; then
        case " $REQUIRED " in *" $path "*) echo "MISSING  $path" ;; esac      # needed, not served
        continue                                                              # not needed here
      fi
      [ "$(sha256sum < served | cut -d' ' -f1)" = "$sum" ] && echo "ok       $path" || echo "DIFFERS  $path"
    done < SHA256SUMS

**On an isolated mirror, two files differ from the release, by design.** Turning
isolation on means editing `js/config.js` (`CONTENT_ISOLATION`) and
`index.html` (its `frame-src`), so those two can never match what was signed,
on the gate's origin or on a content origin. Every other file must. Check the
two by eye against the release instead — the difference must be those lines
and nothing else:

    curl -fsS "$GATE/js/config.js" | diff <(git show <release>:js/config.js) -
    curl -fsS "$GATE/index.html"   | diff <(git show <release>:index.html) -
    curl -fsS "$SITE/js/config.js" | diff <(git show <release>:js/config.js) -

The last line matters as much as the first: the relay reads the `config.js`
of the content origin it runs on, a separate copy from the gate's, and it can
differ.

That is weaker than a signature, and it is where an isolated mirror asks for
more trust than a plain one. Moving a mirror's settings out of signed code —
into data the signed code reads and checks — would close it, and is not done.

`allowed_signers` holds one line, `spore-release` followed by the release
key's public half. Take that line from somewhere other than the mirror you are
checking, and other than this repository alone, because whoever controls
either can change it. The key is published under "Release key" in the README
and should also be published in places its holder controls independently.

What this proves, and what it does not:

- **It is a spot check.** It shows what the mirror served to `curl` at that
  moment. A dishonest host can serve the signed files to a checker and
  different ones to a particular browser or visitor. Only running your own gate
  from a checked copy closes that.
- **An old release also passes.** Check that the release is current: its
  `js/config.js` carries `GATE_VERSION`, compared against the newest release
  in the repository.
- **Code newer than the last signed release fails**, by design. A mirror that
  deploys every merge runs unsigned code between releases, and this says so.
- **One key, one holder.** Signing is manual and does not scale, which is the
  point. How that key is governed later (several holders, rotation) is an
  open decision, not a solved one.

## Reporting

This is a young project with a deliberately small threat model. If you find
something that breaks one of the guarantees above — especially an egress path
out of a scriptless site, or a way for one torrent to read another — please open
an issue describing the path.
