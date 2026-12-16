const IS_YOUTUBE = /(^|\.)youtube\.com$|(^|\.)youtube-nocookie\.com$/.test(window.location.hostname);
const IS_PRIME = window.location.hostname.includes("primevideo.com") || window.location.hostname.includes("amazon.");

const BRIDGE_SOURCE = "SUPERSUB_YT_BRIDGE";
const CONTENT_SOURCE = "SUPERSUB_CONTENT";

const LANG_FLAGS = {
    tr: "🇹🇷",
    en: "🇬🇧",
    de: "🇩🇪",
    fr: "🇫🇷",
    es: "🇪🇸",
    it: "🇮🇹",
    pt: "🇧🇷",
    ru: "🇷🇺",
    ja: "🇯🇵",
    ko: "🇰🇷",
    ar: "🇸🇦",
    zh: "🇨🇳",
    nl: "🇳🇱",
    pl: "🇵🇱"
};

let subtitles = [];
let currentSubIndex = -1;
let subDelay = 0;
let subSizeVw = 2.2;

let playerSetupDone = false;
let currentObservedContainer = null;
let playerResizeObserver = null;

let currentYtVideoId = IS_YOUTUBE ? getYouTubeVideoId() : "";
let pendingTrackLoad = null;
let lastYtDomText = "";
let lastPrimeText = "";

const translationCache = new Map();
const ytTimedtextCache = new Map();

// Bağlama duyarlı çeviri durumu
let aiHoverEnabled = false;
let currentLine = null;
let lastShownLineText = "";
let lineSeq = 0;
const lineAnalysisCache = new Map();
const MAX_LINE_ANALYSIS_CACHE = 30;
let lastMouseX = 0;
let lastMouseY = 0;
const activeIntervals = [];
let htmlDecoderEl = null;

// AI Türkçe altyazı modu (Gemini) durumu
let aiMode = null;            // { videoId, done: [[s,e]], error, lastTickAt, lastTickTime }
const AI_TICK_MS = 5000;

function isExtensionContextValid() {
    try {
        return Boolean(chrome && chrome.runtime && chrome.runtime.id);
    } catch {
        return false;
    }
}

function registerInterval(fn, ms) {
    const id = setInterval(() => {
        if (!isExtensionContextValid()) {
            while (activeIntervals.length > 0) {
                clearInterval(activeIntervals.pop());
            }
            return;
        }
        fn();
    }, ms);
    activeIntervals.push(id);
    return id;
}

// ------------------------------------------------------------------
// Yardımcı Fonksiyonlar
// ------------------------------------------------------------------
function getLangFlag(langCode) {
    if (!langCode) return "🌐";
    const base = langCode.toLowerCase().split(/[-_]/)[0];
    return LANG_FLAGS[base] || "🌐";
}

function decodeHtmlEntities(str) {
    if (!str || !str.includes("&")) return str || "";
    if (!htmlDecoderEl) {
        htmlDecoderEl = document.createElement("textarea");
    }
    htmlDecoderEl.innerHTML = str;
    let decoded = htmlDecoderEl.value;
    // YouTube XML zaman zaman çift kodlanmış entity içerir (&amp;#39;)
    if (decoded.includes("&")) {
        htmlDecoderEl.innerHTML = decoded;
        decoded = htmlDecoderEl.value;
    }
    return decoded;
}

