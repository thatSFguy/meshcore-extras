import { hasSerial } from "./serial.js";

const KIND_TEXT = {
  relay: "For a relay you leave in your car. Configure it afterwards on the Configure relay page.",
  kiss: "For the LilyGo T-Deck (keyboard, touch screen, speaker), or a LilyGo T-LoRa V2.1-1.6 with a CardKB keyboard, buzzer (GPIO 15) and vibration motor (GPIO 13).",
};

const PLATFORM_LABEL = { esp32: "ESP32", nrf52: "nRF52", rp2040: "RP2040", stm32: "STM32" };

let firmwares = [];
let kind = "relay";
let selected = null;

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

async function load() {
  try {
    const r = await fetch("firmware/index.json", { cache: "no-cache" });
    if (!r.ok) throw new Error(r.status);
    const data = await r.json();
    firmwares = data.firmwares || [];
  } catch {
    $("#boards").innerHTML = `<p class="muted" style="padding:10px 12px;margin:0">Firmware list unavailable. Try again later.</p>`;
    return;
  }
  render();
}

function render() {
  $("#kind-desc").textContent = KIND_TEXT[kind];
  document.querySelectorAll(".seg button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.kind === kind)));
  const q = $("#search").value.trim().toLowerCase();
  const list = firmwares
    .filter((f) => f.kind === kind)
    .filter((f) => !q || f.board.toLowerCase().includes(q) || f.id.toLowerCase().includes(q))
    .sort((a, b) => a.board.localeCompare(b.board));
  $("#boards").innerHTML = list.length
    ? list.map((f) => `<button type="button" role="option" data-id="${esc(f.id)}" aria-pressed="${selected?.id === f.id}">
        <span>${esc(f.board)}</span><span class="plat">${esc(f.chip || PLATFORM_LABEL[f.platform] || f.platform)}</span></button>`).join("")
    : `<p class="muted" style="padding:10px 12px;margin:0">No matching boards.</p>`;
  $("#board-count").textContent = `${list.length} board${list.length === 1 ? "" : "s"}`;
  $("#boards").querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
    selected = firmwares.find((f) => f.id === b.dataset.id);
    render();
    renderInstall();
  }));
}

function download(f, key, label) {
  const path = f.files[key];
  return path ? `<a class="button" href="firmware/${esc(path)}" download>${label}</a>` : "";
}

function renderInstall() {
  const el = $("#install");
  const f = selected;
  if (!f) { el.innerHTML = `<p class="muted">Choose a board above.</p>`; return; }
  const head = `<p style="margin-top:0"><strong>${esc(f.board)}</strong> &middot; <span class="mono">${esc(f.version)}</span></p>`;

  if (f.platform === "esp32") {
    el.innerHTML = head + (hasSerial
      ? `<esp-web-install-button manifest="firmware/${esc(f.manifest)}">
           <button slot="activate" class="primary">Connect and install</button>
           <span slot="unsupported" class="note">Use desktop Chrome or Edge to install from the browser.</span>
           <span slot="not-allowed" class="note">The page must be served over HTTPS.</span>
         </esp-web-install-button>`
      : `<div class="note">Installing from the browser needs desktop Chrome or Edge. You can still download the file below.</div>`)
      + `<ol class="howto">
          <li>Plug the board in with a USB data cable.</li>
          <li>Click <strong>Connect and install</strong> and pick its port.</li>
          <li><strong>Updating?</strong> Leave <em>Erase device</em> unticked to keep your settings, contacts and keys.
            Tick it for a clean first install.</li>
        </ol>
        <div class="actions">${download(f, "merged", "Download .bin (full image)")}</div>`;
  } else if (f.platform === "nrf52") {
    const byHand = `<ol class="howto">
        <li>Download the <code>.uf2</code> file.</li>
        <li>Plug the board in, then <strong>double-press its reset button</strong> quickly. A USB drive appears
          (for example <code>RAK4631</code> or <code>T1000-E</code>).</li>
        <li>Drag the <code>.uf2</code> file onto that drive. The board installs it and restarts. Your settings are kept.</li>
      </ol>`;
    if (hasSerial && f.files.zip) {
      el.innerHTML = head + `
        <ol class="howto flash">
          <li><strong>Enter DFU mode.</strong> Plug the board in with a USB data cable, click the button and pick its port.
            Skip this if you already double-pressed reset.
            <div class="actions"><button type="button" id="nrf-dfu">Enter DFU mode</button><span class="status small" id="nrf-dfu-status"></span></div></li>
          <li><strong>Erase flash</strong> <span class="muted">(optional, first install only)</span>.
            Wipes everything stored on the board: its identity and keys, admin password and settings${f.kind === "relay" ? ", and the edge policy" : ", contacts and channels"}.
            <strong>Skip it when updating.</strong> Afterwards, enter DFU mode again.
            <div class="actions"><button type="button" class="danger" id="nrf-erase">Erase flash</button><span class="status small" id="nrf-erase-status"></span></div>
            <progress id="nrf-erase-prog" max="100" value="0" hidden></progress></li>
          <li><strong>Install.</strong> Pick the board's port again. It restarts into the new firmware when done.
            <div class="actions"><button type="button" class="primary" id="nrf-install">Install</button><span class="status small" id="nrf-install-status"></span></div>
            <progress id="nrf-install-prog" max="100" value="0" hidden></progress></li>
        </ol>
        <details class="byhand"><summary>Or install by hand with the <code>.uf2</code></summary>${byHand}</details>
        <div class="actions">${download(f, "uf2", "Download .uf2")}${download(f, "zip", "Download .zip (OTA)")}</div>`;
      wireNrf52(f);
    } else {
      el.innerHTML = head
        + (f.files.zip ? `<div class="note">Installing from the browser needs desktop Chrome or Edge. You can still install the <code>.uf2</code> by hand.</div>` : "")
        + byHand
        + `<div class="actions">${download(f, "uf2", "Download .uf2")}</div>`;
    }
  } else if (f.platform === "rp2040") {
    el.innerHTML = head + `<ol class="howto">
        <li>Download the <code>.uf2</code> file.</li>
        <li>Hold the <strong>BOOTSEL</strong> button while plugging the board in. A drive called <code>RPI-RP2</code> appears.</li>
        <li>Drag the <code>.uf2</code> file onto it. The board installs it and restarts.</li>
      </ol>
      <div class="actions">${download(f, "uf2", "Download .uf2")}</div>`;
  } else {
    el.innerHTML = head + `<p>STM32 boards are flashed with
        <a href="https://www.st.com/en/development-tools/stm32cubeprog.html">STM32CubeProgrammer</a>
        (ST-Link or the board's serial bootloader). Download the file and open it there.</p>
      <div class="actions">${download(f, "hex", "Download .hex")}${download(f, "bin", "Download .bin")}</div>`;
  }
}

