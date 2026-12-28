(async () => {
Spicetify.Player.origin?._state;
        return `${Spicetify.Player.data?.item?.uri}|${st?.timestamp}|${st?.positionAsOfTimestamp}`;
    }

    function songPosition() {
        const p = Spicetify.Player.getProgress();
        return positionFix.ms && positionFix.key === reportKey() ? Math.max(0, Math.round(p + positionFix.ms)) : p;
    }

    async function checkPosition() {
        const player = Spicetify.Platform?.PlayerAPI?._contextPlayer;
        // Playing on another device: this PC's player has nothing to say.
        if (typeof player?.getPositionState !== "function" || Spicetify.Platform?.PlaybackAPI?._isLocal === false) return;
        const start = Date.now();
        if (askedAt && start - askedAt < ASK_TIMEOUT_MS) return;
        askedAt = start;
        const key = reportKey();
        try {
            const pos = Number((await player.getPositionState({}))?.position);
            if (askedAt !== start) return; // given up on; a newer question is open
            const now = Date.now();
            if (!Number.isFinite(pos) || key !== reportKey() || !Spicetify.Player.isPlaying()) return;
            const at = (start + now) / 2;
            const before = lastAnswer;
            lastAnswer = { key, at, pos };
            // Some builds repeat an old answer. Only one that has moved on
            // with the clock since the answer before it is believed.
            if (before?.key !== key || Math.abs((pos - before.pos) - (at - before.at)) > STEADY_MS) return;
            const off = pos - (Spicetify.Player.getProgress() - (now - at));
            positionFix = { key, ms: Math.abs(off) >= FIX_MIN_MS ? off : 0 };
        } catch (e) { /* not on this build: getProgress() alone, as before */ }
        finally { if (askedAt === start) askedAt = 0; }
    }

    // After a freeze (a very busy PC, sleep) the sound goes on where it
    // stopped, but Spotify's clock has run on, and on Linux nothing passive
    // tells: getPositionState and MPRIS are both ahead until the next seek or
    // pause. A seek by nothing makes the player report again; it costs a gap of
    // about 10 ms, so it is done once per freeze and never as a routine.
    // A worker keeps the time: a page's own timers are also held back when the
    // window is hidden or busy, which is not a freeze.
    const FREEZE_MS = 700;
    const RESYNC_AFTER_MS = 1000;   // let the sound come back first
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
            } catch (e) { /* an ad, or nothing to seek in */ }
        }, wait);
    }

    function watchForFreezes() {
        try {
            const src = `let last = Date.now(); setInterval(() => { const now = Date.now(); if (now - last > ${FREEZE_MS}) postMessage(now - last); last = now; }, 250);`;
            const w = new Worker(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
            w.onmessage = onFreeze;
        } catch (e) { /* no worker: a seek or a pause still puts it right */ }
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
            // Retry loop in case Player.data isn't populated immediately.
            for (let attempt = 0; attempt < 8; attempt++) {
                if (ws?.readyState !== WebSocket.OPEN) break;
                const item = Spicetify.Player.data?.item;
                const uri  = item?.uri;
                console.log(`[LyricsBridge] startup attempt ${attempt} — uri:`, uri);
                if (uri) {
                    lastTrackUri = uri;
                    const posMs   = songPosition();
                    const durMs   = parseInt(item.metadata?.["duration"] || item.duration_ms || 0);
                    const playing = Spicetify.Player.isPlaying();
                    // Always send track info — don't gate on isPlaying() which can
                    // transiently return false even when music is playing.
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
                    // Do NOT clear fetchingUris here. onopen has usually just
                    // started a fetch for this very track; clearing the guard
                    // let a second one run alongside it, sending track_change
                    // and lyrics twice. sendTrackAndLyrics' finally{} already
                    // guarantees the set can't wedge.
                    lastTrackUri = "";
                    sendPlayerState(true);
                    const item = Spicetify.Player.data?.item;
                    if (item?.uri) {
                        lastTrackUri = item.uri;
                        const posMs   = songPosition();
                        const durMs   = parseInt(item.metadata?.["duration"] || item.duration_ms || 0);
                        const playing = Spicetify.Player.isPlaying();
                        await sendTrackAndLyrics(item);
                        send({ type: "position", position_ms: posMs, duration_ms: durMs, is_playing: playing });
                        if (!playing) send({ type: "paused" });
                    }
                } else if (msg.type === "skip_track") {
                    Spicetify.Player.next();
                } else if (msg.type === "player") {
                    // Transport buttons in Statusify.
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
                    // Heart/shuffle/repeat settle asynchronously; report the
                    // real values once they have, correcting the app's
                    // optimistic guess if the command didn't take.
                    setTimeout(() => sendPlayerState(true), 400);
                } else if (msg.type === "volume") {
                    const v = Number(msg.value);
                    if (Number.isFinite(v)) callPlayer("setVolume", Math.min(1, Math.max(0, v)));
                    setTimeout(() => sendPlayerState(true), 250);
                } else if (msg.type === "skip_to") {
                    // Jump to a queued track while keeping the play context.
                    // PlayerAPI.skipTo({uri, uid}) is what Spotify's own queue
                    // view uses; playUri is the context-losing last resort.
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
                    // Seek bar and clickable lyric lines in Statusify.
                    const ms = Math.max(0, parseInt(msg.position_ms || 0));
                    Spicetify.Player.seek(ms);
                    setTimeout(reportState, 120);
                } else if (msg.type === "skip_instrumental") {
                    // ── Skip instrumental: seek to the next lyric line ──
                    if (!currentLyrics || currentLyrics.mode !== "synced" || !currentLyrics.synced?.length) {
                        console.log("[LyricsBridge] Skip instrumental: no synced lyrics available");
                        return;
                    }
                    const posMs = songPosition();
                    // Find the first lyric line that starts AFTER the current position
                    const nextLine = currentLyrics.synced.find(line => line.startMs > posMs + 500);
                    if (nextLine) {
                        console.log(`[LyricsBridge] Skip instrumental: seeking from ${posMs}ms to ${nextLine.startMs}ms`);
                        Spicetify.Player.seek(nextLine.startMs);
                    } else {
                        console.log("[LyricsBridge] Skip instrumental: no next lyric found (might be near end of song)");
                    }
                }
            } catch(e) {}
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
            try { ws.send(JSON.stringify(obj)); } catch(e) {}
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

    // A lyric request that has not answered by then is abandoned. The color-lyrics
    // call used to hang ~30 s and the retry doubled it (a 'none' verdict ~66 s in).
    const COSMOS_TIMEOUT_MS = 5000;

    // CosmosAsync fails with "Resolver not found!" until Spotify's internal
    // request router has started. Every Spotify-fallback failure in the logs
    // hit within ~17 s of the bridge connecting, i.e. during Spotify's boot,
    // and a single 3 s retry gave up long before the router was ready. Treat
    // that error as "not ready yet" and keep waiting (up to ~30 s), dropping
    // out early if the user moves on to another track.
    const RESOLVER_WAIT_MS  = 30000;
    const RESOLVER_POLL_MS  = 1500;
    async function cosmosGetWhenReady(url, trackUri, quiet = false, signal = null) {
        const deadline = Date.now() + RESOLVER_WAIT_MS;
        let noted = false;
        for (;;) {
            if (signal?.aborted) return null;
            let timer;
            try {
                // One request that hangs is given up on; a quick "Resolver not
                // found" still falls through to the polling below. (A request
                // whose track has moved on cannot be cancelled, only ignored:
                // its answer is dropped below, and it is not asked again.)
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
                // A prefetch (quiet) is for a track that isn't playing yet;
                // just give up rather than wait on a cold router.
                if (quiet || Spicetify.Player.data?.item?.uri !== trackUri) return null;
            } finally {
                clearTimeout(timer);
            }
        }
    }

    // `pass` is filled in for the caller: timedOut when the request hung.
    // `signal` ends the fetch when the track it is for is no longer playing.
    // quiet: a background prefetch, which writes no log lines.
    async function fetchSpotifyLyrics(trackUri, quiet = false, pass = {}, signal = null) {
        const trackId = trackUri.split(":").pop();
        const dbg = (m) => { if (!quiet) send({ type: "lyrics_debug", message: m }); };
        try {
            const res      = await cosmosGetWhenReady(
                `https://spclient.wg.spotify.com/color-lyrics/v2/track/${trackId}?format=json&market=from_token`,
                trackUri, quiet, signal
            );
            if (res === null) return null;   // track changed while we waited
            const lines    = res?.lyrics?.lines;
            const syncType = res?.lyrics?.syncType;
            if (!lines?.length) {
                dbg(`Spotify: no lyrics for ${trackId} (syncType: ${syncType || "none"})`);
                return null;
            }
            if (syncType === "LINE_SYNCED") {
      
Spicetify.Player.data?.item?.uri !== trackUri) {
                        console.log("[LyricsBridge] Track changed during retry — abandoning");
                        return;
                    }
                }
                const pass = {};
                attempts++;
                found = await fetchLyricsOnce(trackUri, false, pass, ctl.signal);
                if (abandoned()) return;   // the track moved on: its lyrics are nobody's business now
                if (found) break;
                // The retry is for a Spotify that was not ready yet. A request
                // that hung is not that, and would only hang again.
                if (pass.timedOut) break;
            }

            if (!found) {
                send({ type: "lyrics_debug",
                       message: `No lyrics found for "${title}" after ${attempts} attempt${attempts === 1 ? "" : "s"}` });
            }

            // Store lyrics in memory for the skip_instrumental feature.
            currentLyrics = found ? found.lyrics : null;
            if (found) {
                console.log(`[LyricsBridge] Stored ${found.lyrics.synced?.length || 0} synced lyrics in memory`);
            }

            send({ type: "lyrics", track_uri: trackUri,
                   source: found ? found.source : "none",
                   ...(found ? found.lyrics : { mode: "none", synced: [], plain: [] }) });

            // Low-priority extras, only once this track's lyrics are out.
            if (Spicetify.Player.data?.item?.uri === trackUri) {
                schedulePrefetch();
                fetchBeats(trackUri);
            }
        } finally {
            // finally, so a throw anywhere above can't leave the URI wedged in
            // the map — which would block every future fetch for that track.
            // (Not if a newer fetch for the same URI has taken the entry.)
            if (fetchingUris.get(trackUri) === ctl) fetchingUris.delete(trackUri);
        }
    }

    // Position and play state right now, sent after a command so Statusify
    // doesn't wait for the next half-second tick to see the result.
    function reportState() {
        const item = Spicetify.Player.data?.item;
        if (!item) return;
        const durMs = parseInt(item.metadata?.["duration"] || item.duration_ms || 0);
        const playing = Spicetify.Player.isPlaying();
        send({ type: "position", position_ms: songPosition(),
               duration_ms: durMs, is_playing: playing });
        if (!playing) send({ type: "paused" });
        wasPlaying = playing;
    }

    let wasPlaying = true;

    // ── Player state (volume / shuffle / repeat / liked) ─────────
    // Spicetify.Player getters are synchronous and cheap, so they are polled
    // from tick() and only sent when something changed.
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
        return { type: "player_state", volume,
                 shuffle: !!callPlayer("getShuffle"), repeat,
                 liked: !!callPlayer("getHeart") };
    }

    let lastPlayerStateSig = "";
    function sendPlayerState(force) {
        const st  = readPlayerState();
        const sig = JSON.stringify(st);
        if (!force && sig === lastPlayerStateSig) return;
        lastPlayerStateSig = sig;
        send(st);
    }

    // ── Queue ────────────────────────────────────────────────────
    // Spicetify exposes the upcoming tracks in (at least) three shapes,
    // depending on the Spotify version:
    //   Player.data.nextItems      — ProvidedTrack {uri, uid, metadata}
    //   Spicetify.Queue.nextTracks — {contextTrack: {uri, uid, metadata}}
    //   Platform.PlayerAPI internal queue state — {nextUp, queued}
    // Read whichever is there and normalise. Only synchronous reads: tick()
    // must stay cheap.
    const QUEUE_MAX = 10;

    function queueTrack(t) {
        const ct  = t?.contextTrack || t;
        const uri = ct?.uri || "";
        if (!uri.startsWith("spotify:") || uri.includes(":delimiter") || uri.startsWith("spotify:ad:"))
            return null;
        const md = ct.metadata || t.metadata || {};
        if (md.hidden === "true") return null;
        const artists = ct.artists || t.artists;
        const images  = ct.album?.images || ct.images || [];
        return {
            uri, uid: ct.uid || t.uid || "",
            title:  md.title || ct.name || "",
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
        // The user queued/reordered something mid-song: prefetch the new next.
        if (nextChanged && !force) schedulePrefetch();
    }

    // ── Next-track lyric prefetch ────────────────────────────────
    // After the current track's lyrics are out, quietly fetch the next queued
    // track's so Statusify can show them the instant it starts. One attempt
    // per URI; failures say nothing (the normal fetch runs anyway).
    const PREFETCH_DELAY_MS = 4000;
    const prefetchTried = new Set();
    let prefetchTimer = null;

    function schedulePrefetch() {
        clearTimeout(prefetchTimer);
        prefetchTimer = setTimeout(() => { prefetchNext().catch(() => {}); }, PREFETCH_DELAY_MS);
    }

    async function prefetchNext() {
        // Never compete with a real fetch for the playing track.
        if (fetchingUris.size) return;
        const cur  = Spicetify.Player.data?.item?.uri;
        const uri  = readQueue()[0]?.uri || "";
        if (!uri.startsWith("spotify:track:") || uri === cur || prefetchTried.has(uri)) return;
        prefetchTried.add(uri);
        if (prefetchTried.size > 200) prefetchTried.delete(prefetchTried.values().next().value);
        const found = await fetchLyricsOnce(uri, true);
        if (!found) return;
        send({ type: "lyrics_prefetch", track_uri: uri, source: found.source, ...found.lyrics });
    }

    // ── Beats ────────────────────────────────────────────────────
    // Spicetify.getAudioData() wraps Spotify's audio-analysis endpoint, which
    // is deprecated and usually fails. Try once per track, silently.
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
        } catch (e) { /* expected: the endpoint is deprecated */ }
    }

    let tickCount = 0;

    async function tick() {
        // Queue and player state change without events we can rely on;
        // polling them every ~2 s is a handful of sync getter calls.
        if (++tickCount % 4 === 0) {
            try { sendQueue(false); sendPlayerState(false); } catch (e) {}
        }
        const data = Spicetify.Player.data;
        if (!data?.item) return;

        const item     = data.item;
        const trackUri = item.uri || "";
        const posMs    = songPosition();
        const durMs    = parseInt(item.metadata?.["duration"] || item.duration_ms || 0);
        const playing  = Spicetify.Player.isPlaying();

        if (!playing) {
            // "paused" once per pause, not every tick: each one made Statusify
            // close the play record and repaint. The position still goes out
            // (as not playing), so a seek while paused shows up.
            if (wasPlaying) send({ type: "paused" });
            wasPlaying = false;
            send({ type: "position", position_ms: posMs, duration_ms: durMs, is_playing: false });
            return;
        }
        wasPlaying = true;
        checkPosition();

        // New track (or just connected) — send full track+lyrics
        if (trackUri !== lastTrackUri) {
            lastTrackUri = trackUri;
            sendTrackAndLyrics(item);  // async, don't await so tick stays fast
        }

        send({ type: "position", position_ms: posMs, duration_ms: durMs, is_playing: playing });
    }

    setInterval(tick, 500);
    watchForFreezes();
    Spicetify.Player.addEventListener("songchange", () => {
        lastTrackUri = ""; currentLyrics = null;
        abandonStaleFetches(Spicetify.Player.data?.item?.uri);
        tick().catch(() => {});
    });
    // Both events come straight from Spotify's own player update (not a
    // timer), so a track change, pause or resume is reported at once instead
    // of on the next tick. The 500 ms interval stays as the heartbeat and
    // notices seeks, which have no event.
    Spicetify.Player.addEventListener("onplaypause", () => { tick().catch(() => {}); });
    connect();
})();^\s*(\d+)x(\d+)\+(-?\d+)\+(-?\d+)\s*$     9�@          H   h   \+(-?\d+)\+(-?\d+)\s*$  9�@          @   Y   ��@          �     ��@          �  @   ��@          �  "   settings: unknown setting � src\features\settings.rs duration  � �@          �  &   HOMEpng � �@          p     $�@          �      $�@          �   7   state not managed for field `�` on command `�6`. You must call `.manage()` before using this command Error deserializing 'plugins.�#' within your Tauri configuration: �     P��@          �     P��@          �     P��@          �     P��@          �  
   P��@          �     P��@          �     Could not open �: � +Couldn't open your browser. The address is � Startup change failed: �   �@          �  %   �@          �     �%�@          |     �%�@          {  )   �%�@          }     �%�@          c  )   �%�@          h  %   C:\Users\runneradmin\.cargo\registry\src\index.crates.io-1949cf8c6b5b557f\image-0.25.10\src\io\encoder.rs       峠@   
       b      峠@   
       g      峠@   
       Y   #   峠@   
       O      %Y-%m-%d %H:%M:%S�  �
        峠@   
       2   #   statusify-rs.log.envStatusify 3.5.8 · data in � (�) "Could not create the data folder: �                        /assets/mini-DULtlnvJ.cssT �\����U���0�b��^�}�_��&�Gg�.�{��*I��U��uw�7��D��B� ؊���fc/�^�6!|����J�[
