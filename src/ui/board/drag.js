/**
 * 카드 드래그.
 *
 *   카드 본체     상하 = 정밀도 단위로 스냅 이동, 좌우 = 트랙 이동
 *   위 손잡이     시작 조절
 *   아래 손잡이   끝 조절
 *   오른쪽 손잡이 트랙 걸침 (칸 단위로 붙는다)
 *
 * 세로 위치는 timeline(core/timeline.js)을 거친다 — 날짜 있는 보드는 일 인덱스, 날짜 없는 보드는
 * 칸 인덱스. 정밀도 단위(step)는 눈금 모드가 정한다: 주-일·월-주 1일 · 분기-월 1주 · 눈금 없음 1칸.
 * 월 단위(눈금 없음의 한 칸이 월)는 달력 산술이라, 끝은 '다음 칸의 시작 − 1'로 옮긴다(말일 보정).
 *
 * 하위 카드(모자관계)는 상위 카드의 트랙에 묶여 있어 끄는 동안 그 자리에 남고, 다른 트랙 위에 놓으면 그 칸을 표시했다가
 * 놓을 때 '모자관계가 풀린다'고 한 번 묻는다 — 그러면 상위에서 빠져 그 트랙의 최상위 카드가 된다(2026-10-15 사용자).
 * 끌기와 풀기는 되돌리기 1단계다(묻는 동안 트랜잭션을 열어 둔다). 취소하면 세로 이동만 남는다.
 *
 * 트랙 이동은 포인터가 실제로 올라가 있는 컬럼을 찾아 판정한다.
 * 레인 확장 때문에 컬럼 폭이 트랙마다 다르므로, 고정 폭으로 나눠 델타를 구하면
 * 폭이 넓은 트랙 위에서 커서와 카드가 어긋난다.
 */
import { trackUnitsToPx, pxToTrackUnits } from '../../core/layout.js';
import { UNIT_DAYS, LAYOUT } from '../../config/index.js';
import { askConfirm } from '../dialog.js';

/** 크기 강제 높이(hd)의 하한(위치 단위) — 0이면 카드가 사라진다. 화면에선 카드 최소 높이가 먼저 막는다 */
const HD_MIN = 0.05;

