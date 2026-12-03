// MeshCore Chat: a browser client for a companion radio over USB or
// Bluetooth, with reactions, replies and mentions in the phone apps' text
// formats (see meshtext.js). History is kept in IndexedDB, per radio.

import { Companion, PUSH, ADV_TYPE, TXT_TYPE, hasBluetooth, hex, parseLogin, parseBinaryResponse } from "./companion.js";
import * as N from "./neighbours.js";
import * as P from "./passive.js";
import { RADIO_PRESETS } from "./presets.js";
import * as C from "./channels.js";
import { hasSerial, toast } from "./serial.js";
import * as T from "./meshtext.js";
import { SOUNDS, play, unlock } from "./sounds.js";
import * as R from "./repeats.js";
import * as CL from "./contactlink.js";

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const comp = new Companion();
const QUICK_REACTIONS = ["👍", "❤️", "😂"];
const MAX_RENDERED = 400;
const DM_ATTEMPTS = 3;

let dev = null;            // the radio's public key (hex): history is kept per radio
let self = null;           // { name, pubKey, ... }
let contacts = [];         // from the radio
let channels = [];         // { idx, name, secret }
let msgs = new Map();      // conv -> [message], oldest first
let current = null;        // open conversation key
let tab = "chats";         // sidebar tab: chats | nodes | map
let nodeFilter = 0;        // 0 = all, else ADV_TYPE
let openNode = null;       // public key shown in the node view
let replyTo = null;        // message being replied to
let lastRead = {};         // conv -> ms
let lastTs = 0;
let mutes = { convs: [], people: [] };   // per radio: conversation keys, lower-cased sender names
const pendingAcks = new Map();   // ack hex -> message
const seenReactions = new Set();
let recentSent = [];             // { msg, at, conv, pubKey? } of the last minute, newest last
let chanHashes = new Map();      // channel secret -> SHA-256(secret)[0]
const roomSessions = new Map();  // room public key -> "admin" | "member" | "guest" (this page's sign-ins)
const pendingLogins = new Map(); // 6-byte key prefix (hex) -> { resolve, reject, timer }
const pendingReqs = new Map();   // binary request tag (hex) -> { resolve, reject, timer }
let nbrTables = {};              // repeater key -> { at, total, entries }: mesh facts, shared by every radio
const fetching = new Set();      // repeater keys with a neighbour fetch running
const fetchProgress = new Map(); // repeater key -> "14 of 30" while paging
let passive = P.empty();         // link evidence from the RX log, per radio (see passive.js)

// Conversation keys: "c:<channel secret hex>" or "d:<first 6 bytes of the contact's key, hex>"
const chanConv = (c) => "c:" + c.secret;
const dmConv = (pubKeyOrPrefix) => "d:" + pubKeyOrPrefix.substring(0, 12);
const isChannelConv = (conv) => conv.startsWith("c:");

// ---------------------------------------------------------------- storage

const store = {
  get(k, def) { try { const v = localStorage.getItem("mcchat:" + k); return v ? JSON.parse(v) : def; } catch { return def; } },
  set(k, v) { try { localStorage.setItem("mcchat:" + k, JSON.stringify(v)); } catch {} },
};

