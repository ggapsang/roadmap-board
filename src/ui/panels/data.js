/**
 * 데이터 패널 — 표시 기간, JSON 반출/반입(반입은 YAML도), AI용 반출(YAML), 변경 이력, 초기화.
 * 변경 이력 섹션은 SQLite(Electron)에서만 나타난다.
 */
import { exportMemos, exportJsonText, exportAiText, aiFileName, parseDocText } from '../export.js';
import { SEED } from '../../config/seed.js';
import { prepare, reidentify } from '../../core/schema.js';
import { $, el, clear, button } from '../dom.js';
import { toast } from '../toast.js';

export class DataPanel {
  constructor({ store, view, panels, adapter, onReplaced }) {
    Object.assign(this, { store, view, panels, adapter, onReplaced });
    this.#bind();
  }

  #bind() {
    $('d-start').addEventListener('change', () => this.#setRange('start', $('d-start').value));
    $('d-end').addEventListener('change', () => this.#setRange('end', $('d-end').value));

    $('d-trim').addEventListener('click', () => this.#trim());
    $('d-copy').addEventListener('click', () => this.#copy());
    $('d-load').addEventListener('click', () => this.#applyJson());
    $('d-reset').addEventListener('click', () => this.#reset());

    $('d-export').addEventListener('click', () => this.#exportFile());
    $('d-memos').addEventListener('change', (e) => exportMemos.set(e.target.checked));
    $('d-import').addEventListener('click', () => this.#importFile());
    $('d-ai').addEventListener('click', () => this.exportAi());
  }

  open() {
    $('d-json').value = this.store.toJSON();
    this.syncRange();
    this.#renderHistory();
    this.panels.open('pData');
  }

  syncRange() {
    $('d-start').value = this.store.meta.start;
    $('d-end').value = this.store.meta.end;
  }

  #setRange(which, value) {
    if (!value) return;
    const meta = this.store.meta;
    if (which === 'start' && value >= meta.end) { toast('시작일은 종료일보다 앞서야 합니다', 'warn'); this.syncRange(); return; }
    if (which === 'end' && value <= meta.start) { toast('종료일은 시작일보다 뒤여야 합니다', 'warn'); this.syncRange(); return; }
    this.store.commit('표시 기간', (doc) => { doc.meta[which] = value; });
    this.onReplaced?.();
  }

  /**
   * 표시 기간을 실제 일정 범위에 맞춘다 — 맨 앞·뒤의 빈 구간을 없앤다.
   * 내보내기(PNG) 때 빈 칸이 과도한 문제를 없앤다. ISO 문자열 비교 = 날짜순.
   */
  #trim() {
    const items = this.store.items;
    if (!items.length) { toast('일정이 없어 자를 수 없습니다', 'warn'); return; }
    let min = null, max = null;
    for (const it of items) {
      if (it.s && (min === null || it.s < min)) min = it.s;
      const e = it.e || it.s;
      if (e && (max === null || e > max)) max = e;
    }
    if (!min || !max) return;
    if (min === this.store.meta.start && max === this.store.meta.end) {
      toast('이미 일정에 맞춰져 있습니다');
      return;
    }
    this.store.commit('여백 자르기', (doc) => { doc.meta.start = min; doc.meta.end = max; });
    this.syncRange();
    this.onReplaced?.();
    toast('일정 범위에 맞춰 여백을 잘랐습니다');
  }

  async #copy() {
    try {
      await navigator.clipboard.writeText($('d-json').value);
      toast('클립보드에 복사했습니다');
    } catch {
      $('d-json').select();
      toast('Ctrl+C로 복사해 주세요');
    }
  }

  #applyJson() {
    let parsed;
    try {
      parsed = JSON.parse($('d-json').value);
    } catch {
      toast('JSON 형식을 확인해 주세요', 'warn');
      return;
    }
    this.#replace(this.#adoptIds(parsed), 'JSON 적용');
  }

  /**
   * 밖에서 온 문서 — 지금 보드에 없던 카드·태스크·트랙 id에 새 id를 준다(docs/SAVE.md §8). 다른 보드에서
   * 반출한 JSON이나 예시 로드맵(e1…)의 id가 다른 보드 이벤트를 덮어쓰거나 몰래 공유하지 않게.
   * 지금 보드에 있던 id는 그대로 — JSON을 고쳐 적용하면 같은 이벤트를 고친 것이다.
   */
  #adoptIds(raw) {
    const { doc, error } = prepare(raw);
    if (error || !doc) return raw;                 // 형식 오류는 store.replace가 알린다
    const have = new Set(this.store.tracks.map((t) => t.id));
    for (const it of this.store.items) {
      have.add(it.id);
      for (const t of (it.tasks ?? [])) have.add(t.id);
    }
    return reidentify(doc, { only: (id) => !have.has(id) });
  }

  #replace(raw, label) {
    const { ok, error, warnings } = this.store.replace(raw, label);
    if (!ok) { toast(error, 'warn'); return false; }
    this.onReplaced?.();
    this.panels.close();
    if (warnings.length) toast(`적용했습니다 · 보정 ${warnings.length}건: ${warnings[0]}`, 'warn');
    else toast('데이터를 적용했습니다');
    return true;
  }

  #reset() {
    if (!confirm('기본 로드맵으로 되돌립니다. 현재 편집 내용은 사라집니다.')) return;
    if (this.#replace(this.#adoptIds(structuredClone(SEED)), '기본 로드맵 복원')) {
      toast('기본 로드맵으로 복원했습니다');
    }
  }

