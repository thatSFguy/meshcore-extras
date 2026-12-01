// Message conventions MeshCore clients carry in plain text. MeshCore has no
// reaction, reply or mention field, so these are agreed text shapes; the
// rules here match the phone app (shared/.../protocol/Reactions.kt,
// MeshCoreOneReactions.kt, ReactionRouting.kt, Quoting.kt and
// presentation/Mentions.kt) and the K.I.S.S. UIs (ui-kiss/KissText.h).
//
//  - Reactions:  r:HHHH:II  (MeshCore Open's; what we send)
//                <emoji>@[author]\n<8 Crockford>  or  @[author]<emoji>\n...
//                (MeshCore One's; read only)
//  - Replies:    "> Sender: quote" lines, then a newline and the reply
//  - Mentions:   @[Name]

// ---------------------------------------------------------------- emoji

// Reactions.ALL in wire-index order: quick, smileys, gestures, hearts,
// objects. Positional: only ever append.
const QUICK = ["👍", "❤️", "😂", "🎉", "👏", "🔥"];
const SMILEYS = [
  "😀", "😃", "😄", "😁", "😅", "😂", "🤣", "😊", "😇", "🙂", "🙃", "😉", "😌", "😍", "🥰", "😘",
  "😗", "😙", "😚", "😋", "😛", "😝", "😜", "🤪", "🤨", "🧐", "🤓", "😎", "🥸", "🤩", "🥳", "😏",
  "😒", "😞", "😔", "😟", "😕", "🙁", "😣", "😖", "😫", "😩", "🥺", "😢", "😭", "😤", "😠", "😡",
  "🤬", "🤯", "😳", "🥵", "🥶", "😱", "😨", "😰", "😥", "😓", "🤗", "🤔", "🤭", "🤫", "🤥", "😶",
];
const GESTURES = [
  "👍", "👎", "👊", "✊", "🤛", "🤜", "🤞", "✌️", "🤟", "🤘", "👌", "🤌", "🤏", "👈", "👉", "👆",
  "👇", "☝️", "👋", "🤚", "🖐️", "✋", "🖖", "👏", "🙌", "👐", "🤲", "🤝", "🙏", "✍️", "💅", "🤳",
  "💪",
];
const HEARTS = [
  "❤️", "🧡", "💛", "💚", "💙", "💜", "🖤", "🤍", "🤎", "💔", "❤️‍🔥", "❤️‍🩹", "💕", "💞", "💓", "💗",
  "💖", "💘", "💝", "💟", "💌", "💢", "💥", "💫", "💦", "💨", "🕳️", "💬", "👁️‍🗨️", "🗨️", "🗯️", "💭",
];
const OBJECTS = [
  "🎉", "🎊", "🎈", "🎁", "🎀", "🪅", "🪆", "🏆", "🥇", "🥈", "🥉", "⚽", "⚾", "🥎", "🏀", "🏐",
  "🏈", "🏉", "🎾", "🥏", "🎳", "🏏", "🏑", "🏒", "🥍", "🏓", "🏸", "🥊", "🥋", "🥅", "⛳", "🔥",
  "⭐", "🌟", "✨", "⚡", "💡", "🔦", "🏮", "🪔", "📱", "💻", "⌚", "📷", "📺", "📻", "🎵", "🎶",
  "🚀",
];
export const EMOJI = [...QUICK, ...SMILEYS, ...GESTURES, ...HEARTS, ...OBJECTS];
export const EMOJI_GROUPS = [
  ["Quick", QUICK], ["Smileys", SMILEYS], ["Gestures", GESTURES], ["Hearts", HEARTS], ["Objects", OBJECTS],
];

const stripVs = (s) => s.replace(/️/g, "");

// ---------------------------------------------------------------- reactions

// Dart's String.hashCode (Jenkins one-at-a-time over UTF-16 code units),
// which MeshCore Open's reaction target id is built from.
function dartHash(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = (h + s.charCodeAt(i)) >>> 0;
    h = (h + (h << 10)) >>> 0;
    h = (h ^ (h >>> 6)) >>> 0;
  }
  h = (h + (h << 3)) >>> 0;
  h = (h ^ (h >>> 11)) >>> 0;
  h = (h + (h << 15)) >>> 0;
  return h === 0 ? 1 : h;
}

