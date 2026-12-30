import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import https from "node:https";
import { runTool } from "./proc.js";

const isWin = process.platform === "win32";
const isMac = process.platform === "darwin";
const arch = process.arch; // 'x64' | 'arm64' ...

// 사용자 홈에 도구를 캐시 (최초 1회만 내려받음).
// Apple Silicon 은 네이티브(arm64) 도구를 따로 보관해, 예전 Intel 빌드가
// 받아 둔 x86 도구(=Rosetta 필요)를 재사용하지 않도록 한다.
export const APP_DIR = path.join(os.homedir(), ".youdown");
const BIN_DIR = path.join(APP_DIR, isMac && arch === "arm64" ? "bin-arm64" : "bin");
const TMP_DIR = path.join(APP_DIR, "tmp");

function ensureDirs() {
  fs.mkdirSync(BIN_DIR, { recursive: true });
  fs.mkdirSync(TMP_DIR, { recursive: true });
}

function onPath(bin) {
  if (isWin) {
    // Windows 는 where 로 PATH(+PATHEXT, .exe/.cmd) 존재 여부 확인
    return (
      spawnSync("where", [bin], { encoding: "utf8", windowsHide: true }).status === 0
    );
  }
  // Unix: 실행 자체가 되면(=ENOENT 아님) 설치된 것으로 간주
  // (--version 종료 코드에 의존하지 않음: ffmpeg 등은 0 이 아닐 수 있음)
  return !spawnSync(bin, ["--version"], { encoding: "utf8" }).error;
}

// 자식 프로세스를 비동기로 실행 (이벤트 루프를 막지 않음)
export function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const c = spawn(cmd, args, { stdio: "ignore", windowsHide: true });
    c.on("error", reject);
    c.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`${cmd} 종료 코드 ${code}`))
    );
  });
}

// 아카이브 압축 해제. tar(bsdtar)는 zip·tar.xz 모두 처리하지만, 리눅스
// GNU tar 는 zip 을 못 풀므로 그때는 unzip 으로 대체.
// Windows 는 내장 tar.exe(bsdtar, zip 지원)를 전체 경로로 호출해, PATH 에 있는
// 다른 tar(예: Git 의 GNU tar)가 먼저 잡히는 일을 막는다.
function tarCmd() {
  if (isWin) {
    const sys = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
    if (fs.existsSync(sys)) return sys;
  }
  return "tar";
}

async function extract(archive, dir) {
  try {
    await run(tarCmd(), ["-xf", archive, "-C", dir]);
    return;
  } catch {
    if (archive.endsWith(".zip")) {
      await run("unzip", ["-o", "-q", archive, "-d", dir]);
      return;
    }
    throw new Error("압축 해제에 실패했습니다.");
  }
}

// 리다이렉트를 따라가며 파일 다운로드 (진행률 콜백 지원).
// dest 에 바로 쓰지 않고 .part 에 받은 뒤 이름을 바꿔, 중간에 끊겨도
// 반쯤 받은 파일이 "설치됨"으로 오인되지 않게 한다.
// 잠깐 끊기는 와이파이 등에 대비해 실패하면 두 번까지 다시 시도한다.
export async function download(url, dest, onProgress) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await downloadOnce(url, dest, onProgress);
    } catch (e) {
      const permanent = e.status >= 400 && e.status < 500; // 404 등은 다시 해도 같다
      if (attempt >= 3 || permanent || e.code === "ENOSPC") throw e;
      await new Promise((r) => setTimeout(r, attempt * 1500));
    }
  }
}

function downloadOnce(url, dest, onProgress, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 8) {
      return reject(new Error("리다이렉트가 너무 많습니다: " + url));
    }
    const req = https.get(
      url,
      { headers: { "User-Agent": "youdown" } },
      (res) => {
        if (
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          res.resume();
          // 상대 경로 리다이렉트도 처리
          const next = new URL(res.headers.location, url).href;
          return downloadOnce(next, dest, onProgress, redirects + 1).then(
            resolve,
            reject
          );
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(
            Object.assign(new Error(`HTTP ${res.statusCode} · ${url}`), { status: res.statusCode })
          );
        }
        const total = parseInt(res.headers["content-length"] || "0", 10);
        let got = 0;
        const part = dest + ".part";
        const file = fs.createWriteStream(part);
        let settled = false;
        const fail = (e) => {
          if (settled) return;
          settled = true;
          file.destroy();
          fs.rm(part, { force: true }, () => reject(e));
        };
        // 응답 스트림 오류(네트워크 끊김 등)도 처리해 프로세스 크래시 방지
        res.on("error", fail);
        file.on("error", fail);
        res.on("data", (c) => {
          got += c.length;
          if (onProgress && total) onProgress(got / total);
        });
        res.pipe(file);
        file.on("finish", () =>
          file.close(() => {
            if (settled) return;
            if (total && got !== total)
              return fail(new Error("다운로드가 중간에 끊겼습니다."));
            settled = true;
            try {
              fs.renameSync(part, dest);
              resolve();
            } catch (e) {
              reject(e);
            }
          })
        );
      }
    );
    // 60초간 데이터가 없으면 끊고 실패 처리 (무한 대기 방지)
    req.setTimeout(60_000, () => req.destroy(new Error("다운로드가 멈췄습니다.")));
    req.on("error", reject);
  });
}

