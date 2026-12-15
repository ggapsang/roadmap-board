// 스모크 단계 'ai-export' — AI용 반출(읽는 법·고치는 법을 '#' 주석으로 앞에 붙인 YAML)과 그 파일의 반입(2026-12-15 사용자).
// 반출: 주석 머리말 + 설명(§12 고치는 법까지) + 데이터, 데이터는 JSON 반출과 같은 문서. 반입: AI가 고쳐 돌려준 YAML(코드 울타리째)을
// 받아 — 고친 제목·새 일정(new-1 → 새 id)·새 선행·새 태스크가 들어가고, AI가 빼 버린 화면 값(구간·표시·카드 배치)은 지금 보드 것이 남는다.
// 읽지 못하는 YAML은 보드를 건드리지 않고 알린다. 되돌리기 한 번이면 반입 전으로.
export default {
  name: 'ai-export',
  areas: ['data'],
  async run({ target }) {
    return target.webContents.executeJavaScript(`(async () => {
      const r = window.__roadmap;
      const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
      const until = async (f, ms = 3000) => { for (let t = 0; t < ms; t += 50) { if (f()) return true; await sleep(50); } return false; };
      const ex = await import('./src/ui/export.js');
      const YAML = (await import('yaml')).default;
      const o = {};
      const orig = r.store.toJSON(0);
      // 화면 값을 기본값이 아니게 — 그래야 '빼 버린 화면 값이 남는다'를 가릴 수 있다(기본값이면 빠져도 같다)
      const A0 = r.store.items.find((it) => !it.parent && it.ty === 'bar');
      const day0 = r.store.meta.start;
      r.store.commit('스모크 준비', (d) => {
        const it = d.items.find((x) => x.id === A0.id); it.place.fill = 'gray';
        d.bands = [...(d.bands ?? []), { id: 'b-smoke', mode: 'month-week', from: day0, to: day0, label: '스모크', scale: 2 }];
        d.meta.display.rowScales = { ...(d.meta.display.rowScales ?? {}), 'month-week': { [day0]: 2 } };
      });
      o.setup = r.store.item(A0.id).place.fill === 'gray' && JSON.parse(r.store.toJSON(0)).bands.some((b) => b.id === 'b-smoke');
      const before = r.store.toJSON(0);
      const ad = r.adapter;
      // ── 반출 — 내보내기 메뉴의 'AI용 YAML로…'
      let saved = null;
      ad.exportJson = async (text, name) => { saved = { text, name }; return null; };
      document.getElementById('ex-ai').click();
      await until(() => saved);
      delete ad.exportJson;
      const text = saved?.text ?? '';
      o.name = saved?.name ?? null;
      o.head = text.startsWith('# WOLFPACK 보드 — AI(LLM)용 반출');
      o.guide = text.includes('# ## 12. 고쳐서 돌려줄 때') && text.includes('# ## 5. \`items\`') && !text.includes('# > **쓰는 법**');
      const doc = ex.parseDocText(text);
      o.sameData = JSON.stringify(doc) === JSON.stringify(JSON.parse(ex.exportJsonText(r.store)));
      // ── AI가 고친 셈 — 제목·날짜를 고치고, 새 일정·선행·태스크를 더하고, '무시해도 되는' 화면 값은 빼 버린다
      const A = doc.items.find((it) => it.id === A0.id);
      const placeA = JSON.stringify(r.store.item(A.id).place);
      // 구간은 내용(id·기간·이름·배율)으로 견준다 — 앞 단계가 정규화 전 모양으로 넣은 구간은 반입의 정규화로 순서·기본값이 채워진다
      const bandKey = () => (JSON.parse(r.store.toJSON(0)).bands ?? []).map((b) => [b.id, b.from, b.to, b.label, b.scale ?? 1].join('|')).sort().join(',');
      const disp0 = JSON.stringify(r.store.meta.display), bands0 = bandKey();
      const tasks0 = (A.tasks ?? []).length;
      A.ti = A.ti + ' (AI)';
      A.place = { t: A.place.t, tracks: A.place.tracks };
      A.tasks = [...(A.tasks ?? []), { text: 'AI가 더한 할 일', done: false }];
      delete doc.bands; delete doc.meta.display; delete doc.meta.arrows;
      doc.items.push({ id: 'new-1', ti: 'AI가 만든 일정', s: A.e, e: A.e, ty: 'ms', st: 'plan', place: { t: A.place.t } });
      doc.relations.push({ id: 'new-r1', type: 'dep', from: A.id, to: 'new-1' });
      const back = '\\x60\\x60\\x60yaml\\n' + YAML.stringify(doc, { lineWidth: 0 }) + '\\x60\\x60\\x60\\n';
      ad.importJson = async () => back;
      document.getElementById('d-import').click();
      await until(() => r.store.items.some((it) => it.ti === 'AI가 만든 일정'));
      const nu = r.store.items.find((it) => it.ti === 'AI가 만든 일정');
      const a1 = r.store.item(A.id);
      o.title = a1?.ti === A.ti;
      o.newItem = !!nu && nu.id !== 'new-1' && nu.place.t === A.place.t;
      o.newDep = !!nu && r.store.relations.some((x) => x.type === 'dep' && x.from === A.id && x.to === nu.id);
      o.newTask = (a1?.tasks ?? []).length === tasks0 + 1;
      o.keptPlace = JSON.stringify(a1?.place) === placeA;
      o.keptDisplay = JSON.stringify(r.store.meta.display) === disp0;
      o.keptBands = bandKey() === bands0 && bands0.includes('b-smoke');
      // ── 읽지 못하는 YAML — 보드는 그대로, 알림
      const rev = r.store.rev;
      ad.importJson = async () => 'items:\\n  - id: x\\n   ti: 어긋난 들여쓰기\\n';
      document.getElementById('d-import').click();
      await sleep(300);
      delete ad.importJson;
      o.badKept = r.store.rev === rev;
      o.badToast = [...document.querySelectorAll('.toast')].some((t) => t.textContent.includes('읽지 못했습니다'));
      // ── 되돌리기 한 번이면 반입 전으로
      r.store.undo();
      await sleep(100);
      o.undone = r.store.toJSON(0) === before;
      r.store.undo();                                   // 준비도 되돌린다
      await sleep(100);
      if (r.store.toJSON(0) !== orig) r.store.replace(JSON.parse(orig), '스모크 원복');
      console.log('[smoke] ai-export ' + JSON.stringify(o));
      return o;
    })()`);
  },
  check: (o) => !!o && o.setup && /-AI\.yaml$/.test(o.name ?? '') && o.head && o.guide && o.sameData && o.title && o.newItem && o.newDep
    && o.newTask && o.keptPlace && o.keptDisplay && o.keptBands && o.badKept && o.badToast && o.undone,
};
