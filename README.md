# MeshCore Extras

Browser tools and extra firmware for [MeshCore](https://github.com/meshcore-dev/MeshCore),
the open-source LoRa mesh messaging firmware: a **web chat client** for any
MeshCore companion radio, a **web flasher**, the **K.I.S.S. Messenger**
(a standalone messenger for the LilyGo T-Deck and T-LoRa) and a **Personal
Relay** for your car. It's a fork of the official firmware, kept in step with
upstream releases. Everything stock builds and behaves as upstream; the
additions live alongside it.

**Website:** [thatsfguy.github.io/meshcore-extras](https://thatsfguy.github.io/meshcore-extras/):
[chat](https://thatsfguy.github.io/meshcore-extras/chat.html) ·
[install firmware](https://thatsfguy.github.io/meshcore-extras/program.html) ·
[configure relay](https://thatsfguy.github.io/meshcore-extras/relay.html) ·
[configure K.I.S.S.](https://thatsfguy.github.io/meshcore-extras/kiss.html)

**Contents**

- [What's included](#whats-included)
- [Quick start](#quick-start)
- [Guides](#guides)
- [Releases, issues and upstream](#releases-issues-and-upstream)
- [License](#license)

## What's included

**MeshCore Web Chat:** chat on the mesh from your computer through any
MeshCore companion radio (stock firmware), over USB or Bluetooth, in desktop
Chrome or Edge. Nothing to install and no account; messages stay in your
browser.
- Channels and DMs, with **reactions, replies and @mentions** in the same
  formats as the phone apps, so they show properly on both sides.
- **Heard repeats** on your messages, alert sounds, muting of channels and
  people, and flood fallback when a route stops working.
- A **nodes list and map**, room server sign-in, and repeater sign-in with
  a command line.
- **Link quality both ways** between repeaters from their neighbour tables,
  plus links worked out passively from the packets your radio hears.
- Radio settings (including the 1/2/3-byte path hash) and channel
  management (public, hashtag and private channels, share links).

**K.I.S.S. Messenger:** a standalone MeshCore messenger, so you can read and
type messages without a phone.
- **LilyGo T-Deck:** a colour interface modelled on the phone app, with emoji,
  reactions and replies.
- **LilyGo T-LoRa V2.1-1.6:** with a CardKB keyboard; the 3D-printable
  [case and build](https://cults3d.com/en/3d-model/gadget/k-i-s-s-meshtastic-qwerty-messenger-for-t-lora-cardkb-and-piezo-buzzer)
  are on Cults3D.
- **Works with the [MeshCore phone app](https://github.com/thatSFguy/meshcore-mobile-app)**:
  DM requests, channel links, reactions and replies.

<table>
  <tr>
    <td><img src="guides/images/tdeck-chats.png" width="320" alt="T-Deck chat list"></td>
    <td><img src="guides/images/tdeck-dm-reply.png" width="320" alt="T-Deck chat with a reply, emoji and reactions"></td>
  </tr>
</table>

**Personal Relay:** a relay for a parked car. It gives your own companions one
extra hop into the mesh, forwarding only what they send and copying back only
what's meant for them. It never advertises itself, so the mesh never learns a
route through a moving car, and it can pause itself while you're parked at
home. It runs on any board with a stock repeater build.

**GPS companion:** the stock Bluetooth companion for the LilyGo T-LoRa
V2.1-1.6 with an external GPS module.

## Quick start

Everything is done in the browser over USB, with **desktop Chrome or Edge**.
Phones and Firefox or Safari can still download the firmware files.

**To chat**, open the [web chat](https://thatsfguy.github.io/meshcore-extras/chat.html),
click **USB** or **Bluetooth** and pick your companion radio. No firmware
change is needed. The steps below are for the extra firmwares.

1. **Install:** open the
   [install page](https://thatsfguy.github.io/meshcore-extras/program.html),
   pick the firmware and your board, and flash it. ESP32 and nRF52 boards
   flash straight from the browser (nRF52 also gets a `.uf2` to drag onto the
   board's USB drive); RP2040 boards get a `.uf2`; STM32 boards get a `.hex`.
   When updating, don't erase, to keep your settings.
2. **Set it up:**
   - **K.I.S.S. on a T-Deck:** on first start, pick your region and a name on
     the device itself.
   - **K.I.S.S. on a T-LoRa:** pick a name on the device, then set the radio
     and channels on the
     [K.I.S.S. configuration page](https://thatsfguy.github.io/meshcore-extras/kiss.html).
   - **Personal Relay:** add your companions (required) and, optionally, group
     channels and home detection on the
     [relay configuration page](https://thatsfguy.github.io/meshcore-extras/relay.html).
     Until a companion is added it only listens.
3. **Use it:** see the guides below.

## Guides

- [**K.I.S.S. Messenger**](guides/kiss-messenger.md): using both devices,
  a wiring diagram for building your own, app compatibility, screenshots.
- [**Web chat**](guides/web-chat.md): chat from desktop Chrome or Edge through
  any companion radio: every feature, link quality, storage, troubleshooting.
- [**Personal Relay**](guides/personal-relay.md): why it exists, setup step by
  step, the `edge` command reference, the packet policy.
- [**Building and the fork's layout**](guides/building.md): building from
  source, what this fork changes, the website.

## Releases, issues and upstream

- **Releases:** [all releases](https://github.com/thatSFguy/meshcore-extras/releases):
  K.I.S.S. Messenger and Personal Relay firmware files.
- **Issues and ideas:** [open an issue](https://github.com/thatSFguy/meshcore-extras/issues/new/choose).
- **Upstream:** this is a fork of
  [meshcore-dev/MeshCore](https://github.com/meshcore-dev/MeshCore), currently
  based on MeshCore v1.18.0. All core protocol, radio and platform code is
  theirs. For the stock firmware, see the
  [upstream README](https://github.com/meshcore-dev/MeshCore#readme).

## License

MIT, the same as upstream. See `LICENSE`.
