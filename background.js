const TAB_KEY_PREFIX = "tabSubs_";
const tabStateCache = new Map();
const tabLocks = new Map();
const translationCache = new Map();
const MAX_TRANSLATION_CACHE = 2000;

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

function getLangFlag(langCode) {
    if (!langCode) return "🌐";
    const base = langCode.toLowerCase().split(/[-_]/)[0];
    return LANG_FLAGS[base] || "🌐";
}

function getTabKey(tabId) {
    return `${TAB_KEY_PREFIX}${tabId}`;
}

function defaultTabState() {
    return { foundSubs: [], activeSubId: "", videoId: "" };
}

function withTabLock(tabId, taskFn) {
    const prev = tabLocks.get(tabId) || Promise.resolve();
    const next = prev.then(taskFn, taskFn).finally(() => {
        if (tabLocks.get(tabId) === next) {
            tabLocks.delete(tabId);
        }
    });
    tabLocks.set(tabId, next);
    return next;
}

async function getTabState(tabId) {
    if (tabStateCache.has(tabId)) {
        return tabStateCache.get(tabId);
    }
    const key = getTabKey(tabId);
    const stored = await chrome.storage.local.get([key]);
    const state = stored[key] || defaultTabState();
    tabStateCache.set(tabId, state);
    return state;
}

async function saveTabState(tabId, state) {
    tabStateCache.set(tabId, state);
    await chrome.storage.local.set({ [getTabKey(tabId)]: state });
}

function notifyTab(tabId, message) {
    if (typeof tabId !== "number" || tabId < 0) return;
    chrome.tabs.sendMessage(tabId, message).catch(() => {});
}

function buildYouTubeTimedTextEntry(urlStr) {
    try {
        const parsed = new URL(urlStr);
        const lang = parsed.searchParams.get("lang") || "";
        const tlang = parsed.searchParams.get("tlang") || "";
        const kind = parsed.searchParams.get("kind") || "";
        const videoId = parsed.searchParams.get("v") || "";
        const rawName = parsed.searchParams.get("name") || "";

        const effectiveLang = tlang || lang;
        const flag = getLangFlag(effectiveLang);
        const displayName = rawName || effectiveLang || "Altyazı";
        const tags = [];
        if (kind === "asr") tags.push("Otomatik");
        if (tlang) tags.push("Çeviri");
        const suffix = tags.length > 0 ? ` (${tags.join(", ")})` : "";

        return {
            id: `yt_net_${effectiveLang}_${kind}_${tlang}_${Date.now()}`,
            type: "youtube",
            url: urlStr,
            languageCode: effectiveLang,
            kind,
            videoId,
            dedupeKey: `yt:${videoId}:${lang}:${tlang}:${kind}`,
            label: `[YT] ${flag} ${displayName}${suffix}`
        };
    } catch {
        return null;
    }
}

async function addSubtitlesToTab(tabId, newSubs, expectedVideoId) {
    if (typeof tabId !== "number" || tabId < 0 || !Array.isArray(newSubs) || newSubs.length === 0) {
        return;
    }

    return withTabLock(tabId, async () => {
        const state = await getTabState(tabId);

        if (expectedVideoId && state.videoId && expectedVideoId !== state.videoId) {
            return;
        }
        if (expectedVideoId && !state.videoId) {
            state.videoId = expectedVideoId;
        }

        let changed = false;
        for (const incoming of newSubs) {
            if (!incoming || (!incoming.url && !incoming.data)) continue;

            const existingIdx = state.foundSubs.findIndex(existing => {
                if (incoming.dedupeKey && existing.dedupeKey) {
                    return existing.dedupeKey === incoming.dedupeKey;
                }
                return incoming.url && existing.url === incoming.url;
            });

            if (existingIdx === -1) {
                state.foundSubs.push(incoming);
                changed = true;
            } else if (incoming.url && state.foundSubs[existingIdx].url !== incoming.url) {
                // Yeni pot/imzalı URL geldiyse mevcut kaydı güncelle (id sabit kalsın)
                state.foundSubs[existingIdx].url = incoming.url;
                if (incoming.label && !state.foundSubs[existingIdx].label) {
                    state.foundSubs[existingIdx].label = incoming.label;
                }
                changed = true;
            }
        }

        if (changed) {
            await saveTabState(tabId, state);
        }
    });
}

