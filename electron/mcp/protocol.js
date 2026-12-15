/**
 * MCP(Model Context Protocol) 세션 — JSON-RPC 2.0, 줄마다 메시지 하나(stdio 전송과 같은 틀). docs/BRANCH.md §11.
 * 다리(--mcp)가 Claude의 stdio를 이름 있는 파이프로 그대로 넘기므로 앱 쪽은 소켓 하나 = 세션 하나다.
 * 쓰는 것: initialize · notifications/initialized · ping · tools/list · tools/call. SDK 없이 — 프로토콜이 작고, 의존성을 늘리지 않는다.
 */
const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];

export class McpSession {
  /**
   * @param sock net.Socket
   * @param o {serverInfo, instructions, tools: () => def[], call: (name, args, session) => Promise<any>, onChange}
   */
  constructor(sock, o) {
    Object.assign(this, o);
    this.sock = sock;
    this.client = null;            // {name, version}
    this.connectedAt = new Date();
    this.buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (d) => this.#data(d));
    sock.on('error', () => {});
    sock.on('close', () => this.onChange?.('close', this));
  }

  get clientName() { return this.client?.name ?? 'Claude'; }

  #data(d) {
    this.buf += d;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { this.#send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); continue; }
      for (const m of Array.isArray(msg) ? msg : [msg]) this.#handle(m);
    }
  }

  #send(o) { if (!this.sock.destroyed) this.sock.write(JSON.stringify(o) + '\n'); }
  #reply(id, result) { if (id !== undefined && id !== null) this.#send({ jsonrpc: '2.0', id, result }); }
  #error(id, code, message) { if (id !== undefined && id !== null) this.#send({ jsonrpc: '2.0', id, error: { code, message } }); }

  async #handle(m) {
    const { id, method, params } = m ?? {};
    if (!method) return;                                   // 응답(우리가 요청한 것 없음) — 무시
    try {
      switch (method) {
        case 'initialize': {
          this.client = params?.clientInfo ?? null;
          const v = SUPPORTED.includes(params?.protocolVersion) ? params.protocolVersion : SUPPORTED[0];
          this.#reply(id, { protocolVersion: v, capabilities: { tools: { listChanged: false } }, serverInfo: this.serverInfo, instructions: this.instructions });
          this.onChange?.('open', this);
          return;
        }
        case 'notifications/initialized':
        case 'notifications/cancelled':
          return;
        case 'ping':
          this.#reply(id, {});
          return;
        case 'tools/list':
          this.#reply(id, { tools: this.tools() });
          return;
        case 'tools/call': {
          try {
            const out = await this.call(params?.name, params?.arguments ?? {}, this);
            const text = typeof out === 'string' ? out : JSON.stringify(out, null, 1);
            this.#reply(id, { content: [{ type: 'text', text }], isError: false });
          } catch (err) {
            this.#reply(id, { content: [{ type: 'text', text: `오류: ${err?.message ?? err}` }], isError: true });
          }
          return;
        }
        default:
          if (method.startsWith('notifications/')) return;
          this.#error(id, -32601, `Method not found: ${method}`);
      }
    } catch (err) {
      this.#error(id, -32603, err?.message ?? String(err));
    }
  }
}
