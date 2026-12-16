const statusBox = document.getElementById("status-box");
const subSelector = document.getElementById("sub-selector");

let activeTabId = null;

function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, ch => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"
    }[ch]));
}

const lastLogEl = document.getElementById("last-log");
const MAX_LOG_LINES = 60;

function logClass(msg) {
    if (/^✅/.test(msg)) return "ok";
    if (/^❌/.test(msg)) return "err";
    if (/^⚠/.test(msg)) return "warn";
    return "";
}

function syncLastLog() {
    const first = statusBox.firstElementChild || statusBox.firstChild;
    const text = (first?.textContent || "").replace(/^[›>]\s*/, "").trim();
    lastLogEl.textContent = text || "—";
    lastLogEl.className = "last-log " + (first?.classList ? [...first.classList].filter(c => c !== "log-line").join(" ") : "");
}

function log(msg) {
    const line = document.createElement("div");
    line.className = ("log-line " + logClass(msg)).trim();
    line.textContent = "› " + msg;
    statusBox.prepend(line);
    while (statusBox.childNodes.length > MAX_LOG_LINES) statusBox.lastChild.remove();
    statusBox.scrollTop = 0;
    syncLastLog();
    chrome.storage.local.set({ logs: statusBox.innerHTML });
}

const subCountEl = document.getElementById("sub-count");

function updateDropdown(subs, activeId) {
    const n = subs ? subs.length : 0;
    subCountEl.textContent = n;
    subCountEl.classList.toggle("has", n > 0);
    subSelector.innerHTML = "";

    const defaultOpt = document.createElement("option");
    defaultOpt.value = "";
    defaultOpt.innerText = subs && subs.length > 0 ? "-- Altyazı Seçin --" : "-- Liste Boş --";
    subSelector.appendChild(defaultOpt);

    if (subs && subs.length > 0) {
        subs.forEach(sub => {
            const opt = document.createElement("option");
            opt.value = sub.id;
            opt.innerText = sub.label;
            if (sub.id === activeId) opt.selected = true;
            subSelector.appendChild(opt);
        });
    }
}

async function getActiveTab() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab || null;
}

async function refreshTabSubs() {
    if (typeof activeTabId !== "number") return;
    try {
        const resp = await chrome.runtime.sendMessage({ action: "GET_TAB_STATE", tabId: activeTabId });
        if (resp && resp.ok && resp.state) {
            updateDropdown(resp.state.foundSubs, resp.state.activeSubId);
        }
    } catch (_) {}
}

// Eklenti yeniden yüklendiğinde açık sekmedeki eski content.js kopar;
// liste storage'dan gelmeye devam eder ama altyazı ekrana basılamaz.
let activeTabUrl = "";
const staleAlert = document.getElementById("stale-alert");

async function checkContentAlive() {
    if (typeof activeTabId !== "number" || !/^https?:/i.test(activeTabUrl)) return true;
    try {
        await chrome.tabs.sendMessage(activeTabId, { action: "PING" });
        staleAlert.hidden = true;
        return true;
    } catch (err) {
        const msg = String(err?.message || err);
        if (!/Receiving end does not exist|Could not establish connection/i.test(msg)) {
            return true; // betik var, sadece yanıt vermedi
        }
        staleAlert.hidden = false;
        return false;
    }
}

document.getElementById("btn-reload-tab").onclick = async () => {
    if (typeof activeTabId !== "number") return;
    await chrome.tabs.reload(activeTabId);
    staleAlert.hidden = true;
    log("Sayfa yenilendi; video yüklenince 'Sayfayı Tara'ya basın.");
};

async function sendTabCommand(actionName, successMsg) {
    if (typeof activeTabId !== "number") {
        log("Aktif sekme bulunamadı.");
        return;
    }
    try {
        await chrome.tabs.sendMessage(activeTabId, { action: actionName });
        log(successMsg);
    } catch (_) {
        staleAlert.hidden = false;
        log("⚠ Bu sayfada içerik betiği aktif değil (sayfayı yenileyin).");
    }
}

// Başlangıç Yüklemesi
(async () => {
    const settings = await chrome.storage.local.get(["subDelay", "subSize", "subPos", "logs"]);
    if (settings.subDelay !== undefined) {
        document.getElementById("delay-input").value = settings.subDelay;
    }
    if (settings.subSize !== undefined) {
        document.getElementById("size-slider").value = settings.subSize;
        document.getElementById("size-val").innerText = settings.subSize + "vw";
    }
    if (settings.subPos !== undefined) {
        document.getElementById("pos-slider").value = settings.subPos;
        document.getElementById("pos-val").innerText = settings.subPos + "%";
    }
    updateSliderFill(document.getElementById("size-slider"));
    updateSliderFill(document.getElementById("pos-slider"));
    if (settings.logs) statusBox.innerHTML = settings.logs;
    syncLastLog();

    const tab = await getActiveTab();
    if (tab && typeof tab.id === "number") {
        activeTabId = tab.id;
        activeTabUrl = tab.url || "";
        await refreshTabSubs();
        loadAiStatus();
        checkContentAlive();
    } else {
        updateDropdown([], "");
    }
})();

