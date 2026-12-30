# Elfura Player

A small, fast, embeddable HLS/DASH player. JW-Player-grade restraint on the
outside; a fully dynamic input schema, real multi-language audio and a
completely customisable subtitle renderer underneath.

### Icon attribution

Player chrome includes an inline subset of the **Solar** icon set by **480 Design**,
via [Iconify](https://icon-sets.iconify.design/solar/). Source: [Solar Figma community
file](https://www.figma.com/community/file/1166831539721848736). The SVGs are adapted
to local path snippets; the icon artwork is licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

**Size:** initial chunk **22.9 KB gzip**. `hls.js` and `dash.js` are separate
chunks loaded on demand — an HLS title never downloads the DASH engine.

```
npm run dev        # vite dev server on 0.0.0.0:5173 (proxies /api -> backend)
npm run build      # typecheck (Part 1 + Part 2) + embed + lib + backend
npm start          # two-worker Node cluster on 0.0.0.0:${SERVER_PORT||PORT||8787}
node index.js       # single-process fallback / standalone resolver entrypoint
npm test           # security, sources, player, relay, and cluster regression suite
```

### Pterodactyl CPU workers

Set the Pterodactyl **Main File** to `cluster.js` (or use `npm start`). The
ES-module launcher starts two HTTP workers by default; both use the same
`SERVER_PORT` allocation (for example, port `3001`) through Node's round-robin
cluster listener. Set `ELFURA_CLUSTER_WORKERS` to change the count. Crashed
workers are replaced with a short backoff, and panel stop signals drain the
workers rather than respawning them. Some Pterodactyl eggs wrap the main file in
`ts-node --esm` even when it is already JavaScript. The launcher strips inherited
`ts-node`/`tsx` hooks and opaque runner config arguments before starting compiled
workers and the resolver, so those children run with plain Node. Starting the
launcher directly with `node cluster.js` remains the preferred setup. If the egg's
`ts-node` command fails before `cluster.js` starts, switch the egg command to plain Node.

The primary process owns shared Roxy analytics/settings and rate-limit state,
so workers do not race on the same JSON files or reset security counters.
Playback tokens use one shared secret. Configure a stable `ELFURA_SECRET` for
Roxy login and tokens that survive restarts; if it is absent, cluster mode uses
a private per-boot key and keeps the Roxy login disabled.

For a single-server install, source discovery runs inside the HTTP workers by
default; `node cluster.js` does **not** start a separate resolver process or
require another port. Each worker keeps its own source health/cache state. If
you deliberately want an extra shared resolver process on the same host, set
`ELFURA_CLUSTER_SHARED_RESOLVER=1`. If that optional child fails its startup
health check, the cluster falls back to in-process resolution unless
`ELFURA_RESOLVER_ALLOW_LOCAL=0` explicitly requests strict mode. In strict mode,
a missing or unusable resolver URL also refuses local discovery. For a separately
hosted resolver, configure `ELFURA_RESOLVER_URL` on the media server and run
`node index.js --resolver` on the private resolver host. The legacy
single-process `node index.js` also resolves locally by default;
`ELFURA_RESOLVER_AUTOSTART=1` opts into an extra resolver child there. This app
serves ordinary HTTP (no WebSocket routes).

### Public landing site

The production server serves a complete public product site at `/`, with direct
entry points for `/demo`, `/docs`, and `/status`. It includes a live embed
builder, movie/series demo, copyable iframe/SDK/PostMessage examples, playback
telemetry, and health-driven infrastructure status.

All catalog artwork and title selections are dynamic. `GET /api/v1/catalog`
resolves trending movies, trending series, and popular Japanese animation from
TMDB, sanitizes the response, builds TMDB poster/backdrop URLs server-side, and
uses a bounded ten-minute RAM cache. The hero, poster filters, clickable poster
rail, and builder quick picks all consume that single response; there is no
hardcoded poster list or generated artwork fallback.

---

## 1. How the player takes input

**One declarative schema drives everything.** `src/core/params.ts` holds a
single table of parameters; parsing, validation, clamping, defaults and the
generated docs all derive from it. There is exactly one place that reads a
query string, so a new knob added there immediately works in all three
channels.

Three channels converge on one config, in this precedence order:

| # | Channel | When | Notes |
|---|---------|------|-------|
| 1 | `PARAM_SCHEMA` defaults | boot | |
| 2 | stored preferences | boot | audio language + subtitle style from `localStorage` |
| 3 | JS config object | boot | `Elfura.mount(el, {...})` / `Elfura.create(el, {...})` |
| 4 | **URL query params** | boot | win — the URL is the shareable, debuggable statement of intent |
| 5 | postMessage commands | runtime | mutate live state only |
| 6 | user interaction | runtime | clicks, keys, drag |

URL beats JS config on purpose: for an embeddable player the publisher's URL is
the more specific claim. Self-hosted code that wants the opposite passes
`ignoreUrlParams: true`. Bad input never throws — it is clamped or dropped and
reported in `issues` (visible with `?debug=1`).

Key parameters (full list: `Elfura.schemaDocs()`):

| Param | Type | Example | Purpose |
|---|---|---|---|
| `tmdb` | id | `94605` | TMDB ID used by the standard playback sources |
| `anilist` | id | `16498` | Optional explicit AniList identity for Source 5; otherwise a unique TMDB-to-AniList crosswalk is required |
| `anilistEpisode` | int | `7` | Episode number for the supplied AniList ID, kept separate from TMDB season/episode; Source 5 uses the AniList ID/episode pair for its route (falls back to the TMDB episode only if omitted). |
| `mediaType` | enum | `tv` | `movie` or `tv` (also accepts `?type=movie\|tv` or `/embed/tv/:id/:s/:e`) |
| `season` / `episode` | int | `s=1&e=1` | 1-based season & episode for `tv` playback |
| `source` | id | `source-1` | pin a preferred uniform source adapter |
| `src` | url | `…/master.m3u8` | direct media URL when bypassing TMDB resolution |
| `type` | enum | `hls` | force a protocol instead of sniffing |
| `servers` | pairlist | `a:URL,b:URL` | ordered fallback servers; silent failover on fatal error |
| `t` | time | `1:30:00` | start position; accepts `90`, `1:30`, `01:02:03`, `1h2m3s` |
| `lang` | bcp47 | `hi` | preferred audio language |
| `audioTracks` | pairlist | `hi:URL,ta:URL` | **external dubs**, merged with manifest tracks |
| `sublang` | bcp47 | `en` | preferred subtitle language |
| `subsrc` | pairlist | `en:URL,hi:URL` | external subtitle files (VTT / SRT / ASS) |
| `substyle` | mini-lang | `size:120\|color:#ffd54a` | preset any subtitle style property |
| `color` | hex | `00b4ff` | accent; derived shades computed automatically |
| `skipStep` | int | `30` | ± seek seconds; buttons self-hide on short titles |
| `intro` / `outro` | range | `0:52` | coloured scrubber segments + skip pill |
| `autoplay` `muted` `loop` `speed` `volume` `quality` | — | | playback boot state |
| `controls` `keyboard` `back` `brand` `skin` | — | | chrome |
| `origin` | origin | `https://site.com` | locks the postMessage channel both ways |
| `pltoken` `nonce` | opaque | | forwarded verbatim on manifest requests, **never logged or posted** |

Time and colour coercion is forgiving by design (`ARGB` hex, `mm:ss`, bare
seconds all work) because embed builders emit inconsistent values in the wild.

## 2. Multi-language audio

Two kinds of track exist and conflating them is the usual cause of
"switching language stutters":

- **Native** (muxed in the manifest). HLS `EXT-X-MEDIA:TYPE=AUDIO`, DASH
  `AdaptationSet contentType="audio"`. Switching is an in-band operation — the
  engine swaps the audio SourceBuffer without touching the clock, so video
  never blinks.
- **External** (a separate file per language, `?audioTracks=hi:URL`). Common
  when dubs are produced apart from the video. There is no clean in-band switch,
  so the player keeps the video element running muted and drives a **second
  `<audio>` element locked to the video clock** (`core/audio.ts` →
  `ExternalAudioSync`), correcting drift continuously: hard-seek above 350 ms,
  gentle playback-rate nudge between 60–350 ms.

Both surface as one unified `AudioTrack[]`. Rules:

- **Matching:** `?lang=hi` matches `hi` exactly first, then primary subtag
  (`hi` satisfies `hi-IN`). Same rules for subtitles.
- **De-duplication:** an external track is dropped if the manifest already
  carries that language natively (native switches more cleanly).
- **Precedence:** explicit `?lang=` → stored preference → manifest `DEFAULT=YES`
  → first track.
- **Persistence:** the chosen language is remembered per browser and applied to
  future titles when `persistAudio=1` (default on). Turn off for a kiosk.
- **UI:** the audio button and the audio tab only appear when there is more
  than one track. A stream with one language shows nothing.

## 3. Subtitle customisation

Native `<track>::cue` cannot express per-property opacity, free positioning or
font control, and differs per browser. **VTT/SRT** are parsed into safe cues and
painted by the DOM overlay (`subs/parser.ts`, `subs/renderer.ts`). **SSA/ASS is
passed intact to the libass WebAssembly worker**, which renders its authored
styles, positioning, movement/fades, drawings, karaoke and timing to a canvas.
ASS is not flattened through the partial cue parser. Fredoka Medium is bundled
for the player default and libass's missing-font fallback. The single-threaded
worker supports ordinary cross-origin embeds without COOP/COEP headers.

Everything below is a key in `SubtitleStyle`, settable via the style panel, via
`?substyle=k:v|k:v`, or via the `setSubtitleStyle` postMessage command:

| Group | Controls |
|---|---|
| Colour | text colour, background colour |
| **Transparency** | **text transparency and background transparency, independently** (0–100%). The UI speaks "transparency"; the model stores opacity, so "transparent box, solid text" is one slider each |
| Font | family (9 stacks; Fredoka Medium is the bundled default), size (40–220%), weight (Regular→Extra bold), italic, uppercase, letter spacing |
| Legibility | outline on/off + colour + width; drop shadow on/off + blur |
| Box | padding, corner radius, max width |
| **Position** | top/bottom edge, distance from edge (0–45%), left/centre/right align, horizontal nudge (−40…40%) — **plus drag-the-captions-directly-on-the-video**, which writes back to the same sliders so both stay in sync |

Font size is a percentage of a **720p baseline scaled to the actual player
height**, so 100% reads identically in a 480 px embed and in fullscreen.

Persistence: the user's style is saved to `localStorage` and reused across
titles and embeds on the origin (`persistSubs=1`, default on); a publisher's
`?substyle=` always overrides the stored value for that embed. Existing v2
records migrate their custom colours, sizes, positions and non-default font
choices; only the untouched Trebuchet/Bold defaults move to Fredoka Medium.

The style panel edits a **live preview renderer** (a real `SubtitleRenderer`
over a synthetic surface). These layout, box, and user-font controls apply to
DOM-rendered VTT/SRT. ASS keeps its author-defined styles and libass layout;
Fredoka Medium is the bundled fallback when the script's requested face is
unavailable.

## 4. Chrome behaviour (per the reference design)

- Thin full-width scrubber riding on a solid control bar; ±step, volume, time
  on the left; audio / CC / settings / PiP / fullscreen on the right.
- Settings is an **icon-tabbed overlay**: Quality · Subtitles · Speed · Audio.
  Tabs exist only when the stream offers something — no audio tab with one
  track, no CC tab with none, no gear at all when there is nothing to set.
- Quality HUD top-right shows `Quality: Auto` plus a pill with the **effective**
  resolution the ABR is actually serving (`LEVEL_SWITCHED` / `QUALITY_CHANGE_RENDERED`).
- Centre state flash on play/pause/seek; buffering spinner; auto-hide after 2.6 s.
- Intro/outro render as coloured segments inside the scrubber plus a skip pill.
  Segment metadata is resolved independently of stream racing, and the ranges
  refresh on initial UI creation and `loadedmetadata`. Intro/outro clicks seek
  past the range; an outro opens the next episode instead when one is available.
- When OpenSubtitles returns usable tracks, every stream exposes that same
  deduplicated one-track-per-language catalogue. Native subtitles are retained
  only as the fallback when OpenSubtitles has no usable result.

### Nothing is hardcoded
Quality rows come from the manifest; tabs, buttons and segments derive from
stream capability and config; time format adapts to duration; the accent and
every derived shade come from one CSS custom property.

### It stays fast
One `requestAnimationFrame` loop drives time/scrubber/buffer and writes a DOM
property only when the value changed; the panel body is built once per open and
tab switches swap only the body; no `innerHTML` in the hot path; engines are
code-split and fetched only when needed.

## 5. Embedding & the postMessage protocol

```html
<iframe src="https://play.example.com/embed.html?src=…&lang=hi&color=00b4ff"
        allow="autoplay; fullscreen; picture-in-picture" allowfullscreen></iframe>
```

For anime playback, the iframe route's `season` and `episode` remain TMDB
values, used to look up that exact episode's metadata and title. Keep the AniList
identity and episode separate: `anilist` is the AniList media ID and
`anilistEpisode` is that media's episode number. Send both in the same request
when they differ from TMDB. For example,
`/embed/tv/95479/2/1?anilist=145064&anilistEpisode=7` looks up TMDB S2E1 for
metadata/title verification and uses AniList ID `145064`, episode `7` for the
Source 5 AnimeSalt route. AniList has no season field: TMDB season/episode are
not interpreted as an AniList season/episode. Explicit AniList ID and episode
values are kept separate; if `anilistEpisode` is omitted, Source 5 currently
falls back to the TMDB episode number. If `anilist` is omitted, the backend
requires a unique TMDB-to-AniList identity; unresolved or ambiguous mappings
fail closed rather than guessing a route.

Versioned envelope, origin-locked in both directions:

```js
// -> iframe   { __elfura:1, v:1, kind:'cmd',   name:'setSubtitleStyle', data:{ value:{ fontSizePct:130 } }, reqId }
// <- iframe   { __elfura:1, v:1, kind:'ack',   reqId, ok:true }
// <- iframe   { __elfura:1, v:1, kind:'event', name:'audioChange', data:{ lang:'hi', label:'Hindi' } }
```

Commands are acked, so a host can `await` them: `createHostClient(iframe).send('seek', { value: 90 })`.
`pltoken` / `nonce` are redacted from every outbound message and log.

### Detect an episode change on the host site

The player sends an `episodeChange` event whenever an episode is selected,
including the Next Episode button, automatic advance, episode selector, and the
`loadEpisode` or `next` command. Re-selecting the current episode does not fire
an event. It fires when the switch **starts**; it does not guarantee that a source
loaded or playback succeeded. The iframe stays in
place. A host can update its episode highlight or URL without reloading it:

```html
<iframe id="elfura" src="https://play.example.com/embed/tv/1399/1/1?origin=https%3A%2F%2Fwatch.example.com"
        allow="autoplay; fullscreen; picture-in-picture" allowfullscreen></iframe>
<script>
  const iframe = document.getElementById('elfura');
  const playerOrigin = 'https://play.example.com'; // exact player origin

  window.addEventListener('message', (event) => {
    // Ignore messages from other origins and other iframes.
    if (event.origin !== playerOrigin || event.source !== iframe.contentWindow) return;
    const msg = event.data;
    if (!msg || msg.__elfura !== 1 || msg.v !== 1 ||
        msg.kind !== 'event' || msg.name !== 'episodeChange') return;
    const { tmdbId, season, episode, anilistId, anilistEpisode, previous } = msg.data;
    console.log('Now selected:', tmdbId, season, episode, anilistId, anilistEpisode, 'previous:', previous);
    // Update your episode selector or use history.replaceState here.
  });
</script>
```

The payload includes `{ mediaType: 'tv', tmdbId: '1399', season: 1,
episode: 2, previous: { season: 1, episode: 1 } }`; when provided, it also
includes `anilistId` and the separate `anilistEpisode` value for that item.
It contains no playback tokens or stream URLs. `origin` in the iframe URL must be the **host page's** exact
origin; omit it only when the host's origin is reliably available in the
referrer. Keep `postMessage` enabled. The SDK alternative is
`createHostClient(iframe, playerOrigin).on('episodeChange', callback)`.
A new episode starts at zero even if the previous embed had a `t` start offset;
switching sources or audio within the same episode still preserves position.

## 6. Uniform Backend & Pterodactyl Deployment (`backend/`)

Elfura maintains a strict separation between **Part 1 (`src/`)** and **Part 2 (`backend/`)** (see [`RULES.md`](./RULES.md)):

- **Clean TMDB Embed URLs:**
  - Movie: `/embed/movie/:tmdbId` or `/embed?tmdb=:tmdbId&type=movie`
  - TV Episode: `/embed/tv/:tmdbId/:season/:episode` or `/embed?tmdb=:tmdbId&type=tv&s=1&e=1`
  - TV/anime episode: `/embed/tv/:tmdbId/:season/:episode` or `/embed?tmdb=:tmdbId&type=tv&s=1&e=1`. The path's `season` and `episode` remain TMDB values; optionally add `anilist=<id>` and the independent `anilistEpisode=<episode number for that AniList media>`.
- **Single Uniform Endpoint (`GET/POST /api/v1/playback`):** Resolves TMDB metadata (from your self-hosted `TMDB_API_BASE`) + modular `SourceAdapter` streams into one uniform schema with zero upstream provider names or raw CDN URLs exposed, wrapped in an **AES-256-GCM Sealed Playback Envelope** (`X-Elfura-Envelope: 1`) so DevTools Network Preview and copied cURL commands only see ciphertext.
- **Server-verified Stream Relay (`GET /api/v1/stream?t=<ticket>`):** AES-256-GCM tickets hide and authenticate upstream URLs and required headers. In production, `BIND_STREAM_TICKETS=1` (default) adds a server-only HMAC fingerprint of the viewer IP + User-Agent, validates it on every relay request, and forces every HLS/DASH media segment through the relay. Bound relay responses are `no-store` so a CDN cache hit cannot skip origin verification; a copied ticket from a different viewer fingerprint is rejected. This is replay friction, not DRM. Binding intentionally disables hybrid direct-CDN offload; with `BIND_STREAM_TICKETS=0`, `RELAY_MODE=hybrid` retains eligible anonymous CDN offload and the player's `?p=1` relay fallback.
- **Pterodactyl Ready (`elfura-pterodactyl.zip`):** [Download the deployment ZIP](https://github.com/themithology/Elfura/blob/arena/f096dc27-elfura/elfura-pterodactyl.zip?raw=1), upload it to `/home/container` in Pterodactyl's **Files** tab, and click **Unarchive** (flat-root archive — extracts directly into `/home/container` with pre-built `dist/` and the bundled Source 5 TLS runtime; no npm install step is needed on standard Linux x64 Pterodactyl). Edit `.env` (or Startup variables) with `ELFURA_SECRET`, `TMDB_API_BASE`, and `ALLOWED_ORIGINS`, then click **Start**.

  **Optional Dumb Broker (discovery only):** To enable it, set `BROKER_URL=https://middlegay.lovable.app` and `FETCH_KEY=<server-side key supplied by the broker operator>` in Pterodactyl's Startup variables or `/home/container/.env`. Set both variables together; an incomplete configuration fails closed for broker-eligible discovery requests. Leave both unset to keep native discovery behavior. Keep `FETCH_KEY` server-side only: never put it in player/browser code, commit it, or add it to the ZIP. The broker is limited to eligible source resolver/catalogue requests; TMDB, liveness checks, playback streams, and `/api/v1/stream` media relay remain direct. For a separate resolver deployment, set these variables on the resolver process.

  **Startup file: set it to `cluster.js`** to use two workers on the same Pterodactyl allocation. The zip also ships `index.js`, `server.js`, `app.js`, `main.js`, `bot.js`, `start.js` and `src/index.js` as plain-JavaScript single-process compatibility entrypoints. Do **not** point the startup command at a TypeScript toolchain.

  If your egg hard-codes `ts-node --esm index.ts`, change it to `node cluster.js`. TypeScript files are deliberately not shipped: this project's runtime output is already compiled into `dist/`, and a `.ts` entrypoint makes the host install a compiler it never needs. Some `ts-node` 10.x builds also crash on Node 22 with `Cannot find module './--max-old-space-size=384'` inside `imaginaryUncacheableRequireResolveScript`, which reads as a boot loop in the panel console.

  If you need the legacy single-process behavior, `node index.js` still works when launched through `ts-node`/`tsx` — the entrypoint detects a TypeScript runner, ignores its injected flags, and serves the compiled build. It just needs the runner installed.

### Deployment layouts: one server or two

The project is **one build** that runs in **two roles**. You deploy the same
`elfura-pterodactyl.zip` either once or twice depending on how much isolation you
want. There is no separate resolver package to download.

| Role | Command | Does | Notes |
| --- | --- | --- | --- |
| **Media server (clustered)** | `node cluster.js` | Two HTTP workers serve embeds, player, relay, catalogue and resolve sources locally by default | No resolver child or extra port by default; primary shares admin state and rate limits |
| **Media server (single process)** | `node index.js` | Serves the site and resolves sources in-process | One-process option |
| **Resolver (optional)** | `node index.js --resolver` | Scrapes providers, keeps per-source health, answers `/resolver/api/*` | Only for an explicitly enabled same-host child or a private two-server layout |

When a separate resolver is deliberately enabled, it shares `ELFURA_SECRET` with
the media server so minted stream tickets open there. The player, relay and ticket
format stay the same in every layout — that is the point of the seam.

#### Layout A — one server (default)

One Pterodactyl server runs the website, player, relay and source adapters. Use
`node index.js` for one process or `node cluster.js` for two HTTP workers; both
resolve sources locally by default. No separate resolver process, resolver URL,
or extra port is required.

```ini
# .env / Startup variables
ELFURA_SECRET=<a long random string>
TMDB_API_BASE=https://your-tmdb.example
ALLOWED_ORIGINS=https://your-site.example
```

Do nothing else. Per-source health and the kill switch work the same. **This is
a supported deployment, not a degraded one.**

If you later choose to isolate source discovery on the same host, explicitly opt
in: set `ELFURA_CLUSTER_SHARED_RESOLVER=1` with `node cluster.js`, or
`ELFURA_RESOLVER_AUTOSTART=1` with `node index.js`. That starts a private child
on `SERVER_PORT + 3`, bound to loopback. It is optional; leave it off for the
normal one-server setup.

#### Layout B — two servers (full isolation)

Two Pterodactyl servers, same egg, same ZIP, **different startup variables**. They
must be on a private network that can reach each other — a WireGuard/Tailscale
mesh, or two instances on the same host's private network. Do not put the
resolver on the public internet; the media server refuses a public resolver URL
for exactly that reason (see the guard below).

**Server 1 — media server (this is the one your viewers reach)**

```ini
ELFURA_SECRET=<the SAME long random string as server 2>
ELFURA_RESOLVER_URL=http://<resolver-private-ip>:8793
ELFURA_RESOLVER_ALLOW_LOCAL=0
TMDB_API_BASE=https://your-tmdb.example
ALLOWED_ORIGINS=https://your-site.example
SERVER_PORT=8790
```

Started with `node index.js`. This box is the only one that should be publicly
reachable. With the resolver URL configured, it serves media and delegates all
source discovery. `ELFURA_RESOLVER_ALLOW_LOCAL=0` makes a bad resolver
configuration fail closed; if all configured resolver nodes are unavailable,
playback reports backend offline instead of scraping locally. For higher request
volume, the streaming node can balance across up to four resolver URLs; see the
[resolver pool guide](./deploy/UBUNTU-RESOLVER.md).

**Server 2 — resolver (nothing public, ever)**

```ini
ELFURA_SECRET=<the SAME long random string as server 1>
ELFURA_RESOLVER_LISTEN=<its private IP, e.g. 10.8.0.2>
ELFURA_RESOLVER_PORT=8793
```

Started with `node index.js --resolver`. **Do not** expose a port or a public
domain for this server. It needs outbound internet (to reach providers) and
inbound from server 1 only.

What must match:

| Value | Server 1 | Server 2 |
| --- | --- | --- |
| `ELFURA_SECRET` | same | same |
| Resolver address | `ELFURA_RESOLVER_URL` → server 2 | `ELFURA_RESOLVER_LISTEN` / `_PORT` |
| Startup command | `node index.js` | `node index.js --resolver` |

What must **not** be set on server 2: `ALLOWED_ORIGINS`, `SERVER_PORT` (that is the
media port), `ELFURA_RESOLVER_URL` (it would make the resolver try to use a
resolver). And do not set `ELFURA_RESOLVER_AUTOSTART=1` on server 2 — it is not
needed there and would be ignored anyway.

#### Verifying the wiring

```bash
# from server 1 — should answer {"ok":true,"service":"elfura-resolver"}
curl http://<resolver-private-ip>:8793/resolver/api/health

# from anywhere else — should NOT answer
curl http://<resolver-public-ip>:8793/resolver/api/health
```

Then sign in to `/roxy` on server 1 → **Source health**. The tag reads
`RESOLVER · SEPARATE PROCESS` when server 1 is really using server 2. If it reads
`IN-PROCESS`, server 1 did not accept your URL (check the console: it says why).

#### Keeping the resolver and its sources hidden

Three things enforce this, all covered by tests:

1. **The resolver has no public surface.** It binds `127.0.0.1` unless you set
   `ELFURA_RESOLVER_LISTEN`. Its only unauthenticated route is
   `/resolver/api/health`, which returns `{"ok":true,"service":"elfura-resolver"}`
   and nothing else — no source ids, no count, no port.
2. **The media server does not proxy it.** `/resolver/api/*` returns 404 on the
   public server. There is no route that forwards to the resolver.
3. **The public health endpoint no longer lists sources.** `/api/v1/health` used
   to name every configured source to anyone who asked; it now returns a bare
   `sourceCount`.

The resolver URL itself must be private. `localhost`, `127.x`, `10.x`,
`172.16–31.x`, `192.168.x`, `100.64–127.x` (Tailscale/WireGuard) and
`*.internal` / `*.local` / `*.lan` are accepted. Anything else is refused at
startup with an explanation, because over the open internet every call would send
the shared token and receive source names back. If you genuinely have a
TLS-protected private link you trust, `ELFURA_RESOLVER_ALLOW_PUBLIC=1` overrides —
it is there deliberately, not by accident.

| Variable | Meaning |
| --- | --- |
| `ELFURA_CLUSTER_SHARED_RESOLVER` | Set to `1` to opt `node cluster.js` into a same-host resolver child. Unset/`0` means local resolution in the HTTP workers. |
| `ELFURA_RESOLVER_AUTOSTART` | Set to `1` to opt legacy `node index.js` into a same-host resolver child. Ignored if `ELFURA_RESOLVER_URL` is set. |
| `ELFURA_RESOLVER_URL` | Base URL of an explicitly separate resolver (Layout B). Unset means local resolution. Must be a private address. |
| `ELFURA_RESOLVER_LISTEN` | Address the resolver binds. Default `127.0.0.1`. Set to the private IP in Layout B. |
| `ELFURA_RESOLVER_PORT` | Resolver port. Default `SERVER_PORT + 3`. |
| `ELFURA_RESOLVER_TOKEN` | Resolver API token. Falls back to `ELFURA_SECRET`, so usually nothing to set. |
| `ELFURA_RESOLVER_ALLOW_LOCAL` | `0` is strict mode: local source discovery is refused if the resolver URL is missing or unusable. A valid remote URL always stays remote; pool requests can fail over among configured resolver nodes, then report backend offline—never local scraping. With no URL, the default (unset/`1`) remains single-server local resolution. |
| `ELFURA_RESOLVER_ALLOW_PUBLIC` | `1` permits a public resolver URL. Off by default, on purpose. |
| `ELFURA_RESOLVER_VERBOSE` | `1` makes the resolver log its port and source count (off by default so a shared panel console stays quiet). |
| `BROKER_URL` + `FETCH_KEY` | Optional Lovable Dumb Broker for source-adapter discovery only. Set both on the resolver process; the key is sent in `x-key` over HTTPS and must never reach browser code. |

What the split guarantees, and what the suite pins:

- **A broken provider cannot touch a stream that is already playing.** The relay
  reads tickets, not providers. It never asks the resolver on the stream path.
- **A resolver outage is a 503, never a 404.** "No source for this title" and
  "our scraper is down" are different facts and must not look the same.
- **Media serving does not depend on it.** Health, catalogue, embeds and the panel
  keep answering while the resolver is dead, and recover on their own — no restart.
- **A failing source is recorded and displayed, never switched off automatically.**
  Nothing here decides on its own that a provider is finished. Failures appear in
  the dashboard with the error and the streak; removing a source from rotation is
  only ever an operator action, and it is reversible in one click.

Per-source health lives in the **Source health** panel on `/roxy`. Each source
shows whether it is healthy, failing, or switched off by you, with its last error
and consecutive failure count. **Switch off** stops it from being called at all;
**Switch back on** returns it immediately and clears its streak. If the resolver
itself is unreachable the panel says so instead of showing an empty list — zero
sources and an unreachable resolver are not the same thing.

## Roxy operator dashboard

Open `/roxy` on the backend origin and sign in with the existing `ELFURA_SECRET` from `.env`. Configure a strong, non-placeholder secret and use HTTPS. The secret is not copied into the deployment ZIP. The dashboard shows actual embed playback starts, approximate active viewers (last heartbeat within 60 seconds), reported terminal playback failures, embedding origins, on-demand HTTP checks of source websites, and live per-source health with a kill
switch for each source. Counts start from installation, not historical data; SDK and direct API playback are not included. Titles fall back to TMDB IDs when metadata is unavailable. An HTTP response does not guarantee playback.

Analytics are kept for 72 hours and pruned automatically. The clear button deletes analytics immediately but deliberately preserves site bans. Data and bans are persisted in `data/roxy.json` (or in the directory specified by `ROXY_DATA_DIR`), outside the deployment ZIP; keep this directory writable and persistent across deployments. No client IPs, full referrer URLs, stream URLs or playback tokens are stored. Storage errors are shown on the dashboard.

### Active source manifest

Six adapters are registered in the production manifest: `source-1` (Citadel/RiveStream), `source-2` (NAMA MultiMovies), `source-3` (Nxsha), `source-4` (Vidly), `source-5` (qualified Japanese-anime episodes), and `source-6` (measured healthy provider pool behind the RiveStream discovery API — astron, asiacloud, fortress, primetime, primevids, citadel, kismet — lane list recorded in [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md)). Source 2 is integrated with NAMA attribution and passed the sampled live movie/TV identity and full-relay media-byte gates in [GitHub Actions run 46722059704](https://github.com/themithology/Elfura/actions/runs/46722059704): Inception (TMDB 27205) and Dead End Job S1E1 (TMDB 289517). This is evidence for those real cases, not a promise that every title or upstream lane is available; registration or candidate discovery alone does not establish qualification. Source 2 follows the enabled-by-default adapter convention and can be switched off with `ELFURA_MULTIMOVIES_ENABLED=0`. Source 3–5 keep their existing IDs; Source 6 follows the same convention: `ELFURA_PROVIDER_POOL_ENABLED=0` disables the pool, and each lane has its own switch (`ELFURA_POOL_ASTRON_ENABLED=0`, `ELFURA_POOL_ASIACLOUD_ENABLED=0`, `ELFURA_POOL_FORTRESS_ENABLED=0`, `ELFURA_POOL_PRIMETIME_ENABLED=0`, `ELFURA_POOL_PRIMEVIDS_ENABLED=0`, `ELFURA_POOL_CITADEL_ENABLED=0`, `ELFURA_POOL_KISMET_ENABLED=0`). Public playback output contains only generic source IDs/labels and sealed relay tickets; provider names and upstream URLs remain server-side. The retired historical Source 28 ID is not reused. See [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) for the upstream attribution and permission scope; no open-source license is claimed.

The source website check and operator health panel are scoped to the same six adapters. Sources 1, 3, 4, and 6 use Node networking by default. Source 2 uses direct IPv4-public-only HTTPS egress with bounded redirects, request count, concurrency, timeout, and response size; it deliberately does not use the optional broker because its provider performs nested requests across discovered hosts. Source 5 uses `wreq-js@3.2.0` for the catalogue page's TLS fingerprint; the Pterodactyl ZIP bundles the JS runtime and Linux x64 GNU/musl bindings so this works without an npm-install step on those targets. The dependency remains optional for other platforms; if it is absent, Source 5 falls back to Node fetch and may not pass the upstream challenge. An optional Lovable Dumb Broker is available for other source-adapter catalogue/discovery requests when both `BROKER_URL` and `FETCH_KEY` are set on the resolver (or the local resolving process). It is off by default; partial or invalid configuration fails closed for broker-eligible requests. The key is sent only as `x-key` over HTTPS and must remain server-side. Requests that explicitly require `redirect: manual` or `redirect: error` stay direct because Dumb Broker follows redirects. TMDB credentials, media-URL liveness checks, browser traffic, and `/api/v1/stream` remain direct; no global fetch interceptor or proxy pool is installed.

Source 5 uses TMDB ID/season/episode to fetch and verify metadata for the exact TMDB episode, while the AniList ID/episode pair independently selects the AnimeSalt route. AniList has no season field: a supplied AniList ID identifies the relevant media entry, and `anilistEpisode` is its episode number. These values are kept distinct and used together in one playback request; when `anilistEpisode` is omitted, Source 5 currently falls back to the TMDB episode number. Movies, uncertain identity, unsafe player frames, unsafe manifest URLs, and missing or ambiguous route mappings fail closed rather than guessing. These inputs do not add or prioritize a source. The latest live qualification ([run 46465160631](https://github.com/themithology/Elfura/actions/runs/46465160631)) exercised selected episodes through the adapter, relay and Chromium; that does not guarantee every episode or hosting network. The separate approved-source baseline (run [46458538168](https://github.com/themithology/Elfura/actions/runs/46458538168)) still had some source-option byte-recognition caveats; Source 5 does not claim to fix those.

Website attribution and banning use the browser's `Referer` origin on embed requests. This is best-effort, not authentication: referrers can be absent or spoofed, direct API users are not covered, and already-playing streams are not immediately disconnected. Missing referrers appear as unknown. Use proper authenticated, origin-bound integration credentials and network policy if strong access control is required.