let dbp = null;
function db() {
  dbp ??= new Promise((resolve, reject) => {
    const req = indexedDB.open("meshcore-chat", 1);
    req.onupgradeneeded = () => {
      const s = req.result.createObjectStore("messages", { keyPath: "id", autoIncrement: true });
      s.createIndex("dev", "dev");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

async function dbPut(m) {
  try {
    const d = await db();
    const rec = { ...m };
    delete rec._timer;
    await new Promise((resolve, reject) => {
      const tx = d.transaction("messages", "readwrite");
      const r = tx.objectStore("messages").put(rec);
      r.onsuccess = () => { m.id = r.result; resolve(); };
      tx.onerror = () => reject(tx.error);
    });
  } catch { /* history is a convenience: keep working without it */ }
}

async function dbLoad(device) {
  try {
    const d = await db();
    return await new Promise((resolve, reject) => {
      const r = d.transaction("messages").objectStore("messages").index("dev").getAll(device);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  } catch { return []; }
}

async function loadDevice(device) {
  dev = device;
  store.set("lastDev", dev);
  contacts = store.get(`${dev}:contacts`, []);
  channels = store.get(`${dev}:channels`, []);
  lastRead = store.get(`${dev}:read`, {});
  self = store.get(`${dev}:self`, null);
  mutes = Object.assign({ convs: [], people: [] }, store.get(`${dev}:mutes`, {}));
  nbrTables = store.get("nbrs", {});
  passive = P.prune(Object.assign(P.empty(), store.get(`${dev}:passive`, {})));
  // rooms keep a sign-in on their side (their ACL), so it outlives a refresh
  roomSessions.clear();
  for (const [k, v] of Object.entries(store.get(`${dev}:rooms`, {}))) roomSessions.set(k, v);
  msgs = new Map();
  const all = await dbLoad(dev);
  all.sort((a, b) => a.at - b.at || a.id - b.id);
  for (const m of all) {
    if (m.status === "sending") m.status = "failed";
    list(m.conv).push(m);
    if (m.out) lastTs = Math.max(lastTs, m.ts);
  }
}

function list(conv) {
  let l = msgs.get(conv);
  if (!l) msgs.set(conv, (l = []));
  return l;
}

function markRead(conv) {
  lastRead[conv] = Date.now();
  store.set(`${dev}:read`, lastRead);
}

// ---------------------------------------------------------------- alerts and muting

// what plays for each kind of alert ("" = silent); these settings are per browser
const ALERT_KINDS = [
  ["dm", "Direct messages", "chime"],
  ["channel", "Channel messages", "ping"],
  ["mention", "Mentions of me", "bell"],
  ["reaction", "Reactions to my messages", "pop"],
];
const settings = Object.assign(
  { sound: true, volume: 60, desktop: false, mentionsBreakMute: true, floodFallback: true },
  store.get("settings", {}),
);
settings.sounds = Object.assign(Object.fromEntries(ALERT_KINDS.map(([k, , d]) => [k, d])), settings.sounds || {});
const saveSettings = () => store.set("settings", settings);
const saveMutes = () => store.set(`${dev}:mutes`, mutes);

const isConvMuted = (conv) => mutes.convs.includes(conv);
const isPersonMuted = (name) => !!name && mutes.people.includes(name.trim().toLowerCase());

function toggleConvMute(conv) {
  mutes.convs = isConvMuted(conv) ? mutes.convs.filter((c) => c !== conv) : [...mutes.convs, conv];
  saveMutes();
  renderLists();
  if (current === conv) renderHead();
  toast(isConvMuted(conv) ? `Muted ${convInfo(conv).name}` : `Unmuted ${convInfo(conv).name}`);
}

function setPersonMuted(name, on) {
  const n = name.trim().toLowerCase();
  if (!n) return;
  mutes.people = mutes.people.filter((x) => x !== n);
  if (on) mutes.people.push(n);
  saveMutes();
  if (current) renderMsgs();
}

// kind: dm | channel | mention | reaction. Silent while you're looking at
// that conversation, for muted conversations (mentions may break through)
// and for muted people.
function alertUser(kind, conv, sender, title, body) {
  if (isPersonMuted(sender)) return;
  if (isConvMuted(conv) && !(kind === "mention" && settings.mentionsBreakMute)) return;
  if (!document.hidden && current === conv) return;
  if (settings.sound) play(settings.sounds[kind], settings.volume / 100);
  if (settings.desktop) notify(title, body, conv);
}

// ---------------------------------------------------------------- lookups

const contactByPrefix = (prefix) => contacts.find((c) => c.pubKey.startsWith(prefix));

function convInfo(conv) {
  if (isChannelConv(conv)) {
    const secret = conv.substring(2);
    const ch = channels.find((c) => c.secret === secret);
    return { channel: true, name: ch ? ch.name : "Removed channel", ch };
  }
  const prefix = conv.substring(2);
  const c = contactByPrefix(prefix);
  return { channel: false, room: c?.type === ADV_TYPE.ROOM, name: c ? c.name : `Unknown (${prefix.substring(0, 8)})`, contact: c };
}

// channels and rooms show who wrote each message; DMs don't
const isGroupConv = (conv) => { const i = convInfo(conv); return i.channel || i.room; };

// the sender name a message's reaction hash is built from (channels)
const senderOf = (m) => (m.out ? self?.name || "" : m.sender || "");

function avatarStyle(name, key) {
  let h = 0;
  for (const ch of key || name) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return `background:hsl(${h % 360} 45% 45%)`;
}
// the first whole character (an emoji made of several code points stays whole)
const graphemes = typeof Intl !== "undefined" && Intl.Segmenter ? new Intl.Segmenter() : null;
const firstChar = (s) => (graphemes ? graphemes.segment(s)[Symbol.iterator]().next().value?.segment : Array.from(s)[0]) || "?";
const initial = (name) => esc(firstChar(name.trim()).toUpperCase());

function nextTs() {
  lastTs = Math.max(Math.floor(Date.now() / 1000), lastTs + 1);
  return lastTs;
}

// ---------------------------------------------------------------- connection

function setConnected(on) {
  $("#dot").classList.toggle("on", on);
  $("#connect-row").hidden = on;
  $("#menu").hidden = true;
  // the menu stays for backup and settings; radio commands need the radio
  for (const b of document.querySelectorAll("#menu .radio-only")) b.hidden = !on;
  renderMe();
}

function renderMe() {
  $("#me-name").textContent = self?.name || "Not connected";
  $("#me-sub").textContent = comp.connected
    ? `${comp.label} · ${self.freq} MHz, SF${self.sf}, BW${self.bw}`
    : self ? "Offline: showing saved messages" : "Connect a companion radio";
}

let connecting = false;
let userDisconnected = false;   // Disconnect was chosen: don't reconnect by ourselves
let reconnectTimer = null;

// handle: an already-granted SerialPort / BluetoothDevice (no picker).
// auto: a reconnect we started ourselves; failures stay quiet.
async function connect(kind, handle = null, { auto = false } = {}) {
  if (connecting || comp.connected) return false;
  connecting = true;
  clearTimeout(reconnectTimer);
  if (auto) $("#me-sub").textContent = "Reconnecting…";
  try {
    await comp.connect(kind, handle);
  } catch (e) {
    connecting = false;
    if (!auto && e?.name !== "NotFoundError") toast(e.message || "Couldn't connect");
    renderMe();
    return false;
  }
  connecting = false;
  userDisconnected = false;
  rememberLink();
  if (comp.self.pubKey !== dev) {
    await loadDevice(comp.self.pubKey);
    restoreView();
  }
  self = comp.self;
  store.set(`${dev}:self`, self);
  setConnected(true);
  try {
    await comp.syncClock().catch(() => {});
    await reloadLists();
    await drain();
  } catch (e) {
    toast(e.message);
  }
  return true;
}

// what to reconnect to after a refresh or a dropped link
function rememberLink() {
  const h = comp.handle;
  const link = { kind: comp.kind };
  if (comp.kind === "usb") { try { link.usb = h.getInfo(); } catch {} }
  else { link.bleId = h?.id; link.name = h?.name; }
  store.set("lastLink", link);
  lastHandle = h;
}
let lastHandle = null;

const sameUsb = (port, info) => {
  try { const i = port.getInfo(); return i.usbVendorId === info?.usbVendorId && i.usbProductId === info?.usbProductId; } catch { return false; }
};

// Reconnects to the last radio without asking, when the browser still
// allows it: USB ports stay granted to the site; Bluetooth devices only
// where the browser has getDevices().
async function autoConnect() {
  try { return await tryAutoConnect(); } catch { return false; }
}
async function tryAutoConnect() {
  const link = store.get("lastLink", null);
  if (!link || comp.connected || userDisconnected) return false;
  if (link.kind === "usb" && hasSerial) {
    const ports = await navigator.serial.getPorts().catch(() => []);
    const matches = ports.filter((p) => sameUsb(p, link.usb));
    const port = matches.length === 1 ? matches[0] : ports.length === 1 ? ports[0] : null;
    return port ? connect("usb", port, { auto: true }) : false;
  }
  if (link.kind === "ble" && hasBluetooth) {
    let d = lastHandle;
    if (!d && navigator.bluetooth.getDevices) {
      const devs = await navigator.bluetooth.getDevices().catch(() => []);
      d = devs.find((x) => x.id === link.bleId);
    }
    return d ? connect("ble", d, { auto: true }) : false;
  }
  return false;
}

// a dropped Bluetooth link: retry with growing gaps for a few minutes
function scheduleReconnect(attempt = 0) {
  if (userDisconnected || comp.connected || attempt > 8) { renderMe(); return; }
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(async () => {
    if (!(await autoConnect())) scheduleReconnect(attempt + 1);
  }, Math.min(2000 * 2 ** attempt, 60000));
  $("#me-sub").textContent = "Disconnected: reconnecting…";
}

comp.onDisconnect = () => {
  for (const m of pendingAcks.values()) clearTimeout(m._timer);
  setConnected(false);
  if (userDisconnected) { toast("Radio disconnected"); return; }
  toast("Radio disconnected: will reconnect when it's back");
  // USB comes back through the serial "connect" event; Bluetooth is retried
  if (comp.kind === "ble") scheduleReconnect();
  else setTimeout(() => autoConnect(), 1500);   // a port that only hiccupped
};

if (hasSerial) {
  navigator.serial.addEventListener("connect", (e) => {
    const link = store.get("lastLink", null);
    if (link?.kind === "usb" && !userDisconnected && !comp.connected && sameUsb(e.target, link.usb)) {
      setTimeout(() => connect("usb", e.target, { auto: true }), 1500);   // let the board boot
    }
  });
}

async function reloadLists() {
  contacts = await comp.getContacts();
  channels = await comp.getChannels();
  store.set(`${dev}:contacts`, contacts);
  store.set(`${dev}:channels`, channels);
  for (const c of channels) if (!chanHashes.has(c.secret)) chanHashes.set(c.secret, await R.channelHash(c.secret));
  renderLists();
  if (current) renderHead();
}

let contactsTimer = null;
function reloadContactsSoon() {
  clearTimeout(contactsTimer);
  contactsTimer = setTimeout(async () => {
    try {
      contacts = await comp.getContacts();
      store.set(`${dev}:contacts`, contacts);
      renderLists();
      if (tab === "map" && map) updateMap();
    } catch {}
  }, 1500);
}

let draining = false, drainAgain = false;
async function drain() {
  if (draining) { drainAgain = true; return; }
  draining = true;
  try {
    do {
      drainAgain = false;
      for (;;) {
        const m = await comp.syncNext();
        if (!m) break;
        await onIncoming(m);
      }
    } while (drainAgain);
  } catch (e) {
    if (comp.connected) toast(e.message);
  } finally {
    draining = false;
  }
}

comp.onPush = (f) => {
  switch (f[0]) {
    case PUSH.MSG_WAITING: drain(); break;
    case PUSH.SEND_CONFIRMED: onAck(hex(f.subarray(1, 5))); break;
    case PUSH.LOG_RX_DATA: onRxLog(f); break;
    case PUSH.LOGIN_SUCCESS: case PUSH.LOGIN_FAIL: onLogin(parseLogin(f)); break;
    case PUSH.BINARY_RESPONSE: onBinaryResponse(parseBinaryResponse(f)); break;
    case PUSH.ADVERT: case PUSH.NEW_ADVERT: case PUSH.PATH_UPDATED: case PUSH.CONTACT_DELETED:
      reloadContactsSoon(); break;
  }
};

// ---------------------------------------------------------------- receiving

async function onIncoming(m) {
  let conv, sender;
  if (m.kind === "channel") {
    const ch = channels.find((c) => c.idx === m.idx);
    if (!ch) return;
    conv = chanConv(ch);
    sender = m.sender;
  } else {
    if (m.type === TXT_TYPE.CLI) { onCliReply(m.prefix, m.text); return; }
    conv = dmConv(m.prefix);
    sender = contactByPrefix(m.prefix)?.name || "";
    if (m.author) {
      // a room post: the room relays it, the author is in the 4-byte prefix
      if (self && self.pubKey.startsWith(m.author)) {
        // our own post synced back from the room
        if (list(conv).some((x) => x.out && x.text === m.text)) return;
        const own = { dev, conv, ts: m.ts, at: Date.now(), out: true, sender: self.name, text: m.text, status: "delivered", reactions: [] };
        list(conv).push(own);
        await dbPut(own);
        if (current === conv) renderMsgs();
        return;
      }
      sender = contactByPrefix(m.author)?.name || `Unknown (${m.author})`;
    }
  }

  const r = T.parseReaction(m.text);
  if (r) {
    const key = `${conv}|${sender}|${m.ts}|${m.text}`;
    if (seenReactions.has(key)) return;
    seenReactions.add(key);
    if (seenReactions.size > 512) seenReactions.delete(seenReactions.values().next().value);
    await applyReaction(conv, r, sender, false);
    return;
  }

  // the radio de-duplicates, but a re-sent DM (new attempt) has the same timestamp and text
  if (list(conv).some((x) => !x.out && x.ts === m.ts && x.text === m.text && x.sender === sender)) return;

  const msg = {
    dev, conv, ts: m.ts, at: Date.now(), out: false, sender, text: m.text,
    snr: m.snr, hops: m.hops, reactions: [],
  };
  list(conv).push(msg);
  await dbPut(msg);
  onNewMessage(conv, msg);
}

async function applyReaction(conv, r, from, out) {
  const isCh = isChannelConv(conv);
  const cands = [];
  const l = list(conv);
  for (let i = l.length - 1; i >= 0 && cands.length < 200; i--) {
    const m = l[i];
    if (m.note) continue;
    cands.push({ ts: m.ts, sender: isCh ? senderOf(m) : null, text: m.text, ref: m });
  }
  const hit = await T.findReactionTarget(r, cands, isCh);
  if (hit) {
    const target = hit.ref;
    target.reactions ??= [];
    if (target.reactions.some((x) => x.from === from && T.sameEmoji(x.emoji, r.emoji))) return;
    target.reactions.push({ emoji: r.emoji, from, out });
    await dbPut(target);
    if (current === conv) renderMsgs(true);
    if (!out && target.out) alertUser("reaction", conv, from, convInfo(conv).name, `${from || "Someone"} reacted ${r.emoji} to "${T.oneLine(T.previewBody(target.text), 40)}"`);
    renderLists();
    return;
  }
  // target not here (cleared, or before this browser): say who reacted
  let about = "";
  if (r.author) about = self && r.author.toLowerCase() === self.name.toLowerCase() ? " to your message" : ` to ${r.author}'s message`;
  const note = { dev, conv, ts: 0, at: Date.now(), out, note: true, sender: from, text: `${from || "Someone"} reacted ${r.emoji}${about}`, reactions: [] };
  list(conv).push(note);
  await dbPut(note);
  if (current === conv) renderMsgs(true);
}

function onNewMessage(conv, msg) {
  const info = convInfo(conv);
  const group = info.channel || info.room;
  const tagged = group && T.tagsMe(msg.text, self?.name);
  const kind = !group ? "dm" : tagged ? "mention" : "channel";
  const who = group ? `${msg.sender} in ${info.name}` : info.name;
  alertUser(kind, conv, group ? msg.sender : null, who, T.oneLine(T.previewBody(msg.text), 120));
  if (current === conv && !document.hidden) markRead(conv);
  renderLists();
  if (current === conv) renderMsgs(true);
}

function notify(title, body, conv) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  try {
    const n = new Notification(title, { body, tag: conv, icon: "assets/icon.svg" });
    n.onclick = () => { window.focus(); openConv(conv); n.close(); };
  } catch {}
}

// ---------------------------------------------------------------- sending

async function sendMessage() {
  const input = $("#input");
  const body = input.value.trim();
  if (!body || !current) return;
  const prefix = replyTo ? T.quotePrefix(replyTo.out ? self?.name : replyTo.sender, replyTo.text) : "";
  const text = prefix + body;
  const info = convInfo(current);
  if (T.utf8Len(text) > T.textBudget(info.channel, self?.name)) { toast("That's too long for one message"); return; }
  if (!comp.connected) { toast("Connect the radio first"); return; }
  if (info.room && roomSessions.get(info.contact.pubKey) === "guest") { toast("You're signed in read-only: this room won't accept your posts"); return; }
  if (info.channel ? !info.ch : !info.contact) {
    toast(info.channel ? "That channel isn't on the radio any more" : "That contact isn't on the radio");
    return;
  }

  const msg = { dev, conv: current, ts: nextTs(), at: Date.now(), out: true, sender: self.name, text, status: "sending", reactions: [] };
  input.value = "";
  setReply(null);
  list(msg.conv).push(msg);
  markRead(msg.conv);
  await dbPut(msg);
  renderMsgs(true);
  renderLists();
  if (info.channel) {
    noteSent(msg);
    try { await comp.sendChannel(info.ch.idx, text, msg.ts); msg.status = "sent"; }
    catch (e) { msg.status = "failed"; toast(e.message); }
    await dbPut(msg);
    if (current === msg.conv) renderMsgs();
  } else {
    await sendDm(msg, info.contact, 0);
  }
}

// Whether the radio holds a route to this contact (else it floods anyway).
const hasRoute = (c) => { const x = contacts.find((k) => k.pubKey === c.pubKey) || c; return x.pathLen !== 0xff && x.pathLen !== undefined; };

// Flood fallback (the phone app's rule): when a direct route goes quiet,
// forget it so the radio floods, which also finds a new route.
async function floodNext(c) {
  await comp.resetPath(c.pubKey);
  const x = contacts.find((k) => k.pubKey === c.pubKey);
  if (x) { x.pathLen = 0xff; x.hops = null; x.outPath = []; }
  if (current === dmConv(c.pubKey)) renderHead();
  reloadContactsSoon();
}

// One attempt; on no ACK, tries again (same timestamp, so the receiver
// drops duplicates) up to DM_ATTEMPTS. The last attempt floods when the
// contact had a route. A late ACK from any attempt counts.
async function sendDm(msg, contact, attempt) {
  try {
    if (attempt === DM_ATTEMPTS - 1 && settings.floodFallback && hasRoute(contact)) {
      await floodNext(contact);
      msg.flooded = true;
    }
    const r = await comp.sendDirect(contact.pubKey, msg.text, msg.ts, attempt);
    noteSent(msg, contact.pubKey);
    if (msg.status === "delivered") return;
    msg.status = "sent";
    msg.attempts = attempt + 1;
    pendingAcks.set(r.ack, msg);
    clearTimeout(msg._timer);
    msg._timer = setTimeout(() => {
      if (msg.status === "delivered" || !comp.connected) return;
      if (attempt + 1 < DM_ATTEMPTS) sendDm(msg, contact, attempt + 1);
      else { msg.status = "failed"; dbPut(msg); if (current === msg.conv) renderMsgs(); }
    }, Math.max(r.timeoutMs * 1.2, 4000));
  } catch (e) {
    msg.status = "failed";
    toast(e.message);
  }
  await dbPut(msg);
  if (current === msg.conv) renderMsgs();
}

function onAck(ack) {
  const msg = pendingAcks.get(ack);
  if (!msg) return;
  for (const [k, v] of pendingAcks) if (v === msg) pendingAcks.delete(k);
  clearTimeout(msg._timer);
  msg.status = "delivered";
  dbPut(msg);
  if (current === msg.conv) renderMsgs();
}

async function retry(msg) {
  const info = convInfo(msg.conv);
  if (!comp.connected) { toast("Connect the radio first"); return; }
  if (info.channel) {
    noteSent(msg);
    try { await comp.sendChannel(info.ch.idx, msg.text, msg.ts); msg.status = "sent"; }
    catch (e) { toast(e.message); return; }
    await dbPut(msg);
    renderMsgs();
  } else if (info.contact) {
    msg.status = "sending";
    renderMsgs();
    await sendDm(msg, info.contact, 0);
  }
}

async function react(msg, emoji) {
  const isCh = isChannelConv(msg.conv);
  const hash = T.targetHash(msg.ts, isCh ? senderOf(msg) : null, msg.text);
  const wire = T.encodeReaction(hash, emoji);
  if (!wire) return;
  if ((msg.reactions || []).some((x) => x.out && T.sameEmoji(x.emoji, emoji))) { toast("You already reacted with that"); return; }
  try {
    const info = convInfo(msg.conv);
    if (!comp.connected) throw new Error("Connect the radio first");
    if (isCh) await comp.sendChannel(info.ch.idx, wire, nextTs());
    else if (info.contact) await comp.sendDirect(info.contact.pubKey, wire, nextTs(), 0);
    else throw new Error("That contact isn't on the radio");
  } catch (e) { toast(e.message); return; }
  (msg.reactions ??= []).push({ emoji, from: self.name, out: true });
  await dbPut(msg);
  renderMsgs();
}

// ---------------------------------------------------------------- heard repeats

function noteSent(msg, pubKey) {
  const now = Date.now();
  recentSent = recentSent.filter((s) => now - s.at <= R.MAX_ECHO_LAG_MS + 15000 && !(s.msg === msg && pubKey));
  recentSent.push({ msg, at: now, conv: msg.conv, pubKey });
}

async function onRxLog(f) {
  if (!self) return;
  const pkt = R.parseRaw(f.subarray(3));
  if (!pkt) return;
  P.observe(passive, pkt, ((f[1] << 24) >> 24) / 4, (f[2] << 24) >> 24, self.pubKey);
  passiveChanged();
  if (!recentSent.length || (pkt.flood && !pkt.path.length)) return;
  const now = Date.now();
  if (pkt.type === R.PAYLOAD_GRP_TXT && pkt.payload.length > 3) {
    const ours = recentSent.filter((s) => isChannelConv(s.conv) && now - s.at <= R.MAX_ECHO_LAG_MS);
    for (const conv of new Set(ours.map((s) => s.conv))) {
      const secret = conv.substring(2);
      if (chanHashes.get(secret) !== pkt.payload[0]) continue;
      const g = await R.decryptGroup(secret, pkt.payload.subarray(1));
      if (!g) continue;
      const hit = ours.find((s) => s.conv === conv && s.msg.ts === g.ts && `${self.name}: ${s.msg.text}` === g.text);
      if (hit) {
        creditRepeat(hit.msg, R.relaysOf(pkt));
        P.heardMe(passive, self.pubKey, pkt.path[0]);   // the first hop heard us
      }
      return;
    }
  } else if (pkt.type === R.PAYLOAD_TXT_MSG && pkt.payload.length > 2) {
    if (pkt.payload[1] !== parseInt(self.pubKey.substring(0, 2), 16)) return;   // not from us
    const dms = recentSent.filter((s) => s.pubKey);
    const hit = R.creditDirect(dms, pkt.payload[0], now);
    if (!hit) return;
    const contact = contacts.find((c) => c.pubKey === hit.pubKey);
    const relays = R.relaysOf(pkt, contact?.outPath);
    creditRepeat(hit.msg, relays);
    // the first hop heard us: path[0] of a flood, or the route's first hop of a direct packet
    const first = pkt.flood ? pkt.path[0] : relays[0] && contact?.outPath?.[0] === relays[0] ? relays[0] : null;
    if (first) P.heardMe(passive, self.pubKey, first);
  }
}

let repeatSave = new Set(), repeatTimer = null;
function creditRepeat(msg, relays) {
  const merged = R.mergeRelays(msg.relays, relays);
  if (!merged) return;
  msg.relays = merged;
  repeatSave.add(msg);
  clearTimeout(repeatTimer);
  repeatTimer = setTimeout(() => { for (const m of repeatSave) dbPut(m); repeatSave = new Set(); }, 1000);
  if (current === msg.conv) renderMsgs();
}

// "Repeater 1 (e1)" when exactly one known node has that hash, else the hash
function relayName(h) {
  const ms = contacts.filter((c) => c.pubKey.startsWith(h));
  return ms.length === 1 ? `${ms[0].name} (${h})` : h;
}

function repeatBadge(m) {
  const n = m.relays?.length || 0;
  if (!n) return "";
  const title = `Heard re-broadcast by ${n} node${n === 1 ? "" : "s"}: ${m.relays.map(relayName).join(", ")}`;
  return ` · <span class="repeats" title="${esc(title)}">↻ ${n}</span>`;
}

// ---------------------------------------------------------------- sidebar

function lastOf(conv) {
  const l = msgs.get(conv);
  return l && l.length ? l[l.length - 1] : null;
}

function unread(conv) {
  const since = lastRead[conv] || 0;
  let n = 0, at = false;
  for (const m of msgs.get(conv) || []) {
    if (m.out || m.note || m.at <= since) continue;
    n++;
    if (isChannelConv(conv) && T.tagsMe(m.text, self?.name)) at = true;
  }
  return { n, at };
}

function when(ms) {
  const d = new Date(ms), now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

function itemHtml(conv, name, isCh, key, isRoom = false) {
  const last = lastOf(conv);
  const u = unread(conv);
  const muted = isConvMuted(conv);
  let prev = "";
  if (last) prev = (last.out ? "You: " : (isCh || isRoom) && last.sender && !last.note ? last.sender + ": " : "") + T.oneLine(T.previewBody(last.text), 60);
  else if (isRoom) prev = roomSessions.has(key) ? "Signed in" : "Not signed in";
  return `<button class="item" data-conv="${esc(conv)}" aria-current="${current === conv}">
    <span class="avatar${isCh ? " ch" : ""}${isRoom ? " t3" : ""}" style="${isRoom ? `background:${TYPE_COLORS[3]}` : avatarStyle(name, key)}">${isCh ? "#" : isRoom ? "⌂" : initial(name)}</span>
    <span class="grow"><div class="name">${esc(name)}${muted ? `<span class="muted-icon" title="Muted">🔕</span>` : ""}</div><div class="prev">${esc(prev) || "&nbsp;"}</div></span>
    <span class="meta">${last ? `<span class="when">${when(last.at)}</span>` : ""}
      ${u.at && !(muted && !settings.mentionsBreakMute) ? `<span class="badge at">@</span>` : u.n ? `<span class="badge${muted ? " quiet" : ""}">${u.n}</span>` : ""}</span>
  </button>`;
}

function updateTitle() {
  const total = [...msgs.keys()].reduce((n, c) => n + (isConvMuted(c) ? 0 : unread(c).n), 0);
  document.title = total ? `(${total}) MeshCore Chat` : "MeshCore Chat";
}

function renderLists() {
  updateTitle();
  if (tab !== "chats") { renderNodes(); return; }
  $("#filters").hidden = true;
  const q = $("#search").value.trim().toLowerCase();
  const match = (name) => !q || name.toLowerCase().includes(q);
  const byRecent = (a, b) => (lastOf(b.conv)?.at || 0) - (lastOf(a.conv)?.at || 0) || heardAt(b) - heardAt(a);

  const chans = channels.map((c) => ({ ...c, conv: chanConv(c) })).filter((c) => match(c.name));
  const dms = contacts.filter((c) => c.type === ADV_TYPE.CHAT).map((c) => ({ ...c, conv: dmConv(c.pubKey) }));
  const rooms = contacts.filter((c) => c.type === ADV_TYPE.ROOM).map((c) => ({ ...c, conv: dmConv(c.pubKey) }))
    .filter((c) => match(c.name)).sort(byRecent);
  // DMs from senders not (or no longer) in the radio's contacts
  for (const conv of msgs.keys()) {
    if (!isChannelConv(conv) && !dms.some((d) => d.conv === conv) && !convInfo(conv).contact) dms.push({ conv, name: convInfo(conv).name, pubKey: conv.substring(2) });
  }
  const shown = dms.filter((c) => match(c.name)).sort(byRecent);

  let html = `<h3 class="with-act">Channels${comp.connected ? `<button class="link-btn" id="manage-channels">Manage</button>` : ""}</h3>`;
  html += chans.length ? chans.map((c) => itemHtml(c.conv, c.name, true, c.secret)).join("")
    : `<div class="hint muted small">${dev ? "No channels. Add them with Configure K.I.S.S. or the phone app." : "Connect to see channels."}</div>`;
  if (rooms.length) html += `<h3>Rooms</h3>` + rooms.map((c) => itemHtml(c.conv, c.name, false, c.pubKey, true)).join("");
  html += `<h3>Direct messages</h3>`;
  html += shown.length ? shown.map((c) => itemHtml(c.conv, c.name, false, c.pubKey)).join("")
    : `<div class="hint muted small">${dev ? "No contacts yet. Contacts are added when their adverts are heard." : ""}</div>`;
  $("#lists").innerHTML = html;
  $("#lists").querySelectorAll("[data-conv]").forEach((b) => b.addEventListener("click", () => openConv(b.dataset.conv)));
  $("#manage-channels")?.addEventListener("click", () => showChannels());
}

// ---------------------------------------------------------------- room servers

const ROLE_TEXT = { admin: "admin", member: "signed in", guest: "read-only" };
const roomPasswords = () => store.get(`${dev}:roompw`, {});
const saveRoomSessions = () => store.set(`${dev}:rooms`, Object.fromEntries(roomSessions));
let roomDialogFor = null;   // contact the sign-in dialog is for

function renderRoomBar(info) {
  const bar = $("#room-bar"), btn = $("#room-btn");
  if (!info.room) { bar.hidden = true; btn.hidden = true; return; }
  const role = roomSessions.get(info.contact.pubKey);
  btn.hidden = !role;
  btn.textContent = "Sign out";
  bar.hidden = role && role !== "guest";
  $("#room-text").textContent = role === "guest"
    ? "Signed in read-only. You'll receive this room's posts, but it won't accept yours."
    : "Not signed in. A room only accepts posts from, and sends new posts to, people who have signed in.";
  $("#room-signin").textContent = role === "guest" ? "Sign in again" : "Sign in";
}

function openRoomDialog(contact) {
  roomDialogFor = contact;
  const saved = roomPasswords()[contact.pubKey];
  const isRoom = contact.type === ADV_TYPE.ROOM;
  $("#room-title").textContent = `Sign in to ${contact.name}`;
  $("#room-about").textContent = isRoom
    ? "A room only accepts posts from, and sends new posts to, people who have signed in."
    : "The admin password opens the command line. A blank or guest password signs in read-only, which is enough to fetch neighbours.";
  $("#room-pw-label").textContent = isRoom ? "Room password" : "Password";
  $("#room-hint").textContent = isRoom
    ? 'Rooms often keep the default room password, "hello", unless the owner changed it.'
    : "A repeater doesn't answer a password it refuses, so a wrong one looks like no reply.";
  $("#room-remember-text").textContent = isRoom ? "Remember on this computer and sign in when I open the room" : "Remember on this computer";
  $("#room-pw").value = saved ?? "";
  $("#room-remember").checked = saved != null;
  $("#room-status").textContent = "";
  $("#room-status").className = "small";
  pwLongNote();
  $("#room-go").disabled = false;
  $("#room-dialog").showModal();
  $("#room-pw").focus();
}

// Sends the login and waits for the room's answer. Resolves with the role.
function waitForLogin(prefix, ms) {
  return new Promise((resolve, reject) => {
    pendingLogins.get(prefix)?.reject(new Error("Superseded"));
    const timer = setTimeout(() => {
      pendingLogins.delete(prefix);
      reject(new Error("No answer from the room. Check the password, or try again: the room may be out of range."));
    }, ms);
    pendingLogins.set(prefix, { resolve, reject, timer });
  });
}

function onLogin(r) {
  const p = pendingLogins.get(r.prefix);
  if (!p) { lateLogin(r); return; }
  pendingLogins.delete(r.prefix);
  clearTimeout(p.timer);
  if (r.ok) p.resolve(r.role);
  else p.reject(new Error("The room refused the password"));
}

// A sign-in we gave up on can still be answered (a far node, a slow flood).
// The radio passes the answer on while it's the last login it sent, so take
// it then: otherwise the next try would sign in all over again.
const LATE_LOGIN_MS = 3 * 60000;
const loginAttempts = new Map();   // 6-byte prefix -> { contact, at }
function lateLogin(r) {
  const a = loginAttempts.get(r.prefix);
  loginAttempts.delete(r.prefix);
  if (!r.ok || !a || Date.now() - a.at > LATE_LOGIN_MS || roomSessions.has(a.contact.pubKey)) return;
  recordSession(a.contact, r.role, false);
  a.then?.();
}

async function signIn(contact, password, { quiet = false } = {}) {
  if (!comp.connected) throw new Error("Connect the radio first");
  const prefix = contact.pubKey.substring(0, 12);
  loginAttempts.set(prefix, { contact, at: Date.now() });
  let role;
  try {
    const first = await comp.sendLogin(contact.pubKey, password);
    try {
      role = await waitForLogin(prefix, Math.max(first.timeoutMs * 1.5, 8000) + 4000);
    } catch (e) {
      // sent over a stored route and no answer: ask again by flood
      if (first.flood || !settings.floodFallback || !/No answer/.test(e.message)) throw e;
      if ($("#room-dialog").open) $("#room-status").textContent = "No answer: asking again by flood to find a new route…";
      await floodNext(contact);
      const again = await comp.sendLogin(contact.pubKey, password);
      role = await waitForLogin(prefix, Math.max(again.timeoutMs * 1.5, 8000) + 4000);
    }
  } catch (e) {
    if (quiet) { toast(`${contact.name}: couldn't sign in automatically. ${e.message}`); return null; }
    throw e;
  }
  loginAttempts.delete(prefix);
  return recordSession(contact, role, quiet);
}

function recordSession(contact, role, quiet) {
  if (contact.type !== ADV_TYPE.ROOM && role !== "admin") role = "guest";   // below admin a repeater offers no CLI
  roomSessions.set(contact.pubKey, role);
  saveRoomSessions();
  if (current === dmConv(contact.pubKey)) renderHead();
  renderLists();
  if (openNode === contact.pubKey && !$("#node-view").hidden) showNode(contact.pubKey);
  if (!quiet || contact.type === ADV_TYPE.ROOM) toast(`${contact.name}: ${role === "guest" ? "signed in read-only" : role === "admin" ? "signed in as admin" : "signed in"}`);
  if (contact.type === ADV_TYPE.ROOM) drain();   // the room starts sending posts
  return role;
}

$("#room-signin").addEventListener("click", () => {
  const info = convInfo(current);
  if (info.room) openRoomDialog(info.contact);
});
$("#room-btn").addEventListener("click", async () => {
  const info = convInfo(current);
  if (!info.room) return;
  try { if (comp.connected) await comp.logout(info.contact.pubKey); } catch {}
  roomSessions.delete(info.contact.pubKey);
  saveRoomSessions();
  renderHead();
  renderLists();
  toast(`Signed out of ${info.contact.name}`);
});
$("#room-close").addEventListener("click", () => $("#room-dialog").close());
const pwLongNote = () => { $("#room-pw-long").hidden = new TextEncoder().encode($("#room-pw").value).length <= 15; };
$("#room-pw").addEventListener("input", pwLongNote);
$("#room-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const contact = roomDialogFor;
  if (!contact) return;
  const pw = $("#room-pw").value;
  const st = $("#room-status");
  st.className = "small";
  st.textContent = "Signing in… (a room far away can take a while to answer)";
  $("#room-go").disabled = true;
  try {
    await signIn(contact, pw);
    const saved = roomPasswords();
    if ($("#room-remember").checked) saved[contact.pubKey] = pw; else delete saved[contact.pubKey];
    store.set(`${dev}:roompw`, saved);
    $("#room-dialog").close();
  } catch (err) {
    st.className = "small err";
    st.textContent = err.message;
  } finally {
    $("#room-go").disabled = false;
  }
});

// ---------------------------------------------------------------- nodes and map

const TYPE_NAMES = { 1: "Contact", 2: "Repeater", 3: "Room", 4: "Sensor" };
const TYPE_GROUPS = [[1, "Contacts"], [2, "Repeaters"], [3, "Rooms"], [4, "Sensors"]];
const TYPE_COLORS = { 1: "#2f7de1", 2: "#1a8a5a", 3: "#c0631a", 4: "#8a4fc0", self: "#d23c3c" };
const TYPE_ICONS = { 1: "", 2: "R", 3: "⌂", 4: "S" };
const hasLoc = (c) => !!(c.lat || c.lon);

// When this radio last heard a node. The advert's own timestamp is the
// node's clock, which can be years off, so it's only the fallback.
const heardAt = (c) => c.heard || c.lastAdvert || 0;

function ago(sec) {
  if (!sec) return "never";
  const d = Date.now() / 1000 - sec;
  if (d < 0) return "just now (clock ahead)";
  if (d < 90) return "just now";
  if (d < 3600) return `${Math.round(d / 60)} min ago`;
  if (d < 86400 * 2) return `${Math.round(d / 3600)} h ago`;
  return `${Math.round(d / 86400)} days ago`;
}

const hopsText = (c) => {
  const h = c.hops !== undefined ? c.hops : c.pathLen === 0xff ? null : c.pathLen & 0x3f;
  return h == null ? "flood" : h === 0 ? "direct" : `${h} hop${h === 1 ? "" : "s"}`;
};

function setTab(t) {
  tab = t;
  saveView();
  document.querySelectorAll(".tabs [data-tab]").forEach((b) => b.setAttribute("aria-selected", b.dataset.tab === t));
  $("#search").placeholder = t === "chats" ? "Search" : "Search nodes";
  renderLists();
  if (t === "map") { showMain("map"); updateMap(); }
  else if (t === "nodes") { if (openNode) showNode(openNode); else showMain("empty"); $("#app").classList.remove("in-conv"); }
  else { showConv(current); if (!current) $("#app").classList.remove("in-conv"); }
}

function nodeAvatar(c) {
  return `<span class="avatar t${c.type}" style="background:${TYPE_COLORS[c.type] || "#777"}">${c.type === 1 ? initial(c.name) : TYPE_ICONS[c.type] || "?"}</span>`;
}

function renderNodes() {
  const q = $("#search").value.trim().toLowerCase();
  const all = contacts.filter((c) => !q || c.name.toLowerCase().includes(q) || c.pubKey.startsWith(q));
  const shown = all.filter((c) => (!nodeFilter || c.type === nodeFilter) && (tab !== "map" || hasLoc(c)));
  const fl = $("#filters");
  fl.hidden = false;
  fl.innerHTML = [[0, "All"], ...TYPE_GROUPS].map(([t, label]) => {
    const n = all.filter((c) => (!t || c.type === t) && (tab !== "map" || hasLoc(c))).length;
    return `<button data-f="${t}" aria-pressed="${nodeFilter === t}">${label} ${n}</button>`;
  }).join("");
  fl.querySelectorAll("[data-f]").forEach((b) => b.addEventListener("click", () => { nodeFilter = +b.dataset.f; renderNodes(); if (tab === "map") updateMap(); }));

  let html = "";
  const inb = self ? P.inboundByNode(passive, passiveResolver()) : new Map();
  for (const [t, label] of TYPE_GROUPS) {
    const g = shown.filter((c) => c.type === t).sort((a, b) => heardAt(b) - heardAt(a));
    if (!g.length) continue;
    html += `<h3>${label}</h3>` + g.map((c) => `<button class="item" data-node="${c.pubKey}" aria-current="${openNode === c.pubKey}">
      ${nodeAvatar(c)}
      <span class="grow"><div class="name">${esc(c.name || c.pubKey.substring(0, 8))}</div>
        <div class="prev">${hopsText(c)} · heard ${ago(heardAt(c))}${inb.get(c.pubKey) ? ` · you hear it ${N.snrText(inb.get(c.pubKey).avg)}` : ""}${hasLoc(c) ? " · 📍" : ""}</div></span>
    </button>`).join("");
  }
  if (!html) html = `<div class="hint muted small" style="padding-top:12px">${!dev ? "Connect to see nodes." : tab === "map" ? "No nodes with a location." : "No nodes yet. They are added when their adverts are heard."}</div>`;
  $("#lists").innerHTML = html;
  $("#lists").querySelectorAll("[data-node]").forEach((b) => b.addEventListener("click", () => {
    if (tab === "map") { focusOnMap(b.dataset.node); $("#app").classList.add("in-conv"); }
    else showNode(b.dataset.node);
  }));
}

// ---------------------------------------------------------------- contact links

async function copyContactLink(name, pubKey, type) {
  const link = CL.contactLink(name, pubKey, type);
  try { await navigator.clipboard.writeText(link); toast("Contact link copied: paste it into a message or the MeshCore app"); }
  catch { prompt("Copy this contact link:", link); }
}

let contactPending = null;   // the parsed link awaiting confirmation
function openContactDialog(link) {
  $("#contact-link").value = link;
  $("#contact-status").textContent = "";
  $("#contact-status").className = "small";
  $("#contact-dialog").showModal();
  checkContactLink();
  if (!link) $("#contact-link").focus();
}

// Shows what the link would add, and why it can or can't be trusted.
async function checkContactLink() {
  const text = $("#contact-link").value;
  const pv = $("#contact-preview");
  contactPending = null;
  $("#contact-go").disabled = true;
  if (!text.trim()) { pv.innerHTML = ""; return; }
  const r = CL.parseContactLink(text);
  if (r.error) { pv.innerHTML = `<p class="small err-text">${esc(r.error)}</p>`; return; }
  if (r.kind === "advert") r.verified = await CL.verifyAdvert(r);
  if ($("#contact-link").value !== text) return;   // changed while checking
  const known = contacts.find((c) => c.pubKey === r.pubKey);
  const isSelf = self?.pubKey === r.pubKey;
  const trust = r.kind === "card"
    ? "A contact card isn't signed: the name and key are only as trustworthy as whoever sent the link. If in doubt, check the key with them."
    : r.verified === true ? "Signed advert: the signature checks out, so this key really did publish this name."
    : r.verified === false ? "Signed advert, but the signature does NOT match. Don't add it."
    : "Signed advert: your radio checks the signature when adding it.";
  pv.innerHTML = `<dl class="kv">
      <dt>Name</dt><dd>${r.name ? esc(r.name) : `<span class="muted">(none)</span>`}</dd>
      <dt>Type</dt><dd>${TYPE_NAMES[r.type] || `Type ${r.type}`}</dd>
      <dt>Public key</dt><dd class="mono small">${r.pubKey}</dd>
      ${r.kind === "advert" && r.lat != null ? `<dt>Location</dt><dd>${r.lat.toFixed(5)}, ${r.lon.toFixed(5)}</dd>` : ""}
    </dl>
    <p class="small ${r.verified === false ? "err-text" : "muted"}">${trust}</p>
    ${known ? `<p class="small">Already in your contacts as <strong>${esc(known.name)}</strong>.</p>` : ""}
    ${isSelf ? `<p class="small">That's this radio.</p>` : ""}`;
  if (known || isSelf || r.verified === false) return;
  if (!comp.connected) { pv.insertAdjacentHTML("beforeend", `<p class="small">Connect the radio to add it.</p>`); return; }
  if (r.kind === "card" && !r.name) { pv.insertAdjacentHTML("beforeend", `<p class="small err-text">The link has no name.</p>`); return; }
  contactPending = r;
  $("#contact-go").disabled = false;
}

async function addPendingContact() {
  const r = contactPending;
  if (!r) return;
  const st = $("#contact-status");
  $("#contact-go").disabled = true;
  st.className = "small";
  st.textContent = "Adding…";
  try {
    if (r.kind === "advert" && r.verified !== true) {
      // the browser couldn't check it: let the radio verify and add it
      if (self?.manualAddContacts & 1) throw new Error("This browser can't check the advert's signature, and your radio only checks it while adding nodes automatically (Radio settings → Contacts).");
      await comp.importContact(r.raw);
    } else {
      await comp.addContact({ pubKey: r.pubKey, type: r.type, name: r.name || r.pubKey.slice(0, 8),
        timestamp: r.kind === "advert" ? r.timestamp : 0, lat: r.lat ?? null, lon: r.lon ?? null });
    }
    contacts = await comp.getContacts();
    store.set(`${dev}:contacts`, contacts);
    renderLists();
    if (!contacts.some((c) => c.pubKey === r.pubKey)) throw new Error("The radio didn't keep it (it may have rejected the advert's signature).");
    $("#contact-dialog").close();
    toast(`${r.name || "Contact"} added`);
    if (r.type === ADV_TYPE.CHAT || r.type === ADV_TYPE.ROOM) openConv(dmConv(r.pubKey));
    else { setTab("nodes"); showNode(r.pubKey); }
  } catch (e) {
    st.className = "small err-text";
    st.textContent = e.message;
    $("#contact-go").disabled = false;
  }
}

$("#contact-link").addEventListener("input", checkContactLink);
$("#contact-close").addEventListener("click", () => $("#contact-dialog").close());
$("#contact-form").addEventListener("submit", (e) => { e.preventDefault(); addPendingContact(); });
$("#msgs").addEventListener("click", (e) => {
  const a = e.target.closest("a.mc-link");
  if (!a) return;
  e.preventDefault();
  const link = a.dataset.mclink;
  if (!comp.connected && /^meshcore:\/\/channel\/add/i.test(link)) { toast("Connect the radio to add the channel"); return; }
  if (/^meshcore:\/\/channel\/add/i.test(link)) { addKind = "join"; showChannels().then(() => { const k = $("#ch-key"); if (k) { k.value = link; k.dispatchEvent(new Event("input")); k.scrollIntoView({ block: "center" }); } }); return; }
  openContactDialog(link);
});

// Deletes a node from the radio's contacts. Its chat history, saved password
// and mutes stay in this browser, so they're back if the node is added again.
async function deleteNode(c) {
  const autoAdd = !(self?.manualAddContacts & 1);
  if (!confirm(`Delete ${c.name} from the radio's contacts?\n\n` +
    (autoAdd ? "It will be added again the next time the radio hears its advert (turn off automatic adding in Radio settings to stop that)."
             : "It won't come back unless you add it again.") +
    (c.type === ADV_TYPE.CHAT || c.type === ADV_TYPE.ROOM ? "\n\nThe chat history stays in this browser." : ""))) return;
  try {
    if (roomSessions.has(c.pubKey)) {
      try { await comp.logout(c.pubKey); } catch {}
      roomSessions.delete(c.pubKey);
      saveRoomSessions();
    }
    await comp.removeContact(c.pubKey);
  } catch (e) { toast(e.message); return; }
  contacts = contacts.filter((x) => x.pubKey !== c.pubKey);
  store.set(`${dev}:contacts`, contacts);
  if (current === dmConv(c.pubKey)) { current = null; saveView(); }
  openNode = null;
  saveView();
  setTab(tab);   // back to that tab's main view, without the deleted node
  toast(`${c.name} deleted`);
}

function showNode(pubKey) {
  const c = contacts.find((x) => x.pubKey === pubKey);
  if (!c) { openNode = null; showMain("empty"); return; }
  const keepCli = openNode === pubKey ? $("#cli-input")?.value : "";
  openNode = pubKey;
  saveView();
  showMain("node");
  const route = c.outPath?.length
    ? `${hopsText(c)} via ${c.outPath.map((h) => esc(relayName(h))).join(" → ")}`
    : hopsText(c) === "flood" ? "No path yet: messages flood" : hopsText(c);
  const isRep = c.type === ADV_TYPE.REPEATER, isRoom = c.type === ADV_TYPE.ROOM;
  const role = roomSessions.get(c.pubKey);
  $("#node-view").innerHTML = `
    <div class="conv-head">
      <button class="icon-btn back" id="node-back" aria-label="Back">←</button>
      ${nodeAvatar(c)}
      <div class="grow"><div class="conv-title">${esc(c.name)}</div><div class="muted small">${TYPE_NAMES[c.type] || "Node"}${role ? ` · ${role === "admin" ? "signed in as admin" : isRoom ? ROLE_TEXT[role] : "signed in read-only"}` : ""}</div></div>
    </div>
    <div class="node-body">
      <dl class="kv">
        <dt>Type</dt><dd>${TYPE_NAMES[c.type] || `Type ${c.type}`}</dd>
        <dt>Route</dt><dd>${route}</dd>
        <dt>Last heard</dt><dd>${heardAt(c) ? `${ago(heardAt(c))} (${esc(new Date(heardAt(c) * 1000).toLocaleString())})` : "never"}</dd>
        <dt>Its clock</dt><dd>${clockText(c)}</dd>
        <dt>Location</dt><dd>${hasLoc(c) ? `${c.lat.toFixed(5)}, ${c.lon.toFixed(5)}${self && hasLoc(self) ? ` · ${distance(self, c)} away` : ""}` : "not shared"}</dd>
        <dt>Public key</dt><dd class="mono small">${c.pubKey}</dd>
      </dl>
      <div class="actions">
        ${c.type === ADV_TYPE.CHAT ? `<button class="primary" id="node-msg">Message</button>` : ""}
        ${isRoom ? `<button class="primary" id="node-msg">Open room</button>` : ""}
        ${isRep || isRoom ? (role ? `<button id="node-signout">Sign out</button>` : `<button id="node-signin">Sign in…</button>`) : ""}
        ${hasLoc(c) ? `<button id="node-map">Show on map</button>` : ""}
        ${c.pathLen !== 0xff && comp.connected ? `<button id="node-reset" title="Forget the stored route; the next send floods and learns a new one">Reset route</button>` : ""}
        <button id="node-copy">Copy key</button>
        <button id="node-share" title="Copy a meshcore:// contact link that the MeshCore apps can add">Share</button>
        ${comp.connected ? `<button class="danger" id="node-delete">Delete…</button>` : ""}
      </div>
      ${isRep ? neighboursHtml(c) : ""}
      ${passiveHtml(c)}
      ${isRep || isRoom ? cliHtml(c, role) : ""}
    </div>`;
  $("#node-back").addEventListener("click", () => { $("#app").classList.remove("in-conv"); });
  $("#node-msg")?.addEventListener("click", () => openConv(dmConv(c.pubKey)));
  $("#node-map")?.addEventListener("click", () => { setTab("map"); focusOnMap(c.pubKey); });
  $("#node-signin")?.addEventListener("click", () => openRoomDialog(c));
  $("#node-signout")?.addEventListener("click", async () => {
    try { if (comp.connected) await comp.logout(c.pubKey); } catch {}
    roomSessions.delete(c.pubKey);
    saveRoomSessions();
    showNode(c.pubKey);
  });
  $("#node-reset")?.addEventListener("click", async () => {
    try { await floodNext(c); toast(`${c.name}: route reset, the next send floods`); showNode(c.pubKey); } catch (e) { toast(e.message); }
  });
  $("#node-delete")?.addEventListener("click", () => deleteNode(c));
  $("#node-share").addEventListener("click", () => copyContactLink(c.name, c.pubKey, c.type));
  $("#node-copy").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(c.pubKey); toast("Key copied"); } catch { toast("Couldn't copy"); }
  });
  $("#nbr-fetch")?.addEventListener("click", () => fetchNeighbours(c));
  document.querySelectorAll("#node-view [data-fetch]").forEach((b) => b.addEventListener("click", () => {
    const other = contacts.find((x) => x.pubKey === b.dataset.fetch);
    if (other) fetchNeighbours(other);
  }));
  document.querySelectorAll("#node-view [data-goto]").forEach((a) => a.addEventListener("click", (e) => { e.preventDefault(); showNode(a.dataset.goto); }));
  const form = $("#cli-form");
  if (form) {
    form.addEventListener("submit", (e) => { e.preventDefault(); runCli(c, $("#cli-input").value); });
    const out = $("#cli-out");
    out.scrollTop = out.scrollHeight;
    if (keepCli) $("#cli-input").value = keepCli;
  }
  if (tab === "nodes") renderNodes();
}

// ---------------------------------------------------------------- neighbours and links

const saveNbrs = () => store.set("nbrs", nbrTables);

function qualityBadge(r) {
  if (!r) return "";
  const q = N.quality(r.snr);
  return `<span class="q" style="background:${q.color}" title="${q.label}">${N.snrText(r.snr)}</span> <span class="muted small">${q.label} · ${agoSecs(r.ago)}</span>`;
}
// The advert's timestamp against when we heard it: how far off its clock was.
function clockText(c) {
  if (!c.lastAdvert) return "unknown";
  const stamp = esc(new Date(c.lastAdvert * 1000).toLocaleString());
  if (!c.heard) return `advert dated ${stamp}`;
  const off = c.lastAdvert - c.heard;
  if (Math.abs(off) < 120) return "about right";
  const d = Math.abs(off), amount = d < 7200 ? `${Math.round(d / 60)} min` : d < 172800 ? `${Math.round(d / 3600)} h` : `${Math.round(d / 86400)} days`;
  return `${amount} ${off < 0 ? "behind" : "ahead"} <span class="muted small">(advert dated ${stamp})</span>`;
}
const agoSecs = (s) => s < 90 ? "just now" : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 172800 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} days ago`;

// this repeater's table, with the other direction from each neighbour's own table
function neighboursHtml(c) {
  const t = nbrTables[c.pubKey];
  const busy = fetching.has(c.pubKey);
  const head = `<h3>Neighbours ${t ? `<span class="muted small">collected ${agoSecs((Date.now() - t.at) / 1000)}${t.entries.length < t.total ? `, ${t.entries.length} of ${t.total}` : ""}</span>` : ""}
    <button id="nbr-fetch" ${busy || !comp.connected ? "disabled" : ""}>${busy ? `Fetching${fetchProgress.has(c.pubKey) ? ` ${fetchProgress.get(c.pubKey)}` : ""}…` : t ? "Fetch again" : "Fetch neighbours"}</button></h3>
    <p class="muted small">Other repeaters this one heard directly, and how well. The return direction shows once that
      neighbour's own table has been fetched. ${roomSessions.has(c.pubKey) ? "" : "Fetching signs in first (saved password, or blank for read-only)."}</p>`;
  if (!t) return `<div class="node-section">${head}</div>`;
  if (!t.entries.length) return `<div class="node-section">${head}<p class="muted">It reported no neighbours.</p></div>`;
  const rows = [...t.entries].sort((x, y) => y.snr - x.snr).map((e) => {
    const m = N.resolve(e.prefix, contacts);
    const other = m.length === 1 ? m[0] : null;
    const name = other ? `<a href="#" data-goto="${other.pubKey}">${esc(other.name)}</a>` : m.length > 1 ? `${e.prefix} <span class="muted small">(${m.length} matches)</span>` : `${e.prefix} <span class="muted small">(unknown)</span>`;
    const heard = { snr: e.snr, ago: N.agoNow(e, t) };
    let back = `<span class="q-none">unknown</span>`;
    if (other) {
      const ot = nbrTables[other.pubKey];
      const r = ot?.entries.find((x) => c.pubKey.startsWith(x.prefix));
      if (r) back = qualityBadge({ snr: r.snr, ago: N.agoNow(r, ot) });
      else if (ot) back = `<span class="q-none">not in ${esc(other.name)}'s table</span>`;
      else if (other.type === ADV_TYPE.REPEATER) back = `<span class="q-none">not fetched <button data-fetch="${other.pubKey}" ${fetching.has(other.pubKey) || !comp.connected ? "disabled" : ""}>Fetch</button></span>`;
    }
    return `<tr><td>${name}</td><td>${qualityBadge(heard)}</td><td>${back}</td></tr>`;
  }).join("");
  return `<div class="node-section">${head}
    <table class="nbr-table"><thead><tr><th>Neighbour</th><th>${esc(c.name)} hears it</th><th>It hears ${esc(c.name)}</th></tr></thead>
    <tbody>${rows}</tbody></table></div>`;
}

