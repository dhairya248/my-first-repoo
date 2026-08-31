/* ==========================================================================
   Transcriber — app.js
   A small, dependency-free PWA that records audio in short back-to-back
   chunks, sends each chunk to a transcription API you configure, and keeps
   everything it hears saved locally on the device (IndexedDB), even if a
   network request fails.

   This file is organised into:
     1. Settings (localStorage)
     2. Storage (IndexedDB)
     3. Transcription API call
     4. Recording engine
     5. UI wiring
   ========================================================================== */

/* -------------------------------------------------------------------------
   1. SETTINGS
   Stored only in this browser's localStorage on this device. Never baked
   into these source files, so the key is safe even though the app's code
   is open source.
   ------------------------------------------------------------------------- */
const Settings = {
  KEY: "transcriber.settings.v1",
  defaults: { baseUrl: "", apiKey: "", model: "whisper-1", chunkSeconds: 30 },
  get() {
    try {
      return { ...this.defaults, ...JSON.parse(localStorage.getItem(this.KEY) || "{}") };
    } catch {
      return { ...this.defaults };
    }
  },
  set(partial) {
    const merged = { ...this.get(), ...partial };
    localStorage.setItem(this.KEY, JSON.stringify(merged));
    return merged;
  },
  isConfigured() {
    const s = this.get();
    return Boolean(s.baseUrl && s.apiKey);
  }
};

/* -------------------------------------------------------------------------
   2. STORAGE (IndexedDB)
   One record per session. Each session holds an ordered list of chunks so
   that even a chunk whose upload failed keeps its raw audio around locally
   until it's retried or the user exports it.
   ------------------------------------------------------------------------- */
const Store = {
  DB_NAME: "transcriberDB",
  STORE: "sessions",
  _db: null,

  open() {
    if (this._db) return Promise.resolve(this._db);
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(this.DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(this.STORE)) {
          db.createObjectStore(this.STORE, { keyPath: "id" });
        }
      };
      req.onsuccess = () => { this._db = req.result; resolve(this._db); };
      req.onerror = () => reject(req.error);
    });
  },

  async put(session) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(this.STORE, "readwrite");
      tx.objectStore(this.STORE).put(session);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },

  async all() {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(this.STORE, "readonly");
      const req = tx.objectStore(this.STORE).getAll();
      req.onsuccess = () => resolve((req.result || []).sort((a, b) => b.createdAt - a.createdAt));
      req.onerror = () => reject(req.error);
    });
  },

  async delete(id) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(this.STORE, "readwrite");
      tx.objectStore(this.STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
};

/* -------------------------------------------------------------------------
   3. TRANSCRIPTION API CALL
   Default contract is the common OpenAI-style multipart endpoint:
     POST {baseUrl}   (e.g. .../v1/audio/transcriptions)
     Headers: Authorization: Bearer <apiKey>
     Body:    multipart/form-data, fields "file" and "model"
     Response: JSON with a "text" field.
   Many self-hosted Whisper servers and gateways mirror this shape. If your
   provider's contract differs, this is the one function to edit.
   ------------------------------------------------------------------------- */