// github.com/<repo>/releases/latest 는 최신 태그 페이지로 리다이렉트된다.
// API(시간당 호출 제한 있음)를 쓰지 않고 그 주소에서 버전을 읽는다.
export function latestTag(repo) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      `https://github.com/${repo}/releases/latest`,
      { method: "HEAD", headers: { "User-Agent": "youdown" } },
      (res) => {
        res.resume();
        const m = (res.headers.location || "").match(/\/releases\/tag\/([^/?#]+)/);
        if (m) resolve(decodeURIComponent(m[1]));
        else reject(new Error("최신 버전을 확인하지 못했습니다 (HTTP " + res.statusCode + ")"));
      }
    );
    req.setTimeout(10_000, () => req.destroy(new Error("시간 초과")));
    req.on("error", reject);
    req.end();
  });
}

// 파일을 임시 이름으로 복사한 뒤 교체 (중간에 꺼져도 반쪽 파일 방지)
function installFile(src, dst) {
  const tmp = dst + ".part";
  fs.copyFileSync(src, tmp);
  if (!isWin) fs.chmodSync(tmp, 0o755);
  fs.renameSync(tmp, dst);
}

const pct = (p) => Math.round(p * 100);

// ------- yt-dlp -------
// 파일 하나짜리 배포판은 실행할 때마다 압축을 푸느라 1초 넘게 걸리므로, 미리 풀어
// 두는 배포판(zip)을 쓴다 (실행이 2~3배 빠름). 버전마다 폴더를 따로 두어
// (yt-dlp-2026.12.06/) 다운로드 중에도 안전하게 새 버전으로 바꿀 수 있다.
const YTDLP_REPO = "yt-dlp/yt-dlp";
const YTDLP_DIR = /^yt-dlp-(\d[\w.]*)$/;

function ytdlpAsset() {
  if (isWin) return { zip: "yt-dlp_win.zip", bin: "yt-dlp.exe" };
  if (isMac) return { zip: "yt-dlp_macos.zip", bin: "yt-dlp_macos" }; // Intel·Apple Silicon 공용
  const name = arch === "arm64" ? "yt-dlp_linux_aarch64" : "yt-dlp_linux";
  return { zip: name + ".zip", bin: name };
}

// 설치된 버전들, 최신이 앞
function installedYtDlp() {
  let names = [];
  try {
    names = fs.readdirSync(BIN_DIR);
  } catch {
    /* 아직 설치 전 */
  }
  return names
    .filter((n) => YTDLP_DIR.test(n))
    .map((n) => ({
      version: n.match(YTDLP_DIR)[1],
      dir: path.join(BIN_DIR, n),
      bin: path.join(BIN_DIR, n, ytdlpAsset().bin),
    }))
    .filter((v) => fs.existsSync(v.bin))
    .sort((a, b) => b.version.localeCompare(a.version, "en", { numeric: true }));
}

async function installYtDlp(tag, onProgress) {
  ensureDirs();
  const { zip, bin } = ytdlpAsset();
  const archive = path.join(TMP_DIR, zip);
  const work = path.join(TMP_DIR, "yt-dlp-extract");
  await download(
    `https://github.com/${YTDLP_REPO}/releases/download/${tag}/${zip}`,
    archive,
    onProgress
  );
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(work, { recursive: true });
  await extract(archive, work);
  fs.rmSync(archive, { force: true });
  const exe = path.join(work, bin);
  if (!isWin) fs.chmodSync(exe, 0o755);
  // 실제로 실행되는지 확인한 뒤에만 사용한다 (깨진 파일로 앱이 멈추지 않게)
  await runTool(exe, ["--version"]);
  const dir = path.join(BIN_DIR, `yt-dlp-${tag}`);
  fs.rmSync(dir, { recursive: true, force: true });
  // Windows 는 백신이 방금 푼 파일을 검사하는 동안 이름을 못 바꿀 수 있어 잠시 재시도
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(work, dir);
      break;
    } catch (e) {
      if (i >= 10) throw e;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  return path.join(dir, bin);
}

