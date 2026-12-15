/**
 * 커밋(변경 기록) — docs/BRANCH.md §4·§5·§8·§9·§10.
 *
 * 저장은 그대로 실시간이다(작업 폴더). 커밋은 지점에서만 남는다: 사용자의 '변경 기록 저장', 브랜치·합치기·되돌리기 직전의
 * '내 작업', DB 전체 작업 앞뒤, Claude의 변경 호출. 커밋 = 마지막 커밋 때 데이터(head)와 지금의 칸 차이 + 누가·왜.
 * 같은 칸을 여러 번 고쳐도 마지막 값만 남는다. 저장 경로(repo.save)는 건드리지 않는다 — 어떤 길로 바뀌었든 다음 커밋에 든다.
 *
 * 메인 DB와 브랜치 파일이 같은 표를 쓴다 — 한 DB 안의 커밋 줄기는 branch_id가 NULL인 것(브랜치 파일 안에서는 그 브랜치의 줄기).
 * 메인 DB에서 branch_id가 있는 커밋은 합칠 때 옮겨 온 브랜치 커밋의 사본(계보용)이다.
 */
import {
  readSnapshot, diffSnapshots, applyToSnapshot, cloneSnapshot, pack, unpack, cellOf, sameValue, writeCells,
  emptySnapshot, keyParts,
} from './snapshot.js';

const CHECKPOINT_EVERY = 50;
const hhmm = (s) => (s ? s.slice(11, 16) : '');

export class History {
  /** @param db better-sqlite3 · opts.author 사용자 이름(빈 값 = '나') */
  constructor(db, opts = {}) {
    this.db = db;
    this.author = opts.author ?? '';
  }

  // ── 머리 ─────────────────────────────────────────────────────────