// ------------------------------------------------------------------
// Ağ İsteklerini Yakalama (.vtt, .srt ve YouTube /api/timedtext)
// ------------------------------------------------------------------
chrome.webRequest.onCompleted.addListener(
    (details) => {
        if (details.tabId < 0) return;
        if (details.initiator && details.initiator.startsWith("chrome-extension://")) return;

        const url = details.url;
        const lower = url.toLowerCase();

        if (
            (lower.includes("youtube.com/api/timedtext") || lower.includes("youtube-nocookie.com/api/timedtext")) &&
            details.statusCode >= 200 &&
            details.statusCode < 300
        ) {
            const ytEntry = buildYouTubeTimedTextEntry(url);
            if (ytEntry) {
                addSubtitlesToTab(details.tabId, [ytEntry], ytEntry.videoId);
            }
            return;
        }

        if (/\.(vtt|srt)(?:[?#]|$)/i.test(lower)) {
            const filename = url.split("/").pop().split("?")[0];
            addSubtitlesToTab(details.tabId, [{
                id: "auto_" + Date.now() + "_" + Math.floor(Math.random() * 1000),
                type: "auto",
                url,
                dedupeKey: `url:${url}`,
                label: "[Ağ Yakalaması] " + filename
            }]);
        }
    },
    { urls: ["<all_urls>"] }
);

// ------------------------------------------------------------------
// Sekme Yaşam Döngüsü
// ------------------------------------------------------------------
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.status === "loading" && tab.url && tab.url.startsWith("http")) {
        cancelAiJob(tabId);
        withTabLock(tabId, async () => {
            await saveTabState(tabId, defaultTabState());
        });
    }
});

chrome.tabs.onRemoved.addListener((tabId) => {
    tabStateCache.delete(tabId);
    tabLocks.delete(tabId);
    cancelAiJob(tabId);
    chrome.storage.local.remove([getTabKey(tabId), AI_STATUS_PREFIX + tabId]);
});

// ------------------------------------------------------------------
// Mesaj Dinleyicisi
// ------------------------------------------------------------------
function cacheSet(map, key, value, max) {
    if (map.has(key)) map.delete(key);
    if (map.size >= max) {
        map.delete(map.keys().next().value);
    }
    map.set(key, value);
}

