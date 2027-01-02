import express from "express";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { ensureTools, refreshYtDlp, APP_DIR } from "./src/tools.js";
import { attachLineReader, killAll, killTree, spawnTool } from "./src/proc.js";
import { ensureCompatible } from "./src/convert.js";
import {
  AUDIO_ARGS,
  QUALITIES,
  maxResolution,
  maybeOutdated,
  parseProgress,
  parseYtError,
  unsupportedReason,
  videoFormatArgs,
} from "./src/ytdlp.js";
import { openBrowser } from "./src/open.js";
import { registerLaunchLink } from "./src/launchlink.js";
import {
  canSelfUpdate,
  checkForUpdate,
  cleanupOldVersion,
  prepareUpdate,
  launch as launchNewVersion,
} from "./src/updater.js";

// 번들(CJS, esbuild)에서는 전역 __dirname 을, 소스 실행(ESM)에서는
// import.meta.url 을 사용해 기준 디렉터리를 구한다.
const ROOT_DIR =
  typeof __dirname !== "undefined"
    ? __dirname
    : path.dirname(fileURLToPath(import.meta.url));
const app = express();

// ---------------------------------------------------------------------------
// 도구/환경 상태 (최초 실행 시 자동 준비)
// ---------------------------------------------------------------------------
let YTDLP = null;
let FFMPEG_DIR = null; // 다운로드한 ffmpeg 디렉터리 (시스템 PATH 사용 시 null)
let DENO_BIN = null;
let COMMON_ARGS = [];
let YT_ENV = { ...process.env };

let toolsReady = false;
let bootStatus = "필수 구성요소를 준비하고 있습니다…";
let bootPercent = null; // 현재 준비 항목 진행률(0~1), 모르면 null
let bootError = null;
let booting = false;

function readVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8"))
      .version;
  } catch {
    return "";
  }
}
// YOUDOWN_FAKE_VERSION: 자동 업데이트 테스트용(예전 버전인 척)
const VERSION = process.env.YOUDOWN_FAKE_VERSION || readVersion();

// 데스크톱 앱(실행파일)으로 실행 중인지. Docker/개발 실행과 동작을 구분한다.
const IS_DESKTOP = !!process.pkg || process.env.YOUDOWN_DESKTOP === "1";
// macOS 가 다운로드 폴더에서 격리(App Translocation) 실행 중인지
const TRANSLOCATED = process.execPath.includes("/AppTranslocation/");

// 데스크톱 앱은 내 브라우저의 youdown 화면만 쓸 수 있게 한다. 다른 웹사이트가
// 몰래 요청을 보내거나(Origin), 자기 주소를 127.0.0.1 로 돌려(Host) 접근하는 것을 막는다.
if (IS_DESKTOP) {
  const LOCAL = /^(127\.0\.0\.1|localhost)(:\d+)?$/;
  app.use((req, res, next) => {
    const { host, origin } = req.headers;
    if (LOCAL.test(host || "") && (!origin || origin === `http://${host}`)) return next();
    res.status(403).json({ error: "허용되지 않은 접근입니다." });
  });
}
app.disable("x-powered-by");
app.use(express.json());
app.use(express.static(path.join(ROOT_DIR, "public")));

const DOWNLOAD_ROOT = path.join(os.tmpdir(), "youdown-files");
fs.mkdirSync(DOWNLOAD_ROOT, { recursive: true });

// 쿠키 지원 (배포/서버 환경에서 유튜브 봇 차단 우회용, 로컬에선 대개 불필요)
function resolveCookies() {
  const explicit = process.env.YTDLP_COOKIES_FILE;
  if (explicit && fs.existsSync(explicit)) return explicit;
  const b64 = process.env.YTDLP_COOKIES_B64;
  if (b64) {
    try {
      const p = path.join(DOWNLOAD_ROOT, "cookies.txt");
      fs.writeFileSync(p, Buffer.from(b64, "base64").toString("utf8"), {
        mode: 0o600,
      });
      return p;
    } catch {
      console.warn("[경고] YTDLP_COOKIES_B64 디코딩 실패");
    }
  }
  return null;
}
const COOKIES_FILE = resolveCookies();

