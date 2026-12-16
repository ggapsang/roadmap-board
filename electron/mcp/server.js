/**
 * 앱 안의 MCP 서버 — docs/BRANCH.md §11. 다리(--mcp)가 이름 있는 파이프로 붙으면 소켓 하나 = 세션 하나.
 * 모드(이 PC 설정, userData/mcp.json): off 끔 · read 읽기만 · branch 브랜치에서 작업(기본) · direct 메인에 바로.
 * 파이프 이름은 DB 파일 경로로 정한다 — --db로 다른 DB를 연 앱끼리 섞이지 않게.
 */
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { McpSession } from './protocol.js';
import { makeTools, INSTRUCTIONS } from './tools.js';

export const MODES = ['off', 'read', 'branch', 'direct'];

export function pipePath(dbFile) {
  const h = crypto.createHash('sha1').update(path.resolve(dbFile).toLowerCase()).digest('hex').slice(0, 12);
  return process.platform === 'win32' ? `\\\\.\\pipe\\wolfpack-mcp-${h}` : path.join(os.tmpdir(), `wolfpack-mcp-${h}.sock`);
}

export class McpHost {
  /**
   * @param o {settingsFile, pipe, version, host (tools.js makeTools의 host — mode는 여기서 채운다), onState()}
   */
  constructor({ settingsFile, pipe, version, host, onState }) {
    Object.assign(this, { settingsFile, pipe, version, onState });
    this.sessions = new Set();
    this.settings = this.#load();
    this.tools = makeTools({ ...host, mode: () => this.settings.mode });
    this.server = null;
    this.error = null;
  }

  #load() {
    try {
      const s = JSON.parse(fs.readFileSync(this.settingsFile, 'utf8'));
      return { mode: MODES.includes(s.mode) ? s.mode : 'branch' };
    } catch { return { mode: 'branch' }; }
  }

  mode() { return this.settings.mode; }
  setMode(m) {
    if (!MODES.includes(m)) throw new Error(`모르는 모드: ${m}`);
    this.settings.mode = m;
    try { fs.mkdirSync(path.dirname(this.settingsFile), { recursive: true }); fs.writeFileSync(this.settingsFile, JSON.stringify(this.settings, null, 2)); } catch { /* 저장 못 해도 이번 실행엔 적용 */ }
    this.onState?.();
    return this.state();
  }

  state() {
    return {
      mode: this.settings.mode, running: !!this.server && !this.error, error: this.error, pipe: this.pipe,
      clients: [...this.sessions].filter((s) => s.client).map((s) => ({ name: s.clientName, version: s.client?.version ?? '', since: s.connectedAt.toISOString() })),
    };
  }

  /** 다리가 앱이 꺼져 있을 때 Claude에게 보여 줄 것(서버 정보·안내·도구 목록) — 앱이 켤 때 mcp-launch.json에 적는다 */
  manifest() {
    return { serverInfo: { name: 'wolfpack', title: 'WOLFPACK', version: this.version }, instructions: INSTRUCTIONS, tools: this.tools.list() };
  }

  start() {
    if (process.platform !== 'win32') { try { fs.rmSync(this.pipe, { force: true }); } catch { /* 없음 */ } }
    this.server = net.createServer((sock) => {
      const s = new McpSession(sock, {
        serverInfo: { name: 'wolfpack', title: 'WOLFPACK', version: this.version },
        instructions: INSTRUCTIONS,
        tools: () => this.tools.list(),
        call: (name, args, session) => this.tools.call(name, args, session),
        onChange: (kind, session) => {
          if (kind === 'close') this.sessions.delete(session);
          this.onState?.();
        },
      });
      this.sessions.add(s);
    });
    this.server.on('error', (err) => { this.error = err.message; console.error('[mcp] 서버:', err.message); this.onState?.(); });
    this.server.listen(this.pipe, () => { this.error = null; console.log('[mcp] 파이프:', this.pipe); this.onState?.(); });
  }

  stop() {
    for (const s of this.sessions) { try { s.sock.destroy(); } catch { /* 이미 닫힘 */ } }
    try { this.server?.close(); } catch { /* 이미 닫힘 */ }
  }
}

/**
 * 연결 설정 — Claude Desktop(claude_desktop_config.json의 mcpServers)과 Claude Code(`claude mcp add`)는 형식이 다르다.
 * @param o {command, args}
 */
export function connectionConfig(kind, { command, args, env }) {
  if (kind === 'desktop') {
    return JSON.stringify({ mcpServers: { wolfpack: { command, args, env } } }, null, 2);
  }
  const q = (s) => (/[\s"\\]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s);
  const envs = Object.entries(env ?? {}).map(([k, v]) => `-e ${k}=${v}`).join(' ');
  return `claude mcp add wolfpack ${envs} -- ${[command, ...args].map(q).join(' ')}`;
}
