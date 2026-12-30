// yt-dlp 와 주고받는 내용: 형식 선택 인자, 영상 정보 해석, 오류 문구.
// (프로세스·서버 상태에 의존하지 않아 test/unit.test.mjs 에서 바로 검사한다)

export const QUALITIES = ["best", "1080", "720", "480", "360"];

// 영상 형식 선택. 결과는 항상 H.264 + AAC MP4 로 맞춘다(src/convert.js).
//  - res:N      N 이하에서 가장 높은 해상도. yt-dlp 의 res 는 가로·세로 중 짧은 쪽이라
//               세로 영상(쇼츠)도 "1080p" 면 1080x1920 을 받는다.
//  - vcodec     같은 해상도면 H.264 를 골라 변환을 피한다. (해상도보다 뒤에 둬야
//               H.264 가 360p 뿐인 영상에서 1080p 를 골랐는데 360p 가 되지 않는다)
//  - hdr:sdr    HDR 은 변환하면 색이 바래므로 SDR 우선
//  - 최고 화질은 4K(2160p)까지
export function videoFormatArgs(quality) {
  const res = quality === "best" ? 2160 : parseInt(quality, 10);
  return [
    "-S",
    `lang,hdr:sdr,res:${res},vcodec:h264,fps,quality,acodec:aac`,
    "-f", "bv*+ba/b",
    "--merge-output-format", "mp4",
  ];
}

// 고정 비트레이트(CBR) MP3: 가변(VBR)보다 길이 표시·탐색이 정확해
// ProPresenter 같은 방송·예배 프로그램과 오래된 기기에서도 문제가 적다
export const AUDIO_ARGS = ["-x", "--audio-format", "mp3", "--audio-quality", "192K"];

// 받을 수 있는 가장 높은 화질 (짧은 쪽 픽셀 기준, 모르면 0)
export function maxResolution(info) {
  let max = 0;
  for (const f of info.formats || []) {
    if (!f.vcodec || f.vcodec === "none" || !f.height) continue;
    max = Math.max(max, Math.min(f.height, f.width || f.height));
  }
  return max;
}

// 받을 수 없는 주소면 안내 문구, 괜찮으면 null
export function unsupportedReason(info) {
  if (info._type === "playlist" && /^youtube/i.test(info.extractor || ""))
    return "재생목록·채널 주소예요. 받을 영상 하나를 연 뒤 그 주소를 붙여넣어 주세요.";
  if (info.live_status === "is_upcoming")
    return "아직 공개되지 않은 영상이에요. 공개된 뒤에 받아 주세요.";
  if (info.is_live || info.live_status === "is_live")
    return "지금 실시간 방송 중이에요. 방송이 끝난 뒤에 받아 주세요.";
  return null;
}

// 유튜브 쪽 변경으로 생기는 오류 → yt-dlp 를 최신으로 바꾸면 풀리는 경우가 많다
export function maybeOutdated(err) {
  return /HTTP Error 403|nsig|signature|unable to extract|Requested format is not available|player response|Precondition/i.test(
    err || ""
  );
}

const FALLBACK = "다운로드에 실패했습니다.";
const MESSAGES = [
  [/confirm your age|age.restricted|inappropriate for some users/i,
    "연령 제한 영상이라 로그인 없이는 받을 수 없습니다."],
  [/Sign in to confirm|not a bot|HTTP Error 429|Too Many Requests/i,
    "유튜브가 봇으로 판단해 잠시 차단했습니다. 몇 분 뒤에 다시 시도해 주세요."],
  [/HTTP Error 403|Forbidden/i,
    "유튜브가 다운로드를 거부했습니다(403). 잠시 후 다시 시도해 보세요."],
  [/members.only|join this channel/i, "채널 멤버십 전용 영상입니다."],
  [/Private video/i, "비공개 영상입니다."],
  [/live event will begin|Premieres in/i, "아직 공개되지 않은 영상이에요. 공개된 뒤에 받아 주세요."],
  [/not (made this video )?available in your country|geo.?restrict/i,
    "이 지역에서는 볼 수 없는 영상입니다."],
  [/Video unavailable|This video is (no longer|not) available|has been removed/i,
    "이용할 수 없는 영상입니다."],
  [/No space left on device|Errno 28|not enough space/i,
    "저장 공간이 부족합니다. 디스크를 정리한 뒤 다시 시도해 주세요."],
  [/getaddrinfo|Failed to resolve|Name or service not known|nodename nor servname|Network is unreachable|Connection refused|timed out|Unable to connect/i,
    "인터넷에 연결하지 못했습니다. 연결을 확인한 뒤 다시 시도해 주세요."],
  [/is not a valid URL/i, "올바른 URL 이 아닙니다."],
  [/Unsupported URL/i, "지원하지 않는 URL 입니다."],
  [/\bDRM\b/i, "DRM 으로 보호된 영상은 받을 수 없습니다."],
];

export function parseYtError(err) {
  const line = String(err || "")
    .split("\n")
    .reverse()
    .find((l) => /^ERROR/i.test(l.trim()));
  if (!line) return FALLBACK;
  // "[youtube] 영상ID: " 는 떼고 비교한다 (ID 안의 글자가 문구와 우연히 맞지 않게)
  const cleaned = line.trim().replace(/^ERROR:\s*/i, "").replace(/^\[[^\]]+\]\s+[\w-]+:\s+/, "");
  const hit = MESSAGES.find(([re]) => re.test(cleaned));
  return hit ? hit[1] : cleaned.slice(0, 200) || FALLBACK;
}

// 진행률 한 줄 해석: "[download]  45.2% of 10MiB at 2MiB/s ETA 00:12"
export function parseProgress(line) {
  const m = line.match(/^\[download\]\s+([\d.]+)%/);
  if (!m) return null;
  const e = line.match(/ETA\s+(?:(\d+):)?(\d+):(\d+)/);
  return {
    percent: parseFloat(m[1]),
    eta: e ? (+e[1] || 0) * 3600 + +e[2] * 60 + +e[3] : null,
  };
}