// 도구 준비가 끝난 뒤 실행 인자 구성
function rebuildCommonArgs() {
  const args = [];
  if (DENO_BIN) args.push("--js-runtimes", "deno");
  if (FFMPEG_DIR) args.push("--ffmpeg-location", FFMPEG_DIR);
  if (COOKIES_FILE) args.push("--cookies", COOKIES_FILE);
  // 멈춘 연결을 일정 시간 후 끊어 무한 대기를 방지
  args.push("--socket-timeout", "30", "--retries", "5", "--fragment-retries", "5");
  // 조각으로 나뉜 영상은 동시에 4개씩 받아 더 빠르게
  args.push("--concurrent-fragments", "4");
  COMMON_ARGS = args;

  YT_ENV = { ...process.env };
  const pathParts = [];
  if (DENO_BIN) pathParts.push(path.dirname(DENO_BIN));
  if (FFMPEG_DIR) pathParts.push(FFMPEG_DIR);
  if (pathParts.length) {
    // Windows 는 변수 이름이 'Path' 일 수 있어 기존 키를 대소문자 무시로 찾는다
    const key = Object.keys(YT_ENV).find((k) => k.toUpperCase() === "PATH") || "PATH";
    YT_ENV[key] = `${pathParts.join(path.delimiter)}${path.delimiter}${YT_ENV[key] || ""}`;
  }
}

async function initTools() {
  if (booting || toolsReady) return;
  booting = true;
  bootError = null;
  let lastLogKey = "";
  try {
    const t = await ensureTools((msg, p) => {
      bootStatus = msg;
      bootPercent = typeof p === "number" ? p : null;
      // 진행률마다 찍지 않고 25% 단위로만 기록 (로그 파일 비대화 방지)
      const key = msg.replace(/\s*\d+%$/, "") + "|" + (p == null ? "-" : Math.floor(p * 4));
      if (key !== lastLogKey) {
        lastLogKey = key;
        console.log("  · " + msg);
      }
    });
    YTDLP = t.ytdlp;
    FFMPEG_DIR = t.ffmpegDir;
    DENO_BIN = t.deno;
    rebuildCommonArgs();
    toolsReady = true;
    bootStatus = "준비 완료";
    bootPercent = null;
    console.log(
      `\n  준비 완료 · ffmpeg: OK | JS런타임(deno): ${DENO_BIN ? "OK" : "없음"} | 쿠키: ${COOKIES_FILE ? "OK" : "없음"}\n`
    );
  } catch (e) {
    bootError = e.message || "구성요소 준비에 실패했습니다.";
    bootStatus = "준비 실패";
    bootPercent = null;
    console.error("[오류] 도구 준비 실패:", bootError);
  } finally {
    booting = false;
  }
  // 유튜브가 바뀌어도 계속 받아지도록 yt-dlp 를 최신으로 (준비를 기다리게 하지 않고 뒤에서)
  if (toolsReady) updateYtDlp();
}

// yt-dlp 를 최신으로 바꾼다. 실제로 바뀌었으면 true
async function updateYtDlp() {
  try {
    const bin = await refreshYtDlp(YTDLP);
    if (bin) YTDLP = bin;
    return !!bin;
  } catch (e) {
    console.log("  · yt-dlp 업데이트 건너뜀: " + (e.message || e));
    return false;
  }
}

function requireReady(res) {
  if (bootError) {
    res.status(503).json({ error: "구성요소 준비 실패: " + bootError });
    return false;
  }
  if (!toolsReady) {
    res.status(503).json({ error: bootStatus });
    return false;
  }
  return true;
}

// 진행 중인 작업
const jobs = new Map();