// One binary request, tried up to three times with growing waits: again
// over the same route, then by flood (when the contact had a route and
// fallback is on). A reply to any earlier attempt still counts, since the
// radio passes on replies whose tag it no longer expects. makePayload is
// called per attempt (each needs fresh random bytes).
const REQ_ATTEMPTS = 3;
async function binaryRequest(c, makePayload, onRetry) {
  let done;
  const waiter = { done: (body) => done(body) };
  const answered = new Promise((resolve) => { done = resolve; });
  const tags = [];
  try {
    for (let attempt = 0; attempt < REQ_ATTEMPTS; attempt++) {
      if (attempt === REQ_ATTEMPTS - 1 && settings.floodFallback && hasRoute(c)) {
        onRetry?.(attempt, true);
        await floodNext(c);
      } else if (attempt) onRetry?.(attempt, false);
      const sent = await comp.sendBinaryReq(c.pubKey, makePayload());
      tags.push(sent.tag);
      pendingReqs.set(sent.tag, waiter);
      const wait = Math.max(sent.timeoutMs * 1.5, 8000) * (1 + attempt / 2) + 4000;
      let timer;
      const body = await Promise.race([answered, new Promise((r) => { timer = setTimeout(() => r(null), wait); })]);
      clearTimeout(timer);
      if (body) return body;
    }
    throw new Error("No reply from the node: is it in range?");
  } finally {
    for (const t of tags) pendingReqs.delete(t);
  }
}