async function googleTranslate(text, { lowercase = true } = {}) {
    let clean = (text || "").trim();
    if (lowercase) clean = clean.toLowerCase();
    if (!clean) return "";
    if (translationCache.has(clean)) {
        return translationCache.get(clean);
    }

    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=tr&dt=t&q=${encodeURIComponent(clean)}`;
    const response = await fetch(url);
    if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
    }
    const data = await response.json();
    const translated = Array.isArray(data?.[0])
        ? data[0].map(part => part?.[0] || "").join("").trim()
        : "";

    if (translated) {
        cacheSet(translationCache, clean, translated, MAX_TRANSLATION_CACHE);
    }
    return translated || "Çeviri yok";
}

function translateWord(word) {
    return googleTranslate(word, { lowercase: true });
}

// ------------------------------------------------------------------
// Bağlama Duyarlı AI Çeviri (Google Gemini - ücretsiz API anahtarı)
// ------------------------------------------------------------------
const DEFAULT_GEMINI_MODEL = "gemini-flash-lite-latest";
const FALLBACK_GEMINI_MODELS = [
    "gemini-flash-lite-latest",
    "gemini-flash-latest",
    "gemini-2.5-flash-lite",
    "gemini-2.5-flash"
];
const lineCache = new Map();
const MAX_LINE_CACHE = 500;
const lineInflight = new Map();
let geminiCooldownUntil = 0;
let workingGeminiModel = "";

const GEMINI_SCHEMA = {
    type: "OBJECT",
    properties: {
        sentence: { type: "STRING" },
        words: { type: "ARRAY", items: { type: "STRING" } }
    },
    required: ["sentence", "words"]
};

function buildGeminiPrompt({ line, tokens, prev, next }) {
    return [
        "Sen profesyonel bir altyazı çevirmenisin. Hedef dil: Türkçe.",
        "Görev:",
        "1) \"CURRENT\" satırını bağlama uygun, doğal ve akıcı Türkçeye çevir (\"sentence\").",
        "2) \"TOKENS\" dizisindeki HER öğe için, o kelimenin BU CÜMLEDEKİ anlamına uygun kısa Türkçe karşılığı ver (\"words\").",
        "   - \"words\" dizisi TOKENS ile AYNI uzunlukta ve AYNI sırada olmalı.",
        "   - Sözlük anlamı değil, cümledeki gerçek anlamı ver (deyim/phrasal verb ise o anlamı kullan, ör. \"run the company\" -> run: \"yönetmek\").",
        "   - Her karşılık en fazla 1-4 kelime olsun; açıklama ekleme.",
        "PREVIOUS ve NEXT satırları yalnızca bağlam içindir, çevirme.",
        "",
        `PREVIOUS: ${prev || "(yok)"}`,
        `CURRENT: ${line}`,
        `NEXT: ${next || "(yok)"}`,
        `TOKENS: ${JSON.stringify(tokens)}`
    ].join("\n");
}

const DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";
let geminiBaseUrl = DEFAULT_GEMINI_BASE_URL;

function normalizeBaseUrl(raw) {
    const v = String(raw || "").trim().replace(/\/+$/, "");
    return /^https?:\/\//i.test(v) ? v : DEFAULT_GEMINI_BASE_URL;
}

chrome.storage.local.get(["geminiBaseUrl"]).then(d => { geminiBaseUrl = normalizeBaseUrl(d.geminiBaseUrl); });
chrome.storage.onChanged.addListener((changes) => {
    if (changes.geminiBaseUrl) geminiBaseUrl = normalizeBaseUrl(changes.geminiBaseUrl.newValue);
});

// promptOrParts: düz metin ya da Gemini "parts" dizisi
async function callGemini(model, apiKey, promptOrParts, schema = GEMINI_SCHEMA, extraConfig = {}) {
    const url = `${geminiBaseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const parts = Array.isArray(promptOrParts) ? promptOrParts : [{ text: promptOrParts }];
    const res = await fetch(url, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey
        },
        body: JSON.stringify({
            contents: [{ role: "user", parts }],
            generationConfig: {
                temperature: 0.2,
                responseMimeType: "application/json",
                responseSchema: schema,
                ...extraConfig
            }
        })
    });

    if (!res.ok) {
        let detail = "";
        try {
            const errJson = await res.json();
            detail = errJson?.error?.message || "";
        } catch (_) {}
        const err = new Error(`Gemini HTTP ${res.status}${detail ? `: ${detail}` : ""}`);
        err.status = res.status;
        throw err;
    }

    const data = await res.json();
    const text = (data?.candidates?.[0]?.content?.parts || [])
        .map(p => p?.text || "")
        .join("")
        .trim();
    if (!text) throw new Error("Gemini boş yanıt döndü");

    const cleaned = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    return JSON.parse(cleaned);
}

async function analyzeLineWithGemini(payload, settings) {
    const apiKey = (settings.geminiApiKey || "").trim();
    const preferred = (settings.geminiModel || "").trim() || workingGeminiModel || DEFAULT_GEMINI_MODEL;
    const models = [preferred, ...FALLBACK_GEMINI_MODELS.filter(m => m !== preferred)];
    const prompt = buildGeminiPrompt(payload);

    let lastErr = null;
    const errors = [];
    for (const model of models) {
        try {
            const parsed = await callGemini(model, apiKey, prompt);
            workingGeminiModel = model;
            const sentence = typeof parsed?.sentence === "string" ? parsed.sentence.trim() : "";
            let words = Array.isArray(parsed?.words) ? parsed.words.map(w => String(w || "").trim()) : null;
            if (words && words.length !== payload.tokens.length) words = null;
            if (!sentence && !words) throw new Error("Gemini geçersiz yanıt");
            chrome.storage.local.remove("lastAiError");
            return { sentence, words, model };
        } catch (err) {
            lastErr = err;
            errors.push(`${model}: ${err?.message || err}`);
            // Anahtar geçersizse diğer modelleri denemenin anlamı yok
            const msg = String(err?.message || "");
            if (err?.status === 401 || err?.status === 403 || /api key/i.test(msg)) break;
            // Diğer tüm hatalarda (404, 400, 429 model kotası, 5xx, ağ) sıradaki modeli dene
        }
    }
    const finalErr = lastErr || new Error("Gemini hatası");
    if (errors.length > 1) finalErr.message = errors.join(" | ");
    chrome.storage.local.set({ lastAiError: { message: finalErr.message, time: Date.now() } });
    throw finalErr;
}