async function transcribeChunk(blob, mimeType) {
  const { baseUrl, apiKey, model } = Settings.get();
  const ext = mimeType.includes("mp4") ? "mp4" : mimeType.includes("ogg") ? "ogg" : "webm";
  const form = new FormData();
  form.append("file", blob, `chunk.${ext}`);
  if (model) form.append("model", model);

  const res = await fetch(baseUrl, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Transcription request failed (${res.status}): ${body.slice(0, 200)}`);
  }

  const data = await res.json().catch(() => null);
  if (!data) throw new Error("Transcription response was not valid JSON.");
  // Accept a couple of common response shapes.
  return (data.text ?? data.transcript ?? data.result ?? "").toString().trim();
}

/* -------------------------------------------------------------------------
   4. RECORDING ENGINE
   Rather than one continuous MediaRecorder with a timeslice (whose later
   chunks are not independently decodable for most container formats), a
   new short-lived MediaRecorder is started back-to-back. Each one produces
   a complete, self-contained audio file that any transcription API can
   read on its own.
   ------------------------------------------------------------------------- */
const Recorder = {
  stream: null,
  mimeType: null,
  active: false,
  paused: false,
  session: null,
  chunkIndex: 0,
  startedAt: 0,
  elapsedBeforePause: 0,
  wakeLock: null,
  timerHandle: null,

  pickMimeType() {
    const candidates = [
      "audio/webm;codecs=opus",
      "audio/webm",
      "audio/mp4",
      "audio/ogg;codecs=opus"
    ];
    return candidates.find(t => window.MediaRecorder && MediaRecorder.isTypeSupported(t)) || "";
  },

  async start(title) {
    if (this.active) return;
    if (!Settings.isConfigured()) {
      UI.openSettings();
      UI.toast("Add your API base URL and key first.");
      return;
    }

    this.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    this.mimeType = this.pickMimeType();
    this.session = {
      id: `s_${Date.now()}`,
      title: title || defaultTitle(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      durationSec: 0,
      chunks: [] // { index, status: 'pending'|'done'|'failed', text, audio(base64, only if failed) }
    };
    this.chunkIndex = 0;
    this.active = true;
    this.paused = false;
    this.startedAt = Date.now();
    this.elapsedBeforePause = 0;

    await this.requestWakeLock();
    await Store.put(this.session);
    this.tickTimer();
    this.loop();
    UI.onRecordingStarted();
  },

  async loop() {
    while (this.active) {
      if (this.paused) { await sleep(250); continue; }
      const { chunkSeconds } = Settings.get();
      const blob = await this.recordOneSegment(Number(chunkSeconds) * 1000);
      if (!blob || blob.size < 500) continue; // skip near-empty tail segment
      this.handleSegment(blob); // fire-and-forget so recording never stalls on the network
    }
  },

  recordOneSegment(ms) {
    return new Promise((resolve) => {
      if (!this.active || !this.stream) return resolve(null);
      const recorder = new MediaRecorder(this.stream, this.mimeType ? { mimeType: this.mimeType } : undefined);
      const parts = [];
      recorder.ondataavailable = e => { if (e.data && e.data.size) parts.push(e.data); };
      recorder.onstop = () => resolve(new Blob(parts, { type: this.mimeType || "audio/webm" }));
      recorder.onerror = () => resolve(new Blob(parts, { type: this.mimeType || "audio/webm" }));
      recorder.start();
      setTimeout(() => { if (recorder.state !== "inactive") recorder.stop(); }, ms);
    });
  },

  async handleSegment(blob) {
    const index = this.chunkIndex++;
    const record = { index, status: "pending", text: "" };
    this.session.chunks.push(record);
    UI.renderTranscript(this.session);
    UI.setChunkStatus(`transcribing #${index + 1}…`);

    try {
      const text = await withRetry(() => transcribeChunk(blob, this.mimeType || "audio/webm"), 3);
      record.status = "done";
      record.text = text;
      UI.setChunkStatus("");
    } catch (err) {
      record.status = "failed";
      record.audio = await blobToBase64(blob); // keep the audio locally so nothing is lost
      record.error = String(err.message || err);
      UI.setChunkStatus("a chunk failed — audio kept locally, see session");
      UI.toast("A chunk failed to transcribe. Its audio was saved locally so you can retry later.");
    }

    this.session.updatedAt = Date.now();
    this.session.durationSec = Math.floor((Date.now() - this.startedAt - this.elapsedBeforePause) / 1000);
    await Store.put(this.session);
    UI.renderTranscript(this.session);
  },

  async stop() {
    if (!this.active) return;
    this.active = false;
    this.paused = false;
    clearInterval(this.timerHandle);
    if (this.stream) this.stream.getTracks().forEach(t => t.stop());
    await this.releaseWakeLock();
    if (this.session) {
      this.session.updatedAt = Date.now();
      await Store.put(this.session);
    }
    UI.onRecordingStopped(this.session);
    this.session = null;
  },

  togglePause() {
    if (!this.active) return;
    this.paused = !this.paused;
    UI.onPauseToggled(this.paused);
  },

  tickTimer() {
    this.timerHandle = setInterval(() => {
      if (!this.active || this.paused) return;
      const secs = Math.floor((Date.now() - this.startedAt) / 1000);
      UI.setTimer(secs);
    }, 1000);
  },

  async requestWakeLock() {
    try {
      if ("wakeLock" in navigator) this.wakeLock = await navigator.wakeLock.request("screen");
    } catch { /* not fatal — recording still works, screen may just sleep */ }
  },
  async releaseWakeLock() {
    try { if (this.wakeLock) { await this.wakeLock.release(); this.wakeLock = null; } } catch { /* ignore */ }
  }
};

