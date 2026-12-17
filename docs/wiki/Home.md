# CollabFM Wiki

Detailed guides beyond the [main README](https://github.com/AlecMcCutcheon/collabfm-radio). The README covers Docker deploy, ports, and reverse proxies; this wiki focuses on **finding things in the UI** and **integrating external services**.

## Guides

| Guide | What it covers |
|-------|----------------|
| [Navigating the UI](./Navigating-the-UI.md) | Chat, admin entry, mobile vs desktop, main radio screen |
| [Account Security & Studio](./Account-Security-and-Studio.md) | Listener/Broadcaster Studio, hybrid SSO+password, forced password change, temporary passwords, 2FA, share links |
| [Broadcasting & Stage](./Broadcasting-and-Stage.md) | Go live, extension pairing, promote a DJ, media controls |
| [Broadcaster Extension](./Broadcaster-Extension.md) | Extension layout, site adapters, contributing new sources |
| [Chat & Party Effects](./Chat-and-Party-Effects.md) | Live chat, GIFs, synced party effects, hearts, hotkeys |
| [Admin Panel](./Admin-Panel.md) | All admin tabs (users, gated registration, SSO, security, system) |
| [Content Policy](./Content-Policy.md) | Broadcast allowlists, metadata-based filtering, and responsible use |
| [API Access & Security](./API-Access-and-Security.md) | Which endpoints are public vs login/share-token |
| [Discord Voice Bot Setup](./Discord-Voice-Bot-Setup.md) | Discord Developer Portal → CollabFM Admin |
| [Fluxer Voice Bot Setup](./Fluxer-Voice-Bot-Setup.md) | Fluxer bot token → CollabFM Admin (runs alongside Discord) |
| [Authentik SSO Setup](./Authentik-SSO-Setup.md) | OpenID Connect app for CollabFM login |

## Quick paths

**Check for container updates (admin)**  
**Admin settings** → **System** tab → **Container updates** → enable notifications and pick `latest` or `develop`

**Admin settings (desktop)**  
Bottom-right **message icon** (Open chat) → **Live Chat** header → **gear icon** → **Admin settings**

**Admin settings (mobile)**  
Bottom nav **Chat** → chat header **gear** → **Admin settings**

**Listener Studio (desktop)**  
Top-right **profile icon** → Studio (all signed-in users)

**Listener Studio (mobile)**  
Bottom nav **Studio**

**Broadcaster Studio**  
Same Studio page — broadcasters and admins also see extension pairing and go-live tools

**Account security & 2FA**  
Studio → **Account security** — see [Account Security & Studio](./Account-Security-and-Studio.md)

**Temporary password after SSO (hybrid users)**  
`/login/temp-password` — shown when SSO verified identity but an admin temporary password is still required

**Gated registration (admin)**  
**Admin settings** → **Users** → enable gate, edit **Registration form**, manage **Request queue**

**Admin Security tab (2FA policy, Turnstile, content policy)**  
**Admin settings** → **Security** tab

**Promote another DJ**  
Open **Stage** → click a host **avatar** → **Promote to DJ**

**Discord: shared main station**  
Voice channel → `/join` (starts on Main station — same as the website)

**Discord: one DJ only (personal feed)**  
After `/join` → `/station` or **Switch station** on the Now Playing message

**Fluxer voice bot**  
**Admin settings** → **Fluxer bot** → token, verify, start → `!join` / `!station` / `!heart` / `!leave` in chat

**Party effects (synced for everyone)**  
Right-click **radio background** → **Party time** menu

**React to someone**  
Right-click their **avatar** on **Stage** or in **Chat**

**Open live chat (desktop)**  
Bottom-right **message icon**

**Media controls (supported tabs)**  
Open **Stage** → click host **avatar** → green **music note** icon → Play / Pause / Previous / Next
