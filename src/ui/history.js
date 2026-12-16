/**
 * 변경 기록(커밋) 화면 — docs/BRANCH.md §4·§8·§13.
 *   도구 막대 '변경 기록' — 마지막 기록 뒤 바뀐 칸 수, 누르면 요약 + 한 줄 메시지 + '변경 기록 저장'
 *   변경 이력 패널 — 커밋 목록(누가·보드별 거르기), 펼치면 바뀐 칸 전→후, 되돌리기 · 이 시점으로
 * 커밋은 이벤트가 아니다(작업 기록). 저장은 실시간이고 여기서 남기는 것은 '지점'뿐이다.
 */
import { $, el, clear } from './dom.js';
import { toast } from './toast.js';
import { openSheet, askConfirm } from './dialog.js';
import { STATUSES, ITEM_TYPES } from '../config/index.js';

const SEP = '\u001f';
const KIND = { init: '기록 시작', manual: '변경 기록', auto: '내 작업', op: '작업', revert: '되돌리기', restore: '이 시점으로', merge: '합치기', pull: '가져오기', claude: 'Claude' };
const FIELD = {
  event: { title: '제목', start_date: '시작일', end_date: '종료일', type: '종류', status: '상태', org: '담당', progress: '진척', note: '비고' },
  containment: { ordered: '순서축', compose: '구성(조합)', ord: '자리 순서' },
  disp: {
    pos_x: '가로 위치', pos_w: '폭', pos_y: '위 여백', height_days: '높이', align: '정렬', show_note: '비고 표시', alias: '별칭', lab: '라벨',
    px_width: '트랙 폭', fill: '채우기', slot_start: '칸 시작', slot_len: '칸 길이', font_scale: '글자 크기', z_order: '층', halign: '가로 정렬', axis: '축 표시',
  },
  rel: { type: '종류', from_id: '출발', to_id: '도착' },
  board: {
    name: '보드 이름', start_date: '표시 시작', end_date: '표시 끝', doc_version: '문서 버전', root_event_id: '루트', ord: '목록 순서', mcp_public: 'MCP 공개',
    'meta.display': '표시 설정', 'meta.arrows': '화살표 모양', 'meta.memos': '메모', 'meta.hidden': '숨긴 하위 카드',
    'meta.hiddenTracks': '숨긴 트랙', 'meta.statusLabels': '상태 이름', 'meta.contains': '포함 표시',
  },
};
const STATUS = Object.fromEntries(STATUSES.map((s) => [s.key, s.label]));
const TYPE = Object.fromEntries(ITEM_TYPES.map((s) => [s.key, s.label]));

const parts = (key) => key.split(SEP);
const nameOf = (names, id) => {
  const t = names?.events?.[id];
  return t ? `‘${t}’` : '(이름 없음)';
};

/** 칸 하나를 사람 말로 — {target, field, from, to} */
export function describe(ch, names) {
  const v = (x) => fmtValue(ch.tbl, ch.col, x, names);
  if (ch.tbl === 'band' || ch.tbl === 'org') {
    const b = names?.boards?.[ch.key];
    return { target: `보드 ${b ? `‘${b}’` : ch.key}`, field: ch.tbl === 'band' ? '구간' : '조직 목록', from: listText(ch.before), to: listText(ch.after) };
  }
  if (ch.tbl === 'board') {
    const b = names?.boards?.[ch.key];
    const target = `보드 ${b ? `‘${b}’` : ch.key}`;
    if (ch.col === '*') return { target, field: ch.before ? '보드 삭제' : '보드 만듦', from: '', to: '' };
    return { target, field: FIELD.board[ch.col] ?? ch.col, from: v(ch.before), to: v(ch.after) };
  }
  if (ch.tbl === 'event') {
    const target = nameOf(names, ch.key);
    if (ch.col === '*') return { target, field: ch.before ? '일정 지움' : '일정 만듦', from: '', to: '' };
    return { target, field: FIELD.event[ch.col] ?? ch.col, from: v(ch.before), to: v(ch.after) };
  }
  if (ch.tbl === 'containment' || ch.tbl === 'disp') {
    const [p, c] = parts(ch.key);
    const target = `${nameOf(names, c)} — ${nameOf(names, p)} 안`;
    if (ch.col === '*') {
      if (ch.tbl === 'containment') return { target, field: ch.before ? '포함 뺌' : '포함 넣음', from: '', to: '' };
      return { target, field: ch.before ? '배치 지움' : '배치 만듦', from: '', to: '' };
    }
    return { target, field: FIELD[ch.tbl][ch.col] ?? ch.col, from: v(ch.before), to: v(ch.after) };
  }
  if (ch.tbl === 'rel') {
    const r = ch.after ?? ch.before ?? {};
    const target = r.from_id ? `${nameOf(names, r.from_id)} → ${nameOf(names, r.to_id)}` : '관계';
    if (ch.col === '*') return { target, field: ch.before ? '관계 지움' : '관계 만듦', from: '', to: '' };
    return { target, field: FIELD.rel[ch.col] ?? ch.col, from: v(ch.before), to: v(ch.after) };
  }
  return { target: ch.tbl, field: ch.col, from: v(ch.before), to: v(ch.after) };
}