async function resolveYtDlp(log) {
  const [newest, ...old] = installedYtDlp();
  if (newest) {
    for (const v of old) {
      try {
        fs.rmSync(v.dir, { recursive: true, force: true });
      } catch {
        /* 다음에 */
      }
    }
    return newest.bin;
  }
  // 예전 버전의 youdown 이 받아 둔 파일이 있으면 일단 그것으로 바로 시작
  // (새 배포판은 refreshYtDlp 가 뒤에서 받는다)
  const legacy = path.join(BIN_DIR, isWin ? "yt-dlp.exe" : "yt-dlp");
  if (fs.existsSync(legacy)) return legacy;
  // 개발·Docker 실행만 시스템 것을 쓴다. 앱에서는 사용자가 예전에 깔아 둔
  // 오래된 yt-dlp 가 잡혀 유튜브가 안 받아지는 일을 막는다.
  if (!process.pkg && onPath("yt-dlp")) return "yt-dlp";
  log("다운로드 엔진(yt-dlp) 받는 중…", 0);
  return installYtDlp(await latestTag(YTDLP_REPO), (p) =>
    log(`다운로드 엔진(yt-dlp) 받는 중… ${pct(p)}%`, p)
  );
}

// 더 새 yt-dlp 가 있으면 받아서 그 경로를, 이미 최신이면 null 을 돌려준다.
// 지금 돌고 있는 작업은 예전 폴더의 것을 계속 쓰므로 언제 불러도 안전하다.
let refreshing = null;
export function refreshYtDlp(current) {
  if (current === "yt-dlp") return Promise.resolve(null); // 시스템 것은 건드리지 않음
  refreshing ??= (async () => {
    const tag = await latestTag(YTDLP_REPO);
    if (installedYtDlp()[0]?.version === tag) return null;
    const bin = await installYtDlp(tag);
    try {
      fs.rmSync(path.join(BIN_DIR, isWin ? "yt-dlp.exe" : "yt-dlp"), { force: true });
    } catch {
      /* 사용 중이면 남겨 둠 — 새 폴더가 우선이라 문제없음 */
    }
    console.log(`  · yt-dlp ${tag} 로 업데이트했습니다.`);
    return bin;
  })().finally(() => (refreshing = null));
  return refreshing;
}

// ------- ffmpeg -------
function ffmpegBinName() {
  return isWin ? "ffmpeg.exe" : "ffmpeg";
}
// 플랫폼별 ffmpeg(+ffprobe) 아카이브 목록.
// 리눅스·윈도우는 GitHub(BtbN) 정적 빌드(ffmpeg+ffprobe 포함),
// mac 은 martin-riedl 정적 빌드(Intel·Apple Silicon 각각 네이티브).
function ffmpegArchives() {
  const btbn = "https://github.com/BtbN/FFmpeg-Builds/releases/latest/download/";
  if (isWin) {
    return [{ url: btbn + "ffmpeg-master-latest-win64-gpl.zip", ext: "zip" }];
  }
  if (isMac) {
    const a = arch === "arm64" ? "arm64" : "amd64";
    const base = `https://ffmpeg.martin-riedl.de/redirect/latest/macos/${a}/release/`;
    return [
      { url: base + "ffmpeg.zip", ext: "zip" },
      { url: base + "ffprobe.zip", ext: "zip" },
    ];
  }
  const target = arch === "arm64" ? "linuxarm64" : "linux64";
  return [
    { url: btbn + `ffmpeg-master-latest-${target}-gpl.tar.xz`, ext: "tar.xz" },
  ];
}

// 압축 해제 후 트리에서 실행파일 찾기
function findFileRecursive(dir, name) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findFileRecursive(full, name);
      if (found) return found;
    } else if (entry.name === name) {
      return full;
    }
  }
  return null;
}

