const $ = (id) => document.getElementById(id);

const urlForm = $("url-form");
const urlInput = $("url");
const fetchBtn = $("fetch-btn");
const inputError = $("input-error");

const preview = $("preview");
const thumb = $("thumb");
const titleEl = $("title");
const uploaderEl = $("uploader");
const durationEl = $("duration");
const typeSeg = $("type-seg");
const qualityGroup = $("quality-group");
const qualitySelect = $("quality");
const downloadBtn = $("download-btn");
const downloadLabel = $("download-label"); // 아이콘은 두고 글자만 바꾼다

const progress = $("progress");
const stageEl = $("stage");
const percentEl = $("percent");
const barFill = $("bar-fill");
const progressNote = $("progress-note");
const progressAction = $("progress-action"); // 진행 중엔 '취소', 끝나면 '다시 저장'

const statusEl = $("status");
const statusText = $("status-text");
const statusHint = $("status-hint");
const statusBar = $("status-bar");
const statusBarFill = $("status-bar-fill");
const statusAction = $("status-action");

let currentUrl = "";
let selectedType = "video";

// 서버에 JSON 으로 요청. 앱이 꺼져 있으면 알아들을 수 있는 말로 알려 준다
async function post(path, body) {
  let res;
  try {
    res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });
  } catch {
    throw new Error("youdown 에 연결하지 못했습니다. 앱이 켜져 있는지 확인해 주세요.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "요청을 처리하지 못했습니다.");
  return data;
}

// 상태 배너
// type: "loading" | "error" | "warn" | ""
// opts: { hint, percent(0~1), action: { label, onClick } }
function setStatus(type, text, opts = {}) {
  if (!text) {
    statusEl.classList.add("hidden");
    return;
  }
  statusEl.className = "status" + (type ? " " + type : "");
  statusText.textContent = text;

  statusHint.textContent = opts.hint || "";
  statusHint.classList.toggle("hidden", !opts.hint);

  const hasPct = typeof opts.percent === "number";
  statusBar.classList.toggle("hidden", !hasPct);
  if (hasPct) statusBarFill.style.width = Math.round(opts.percent * 100) + "%";

  if (opts.action) {
    statusAction.textContent = opts.action.label;
    statusAction.onclick = opts.action.onClick;
    statusAction.classList.remove("hidden");
  } else {
    statusAction.onclick = null;
    statusAction.classList.add("hidden");
  }
}

// 준비 상태 폴링 (최초 실행 시 yt-dlp/ffmpeg/deno 자동 설치 대기)
let fetching = false; // 영상 정보를 불러오는 중
function setReady(isReady) {
  const wasDisabled = urlInput.disabled;
  fetchBtn.disabled = !isReady || fetching;
  urlInput.disabled = !isReady;
  // 준비되면 바로 붙여넣을 수 있게
  if (isReady && wasDisabled && document.activeElement === document.body) urlInput.focus();
}

let appReady = false;
let appGone = false;
let updating = false; // 업데이트 적용 → 재시작 중
let knownVersion = null;
let doneNoticeUntil = 0;
let pollTimer = null;
const PAGE_OPENED = Date.now();

// 폴링은 항상 하나의 타이머로만 (중복 루프 방지)
function schedulePoll(ms) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(pollHealth, ms);
}