function looksLikeUrl(u) {
  try {
    const parsed = new URL(u);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 영상 정보 조회
// ---------------------------------------------------------------------------
// 방금 조회한 정보를 다운로드에 그대로 써서 유튜브에 같은 것을 두 번 묻지 않는다
// (더 빨리 시작하고, 요청이 줄어 봇 차단도 덜 받는다)
const infoCache = new Map(); // url → { json, at }
const INFO_MAX_AGE = 30 * 60 * 1000;

function rememberInfo(url, json) {
  infoCache.delete(url);
  infoCache.set(url, { json, at: Date.now() });
  if (infoCache.size > 5) infoCache.delete(infoCache.keys().next().value);
}
function recallInfo(url) {
  const hit = infoCache.get(url);
  return hit && Date.now() - hit.at < INFO_MAX_AGE ? hit.json : null;
}

const INFO_TIMEOUT = 60_000;

// yt-dlp -J 실행 → { code, out, err, timedOut }
function fetchInfo(url, onSpawn) {
  return new Promise((resolve) => {
    const child = spawnTool(
      YTDLP,
      [
        ...COMMON_ARGS,
        "-J",
        "--no-playlist",
        // 재생목록·채널 주소면 전체를 훑느라 멈추지 않고 바로 알아챌 수 있게
        "--flat-playlist",
        "-I", "1",
        "--no-warnings",
        url,
      ],
      YT_ENV
    );
    onSpawn(child);
    let out = "";
    let err = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (err += d));
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, INFO_TIMEOUT);
    const done = (code) => {
      clearTimeout(timer);
      resolve({ code, out, err, timedOut });
    };
    child.on("error", () => done(-1));
    child.on("close", done);
  });
}

app.post("/api/info", async (req, res) => {
  if (!requireReady(res)) return;
  const { url } = req.body || {};
  if (!looksLikeUrl(url))
    return res.status(400).json({ error: "올바른 URL 을 입력하세요." });

  // 화면을 닫거나 새로고침하면 조회도 그만둔다
  let child = null;
  let gone = false;
  res.on("close", () => {
    if (res.writableEnded) return;
    gone = true;
    killTree(child);
  });
  const onSpawn = (c) => (child = c);

  let r = await fetchInfo(url, onSpawn);
  // (업데이트하는 사이 화면을 닫았으면 다시 조회하지 않는다)
  if (r.code !== 0 && !r.timedOut && !gone && maybeOutdated(r.err) && (await updateYtDlp()) && !gone)
    r = await fetchInfo(url, onSpawn);
  if (gone) return;
  if (r.timedOut)
    return res
      .status(504)
      .json({ error: "정보 조회 시간이 초과되었습니다. 다시 시도해 주세요." });
  if (r.code === -1)
    return res.status(500).json({ error: "yt-dlp 실행에 실패했습니다." });
  if (r.code !== 0) return res.status(400).json({ error: parseYtError(r.err) });

  let info;
  try {
    info = JSON.parse(r.out);
  } catch {
    return res.status(500).json({ error: "정보를 해석하지 못했습니다." });
  }
  const reason = unsupportedReason(info);
  if (reason) return res.status(400).json({ error: reason });
  if (info._type !== "playlist") rememberInfo(url, r.out);
  res.json({
    id: info.id,
    title: info.title,
    uploader: info.uploader || info.channel || "",
    duration: info.duration || 0,
    thumbnail: info.thumbnail || "",
    maxRes: maxResolution(info),
  });
});

// ---------------------------------------------------------------------------
// 다운로드 작업
// ---------------------------------------------------------------------------
app.post("/api/jobs", (req, res) => {
  if (!requireReady(res)) return;
  const { url, type = "video", quality = "best" } = req.body || {};
  if (!looksLikeUrl(url))
    return res.status(400).json({ error: "올바른 URL 을 입력하세요." });
  if (type !== "video" && type !== "audio")
    return res.status(400).json({ error: "type 은 video 또는 audio 여야 합니다." });
  if (!QUALITIES.includes(String(quality)))
    return res.status(400).json({ error: "지원하지 않는 화질입니다." });

  const id = randomUUID();
  const job = {
    id,
    url,
    type,
    quality: String(quality),
    outDir: path.join(DOWNLOAD_ROOT, id),
    status: "running", // running → done | error | canceled
    percent: 0,
    eta: null, // 남은 시간(초), 모르면 null
    stage: type === "audio" ? "음원 추출 준비 중" : "영상 다운로드 준비 중",
    note: null,
    error: null,
    filePath: null,
    fileName: null,
    finishedAt: 0,
    listeners: new Set(),
    child: null,
  };
  fs.mkdirSync(job.outDir, { recursive: true });
  jobs.set(id, job);
  runJob(job).catch((e) => {
    if (job.status !== "running") return; // 취소로 중단된 것
    console.error("[오류] 다운로드 실패:", e.message);
    settle(job, "error", { error: e.message });
  });
  res.json({ jobId: id });
});