function fmtValue(tbl, col, x, names) {
  if (x == null || x === '') return '없음';
  if (tbl === 'event' && col === 'status') return STATUS[x] ?? x;
  if (tbl === 'event' && col === 'type') return TYPE[x] ?? x;
  if (tbl === 'event' && col === 'progress') return `${x}%`;
  if ((tbl === 'event' && (col === 'start_date' || col === 'end_date')) || (tbl === 'board' && (col === 'start_date' || col === 'end_date'))) return String(x).replace(/-/g, '.');
  if (tbl === 'rel' && (col === 'from_id' || col === 'to_id')) return nameOf(names, x);
  if (String(col).startsWith('meta.')) return '바뀜';
  const s = typeof x === 'string' ? x : JSON.stringify(x);
  return s.length > 40 ? s.slice(0, 40) + '…' : s;
}
const listText = (l) => (l == null ? '없음' : `${l.length}개`);

const whenText = (s) => (s ? `${s.slice(5, 10).replace('-', '.')} ${s.slice(11, 16)}` : '');
const whoOf = (c) => (c.authorKind === 'claude' ? 'claude' : c.authorKind === 'system' ? 'system' : 'user');
const whoMark = (c) => el(`span.hc-who.${whoOf(c)}`, { text: whoOf(c) === 'claude' ? '✱' : whoOf(c) === 'system' ? '·' : '나', title: whoOf(c) === 'claude' ? `Claude${c.author ? ` (${c.author})` : ''}` : whoOf(c) === 'system' ? '시스템' : '나' });

function changeNode(ch, names, extra = '') {
  const d = describe(ch, names);
  return el(`div.hc-ch${extra}`, {}, [
    el('span.t', { text: `${d.target} · ${d.field}` }),
    d.from || d.to ? el('span.v', {}, [el('s', { text: d.from }), document.createTextNode(` → ${d.to}`)]) : null,
  ]);
}

/**
 * 변경 기록 단추 + 변경 이력 패널.
 * @param o {api: preload history, panels, store, getBoardId, boardNames, afterWide}
 */
export class HistoryUI {
  constructor({ api, panels, getBoardId, afterWide, before }) {
    Object.assign(this, { api, panels, getBoardId, afterWide, before });
    this.filter = { who: '', thisBoard: false };
    this.open = new Set();
    this.#bind();
  }

