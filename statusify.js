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
    let trackStartTime = Date.now();
    const fetchingKeys = new Map();

    // ── 1. Helper: Send JSON over WebSocket ───────────────────────────
    function send(obj) {
        if (ws?.readyState === WebSocket.OPEN) {
            try { ws.send(JSON.stringify(obj)); } catch (e) {}
        }
    }

    // ── 2. Probe Webpack PlayerAPI (if exposed) ───────────────────────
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

    function readDomTimer() {
        const posEl = document.querySelector('[data-testid="playback-position"]');
        const durEl = document.querySelector('[data-testid="playback-duration"]');
        const posMs = parseTimeMs(posEl?.textContent);
        let durMs = parseTimeMs(durEl?.textContent);
        // Spotify sometimes displays remaining time as "-02:31" on the right side
        if (durEl?.textContent?.trim().startsWith("-") && posMs > 0) {
            durMs = posMs + durMs;
        }
        return { posMs, durMs };
    }

    function computeProgress(rawPosMs, durMs, playing, key) {
        if (key !== lastTrackKey) {
            trackStartTime = Date.now() - (rawPosMs || 0);
            lastPosMs = rawPosMs;
            lastTickTime = Date.now();
        }
        const now = Date.now();
        let posMs = rawPosMs;
        if (posMs > 0) {
            if (posMs === lastPosMs && playing) {
                posMs = Math.min(durMs || posMs + 1000, posMs + (now - lastTickTime));
            } else {
                lastPosMs = posMs;
                lastTickTime = now;
            }
        } else if (playing) {
            // Fallback internal clock when SpotiKit's sandbox hides the DOM timer
            posMs = now - trackStartTime;
            if (durMs > 0 && posMs > durMs) posMs = durMs;
        }
        return Math.max(0, Math.round(posMs));
    }

    // ── 3. Read Active Track (Webpack -> MediaSession -> DOM -> Title) ──
    function readNowPlaying() {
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
            const key = title + "|" + artist;
            return {
                uri: item.uri || "spotify:track:unknown",
                title,
                artist,
                album,
                albumArt,
                posMs: computeProgress(posMs, durMs, playing, key),
                durMs,
                playing
            };
        }

        // Source 2: navigator.mediaSession.metadata
        try {
            const msMeta = navigator.mediaSession?.metadata;
            if (msMeta?.title) {
                const { posMs: domPos, durMs: domDur } = readDomTimer();
                const playing = navigator.mediaSession.playbackState === "playing"
                    || !document.querySelector('[data-testid="control-button-playpause"][aria-label*="Play" i]');
                const key = msMeta.title + "|" + (msMeta.artist || "");
                const trackUri = "spotify:track:" + btoa(unescape(encodeURIComponent(key))).replace(/[^a-zA-Z0-9]/g, "").slice(0, 22);
                return {
                    uri: trackUri,
                    title: msMeta.title,
                    artist: msMeta.artist || "",
                    album: msMeta.album || "",
                    albumArt: msMeta.artwork?.[msMeta.artwork.length - 1]?.src || msMeta.artwork?.[0]?.src || "",
                    posMs: computeProgress(domPos, domDur, playing, key),
                    durMs: domDur,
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
                const { posMs: domPos, durMs: domDur } = readDomTimer();
                const btn = document.querySelector('[data-testid="control-button-playpause"]');
                const playing = btn ? (btn.getAttribute("aria-label") || "").toLowerCase().includes("pause") : true;
                const key = title + "|" + artist;
                let trackUri = "";
                const m = titleEl?.getAttribute("href")?.match(/track\/([a-zA-Z0-9]+)/);
                if (m) trackUri = "spotify:track:" + m[1];
                else trackUri = "spotify:track:" + btoa(unescape(encodeURIComponent(key))).replace(/[^a-zA-Z0-9]/g, "").slice(0, 22);

                return {
                    uri: trackUri,
                    title,
                    artist,
                    album: "",
                    albumArt,
                    posMs: computeProgress(domPos, domDur, playing, key),
                    durMs: domDur,
                    playing
                };
            }
        }

        // Source 4: Document Title ("Song • Artist" or "Song - Artist")
        if (document.title && !/^Spotify/i.test(document.title)) {
            const sep = document.title.includes(" • ") ? " • " : (document.title.includes(" - ") ? " - " : null);
            if (sep) {
                const parts = document.title.split(sep);
                const title = parts[0].trim();
                const artist = parts.slice(1).join(sep).trim();
                const key = title + "|" + artist;
                const { posMs: domPos, durMs: domDur } = readDomTimer();
                const trackUri = "spotify:track:" + btoa(unescape(encodeURIComponent(key))).replace(/[^a-zA-Z0-9]/g, "").slice(0, 22);
                return {
                    uri: trackUri,
                    title,
                    artist,
                    album: "",
                    albumArt: "",
                    posMs: computeProgress(domPos, domDur, true, key),
                    durMs: domDur,
                    playing: true
                };
            }
        }

        return null;
    }

    // ── 4. Fetch Synced Lyrics + Real Duration & Cover Art via LRCLIB ──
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
            const realDurMs = data?.duration ? Math.round(Number(data.duration) * 1000) : 0;
            const realAlbum = data?.albumName || "";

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
                    return {
                        source: "lrclib",
                        realDurMs,
                        realAlbum,
                        lyrics: { mode: "synced", synced, plain: synced.map(l => l.text) }
                    };
                }
            }
            if (data?.plainLyrics) {
                const plain = data.plainLyrics.split("\n").map(s => s.trim()).filter(Boolean);
                if (plain.length) {
                    return {
                        source: "lrclib",
                        realDurMs,
                        realAlbum,
                        lyrics: { mode: "plain", synced: [], plain }
                    };
                }
            }
        } catch (e) {}
        return null;
    }

    async function fetchItunesMeta(title, artist) {
        try {
            const q = encodeURIComponent(title + " " + artist);
            const resp = await fetch("https://itunes.apple.com/search?term=" + q + "&entity=song&limit=1");
            if (!resp.ok) return null;
            const data = await resp.json();
            const hit = data?.results?.[0];
            if (!hit) return null;
            return {
                albumArt: (hit.artworkUrl100 || "").replace("100x100bb", "600x600bb"),
                album: hit.collectionName || "",
                durMs: hit.trackTimeMillis || 0
            };
        } catch (e) {
            return null;
        }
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
            duration_ms: info.durMs || 180000
        });

        fetchingKeys.set(key, true);
        try {
            const [found, meta] = await Promise.all([
                fetchLyrics(info),
                (!info.albumArt || !info.durMs) ? fetchItunesMeta(info.title, info.artist) : Promise.resolve(null)
            ]);

            const cur = readNowPlaying();
            if (!cur || (cur.title + "|" + cur.artist) !== key) return;

            const finalDur = info.durMs || found?.realDurMs || meta?.durMs || 180000;
            const finalArt = info.albumArt || meta?.albumArt || "";
            const finalAlbum = info.album || found?.realAlbum || meta?.album || "";

            // Update track_change once with the exact duration & cover art if missing from sandbox
            if ((!info.albumArt && finalArt) || (!info.durMs && finalDur !== 180000)) {
                send({
                    type: "track_change",
                    track_uri: info.uri,
                    title: info.title,
                    artist: info.artist,
                    album: finalAlbum,
                    album_art: finalArt,
                    duration_ms: finalDur
                });
            }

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

    // ── 5. WebSocket Connection & Heartbeat ────────────────────────────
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
                send({ type: "position", position_ms: info.posMs, duration_ms: info.durMs || 180000, is_playing: info.playing });
                if (!info.playing) send({ type: "paused" });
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
                        send({ type: "position", position_ms: info.posMs, duration_ms: info.durMs || 180000, is_playing: info.playing });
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
            send({ type: "position", position_ms: info.posMs, duration_ms: info.durMs || 180000, is_playing: false });
            return;
        }
        wasPlaying = true;

        if (key !== lastTrackKey) {
            lastTrackKey = key;
            sendTrackAndLyrics(info);
        }

        send({ type: "position", position_ms: info.posMs, duration_ms: info.durMs || 180000, is_playing: true });
    }

    scanWebpack();
    connect();
    setInterval(tick, 500);
})();
