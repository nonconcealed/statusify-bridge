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

    // ── 1. Helper: Send Debug & JSON over WebSocket ────────────────────
    function send(obj) {
        if (ws?.readyState === WebSocket.OPEN) {
            try { ws.send(JSON.stringify(obj)); } catch (e) {}
        }
    }

    // ── 2. Probe ALL available player sources (Webpack, Spicetify, Spotikit, MediaSession, DOM, Title) ──
    let webpackPlayer = null;
    let webpackCosmos = null;

    function scanWebpack() {
        if (webpackPlayer) return true;
        try {
            const chunk = window.webpackChunkclient_web;
            if (!Array.isArray(chunk)) return false;
            let req = null;
            chunk.push([["__statusify_probe__"], {}, (r) => { req = r; }]);
            chunk.pop();
            if (!req || !req.c) return false;

            for (const id of Object.keys(req.c)) {
                const exp = req.c[id]?.exports;
                if (!exp || typeof exp !== "object") continue;
                const candidates = [exp, exp.default, ...Object.values(exp)];
                for (const obj of candidates) {
                    if (!obj || typeof obj !== "object") continue;
                    if (!webpackPlayer && obj._state && typeof obj.seekTo === "function" && (typeof obj.resume === "function" || typeof obj.pause === "function")) {
                        webpackPlayer = obj;
                    }
                    if (!webpackPlayer && obj.PlayerAPI && obj.PlayerAPI._state) {
                        webpackPlayer = obj.PlayerAPI;
                        if (obj.Cosmos) webpackCosmos = obj.Cosmos;
                    }
                    if (!webpackCosmos && typeof obj.get === "function" && typeof obj.post === "function" && typeof obj.sub === "function") {
                        webpackCosmos = obj;
                    }
                }
            }
        } catch (e) {}
        return !!webpackPlayer;
    }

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
        // Source 1: Webpack PlayerAPI._state or Spicetify/Spotikit Player
        const api = window.Spicetify || window.Spotikit || window.spicetify || window.spotikit;
        const st = webpackPlayer?._state || api?.Player?.origin?._state || api?.Player?.data;
        const item = st?.item || st?.track;
        if (item && (item.name || item.metadata?.title || item.title)) {
            const title = item.metadata?.["title"] || item.name || item.title || "";
            const artist = item.metadata?.["artist_name"]
                || item.artist
                || (Array.isArray(item.artists) ? item.artists.map(a => a.name).join(", ") : "");
            const album = item.metadata?.["album_title"] || item.album?.name || "";
            const durMs = parseInt(item.duration?.milliseconds || item.metadata?.["duration"] || item.duration_ms || item.duration || 0) || 0;
            let posMs = 0;
            if (typeof st.positionAsOfTimestamp === "number") {
                if (st.isPaused || !st.timestamp) posMs = Math.max(0, Math.round(st.positionAsOfTimestamp));
                else posMs = Math.max(0, Math.round(st.positionAsOfTimestamp + (Date.now() - st.timestamp) * (st.speed || 1)));
            } else if (typeof api?.Player?.getProgress === "function") {
                posMs = api.Player.getProgress();
            }
            const rawArt = item.metadata?.["image_url"] || item.metadata?.["image_xlarge_url"] || item.images?.[0]?.url || item.album?.images?.[0]?.url || "";
            const albumArt = rawArt.startsWith("spotify:image:") ? "https://i.scdn.co/image/" + rawArt.replace("spotify:image:", "") : rawArt;
            const playing = typeof st.isPaused === "boolean" ? !st.isPaused : (typeof api?.Player?.isPlaying === "function" ? !!api.Player.isPlaying() : true);
            return {
                uri: item.uri || "spotify:track:unknown",
                title,
                artist,
                album,
                albumArt,
                posMs,
                durMs,
                playing
            };
        }

        // Source 2: navigator.mediaSession.metadata
        try {
            const msMeta = navigator.mediaSession?.metadata;
            if (msMeta?.title) {
                const posEl = document.querySelector('[data-testid="playback-position"]');
                const durEl = document.querySelector('[data-testid="playback-duration"]');
                const durMs = parseTimeMs(durEl?.textContent);
                let posMs = parseTimeMs(posEl?.textContent);
                const playing = navigator.mediaSession.playbackState === "playing" || !document.querySelector('[data-testid="control-button-playpause"][aria-label*="Play" i]');
                const now = Date.now();
                if (posMs > 0 && posMs === lastPosMs && playing) {
                    posMs = Math.min(durMs || posMs + 1000, posMs + (now - lastTickTime));
                } else {
                    lastPosMs = posMs;
                    lastTickTime = now;
                }
                const trackUri = "spotify:track:" + btoa(unescape(encodeURIComponent(msMeta.title + "|" + (msMeta.artist || "")))).replace(/[^a-zA-Z0-9]/g, "").slice(0, 22);
                return {
                    uri: trackUri,
                    title: msMeta.title,
                    artist: msMeta.artist || "",
                    album: msMeta.album || "",
                    albumArt: msMeta.artwork?.[msMeta.artwork.length - 1]?.src || msMeta.artwork?.[0]?.src || "",
                    posMs: Math.round(posMs),
                    durMs: Math.round(durMs),
                    playing
                };
            }
        } catch (e) {}

        // Source 3: Spotify DOM Now Playing bar
        const npWidget = document.querySelector('[data-testid="now-playing-widget"], footer, .Root__now-playing-bar');
        if (npWidget) {
            const titleEl = npWidget.querySelector('[data-testid="context-item-info-title"] a, [data-testid="context-item-link"], a[href*="/track/"]');
            const title = titleEl?.textContent?.trim() || "";
            if (title) {
                const artistEls = npWidget.querySelectorAll('[data-testid="context-item-info-subtitles"] a, [data-testid="context-item-info-artist"], a[href*="/artist/"]');
                const artist = Array.from(artistEls).map(a => a.textContent.trim()).filter(Boolean).join(", ");
                const imgEl = npWidget.querySelector('[data-testid="cover-art-image"], img');
                const albumArt = imgEl?.src || "";
                const posEl = document.querySelector('[data-testid="playback-position"]');
                const durEl = document.querySelector('[data-testid="playback-duration"]');
                const durMs = parseTimeMs(durEl?.textContent);
                let posMs = parseTimeMs(posEl?.textContent);
                const btn = document.querySelector('[data-testid="control-button-playpause"]');
                const playing = btn ? (btn.getAttribute("aria-label") || "").toLowerCase().includes("pause") : true;
                const now = Date.now();
                if (posMs > 0 && posMs === lastPosMs && playing) {
                    posMs = Math.min(durMs || posMs + 1000, posMs + (now - lastTickTime));
                } else {
                    lastPosMs = posMs;
                    lastTickTime = now;
                }
                let trackUri = "";
                const m = titleEl?.getAttribute("href")?.match(/track\/([a-zA-Z0-9]+)/);
                if (m) trackUri = "spotify:track:" + m[1];
                else trackUri = "spotify:track:" + btoa(unescape(encodeURIComponent(title + "|" + artist))).replace(/[^a-zA-Z0-9]/g, "").slice(0, 22);

                return { uri: trackUri, title, artist, album: "", albumArt, posMs: Math.round(posMs), durMs: Math.round(durMs), playing };
            }
        }

        // Source 4: Document Title ("Song • Artist" or "Song - Artist")
        if (document.title && !/^Spotify/i.test(document.title)) {
            const sep = document.title.includes(" • ") ? " • " : (document.title.includes(" - ") ? " - " : null);
            if (sep) {
                const parts = document.title.split(sep);
                const title = parts[0].trim();
                const artist = parts.slice(1).join(sep).trim();
                const trackUri = "spotify:track:" + btoa(unescape(encodeURIComponent(title + "|" + artist))).replace(/[^a-zA-Z0-9]/g, "").slice(0, 22);
                return { uri: trackUri, title, artist, album: "", albumArt: "", posMs: 0, durMs: 180000, playing: true };
            }
        }

        return null;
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
            if (!cur || (cur.title + "|" + cur.artist) !== key) return;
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

    // ── 4. WebSocket Connection & Force-Presence Loop ──────────────────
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
            scanWebpack();
            send({ type: "hello", version: BRIDGE_VERSION });
            send({ type: "player_state", volume: 1, shuffle: false, repeat: 0, liked: false });

            const info = readNowPlaying();
            if (info) {
                lastTrackKey = info.title + "|" + info.artist;
                await sendTrackAndLyrics(info);
                send({ type: "position", position_ms: info.posMs, duration_ms: info.durMs, is_playing: info.playing });
                if (!info.playing) send({ type: "paused" });
            } else {
                // Force a visible diagnostic track if all 4 sources returned empty inside SpotiKit's sandbox
                const globals = Object.keys(window).filter(k => /spoti|spice|kit|player|ipc|chrome|cef/i.test(k)).join(", ");
                send({
                    type: "track_change",
                    track_uri: "spotify:track:spotikit_probe",
                    title: "SpotiKit Isolation Active",
                    artist: globals || "No globals exposed",
                    album: "Title: " + (document.title || "empty"),
                    album_art: "",
                    duration_ms: 120000
                });
                send({ type: "position", position_ms: 1000, duration_ms: 120000, is_playing: true });
            }
        };

        ws.onmessage = async (ev) => {
            try {
                const msg = JSON.parse(ev.data);
                if (msg.type === "request_state") {
                    lastTrackKey = "";
                    const info = readNowPlaying();
                    if (info) {
                        lastTrackKey = info.title + "|" + info.artist;
                        await sendTrackAndLyrics(info);
                        send({ type: "position", position_ms: info.posMs, duration_ms: info.durMs, is_playing: info.playing });
                        if (!info.playing) send({ type: "paused" });
                    }
                } else if (msg.type === "skip_track") {
                    document.querySelector('[data-testid="control-button-skip-forward"]')?.click();
                } else if (msg.type === "player") {
                    if (msg.action === "next") document.querySelector('[data-testid="control-button-skip-forward"]')?.click();
                    else if (msg.action === "prev") document.querySelector('[data-testid="control-button-skip-back"]')?.click();
                    else document.querySelector('[data-testid="control-button-playpause"]')?.click();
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
        if (!webpackPlayer) scanWebpack();
        const info = readNowPlaying();
        if (!info) return;

        const key = info.title + "|" + info.artist;
        if (!info.playing) {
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

        send({ type: "position", position_ms: info.posMs, duration_ms: info.durMs, is_playing: true });
    }

    scanWebpack();
    connect();
    setInterval(tick, 500);
})();