// 작업을 끝난 상태로 바꾸고 화면에 알린다
function settle(job, status, fields = {}) {
  Object.assign(job, fields, { status, eta: null, finishedAt: Date.now() });
  emit(job);
  if (status !== "done") cleanupLater(job);
}

async function runJob(job) {
  const infoJson = recallInfo(job.url);
  let r = await downloadWithYtDlp(job, infoJson);
  // 조회해 둔 정보로 안 되면(주소 만료 등) 처음부터 다시
  if (r.code !== 0 && infoJson && job.status === "running") {
    infoCache.delete(job.url);
    r = await downloadWithYtDlp(job, null);
  }
  // 유튜브 변경 때문일 수 있으면 yt-dlp 를 최신으로 바꿔 한 번 더
  if (r.code !== 0 && job.status === "running" && maybeOutdated(r.err) && (await updateYtDlp()))
    // 업데이트하는 사이 취소했으면 새로 시작하지 않는다
    if (job.status === "running") r = await downloadWithYtDlp(job, null);
  if (job.status !== "running") return;
  if (r.code === -1) throw new Error("yt-dlp 실행에 실패했습니다.");
  if (r.code !== 0) {
    console.error("[yt-dlp]", r.err.trim()); // 원문은 로그에만
    throw new Error(parseYtError(r.err));
  }

  let file = largestFile(job.outDir);
  if (!file) throw new Error("다운로드된 파일을 찾지 못했습니다.");

  if (job.type === "video") {
    try {
      file = await ensureCompatible(
        file,
        { ffmpeg: ffTool("ffmpeg"), ffprobe: ffTool("ffprobe"), env: YT_ENV },
        {
          onSpawn: (c) => (job.child = c),
          canceled: () => job.status !== "running",
          onStage: (stage) => {
            job.stage = stage;
          },
          onProgress: (percent, eta) => {
            // 화면에 보이는 값이 바뀔 때만 알린다
            const changed = Math.floor(percent) !== Math.floor(job.percent) || percent === 0;
            job.percent = percent;
            job.eta = eta;
            if (changed) emit(job);
          },
        }
      );
    } catch (e) {
      if (job.status !== "running") return;
      console.warn("[경고] 호환 형식 변환 실패, 원본을 그대로 제공:", e.message || e);
      job.note = "H.264 로 변환하지 못해 원본 형식 그대로 저장했어요. 일부 프로그램에서 안 열릴 수 있어요.";
    }
  }
  if (job.status !== "running") return;
  settle(job, "done", {
    filePath: file,
    fileName: path.basename(file),
    percent: 100,
    stage: "완료",
  });
}

// yt-dlp 로 job.outDir 에 내려받는다 → { code, err }. infoJson 이 있으면 조회를 건너뛴다
function downloadWithYtDlp(job, infoJson) {
  const args = [
    ...COMMON_ARGS,
    "--no-playlist",
    "-I", "1", // 영상이 여러 개 든 페이지면 첫 번째만
    "--no-warnings",
    "--newline",
    // 한글 등 원래 제목을 파일 이름에 그대로 살리고, Windows 에서 못 쓰는 문자만 바꾼다
    // (--restrict-filenames 는 한글을 모두 지워 "_.mp3" 같은 이름이 됐음)
    "--windows-filenames",
    "-o", path.join(job.outDir, "%(title).200B.%(ext)s"),
    ...(job.type === "audio" ? AUDIO_ARGS : videoFormatArgs(job.quality)),
  ];
  const infoFile = job.outDir + ".info.json";
  if (infoJson) {
    fs.writeFileSync(infoFile, infoJson);
    args.push("--load-info-json", infoFile);
  } else args.push(job.url);

  return new Promise((resolve) => {
    const child = spawnTool(YTDLP, args, YT_ENV);
    job.child = child;
    let err = "";
    let files = 0; // 영상·소리를 따로 받으므로 몇 번째 파일인지
    const handleLine = (line) => {
      const p = parseProgress(line);
      if (p) {
        const what = job.type === "audio" ? "음원" : files > 1 ? "소리" : "영상";
        job.stage = `${what} 다운로드 중`;
        job.percent = p.percent;
        job.eta = p.eta;
      } else if (/^\[download\] Destination:/.test(line)) {
        files++;
        return;
      } else if (/^\[ExtractAudio\]/.test(line)) {
        Object.assign(job, { stage: "음원 변환 중", eta: null });
      } else if (/^\[Merger\]/.test(line)) {
        Object.assign(job, { stage: "영상 합치는 중", eta: null });
      } else return;
      emit(job);
    };
    attachLineReader(child.stdout, handleLine);
    attachLineReader(child.stderr, (line) => (err += line + "\n"));
    const done = (code) => {
      fs.rmSync(infoFile, { force: true });
      resolve({ code, err });
    };
    child.on("error", () => done(-1));
    child.on("close", done);
  });
}

