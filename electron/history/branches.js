/**
 * 브랜치 — docs/BRANCH.md §3·§6·§7.
 *
 * 브랜치 = 어느 커밋에서 뜬 DB 데이터 전체의 작업 사본(파일 하나, userData/branches/<id>.db). 메인과 같은 스키마라 BoardRepository가
 * 그대로 연다. 파일 안 `branch_base`가 3방향 합치기의 기준(공통 조상)이고, 합치기·가져오기 뒤 앞으로 당긴다(깃의 merge base처럼).
 * 범위(보드 id 묶음, null = 전체)는 브랜치의 성질이 아니라 거르개 — 합칠 때 그 보드들이 보는 칸만 비교한다.
 *
 * 합치기는 칸 단위: 기준 → 브랜치의 변경마다 메인 지금 값이 기준과 같으면(메인이 안 건드림) 넣고, 이미 같으면 그만, 다르면 충돌
 * (칸마다 고른다, 기본은 메인 값 유지). 묶음(카드 하나·보드 하나)마다 SAVEPOINT로 써 보고, 없는 일정을 가리키거나 포함이 순환하면 그
 * 묶음만 되돌린다. 브랜치·커밋은 이벤트도 관계도 아니다(작업 기록).
 */
import fs from 'node:fs';
import path from 'node:path';
import { History } from './index.js';
import {
  readSnapshot, diffSnapshots, cellOf, sameValue, pack, unpack, writeCells, applyToSnapshot, boardsOfChanges, keyParts,
} from './snapshot.js';

// 브랜치 파일에 옮기지 않는 표(기록·호스팅·옛 스냅샷) — 데이터 표만 남긴다
const CLEAR = ['commit_change', 'commit_board', 'checkpoint', 'history_head', '"commit"', 'branch_base', 'branch', 'hosting_op', 'hosting', 'revision'];
const cellId = (c) => `${c.tbl}\u0001${c.key}\u0001${c.col}`;

export class BranchManager {
  /**
   * @param o.mainDb 메인 DB · o.mainHistory 메인 History · o.dir 브랜치 파일 폴더
   * @param o.openDb (file) => db — 마이그레이션까지(electron/db/index.js openDatabase) · o.makeRepo (db) => BoardRepository
   */
  constructor({ mainDb, mainHistory, dir, openDb, makeRepo }) {
    Object.assign(this, { mainDb, mainHistory, dir, openDb, makeRepo });
    this.cache = new Map();
  }

  // ── 목록 ─────────────────────────────────────────────────────────

  list({ all = false } = {}) {
    const rows = this.mainDb.prepare(`SELECT * FROM branch ${all ? '' : "WHERE status != 'closed'"} ORDER BY id DESC`).all();
    return rows.map(brow);
  }

  get(id) {
    const r = this.mainDb.prepare('SELECT * FROM branch WHERE id = ?').get(id);
    return r ? brow(r) : null;
  }

  /** 브랜치 저장소(연결·저장소·기록) — 처음 쓸 때 연다 */
  ctx(id) {
    let c = this.cache.get(id);
    if (c) return c;
    const b = this.get(id);
    if (!b) throw new Error('브랜치를 찾을 수 없습니다');
    const file = path.join(this.dir, b.file);
    if (!fs.existsSync(file)) throw new Error(`브랜치 파일이 없습니다: ${b.file}`);
    const db = this.openDb(file);
    c = { id, db, history: new History(db), repo: this.makeRepo(db), branch: b };
    c.history.ensureInit(`브랜치 시작: ${b.name}`);
    this.cache.set(id, c);
    return c;
  }

