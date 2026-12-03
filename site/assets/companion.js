// MeshCore companion protocol client over USB (Web Serial) or Bluetooth
// (Web Bluetooth, Nordic UART service). Frame layouts are from
// examples/companion_radio/MyMesh.cpp.

import { FrameLink } from "./serial.js";

export const hasBluetooth = typeof navigator !== "undefined" && "bluetooth" in navigator;

const CMD = {
  APP_START: 1, SEND_TXT_MSG: 2, SEND_CHANNEL_TXT_MSG: 3, GET_CONTACTS: 4, GET_DEVICE_TIME: 5,
  SET_DEVICE_TIME: 6, SEND_SELF_ADVERT: 7, SET_ADVERT_NAME: 8, SYNC_NEXT_MESSAGE: 10, SET_RADIO_PARAMS: 11,
  SET_RADIO_TX_POWER: 12, RESET_PATH: 13, SET_ADVERT_LATLON: 14, REMOVE_CONTACT: 15, ADD_UPDATE_CONTACT: 9, IMPORT_CONTACT: 18, REBOOT: 19, DEVICE_QUERY: 22, SEND_LOGIN: 26,
  SET_OTHER_PARAMS: 38, SET_PATH_HASH_MODE: 61,
  LOGOUT: 29, GET_CHANNEL: 31, SET_CHANNEL: 32, SEND_BINARY_REQ: 50,
};
const RESP = {
  OK: 0, ERR: 1, CONTACTS_START: 2, CONTACT: 3, END_OF_CONTACTS: 4, SELF_INFO: 5, SENT: 6,
  CONTACT_MSG: 7, CHANNEL_MSG: 8, CURR_TIME: 9, NO_MORE_MESSAGES: 10, DEVICE_INFO: 13,
  CONTACT_MSG_V3: 16, CHANNEL_MSG_V3: 17, CHANNEL_INFO: 18,
};
export const PUSH = {
  ADVERT: 0x80, PATH_UPDATED: 0x81, SEND_CONFIRMED: 0x82, MSG_WAITING: 0x83, LOGIN_SUCCESS: 0x85,
  LOGIN_FAIL: 0x86, LOG_RX_DATA: 0x88, NEW_ADVERT: 0x8a, BINARY_RESPONSE: 0x8c,
  CONTACT_DELETED: 0x8f,
};
export const ADV_TYPE = { CHAT: 1, REPEATER: 2, ROOM: 3, SENSOR: 4 };
const TXT_PLAIN = 0, TXT_CLI = 1, TXT_SIGNED = 2;
export const TXT_TYPE = { PLAIN: TXT_PLAIN, CLI: TXT_CLI, SIGNED: TXT_SIGNED };

const enc = new TextEncoder();
const dec = new TextDecoder();
// a NUL-terminated string; a name cut mid-character by its fixed-size field loses the broken tail
const cstr = (b) => { const z = b.indexOf(0); return dec.decode(z >= 0 ? b.subarray(0, z) : b).replace(/[\uFFFD\u200D\uFE0F]+$/, ""); };
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const i32 = (b, o) => u32(b, o) | 0;
const putU32 = (a, o, v) => { a[o] = v & 255; a[o + 1] = (v >>> 8) & 255; a[o + 2] = (v >>> 16) & 255; a[o + 3] = (v >>> 24) & 255; };
export const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const unhex = (s) => Uint8Array.from(s.match(/../g), (h) => parseInt(h, 16));

// ---------------------------------------------------------------- transports

// USB: '<' len16 payload out, '>' len16 payload in.
class UsbTransport extends FrameLink {
  constructor() { super(); this.onFrame = null; }
  get label() { return "USB"; }
  _frame(f) { this.onFrame?.(f); }
  async send(payload) {
    const out = new Uint8Array(3 + payload.length);
    out[0] = 0x3c;
    out[1] = payload.length & 255;
    out[2] = payload.length >> 8;
    out.set(payload, 3);
    await this._write(out);
  }
}