�%��>�m����1+
8
#_Ô�����S��q�bG}�
G�Bigϴ ?�-���D,ĭ�Ts��c���M�B(ъ�Ҿ�՚�V ��k��i��eB��!	�'I�k�)��E��/"F�R��;��0��[��-�΅�l?���Je�!�-G�E��0ӈ����qh����"�5ȳ�����H�(�t�|�$����#]Ӣ,��J�G���@���㺜Z�v�̅����j���cvǔ�=c��*<GWi$'�ޓ��y/�m�f/;[�a�-�D4�F�]X�2Q�W�u%� �r�5�`���~	���
ժ��QA��S�%؈�d�D&,K�f֋���`A�G�ƒ��r��i�j�Y?ŕq-�U��R��IU�����V����Bɔ"Cת��}e�c�,�nA�-�jd�6�Nr@�@�[gv���lV݂�F{�X��I[��.�T��V��2��9ڜyu��#�lws�)�!���Qws[߰�R����v���nFǗp�TA� r��e1pJR?��t�}�+�����y�K���H@-��
@���9�.��\�S����̀4�>�-q��ң��O�h�%VId�h ���$Ih���$�E:D�n���6�tt�'j�}���&්Z�y~E�۟�xF7s_ͯ]��n�M���9��,�._I�W��������h/��x��v�
$��V ;M� X�i\��i�Eng.|8��%I}���[�)�k�{�����B+}�x�C)�d{MB9�T3�!LP��-�X�+?�y��P^�3�He� /n�=D�rP �VQ'T�h�t��
��)�qq�h�]l
�*!�2��#�"�o똒ce��e�V4��;'b0��� !�Ƀ7�2���@,�Oq�(;�fJ��oU�Yq�2�O�{<�wΘ!�`�w��>jj���))Q�Ö��f��֑\ܐ�d�X�4�io�o� �5PI4���?W��lK�Siݢ<EL][w\�Oh��4�d���H�8-���X�s�-~䞋�1X'M?�H���C�I<��󯤂d��e��� Ҋ�"��q�{K.&����2sk����p�9��Dw�����ͣ�Q_��/assets/mini-6AyILKDb.jsb �ޖ��+d�ұ
������,��`���$�� �s������:�:�xK03��D1�{�I�$"�%��hZ�m<
q�Y��X{0A���^��mѢ����C���nȿ�����w�ݿO�����8��0�Te%n��,d:�����&�ڴ����<~��l�r���ZQr�X��E�9%G�'MW��D�i�5M��K� �9���rQ��CE4h�:��t�0�hT� ��b����$�Ð�rN�8�\��\NW׍^���X�����
�pb�?b��z���M��_R�+�3���1�ܫA���F�T AW�|�|Ǽ0�ˢ��]�,p%�^�I0�A�e$b�5�*���7� F[,�i�isx��GJR��j_Ȣ�f�A�#�+�/�o@�)S�i6�)�+�-%2�)��8�������9��所����fZ�	�D^�@���<i%�N���*�,}����W^�*m�ds����QoµL�QE��C�e�'}���دXN��dU��3�����h��:a� 
�	
��ԬU�{F�@�x$�Ce�>ӏ��fd��(B��Q�d�2��������C�ޱ�;��LD�]�g��u%���!z"�B�q��C#`P�����PP��Dց����C[Եi�={pI�Lb�� ��Fp�E!g�D�5�\��x"2QZY�*dW�O8��>@�?~���?� 
iM��#5�c�^KE�/����R�W�Y��G`����k�F^�� �V��֟U��g����D<En���Jɞz�D&+X��
,`Jvc1�	|��!o3臷�o
Ӧ�f�B�����> ��z�9��Ż�������kҦ�V��qe�,�V! �j7=c+0�@���{����a.��L�|��Z��v������0!���M�WWm�P�� V�n×b�r��yQ�"@����T9�T��P�,���ָ4M���~�.�i������c��X%���,����S�S��,�G��[Vh���� ��O��R����+Ă����I�	k�f�ۼv�x��FHHH�
��L�N�l�"~�5�SS=Gց!��9���OޒO���0e/��\ӵ.$��g�xk�P�`�i���:#]���,El:chi�7|�-�ƂlJ��n=�7�g5͢���MJ���
�����)~�?����xt������sڿ��\����Y#��D,KW�Q7�v�X�N�JNcŶ^@r��cpt&8���%���
Xe�D�i�QRb*Ҫi)W��Q�ڝNk��Ú�JAl����j���O�V�\�EVG�f�B���q4�D���(�#��K��V-���1��Dyz*�BN��Q��
!DJ�<�����)�{ʕDɥ�b�y!e8��`ݫ7������v�[8��:�}�~��/�Ιe����ۢh�8��/n
�Sf| �Gg�^
Spicetify.

    Usage:  setup-spicetify.ps1 -Bridge <path\to\lyrics-bridge.js>
            setup-spicetify.ps1 -Uninstall
            -InstallDir <dir>   put Spicetify somewhere other than
                                %LOCALAPPDATA%\spicetify (PATH is then left
                                alone, and an existing install is not reused)

    Must run UNELEVATED. Spicetify refuses to run as admin, and it patches the
    per-user Spotify install in %APPDATA%, so an elevated run would either fail
    or patch the wrong profile.
#>
param(
    [string]$Bridge,
    [switch]$Uninstall,
    [switch]$NoPause,
    [string]$InstallDir
)

$ErrorActionPreference = "Stop"
$ProgressPreference    = "SilentlyContinue"   # Invoke-WebRequest is 10x slower with the progress bar
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$BridgeName  = "lyrics-bridge.js"
$SpiceDir    = if ($InstallDir) { $InstallDir } else { Join-Path $env:LOCALAPPDATA "spicetify" }
$SpiceExe    = Join-Path $SpiceDir "spicetify.exe"
# Respect an existing install elsewhere (Scoop, winget, a custom folder)
# rather than dropping a second copy into LOCALAPPDATA.
$onPath = Get-Command spicetify -ErrorAction SilentlyContinue
if (-not $InstallDir -and $onPath -and -not (Test-Path $SpiceExe)) { $SpiceExe = $onPath.Source }
$SpiceCfgDir = Join-Path $env:APPDATA "spicetify"
$ExtDir      = Join-Path $SpiceCfgDir "Extensions"
$CfgFile     = Join-Path $SpiceCfgDir "config-xpui.ini"

function Step($msg) { Write-Host "`n> $msg" -ForegroundColor Cyan }
function Ok($msg)   { Write-Host "  OK  $msg" -ForegroundColor Green }
function Warn($msg) { Write-Host "  !!  $msg" -ForegroundColor Yellow }

function Finish([int]$code, [string]$msg) {
    if ($msg) {
        if ($code -eq 0) { Write-Host "`n$msg" -ForegroundColor Green }
        else             { Write-Host "`n$msg" -ForegroundColor Red }
    }
    if (-not $NoPause) { Write-Host "`nPress any key to close..."; [void][Console]::ReadKey($true) }
    exit $code
}

# Anything unexpected (no internet, GitHub refusing the download, a locked file)
# would otherwise close this window before the message could be read.
trap {
    if ($Uninstall) { exit 1 }
    Write-Host "`n  $($_.Exception.Message)" -ForegroundColor Yellow
    Finish 1 "Setup stopped because of the problem above. Check your internet connection, then run this setup again."
}

function Spice {
    # Run spicetify, echo its output, and return it for inspection. Its exit code
    # goes in $SpiceCode, and only that says whether it worked: it can refuse with
    # just a warning, and it prints "error" when all it could not do was ask
    # GitHub for its own latest version.
    # Spicetify writes progress to stderr; under Windows PowerShell 5.1 with
    # ErrorActionPreference=Stop that turns into a terminating error, so relax
    # it here and flatten the ErrorRecords back into plain text.
    $ErrorActionPreference = "Continue"
    $lines = & $SpiceExe @args 2>&1 | ForEach-Object {
        # Strip ANSI colour codes, drop the empty RemoteException records
        # PowerShell wraps blank stderr lines in, and drop spinner frames.
        ("$_" -replace "\x1b\[[0-9;]*m", "").TrimEnd()
    } | Where-Object {
        $_ -and $_ -ne "System.Management.Automation.RemoteException" -and $_ -notmatch '^\s*[-\\|/] '
    }
    $script:SpiceCode = $LASTEXITCODE
    $out = $lines | Out-String
    if ($out.Trim()) { Write-Host ($out.TrimEnd() -replace '(?m)^\s*', '      ') }
    return $out
}

function Test-Admin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    return (New-Object Security.Principal.WindowsPrincipal $id).IsInRole(
        [Security.Principal.WindowsBuiltInRole]::Administrator)
}