  base(id) {
    const r = this.ctx(id).db.prepare('SELECT data FROM branch_base WHERE id = 1').get();
    if (!r) throw new Error('브랜치 기준이 없습니다');
    return unpack(r.data);
  }
  #setBase(id, snap) {
    this.ctx(id).db.prepare("INSERT OR REPLACE INTO branch_base (id, data, updated_at) VALUES (1, ?, datetime('now','localtime'))").run(pack(snap));
  }

  // ── 만들기·닫기 ───────────────────────────────────────────────────

  /**
   * 브랜치 만들기 — 메인 지금(먼저 '내 작업' 커밋) 또는 과거 커밋에서. 메인은 건드리지 않는다.
   * @param o {name, scope: number[]|null, fromCommitId, authorKind, instruction}
   */
  create({ name, scope = null, fromCommitId = null, authorKind = 'user', instruction = null }) {
    const nm = String(name ?? '').trim() || '새 브랜치';
    if (fromCommitId == null) this.mainHistory.autoCommit();
    const baseCommit = fromCommitId ?? this.mainHistory.headId();
    const snap = fromCommitId == null ? readSnapshot(this.mainDb) : this.mainHistory.snapshotAt(fromCommitId);
    const sc = Array.isArray(scope) && scope.length ? [...new Set(scope.map(Number))] : null;
    const id = Number(this.mainDb.prepare('INSERT INTO branch (name, scope_json, base_commit_id, file, author_kind, instruction) VALUES (?, ?, ?, ?, ?, ?)')
      .run(nm, sc ? JSON.stringify(sc) : null, baseCommit, '', authorKind, instruction).lastInsertRowid);
    fs.mkdirSync(this.dir, { recursive: true });
    const base = `${id}.db`;
    const file = path.join(this.dir, base);
    for (const f of [file, `${file}-wal`, `${file}-shm`]) fs.rmSync(f, { force: true });
    try {
      this.mainDb.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
      const db = this.openDb(file);
      db.transaction(() => {
        for (const t of CLEAR) { try { db.exec(`DELETE FROM ${t}`); } catch { /* 없는 표 */ } }
        if (fromCommitId != null) {                    // 과거 시점 — 그때 데이터로 되쓴다
          const ch = diffSnapshots(readSnapshot(db), snap);
          writeCells(db, ch, ch.map((c) => c.after));
        }
        db.prepare('INSERT INTO branch_base (id, data) VALUES (1, ?)').run(pack(snap));
      })();
      db.exec('VACUUM');
      db.pragma('wal_checkpoint(TRUNCATE)');            // WAL에 쓴 VACUUM을 파일에 — 그래야 파일이 실제로 준다
      const history = new History(db);
      history.ensureInit(`브랜치 시작: ${nm}`);
      this.mainDb.prepare('UPDATE branch SET file = ? WHERE id = ?').run(base, id);
      this.cache.set(id, { id, db, history, repo: this.makeRepo(db), branch: this.get(id) });
    } catch (err) {
      this.mainDb.prepare('DELETE FROM branch WHERE id = ?').run(id);
      for (const f of [file, `${file}-wal`, `${file}-shm`]) { try { fs.rmSync(f, { force: true }); } catch { /* 잠김 */ } }
      throw err;
    }
    return this.get(id);
  }

  /** 닫기 — 목록에서 내린다. 파일과 기록은 지우지 않는다(모든 기록은 남긴다) */
  close(id) {
    const c = this.cache.get(id);
    if (c) { try { c.db.close(); } catch { /* 이미 닫힘 */ } this.cache.delete(id); }
    this.mainDb.prepare("UPDATE branch SET status = 'closed', closed_at = datetime('now','localtime'), updated_at = datetime('now','localtime') WHERE id = ?").run(id);
    return this.get(id);
  }

  rename(id, name) {
    const nm = String(name ?? '').trim();
    if (!nm) throw new Error('이름이 비었습니다');
    this.mainDb.prepare("UPDATE branch SET name = ?, updated_at = datetime('now','localtime') WHERE id = ?").run(nm, id);
    const c = this.cache.get(id);
    if (c) c.branch = this.get(id);
    return this.get(id);
  }

  setScope(id, scope) {
    const sc = Array.isArray(scope) && scope.length ? [...new Set(scope.map(Number))] : null;
    this.mainDb.prepare("UPDATE branch SET scope_json = ?, updated_at = datetime('now','localtime') WHERE id = ?").run(sc ? JSON.stringify(sc) : null, id);
    return this.get(id);
  }

  /** 브랜치 창이 이 보드를 고칠 수 있나 — 범위 안 보드이거나 브랜치에서 새로 만든 보드. 범위 밖은 읽기만 */
  writable(id, boardId) {
    const b = this.get(id);
    if (!b?.scope || boardId == null) return true;
    if (b.scope.includes(Number(boardId))) return true;
    return !this.base(id).rows.board[boardId];
  }

  // ── 상태 ─────────────────────────────────────────────────────────

  /** 앞선 칸(브랜치가 바꿨고 아직 안 합친 — 범위 안) · 뒤진 칸(메인이 그 뒤 바꾼) */
  status(id) {
    const b = this.get(id);
    const base = this.base(id), theirs = readSnapshot(this.ctx(id).db), ours = readSnapshot(this.mainDb);
    const inScope = scopeFilter(b.scope, base, boardsOfChanges(base, theirs, ours));
    const ahead = diffSnapshots(base, theirs);
    return {
      branch: b,
      ahead: ahead.filter(inScope).length, outside: ahead.filter((c) => !inScope(c)).length,
      behind: diffSnapshots(base, ours).length,
    };
  }

  // ── 합치기 (브랜치 → 메인) ────────────────────────────────────────

  /**
   * 합치기 미리보기. boards: 이번에 합칠 보드(브랜치 범위 안에서 고른 것, 비우면 브랜치 범위 전체).
   * @returns {{branch, scope, groups, items, outside, same, names}}
   */
  mergePlan(id, { boards = null } = {}) {
    const b = this.get(id);
    if (!b) throw new Error('브랜치를 찾을 수 없습니다');
    const base = this.base(id), theirs = readSnapshot(this.ctx(id).db), ours = readSnapshot(this.mainDb);
    return plan3({ base, src: theirs, dst: ours, scope: pickScope(b.scope, boards), branch: b });
  }

  /**
   * 합치기 — 고른 묶음을 메인에 쓴다. 충돌 칸은 choose[cell]이 'theirs'(브랜치 값)일 때만, 아니면 메인 값 유지.
   * 호출하는 쪽이 먼저 메인 DB를 백업한다(LESSONS 8).
   * @param o {boards, exclude: 묶음 id[], choose: {cell: 'theirs'|'ours'}, message}
   */
  merge(id, { boards = null, exclude = [], choose = {}, message = '' } = {}) {
    const c = this.ctx(id);
    const b = this.get(id);
    this.mainHistory.autoCommit();
    c.history.autoCommit();
    const plan = this.mergePlan(id, { boards });
    const ex = new Set(exclude);
    const todo = [], handled = [], kept = [], gone = [];
    for (const it of plan.items) {
      if (ex.has(it.group)) continue;
      if (it.state === 'same') { handled.push(it); continue; }
      if (it.state === 'gone') { gone.push(it); handled.push(it); continue; }
      if (it.state === 'conflict' && choose[it.cell] !== 'theirs') { kept.push(it); handled.push(it); continue; }
      todo.push(it); handled.push(it);
    }
    // 브랜치에서 새로 만든 보드 — 메인에 같은 번호가 있으면 새 번호로(브랜치 쪽도 같이 바꿔 둔다)
    const renumbered = this.#renumberNewBoards(c.db, todo, readSnapshot(this.mainDb));
    const titleOf = new Map(plan.groups.map((g) => [g.id, g.title]));
    const failed = applyGroups(this.mainDb, todo).map((f) => ({ ...f, title: titleOf.get(f.group) ?? f.group }));
    const failedSet = new Set(failed.flatMap((f) => f.items.map((x) => x.cell)));
    const done = handled.filter((x) => !failedSet.has(x.cell));
    // 브랜치 커밋을 메인으로 옮긴다(계보용 사본, branch_id) — 합치기 커밋이 그 끝을 가리킨다
    const lastCopied = this.#copyCommits(id, c);
    const applied = todo.length - failedSet.size;
    const commit = applied ? this.mainHistory.commit({
      kind: 'merge', message: message?.trim() || `합치기: ${b.name}`, mergeParentId: lastCopied,
      detail: {
        branchId: id, branchName: b.name, boards: plan.scope, excluded: [...ex], kept: kept.map((x) => x.cell), gone: gone.map((x) => x.cell),
        failed: failed.map((f) => ({ group: f.group, title: f.title, reason: f.reason })), renumbered,
      },
    }) : null;
    // 기준을 합친 칸만큼 앞으로 — 다음 합치기는 그 뒤 브랜치 변경만 본다(깃: merge base = 브랜치 머리)
    const base = applyToSnapshot(this.base(id), done, 'after');
    this.#setBase(id, base);
    const remain = diffSnapshots(base, readSnapshot(c.db)).filter(scopeFilter(b.scope, base, boardsOfChanges(base, readSnapshot(c.db))));
    this.mainDb.prepare(`UPDATE branch SET merged_at = datetime('now','localtime'), updated_at = datetime('now','localtime'), status = ? WHERE id = ?`)
      .run(remain.length ? 'open' : 'merged', id);
    return {
      commit, applied, kept: kept.length, gone: gone.length, excluded: ex.size, renumbered,
      failed: failed.map((f) => ({ group: f.group, title: f.title, reason: f.reason })), remaining: remain.length,
    };
  }

  // ── 가져오기 (메인 → 브랜치) ──────────────────────────────────────

  pullPlan(id) {
    const b = this.get(id);
    const base = this.base(id), theirs = readSnapshot(this.ctx(id).db), ours = readSnapshot(this.mainDb);
    return plan3({ base, src: ours, dst: theirs, scope: null, branch: b });
  }

  /** 가져오기 — 메인의 새 변경을 브랜치로. 충돌은 choose[cell]이 'theirs'(메인 값)일 때만, 아니면 브랜치 값 유지 */
  pull(id, { choose = {} } = {}) {
    const c = this.ctx(id);
    c.history.autoCommit();
    const plan = this.pullPlan(id);
    const todo = [], handled = [];
    for (const it of plan.items) {
      handled.push(it);
      if (it.state === 'ok' || (it.state === 'conflict' && choose[it.cell] === 'theirs')) todo.push(it);
    }
    // 메인이 새로 만든 보드 번호를 브랜치가 이미 다른 보드에 쓰고 있으면 브랜치 쪽을 새 번호로
    const theirs = readSnapshot(c.db);
    const base0 = this.base(id);
    for (const it of todo) {
      if (it.tbl !== 'board' || it.col !== '*' || it.before || !it.after) continue;
      const k = Number(it.key);
      if (theirs.rows.board[k] && !base0.rows.board[k]) renumberBoard(c.db, k, nextBoardId(this.mainDb, c.db));
    }
    const failed = applyGroups(c.db, todo);
    const failedSet = new Set(failed.flatMap((f) => f.items.map((x) => x.cell)));
    const base = applyToSnapshot(this.base(id), handled.filter((x) => !failedSet.has(x.cell)), 'after');
    this.#setBase(id, base);
    const commit = c.history.commit({ kind: 'pull', message: '메인에서 가져오기', detail: { failed: failed.map((f) => ({ title: f.title, reason: f.reason })) } });
    return { commit, applied: todo.length - failedSet.size, kept: plan.items.filter((x) => x.state === 'conflict' && choose[x.cell] !== 'theirs').length, failed };
  }

  // ── 안쪽 ─────────────────────────────────────────────────────────

  #renumberNewBoards(branchDb, todo, ours) {
    const out = {};
    for (const it of todo) {
      if (it.tbl !== 'board' || it.col !== '*' || it.before || !it.after) continue;
      const k = Number(it.key);
      if (!ours.rows.board[k]) continue;
      const n = nextBoardId(this.mainDb, branchDb);
      renumberBoard(branchDb, k, n);
      out[k] = n;
    }
    if (!Object.keys(out).length) return out;
    for (const it of todo) {
      if ((it.tbl === 'board' || it.tbl === 'band' || it.tbl === 'org') && out[Number(it.key)] != null) {
        it.key = String(out[Number(it.key)]);
        it.cell = cellId(it);
      }
    }
    return out;
  }

  /** 브랜치 파일의 커밋 중 아직 안 옮긴 것을 메인에 사본으로(branch_id) — 마지막 사본의 메인 id */
  #copyCommits(id, c) {
    const b = this.get(id);
    const rows = c.db.prepare('SELECT * FROM "commit" WHERE branch_id IS NULL AND id > ? AND kind != \'init\' ORDER BY id').all(b.copiedTo ?? 0);
    let last = null;
    if (!rows.length) {
      return this.mainDb.prepare('SELECT id FROM "commit" WHERE branch_id = ? ORDER BY id DESC LIMIT 1').get(id)?.id ?? null;
    }
    const insC = this.mainDb.prepare(`
      INSERT INTO "commit" (branch_id, kind, author_kind, author, message, instruction, reason, detail_json, changes, boards_json, started_at, created_at, parent_id)
      VALUES (@branch, @kind, @ak, @author, @message, @instruction, @reason, @detail, @changes, @boards, @started, @created, @parent)`);
    const insCh = this.mainDb.prepare('INSERT INTO commit_change (commit_id, seq, tbl, key, col, before, after) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const insB = this.mainDb.prepare('INSERT OR IGNORE INTO commit_board (commit_id, board_id) VALUES (?, ?)');
    this.mainDb.transaction(() => {
      for (const r of rows) {
        last = Number(insC.run({
          branch: id, kind: r.kind, ak: r.author_kind, author: r.author, message: r.message, instruction: r.instruction, reason: r.reason,
          detail: JSON.stringify({ ...(r.detail_json ? JSON.parse(r.detail_json) : {}), branchCommit: r.id }),
          changes: r.changes, boards: r.boards_json, started: r.started_at, created: r.created_at, parent: last,
        }).lastInsertRowid);
        for (const ch of c.db.prepare('SELECT seq, tbl, key, col, before, after FROM commit_change WHERE commit_id = ? ORDER BY seq').all(r.id)) {
          insCh.run(last, ch.seq, ch.tbl, ch.key, ch.col, ch.before, ch.after);
        }
        for (const bb of JSON.parse(r.boards_json || '[]')) insB.run(last, bb);
      }
      this.mainDb.prepare('UPDATE branch SET copied_to = ? WHERE id = ?').run(rows[rows.length - 1].id, id);
    })();
    return last;
  }
}

