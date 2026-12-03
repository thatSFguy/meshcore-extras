# CLAUDE.md

MeshCore Extras (`thatSFguy/meshcore-extras`): a GitHub fork of upstream
MeshCore (https://github.com/meshcore-dev/MeshCore) carrying
extra firmwares and devices (see Fork boundaries). The main one is
`examples/personal_relay`, a **car-based directional edge relay** for the
owner's own companion devices. It is in daily use and working well, so
**preserving its behavior is the top priority** for any change, especially
upstream merges. It stays a fork so fixes can be offered upstream, but PRs for
this repo must target `thatSFguy/meshcore-extras` (`gh` defaults to the parent).
The old `thatSFguy/MeshCore-EdgeRelay` (forked via pete1450's repo) is archived.

`guides/personal-relay.md` is the authoritative spec (packet policy table,
`edge` CLI, home detection, echo suppression). Read it before changing the
relay. `README.md` is only an intro and quick start; details go in `guides/`
(`kiss-messenger.md`, `personal-relay.md`, `web-chat.md`, `building.md`).

## Intent

A companion inside a building can't reach the mesh; a relay in the parked car
bridges that one hop. A moving node must not act like a normal repeater, so:

- **Uplink:** only floods heard *directly* (empty path) from a whitelisted
  owner are forwarded. Nothing else goes out.
- **Downlink:** traffic addressed to an owner (or on a configured channel) is
  re-emitted as a single **zero-hop direct** local copy. Neighbors ignore it and
  no path through the car is ever learned.
- **Everything else is dropped.** Fail closed: no valid `/edge_policy` file
  means receive-only.

## Invariants (do not break)

- The relay **never advertises on its own**: `sendSelfAdvertisement()` is a
  no-op and the advert timers are dead. Only manual `advert.zerohop` /
  `edge advert` (zero-hop) is allowed; flood `advert` is refused. So the
  `advert_interval` / `flood_advert_interval` prefs have no effect here and must
  not gate anything else (e.g. upstream v1.18's `isHiddenNode()` check on
  discovery is intentionally *not* ported).
- Owner adverts are never exported; the mesh must never learn a route via the car.
- Every packet passes `EdgePolicy::classify()` in `MyMesh::onRecvPacket()`
  before stock handling, and `allowPacketForward()` is the final deny guard.
- Admin login and sessions are allowed only link-local (zero-hop), with stock
  password + crypto. Zero-hop admin must keep working even with no or invalid
  policy, so the node can always be recovered over LoRa.
- Local copies preserve the payload bytes and type exactly; nothing is re-signed,
  re-encrypted or converted to a DM.
- Owner matching is by 1-byte hash prefix: a routing hint, not authentication.
- `/edge_policy` format is versioned (`ER1`); any parse error invalidates the
  whole file (fail closed). Keep new directives optional with defaults.

## Fork boundaries

- Changes live in `examples/personal_relay/`, `<board>_personal_relay` envs in
  `variants/*/platformio.ini`, `build.sh`, the personal relay workflow, and
  `guides/personal-relay.md`.
- `src/` and the stock examples stay identical to upstream, except the portable
  `ltoa()` replacement in `src/helpers/TxtDataHelpers.cpp` (STM32 builds).
- Also fork-only: `LilyGo_TLora_V2_1_1_6_companion_radio_ble_gps` (stock
  companion + external GPS on GPIO 15/13, TX/RX auto-detected at boot by
  `LilyGoTLoraBoard::begin()`) in `variants/lilygo_tlora_v2_1`, with a
  `LocationProvider::sendSentence()` definition in its `target.cpp` working
  around an upstream link bug, and `GPS_ENABLED_BY_DEFAULT` (opt-in flag, only
  this env) in `examples/companion_radio/MyMesh.cpp`.
- Also fork-only: the K.I.S.S. Messenger (`LilyGo_TLora_V2_1_1_6_kiss_messenger`):
  a standalone on-device chat UI in `examples/companion_radio/ui-kiss/` (CardKB
  keyboard, OLED, buzzer GPIO 15, vibration GPIO 13, no BLE; wiring diagram
  `guides/images/kiss-tlora-wiring.svg` from `tools/gen_kiss_wiring.py`: change
  it with the pins), plus a few small
  public additions to the companion's `MyMesh`: `floodAdvert()`,
  `persistContacts()`, `persistChannels()` and `lastChannelTimestamp()` (the
  sender timestamp of the channel post being delivered, set in
  `onChannelMessageRecv()`; reactions identify their target by it). Simple mode: no auto-added contacts; DMs are set up by the
  phone app's exchange in the group chat, which carries both public keys:
  "DM request for @[Bob] mch:r:<64 hex>" and
  "DM accepted @[Alice] mch:a:<8 hex of Alice's key>:<64 hex>". Keep this
  format identical to the app's; no adverts are involved.
  `ui-kiss/KissText.h` (shared with ui-deck) reads the app's other text
  conventions: reactions (`r:HHHH:II`, MeshCore One's `@[author]emoji\nhash`, and its pre-1.4.1 `emoji@[author]\nhash`),
  matched to their message exactly as the app's ReactionRouting does, and
  replies (`> Sender: quote` then a newline). Both show as "[first words] ...".
  Its emoji list is the app's `Reactions.ALL`, in wire order: append only.
- Also fork-only: the K.I.S.S. Messenger for the T-Deck
  (`LilyGo_TDeck_kiss_messenger` in `variants/lilygo_tdeck`): the same behaviour
  in `examples/companion_radio/ui-deck/` with a colour UI modelled on the phone
  app (its dark theme, avatar colours, wording, regional presets and channel
  setup rules), keyboard, trackball, GT911 touch and I2S tones. Its DM handshake,
  clock sync, duplicate filter, DM retries (late ACKs, failure hint) and saved messages ("Keep messages", default on;
  turning it off clears all messages) are copies of ui-kiss: change both together. The env sets
  `PIN_BOARD_SDA=18`/`PIN_BOARD_SCL=8`; without them `ESP32Board::begin()` starts
  Wire on the S3 default pins and the keyboard never answers (an upstream T-Deck
  bug). The I2S clock must stay stopped between tones: running, it couples into
  the trackball lines.
  Colour emoji: the app's 184 reaction emoji as 16x16 images in
  `ui-deck/DeckEmoji.h` (Noto Emoji, Apache 2.0), generated by
  `tools/gen_deck_emoji.py`; `toAscii()` turns them into 3-byte markers that
  `textWidth()`/`wrapText()`/`drawText()` draw as pictures. Matched reactions
  show as chips on their message; React and Reply send the app's formats.
  Screenshots (`guides/images/`): a capture build
  (`PLATFORMIO_BUILD_FLAGS="-D DECK_SCREENSHOT"`) sends the screen over USB on
  a two-finger tap (with a click and a toast); `tools/deck_screenshot.py
  <port> <dir>` saves PNGs. Never in released firmware: it shares the USB
  port with the companion protocol. Stage shots on your own devices; the
  repo is public.
- Every board's `<board>_personal_relay` env mirrors its `_repeater` env with
  only the example and `ADVERT_NAME` changed.
- Also fork-only: `.github/ISSUE_TEMPLATE/` (bug and feature forms for the
  fork's own firmware and site; stock firmware and the phone app are sent to
  their own issue trackers).

## Website (`site/`)

Static GitHub Pages site, no build step: `index.html` (landing), `program.html`
(install: ESP Web Tools for ESP32; nRF52 enter DFU mode / erase / install the
OTA .zip over Web Serial with `site/assets/flasher/` (MeshCore flasher's
`dfu.js` + erase firmware, see its README), .uf2 as fallback; .uf2/.hex
downloads otherwise),
`relay.html` (relay USB text CLI over Web Serial), `kiss.html` (companion
binary protocol over Web Serial). `chat.html` (a chat client for any companion
over Web Serial or Web Bluetooth: `companion.js` protocol, `meshtext.js`
reactions/replies/mentions ported from the phone app and `KissText.h`, keep
them in step; `sounds.js` Web Audio alerts; `repeats.js` heard repeats from the RX log,
after the phone app's MessageRepeats.kt; `contactlink.js` meshcore:// contact cards and signed advert links (after the phone app's ShareUri.kt); `neighbours.js` repeater neighbour tables
(REQ_TYPE_GET_NEIGHBOURS via CMD_SEND_BINARY_REQ) and two-way link quality,
after NeighbourLinks.kt; room/repeater sign-in and a repeater CLI; `passive.js`
link evidence from the RX log (inbound SNR per last hop, "heard me" from our
own packets' first hop, hop-pair edges from flood paths); nodes tab and a map with Leaflet
from unpkg, lazy-loaded; history in IndexedDB per radio, settings and mutes
in localStorage). `theme.js` (in every page's head) adds the Auto/Light/Dark
toggle: dark colours sit under both the system media query (unless
`data-theme="light"`) and `:root[data-theme="dark"]`, so define new colours
in both. Desktop Chrome/Edge only for USB. For search engines and AI
agents every page's head has a description, canonical URL, Open Graph tags
and schema.org JSON-LD; `sitemap.xml` and `llms.txt` list the pages: update
them when adding or repurposing a page (`tools/gen_og_image.py` makes
`assets/og-image.png`).
`.github/workflows/github-pages.yml` (manual) builds the K.I.S.S. firmware,
downloads the newest published personal-relay release (.bin/.uf2/.zip/.hex), and runs
`tools/build_site_manifest.py` to index `site/firmware/` (chip family read from
the ESP image header, nRF52/RP2040 from the UF2 family ID). If relay or
companion CLI/protocol replies change, update the parsers in `site/assets/`.

## Upstream merge checklist

1. `git fetch upstream` (remote: `meshcore-dev/MeshCore`); merge `upstream/main`
   on a branch.
2. Diff `examples/simple_repeater` between the old and new merge-base and port
   each change into `personal_relay` (it was forked from that example), checking
   each against the invariants above. Note any deliberate skips in the code.
3. Review `src/Mesh.*`, `src/Dispatcher.*`, `MeshCore.h`, `CommonCLI.*`,
   `ClientACL.*`, `RegionMap.*` and the packet manager for changes affecting the
   relay's overrides, echo cancellation (outbound queue access) or the policy.
4. Add a `_personal_relay` env for any new board with a repeater env, and check
   that existing ones still mirror their repeater env.
5. Bump `UPSTREAM_VERSION`, `FIRMWARE_VERSION`, `FIRMWARE_BUILD_DATE` in
   `examples/personal_relay/MyMesh.h`, and the version text in the README and
   `guides/personal-relay.md`.
6. Build a spread of targets (nRF52, ESP32, STM32, RP2040):
   `pio run -e ProMicro_personal_relay` etc.
