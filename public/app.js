const $ = (id) => document.getElementById(id);

const urlForm = $("url-form");
const urlInput = $("url");
const fetchBtn = $("fetch-btn");
const inputError = $("input-error");

const screenEl = $("screen"); // data-state: empty | finding | ready | job
const thumb = $("thumb");
const options = $("options"); // 형식·화질·다운로드
const qualityGroup = $("quality-group");
const downloadBtn = $("download-btn");
const downloadLabel = $("download-label"); // 아이콘은 두고 글자만 바꾼다
const jobAction = $("job-action"); // 진행 중엔 '취소', 끝나면 '다시 저장'

let currentUrl = ""; // 화면에 떠 있는 영상
let maxRes = 0; // 그 영상의 최고 화질 (0 = 모름)
let jobRunning = false;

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

// 스크린 맨 아래 막대: 0~1 = 진행률, "busy" = 얼마나 걸릴지 모름, null = 숨김
function setTrack(value) {
  $("track").classList.toggle("on", value !== null);
  $("track").classList.toggle("busy", value === "busy");
  $("track-fill").style.width = typeof value === "number" ? value * 100 + "%" : "";
}

// 상태 알림. 쓸 수 없는 상태(loading·error)는 스크린 전체에, 나머지는 위쪽 한 줄로.
// opts: { hint, percent(0~1), action: { label, onClick } }
function setStatus(type, text, opts = {}) {
  const blocking = type === "loading" || type === "error";
  const wasBlocking = !$("status").classList.contains("hidden");
  for (const [name, on] of [["status", blocking], ["notice", !blocking && !!text]]) {
    $(name).classList.toggle("hidden", !on);
    if (!on) continue;
    // 같은 글을 다시 쓰지 않아야 화면 읽기 프로그램이 되풀이해 읽지 않는다
    if ($(name + "-text").textContent !== text) $(name + "-text").textContent = text;
    if ($(name + "-hint").textContent !== (opts.hint || "")) $(name + "-hint").textContent = opts.hint || "";
    const btn = $(name + "-action");
    btn.classList.toggle("hidden", !opts.action);
    btn.textContent = opts.action?.label || "";
    btn.onclick = opts.action?.onClick || null;
  }
  if (blocking) setTrack(type === "error" ? null : (opts.percent ?? "busy"));
  else if (wasBlocking) setTrack(jobRunning ? 0 : fetching ? "busy" : null);
}

// 준비 상태 폴링 (최초 실행 시 yt-dlp/ffmpeg/deno 자동 설치 대기)
let fetching = false; // 영상 정보를 불러오는 중
function setReady(isReady) {
  const wasDisabled = urlInput.disabled;
  fetchBtn.disabled = !isReady || fetching;
  urlInput.disabled = !isReady;
  // 준비되면 바로 붙여넣을 수 있게
  if (isReady && wasDisabled && document.activeElement === document.body) urlInput.focus();
  refreshOptions();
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
    // (준비하는 도중에 꺼졌을 때도 '받는 중…' 에 멈춰 있지 않게 알린다)
    showGone();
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

function showError(msg) {
  inputError.textContent = msg;
}
function clearError() {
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
let queued = false; // 받는 중에 다음 링크를 넣어 두면, 끝난 뒤 이어서 불러온다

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
  if (jobRunning) {
    queued = true;
    fetchBtn.textContent = "다음에 불러올게요";
    return;
  }

  fetching = true;
  currentUrl = "";
  screenEl.dataset.state = "finding";
  setTrack("busy");
  fetchBtn.textContent = "불러오는 중…";
  setReady(appReady);

  try {
    const data = await post("/api/info", { url });
    currentUrl = url;
    maxRes = data.maxRes || 0;
    thumb.classList.remove("loaded");
    if (data.thumbnail) thumb.src = data.thumbnail;
    else thumb.removeAttribute("src"); // 빈 src 는 페이지 주소를 다시 요청함
    $("title").textContent = data.title || "제목 없음";
    $("uploader").textContent = data.uploader || "";
    $("duration").textContent = fmtDuration(data.duration);
    screenEl.dataset.state = "ready";
  } catch (err) {
    showError(err.message);
    screenEl.dataset.state = "empty";
  } finally {
    fetching = false;
    if (appReady) setTrack(null);
    fetchBtn.textContent = "불러오기";
    setReady(appReady); // 그사이 앱이 준비 상태가 아니게 됐으면 그대로 막아 둠
  }
});
thumb.addEventListener("load", () => thumb.classList.add("loaded"));

