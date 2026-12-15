/**
 * MCP 다리 — Claude(데스크톱 앱·Claude Code)가 stdio 서버로 띄운다(docs/BRANCH.md §11).
 *   WOLFPACK.exe <이 파일> --pipe <파이프> -- <앱을 띄울 명령…>     (환경 ELECTRON_RUN_AS_NODE=1 — Node로 돈다, 창·GPU 없음)
 * stdin/stdout을 떠 있는 앱의 이름 있는 파이프로 그대로 넘긴다. 앱이 꺼져 있으면 '--' 뒤 명령으로(트레이에 숨겨) 띄우고 파이프가 열릴
 * 때까지 기다린다. stdout은 프로토콜 전용 — 로그는 stderr로. 연결 설정은 앱이 만들어 준다(도구 막대 MCP › 연결 설정 복사).
 */
'use strict';
const net = require('node:net');
const { spawn } = require('node:child_process');

const argv = process.argv.slice(2);
const pipe = argv[argv.indexOf('--pipe') + 1];
const sep = argv.indexOf('--');
const launch = sep >= 0 ? argv.slice(sep + 1) : [];
const log = (...a) => process.stderr.write(`[wolfpack-mcp] ${a.join(' ')}\n`);

if (!pipe || argv.indexOf('--pipe') < 0) { log('--pipe가 없습니다'); process.exit(2); }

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
    if (!launched && launch.length) {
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