// ── 순수 계산 ─────────────────────────────────────────────────────────

function brow(r) {
  return {
    id: r.id, name: r.name, scope: r.scope_json ? JSON.parse(r.scope_json) : null, baseCommitId: r.base_commit_id, file: r.file,
    status: r.status, authorKind: r.author_kind, instruction: r.instruction, createdAt: r.created_at, updatedAt: r.updated_at,
    closedAt: r.closed_at, mergedAt: r.merged_at ?? null, copiedTo: r.copied_to ?? 0,
  };
}

/** 이번에 합칠 보드 — 브랜치 범위 안에서 고른 것(범위가 전체면 아무 보드나) */
function pickScope(branchScope, boards) {
  const pick = Array.isArray(boards) && boards.length ? boards.map(Number) : null;
  if (!pick) return branchScope;
  return branchScope ? pick.filter((x) => branchScope.includes(x)) : pick;
}

/** 범위 거르개 — 범위 보드들이 보는 칸 + 브랜치에서 새로 만든 보드. null이면 전부 */
function scopeFilter(scope, base, of) {
  if (!scope) return () => true;
  const set = new Set(scope.map(Number));
  const inside = (bid) => set.has(bid) || !base.rows.board[bid];
  return (ch) => of(ch).some(inside);
}

/** 묶음 — 카드(이벤트) 하나 또는 보드 하나. 포함·배치는 자식 카드, 관계는 출발 카드에 묶는다 */
function groupOf(ch, snaps) {
  if (ch.tbl === 'board' || ch.tbl === 'band' || ch.tbl === 'org') return `b:${ch.key}`;
  if (ch.tbl === 'event') return `e:${ch.key}`;
  if (ch.tbl === 'containment' || ch.tbl === 'disp') return `e:${keyParts(ch.tbl, ch.key).child_id}`;
  const r = ch.after ?? ch.before ?? snaps.map((s) => s.rows.rel[ch.key]).find(Boolean) ?? {};
  return `e:${r.from_id ?? ch.key}`;
}