  /** 처음이면 지금 데이터를 첫 커밋('시작')으로 잡는다 — 그 앞은 기록이 없다 */
  ensureInit() {
    if (this.#head()) return;
    const snap = readSnapshot(this.db);
    this.db.transaction(() => {
      const id = this.db.prepare(`INSERT INTO "commit" (kind, author_kind, message) VALUES ('init', 'system', '기록 시작')`).run().lastInsertRowid;
      const data = pack(snap);
      this.db.prepare('INSERT INTO checkpoint (commit_id, data) VALUES (?, ?)').run(id, data);
      this.db.prepare('INSERT OR REPLACE INTO history_head (id, commit_id, data) VALUES (1, ?, ?)').run(id, data);
    })();
  }

  #head() { return this.db.prepare('SELECT commit_id, data FROM history_head WHERE id = 1').get() ?? null; }
  headSnapshot() { const h = this.#head(); return h ? unpack(h.data) : emptySnapshot(); }
  headId() { return this.#head()?.commit_id ?? null; }

  /** 마지막 커밋 뒤 바뀐 칸 */
  pending() {
    this.ensureInit();
    const now = readSnapshot(this.db);
    const changes = diffSnapshots(this.headSnapshot(), now);
    const last = this.db.prepare('SELECT created_at FROM "commit" WHERE id = ?').get(this.headId());
    return { changes, now, since: last?.created_at ?? null };
  }

  pendingSummary(limit = 40) {
    const { changes, now, since } = this.pending();
    const before = this.headSnapshot();
    return {
      count: changes.length, since,
      boards: this.#boardsOf(changes, before, now),
      changes: changes.slice(0, limit),
      names: this.#names(changes, before, now),
    };
  }

  // ── 커밋 ─────────────────────────────────────────────────────────

  /**
   * 지금 데이터를 커밋한다. 바뀐 칸이 없으면 만들지 않는다(null).
   * @param o {kind, message, authorKind, author, instruction, reason, mergeParentId, revertsId, detail}
   */
  commit(o = {}) {
    this.ensureInit();
    const before = this.headSnapshot();
    const now = readSnapshot(this.db);
    const changes = diffSnapshots(before, now);
    if (!changes.length && !o.force) return null;
    const parent = this.headId();
    const last = this.db.prepare('SELECT created_at FROM "commit" WHERE id = ?').get(parent);
    const boards = this.#boardsOf(changes, before, now);
    let id;
    this.db.transaction(() => {
      id = this.db.prepare(`
        INSERT INTO "commit" (kind, author_kind, author, message, instruction, reason, parent_id, merge_parent_id, reverts_id,
                              detail_json, changes, boards_json, started_at)
        VALUES (@kind, @ak, @author, @message, @instruction, @reason, @parent, @mp, @rv, @detail, @n, @boards, @started)
      `).run({
        kind: o.kind ?? 'manual', ak: o.authorKind ?? 'user', author: o.author ?? this.author,
        message: o.message ?? '', instruction: o.instruction ?? null, reason: o.reason ?? null,
        parent, mp: o.mergeParentId ?? null, rv: o.revertsId ?? null,
        detail: o.detail ? JSON.stringify(o.detail) : null, n: changes.length,
        boards: JSON.stringify(boards), started: last?.created_at ?? null,
      }).lastInsertRowid;
      const ins = this.db.prepare('INSERT INTO commit_change (commit_id, seq, tbl, key, col, before, after) VALUES (?, ?, ?, ?, ?, ?, ?)');
      changes.forEach((c, i) => ins.run(id, i, c.tbl, c.key, c.col, enc(c.before), enc(c.after)));
      const insB = this.db.prepare('INSERT OR IGNORE INTO commit_board (commit_id, board_id) VALUES (?, ?)');
      for (const b of boards) insB.run(id, b);
      const data = pack(now);
      const n = this.db.prepare('SELECT COUNT(*) n FROM "commit" WHERE branch_id IS NULL').get().n;
      if (n % CHECKPOINT_EVERY === 0) this.db.prepare('INSERT INTO checkpoint (commit_id, data) VALUES (?, ?)').run(id, data);
      this.db.prepare('UPDATE history_head SET commit_id = ?, data = ? WHERE id = 1').run(id, data);
    })();
    return this.get(id);
  }

  /** 아직 안 남긴 내 편집을 '내 작업'으로 — 브랜치·합치기·되돌리기·DB 전체 작업 직전 */
  autoCommit() {
    const last = this.db.prepare('SELECT created_at FROM "commit" WHERE id = ?').get(this.headId());
    const now = new Date();
    const t = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const from = last?.created_at?.slice(0, 10) === localDate(now) ? hhmm(last.created_at) : null;
    return this.commit({ kind: 'auto', message: from ? `내 작업 (${from}–${t})` : `내 작업 (~${t})` });
  }

  // ── 읽기 ─────────────────────────────────────────────────────────

  get(id) {
    const c = this.db.prepare('SELECT * FROM "commit" WHERE id = ?').get(id);
    return c ? row(c) : null;
  }

  /** 줄기의 커밋들(새것 먼저). filter: {boardId, authorKind, before(id), limit} */
  list(f = {}) {
    const where = ['c.branch_id IS NULL'];
    const args = {};
    if (f.authorKind) { where.push('c.author_kind = @ak'); args.ak = f.authorKind; }
    if (f.before) { where.push('c.id < @before'); args.before = f.before; }
    if (f.boardId != null) { where.push('EXISTS (SELECT 1 FROM commit_board b WHERE b.commit_id = c.id AND b.board_id = @bid)'); args.bid = f.boardId; }
    const rows = this.db.prepare(`SELECT c.* FROM "commit" c WHERE ${where.join(' AND ')} ORDER BY c.id DESC LIMIT ${Math.min(f.limit ?? 100, 500)}`).all(args);
    return rows.map(row);
  }

  changesOf(id) {
    return this.db.prepare('SELECT seq, tbl, key, col, before, after FROM commit_change WHERE commit_id = ? ORDER BY seq').all(id)
      .map((r) => ({ seq: r.seq, tbl: r.tbl, key: r.key, col: r.col, before: dec(r.before), after: dec(r.after) }));
  }

  /** 커밋 하나 + 바뀐 칸 + 이름표(이벤트 제목·보드 이름) */
  detail(id) {
    const c = this.get(id);
    if (!c) return null;
    const changes = this.changesOf(id);
    const now = readSnapshot(this.db);
    return { commit: c, changes, names: this.#names(changes, now) };
  }

  /** 커밋 X 때 데이터 — 가까운 체크포인트에서 앞으로 */
  snapshotAt(id) {
    const cp = this.db.prepare('SELECT commit_id, data FROM checkpoint WHERE commit_id <= ? ORDER BY commit_id DESC LIMIT 1').get(id);
    if (!cp) throw new Error('그 시점의 기록이 없습니다');
    const snap = unpack(cp.data);
    const ids = this.db.prepare('SELECT id FROM "commit" WHERE branch_id IS NULL AND id > ? AND id <= ? ORDER BY id').all(cp.commit_id, id);
    for (const { id: cid } of ids) applyToSnapshot(snap, this.changesOf(cid), 'after');
    return snap;
  }

  /** 칸 하나의 계보 — 그 칸(또는 그 행)을 바꾼 커밋들, 오래된 것부터 */
  lineage(tbl, key, col) {
    const rows = this.db.prepare(`
      SELECT c.*, cc.col AS ccol, cc.before AS cb, cc.after AS ca FROM commit_change cc JOIN "commit" c ON c.id = cc.commit_id
      WHERE cc.tbl = ? AND cc.key = ? AND (cc.col = ? OR cc.col = '*') ORDER BY c.id
    `).all(tbl, key, col);
    return rows.map((r) => ({
      commit: row(r), col: r.ccol,
      before: r.ccol === '*' ? (dec(r.cb)?.[col] ?? null) : dec(r.cb),
      after: r.ccol === '*' ? (dec(r.ca)?.[col] ?? null) : dec(r.ca),
    }));
  }

  /** 커밋의 칸들이 지금 어떤가 — 살아 있음 / 그 뒤 덮어씀 / 되돌림(이미 전 값) */
  survival(id) {
    const changes = this.changesOf(id);
    const now = readSnapshot(this.db);
    const later = this.db.prepare(`
      SELECT c.id, c.kind, c.author_kind, c.author, c.message, c.created_at FROM commit_change cc JOIN "commit" c ON c.id = cc.commit_id
      WHERE cc.tbl = ? AND cc.key = ? AND (cc.col = ? OR cc.col = '*') AND c.id > ? AND c.branch_id IS NULL ORDER BY c.id DESC LIMIT 1
    `);
    const out = changes.map((ch) => {
      const cur = cellOf(now, ch);
      const state = sameValue(cur, ch.after) ? 'alive' : sameValue(cur, ch.before) ? 'reverted' : 'overwritten';
      const by = state === 'alive' ? null : later.get(ch.tbl, ch.key, ch.col, id) ?? null;
      return { ...ch, now: cur, state, by };
    });
    return { commit: this.get(id), changes: out, names: this.#names(changes, now) };
  }

  // ── 되돌리기 · 이 시점으로 ───────────────────────────────────────

  /** 커밋 되돌리기 미리보기 — 칸마다 ok(되돌릴 수 있음) / done(이미 전 값) / conflict(그 뒤 다른 값) */
  revertPlan(id) {
    const changes = this.changesOf(id);
    const now = readSnapshot(this.db);
    const items = changes.map((ch) => {
      const cur = cellOf(now, ch);
      const state = sameValue(cur, ch.after) ? 'ok' : sameValue(cur, ch.before) ? 'done' : 'conflict';
      return { ...ch, now: cur, state };
    });
    return { commit: this.get(id), items, names: this.#names(changes, now) };
  }

  /**
   * 커밋 되돌리기 — 충돌 칸은 force(seq 목록)에 든 것만 되돌리고 나머지는 지금 값 유지.
   * 먼저 안 남긴 편집을 '내 작업'으로 남기고, 결과는 되돌리기 커밋(그것도 다시 되돌릴 수 있다).
   */
  revert(id, force = []) {
    const target = this.get(id);
    if (!target) throw new Error('커밋을 찾을 수 없습니다');
    this.autoCommit();
    const plan = this.revertPlan(id);
    const pickSet = new Set(force);
    const todo = plan.items.filter((x) => x.state === 'ok' || (x.state === 'conflict' && pickSet.has(x.seq)));
    if (!todo.length) return { commit: null, applied: 0, skipped: plan.items.length };
    this.db.transaction(() => writeCells(this.db, todo, todo.map((x) => x.before)))();
    const c = this.commit({
      kind: 'revert', revertsId: id,
      message: `되돌리기: ${target.message || kindLabel(target)}`,
      detail: { kept: plan.items.filter((x) => x.state === 'conflict' && !pickSet.has(x.seq)).map((x) => x.seq) },
    });
    return { commit: c, applied: todo.length, skipped: plan.items.length - todo.length };
  }

  /** 이 시점으로 미리보기 — 지금 → 커밋 X 때 데이터의 칸 차이 */
  restorePlan(id) {
    const target = this.snapshotAt(id);
    const now = readSnapshot(this.db);
    const changes = diffSnapshots(now, target);
    return { commit: this.get(id), count: changes.length, boards: this.#boardsOf(changes, now, target), changes: changes.slice(0, 60), names: this.#names(changes, now, target) };
  }

  /** 이 시점으로 — 데이터 전체를 커밋 X 때로 되쓴다(하나의 restore 커밋). 호출하는 쪽이 먼저 백업한다 */
  restore(id) {
    const target = this.get(id);
    if (!target) throw new Error('커밋을 찾을 수 없습니다');
    this.autoCommit();
    const snap = this.snapshotAt(id);
    const changes = diffSnapshots(readSnapshot(this.db), snap);
    if (!changes.length) return { commit: null, applied: 0 };
    this.db.transaction(() => writeCells(this.db, changes, changes.map((c) => c.after)))();
    const c = this.commit({ kind: 'restore', revertsId: id, message: `이 시점으로: ${fmtWhen(target.createdAt)} ${target.message || kindLabel(target)}` });
    return { commit: c, applied: changes.length };
  }

  // ── 도움 ─────────────────────────────────────────────────────────

  /** 바뀐 칸을 보는 보드들 — 포함을 거슬러 보드 루트까지(전·후 두 스냅샷의 포함을 합쳐서) */
  #boardsOf(changes, ...snaps) {
    const parents = new Map();
    const rootBoard = new Map();
    for (const s of snaps) {
      for (const k of Object.keys(s.rows.containment)) {
        const { parent_id: p, child_id: c } = keyParts('containment', k);
        if (!parents.has(c)) parents.set(c, new Set());
        parents.get(c).add(p);
      }
      for (const [k, b] of Object.entries(s.rows.board)) if (b.root_event_id) rootBoard.set(b.root_event_id, Number(k));
    }
    const memo = new Map();
    const reach = (id) => {
      if (memo.has(id)) return memo.get(id);
      const out = new Set();
      memo.set(id, out);
      const stack = [id], seen = new Set();
      while (stack.length) {
        const x = stack.pop();
        if (seen.has(x)) continue;
        seen.add(x);
        if (rootBoard.has(x)) out.add(rootBoard.get(x));
        for (const p of parents.get(x) ?? []) stack.push(p);
      }
      return out;
    };
    const boards = new Set();
    for (const ch of changes) {
      let ids = [];
      if (ch.tbl === 'board' || ch.tbl === 'band' || ch.tbl === 'org') { boards.add(Number(ch.key)); continue; }
      if (ch.tbl === 'event') ids = [ch.key];
      else if (ch.tbl === 'containment' || ch.tbl === 'disp') ids = [keyParts(ch.tbl, ch.key).parent_id];
      else if (ch.tbl === 'rel') {
        const r = ch.after ?? ch.before ?? {};
        const cur = snaps.map((s) => s.rows.rel[ch.key]).find(Boolean) ?? {};
        ids = [r.from_id ?? cur.from_id, r.to_id ?? cur.to_id].filter(Boolean);
      }
      for (const id of ids) for (const b of reach(id)) boards.add(b);
    }
    return [...boards].sort((a, b) => a - b);
  }

  /** 이름표 — 바뀐 칸이 가리키는 이벤트 제목·보드 이름(스냅샷들에서 찾는다, 앞의 것 먼저) */
  #names(changes, ...snaps) {
    const events = {}, boards = {};
    const title = (id) => {
      if (id in events) return;
      for (const s of snaps) { const e = s.rows.event[id]; if (e) { events[id] = e.title; return; } }
      for (const ch of changes) if (ch.tbl === 'event' && ch.key === id && ch.col === '*') { events[id] = (ch.before ?? ch.after)?.title ?? ''; return; }
      events[id] = null;
    };
    for (const ch of changes) {
      if (ch.tbl === 'event') title(ch.key);
      else if (ch.tbl === 'containment' || ch.tbl === 'disp') { const k = keyParts(ch.tbl, ch.key); title(k.parent_id); title(k.child_id); }
      else if (ch.tbl === 'rel') { const r = ch.after ?? ch.before ?? snaps.map((s) => s.rows.rel[ch.key]).find(Boolean) ?? {}; if (r.from_id) title(r.from_id); if (r.to_id) title(r.to_id); }
    }
    for (const s of snaps) for (const [k, b] of Object.entries(s.rows.board)) boards[k] ??= b.name;
    for (const ch of changes) if (ch.tbl === 'board' && ch.col === '*') boards[ch.key] ??= (ch.before ?? ch.after)?.name;
    return { events, boards };
  }
}

const enc = (v) => (v == null ? null : JSON.stringify(v));
const dec = (s) => (s == null ? null : JSON.parse(s));
const localDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const fmtWhen = (s) => (s ? `${s.slice(5, 10).replace('-', '.')} ${s.slice(11, 16)}` : '');

const KIND_LABEL = { init: '기록 시작', manual: '변경 기록', auto: '내 작업', op: '작업', revert: '되돌리기', restore: '이 시점으로', merge: '합치기', pull: '가져오기', claude: 'Claude' };
const kindLabel = (c) => KIND_LABEL[c.kind] ?? c.kind;

function row(c) {
  return {
    id: c.id, branchId: c.branch_id, kind: c.kind, authorKind: c.author_kind, author: c.author, message: c.message,
    instruction: c.instruction, reason: c.reason, parentId: c.parent_id, mergeParentId: c.merge_parent_id,
    revertsId: c.reverts_id, detail: c.detail_json ? JSON.parse(c.detail_json) : null, changes: c.changes,
    boards: c.boards_json ? JSON.parse(c.boards_json) : [], startedAt: c.started_at, createdAt: c.created_at,
  };
}