// 링크를 붙여넣으면 바로 불러온다 ('불러오기'를 누르지 않아도 됨)
const LINK = /^(https?:\/\/\S+|([\w-]+\.)+[a-z]{2,}\/\S+)$/i;
function loadLink(text) {
  urlInput.value = text.trim();
  urlForm.requestSubmit();
}
// 입력칸을 누르지 않고 화면 아무 데서나 붙여넣어도 된다
document.addEventListener("paste", (e) => {
  const text = (e.clipboardData?.getData("text") || "").trim();
  if (!LINK.test(text) || urlInput.disabled) return;
  e.preventDefault();
  loadLink(text);
});
$("paste-btn").addEventListener("click", async () => {
  clearError();
  let text = "";
  try {
    text = (await navigator.clipboard.readText()).trim();
  } catch {
    /* 브라우저가 허용하지 않음 → 직접 붙여넣도록 안내 */
  }
  if (LINK.test(text)) return loadLink(text);
  urlInput.focus();
  const key = /Mac/.test(navigator.platform) ? "⌘V" : "Ctrl+V";
  showError(text ? "복사한 내용이 링크가 아니에요. 유튜브에서 링크를 복사해 주세요." : `${key} 를 눌러 링크를 붙여넣어 주세요.`);
});

// 2) 형식·화질 선택
const picked = (name) => options.elements[name].value;
const wantedQuality = () => recall("quality") || "720";

// 고를 수 있는 것만 켠다. 없는 화질은 자리를 지킨 채 흐려진다 (버튼 위치가 바뀌지 않게)
function refreshOptions() {
  const loaded = !!currentUrl && screenEl.dataset.state !== "finding";
  const limit = loaded ? maxRes : 0;
  for (const r of options.elements.quality)
    r.disabled = jobRunning || (r.value !== "best" && !!limit && +r.value > limit);
  for (const r of options.elements.type) r.disabled = jobRunning;
  if (!jobRunning) {
    const want = [...options.elements.quality].find((r) => r.value === wantedQuality());
    (want && !want.disabled ? want : options.elements.quality[0]).checked = true;
  }
  $("best-res").textContent = !limit ? "최대 4K" : limit >= 2160 ? "4K" : limit + "p";
  qualityGroup.classList.toggle("hidden", picked("type") === "audio"); // 음원은 화질이 없음
  downloadBtn.disabled = jobRunning || !loaded || !appReady;
}
options.addEventListener("change", (e) => {
  remember(e.target.name, e.target.value);
  refreshOptions();
});
if (recall("type") === "audio") options.elements.type.value = "audio";
refreshOptions();

// 3) 다운로드
options.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (downloadBtn.disabled) return;
  clearError();
  jobRunning = true;
  downloadLabel.textContent = "받는 중…";
  refreshOptions();
  try {
    const { jobId } = await post("/api/jobs", {
      url: currentUrl,
      type: picked("type"),
      quality: picked("quality"),
    });
    trackJob(jobId);
  } catch (err) {
    screenEl.dataset.state = "ready";
    showError(err.message);
    endJob();
  }
});

function endJob() {
  jobRunning = false;
  downloadLabel.textContent = "다운로드";
  refreshOptions();
  if (queued) {
    queued = false;
    fetchBtn.textContent = "불러오기";
    urlForm.requestSubmit();
  }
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
  $("job-stage").textContent = stage;
  $("job-note").textContent = note;
  $("job-percent").textContent = percent === null ? "" : Math.round(percent) + "%";
  if (appReady) setTrack(percent === null ? 1 : percent / 100);
}
function setAction(label, onClick) {
  jobAction.textContent = label;
  jobAction.disabled = false;
  jobAction.onclick = onClick;
}

// 4) 진행률 추적 (SSE)
function trackJob(jobId) {
  screenEl.dataset.state = "job";
  setProgress("준비 중", 0, "");
  setAction("취소", async () => {
    jobAction.disabled = true;
    // 결과는 진행률 스트림으로 온다. 연결이 안 되면 다시 누를 수 있게
    await post(`/api/jobs/${jobId}/cancel`).catch(() => (jobAction.disabled = false));
  });

  const es = new EventSource(`/api/jobs/${jobId}/events`);
  let lostTimer = null;

  const stop = (error) => {
    clearTimeout(lostTimer);
    es.close();
    screenEl.dataset.state = "ready";
    if (appReady) setTrack(null);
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
    setProgress("다운로드 폴더에 저장했어요", null, s.note || s.fileName || "");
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

// 시작
setReady(false);
pollHealth();
ping();
