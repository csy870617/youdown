// node --test 로 실행. 형식 선택은 설치된 yt-dlp 로 실제 판단까지 확인한다 (없으면 건너뜀).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  maxResolution,
  maybeOutdated,
  parseProgress,
  parseYtError,
  unsupportedReason,
  videoFormatArgs,
} from "../src/ytdlp.js";
import { videoEncoders } from "../src/convert.js";
import { isNewer } from "../src/updater.js";

test("오류 문구", () => {
  const e = (s) => parseYtError("WARNING: x\nERROR: [youtube] abc: " + s);
  assert.match(e("Sign in to confirm your age. This video may be inappropriate"), /연령 제한/);
  assert.match(e("Sign in to confirm you’re not a bot."), /봇/);
  assert.match(e("Private video. Sign in if you've been granted access"), /비공개/);
  assert.match(e("Join this channel to get access to members-only content"), /멤버십/);
  assert.match(e("Unable to download API page: getaddrinfo failed"), /인터넷/);
  assert.match(e("[Errno 28] No space left on device"), /저장 공간/);
  // 영상 ID 에 우연히 든 글자에 속지 않는다
  assert.match(parseYtError("ERROR: [youtube] a-DRM-403429: Private video"), /비공개/);
  assert.equal(parseYtError(""), "다운로드에 실패했습니다.");
  assert.ok(maybeOutdated("ERROR: unable to download video data: HTTP Error 403: Forbidden"));
  assert.ok(!maybeOutdated("ERROR: [youtube] x: Private video"));
});

test("진행률 해석", () => {
  assert.deepEqual(parseProgress("[download]  45.2% of 10.00MiB at 2.00MiB/s ETA 01:12"), { percent: 45.2, eta: 72 });
  assert.deepEqual(parseProgress("[download]   0.0% of ~10MiB at Unknown B/s ETA Unknown"), { percent: 0, eta: null });
  assert.equal(parseProgress("[download]   1.0% of 1.00GiB at 1.00MiB/s ETA 01:02:03").eta, 3723);
  assert.equal(parseProgress("[download] Destination: 50% 할인.mp4"), null);
});

test("받을 수 없는 주소", () => {
  assert.match(unsupportedReason({ _type: "playlist", extractor: "youtube:tab" }), /재생목록/);
  assert.match(unsupportedReason({ is_live: true }), /실시간/);
  assert.match(unsupportedReason({ live_status: "is_upcoming" }), /공개되지/);
  assert.equal(unsupportedReason({ live_status: "was_live", is_live: false }), null);
});

test("하드웨어 인코더가 안 되면 libx264 로", () => {
  for (const p of ["darwin", "win32", "linux"])
    assert.equal(videoEncoders(2160, p).at(-1)[1], "libx264");
  assert.equal(videoEncoders(2160, "darwin")[0][1], "h264_videotoolbox");
});

test("버전 비교", () => {
  assert.ok(isNewer("1.2.10", "1.2.9"));
  assert.ok(!isNewer("1.2.9", "1.2.9"));
});

// ---- 형식 선택: 유튜브와 비슷한 형식 목록을 yt-dlp 에 주고 무엇을 고르는지 ----
const video = (id, vcodec, width, height, fps = 30, dynamic_range = "SDR") => ({
  format_id: id, url: "http://x/" + id, ext: vcodec.startsWith("vp9") ? "webm" : "mp4",
  vcodec, acodec: "none", width, height, fps, dynamic_range, protocol: "https", tbr: (height * fps) / 10,
});
const AUDIO = [
  { format_id: "140", url: "http://x/140", ext: "m4a", vcodec: "none", acodec: "mp4a.40.2", abr: 128, protocol: "https" },
  { format_id: "251", url: "http://x/251", ext: "webm", vcodec: "none", acodec: "opus", abr: 160, protocol: "https" },
];
const FORMATS = {
  "4K": [
    video("136", "avc1", 1280, 720), video("137", "avc1", 1920, 1080), video("299", "avc1", 1920, 1080, 60),
    video("248", "vp9", 1920, 1080), video("313", "vp9", 3840, 2160), video("315", "vp9", 3840, 2160, 60),
    video("401", "av01", 3840, 2160, 60), video("337", "vp9.2", 3840, 2160, 60, "HDR10"), video("571", "av01", 7680, 4320, 60),
  ],
  세로: [video("135", "avc1", 480, 854), video("136", "avc1", 720, 1280), video("137", "avc1", 1080, 1920)],
  "H.264 는 360p 뿐": [
    { ...video("18", "avc1", 640, 360), acodec: "mp4a.40.2" },
    video("247", "vp9", 1280, 720), video("248", "vp9", 1920, 1080),
  ],
};

function findYtDlp() {
  if (process.env.YTDLP) return process.env.YTDLP;
  for (const b of ["bin-arm64", "bin"]) {
    const dir = path.join(os.homedir(), ".youdown", b);
    if (!fs.existsSync(dir)) continue;
    for (const d of fs.readdirSync(dir).filter((n) => n.startsWith("yt-dlp-")))
      for (const f of fs.readdirSync(path.join(dir, d))) if (/^yt-dlp/.test(f)) return path.join(dir, d, f);
  }
  return null;
}
const ytdlp = findYtDlp();

for (const [name, quality, expected] of [
  ["4K", "best", "315+140"], // 4K 60fps SDR (HDR·8K 아님)
  ["4K", "1080", "299+140"], // H.264 그대로
  ["4K", "720", "136+140"],
  ["세로", "best", "137+140"],
  ["세로", "1080", "137+140"], // 1080x1920
  ["세로", "720", "136+140"],
  ["H.264 는 360p 뿐", "1080", "248+140"], // 360p 가 아니라 1080p 를 받아 변환
  ["H.264 는 360p 뿐", "360", "18"],
])
  test(`형식 선택: ${name} / ${quality}`, { skip: !ytdlp && "yt-dlp 없음" }, () => {
    const info = { id: "x", title: "x", extractor: "generic", extractor_key: "Generic", webpage_url: "http://x", formats: [...FORMATS[name], ...AUDIO] };
    const file = path.join(os.tmpdir(), `youdown-test-${process.pid}.json`);
    fs.writeFileSync(file, JSON.stringify(info));
    try {
      const out = execFileSync(ytdlp, ["--load-info-json", file, "--no-warnings", ...videoFormatArgs(quality), "--print", "format_id"], { encoding: "utf8" });
      assert.equal(out.trim(), expected);
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

test("영상의 최고 화질", () => {
  assert.equal(maxResolution({ formats: [...FORMATS["세로"], ...AUDIO] }), 1080);
  assert.equal(maxResolution({}), 0);
});