async function analyzeLine(request) {
    const line = (request.line || "").replace(/\s+/g, " ").trim();
    if (!line) return { ok: false, error: "Boş satır" };
    const tokens = Array.isArray(request.tokens) ? request.tokens.map(t => String(t || "")) : [];
    const prev = (request.prev || "").trim();
    const next = (request.next || "").trim();

    const settings = await chrome.storage.local.get(["aiEngine", "geminiApiKey", "geminiModel"]);
    const engine = settings.aiEngine || "gemini";
    const useAi = engine === "gemini" && Boolean((settings.geminiApiKey || "").trim());
    const cacheKey = `${useAi ? "ai" : "g"}|${prev}|${line}|${tokens.join("\u0001")}`;

    if (lineCache.has(cacheKey)) return lineCache.get(cacheKey);
    if (lineInflight.has(cacheKey)) return lineInflight.get(cacheKey);

    const task = (async () => {
        let aiError = "";
        if (useAi && (request.force || Date.now() >= geminiCooldownUntil)) {
            try {
                const ai = await analyzeLineWithGemini({ line, tokens, prev, next }, settings);
                let sentence = ai.sentence;
                if (!sentence) {
                    sentence = await googleTranslate(line, { lowercase: false }).catch(() => "");
                }
                const result = { ok: true, sentence, words: ai.words, source: "ai", model: ai.model };
                cacheSet(lineCache, cacheKey, result, MAX_LINE_CACHE);
                return result;
            } catch (err) {
                aiError = err?.message || "Gemini hatası";
                if (err?.status === 429 || err?.status === 503) {
                    geminiCooldownUntil = Date.now() + 30000;
                }
            }
        } else if (useAi) {
            aiError = "Gemini kotası doldu, kısa süre Google kullanılıyor";
        }

        // Yedek: Google Çeviri ile tüm satır
        const sentence = await googleTranslate(line, { lowercase: false });
        // AI hatası geçici olabilir; yedek sonucu önbelleğe alma
        return { ok: true, sentence, words: null, source: "google", aiError };
    })();

    lineInflight.set(cacheKey, task);
    try {
        return await task;
    } finally {
        lineInflight.delete(cacheKey);
    }
}

// ------------------------------------------------------------------
// AI Türkçe Altyazı (altyazısı olmayan YouTube videoları)
// Gemini, YouTube URL'sini pencere pencere (startOffset/endOffset) işler;
// oynatma konumunun önünde giderek çeviriyi önceden hazırlar.
// ------------------------------------------------------------------
const AI_CACHE_PREFIX = "aiSubs_";
const AI_STATUS_PREFIX = "aiStatus_";
const AI_CACHE_INDEX_KEY = "aiSubsIndex";
const AI_MAX_CACHED_VIDEOS = 40;
const AI_FIRST_WINDOW = 30;     // hızlı başlangıç için kısa ilk pencere
const AI_WINDOW = 120;          // sonraki pencereler
const AI_LOOKAHEAD = 360;       // oynatma konumunun ne kadar önüne geçilsin (sn)
const AI_MAX_PARALLEL = 2;
const AI_MAX_ATTEMPTS = 3;
const aiJobs = new Map();       // tabId -> job

const AI_SUB_SCHEMA = {
    type: "OBJECT",
    properties: {
        cues: {
            type: "ARRAY",
            items: {
                type: "OBJECT",
                properties: {
                    start: { type: "NUMBER" },
                    end: { type: "NUMBER" },
                    tr: { type: "STRING" }
                },
                required: ["start", "end", "tr"]
            }
        }
    },
    required: ["cues"]
};

function parseYouTubeIdFromUrl(urlStr) {
    try {
        const u = new URL(urlStr);
        if (!/(^|\.)youtube(-nocookie)?\.com$/.test(u.hostname)) return "";
        if (u.searchParams.get("v")) return u.searchParams.get("v");
        const m = u.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]{6,})/);
        return m ? m[1] : "";
    } catch {
        return "";
    }
}

function buildAiSubPrompt(s, e) {
    return [
        `This clip is the segment from ${s} to ${e} seconds of a YouTube video.`,
        "Listen ONLY to the spoken words in this segment and produce Turkish subtitles for it.",
        "Rules:",
        `- "start"/"end" are ABSOLUTE times in seconds within the FULL video (so between ${s} and ${e}), with one decimal, e.g. ${(s + 3.4).toFixed(1)}.`,
        "- Timings must match exactly when the words are spoken.",
        "- Each cue is one short subtitle: about 1-6 seconds, max ~80 characters.",
        "- \"tr\": natural, fluent Turkish translation of what is said (not word-for-word). Do NOT include the original English.",
        "- Skip music, silence and non-speech sounds. If there is no speech, return an empty \"cues\" array.",
        "- Do not invent dialogue that is not spoken."
    ].join("\n");
}

