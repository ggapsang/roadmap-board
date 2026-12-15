// 스모크 단계 'branch' — 브랜치(docs/BRANCH.md §6·§7). 메인 ▾ → 새 브랜치(범위: 이 보드) → 창이 브랜치로 다시 열린다(탭 줄 '⎇ 이름') →
// 브랜치에서 제목을 고친다(메인은 그대로) → 메인 ▾ → '메인에 합치기…' 화면에서 합치기 → 메인으로 돌아오면 고친 제목·합치기 기록 →
// 합치기 기록을 되돌리면 원래 제목. 창을 다시 부르므로 이 단계는 맨 끝에 두고, 끝나면 메인에서 그 보드를 다시 연 상태로 남긴다.
const js = (t, code) => t.webContents.executeJavaScript(`(async () => { ${code} })()`);
async function waitFor(t, cond, ms = 8000) {
  for (let i = 0; i < ms / 100; i++) {
    try { if (await js(t, `return !!(${cond})`)) return true; } catch { /* 다시 불러오는 중 */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

export default {
  name: 'branch',
  areas: ['history'],
  async run({ target }) {
    const o = {};
    const pre = await js(target, `
      const r = window.__roadmap;
      await r.store.flush();
      const pid = r.adapter.projectId;
      const A = r.store.items.find((it) => !it.parent && it.ty === 'bar');
      return { pid, id: A.id, ti: A.ti, lead: document.querySelector('#tabbar .store-btn')?.textContent ?? '' };`);
    o.lead = pre.lead.includes('메인');
    // 메인 ▾ → 새 브랜치… → 만들고 열기
    await js(target, `
      document.querySelector('#tabbar .store-btn').click();
      for (let i = 0; i < 40 && !document.querySelector('.store-pop:not([hidden]) button'); i++) await new Promise((r) => setTimeout(r, 50));
      [...document.querySelectorAll('.store-pop button')].find((b) => b.textContent === '새 브랜치…').click();
      for (let i = 0; i < 40 && !document.querySelector('.dlg .br-form'); i++) await new Promise((r) => setTimeout(r, 50));
      document.querySelector('.dlg .br-form input[type=text]').value = '스모크 브랜치';
      [...document.querySelectorAll('.dlg-actions button')].find((b) => b.textContent === '만들고 열기').click();
      return true;`);
    o.entered = await waitFor(target, `window.__roadmap?.branchUi?.current?.name === '스모크 브랜치' && window.__roadmap.adapter.projectId === ${pre.pid} && window.__roadmap.store.item(${JSON.stringify(pre.id)})`);
    const inside = await js(target, `
      const r = window.__roadmap;
      const b = r.branchUi.current;
      const out = { inBranch: document.body.classList.contains('in-branch'), lead: document.querySelector('#tabbar .store-btn')?.textContent.includes('스모크 브랜치'),
        scope: JSON.stringify(b.scope) === JSON.stringify([${pre.pid}]), host: document.getElementById('btnHost').hidden };
      r.store.commit('스모크 브랜치 편집', (d) => { d.items.find((x) => x.id === ${JSON.stringify(pre.id)}).ti = ${JSON.stringify(pre.ti)} + ' (브랜치)'; });
      await r.store.flush();
      const plan = await window.roadmapDB.branch.mergePlan(b.id, null);
      out.plan = plan.groups.some((g) => g.items.some((x) => x.tbl === 'event' && x.col === 'title' && x.state === 'ok'));
      out.bid = b.id;
      // 메인 ▾ → 메인에 합치기… → 합치기
      document.querySelector('#tabbar .store-btn').click();
      for (let i = 0; i < 40 && !document.querySelector('.store-pop:not([hidden]) button'); i++) await new Promise((r) => setTimeout(r, 50));
      [...document.querySelectorAll('.store-pop button')].find((x) => x.textContent === '메인에 합치기…').click();
      for (let i = 0; i < 60 && !document.querySelector('.dlg .mg-group'); i++) await new Promise((r) => setTimeout(r, 50));
      out.dialog = !!document.querySelector('.dlg .mg-group');
      [...document.querySelectorAll('.dlg-actions button')].find((x) => x.textContent === '합치기').click();
      for (let i = 0; i < 60; i++) { const s = await window.roadmapDB.branch.status(b.id); if (!s.ahead) { out.merged = true; break; } await new Promise((r) => setTimeout(r, 100)); }
      return out;`);
    Object.assign(o, inside);
    // 메인으로
    await js(target, `await window.__roadmap.branchUi.enter(null); return true;`);
    o.back = await waitFor(target, `window.__roadmap?.branchUi && !window.__roadmap.branchUi.current && window.__roadmap.adapter.projectId === ${pre.pid} && window.__roadmap.store.item(${JSON.stringify(pre.id)})`);
    const main = await js(target, `
      const r = window.__roadmap;
      const h = window.roadmapDB.history;
      const out = { title: r.store.item(${JSON.stringify(pre.id)}).ti === ${JSON.stringify(pre.ti)} + ' (브랜치)' };
      const list = await h.list({ limit: 5 });
      const m = list.find((c) => c.kind === 'merge');
      out.mergeCommit = !!m && m.detail?.branchId === ${o.bid ?? 'null'};
      const lin = await h.lineage('event', ${JSON.stringify(pre.id)}, 'title');
      out.lineage = lin.some((l) => l.commit.branchId === ${o.bid ?? 'null'}) && lin.some((l) => l.commit.kind === 'merge');
      // 합치기 되돌리기 → 원래 제목
      const rv = await h.revert(m.id, []);
      await r.historyUi.afterWide();
      for (let i = 0; i < 40 && r.store.item(${JSON.stringify(pre.id)}).ti !== ${JSON.stringify(pre.ti)}; i++) await new Promise((res) => setTimeout(res, 100));
      out.reverted = rv.applied >= 1 && r.store.item(${JSON.stringify(pre.id)}).ti === ${JSON.stringify(pre.ti)};
      await window.roadmapDB.branch.close(${o.bid ?? 'null'});
      out.closed = !(await window.roadmapDB.branch.list()).branches.some((b) => b.id === ${o.bid ?? 'null'});
      return out;`);
    Object.assign(o, main);
    console.log('[smoke] branch ' + JSON.stringify(o));
    return o;
  },
  check: (o) => !!o && o.lead && o.entered && o.inBranch && o.scope && o.host && o.plan && o.dialog && o.merged && o.back && o.title
    && o.mergeCommit && o.lineage && o.reverted && o.closed,
};