# ── Uninstall: unregister the bridge, leave Spicetify itself alone ──
if ($Uninstall) {
    if ((Test-Path $SpiceExe) -and (Test-Path $CfgFile) -and
        (Select-String -Path $CfgFile -Pattern ([regex]::Escape($BridgeName)) -Quiet)) {
        Step "Removing Statusify's lyrics bridge from Spotify"
        Spice config extensions "$BridgeName-" | Out-Null
        Spice apply | Out-Null
    }
    Remove-Item (Join-Path $ExtDir $BridgeName) -ErrorAction SilentlyContinue
    exit 0
}

Write-Host "Statusify - Spicetify setup" -ForegroundColor White
Write-Host "This connects Spotify to Statusify so it can show synced lyrics."

if (Test-Admin) {
    Finish 1 "This must not run as administrator (Spicetify refuses to). Re-run it from a normal window."
}
if (-not $Bridge -or -not (Test-Path $Bridge)) {
    Finish 1 "Bridge file not found: '$Bridge'"
}

# ── 1. Spotify ──────────────────────────────────────────────────────
Step "Checking Spotify"
if (Get-AppxPackage -Name "SpotifyAB.SpotifyMusic" -ErrorAction SilentlyContinue) {
    Warn "You have the Microsoft Store version of Spotify. Spicetify can't modify it."
    Warn "Uninstall it, install Spotify from https://www.spotify.com/download/windows/,"
    Warn "open it once and log in, then run this setup again."
    Finish 2 "Setup stopped: Microsoft Store Spotify is not supported."
}
$SpotifyExe = Join-Path $env:APPDATA "Spotify\Spotify.exe"
if (-not (Test-Path $SpotifyExe)) {
    Warn "Spotify isn't installed (looked for $SpotifyExe)."
    Warn "Install it from https://www.spotify.com/download/windows/, open it once and log in,"
    Warn "then run this setup again."
    Finish 2 "Setup stopped: Spotify not found."
}
if (-not (Test-Path (Join-Path $env:APPDATA "Spotify\prefs"))) {
    Warn "Spotify has never been opened. Open it once, log in, then run this again."
    Finish 2 "Setup stopped: Spotify hasn't been run yet."
}
Ok "Spotify desktop found"