// The 4-hex target id of a message: "$timestamp$sender$first5" on channels,
// "$timestamp$first5" in DMs. text is the body without "Sender: ".
export function targetHash(ts, sender, text) {
  const first5 = text.length >= 5 ? text.substring(0, 5) : text;
  const input = sender != null ? `${ts}${sender}${first5}` : `${ts}${first5}`;
  return (dartHash(input) & 0xffff).toString(16).padStart(4, "0");
}

export function encodeReaction(hash, emoji) {
  const i = EMOJI.indexOf(emoji);
  if (i < 0) return null;
  return `r:${hash}:${i.toString(16).padStart(2, "0")}`;
}

const CROCKFORD = "0123456789abcdefghjkmnpqrstvwxyz";

// A reaction, or null: { one: false, hash, emoji } for r:HHHH:II, or
// { one: true, hash8, emoji, author } for MeshCore One's. As strict as the
// app: a false match would hide something somebody typed.
export function parseReaction(text) {
  const t = text.trim();
  const m = /^r:([0-9a-f]{4}):([0-9a-f]{2})$/.exec(t);
  if (m) {
    const emoji = EMOJI[parseInt(m[2], 16)];
    return emoji ? { one: false, hash: m[1], emoji } : null;
  }
  const nl = t.indexOf("\n");
  if (nl <= 0) return null;
  let h = t.substring(nl + 1).replace(/^[ \t\r]+/, "");
  if (h.length !== 8) return null;
  let hash8 = "";
  for (let c of h.toLowerCase()) {
    if (c === "o") c = "0";
    if (c === "i" || c === "l") c = "1";
    if (!CROCKFORD.includes(c)) return null;
    hash8 += c;
  }
  let e = t.substring(0, nl).replace(/[ \t\r]+$/, "");
  let author = "";
  if (e.startsWith("@[")) {
    // 1.4.1+: @[author]<emoji>; the emoji has no ']', so the last one ends the name
    const close = e.lastIndexOf("]");
    if (close < 2) return null;
    author = e.substring(2, close);
    e = e.substring(close + 1).trimStart();
  } else {
    const at = e.indexOf("@[");
    if (at > 0) {
      if (!e.endsWith("]")) return null;
      author = e.substring(at + 2, e.length - 1);
      e = e.substring(0, at).trimEnd();
    }
  }
  if (author && (!author.trim() || author.length > 31)) return null;
  if (!e || e.length > 16 || /[\sA-Za-z0-9]/.test(e)) return null;   // typed words, not an emoji
  return { one: true, hash8, emoji: e, author };
}

// MeshCore One's id: SHA-256(text + little-endian timestamp), first 5
// bytes as Crockford Base32.
async function oneHash(ts, text) {
  const t = new TextEncoder().encode(text);
  const buf = new Uint8Array(t.length + 4);
  buf.set(t);
  new DataView(buf.buffer).setUint32(t.length, ts >>> 0, true);
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
  let v = 0n;
  for (let i = 0; i < 5; i++) v = (v << 8n) | BigInt(d[i]);
  let out = "";
  for (let i = 0; i < 8; i++) out += CROCKFORD[Number((v >> BigInt(35 - 5 * i)) & 31n)];
  return out;
}

// The message a reaction points at, from candidates newest first
// ({ ts, sender, text }; sender is null in DMs). The newest match wins:
// 16 bits can collide and the wire gives no tiebreak.
export async function findReactionTarget(r, candidates, isChannel) {
  for (const c of candidates) {
    if (!c.ts) continue;
    if (!r.one) {
      if (targetHash(c.ts, isChannel ? (c.sender || "") : null, c.text) === r.hash) return c;
    } else {
      if (isChannel && r.author && c.sender && c.sender.toLowerCase() !== r.author.toLowerCase()) continue;
      if ((await oneHash(c.ts, c.text)) === r.hash8) return c;
    }
  }
  return null;
}

export const sameEmoji = (a, b) => stripVs(a) === stripVs(b);

// ---------------------------------------------------------------- replies

export const QUOTE_MAX_CHARS = 40;