// Bluetooth: one frame per write / notification, no header.
const NUS = "6e400001-b5a3-f393-e0a9-e50e24dcca9e";
const NUS_RX = "6e400002-b5a3-f393-e0a9-e50e24dcca9e";   // we write
const NUS_TX = "6e400003-b5a3-f393-e0a9-e50e24dcca9e";   // device notifies

class BleTransport {
  constructor(device = null) { this.dev = device; this.rx = null; this.onFrame = null; this.onDisconnect = null; this.wq = Promise.resolve(); }
  get label() { return this.dev?.name ? `Bluetooth (${this.dev.name})` : "Bluetooth"; }
  get connected() { return !!this.dev?.gatt?.connected; }
  async connect() {
    this.dev ??= await navigator.bluetooth.requestDevice({ filters: [{ services: [NUS] }] });
    this.dev.addEventListener("gattserverdisconnected", () => { this.rx = null; this.onDisconnect?.(); });
    const gatt = await this.dev.gatt.connect();
    const svc = await gatt.getPrimaryService(NUS);
    this.rx = await svc.getCharacteristic(NUS_RX);
    const tx = await svc.getCharacteristic(NUS_TX);
    tx.addEventListener("characteristicvaluechanged", (e) => {
      const v = e.target.value;
      this.onFrame?.(new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength)));
    });
    await tx.startNotifications();
  }
  async disconnect() { try { this.dev?.gatt?.disconnect(); } catch {} }
  send(payload) {
    // GATT allows one operation at a time
    const p = this.wq.then(() => this.rx.writeValueWithResponse(payload));
    this.wq = p.catch(() => {});
    return p;
  }
}

// ---------------------------------------------------------------- client

export class Companion {
  constructor() {
    this.t = null;
    this.queue = Promise.resolve();
    this.waiter = null;   // { accept(frame) -> true when done, resolve, reject }
    this.onPush = null;   // (frame) => void
    this.onDisconnect = null;
    this.self = null;
    this.maxChannels = 8;
    this.device = { model: "", version: "" };
  }

  get connected() { return !!this.t; }
  get label() { return this.t?.label || ""; }

  // kind: "usb" | "ble". device: an already-granted SerialPort or
  // BluetoothDevice to reconnect to without the picker.
  async connect(kind, device = null) {
    const t = kind === "ble" ? new BleTransport(device) : new UsbTransport();
    t.onFrame = (f) => this._frame(f);
    t.onDisconnect = () => { if (this.t === t) { this.t = null; this.waiter?.reject(new Error("Disconnected")); this.waiter = null; this.onDisconnect?.(); } };
    if (kind === "ble") await t.connect(); else await t.connect(115200, device);
    this.kind = kind;
    this.handle = kind === "ble" ? t.dev : t.port;   // the SerialPort or BluetoothDevice
    this.t = t;
    try {
      await this._hello();
    } catch (e) {
      await this.disconnect();
      throw e;
    }
  }

  async disconnect() {
    const t = this.t;
    this.t = null;
    if (t) await t.disconnect();
  }

  _frame(f) {
    if (f[0] >= 0x80) { this.onPush?.(f); return; }
    const w = this.waiter;
    if (w && w.accept(f)) { this.waiter = null; w.resolve(); }
  }

