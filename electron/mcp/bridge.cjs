/**
 * MCP 다리 — Claude(데스크톱 앱·Claude Code)가 stdio 서버로 띄운다(docs/BRANCH.md §11). Node만 있으면 돈다.
 *   node bridge.cjs                                   Claude 확장(WOLFPACK.mcpb) — %APPDATA%/wolfpack/mcp-launch.json(앱이 켤 때마다 적음)에서
 *                                                     파이프와 앱을 띄울 명령을 읽는다. 설정이 없다.
 *   WOLFPACK.exe bridge.cjs --pipe <파이프> -- <명령…>  연결 설정 복사(ELECTRON_RUN_AS_NODE=1) — 파이프·명령을 직접 준다.
 * stdin/stdout을 떠 있는 앱의 이름 있는 파이프로 그대로 넘긴다. 앱이 꺼져 있으면 그 명령으로(트레이에 숨겨) 띄우고 파이프가 열릴
 * 때까지 기다린다. stdout은 프로토콜 전용 — 로그는 stderr로.
 */
'use strict';
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const log = (...a) => process.stderr.write(`[wolfpack-mcp] ${a.join(' ')}\n`);
const argv = process.argv.slice(2);
let pipe = argv.indexOf('--pipe') >= 0 ? argv[argv.indexOf('--pipe') + 1] : null;
const sep = argv.indexOf('--');
let launch = sep >= 0 ? argv.slice(sep + 1) : [];

if (!pipe) {
  const info = path.join(process.env.APPDATA || '', 'wolfpack', 'mcp-launch.json');
  try {
    const j = JSON.parse(fs.readFileSync(info, 'utf8'));
    pipe = j.pipe;
    launch = [j.command, ...(j.args || [])];
  } catch {
    log(`WOLFPACK 실행 정보가 없습니다(${info}) — WOLFPACK을 한 번 켜 주세요`);
    process.exit(1);
  }
}

let launched = false;
const started = Date.now();
function connect() {
  const sock = net.connect(pipe);
  sock.once('connect', () => {
    log('앱에 연결했습니다');
    process.stdin.pipe(sock);
    sock.pipe(process.stdout);
    sock.on('close', () => process.exit(0));
    sock.on('error', () => process.exit(1));
    process.stdin.on('end', () => sock.end());
  });
  sock.once('error', (err) => {
    if (!launched && launch.length && launch[0]) {
      launched = true;
      log('앱이 꺼져 있어 띄웁니다');
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      try { spawn(launch[0], launch.slice(1), { detached: true, stdio: 'ignore', env }).unref(); } catch (e) { log('앱을 띄우지 못했습니다:', e.message); process.exit(1); }
    }
    if (Date.now() - started > 30000) { log('앱의 MCP 서버에 닿지 못했습니다:', err.message); process.exit(1); }
    setTimeout(connect, 500);
  });
}
connect();
