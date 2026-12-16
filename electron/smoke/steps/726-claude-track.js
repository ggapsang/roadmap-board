// 스모크 단계 'claude-track' — Claude 작업 추적(docs/BRANCH.md §9·§14 4단계 기준). Claude가 MCP로 브랜치에 제목을 고치고 → 사용자가 메인에 합치면
// → 변경 이력 Claude 거르개에 '브랜치에서 합침' 기록이 보이고(살아 있음 1·칸 계보) → 그 Claude 기록 하나만 되돌리면 제목이 돌아오고
// track_claude_work가 '되돌림'으로 본다. 끝나면 모드·브랜치를 원복한다(제목은 되돌리기로 이미 원래대로).
import { pipePath } from '../../mcp/server.js';
import { mcpClient } from '../mcp-client.js';

const js = (t, code) => t.webContents.executeJavaScript(`(async () => { ${code} })()`);
const until = async (t, cond, ms = 8000) => {
  for (let i = 0; i < ms / 100; i++) { try { if (await js(t, `return !!(${cond})`)) return true; } catch { /* 다시 그리는 중 */ } await new Promise((r) => setTimeout(r, 100)); }
  return false;
};

export default {
  name: 'claude-track',
  areas: ['mcp', 'history'],
  async run({ target, resolveDbPath }) {
    const o = {};
    const pre = await js(target, `
      const r = window.__roadmap; await r.store.flush();
      const A = r.store.items.find((it) => !it.parent && it.ty === 'bar');
      return { pid: r.adapter.projectId, id: A.id, ti: A.ti, mode: (await window.roadmapDB.mcp.state()).mode };`);
    await js(target, `await window.roadmapDB.mcp.setMode('branch'); return true;`);
    const c = await mcpClient(pipePath(resolveDbPath()));
    await c.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } });
    const br = await c.call('create_branch', { name: '추적 스모크', board_ids: [pre.pid], instruction: '이름에 (C)를 붙여' });
    const T2 = pre.ti + ' (C)';
    const ap = await c.call('apply_changes', { branch_id: br.v.id, instruction: '이름에 (C)를 붙여', reason: '추적 시험', message: '이름 바꿈', changes: [{ op: 'update_event', id: pre.id, set: { ti: T2 } }] });
    o.applied = !ap.err;
    // 합치기 전 — 메인 창 변경 이력 맨 위에 '아직 합치지 않은 브랜치'(지시·Claude 기록·바뀐 칸·합치기 단추). 전체·Claude 거르개 둘 다
    const pend = async (who) => js(target, `
      const h = window.__roadmap.historyUi;
      h.filter.who = ${JSON.stringify(who)}; h.openPanel(); await h.render();
      const box = [...document.querySelectorAll('#hList .hc-open')].find((x) => x.textContent.includes('추적 스모크'));
      const out = { box: !!box };
      if (!box) { h.filter.who = ''; return out; }
      out.ahead = box.querySelector('.hc-open-head .hc-meta')?.textContent ?? '';
      out.merge = [...box.querySelectorAll('.hc-actions button')].some((x) => x.textContent.startsWith('메인에 합치기'));
      const row = box.querySelector('.hc .hc-row');
      row?.click();
      for (let i = 0; i < 40 && !box.querySelector('.hc-body .hc-ch'); i++) await new Promise((r) => setTimeout(r, 50));
      out.cells = box.querySelectorAll('.hc-body .hc-ch').length;
      out.quote = box.querySelector('.hc-quote')?.textContent ?? '';
      h.filter.who = '';
      return out;`);
    for (const who of ['', 'claude']) {
      const p = await pend(who);
      o[`pending${who || 'All'}`] = p.box && /1칸/.test(p.ahead) && p.merge && p.cells >= 1 && p.quote.includes('(C)를 붙여');
      if (!o[`pending${who || 'All'}`]) console.log('[claude-track] pending', who, JSON.stringify(p));
    }
    // 사용자가 메인에 합친다 — 합치기·되돌리기를 부른 창은 스스로 다시 읽는다(화면에서는 afterWide)
    const m = await js(target, `const m = await window.roadmapDB.branch.merge(${br.v.id}, {}); await window.__roadmap.historyUi.afterWide(); return m;`);
    o.merged = !!m.commit;
    o.pendingGone = await until(target, `(await window.__roadmap.historyUi.render(), ![...document.querySelectorAll('#hList .hc-open')].some((x) => x.textContent.includes('추적 스모크')))`);
    o.mainTitle = await until(target, `window.__roadmap.store.item(${JSON.stringify(pre.id)})?.ti === ${JSON.stringify(T2)}`);
    // 변경 이력 — Claude 거르개
    const ui = await js(target, `
      const h = window.__roadmap.historyUi;
      h.filter.who = 'claude'; h.openPanel();
      for (let i = 0; i < 40 && !document.querySelector('#hList .hc.from-branch'); i++) await new Promise((r) => setTimeout(r, 50));
      const node = document.querySelector('#hList .hc.from-branch');
      const out = { row: !!node };
      if (!node) return out;
      node.querySelector('.hc-row').click();
      for (let i = 0; i < 40 && !node.querySelector('.hc-survive'); i++) await new Promise((r) => setTimeout(r, 50));
      out.alive = node.querySelector('.hc-survive .alive')?.textContent ?? '';
      out.quote = node.querySelector('.hc-quote')?.textContent ?? '';
      node.querySelector('.hc-lin')?.click();
      for (let i = 0; i < 40 && !node.querySelector('.hc-lineage .hl-row'); i++) await new Promise((r) => setTimeout(r, 50));
      out.lineage = node.querySelectorAll('.hc-lineage .hl-row').length;
      h.filter.who = '';
      return out;`);
    o.ui = ui.row && ui.alive === '살아 있음 1' && ui.quote.includes('(C)를 붙여') && ui.lineage >= 1;
    const tw1 = await c.call('track_claude_work', { limit: 1 });
    o.trackAlive = tw1.v[0]?.alive === 1;
    // 그 Claude 기록 하나만 되돌리기
    const cid = tw1.v[0]?.commit?.id;
    await js(target, `await window.roadmapDB.history.revert(${cid}, []); await window.__roadmap.historyUi.afterWide(); return true;`);
    o.reverted = await until(target, `window.__roadmap.store.item(${JSON.stringify(pre.id)})?.ti === ${JSON.stringify(pre.ti)}`);
    const tw2 = await c.call('track_claude_work', { limit: 1 });
    o.trackReverted = tw2.v[0]?.reverted === 1;
    c.close();
    await js(target, `
      await window.roadmapDB.mcp.setMode(${JSON.stringify(pre.mode)});
      await window.roadmapDB.branch.close(${br.v.id});
      return true;`);
    return o;
  },
  check: (o) => Object.values(o).every(Boolean),
};