function normalizeAiCues(rawCues, s, e) {
    if (!Array.isArray(rawCues)) return [];
    let cues = rawCues
        .map(c => ({
            start: Number(c?.start),
            end: Number(c?.end),
            text: String(c?.tr || "").replace(/\s+/g, " ").trim()
        }))
        .filter(c => c.text && Number.isFinite(c.start));

    if (cues.length === 0) return [];

    // Model zamanları klibe göre (0'dan) verdiyse mutlak zamana çevir
    const len = e - s;
    const minStart = Math.min(...cues.map(c => c.start));
    const maxT = Math.max(...cues.map(c => (Number.isFinite(c.end) ? c.end : c.start)));
    if (s > 0 && minStart < s - 2 && maxT <= len + 2) {
        cues = cues.map(c => ({ ...c, start: c.start + s, end: c.end + s }));
    }

    cues = cues
        .map(c => {
            const start = Math.max(s, Math.min(c.start, e));
            let end = Number.isFinite(c.end) && c.end > start ? c.end : start + 2.5;
            end = Math.min(end, e + 1, start + 10);
            return { start, end, text: c.text };
        })
        .filter(c => c.end > c.start)
        .sort((a, b) => a.start - b.start);

    for (let i = 0; i < cues.length - 1; i++) {
        if (cues[i].end > cues[i + 1].start) cues[i].end = Math.max(cues[i].start + 0.3, cues[i + 1].start);
    }
    return cues;
}

function mergeRanges(ranges) {
    const sorted = ranges.filter(r => r[1] > r[0]).sort((a, b) => a[0] - b[0]);
    const out = [];
    for (const r of sorted) {
        const last = out[out.length - 1];
        if (last && r[0] <= last[1] + 0.5) last[1] = Math.max(last[1], r[1]);
        else out.push([r[0], r[1]]);
    }
    return out;
}

// from noktasından itibaren kapsanmamış ilk boşluğu bul: [gapStart, gapEnd)
function findGap(from, ranges, limit) {
    let x = from;
    const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
    let moved = true;
    while (moved) {
        moved = false;
        for (const r of sorted) {
            if (r[0] <= x + 0.5 && r[1] > x) {
                x = r[1];
                moved = true;
            }
        }
    }
    let gapEnd = limit;
    for (const r of sorted) {
        if (r[0] > x && r[0] < gapEnd) gapEnd = r[0];
    }
    return [x, gapEnd];
}

async function loadAiCache(videoId) {
    const key = AI_CACHE_PREFIX + videoId;
    const data = await chrome.storage.local.get([key]);
    const c = data[key];
    return {
        cues: Array.isArray(c?.cues) ? c.cues : [],
        done: Array.isArray(c?.done) ? c.done : []
    };
}

async function saveAiCache(job) {
    const key = AI_CACHE_PREFIX + job.videoId;
    await chrome.storage.local.set({
        [key]: { cues: job.cues, done: job.done, duration: job.duration, updated: Date.now() }
    });
    const idx = (await chrome.storage.local.get([AI_CACHE_INDEX_KEY]))[AI_CACHE_INDEX_KEY] || [];
    const next = [job.videoId, ...idx.filter(v => v !== job.videoId)];
    const evicted = next.splice(AI_MAX_CACHED_VIDEOS);
    await chrome.storage.local.set({ [AI_CACHE_INDEX_KEY]: next });
    if (evicted.length) await chrome.storage.local.remove(evicted.map(v => AI_CACHE_PREFIX + v));
}

function contiguousCoveredUntil(job) {
    const [x] = findGap(Math.floor(job.playhead), job.done, job.duration || Infinity);
    return x;
}

function publishAiStatus(tabId, job, extra = {}) {
    const status = {
        videoId: job.videoId,
        state: job.error ? "error" : (job.duration > 0 && findGap(0, job.done, job.duration)[0] >= job.duration - 1 ? "done" : "running"),
        playhead: job.playhead,
        coveredUntil: contiguousCoveredUntil(job),
        duration: job.duration,
        inflight: job.inflight.size,
        error: job.error || "",
        model: job.model || "",
        time: Date.now(),
        ...extra
    };
    chrome.storage.local.set({ [AI_STATUS_PREFIX + tabId]: status });
    notifyTab(tabId, { action: "AI_STATUS", status });
}

