# Apps: sites that read other torrents

**Status: implemented** (issue #9). Covered by `checkApps` in
`tools/e2e.mjs`, on the shared origin and with isolation on, in Chromium.
This is the design that came out of discussing the issue. It is much smaller
than the one the issue proposes, and the reasons are recorded below.

## The problem

A site can read its own torrent and nothing else. `sw.js` refuses a request
for `/webtorrent/<B>/…` made by a page of torrent `<A>` (`askingTorrent`, 403).
With content isolation on, the gate refuses it in `relayRequest`. That is right
for an ordinary site: one site's files are no business of another.

Some sites need exactly that, though. The first one wanted is a **music player**
that plays an album published as a torrent of its own. The player and the album
are published separately and updated separately. Many players could play one
album, and one player could play many albums.

## The design

A site with scripts on asks the gate to open another torrent. The gate asks the
reader. If the reader agrees, the site may read that torrent's files with plain
relative URLs, like any other resource:

```js
const { port1, port2 } = new MessageChannel()
port1.onmessage = ({ data }) => {
  // { pending: true }  first, when the reader is being asked: wait on
  // then { ok: true, infoHash, name, files: [{ path, length, url }], truncated }
  // or   { ok: false, reason }
  if (data.pending) return
  if (data.ok) audio.src = data.files[0].url
}
parent.postMessage({ spore: 'app/open', magnet: 'magnet:?xt=urn:btih:…' }, '*', [port2])
```

The service worker then streams the file, with byte ranges. So `<audio>` and
`<video>` start playing and can seek before the whole file has arrived, with
no extra code in the app.

### What the gate does with a request

1. **Who is asking.** Only the viewer's own frame is listened to.
   - On the shared origin the asking site is the torrent whose
     `/webtorrent/<A>/` path the frame's document is at, which the gate reads
     from the frame itself, and which must also be the site the gate is
     showing: a scripted site can rewrite its own address with
     `history.replaceState`, and must not pass for another.
   - With isolation on, the message goes to the relay first (the site's
     `parent`). The relay forwards it with the site's port, as it forwards
     the worker's requests. The gate takes `<A>` from the relay's **origin**,
     never from anything in the message.
2. **What is asked for.** A magnet or an infohash. A base32 infohash is
   decoded to hex: the reader is asked about one specific torrent, and the
   grant is stored against its hex infohash.
3. **The question.** If `<A>` already holds a grant for `<B>`, and names no
   tracker not yet agreed to, there is no prompt. Otherwise the gate answers
   `{ pending: true }` at once, so the app can say what is happening, and asks
   with its own dialog, which a page inside the frame cannot draw. It is not
   `confirm()`: that would stop the gate answering its worker while it is on
   screen, and a site's audio would stop with a 403. The dialog says:
   - which site asks;
   - which torrent it wants, with its `dn=` name labelled as the site's own
     claim;
   - which trackers Spore will announce to: its own, and each `ws(s)://`
     tracker the magnet names, by its whole address (one longer than 200
     characters, or Spore's own written again, is not offered; `ws://` only on
     a plain-http gate, where it can work);
   - that the peers and those trackers see the reader's IP address, and that
     what is downloaded is shared like any torrent;
   - that the site will be able to read every file in it;
   - how to take it back.
   One question per site is open at a time; a request that would need another
   meanwhile is refused with a reason saying so. A no is answered and not
   remembered: asking again asks the reader again, because the reader must
   never be locked out of something they decide they want after all. **Stop
   this site asking** turns the site's scripts off, which is the way out of a
   site that keeps asking. Every request that carries a
   port gets an answer, even one the gate drops (not the viewer's site, a
   relay already replaced): an app left waiting cannot tell a question on
   screen from a request that went nowhere.
4. **Joining.** The gate opens `<B>` with the same `openTorrent` as any site.
   It joins with nothing selected, takes small torrents whole and large ones as
   they are read. It builds the magnet itself: the infohash, Spore's own
   trackers, and the magnet's `ws://`/`wss://` trackers **the reader agreed
   to** (at most 8; a browser cannot use HTTP or UDP trackers). Agreed trackers
   are stored with the grant (`spore.read-trackers`). Under an existing grant,
   a tracker not agreed to yet is asked about on its own; a no opens the
   torrent without it and is not asked again in that tab. Nothing else the
   site put in the magnet (web seeds, peer addresses) is passed on. Without
   this a granted site could have the gate connect to any host it named,
   carrying whatever it wrote into the address, with no question asked. Two
   requests for the same torrent at once share one join, hex or base32. A
   torrent in the client keeps the trackers it was added with, and more cannot
   be added to a running one; so a torrent nobody answers is closed when the
   attempt fails, whoever opened it (the address bar too). The next request, with
   trackers agreed to since or the reader's own full magnet, starts afresh.
   While an attempt runs, a later one shares it, trackers and all.
5. **The answer.** The site gets the infohash, the torrent's name and its file
   list. Each file has a `url` the site can use as it is. The list is capped
   at 5000 entries, with `truncated: true` beyond that: enough for an album
   and a little more. Paging through 100k files is for the explorer, later.

The app calls `app/open` every time it starts, whether or not it already holds
a grant. A grant decides whether the reader is asked. It does not keep
anything joined: after a reload, the torrent is joined again on that call.

### Reading

The site reads `<B>`'s files at the URLs it was given:

- **Shared origin:** `sw.js` still works out the asking torrent `<A>` and
  still refuses a read of `<B>`, unless the page answers yes to a grant
  question (`spore/grant-query`). The worker asks on every request, like the
  scripts policy, and fails closed if no answer comes.
- **Isolation on:** the content origin's worker no longer refuses another
  infohash on its own. It forwards the request through the relay, and
  `relayRequest` in the gate decides, with `<A>` taken from the origin. The
  gate is the authority here: a site with scripts on can replace its own
  origin's worker, but it cannot change the gate.

Even with a grant, a read of another torrent is refused when it would **run
what it fetches**: show it as a document (destinations `document`, `iframe`,
`frame`, `object`, `embed`) or start it as a worker (`worker`,
`sharedworker`, `serviceworker`). A grant is about reading another torrent's
files, not about putting `<B>`'s pages inside `<A>`, where they would run
under `<A>`'s policy and on `<A>`'s origin. A worker started from `<B>`'s path
would be worse: on the shared origin the worker counts a client by its URL, so
it would count as `<B>`, read with `<B>`'s grants and hand the result to `<A>`. Navigating to `<B>` stays what it is today: a
Spore link the gate intercepts and opens as a site of its own.

### Grants

- Stored in the gate's `localStorage`, under `spore.reads-allowed`, as
  `{ "<A>": ["<B>", …] }`, keyed by infohash on both sides. A new version of an
  app is a new infohash and asks again. Keeping grants across a signed
  update (`sp_update`) is a possible later step.
- Revoked when the reader turns scripts off for `<A>`. Only a site with
  scripts on can ask, so the two go together. There is no separate list to
  manage yet. A torrent the gate joined for apps is closed when no site holds
  it through a grant any more, and a grant taken back while its torrent was
  still joining ends that request with a no. So the torrents joined for `<A>`
  are closed then too,
  so the trackers agreed to for it stop hearing from this tab, and from every
  other tab of the gate (they hear the change through `storage`). One the gate
  shows, has opened itself, keeps offline or opened for another site stays.
  **Stop this site asking** stops the site that asked, even if the reader has
  moved to another site under the question.
- Honoured only while `<A>`'s scripts are on, whatever turned them off. A grant
  left behind (Diagnostics' reset clears both lists, but storage can be edited)
  is worth nothing on its own.

### Keeping

A site may ask Spore to keep a torrent it reads on this device, so that it
opens with nobody seeding it, and to forget one kept:

```js
parent.postMessage({ spore: 'app/keep', magnet }, '*', [port])   // or 'app/forget'
// → { pending: true }, then { ok: true, infoHash, kept } or { ok: false, reason }
```

It is the gate's own **Keep offline**, asked for by a site:

- Only for a torrent the site may read (a grant) and that is open; anything
  else is refused without a question.
- The reader is asked **every time**, keeping and forgetting alike, in the
  gate's dialog. There is no standing permission to write to the disk or to
  delete from it: keeping writes the torrent to this device and seeds it
  every time Spore starts, and a site that could forget could delete what the
  reader kept from the address bar.
- What is kept is the reader's, not the site's. It is in Spore's **Kept**
  list like any other, it stays when the site's scripts go off and its grants
  with them, and a torrent kept is never closed for an app.
- The question says how much is stored, and names every tracker the torrent
  was opened with beyond Spore's own: the ones the reader let the site use
  for it. A kept torrent announces to them at every start, long after the
  site's grants are gone, so they are agreed to again, here, by name.
- One keep of a torrent at a time; a forget asked during a keep is refused
  until it ends. Forgetting closes a torrent restored from this device,
  whose pieces it deletes.
- The same limits as keeping from the address bar (memory, space) are an
  `{ ok: false, reason }` before the question.
- `app/open` answers `kept` too, so an app can show what is kept. A site
  learns this only for a torrent it may read, but for that one it learns it
  whoever kept it, the reader from the address bar included: what is stored
  here is no secret from a site already reading it.
- A keep gives up when no new piece has come for `KEEP_STALL_MS` (three
  minutes): a swarm whose last seeder left would otherwise hold the torrent,
  and every keep or forget of it, for as long as the tab is open.

## Why this is safe enough, and where it is not

**With isolation on** the grant is enforced. `<A>` runs on its own origin.
The gate answers it only about torrents it was granted, and it cannot touch
the gate's storage or prompts.

**On the shared origin** the grant is a contract with a well-behaved app, not
a cage. A site with scripts on already runs on the gate's origin. It can reach
`window.parent`, the gate's WebTorrent client and the grant store itself, so
it could join any swarm, or write itself a grant, without asking. Apps add no
power such a site did not already have. That is why they exist in both modes,
and why the shared-origin scripts warning has to say how much is being handed
over.

Either way, joining a swarm shows the reader's IP to its peers. The prompt
says so. Spore does not promise anonymity anywhere.

### Known limits

- **Trackers for a torrent already running.** Spore cannot add trackers to a
  torrent in the client. A tracker the running torrent lacks is not offered
  until that torrent ends; an open nobody answers ends within a minute.
- **Two gate tabs and a gate dialog.** While the tab that holds a torrent
  shows one of the gate's own blocking dialogs (Keep, the scripts warning), a
  second gate tab without the torrent answers 404, and after
  `NOT_FOUND_GRACE_MS` that 404 is served: a site's audio stops instead of
  stalling. With one gate tab it stalls and resumes.
- **Keeping and forgetting racing each other.** Keep and forget run one at a
  time per torrent, and the gate re-checks after every answer, but the order
  in which a keep, a forget, a restore from disk at start, turning scripts off
  and moving to another site can interleave is large. Seven review rounds
  closed the orders they found; the rest are rare. The worst outcomes seen
  were a Keep box showing a stale state until the next site, or a torrent
  closed that the reader opens again with a click; never a torrent kept
  without the reader saying yes, nor one read without a grant. Not covered
  by a test, and checked by reasoning only: the Keep box during an app's
  keep, scripts turned off in the middle of a keep, and Mycelium reopening an
  album Spore closed.

## Not done, on purpose

The issue proposes more, and this design does not build it:

- **An opaque-origin app frame with a message broker and handles.** That
  design would keep a script's network access at zero even on the shared
  origin. It costs a second way of running sites: files fetched through an
  API and turned into `blob:` URLs, because an opaque frame is never served
  by the worker. It also costs closing WebRTC by hand, which CSP does not
  cover. The decision was to make the isolated mode the place where scripts
  are safe, and to be blunt about the shared one.
- **`torrent.open.any`, manifests (`spore-app.json`), byte budgets.**
  The reader is asked torrent by torrent. Nothing has needed more yet.
- **The 100k-file explorer** and a paged listing API. Next, once a player
  works.