// 결과 파일 (혹시 임시 파일이 남아 있어도 실제 영상을 고르도록 가장 큰 것)
function largestFile(dir) {
  const files = fs
    .readdirSync(dir)
    .filter((f) => !/\.(part|ytdl|temp)$/.test(f))
    .map((f) => path.join(dir, f))
    .sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
  return files[0] || null;
}

app.post("/api/jobs/:id/cancel", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "작업을 찾을 수 없습니다." });
  if (job.status === "running") {
    settle(job, "canceled", { stage: "취소됨" });
    killTree(job.child);
  }
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// 진행률 스트림 (SSE)
// ---------------------------------------------------------------------------
app.get("/api/jobs/:id/events", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).end();

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  res.write("\n");

  const send = () => {
    res.write(
      `data: ${JSON.stringify({
        status: job.status,
        percent: job.percent,
        eta: job.eta,
        stage: job.stage,
        note: job.note,
        error: job.error,
        fileName: job.fileName,
      })}\n\n`
    );
    if (job.status !== "running") res.end();
  };

  job.listeners.add(send);
  sseClients++;
  send();
  req.on("close", () => {
    job.listeners.delete(send);
    sseClients--;
  });
});

// ---------------------------------------------------------------------------
// 파일 다운로드
// ---------------------------------------------------------------------------
app.get("/api/jobs/:id/file", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.status !== "done" || !job.filePath) {
    return res.status(404).send("파일을 찾을 수 없습니다.");
  }
  // 바로 지우지 않고 잠시 둔다 (브라우저가 저장을 막았거나 실수로 닫았을 때 '다시 저장')
  res.download(job.filePath, job.fileName, (err) => {
    if (!err) cleanupLater(job, KEEP_AFTER_SAVE);
  });
});

// ---------------------------------------------------------------------------
// 헬퍼
// ---------------------------------------------------------------------------
function ffTool(name) {
  const exe = process.platform === "win32" ? name + ".exe" : name;
  if (FFMPEG_DIR) {
    const p = path.join(FFMPEG_DIR, exe);
    if (fs.existsSync(p)) return p;
  }
  return exe; // 시스템 PATH
}

function emit(job) {
  for (const send of job.listeners) {
    try {
      send();
    } catch {
      /* ignore */
    }
  }
}

const KEEP_AFTER_SAVE = 10 * 60 * 1000;
const KEEP_MAX = 60 * 60 * 1000;

function removeJob(job) {
  try {
    fs.rmSync(job.outDir, { recursive: true, force: true });
  } catch {
    /* Windows 에서 아직 잠겨 있으면 아래 정리 때 다시 */
  }
  jobs.delete(job.id);
}
function cleanupLater(job, delay = 60_000) {
  clearTimeout(job.cleanupTimer);
  job.cleanupTimer = setTimeout(() => removeJob(job), delay);
}

// 오래된 파일 정리: 저장하지 않고 둔 결과, 비정상 종료로 남은 폴더.
// 진행 중인 작업은 아무리 오래 걸려도(긴 4K 변환 등) 건드리지 않는다.
function sweep() {
  const cutoff = Date.now() - KEEP_MAX;
  for (const job of jobs.values())
    if (job.status !== "running" && job.finishedAt < cutoff) removeJob(job);
  try {
    for (const name of fs.readdirSync(DOWNLOAD_ROOT)) {
      if (name === "cookies.txt" || jobs.has(name)) continue;
      const p = path.join(DOWNLOAD_ROOT, name);
      if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, { recursive: true, force: true });
    }
  } catch {
    /* ignore */
  }
}
sweep();
setInterval(sweep, 30 * 60 * 1000).unref();

