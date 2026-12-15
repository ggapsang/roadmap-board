// 스모크 단계 'mcp' — Claude 연결(docs/BRANCH.md §11). 앱 안 서버에 파이프로 붙어(다리와 같은 길) 초기화·도구 목록·보드 읽기를 하고,
// 브랜치를 만들어 apply_changes로 제목을 고친다(메인은 그대로, 브랜치에 Claude 커밋). 도구 막대 MCP 팝오버: 모드 바꾸기(읽기만이면 쓰기 거절)·
// 공개 범위(숨긴 보드는 목록에서 빠짐)·연결 설정 복사 문구. 고친 설정은 단계 안에서 원복한다(모드 설정 파일은 스모크 전용 임시 파일).
import net from 'node:net';
import { pipePath } from '../../mcp/server.js';

const js = (t, code) => t.webContents.executeJavaScript(`(async () => { ${code} })()`);

function client(pipe) {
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

export default {
  name: 'mcp',
  areas: ['mcp'],
  async run({ target, resolveDbPath }) {
    const o = {};
    const pre = await js(target, `
      const r = window.__roadmap; await r.store.flush();
      const A = r.store.items.find((it) => !it.parent && it.ty === 'bar');
      return { pid: r.adapter.projectId, id: A.id, ti: A.ti, mode: (await window.roadmapDB.mcp.state()).mode };`);
    await js(target, `await window.roadmapDB.mcp.setMode('branch'); return true;`);
    const c = await client(pipePath(resolveDbPath()));
    const init = await c.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } });
    o.init = init.result?.serverInfo?.name === 'wolfpack' && init.result.instructions.includes('브랜치');
    const tools = (await c.rpc('tools/list', {})).result.tools.map((t) => t.name);
    o.tools = ['list_boards', 'read_board', 'apply_changes', 'create_branch', 'cell_lineage'].every((n) => tools.includes(n));
    const boards = await c.call('list_boards', {});
    o.listed = boards.v.some((b) => b.id === pre.pid);
    const doc = await c.call('read_board', { board_id: pre.pid });
    o.read = doc.v.items?.some((it) => it.id === pre.id);
    // 연결 표시
    o.linked = await js(target, `for (let i = 0; i < 40 && !document.getElementById('mcpDot').classList.contains('linked'); i++) await new Promise((r) => setTimeout(r, 50));
      return document.getElementById('mcpDot').classList.contains('linked');`);
    // 브랜치에 쓰기 — 메인은 그대로
    const br = await c.call('create_branch', { name: 'MCP 스모크', board_ids: [pre.pid], instruction: '제목 끝에 표시를 붙여 줘' });
    const direct = await c.call('apply_changes', { instruction: 'x', reason: 'y', changes: [{ op: 'update_event', id: pre.id, set: { ti: 'x' } }] });
    o.directRefused = direct.err;
    const ap = await c.call('apply_changes', { branch_id: br.v.id, instruction: '제목 끝에 표시를 붙여 줘', reason: '스모크', changes: [{ op: 'update_event', id: pre.id, set: { ti: pre.ti + ' (Claude)' } }] });
    o.applied = !ap.err && ap.v.cells === 1;
    const inBranch = await c.call('read_board', { board_id: pre.pid, branch_id: br.v.id });
    o.branchHas = inBranch.v.items.find((it) => it.id === pre.id)?.ti === pre.ti + ' (Claude)';
    const mainDoc = await c.call('read_board', { board_id: pre.pid });
    o.mainSame = mainDoc.v.items.find((it) => it.id === pre.id)?.ti === pre.ti;
    const commits = await c.call('list_commits', { branch_id: br.v.id, author: 'claude' });
    o.commit = commits.v[0]?.instruction === '제목 끝에 표시를 붙여 줘' && commits.v[0]?.reason === '스모크';
    // 팝오버 — 읽기만으로 바꾸면 쓰기 거절, 공개 범위에서 숨기면 목록에서 빠짐, 연결 설정 문구
    const ui = await js(target, `
      document.getElementById('btnMcp').click();
      for (let i = 0; i < 40 && !document.querySelector('#mcpBoards label'); i++) await new Promise((r) => setTimeout(r, 50));
      const out = { open: !document.getElementById('mcpPop').hidden, pressed: document.querySelector('#mcpMode [aria-pressed=true]')?.dataset.mode };
      document.querySelector('#mcpMode [data-mode=read]').click();
      for (let i = 0; i < 40 && (await window.roadmapDB.mcp.state()).mode !== 'read'; i++) await new Promise((r) => setTimeout(r, 50));
      out.read = document.querySelector('#mcpMode [aria-pressed=true]')?.dataset.mode === 'read';
      document.getElementById('mcpPublicToggle').click();
      const boards = await window.roadmapDB.mcp.boards();
      const i = boards.findIndex((b) => b.id === ${pre.pid});
      const cb = document.querySelectorAll('#mcpBoards input')[i];
      cb.checked = false; cb.dispatchEvent(new Event('change'));
      await new Promise((r) => setTimeout(r, 200));
      out.sum = document.getElementById('mcpPublicSum').textContent;
      out.desktop = await window.roadmapDB.mcp.config('desktop', false);
      out.code = await window.roadmapDB.mcp.config('code', false);
      return out;`);
    o.popover = ui.open && ui.pressed === 'branch' && ui.read && ui.sum.includes('숨김');
    const ro = await c.call('apply_changes', { branch_id: br.v.id, instruction: 'x', reason: 'y', changes: [{ op: 'update_event', id: pre.id, set: { ti: 'y' } }] });
    o.readRefused = ro.err && String(ro.v).includes('읽기만');
    const hid = await c.call('list_boards', {});
    o.hidden = !hid.v.some((b) => b.id === pre.pid);
    const hidRead = await c.call('read_board', { board_id: pre.pid });
    o.hiddenRead = hidRead.err;
    const cfg = JSON.parse(ui.desktop);
    o.config = cfg.mcpServers?.wolfpack?.args?.some((a) => a.endsWith('bridge.cjs')) && cfg.mcpServers.wolfpack.env?.ELECTRON_RUN_AS_NODE === '1' && ui.code.startsWith('claude mcp add wolfpack');
    c.close();
    // 원복 — 공개·모드, 만든 브랜치는 닫기
    await js(target, `
      await window.roadmapDB.mcp.setPublic(${pre.pid}, true);
      await window.roadmapDB.mcp.setMode(${JSON.stringify(pre.mode)});
      await window.roadmapDB.branch.close(${br.v.id});
      document.body.click();
      return true;`);
    return o;
  },
  check: (o) => Object.values(o).every(Boolean),
};
