# Fluxer Voice Bot Setup

CollabFM can relay your live stream into **Fluxer** voice channels too. The Fluxer bot runs **inside the same voice-bot process as the Discord bot** (`relay-bot.js`) and mirrors its behaviour: main station / DJ station switch, live now-playing card, hearts, server whitelist, and Admin start/stop control. You can run Discord only, Fluxer only, or both at once.

---

## 1. Create a Fluxer bot and copy its token

1. Open your Fluxer instance (hosted: [fluxer.com](https://fluxer.com), or your self-hosted domain).
2. Open the bot / application settings for your instance and **create an application** (e.g. “CollabFM Radio”).
3. Add a **bot** to it, set its username, and **copy the bot token** — keep it private; the token is shown only once.

> Fluxer UI labels can change. You need a **bot token** from a bot application on the same instance where you will invite the bot.

---

## 2. Configure CollabFM Admin

1. Open **Admin settings** (chat → gear → **Admin settings**).
2. Go to the **Fluxer bot** tab.
3. Enable **Enable Fluxer bot**.
4. Paste the **Bot Token**.
5. Leave **Command prefix** as `!` (or pick another prefix; Fluxer has no slash commands yet).
6. Leave **Instance URL** empty for hosted `fluxer.com`. For self-hosted Fluxer, enter your instance origin (e.g. `https://fluxer.example.com`) — CollabFM reads `/.well-known/fluxer` to find the API.
7. Click **Save**.
8. Click **Verify token** — it should show the bot username if the token is valid.
9. Click **Start bot** (the backend also starts it automatically at boot when the token is saved, verified, and enabled).

If the Discord bot is already configured, it keeps running. Both bots live in the same voice-bot process, so **Start/Stop** controls that process for both.

---

## 3. Whitelist your Fluxer server

Still on the **Fluxer bot** tab, scroll to **Fluxer server whitelist**:

1. Copy your Fluxer **server (guild) ID** (enable developer mode on Fluxer → right-click the server → copy ID).
2. Enter the ID and an optional **Label**.
3. Click **Add**.

The bot refuses to join non-whitelisted Fluxer servers.

---

## 4. Invite the bot and use it

Invite your Fluxer bot to the whitelisted server with permission to view channels, send messages, react, and connect/speak in voice.

Then, in a text channel of that server, join a voice channel and use prefix commands:

| Command | What it does |
|---------|----------------|
| **`!join`** | Bot joins your voice channel on **Main station** (follows whoever is the live DJ on the website). |
| **`!station`** | Lists stations. **`!station <name or number>`** switches to a named station or a DJ currently on stage. |
| **`!heart`** | Hearts the current track (same as the website heart / Discord heart). |
| **`!leave`** | Bot leaves the voice channel and clears the session. |
| **`!help`** | Shows the command list. |

### Now Playing card

After `!join`, the bot posts (and keeps updating) a **Now Playing** card in the text channel:

- Album art, title, artist, show/station details
- Live progress and station name
- **React with ❤️** on the card to heart the current track (grants DJ XP + synced heart effect)
- The card updates as tracks and stage assignments change; station switching is done with `!station`

---

## Docker notes

- Both bot integrations run in the same voice-bot process (`relay-bot.js`).
- The voice-bot Docker image includes `ffmpeg`, which is required for Fluxer voice (audio is transcoded to WebM/Opus for LiveKit).
- After changing the Fluxer token in Admin in a split Docker setup, restart the `collabfm-voice` container.

---

## Troubleshooting

| Problem | Check |
|---------|--------|
| Verify fails | Token copied correctly, instance URL correct for self-hosted, bot not deleted |
| Bot won’t join | Fluxer server ID in the Fluxer whitelist; bot has Connect/Speak; bot logged in (Admin badge **Connected**) |
| `Fluxer voice unavailable` in logs | `@fluxerjs/voice` optional dependency missing in the voice-bot install; reinstall backend dependencies |
| No audio | Station is live; check Admin runtime badge and voice-bot logs |
| Card not updating | Bot needs Send Messages + React permissions in the text channel used for `!join` |
