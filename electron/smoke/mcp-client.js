// 스모크용 MCP 클라이언트 — 다리와 같은 길(이름 있는 파이프, 줄 단위 JSON-RPC)
import net from 'node:net';

export function mcpClient(pipe) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(pipe);
    let buf = '', id = 0;
    const waiters = new Map();
    sock.setEncoding('utf8');
    sock.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
        waiters.get(m.id)?.(m); waiters.delete(m.id);
      }
    });
    sock.once('error', reject);
    sock.once('connect', () => {
      const rpc = (method, params) => new Promise((res) => { const n = ++id; waiters.set(n, res); sock.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n'); });
      const call = async (name, args) => {
        const r = await rpc('tools/call', { name, arguments: args });
        const t = r.result?.content?.[0]?.text ?? '';
        let v = t; try { v = JSON.parse(t); } catch { /* 글 */ }
        return { err: !!r.result?.isError, v };
      };
      resolve({ rpc, call, close: () => sock.end() });
    });
  });
}