async function pollHealth() {
  try {
    const h = await (await fetch("/api/health", { cache: "no-store" })).json();
    appGone = false;

    // 업데이트가 끝나고 새 버전으로 다시 연결됨
    if (knownVersion && h.version && h.version !== knownVersion && updating) {
      doneNoticeUntil = Date.now() + 5000;
    }
    if (h.version) knownVersion = h.version;
    if (!h.update || (h.update.state !== "downloading" && h.update.state !== "applying")) {
      if (updating && h.version) updating = false;
    }

    // 업데이트 진행 중
    const u = h.update || {};
    if (u.state === "downloading" || u.state === "applying") {
      updating = true;
      appReady = false;
      setReady(false);
      setStatus(
        "loading",
        u.state === "applying"
          ? `새 버전(v${u.version})으로 바꾸는 중…`
          : `새 버전(v${u.version}) 받는 중…${typeof u.percent === "number" ? " " + Math.round(u.percent * 100) + "%" : ""}`,
        {
          hint: "이전 버전은 자동으로 지워지고, 끝나면 이 화면이 그대로 이어져요.",
          percent: typeof u.percent === "number" ? u.percent : undefined,
        }
      );
      schedulePoll(500);
      return;
    }
    if (h.bootError) {
      appReady = false;
      setReady(false);
      setStatus("error", "준비하지 못했습니다 — " + h.bootError, {
        hint: "인터넷 연결을 확인한 뒤 다시 시도해 주세요.",
        action: {
          label: "다시 시도",
          onClick: async () => {
            setStatus("loading", "다시 준비하는 중…");
            try {
              await fetch("/api/retry-setup", { method: "POST" });
            } catch {
              /* 폴링이 상태를 반영 */
            }
            schedulePoll(500);
          },
        },
      });
      return;
    }
    if (!h.ready) {
      appReady = false;
      setReady(false);
      setStatus("loading", h.bootStatus || "필수 구성요소를 준비하는 중…", {
        hint: "처음 한 번만 필요한 준비예요. 보통 1~3분 걸립니다.",
        percent: typeof h.bootPercent === "number" ? h.bootPercent : undefined,
      });
      schedulePoll(700);
      return;
    }
    appReady = true;
    setReady(true);
    if (Date.now() < doneNoticeUntil) {
      setStatus("", `업데이트 완료 — 이제 v${h.version} 이에요.`);
      schedulePoll(Math.max(500, doneNoticeUntil - Date.now()));
      return;
    }
    if (u.state === "error") {
      setStatus("warn", "업데이트하지 못했어요 — " + u.error, {
        action: { label: "다시 시도", onClick: startUpdate },
      });
    } else if (u.available) {
      setStatus("warn", `새 버전(v${u.version})이 있어요.`, {
        hint: "지금 받는 작업이 없을 때 눌러 주세요. 1분이면 끝나요.",
        action: { label: "지금 업데이트", onClick: startUpdate },
      });
    } else if (h.translocated) {
      setStatus("warn", "youdown 을 '응용 프로그램' 폴더로 옮겨서 실행하면 더 안정적이에요.");
    } else {
      setStatus("", "");
    }
    // 켠 직후에는 자동 업데이트가 시작될 수 있어 자주, 그 뒤로는 가끔 확인
    if (u.state !== "error") schedulePoll(Date.now() - PAGE_OPENED < 30_000 ? 2000 : 30_000);
  } catch {
    // 서버에 연결할 수 없음 (앱이 종료됨) → 다시 켜지면 자동으로 이어서 사용
    if (appReady || appGone || updating) showGone();
    schedulePoll(updating ? 700 : 2000);
  }
}

function showGone() {
  appGone = true;
  appReady = false;
  setReady(false);
  if (updating) {
    setStatus("loading", "새 버전으로 다시 시작하는 중…", {
      hint: "잠시만 기다려 주세요. 자동으로 이어집니다.",
    });
    return;
  }
  setStatus("error", "youdown 이 종료되었습니다.", {
    hint: "앱을 다시 실행하면 이 화면이 자동으로 이어집니다.",
  });
}

async function startUpdate() {
  updating = true;
  setStatus("loading", "업데이트를 시작하는 중…");
  try {
    await fetch("/api/update", { method: "POST" });
  } catch {
    /* 폴링이 상태를 반영 */
  }
  schedulePoll(300);
}

// 이 페이지가 열려 있는 동안 앱이 켜져 있도록 주기적으로 신호를 보낸다.
// (탭을 닫으면 신호가 끊기고, 앱은 잠시 후 스스로 종료)
async function ping() {
  try {
    await fetch("/api/ping", { method: "POST", cache: "no-store" });
    if (appGone) schedulePoll(0);
  } catch {
    if (appReady) {
      showGone();
      schedulePoll(2000);
    }
  }
}
setInterval(ping, 30_000);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") ping();
});

setReady(false);
pollHealth();
ping();