function onBinaryResponse(r) {
  pendingReqs.get(r.tag)?.done(r.body);
}

// Signs in when needed (saved password, else blank for read-only), then
// reads the whole table page by page. A first page replaces what's stored:
// the firmware never expires a row, so merging would keep stale links.
async function fetchNeighbours(c) {
  if (!comp.connected) { toast("Connect the radio first"); return; }
  if (fetching.has(c.pubKey)) return;
  fetching.add(c.pubKey);
  const refresh = () => { if (openNode && !$("#node-view").hidden) showNode(openNode); if (tab === "map" && map) updateMap(); };
  refresh();
  try {
    if (!roomSessions.has(c.pubKey)) {
      const pw = roomPasswords()[c.pubKey] ?? "";
      try { await signIn(c, pw); }
      catch (e) {
        // if the answer turns up late, carry on from there
        const a = loginAttempts.get(c.pubKey.substring(0, 12));
        if (a) a.then = () => fetchNeighbours(c);
        throw new Error(pw ? `No answer to the saved password. ${e.message}` :
          "No answer to a blank password. A repeater stays silent when it refuses one, so it may want a guest password (Sign in…), or be out of reach.");
      }
      // let the sign-in answer, and the route it brings back, finish
      // being repeated before the request goes out on the same air
      await new Promise((r) => setTimeout(r, 2000));
    }
    const table = { at: Date.now(), total: 0, entries: [] };
    let partial = false;
    for (let page = 0; page < 8; page++) {
      let body;
      try {
        body = await binaryRequest(c, () => N.requestPayload(table.entries.length), (n, flood) =>
          toast(`${c.name}: no answer yet, ${flood ? "asking again by flood" : "asking again"}…`));
      } catch (e) {
        if (!page) throw e;
        partial = true;   // keep the pages we have
        break;
      }
      const r = N.parseReply(body);
      if (!r) throw new Error("The node's reply wasn't a neighbour table");
      if (!r.entries.length && page === 0 && r.total > 0) throw new Error(`The node says it knows ${r.total} neighbours but returned none`);
      table.total = r.total;
      table.entries.push(...r.entries);
      if (!r.entries.length || table.entries.length >= r.total) break;
      fetchProgress.set(c.pubKey, `${table.entries.length} of ${r.total}`);
      refresh();
    }
    if (partial && !table.entries.length) throw new Error("No reply from the node: is it in range?");
    nbrTables[c.pubKey] = table;
    saveNbrs();
    if (partial) { toast(`${c.name}: got ${table.entries.length} of ${table.total} neighbours; the rest didn't arrive. Fetch again for the rest.`); return; }
    toast(`${c.name}: ${table.entries.length ? `${table.entries.length} neighbour${table.entries.length === 1 ? "" : "s"}` : "no neighbours"}`);
  } catch (e) {
    toast(`${c.name}: ${e.message}`);
  } finally {
    fetching.delete(c.pubKey);
    fetchProgress.delete(c.pubKey);
    refresh();
  }
}