/**
 * 3방향 칸 비교 — src(보내는 쪽)의 기준 대비 변경을 dst(받는 쪽)에 넣을 수 있나.
 *   ok       dst가 그 칸을 안 건드림 → 넣는다
 *   same     dst가 이미 같은 값
 *   conflict dst도 다르게 바꿨다(지움·고침 포함) → 칸마다 고른다
 *   gone     dst에서 그 행이 없어져 칸 하나만 넣을 수 없다
 */
function plan3({ base, src, dst, scope, branch }) {
  const of = boardsOfChanges(base, src, dst);
  const inScope = scopeFilter(scope, base, of);
  const items = [];
  let outside = 0;
  // 양쪽에서 따로 만든 보드가 같은 번호 — 다른 보드다(번호는 쓸 때 새로 매긴다). 충돌이 아니다
  const bothNew = new Set(Object.keys(src.rows.board).filter((k) => !base.rows.board[k] && dst.rows.board[k]));
  for (const ch of diffSnapshots(base, src)) {
    if (!inScope(ch)) { outside++; continue; }
    const fresh = (ch.tbl === 'board' || ch.tbl === 'band' || ch.tbl === 'org') && bothNew.has(String(ch.key));
    const now = fresh ? null : cellOf(dst, ch);
    let state = fresh ? 'ok' : sameValue(now, ch.after) ? 'same' : sameValue(now, ch.before) ? 'ok' : 'conflict';
    if (state === 'conflict' && ch.col !== '*' && ch.col !== 'list' && !dst.rows[ch.tbl]?.[ch.key]) state = 'gone';
    items.push({ ...ch, now, state, cell: cellId(ch), group: groupOf(ch, [src, dst, base]), boards: of(ch) });
  }
  const names = namesOf(items, src, dst, base);
  const groups = new Map();
  for (const it of items) {
    if (it.state === 'same') continue;
    let g = groups.get(it.group);
    if (!g) {
      const [kind, ref] = [it.group.slice(0, 1), it.group.slice(2)];
      const title = kind === 'b' ? `보드 ‘${names.boards[ref] ?? ref}’` : (names.events[ref] ? `‘${names.events[ref]}’` : '(이름 없음)');
      groups.set(it.group, (g = { id: it.group, kind: kind === 'b' ? 'board' : 'event', ref, title, boards: new Set(), items: [], conflicts: 0 }));
    }
    g.items.push(it);
    for (const bb of it.boards) g.boards.add(bb);
    if (it.state === 'conflict' || it.state === 'gone') g.conflicts++;
  }
  const list = [...groups.values()].map((g) => ({ ...g, boards: [...g.boards].sort((a, b) => a - b) }))
    .sort((a, b) => (a.kind === b.kind ? a.title.localeCompare(b.title, 'ko') : a.kind === 'board' ? -1 : 1));
  return {
    branch, scope, groups: list, items, outside, same: items.filter((x) => x.state === 'same').length, names,
  };
}