function showError(msg) {
  inputError.textContent = msg;
  inputError.classList.remove("hidden");
}
function clearError() {
  inputError.classList.add("hidden");
  inputError.textContent = "";
}

function fmtDuration(sec) {
  if (!sec) return "";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const pad = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

// 이 컴퓨터에서 마지막에 고른 형식·화질을 기억한다 (저장 불가 환경이면 그냥 넘어감)
function recall(key) {
  try {
    return localStorage.getItem("youdown-" + key);
  } catch {
    return null;
  }
}
function remember(key, value) {
  try {
    localStorage.setItem("youdown-" + key, value);
  } catch {
    /* 이번 화면에만 적용 */
  }
}

// 1) 정보 불러오기
urlForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (fetchBtn.disabled) return;
  clearError();
  let url = urlInput.value.trim();
  if (!url) {
    showError("유튜브 링크를 붙여넣어 주세요.");
    return;
  }
  // "youtu.be/…" 처럼 https:// 없이 붙여넣어도 받아 준다
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    url = "https://" + url;
    urlInput.value = url;
  }

  fetching = true;
  fetchBtn.disabled = true;
  fetchBtn.textContent = "불러오는 중…";
  preview.classList.add("hidden");
  if (!jobRunning) progress.classList.add("hidden"); // 받는 중이면 진행률은 계속 보여 준다

  try {
    const data = await post("/api/info", { url });
    currentUrl = url;
    if (data.thumbnail) thumb.src = data.thumbnail;
    else thumb.removeAttribute("src"); // 빈 src 는 페이지 주소를 다시 요청함
    thumb.style.visibility = data.thumbnail ? "visible" : "hidden";
    titleEl.textContent = data.title || "제목 없음";
    uploaderEl.textContent = data.uploader || "";
    durationEl.textContent = fmtDuration(data.duration);
    durationEl.classList.toggle("hidden", !data.duration);
    showQualities(data.maxRes);
    preview.classList.remove("hidden");
  } catch (err) {
    showError(err.message);
  } finally {
    fetching = false;
    fetchBtn.disabled = !appReady; // 그사이 앱이 준비 상태가 아니게 됐으면 그대로 막아 둠
    fetchBtn.textContent = "불러오기";
  }
});

// 링크를 붙여넣으면 바로 불러온다 ('불러오기'를 누르지 않아도 됨)
urlInput.addEventListener("paste", () => {
  setTimeout(() => {
    if (/^(https?:\/\/\S+|([\w-]+\.)+[a-z]{2,}\/\S+)$/i.test(urlInput.value.trim()))
      urlForm.requestSubmit();
  });
});

// 이 영상에 있는 화질만 보여 준다 (예: 1080p 까지면 "최고 화질 (1080p)")
function showQualities(maxRes) {
  const name = maxRes >= 2160 ? "4K" : maxRes + "p";
  for (const o of qualitySelect.options) {
    if (o.value === "best") o.textContent = maxRes ? `최고 화질 (${name})` : "최고 화질 (최대 4K)";
    else o.hidden = o.disabled = !!maxRes && +o.value > maxRes;
  }
  qualitySelect.value = recall("quality") || "720";
  if (!qualitySelect.value || qualitySelect.selectedOptions[0].disabled) qualitySelect.value = "best";
}
qualitySelect.addEventListener("change", () => remember("quality", qualitySelect.value));

// 2) 형식 선택 (영상/음원)
function selectType(type) {
  selectedType = type;
  for (const b of typeSeg.children) {
    const on = b.dataset.type === type;
    b.classList.toggle("active", on);
    b.setAttribute("aria-pressed", String(on));
  }
  // 음원이면 화질 선택 숨김
  qualityGroup.classList.toggle("hidden", type === "audio");
}
typeSeg.addEventListener("click", (e) => {
  const btn = e.target.closest(".seg");
  if (!btn) return;
  selectType(btn.dataset.type);
  remember("type", selectedType);
});
selectType(recall("type") === "audio" ? "audio" : "video");

// 3) 다운로드
let jobRunning = false;

