(async () => {
    const BRIDGE_VERSION = "3.5.8";
    let ws = null;
    let reconnectTimer = null;
    let reconnectAttempt = 0;
    let lastTrackUri = "";
    let wasPlaying = false;
    let currentLyrics = null;
    const fetchingUris = new Map();

    // ── 1. Discover Spotify's internal PlayerAPI & Cosmos via Webpack ──
    let playerAPI = null;
    let cosmosAPI = null;
    let playbackAPI = null;

    function scanWebpack() {
        if (playerAPI && cosmosAPI) return true;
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

                    if (!playerAPI && obj._state && typeof obj.seekTo === "function" && (typeof obj.resume === "function" || typeof obj.pause === "function")) {
                        playerAPI = obj;
                    }
                    if (!playerAPI && obj.PlayerAPI && obj.PlayerAPI._state) {
                        playerAPI = obj.PlayerAPI;
                        if (obj.PlaybackAPI) playbackAPI = obj.PlaybackAPI;
                        if (obj.Cosmos) cosmosAPI = obj.Cosmos;
                    }
                    if (!cosmosAPI && typeof obj.get === "function" && typeof obj.post === "function" && typeof obj.sub === "function") {
                        cosmosAPI = obj;
                    }
                }
            }
        } catch (e) {}
        return !!(playerAPI || window.Spicetify?.Player || window.Spotikit?.Player);
    }

    // ── 2. Unified State Readers ──
    function getPlayerState() {
        if (playerAPI?._state) return playerAPI._state;
        const api = window.Spicetify || window.Spotikit;
        if (api?.Player?.origin?._state) return api.Player.origin._state;
        if (api?.Player?.data) return api.Player.data;
        return null;
    }

    function getCurrentItem() {
        const st = getPlayerState();
        if (!st) return null;
        return st.item || st.track || null;
    }

    function isPlayerPlaying() {
        const st = getPlayerState();
        if (st && typeof st.isPaused === "boolean") {
            return !st.isPaused;
        }
        const api = window.Spicetify || window.Spotikit;
        if (typeof api?.Player?.isPlaying === "function") return !!api.Player.isPlaying();
        return false;
    }

    function songPosition() {
        const st = getPlayerState();
        if (st && typeof st.positionAsOfTimestamp === "number") {
            if (st.isPaused || !st.timestamp) return Math.max(0, Math.round(st.positionAsOfTimestamp));
            const speed = typeof st.speed === "number" ? st.speed : 1;
            const elapsed = (Date.now() - st.timestamp) * speed;
            return Math.max(0, Math.round(st.positionAsOfTimestamp + elapsed));
        }
        const api = window.Spicetify || window.Spotikit;
        if (typeof api?.Player?.getProgress === "function") return api.Player.getProgress();
        return 0;
    }

    function getDuration(item) {
        if (!item) return 0;
        return parseInt(
            item.duration?.milliseconds
            || item.metadata?.["duration"]
            || item.duration_ms
            || item.duration
            || 0
        ) || 0;
    }

    function getAlbumArt(item) {
        const uri = item.metadata?.["image_url"]
                 || item.metadata?.["image_xlarge_url"]
                 || item.metadata?.["image_large_url"]
                 || item.images?.[0]?.url
                 || item.album?.images?.[0]?.url
                 || "";
        if (uri.startsWith("spotify:image:")) {
            return "https://i.scdn.co/image/" + uri.replace("spotify:image:", "");
        }
        return uri;
    }

    // ── 3. Player Controls ─────────────────────────────────────────────
    function doControl(action, payload) {
        const api = window.Spicetify || window.Spotikit;
        if (playerAPI) {
            try {
                if (action === "next") return playerAPI.skipToNext?.({});
                if (action === "prev") return playerAPI.skipToPrevious?.({});
                if (action === "pause") return playerAPI.pause?.({});
                if (action === "play") return playerAPI.resume?.({});
                if (action === "toggle") return isPlayerPlaying() ? playerAPI.pause?.({}) : playerAPI.resume?.({});
                if (action === "seek") return playerAPI.seekTo?.(payload);
                if (action === "shuffle") return playerAPI.setShuffle?.(!getPlayerState()?.shuffle);
                if (action === "repeat") {
                    const cur = getPlayerState()?.repeat || 0;
                    return playerAPI.setRepeat?.((cur + 1) % 3);
                }
            } catch (e) {}
        }
        if (api?.Player) {
            if (action === "next") api.Player.next?.();
            else if (action === "prev") api.Player.back?.();
            else if (action === "pause") api.Player.pause?.();
            else if (action === "play") api.Player.play?.();
            else if (action === "toggle") api.Player.togglePlay?.();
            else if (action === "seek") api.Player.seek?.(payload);
            else if (action === "shuffle") api.Player.toggleShuffle?.();
            else if (action === "repeat") api.Player.toggleRepeat?.();
            else if (action === "like") api.Player.toggleHeart?.();
        }
    }

    // ── 4. Lyrics Fetching (Spotify Cosmos -> LRCLIB Fallback) ─────────
    async function fetchLyrics(item, trackUri) {
        const trackId = trackUri.split(":").pop();
        const title = item.metadata?.["title"] || item.name || "";
        const artist = item.metadata?.["artist_name"]
            || (Array.isArray(item.artists) ? item.artists.map(a => a.name).join(", ") : "");
        const album = item.metadata?.["album_title"] || item.album?.name || "";
        const durSec = Math.round(getDuration(item) / 1000);

        const cClient = cosmosAPI || (window.Spicetify || window.Spotikit)?.CosmosAsync;
        if (cClient?.get) {
            try {
                const res = await cClient.get(
                    `https://spclient.wg.spotify.com/color-lyrics/v2/track/${trackId}?format=json&market=from_token`
                );
                const lines = res?.lyrics?.lines;
                const syncType = res?.lyrics?.syncType;
                if (lines?.length) {
                    if (syncType === "LINE_SYNCED") {
                        const synced = lines
                            .map(l => ({ startMs: Number(l.startTimeMs) || 0, text: l.words || "" }))
                            .filter(l => l.text.trim().length > 0);
                        if (synced.length) return { source: "spotify", lyrics: { mode: "synced", synced, plain: synced.map(l => l.text) } };
                    }
                    const plain = lines.map(l => l.words || "").filter(t => t.trim().length > 0);
                    if (plain.length) return { source: "spotify", lyrics: { mode: "plain", synced: [], plain } };
                }
            } catch (e) {}
        }

        if (title && artist) {
            try {
                const params = new URLSearchParams({
                    track_name: title,
                    artist_name: artist,
                    ...(album ? { album_name: album } : {}),
                    ...(durSec > 0 ? { duration: String(durSec) } : {})
                });
                const resp = await fetch(`https://lrclib.net/api/get?${params.toString()}`);
                if (resp.ok) {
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
                }
            } catch (e) {}
        }

        return null;
    }

    async function sendTrackAndLyrics(item) {
        const trackUri = item?.uri;
        if (!trackUri || fetchingUris.has(trackUri)) return;

        const title = item.metadata?.["title"] || item.name || "";
        const artist = item.metadata?.["artist_name"]
            || (Array.isArray(item.artists) ? item.artists.map(a => a.name).join(", ") : "");
        const album = item.metadata?.["album_title"] || item.album?.name || "";
        const durMs = getDuration(item);

        send({
            type: "track_change",
            track_uri: trackUri,
            title,
            artist,
            album,
            album_art: getAlbumArt(item),
            duration_ms: durMs
        });

        if (!trackUri.startsWith("spotify:track:")) {
            currentLyrics = null;
            send({ type: "lyrics", track_uri: trackUri, source: "none", mode: "none", synced: [], plain: [] });
            return;
        }

        fetchingUris.set(trackUri, true);
        try {
            const found = await fetchLyrics(item, trackUri);
            if (getCurrentItem()?.uri !== trackUri) return;
            currentLyrics = found ? found.lyrics : null;
            send({
                type: "lyrics",
                track_uri: trackUri,
                source: found ? found.source : "none",
                ...(found ? found.lyrics : { mode: "none", synced: [], plain: [] })
            });
        } finally {
            fetchingUris.delete(trackUri);
        }
    }

    // ── 5. WebSocket & Heartbeat ───────────────────────────────────────
    function send(obj) {
        if (ws?.readyState === WebSocket.OPEN) {
            try { ws.send(JSON.stringify(obj)); } catch (e) {}
        }
    }

    function reportState() {
        const item = getCurrentItem();
        if (!item) return;
        const durMs = getDuration(item);
        const playing = isPlayerPlaying();
        send({
            type: "position",
            position_ms: songPosition(),
            duration_ms: durMs,
            is_playing: playing
        });
        if (!playing) send({ type: "paused" });
        wasPlaying = playing;
    }

    function sendPlayerState() {
        const st = getPlayerState();
        const volume = typeof playbackAPI?._volume === "number" ? playbackAPI._volume : 1;
        send({
            type: "player_state",
            volume: Math.round(Math.min(1, Math.max(0, volume)) * 1000) / 1000,
            shuffle: !!st?.shuffle,
            repeat: Number(st?.repeat) || 0,
            liked: false
        });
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
            lastTrackUri = "";
            scanWebpack();
            send({ type: "hello", version: BRIDGE_VERSION });
            sendPlayerState();

            // Diagnostic check: if Webpack still didn't find the player, send a visible status track so we know!
            const item = getCurrentItem();
            if (!item?.uri) {
                send({
                    type: "track_change",
                    track_uri: "spotify:track:spotikit_diag",
                    title: playerAPI ? "Bridge Connected (Play a Song)" : "SpotiKit Sandbox Detected",
                    artist: "Statusify Bridge v" + BRIDGE_VERSION,
                    album: "SpotiKit",
                    album_art: "",
                    duration_ms: 60000
                });
                return;
            }

            lastTrackUri = item.uri;
            const posMs = songPosition();
            const durMs = getDuration(item);
            const playing = isPlayerPlaying();
            await sendTrackAndLyrics(item);
            send({ type: "position", position_ms: posMs, duration_ms: durMs, is_playing: playing });
            if (!playing) send({ type: "paused" });
        };

        ws.onmessage = async (ev) => {
            try {
                const msg = JSON.parse(ev.data);
                if (msg.type === "request_state") {
                    lastTrackUri = "";
                    sendPlayerState();
                    const item = getCurrentItem();
                    if (item?.uri) {
                        lastTrackUri = item.uri;
                        const posMs = songPosition();
                        const durMs = getDuration(item);
                        const playing = isPlayerPlaying();
                        await sendTrackAndLyrics(item);
                        send({ type: "position", position_ms: posMs, duration_ms: durMs, is_playing: playing });
                        if (!playing) send({ type: "paused" });
                    }
                } else if (msg.type === "skip_track") {
                    doControl("next");
                } else if (msg.type === "player") {
                    if (msg.action === "next") doControl("next");
                    else if (msg.action === "prev") doControl("prev");
                    else if (msg.action === "pause") doControl("pause");
                    else if (msg.action === "play") doControl("play");
                    else if (msg.action === "shuffle") doControl("shuffle");
                    else if (msg.action === "repeat") doControl("repeat");
                    else if (msg.action === "like") doControl("like");
                    else doControl("toggle");
                    setTimeout(reportState, 150);
                } else if (msg.type === "seek") {
                    const ms = Math.max(0, parseInt(msg.position_ms || 0));
                    doControl("seek", ms);
                    setTimeout(reportState, 120);
                } else if (msg.type === "skip_instrumental") {
                    if (!currentLyrics || currentLyrics.mode !== "synced" || !currentLyrics.synced?.length) return;
                    const posMs = songPosition();
                    const nextLine = currentLyrics.synced.find(line => line.startMs > posMs + 500);
                    if (nextLine) doControl("seek", nextLine.startMs);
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
        if (!playerAPI) scanWebpack();
        const item = getCurrentItem();
        if (!item?.uri) return;

        const trackUri = item.uri;
        const posMs = songPosition();
        const durMs = getDuration(item);
        const playing = isPlayerPlaying();

        if (!playing) {
            if (wasPlaying) send({ type: "paused" });
            wasPlaying = false;
            send({ type: "position", position_ms: posMs, duration_ms: durMs, is_playing: false });
            return;
        }
        wasPlaying = true;

        if (trackUri !== lastTrackUri) {
            lastTrackUri = trackUri;
            sendTrackAndLyrics(item);
        }

        send({ type: "position", position_ms: posMs, duration_ms: durMs, is_playing: playing });
    }

    scanWebpack();
    connect();
    setInterval(tick, 500);
})();
