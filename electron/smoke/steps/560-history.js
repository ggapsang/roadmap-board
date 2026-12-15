// 스모크 단계 'history' — 변경 기록(커밋, docs/BRANCH.md). 저장은 실시간이고 기록은 지점에서만.
// 고치면 '변경 기록' 단추에 바뀐 칸 수 → 팝오버에서 한 줄 메시지로 '변경 기록 저장' → 변경 이력 패널에 그 기록 → 펼쳐 '이 기록 되돌리기'
// (그 뒤 같은 칸을 고쳤으면 충돌 — 지금 값 유지가 기본) → 되돌리기도 새 기록 → '이 시점으로'로 처음 상태. 보드는 늘 DB를 다시 읽는다.
export default {
  name: 'history',
  areas: ['history'],
  async run({ target }) {
    return target.webContents.executeJavaScript(`(async () => {
      const r = window.__roadmap;
      const api = window.roadmapDB.history;
      const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
      const until = async (f, ms = 4000) => { for (let t = 0; t < ms; t += 50) { if (await f()) return true; await sleep(50); } return false; };
      const o = {};
      const ui = r.historyUi;
      o.button = !!ui && !document.getElementById('recWrap').hidden;
      // 시작점 — 앞 단계들이 남긴 것까지 기록해 둔다(이 단계의 '이 시점으로' 목표)
      await r.store.flush();
      const base = (await api.commit('스모크 시작점')) ?? (await api.list({ limit: 1 }))[0];
      await ui.afterWide();                             // DB에서 다시 읽은 문서가 기준 — 앞 단계가 화면에만 남긴 모양(정규화 전)과 견주지 않게
      const orig = r.store.toJSON(0);
      const A = r.store.items.find((it) => !it.parent && it.ty === 'bar');
      const B = r.store.items.find((it) => !it.parent && it.ty === 'bar' && it.id !== A.id);
      const T = A.ti;                                   // 문자열로 — A는 살아 있는 문서 객체라 고치면 같이 바뀐다
      // ── 고치면 바뀐 칸 수
      r.store.commit('스모크 제목', (d) => { d.items.find((x) => x.id === A.id).ti = T + ' (기록)'; d.items.find((x) => x.id === B.id).st = 'late'; });
      await r.store.flush();
      await ui.refreshCount();
      o.count = Number(document.getElementById('recCount').textContent) >= 2 && !document.getElementById('recCount').hidden;
      // ── 팝오버 → 메시지 → 변경 기록 저장
      document.getElementById('btnRecord').click();
      o.popList = await until(() => document.getElementById('recList').textContent.includes('(기록)'));
      document.getElementById('recMsg').value = '스모크 기록';
      document.getElementById('recSave').click();
      o.saved = await until(async () => (await api.list({ limit: 1 }))[0]?.message === '스모크 기록');
      const c1 = (await api.list({ limit: 1 }))[0];
      o.c1 = c1?.kind === 'manual' && c1.changes >= 2 && c1.boards.includes(r.adapter.projectId);
      o.zero = (await api.pending()).count === 0;
      // ── 그 뒤 같은 칸(B 상태)을 또 고친다 → 되돌리기 충돌
      r.store.commit('스모크 덮어쓰기', (d) => { d.items.find((x) => x.id === B.id).st = 'hold'; });
      await r.store.flush();
      // ── 패널 → 펼쳐 되돌리기
      ui.openPanel();
      await until(() => document.querySelector('#hList .hc-msg')?.textContent === '스모크 기록');
      o.panel = document.querySelector('#hList .hc-msg')?.textContent === '스모크 기록';
      document.querySelector('#hList .hc-row').click();
      await until(() => [...document.querySelectorAll('#hList .hc-actions button')].some((b) => b.textContent === '이 기록 되돌리기'));
      [...document.querySelectorAll('#hList .hc-actions button')].find((b) => b.textContent === '이 기록 되돌리기').click();
      await until(() => document.querySelector('.dlg .rv-list'));
      o.conflictShown = !!document.querySelector('.dlg .rv-item select');
      [...document.querySelectorAll('.dlg-actions button')].find((b) => b.textContent === '되돌리기').click();
      o.reverted = await until(() => r.store.item(A.id)?.ti === T);
      o.keptConflict = r.store.item(B.id)?.st === 'hold';        // 충돌 칸은 지금 값 유지가 기본
      const list = await api.list({ limit: 3 });
      o.revertCommit = list[0]?.kind === 'revert' && list[0].revertsId === c1.id && list[1]?.kind === 'auto';
      // ── 되돌리기를 되돌리면 다시 기록한 제목
      const rv = await api.revert(list[0].id, []);
      await ui.afterWide();
      o.reReverted = rv.applied >= 1 && await until(() => r.store.item(A.id)?.ti === T + ' (기록)');
      // ── 이 시점으로(시작점) — 이 단계가 고친 것이 다 사라진다
      const rp = await api.restorePlan(base.id);
      o.restorePlan = rp.count >= 2;
      const rs = await api.restore(base.id);
      await ui.afterWide();
      o.restored = !!rs.backup && await until(() => r.store.toJSON(0) === orig);
      if (!o.restored) {
        const now = JSON.parse(r.store.toJSON(0)), was = JSON.parse(orig);
        o.diff = Object.keys(was).filter((k) => JSON.stringify(was[k]) !== JSON.stringify(now[k]));
      }
      o.lineage = (await api.lineage('event', A.id, 'title')).length >= 3;
      r.panels?.close?.({ force: true });
      document.querySelector('[data-close]')?.closest('.panel.open')?.querySelector('[data-close]')?.click();
      console.log('[smoke] history ' + JSON.stringify(o));
      return o;
    })()`);
  },
  check: (o) => !!o && o.button && o.count && o.popList && o.saved && o.c1 && o.zero && o.panel && o.conflictShown && o.reverted
    && o.keptConflict && o.revertCommit && o.reReverted && o.restorePlan && o.restored && o.lineage,
};