downloadBtn.addEventListener("click", async () => {
  clearError();
  jobRunning = true;
  downloadBtn.disabled = true;
  downloadLabel.textContent = "받는 중…";
  try {
    const { jobId } = await post("/api/jobs", {
      url: currentUrl,
      type: selectedType,
      quality: qualitySelect.value,
    });
    trackJob(jobId);
  } catch (err) {
    showError(err.message);
    endJob();
  }
});

function endJob() {
  jobRunning = false;
  downloadBtn.disabled = false;
  downloadLabel.textContent = "다운로드";
}

// 받은 파일 저장 — 페이지를 이동하지 않으므로 혹시 실패해도 화면이 사라지지 않는다
function saveFile(url) {
  const a = document.createElement("a");
  a.href = url;
  a.download = ""; // 파일 이름은 서버가 알려 준 이름(한글 제목 포함)을 사용
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function fmtEta(sec) {
  if (typeof sec !== "number") return "";
  if (sec < 60) return "1분 안에 끝나요";
  const min = Math.round(sec / 60);
  return min < 60 ? `약 ${min}분 남음` : `약 ${Math.floor(min / 60)}시간 ${min % 60}분 남음`;
}

function setProgress(stage, percent, note) {
  const p = Math.round(percent) + "%";
  stageEl.textContent = stage;
  percentEl.textContent = p;
  barFill.style.width = p;
  progressNote.textContent = note;
}
function setAction(label, onClick) {
  progressAction.textContent = label;
  progressAction.disabled = false;
  progressAction.onclick = onClick;
}

// 4) 진행률 추적 (SSE)
function trackJob(jobId) {
  progress.classList.remove("hidden");
  setProgress("준비 중", 0, "");
  setAction("취소", async () => {
    progressAction.disabled = true;
    // 결과는 진행률 스트림으로 온다. 연결이 안 되면 다시 누를 수 있게
    await post(`/api/jobs/${jobId}/cancel`).catch(() => (progressAction.disabled = false));
  });

  const es = new EventSource(`/api/jobs/${jobId}/events`);
  let lostTimer = null;

  const stop = (error) => {
    clearTimeout(lostTimer);
    es.close();
    progress.classList.add("hidden");
    if (error) showError(error);
    endJob();
  };

  es.onmessage = (ev) => {
    clearTimeout(lostTimer);
    lostTimer = null;
    const s = JSON.parse(ev.data);
    if (s.status === "running") return setProgress(s.stage, s.percent, fmtEta(s.eta));
    if (s.status === "canceled") return stop();
    if (s.status === "error") return stop(s.error || "다운로드 중 오류가 발생했습니다.");

    es.close();
    const file = `/api/jobs/${jobId}/file`;
    setProgress("완료 — 저장을 시작합니다", 100, s.note || (s.fileName ? "파일: " + s.fileName : ""));
    setAction("다시 저장", async () => {
      clearError();
      const r = await fetch(file, { method: "HEAD" }).catch(() => null);
      if (r?.ok) saveFile(file);
      else showError("보관 시간이 지나 파일이 지워졌어요. 다시 다운로드해 주세요.");
    });
    saveFile(file);
    setTimeout(endJob, 1500);
  };

  // 잠깐 끊긴 것(노트북 덮개 등)이면 브라우저가 스스로 다시 연결해 이어진다.
  // 서버에 작업이 없거나 15초 안에 돌아오지 않을 때만 포기한다.
  es.onerror = () => {
    const lost = "youdown 과 연결이 끊어졌습니다. 다시 시도해 주세요.";
    if (es.readyState === EventSource.CLOSED) stop(lost);
    else lostTimer ??= setTimeout(() => stop(lost), 15_000);
  };
}

// 라이트/다크 모드 전환 (기본 라이트, 선택은 기억)
const themeBtn = $("theme");
themeBtn.setAttribute("aria-pressed", String(document.documentElement.dataset.theme === "dark"));
themeBtn.addEventListener("click", () => {
  const root = document.documentElement;
  const dark = root.dataset.theme !== "dark";
  if (dark) root.dataset.theme = "dark";
  else delete root.dataset.theme;
  themeBtn.setAttribute("aria-pressed", String(dark));
  remember("theme", dark ? "dark" : "light");
});
