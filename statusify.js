(async () => {
    const BRIDGE_VERSION = "3.5.8";
    let ws = null;
    let reconnectTimer = null;
    let reconnectAttempt = 0;

    let activeTrackKey = "";
    let trackStartTime = 0;
    let activeDurationMs = 180000;
    let lastKnownDomPos = 0;
    let lastDomUpdate = 0;
    let wasPlaying = false;
    let currentLyrics = null;
    const fetchingKeys = new Map();

    // ── 1. Helper: Send JSON over WebSocket ───────────────────────────
    function send(obj) {
        if (ws?.readyState === WebSocket.OPEN) {
            try { ws.send(JSON.stringify(obj)); } catch (e) {}
        }
    }

    // ── 2. Probe Webpack PlayerAPI (if exposed) ───────────────────────
    let webpackPlayer = null;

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
        if (durEl?.textContent?.trim().startsWith("-") && posMs > 0) {
            durMs = posMs + durMs;
        }
        return { posMs, durMs };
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
            let rawPos = 0;
            if (typeof st.positionAsOfTimestamp === "number") {
                if (st.isPaused || !st.timestamp) rawPos = Math.max(0, Math.round(st.positionAsOfTimestamp));
                else rawPos = Math.max(0, Math.round(st.positionAsOfTimestamp + (Date.now() - st.timestamp) * (st.speed || 1)));
            } else if (typeof api?.Player?.getProgress === "function") {
                rawPos = api.Player.getProgress();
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
                rawPos,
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
                    rawPos: domPos,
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
                    rawPos: domPos,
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
                    rawPos: domPos,
                    durMs: domDur,
                    playing: true
                };
            }
        }

        return null;
    }

    function getSmoothPosition(info) {
        const now = Date.now();
        if (info.rawPos > 0) {
            if (info.rawPos !== lastKnownDomPos) {
                lastKnownDomPos = info.rawPos;
                lastDomUpdate = now;
                trackStartTime = now - info.rawPos;
                return info.rawPos;
            }
            if (info.playing) {
                return Math.min(activeDurationMs, info.rawPos + (now - lastDomUpdate));
            }
            return info.rawPos;
        }
        if (info.playing) {
            return Math.min(activeDurationMs, Math.max(0, now - trackStartTime));
        }
        return Math.max(0, lastKnownDomPos);
    }

    // ── 4. Multi-Strategy LRCLIB Lyric Fetcher (Mirrors "Find Lyric" Top Pick) ──
    function parseLrc(lrcText) {
        const synced = [];
        for (const rawLine of lrcText.split(/\r?\n/)) {
            const m = rawLine.match(/^\[(\d+):(\d+(?:\.\d+)?)\]\s*(.*)$/);
            if (m) {
                const startMs = Math.round((parseInt(m[1], 10) * 60 + parseFloat(m[2])) * 1000);
                const text = m[3].trim();
                if (text) synced.push({ startMs, text });
            }
        }
        return synced;
    }

    function extractLyricsPayload(data) {
        if (!data) return null;
        const realDurMs = data.duration ? Math.round(Number(data.duration) * 1000) : 0;
        if (data.syncedLyrics) {
            const synced = parseLrc(data.syncedLyrics);
            if (synced.length) {
                return {
                    source: "lrclib",
                    realDurMs,
                    lyrics: { mode: "synced", synced, plain: synced.map(l => l.text) }
                };
            }
        }
        if (data.plainLyrics) {
            const plain = data.plainLyrics.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
            if (plain.length) {
                return {
                    source: "lrclib",
                    realDurMs,
                    lyrics: { mode: "plain", synced: [], plain }
                };
            }
        }
        return null;
    }

    function cleanTitle(t) {
        return t
            .replace(/\s*[\(\[](feat\.?|ft\.?|with|prod\.?|remix|explicit|clean|bonus|deluxe|remaster).*?[\)\]]/gi, "")
            .replace(/\s*-\s*(feat\.?|ft\.?|remix|remaster|bonus|single|edit).*$/i, "")
            .trim();
    }

    function primaryArtist(a) {
        return a.split(/,|&|\bfeat\.?\b|\bft\.?\b|\bx\b/i)[0].trim();
    }

    function pickBestSearchHit(results, title, artist) {
        if (!Array.isArray(results) || !results.length) return null;
        const tLow = cleanTitle(title).toLowerCase();
        const aLow = primaryArtist(artist).toLowerCase();

        // Exact title + primary artist match with synced lyrics first
        const exactSynced = results.find(r =>
            r.syncedLyrics &&
            cleanTitle(r.trackName || r.name || "").toLowerCase() === tLow &&
            (r.artistName || "").toLowerCase().includes(aLow)
        );
        if (exactSynced) return exactSynced;

        // Top synced result (exact same order as Statusify's "Find lyric" tab!)
        const topSynced = results.find(r => r.syncedLyrics);
        if (topSynced) return topSynced;

        // Top plain result
        return results.find(r => r.plainLyrics) || null;
    }

    async function fetchLyrics(info) {
        if (!info.title || !info.artist) return null;
        const cTitle = cleanTitle(info.title);
        const pArtist = primaryArtist(info.artist);

        // 1. Exact /api/get
        try {
            const p1 = new URLSearchParams({ track_name: info.title, artist_name: info.artist });
            const r1 = await fetch("https://lrclib.net/api/get?" + p1.toString());
            if (r1.ok) {
                const parsed = extractLyricsPayload(await r1.json());
                if (parsed) return parsed;
            }
        } catch (e) {}

        // 2. Cleaned title + primary artist on /api/get
        if (cTitle !== info.title || pArtist !== info.artist) {
            try {
                const p2 = new URLSearchParams({ track_name: cTitle, artist_name: pArtist });
                const r2 = await fetch("https://lrclib.net/api/get?" + p2.toString());
                if (r2.ok) {
                    const parsed = extractLyricsPayload(await r2.json());
                    if (parsed) return parsed;
                }
            } catch (e) {}
        }

        // 3. Structured /api/search (track_name + artist_name) — picks top synced match
        try {
            const p3 = new URLSearchParams({ track_name: cTitle, artist_name: pArtist });
            const r3 = await fetch("https://lrclib.net/api/search?" + p3.toString());
            if (r3.ok) {
                const hit = pickBestSearchHit(await r3.json(), info.title, info.artist);
                const parsed = extractLyricsPayload(hit);
                if (parsed) return parsed;
            }
        } catch (e) {}

        // 4. Broad q="title artist" /api/search (this is the exact endpoint Statusify's "Find lyric" tab uses!)
        try {
            const p4 = new URLSearchParams({ q: cTitle + " " + pArtist });
            const r4 = await fetch("https://lrclib.net/api/search?" + p4.toString());
            if (r4.ok) {
                const hit = pickBestSearchHit(await r4.json(), info.title, info.artist);
                const parsed = extractLyricsPayload(hit);
                if (parsed) return parsed;
            }
        } catch (e) {}

        return null;
    }

    async function onNewTrack(info, key) {
        activeTrackKey = key;
        trackStartTime = Date.now() - (info.rawPos || 0);
        lastKnownDomPos = info.rawPos || 0;
        lastDomUpdate = Date.now();
        activeDurationMs = info.durMs || 180000;

        send({
            type: "track_change",
            track_uri: info.uri,
            title: info.title,
            artist: info.artist,
            album: info.album,
            album_art: info.albumArt,
            duration_ms: activeDurationMs
        });

        if (fetchingKeys.has(key)) return;
        fetchingKeys.set(key, true);
        try {
            const found = await fetchLyrics(info);
            if (activeTrackKey !== key) return;
            if (found?.realDurMs) activeDurationMs = found.realDurMs;
            currentLyrics = found ? found.lyrics : null;

            const payload = {
                type: "lyrics",
                track_uri: info.uri,
                source: found ? found.source : "none",
                ...(found ? found.lyrics : { mode: "none", synced: [], plain: [] })
            };
            send(payload);
            // Send a second confirmation 350ms later in case Statusify was still initializing the track view
            setTimeout(() => {
                if (activeTrackKey === key && found) send(payload);
            }, 350);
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
            activeTrackKey = "";
            scanWebpack();
            send({ type: "hello", version: BRIDGE_VERSION });
            send({ type: "player_state", volume: 1, shuffle: false, repeat: 0, liked: false });

            const info = readNowPlaying();
            if (info) {
                const key = info.title + "|" + info.artist;
                await onNewTrack(info, key);
                const pos = getSmoothPosition(info);
                send({ type: "position", position_ms: pos, duration_ms: activeDurationMs, is_playing: info.playing });
                if (!info.playing) send({ type: "paused" });
            }
        };

        ws.onmessage = async (ev) => {
            try {
                const msg = JSON.parse(ev.data);
                if (msg.type === "request_state") {
                    const info = readNowPlaying();
                    if (info) {
                        const key = info.title + "|" + info.artist;
                        if (key !== activeTrackKey) {
                            await onNewTrack(info, key);
                        } else if (currentLyrics) {
                            send({
                                type: "lyrics",
                                track_uri: info.uri,
                                source: "lrclib",
                                ...currentLyrics
                            });
                        }
                        const pos = getSmoothPosition(info);
                        send({ type: "position", position_ms: pos, duration_ms: activeDurationMs, is_playing: info.playing });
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
        if (key !== activeTrackKey) {
            onNewTrack(info, key);
        }

        const pos = getSmoothPosition(info);
        if (!info.playing) {
            if (wasPlaying) send({ type: "paused" });
            wasPlaying = false;
            send({ type: "position", position_ms: pos, duration_ms: activeDurationMs, is_playing: false });
            return;
        }
        wasPlaying = true;
        send({ type: "position", position_ms: pos, duration_ms: activeDurationMs, is_playing: true });
    }

    scanWebpack();
    connect();
    setInterval(tick, 500);
})();
