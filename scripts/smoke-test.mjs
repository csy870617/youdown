// 설치된 youdown 을 실제로 돌려 보는 스모크 테스트 (CI 의 macOS·Windows·Linux 러너용).
// 앱이 이미 실행 중이라고 가정하고:
//  1) 최초 준비(yt-dlp·ffmpeg·deno 자동 설치)가 끝나는지
//  2) 로컬 테스트 영상으로 음원(MP3)·영상(MP4) 변환이 실제로 되는지
//  3) 받는 중에 취소하면 멈추고 프로세스가 남지 않는지
//  4) 다른 웹사이트의 요청을 거절하는지
//  5) 유튜브 최고 화질처럼 VP9·Opus 인 영상도 H.264·AAC MP4 로 바뀌는지
// 를 확인한다. 실패하면 종료 코드 1.
//
// 사용법: node scripts/smoke-test.mjs [포트=3000]
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.argv[2] || 3000);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(p) {
  const r = await fetch(BASE + p, { cache: "no-store" });
  return r;
}
async function postJson(p, body) {
  return fetch(BASE + p, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
}
function fail(msg) {
  console.error("✗ " + msg);
  process.exit(1);
}

// 테스트 영상을 제공할 로컬 서버
// (경로가 .webm 으로 끝나면 VP9·Opus 영상, 그 밖에는 H.264·AAC 영상)
function serveFixture() {
  const dir = path.join(ROOT, "test", "fixtures");
  const srv = http.createServer((req, res) => {
    // 끝나지 않는 느린 영상 (취소 테스트용)
    if (req.url.startsWith("/slow")) {
      res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": 5e7 });
      const t = setInterval(() => res.write(Buffer.alloc(2000)), 200);
      res.on("close", () => (clearInterval(t), (srv.slowClosed = true)));
      return;
    }
    const webm = req.url.endsWith(".webm");
    const data = fs.readFileSync(path.join(dir, webm ? "sample-vp9.webm" : "sample.mp4"));
    const type = webm ? "video/webm" : "video/mp4";
    res.writeHead(200, { "Content-Type": type, "Content-Length": data.length });
    res.end(data);
  });
  return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve(srv)));
}

async function waitForApp() {
  for (let i = 0; i < 120; i++) {
    try {
      const h = await (await get("/api/health")).json();
      if (h.app === "youdown") return h;
    } catch {
      /* 아직 안 뜸 */
    }
    await sleep(1000);
  }
  fail("앱이 응답하지 않습니다 (120초)");
}

async function waitForReady() {
  let last = "";
  for (let i = 0; i < 900; i++) {
    await postJson("/api/ping").catch(() => {});
    const h = await (await get("/api/health")).json();
    if (h.bootError) fail("준비 실패: " + h.bootError);
    if (h.ready) return h;
    const msg = h.bootStatus.replace(/\s*\d+%$/, "");
    if (msg !== last) {
      console.log("  · " + h.bootStatus);
      last = msg;
    }
    await sleep(1000);
  }
  fail("준비가 끝나지 않습니다 (15분)");
}

async function runJob(url, type) {
  const r = await postJson("/api/jobs", { url, type, quality: "best" });
  const { jobId, error } = await r.json();
  if (!jobId) fail(`${type} 작업 생성 실패: ${error}`);
  // 진행률 스트림(SSE)은 작업이 끝나면 서버가 닫는다 → 끝까지 읽으면 됨
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 180_000);
  let text = "";
  try {
    text = await (await fetch(`${BASE}/api/jobs/${jobId}/events`, { signal: ctrl.signal })).text();
  } catch {
    fail(`${type} 작업이 180초 안에 끝나지 않습니다`);
  }
  clearTimeout(t);
  if (!text.includes('"status":"done"')) fail(`${type} 작업 실패: ${text.slice(-300)}`);
  const f = await get(`/api/jobs/${jobId}/file`);
  if (f.status !== 200) fail(`${type} 파일을 받지 못했습니다 (HTTP ${f.status})`);
  // 저장될 파일 이름 (Content-Disposition 의 UTF-8 이름)
  const cd = f.headers.get("content-disposition") || "";
  const m = cd.match(/filename\*=UTF-8''([^;]+)/i);
  const name = m ? decodeURIComponent(m[1]) : (cd.match(/filename="([^"]*)"/) || [])[1] || "";
  return { data: Buffer.from(await f.arrayBuffer()), name };
}