async function transcribeWindow(job, s, e) {
    const settings = await chrome.storage.local.get(["geminiApiKey", "geminiModel"]);
    const apiKey = (settings.geminiApiKey || "").trim();
    if (!apiKey) throw Object.assign(new Error("Gemini API anahtarı yok"), { fatal: true });

    const parts = [
        {
            fileData: { fileUri: `https://www.youtube.com/watch?v=${job.videoId}` },
            videoMetadata: { startOffset: `${s}s`, endOffset: `${e}s`, fps: 0.2 }
        },
        { text: buildAiSubPrompt(s, e) }
    ];
    const extra = { mediaResolution: "MEDIA_RESOLUTION_LOW" };

    const preferred = (settings.geminiModel || "").trim() || job.model || workingGeminiModel || DEFAULT_GEMINI_MODEL;
    const models = [preferred, ...FALLBACK_GEMINI_MODELS.filter(m => m !== preferred)];
    const errors = [];
    let lastErr = null;
    for (const model of models) {
        try {
            const parsed = await callGemini(model, apiKey, parts, AI_SUB_SCHEMA, extra);
            job.model = model;
            return normalizeAiCues(parsed?.cues, s, e);
        } catch (err) {
            lastErr = err;
            errors.push(`${model}: ${err?.message || err}`);
            const msg = String(err?.message || "");
            if (err?.status === 401 || err?.status === 403 || /api key/i.test(msg)) {
                err.fatal = true;
                break;
            }
            if (err?.status === 429) break; // kota: tüm modeller aynı kotayı paylaşır, bekle
        }
    }
    const finalErr = lastErr || new Error("Gemini hatası");
    if (errors.length > 1) finalErr.message = errors.join(" | ");
    throw finalErr;
}

function pumpAiJob(tabId) {
    const job = aiJobs.get(tabId);
    if (!job || job.cancelled || job.error) return;
    if (Date.now() < job.retryAt) {
        clearTimeout(job.retryTimer);
        job.retryTimer = setTimeout(() => pumpAiJob(tabId), job.retryAt - Date.now() + 50);
        return;
    }

    const limit = job.duration > 0 ? job.duration : Infinity;
    while (job.inflight.size < AI_MAX_PARALLEL) {
        const reserved = [...job.done, ...[...job.inflight.values()]];
        const from = Math.max(0, Math.floor(job.playhead));
        const [gapStart, gapEnd] = findGap(from, reserved, limit);
        if (gapStart >= limit - 0.5) break;                       // video sonu
        if (gapStart - job.playhead > AI_LOOKAHEAD) break;       // yeterince öndeyiz

        const nearPlayhead = gapStart - job.playhead < 5;
        const len = nearPlayhead ? AI_FIRST_WINDOW : AI_WINDOW;
        const s = Math.floor(gapStart);
        let e = Math.min(s + len, gapEnd, limit);
        if (limit - e < 15) e = limit;                            // son kırıntıyı ayrı istek yapma
        e = Math.ceil(e);
        if (e - s < 1) break;

        const key = `${s}-${e}`;
        job.inflight.set(key, [s, e]);
        runAiWindow(tabId, job, key, s, e);
    }
    publishAiStatus(tabId, job);
}

async function runAiWindow(tabId, job, key, s, e) {
    try {
        const cues = await transcribeWindow(job, s, e);
        if (job.cancelled) return;
        job.attempts.delete(key);
        job.cues = job.cues.filter(c => c.start < s || c.start >= e).concat(cues).sort((a, b) => a.start - b.start);
        job.done = mergeRanges([...job.done, [s, e]]);
        await saveAiCache(job);
        notifyTab(tabId, { action: "AI_CUES", videoId: job.videoId, cues, range: [s, e] });
        chrome.storage.local.remove("lastAiError");
    } catch (err) {
        if (job.cancelled) return;
        const msg = err?.message || "Gemini hatası";
        const attempts = (job.attempts.get(key) || 0) + 1;
        job.attempts.set(key, attempts);
        if (err?.status === 429 || err?.status === 503) {
            job.retryAt = Date.now() + 30000;
            geminiCooldownUntil = job.retryAt;
        } else if (err?.fatal || attempts >= AI_MAX_ATTEMPTS) {
            job.error = /fileUri|file_data|youtube|private|not accessible|unavailable/i.test(msg)
                ? `Gemini bu videoya erişemedi (özel/yaş sınırlı/üyelere özel olabilir). ${msg}`
                : msg;
            chrome.storage.local.set({ lastAiError: { message: job.error, time: Date.now() } });
        } else {
            job.retryAt = Date.now() + 3000 * attempts;
        }
    } finally {
        job.inflight.delete(key);
        if (!job.cancelled) {
            publishAiStatus(tabId, job);
            pumpAiJob(tabId);
        }
    }
}