// nRF52 browser install: 1200-baud touch into the bootloader, optional erase
// (flashes MeshCore's LittleFS formatter), then serial DFU of the OTA .zip.
// The DFU code (assets/flasher/) is loaded on first use.
const ERASE_ZIP = "assets/flasher/FLASH_ERASE_nrf52_softdevice_v6.zip";
let dfuLib = null;
const loadDfu = async () => (dfuLib ??= (await import("./flasher/dfu.js")).Dfu);

async function fetchBlob(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`download failed (HTTP ${r.status})`);
  return r.blob();
}

async function pickPort() {
  try { return await navigator.serial.requestPort(); }
  catch { return null; }   // picker closed
}

function wireNrf52(f) {
  const btns = ["#nrf-dfu", "#nrf-erase", "#nrf-install"].map((s) => $(s));
  const status = (id, text, cls = "") => { const e = $(id); e.textContent = text; e.className = `status small ${cls}`; };
  const busy = async (fn) => {
    btns.forEach((b) => (b.disabled = true));
    try { await fn(); } finally { btns.forEach((b) => (b.disabled = false)); }
  };

  async function dfuFlash(blob, prog, statusId, label) {
    const Dfu = await loadDfu();
    const port = await pickPort();
    if (!port) return false;
    prog.hidden = false; prog.value = 0;
    status(statusId, "Connecting…");
    try {
      await new Dfu(port).dfuUpdate(blob, (p) => { prog.value = p; status(statusId, `${label} ${p}%`); });
      prog.value = 100;
      return true;
    } catch (e) {
      prog.hidden = true;
      status(statusId, `Failed: ${e.message || e}. Is the board in DFU mode? Reset it and try again.`, "err");
      return false;
    }
  }

  $("#nrf-dfu").addEventListener("click", () => busy(async () => {
    const Dfu = await loadDfu();
    const port = await pickPort();
    if (!port) return;
    status("#nrf-dfu-status", "Resetting into the bootloader…");
    try {
      await Dfu.forceDfuMode(port);
      status("#nrf-dfu-status", "DFU mode active. The board now has a new port: pick that one next.", "ok");
    } catch (e) {
      status("#nrf-dfu-status", `Failed: ${e.message || e}. Double-press reset instead.`, "err");
    }
  }));

  $("#nrf-erase").addEventListener("click", () => {
    if (!confirm("Erase everything stored on the board, including its identity and keys?\n\nSkip this when updating.")) return;
    busy(async () => {
      let blob;
      try { blob = await fetchBlob(ERASE_ZIP); }
      catch (e) { status("#nrf-erase-status", `Failed: ${e.message}`, "err"); return; }
      if (await dfuFlash(blob, $("#nrf-erase-prog"), "#nrf-erase-status", "Erasing")) {
        status("#nrf-erase-status", "Flash erased. Enter DFU mode again, then install.", "ok");
        status("#nrf-dfu-status", "");
      }
    });
  });

  $("#nrf-install").addEventListener("click", () => busy(async () => {
    let blob;
    try { blob = await fetchBlob(`firmware/${f.files.zip}`); }
    catch (e) { status("#nrf-install-status", `Failed: ${e.message}`, "err"); return; }
    if (await dfuFlash(blob, $("#nrf-install-prog"), "#nrf-install-status", "Installing")) {
      status("#nrf-install-status", "Installed. The board restarts into the new firmware.", "ok");
      status("#nrf-dfu-status", "");
    }
  }));
}

document.querySelectorAll(".seg button").forEach((b) => b.addEventListener("click", () => {
  kind = b.dataset.kind;
  selected = null;
  render();
  renderInstall();
}));
$("#search").addEventListener("input", render);
load();