  // ── 파일 반출입 (Electron) ──────────────────────────────

  async #exportFile() {
    const json = exportJsonText(this.store);          // 메모는 '메모 포함'일 때만
    const name = `roadmap-${new Date().toISOString().slice(0, 10)}.json`;

    if (this.adapter.exportJson) {
      const saved = await this.adapter.exportJson(json, name);
      if (saved) toast('저장했습니다: ' + saved);
      return;
    }
    // 브라우저 폴백
    const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
    const a = el('a', { href: url, download: name });
    a.click();
    URL.revokeObjectURL(url);
    toast('파일을 내려받았습니다');
  }

  /**
   * AI용 반출 — 읽는 법·고치는 법을 주석으로 앞에 붙인 YAML(export.js exportAiText). 도구 모음 내보내기 메뉴도 이것을 부른다.
   * 메모는 JSON 반출과 같은 설정을 따른다.
   */
  async exportAi() {
    const text = await exportAiText(this.store);
    const name = aiFileName(this.store);
    if (this.adapter.exportJson) {
      const saved = await this.adapter.exportJson(text, name);
      if (saved) toast('저장했습니다: ' + saved);
      return;
    }
    const url = URL.createObjectURL(new Blob([text], { type: 'application/yaml' }));
    const a = el('a', { href: url, download: name });
    a.click();
    URL.revokeObjectURL(url);
    toast('파일을 내려받았습니다');
  }

  /** 반입 — JSON 반출 파일이든 AI가 고쳐 돌려준 YAML이든(parseDocText) */
  #applyText(text) {
    let raw;
    try { raw = parseDocText(text); }
    catch (err) {
      // 읽지 못한 위치를 보여 준다 — 그대로 AI에게 전해 고치게 할 수 있다
      const why = String(err?.message ?? err).split('\n')[0];
      toast(`JSON·YAML 형식을 읽지 못했습니다: ${why}`, 'warn');
      return;
    }
    this.#replace(this.#adoptIds(this.#keepUnstated(raw)), '파일 반입');
  }

  /**
   * 파일에 **키가 아예 없는** 화면 값은 지금 보드 것을 그대로 둔다 — AI는 '무시해도 되는' 화면 값(화살표 모양·구간·메모·카드 크기 등)을
   * 줄여 돌려주기 쉽고, 반입은 보드를 파일 내용으로 바꾸므로 그대로 두면 지워진다. 키가 있으면(빈 목록이라도) 파일대로.
   * 일정·관계·트랙 목록 같은 본질은 손대지 않는다 — 빠진 일정은 정말로 보드에서 빠진다. 메모를 빼고 반출한 파일도 이 길로 메모가 남는다.
   */
  #keepUnstated(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
    const cur = JSON.parse(this.store.toJSON(0));
    if (!('bands' in raw) && cur.bands) raw.bands = cur.bands;
    if (raw.meta && typeof raw.meta === 'object') {
      for (const k of ['display', 'arrows', 'memos', 'hidden', 'hiddenTracks']) {
        if (!(k in raw.meta) && k in (cur.meta ?? {})) raw.meta[k] = cur.meta[k];
      }
    }
    const curItems = new Map((cur.items ?? []).map((it) => [it.id, it]));
    for (const it of Array.isArray(raw.items) ? raw.items : []) {
      const was = it && typeof it === 'object' ? curItems.get(it.id) : null;
      if (!was?.place) continue;
      if (!it.place || typeof it.place !== 'object') it.place = {};
      // 트랙(t·tracks·sp)은 한 덩어리 — 하나라도 적었으면 나머지를 옛 값으로 채우지 않는다(t만 바꿔 옮겼는데 옛 tracks가 붙어 두 트랙에 걸치지 않게)
      const moved = ['t', 'tracks', 'sp'].some((k) => k in it.place || k in it);
      for (const [k, v] of Object.entries(was.place)) {
        if (k in it.place || k in it) continue;
        if (moved && (k === 't' || k === 'tracks' || k === 'sp')) continue;
        it.place[k] = v;
      }
    }
    const curTracks = new Map((cur.tracks ?? []).map((t) => [t.id, t]));
    for (const t of Array.isArray(raw.tracks) ? raw.tracks : []) {
      const was = t && typeof t === 'object' ? curTracks.get(t.id) : null;
      if (!was) continue;
      for (const k of ['w', 'fill', 'axis']) if (!(k in t) && k in was) t[k] = was[k];
    }
    return raw;
  }

  async #importFile() {
    if (this.adapter.importJson) {
      const text = await this.adapter.importJson();
      if (text) this.#applyText(text);
      return;
    }
    const input = el('input', { type: 'file', accept: '.json,.yaml,.yml,application/json,application/yaml' });
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      if (file) this.#applyText(await file.text());
    });
    input.click();
  }

  // ── 변경 이력 (SQLite 전용) ─────────────────────────────

  async #renderHistory() {
    const section = $('d-history');
    if (!this.adapter.hasHistory) { section.hidden = true; return; }
    section.hidden = false;

    const list = $('d-revisions');
    clear(list);
    let rows = [];
    try { rows = await this.adapter.listRevisions(30); } catch { /* noop */ }

    if (!rows.length) {
      list.append(el('p.note', { text: '아직 저장된 이력이 없습니다.' }));
      return;
    }

    for (const row of rows) {
      list.append(el('div.trow', {}, [
        el('div.names', {}, [
          el('span', { text: row.created_at, style: { fontSize: '12px', fontWeight: '500' } }),
          el('span', { text: `${row.items}건${row.label ? ' · ' + row.label : ''}`, style: { fontSize: '11px', color: 'var(--text-tertiary)' } }),
        ]),
        button({ className: 'btn outline', label: '복원', onClick: () => this.#restore(row.id) }),
      ]));
    }
  }

  async #restore(id) {
    if (!confirm('이 시점으로 되돌립니다. 현재 내용은 되돌리기(Ctrl+Z)로 복구할 수 있습니다.')) return;
    const doc = await this.adapter.getRevision(id);
    if (!doc) { toast('이력을 찾을 수 없습니다', 'warn'); return; }
    // 같은 보드의 역사라 id를 그대로 쓴다 — 휴지통에 간 것이 제자리로 돌아온다.
    this.#replace(doc, '이력 복원');
  }
}
