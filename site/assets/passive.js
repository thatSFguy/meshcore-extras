// Link evidence from passive listening: the radio's RX log hands up every
// packet it demodulates (duplicates included), with SNR/RSSI and the path of
// repeater hashes the packet took. No sign-in, no transmissions.
//
//  - inbound: who this radio hears directly, and how well. The last hop of a
//    flooded packet is the node whose transmission we demodulated; a
//    zero-hop advert is its sender. Measured SNR.
//  - edges "a>b": b was seen re-broadcasting a's transmission, so b hears a.
//    From consecutive hops of flooded paths, from an advert's sender to its
//    first hop, and from us to the first hop of our own packets coming back.
//    No SNR (only the last hop is measured), just how often and how lately.
//
// Path hops are 1-3 byte key hashes, so a hop names a node only where
// exactly one known repeater matches it. Keys are stored as heard and
// resolved when shown.

export const PAYLOAD_ADVERT = 0x04;
const MAX_EDGES = 4000, MAX_INBOUND = 1000;
export const KEEP_MS = 14 * 86400000;

const hexOf = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

export function empty() { return { inbound: {}, edges: {} }; }

// Drops what's older than KEEP_MS and caps the sizes (oldest first).
export function prune(st, now = Date.now()) {
  for (const k of ["inbound", "edges"]) {
    let rows = Object.entries(st[k]).filter(([, v]) => now - v.lastAt <= KEEP_MS);
    const cap = k === "edges" ? MAX_EDGES : MAX_INBOUND;
    if (rows.length > cap) rows = rows.sort((a, b) => b[1].lastAt - a[1].lastAt).slice(0, cap);
    st[k] = Object.fromEntries(rows);
  }
  return st;
}

function addSnr(map, key, snr, rssi, now) {
  const s = map[key] ??= { n: 0, sum: 0, min: snr, max: snr, rssiSum: 0, last: snr, lastAt: now };
  s.n++;
  s.sum += snr;
  s.rssiSum += rssi;
  s.min = Math.min(s.min, snr);
  s.max = Math.max(s.max, snr);
  s.last = snr;
  s.lastAt = now;
}

export function addEdge(st, from, to, now = Date.now()) {
  if (!from || !to || from === to) return;
  const e = st.edges[`${from}>${to}`] ??= { n: 0, lastAt: now };
  e.n++;
  e.lastAt = now;
}

// One received packet (pkt from repeats.parseRaw). selfKey: our public key.
// Returns the advert sender's key when the packet is an advert.
export function observe(st, pkt, snr, rssi, selfKey, now = Date.now()) {
  if (!pkt.flood) return null;   // a direct packet's path is the route still to go
  let origin = null;
  if (pkt.type === PAYLOAD_ADVERT && pkt.payload.length >= 32) origin = hexOf(pkt.payload.subarray(0, 32));
  const path = pkt.path;
  if (!path.length) {
    // zero hops: we heard the sender itself
    if (origin && origin !== selfKey) addSnr(st.inbound, origin, snr, rssi, now);
    return origin;
  }
  addSnr(st.inbound, path[path.length - 1], snr, rssi, now);
  for (let i = 0; i + 1 < path.length; i++) addEdge(st, path[i], path[i + 1], now);
  if (origin) addEdge(st, origin, path[0], now);   // our own advert coming back counts too
  return origin;
}

// Our own packet seen coming back: its first hop heard us.
export function heardMe(st, selfKey, firstHop, now = Date.now()) {
  addEdge(st, selfKey, firstHop, now);
}

// ------------------------------------------------------------ resolving

// The node a key or hop hash names: an exact key, else the one repeater
// (or, failing that, the one node) it is a prefix of. null when unknown or
// ambiguous.
export function resolver(nodes, selfNode) {
  const cache = new Map();
  return (k) => {
    if (cache.has(k)) return cache.get(k);
    let r = null;
    if (selfNode && k === selfNode.pubKey) r = selfNode;   // full keys only: companions don't repeat
    else {
      const all = nodes.filter((n) => n.pubKey.startsWith(k));
      const reps = all.filter((n) => n.type === 2);
      r = reps.length === 1 ? reps[0] : reps.length === 0 && all.length === 1 ? all[0] : null;
    }
    cache.set(k, r);
    return r;
  };
}

// Inbound stats merged per resolved node: Map pubKey -> { n, avg, min, max, last, lastAt, rssi }
export function inboundByNode(st, resolve) {
  const out = new Map();
  for (const [k, s] of Object.entries(st.inbound)) {
    const n = resolve(k);
    if (!n) continue;
    const o = out.get(n.pubKey) ?? { n: 0, sum: 0, rssiSum: 0, min: Infinity, max: -Infinity, last: 0, lastAt: 0 };
    o.n += s.n; o.sum += s.sum; o.rssiSum += s.rssiSum;
    o.min = Math.min(o.min, s.min); o.max = Math.max(o.max, s.max);
    if (s.lastAt > o.lastAt) { o.lastAt = s.lastAt; o.last = s.last; }
    out.set(n.pubKey, o);
  }
  for (const o of out.values()) { o.avg = o.sum / o.n; o.rssi = o.rssiSum / o.n; }
  return out;
}

// Edges merged per resolved pair: [{ a, b, ab: {n,lastAt}|null, ba }] (a < b by key)
export function pairs(st, resolve) {
  const out = new Map();
  for (const [k, e] of Object.entries(st.edges)) {
    const [f, t] = k.split(">");
    const from = resolve(f), to = resolve(t);
    if (!from || !to || from === to) continue;
    const [a, b] = from.pubKey < to.pubKey ? [from, to] : [to, from];
    const id = a.pubKey + b.pubKey;
    const p = out.get(id) ?? { a, b, ab: null, ba: null };
    const dirKey = from === a ? "ab" : "ba";
    const d = p[dirKey] ?? { n: 0, lastAt: 0 };
    d.n += e.n;
    d.lastAt = Math.max(d.lastAt, e.lastAt);
    p[dirKey] = d;
    out.set(id, p);
  }
  return [...out.values()];
}

// Unresolved share, so the UI can say how much it couldn't place.
export function unresolvedCount(st, resolve) {
  let n = 0;
  for (const k of Object.keys(st.edges)) { const [f, t] = k.split(">"); if (!resolve(f) || !resolve(t)) n++; }
  return n;
}