// ---------------------------------------------------------------- passive link evidence

let passiveSaveTimer = null, passiveDrawTimer = null;
function passiveChanged() {
  if (!passiveSaveTimer) passiveSaveTimer = setTimeout(() => { passiveSaveTimer = null; store.set(`${dev}:passive`, passive); }, 5000);
  if (!passiveDrawTimer) passiveDrawTimer = setTimeout(() => {
    passiveDrawTimer = null;
    const sec = $("#passive-section");
    if (sec && openNode) sec.outerHTML = passiveHtml(contacts.find((c) => c.pubKey === openNode));
    if (tab === "map" && map) drawLinkLayers();
    if (tab !== "chats") renderNodes();
  }, 3000);
}

const selfNode = () => self && { pubKey: self.pubKey, name: self.name, lat: self.lat, lon: self.lon, type: 1, self: true };
const passiveResolver = () => P.resolver(contacts, selfNode());
const agoMs = (ms) => agoSecs((Date.now() - ms) / 1000);
const times = (n) => `${n} time${n === 1 ? "" : "s"}`;

function passiveHtml(c) {
  if (!c || !self) return `<div class="node-section" id="passive-section"></div>`;
  const res = passiveResolver();
  const inb = P.inboundByNode(passive, res).get(c.pubKey);
  const prs = P.pairs(passive, res);
  const mine = prs.find((p) => (p.a.self && p.b === c) || (p.b.self && p.a === c));
  const heardMe = mine ? (mine.a.self ? mine.ab : mine.ba) : null;
  const others = prs.filter((p) => (p.a === c || p.b === c) && !p.a.self && !p.b.self)
    .map((p) => p.a === c ? { o: p.b, out: p.ab, in: p.ba } : { o: p.a, out: p.ba, in: p.ab })
    .sort((x, y) => ((y.out?.n || 0) + (y.in?.n || 0)) - ((x.out?.n || 0) + (x.in?.n || 0)));
  const you = `<table class="nbr-table"><tbody>
    <tr><td>This radio hears ${esc(c.name)}</td><td>${inb ? `${qualityBadge({ snr: inb.avg, ago: (Date.now() - inb.lastAt) / 1000 })}<div class="muted small">average of ${inb.n} packet${inb.n === 1 ? "" : "s"}, ${N.snrText(inb.min)} to ${N.snrText(inb.max)}, RSSI ${Math.round(inb.rssi)} dBm</div>` : `<span class="q-none">not heard directly yet</span>`}</td></tr>
    <tr><td>${esc(c.name)} hears this radio</td><td>${heardMe ? `<span class="q" style="background:var(--ok)">yes</span> <span class="muted small">repeated your packets ${times(heardMe.n)} · last ${agoMs(heardMe.lastAt)}</span>` : `<span class="q-none">not seen repeating your packets yet</span>`}</td></tr>
  </tbody></table>`;
  const seen = others.length ? `<table class="nbr-table"><thead><tr><th>Seen in paths with</th><th>It heard ${esc(c.name)}</th><th>${esc(c.name)} heard it</th></tr></thead><tbody>
    ${others.slice(0, 30).map((x) => `<tr><td><a href="#" data-goto="${x.o.pubKey}">${esc(x.o.name)}</a></td>
      <td>${x.out ? `${times(x.out.n)} <span class="muted small">· ${agoMs(x.out.lastAt)}</span>` : `<span class="q-none">not seen</span>`}</td>
      <td>${x.in ? `${times(x.in.n)} <span class="muted small">· ${agoMs(x.in.lastAt)}</span>` : `<span class="q-none">not seen</span>`}</td></tr>`).join("")}
  </tbody></table>` : `<p class="muted small">Not seen next to another known repeater in a packet's path yet.</p>`;
  return `<div class="node-section" id="passive-section">
    <h3>Heard passively</h3>
    <p class="muted small">From the packets this radio has received (no sign-in). Your radio's own links come from what it hears
      directly (with SNR) and from ${esc(c.name)} repeating your packets (no SNR for that direction). "Seen in paths" counts
      packets where one node re-broadcast the other's transmission, so it shows which way a link has worked.</p>
    ${you}
    ${c.type === ADV_TYPE.REPEATER || others.length ? seen : ""}
  </div>`;
}

// ---------------------------------------------------------------- channels

let addKind = "hashtag";   // which add form is showing
let sharing = null;        // secret of the channel whose share link is open

async function reloadChannels() {
  channels = await comp.getChannels();
  store.set(`${dev}:channels`, channels);
  for (const c of channels) if (!chanHashes.has(c.secret)) chanHashes.set(c.secret, await R.channelHash(c.secret));
  renderLists();
  if (current) renderHead();
}

async function writeChannel(idx, name, secret, what) {
  await comp.setChannel(idx, name, secret);
  await reloadChannels();
  toast(what);
}

const freeSlot = () => {
  const used = new Set(channels.map((c) => c.idx));
  for (let i = 0; i < comp.maxChannels; i++) if (!used.has(i)) return i;
  return -1;
};

async function showChannels() {
  if (!comp.connected) { toast("Connect the radio first"); return; }
  showMain("chan");
  const kinds = await Promise.all(channels.map((c) => C.kindOf(c.name, c.secret)));
  const hasPublic = channels.some((c) => c.secret === C.PUBLIC_SECRET);
  const free = freeSlot();
  const rows = channels.map((c, i) => `
    <tr>
      <td><a href="#" data-open="${c.secret}">${esc(c.name)}</a><div class="muted small">${C.KIND_TEXT[kinds[i]]}</div>
        ${sharing === c.secret ? `<div class="share-box">
          <p class="small"><strong>Anyone with this link or key can read everything on ${esc(c.name)}</strong>, including past messages, and there's no taking it back except moving everyone to a new key.</p>
          <input class="mono" readonly value="${esc(C.shareLink(c.name, c.secret))}">
          <div class="actions"><button data-copy-link="${c.secret}">Copy link</button><button data-copy-key="${c.secret}">Copy key</button></div>
          <p class="muted small">Key: <span class="mono">${c.secret}</span></p></div>` : ""}</td>
      <td class="chan-acts">
        <button data-rename="${c.idx}">Rename</button>
        ${kinds[i] === "public" ? "" : `<button data-share="${c.secret}">${sharing === c.secret ? "Hide" : "Share"}</button>`}
        <button class="danger" data-remove="${c.idx}">Remove</button>
      </td>
    </tr>`).join("");
  const form = {
    hashtag: `<div class="row"><div class="field wide"><label for="ch-tag">Hashtag name</label><input id="ch-tag" placeholder="#bayarea" maxlength="31"></div></div>
      <p class="muted small">Everyone who types the same name joins the same channel, so it's public to anyone who guesses it.</p>`,
    new: `<div class="row"><div class="field wide"><label for="ch-name">Name</label><input id="ch-name" maxlength="31" placeholder="Family"></div></div>
      <p class="muted small">Makes a new random key. Share it afterwards so others can join.</p>`,
    join: `<div class="row"><div class="field wide"><label for="ch-name">Name</label><input id="ch-name" maxlength="31" placeholder="Taken from a link if you paste one"></div></div>
      <div class="row" style="margin-top:8px"><div class="field wide"><label for="ch-key">Key or share link</label><input id="ch-key" class="mono" autocomplete="off" spellcheck="false" placeholder="32 hex characters, base64, or meshcore://channel/add?…"></div></div>`,
    public: `<p class="muted small">The Public channel everyone shares by default.</p>`,
  }[addKind];
  $("#chan-view").innerHTML = `
    <div class="conv-head">
      <button class="icon-btn back" id="chan-back" aria-label="Back">←</button>
      <div class="grow"><div class="conv-title">Channels</div><div class="muted small">${channels.length} of ${comp.maxChannels} slots used on ${esc(self.name)}</div></div>
    </div>
    <div class="node-body">
      ${channels.length ? `<table class="nbr-table chan-table"><tbody>${rows}</tbody></table>` : `<p class="muted">No channels on this radio.</p>`}
      <div class="node-section">
        <h3>Add a channel</h3>
        ${free < 0 ? `<p class="muted">All ${comp.maxChannels} slots are in use. Remove one first.</p>` : `
        <div class="seg" role="radiogroup" aria-label="Kind of channel">
          ${[["hashtag", "Hashtag"], ["new", "New private"], ["join", "Join private"], ...(hasPublic ? [] : [["public", "Public"]])]
            .map(([k, l]) => `<button type="button" data-kind="${k}" aria-pressed="${addKind === k}">${l}</button>`).join("")}
        </div>
        <form id="ch-form" style="margin-top:10px">${form}<div class="actions"><button class="primary">Add channel</button></div></form>`}
        <p class="muted small">Channels are obfuscated, not secure. Messages are kept per channel key, so removing a channel
          and adding it back brings its history back.</p>
      </div>
    </div>`;

  const v = $("#chan-view");
  $("#chan-back").addEventListener("click", () => { $("#app").classList.remove("in-conv"); showMain("empty"); });
  v.querySelectorAll("[data-open]").forEach((a) => a.addEventListener("click", (e) => { e.preventDefault(); openConv("c:" + a.dataset.open); }));
  v.querySelectorAll("[data-kind]").forEach((b) => b.addEventListener("click", () => { addKind = b.dataset.kind; showChannels(); }));
  v.querySelectorAll("[data-share]").forEach((b) => b.addEventListener("click", () => { sharing = sharing === b.dataset.share ? null : b.dataset.share; showChannels(); }));
  const copy = async (text, what) => { try { await navigator.clipboard.writeText(text); toast(`${what} copied`); } catch { toast("Couldn't copy: select it instead"); } };
  v.querySelectorAll("[data-copy-link]").forEach((b) => b.addEventListener("click", () => { const c = channels.find((x) => x.secret === b.dataset.copyLink); copy(C.shareLink(c.name, c.secret), "Link"); }));
  v.querySelectorAll("[data-copy-key]").forEach((b) => b.addEventListener("click", () => copy(b.dataset.copyKey, "Key")));
  v.querySelectorAll("[data-rename]").forEach((b) => b.addEventListener("click", async () => {
    const c = channels.find((x) => x.idx === +b.dataset.rename);
    const kind = await C.kindOf(c.name, c.secret);
    const input = prompt(`New name for ${c.name}`, c.name);
    if (input == null) return;
    const r = kind === "hashtag" && input.trim().startsWith("#") ? C.hashtagName(input) : C.privateName(input);
    if (r.error) { toast(r.error); return; }
    try { await writeChannel(c.idx, r.name, c.secret, `Renamed to ${r.name}`); } catch (e) { toast(e.message); }
    showChannels();
  }));
  v.querySelectorAll("[data-remove]").forEach((b) => b.addEventListener("click", async () => {
    const c = channels.find((x) => x.idx === +b.dataset.remove);
    if (!confirm(`Remove ${c.name} from the radio? Its messages stay in this browser, and come back if you add the channel again.`)) return;
    try { await writeChannel(c.idx, "", "0".repeat(32), `Removed ${c.name}`); } catch (e) { toast(e.message); }
    if (sharing === c.secret) sharing = null;
    showChannels();
  }));
  $("#ch-key")?.addEventListener("input", () => {
    const r = C.parseKey($("#ch-key").value);
    if (r.name && !$("#ch-name").value) $("#ch-name").value = r.name;
  });
  $("#ch-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    let name, secret;
    if (addKind === "hashtag") {
      const r = C.hashtagName($("#ch-tag").value);
      if (r.error) { toast(r.error); return; }
      name = r.name; secret = await C.hashtagSecret(r.name);
    } else if (addKind === "public") {
      name = C.PUBLIC_NAME; secret = C.PUBLIC_SECRET;
    } else {
      let keyName = "";
      if (addKind === "join") {
        const k = C.parseKey($("#ch-key").value);
        if (k.error) { toast(k.error); return; }
        secret = k.secret; keyName = k.name || "";
      } else secret = C.randomSecret();
      const n = C.privateName($("#ch-name").value || keyName);
      if (n.error) { toast(n.error); return; }
      name = n.name;
    }
    const dup = channels.find((c) => c.secret === secret);
    if (dup) { toast(`That channel is already on the radio, as ${dup.name}`); return; }
    const idx = freeSlot();
    if (idx < 0) { toast("All channel slots are in use"); return; }
    try {
      await writeChannel(idx, name, secret, `Added ${name}`);
      if (addKind === "new") sharing = secret;   // show the key to pass on
    } catch (err) { toast(err.message); return; }
    showChannels();
  });
}

// ---------------------------------------------------------------- radio settings