app.get("/api/health", (_req, res) => {
  res.json({
    app: "youdown", // 이미 실행 중인 인스턴스를 식별하는 표식
    version: VERSION,
    ready: toolsReady,
    bootStatus,
    bootPercent,
    bootError,
    ytDlp: !!YTDLP,
    ffmpeg: toolsReady,
    jsRuntime: !!DENO_BIN,
    cookies: !!COOKIES_FILE,
    translocated: TRANSLOCATED,
    update: updateState,
    justUpdated: process.env.YOUDOWN_UPDATED === "1",
  });
});

// ---------------------------------------------------------------------------
// 자동 업데이트: 켤 때 새 버전을 확인하고, 막 켠 참(작업 없음)이면 바로 적용.
// 사용 중에 발견되면 화면의 '지금 업데이트' 버튼으로 적용.
// ---------------------------------------------------------------------------
const updateState = { available: false, version: null, state: "idle", percent: null, error: null };
let pendingUpdate = null;
let httpServer = null;
const START_TIME = Date.now();

async function checkUpdates() {
  if (!IS_DESKTOP || !canSelfUpdate()) return;
  try {
    const u = await checkForUpdate(VERSION);
    if (!u) return;
    pendingUpdate = u;
    updateState.available = true;
    updateState.version = u.version;
    console.log(`  · 새 버전 발견: ${u.version} (현재 ${VERSION})`);
    // 켠 지 얼마 안 됐고 진행 중인 작업이 없으면 자동으로 적용
    if (Date.now() - START_TIME < 90_000 && activeJobs() === 0) applyUpdate();
  } catch (e) {
    console.log("  · 업데이트 확인 실패(무시): " + (e.message || e));
  }
}

async function applyUpdate() {
  if (!pendingUpdate || updateState.state === "downloading" || updateState.state === "applying")
    return;
  updateState.state = "downloading";
  updateState.percent = 0;
  updateState.error = null;
  console.log(`  · 업데이트 받는 중… (${pendingUpdate.version})`);
  try {
    const apply = await prepareUpdate(pendingUpdate, (p) => (updateState.percent = p));
    // 받는 사이 시작된 작업이 있으면 끝날 때까지 기다린다 (중간에 끊지 않게)
    while (activeJobs() > 0) await new Promise((r) => setTimeout(r, 1000));
    updateState.state = "applying";
    updateState.percent = null;
    // 화면이 '적용 중'을 한 번 받아 갈 시간을 준 뒤 교체·재시작
    await new Promise((r) => setTimeout(r, 1500));
    // 열린 브라우저 탭의 연결(keep-alive·진행률 스트림)이 남아 있으면 close() 가
    // 끝나지 않아 업데이트가 멈출 수 있다 → 잠깐 기다린 뒤 남은 연결을 끊는다
    const srv = httpServer;
    const port = srv.address().port;
    httpServer = null;
    await new Promise((r) => {
      const done = setTimeout(r, 3000);
      srv.close(() => {
        clearTimeout(done);
        r();
      });
      srv.closeIdleConnections();
      setTimeout(() => srv.closeAllConnections(), 1000);
    });
    try {
      fs.rmSync(INSTANCE_FILE, { force: true });
    } catch {
      /* ignore */
    }
    const exe = apply();
    console.log(`  · ${pendingUpdate.version} 으로 교체 완료 → 다시 시작합니다.`);
    launchNewVersion(exe, port);
    setTimeout(() => process.exit(0), 300);
  } catch (e) {
    updateState.state = "error";
    updateState.error = e.message || String(e);
    console.error("[오류] 업데이트 실패:", updateState.error);
    // 교체 전 실패라면 서버가 살아 있으므로 계속 사용 가능
    if (!httpServer) shutdown("업데이트 중 오류로 종료합니다.", 1);
  }
}

app.post("/api/update", (_req, res) => {
  if (!pendingUpdate) return res.status(404).json({ error: "새 버전이 없습니다." });
  applyUpdate();
  res.json({ ok: true });
});