// [quote or null, body]. Only the leading run of "> " lines is a quote.
export function splitQuote(text) {
  if (!text.startsWith(">")) return [null, text];
  const lines = text.split("\n");
  let n = 0;
  while (n < lines.length && lines[n].startsWith(">")) n++;
  const quote = lines.slice(0, n).map((l) => l.substring(1).trim()).join("\n");
  const body = lines.slice(n).join("\n").replace(/^\n+/, "");
  return [quote, body];
}

export function oneLine(text, max) {
  const flat = text.replace(/\n/g, " ").trim();
  return flat.length > max ? flat.substring(0, max).trimEnd() + "…" : flat;
}

// What a reply to a message starts with: "> Sender: snippet\n".
export function quotePrefix(sender, text) {
  const [q, body] = splitQuote(text);
  const words = body.trim() ? body : (q ?? text);
  return `> ${sender ? sender + ": " : ""}${oneLine(words, QUOTE_MAX_CHARS)}\n`;
}

// One line for previews: a reply's own words, not its quote.
export function previewBody(text) {
  const [q, body] = splitQuote(text);
  return body.trim() ? body : (q ?? text);
}

// ---------------------------------------------------------------- mentions

const MAX_NAME = 32;

export const canMention = (name) => !!name && !!name.trim() && !/[[\]]/.test(name);
export const mentionWire = (name) => `@[${name}]`;

// [{ start, end, name }] for every @[Name]; the name runs to the first ']'.
export function mentionSpans(text) {
  const out = [];
  let i = 0;
  for (;;) {
    const at = text.indexOf("@[", i);
    if (at < 0) break;
    const close = text.indexOf("]", at + 2);
    if (close < 0) break;
    const name = text.substring(at + 2, close);
    if (!name.trim()) { i = at + 2; continue; }
    out.push({ start: at, end: close + 1, name });
    i = close + 1;
  }
  return out;
}

export function tagsMe(text, me) {
  const m = me?.trim().toLowerCase();
  return !!m && mentionSpans(text).some((s) => s.name.trim().toLowerCase() === m);
}

// What is being typed after an '@' at the caret, or null.
export function activeQuery(text, cursor) {
  if (cursor < 0 || cursor > text.length) return null;
  const at = text.lastIndexOf("@", Math.max(cursor - 1, 0));
  if (at < 0 || at >= cursor) return null;
  const before = at > 0 ? text[at - 1] : "";
  if (before && /[\p{L}\p{N}.]/u.test(before)) return null;   // an address, not a tag
  let body = text.substring(at + 1, cursor);
  if (body.includes("\n") || body.length > MAX_NAME) return null;
  if (body.startsWith("[")) {
    if (body.includes("]")) return null;   // a finished mention
    body = body.substring(1);
  }
  return body;
}

// Names matching query: prefix matches first, then substring.
export function mentionCandidates(query, names, limit = 6) {
  const q = query.trim().toLowerCase();
  const seen = new Set();
  const usable = [];
  for (const n of names) {
    const t = n.trim();
    if (!canMention(t) || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    usable.push(t);
  }
  if (!q) return usable.slice(0, limit);
  const pre = usable.filter((n) => n.toLowerCase().startsWith(q));
  const mid = usable.filter((n) => !n.toLowerCase().startsWith(q) && n.toLowerCase().includes(q));
  return [...pre, ...mid].slice(0, limit);
}

// Replace the query at the caret with "@[Name] ". Returns { text, cursor }.
export function completeMention(text, cursor, name) {
  if (activeQuery(text, cursor) == null || !canMention(name.trim())) return { text, cursor };
  const at = text.lastIndexOf("@", Math.max(cursor - 1, 0));
  const ins = mentionWire(name.trim()) + " ";
  return { text: text.substring(0, at) + ins + text.substring(cursor), cursor: at + ins.length };
}

// ---------------------------------------------------------------- budget

const MAX_TEXT = 160, MAX_FRAME = 172;

// Bytes a message may hold (the phone app's ComposerBudget): a channel post
// also carries "<name>: ".
export function textBudget(isChannel, selfName) {
  if (!isChannel) return Math.min(MAX_FRAME - 16, MAX_TEXT);
  const nameLen = Math.min(new TextEncoder().encode(selfName || "").length, MAX_NAME - 1);
  return Math.max(0, Math.min(MAX_TEXT - (nameLen + 2), MAX_FRAME - 10));
}

export const utf8Len = (s) => new TextEncoder().encode(s).length;