async function resolveFfmpeg(log) {
  // ffmpeg(변환)와 ffprobe(형식 확인)가 모두 있어야 한다
  const bins = [isWin ? "ffprobe.exe" : "ffprobe", ffmpegBinName()];
  const installed = () => bins.every((b) => fs.existsSync(path.join(BIN_DIR, b)));
  if (installed()) return BIN_DIR;
  if (onPath("ffmpeg") && onPath("ffprobe")) return null; // 시스템 것 사용

  ensureDirs();
  const extractDir = path.join(TMP_DIR, "ffmpeg-extract");
  fs.rmSync(extractDir, { recursive: true, force: true });
  fs.mkdirSync(extractDir, { recursive: true });

  const archives = ffmpegArchives();
  for (let i = 0; i < archives.length; i++) {
    const a = archives[i];
    const archive = path.join(TMP_DIR, `ffmpeg-archive-${i}.${a.ext}`);
    log("변환 도구(ffmpeg) 받는 중…", 0);
    await download(a.url, archive, (p) =>
      log(`변환 도구(ffmpeg) 받는 중… ${pct(p)}%`, p)
    );
    log("변환 도구(ffmpeg) 설치 중…");
    // 비동기 압축 해제로 이벤트 루프를 막지 않음
    await extract(archive, extractDir);
    fs.rmSync(archive, { force: true });
  }

  for (const bin of bins) {
    const src = findFileRecursive(extractDir, bin);
    if (src) installFile(src, path.join(BIN_DIR, bin));
  }
  fs.rmSync(extractDir, { recursive: true, force: true });

  if (!installed()) throw new Error("ffmpeg 설치에 실패했습니다.");
  return BIN_DIR;
}

// ------- JS 런타임(deno) -------
// 유튜브 영상 URL 서명(n 파라미터) 해독에 필요. 없으면 미디어 다운로드가
// 403 으로 거부되므로, 없으면 자동으로 내려받는다.
function denoName() {
  return isWin ? "deno.exe" : "deno";
}
function denoUrl() {
  const base = "https://github.com/denoland/deno/releases/latest/download/";
  if (isWin) return base + "deno-x86_64-pc-windows-msvc.zip";
  if (isMac)
    return (
      base +
      (arch === "arm64" ? "deno-aarch64-apple-darwin.zip" : "deno-x86_64-apple-darwin.zip")
    );
  return (
    base +
    (arch === "arm64"
      ? "deno-aarch64-unknown-linux-gnu.zip"
      : "deno-x86_64-unknown-linux-gnu.zip")
  );
}

async function resolveDeno(log) {
  // 1) 캐시/시스템에 이미 있으면 사용
  const cachedDeno = path.join(BIN_DIR, denoName());
  if (fs.existsSync(cachedDeno)) return cachedDeno;
  const systemCandidates = [
    process.env.DENO_BIN,
    path.join(os.homedir(), ".deno", "bin", denoName()),
  ].filter(Boolean);
  for (const bin of systemCandidates) {
    if (fs.existsSync(bin)) return bin;
  }
  if (onPath("deno")) return "deno";

  // 2) 없으면 자동 다운로드 (실패해도 앱은 계속 동작)
  try {
    ensureDirs();
    log("유튜브 처리 도구(deno) 받는 중…", 0);
    const archive = path.join(TMP_DIR, "deno.zip");
    await download(denoUrl(), archive, (p) =>
      log(`유튜브 처리 도구(deno) 받는 중… ${pct(p)}%`, p)
    );
    const extractDir = path.join(TMP_DIR, "deno-extract");
    fs.rmSync(extractDir, { recursive: true, force: true });
    fs.mkdirSync(extractDir, { recursive: true });
    log("유튜브 처리 도구(deno) 설치 중…");
    await extract(archive, extractDir);
    const src = findFileRecursive(extractDir, denoName());
    if (src) installFile(src, cachedDeno);
    fs.rmSync(archive, { force: true });
    fs.rmSync(extractDir, { recursive: true, force: true });
    if (fs.existsSync(cachedDeno)) return cachedDeno;
  } catch (e) {
    log("deno 준비를 건너뜁니다: " + (e.message || e));
  }
  return null;
}

// 모든 도구를 준비. 최초 실행 시 자동 다운로드.
// log(message, percent?) — percent 는 0~1 (현재 항목 진행률), 없으면 undefined
export async function ensureTools(log = () => {}) {
  const ytdlp = await resolveYtDlp(log);
  const ffmpegDir = await resolveFfmpeg(log); // 경로(dir) 또는 null(시스템 PATH)
  const deno = await resolveDeno(log);
  return {
    ytdlp,
    ffmpegDir,
    deno,
  };
}