// ------------------------------------------------------------------
// AI Türkçe Altyazı
// ------------------------------------------------------------------
const aiSubBtn = document.getElementById("btn-ai-sub");
const aiProgress = document.getElementById("ai-progress");
const aiProgressText = document.getElementById("ai-progress-text");
const aiBarFill = document.getElementById("ai-bar-fill");
const aiBarHead = document.getElementById("ai-bar-head");
const aiAutoStart = document.getElementById("ai-auto-start");
let lastAiErrorLogged = "";

function fmtTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return "?";
    sec = Math.floor(sec);
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = String(sec % 60).padStart(2, "0");
    return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

function renderAiStatus(st) {
    if (!st) {
        aiProgress.hidden = true;
        return;
    }
    aiProgress.hidden = false;
    const dur = st.duration > 0 ? st.duration : 0;
    const pct = v => (dur ? Math.min(100, (v / dur) * 100) : 0) + "%";
    aiBarFill.style.width = pct(st.coveredUntil);
    aiBarHead.style.left = pct(st.playhead);
    aiProgressText.classList.toggle("err", st.state === "error");
    if (st.state === "error") {
        aiProgressText.textContent = "❌ " + st.error;
        if (st.error !== lastAiErrorLogged) {
            lastAiErrorLogged = st.error;
            log("❌ AI altyazı: " + st.error);
        }
    } else if (st.state === "done") {
        aiProgressText.textContent = `✅ Tüm video çevrildi (${fmtTime(dur)})${st.model ? " · " + st.model : ""}`;
    } else {
        const ahead = Math.max(0, st.coveredUntil - st.playhead);
        aiProgressText.textContent = `Hazır: ${fmtTime(st.coveredUntil)}${dur ? " / " + fmtTime(dur) : ""}`
            + ` · ${Math.round(ahead)} sn önde${st.inflight ? ` · ${st.inflight} parça işleniyor` : ""}`;
    }
}

async function loadAiStatus() {
    if (typeof activeTabId !== "number") return;
    const key = `aiStatus_${activeTabId}`;
    const data = await chrome.storage.local.get([key, "geminiApiKey"]);
    renderAiStatus(data[key]);
    const isYt = /^https?:\/\/([^/]+\.)?youtube(-nocookie)?\.com\//i.test(activeTabUrl);
    aiSubBtn.disabled = !isYt || !(data.geminiApiKey || "").trim();
    aiSubBtn.title = !isYt ? "Yalnızca YouTube videolarında çalışır"
        : !(data.geminiApiKey || "").trim() ? "Önce aşağıdan Gemini API anahtarını girin"
        : "Altyazısı olmayan videoyu Gemini ile dinleyip Türkçe altyazı oluşturur";
}

aiSubBtn.onclick = async () => {
    if (typeof activeTabId !== "number") return;
    lastAiErrorLogged = "";
    try {
        const resp = await chrome.runtime.sendMessage({ action: "AI_SUB_START", tabId: activeTabId });
        if (!resp?.ok) {
            log("⚠ " + (resp?.error || "AI altyazı başlatılamadı"));
            return;
        }
        if (!(await checkContentAlive())) {
            log("⚠ Sayfa bağlantısı yok — sayfayı yenileyip tekrar deneyin.");
            return;
        }
        log("🤖 AI Türkçe altyazı başlatıldı; çeviri oynatmanın önünde hazırlanıyor.");
    } catch (err) {
        log("❌ " + (err?.message || err));
    }
};

chrome.storage.local.get(["aiAutoStart"]).then(d => { aiAutoStart.checked = Boolean(d.aiAutoStart); });
aiAutoStart.onchange = () => chrome.storage.local.set({ aiAutoStart: aiAutoStart.checked });

// Aktif sekmenin altyazı listesi değiştiğinde menüyü canlı güncelle
chrome.storage.onChanged.addListener((changes) => {
    if (typeof activeTabId !== "number") return;
    const aiKey = `aiStatus_${activeTabId}`;
    if (changes[aiKey]) renderAiStatus(changes[aiKey].newValue);
    if (changes.geminiApiKey) loadAiStatus();
    const tabKey = `tabSubs_${activeTabId}`;
    if (changes[tabKey] && changes[tabKey].newValue) {
        const next = changes[tabKey].newValue;
        updateDropdown(next.foundSubs, next.activeSubId);
    }
});