  #bind() {
    $('recWrap').hidden = false;
    const pop = $('recPop');
    const close = () => { pop.hidden = true; $('btnRecord').setAttribute('aria-expanded', 'false'); };
    $('btnRecord').addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!pop.hidden) { close(); return; }
      await this.before?.();
      pop.hidden = false;
      $('btnRecord').setAttribute('aria-expanded', 'true');
      await this.#fillPopover();
      $('recMsg').focus();
    });
    pop.addEventListener('click', (e) => e.stopPropagation());
    document.addEventListener('click', close);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !pop.hidden) close(); });
    $('recMsg').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); $('recSave').click(); } });
    $('recSave').addEventListener('click', async () => {
      const msg = $('recMsg').value.trim();
      try {
        await this.before?.();
        const c = await this.api.commit(msg);
        if (!c) { toast('마지막 기록 뒤 바뀐 것이 없습니다'); return; }
        $('recMsg').value = '';
        close();
        toast(`변경 기록을 저장했습니다 (${c.changes}칸)`);
        this.refreshCount();
        if (this.panels.current === 'pHistory') this.render();
      } catch (err) { toast(`기록하지 못했습니다: ${err.message}`, 'warn'); }
    });
    $('recOpenHistory').addEventListener('click', () => { close(); this.openPanel(); });

    for (const b of $('hWho').querySelectorAll('button')) {
      b.addEventListener('click', () => {
        this.filter.who = b.dataset.who;
        for (const x of $('hWho').querySelectorAll('button')) x.setAttribute('aria-pressed', String(x === b));
        this.render();
      });
    }
    $('hThisBoard').addEventListener('change', (e) => { this.filter.thisBoard = e.target.checked; this.render(); });
  }

  /** 저장이 끝날 때마다(잠깐 쉬었다가) 바뀐 칸 수를 다시 센다 */
  scheduleCount() {
    clearTimeout(this.countTimer);
    this.countTimer = setTimeout(() => this.refreshCount(), 1200);
  }

  async refreshCount() {
    try {
      const p = await this.api.pending();
      const n = p?.count ?? 0;
      $('recCount').hidden = !n;
      $('recCount').textContent = n > 999 ? '999+' : String(n);
      $('btnRecord').title = n ? `변경 기록 — 마지막 기록 뒤 바뀐 칸 ${n}개` : '변경 기록 — 마지막 기록 뒤 바뀐 것이 없습니다';
    } catch { /* 저장소가 없거나 닫는 중 */ }
  }

  async #fillPopover() {
    const list = clear($('recList'));
    let p;
    try { p = await this.api.pending(); } catch (err) { list.append(el('div.empty', { text: err.message })); return; }
    $('recSince').textContent = p.since ? `마지막 기록 ${whenText(p.since)} 뒤 ${p.count}칸` : '';
    if (!p.count) { list.append(el('div.empty', { text: '마지막 기록 뒤 바뀐 것이 없습니다' })); return; }
    for (const ch of p.changes.slice(0, 12)) list.append(changeNode(ch, p.names));
    if (p.count > 12) list.append(el('div.empty', { text: `… 그 밖에 ${p.count - 12}칸` }));
  }

  openPanel() {
    this.panels.open('pHistory');
    this.render();
  }

  async render() {
    // 그리기가 겹치면(거르개를 빨리 누름·열기와 다시 그리기) 늦게 끝난 앞 그리기가 목록을 한 번 더 붙인다 — 마지막 것만 붙인다
    const seq = this.renderSeq = (this.renderSeq ?? 0) + 1;
    const host = $('hList');
    const f = { limit: 100 };
    if (this.filter.who) f.authorKind = this.filter.who;
    const bid = this.getBoardId();
    if (this.filter.thisBoard && bid != null) f.boardId = bid;
    let rows, open = [];
    try { rows = await this.api.list(f); } catch (err) { if (seq === this.renderSeq) clear(host).append(el('div.hist-empty', { text: err.message })); return; }
    try { open = (await this.api.openBranches?.(f)) ?? []; } catch { /* 브랜치 없음 */ }
    if (seq !== this.renderSeq) return;
    clear(host);
    // 아직 합치지 않은 브랜치 작업 — 맨 위에. 여기서 보고, 브랜치를 열거나 바로 메인에 합친다
    for (const b of open) host.append(this.#openBranchNode(b));
    if (!rows.length && !open.length) { host.append(el('div.hist-empty', { text: '기록이 없습니다' })); return; }
    if (open.length && rows.length) host.append(el('div.hc-sect', { text: '메인 기록' }));
    for (const c of rows) host.append(this.#commitNode(c));
  }

  /** 합치지 않은 브랜치 하나 — 머리(이름·안 합친 칸·지시) + 그 브랜치의 기록들(누르면 바뀐 칸) */
  #openBranchNode(b) {
    const who = b.authorKind === 'claude' ? 'Claude' : '나';
    const box = el('div.hc-open', {}, [
      el('div.hc-open-head', {}, [
        el('b', { text: `⎇ ${b.name}` }),
        el('span.hc-meta', { text: `${who} · 아직 메인에 합치지 않음 · ${b.ahead}칸` }),
      ]),
      b.instruction ? el('div.hc-quote', { text: `지시: “${b.instruction}”` }) : null,
    ]);
    for (const c of b.commits) box.append(this.#commitNode(c, { branch: b }));
    const acts = el('div.hc-actions');
    if (this.branchUi) {
      acts.append(el('button.btn.cta', { type: 'button', text: '메인에 합치기…', on: { click: async () => { await this.branchUi.merge(b.id); this.openPanel(); } } }));
      acts.append(el('button.btn.outline', { type: 'button', text: '브랜치 열기', on: { click: () => this.branchUi.enter(b.id) } }));
    }
    box.append(acts);
    return box;
  }

  /** o.branch: 아직 합치지 않은 브랜치의 기록(그 브랜치 저장소에서 읽는다 — 되돌리기·이 시점으로는 브랜치를 열어서) */
  #commitNode(c, o = {}) {
    const node = el('div.hc' + (c.branchId != null || o.branch ? '.from-branch' : ''));
    const msg = c.message || KIND[c.kind] || c.kind;
    const meta = [whenText(c.createdAt), c.changes ? `${c.changes}칸` : null, c.author && c.authorKind === 'claude' ? c.author : null,
      c.branchId != null ? '브랜치에서 합침' : null].filter(Boolean).join(' · ');
    const row = el('button.hc-row', { type: 'button' }, [
      whoMark(c),
      el('div.hc-main', {}, [el('span.hc-msg', { text: msg, title: msg }), el('span.hc-meta', { text: meta })]),
      el('span.hc-kind', { text: KIND[c.kind] ?? c.kind }),
    ]);
    node.append(row);
    row.addEventListener('click', async () => {
      if (o.branch) {
        if (node.classList.toggle('open')) await this.#fillBranchBody(node, c, o.branch);
        else node.querySelector('.hc-body')?.remove();
        return;
      }
      if (node.classList.toggle('open')) { this.open.add(c.id); await this.#fillBody(node, c); }
      else { this.open.delete(c.id); node.querySelector('.hc-body')?.remove(); }
    });
    if (!o.branch && this.open.has(c.id)) { node.classList.add('open'); this.#fillBody(node, c); }
    return node;
  }

  async #fillBranchBody(node, c, b) {
    node.querySelector('.hc-body')?.remove();
    const body = el('div.hc-body');
    node.append(body);
    let d;
    try { d = await this.api.branchDetail(b.id, c.id); } catch (err) { body.append(el('div.hc-meta', { text: err.message })); return; }
    if (c.instruction) body.append(el('div.hc-quote', { text: `지시: “${c.instruction}”` }));
    if (c.reason) body.append(el('div.hc-quote', { text: `이유: ${c.reason}` }));
    const LIMIT = 30;
    for (const ch of d.changes.slice(0, LIMIT)) body.append(changeNode(ch, d.names));
    if (d.changes.length > LIMIT) body.append(el('div.hc-meta', { text: `… 그 밖에 ${d.changes.length - LIMIT}칸` }));
  }

  async #fillBody(node, c) {
    node.querySelector('.hc-body')?.remove();
    const body = el('div.hc-body');
    node.append(body);
    let d;
    try { d = await this.api.detail(c.id); } catch (err) { body.append(el('div.hc-meta', { text: err.message })); return; }
    if (c.instruction) body.append(el('div.hc-quote', { text: `지시: “${c.instruction}”` }));
    if (c.reason) body.append(el('div.hc-quote', { text: `이유: ${c.reason}` }));
    // Claude 기록 — 그 칸들이 지금 어떤가(살아 있음·그 뒤 덮어씀·되돌림)
    let states = null;
    if (c.authorKind === 'claude' && c.changes) {
      try {
        const sv = await this.api.survival(c.id);
        states = new Map(sv.changes.map((x) => [x.seq, x]));
        const n = (st) => sv.changes.filter((x) => x.state === st).length;
        body.append(el('div.hc-survive', {}, [
          el('span.alive', { text: `살아 있음 ${n('alive')}` }), el('span.over', { text: `덮어씀 ${n('overwritten')}` }), el('span.rev', { text: `되돌림 ${n('reverted')}` }),
        ]));
      } catch { /* 상태 없이 */ }
    }
    const LIMIT = 30;
    for (const ch of d.changes.slice(0, LIMIT)) body.append(this.#changeRow(ch, d.names, states?.get(ch.seq)));
    if (d.changes.length > LIMIT) body.append(el('div.hc-meta', { text: `… 그 밖에 ${d.changes.length - LIMIT}칸` }));
    if (c.kind === 'init') { body.append(el('div.hc-meta', { text: '이 앞은 기록이 없습니다. 이 시점의 데이터 전체가 기준입니다.' })); }
    // 합치기 — 브랜치에서 가져온 기록들(Claude 기록이면 지시·이유와 함께, 하나씩 되돌릴 수 있다)
    if (c.kind === 'merge') {
      let sub = [];
      try { sub = await this.api.merged(c.id); } catch { /* 없음 */ }
      if (sub.length) {
        const box = el('div.hc-sub', {}, [el('div.hc-meta', { text: `브랜치 ⎇ ${c.detail?.branchName ?? ''}에서 온 기록 ${sub.length}개` })]);
        for (const x of sub.slice().reverse()) box.append(this.#commitNode(x));
        body.append(box);
      }
    }
    const acts = el('div.hc-actions');
    if (c.changes) acts.append(el('button.btn.outline', { type: 'button', text: '이 기록 되돌리기', on: { click: () => this.#revert(c) } }));
    if (c.branchId == null) acts.append(el('button.btn.outline', { type: 'button', text: '이 시점으로', on: { click: () => this.#restore(c) } }));
    if (c.branchId == null && this.branchFrom && !document.body.classList.contains('in-branch')) {
      acts.append(el('button.btn.outline', {
        type: 'button', text: '여기서 브랜치 만들기',
        on: { click: () => this.branchFrom({ id: c.id, label: `${whenText(c.createdAt)} ‘${c.message || KIND[c.kind]}’ 때` }) },
      }));
    }
    body.append(acts);
  }

  /** 바뀐 칸 한 줄 — Claude 기록이면 지금 상태, 누르면 그 칸의 계보(처음부터 지금까지 누가 어떻게 바꿨나) */
  #changeRow(ch, names, sv) {
    const STATE = { alive: '살아 있음', overwritten: '그 뒤 덮어씀', reverted: '되돌림' };
    const node = changeNode(ch, names, sv ? `.st-${sv.state}` : '');
    if (sv) {
      const by = sv.by ? ` — ${sv.by.author_kind === 'claude' ? 'Claude' : sv.by.author_kind === 'system' ? '시스템' : '나'} ‘${sv.by.message || KIND[sv.by.kind] || ''}’` : '';
      node.append(el('span.hc-state', { text: STATE[sv.state] + (sv.state === 'overwritten' ? `${by} · 지금 ${fmtValue(ch.tbl, ch.col, sv.now, names)}` : '') }));
    }
    if (ch.col === '*') return node;
    const btn = el('button.hc-lin', { type: 'button', text: '계보', title: '이 칸이 지금 값이 되기까지' });
    node.querySelector('.t').append(btn);
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const open = node.querySelector('.hc-lineage');
      if (open) { open.remove(); return; }
      let rows;
      try { rows = await this.api.lineage(ch.tbl, ch.key, ch.col); } catch (err) { toast(err.message, 'warn'); return; }
      const box = el('div.hc-lineage');
      for (const r of rows) {
        const who = whoOf(r.commit);
        box.append(el('div.hl-row', {}, [
          el(`span.hc-who.${who}`, { text: who === 'claude' ? '✱' : who === 'system' ? '·' : '나' }),
          el('span.hl-msg', { text: `${whenText(r.commit.createdAt)} ${r.commit.message || KIND[r.commit.kind] || ''}${r.commit.branchId != null ? ' (브랜치)' : ''}`,
            title: r.commit.instruction ? `지시: ${r.commit.instruction}` : '' }),
          el('span.hl-v', { text: `${fmtValue(ch.tbl, ch.col, r.before, names)} → ${fmtValue(ch.tbl, ch.col, r.after, names)}` }),
        ]));
      }
      if (!rows.length) box.append(el('div.hc-meta', { text: '기록 없음' }));
      node.append(box);
    });
    return node;
  }

  async #revert(c) {
    let plan;
    await this.before?.();
    try { plan = await this.api.revertPlan(c.id); } catch (err) { toast(err.message, 'warn'); return; }
    const ok = plan.items.filter((x) => x.state === 'ok');
    const conflicts = plan.items.filter((x) => x.state === 'conflict');
    const done = plan.items.filter((x) => x.state === 'done');
    if (!ok.length && !conflicts.length) { toast('이미 다 되돌려져 있습니다'); return; }
    const force = new Set();
    const content = el('div.rv-list');
    if (conflicts.length) {
      content.append(el('p.note', { text: `그 뒤 다른 변경이 같은 칸을 고친 것 ${conflicts.length}개 — 칸마다 고르세요.` }));
      for (const x of conflicts) {
        const sel = el('select', { attrs: { 'aria-label': '이 칸' } }, [
          el('option', { value: 'keep', text: '지금 값 유지' }),
          el('option', { value: 'revert', text: '되돌리기' }),
        ]);
        sel.addEventListener('change', () => { if (sel.value === 'revert') force.add(x.seq); else force.delete(x.seq); });
        const d = describe(x, plan.names);
        content.append(el('div.rv-item', {}, [
          el('div.hc-ch.conflict', {}, [el('span.t', { text: `${d.target} · ${d.field}` }),
            el('span.v', { text: `지금 ${fmtValue(x.tbl, x.col, x.now, plan.names)} · 되돌리면 ${d.from}` })]),
          sel,
        ]));
      }
    }
    if (ok.length) {
      content.append(el('p.note', { text: `되돌릴 칸 ${ok.length}개` }));
      for (const x of ok.slice(0, 20)) content.append(changeNode({ ...x, before: x.after, after: x.before }, plan.names));
      if (ok.length > 20) content.append(el('div.hc-meta', { text: `… 그 밖에 ${ok.length - 20}칸` }));
    }
    if (done.length) content.append(el('p.note', { text: `이미 되돌려진 칸 ${done.length}개는 건너뜁니다.` }));
    const key = await openSheet({
      title: `되돌리기 — ${c.message || KIND[c.kind]}`,
      message: '되돌리기도 새 기록으로 남아, 언제든 다시 되돌릴 수 있습니다.',
      content, wide: true,
      actions: [{ key: 'cancel', label: '취소' }, { key: 'go', label: '되돌리기', cta: true }],
    });
    if (key !== 'go') return;
    try {
      const r = await this.api.revert(c.id, [...force]);
      toast(r.applied ? `${r.applied}칸을 되돌렸습니다` : '되돌린 칸이 없습니다');
      await this.afterWide?.();
      this.refreshCount();
      this.render();
    } catch (err) { toast(`되돌리지 못했습니다: ${err.message}`, 'warn'); }
  }

  async #restore(c) {
    let plan;
    await this.before?.();
    try { plan = await this.api.restorePlan(c.id); } catch (err) { toast(err.message, 'warn'); return; }
    if (!plan.count) { toast('지금 데이터가 그 시점과 같습니다'); return; }
    const ok = await askConfirm({
      title: '이 시점으로',
      message: `${whenText(c.createdAt)} ‘${c.message || KIND[c.kind]}’ 때로 데이터 전체를 되돌립니다 — ${plan.count}칸, 보드 ${plan.boards.length}개. `
        + '먼저 DB를 백업하고, 이것도 새 기록으로 남아 다시 되돌릴 수 있습니다.',
      confirmLabel: '이 시점으로',
    });
    if (!ok) return;
    try {
      const r = await this.api.restore(c.id);
      toast(`${r.applied}칸을 그 시점으로 되돌렸습니다`);
      await this.afterWide?.();
      this.refreshCount();
      this.render();
    } catch (err) { toast(`되돌리지 못했습니다: ${err.message}`, 'warn'); }
  }
}