function showRadioSettings() {
  if (!comp.connected) { toast("Connect the radio first"); return; }
  showMain("radio");
  const d = comp.device, me = comp.self;
  const preset = RADIO_PRESETS.findIndex(([, f, b, sf, cr]) => f === me.freq && b === me.bw && sf === me.sf && cr === me.cr);
  const phm = d.pathHashMode;
  $("#radio-view").innerHTML = `
    <div class="conv-head">
      <button class="icon-btn back" id="radio-back" aria-label="Back">←</button>
      <div class="grow"><div class="conv-title">Radio settings</div><div class="muted small">${esc(me.name)} · ${esc(d.model || "companion")}</div></div>
    </div>
    <div class="node-body">
      <dl class="kv">
        <dt>Board</dt><dd>${esc(d.model || "?")}</dd>
        <dt>Firmware</dt><dd>${esc(d.version || "?")}${d.build ? ` (${esc(d.build)})` : ""} · protocol ${d.protocol ?? "?"}</dd>
        <dt>Public key</dt><dd class="mono small">${me.pubKey}</dd>
      </dl>

      <div class="node-section">
        <h3>Name</h3>
        <form class="cli-row" id="rs-name-form"><input id="rs-name" maxlength="31" value="${esc(me.name)}"><button class="primary">Save</button></form>
        <div class="actions"><button type="button" id="rs-share" title="Copy a meshcore:// contact link to send to someone, so they can add this radio">Share my contact</button></div>
      </div>

      <div class="node-section">
        <h3>Path hash size</h3>
        ${phm == null ? `<p class="muted small">This firmware doesn't support changing it (needs companion firmware with protocol 10 or newer).</p>` : `
        <div class="seg" role="radiogroup" aria-label="Path hash size">
          ${[0, 1, 2].map((m) => `<button type="button" data-phm="${m}" aria-pressed="${phm === m}">${m + 1} byte${m ? "s" : ""}</button>`).join("")}
        </div>
        <p class="muted small">How many bytes of each repeater's key go into a packet's path when this radio floods a
          message. More bytes tell repeaters apart better on a busy mesh, but use more of each packet. Repeaters need
          firmware that understands the size, and the mesh should agree on it: a mismatch is the first thing to check
          when routes look right but nothing arrives. Routes already stored keep the size they were learned with until
          they're reset, and packets from other nodes use their own setting.</p>`}
      </div>

      <div class="node-section">
        <h3>Radio</h3>
        <div class="row">
          <div class="field wide"><label for="rs-preset">Preset</label>
            <select id="rs-preset"><option value="">Custom</option>${RADIO_PRESETS.map(([n, f, b, sf, cr], i) => `<option value="${i}" ${i === preset ? "selected" : ""}>${esc(n)}: ${f} MHz, ${b} kHz, SF${sf}, CR${cr}</option>`).join("")}</select></div>
        </div>
        <div class="row" style="margin-top:8px">
          <div class="field"><label for="rs-freq">Frequency (MHz)</label><input id="rs-freq" type="number" step="0.001" value="${me.freq}"></div>
          <div class="field"><label for="rs-bw">Bandwidth (kHz)</label>
            <select id="rs-bw">${[7.8, 10.4, 15.6, 20.8, 31.25, 41.7, 62.5, 125, 250, 500].map((b) => `<option ${b === me.bw ? "selected" : ""}>${b}</option>`).join("")}</select></div>
          <div class="field"><label for="rs-sf">Spreading factor</label>
            <select id="rs-sf">${[5, 6, 7, 8, 9, 10, 11, 12].map((v) => `<option ${v === me.sf ? "selected" : ""}>${v}</option>`).join("")}</select></div>
          <div class="field"><label for="rs-cr">Coding rate</label>
            <select id="rs-cr">${[5, 6, 7, 8].map((v) => `<option ${v === me.cr ? "selected" : ""}>${v}</option>`).join("")}</select></div>
        </div>
        <div class="row" style="margin-top:8px">
          <div class="field"><label for="rs-tx">Transmit power (dBm, max ${me.maxTxPower})</label><input id="rs-tx" type="number" min="-9" max="${me.maxTxPower}" value="${me.txPower}"></div>
        </div>
        <div class="actions"><button class="primary" id="rs-radio-save">Save radio settings</button></div>
        <p class="muted small">Every node you want to reach must use the same frequency, bandwidth, spreading factor and
          coding rate. Changes apply straight away.</p>
      </div>

      <div class="node-section">
        <h3>Location</h3>
        <div class="row">
          <div class="field"><label for="rs-lat">Latitude</label><input id="rs-lat" type="number" step="0.000001" value="${me.lat || ""}"></div>
          <div class="field"><label for="rs-lon">Longitude</label><input id="rs-lon" type="number" step="0.000001" value="${me.lon || ""}"></div>
        </div>
        <label class="check"><input type="checkbox" id="rs-share" ${me.advertLocPolicy ? "checked" : ""}> Include the location in this radio's adverts</label>
        <div class="actions"><button id="rs-here">Use this computer's location</button><button class="primary" id="rs-loc-save">Save location</button></div>
      </div>

      <div class="node-section">
        <h3>Contacts</h3>
        <label class="check"><input type="checkbox" id="rs-autoadd" ${me.manualAddContacts & 1 ? "" : "checked"}> Add nodes to contacts automatically when their adverts are heard</label>
      </div>

      <div class="node-section">
        <h3>Delivery</h3>
        <label class="check"><input type="checkbox" id="rs-flood" ${settings.floodFallback ? "checked" : ""}> Flood when a route times out</label>
        <p class="muted small">When a DM's last try, a sign-in or a request gets no answer over a stored route, forget the
          route and send by flood instead. The reply teaches the radio a new route. A page setting, kept in this browser.</p>
      </div>

      <div class="node-section">
        <h3>Restart</h3>
        <div class="actions"><button class="danger" id="rs-reboot">Reboot the radio</button></div>
      </div>
    </div>`;

  const done = async (what) => {
    await comp.refresh();
    self = comp.self;
    store.set(`${dev}:self`, self);
    renderMe();
    toast(`${what} saved`);
    showRadioSettings();
  };
  const run = async (fn, what) => { try { await fn(); await done(what); } catch (e) { toast(e.message); } };
  const otherParams = (over) => comp.setOtherParams({ manualAddContacts: me.manualAddContacts, telemetry: me.telemetry, advertLocPolicy: me.advertLocPolicy, multiAcks: me.multiAcks, ...over });

  $("#radio-back").addEventListener("click", () => { $("#app").classList.remove("in-conv"); showMain("empty"); });
  $("#rs-share").addEventListener("click", () => copyContactLink(me.name, me.pubKey, ADV_TYPE.CHAT));
  $("#rs-name-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const n = $("#rs-name").value.trim();
    if (!n) { toast("Give the radio a name"); return; }
    run(() => comp.setName(n), "Name");
  });
  document.querySelectorAll("[data-phm]").forEach((b) => b.addEventListener("click", () => {
    const m = +b.dataset.phm;
    if (m === phm) return;
    run(async () => {
      await comp.setPathHashMode(m);
      const routed = contacts.filter((x) => x.pathLen !== 0xff && ((x.pathLen >> 6) & 3) !== m);
      if (routed.length && confirm(`${routed.length} stored route${routed.length === 1 ? " uses" : "s use"} another hash size. Reset ${routed.length === 1 ? "it" : "them"} so ${routed.length === 1 ? "it's" : "they're"} learned again with ${m + 1}-byte hashes? Each contact's next send then floods once.`)) {
        for (const x of routed) { try { await comp.resetPath(x.pubKey); x.pathLen = 0xff; x.hops = null; x.outPath = []; } catch {} }
        reloadContactsSoon();
      }
    }, `Path hash size (${m + 1} byte${m ? "s" : ""})`);
  }));
  $("#rs-preset").addEventListener("change", () => {
    const p = RADIO_PRESETS[+$("#rs-preset").value];
    if (!p) return;
    $("#rs-freq").value = p[1];
    $("#rs-bw").value = String(p[2]);
    $("#rs-sf").value = String(p[3]);
    $("#rs-cr").value = String(p[4]);
    $("#rs-tx").value = Math.min(p[5], me.maxTxPower);
  });
  $("#rs-radio-save").addEventListener("click", () => {
    const freq = parseFloat($("#rs-freq").value), bw = parseFloat($("#rs-bw").value);
    const sf = +$("#rs-sf").value, cr = +$("#rs-cr").value, tx = parseInt($("#rs-tx").value, 10);
    if (!(freq >= 150 && freq <= 2500)) { toast("Frequency must be 150 to 2500 MHz"); return; }
    if (Number.isNaN(tx) || tx < -9 || tx > me.maxTxPower) { toast(`Transmit power must be -9 to ${me.maxTxPower} dBm`); return; }
    if (!confirm(`Change the radio to ${freq} MHz, ${bw} kHz, SF${sf}, CR${cr}, ${tx} dBm? Nodes on other settings won't hear it.`)) return;
    run(async () => { await comp.setRadio(freq, bw, sf, cr); if (tx !== me.txPower) await comp.setTxPower(tx); }, "Radio settings");
  });
  $("#rs-here").addEventListener("click", () => {
    if (!navigator.geolocation) { toast("This browser can't give a location"); return; }
    navigator.geolocation.getCurrentPosition(
      (p) => { $("#rs-lat").value = p.coords.latitude.toFixed(6); $("#rs-lon").value = p.coords.longitude.toFixed(6); },
      () => toast("Couldn't get this computer's location"), { timeout: 10000 });
  });
  $("#rs-loc-save").addEventListener("click", () => {
    const lat = parseFloat($("#rs-lat").value || "0"), lon = parseFloat($("#rs-lon").value || "0");
    if (!(lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180)) { toast("That isn't a valid position"); return; }
    const share = $("#rs-share").checked ? 1 : 0;
    run(async () => { await comp.setLocation(lat, lon); if (share !== me.advertLocPolicy) await otherParams({ advertLocPolicy: share }); }, "Location");
  });
  $("#rs-flood").addEventListener("change", (e) => { settings.floodFallback = e.target.checked; saveSettings(); toast(e.target.checked ? "Flood fallback on" : "Flood fallback off"); });
  $("#rs-autoadd").addEventListener("change", (e) => {
    run(() => otherParams({ manualAddContacts: e.target.checked ? me.manualAddContacts & ~1 : me.manualAddContacts | 1 }), "Contacts setting");
  });
  $("#rs-reboot").addEventListener("click", async () => {
    if (!confirm("Reboot the radio? It will reconnect by itself over USB.")) return;
    // disconnect ourselves (a USB-serial bridge keeps the port open through a
    // reboot) and reconnect once it has started again
    const kind = comp.kind;
    userDisconnected = true;
    try { await comp.reboot(); } catch {}
    try { await comp.disconnect(); } catch {}
    userDisconnected = false;
    showMain("empty");
    toast("Rebooting… reconnecting in a few seconds");
    if (kind === "ble") scheduleReconnect(1);
    else setTimeout(() => autoConnect(), 6000);
  });
}

// ---------------------------------------------------------------- CLI

const cliLog = (key) => store.get(`${dev}:cli:${key}`, []);
function cliAppend(key, dir, text) {
  const log = cliLog(key);
  log.push({ at: Date.now(), dir, text });
  store.set(`${dev}:cli:${key}`, log.slice(-300));
}

function cliHtml(c, role) {
  const lines = cliLog(c.pubKey).map((l) => l.dir === "out" ? `<span class="cmd">&gt; ${esc(l.text)}</span>` : l.dir === "err" ? `<span class="err">${esc(l.text)}</span>` : esc(l.text)).join("\n");
  const can = role === "admin" && comp.connected;
  return `<div class="node-section">
    <h3>Command line</h3>
    ${role === "admin" ? "" : `<p class="muted small">Sign in with the admin password to send commands. ${role ? "This session is read-only." : ""}</p>`}
    <pre class="cli-out" id="cli-out">${lines || '<span class="muted">Try "ver", "clock", "neighbors" or "get name".</span>'}</pre>
    <form class="cli-row" id="cli-form">
      <input id="cli-input" autocomplete="off" spellcheck="false" placeholder="${can ? "command" : "not signed in as admin"}" ${can ? "" : "disabled"}>
      <button class="primary" ${can ? "" : "disabled"}>Send</button>
    </form>
  </div>`;
}

async function runCli(c, cmd) {
  cmd = cmd.trim();
  if (!cmd) return;
  cliAppend(c.pubKey, "out", cmd);
  $("#cli-input").value = "";
  try {
    const sent = await comp.sendCli(c.pubKey, cmd);
    clearTimeout(cliWaits.get(c.pubKey));
    cliWaits.set(c.pubKey, setTimeout(async () => {
      cliWaits.delete(c.pubKey);
      // no reply. Not resent by itself: a CLI command isn't ACKed and could run twice.
      let msg = "No reply.";
      if (!sent.flood && settings.floodFallback && comp.connected) {
        try { await floodNext(c); msg += " The route was reset: send the command again to try by flood."; } catch {}
      } else msg += " The node may be out of reach.";
      cliAppend(c.pubKey, "err", msg);
      if (openNode === c.pubKey && !$("#node-view").hidden) showNode(c.pubKey);
    }, Math.max(sent.timeoutMs * 1.5, 8000) + 6000));
  } catch (e) { cliAppend(c.pubKey, "err", e.message); }
  showNode(c.pubKey);
  $("#cli-input")?.focus();
}

const cliWaits = new Map();   // node key -> no-reply timer
function onCliReply(prefix, text) {
  const c = contactByPrefix(prefix);
  if (!c) return;
  clearTimeout(cliWaits.get(c.pubKey));
  cliWaits.delete(c.pubKey);
  cliAppend(c.pubKey, "in", text);
  if (openNode === c.pubKey && !$("#node-view").hidden) { showNode(c.pubKey); $("#cli-input")?.focus(); }
}