// Kullanıcı menüden bir altyazı seçtiğinde
subSelector.onchange = async (e) => {
    if (typeof activeTabId !== "number") return;
    const selectedId = e.target.value;
    await chrome.runtime.sendMessage({
        action: "SET_ACTIVE_SUB",
        tabId: activeTabId,
        activeSubId: selectedId
    });
    if (!(await checkContentAlive())) {
        log("⚠ Altyazı seçildi ama sayfa bağlantısı yok — sayfayı yenileyin.");
        return;
    }
    log(selectedId === "" ? "Altyazı kapatıldı." : "Yeni altyazı seçildi.");
};

// Manuel SRT/VTT Yükleme
document.getElementById("srt-upload").onchange = (e) => {
    loadSubFile(e.target.files[0]);
    e.target.value = "";
};

function loadSubFile(file) {
    if (!file) return;
    if (typeof activeTabId !== "number") {
        log("Aktif sekme bulunamadı.");
        return;
    }
    if (!/\.(srt|vtt)$/i.test(file.name)) {
        log("⚠ Yalnızca .srt veya .vtt dosyaları desteklenir.");
        return;
    }

    const reader = new FileReader();
    reader.onload = async (ev) => {
        const newSub = {
            id: "manual_" + Date.now(),
            type: "manual",
            data: ev.target.result,
            label: "📁 " + file.name
        };
        await chrome.runtime.sendMessage({
            action: "ADD_MANUAL_SUB",
            tabId: activeTabId,
            sub: newSub
        });
        log("Dosya eklendi: " + file.name);
    };
    reader.readAsText(file);
}

// Sürükle-bırak ile yükleme
let dragDepth = 0;
document.addEventListener("dragenter", (e) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepth++;
    document.body.classList.add("dragging");
});
document.addEventListener("dragover", (e) => e.preventDefault());
document.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) document.body.classList.remove("dragging");
});
document.addEventListener("drop", (e) => {
    e.preventDefault();
    dragDepth = 0;
    document.body.classList.remove("dragging");
    loadSubFile(e.dataTransfer?.files?.[0]);
});

// Listeyi Temizle Butonu
document.getElementById("btn-clear-list").onclick = async () => {
    if (typeof activeTabId !== "number") return;
    await chrome.runtime.sendMessage({
        action: "CLEAR_TAB_SUBS",
        tabId: activeTabId
    });
    log("Altyazı listesi temizlendi.");
};

// Ayar Kontrolleri
const delayInput = document.getElementById("delay-input");

function setDelay(val) {
    if (Number.isNaN(val)) val = 0;
    delayInput.value = val;
    chrome.storage.local.set({ subDelay: val });
}

delayInput.oninput = () => {
    let val = parseInt(delayInput.value, 10);
    if (Number.isNaN(val)) val = 0;
    chrome.storage.local.set({ subDelay: val });
};

document.querySelectorAll(".step").forEach(btn => {
    btn.onclick = () => {
        const cur = parseInt(delayInput.value, 10) || 0;
        setDelay(cur + parseInt(btn.dataset.step, 10));
    };
});

document.getElementById("delay-reset").onclick = () => setDelay(0);

function updateSliderFill(slider) {
    const min = parseFloat(slider.min), max = parseFloat(slider.max);
    const pct = ((parseFloat(slider.value) - min) / (max - min)) * 100;
    slider.style.setProperty("--fill", pct + "%");
}

function bindSlider(sliderId, valId, unit, storageKey, defaultVal) {
    const slider = document.getElementById(sliderId);
    const valEl = document.getElementById(valId);
    const apply = () => {
        valEl.innerText = slider.value + unit;
        updateSliderFill(slider);
        chrome.storage.local.set({ [storageKey]: slider.value });
    };
    slider.oninput = apply;
    valEl.ondblclick = () => {
        slider.value = defaultVal;
        apply();
    };
}

bindSlider("size-slider", "size-val", "vw", "subSize", "2.2");
bindSlider("pos-slider", "pos-val", "%", "subPos", "12");

// Çeviri Motoru Ayarları
const aiEngineSelect = document.getElementById("ai-engine");
const geminiKeyInput = document.getElementById("gemini-key");
const geminiSettings = document.getElementById("gemini-settings");

const aiStatusEl = document.getElementById("ai-status");
const segButtons = document.querySelectorAll(".seg");