function getYouTubeVideoId(urlStr) {
    try {
        const url = new URL(urlStr || window.location.href, window.location.origin);
        const v = url.searchParams.get("v");
        if (v) return v;
        const match = url.pathname.match(/^\/(?:shorts|embed|live)\/([^/?#]+)/);
        return match ? match[1] : "";
    } catch {
        return "";
    }
}

function buildYtTrackKey(videoId, lang, tlang, kind) {
    return `yt:${videoId || ""}:${lang || ""}:${tlang || ""}:${kind || ""}`;
}

function getActiveVideo() {
    const videos = document.querySelectorAll("video");
    if (videos.length === 0) return null;
    let mainVideo = null;
    let maxArea = -1;
    videos.forEach(v => {
        const rect = v.getBoundingClientRect();
        const area = rect.width * rect.height;
        if (area > maxArea) {
            maxArea = area;
            mainVideo = v;
        }
    });
    return mainVideo || videos[0];
}

function getTargetContainer(activeVideo) {
    if (IS_YOUTUBE && activeVideo) {
        return activeVideo.closest(".html5-video-player")
            || document.getElementById("movie_player")
            || document.fullscreenElement
            || activeVideo.parentElement;
    }
    return document.fullscreenElement
        || document.querySelector(".webPlayerContainer")
        || (activeVideo ? activeVideo.parentElement : document.body);
}

function getTooltipContainer() {
    return document.fullscreenElement || document.body;
}

function isYouTubeAdPlaying(container) {
    if (!IS_YOUTUBE || !container) return false;
    return container.classList.contains("ad-showing") || container.classList.contains("ad-interrupting");
}

function setYouTubeCaptionsHidden(hidden, playerEl) {
    if (!IS_YOUTUBE) return;
    const activeVideo = !playerEl ? getActiveVideo() : null;
    const player = playerEl
        || activeVideo?.closest(".html5-video-player")
        || document.getElementById("movie_player")
        || document.querySelector(".html5-video-player");
    if (!player) return;
    if (hidden) {
        player.classList.add("supersub-hide-yt-captions");
    } else {
        player.classList.remove("supersub-hide-yt-captions");
    }
}

function updatePlayerFontSize(container) {
    const overlay = document.getElementById("super-sub-overlay");
    if (!overlay || !container) return;
    const targets = [overlay, document.getElementById("super-sentence-bar")].filter(Boolean);
    if (IS_YOUTUBE) {
        const width = container.clientWidth || window.innerWidth;
        const px = Math.max(12, Math.min(64, (width * subSizeVw) / 100));
        targets.forEach(el => el.style.setProperty("--sub-player-size", `${px.toFixed(1)}px`));
    } else {
        targets.forEach(el => el.style.removeProperty("--sub-player-size"));
    }
}

function ensurePlayerResizeObserver(container) {
    if (!container || container === currentObservedContainer) return;
    currentObservedContainer = container;
    if (playerResizeObserver) {
        playerResizeObserver.disconnect();
    }
    if (typeof ResizeObserver === "function") {
        playerResizeObserver = new ResizeObserver(() => updatePlayerFontSize(container));
        playerResizeObserver.observe(container);
    }
    updatePlayerFontSize(container);
}

// ------------------------------------------------------------------
// Çeviri API (Service Worker Üzerinden - CSP Güvenli)
// ------------------------------------------------------------------
async function getGoogleTranslation(word) {
    if (!word) return "";
    if (translationCache.has(word)) return translationCache.get(word);

    try {
        const resp = await chrome.runtime.sendMessage({ action: "TRANSLATE_WORD", word });
        if (resp && resp.ok && resp.translation) {
            translationCache.set(word, resp.translation);
            return resp.translation;
        }
    } catch (_) {}

    // Service Worker yanıt vermezse son çare doğrudan dene
    try {
        const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=tr&dt=t&q=${encodeURIComponent(word)}`;
        const response = await fetch(url);
        const data = await response.json();
        const trans = Array.isArray(data?.[0]) ? data[0].map(p => p?.[0] || "").join("").trim() : "";
        if (trans) {
            translationCache.set(word, trans);
            return trans;
        }
    } catch (_) {}

    return "Hata!";
}

// Satırın tamamını (cümle çevirisi + bağlamdaki kelime anlamları) tek istekle al
function requestLineAnalysis(line) {
    if (!line || !line.text) return Promise.resolve(null);
    if (lineAnalysisCache.has(line.id)) return lineAnalysisCache.get(line.id);

    const promise = chrome.runtime.sendMessage({
        action: "ANALYZE_LINE",
        line: line.text,
        tokens: line.tokens,
        prev: line.prev,
        next: line.next
    }).then(resp => {
        if (!resp || !resp.ok) throw new Error(resp?.error || "Çeviri hatası");
        // AI başarısız olup Google'a düşüldüyse bir sonraki etkileşimde tekrar denensin
        if (resp.source !== "ai") lineAnalysisCache.delete(line.id);
        return resp;
    }).catch(() => {
        lineAnalysisCache.delete(line.id);
        return null;
    });

    if (lineAnalysisCache.size >= MAX_LINE_ANALYSIS_CACHE) {
        lineAnalysisCache.delete(lineAnalysisCache.keys().next().value);
    }
    lineAnalysisCache.set(line.id, promise);
    return promise;
}

// ------------------------------------------------------------------
// Üst Bant: Tam Cümle Çevirisi
// ------------------------------------------------------------------
function hideSentenceBar() {
    const bar = document.getElementById("super-sentence-bar");
    if (bar && bar.style.display !== "none") {
        bar.style.display = "none";
        delete bar.dataset.lineId;
    }
}

async function toggleSentenceBar(line) {
    const bar = document.getElementById("super-sentence-bar");
    if (!bar || !line) return;

    const lineId = String(line.id);
    if (bar.style.display === "block" && bar.dataset.lineId === lineId) {
        hideSentenceBar();
        return;
    }

    bar.dataset.lineId = lineId;
    bar.classList.remove("supersub-ai");
    bar.textContent = "…";
    bar.style.display = "block";

    const stillOpen = () => bar.style.display === "block" && bar.dataset.lineId === lineId;
    let aiShown = false;
    let googleSentence = "";

    // 1) Google çevirisi hemen gösterilsin (AI gelene kadar / AI başarısız olursa)
    const googlePromise = getGoogleSentenceTranslation(line.text).then(text => {
        googleSentence = text;
        if (text && !aiShown && stillOpen()) {
            bar.textContent = text;
            if (aiHoverEnabled) appendBarNote(bar, "✨ Gemini çevirisi bekleniyor…");
        }
    });

    // 2) AI (bağlamlı) çeviri gelince Google'ın yerine geçsin
    const res = await requestLineAnalysis(line);
    if (!stillOpen()) return;

    if (res && res.source === "ai" && res.sentence) {
        aiShown = true;
        bar.textContent = `✨ ${res.sentence}`;
        bar.classList.add("supersub-ai");
        return;
    }

    // AI çeviremedi: tüm cümle Google Çeviri ile
    await googlePromise;
    if (!stillOpen()) return;
    const fallback = googleSentence || res?.sentence || "";
    bar.textContent = fallback || "Çeviri alınamadı";
    if (fallback && res?.aiError) {
        appendBarNote(bar, `Google Çeviri kullanıldı — Gemini: ${res.aiError.slice(0, 160)}`);
    }
}

function appendBarNote(bar, text) {
    const note = document.createElement("div");
    note.className = "supersub-bar-note";
    note.textContent = text;
    bar.appendChild(note);
}

async function getGoogleSentenceTranslation(text) {
    try {
        const resp = await chrome.runtime.sendMessage({ action: "TRANSLATE_TEXT", text });
        if (resp && resp.ok && resp.translation) return resp.translation;
    } catch (_) {}
    return "";
}

function clearSubtitleDisplay() {
    const overlay = document.getElementById("super-sub-overlay");
    if (overlay && overlay.innerHTML !== "") overlay.innerHTML = "";
    if (overlay) delete overlay.dataset.supersubNotice;
    const tooltip = document.getElementById("super-tooltip");
    if (tooltip) tooltip.style.display = "none";
    hideSentenceBar();
}

function resetLineContext() {
    currentLine = null;
    lastShownLineText = "";
    lineAnalysisCache.clear();
}

// ------------------------------------------------------------------
// Altyazı İndirme & Çoklu Format Ayrıştırıcı (JSON3, XML, VTT, SRT)
// ------------------------------------------------------------------
async function fetchSubtitleText(url) {
    try {
        const res = await fetch(url);
        if (res.ok) {
            const txt = await res.text();
            if (txt && txt.trim().length > 0) return txt;
        }
    } catch (_) {}

    try {
        const bgRes = await chrome.runtime.sendMessage({ action: "FETCH_SUBTITLE_URL", url });
        if (bgRes && bgRes.ok && bgRes.text && bgRes.text.trim().length > 0) {
            return bgRes.text;
        }
    } catch (_) {}

    return "";
}

function withJson3Format(urlStr) {
    try {
        const url = new URL(urlStr);
        url.searchParams.set("fmt", "json3");
        return url.toString();
    } catch {
        return urlStr.includes("fmt=") ? urlStr : `${urlStr}${urlStr.includes("?") ? "&" : "?"}fmt=json3`;
    }
}

function normalizeCues(cues) {
    if (!Array.isArray(cues) || cues.length === 0) return [];
    cues.sort((a, b) => a.start - b.start);

    // Aynı anda başlayan parçaları birleştir, çakışan bitişleri sonraki başlangıca kırp
    const merged = [];
    for (const cue of cues) {
        if (!cue.text) continue;
        const prev = merged[merged.length - 1];
        if (prev && Math.abs(cue.start - prev.start) < 0.05) {
            if (!prev.text.includes(cue.text)) {
                prev.text = `${prev.text} ${cue.text}`.trim();
            }
            prev.end = Math.max(prev.end, cue.end);
        } else {
            if (prev && prev.end > cue.start) {
                prev.end = cue.start;
            }
            merged.push({ ...cue });
        }
    }
    return merged;
}

function parseJson3Subtitles(raw) {
    try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed?.events)) return [];

        const cues = [];
        for (const ev of parsed.events) {
            if (!Array.isArray(ev.segs)) continue;
            const text = decodeHtmlEntities(
                ev.segs.map(s => s.utf8 || "").join("")
            ).replace(/\s+/g, " ").trim();

            if (!text) continue;
            const start = (Number(ev.tStartMs) || 0) / 1000;
            const dur = Number(ev.dDurationMs) ? Number(ev.dDurationMs) / 1000 : 4;
            cues.push({ start, end: start + Math.max(0.2, dur), text });
        }
        return normalizeCues(cues);
    } catch {
        return [];
    }
}

function parseYouTubeXmlSubtitles(raw) {
    try {
        const doc = new DOMParser().parseFromString(raw, "text/xml");
        const cues = [];

        // srv1 / varsayılan <transcript><text start="" dur="">
        const textNodes = doc.querySelectorAll("transcript > text");
        if (textNodes.length > 0) {
            textNodes.forEach(node => {
                const start = parseFloat(node.getAttribute("start") || "0");
                const dur = parseFloat(node.getAttribute("dur") || "3");
                const text = decodeHtmlEntities(node.textContent || "").replace(/\s+/g, " ").trim();
                if (text && !Number.isNaN(start)) {
                    cues.push({ start, end: start + (Number.isNaN(dur) ? 3 : dur), text });
                }
            });
            return normalizeCues(cues);
        }

        // srv3 <timedtext><body><p t="" d="">
        const pNodes = doc.querySelectorAll("timedtext p");
        if (pNodes.length > 0) {
            pNodes.forEach(node => {
                const startMs = parseFloat(node.getAttribute("t") || "0");
                const durMs = parseFloat(node.getAttribute("d") || "3000");
                const sNodes = node.querySelectorAll("s");
                const rawText = sNodes.length > 0
                    ? Array.from(sNodes).map(s => s.textContent || "").join("")
                    : (node.textContent || "");
                const text = decodeHtmlEntities(rawText).replace(/\s+/g, " ").trim();
                if (text && !Number.isNaN(startMs)) {
                    const start = startMs / 1000;
                    const dur = Number.isNaN(durMs) ? 3 : durMs / 1000;
                    cues.push({ start, end: start + dur, text });
                }
            });
            return normalizeCues(cues);
        }
        return [];
    } catch {
        return [];
    }
}

function timeToSec(t) {
    if (!t) return NaN;
    const match = t.match(/(?:(\d+):)?(\d{1,2}):(\d{2}[.,]\d{1,3})/);
    if (!match) return NaN;
    const h = match[1] ? parseFloat(match[1]) : 0;
    const m = parseFloat(match[2]);
    const s = parseFloat(match[3].replace(",", "."));
    return h * 3600 + m * 60 + s;
}

function parseVttOrSrtSubtitles(raw) {
    const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
    const blocks = normalized.split(/\n\s*\n/);
    const cues = [];
    let prevLastLine = "";

    for (const block of blocks) {
        const lines = block.split("\n").map(l => l.trim()).filter(Boolean);
        const timeIdx = lines.findIndex(l => l.includes("-->"));
        if (timeIdx === -1) continue;

        const timeParts = lines[timeIdx].split("-->");
        if (timeParts.length < 2) continue;

        const start = timeToSec(timeParts[0]);
        const end = timeToSec(timeParts[1]);
        if (Number.isNaN(start) || Number.isNaN(end)) continue;

        let textLines = lines
            .slice(timeIdx + 1)
            .map(l => decodeHtmlEntities(l.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim())
            .filter(Boolean);

        // YouTube VTT kayan (rolling) altyazılarda önceki satırın tekrarını temizle
        if (textLines.length > 1 && prevLastLine && textLines[0] === prevLastLine) {
            textLines = textLines.slice(1);
        }
        if (textLines.length > 0) {
            prevLastLine = textLines[textLines.length - 1];
        }

        const text = textLines.join(" ").trim();
        if (text) {
            cues.push({ start, end, text });
        }
    }

    return normalizeCues(cues);
}

function parseSubtitleData(data) {
    subtitles = [];
    currentSubIndex = -1;
    if (!data || typeof data !== "string") return 0;

    const trimmed = data.trim();
    if (!trimmed) return 0;

    if (trimmed.startsWith("{")) {
        subtitles = parseJson3Subtitles(trimmed);
    } else if (trimmed.startsWith("<")) {
        subtitles = parseYouTubeXmlSubtitles(trimmed);
    } else {
        subtitles = parseVttOrSrtSubtitles(trimmed);
    }

    return subtitles.length;
}

function findSubtitleIndexAtTime(time) {
    const len = subtitles.length;
    if (len === 0) return -1;

    // Çoğu karede mevcut veya bir sonraki indextedir: O(1) hızlı yol
    if (currentSubIndex >= 0 && currentSubIndex < len) {
        const cur = subtitles[currentSubIndex];
        if (time >= cur.start && time <= cur.end) return currentSubIndex;
        const next = subtitles[currentSubIndex + 1];
        if (next && time >= next.start && time <= next.end) return currentSubIndex + 1;
    }

    // İkili arama (Binary Search)
    let lo = 0;
    let hi = len - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const s = subtitles[mid];
        if (time < s.start) {
            hi = mid - 1;
        } else if (time > s.end) {
            lo = mid + 1;
        } else {
            return mid;
        }
    }
    return -1;
}

// ------------------------------------------------------------------
// Altyazı Uygulama ve Yükleme
// ------------------------------------------------------------------
function renderCurrentSubtitle() {
    const activeVideo = getActiveVideo();
    if (!activeVideo) return;

    const { overlay, tooltip, targetContainer } = syncOverlayPlacement(activeVideo);

    if (isYouTubeAdPlaying(targetContainer)) {
        clearSubtitleDisplay();
        currentSubIndex = -1;
        setYouTubeCaptionsHidden(false, targetContainer);
        return;
    }

    if (subtitles.length === 0 && !aiMode) {
        if (IS_YOUTUBE) {
            syncYouTubeDomCaptions(activeVideo, targetContainer);
        }
        return;
    }

    const time = activeVideo.currentTime - (subDelay / 1000);
    const idx = findSubtitleIndexAtTime(time);

    if (idx !== -1) {
        if (idx !== currentSubIndex || overlay.dataset.supersubNotice) {
            currentSubIndex = idx;
            showSub(subtitles[idx].text, tooltip, overlay);
        }
    } else if (aiMode && !isAiCovered(activeVideo.currentTime)) {
        currentSubIndex = -1;
        showAiNotice(overlay, aiMode.error ? "⚠ AI altyazı oluşturulamadı (ayrıntı eklenti penceresinde)" : "⏳ Türkçe çeviri hazırlanıyor…");
    } else if (currentSubIndex !== -1 || overlay.dataset.supersubNotice) {
        currentSubIndex = -1;
        clearSubtitleDisplay();
    }
}

// ------------------------------------------------------------------
// AI Türkçe Altyazı Modu
// ------------------------------------------------------------------
function isAiCovered(time) {
    if (!aiMode) return true;
    return aiMode.done.some(([s, e]) => time >= s - 0.5 && time < e);
}

function showAiNotice(overlay, text) {
    if (!overlay || overlay.dataset.supersubNotice === text) return;
    hideSentenceBar();
    overlay.innerHTML = "";
    overlay.dataset.supersubNotice = text;
    const span = document.createElement("span");
    span.className = "super-word supersub-notice";
    span.textContent = text;
    overlay.appendChild(span);
}

function sendAiTick(restart = false) {
    if (!aiMode || !isExtensionContextValid()) return;
    const video = getActiveVideo();
    if (video && isYouTubeAdPlaying(getTargetContainer(video))) return;
    const currentTime = video ? video.currentTime : 0;
    const duration = video && Number.isFinite(video.duration) ? video.duration : 0;
    aiMode.lastTickAt = Date.now();
    aiMode.lastTickTime = currentTime;
    chrome.runtime.sendMessage({
        action: "AI_TICK",
        videoId: aiMode.videoId,
        currentTime,
        duration,
        restart
    }).catch(() => {});
}

function aiTickLoop() {
    if (!aiMode) return;
    const video = getActiveVideo();
    if (!video || isYouTubeAdPlaying(getTargetContainer(video))) return;
    // Beklenen ilerlemeden fazla sapma = kullanıcı ileri/geri sardı
    const elapsed = (Date.now() - aiMode.lastTickAt) / 1000;
    const expected = video.paused ? 0 : elapsed * (video.playbackRate || 1);
    const jumped = Math.abs(video.currentTime - aiMode.lastTickTime - expected) > 3;
    const due = Date.now() - aiMode.lastTickAt >= AI_TICK_MS && !video.paused;
    if (jumped || due) sendAiTick();
}

async function startAiMode(videoId) {
    if (!videoId) return;
    pendingTrackLoad = null;
    aiMode = { videoId, done: [], error: "", lastTickAt: 0, lastTickTime: 0 };
    subtitles = [];
    currentSubIndex = -1;
    try {
        const key = `aiSubs_${videoId}`;
        const data = await chrome.storage.local.get([key]);
        if (!aiMode || aiMode.videoId !== videoId) return;
        const cache = data[key];
        if (cache) {
            aiMode.done = Array.isArray(cache.done) ? cache.done : [];
            subtitles = normalizeCues((cache.cues || []).map(c => ({ ...c })));
        }
    } catch (_) {}
    setYouTubeCaptionsHidden(true);
    sendAiTick(true);
    renderCurrentSubtitle();
}

function stopAiMode() {
    if (!aiMode) return;
    aiMode = null;
    const overlay = document.getElementById("super-sub-overlay");
    if (overlay && overlay.dataset.supersubNotice) clearSubtitleDisplay();
}

function mergeAiCues(videoId, cues, range) {
    if (!aiMode || aiMode.videoId !== videoId || !Array.isArray(cues)) return;
    const [s, e] = range;
    const kept = subtitles.filter(c => c.start < s || c.start >= e);
    subtitles = normalizeCues(kept.concat(cues.map(c => ({ ...c }))));
    aiMode.done.push([s, e]);
    currentSubIndex = -1;
    renderCurrentSubtitle();
}

registerInterval(aiTickLoop, 1000);

// Daha önce AI ile çevrilmiş videoyu otomatik yükle; ya da (ayar açıksa) altyazısız videoda başlat
let aiAutoCheckedFor = "";
async function maybeAutoStartAi() {
    if (!IS_YOUTUBE || window !== window.top || !isExtensionContextValid()) return;
    const videoId = currentYtVideoId;
    if (!videoId || aiMode || aiAutoCheckedFor === videoId) return;
    aiAutoCheckedFor = videoId;
    try {
        const key = `aiSubs_${videoId}`;
        const data = await chrome.storage.local.get([key, "aiAutoStart"]);
        if (videoId !== currentYtVideoId || aiMode) return;
        const state = (await chrome.runtime.sendMessage({ action: "GET_TAB_STATE" }))?.state;
        if (state?.activeSubId) return; // kullanıcı zaten bir altyazı seçmiş
        const hasCache = Boolean(data[key]?.cues?.length);
        const noCaptions = !state?.foundSubs?.some(sub => sub.type === "youtube");
        if (hasCache || (data.aiAutoStart && noCaptions)) {
            chrome.runtime.sendMessage({ action: "AI_SUB_START" }).catch(() => {});
        }
    } catch (_) {}
}

async function applySubtitle(sub) {
    resetLineContext();
    if (!sub || sub.type !== "ai") stopAiMode();

    if (!sub) {
        subtitles = [];
        currentSubIndex = -1;
        lastYtDomText = "";
        pendingTrackLoad = null;
        clearSubtitleDisplay();
        setYouTubeCaptionsHidden(false);
        return;
    }

    lastYtDomText = "";

    if (sub.type === "ai") {
        await startAiMode(sub.videoId || currentYtVideoId);
        return;
    }

    if (sub.type === "manual" && sub.data) {
        parseSubtitleData(sub.data);
        setYouTubeCaptionsHidden(true);
        renderCurrentSubtitle();
        return;
    }

    if (sub.type === "youtube") {
        const trackKey = sub.dedupeKey || buildYtTrackKey(sub.videoId || currentYtVideoId, sub.languageCode, "", sub.kind);
        const cachedBody = ytTimedtextCache.get(trackKey) || ytTimedtextCache.get(sub.url);
        if (cachedBody && parseSubtitleData(cachedBody) > 0) {
            setYouTubeCaptionsHidden(true);
            renderCurrentSubtitle();
            return;
        }

        if (sub.url) {
            const json3Text = await fetchSubtitleText(withJson3Format(sub.url));
            if (json3Text && parseSubtitleData(json3Text) > 0) {
                ytTimedtextCache.set(trackKey, json3Text);
                setYouTubeCaptionsHidden(true);
                renderCurrentSubtitle();
                return;
            }
            const rawText = await fetchSubtitleText(sub.url);
            if (rawText && parseSubtitleData(rawText) > 0) {
                ytTimedtextCache.set(trackKey, rawText);
                setYouTubeCaptionsHidden(true);
                renderCurrentSubtitle();
                return;
            }
        }

        // Doğrudan indirme PO Token (pot) nedeniyle boş dönerse oynatıcı üzerinden tetikle
        pendingTrackLoad = {
            languageCode: sub.languageCode,
            vssId: sub.vssId || "",
            kind: sub.kind || ""
        };
        window.postMessage({
            source: CONTENT_SOURCE,
            type: "SUPERSUB_YT_LOAD_TRACK",
            track: pendingTrackLoad
        }, "*");
        return;
    }

    if (sub.type === "auto" && sub.url) {
        const cached = ytTimedtextCache.get(sub.url);
        if (cached && parseSubtitleData(cached) > 0) {
            setYouTubeCaptionsHidden(true);
            renderCurrentSubtitle();
            return;
        }
        const text = await fetchSubtitleText(sub.url);
        if (text) {
            parseSubtitleData(text);
            setYouTubeCaptionsHidden(true);
            renderCurrentSubtitle();
        }
    }
}

// ------------------------------------------------------------------
// Altyazı Çizimi ve Tooltip Konumlandırma
// ------------------------------------------------------------------
function positionTooltip(tooltip, clientX, clientY) {
    const pad = 8;
    const width = tooltip.offsetWidth || 120;
    const height = tooltip.offsetHeight || 32;

    let left = clientX + 10;
    let top = clientY - height - 10;

    if (left + width + pad > window.innerWidth) {
        left = Math.max(pad, window.innerWidth - width - pad);
    }
    if (top < pad) {
        top = Math.min(window.innerHeight - height - pad, clientY + 18);
    }

    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${top}px`;
}

function showSub(text, tooltip, overlay) {
    if (!overlay) return;
    overlay.innerHTML = "";
    hideSentenceBar();
    if (tooltip) {
        tooltip.style.display = "none";
        delete tooltip.dataset.activeWord;
    }

    delete overlay.dataset.supersubNotice;

    // AI modunda satır zaten Türkçe: kelime çevirisi/hover yok, düz göster
    if (aiMode) {
        const span = document.createElement("span");
        span.className = "super-word supersub-plain";
        span.textContent = text;
        overlay.appendChild(span);
        return;
    }

    const words = text.split(/\s+/).filter(Boolean);
    const fragment = document.createDocumentFragment();

    const nextCue = subtitles.length > 0 && currentSubIndex >= 0 ? subtitles[currentSubIndex + 1] : null;
    const line = {
        id: ++lineSeq,
        text,
        tokens: words,
        prev: lastShownLineText !== text ? lastShownLineText : (currentLine?.prev || ""),
        next: nextCue ? nextCue.text : ""
    };
    currentLine = line;
    lastShownLineText = text;

    words.forEach((word, index) => {
        const clean = word.replace(/[^\p{L}\p{N}'’-]/gu, "").toLowerCase();
        const span = document.createElement("span");
        span.className = "super-word";
        span.innerText = `${word} `;
        const hoverKey = `${line.id}:${index}`;

        // YouTube oynatıcısında kelime tıklamasının video durdurmasını/tam ekranı tetiklemesini önle
        span.addEventListener("click", (e) => {
            e.stopPropagation();
            e.preventDefault();
            toggleSentenceBar(line);
        });
        span.addEventListener("dblclick", (e) => e.stopPropagation());

        const isActive = () => tooltip.style.display === "block" && tooltip.dataset.activeWord === hoverKey;

        span.onmouseenter = async (e) => {
            if (!clean || !tooltip) return;
            lastMouseX = e.clientX;
            lastMouseY = e.clientY;
            tooltip.dataset.activeWord = hoverKey;
            tooltip.classList.remove("supersub-ai");
            tooltip.innerText = "...";
            tooltip.style.display = "block";
            positionTooltip(tooltip, lastMouseX, lastMouseY);

            let aiShown = false;
            if (aiHoverEnabled) {
                requestLineAnalysis(line).then(res => {
                    const contextual = res && res.source === "ai" && Array.isArray(res.words) ? res.words[index] : "";
                    if (contextual && isActive()) {
                        aiShown = true;
                        tooltip.innerText = `✨ ${contextual}`;
                        tooltip.classList.add("supersub-ai");
                        positionTooltip(tooltip, lastMouseX, lastMouseY);
                    }
                });
            }

            const trans = await getGoogleTranslation(clean);
            if (!aiShown && isActive()) {
                tooltip.innerText = trans;
                positionTooltip(tooltip, lastMouseX, lastMouseY);
            }
        };

        span.onmousemove = (e) => {
            lastMouseX = e.clientX;
            lastMouseY = e.clientY;
            if (tooltip && tooltip.style.display === "block") {
                positionTooltip(tooltip, e.clientX, e.clientY);
            }
        };

        span.onmouseleave = () => {
            if (tooltip) {
                tooltip.style.display = "none";
                delete tooltip.dataset.activeWord;
            }
        };

        fragment.appendChild(span);
    });

    overlay.appendChild(fragment);
}

// ------------------------------------------------------------------
// Standart Oynatıcı Döngüsü
// ------------------------------------------------------------------
function ensureOverlayElements() {
    let overlay = document.getElementById("super-sub-overlay");
    if (!overlay) {
        overlay = document.createElement("div");
        overlay.id = "super-sub-overlay";
        document.body.appendChild(overlay);
    }

    let tooltip = document.getElementById("super-tooltip");
    if (!tooltip) {
        tooltip = document.createElement("div");
        tooltip.id = "super-tooltip";
        document.body.appendChild(tooltip);
    }

    let sentenceBar = document.getElementById("super-sentence-bar");
    if (!sentenceBar) {
        sentenceBar = document.createElement("div");
        sentenceBar.id = "super-sentence-bar";
        sentenceBar.style.display = "none";
        document.body.appendChild(sentenceBar);
    }

    return { overlay, tooltip, sentenceBar };
}

function syncOverlayPlacement(activeVideo) {
    const { overlay, tooltip, sentenceBar } = ensureOverlayElements();
    const targetContainer = getTargetContainer(activeVideo);
    if (targetContainer && overlay.parentElement !== targetContainer) {
        targetContainer.appendChild(overlay);
    }
    if (targetContainer && sentenceBar.parentElement !== targetContainer) {
        targetContainer.appendChild(sentenceBar);
    }
    ensurePlayerResizeObserver(targetContainer);

    const tooltipParent = getTooltipContainer();
    if (tooltipParent && tooltip.parentElement !== tooltipParent) {
        tooltipParent.appendChild(tooltip);
    }

    if (IS_YOUTUBE && targetContainer) {
        const controlsOpen = !targetContainer.classList.contains("ytp-autohide")
            && !targetContainer.classList.contains("ytp-hide-controls");
        overlay.classList.toggle("supersub-controls-open", controlsOpen);
    }

    return { overlay, tooltip, targetContainer };
}

function setupPlayer() {
    if (playerSetupDone) return;
    const initialVideo = getActiveVideo();
    if (!initialVideo) return;

    playerSetupDone = true;
    ensureOverlayElements();
    registerInterval(renderCurrentSubtitle, 100);
}

// ------------------------------------------------------------------
// Tarama Sistemleri (Genel + YouTube Bridge)
// ------------------------------------------------------------------
function autoScanSubtitles(video) {
    if (IS_YOUTUBE) {
        window.postMessage({ source: CONTENT_SOURCE, type: "SUPERSUB_YT_REQUEST_TRACKS" }, "*");
    }

    const htmlContent = document.documentElement.innerHTML;
    const vttRegex = /(https?:\/\/[^"'\s<>\[\]]+\.(?:vtt|srt)(?:\?[^"'\s<>\[\]]*)?)/gi;
    const matches = htmlContent.match(vttRegex);
    const foundSubsBatch = [];

    if (matches) {
        const uniqueUrls = [...new Set(matches)];
        uniqueUrls.forEach(url => {
            let label = "❓ Bulunan Altyazı";
            const lowerUrl = url.toLowerCase();

            if (lowerUrl.includes("tr") || lowerUrl.includes("tur")) label = "🇹🇷 Türkçe";
            else if (lowerUrl.includes("en") || lowerUrl.includes("eng")) label = "🇬🇧 İngilizce";
            else if (lowerUrl.includes("de") || lowerUrl.includes("ger")) label = "🇩🇪 Almanca";

            const shortName = url.split("/").pop().split("?")[0].substring(0, 12);

            foundSubsBatch.push({
                id: "auto_" + Math.random().toString(36).slice(2, 11),
                type: "auto",
                url,
                dedupeKey: `url:${url}`,
                label: `${label} (${shortName})`
            });
        });
    }

    if (video) {
        const tracks = video.querySelectorAll("track");
        tracks.forEach((t, i) => {
            if (t.src) {
                foundSubsBatch.push({
                    id: "track_" + i,
                    type: "auto",
                    url: t.src,
                    dedupeKey: `url:${t.src}`,
                    label: `[HTML] ${t.label || "Bilinmeyen Dil"}`
                });
            }
        });
    }

    if (foundSubsBatch.length > 0) {
        chrome.runtime.sendMessage({
            action: "ADD_SUBTITLES_BATCH",
            subs: foundSubsBatch,
            videoId: currentYtVideoId
        }).catch(() => {});
    }
}

// ------------------------------------------------------------------
// YouTube Köprü Mesajları & SPA Yönetimi
// ------------------------------------------------------------------
function handleYouTubeNavigation() {
    if (!IS_YOUTUBE || !isExtensionContextValid()) return;
    const nextVideoId = getYouTubeVideoId();
    if (nextVideoId === currentYtVideoId) return;

    currentYtVideoId = nextVideoId;
    stopAiMode();
    subtitles = [];
    currentSubIndex = -1;
    lastYtDomText = "";
    pendingTrackLoad = null;

    resetLineContext();
    clearSubtitleDisplay();
    setYouTubeCaptionsHidden(false);

    chrome.runtime.sendMessage({
        action: "PAGE_NAVIGATED",
        url: window.location.href,
        videoId: nextVideoId
    }).catch(() => {});

    if (nextVideoId) {
        setTimeout(() => {
            window.postMessage({ source: CONTENT_SOURCE, type: "SUPERSUB_YT_REQUEST_TRACKS" }, "*");
        }, 300);
        setTimeout(() => {
            window.postMessage({ source: CONTENT_SOURCE, type: "SUPERSUB_YT_REQUEST_TRACKS" }, "*");
        }, 1200);
        setTimeout(maybeAutoStartAi, 4000);
    }
}

function isSameLanguage(a, b) {
    if (!a || !b) return false;
    const normA = a.toLowerCase();
    const normB = b.toLowerCase();
    return normA === normB || normA.split(/[-_]/)[0] === normB.split(/[-_]/)[0];
}

if (IS_YOUTUBE) {
    window.addEventListener("message", (event) => {
        if (!isExtensionContextValid()) return;
        if (event.source !== window || !event.data || event.data.source !== BRIDGE_SOURCE) return;

        if (event.data.type === "CAPTION_TRACKS") {
            const { videoId, tracks } = event.data;
            if (!Array.isArray(tracks) || tracks.length === 0) return;
            if (currentYtVideoId && videoId && videoId !== currentYtVideoId) return;

            const subs = tracks.map(t => {
                const flag = getLangFlag(t.languageCode);
                const isAsr = t.kind === "asr";
                const dedupeKey = buildYtTrackKey(videoId || currentYtVideoId, t.languageCode, "", t.kind);
                return {
                    id: `yt_${videoId || "vid"}_${t.vssId || t.languageCode}_${t.kind || "std"}`,
                    type: "youtube",
                    url: t.baseUrl,
                    languageCode: t.languageCode,
                    vssId: t.vssId,
                    kind: t.kind,
                    videoId: videoId || currentYtVideoId,
                    dedupeKey,
                    label: `[YT] ${flag} ${t.name}${isAsr ? " (Otomatik)" : ""}`
                };
            });

            chrome.runtime.sendMessage({
                action: "ADD_SUBTITLES_BATCH",
                subs,
                videoId: videoId || currentYtVideoId
            }).catch(() => {});
        } else if (event.data.type === "TIMEDTEXT_CAPTURED") {
            const { url, body, videoId } = event.data;
            if (!body) return;

            let lang = "";
            let tlang = "";
            let kind = "";
            let urlVideoId = videoId || currentYtVideoId;
            let rawName = "";
            try {
                const parsed = new URL(url, window.location.origin);
                lang = parsed.searchParams.get("lang") || "";
                tlang = parsed.searchParams.get("tlang") || "";
                kind = parsed.searchParams.get("kind") || "";
                rawName = parsed.searchParams.get("name") || "";
                if (parsed.searchParams.get("v")) urlVideoId = parsed.searchParams.get("v");
            } catch (_) {}

            if (currentYtVideoId && urlVideoId && urlVideoId !== currentYtVideoId) return;

            const dedupeKey = buildYtTrackKey(urlVideoId, lang, tlang, kind);
            ytTimedtextCache.set(url, body);
            ytTimedtextCache.set(dedupeKey, body);

            const effectiveLang = tlang || lang;
            const flag = getLangFlag(effectiveLang);
            const tags = [];
            if (kind === "asr") tags.push("Otomatik");
            if (tlang) tags.push("Çeviri");
            const suffix = tags.length > 0 ? ` (${tags.join(", ")})` : "";

            chrome.runtime.sendMessage({
                action: "ADD_SUBTITLES_BATCH",
                videoId: urlVideoId,
                subs: [{
                    id: `yt_cap_${urlVideoId}_${effectiveLang}_${kind}_${tlang}`,
                    type: "youtube",
                    url,
                    languageCode: effectiveLang,
                    kind,
                    videoId: urlVideoId,
                    dedupeKey,
                    label: `[YT] ${flag} ${rawName || effectiveLang || "Altyazı"}${suffix}`
                }]
            }).catch(() => {});

            if (
                pendingTrackLoad &&
                (!pendingTrackLoad.languageCode || isSameLanguage(pendingTrackLoad.languageCode, lang) || isSameLanguage(pendingTrackLoad.languageCode, effectiveLang))
            ) {
                pendingTrackLoad = null;
                if (parseSubtitleData(body) > 0) {
                    setYouTubeCaptionsHidden(true);
                    renderCurrentSubtitle();
                }
            }
        }
    });

    window.addEventListener("yt-navigate-finish", handleYouTubeNavigation);
    window.addEventListener("yt-page-data-updated", handleYouTubeNavigation);
    window.addEventListener("popstate", handleYouTubeNavigation);
    registerInterval(handleYouTubeNavigation, 1000);
}

// ------------------------------------------------------------------
// YouTube Canlı DOM Altyazı Gözlemcisi (.ytp-caption-segment)
// ------------------------------------------------------------------
function extractYouTubeDomCaptionText(player) {
    const scope = player || document;
    const container = scope.querySelector(".ytp-caption-window-container");
    if (!container) return "";

    const visualLines = container.querySelectorAll(".caption-visual-line");
    if (visualLines.length > 0) {
        const lines = [];
        visualLines.forEach(line => {
            const segs = line.querySelectorAll(".ytp-caption-segment");
            const text = Array.from(segs).map(s => s.textContent || "").join("").replace(/\s+/g, " ").trim();
            if (text) lines.push(text);
        });
        return lines.join(" ").trim();
    }

    const segments = container.querySelectorAll(".ytp-caption-segment");
    if (segments.length === 0) return "";
    return Array.from(segments).map(s => s.textContent || "").join(" ").replace(/\s+/g, " ").trim();
}

function syncYouTubeDomCaptions(activeVideo, playerEl) {
    if (subtitles.length > 0) {
        if (lastYtDomText !== "") lastYtDomText = "";
        return;
    }

    const video = activeVideo || getActiveVideo();
    if (!video) return;

    const player = playerEl || video.closest(".html5-video-player") || document.getElementById("movie_player");
    if (isYouTubeAdPlaying(player)) {
        setYouTubeCaptionsHidden(false, player);
        if (lastYtDomText !== "") {
            lastYtDomText = "";
            clearSubtitleDisplay();
        }
        return;
    }

    const currentText = extractYouTubeDomCaptionText(player);
    if (currentText) {
        setYouTubeCaptionsHidden(true, player);
        if (currentText !== lastYtDomText) {
            lastYtDomText = currentText;
            const { overlay, tooltip } = syncOverlayPlacement(video);
            showSub(currentText, tooltip, overlay);
        }
    } else if (lastYtDomText !== "") {
        lastYtDomText = "";
        setYouTubeCaptionsHidden(false, player);
        clearSubtitleDisplay();
    }
}

function observeYouTubeCaptions() {
    let rafScheduled = false;

    const processDomCaptions = () => {
        rafScheduled = false;
        if (!isExtensionContextValid()) return;
        syncYouTubeDomCaptions();
    };

    const observer = new MutationObserver(() => {
        if (!isExtensionContextValid()) {
            observer.disconnect();
            return;
        }
        if (!rafScheduled) {
            rafScheduled = true;
            requestAnimationFrame(processDomCaptions);
        }
    });

    const startObserving = () => {
        if (!document.body) return;
        observer.observe(document.body, { childList: true, subtree: true, characterData: true });
        processDomCaptions();
    };

    if (document.body) {
        startObserving();
    } else {
        document.addEventListener("DOMContentLoaded", startObserving, { once: true });
    }
}

// ------------------------------------------------------------------
// Prime Video Özel Sistemi (Korundu)
// ------------------------------------------------------------------
function observePrimeVideoSubtitles() {
    const targetNode = document.body;
    if (!targetNode) return;
    const config = { childList: true, subtree: true, characterData: true };

    const callback = function () {
        if (subtitles.length > 0) return;

        const subElements = document.querySelectorAll(".atv-webplayers-subtitles-text");

        if (subElements.length > 0) {
            const currentText = Array.from(subElements).map(el => el.innerText).join(" ").trim();

            if (currentText !== "" && currentText !== lastPrimeText) {
                lastPrimeText = currentText;
                subElements.forEach(el => { el.style.opacity = "0"; });
                renderPrimeSubtitles(currentText);
            }
        } else if (lastPrimeText !== "") {
            lastPrimeText = "";
            clearSubtitleDisplay();
        }
    };

    const observer = new MutationObserver(callback);
    observer.observe(targetNode, config);
}

function renderPrimeSubtitles(text) {
    const container = document.fullscreenElement || document.querySelector(".webPlayerContainer") || document.body;
    const { overlay, tooltip, sentenceBar } = ensureOverlayElements();

    if (overlay.parentElement !== container) {
        container.appendChild(overlay);
    }
    if (sentenceBar.parentElement !== container) {
        container.appendChild(sentenceBar);
    }
    const tooltipParent = getTooltipContainer();
    if (tooltip.parentElement !== tooltipParent) {
        tooltipParent.appendChild(tooltip);
    }

    showSub(text, tooltip, overlay);
}

// ------------------------------------------------------------------
// Prime Video Arayüz (UI) Engelleyici ve Fare Görünürlüğü
// ------------------------------------------------------------------
function preventAnnoyingPlayerUI() {
    if (!IS_PRIME) return;

    const blockEvents = ["mousemove", "pointermove"];
    let blockActive = false;
    let idleTimer = null;

    const style = document.createElement("style");
    style.id = "super-mouse-fix";
    style.innerHTML = `
        body.super-sub-active, body.super-sub-active * {
            cursor: default !important;
        }
        body.super-sub-idle, body.super-sub-idle * {
            cursor: none !important;
        }
    `;
    (document.head || document.documentElement).appendChild(style);

    blockEvents.forEach(eventType => {
        window.addEventListener(eventType, (e) => {
            const topThreshold = window.innerHeight * 0.10;
            const bottomThreshold = window.innerHeight * 0.85;

            const isNotInValidZones = (e.clientY > topThreshold && e.clientY < bottomThreshold);
            const isOverOurElement = e.target && (e.target.closest(".super-word") || e.target.id === "super-sub-overlay");

            clearTimeout(idleTimer);
            document.body.classList.remove("super-sub-idle");

            if (isNotInValidZones && !isOverOurElement) {
                e.stopPropagation();
                if (!blockActive) {
                    blockActive = true;
                    document.body.classList.add("super-sub-active");
                }
                idleTimer = setTimeout(() => {
                    document.body.classList.remove("super-sub-active");
                    document.body.classList.add("super-sub-idle");
                    blockActive = false;
                }, 1000);
            } else if (blockActive) {
                blockActive = false;
                document.body.classList.remove("super-sub-active");
            }
        }, true);
    });
}

// ------------------------------------------------------------------
// Başlatma ve Dinleyiciler
// ------------------------------------------------------------------
function applyStyleSettings(data) {
    if (data.subSize !== undefined) {
        const parsed = parseFloat(data.subSize);
        if (!Number.isNaN(parsed)) {
            subSizeVw = parsed;
            document.documentElement.style.setProperty("--sub-size", `${parsed}vw`);
            if (currentObservedContainer) updatePlayerFontSize(currentObservedContainer);
        }
    }
    if (data.subPos !== undefined) {
        document.documentElement.style.setProperty("--sub-bottom", `${data.subPos}%`);
    }
    if (data.subDelay !== undefined) {
        const parsed = parseInt(data.subDelay, 10);
        subDelay = Number.isNaN(parsed) ? 0 : parsed;
    }
}

let aiEngineSetting = "gemini";
let geminiKeySet = false;

function refreshAiHoverEnabled() {
    aiHoverEnabled = aiEngineSetting === "gemini" && geminiKeySet;
}

if (isExtensionContextValid()) {
    chrome.storage.local.get(["subSize", "subPos", "subDelay"], applyStyleSettings);
    chrome.storage.local.get(["aiEngine", "geminiApiKey"], (data) => {
        aiEngineSetting = data.aiEngine || "gemini";
        geminiKeySet = Boolean((data.geminiApiKey || "").trim());
        refreshAiHoverEnabled();
    });
    chrome.storage.onChanged.addListener((changes) => {
        if (!isExtensionContextValid()) return;
        if (changes.aiEngine || changes.geminiApiKey) {
            if (changes.aiEngine) aiEngineSetting = changes.aiEngine.newValue || "gemini";
            if (changes.geminiApiKey) geminiKeySet = Boolean((changes.geminiApiKey.newValue || "").trim());
            refreshAiHoverEnabled();
            lineAnalysisCache.clear();
        }
        const mapped = {};
        if (changes.subSize) mapped.subSize = changes.subSize.newValue;
        if (changes.subPos) mapped.subPos = changes.subPos.newValue;
        if (changes.subDelay) mapped.subDelay = changes.subDelay.newValue;
        if (Object.keys(mapped).length > 0) {
            applyStyleSettings(mapped);
        }
    });

    chrome.runtime.onMessage.addListener((request) => {
        if (!isExtensionContextValid()) return;
        if (window !== window.top && !document.querySelector("video")) {
            return;
        }

        if (request.action === "AUTO_SCAN" || request.action === "START_SYSTEM") {
            setupPlayer();
            const video = getActiveVideo();
            autoScanSubtitles(video);
        } else if (request.action === "APPLY_SUBTITLE") {
            setupPlayer();
            applySubtitle(request.sub || null);
        } else if (request.action === "AI_CUES") {
            mergeAiCues(request.videoId, request.cues, request.range || [0, 0]);
        } else if (request.action === "AI_STATUS") {
            if (aiMode && request.status && request.status.videoId === aiMode.videoId) {
                aiMode.error = request.status.error || "";
            }
        }
    });
}

let ytObserverStarted = false;
let primeObserverStarted = false;

function tryInitialize() {
    if (!isExtensionContextValid()) return;
    const video = getActiveVideo();
    if (video && !playerSetupDone) {
        setupPlayer();
    }
    if (IS_YOUTUBE && !ytObserverStarted && document.body) {
        ytObserverStarted = true;
        observeYouTubeCaptions();
        window.postMessage({ source: CONTENT_SOURCE, type: "SUPERSUB_YT_REQUEST_TRACKS" }, "*");
        setTimeout(maybeAutoStartAi, 4000);
    }
    if (IS_PRIME && !primeObserverStarted && document.body) {
        primeObserverStarted = true;
        observePrimeVideoSubtitles();
    }
}

registerInterval(tryInitialize, 1500);
if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", tryInitialize, { once: true });
} else {
    tryInitialize();
}

preventAnnoyingPlayerUI();