  // Sends payload and collects reply frames until accept() says done.
  _exchange(payload, accept, timeoutMs = 4000) {
    const run = () => new Promise((resolve, reject) => {
      if (!this.t) { reject(new Error("Not connected")); return; }
      const timer = setTimeout(() => { if (this.waiter?.resolve === done) { this.waiter = null; reject(new Error("No reply from the radio")); } }, timeoutMs);
      const done = () => { clearTimeout(timer); resolve(); };
      this.waiter = { accept, resolve: done, reject: (e) => { clearTimeout(timer); reject(e); } };
      this.t.send(payload).catch((e) => { clearTimeout(timer); this.waiter = null; reject(e); });
    });
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  async request(payload, timeoutMs) {
    let reply;
    await this._exchange(payload, (f) => { reply = f; return true; }, timeoutMs);
    return reply;
  }

  async _hello() {
    const di = await this.request(Uint8Array.of(CMD.DEVICE_QUERY, 3));
    if (di[0] === RESP.DEVICE_INFO) {
      this.maxChannels = di[3] || 8;
      this.device = {
        model: cstr(di.subarray(20, 60)), version: cstr(di.subarray(60, 80)), build: cstr(di.subarray(8, 20)),
        protocol: di[1],
        clientRepeat: di.length > 80 ? di[80] : 0,                 // v9+
        pathHashMode: di.length > 81 ? di[81] : null,              // v10+: bytes per hop - 1
      };
    }
    const app = enc.encode("meshcore-extras");
    const start = new Uint8Array(8 + app.length);
    start[0] = CMD.APP_START;
    start[1] = 3;
    start.set(app, 8);
    const si = await this.request(start);
    if (si[0] !== RESP.SELF_INFO) throw new Error("This isn't a MeshCore companion radio");
    this.self = {
      pubKey: hex(si.subarray(4, 36)),
      lat: i32(si, 36) / 1e6, lon: i32(si, 40) / 1e6,
      txPower: (si[2] << 24) >> 24, maxTxPower: si[3],
      multiAcks: si[44], advertLocPolicy: si[45], telemetry: si[46], manualAddContacts: si[47],
      name: cstr(si.subarray(58)),
      freq: u32(si, 48) / 1000, bw: u32(si, 52) / 1000, sf: si[56], cr: si[57],
    };
  }

  // Re-reads device info and settings after a change.
  refresh() { return this._hello(); }

  async _ok(frame, what) {
    const r = await this.request(frame);
    if (r[0] !== RESP.OK) throw new Error(`${what}: the radio refused it`);
  }

  setName(name) {
    const n = enc.encode(name).subarray(0, 31);
    return this._ok(Uint8Array.of(CMD.SET_ADVERT_NAME, ...n), "Name");
  }

  // freq MHz, bw kHz. clientRepeat is sent back as it was: leaving it out turns it off.
  setRadio(freq, bw, sf, cr) {
    const f = new Uint8Array(12);
    f[0] = CMD.SET_RADIO_PARAMS;
    putU32(f, 1, Math.round(freq * 1000));
    putU32(f, 5, Math.round(bw * 1000));
    f[9] = sf;
    f[10] = cr;
    f[11] = this.device.clientRepeat ? 1 : 0;
    return this._ok(f, "Radio settings");
  }

  setTxPower(dbm) { return this._ok(Uint8Array.of(CMD.SET_RADIO_TX_POWER, dbm & 255), "Transmit power"); }

  // mode 0..2 = 1..3 bytes per hop
  setPathHashMode(mode) { return this._ok(Uint8Array.of(CMD.SET_PATH_HASH_MODE, 0, mode), "Path hash size"); }

  setLocation(lat, lon) {
    const f = new Uint8Array(9);
    f[0] = CMD.SET_ADVERT_LATLON;
    putU32(f, 1, Math.round(lat * 1e6));
    putU32(f, 5, Math.round(lon * 1e6));
    return this._ok(f, "Location");
  }

  // all four go together: the radio overwrites each one sent
  setOtherParams({ manualAddContacts, telemetry, advertLocPolicy, multiAcks }) {
    return this._ok(Uint8Array.of(CMD.SET_OTHER_PARAMS, manualAddContacts, telemetry, advertLocPolicy, multiAcks), "Settings");
  }

  reboot() { return this.t?.send(Uint8Array.of(CMD.REBOOT, ...enc.encode("reboot"))); }

  // Sets the radio clock from this computer when it is behind (the firmware
  // never moves its clock backwards).
  async syncClock() {
    const r = await this.request(Uint8Array.of(CMD.GET_DEVICE_TIME));
    if (r[0] !== RESP.CURR_TIME) return;
    const now = Math.floor(Date.now() / 1000);
    if (u32(r, 1) < now - 60) {
      const f = new Uint8Array(5);
      f[0] = CMD.SET_DEVICE_TIME;
      putU32(f, 1, now);
      await this.request(f);
    }
  }

  async getContacts() {
    const list = [];
    let err = false;
    await this._exchange(Uint8Array.of(CMD.GET_CONTACTS), (f) => {
      if (f[0] === RESP.CONTACT) list.push(parseContact(f));
      if (f[0] === RESP.ERR) err = true;
      return f[0] === RESP.END_OF_CONTACTS || f[0] === RESP.ERR;
    }, 15000);
    if (err) throw new Error("The radio is busy listing contacts");
    return list;
  }

  async getChannels() {
    const out = [];
    for (let i = 0; i < this.maxChannels; i++) {
      const r = await this.request(Uint8Array.of(CMD.GET_CHANNEL, i));
      if (r[0] !== RESP.CHANNEL_INFO) continue;
      const name = cstr(r.subarray(2, 34));
      if (name) out.push({ idx: r[1], name, secret: hex(r.subarray(34, 50)) });
    }
    return out;
  }

  // Writes a channel slot. An empty name and an all-zero secret clear it.
  setChannel(idx, name, secretHex) {
    const f = new Uint8Array(50);
    f[0] = CMD.SET_CHANNEL;
    f[1] = idx;
    f.set(enc.encode(name).subarray(0, 31), 2);
    f.set(unhex(secretHex), 34);
    return this._ok(f, "Channel");
  }

  // Next queued message, or null when there are none.
  async syncNext() {
    const f = await this.request(Uint8Array.of(CMD.SYNC_NEXT_MESSAGE));
    return parseMessage(f);
  }

  async sendChannel(idx, text, ts) {
    const t = enc.encode(text);
    const f = new Uint8Array(7 + t.length);
    f[0] = CMD.SEND_CHANNEL_TXT_MSG;
    f[1] = TXT_PLAIN;
    f[2] = idx;
    putU32(f, 3, ts);
    f.set(t, 7);
    const r = await this.request(f);
    if (r[0] !== RESP.OK) throw new Error("The radio didn't send the message");
  }

  // Returns { flood, ack (hex), timeoutMs }.
  async sendDirect(pubKeyHex, text, ts, attempt = 0) {
    const t = enc.encode(text);
    const f = new Uint8Array(13 + t.length);
    f[0] = CMD.SEND_TXT_MSG;
    f[1] = TXT_PLAIN;
    f[2] = attempt;
    putU32(f, 3, ts);
    f.set(unhex(pubKeyHex.substring(0, 12)), 7);
    f.set(t, 13);
    const r = await this.request(f);
    if (r[0] !== RESP.SENT) throw new Error(r[0] === RESP.ERR && r[1] === 2 ? "That contact isn't on the radio" : "The radio didn't send the message");
    return { flood: r[1] === 1, ack: hex(r.subarray(2, 6)), timeoutMs: u32(r, 6) };
  }

  // Sends a login (room or repeater password). The answer arrives later as
  // PUSH LOGIN_SUCCESS / LOGIN_FAIL, or never (a room drops a wrong password
  // when it doesn't allow read-only guests). Returns { timeoutMs }.
  async sendLogin(pubKeyHex, password) {
    // MeshCore keeps 15 bytes of a password (CommonCLI's password[16]) and
    // its companion sends at most 15, so a longer one is its first 15.
    const pw = enc.encode(password).subarray(0, 15);
    const f = new Uint8Array(33 + pw.length);
    f[0] = CMD.SEND_LOGIN;
    f.set(unhex(pubKeyHex), 1);
    f.set(pw, 33);
    const r = await this.request(f);
    if (r[0] !== RESP.SENT) throw new Error(r[0] === RESP.ERR && r[1] === 2 ? "That room isn't in the radio's contacts" : "The radio didn't send the sign-in");
    return { flood: r[1] === 1, timeoutMs: u32(r, 6) };
  }

  // A CLI command to a node we're signed in to as admin. The node answers
  // with a TXT_TYPE_CLI_DATA message, and never ACKs.
  async sendCli(pubKeyHex, command) {
    const t = enc.encode(command);
    const f = new Uint8Array(13 + t.length);
    f[0] = CMD.SEND_TXT_MSG;
    f[1] = TXT_CLI;
    f[2] = 0;
    putU32(f, 3, Math.floor(Date.now() / 1000));   // the radio uses its own clock for CLI
    f.set(unhex(pubKeyHex.substring(0, 12)), 7);
    f.set(t, 13);
    const r = await this.request(f);
    if (r[0] !== RESP.SENT) throw new Error("The radio didn't send the command");
    return { flood: r[1] === 1, timeoutMs: u32(r, 6) };
  }

  // A binary request (e.g. neighbours). Returns { tag (hex), timeoutMs }; the
  // answer arrives as PUSH BINARY_RESPONSE with the same tag. The radio keeps
  // one request pending at a time.
  async sendBinaryReq(pubKeyHex, payload) {
    const f = new Uint8Array(33 + payload.length);
    f[0] = CMD.SEND_BINARY_REQ;
    f.set(unhex(pubKeyHex), 1);
    f.set(payload, 33);
    const r = await this.request(f);
    if (r[0] !== RESP.SENT) throw new Error(r[0] === RESP.ERR && r[1] === 2 ? "That node isn't in the radio's contacts" : "The radio didn't send the request");
    return { tag: hex(r.subarray(2, 6)), flood: r[1] === 1, timeoutMs: u32(r, 6) };
  }

  // Forgets the stored route to a contact, so the next send floods (and the
  // reply teaches the radio a fresh route).
  resetPath(pubKeyHex) {
    const f = new Uint8Array(33);
    f[0] = CMD.RESET_PATH;
    f.set(unhex(pubKeyHex), 1);
    return this._ok(f, "Reset route");
  }

  // Writes a contact straight into the radio's table, with no route (the
  // first message floods). Throws when the table is full.
  async addContact({ pubKey, type, name, timestamp = 0, lat = null, lon = null }) {
    const hasLoc = lat != null && lon != null;
    const f = new Uint8Array(1 + 32 + 3 + 64 + 32 + 4 + (hasLoc ? 8 : 0));
    f[0] = CMD.ADD_UPDATE_CONTACT;
    f.set(unhex(pubKey), 1);
    f[33] = type;
    f[34] = 0;          // flags
    f[35] = 0xff;       // no route yet
    f.set(enc.encode(name).subarray(0, 31), 100);
    putU32(f, 132, timestamp);
    if (hasLoc) { putU32(f, 136, Math.round(lat * 1e6) >>> 0); putU32(f, 140, Math.round(lon * 1e6) >>> 0); }
    const r = await this.request(f);
    if (r[0] === RESP.OK) return;
    throw new Error(r[0] === RESP.ERR && r[1] === 3 ? "The radio's contact list is full: delete a node first" : "The radio refused the contact");
  }

  // Hands a signed advert packet to the radio, which checks it and adds the
  // node as if it had heard the advert (so only when automatic adding is on).
  async importContact(raw) {
    const f = new Uint8Array(1 + raw.length);
    f[0] = CMD.IMPORT_CONTACT;
    f.set(raw, 1);
    const r = await this.request(f);
    if (r[0] !== RESP.OK) throw new Error("The radio refused the advert");
  }

  // Deletes a contact from the radio. Resolves true when deleted, false when
  // the radio didn't have it.
  async removeContact(pubKeyHex) {
    const f = new Uint8Array(33);
    f[0] = CMD.REMOVE_CONTACT;
    f.set(unhex(pubKeyHex), 1);
    const r = await this.request(f);
    if (r[0] === RESP.OK) return true;
    if (r[0] === RESP.ERR) return false;
    throw new Error("Delete: the radio refused it");
  }

  async logout(pubKeyHex) {
    const f = new Uint8Array(33);
    f[0] = CMD.LOGOUT;
    f.set(unhex(pubKeyHex), 1);
    await this.request(f);
  }

  async sendAdvert(flood) {
    const r = await this.request(Uint8Array.of(CMD.SEND_SELF_ADVERT, flood ? 1 : 0));
    if (r[0] !== RESP.OK) throw new Error("The radio didn't send the advert");
  }
}

// path_len byte: 0xff = no path (flood); else top 2 bits = hash width - 1, low 6 bits = hops
const hopsOf = (pl) => (pl === 0xff ? null : pl & 0x3f);
function pathOf(pl, bytes) {
  if (pl === 0xff) return [];
  const w = ((pl >> 6) & 3) + 1, out = [];
  for (let h = 0; h < (pl & 0x3f) && (h + 1) * w <= bytes.length; h++) out.push(hex(bytes.subarray(h * w, (h + 1) * w)));
  return out;
}

function parseContact(f) {
  return {
    pubKey: hex(f.subarray(1, 33)),
    type: f[33],
    flags: f[34],
    pathLen: f[35],
    hops: hopsOf(f[35]),
    outPath: pathOf(f[35], f.subarray(36, 100)),
    name: cstr(f.subarray(100, 132)),
    lastAdvert: u32(f, 132),   // the advert's own timestamp: the NODE's clock, often wrong
    lat: f.length >= 140 ? i32(f, 136) / 1e6 : 0,
    lon: f.length >= 144 ? i32(f, 140) / 1e6 : 0,
    heard: f.length >= 148 ? u32(f, 144) : 0,   // lastmod: this radio's clock when it last heard/updated it
  };
}

export const contactFromPush = parseContact;

// PUSH BINARY_RESPONSE: { tag (hex), body }
export const parseBinaryResponse = (f) => ({ tag: hex(f.subarray(2, 6)), body: f.subarray(6) });

// PUSH LOGIN_SUCCESS / LOGIN_FAIL: { ok, prefix (6 bytes hex), role }
// role: "admin" | "member" | "guest" (a room's read-only guest: receives
// posts, but its own are dropped). From the ACL byte when the firmware
// sends it, else the legacy byte (rooms: 2 = guest).
export function parseLogin(f) {
  const prefix = hex(f.subarray(2, 8));
  if (f[0] === PUSH.LOGIN_FAIL) return { ok: false, prefix };
  let role = "member";
  if (f[1] === 1) role = "admin";
  else if (f.length >= 13) role = (f[12] & 3) === 0 ? "guest" : (f[12] & 3) === 3 ? "admin" : "member";
  else if (f[1] === 2) role = "guest";
  return { ok: true, prefix, role };
}

// A message frame from CMD_SYNC_NEXT_MESSAGE, or null.
function parseMessage(f) {
  const c = f[0];
  if (c === RESP.CONTACT_MSG_V3 || c === RESP.CONTACT_MSG) {
    let i = c === RESP.CONTACT_MSG_V3 ? 4 : 1;
    const snr = c === RESP.CONTACT_MSG_V3 ? ((f[1] << 24) >> 24) / 4 : null;
    const prefix = hex(f.subarray(i, i + 6)); i += 6;
    const pathLen = f[i++];
    const type = f[i++];
    const ts = u32(f, i); i += 4;
    // room servers send posts as "signed" text: the author's 4-byte key prefix first
    let author = null;
    if (type === TXT_SIGNED) { author = hex(f.subarray(i, i + 4)); i += 4; }
    return { kind: "dm", prefix, hops: hopsOf(pathLen), type, ts, snr, author, text: dec.decode(f.subarray(i)) };
  }
  if (c === RESP.CHANNEL_MSG_V3 || c === RESP.CHANNEL_MSG) {
    let i = c === RESP.CHANNEL_MSG_V3 ? 4 : 1;
    const snr = c === RESP.CHANNEL_MSG_V3 ? ((f[1] << 24) >> 24) / 4 : null;
    const idx = f[i++];
    const pathLen = f[i++];
    const type = f[i++];
    const ts = u32(f, i); i += 4;
    const raw = dec.decode(f.subarray(i));
    // channel text is "Sender: body"
    const sep = raw.indexOf(": ");
    const sender = sep > 0 && sep < 32 ? raw.substring(0, sep) : "";
    const text = sender ? raw.substring(sep + 2) : raw;
    return { kind: "channel", idx, hops: hopsOf(pathLen), type, ts, snr, sender, text };
  }
  return null;   // RESP_CODE_NO_MORE_MESSAGES or something unexpected
}
