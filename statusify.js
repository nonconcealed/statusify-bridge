(async () => {
    const BRIDGE_VERSION = "3.5.8";
    let ws = null;
    let reconnectTimer = null;
    let reconnectAttempt = 0;
    let lastTrackKey = "";
    let lastPosMs = 0;
    let lastTickTime = Date.now();
    let wasPlaying = false;
    let currentLyrics = null;
    const fetchingKeys = new Map();

    // ── 1. Read track, artist, album art, play state & progress from Spotify's UI / MediaSession / Title ──
    function parseTimeMs(str) {
        if (!str) return 0;
        const clean = str.trim().replace(/^-/, "");
        const parts = clean.split(":").map(Number);
        if (parts.some(isNaN)) return 0;
        if (parts.length === 2) return (parts[0] * 60 + parts[1]) * 1000;
        if (parts.length === 3) return (parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000;
        return 0;
    }

    function readNowPlaying() {
        let title = "";
        let artist = "";
        let album = "";
        let albumArt = "";

        // A. Try browser MediaSession metadata
        try {
            const msMeta = navigator.mediaSession?.metadata;
            if (msMeta) {
                title = msMeta.title || "";
                artist = msMeta.artist || "";
                album = msMeta.album || "";
                albumArt = msMeta.artwork?.[msMeta.artwork.length - 1]?.src || msMeta.artwork?.[0]?.src || "";
            }
        } catch (e) {}

        // B. Try Spotify's Now Playing bar DOM (multiple selector versions for Spotify 1.3.x)
        const npWidget = document.querySelector('[data-testid="now-playing-widget"], footer, .Root__now-playing-bar');
        if (npWidget) {
            if (!title) {
                const titleEl = npWidget.querySelector('[data-testid="context-item-info-title"] a, [data-testid="context-item-link"], a[href*="/track/"]');
                if (titleEl) title = titleEl.textContent.trim();
            }
            if (!artist) {
                const artistEls = npWidget.querySelectorAll('[data-testid="context-item-info-subtitles"] a, [data-testid="context-item-info-artist"], a[href*="/artist/"]');
                if (artistEls.length) {
                    artist = Array.from(artistEls).map(a => a.textContent.trim()).filter(Boolean).join(", ");
                }
            }
            if (!albumArt) {
                const imgEl = npWidget.querySelector('[data-testid="cover-art-image"], img');
                if (imgEl?.src) albumArt = imgEl.src;
            }
        }

        // C. Fallback to document.title ("Song Name • Artist Name" or "Song Name - Artist Name")
        if (!title && document.title && !/^Spotify/i.test(document.title)) {
            const sep = document.title.includes(" • ") ? " • " : (document.title.includes(" - ") ? " - " : null);
            if (sep) {
                const parts = document.title.split(sep);
                title = parts[0].trim();
                if (!artist && parts[1]) artist = parts.slice(1).join(sep).trim();
            }
        }

        // Extract real Spotify track URI if present on the title link
        let trackUri = "";
        const linkEl = document.querySelector('a[href*="/track/"]');
        if (linkEl) {
            const m = linkEl.getAttribute("href")?.match(/track\/([a-zA-Z0-9]+)/);
            if (m) trackUri = "spotify:track:" + m[1];
        }
        if (!trackUri && title) {
            trackUri = "spotify:track:" + btoa(unescape(encodeURIComponent(title + "|" + artist))).replace(/[^a-zA-Z0-9]/g, "").slice(0, 22);
        }

        // D. Read playback position & duration from the bottom player bar
        const posEl = document.querySelector('[data-testid="playback-position"]');
        const durEl = document.querySelector('[data-testid="playback-duration"]');
        const durMs = parseTimeMs(durEl?.textContent);
        let posMs = parseTimeMs(posEl?.textContent);

        const now = Date.now();
        if (posMs > 0 && posMs === lastPosMs && isPlaying()) {
            posMs = Math.min(durMs || posMs + 1000, posMs + (now - lastTickTime));
        } else {
            lastPosMs = posMs;
            lastTickTime = now;
        }

        return {
            uri: trackUri,
            title,
            artist,
            album,
            albumArt,
            posMs: Math.round(posMs),
            durMs: Math.round(durMs)
        };
    }

    function isPlaying() {
        try {
            if (navigator.mediaSession?.playbackState === "playing") return true;
            if (navigator.mediaSession?.playbackState === "paused") return false;
        } catch (e) {}
        const btn = document.querySelector('[data-testid="control-button-playpause"]');
        if (btn) {
            const label = (btn.getAttribute("aria-label") || "").toLowerCase();
            if (label.includes("pause")) return true;
            if (label.includes("play")) return false;
        }
        // If document.title is showing a song instead of "Spotify", Spotify is actively playing
        if (document.title && !/^Spotify/i.test(document.title) && (document.title.includes(" • ") || document.title.includes(" - "))) {
            return true;
        }
        return false;
    }

    // ── 2. Click Spotify's actual UI buttons for remote controls ───────
    function clickBtn(selector) {
        const el = document.querySelector(selector);
        if (el) el.click();
    }

    function seekToMs(targetMs, durMs) {
        const bar = document.querySelector('[data-testid="playback-progressbar"] [data-testid="progress-bar"], [data-testid="playback-progressbar"]');
        if (!bar || !durMs) return;
        const rect = bar.getBoundingClientRect();
        const ratio = Math.min(1, Math.max(0, targetMs / durMs));
        const clientX = rect.left + rect.width * ratio;
        const clientY = rect.top + rect.height / 2;
        for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
            bar.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY }));
        }
    }

    // ── 3. Fetch Synced Lyrics via LRCLIB ──────────────────────────────
    async function fetchLyrics(info) {
        if (!info.title || !info.artist) return null;
        try {
            const params = new URLSearchParams({
                track_name: info.title,
                artist_name: info.artist,
                ...(info.album ? { album_name: info.album } : {}),
                ...(info.durMs > 0 ? { duration: String(Math.round(info.durMs / 1000)) } : {})
            });
            const resp = await fetch("https://lrclib.net/api/get?" + params.toString());
            if (!resp.ok) return null;
            const data = await resp.json();
            if (data?.syncedLyrics) {
                const synced = [];
                for (const rawLine of data.syncedLyrics.split("\n")) {
                    const m = rawLine.match(/^\[(\d+):(\d+(?:\.\d+)?)\]\s*(.*)$/);
                    if (m) {
                        const startMs = Math.round((parseInt(m[1], 10) * 60 + parseFloat(m[2])) * 1000);
                        const text = m[3].trim();
                        if (text) synced.push({ startMs, text });
                    }
                }
                if (synced.length) {
                    return { source: "lrclib", lyrics: { mode: "synced", synced, plain: synced.map(l => l.text) } };
                }
            }
            if (data?.plainLyrics) {
                const plain = data.plainLyrics.split("\n").map(s => s.trim()).filter(Boolean);
                if (plain.length) {
                    return { source: "lrclib", lyrics: { mode: "plain", synced: [], plain } };
                }
            }
        } catch (e) {}
        return null;
    }

    async function sendTrackAndLyrics(info) {
        const key = info.title + "|" + info.artist;
        if (!info.title || fetchingKeys.has(key)) return;

        send({
            type: "track_change",
            track_uri: info.uri,
            title: info.title,
            artist: info.artist,
            album: info.album,
            album_art: info.albumArt,
            duration_ms: info.durMs
        });

        fetchingKeys.set(key, true);
        try {
            const found = await fetchLyrics(info);
            const cur = readNowPlaying();
            if ((cur.title + "|" + cur.artist) !== key) return;
            currentLyrics = found ? found.lyrics : null;
            send({
                type: "lyrics",
                track_uri: info.uri,
                source: found ? found.source : "none",
                ...(found ? found.lyrics : { mode: "none", synced: [], plain: [] })
            });
        } finally {
            fetchingKeys.delete(key);
        }
    }

    // ── 4. WebSocket & Heartbeat ───────────────────────────────────────
    function send(obj) {
        if (ws?.readyState === WebSocket.OPEN) {
            try { ws.send(JSON.stringify(obj)); } catch (e) {}
        }
    }

    function connect() {
        if (ws?.readyState === WebSocket.OPEN || ws?.readyState === WebSocket.CONNECTING) return;
        try {
            ws = new WebSocket("ws://127.0.0.1:8765");
        } catch (e) {
            reconnectTimer = setTimeout(connect, 2000);
            return;
        }

        ws.onopen = async () => {
            clearTimeout(reconnectTimer);
            reconnectAttempt = 0;
            lastTrackKey = "";
            send({ type: "hello", version: BRIDGE_VERSION });
            send({ type: "player_state", volume: 1, shuffle: false, repeat: 0, liked: false });

            const info = readNowPlaying();
            if (info.title) {
                lastTrackKey = info.title + "|" + info.artist;
                const playing = isPlaying();
                await sendTrackAndLyrics(info);
                send({ type: "position", position_ms: info.posMs, duration_ms: info.durMs, is_playing: playing });
                if (!playing) send({ type: "paused" });
            }
        };

        ws.onmessage = async (ev) => {
            try {
                const msg = JSON.parse(ev.data);
                if (msg.type === "request_state") {
                    lastTrackKey = "";
                    const info = readNowPlaying();
                    if (info.title) {
                        lastTrackKey = info.title + "|" + info.artist;
                        const playing = isPlaying();
                        await sendTrackAndLyrics(info);
                        send({ type: "position", position_ms: info.posMs, duration_ms: info.durMs, is_playing: playing });
                        if (!playing) send({ type: "paused" });
                    }
                } else if (msg.type === "skip_track") {
                    clickBtn('[data-testid="control-button-skip-forward"]');
                } else if (msg.type === "player") {
                    if (msg.action === "next") clickBtn('[data-testid="control-button-skip-forward"]');
                    else if (msg.action === "prev") clickBtn('[data-testid="control-button-skip-back"]');
                    else if (msg.action === "pause" || msg.action === "play") clickBtn('[data-testid="control-button-playpause"]');
                    else if (msg.action === "shuffle") clickBtn('[data-testid="control-button-shuffle"]');
                    else if (msg.action === "repeat") clickBtn('[data-testid="control-button-repeat"]');
                    else clickBtn('[data-testid="control-button-playpause"]');
                } else if (msg.type === "seek") {
                    const info = readNowPlaying();
                    seekToMs(Math.max(0, parseInt(msg.position_ms || 0)), info.durMs);
                } else if (msg.type === "skip_instrumental") {
                    if (!currentLyrics || currentLyrics.mode !== "synced" || !currentLyrics.synced?.length) return;
                    const info = readNowPlaying();
                    const nextLine = currentLyrics.synced.find(line => line.startMs > info.posMs + 500);
                    if (nextLine) seekToMs(nextLine.startMs, info.durMs);
                }
            } catch (e) {}
        };

        ws.onclose = () => {
            ws = null;
            reconnectAttempt++;
            reconnectTimer = setTimeout(connect, Math.min(3000, 250 * 2 ** (reconnectAttempt - 1)));
        };

        ws.onerror = () => {
            if (ws) { ws.close(); ws = null; }
        };
    }

    function tick() {
        const info = readNowPlaying();
        if (!info.title) return;

        const key = info.title + "|" + info.artist;
        const playing = isPlaying();

        if (!playing) {
            if (wasPlaying) send({ type: "paused" });
            wasPlaying = false;
            send({ type: "position", position_ms: info.posMs, duration_ms: info.durMs, is_playing: false });
            return;
        }
        wasPlaying = true;

        if (key !== lastTrackKey) {
            lastTrackKey = key;
            sendTrackAndLyrics(info);
        }

        send({ type: "position", position_ms: info.posMs, duration_ms: info.durMs, is_playing: playing });
    }

    connect();
    setInterval(tick, 500);
})();
