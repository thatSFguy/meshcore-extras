# Browser flashing for nRF52 boards

Used by `program.html` (`assets/program.js`) to enter DFU mode, fully erase and
install an OTA `.zip` over Web Serial, like the MeshCore web flasher.

| File | Source | License |
|---|---|---|
| `dfu.js` | [meshcore-dev/flasher.meshcore.io](https://github.com/meshcore-dev/flasher.meshcore.io) `lib/dfu.js`: adafruit-nrfutil serial DFU in JS | MIT, see `LICENSE-meshcore-flasher` |
| `zip.min.js` | same repo, `lib/zip.min.js`: [zip.js](https://github.com/gildas-lormeau/zip.js) | BSD-3-Clause |
| `FLASH_ERASE_nrf52_softdevice_v6.zip` | [flasher.meshcore.io](https://flasher.meshcore.io) erase firmware: formats the internal LittleFS storage | as distributed by MeshCore |

They're copied here because flasher.meshcore.io sends no CORS headers, so the
browser can't fetch them from there.
