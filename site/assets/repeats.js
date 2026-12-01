// Repeats of our own sent messages, from the radio's RX log
// (PUSH_CODE_LOG_RX_DATA). The firmware logs every packet it demodulates
// before its duplicate check, so a repeater re-broadcasting our packet shows
// up here. The rules follow the phone app's MessageRepeats.kt:
//  - channel posts are matched exactly: decrypt, compare timestamp and text
//  - DMs are encrypted to the recipient, so they are matched by the one-byte
//    source/destination hashes and timing, and not credited when ambiguous

export const MAX_RELAYS = 16;
export const MAX_ECHO_LAG_MS = 45000;
export const AMBIGUOUS_GAP_MS = 8000;
export const PAYLOAD_TXT_MSG = 0x02, PAYLOAD_GRP_TXT = 0x05;

const hexOf = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const fromHex = (s) => Uint8Array.from(s.match(/../g), (h) => parseInt(h, 16));

// A raw packet: header, [4 transport bytes], path_len, path, payload.
export function parseRaw(raw) {
  if (raw.length < 2) return null;
  const header = raw[0];
  const route = header & 3;
  let i = 1;
  if (route === 0 || route === 3) i += 4;   // transport codes
  if (i >= raw.length) return null;
  const pathLen = raw[i++];
  const width = ((pathLen >> 6) & 3) + 1;
  const hops = pathLen & 0x3f;
  if (i + hops * width > raw.length) return null;
  const path = [];
  for (let h = 0; h < hops; h++) path.push(hexOf(raw.subarray(i + h * width, i + (h + 1) * width)));
  i += hops * width;
  return { route, flood: route === 0 || route === 1, type: (header >> 2) & 15, width, path, payload: raw.subarray(i) };
}

// One-byte channel id: SHA-256(secret)[0].
export async function channelHash(secretHex) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", fromHex(secretHex)));
  return d[0];
}

const keyCache = new Map();
async function keys(secretHex) {
  let k = keyCache.get(secretHex);
  if (!k) {
    const secret = fromHex(secretHex);
    const hmacKey = new Uint8Array(32);
    hmacKey.set(secret);
    k = {
      aes: await crypto.subtle.importKey("raw", secret, "AES-CBC", false, ["encrypt", "decrypt"]),
      hmac: await crypto.subtle.importKey("raw", hmacKey, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]),
    };
    keyCache.set(secretHex, k);
  }
  return k;
}

// AES-128-ECB decryption of one block with Web Crypto, which has no ECB:
// append the block E(pad ^ C), so CBC decryption with a zero IV yields
// D(C) followed by a valid full padding block that Web Crypto strips.
async function ecbDecryptBlock(aes, c) {
  const pad = new Uint8Array(16).fill(16);
  const x = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv: c }, aes, pad)).subarray(0, 16);
  const both = new Uint8Array(32);
  both.set(c);
  both.set(x, 16);
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CBC", iv: new Uint8Array(16) }, aes, both));
}

// A GRP_TXT payload after the channel-hash byte ([mac x2][ciphertext]):
// { ts, text } ("Sender: body"), or null when the MAC doesn't match.
export async function decryptGroup(secretHex, enc) {
  if (enc.length <= 2 || (enc.length - 2) % 16 !== 0) return null;
  const k = await keys(secretHex);
  const cipher = enc.subarray(2);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k.hmac, cipher));
  if (mac[0] !== enc[0] || mac[1] !== enc[1]) return null;
  const blocks = [];
  for (let o = 0; o < cipher.length; o += 16) blocks.push(ecbDecryptBlock(k.aes, cipher.slice(o, o + 16)));
  const plain = new Uint8Array(cipher.length);
  (await Promise.all(blocks)).forEach((b, n) => plain.set(b, n * 16));
  if ((plain[4] >> 2) !== 0) return null;   // not plain text
  const ts = (plain[0] | (plain[1] << 8) | (plain[2] << 16) | (plain[3] << 24)) >>> 0;
  let end = plain.indexOf(0, 5);
  if (end < 0) end = plain.length;
  return { ts, text: new TextDecoder().decode(plain.subarray(5, end)) };
}

// Which recent DM (newest first: { msg, pubKey, at }) a heard repeat with
// this destination hash belongs to, or null if none or ambiguous.
export function creditDirect(sent, destHash, now) {
  const prefix = destHash.toString(16).padStart(2, "0");
  const plausible = sent
    .filter((s) => s.pubKey.startsWith(prefix) && now >= s.at && now - s.at <= MAX_ECHO_LAG_MS)
    .sort((a, b) => b.at - a.at);
  if (!plausible.length) return null;
  if (plausible[1] && plausible[0].at - plausible[1].at <= AMBIGUOUS_GAP_MS) return null;
  return plausible[0];
}

// The relays a heard copy shows: on a flood packet the path lists every
// node that carried it. A direct packet's path shrinks as it travels, so
// the node that just sent it is the hop before what's left of the route.
export function relaysOf(pkt, outPath) {
  if (pkt.flood) return pkt.path;
  if (!outPath || !outPath.length) return [];
  const idx = outPath.length - pkt.path.length - 1;
  return idx >= 0 ? [outPath[idx]] : [];
}

// Union in first-seen order, capped.
export function mergeRelays(known, fresh) {
  const out = [...(known || [])];
  let changed = false;
  for (const h of fresh) {
    if (out.length >= MAX_RELAYS) break;
    if (!out.includes(h)) { out.push(h); changed = true; }
  }
  return changed ? out : null;
}
