(async () => {
    while (!window.Spicetify?.Player || !window.Spicetify?.CosmosAsync) {
        await new Promise(r => setTimeout(r, 300));
    }

    const BRIDGE_VERSION = "1.0.0";
    const ASK_TIMEOUT_MS = 2000;
    const STEADY_MS = 150;
    const FIX_MIN_MS = 120;

    let ws = null;
    let reconnectTimer = null;
    let reconnectAttempt = 0;
    let lastTrackUri = "";
    let currentLyrics = null;
    let askedAt = 0;
    let lastAnswer = null;
    let positionFix = { key: "", ms: 0 };
    const fetchingUris = new Map();

    function abandonStaleFetches(keepUri) {
        for (const [uri, ctl] of fetchingUris.entries()) {
            if (uri !== keepUri) {
                ctl.abort();
                fetchingUris.delete(uri);
            }
        }
    }

    function reportKey() {
        const st = Spicetify.Player.origin?._state;
        return `${Spicetify.Player.data?.item?.uri}|${st?.timestamp}|${st?.positionAsOfTimestamp}`;
    }

    function songPosition() {
        const p = Spicetify.Player.getProgress();
        return positionFix.ms && positionFix.key === reportKey() ? Math.max(0, Math.round(p + positionFix.ms)) : p;
    }

    async function checkPosition() {
        const player = Spicetify.Platform?.PlayerAPI?._contextPlayer;
        if (typeof player?.getPositionState !== "function" || Spicetify.Platform?.PlaybackAPI?._isLocal === false) return;
        const start = Date.now();
        if (askedAt && start - askedAt < ASK_TIMEOUT_MS) return;
        askedAt = start;
        const key = reportKey();
        try {
            const pos = Number((await player.getPositionState({}))?.position);
            if (askedAt !== start) return;
            const now = Date.now();
            if (!Number.isFinite(pos) || key !== reportKey() || !Spicetify.Player.isPlaying()) return;
            const at = (start + now) / 2;
            const before = lastAnswer;
            lastAnswer = { key, at, pos };
            if (before?.key !== key || Math.abs((pos - before.pos) - (at - before.at)) > STEADY_MS) return;
            const off = pos - (Spicetify.Player.getProgress() - (now - at));
            positionFix = { key, ms: Math.abs(off) >= FIX_MIN_MS ? off : 0 };
        } catch (e) {
        } finally {
            if (askedAt === start) askedAt = 0;
        }
    }

    const FREEZE_MS = 700;
    const RESYNC_AFTER_MS = 1000;
    const RESYNC_EVERY_MS = 10000;
    let resyncTimer = null;
    let resyncedAt = 0;

    function onFreeze() {
        if (resyncTimer) return;
        const wait = Math.max(RESYNC_AFTER_MS, resyncedAt + RESYNC_EVERY_MS - Date.now());
        resyncTimer = setTimeout(async () => {
            resyncTimer = null;
            const api = Spicetify.Platform?.PlayerAPI;
            if (typeof api?.seekBy !== "function" || !Spicetify.Player.isPlaying()
                || Spicetify.Platform?.PlaybackAPI?._isLocal === false) return;
            resyncedAt = Date.now();
            try {
                await api.seekBy(0);
                console.log("[LyricsBridge] Resynced after a freeze.");
            } catch (e) {}
        }, wait);
    }

    function watchForFreezes() {
        try {
            const src = `let last = Date.now(); setInterval(() => { const now = Date.now(); if (now - last > ${FREEZE_MS}) postMessage(now - last); last = now; }, 250);`;
            const w = new Worker(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
            w.onmessage = onFreeze;
        } catch (e) {}
    }

    function connect() {
        if (ws?.readyState === WebSocket.OPEN) return;
        ws = new WebSocket("ws://127.0.0.1:8765");

        ws.onopen = async () => {
            console.log("[LyricsBridge] Connected.");
            clearTimeout(reconnectTimer);
            reconnectAttempt = 0;
            lastTrackUri = "";
            send({ type: "hello", version: BRIDGE_VERSION });
            sendPlayerState(true);
            for (let attempt = 0; attempt < 8; attempt++) {
                if (ws?.readyState !== WebSocket.OPEN) break;
                const item = Spicetify.Player.data?.item;
                const uri = item?.uri;
                console.log(`[LyricsBridge] startup attempt ${attempt} — uri:`, uri);
                if (uri) {
                    lastTrackUri = uri;
                    const posMs = songPosition();
                    const durMs = parseInt(item.metadata?.["duration"] || item.duration_ms || 0);
                    const playing = Spicetify.Player.isPlaying();
                    await sendTrackAndLyrics(item);
                    send({ type: "position", position_ms: posMs, duration_ms: durMs, is_playing: playing });
                    if (!playing) send({ type: "paused" });
                    break;
                }
                await new Promise(r => setTimeout(r, 300));
            }
        };

        ws.onmessage = async (ev) => {
            try {
                const msg = JSON.parse(ev.data);
                if (msg.type === "request_state") {
                    lastTrackUri = "";
                    sendPlayerState(true);
                    const item = Spicetify.Player.data?.item;
                    if (item?.uri) {
                        lastTrackUri = item.uri;
                        const posMs = songPosition();
                        const durMs = parseInt(item.metadata?.["duration"] || item.duration_ms || 0);
                        const playing = Spicetify.Player.isPlaying();
                        await sendTrackAndLyrics(item);
                        send({ type: "position", position_ms: posMs, duration_ms: durMs, is_playing: playing });
                        if (!playing) send({ type: "paused" });
                    }
                } else if (msg.type === "skip_track") {
                    Spicetify.Player.next();
                } else if (msg.type === "player") {
                    const P = Spicetify.Player;
                    if (msg.action === "next") P.next();
                    else if (msg.action === "prev") P.back();
                    else if (msg.action === "pause") P.pause();
                    else if (msg.action === "play") P.play();
                    else if (msg.action === "shuffle") callPlayer("toggleShuffle");
                    else if (msg.action === "repeat") callPlayer("toggleRepeat");
                    else if (msg.action === "like") callPlayer("toggleHeart");
                    else P.togglePlay();
                    setTimeout(reportState, 150);
                    setTimeout(() => sendPlayerState(true), 400);
                } else if (msg.type === "volume") {
                    const v = Number(msg.value);
                    if (Number.isFinite(v)) callPlayer("setVolume", Math.min(1, Math.max(0, v)));
                    setTimeout(() => sendPlayerState(true), 250);
                } else if (msg.type === "skip_to") {
                    if (msg.uri) {
                        let done = false;
                        const api = Spicetify.Platform?.PlayerAPI;
                        if (typeof api?.skipTo === "function") {
                            try {
                                await api.skipTo({ uri: msg.uri, uid: msg.uid || undefined });
                                done = true;
                            } catch (e) { console.warn("[LyricsBridge] skipTo failed:", e?.message); }
                        }
                        if (!done && typeof Spicetify.Player.playUri === "function") {
                            try { await Spicetify.Player.playUri(msg.uri); } catch (e) {}
                        }
                        setTimeout(reportState, 300);
                    }
                } else if (msg.type === "seek") {
                    const ms = Math.max(0, parseInt(msg.position_ms || 0));
                    Spicetify.Player.seek(ms);
                    setTimeout(reportState, 120);
                } else if (msg.type === "skip_instrumental") {
                    if (!currentLyrics || currentLyrics.mode !== "synced" || !currentLyrics.synced?.length) {
                        console.log("[LyricsBridge] Skip instrumental: no synced lyrics available");
                        return;
                    }
                    const posMs = songPosition();
                    const nextLine = currentLyrics.synced.find(line => line.startMs > posMs + 500);
                    if (nextLine) {
                        console.log(`[LyricsBridge] Skip instrumental: seeking from ${posMs}ms to ${nextLine.startMs}ms`);
                        Spicetify.Player.seek(nextLine.startMs);
                    } else {
                        console.log("[LyricsBridge] Skip instrumental: no next lyric found");
                    }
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

    function send(obj) {
        if (ws?.readyState === WebSocket.OPEN) {
            try { ws.send(JSON.stringify(obj)); } catch (e) {}
        }
    }

    function getAlbumArt(item) {
        const uri = item.metadata?.["image_url"]
                 || item.metadata?.["image_xlarge_url"]
                 || item.metadata?.["image_large_url"];
        if (uri?.startsWith("spotify:image:"))
            return `https://i.scdn.co/image/${uri.replace("spotify:image:", "")}`;
        return uri || item.album?.images?.[0]?.url || "";
    }

    const COSMOS_TIMEOUT_MS = 5000;
    const RESOLVER_WAIT_MS = 30000;
    const RESOLVER_POLL_MS = 1500;

    async function cosmosGetWhenReady(url, trackUri, quiet = false, signal = null) {
        const deadline = Date.now() + RESOLVER_WAIT_MS;
        let noted = false;
        for (;;) {
            if (signal?.aborted) return null;
            let timer;
            try {
                return await Promise.race([
                    Spicetify.CosmosAsync.get(url),
                    new Promise((_, rej) => {
                        timer = setTimeout(() => rej(Object.assign(new Error("color-lyrics request timed out"), { timedOut: true })), COSMOS_TIMEOUT_MS);
                    }),
                ]);
            } catch (e) {
                if (signal?.aborted) return null;
                if (!/Resolver not found/i.test(e?.message || "") || Date.now() >= deadline) throw e;
                if (!noted) {
                    noted = true;
                    if (!quiet)
                        send({ type: "lyrics_debug", message: "Spotify is still starting up — waiting to fetch its lyrics" });
                }
                await new Promise(r => setTimeout(r, RESOLVER_POLL_MS));
                if (quiet || Spicetify.Player.data?.item?.uri !== trackUri) return null;
            } finally {
                clearTimeout(timer);
            }
        }
    }

    async function fetchSpotifyLyrics(trackUri, quiet = false, pass = {}, signal = null) {
        const trackId = trackUri.split(":").pop();
        const dbg = (m) => { if (!quiet) send({ type: "lyrics_debug", message: m }); };
        try {
            const res = await cosmosGetWhenReady(
                `https://spclient.wg.spotify.com/color-lyrics/v2/track/${trackId}?format=json&market=from_token`,
                trackUri, quiet, signal
            );
            if (res === null) return null;
            const lines = res?.lyrics?.lines;
            const syncType = res?.lyrics?.syncType;
            if (!lines?.length) {
                dbg(`Spotify: no lyrics for ${trackId} (syncType: ${syncType || "none"})`);
                return null;
            }
            if (syncType === "LINE_SYNCED") {
                const synced = lines
                    .map(l => ({ startMs: Number(l.startTimeMs) || 0, text: l.words || "" }))
                    .filter(l => l.text.trim().length > 0);
                return synced.length ? { source: "spotify", lyrics: { mode: "synced", synced, plain: synced.map(l => l.text) } } : null;
            }
            const plain = lines.map(l => l.words || "").filter(t => t.trim().length > 0);
            return plain.length ? { source: "spotify", lyrics: { mode: "plain", synced: [], plain } } : null;
        } catch (e) {
            if (e?.timedOut) pass.timedOut = true;
            dbg(`Spotify lyrics error: ${e?.message || e}`);
            return null;
        }
    }

    async function fetchLyricsOnce(trackUri, quiet = false, pass = {}, signal = null) {
        if (!trackUri.startsWith("spotify:track:")) return null;
        return await fetchSpotifyLyrics(trackUri, quiet, pass, signal);
    }

    async function sendTrackAndLyrics(item) {
        const trackUri = item?.uri;
        if (!trackUri || fetchingUris.has(trackUri)) return;

        const title = item.metadata?.["title"] || item.name || "";
        const artist = item.metadata?.["artist_name"]
            || (Array.isArray(item.artists) ? item.artists.map(a => a.name).join(", ") : "");
        const album = item.metadata?.["album_title"] || item.album?.name || "";
        const durMs = parseInt(item.metadata?.["duration"] || item.duration_ms || 0);

        send({
            type: "track_change",
            track_uri: trackUri,
            title,
            artist,
            album,
            album_art: getAlbumArt(item),
            duration_ms: durMs
        });

        const ctl = new AbortController();
        fetchingUris.set(trackUri, ctl);
        const abandoned = () => ctl.signal.aborted || Spicetify.Player.data?.item?.uri !== trackUri;

        try {
            let found = null;
            let attempts = 0;
            for (let i = 0; i < 2; i++) {
                if (abandoned()) return;
                if (i > 0) {
                    await new Promise(r => setTimeout(r, 1500));
                    if (Spicetify.Player.data?.item?.uri !== trackUri) {
                        console.log("[LyricsBridge] Track changed during retry — abandoning");
                        return;
                    }
                }
                const pass = {};
                attempts++;
                found = await fetchLyricsOnce(trackUri, false, pass, ctl.signal);
                if (abandoned()) return;
                if (found) break;
                if (pass.timedOut) break;
            }

            if (!found) {
                send({
                    type: "lyrics_debug",
                    message: `No lyrics found for "${title}" after ${attempts} attempt${attempts === 1 ? "" : "s"}`
                });
            }

            currentLyrics = found ? found.lyrics : null;
            if (found) {
                console.log(`[LyricsBridge] Stored ${found.lyrics.synced?.length || 0} synced lyrics in memory`);
            }

            send({
                type: "lyrics",
                track_uri: trackUri,
                source: found ? found.source : "none",
                ...(found ? found.lyrics : { mode: "none", synced: [], plain: [] })
            });

            if (Spicetify.Player.data?.item?.uri === trackUri) {
                schedulePrefetch();
                fetchBeats(trackUri);
            }
        } finally {
            if (fetchingUris.get(trackUri) === ctl) fetchingUris.delete(trackUri);
        }
    }

    function reportState() {
        const item = Spicetify.Player.data?.item;
        if (!item) return;
        const durMs = parseInt(item.metadata?.["duration"] || item.duration_ms || 0);
        const playing = Spicetify.Player.isPlaying();
        send({
            type: "position",
            position_ms: songPosition(),
            duration_ms: durMs,
            is_playing: playing
        });
        if (!playing) send({ type: "paused" });
        wasPlaying = playing;
    }

    let wasPlaying = true;

    function callPlayer(name, ...args) {
        try {
            const P = Spicetify.Player;
            return typeof P?.[name] === "function" ? P[name](...args) : undefined;
        } catch (e) { return undefined; }
    }

    function readPlayerState() {
        let volume = Number(callPlayer("getVolume"));
        if (!Number.isFinite(volume)) volume = 1;
        volume = Math.round(Math.min(1, Math.max(0, volume)) * 1000) / 1000;
        let repeat = parseInt(callPlayer("getRepeat"));
        if (!(repeat >= 0 && repeat <= 2)) repeat = 0;
        return {
            type: "player_state",
            volume,
            shuffle: !!callPlayer("getShuffle"),
            repeat,
            liked: !!callPlayer("getHeart")
        };
    }

    let lastPlayerStateSig = "";
    function sendPlayerState(force) {
        const st = readPlayerState();
        const sig = JSON.stringify(st);
        if (!force && sig === lastPlayerStateSig) return;
        lastPlayerStateSig = sig;
        send(st);
    }

    const QUEUE_MAX = 10;

    function queueTrack(t) {
        const ct = t?.contextTrack || t;
        const uri = ct?.uri || "";
        if (!uri.startsWith("spotify:") || uri.includes(":delimiter") || uri.startsWith("spotify:ad:"))
            return null;
        const md = ct.metadata || t.metadata || {};
        if (md.hidden === "true") return null;
        const artists = ct.artists || t.artists;
        const images = ct.album?.images || ct.images || [];
        return {
            uri,
            uid: ct.uid || t.uid || "",
            title: md.title || ct.name || "",
            artist: md.artist_name || (Array.isArray(artists) ? artists.map(a => a?.name).filter(Boolean).join(", ") : ""),
            album_art: getAlbumArt({ metadata: md, album: { images } }),
            duration_ms: parseInt(md.duration || ct.duration_ms || ct.duration?.milliseconds || 0) || 0,
        };
    }

    function readQueue() {
        const sources = [
            () => Spicetify.Player.data?.nextItems,
            () => Spicetify.Queue?.nextTracks,
            () => {
                const q = Spicetify.Platform?.PlayerAPI?._queue?._queueState;
                return q ? [...(q.queued || []), ...(q.nextUp || [])] : null;
            },
        ];
        for (const src of sources) {
            let raw = null;
            try { raw = src(); } catch (e) {}
            if (!Array.isArray(raw) || !raw.length) continue;
            const out = [];
            for (const t of raw) {
                const q = queueTrack(t);
                if (q) out.push(q);
                if (out.length >= QUEUE_MAX) break;
            }
            return out;
        }
        return [];
    }

    let lastQueueSig = "";
    function sendQueue(force) {
        const tracks = readQueue();
        const sig = tracks.map(t => t.uri + "|" + t.uid).join(",");
        if (!force && sig === lastQueueSig) return;
        const nextChanged = (tracks[0]?.uri || "") !== lastQueueSig.split("|")[0];
        lastQueueSig = sig;
        send({ type: "queue", tracks });
        if (nextChanged && !force) schedulePrefetch();
    }

    const PREFETCH_DELAY_MS = 4000;
    const prefetchTried = new Set();
    let prefetchTimer = null;

    function schedulePrefetch() {
        clearTimeout(prefetchTimer);
        prefetchTimer = setTimeout(() => { prefetchNext().catch(() => {}); }, PREFETCH_DELAY_MS);
    }

    async function prefetchNext() {
        if (fetchingUris.size) return;
        const cur = Spicetify.Player.data?.item?.uri;
        const uri = readQueue()[0]?.uri || "";
        if (!uri.startsWith("spotify:track:") || uri === cur || prefetchTried.has(uri)) return;
        prefetchTried.add(uri);
        if (prefetchTried.size > 200) prefetchTried.delete(prefetchTried.values().next().value);
        const found = await fetchLyricsOnce(uri, true);
        if (!found) return;
        send({ type: "lyrics_prefetch", track_uri: uri, source: found.source, ...found.lyrics });
    }

    const beatsTried = new Set();
    async function fetchBeats(trackUri) {
        if (typeof Spicetify.getAudioData !== "function" || beatsTried.has(trackUri)) return;
        beatsTried.add(trackUri);
        if (beatsTried.size > 200) beatsTried.delete(beatsTried.values().next().value);
        try {
            const d = await Spicetify.getAudioData(trackUri);
            const beats = (Array.isArray(d?.beats) ? d.beats : [])
                .map(b => Math.round(Number(b?.start) * 1000))
                .filter(Number.isFinite);
            if (!beats.length) return;
            send({ type: "beats", track_uri: trackUri, tempo: Number(d?.track?.tempo) || 0, beats });
        } catch (e) {}
    }

    let tickCount = 0;

    async function tick() {
        if (++tickCount % 4 === 0) {
            try { sendQueue(false); sendPlayerState(false); } catch (e) {}
        }
        const data = Spicetify.Player.data;
        if (!data?.item) return;

        const item = data.item;
        const trackUri = item.uri || "";
        const posMs = songPosition();
        const durMs = parseInt(item.metadata?.["duration"] || item.duration_ms || 0);
        const playing = Spicetify.Player.isPlaying();

        if (!playing) {
            if (wasPlaying) send({ type: "paused" });
            wasPlaying = false;
            send({ type: "position", position_ms: posMs, duration_ms: durMs, is_playing: false });
            return;
        }
        wasPlaying = true;
        checkPosition();

        if (trackUri !== lastTrackUri) {
            lastTrackUri = trackUri;
            sendTrackAndLyrics(item);
        }

        send({ type: "position", position_ms: posMs, duration_ms: durMs, is_playing: playing });
    }

    setInterval(tick, 500);
    watchForFreezes();
    Spicetify.Player.addEventListener("songchange", () => {
        lastTrackUri = "";
        currentLyrics = null;
        abandonStaleFetches(Spicetify.Player.data?.item?.uri);
        tick().catch(() => {});
    });
    Spicetify.Player.addEventListener("onplaypause", () => { tick().catch(() => {}); });
    connect();
})();