function namesOf(items, ...snaps) {
  const events = {}, boards = {};
  const title = (id) => {
    if (!id || id in events) return;
    for (const s of snaps) { const e = s.rows.event[id]; if (e) { events[id] = e.title; return; } }
    events[id] = null;
  };
  for (const it of items) {
    if (it.tbl === 'event') title(it.key);
    else if (it.tbl === 'containment' || it.tbl === 'disp') { const k = keyParts(it.tbl, it.key); title(k.parent_id); title(k.child_id); }
    else if (it.tbl === 'rel') { const r = it.after ?? it.before ?? {}; title(r.from_id); title(r.to_id); }
  }
  for (const s of snaps) for (const [k, b] of Object.entries(s.rows.board)) boards[k] ??= b.name;
  return { events, boards };
}

// ── DB에 쓰기 ─────────────────────────────────────────────────────────

/**
 * 묶음마다 SAVEPOINT로 써 보고 확인한다 — 없는 일정을 가리키거나(포함·배치·관계·보드 루트), 포함이 순환하거나, 지운 일정을 아직 누가
 * 가리키면 그 묶음만 되돌린다. 다른 묶음이 먼저 들어가야 맞는 경우가 있어 실패한 묶음은 한 번 더 해 본다.
 * @returns 끝내 못 넣은 묶음 [{group, title, reason, items}]
 */