// 최초 준비가 실패했을 때(네트워크 끊김 등) 앱을 껐다 켜지 않고 다시 시도
app.post("/api/retry-setup", (_req, res) => {
  if (!toolsReady && !booting) initTools();
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// 자동 종료: 브라우저 탭이 닫히면 잠시 후 스스로 종료 (데스크톱 앱에서만)
// 페이지가 주기적으로 /api/ping 을 보내고, 일정 시간 신호가 없으며
// 진행 중인 작업도 없으면 종료한다.
// ---------------------------------------------------------------------------
let sseClients = 0;
let pingedSinceTick = true; // 시작 직후엔 브라우저가 열리는 시간을 준다
let idleTicks = 0;
const IDLE_TICK_MS = Number(process.env.YOUDOWN_IDLE_TICK_MS) || 60_000; // 테스트용 단축 가능
const IDLE_LIMIT_TICKS = 10; // 약 10분

app.post("/api/ping", (_req, res) => {
  pingedSinceTick = true;
  res.json({ ok: true });
});

function activeJobs() {
  let n = 0;
  for (const j of jobs.values()) if (j.status === "running") n++;
  return n;
}

function startIdleWatch() {
  if (process.env.YOUDOWN_NO_IDLE_EXIT === "1") return;
  // 분 단위 "틱"으로 센다. 컴퓨터가 잠자기 상태였던 시간은 틱이 돌지 않아
  // 잠깐 덮개를 닫았다고 앱이 꺼지지 않는다.
  setInterval(() => {
    if (
      pingedSinceTick ||
      activeJobs() > 0 ||
      sseClients > 0 ||
      booting ||
      updateState.state === "downloading" ||
      updateState.state === "applying"
    ) {
      idleTicks = 0;
    } else {
      idleTicks++;
    }
    pingedSinceTick = false;
    if (idleTicks >= IDLE_LIMIT_TICKS) shutdown("브라우저가 닫혀 자동 종료합니다.");
  }, IDLE_TICK_MS).unref();
}

// ---------------------------------------------------------------------------
// 단일 실행: 이미 켜져 있으면 새로 띄우지 않고 브라우저만 연다
// ---------------------------------------------------------------------------
const INSTANCE_FILE = path.join(APP_DIR, "instance.json");

function probeYoudown(port) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: "127.0.0.1", port, path: "/api/health", timeout: 1500 },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body += c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(body).app === "youdown");
          } catch {
            resolve(false);
          }
        });
      }
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
  });
}

async function findRunningInstance(preferred) {
  const ports = [];
  try {
    const saved = JSON.parse(fs.readFileSync(INSTANCE_FILE, "utf8"));
    if (saved && saved.port) ports.push(saved.port);
  } catch {
    /* 기록 없음 */
  }
  if (!ports.includes(preferred)) ports.push(preferred);
  for (const p of ports) if (await probeYoudown(p)) return p;
  return null;
}

// ---------------------------------------------------------------------------
// 로그: 데스크톱 앱은 ~/.youdown/youdown.log 에 남긴다 (문제 진단용)
// ---------------------------------------------------------------------------
function setupFileLog() {
  try {
    fs.mkdirSync(APP_DIR, { recursive: true });
    const stream = fs.createWriteStream(path.join(APP_DIR, "youdown.log"), {
      flags: "w",
    });
    for (const level of ["log", "warn", "error"]) {
      const orig = console[level].bind(console);
      console[level] = (...a) => {
        try {
          stream.write(
            a.map((x) => (typeof x === "string" ? x : String(x))).join(" ") + "\n"
          );
        } catch {
          /* ignore */
        }
        try {
          orig(...a);
        } catch {
          /* 콘솔이 없어도 무시 */
        }
      };
    }
  } catch {
    /* 로그 파일을 못 열어도 앱은 동작 */
  }
}

process.on("uncaughtException", (e) => {
  console.error("[치명적 오류]", e && e.stack ? e.stack : e);
  shutdown("오류로 종료합니다.", 1);
});
process.on("unhandledRejection", (e) => {
  console.error("[처리되지 않은 오류]", e && e.stack ? e.stack : e);
});

function shutdown(reason, code = 0) {
  console.log("  " + reason);
  try {
    const saved = JSON.parse(fs.readFileSync(INSTANCE_FILE, "utf8"));
    if (saved.pid === process.pid) fs.rmSync(INSTANCE_FILE, { force: true });
  } catch {
    /* ignore */
  }
  killAll(); // 돌고 있던 다운로드·변환이 뒤에 남지 않게
  try {
    for (const name of fs.readdirSync(DOWNLOAD_ROOT)) {
      if (name !== "cookies.txt")
        fs.rmSync(path.join(DOWNLOAD_ROOT, name), { recursive: true, force: true });
    }
  } catch {
    /* ignore */
  }
  process.exit(code);
}
process.on("SIGTERM", () => shutdown("종료 신호를 받았습니다."));
process.on("SIGHUP", () => shutdown("창이 닫혀 종료합니다.")); // Windows: 검은 창 닫기
process.on("SIGINT", () => shutdown("종료합니다."));

