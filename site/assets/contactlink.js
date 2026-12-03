// Contact share links, after the phone app's ShareUri.kt and the firmware's
// docs/qr_codes.md. Two forms are in circulation:
//  - a contact card: meshcore://contact/add?name=..&public_key=<64 hex>&type=N
//    (the official app, the phone app). Nothing in it is signed: the name and
//    key are only as trustworthy as whoever sent the link.
//  - a signed advert: meshcore://<hex of an advert packet> (MeshCore Open and
//    older phone app releases). It carries the node's Ed25519 signature.
// Every input here is pasted text from someone else: errors come back as
// { error }, never as exceptions.

import { parseRaw } from "./repeats.js";

export const MAX_NAME_BYTES = 31;
const MAX_URI = 2048;
const PAYLOAD_ADVERT = 4;
const enc = new TextEncoder();
const hexOf = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const fromHex = (s) => Uint8Array.from(s.match(/../g), (h) => parseInt(h, 16));

// Control characters out (a NUL would cut the radio's record short), then cut
// to the radio's 31 bytes on a character boundary.
export function cleanName(raw) {
  let s = (raw || "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  while (enc.encode(s).length > MAX_NAME_BYTES) s = Array.from(s).slice(0, -1).join("");
  return s;
}

// The card other apps read. Spaces go out as %20, which every decoder reads.
export const contactLink = (name, pubKeyHex, type) =>
  `meshcore://contact/add?name=${encodeURIComponent(cleanName(name))}&public_key=${pubKeyHex.toUpperCase()}&type=${type}`;

// { kind: "card", name, pubKey, type } | { kind: "advert", raw, name, pubKey,
// type, timestamp, lat, lon, signed } | { error }
export function parseContactLink(text) {
  const s = (text || "").trim();
  if (!/^meshcore:\/\//i.test(s)) return { error: "That isn't a meshcore:// link." };
  if (s.length > MAX_URI) return { error: "That link is too long." };
  const body = s.slice("meshcore://".length).split("#")[0];
  const path = body.split("?")[0].toLowerCase();
  if (path === "channel/add") return { error: "That's a channel link: add it under Channels…" };
  if (path === "contact/add") return parseCard(body.slice(body.indexOf("?") + 1));
  if (/^[0-9a-f]+$/i.test(path) && path.length % 2 === 0) return parseAdvertBlob(fromHex(path));
  return { error: "That link isn't a contact link." };
}

function parseCard(query) {
  const q = {};
  for (const pair of query.split("&")) {
    if (!pair) continue;
    const i = pair.indexOf("=");
    const k = (i < 0 ? pair : pair.slice(0, i)).toLowerCase();
    if (k in q) continue;   // first wins, like the phone app
    try { q[k] = decodeURIComponent((i < 0 ? "" : pair.slice(i + 1)).replace(/\+/g, " ")); }
    catch { return { error: "The link is damaged (bad % escape)." }; }
  }
  const key = (q.public_key || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(key)) return { error: "The link's public key isn't 64 hex characters." };
  let type = 1;
  if (q.type != null && q.type !== "") {
    type = Number(q.type);
    if (!Number.isInteger(type) || type < 0 || type > 255) return { error: "The link's type isn't a number from 0 to 255." };
  }
  return { kind: "card", name: cleanName(q.name), pubKey: key, type };
}

// An advert packet: header, path, then pub_key(32) ts(4) sig(64) app_data,
// where app_data is flags (type in the low 4 bits), [lat lon], [feat1],
// [feat2], [name].
function parseAdvertBlob(raw) {
  const pkt = parseRaw(raw);
  if (!pkt || pkt.type !== PAYLOAD_ADVERT || pkt.payload.length < 101) return { error: "The link isn't a valid advert." };
  const p = pkt.payload;
  const dv = new DataView(p.buffer, p.byteOffset, p.byteLength);
  const app = p.subarray(100);
  const flags = app[0];
  let i = 1, lat = null, lon = null;
  if (flags & 0x10) {
    if (app.length < i + 8) return { error: "The link isn't a valid advert." };
    lat = dv.getInt32(100 + i, true) / 1e6; lon = dv.getInt32(100 + i + 4, true) / 1e6; i += 8;
  }
  if (flags & 0x20) i += 2;
  if (flags & 0x40) i += 2;
  let name = "";
  if (flags & 0x80 && i < app.length) {
    let end = app.indexOf(0, i);
    if (end < 0) end = app.length;
    name = cleanName(new TextDecoder().decode(app.subarray(i, end)));
  }
  return {
    kind: "advert", raw, name, type: flags & 0x0f,
    pubKey: hexOf(p.subarray(0, 32)), timestamp: dv.getUint32(32, true), lat, lon,
    sig: p.subarray(36, 100), signed: p.subarray(0, 36), appData: app,
  };
}

// Checks an advert's signature in the browser: true, false, or null when the
// browser has no Ed25519 (then the radio checks it on import instead).
export async function verifyAdvert(a) {
  try {
    const key = await crypto.subtle.importKey("raw", fromHex(a.pubKey), { name: "Ed25519" }, false, ["verify"]);
    const app = a.appData.subarray(0, 32);   // the firmware signs at most 32 bytes (MAX_ADVERT_DATA_SIZE)
    const msg = new Uint8Array(36 + app.length);
    msg.set(a.signed);
    msg.set(app, 36);
    return await crypto.subtle.verify({ name: "Ed25519" }, key, a.sig, msg);
  } catch {
    return null;
  }
}