function applyGroups(db, todo) {
  const by = new Map();
  for (const it of todo) { if (!by.has(it.group)) by.set(it.group, []); by.get(it.group).push(it); }
  const rank = (items) => (items.some((x) => x.tbl === 'board' && x.col === '*' && x.after) ? 0 : items.some((x) => x.tbl === 'event' && x.col === '*' && x.after) ? 1 : 2);
  let queue = [...by.entries()].sort((a, b) => rank(a[1]) - rank(b[1]));
  const fail = new Map();
  db.transaction(() => {
    for (let pass = 0; pass < 2 && queue.length; pass++) {
      const next = [];
      for (const [g, items] of queue) {
        db.exec('SAVEPOINT wp_group');
        try {
          writeCells(db, items, items.map((x) => x.after));
          verify(db, items);
          db.exec('RELEASE wp_group');
          fail.delete(g);
        } catch (err) {
          db.exec('ROLLBACK TO wp_group');
          db.exec('RELEASE wp_group');
          fail.set(g, { group: g, reason: err.message, items });
          next.push([g, items]);
        }
      }
      queue = next;
    }
  })();
  return [...fail.values()].map((f) => ({ ...f, title: f.group }));
}

function verify(db, items) {
  const ev = db.prepare('SELECT 1 FROM event WHERE id = ?');
  const need = (id, what) => { if (id != null && !ev.get(id)) throw new Error(`${what}이(가) 가리키는 일정이 없습니다`); };
  const reaches = db.prepare(`
    WITH RECURSIVE d(x) AS (SELECT child_id FROM containment WHERE parent_id = @from
      UNION SELECT c.child_id FROM containment c JOIN d ON c.parent_id = d.x)
    SELECT 1 FROM d WHERE x = @to LIMIT 1`);
  for (const it of items) {
    const v = it.after;
    if (it.tbl === 'containment' && it.col === '*' && v) {
      const { parent_id: p, child_id: c } = keyParts('containment', it.key);
      need(p, '포함'); need(c, '포함');
      if (p === c || reaches.get({ from: c, to: p })) throw new Error('포함이 순환합니다');
    } else if (it.tbl === 'disp' && it.col === '*' && v) {
      const { parent_id: p, child_id: c } = keyParts('disp', it.key);
      need(p, '배치'); need(c, '배치');
    } else if (it.tbl === 'rel' && v) {
      const r = db.prepare('SELECT from_id, to_id FROM rel WHERE id = ?').get(it.key);
      if (r) { need(r.from_id, '관계'); need(r.to_id, '관계'); }
    } else if (it.tbl === 'board' && (it.col === '*' || it.col === 'root_event_id') && v) {
      const r = db.prepare('SELECT root_event_id FROM board WHERE id = ?').get(Number(it.key));
      if (r?.root_event_id) need(r.root_event_id, '보드');
    } else if (it.tbl === 'event' && it.col === '*' && !v) {
      const used = db.prepare('SELECT 1 FROM containment WHERE parent_id = @id OR child_id = @id UNION ALL SELECT 1 FROM disp WHERE parent_id = @id OR child_id = @id UNION ALL SELECT 1 FROM rel WHERE from_id = @id OR to_id = @id LIMIT 1').get({ id: it.key });
      if (used) throw new Error('지운 일정을 다른 곳이 아직 가리킵니다');
    }
  }
}

function nextBoardId(...dbs) {
  return Math.max(0, ...dbs.map((d) => d.prepare('SELECT COALESCE(MAX(id), 0) m FROM board').get().m)) + 1;
}

/** 브랜치 파일 안에서 보드 번호를 바꾼다(구간·조직·옛 스냅샷까지) */
function renumberBoard(db, from, to) {
  db.transaction(() => {
    db.pragma('defer_foreign_keys = ON');
    db.prepare('UPDATE board SET id = ? WHERE id = ?').run(to, from);
    for (const t of ['band', 'org', 'revision']) { try { db.prepare(`UPDATE ${t} SET board_id = ? WHERE board_id = ?`).run(to, from); } catch { /* 없는 표 */ } }
  })();
}