const h0 = await waitForApp();
console.log(`✓ 앱 응답 (버전 ${h0.version})`);
const h = await waitForReady();
console.log(`✓ 준비 완료 (ffmpeg:${h.ffmpeg} deno:${h.jsRuntime})`);
if (!h.ffmpeg) fail("ffmpeg 가 준비되지 않았습니다");
if (!h.jsRuntime) fail("deno 가 준비되지 않았습니다");

const srv = await serveFixture();
const url = `http://127.0.0.1:${srv.address().port}/sample.mp4`;
// 한글 제목이 파일 이름에 그대로 남는지 확인용 (서버는 어떤 경로든 같은 영상을 준다)
const KO_TITLE = "한글 제목 테스트";
const koUrl = `http://127.0.0.1:${srv.address().port}/${encodeURIComponent(KO_TITLE)}.mp4`;

const { data: mp3, name: mp3Name } = await runJob(koUrl, "audio");
const isMp3 =
  mp3.slice(0, 3).toString() === "ID3" || (mp3[0] === 0xff && (mp3[1] & 0xe0) === 0xe0);
if (!isMp3 || mp3.length < 1000) fail(`MP3 가 올바르지 않습니다 (${mp3.length} bytes)`);
console.log(`✓ 음원 변환 OK (${mp3.length} bytes)`);
if (mp3Name !== `${KO_TITLE}.mp3`) fail(`파일 이름에 한글 제목이 남지 않았습니다: "${mp3Name}"`);
console.log(`✓ 한글 파일 이름 OK (${mp3Name})`);

// MP4 안의 코덱 표시(avc1 = H.264, mp4a = AAC)로 호환 형식인지 확인
function checkCompatibleMp4(buf, label) {
  if (buf.slice(4, 8).toString() !== "ftyp") fail(`${label}: MP4 가 올바르지 않습니다`);
  if (!buf.includes("avc1")) fail(`${label}: 영상이 H.264 가 아닙니다`);
  if (!buf.includes("mp4a")) fail(`${label}: 소리가 AAC 가 아닙니다`);
}

const { data: mp4 } = await runJob(url, "video");
checkCompatibleMp4(mp4, "영상");
console.log(`✓ 영상 저장 OK (${mp4.length} bytes, H.264·AAC)`);

const webmUrl = `http://127.0.0.1:${srv.address().port}/${encodeURIComponent(KO_TITLE)}.webm`;
const { data: conv, name: convName } = await runJob(webmUrl, "video");
checkCompatibleMp4(conv, "VP9 영상 변환");
if (convName !== `${KO_TITLE}.mp4`) fail(`변환된 파일 이름이 올바르지 않습니다: "${convName}"`);
console.log(`✓ VP9·Opus → H.264·AAC 변환 OK (${convName}, ${conv.length} bytes)`);

// 취소: 상태가 바뀌고, yt-dlp 본체까지 끝나 연결이 끊겨야 한다
{
  const slow = `http://127.0.0.1:${srv.address().port}/slow.mp4`;
  const { jobId } = await (
    await postJson("/api/jobs", { url: slow, type: "video", quality: "best" })
  ).json();
  const events = fetch(`${BASE}/api/jobs/${jobId}/events`).then((r) => r.text());
  await sleep(6000);
  srv.slowClosed = false;
  await postJson(`/api/jobs/${jobId}/cancel`);
  if (!(await events).includes('"status":"canceled"')) fail("취소되지 않았습니다");
  for (let i = 0; i < 40 && !srv.slowClosed; i++) await sleep(200);
  if (!srv.slowClosed) fail("취소했는데 yt-dlp 가 계속 내려받고 있습니다");
  console.log("✓ 다운로드 취소 OK");
}

// 다른 웹사이트가 보낸 요청은 거절 (데스크톱 앱에서만)
if (process.env.EXPECT_LOCAL_ONLY === "1") {
  const evil = await fetch(BASE + "/api/health", { headers: { Origin: "https://evil.example" } });
  if (evil.status !== 403) fail(`다른 사이트의 요청을 막지 못했습니다 (HTTP ${evil.status})`);
  console.log("✓ 외부 사이트 요청 차단 OK");
}

srv.closeAllConnections();
srv.close();
console.log("✓ 스모크 테스트 통과");
process.exit(0);
