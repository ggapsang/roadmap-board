// 스모크 단계 'drag-release' — 실제 마우스 입력(sendInputEvent)으로 카드를 끌다 보드 밖(도구 막대)에서 놓으면 끌기가 끝난다.
// 합성 이벤트로는 안 잡히는 회귀(2026-11-30 사용자 '가끔 클릭이 안 먹는다'): 끄는 동안 다시 그리기로 카드가 바뀌어 캡처가 풀리고,
// grid에만 붙은 pointerup이 보드 밖에서 뗀 것을 못 받았다 — 뗀 뒤에도 카드가 커서를 따라오고, 다음 클릭이 그 카드에 먹히고,
// 열린 트랜잭션 때문에 그 뒤 변경이 저장되지 않았다.
export default {
  name: 'drag-release',
  areas: ['drag'],
  async run({ target }) {
    const wc = target.webContents;
    const wait = (ms) => new Promise((s) => setTimeout(s, ms));
    const js = (code) => wc.executeJavaScript(code);
    await js(`(async () => { document.querySelector('#pItem [data-close]')?.click(); window.__roadmap.view.selectedItem = null;
      await new Promise((s) => setTimeout(s, 150)); return true; })()`);
    // 보드에 보이는 최상위 막대 카드 둘 — 누를 점의 맨 위 요소가 그 카드인 것
    const pick = () => js(`(() => {
      const out = [];
      for (const c of document.querySelectorAll('#grid .ev:not(.container):not(.ms)')) {
        const b = c.getBoundingClientRect();
        if (b.width < 30 || b.height < 16 || b.top < 120 || b.bottom > innerHeight - 200 || b.right > innerWidth - 20) continue;
        const x = Math.round(b.left + Math.min(40, b.width / 2)), y = Math.round(b.top + Math.min(10, b.height / 2));
        if (document.elementFromPoint(x, y)?.closest('.ev') !== c) continue;
        out.push({ id: c.dataset.id, x, y });
        if (out.length === 2) break;
      }
      return out; })()`);
    // 보드는 오늘로 스크롤해 연다 — 날짜에 따라 오늘 둘레에 막대 카드가 없을 수 있어(2026-12-08 그렇게 실패) 막대 카드가 있는 데로 옮긴다
    let [A, B] = await pick();
    if (!A || !B) {
      await js(`(async () => { const c = [...document.querySelectorAll('#grid .ev:not(.container):not(.ms)')]
        .find((x) => x.getBoundingClientRect().width >= 30 && x.getBoundingClientRect().height >= 16);
        c?.scrollIntoView({ block: 'center', inline: 'nearest' }); await new Promise((s) => setTimeout(s, 200)); return !!c; })()`);
      [A, B] = await pick();
    }
    if (!A || !B) return { error: '누를 카드 없음' };
    const bar = await js(`(() => { const b = document.querySelector('.bar')?.getBoundingClientRect();
      return b ? { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) } : null; })()`);
    if (!bar) return { error: '도구 막대 없음' };
    const item = (id) => js(`(() => { const i = window.__roadmap.store.item('${id}'); return i ? i.s + '~' + i.e : null; })()`);
    const mv = (p, held) => wc.sendInputEvent({ type: 'mouseMove', x: p.x, y: p.y, ...(held ? { modifiers: ['leftButtonDown'] } : {}) });
    const down = (p) => wc.sendInputEvent({ type: 'mouseDown', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    const up = (p) => wc.sendInputEvent({ type: 'mouseUp', x: p.x, y: p.y, button: 'left', clickCount: 1 });

    const a0 = await item(A.id);
    mv(A); await wait(30);
    down(A); await wait(20);
    for (let k = 1; k <= 6; k += 1) { mv({ x: A.x, y: A.y + k * 15 }, true); await wait(40); }
    const aMoved = await item(A.id);
    mv(bar, true); await wait(40);
    up(bar); await wait(200);
    const aDropped = await item(A.id);
    // 버튼을 뗀 채 보드 위를 지나간다 — 카드가 따라오면 끌기가 안 끝난 것
    for (let k = 1; k <= 4; k += 1) { mv({ x: A.x, y: A.y + 200 + k * 20 }); await wait(40); }
    const aHover = await item(A.id);
    // 그 뒤의 변경이 저장되는가 — 트랜잭션이 열린 채면 commit이 'transient'로 나간다
    const reason = await js(`(() => { const s = window.__roadmap.store; let reason = null;
      const on = (e) => { reason ??= e.reason; }; s.on('change', on);
      s.commit('스모크', (d) => { d.meta.name = (d.meta.name ?? '') + ' '; });
      s.off?.('change', on);
      s.commit('스모크', (d) => { d.meta.name = d.meta.name.slice(0, -1); });
      s.end();                                  // 실패했을 때 다음 단계로 번지지 않게
      return reason; })()`);
    // 다음 클릭은 누른 카드(B)를 연다
    // A가 옮겨 가면 레인 배치가 바뀌어 B의 자리도 달라진다 — 다시 잰다
    const b = await js(`(() => { const c = document.querySelector('#grid .ev[data-id="${B.id}"]'); if (!c) return null;
      c.scrollIntoView({ block: 'center', inline: 'nearest' });
      const r = c.getBoundingClientRect(); const x = Math.round(r.left + Math.min(40, r.width / 2)), y = Math.round(r.top + Math.min(10, r.height / 2));
      return document.elementFromPoint(x, y)?.closest('.ev') === c ? { id: '${B.id}', x, y } : null; })()`);
    if (!b) return { error: 'B를 누를 자리 없음' };
    mv(b); await wait(30); down(b); up(b); await wait(250);
    const sel = await js(`window.__roadmap.view.selectedItem`);
    // 원복 — 이 단계의 변경(끌기 1 + 이름 2)을 되돌린다
    await js(`(async () => { const r = window.__roadmap; for (let i = 0; i < 3 && r.store.canUndo; i += 1) r.store.undo();
      document.querySelector('#pItem [data-close]')?.click(); r.view.selectedItem = null; return true; })()`);
    const back = await item(A.id);
    const out = { A: A.id, B: b.id, a0, aMoved, aDropped, aHover, reason, sel, back };
    console.log('[smoke] drag-release ' + JSON.stringify(out));
    return out;
  },
  check: (x) => !!x && !x.error && x.aMoved !== x.a0 && x.aHover === x.aDropped && x.reason === 'commit' && x.sel === x.B && x.back === x.a0,
};
