# Web chat

[`chat.html`](https://thatsfguy.github.io/meshcore-extras/chat.html) is a
chat client that runs in the browser and talks to a MeshCore companion radio:
stock companion firmware or a K.I.S.S. Messenger. It needs desktop Chrome or
Edge (Windows, Mac, Linux or ChromeOS) and nothing to install.

## Connecting

- **USB:** for USB companion firmware (and the K.I.S.S. Messenger). Pick the
  radio's serial port.
- **Bluetooth:** for BLE companion firmware. Pick the radio from the list.
  nRF52 radios ask for their PIN the first time.

Only one app can use the radio at a time: close the phone app's connection
first.

**Reconnecting.** The page remembers the last radio. After a refresh it
reconnects to a USB radio by itself, and when a USB radio is unplugged and
plugged back in (or reboots) it reconnects as soon as the port is back.
A dropped Bluetooth link is retried for a few minutes. After a refresh,
Bluetooth needs a click on **Bluetooth** again, unless the browser supports
reconnecting to known devices. **⋯ → Disconnect** stops all of this until
you connect again.

While a radio is connected, leaving or reloading the page (a stray click on a
link, closing the tab) asks first, since it drops the link.

**What's kept in the browser** (per radio, so two radios never mix):
messages with their reactions, delivery state and heard repeats; contacts,
repeaters, rooms and channels as last read from the radio; room sign-ins;
unread markers, mutes and sound settings; and the tab and conversation you
had open. All of it is readable with no radio connected. The page asks the
browser to keep this data rather than clear it to save space. Clearing the
site's data in the browser deletes it.

**Backup and restore** (⋯ menu, with or without a radio connected) moves all
of it to another browser or computer. **Download backup** saves one `.json`
file with everything above, for every radio used in this browser, plus the
neighbour tables. It includes saved passwords and private channel keys, so
keep it safe. **Restore** shows what a file holds before writing anything,
then adds its messages and neighbour tables to what's already here (a message
already present isn't added twice; of two copies of a table, the newer is
kept). Its settings, contacts, sign-ins and mutes replace this browser's.
The page reloads afterwards.

## What it does

- Channels and direct messages from the radio's contacts, with unread counts.
  DMs show *delivered* when the recipient's ACK arrives and are retried up to
  three times (same timestamp, so the recipient drops duplicates). A failed DM
  has a *retry* link.
- **Reactions:** hover a message (tap it on a narrow screen) for 👍 ❤️ 😂, or
  **+** for the full list. Sent as `r:HHHH:II`, as the phone app does.
  MeshCore One's reactions are shown too. A reaction whose message isn't in
  this browser's history shows as "Bob reacted 👍".
- **Replies:** ↩ quotes the message (`> Sender: first 40 characters`, then a
  newline). Click a quote to jump to the message it answers.
- **Mentions:** type `@` for names heard on the channel and contacts, or use
  **@** on a message. Sent as `@[Name]`. Messages that mention you are
  highlighted and get an **@** badge.
- **Heard repeats:** your sent messages show **↻ N**, the number of nodes
  this radio heard re-broadcasting them. Hover it for their names. This uses
  the radio's log of every packet it receives. Channel posts are matched
  exactly (decrypted and compared). DMs are matched by their one-byte
  addresses and timing, and not counted when two sends to the same contact
  are too close to tell apart. No badge means no repeat was *heard*, not
  that none happened: a node that relayed it away from you can't be heard.
- The byte counter appears near the limit: a channel post also carries
  "your name: ", and a reply's quote counts too.

## Channels

**Manage** (next to Channels in the sidebar, or **⋯ → Channels…**) lists the
radio's channel slots and what kind each is, decided by its key (the name is
only a label):

- **Hashtag:** type a name like `#bayarea`. The key is made from the name,
  so everyone who types it joins the same channel, and anyone can read it.
  Names are lowercase a–z, 0–9 and hyphens.
- **New private:** a fresh random key. Its share link and key are shown
  straight away to pass on.