function distance(a, b) {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  const km = 2 * R * Math.asin(Math.sqrt(h));
  return km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(km < 10 ? 1 : 0)} km`;
}

// Leaflet (and OpenStreetMap tiles) load only when the map is first opened
let leaflet = null, map = null, mapLayer = null, mapMarkers = new Map(), mapFitted = false;
function loadLeaflet() {
  leaflet ??= new Promise((resolve, reject) => {
    const css = document.createElement("link");
    css.rel = "stylesheet";
    css.href = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css";
    document.head.appendChild(css);
    const js = document.createElement("script");
    js.src = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.js";
    js.onload = () => resolve(window.L);
    js.onerror = () => { leaflet = null; reject(new Error("Couldn't load the map library")); };
    document.head.appendChild(js);
  });
  return leaflet;
}

async function updateMap() {
  let L;
  try { L = await loadLeaflet(); } catch (e) { $("#map-sub").textContent = e.message; return; }
  if (!map) {
    map = L.map("map", { worldCopyJump: true }).setView([20, 0], 2);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(map);
    mapLayer = L.layerGroup().addTo(map);
    const legend = L.control({ position: "bottomleft" });
    legend.onAdd = () => {
      const d = L.DomUtil.create("details", "map-legend");
      L.DomEvent.disableClickPropagation(d);
      d.innerHTML = `<summary>Legend</summary>` + [["self", "This radio"], [1, "Contact"], [2, "Repeater"], [3, "Room"], [4, "Sensor"]]
        .map(([t, l]) => `<div><i style="background:${TYPE_COLORS[t]}"></i>${l}</div>`).join("")
        + `<div style="margin-top:4px"><strong>Lines</strong></div><div>This radio: how it hears them;<br>dotted until they repeat you</div><div><i style="background:#7a7f87;border-radius:2px;height:4px"></i>Paths: seen relaying (dashed = one way)</div><div>Tables: weaker direction (dashed = one way)</div>`
        + N.QUALITY.map((q) => `<div><i style="background:${q.color};border-radius:2px;height:4px"></i>${q.label}</div>`).join("");
      return d;
    };
    legend.addTo(map);
  }
  map.invalidateSize();
  mapLayer.clearLayers();
  mapMarkers = new Map();
  const q = $("#search").value.trim().toLowerCase();
  const nodes = contacts.filter((c) => hasLoc(c) && (!nodeFilter || c.type === nodeFilter) && (!q || c.name.toLowerCase().includes(q)));
  for (const c of nodes) {
    const m = L.circleMarker([c.lat, c.lon], { radius: c.type === 2 ? 8 : 7, color: "#fff", weight: 2, fillColor: TYPE_COLORS[c.type] || "#777", fillOpacity: 0.95 })
      .bindTooltip(esc(c.name))
      .bindPopup(() => {
        const d = document.createElement("div");
        d.innerHTML = `<strong>${esc(c.name)}</strong><br>${TYPE_NAMES[c.type] || "Node"} · ${hopsText(c)}<br>heard ${ago(heardAt(c))}${self && hasLoc(self) ? `<br>${distance(self, c)} away` : ""}<br>`;
        const b = document.createElement("button");
        b.textContent = c.type === ADV_TYPE.CHAT ? "Message" : c.type === ADV_TYPE.ROOM ? "Open room" : "Details";
        b.onclick = () => (c.type === ADV_TYPE.CHAT || c.type === ADV_TYPE.ROOM ? openConv(dmConv(c.pubKey)) : (setTab("nodes"), showNode(c.pubKey), $("#app").classList.add("in-conv")));
        d.appendChild(b);
        return d;
      });
    m.addTo(mapLayer);
    mapMarkers.set(c.pubKey, m);
  }
  drawLinkLayers();
  if (self && hasLoc(self)) {
    L.circleMarker([self.lat, self.lon], { radius: 9, color: "#fff", weight: 3, fillColor: TYPE_COLORS.self, fillOpacity: 1 })
      .bindTooltip(`${esc(self.name)} (this radio)`).addTo(mapLayer);
  }
  const total = contacts.filter(hasLoc).length;
  $("#map-sub").textContent = `${nodes.length} of ${contacts.length} nodes shown${total < contacts.length ? `; ${contacts.length - total} share no location` : ""}`;
  if (!mapFitted) { fitMap(); mapFitted = true; }
}

// the link layers, in their own group so new packets don't close popups
let linkLayer = null;
function drawLinkLayers() {
  const L = window.L;
  if (!map || !L) return;
  if (linkLayer) linkLayer.clearLayers(); else linkLayer = L.layerGroup().addTo(map);
  if ($("#map-paths").checked) drawPathLinks(L);
  if ($("#map-mine").checked) drawMyLinks(L);
  if ($("#map-links").checked) drawLinks(L);
  for (const m of mapMarkers.values()) m.bringToFront();   // lines under the markers
}

// links seen in packet paths (no SNR): grey, solid when seen both ways
function drawPathLinks(L) {
  for (const p of P.pairs(passive, passiveResolver())) {
    if (p.a.self || p.b.self || !hasLoc(p.a) || !hasLoc(p.b)) continue;
    const both = p.ab && p.ba;
    const d = (from, to, x) => `${esc(from.name)} → ${esc(to.name)}: ${x ? `seen ${times(x.n)}, last ${agoMs(x.lastAt)}` : "not seen"}`;
    L.polyline([[p.a.lat, p.a.lon], [p.b.lat, p.b.lon]], { color: "#7a7f87", weight: 2, opacity: 0.75, dashArray: both ? null : "4 6" })
      .bindTooltip(`Seen in packet paths<br>${d(p.a, p.b, p.ab)}<br>${d(p.b, p.a, p.ba)}`, { sticky: true })
      .addTo(linkLayer);
  }
}

// this radio's links: coloured by the SNR it hears them at; dashed until
// they have been seen repeating our packets
function drawMyLinks(L) {
  if (!self || !hasLoc(self)) return;
  const res = passiveResolver();
  const inb = P.inboundByNode(passive, res);
  const heard = new Map(P.pairs(passive, res).filter((p) => p.a.self || p.b.self).map((p) => p.a.self ? [p.b.pubKey, p.ab] : [p.a.pubKey, p.ba]));
  const keys = new Set([...inb.keys(), ...[...heard.entries()].filter(([, v]) => v).map(([k]) => k)]);
  for (const k of keys) {
    const c = contacts.find((x) => x.pubKey === k);
    if (!c || !hasLoc(c)) continue;
    const i = inb.get(k), h = heard.get(k);
    const color = i ? N.quality(i.avg).color : "#7a7f87";
    L.polyline([[self.lat, self.lon], [c.lat, c.lon]], { color, weight: 3, opacity: 0.9, dashArray: i && h ? null : "2 6" })
      .bindTooltip(`This radio hears ${esc(c.name)}: ${i ? `${N.snrText(i.avg)} average (${i.n} packets)` : "not directly"}<br>${esc(c.name)} hears this radio: ${h ? `repeated your packets ${times(h.n)}` : "not seen yet"}`, { sticky: true })
      .addTo(linkLayer);
  }
}

// lines between repeaters with fetched neighbour tables: solid when both
// directions are known (coloured by the weaker), dashed for one direction
function drawLinks(L) {
  for (const l of N.links(nbrTables, contacts)) {
    if (!hasLoc(l.a) || !hasLoc(l.b)) continue;
    const both = l.ab && l.ba;
    const q = N.linkQuality(l);
    const dir = (from, to, r) => r ? `${esc(from.name)} → ${esc(to.name)}: ${N.snrText(r.snr)} (${N.quality(r.snr).label})` : `${esc(from.name)} → ${esc(to.name)}: not measured`;
    L.polyline([[l.a.lat, l.a.lon], [l.b.lat, l.b.lon]], { color: q.color, weight: both ? 4 : 3, opacity: 0.85, dashArray: both ? null : "6 6" })
      .bindTooltip(`${dir(l.a, l.b, l.ab)}<br>${dir(l.b, l.a, l.ba)}`, { sticky: true })
      .addTo(linkLayer);
  }
}

function fitMap() {
  if (!map) return;
  const pts = [...mapMarkers.values()].map((m) => m.getLatLng());
  if (self && hasLoc(self)) pts.push([self.lat, self.lon]);
  if (pts.length === 1) map.setView(pts[0], 12);
  else if (pts.length) map.fitBounds(pts, { padding: [30, 30], maxZoom: 13 });
}

async function focusOnMap(pubKey) {
  await updateMap();
  const m = mapMarkers.get(pubKey);
  if (!m) return;
  map.setView(m.getLatLng(), Math.max(map.getZoom(), 13));
  m.openPopup();
}

// ---------------------------------------------------------------- conversation

// the open tab, conversation and node, restored after a refresh
function saveView() { if (dev) store.set(`${dev}:view`, { tab, current, openNode }); }
function restoreView() {
  const v = store.get(`${dev}:view`, {});
  current = v.current && (isChannelConv(v.current) ? convInfo(v.current).ch : true) ? v.current : null;
  openNode = v.openNode || null;
  setTab(["chats", "nodes", "map"].includes(v.tab) ? v.tab : "chats");
  if (tab === "chats" && current) { markRead(current); renderLists(); }
}

function openConv(conv) {
  if (tab !== "chats") setTab("chats");
  current = conv;
  const info = convInfo(conv);
  if (info.room && comp.connected && !roomSessions.has(info.contact.pubKey)) {
    const pw = roomPasswords()[info.contact.pubKey];
    if (pw != null) signIn(info.contact, pw, { quiet: true });
  }
  setReply(null);
  showConv(conv);
  saveView();
  markRead(conv);
  renderLists();
  $("#input").focus();
}

// the main pane shows one of: empty | conv | node | map
function showMain(view) {
  $("#empty-conv").hidden = view !== "empty";
  $("#conv-inner").hidden = view !== "conv";
  $("#node-view").hidden = view !== "node";
  $("#radio-view").hidden = view !== "radio";
  $("#chan-view").hidden = view !== "chan";
  $("#map-view").hidden = view !== "map";
  $("#app").classList.toggle("in-conv", view !== "empty");
}

function showConv(conv) {
  showMain(conv ? "conv" : "empty");
  if (!conv) return;
  renderHead();
  renderMsgs(true);
  composerChanged();
}

function renderHead() {
  const info = convInfo(current);
  $("#conv-title").textContent = info.name;
  const av = $("#conv-avatar");
  av.className = "avatar" + (info.channel ? " ch" : info.room ? " t3" : "");
  av.setAttribute("style", info.room ? `background:${TYPE_COLORS[3]}` : avatarStyle(info.name, current.substring(2)));
  av.innerHTML = info.channel ? "#" : info.room ? "⌂" : initial(info.name);
  let sub = "";
  if (info.channel) sub = info.ch ? (info.ch.name.toLowerCase() === "public" ? "Public channel" : "Channel") : "No longer on the radio";
  else if (info.contact) {
    const c = info.contact;
    const hops = c.hops !== undefined ? c.hops : c.pathLen === 0xff ? null : c.pathLen & 0x3f;
    sub = (hops == null ? "No path yet (messages flood)" : hops === 0 ? "Direct" : `${hops} hop${hops === 1 ? "" : "s"}`);
    if (heardAt(c)) sub += ` · heard ${when(heardAt(c) * 1000)}`;
  } else sub = "Not in the radio's contacts";
  if (info.room) sub = `Room · ${ROLE_TEXT[roomSessions.get(info.contact.pubKey)] || "not signed in"} · ${sub}`;
  $("#conv-sub").textContent = sub;
  renderRoomBar(info);
  const m = isConvMuted(current);
  const mb = $("#mute-btn");
  mb.textContent = m ? "🔕" : "🔔";
  mb.setAttribute("aria-pressed", m);
  mb.title = m ? "Muted: click to unmute" : `Mute this ${info.channel ? "channel" : "chat"}`;
  mb.setAttribute("aria-label", mb.title);
}

// text with @[mentions] and links marked up; everything escaped
function richText(text) {
  const me = self?.name?.trim().toLowerCase();
  const out = [];
  let i = 0;
  const linkify = (s) => esc(s)
    .replace(/\bhttps?:\/\/[^\s<]+[^\s<.,;:!?)\]'"]/g, (u) => `<a href="${u}" target="_blank" rel="noopener noreferrer">${u}</a>`)
    // meshcore:// links open a check-and-confirm dialog, never act directly
    .replace(/\bmeshcore:\/\/[^\s<]+[^\s<.,;:!?)\]'"]/gi, (u) => `<a href="#" class="mc-link" data-mclink="${u}">${u}</a>`);
  for (const s of T.mentionSpans(text)) {
    out.push(linkify(text.substring(i, s.start)));
    const mine = s.name.trim().toLowerCase() === me;
    out.push(`<span class="mention-chip${mine ? " me" : ""}">@${esc(s.name)}</span>`);
    i = s.end;
  }
  out.push(linkify(text.substring(i)));
  return out.join("");
}

function statusText(m) {
  if (!m.out) {
    const bits = [];
    if (m.hops != null) bits.push(m.hops === 0 ? "direct" : `${m.hops} hop${m.hops === 1 ? "" : "s"}`);
    if (m.snr != null) bits.push(`SNR ${m.snr}`);
    return bits.join(" · ");
  }
  switch (m.status) {
    case "sending": return "sending…";
    case "sent": return isChannelConv(m.conv) ? "sent" : m.attempts > 1 ? `sent (try ${m.attempts}${m.flooded ? ", by flood" : ""})` : "sent";
    case "delivered": return "delivered ✓";
    case "failed": return `<span class="failed">not delivered</span> · <a href="#" data-retry>retry</a>`;
  }
  return "";
}

function renderMsgs(scrollToEnd = false) {
  const box = $("#msgs");
  const nearEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const all = msgs.get(current) || [];
  const l = all.slice(-MAX_RENDERED);
  const isCh = isGroupConv(current);
  const isRoomConv = convInfo(current).room;
  const parts = [];
  let lastDay = "", lastWho = null;
  l.forEach((m, k) => {
    const day = new Date(m.at).toDateString();
    if (day !== lastDay) {
      parts.push(`<div class="day">${esc(new Date(m.at).toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" }))}</div>`);
      lastDay = day; lastWho = null;
    }
    if (m.note) { parts.push(`<div class="reaction-note">${esc(m.text)}</div>`); lastWho = null; return; }
    const who = m.out ? "\u0000me" : m.sender;
    const showWho = isCh && !m.out && who !== lastWho;
    lastWho = who;
    const [quote, body] = T.splitQuote(m.text);
    const tagged = isCh && !m.out && T.tagsMe(m.text, self?.name);
    const chips = groupReactions(m.reactions || []);
    const time = new Date(m.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    const st = statusText(m);
    parts.push(`<div class="msg${m.out ? " out" : ""}${tagged ? " tagged" : ""}" data-k="${k}">
      ${showWho ? `<div class="who" style="color:hsl(${hue(m.sender)} 50% 45%)">${esc(m.sender || "?")}</div>` : ""}
      <div class="bubble-wrap">
        <div class="bubble">${quote != null ? `<div class="quote" data-quote>${esc(T.oneLine(quote, 80))}</div>` : ""}${richText(body)}<div class="meta">${time}${st ? " · " + st : ""}${m.out ? repeatBadge(m) : ""}</div></div>
        <div class="acts">
          ${isRoomConv ? "" : QUICK_REACTIONS.map((e) => `<button data-react="${e}" title="React ${e}">${e}</button>`).join("") + `<button data-more title="More reactions" aria-label="More reactions">+</button>`}
          <button data-reply title="Reply">↩</button>
          ${isCh && !m.out && T.canMention(m.sender) ? `<button data-mention title="Mention ${esc(m.sender)}">@</button>` : ""}
          ${isCh && !m.out && m.sender ? `<button data-mute-person title="${isPersonMuted(m.sender) ? "Unmute" : "Mute"} ${esc(m.sender)} in all channels">${isPersonMuted(m.sender) ? "🔔" : "🔕"}</button>` : ""}
        </div>
      </div>
      ${chips.length ? `<div class="chips">${chips.map((c) => `<button class="chip${c.mine ? " mine" : ""}" data-react="${esc(c.emoji)}" title="${esc(c.names.join(", "))}">${esc(c.emoji)} ${c.names.length}</button>`).join("")}</div>` : ""}
    </div>`);
  });
  if (all.length > l.length) parts.unshift(`<div class="day">Older messages are kept but not shown</div>`);
  if (!l.length) parts.push(`<div class="empty-conv muted">No messages yet.</div>`);
  box.innerHTML = parts.join("");
  box.querySelectorAll(".msg").forEach((el) => {
    const m = l[+el.dataset.k];
    // touch screens: tap a message to show its actions
    el.querySelector(".bubble").addEventListener("click", (e) => {
      if (e.target.closest("a, [data-quote], [data-retry]")) return;
      const was = el.classList.contains("open");
      box.querySelectorAll(".msg.open").forEach((x) => x.classList.remove("open"));
      el.classList.toggle("open", !was);
    });
    el.querySelectorAll("[data-react]").forEach((b) => b.addEventListener("click", () => react(m, b.dataset.react)));
    el.querySelector("[data-more]")?.addEventListener("click", (e) => openEmoji(e.currentTarget, (emoji) => react(m, emoji)));
    el.querySelector("[data-reply]")?.addEventListener("click", () => { setReply(m); $("#input").focus(); });
    el.querySelector("[data-mention]")?.addEventListener("click", () => insertMention(m.sender));
    el.querySelector("[data-mute-person]")?.addEventListener("click", () => {
      const on = !isPersonMuted(m.sender);
      setPersonMuted(m.sender, on);
      toast(on ? `Muted ${m.sender} in all channels` : `Unmuted ${m.sender}`);
    });
    el.querySelector("[data-retry]")?.addEventListener("click", (e) => { e.preventDefault(); retry(m); });
    el.querySelector("[data-quote]")?.addEventListener("click", () => jumpToQuoted(l, +el.dataset.k, m));
  });
  if (scrollToEnd ? true : nearEnd) box.scrollTop = box.scrollHeight;
}

function hue(name) {
  let h = 0;
  for (const ch of name || "") h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return h % 360;
}

function groupReactions(rs) {
  const out = [];
  for (const r of rs) {
    let g = out.find((x) => T.sameEmoji(x.emoji, r.emoji));
    if (!g) out.push((g = { emoji: r.emoji, names: [], mine: false }));
    g.names.push(r.out ? "You" : r.from || "Someone");
    if (r.out) g.mine = true;
  }
  return out;
}

// a quote is "Sender: words…": find the newest earlier message that matches
function jumpToQuoted(l, k, m) {
  const [quote] = T.splitQuote(m.text);
  const sep = quote.indexOf(": ");
  const who = sep > 0 && sep < 32 ? quote.substring(0, sep) : null;
  const words = (who ? quote.substring(sep + 2) : quote).replace(/…$/, "").trim();
  for (let i = k - 1; i >= 0; i--) {
    const c = l[i];
    if (c.note) continue;
    if (who && senderOf(c).toLowerCase() !== who.toLowerCase()) continue;
    if (T.oneLine(T.previewBody(c.text), 1000).startsWith(words.substring(0, 30))) {
      const el = $(`#msgs .msg[data-k="${i}"]`);
      el?.scrollIntoView({ block: "center", behavior: "smooth" });
      el?.classList.add("flash");
      setTimeout(() => el?.classList.remove("flash"), 1400);
      return;
    }
  }
  toast("The quoted message isn't in this history");
}

// ---------------------------------------------------------------- composer

function setReply(m) {
  replyTo = m;
  $("#reply-bar").hidden = !m;
  if (m) {
    $("#reply-to").textContent = `Replying to ${m.out ? "yourself" : m.sender || convInfo(m.conv).name}`;
    $("#reply-snip").textContent = T.oneLine(T.previewBody(m.text), 80);
  }
  composerChanged();
}

function insertMention(name) {
  const input = $("#input");
  const tag = T.mentionWire(name) + " ";
  const pos = input.selectionStart ?? input.value.length;
  const before = input.value.substring(0, pos);
  const pad = before && !/\s$/.test(before) ? " " : "";
  input.value = before + pad + tag + input.value.substring(pos);
  const c = pos + pad.length + tag.length;
  input.focus();
  input.setSelectionRange(c, c);
  composerChanged();
}

function composerChanged() {
  const input = $("#input");
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight + 2, 160) + "px";
  if (!current) return;
  const info = convInfo(current);
  const prefix = replyTo ? T.quotePrefix(replyTo.out ? self?.name : replyTo.sender, replyTo.text) : "";
  const left = T.textBudget(info.channel, self?.name) - T.utf8Len(prefix) - T.utf8Len(input.value.trim());
  const c = $("#counter");
  c.textContent = left < 20 ? (left < 0 ? `${-left} bytes too long` : `${left} bytes left`) : "";
  c.classList.toggle("over", left < 0);
  $("#send").disabled = left < 0;
  updateMentionPop();
}

