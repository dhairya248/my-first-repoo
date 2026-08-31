# Transcriber

A small, open-source, dependency-free web app that records lectures and
meetings on your phone and transcribes them as you go, using a transcription
API you configure yourself. It installs to your home screen like a native
app — no app store, no build step, no laptop required.

It's built as a **PWA (Progressive Web App)**, not a native Android/iOS app.
Read [Why a PWA, and its real limits](#why-a-pwa-and-its-real-limits) before
you rely on it for something important — there are a couple of things it
genuinely cannot do that are worth knowing up front.

---

## ⚠️ About the API key you shared

You pasted a live API key in our chat. Please treat that key as compromised —
**regenerate/rotate it in your provider's dashboard** before relying on this
app, and use the *new* key. Nothing in this project has the key hardcoded
anywhere: it's stored only in your phone's local browser storage, entered
through the Settings screen, which is the correct way to handle a secret in
a client-side, open-source app like this one. If the key ever got baked into
the source code instead, anyone who saw the (open-source) code would see it.

## ⚠️ About the endpoint

I don't know which provider this key belongs to (the prefix `sk-ai-v1-...`
didn't match a format I recognize), so the app defaults to the most common
transcription API shape — the OpenAI-style contract used by the official
Whisper API and mirrored by many gateways and self-hosted Whisper servers:

```
POST {base URL}
Headers: Authorization: Bearer <API key>
Body:    multipart/form-data — fields "file" (audio) and "model"
Response: JSON with a "text" field
```

If your provider's actual contract is different, everything is isolated in
one function — `transcribeChunk()` near the top of `app.js` — so it's a
small, contained edit.

---

## Requirements

A recent phone browser: **Chrome on Android** or **Safari 16.4+ on iOS**
(older Safari will still record and transcribe, it just won't keep the
screen awake automatically — see limitations below). No app store account
needed on either platform.

## Install on your phone — no laptop needed

You need somewhere to *host* the files, because phone browsers only allow
microphone access on real `https://` addresses (not local files). The
easiest free option is **GitHub Pages**, done entirely from your phone:

1. Open **github.com** in your phone's browser (or the GitHub app) and sign
   in / create a free account.
2. Tap **+ → New repository**. Name it e.g. `transcriber`, set it to
   **Public**, and create it.
3. In the new repo, use **Add file → Upload files** and upload every file
   from this project (`index.html`, `style.css`, `app.js`, `manifest.json`,
   `sw.js`, `LICENSE`, and the `icons` folder with both PNGs inside it).
   Commit the upload.
4. Go to the repo's **Settings → Pages**. Under "Build and deployment",
   set **Source: Deploy from a branch**, branch **main**, folder **/(root)**.
   Save.
5. Wait a minute, then open the URL GitHub shows you
   (`https://<your-username>.github.io/transcriber/`) in your phone browser.
6. Tap your browser's **Share/menu → Add to Home Screen**. It now opens
   full-screen like an installed app, with its own icon.
7. Open it, tap the ⚙️ settings icon, and fill in your **base URL**,
   **API key**, and **model name**. Save.

That's the whole install — everything above works from a phone browser,
including uploading files and enabling Pages.

## Using it

- Type a session name (optional — it defaults to the date/time), then tap
  the round button to start recording. Tap it again to stop.
- **Double-tap** the record button to pause/resume without ending the
  session.
- While recording, keep the app open and the screen on — the app requests a
  screen wake lock automatically, but see the limitations below.
- Text appears in "Live transcript" a few seconds behind your speech, as
  each short audio chunk comes back from the API.
- Every session is saved automatically to "Saved sessions" as you go — tap
  any saved session to view, download as `.txt`, or delete it.
- If a chunk fails to transcribe (bad connection, API error), its raw audio
  is kept in local storage rather than discarded, and you'll see a note on
  that session so you know something needs a retry.

## Why a PWA, and its real limits

A PWA was the only approach that met *all* of your constraints at once —
free, fully open source, cross-platform (Android **and** iOS), and
installable straight from a phone with no build tooling, code signing, or
laptop. The honest trade-off is what browsers restrict, compared to what a
compiled native app with system-level permissions could do:

- **No true background recording.** If you switch apps, lock the screen, or
  let the phone sleep, iOS and, to a lesser extent, Android will pause the
  microphone. This app is built for "keep it open in front of you while
  the lecture runs," not "start it and put the phone in your pocket."
- **Chunk boundaries can lose a word or two.** Audio is sent in back-to-back
  segments (30 seconds by default, adjustable in Settings) rather than one
  continuous stream, so there's a small gap at each boundary. Longer chunks
  (45–60s) trade a bit of "live" feel for fewer boundaries.
- **"No restriction on token consumption"** is up to your API provider, not
  this app — the app itself imposes no limits or throttling, but your
  provider's own rate limits and any cost still apply.
- **Local storage isn't indestructible.** Transcripts persist in the
  browser's IndexedDB across app restarts and phone reboots, but clearing
  your browser's site data (or uninstalling/reinstalling the PWA in some
  browsers) would remove them. Get in the habit of tapping **Download** on
  sessions you want to keep long-term, as a real backup.

If you later want genuine background/lock-screen recording, that requires a
native Android app (a foreground service) or native iOS app — both real,
buildable projects, just not ones installable without at least a one-time
build step (Android can actually be built on-device via Termux without a
laptop; iOS realistically needs Xcode on a Mac). Happy to help build that
version if this one doesn't go far enough for you.

## Project files

```
index.html    – app screen (record button, live transcript, saved sessions)
style.css     – visual design
app.js        – recording loop, transcription calls, local storage, UI logic
manifest.json – makes it installable as a home-screen app
sw.js         – caches the app shell so the interface still opens offline
icons/        – app icons
LICENSE       – MIT
```

## License

MIT — see `LICENSE`. Do whatever you like with it.