document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState === "visible" && Recorder.active) {
    await Recorder.requestWakeLock();
  }
});

/* -------------------------------------------------------------------------
   Helpers
   ------------------------------------------------------------------------- */
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function withRetry(fn, attempts) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try { return await fn(); }
    catch (err) { lastErr = err; await sleep(600 * (i + 1)); }
  }
  throw lastErr;
}

function blobToBase64(blob) {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(reader.result);
    reader.readAsDataURL(blob);
  });
}

function defaultTitle() {
  const d = new Date();
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) +
    " · " + d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

function formatDuration(totalSec) {
  const m = Math.floor(totalSec / 60).toString().padStart(2, "0");
  const s = Math.floor(totalSec % 60).toString().padStart(2, "0");
  return `${m}:${s}`;
}

function sessionFullText(session) {
  return session.chunks
    .map(c => c.status === "done" ? c.text : c.status === "failed" ? "[chunk failed — audio saved locally]" : "[transcribing…]")
    .filter(Boolean)
    .join(" ");
}

function downloadText(filename, text) {
  const blob = new Blob([text], { type: "text/plain" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
}

/* -------------------------------------------------------------------------
   5. UI WIRING
   ------------------------------------------------------------------------- */
const el = (id) => document.getElementById(id);

const UI = {
  recordBtn: null, sessionTitle: null, timer: null, recordHint: null,
  statusPill: null, transcriptBox: null, chunkStatusEl: null,
  copyBtn: null, downloadBtn: null, sessionList: null,

  init() {
    this.recordBtn = el("recordBtn");
    this.sessionTitle = el("sessionTitle");
    this.timer = el("timer");
    this.recordHint = el("recordHint");
    this.statusPill = el("statusPill");
    this.transcriptBox = el("transcriptBox");
    this.chunkStatusEl = el("chunkStatus");
    this.copyBtn = el("copyBtn");
    this.downloadBtn = el("downloadBtn");
    this.sessionList = el("sessionList");

    this.recordBtn.addEventListener("click", () => this.onRecordTap());
    this.recordBtn.addEventListener("dblclick", () => Recorder.togglePause());
    this.copyBtn.addEventListener("click", () => this.copyLiveTranscript());
    this.downloadBtn.addEventListener("click", () => this.downloadLiveTranscript());

    el("settingsBtn").addEventListener("click", () => this.openSettings());
    el("settingsCancel").addEventListener("click", () => el("settingsModal").close());
    el("settingsForm").addEventListener("submit", (e) => this.saveSettings(e));

    el("viewClose").addEventListener("click", () => el("viewModal").close());
    el("viewDownload").addEventListener("click", () => this.downloadViewedSession());
    el("viewDelete").addEventListener("click", () => this.deleteViewedSession());

    this.loadSettingsIntoForm();
    this.refreshSessionList();
  },

  async onRecordTap() {
    if (!Recorder.active) {
      try {
        await Recorder.start(this.sessionTitle.value.trim());
      } catch (err) {
        this.toast("Couldn't access the microphone — check your browser permission for this site.");
      }
    } else {
      await Recorder.stop();
    }
  },

  onRecordingStarted() {
    this.recordBtn.classList.add("is-recording");
    this.recordBtn.setAttribute("aria-label", "Stop recording");
    this.recordHint.textContent = "Recording — tap to stop, double-tap to pause";
    this.statusPill.textContent = "Recording";
    this.statusPill.className = "status-pill status-recording";
    this.sessionTitle.disabled = true;
    this.setTimer(0);
    this.transcriptBox.innerHTML = "";
    this.copyBtn.disabled = false;
    this.downloadBtn.disabled = false;
  },

  onPauseToggled(paused) {
    this.recordHint.textContent = paused
      ? "Paused — tap the button again to stop, double-tap to resume"
      : "Recording — tap to stop, double-tap to pause";
  },

  async onRecordingStopped(session) {
    this.recordBtn.classList.remove("is-recording");
    this.recordBtn.setAttribute("aria-label", "Start recording");
    this.recordHint.textContent = "Tap to start";
    this.statusPill.textContent = "Saved";
    this.statusPill.className = "status-pill status-saved";
    this.sessionTitle.disabled = false;
    this.sessionTitle.value = "";
    setTimeout(() => {
      this.statusPill.textContent = "Idle";
      this.statusPill.className = "status-pill status-idle";
    }, 2500);
    await this.refreshSessionList();
  },

  setTimer(secs) { this.timer.textContent = formatDuration(secs); },
  setChunkStatus(text) { this.chunkStatusEl.textContent = text; },

  renderTranscript(session) {
    const text = sessionFullText(session);
    this.transcriptBox.textContent = text || "Listening…";
    this.transcriptBox.scrollTop = this.transcriptBox.scrollHeight;
  },

  copyLiveTranscript() {
    const text = this.transcriptBox.textContent || "";
    navigator.clipboard?.writeText(text).then(() => this.toast("Copied."));
  },

  downloadLiveTranscript() {
    const text = this.transcriptBox.textContent || "";
    downloadText(`${(this.sessionTitle.value || "transcript").trim()}.txt`, text);
  },

  openSettings() {
    this.loadSettingsIntoForm();
    el("settingsModal").showModal();
  },

  loadSettingsIntoForm() {
    const s = Settings.get();
    el("cfgBaseUrl").value = s.baseUrl;
    el("cfgApiKey").value = s.apiKey;
    el("cfgModel").value = s.model;
    el("cfgChunkSeconds").value = String(s.chunkSeconds);
  },

  saveSettings(e) {
    e.preventDefault();
    Settings.set({
      baseUrl: el("cfgBaseUrl").value.trim(),
      apiKey: el("cfgApiKey").value.trim(),
      model: el("cfgModel").value.trim(),
      chunkSeconds: Number(el("cfgChunkSeconds").value)
    });
    el("settingsModal").close();
    this.toast("Settings saved on this device.");
  },

  async refreshSessionList() {
    const sessions = await Store.all();
    this.sessionList.innerHTML = "";
    if (!sessions.length) {
      this.sessionList.innerHTML = `<li class="session-empty">No sessions yet.</li>`;
      return;
    }
    for (const s of sessions) {
      const li = document.createElement("li");
      li.className = "session-item";
      const date = new Date(s.createdAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
      const preview = sessionFullText(s).slice(0, 90);
      li.innerHTML = `
        <div class="session-item-top">
          <span class="session-item-title">${escapeHtml(s.title || "Untitled session")}</span>
          <span class="session-item-date">${date}</span>
        </div>
        <span class="session-item-preview">${escapeHtml(preview || "(empty)")}</span>
      `;
      li.addEventListener("click", () => this.openSession(s.id));
      this.sessionList.appendChild(li);
    }
  },

  _viewedId: null,
  async openSession(id) {
    const sessions = await Store.all();
    const s = sessions.find(x => x.id === id);
    if (!s) return;
    this._viewedId = id;
    el("viewTitle").textContent = s.title || "Untitled session";
    const failed = s.chunks.filter(c => c.status === "failed").length;
    el("viewMeta").textContent =
      `${new Date(s.createdAt).toLocaleString()} · ${formatDuration(s.durationSec)}` +
      (failed ? ` · ${failed} chunk${failed > 1 ? "s" : ""} need retry` : "");
    el("viewBody").textContent = sessionFullText(s) || "(empty)";
    el("viewModal").showModal();
  },

  async downloadViewedSession() {
    const sessions = await Store.all();
    const s = sessions.find(x => x.id === this._viewedId);
    if (!s) return;
    downloadText(`${(s.title || "transcript").trim()}.txt`, sessionFullText(s));
  },

  async deleteViewedSession() {
    if (!this._viewedId) return;
    if (!confirm("Delete this session? This can't be undone.")) return;
    await Store.delete(this._viewedId);
    el("viewModal").close();
    await this.refreshSessionList();
    this.toast("Session deleted.");
  },

  toast(msg) {
    const t = el("toast");
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => t.classList.remove("show"), 2600);
  }
};

function escapeHtml(str) {
  return str.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

window.addEventListener("DOMContentLoaded", () => {
  UI.init();
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(() => { /* offline shell is a nice-to-have, not required */ });
  }
});
