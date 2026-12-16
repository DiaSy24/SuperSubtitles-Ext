(() => {
    if (window.__superSubYtBridgeLoaded) return;
    window.__superSubYtBridgeLoaded = true;

    const BRIDGE_SOURCE = "SUPERSUB_YT_BRIDGE";
    const CONTENT_SOURCE = "SUPERSUB_CONTENT";

    function getVideoIdFromUrl(urlStr) {
        try {
            const url = new URL(urlStr || window.location.href, window.location.origin);
            const v = url.searchParams.get("v");
            if (v) return v;
            const pathMatch = url.pathname.match(/^\/(?:shorts|embed|live)\/([^/?#]+)/);
            return pathMatch ? pathMatch[1] : "";
        } catch {
            return "";
        }
    }

    function postToContent(type, payload) {
        try {
            window.postMessage({ source: BRIDGE_SOURCE, type, ...payload }, "*");
        } catch (_) {}
    }

    function getYouTubePlayer() {
        const moviePlayer = document.getElementById("movie_player");
        if (moviePlayer) return moviePlayer;
        const players = document.querySelectorAll(".html5-video-player");
        for (const p of players) {
            if (p.offsetWidth > 0 && p.offsetHeight > 0) return p;
        }
        return players[0] || null;
    }

    function extractTrackName(track) {
        if (!track) return "Bilinmeyen";
        if (typeof track.displayName === "string" && track.displayName) return track.displayName;
        if (typeof track.languageName === "string" && track.languageName) return track.languageName;
        if (track.name) {
            if (typeof track.name.simpleText === "string") return track.name.simpleText;
            if (Array.isArray(track.name.runs)) {
                const joined = track.name.runs.map(r => r.text || "").join("").trim();
                if (joined) return joined;
            }
        }
        return track.languageCode || "Bilinmeyen";
    }

    function emitTracksFromPlayerResponse(playerResponse) {
        if (!playerResponse) return false;
        const currentVideoId = getVideoIdFromUrl(window.location.href);
        const respVideoId = playerResponse?.videoDetails?.videoId || currentVideoId;
        if (currentVideoId && respVideoId && currentVideoId !== respVideoId) {
            return false;
        }

        const rawTracks = playerResponse?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
        if (!Array.isArray(rawTracks) || rawTracks.length === 0) return false;

        const tracks = rawTracks
            .filter(t => t && t.baseUrl)
            .map(t => ({
                baseUrl: t.baseUrl,
                languageCode: t.languageCode || "",
                vssId: t.vssId || "",
                kind: t.kind || "",
                name: extractTrackName(t)
            }));

        if (tracks.length > 0) {
            postToContent("CAPTION_TRACKS", {
                videoId: respVideoId,
                tracks
            });
            return true;
        }
        return false;
    }

    function extractCaptionTracks() {
        const currentVideoId = getVideoIdFromUrl(window.location.href);
        const player = getYouTubePlayer();

        let playerResponse = null;
        if (player && typeof player.getPlayerResponse === "function") {
            try {
                playerResponse = player.getPlayerResponse();
            } catch (_) {}
        }

        if (emitTracksFromPlayerResponse(playerResponse)) return;

        if (window.ytInitialPlayerResponse) {
            const initialId = window.ytInitialPlayerResponse?.videoDetails?.videoId;
            if (!currentVideoId || initialId === currentVideoId) {
                if (emitTracksFromPlayerResponse(window.ytInitialPlayerResponse)) return;
            }
        }

        // Son yedek: Oynatıcının yüklü captions modülünden tracklist oku
        if (player && typeof player.getOption === "function") {
            try {
                const tracklist = player.getOption("captions", "tracklist");
                if (Array.isArray(tracklist) && tracklist.length > 0) {
                    const tracks = tracklist
                        .filter(t => t && t.languageCode)
                        .map(t => ({
                            baseUrl: "",
                            languageCode: t.languageCode || "",
                            vssId: t.vssId || "",
                            kind: t.kind || "",
                            name: extractTrackName(t)
                        }));
                    if (tracks.length > 0) {
                        postToContent("CAPTION_TRACKS", {
                            videoId: currentVideoId,
                            tracks
                        });
                    }
                }
            } catch (_) {}
        }
    }

    function applyTrackSelection(player, trackInfo) {
        if (!player || !trackInfo?.languageCode) return;
        const option = { languageCode: trackInfo.languageCode };
        if (trackInfo.vssId) option.vssId = trackInfo.vssId;
        try {
            if (typeof player.setOption === "function") {
                player.setOption("captions", "track", option);
            }
        } catch (_) {}
    }

    function loadTrackViaPlayer(trackInfo) {
        const player = getYouTubePlayer();
        if (!player) return;

        try {
            if (typeof player.loadModule === "function") {
                player.loadModule("captions");
            }

            // Altyazılar kapalıysa CC düğmesini aç ki YouTube /api/timedtext isteğini (pot token ile) yapsın
            const ccBtn = player.querySelector(".ytp-subtitles-button");
            if (ccBtn && ccBtn.getAttribute("aria-pressed") !== "true") {
                ccBtn.click();
            } else if (typeof player.toggleSubtitlesOn === "function") {
                player.toggleSubtitlesOn();
            }

            applyTrackSelection(player, trackInfo);
            setTimeout(() => applyTrackSelection(player, trackInfo), 250);
            setTimeout(() => applyTrackSelection(player, trackInfo), 650);
        } catch (_) {}
    }

    // ------------------------------------------------------------------
    // /api/timedtext ve /youtubei/v1/player Ağ Yakalama (Fetch & XHR)
    // ------------------------------------------------------------------
    function isTimedTextUrl(url) {
        return typeof url === "string" && url.includes("/api/timedtext");
    }

    function isPlayerApiUrl(url) {
        return typeof url === "string" && url.includes("/youtubei/v1/player");
    }

    function decodeBuffer(buf) {
        try {
            return new TextDecoder("utf-8").decode(buf);
        } catch {
            return "";
        }
    }

    const originalFetch = window.fetch;
    if (typeof originalFetch === "function") {
        window.fetch = function (...args) {
            const req = args[0];
            const reqUrl = typeof req === "string" ? req : (req && req.url) || "";
            const promise = originalFetch.apply(this, args);

            if (isTimedTextUrl(reqUrl)) {
                promise.then(res => {
                    if (!res || !res.ok) return;
                    res.clone().text().then(body => {
                        if (body && body.trim().length > 0) {
                            postToContent("TIMEDTEXT_CAPTURED", {
                                url: res.url || reqUrl,
                                body,
                                videoId: getVideoIdFromUrl(window.location.href)
                            });
                        }
                    }).catch(() => {});
                }).catch(() => {});
            } else if (isPlayerApiUrl(reqUrl)) {
                promise.then(res => {
                    if (!res || !res.ok) return;
                    res.clone().json().then(json => {
                        emitTracksFromPlayerResponse(json);
                    }).catch(() => {});
                }).catch(() => {});
            }
            return promise;
        };
    }

    const originalXhrOpen = XMLHttpRequest.prototype.open;
    const originalXhrSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        this.__superSubUrl = typeof url === "string" ? url : String(url || "");
        return originalXhrOpen.apply(this, [method, url, ...rest]);
    };

    XMLHttpRequest.prototype.send = function (...args) {
        const url = this.__superSubUrl;
        if (isTimedTextUrl(url)) {
            this.addEventListener("load", function () {
                try {
                    if (this.status < 200 || this.status >= 300) return;
                    let body = "";
                    if (this.responseType === "" || this.responseType === "text") {
                        body = this.responseText;
                    } else if (this.responseType === "json" && this.response) {
                        body = JSON.stringify(this.response);
                    } else if (this.responseType === "arraybuffer" && this.response) {
                        body = decodeBuffer(this.response);
                    } else if (this.responseType === "blob" && this.response && typeof this.response.text === "function") {
                        this.response.text().then(txt => {
                            if (txt && txt.trim().length > 0) {
                                postToContent("TIMEDTEXT_CAPTURED", {
                                    url: this.responseURL || url,
                                    body: txt,
                                    videoId: getVideoIdFromUrl(window.location.href)
                                });
                            }
                        }).catch(() => {});
                        return;
                    }
                    if (body && body.trim().length > 0) {
                        postToContent("TIMEDTEXT_CAPTURED", {
                            url: this.responseURL || url,
                            body,
                            videoId: getVideoIdFromUrl(window.location.href)
                        });
                    }
                } catch (_) {}
            });
        } else if (isPlayerApiUrl(url)) {
            this.addEventListener("load", function () {
                try {
                    if (this.status < 200 || this.status >= 300) return;
                    let json = null;
                    if (this.responseType === "json" && this.response) {
                        json = this.response;
                    } else if ((this.responseType === "" || this.responseType === "text") && this.responseText) {
                        json = JSON.parse(this.responseText);
                    }
                    if (json) emitTracksFromPlayerResponse(json);
                } catch (_) {}
            });
        }
        return originalXhrSend.apply(this, args);
    };

    // ------------------------------------------------------------------
    // Olay Dinleyicileri
    // ------------------------------------------------------------------
    window.addEventListener("message", (event) => {
        if (event.source !== window || !event.data || event.data.source !== CONTENT_SOURCE) return;
        if (event.data.type === "SUPERSUB_YT_REQUEST_TRACKS") {
            extractCaptionTracks();
        } else if (event.data.type === "SUPERSUB_YT_LOAD_TRACK") {
            loadTrackViaPlayer(event.data.track);
        }
    });

    const scheduleTrackExtract = () => {
        setTimeout(extractCaptionTracks, 150);
        setTimeout(extractCaptionTracks, 900);
        setTimeout(extractCaptionTracks, 2200);
    };

    window.addEventListener("yt-navigate-finish", scheduleTrackExtract);
    window.addEventListener("yt-page-data-updated", scheduleTrackExtract);
    document.addEventListener("DOMContentLoaded", scheduleTrackExtract);
})();
