// 호환 형식(H.264 + AAC, MP4) 보장.
// 유튜브의 1080p 초과 화질은 AV1·VP9 뿐이라, MP4 로 담아도 ProPresenter·PowerPoint·
// 구형 기기에서 안 열리는 일이 많다 → 어느 프로그램에서나 열리는 형식으로 바꾼다.
import fs from "node:fs";
import path from "node:path";
import { runTool } from "./proc.js";

async function probe(ffprobe, file, env) {
  const out = await runTool(
    ffprobe,
    [
      "-v", "error",
      "-show_entries", "stream=codec_type,codec_name,pix_fmt,width,height:format=duration",
      "-of", "json",
      file,
    ],
    { env }
  );
  const j = JSON.parse(out);
  const streams = j.streams || [];
  return {
    video: streams.find((s) => s.codec_type === "video") || null,
    audio: streams.find((s) => s.codec_type === "audio") || null,
    duration: parseFloat(j.format?.duration) || 0,
  };
}

// H.264 인코더 후보 (앞에서부터 시도). 하드웨어 인코더는 화질 지정 방식이 제각각이라
// 해상도(짧은 쪽)에 맞는 넉넉한 비트레이트를 준다.
export function videoEncoders(res, platform = process.platform) {
  const mbps = res > 1440 ? 40 : res > 1080 ? 24 : res > 720 ? 12 : 6;
  const rate = ["-b:v", `${mbps}M`, "-maxrate", `${mbps * 1.5}M`, "-bufsize", `${mbps * 2}M`];
  // H.264 는 가로·세로가 짝수여야 한다
  const common = ["-vf", "crop=trunc(iw/2)*2:trunc(ih/2)*2", "-pix_fmt", "yuv420p", "-profile:v", "high"];
  const hw =
    platform === "darwin"
      ? ["h264_videotoolbox"]
      : platform === "win32"
        ? ["h264_nvenc", "h264_qsv", "h264_amf"]
        : [];
  return [
    ...hw.map((name) => ["-c:v", name, ...rate, ...common]),
    ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", ...common],
  ];
}

// 이미 호환되면 그대로, 아니면 필요한 트랙만 다시 인코딩한 새 MP4 경로를 돌려준다.
// hooks: onStage(문구), onProgress(퍼센트, 남은 초), onSpawn(프로세스), canceled()
export async function ensureCompatible(file, { ffmpeg, ffprobe, env }, hooks) {
  const { video: v, audio: a, duration } = await probe(ffprobe, file, env);
  const videoOk = !v || (v.codec_name === "h264" && /^yuvj?420p$/.test(v.pix_fmt || ""));
  const audioOk = !a || a.codec_name === "aac";
  const ext = path.extname(file);
  if (videoOk && audioOk && ext.toLowerCase() === ".mp4") return file;

  const base = file.slice(0, -ext.length);
  const tmp = base + ".youdown-convert.mp4";
  const res = v ? Math.min(v.width || Infinity, v.height || 1080) : 0;
  // 컴퓨터의 하드웨어 인코더(4K 도 빠름) → 안 되면 소프트웨어(libx264)
  const encoders = videoOk ? [["-c:v", "copy"]] : videoEncoders(res);
  const audioArgs = audioOk ? ["-c:a", "copy"] : ["-c:a", "aac", "-b:a", "192k"];

  hooks.onStage(
    !videoOk && res > 1080
      ? `${res >= 2160 ? "4K" : res + "p"} 영상을 H.264 로 변환 중`
      : "호환되는 형식(H.264)으로 변환 중"
  );
  let lastErr = null;
  for (const enc of encoders) {
    if (hooks.canceled()) throw new Error("취소됨");
    const args = [
      "-y", "-hide_banner", "-nostats", "-progress", "pipe:1", "-i", file,
      "-map", "0:v:0?", "-map", "0:a:0?", ...enc, ...audioArgs,
      "-movflags", "+faststart", tmp,
    ];
    const started = Date.now();
    hooks.onProgress(0, null);
    try {
      await runTool(ffmpeg, args, {
        env,
        onSpawn: hooks.onSpawn,
        onLine: (line) => {
          const m = line.match(/^out_time_us=(\d+)/);
          if (!m || !duration) return;
          const done = Math.min(0.99, parseInt(m[1], 10) / 1e6 / duration);
          const elapsed = (Date.now() - started) / 1000;
          // 처음 몇 초는 속도가 들쭉날쭉해 남은 시간을 보여 주지 않는다
          const eta = elapsed > 4 && done > 0.01 ? (elapsed / done) * (1 - done) : null;
          hooks.onProgress(done * 100, eta);
        },
      });
      fs.rmSync(file, { force: true });
      fs.renameSync(tmp, base + ".mp4");
      return base + ".mp4";
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      lastErr = e;
      if (!hooks.canceled()) console.log(`  · ${enc[1]} 변환 실패: ${e.message}`);
    }
  }
  throw lastErr;
}