function cancelAiJob(tabId) {
    const job = aiJobs.get(tabId);
    if (job) {
        job.cancelled = true;
        clearTimeout(job.retryTimer);
        aiJobs.delete(tabId);
    }
}

// İçerik betiği oynatma sırasında düzenli "tick" gönderir: hem işi başlatır/sürdürür
// (service worker yeniden başlarsa iş önbellekten kurulur) hem de konumu günceller.
async function handleAiTick(tabId, { videoId, currentTime, duration, restart }) {
    if (!videoId) return { ok: false, error: "Video kimliği yok" };
    let job = aiJobs.get(tabId);
    if (job && job.videoId !== videoId) {
        cancelAiJob(tabId);
        job = null;
    }
    if (job && restart && job.error) {
        job.error = "";
        job.attempts.clear();
        job.retryAt = 0;
    }
    if (!job) {
        const cache = await loadAiCache(videoId);
        job = aiJobs.get(tabId);   // await sırasında başka tick oluşturmuş olabilir
        if (!job || job.videoId !== videoId) {
            job = {
                videoId,
                duration: 0,
                playhead: 0,
                cues: cache.cues,
                done: mergeRanges(cache.done),
                inflight: new Map(),
                attempts: new Map(),
                retryAt: 0,
                retryTimer: null,
                error: "",
                model: "",
                cancelled: false
            };
            aiJobs.set(tabId, job);
        }
    }
    if (Number.isFinite(duration) && duration > 0) job.duration = duration;
    if (Number.isFinite(currentTime) && currentTime >= 0) job.playhead = currentTime;
    pumpAiJob(tabId);
    return { ok: true };
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    const senderTabId = sender?.tab?.id;

    (async () => {
        try {
            switch (request.action) {
            case "GET_TAB_STATE": {
                const tabId = typeof request.tabId === "number" ? request.tabId : senderTabId;
                if (typeof tabId !== "number" || tabId < 0) {
                    sendResponse({ ok: false, state: defaultTabState() });
                    return;
                }
                const state = await withTabLock(tabId, () => getTabState(tabId));
                sendResponse({ ok: true, state });
                return;
            }

            case "PAGE_NAVIGATED": {
                if (typeof senderTabId !== "number" || senderTabId < 0) {
                    sendResponse({ ok: false });
                    return;
                }
                const nextVideoId = request.videoId || "";
                cancelAiJob(senderTabId);
                chrome.storage.local.remove(AI_STATUS_PREFIX + senderTabId);
                await withTabLock(senderTabId, async () => {
                    const nextState = {
                        foundSubs: [],
                        activeSubId: "",
                        videoId: nextVideoId
                    };
                    await saveTabState(senderTabId, nextState);
                });
                sendResponse({ ok: true });
                return;
            }

            case "ADD_SUBTITLES_BATCH": {
                const tabId = typeof request.tabId === "number" ? request.tabId : senderTabId;
                await addSubtitlesToTab(tabId, request.subs, request.videoId);
                sendResponse({ ok: true });
                return;
            }

            case "SET_ACTIVE_SUB": {
                const tabId = typeof request.tabId === "number" ? request.tabId : senderTabId;
                if (typeof tabId !== "number" || tabId < 0) {
                    sendResponse({ ok: false });
                    return;
                }
                let selectedSub = null;
                await withTabLock(tabId, async () => {
                    const state = await getTabState(tabId);
                    state.activeSubId = request.activeSubId || "";
                    selectedSub = state.foundSubs.find(s => s.id === state.activeSubId) || null;
                    await saveTabState(tabId, state);
                });
                notifyTab(tabId, {
                    action: "APPLY_SUBTITLE",
                    activeSubId: request.activeSubId || "",
                    sub: selectedSub
                });
                sendResponse({ ok: true, sub: selectedSub });
                return;
            }

            case "ADD_MANUAL_SUB": {
                const tabId = request.tabId;
                if (typeof tabId !== "number" || tabId < 0 || !request.sub) {
                    sendResponse({ ok: false });
                    return;
                }
                await withTabLock(tabId, async () => {
                    const state = await getTabState(tabId);
                    state.foundSubs.push(request.sub);
                    state.activeSubId = request.sub.id;
                    await saveTabState(tabId, state);
                });
                notifyTab(tabId, {
                    action: "APPLY_SUBTITLE",
                    activeSubId: request.sub.id,
                    sub: request.sub
                });
                sendResponse({ ok: true });
                return;
            }

            case "CLEAR_TAB_SUBS": {
                const tabId = typeof request.tabId === "number" ? request.tabId : senderTabId;
                if (typeof tabId !== "number" || tabId < 0) {
                    sendResponse({ ok: false });
                    return;
                }
                await withTabLock(tabId, async () => {
                    const state = await getTabState(tabId);
                    state.foundSubs = [];
                    state.activeSubId = "";
                    await saveTabState(tabId, state);
                });
                notifyTab(tabId, {
                    action: "APPLY_SUBTITLE",
                    activeSubId: "",
                    sub: null
                });
                sendResponse({ ok: true });
                return;
            }

            case "TRANSLATE_WORD": {
                try {
                    const translation = await translateWord(request.word);
                    sendResponse({ ok: true, translation });
                } catch (err) {
                    sendResponse({ ok: false, error: err?.message || "Çeviri hatası" });
                }
                return;
            }

            case "TRANSLATE_TEXT": {
                try {
                    const translation = await googleTranslate(request.text, { lowercase: false });
                    sendResponse({ ok: true, translation });
                } catch (err) {
                    sendResponse({ ok: false, error: err?.message || "Çeviri hatası" });
                }
                return;
            }

            case "ANALYZE_LINE": {
                try {
                    const result = await analyzeLine(request);
                    sendResponse(result);
                } catch (err) {
                    sendResponse({ ok: false, error: err?.message || "Çeviri hatası" });
                }
                return;
            }

            case "AI_SUB_START": {
                const tabId = typeof request.tabId === "number" ? request.tabId : senderTabId;
                if (typeof tabId !== "number" || tabId < 0) {
                    sendResponse({ ok: false, error: "Sekme yok" });
                    return;
                }
                const tab = await chrome.tabs.get(tabId).catch(() => null);
                const videoId = parseYouTubeIdFromUrl(tab?.url || "");
                if (!videoId) {
                    sendResponse({ ok: false, error: "Bu sekmede bir YouTube videosu yok" });
                    return;
                }
                const { geminiApiKey } = await chrome.storage.local.get(["geminiApiKey"]);
                if (!(geminiApiKey || "").trim()) {
                    sendResponse({ ok: false, error: "Önce Gemini API anahtarını girin" });
                    return;
                }
                const aiSub = {
                    id: `ai_${videoId}`,
                    type: "ai",
                    data: "__ai__",
                    videoId,
                    dedupeKey: `ai:${videoId}`,
                    label: "🤖 🇹🇷 AI Türkçe (Gemini)"
                };
                await addSubtitlesToTab(tabId, [aiSub], videoId);
                await withTabLock(tabId, async () => {
                    const state = await getTabState(tabId);
                    state.activeSubId = aiSub.id;
                    await saveTabState(tabId, state);
                });
                const job = aiJobs.get(tabId);
                if (job && job.videoId === videoId && job.error) {
                    job.error = "";
                    job.attempts.clear();
                    job.retryAt = 0;
                }
                notifyTab(tabId, { action: "APPLY_SUBTITLE", activeSubId: aiSub.id, sub: aiSub });
                sendResponse({ ok: true, videoId });
                return;
            }

            case "AI_TICK": {
                if (typeof senderTabId !== "number" || senderTabId < 0) {
                    sendResponse({ ok: false });
                    return;
                }
                sendResponse(await handleAiTick(senderTabId, request));
                return;
            }

            case "AI_SUB_STOP": {
                const tabId = typeof request.tabId === "number" ? request.tabId : senderTabId;
                cancelAiJob(tabId);
                sendResponse({ ok: true });
                return;
            }

            case "FETCH_SUBTITLE_URL": {
                try {
                    const res = await fetch(request.url);
                    if (!res.ok) {
                        sendResponse({ ok: false, status: res.status });
                        return;
                    }
                    const text = await res.text();
                    sendResponse({ ok: true, text });
                } catch (err) {
                    sendResponse({ ok: false, error: err?.message || "İndirme hatası" });
                }
                return;
            }

            default:
                sendResponse({ ok: false, error: "Bilinmeyen komut" });
            }
        } catch (err) {
            sendResponse({ ok: false, error: err?.message || "Beklenmeyen hata" });
        }
    })();

    return true;
});