function syncGeminiVisibility() {
    geminiSettings.style.display = aiEngineSelect.value === "gemini" ? "block" : "none";
    segButtons.forEach(b => b.classList.toggle("active", b.dataset.engine === aiEngineSelect.value));
}

function setAiStatus(state, text) {
    aiStatusEl.className = "status-dot " + state;
    aiStatusEl.textContent = text;
}

function refreshAiStatusFromKey() {
    if (geminiKeyInput.value.trim()) setAiStatus("idle", "Anahtar girildi");
    else setAiStatus("", "Anahtar yok");
}

chrome.storage.local.get(["aiEngine", "geminiApiKey", "lastAiError"]).then((data) => {
    aiEngineSelect.value = data.aiEngine || "gemini";
    geminiKeyInput.value = data.geminiApiKey || "";
    syncGeminiVisibility();
    refreshAiStatusFromKey();
    if (data.lastAiError?.message) {
        const when = new Date(data.lastAiError.time).toLocaleTimeString("tr-TR");
        log(`⚠ Son Gemini hatası (${when}): ${data.lastAiError.message}`);
        setAiStatus("err", `Hata (${when})`);
    }
});

aiEngineSelect.onchange = () => {
    chrome.storage.local.set({ aiEngine: aiEngineSelect.value });
    syncGeminiVisibility();
    log(aiEngineSelect.value === "gemini" ? "Çeviri motoru: Gemini AI" : "Çeviri motoru: Google Çeviri");
};

segButtons.forEach(btn => {
    btn.onclick = () => {
        if (aiEngineSelect.value === btn.dataset.engine) return;
        aiEngineSelect.value = btn.dataset.engine;
        aiEngineSelect.onchange();
    };
});

const geminiBaseUrlInput = document.getElementById("gemini-base-url");
chrome.storage.local.get(["geminiBaseUrl"]).then(d => { geminiBaseUrlInput.value = d.geminiBaseUrl || ""; });
geminiBaseUrlInput.onchange = () => {
    const v = geminiBaseUrlInput.value.trim().replace(/\/+$/, "");
    if (v && !/^https?:\/\//i.test(v)) {
        log("⚠ API adresi http:// veya https:// ile başlamalı.");
        return;
    }
    chrome.storage.local.set({ geminiBaseUrl: v });
    log(v ? `API adresi: ${v}` : "API adresi: resmi Gemini API");
};

geminiKeyInput.oninput = () => {
    chrome.storage.local.set({ geminiApiKey: geminiKeyInput.value.trim() });
    refreshAiStatusFromKey();
};

document.getElementById("toggle-key").onclick = () => {
    geminiKeyInput.type = geminiKeyInput.type === "password" ? "text" : "password";
};

document.getElementById("btn-test-ai").onclick = async () => {
    const key = geminiKeyInput.value.trim();
    if (!key) {
        log("Önce Gemini API anahtarını girin.");
        return;
    }
    await chrome.storage.local.set({ geminiApiKey: key, aiEngine: "gemini" });
    aiEngineSelect.value = "gemini";
    syncGeminiVisibility();
    setAiStatus("idle", "Test ediliyor…");
    log("Gemini test ediliyor...");
    const sample = "He decided to run the company himself.";
    try {
        const resp = await chrome.runtime.sendMessage({
            action: "ANALYZE_LINE",
            line: sample,
            tokens: sample.split(/\s+/),
            force: true
        });
        if (resp && resp.ok && resp.source === "ai") {
            const runIdx = 3;
            const runWord = resp.words ? ` | run → ${resp.words[runIdx]}` : "";
            log(`✅ Gemini çalışıyor (${resp.model}): ${resp.sentence}${runWord}`);
            setAiStatus("ok", "Çalışıyor");
        } else {
            log(`❌ Gemini hatası: ${resp?.aiError || resp?.error || "bilinmeyen"}`);
            setAiStatus("err", "Hata");
        }
    } catch (err) {
        log(`❌ Test başarısız: ${err?.message || err}`);
        setAiStatus("err", "Hata");
    }
};

document.getElementById("btn-auto-find").onclick = () => {
    sendTabCommand("AUTO_SCAN", "Sayfa ve YouTube parçaları taranıyor...");
};

document.getElementById("btn-start").onclick = (e) => {
    const btn = e.currentTarget;
    btn.classList.remove("spin");
    void btn.offsetWidth;
    btn.classList.add("spin");
    sendTabCommand("START_SYSTEM", "Sistem ve tarayıcılar tetiklendi.");
};

document.getElementById("btn-clear-log").onclick = () => {
    statusBox.innerHTML = "";
    log("Kayıt temizlendi.");
};

document.getElementById("version-badge").textContent = "v" + chrome.runtime.getManifest().version;
