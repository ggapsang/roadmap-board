/**
 * 브랜치 화면 — docs/BRANCH.md §6·§7.
 *   탭 줄 맨 앞 '메인 ▾' / '⎇ 브랜치 이름 ▾' — 메인·브랜치 오가기, 새 브랜치, (브랜치 안에서) 메인에서 가져오기·메인에 합치기·이름·닫기
 *   브랜치 만들기 — 이름 · 범위(전체 / 고른 보드) · 시작 시점(지금 / 고른 커밋)
 *   합치기 — 이번에 합칠 보드 고르기 → 카드·보드 묶음마다 넣기/빼기, 충돌 칸마다 고르기(기본 메인 값 유지) → 합치기 메시지
 * 창 하나는 메인 또는 브랜치 하나를 연다 — 오가면 창을 다시 불러 그 저장소로 연다(쓰던 것은 먼저 저장).
 * 브랜치는 이벤트도 관계도 아니다(작업 기록).
 */
import { el, clear } from './dom.js';
import { toast } from './toast.js';
import { openSheet, askText, askConfirm } from './dialog.js';
import { describe } from './history.js';

const pad = (n) => String(n).padStart(2, '0');
const stamp = () => { const d = new Date(); return `${pad(d.getMonth() + 1)}.${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const STATUS = { open: '작업 중', merged: '다 합침', closed: '닫힘' };

export class BranchUI {
  /**
   * @param o {api: preload branch, adapter, tabs, before: 쓰던 것 저장, afterWide: 열린 보드 다시 읽기}
   */
  constructor({ api, adapter, tabs, before, afterWide }) {
    Object.assign(this, { api, adapter, tabs, before, afterWide });
    this.current = null;
    this.btn = el('button.store-btn', { type: 'button', attrs: { 'aria-haspopup': 'true', 'aria-expanded': 'false' } });
    this.pop = el('div.menu-pop.store-pop', { hidden: true, attrs: { role: 'menu' } });
    this.lead = el('div.store-lead', {}, [this.btn]);
    document.body.append(this.pop);
    this.btn.addEventListener('click', (e) => { e.stopPropagation(); this.pop.hidden ? this.#openMenu() : this.#closeMenu(); });
    this.pop.addEventListener('click', (e) => e.stopPropagation());
    document.addEventListener('click', () => this.#closeMenu());
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') this.#closeMenu(); });
    tabs.lead = this.lead;
    tabs.render();
  }

  async init() {
    try { this.current = await this.api.current(); } catch { this.current = null; }
    document.body.classList.toggle('in-branch', !!this.current);
    this.#label();
    if (this.current) document.title = `WOLFPACK — 브랜치 ${this.current.name}`;
  }

  #label() {
    clear(this.btn);
    if (this.current) {
      this.btn.classList.add('branch');
      this.btn.title = `브랜치 ‘${this.current.name}’ — 메인과 따로 고칩니다. 눌러 합치기·가져오기·메인으로`;
      this.btn.append(el('span.store-mark', { text: '⎇' }), el('span.store-name', { text: this.current.name }), el('span.store-caret', { text: '▾' }));
    } else {
      this.btn.classList.remove('branch');
      this.btn.title = '메인 — 브랜치를 만들거나 열려면 누르세요';
      this.btn.append(el('span.store-name', { text: '메인' }), el('span.store-caret', { text: '▾' }));
    }
  }

  #closeMenu() { if (!this.pop.hidden) { this.pop.hidden = true; this.btn.setAttribute('aria-expanded', 'false'); } }

  async #openMenu() {
    const r = this.btn.getBoundingClientRect();
    Object.assign(this.pop.style, { left: `${Math.round(r.left)}px`, top: `${Math.round(r.bottom + 4)}px` });
    clear(this.pop);
    this.pop.hidden = false;
    this.btn.setAttribute('aria-expanded', 'true');
    let list = { branches: [] };
    try { list = await this.api.list(); } catch (err) { toast(err.message, 'warn'); }
    const item = (label, on, { checked = false, note = '' } = {}) => el('button', {
      type: 'button', attrs: { role: 'menuitemradio', 'aria-checked': String(checked) },
      on: { click: () => { this.#closeMenu(); on(); } },
    }, [el('span', { text: label }), note ? el('span.menu-note', { text: note }) : null]);
    this.pop.append(item('메인', () => this.enter(null), { checked: !this.current }));
    for (const b of list.branches) {
      const note = [STATUS[b.status] ?? b.status, b.scope ? `보드 ${b.scope.length}개` : '전체', b.authorKind === 'claude' ? 'Claude' : null].filter(Boolean).join(' · ');
      this.pop.append(item(`⎇ ${b.name}`, () => this.enter(b.id), { checked: this.current?.id === b.id, note }));
    }
    this.pop.append(el('div.menu-sep'));
    this.pop.append(el('button', { type: 'button', text: '새 브랜치…', on: { click: () => { this.#closeMenu(); this.create(); } } }));
    if (this.current) {
      const id = this.current.id;
      this.pop.append(el('div.menu-sep'));
      this.pop.append(el('button', { type: 'button', text: '메인에서 가져오기…', on: { click: () => { this.#closeMenu(); this.pull(id); } } }));
      this.pop.append(el('button', { type: 'button', text: '메인에 합치기…', on: { click: () => { this.#closeMenu(); this.merge(id); } } }));
      this.pop.append(el('button', { type: 'button', text: '브랜치 이름 바꾸기…', on: { click: () => { this.#closeMenu(); this.rename(id); } } }));
      this.pop.append(el('button', { type: 'button', text: '브랜치 닫기…', on: { click: () => { this.#closeMenu(); this.close(id); } } }));
    }
  }

  /** 이 창을 메인(null)·브랜치로 — 쓰던 것을 저장하고 창을 다시 불러 그 저장소로 연다 */
  async enter(id) {
    if ((this.current?.id ?? null) === (id ?? null)) return;
    await this.before?.();
    const board = this.adapter.projectId ?? null;
    try { await this.api.enter(id, board); } catch (err) { toast(err.message, 'warn'); }
  }

  /** 새 브랜치 — o.fromCommit: 과거 시점(변경 이력에서) */
  async create(o = {}) {
    let projects = [];
    try { projects = await this.adapter.listProjects(); } catch { /* 목록 없음 */ }
    const name = el('input', { type: 'text', value: `브랜치 ${stamp()}`, maxLength: 80, attrs: { 'aria-label': '브랜치 이름' } });
    const cur = this.adapter.projectId;
    const all = el('input', { type: 'radio', name: 'br-scope', checked: cur == null });
    const pick = el('input', { type: 'radio', name: 'br-scope', checked: cur != null });
    const boxes = projects.map((p) => {
      const cb = el('input', { type: 'checkbox', checked: p.id === cur, value: String(p.id) });
      cb.addEventListener('change', () => { pick.checked = true; });
      return el('label.br-board', {}, [cb, el('span', { text: p.name || `보드 ${p.id}` })]);
    });
    const content = el('div.br-form', {}, [
      el('label.br-row', {}, [el('span', { text: '이름' }), name]),
      el('div.br-sect', { text: '범위 — 이 브랜치가 고치고 합칠 보드' }),
      el('label.br-opt', {}, [all, el('span', { text: '전체 (모든 보드)' })]),
      el('label.br-opt', {}, [pick, el('span', { text: '고른 보드만 — 다른 보드는 맥락으로 읽기만' })]),
      el('div.br-boards', {}, boxes),
      el('div.br-sect', { text: o.fromCommit ? `시작 시점 — ${o.fromCommit.label}` : '시작 시점 — 지금 메인' }),
    ]);
    const key = await openSheet({
      title: '새 브랜치', message: '메인 데이터 전체의 작업 사본을 만듭니다. 브랜치에서 고친 것은 메인에 합치기 전까지 메인에 아무 일도 아닙니다.',
      content, wide: true, actions: [{ key: 'cancel', label: '취소' }, { key: 'go', label: '만들고 열기', cta: true }],
    });
    if (key !== 'go') return;
    const scope = all.checked ? null : boxes.map((b) => b.querySelector('input')).filter((x) => x.checked).map((x) => Number(x.value));
    if (scope && !scope.length) { toast('범위에 보드를 하나 이상 고르세요', 'warn'); return; }
    await this.before?.();
    try {
      const b = await this.api.create({ name: name.value, scope, fromCommitId: o.fromCommit?.id ?? null });
      toast(`브랜치 ‘${b.name}’를 만들었습니다`);
      await this.api.enter(b.id, scope?.length ? (scope.includes(cur) ? cur : scope[0]) : cur);
    } catch (err) { toast(`브랜치를 만들지 못했습니다: ${err.message}`, 'warn'); }
  }

  async rename(id) {
    const name = await askText({ title: '브랜치 이름', value: this.current?.name ?? '', confirmLabel: '바꾸기' });
    if (!name) return;
    try { this.current = await this.api.rename(id, name); this.#label(); document.title = `WOLFPACK — 브랜치 ${this.current.name}`; } catch (err) { toast(err.message, 'warn'); }
  }

  async close(id) {
    let st = null;
    try { st = await this.api.status(id); } catch { /* 상태 모름 */ }
    const msg = st?.ahead ? `아직 메인에 안 합친 변경 ${st.ahead}칸이 있습니다. 닫아도 브랜치 파일과 기록은 남지만 목록에서 내려갑니다.` : '목록에서 내립니다. 브랜치 파일과 기록은 남습니다.';
    if (!await askConfirm({ title: `브랜치 ‘${this.current?.name}’ 닫기`, message: msg, confirmLabel: '닫고 메인으로' })) return;
    await this.before?.();
    try { await this.api.close(id); } catch (err) { toast(err.message, 'warn'); }
  }

  // ── 합치기 ─────────────────────────────────────────────────────────

  async merge(id) {
    await this.before?.();
    // 메인 창에서도 합친다(변경 이력의 '아직 합치지 않은 브랜치'에서) — 그땐 목록에서 그 브랜치를 찾는다
    let b = this.current?.id === id ? this.current : null;
    if (!b) { try { b = (await this.api.list()).branches.find((x) => x.id === id) ?? null; } catch { /* 없음 */ } }
    if (!b) { toast('브랜치를 찾을 수 없습니다', 'warn'); return; }
    let boards = b.scope ? [...b.scope] : null;
    let projects = [];
    try { projects = await this.adapter.listProjects(); } catch { /* 이름 없음 */ }
    const nameOf = (bid) => projects.find((p) => p.id === bid)?.name ?? `보드 ${bid}`;
    const ex = new Set(), choose = {};
    const body = el('div.mg');
    const msg = el('input', { type: 'text', maxLength: 200, placeholder: `합치기: ${b.name}`, attrs: { 'aria-label': '합치기 메시지' } });
    let plan = null;

    const render = async () => {
      try { plan = await this.api.mergePlan(id, boards); } catch (err) { clear(body).append(el('p.note', { text: err.message })); return; }
      clear(body);
      if (b.scope && b.scope.length > 1) {
        body.append(el('div.br-sect', { text: '이번에 합칠 보드' }), el('div.mg-boards', {}, b.scope.map((bid) => {
          const cb = el('input', { type: 'checkbox', checked: boards.includes(bid) });
          cb.addEventListener('change', () => { boards = b.scope.filter((x) => (x === bid ? cb.checked : boards.includes(x))); if (!boards.length) { boards = [bid]; cb.checked = true; } render(); });
          return el('label.br-board', {}, [cb, el('span', { text: nameOf(bid) })]);
        })));
      }
      const n = plan.groups.reduce((a, g) => a + g.items.length, 0);
      body.append(el('p.note', { text: n ? `바뀐 칸 ${n}개 · 묶음 ${plan.groups.length}개${plan.same ? ` · 이미 같은 칸 ${plan.same}개` : ''}` : '메인에 넣을 변경이 없습니다' }));
      if (plan.outside) body.append(el('p.note', { text: `범위 밖 변경 ${plan.outside}칸 — 이번엔 안 들어갑니다` }));
      for (const g of plan.groups) {
        const cb = el('input', { type: 'checkbox', checked: !ex.has(g.id) });
        cb.addEventListener('change', () => { if (cb.checked) ex.delete(g.id); else ex.add(g.id); });
        const where = g.boards.map(nameOf).join(', ');
        const lines = g.items.map((it) => this.#line(it, plan.names, choose, { theirs: '브랜치 값으로', ours: '메인 값 유지' }));
        body.append(el('div.mg-group', {}, [
          el('label.mg-head', {}, [cb, el('b', { text: g.title }), el('span.muted', { text: [where, g.conflicts ? `충돌 ${g.conflicts}` : null].filter(Boolean).join(' · ') })]),
          el('div.mg-lines', {}, lines),
        ]));
      }
    };
    await render();
    const content = el('div', {}, [body, el('label.br-row', {}, [el('span', { text: '메시지' }), msg])]);
    const key = await openSheet({
      title: `메인에 합치기 — ⎇ ${b.name}`,
      message: '고른 것만 메인에 넣습니다. 합치기 전에 메인 DB를 백업하고, 합치기도 기록으로 남아 통째로 되돌릴 수 있습니다.',
      content, wide: true, actions: [{ key: 'cancel', label: '취소' }, { key: 'go', label: '합치기', cta: true }],
    });
    if (key !== 'go' || !plan) return;
    try {
      const r = await this.api.merge(id, { boards, exclude: [...ex], choose, message: msg.value });
      const parts = [`${r.applied}칸을 메인에 넣었습니다`];
      if (r.kept) parts.push(`메인 값 유지 ${r.kept}`);
      if (r.failed.length) parts.push(`못 넣은 묶음 ${r.failed.length}`);
      toast(parts.join(' · '), r.failed.length ? 'warn' : '');
      if (r.failed.length) {
        await openSheet({ title: '넣지 못한 것', content: el('div.rv-list', {}, r.failed.map((f) => el('div.hc-ch', {}, [el('span.t', { text: f.title }), el('span.v', { text: f.reason })]))) });
      }
      await this.afterWide?.();
    } catch (err) { toast(`합치지 못했습니다: ${err.message}`, 'warn'); }
  }

  // ── 가져오기 ───────────────────────────────────────────────────────

  async pull(id) {
    await this.before?.();
    let plan;
    try { plan = await this.api.pullPlan(id); } catch (err) { toast(err.message, 'warn'); return; }
    const n = plan.groups.reduce((a, g) => a + g.items.length, 0);
    if (!n) { toast('가져올 메인 변경이 없습니다'); return; }
    const choose = {};
    const content = el('div.mg', {}, [
      el('p.note', { text: `메인에서 바뀐 칸 ${n}개 · 묶음 ${plan.groups.length}개` }),
      ...plan.groups.map((g) => el('div.mg-group', {}, [
        el('div.mg-head', {}, [el('b', { text: g.title }), g.conflicts ? el('span.muted', { text: `충돌 ${g.conflicts}` }) : null]),
        el('div.mg-lines', {}, g.items.map((it) => this.#line(it, plan.names, choose, { theirs: '메인 값으로', ours: '브랜치 값 유지' }))),
      ])),
    ]);
    const key = await openSheet({
      title: '메인에서 가져오기', message: '메인의 새 변경을 이 브랜치에 넣습니다. 충돌 칸은 고른 대로(기본 브랜치 값 유지).',
      content, wide: true, actions: [{ key: 'cancel', label: '취소' }, { key: 'go', label: '가져오기', cta: true }],
    });
    if (key !== 'go') return;
    try {
      const r = await this.api.pull(id, { choose });
      toast(`${r.applied}칸을 가져왔습니다${r.kept ? ` · 브랜치 값 유지 ${r.kept}` : ''}`);
      await this.afterWide?.();
    } catch (err) { toast(`가져오지 못했습니다: ${err.message}`, 'warn'); }
  }

  /** 칸 한 줄 — 충돌이면 고르기(choose[cell] = 'theirs'면 보내는 쪽 값) */
  #line(it, names, choose, labels) {
    const d = describe(it, names);
    const node = el(`div.hc-ch${it.state === 'conflict' || it.state === 'gone' ? '.conflict' : ''}`, {}, [
      el('span.t', { text: `${d.target} · ${d.field}` }),
      d.from || d.to ? el('span.v', {}, [el('s', { text: d.from }), document.createTextNode(` → ${d.to}`)]) : null,
    ]);
    if (it.state === 'gone') node.append(el('span.v', { text: '받는 쪽에서 그 일정이 지워져 넣을 수 없습니다' }));
    if (it.state !== 'conflict') return node;
    const now = describe({ ...it, before: it.now, after: it.now }, names);
    node.append(el('span.v', { text: `지금 받는 쪽 값: ${now.to || '없음'}` }));
    const sel = el('select', {}, [el('option', { value: 'ours', text: labels.ours }), el('option', { value: 'theirs', text: labels.theirs })]);
    sel.addEventListener('change', () => { if (sel.value === 'theirs') choose[it.cell] = 'theirs'; else delete choose[it.cell]; });
    return el('div.rv-item', {}, [node, sel]);
  }
}