export function attachDrag(grid, {
  store, view, getScale, getTimeline, getZoom = () => 1, onDragEnd,
}) {
  let drag = null;

  /** clientX가 올라가 있는 트랙 인덱스. 범위를 벗어나면 가장 가까운 쪽. */
  function trackIndexAt(clientX) {
    const cols = [...grid.querySelectorAll('.col')];
    if (!cols.length) return 0;
    for (let i = 0; i < cols.length; i++) {
      const r = cols[i].getBoundingClientRect();
      if (clientX < r.right) return i;
    }
    return cols.length - 1;
  }

  grid.addEventListener('pointerdown', (ev) => {
    if (store.readonly || ev.button !== 0) return;
    if (view.textSelect) return;      // 텍스트 선택 모드에서는 이동하지 않는다
    if (ev.altKey) return;            // Alt+클릭은 선행관계 잇기(Board) — 끌지 않는다
    const card = ev.target.closest('.ev');
    if (!card) return;
    const item = store.item(card.dataset.id);
    if (!item) return;

    // 드래그 동안은 누른 순간의 timeline을 쓴다 — 끄는 사이 축 시작이 바뀌어도 위치 기준이 흔들리지 않게
    const tl = getTimeline();
    const pos = tl.pos(item);
    if (!pos) return;
    const cls = ev.target.classList;
    const mode = cls.contains('grip') ? 'size'
      : cls.contains('grip-top') ? 'size-top'
      : cls.contains('grip-span') ? 'span'
      : cls.contains('grip-hw') ? 'hw-left'
      : cls.contains('grip-he') ? 'hw-right'
      : 'move';

    // 자식 카드의 가로 폭은 상위 카드에 대한 비율로 다룬다
    const host = card.parentElement;
    const hostWidth = host?.getBoundingClientRect().width || 1;
    const rect = card.getBoundingClientRect();
    const hostLeft = host?.getBoundingClientRect().left ?? 0;

    drag = {
      id: item.id,
      mode,
      x: ev.clientX,
      y: ev.clientY,
      tl,
      startDay: pos.s,
      endDay: pos.e,
      startTrack: trackIndexAt(ev.clientX),
      homeTrack: store.trackIndex(item.place.t),
      hd0: item.place?.hd ?? null,
      oy0: item.place?.hd != null ? Math.max(0, Number(item.place?.oy) || 0) : 0,
      hostWidth,
      x0: item.place?.x ?? (rect.left - hostLeft) / hostWidth,
      w0: item.place?.w ?? rect.width / hostWidth,
      child: !!item.parent,
      // 축 표시 트랙의 카드(가장자리 띠 열) — 세로 이동·기간 조절만, 트랙은 바꾸지 않는다(축 밖으로 끌려 나가지 않게)
      axis: !!card.closest('.axis-strip'),
      leave: null,          // 하위 카드를 상위의 트랙 밖에 놓으려는 트랙 인덱스
      moved: false,
    };
    try { card.setPointerCapture(ev.pointerId); } catch { /* 이미 끝난 포인터 */ }
    // 리스너는 window에(규약 14) — 끄는 동안 commit이 보드를 다시 그려 카드가 바뀌면 캡처가 풀린다. grid에만 두면 보드 밖(도구 막대·
    // 트랙 머리·패널·창 밖)에서 뗀 pointerup을 못 받아 끌기가 끝나지 않았다: 뗀 뒤에도 카드가 커서를 따라오고 다음 클릭이 그 카드에
    // 먹히며, 열린 트랜잭션 때문에 그 뒤 변경이 저장되지 않았다(2026-11-30 사용자 '가끔 클릭이 안 먹는다')
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('blur', finish);
    ev.preventDefault();
  });

  const move = (ev) => {
    if (!drag) return;
    // 뗀 것을 놓쳤다(pointerup이 안 왔다) — 버튼이 떼어진 실제 움직임이면 여기서 끝낸다. 합성 이벤트(스모크)는 buttons를 싣지 않는다
    if (ev.isTrusted && !(ev.buttons & 1)) { finish(); return; }
    // 접힌 구간에서는 1px이 하루보다 길다. 눈금을 거쳐 위치로 환산한 뒤 정밀도 단위 개수(n)로.
    const scale = getScale();
    const tl = drag.tl;
    // 마우스 이동은 화면 px — 보드 배율(Ctrl+휠)로 나눠 보드 px로
    const raw = scale.dayAt(scale.y(drag.startDay) + (ev.clientY - drag.y) / getZoom()) - drag.startDay;
    const n = Math.round(raw / (UNIT_DAYS[tl.step] ?? 1));
    const dDays = n;                  // 0이 아니면 움직였다
    const pointerTrack = trackIndexAt(ev.clientX);
    const dTrack = pointerTrack - drag.startTrack;

    // 축 카드는 가로(트랙 걸침·폭)를 바꾸지 않는다
    if (drag.axis && (drag.mode === 'span' || drag.mode.startsWith('hw'))) return;

    // 상위 카드 안에서의 가로 위치·폭
    if (drag.mode.startsWith('hw')) {
      const dx = ev.clientX - drag.x;
      if (Math.abs(dx) < 2 && !drag.moved) return;
      if (!drag.moved) { store.begin('가로 폭'); drag.moved = true; }
      const MIN = 0.08;
      const ratio = dx / drag.hostWidth;
      // 크기 강제 최상위 카드는 트랙 단위(자기 트랙 끝 = 1, 다음 트랙 끝 = 2 …) — 칸 폭이 서로 달라도 커서가 있는 트랙의 그 자리로.
      // 자식 카드는 상위 카드에 대한 비율 그대로
      if (!drag.child) {
        const widths = [...grid.querySelectorAll('.col')].map((c) => c.offsetWidth);
        const home = drag.homeTrack;
        const dpx = dx / getZoom();
        store.commit('가로 폭', () => {
          const item = store.item(drag.id);
          if (!item) return;
          const n = Math.max(1, widths.length - home);
          const right0 = drag.x0 + drag.w0;
          if (drag.mode === 'hw-right') {
            const right = pxToTrackUnits(widths, home, trackUnitsToPx(widths, home, right0) + dpx);
            item.place.x = drag.x0;
            item.place.w = Math.max(MIN, Math.min(n - drag.x0, right - drag.x0));
          } else {
            const left = pxToTrackUnits(widths, home, trackUnitsToPx(widths, home, drag.x0) + dpx);
            const nextX = Math.min(right0 - MIN, Math.max(0, left));
            item.place.x = nextX;
            item.place.w = right0 - nextX;
          }
        });
        return;
      }
      store.commit('가로 폭', () => {
        const item = store.item(drag.id);
        if (!item) return;
        // 자식은 부모 안(≤1)으로 가둔다. 최상위 강제 카드는 트랙 여러 개까지(≤트랙 수)
        // 넓힐 수 있어 옆 트랙을 넘나든다 — w>1이면 컬럼을 넘어 걸친다.
        const max = item.parent ? 1 : store.tracks.length;
        if (drag.mode === 'hw-right') {
          item.place.x = drag.x0;
          item.place.w = Math.max(MIN, Math.min(max - drag.x0, drag.w0 + ratio));
        } else {
          const right = drag.x0 + drag.w0;
          const nextX = Math.min(right - MIN, Math.max(0, drag.x0 + ratio));
          item.place.x = nextX;
          item.place.w = right - nextX;
        }
      });
      return;
    }

    // 걸침은 트랙 칸 단위로만 바뀐다. 커서가 올라간 트랙까지 덮는다.
    if (drag.mode === 'span') {
      const nextSpan = Math.max(1, Math.min(
        store.tracks.length - drag.homeTrack,
        pointerTrack - drag.homeTrack + 1,
      ));
      const item0 = store.item(drag.id);
      if (!drag.moved && item0 && nextSpan === item0.place.sp) return;
      if (!drag.moved) { store.begin('트랙 걸침'); drag.moved = true; }
      store.commit('트랙 걸침', () => {
        const item = store.item(drag.id);
        if (!item) return;
        item.place.sp = nextSpan;
        // 걸침 손잡이는 연속 확장 — 소속 트랙을 홈부터 연속 범위로 채운다.
        const home = store.trackIndex(item.place.t);
        const ids = [];
        for (let k = 0; k < nextSpan && home + k < store.tracks.length; k += 1) ids.push(store.tracks[home + k].id);
        item.place.tracks = ids;
      });
      return;
    }

    // 크기 강제의 아래 가장자리 — 세로 길이를 단위(일·주·칸)에 붙이지 않고 끈 만큼 늘리고 줄인다. 같은 칸·같은 주 안에서도
    // 높이를 맞출 수 있게(2026-10-06 사용자). 시작(날짜·칸)은 그대로. 위치 단위의 소수로 저장해 배율·접힌 구간을 탄다.
    if (drag.mode === 'size' && drag.hd0 != null) {
      const dy = (ev.clientY - drag.y) / getZoom();
      if (!drag.moved && Math.abs(dy) < 2) return;
      if (!drag.moved) { store.begin('기간 조절'); drag.moved = true; }
      const topPos = drag.startDay + drag.oy0;
      const top = scale.y(topPos);
      const want = Math.max(LAYOUT.minCardHeight, scale.extent(topPos, drag.hd0) + dy);
      // 축 끝 너머는 기본 일당(칸당) 픽셀로 센다(extent와 같은 규칙)
      const px = top + want;
      const bottom = px >= scale.height ? scale.totalDays + (px - scale.height) / scale.ppd : scale.dayAt(px);
      store.commit('드래그', () => {
        const item = store.item(drag.id);
        if (item) item.place.hd = Math.max(HD_MIN, Math.round((bottom - topPos) * 100) / 100);
      });
      return;
    }

    // 크기 강제의 위 가장자리 — 바닥은 그대로 두고 윗변을 끈 만큼(단위에 붙이지 않는다). 같은 칸(날짜) 안이면 윗변 여백(oy)만
    // 바뀌고, 다른 칸으로 넘어가면 시작 칸(날짜)이 그 칸으로 바뀐다(2026-10-06 사용자).
    if (drag.mode === 'size-top' && drag.hd0 != null) {
      const dy = (ev.clientY - drag.y) / getZoom();
      if (!drag.moved && Math.abs(dy) < 2) return;
      if (!drag.moved) { store.begin('기간 조절'); drag.moved = true; }
      const topPos0 = drag.startDay + drag.oy0;
      const bottomPos = topPos0 + drag.hd0;
      const bottomPx = scale.y(topPos0) + scale.extent(topPos0, drag.hd0);
      const px = Math.max(0, Math.min(bottomPx - LAYOUT.minCardHeight, scale.y(topPos0) + dy));
      const newTop = Math.min(scale.dayAt(px), bottomPos - HD_MIN);
      const s = Math.max(0, tl.snap(Math.floor(newTop)));
      store.commit('드래그', () => {
        const item = store.item(drag.id);
        if (!item) return;
        tl.set(item, s, Math.max(s, drag.endDay));
        item.place.oy = newTop - s > 0.005 ? Math.round((newTop - s) * 100) / 100 : null;
        item.place.hd = Math.max(HD_MIN, Math.round((bottomPos - newTop) * 100) / 100);
      });
      return;
    }

    if (!dDays && !dTrack && !drag.moved) return;

    // 드래그 전체를 되돌리기 1단계로 묶는다 (기획안 §5)
    if (!drag.moved) {
      const label = drag.mode.startsWith('size') ? '기간 조절'
        : drag.mode === 'span' ? '트랙 걸침'
        : drag.mode.startsWith('hw') ? '가로 폭' : '일정 이동';
      store.begin(label);
      drag.moved = true;
    }

    // 끝(포함) 옮기기 — 다음 칸의 시작을 n단위 옮기고 하루(한 칸) 뺀다. 월 단위도 말일이 맞다.
    const endAdd = (e, k) => tl.add(e + 1, k) - 1;

    store.commit('드래그', () => {
      const item = store.item(drag.id);
      if (!item) return;
      if (drag.mode === 'move') {
        // 아래로는 막지 않는다 — 끌어 내리면 축이 그만큼 늘어난다(잘라낸 빈 구간 복구).
        // 위로는 0에서 멈춘다 — 길이를 지키며 멈추도록 n을 줄인다.
        let dn = n;
        while (dn < 0 && tl.add(drag.startDay, dn) < 0) dn += 1;
        tl.set(item, tl.add(drag.startDay, dn), endAdd(drag.endDay, dn));
        if (drag.axis) return;                     // 축 카드 — 세로만
        if (drag.child) {
          // 하위 카드는 상위 트랙에 묶여 있다 — 옮길 트랙은 놓을 때 묻는다. 그 칸만 표시
          const k = Math.max(0, Math.min(store.tracks.length - 1, pointerTrack));
          drag.leave = k !== drag.homeTrack ? k : null;
          markDrop(drag.leave);
          return;
        }
        const sp = item.place.sp ?? 1;
        const maxTrack = store.tracks.length - sp;
        const k = Math.max(0, Math.min(maxTrack, drag.startTrack + dTrack));
        item.place.t = store.tracks[k].id;
        // 옮기면 소속 트랙도 새 홈부터 연속 범위로 (비연속은 패널에서 편집).
        const ids = [];
        for (let j = 0; j < sp && k + j < store.tracks.length; j += 1) ids.push(store.tracks[k + j].id);
        item.place.tracks = ids;
      } else if (drag.mode === 'size-top') {
        if (drag.hd0 != null) {
          // 크기 강제: 위 가장자리를 끌면 바닥(아래)은 고정하고 위로/아래로 늘고 줄인다.
          // 바닥은 소수일 수 있다(아래 가장자리를 단위 없이 끈 높이) — 시작은 단위대로, 높이는 남은 만큼
          const bottom = drag.startDay + drag.hd0;
          const newS = Math.max(0, Math.min(Math.ceil(bottom) - 1, tl.add(drag.startDay, n)));
          tl.set(item, newS, Math.max(newS, drag.endDay));
          item.place.hd = Math.max(HD_MIN, Math.round((bottom - newS) * 100) / 100);
        } else {
          // 보통 카드: 위쪽을 끌면 시작이 움직인다. 끝은 그대로.
          const s = Math.max(0, Math.min(drag.endDay, tl.add(drag.startDay, n)));
          tl.set(item, s, drag.endDay);
        }
      } else {
        // 끝도 아래로는 막지 않는다 — 끌어 내리면 축이 늘어난다.
        tl.set(item, drag.startDay, Math.max(drag.startDay, endAdd(drag.endDay, n)));
      }
    });
  };

  /** 하위 카드를 놓을 트랙 칸 표시 */
  function markDrop(k) {
    grid.querySelectorAll('.col.drop-leave').forEach((c) => c.classList.remove('drop-leave'));
    if (k != null) grid.querySelectorAll('.col')[k]?.classList.add('drop-leave');
  }

  /** 하위 카드를 상위에서 빼 트랙 k의 최상위로 — 자손은 새 최상위 조상의 트랙을 따른다 */
  function detachTo(id, k) {
    store.commit('모자관계 해제', (doc) => {
      const d = new Map(doc.items.map((x) => [x.id, x]));
      const it = d.get(id);
      const track = store.tracks[k];
      if (!it || !track) return;
      it.parent = null;
      it.place.x = null; it.place.w = null; it.place.sp = 1;
      it.place.t = track.id; it.place.tracks = [track.id];
      const top = (x, g = 0) => (x.parent && d.has(x.parent) && g < 256 ? top(d.get(x.parent), g + 1) : x);
      for (const x of doc.items) {
        if (!x.parent) continue;
        const root = top(x);
        if (root.id !== id) continue;
        x.place.t = root.place.t;
        x.place.tracks = [root.place.t];
      }
    });
  }

  const finish = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', finish);
    window.removeEventListener('pointercancel', finish);
    window.removeEventListener('blur', finish);
    if (!drag) return;
    const { id, moved, leave } = drag;
    drag = null;
    markDrop(null);
    if (!moved) return;
    if (leave == null) { store.end(); onDragEnd?.(id); return; }
    const item = store.item(id);
    const parent = item?.parent ? store.item(item.parent) : null;
    const name = store.tracks[leave]?.alias || store.tracks[leave]?.name || '다른 트랙';
    askConfirm({
      title: '모자관계 해제',
      message: `'${item?.ti ?? ''}' 카드를 '${name}' 트랙으로 옮기면 상위 카드${parent ? ` '${parent.ti}'` : ''} 안에서 빠집니다 — 모자관계가 해제됩니다.`,
      confirmLabel: '옮기고 해제',
    }).then((ok) => {
      if (ok) detachTo(id, leave);
      store.end();
      onDragEnd?.(id);
    });
  };

  return { get dragging() { return !!drag && drag.moved; } };
}