// names to offer after '@': people heard on this channel (newest first), then contacts
function mentionNames() {
  const names = [];
  const l = msgs.get(current) || [];
  for (let i = l.length - 1; i >= 0; i--) if (!l[i].out && !l[i].note && l[i].sender) names.push(l[i].sender);
  for (const c of contacts) if (c.type === ADV_TYPE.CHAT) names.push(c.name);
  const me = self?.name?.toLowerCase();
  return names.filter((n) => n.toLowerCase() !== me);
}

let mention = { items: [], sel: 0 };
function updateMentionPop() {
  const input = $("#input");
  const pop = $("#mention-pop");
  const q = T.activeQuery(input.value, input.selectionStart ?? 0);
  mention.items = q == null ? [] : T.mentionCandidates(q, mentionNames());
  if (!mention.items.length) { pop.hidden = true; return; }
  mention.sel = Math.min(mention.sel, mention.items.length - 1);
  pop.innerHTML = mention.items.map((n, i) => `<button data-i="${i}" aria-selected="${i === mention.sel}">@${esc(n)}</button>`).join("");
  pop.querySelectorAll("button").forEach((b) => b.addEventListener("mousedown", (e) => { e.preventDefault(); chooseMention(+b.dataset.i); }));
  pop.hidden = false;
}

function chooseMention(i) {
  const input = $("#input");
  const r = T.completeMention(input.value, input.selectionStart ?? 0, mention.items[i]);
  input.value = r.text;
  input.setSelectionRange(r.cursor, r.cursor);
  mention = { items: [], sel: 0 };
  composerChanged();
}

// ---------------------------------------------------------------- emoji picker

let emojiPick = null;
function openEmoji(anchor, pick) {
  const pop = $("#emoji-pop");
  emojiPick = pick;
  if (!pop.dataset.built) {
    const seen = new Set();
    pop.innerHTML = T.EMOJI_GROUPS.map(([title, list]) => {
      const items = list.filter((e) => (seen.has(e) ? false : (seen.add(e), true)));
      return `<h4>${title}</h4><div class="emoji-grid">${items.map((e) => `<button data-e="${e}">${e}</button>`).join("")}</div>`;
    }).join("");
    pop.addEventListener("click", (e) => {
      const b = e.target.closest("[data-e]");
      if (!b) return;
      pop.hidden = true;
      emojiPick?.(b.dataset.e);
    });
    pop.dataset.built = "1";
  }
  pop.hidden = false;
  const r = anchor.getBoundingClientRect();
  const w = pop.offsetWidth, h = pop.offsetHeight;
  pop.style.left = Math.max(8, Math.min(r.left, innerWidth - w - 8)) + "px";
  pop.style.top = (r.top - h - 6 > 8 ? r.top - h - 6 : Math.min(r.bottom + 6, innerHeight - h - 8)) + "px";
}

document.addEventListener("mousedown", (e) => {
  if (!$("#emoji-pop").hidden && !e.target.closest("#emoji-pop") && !e.target.closest("[data-more]")) $("#emoji-pop").hidden = true;
  if (!$("#menu").hidden && !e.target.closest("#menu") && !e.target.closest("#menu-btn")) $("#menu").hidden = true;
});

// ---------------------------------------------------------------- wiring

$("#connect-usb").addEventListener("click", () => { userDisconnected = false; connect("usb"); });
$("#connect-ble").addEventListener("click", () => { userDisconnected = false; connect("ble"); });
$("#menu-btn").addEventListener("click", () => { $("#menu").hidden = !$("#menu").hidden; });
$("#menu").addEventListener("click", async (e) => {
  const act = e.target.closest("[data-act]")?.dataset.act;
  if (!act) return;
  $("#menu").hidden = true;
  try {
    if (act === "advert-zero") { await comp.sendAdvert(false); toast("Advert sent to nearby radios"); }
    if (act === "advert-flood") { await comp.sendAdvert(true); toast("Advert sent across the mesh"); }
    if (act === "refresh") { await reloadLists(); toast("Reloaded"); }
    if (act === "radio") showRadioSettings();
    if (act === "channels") showChannels();
    if (act === "add-contact") openContactDialog("");
    if (act === "disconnect") { userDisconnected = true; clearTimeout(reconnectTimer); await comp.disconnect(); }
    if (act === "settings") openSettings();
    if (act === "backup") openBackup();
  } catch (err) { toast(err.message); }
});
$("#search").addEventListener("input", () => { renderLists(); if (tab === "map") updateMap(); });
document.querySelectorAll(".tabs [data-tab]").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));
$("#map-back").addEventListener("click", () => { $("#app").classList.remove("in-conv"); });
$("#map-fit").addEventListener("click", () => fitMap());
for (const id of ["#map-links", "#map-paths", "#map-mine"]) $(id).addEventListener("change", () => drawLinkLayers());
$("#mute-btn").addEventListener("click", () => current && toggleConvMute(current));
// browsers allow sound only after the person has used the page
document.addEventListener("pointerdown", unlock, { once: true, capture: true });
document.addEventListener("keydown", unlock, { once: true, capture: true });
$("#back").addEventListener("click", () => { current = null; saveView(); showConv(null); renderLists(); });
$("#reply-cancel").addEventListener("click", () => setReply(null));
$("#send").addEventListener("click", sendMessage);

const input = $("#input");
input.addEventListener("input", composerChanged);
input.addEventListener("click", updateMentionPop);
input.addEventListener("keyup", (e) => { if (e.key === "ArrowLeft" || e.key === "ArrowRight") updateMentionPop(); });
input.addEventListener("blur", () => setTimeout(() => { $("#mention-pop").hidden = true; }, 100));
input.addEventListener("keydown", (e) => {
  if (!$("#mention-pop").hidden && mention.items.length) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      mention.sel = (mention.sel + (e.key === "ArrowDown" ? 1 : mention.items.length - 1)) % mention.items.length;
      updateMentionPop();
      return;
    }
    if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); chooseMention(mention.sel); return; }
    if (e.key === "Escape") { $("#mention-pop").hidden = true; mention.items = []; return; }
  }
  if (e.key === "Escape" && replyTo) { setReply(null); return; }
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendMessage(); }
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && current) { markRead(current); renderLists(); }
});

// ---------------------------------------------------------------- settings dialog

function openSettings() {
  $("#set-sound").checked = settings.sound;
  $("#set-volume").value = settings.volume;
  $("#set-break").checked = settings.mentionsBreakMute;
  $("#set-desktop").checked = settings.desktop && "Notification" in window && Notification.permission === "granted";
  const opts = (sel) => `<option value="">None</option>` + Object.entries(SOUNDS).map(([k, v]) => `<option value="${k}"${k === sel ? " selected" : ""}>${v.label}</option>`).join("");
  $("#set-kinds").innerHTML = ALERT_KINDS.map(([k, label]) => `<div class="set-row"><span>${label}</span>
    <select data-kind="${k}" aria-label="${label} sound">${opts(settings.sounds[k])}</select>
    <button type="button" class="icon-btn" data-preview="${k}" title="Play" aria-label="Play ${label} sound">▶</button></div>`).join("");
  $("#set-kinds").querySelectorAll("select").forEach((sel) => sel.addEventListener("change", () => {
    settings.sounds[sel.dataset.kind] = sel.value;
    saveSettings();
    play(sel.value, settings.volume / 100);
  }));
  $("#set-kinds").querySelectorAll("[data-preview]").forEach((b) => b.addEventListener("click", () => play(settings.sounds[b.dataset.preview], settings.volume / 100)));
  desktopNote();
  renderMutes();
  $("#settings").showModal();
}

function desktopNote() {
  let t = "";
  if (!("Notification" in window)) t = "This browser can't show notifications.";
  else if (Notification.permission === "denied") t = "Notifications are blocked for this site in the browser settings.";
  $("#set-desktop-note").textContent = t;
}

function renderMutes() {
  const rows = [
    ...mutes.convs.map((c) => ({ label: `${isChannelConv(c) ? "#" : ""}${convInfo(c).name}`, kind: isChannelConv(c) ? "channel" : "chat", undo: () => toggleConvMute(c) })),
    ...mutes.people.map((p) => ({ label: p, kind: "person, all channels", undo: () => setPersonMuted(p, false) })),
  ];
  const ul = $("#set-mutes");
  ul.innerHTML = rows.length
    ? rows.map((r, i) => `<li><span class="grow">${esc(r.label)} <span class="muted small">${r.kind}</span></span><button type="button" data-i="${i}">Unmute</button></li>`).join("")
    : `<li class="empty">Nothing is muted.</li>`;
  ul.querySelectorAll("[data-i]").forEach((b) => b.addEventListener("click", () => { rows[+b.dataset.i].undo(); renderMutes(); }));
}

$("#set-sound").addEventListener("change", (e) => { settings.sound = e.target.checked; saveSettings(); });
$("#set-volume").addEventListener("change", (e) => {
  settings.volume = +e.target.value;
  saveSettings();
  play(settings.sounds.dm || "chime", settings.volume / 100);
});
$("#set-break").addEventListener("change", (e) => { settings.mentionsBreakMute = e.target.checked; saveSettings(); renderLists(); });
$("#set-desktop").addEventListener("change", async (e) => {
  if (e.target.checked && "Notification" in window && Notification.permission !== "granted") {
    e.target.checked = (await Notification.requestPermission()) === "granted";
  }
  settings.desktop = e.target.checked;
  saveSettings();
  desktopNote();
});
const addPersonMute = () => {
  const n = $("#set-mute-name").value.trim();
  if (!n) return;
  setPersonMuted(n, true);
  $("#set-mute-name").value = "";
  renderMutes();
};
$("#set-mute-add").addEventListener("click", addPersonMute);
$("#set-mute-name").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); addPersonMute(); } });

// ---------------------------------------------------------------- backup and restore

// One JSON file with everything kept in this browser: every "mcchat:" entry of
// localStorage (as stored, so nothing is re-encoded) and every message record.
const BACKUP_APP = "meshcore-chat-backup";
let backupPending = null;

function openBackup() {
  backupPending = null;
  $("#backup-file").value = "";
  $("#backup-status").textContent = "";
  $("#backup-status").className = "small";
  $("#backup-restore").disabled = true;
  $("#backup-dialog").showModal();
}

async function dbAll() {
  const d = await db();
  return await new Promise((resolve, reject) => {
    const r = d.transaction("messages").objectStore("messages").getAll();
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function saveBackup() {
  const storage = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k.startsWith("mcchat:")) storage[k.slice(7)] = localStorage.getItem(k);
  }
  const messages = (await dbAll()).map(({ id, ...m }) => m);
  const data = { app: BACKUP_APP, version: 1, saved: new Date().toISOString(), storage, messages };
  const url = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: "application/json" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: `meshcore-chat-backup-${new Date().toISOString().slice(0, 10)}.json` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  const status = $("#backup-status");
  status.className = "small";
  status.textContent = `Saved ${messages.length} messages and ${Object.keys(storage).length} settings entries.`;
}

// Reads and checks a backup file; says what's in it before anything is written.
async function checkBackupFile() {
  const status = $("#backup-status");
  backupPending = null;
  $("#backup-restore").disabled = true;
  status.className = "small";
  status.textContent = "";
  const file = $("#backup-file").files[0];
  if (!file) return;
  let data;
  try { data = JSON.parse(await file.text()); } catch { data = null; }
  const ok = data && data.app === BACKUP_APP && data.storage && typeof data.storage === "object" && Array.isArray(data.messages)
    && Object.values(data.storage).every((v) => typeof v === "string")
    && data.messages.every((m) => m && typeof m === "object" && typeof m.dev === "string" && typeof m.conv === "string");
  if (!ok) { status.className = "small err-text"; status.textContent = "That isn't a backup from this page."; return; }
  if (data.version > 1) { status.className = "small err-text"; status.textContent = "That backup is from a newer version of this page: reload the page and try again."; return; }
  const radios = new Set(data.messages.map((m) => m.dev));
  for (const k of Object.keys(data.storage)) { const m = k.match(/^(.+):contacts$/); if (m) radios.add(m[1]); }
  let tables = 0;
  try { tables = Object.keys(JSON.parse(data.storage.nbrs || "{}")).length; } catch {}
  const when = Date.parse(data.saved) ? ` from ${new Date(data.saved).toLocaleString()}` : "";
  status.textContent = `Backup${when}: ${radios.size} radio${radios.size === 1 ? "" : "s"}, ${data.messages.length} messages, ${tables} neighbour table${tables === 1 ? "" : "s"}.`;
  backupPending = data;
  $("#backup-restore").disabled = false;
}

// Same message, whichever browser stored it.
const msgKey = (m) => JSON.stringify([m.dev, m.conv, m.at, m.ts, !!m.out, m.sender ?? "", m.text ?? ""]);

async function restoreBackup() {
  const data = backupPending;
  if (!data) return;
  const status = $("#backup-status");
  $("#backup-restore").disabled = true;
  try {
    // neighbour tables: keep whichever copy of each was fetched last
    const mine = store.get("nbrs", {});
    let theirs = {};
    try { theirs = JSON.parse(data.storage.nbrs || "{}"); } catch {}
    for (const [k, t] of Object.entries(theirs)) if (!mine[k] || (t?.at || 0) > (mine[k].at || 0)) mine[k] = t;
    for (const [k, v] of Object.entries(data.storage)) {
      if (k === "nbrs") continue;
      if (k === "lastDev" && localStorage.getItem("mcchat:lastDev")) continue;   // keep this browser's radio
      localStorage.setItem("mcchat:" + k, v);
    }
    localStorage.setItem("mcchat:nbrs", JSON.stringify(mine));

    const have = new Set((await dbAll()).map(msgKey));
    const add = data.messages.filter((m) => !have.has(msgKey(m)));
    const d = await db();
    await new Promise((resolve, reject) => {
      const tx = d.transaction("messages", "readwrite");
      const s = tx.objectStore("messages");
      for (const { id, ...m } of add) s.add(m);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    status.className = "small";
    status.textContent = `Restored ${add.length} messages. Reloading…`;
    setTimeout(() => { leaving = true; location.reload(); }, 800);
  } catch (e) {
    status.className = "small err-text";
    status.textContent = `Restore failed: ${e.message || e}` + (e?.name === "QuotaExceededError" ? " (the browser is out of storage space)" : "");
    $("#backup-restore").disabled = false;
  }
}

$("#backup-save").addEventListener("click", () => saveBackup().catch((e) => toast(`Backup failed: ${e.message || e}`)));
$("#backup-file").addEventListener("change", checkBackupFile);
$("#backup-restore").addEventListener("click", restoreBackup);

// Leaving the page drops the radio link, and Bluetooth then needs a click (and
// the device picker) to come back: ask first while connected.
let leaving = false;   // a reload we start ourselves
addEventListener("beforeunload", (e) => {
  if (!comp.connected || leaving) return;
  e.preventDefault();
  e.returnValue = "";   // older Chrome needs this to show the prompt
});

// ---------------------------------------------------------------- start

(async () => {
  if (!hasSerial && !hasBluetooth) {
    $("#unsupported").innerHTML = `<div class="note"><strong>This browser can't talk to radios.</strong>
      Use desktop Chrome or Edge (Windows, Mac, Linux or ChromeOS).</div>`;
  }
  $("#connect-usb").disabled = !hasSerial;
  $("#connect-ble").disabled = !hasBluetooth;
  // ask the browser not to clear saved messages under storage pressure
  try { await navigator.storage?.persist?.(); } catch {}
  const last = store.get("lastDev", null);
  if (last) await loadDevice(last);
  setConnected(false);
  if (last) restoreView(); else renderLists();
  autoConnect();
})();
