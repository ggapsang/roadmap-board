/**
 * MCP 다리 — Claude(데스크톱 앱·Claude Code)가 stdio 서버로 띄운다(docs/BRANCH.md §11). Node만 있으면 돈다.
 *   node bridge.cjs                                   Claude 확장(WOLFPACK.mcpb) — %APPDATA%/wolfpack/mcp-launch.json(앱이 켤 때마다 적음)에서
 *                                                     파이프를 읽는다. 설정이 없다.
 *   WOLFPACK.exe bridge.cjs --pipe <파이프>            연결 설정 복사(ELECTRON_RUN_AS_NODE=1) — 파이프를 직접 준다. 옛 설정의 '-- <명령…>'은 무시한다.
 *
 * **다리는 앱을 띄우지 않는다(2026-12-16 사용자 — FLET처럼).** 앱은 사용자가 켠 것 하나뿐이다 — 다리가 트레이에 몰래 띄운 앱은 사용자가 켠 적도,
 * 끌 줄도 모르는 앱이 되고, 사용자가 새로 켠 앱은 그 옛 앱에 밀려 사라졌다.
 * - Claude와의 세션은 다리가 쥔다: initialize·ping은 다리가 답하고, 앱이 켜져 있으면 나머지를 앱으로 넘긴다.
 * - 앱이 꺼져 있으면 도구 목록은 앱이 마지막에 적어 둔 것(mcp-launch.json server.tools)으로, 도구 호출은 '앱이 꺼져 있습니다'로 답한다.
 * - 앱이 켜지면(또는 다시 켜지면) 스스로 다시 붙는다 — 앱 쪽 세션에 initialize를 다시 보내고 Claude에 도구 목록이 바뀌었다고 알린다.
 *   그래서 앱을 껐다 켜도 Claude를 다시 켤 필요가 없다.
 * stdout은 프로토콜 전용 — 로그는 stderr로.
 */
'use strict';
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');

const log = (...a) => process.stderr.write(`[wolfpack-mcp] ${a.join(' ')}\n`);
const argv = process.argv.slice(2);
const argPipe = argv.indexOf('--pipe') >= 0 ? argv[argv.indexOf('--pipe') + 1] : null;
const INFO = path.join(process.env.APPDATA || '', 'wolfpack', 'mcp-launch.json');
const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];
const OFF = 'WOLFPACK 앱이 꺼져 있습니다. 사용자에게 WOLFPACK을 켜 달라고 하세요(켜지면 자동으로 다시 연결됩니다).';
const MINE = 'wolfpack-bridge-';

/** 앱이 마지막에 적어 둔 실행 정보 — 파이프·서버 정보·도구 목록. 없으면 빈 것 */
function info() {
  try { return JSON.parse(fs.readFileSync(INFO, 'utf8')); } catch { return {}; }
}

const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const reply = (id, result) => { if (id !== undefined && id !== null) out({ jsonrpc: '2.0', id, result }); };
/** 앱이 꺼져 있을 때의 답 — 도구 목록은 마지막에 적어 둔 것, 도구 호출은 '꺼져 있음' */
function offline(id, method) {
  if (id === undefined || id === null) return;
  if (method === 'tools/list') reply(id, { tools: info().server?.tools ?? [] });
  else if (method === 'tools/call') reply(id, { content: [{ type: 'text', text: OFF }], isError: true });
  else out({ jsonrpc: '2.0', id, error: { code: -32000, message: OFF } });
}

let clientInit = null;        // Claude가 보낸 initialize params — 앱에 다시 붙을 때 그대로 쓴다
let clientReady = false;      // Claude가 notifications/initialized를 보냈나
let up = null;                // 앱 쪽 소켓(붙어 있고 initialize까지 끝나면 ready)
let ready = false;
let seq = 0;
const pending = new Map();    // 앱으로 넘긴 Claude 요청 id → method (앱이 꺼지면 대신 답한다)

// ── Claude 쪽 ─────────────────────────────────────────────────────

let inBuf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  inBuf += d;
  let i;
  while ((i = inBuf.indexOf('\n')) >= 0) {
    const line = inBuf.slice(0, i).trim();
    inBuf = inBuf.slice(i + 1);
    if (!line) continue;
    let m;
    try { m = JSON.parse(line); } catch { out({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); continue; }
    for (const x of Array.isArray(m) ? m : [m]) fromClient(x);
  }
});
process.stdin.on('end', () => { try { up?.end(); } catch { /* 이미 닫힘 */ } process.exit(0); });

function fromClient(m) {
  const { id, method, params } = m ?? {};
  if (!method) { if (ready) send(m); return; }       // 응답 — 앱이 요청한 것이면 넘긴다
  if (method === 'initialize') {
    clientInit = params ?? {};
    const i = info();
    const v = SUPPORTED.includes(params?.protocolVersion) ? params.protocolVersion : SUPPORTED[0];
    reply(id, {
      protocolVersion: v, capabilities: { tools: { listChanged: true } },
      serverInfo: i.server?.serverInfo ?? { name: 'wolfpack', title: 'WOLFPACK', version: i.version ?? '' },
      instructions: i.server?.instructions ?? '',
    });
    if (ready) handshake();                            // 이미 앱에 붙어 있으면 앱 쪽 세션도 Claude 정보로 다시
    return;
  }
  if (method === 'notifications/initialized') { clientReady = true; return; }
  if (method === 'ping') { reply(id, {}); return; }
  if (!ready) { if (!method.startsWith('notifications/')) offline(id, method); return; }
  if (id !== undefined && id !== null) pending.set(id, method);
  send(m);
}

// ── 앱 쪽 ─────────────────────────────────────────────────────────

const send = (o) => { if (up && !up.destroyed) up.write(JSON.stringify(o) + '\n'); };

/** 앱 쪽 세션 시작 — Claude가 보낸 initialize로(없으면 기본값) */
function handshake() {
  send({ jsonrpc: '2.0', id: `${MINE}${++seq}`, method: 'initialize',
    params: clientInit ?? { protocolVersion: SUPPORTED[0], capabilities: {}, clientInfo: { name: 'Claude', version: '' } } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
}

function connect() {
  const pipe = argPipe ?? info().pipe;
  if (!pipe) { setTimeout(connect, 2000); return; }
  const sock = net.connect(pipe);
  let buf = '';
  sock.setEncoding('utf8');
  sock.once('connect', () => { up = sock; handshake(); });
  sock.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      if (typeof m.id === 'string' && m.id.startsWith(MINE)) {        // 다리가 보낸 initialize의 답
        if (!ready) {
          ready = true;
          log('앱에 연결했습니다');
          if (clientReady) out({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
        }
        continue;
      }
      if (m.id !== undefined) pending.delete(m.id);
      out(m);
    }
  });
  sock.on('error', () => {});
  sock.on('close', () => {
    const was = ready;
    if (up === sock) { up = null; ready = false; }
    for (const [id, method] of pending) offline(id, method);
    pending.clear();
    if (was) log('앱이 꺼졌습니다 — 다시 켜지면 붙습니다');
    setTimeout(connect, 2000);
  });
}
connect();
