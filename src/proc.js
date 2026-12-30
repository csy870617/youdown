// 외부 도구(yt-dlp·ffmpeg) 프로세스 실행과 정리.
// yt-dlp 는 스스로 자식 프로세스(본체·ffmpeg)를 또 띄우므로, 부모만 죽이면
// 본체가 뒤에 남아 계속 돈다 → 항상 자식까지 묶어서(트리째) 끝낸다.
import { spawn, spawnSync } from "node:child_process";

const isWin = process.platform === "win32";
const live = new Set();

export function spawnTool(cmd, args, env) {
  const child = spawn(cmd, args, {
    env,
    windowsHide: true,
    detached: !isWin, // 프로세스 그룹을 따로 만들어 그룹째 종료할 수 있게
  });
  live.add(child);
  const forget = () => live.delete(child);
  child.once("close", forget);
  child.once("error", forget);
  return child;
}

const isAlive = (c) => !!c && !!c.pid && c.exitCode === null && c.signalCode === null;

function signalGroup(child, signal) {
  try {
    process.kill(-child.pid, signal);
  } catch {
    /* 이미 종료됨 */
  }
}

export function killTree(child) {
  if (!isAlive(child)) return;
  if (isWin) {
    const k = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    k.on("error", () => child.kill());
    return;
  }
  // 임시 파일을 스스로 정리할 시간을 준 뒤, 그래도 남아 있으면 강제 종료
  signalGroup(child, "SIGTERM");
  setTimeout(() => isAlive(child) && signalGroup(child, "SIGKILL"), 3000).unref();
}

// 앱 종료용: 곧바로 process.exit 하므로 동기적으로 모두 끝낸다
export function killAll() {
  for (const child of live) {
    if (!isAlive(child)) continue;
    if (isWin) {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 4000,
      });
    } else signalGroup(child, "SIGTERM");
  }
}

export function attachLineReader(stream, onLine) {
  let buf = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buf += chunk;
    const parts = buf.split(/[\r\n]/);
    buf = parts.pop();
    for (const line of parts) if (line.trim()) onLine(line.trim());
  });
  stream.on("end", () => {
    if (buf.trim()) onLine(buf.trim());
  });
}

// 끝날 때까지 기다려 표준 출력을 돌려준다 (실패하면 마지막 오류 줄로 reject)
export function runTool(cmd, args, { env, onLine, onSpawn } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnTool(cmd, args, env);
    if (onSpawn) onSpawn(child);
    let out = "";
    let err = "";
    if (onLine) attachLineReader(child.stdout, onLine);
    else child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
    child.stderr.setEncoding("utf8").on("data", (d) => {
      err += d;
      if (err.length > 20000) err = err.slice(-10000);
    });
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve(out)
        : reject(new Error(err.trim().split("\n").pop() || `exit ${code}`))
    );
  });
}
