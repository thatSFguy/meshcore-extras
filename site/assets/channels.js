// Channel rules, after the phone app (ChannelSetup.kt, ChannelKind.kt,
// ShareUri.kt). A channel IS its 16-byte key; the name is only this radio's
// label and never goes on air. So a channel's kind comes from its key:
//  - Public: the well-known key
//  - Hashtag: SHA-256("#name")[0..15], so anyone who types the name has it
//  - Private: anything else
// All three are obfuscated, not secure (AES-ECB, 2-byte MAC).

export const PUBLIC_SECRET = "8b3387e9c5cdea6ac9e5edbaa115cd72";
export const PUBLIC_NAME = "Public";
export const MAX_NAME_BYTES = 31;
const enc = new TextEncoder();
const hexOf = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const bytes = (s) => enc.encode(s).length;

export async function hashtagSecret(tag) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(tag)));
  return hexOf(d.subarray(0, 16));
}

export async function kindOf(name, secret) {
  if (secret === PUBLIC_SECRET) return "public";
  const tag = name.trim().replace(/^#/, "");
  if (tag) {
    for (const c of new Set([`#${tag}`, `#${tag.toLowerCase()}`])) if ((await hashtagSecret(c)) === secret) return "hashtag";
  }
  return "private";
}

export const KIND_TEXT = {
  public: "Public · anyone can read it",
  hashtag: "Hashtag · anyone who knows the name can read it",
  private: "Private · only people with the key, but not secure",
};

// "#name" for a hashtag channel, or an error message
export function hashtagName(input) {
  const tag = input.trim().replace(/^#/, "").toLowerCase();
  if (!tag) return { error: "Enter the channel's name." };
  if (!/^[a-z0-9-]+$/.test(tag)) return { error: "Hashtag names use only a–z, 0–9 and hyphens." };
  if (bytes(`#${tag}`) > MAX_NAME_BYTES) return { error: `Too long: at most ${MAX_NAME_BYTES - 1} characters.` };
  return { name: `#${tag}` };
}

export function privateName(input) {
  const name = input.trim().replace(/[\u0000-\u001f\u007f]/g, "");
  if (!name) return { error: "Enter a name." };
  if (name.startsWith("#")) return { error: "A name starting with # is for hashtag channels." };
  if (bytes(name) > MAX_NAME_BYTES) return { error: `Too long for the radio: at most ${MAX_NAME_BYTES} bytes.` };
  return { name };
}

export function randomSecret() {
  return hexOf(crypto.getRandomValues(new Uint8Array(16)));
}

// A key typed or pasted as 32 hex characters, base64, or a share link.
// Returns { secret, name? } or { error }.
export function parseKey(input) {
  const s = input.trim();
  if (!s) return { error: "Enter the secret key." };
  if (/^meshcore:\/\//i.test(s)) {
    const m = /^meshcore:\/\/channel\/add\?(.*)$/i.exec(s);
    if (!m) return { error: "That link isn't a channel link." };
    const q = new URLSearchParams(m[1]);
    const r = parseKey(q.get("secret") || q.get("channel_secret") || "");
    return r.error ? r : { ...r, name: q.get("name") || "" };
  }
  let secret = null;
  const hex = s.replace(/\s+/g, "");
  if (/^[0-9a-fA-F]{32}$/.test(hex)) secret = hex.toLowerCase();
  else {
    try {
      const b = Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
      if (b.length === 16) secret = hexOf(b);
    } catch {}
  }
  if (!secret) return { error: "The key is 32 hex characters (or 16 bytes of base64)." };
  if (/^0+$/.test(secret)) return { error: "A key can't be all zeros." };
  return { secret };
}

// The app's share link. Whoever has it can read the channel, past and future.
export const shareLink = (name, secret) =>
  `meshcore://channel/add?name=${encodeURIComponent(name)}&secret=${secret.toUpperCase()}`;