// ---------------------------------------------------------------------------
// 서버 시작 (원하는 포트가 사용 중이면 빈 포트로)
// ---------------------------------------------------------------------------
// 데스크톱 앱은 내 컴퓨터에서만 접속 가능하게(127.0.0.1),
// 서버 배포(Docker 등)는 외부 접속을 위해 모든 인터페이스에서 대기
const HOST = IS_DESKTOP ? "127.0.0.1" : undefined;

// 다른 프로그램이 이 포트에서 응답하는지. 시험 삼아 열어 보지 않고 접속해 보는
// 이유: 모든 인터페이스에서 잠깐이라도 열면 Windows 방화벽 경고창이 뜬다.
function portInUse(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port });
    const done = (used) => {
      s.destroy();
      resolve(used);
    };
    s.setTimeout(1000, () => done(true));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

function listen(port) {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, HOST);
    server.once("listening", () => resolve(server));
    server.once("error", reject);
  });
}

async function startServer(preferred) {
  if (IS_DESKTOP && (await portInUse(preferred))) return listen(0);
  try {
    return await listen(preferred);
  } catch (e) {
    if (e.code !== "EADDRINUSE" && e.code !== "EACCES") throw e;
    return listen(0);
  }
}

const AUTO_OPEN = process.env.YOUDOWN_NO_OPEN !== "1";

(async () => {
  const preferred = parseInt(process.env.PORT || "3000", 10);

  if (IS_DESKTOP) {
    // 1) 이미 실행 중이면 그 창을 열고 끝낸다 (아이콘을 다시 눌렀을 때)
    const running = await findRunningInstance(preferred);
    if (running) {
      if (AUTO_OPEN) openBrowser(`http://127.0.0.1:${running}`);
      setTimeout(() => process.exit(0), 300);
      return;
    }
    // 2) macOS 앱에서 실행된 경우, 서버를 앱 프로세스와 분리해 백그라운드로
    //    돌린다. 그래야 앱 아이콘을 다시 눌렀을 때 macOS 가 앱을 새로 실행해
    //    (=위 1번) 브라우저를 열어 준다.
    if (
      process.platform === "darwin" &&
      process.env.YOUDOWN_APP === "1" &&
      process.env.YOUDOWN_DETACHED !== "1"
    ) {
      const child = spawn(process.execPath, process.argv.slice(2), {
        detached: true,
        stdio: "ignore",
        env: { ...process.env, YOUDOWN_DETACHED: "1" },
      });
      child.unref();
      setTimeout(() => process.exit(0), 300);
      return;
    }
    setupFileLog();
  }

  let server;
  try {
    server = await startServer(preferred);
  } catch (e) {
    console.error("[오류] 서버를 시작하지 못했습니다:", e.message);
    process.exit(1);
  }
  httpServer = server;
  const { port } = server.address();
  const url = `http://${IS_DESKTOP ? "127.0.0.1" : "localhost"}:${port}`;
  console.log(`\n  youdown ${VERSION} 실행 중 → ${url}`);
  if (IS_DESKTOP) {
    console.log(
      process.platform === "win32"
        ? "  이 창을 닫으면 youdown 이 종료됩니다. (브라우저 탭을 닫아도 잠시 후 자동 종료)\n"
        : "  브라우저 탭을 닫으면 잠시 후 자동으로 종료됩니다.\n"
    );
    try {
      fs.writeFileSync(INSTANCE_FILE, JSON.stringify({ pid: process.pid, port }));
    } catch {
      /* ignore */
    }
    startIdleWatch();
    cleanupOldVersion();
    registerLaunchLink(); // 다운로드 페이지의 'youdown 실행' 버튼용
    setTimeout(checkUpdates, 1500);
  }
  if (AUTO_OPEN) openBrowser(url);
  // 서버는 즉시 응답하고, 도구 준비는 백그라운드로 진행
  initTools();
})();