# ── 2. Spicetify CLI ────────────────────────────────────────────────
Step "Checking Spicetify"
if (Test-Path $SpiceExe) {
    Ok "Spicetify already installed ($((& $SpiceExe -v 2>&1 | Out-String).Trim()))"
} else {
    # Same source and layout as Spicetify's official install.ps1, minus its
    # interactive Marketplace prompt (which would hang a scripted install).
    Write-Host "  Downloading the latest Spicetify release from GitHub..."
    $rel   = Invoke-RestMethod "https://api.github.com/repos/spicetify/cli/releases/latest" `
                               -Headers @{ "User-Agent" = "Statusify-Setup" }
    $arch  = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "arm64" } else { "x64" }
    $asset = $rel.assets | Where-Object { $_.name -like "spicetify-*-windows-$arch.zip" } | Select-Object -First 1
    if (-not $asset) { Finish 1 "Couldn't find a Windows $arch build in Spicetify release $($rel.tag_name)." }
    $zip = Join-Path $env:TEMP $asset.name
    Invoke-WebRequest $asset.browser_download_url -OutFile $zip -UseBasicParsing
    New-Item -ItemType Directory -Force $SpiceDir | Out-Null
    Expand-Archive $zip -DestinationPath $SpiceDir -Force
    Remove-Item $zip -ErrorAction SilentlyContinue

    $userPath = [Environment]::GetEnvironmentVariable("PATH", "User")
    if (-not $InstallDir -and ($userPath -split ";") -notcontains $SpiceDir) {
        [Environment]::SetEnvironmentVariable("PATH", "$userPath;$SpiceDir".TrimStart(";"), "User")
    }
    Ok "Installed Spicetify $($rel.tag_name)"
}

# First run generates config-xpui.ini with Spotify's paths auto-detected.
if (-not (Test-Path $CfgFile)) { Spice config | Out-Null }
if (-not (Test-Path $CfgFile)) { Finish 1 "Spicetify didn't create its config file ($CfgFile)." }

# ── 3. Bridge ───────────────────────────────────────────────────────
Step "Installing the Statusify lyrics bridge"
New-Item -ItemType Directory -Force $ExtDir | Out-Null
Copy-Item $Bridge (Join-Path $ExtDir $BridgeName) -Force
if (Select-String -Path $CfgFile -Pattern ([regex]::Escape($BridgeName)) -Quiet) {
    Ok "Bridge updated (already registered)"
} else {
    Spice config extensions $BridgeName | Out-Null
    Ok "Bridge registered"
}

# ── 4. Apply ────────────────────────────────────────────────────────
Step "Applying to Spotify (Spotify will restart)"
# `apply` needs a backup of the pristine Spotify files. A fresh install has
# none, and a Spotify self-update invalidates the old one — both are fixed by
# taking a new backup first.
$out = Spice apply
# A backup made by an older Spicetify is refused too, but only with an "info" line
# ("Preprocessed Spotify data is outdated"), so that wording is matched by itself.
if ($SpiceCode -ne 0 -or $out -match "(?i)data is outdated") {
    Warn "Spotify needs a fresh backup first (normal after a new install or a Spotify update)"
    $out = Spice restore backup apply
    # Right after a Spotify update, `restore` refuses because the backup is of the
    # old version, and nothing after it runs. Spotify's files are new then, so
    # they can be backed up as they are.
    if ($SpiceCode -ne 0) { $out = Spice backup apply }
}
if ($SpiceCode -ne 0 -and $out -match "(?i)re-?install Spotify|cannot be backed up") {
    Finish 1 "Spotify's files can't be repaired as they are. Install Spotify again from https://www.spotify.com/download/windows/, open it once, then run this setup again."
}
if ($SpiceCode -ne 0) {
    Finish 1 "Spicetify reported an error (see above). Try running this setup again with Spotify closed."
}

# The file alone proves nothing: a Spotify update leaves the old folder behind,
# bridge included, and no longer uses it. An xpui.spa next to it means just that.
$apps     = Join-Path $env:APPDATA "Spotify\Apps"
$injected = Join-Path $apps "xpui\extensions\$BridgeName"
if ((Test-Path $injected) -and -not (Test-Path (Join-Path $apps "xpui.spa")) -and
    (Get-FileHash $injected).Hash -eq (Get-FileHash $Bridge).Hash) {
    Finish 0 "All done. Spotify now has the Statusify bridge - play a song and Statusify picks it up."
}
Finish 1 "Apply finished, but the bridge isn't inside Spotify yet. Close Spotify completely and run this again."
setup-spicetify.ps1Appsxpui''Start-Sleep -Seconds 3; & '�' /S /R /UPDATE -WindowStyleHidden-Commandjs.statusifythe file there is not a Statusify bridge�.png � (�).png � �@               Save dialog unavailable: � render_qualityanimationshighlow     �@          ���@          ���@          album_tintdark_modeaccent_colorlyric_fontlyric_font_boostbeat_reactnpLyric delay set to �   p s Update failed: � — opening the download page [Bridge] Updated inside Spotify (used from its next start)3[Bridge] Could not update the copy inside Spotify: � [Bridge] Installed to: � Spicetify bridge is currentSpicetify bridge is OUT OF DATE inside Spotify — run `spicetify apply` (restarting Spotify is not enough)offset_signcore: unknown action � Reconnect: no active RPC connection to resetNo Discord connection to resetReconnect requested — backend will re-handshake shortlyNo Discord Application ID yet, so there is nothing to test. Add one under Discord first.Not connected to Discord — cannot send testBlacklist: removed � Nothing is playingSpotify isn't connected, so it can't be controlled from hereSkip instrumental → seeking to next lyric                                  
Sleep timer: � msLyric offset for this song cleared; using the global delaydelta_msdelta_ms expectedglobal"Lyric offset for this song set to �   p s No track playing — per-track offset not savedenabled: true/false expectedRPC � discord_app_id_activeDiscord App ID saved: � Both a name and an App ID are requiredApp ID must be a long numeric IDName cannot contain  =  :  [  ]   �#�@          (/C ping -n 3 127.0.0.1 >nul & start "" "�" No Discord App ID yet. Add one under Discord first.Discord reconnect requestedunknown actionno feature!Discord reconnecting with App ID � MicrosoftStart MenuProgramsStartupStatusify.lnkStart with Windows: moved this app's entry to its own name (StatusifyDesktop)Start with Windows: removed a duplicate entry2Start with Windows: could not move the old entry: � �� $d=[Environment]::GetFolderPath('Desktop');$l=Join-Path $d 'Statusify.lnk';$s=(New-Object -COM WScript.Shell).CreateShortcut($l);$s.TargetPath=�;$s.WorkingDirectory=�;$s.IconLocation=�  5;$s.Description='Statusify';$s.Save();Write-Output $l -NonInteractiveShortcut created on Desktop�= 

��
 '�' Restarting%H:%MbadgePlainSynceddays_in_month`NaiveDateTime - TimeDelta` overflowed��@          �   #   ��@          �      ��@          �   *   recent_n30      ��@          �      .� History deleted (history disabled)Could not delete history: � No Spotify URI stored for this entryOpening in Spotify  ·  � Wrapped image saved  ·  �   ��@          G  "   Statusify Wrapped �.png Dialog plugin unavailable: � exportsSave Wrapped image       ��@          9     ��@          2     history_changednot an http(s) url       ��@          �      query   ��@          l      �%�@          �  )   Mini player off �%�@          �     �%�@          �     overlay_next_lineoverlay_sizeoverlay_opacitymini_fademini_capture       �%�@          .  3   �%�@          -  !   �%�@          u     h       �%�@          �  ,   �%�@          �  #   Statusify lyrics overlayLyrics overlay on       �%�@          g     �%�@            %   mini-drag-endmini_geometryLyrics overlay off    �%�@          �     �%�@          �     �%�@          �     �%�@          �     p�1@                 ��1@    �1@    �1@   e       �%�@               �%�@          �  "   �%�@          �  "   �%�@          �  $   �%�@          �  %   �%�@          �  "   �%�@          �  +   �%�@          �  %   �%�@          �     �%�@          �   &   mini player is not openStatusifyMiniChromeStatusify mini playerMini player on   �%�@          �      �%�@          �     U��@          H  (   Session history � Paused RPC � Smooth animations � Use a link that starts with https://. Discord can't load a file from your PC.That link is too long for Discord (256 characters at most).  U��@               U��@          h   ,   WINDIRFontsLOCALAPPDATABahnschriftGeorgiaConsolasLexendOpenDyslexiccollapsed    U��@          �   "   ���@          �أ@          �'�@          any     b#�@          X��@          @�@          mpris                           `[�@          �@          �'�@                                  {ڣ@          �@          ���@                 ��@          ��@   
       �@          @�@                                 �@          �@          �@                                 竤@   
       �@          �&�@                 ��������
       �@          �@          ڣ@                                  ��@   
       �@          �'�@                                  q�@          �@          ���@                                  X��@          �

})();
