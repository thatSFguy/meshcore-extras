// Repeater neighbour tables (REQ_TYPE_GET_NEIGHBOURS) and the links they
// describe, after the phone app's Neighbours.kt and NeighbourLinks.kt.
//
// A repeater records other REPEATERS it heard at zero hops, with the SNR it
// heard their advert at. So repeater A's row for B is the B -> A direction.
// The A -> B direction is in B's own table, so a link is known both ways only
// when both tables have been fetched. Rows are key prefixes (not identities)
// and are hearsay: what the repeater says it hears.

// 4-byte prefixes fit 14 rows in a reply (6 bytes fit 11), so a typical
// table takes fewer round trips; 4 bytes still tell nodes apart.
export const PREFIX_BYTES = 4;
const RESULTS_BUFFER = 130;   // the firmware's results_buffer
export const PER_PAGE = Math.floor(RESULTS_BUFFER / (PREFIX_BYTES + 5));
export const ORDER_NEWEST = 0;

const hexOf = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

// The 11-byte request; the firmware reads all of it.
export function requestPayload(offset = 0, count = PER_PAGE) {
  const p = new Uint8Array(11);
  p[0] = 0x06;            // REQ_TYPE_GET_NEIGHBOURS
  p[1] = 0;               // request version
  p[2] = count;
  p[3] = offset & 255;
  p[4] = offset >> 8;
  p[5] = ORDER_NEWEST;
  p[6] = PREFIX_BYTES;
  crypto.getRandomValues(p.subarray(7, 11));   // packet-hash uniqueness
  return p;
}

// Reply body: u16 total, u16 count, count x { prefix | u32 secs ago | i8 snr/4 }
export function parseReply(body) {
  if (body.length < 4) return null;
  const dv = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const total = dv.getUint16(0, true), count = dv.getUint16(2, true);
  const size = PREFIX_BYTES + 5;
  if (count > 512 || body.length < 4 + count * size) return null;
  const entries = [];
  for (let i = 0, o = 4; i < count; i++, o += size) {
    entries.push({
      prefix: hexOf(body.subarray(o, o + PREFIX_BYTES)),
      ago: dv.getUint32(o + PREFIX_BYTES, true),
      snr: dv.getInt8(o + PREFIX_BYTES + 4) / 4,
    });
  }
  return { total, entries };
}

// SNR bands (LoRa decodes well below the noise floor)
export const QUALITY = [
  { min: 5, label: "Strong", color: "#2e7d32" },
  { min: 0, label: "Good", color: "#7cb342" },
  { min: -7, label: "Fair", color: "#f9a825" },
  { min: -15, label: "Weak", color: "#ef6c00" },
  { min: -Infinity, label: "Marginal", color: "#c62828" },
];
export const quality = (snr) => QUALITY.find((q) => snr >= q.min);
export const snrText = (snr) => `${snr > 0 ? "+" : ""}${snr.toFixed(1)} dB`;

// How long ago, now: the node's elapsed count plus our time since collecting.
export const agoNow = (entry, table, now = Date.now()) => entry.ago + Math.max(0, now - table.at) / 1000;

// The nodes a prefix could be; a link is drawn only for exactly one.
export const resolve = (prefix, nodes) => nodes.filter((n) => n.pubKey.startsWith(prefix));

// Every pair of known nodes with at least one direction measured.
// tables: { pubKey: { at, total, entries } }. Returns
// [{ a, b, ab, ba }] where ab = how b hears a ({ snr, ago } or null).
export function links(tables, nodes, now = Date.now()) {
  const byKey = new Map(nodes.map((n) => [n.pubKey, n]));
  const out = new Map();
  for (const [hearerKey, t] of Object.entries(tables)) {
    const hearer = byKey.get(hearerKey);
    if (!hearer) continue;
    for (const e of t.entries) {
      const m = resolve(e.prefix, nodes);
      if (m.length !== 1 || m[0].pubKey === hearerKey) continue;
      const heard = m[0];
      // heard -> hearer, measured by hearer
      const [a, b] = heard.pubKey < hearerKey ? [heard, hearer] : [hearer, heard];
      const id = a.pubKey + b.pubKey;
      let l = out.get(id);
      if (!l) out.set(id, (l = { a, b, ab: null, ba: null }));
      const r = { snr: e.snr, ago: agoNow(e, t, now) };
      if (heard === a) l.ab = r; else l.ba = r;
    }
  }
  return [...out.values()];
}

// The weaker known direction decides a link's colour.
export function linkQuality(l) {
  const s = [l.ab, l.ba].filter(Boolean).map((x) => x.snr);
  return quality(Math.min(...s));
}