- **Join private:** paste the key (32 hex characters or base64) or a share
  link (`meshcore://channel/add?name=…&secret=…`, the phone app's format).
  The name comes from the link.
- **Public:** offered when the radio doesn't have it.

Each channel can be renamed, shared (link and key, with a warning: whoever
has them can read everything on the channel, past messages too) or removed.
Messages are kept by channel key, so a channel removed and added again gets
its history back. Channels are obfuscated, not secure.

## Room servers

Rooms are listed under **Rooms** in Chats. A room only accepts posts from, and
sends new posts to, people who have signed in, so open it and click **Sign
in**. Many rooms keep the default password, "hello". Tick **Remember** to sign
in automatically whenever you open the room. Posts show who wrote them.
Reactions aren't offered in rooms. A read-only (guest) sign-in receives posts,
but the room won't accept yours. **Sign out** in the room's header ends the
session.

## Nodes and map

- **Nodes** lists everything the radio knows: contacts, repeaters, rooms and
  sensors, with filters, hop counts and when your radio last heard each one
  (by your radio's clock: the date inside an advert is the node's own clock,
  which can be years off; a node's page shows how far off it is). Click one
  for its route (with repeater names), location, distance from your radio
  and key, and **Message** for contacts. Repeaters can be signed in
  to for neighbours, link quality and the command line (below).
- **Contact links:** a `meshcore://contact/add?…` link in a message is
  clickable, and **Add contact…** in the menu takes a pasted one. Either way
  you see the name, type and key first, and nothing is added until you click
  **Add to radio**. A contact card isn't signed, so it's only as trustworthy
  as whoever sent it; a signed advert link (`meshcore://<hex>`, from MeshCore
  Open) is checked against its signature. Channel links open the channel
  form instead. **Share** on a node's page, and **Share my contact** in Radio
  settings, copy a link the MeshCore apps can add.
- **Delete…** on a node's page removes it from the radio's contacts. With
  automatic adding on (Radio settings), it comes back the next time the
  radio hears its advert. Its chat history, saved password and mutes stay in
  the browser, so they're there again if it's re-added.
- **Map** shows every node that shares a location, coloured by type, and
  your radio if it has a location set. It uses Leaflet and OpenStreetMap
  tiles, loaded only when you open the map.

## Repeaters: sign-in, neighbours, link quality, command line

Open a repeater from **Nodes**.

- **Sign in…** with the admin password opens the **command line**: type a
  command (`ver`, `clock`, `neighbors`, `get name`, …) and the repeater's
  reply appears below it. A blank or guest password signs in read-only: no
  command line, but enough for neighbours. A repeater says nothing when it
  refuses a password, so a wrong one looks like no reply.
  MeshCore uses only the first 15 characters of a password, so a longer one
  works: paste it whole and only its first 15 are sent.
- **Fetch neighbours** reads the repeater's table of other repeaters it hears
  directly, with the SNR it hears them at (signing in first with the saved
  password, or a blank one). Each row shows **both directions** of the link:
  how this repeater hears the neighbour, and how the neighbour hears this
  repeater. The second one comes from the neighbour's own table, so it shows
  once that has been fetched too (there's a **Fetch** button on the row).
- A table comes in pages of 14 (4-byte key prefixes), fetched one after
  another with progress on the button. Each page waits for the time the
  radio estimates, then asks again with a longer wait, then by flood; an
  answer to an earlier ask still counts. If a later page never arrives,
  the pages already received are kept ("12 of 30").
- A sign-in answer that arrives after the page gave up still signs you in,
  and the fetch it was for carries on by itself.
- Quality bands follow LoRa's limits: Strong (≥ 5 dB), Good (≥ 0), Fair
  (≥ −7), Weak (≥ −15), Marginal (below).
- The **Map** draws a line between repeaters for each link: solid and
  coloured by the weaker direction when both directions are known, dashed
  when only one is. Hover a line for both readings. Untick **Links** to hide
  them.

Neighbour tables are kept in the browser (for every radio, since they're
facts about the mesh), stamped with when they were fetched, and replaced
when fetched again. A table lists repeaters only, by key prefix, as the
repeater reports it. The command-line history is kept per repeater.

## Links heard passively

Without signing in to anything, the page learns from every packet the radio
receives (the radio reports each one, duplicates included, with its SNR and
the path of repeaters it took):

- **This radio's links.** "This radio hears X": the last hop of each packet,
  or a node heard at zero hops, with the average, range and latest SNR.
  "X hears this radio": X was seen re-broadcasting one of your own messages
  or adverts. That direction has no SNR, only how often and how recently.
- **Seen in paths.** Each pair of neighbouring hops in a flooded packet means
  the second node heard the first. Seen both ways, the link works both ways.
  Adverts add their sender to the first hop.

Both show on each node's details page under **Heard passively**, and the
node list shows "you hear it" with the SNR. The **Map** has three line
layers: **This radio** (coloured by how your radio hears each node, dotted
until it's been seen repeating you), **Paths** (grey, dashed when seen only
one way) and **Tables** (from fetched neighbour tables). Hops are 1 to 3 byte
key hashes, so a hop is placed only where exactly one known repeater
matches it. Your sends add more evidence: a flood advert (⋯ menu) is a quick
way to see which repeaters hear you. Kept per radio for 14 days.

## Radio settings

**⋯ → Radio settings…** shows the connected radio's board, firmware and key,
and changes:

- **Name.**
- **Path hash size:** 1, 2 or 3 bytes of each repeater's key per hop in the
  packets this radio floods. The mesh should agree on it: a mismatch is the
  first thing to check when routes look right but nothing arrives. Needs
  companion firmware with protocol 10 or newer.
- **Radio:** a regional preset or frequency, bandwidth, spreading factor and
  coding rate, plus transmit power. Applies straight away; nodes on other
  settings stop hearing it.
- **Location:** set it by hand or from this computer, and choose whether
  adverts include it.
- **Contacts:** whether heard nodes are added automatically.
- **Reboot:** the page reconnects afterwards.

Each change sends the radio's other current values back with it, so nothing
else is reset.

Changing the hash size only affects packets this radio floods from then on.
Routes already stored keep the size they were learned with, so the page
offers to reset them, and each is relearned with the new size on its next
send. Packets from other nodes use their own setting. A node's page also has
**Reset route**.

**Flood fallback** (Delivery, on by default): when a route goes quiet, the
page forgets it so the radio floods, and the reply teaches the radio a new
route. A DM's last try floods if the first two went over a stored route; a
sign-in with no answer is asked once more by flood, and a neighbour request
is asked again over the route (with a longer wait) and then by flood.
A CLI command with no reply isn't resent (commands aren't acknowledged, and
one could run twice): the route is reset and the console says to send it
again.

## Sounds, notifications and muting

**⋯ → Sounds and notifications** sets a sound (or none) for direct messages,
channel messages, mentions of you and reactions to your messages, the volume,
and desktop notifications. Nothing plays for the conversation you're looking
at.

- **Mute a channel or chat:** the bell in its header. Its unread badge turns
  grey. Mentions of you still alert unless you turn that off.
- **Mute a person:** 🔕 on one of their channel messages, or add their name in
  the settings. They stay silent in every channel.

Muting only silences alerts: messages still arrive. Names on the mesh are not
authenticated, so muting by name mutes anyone using that name. The settings
list everything that's muted, with Unmute buttons.
