/**
 * MCP 도구 — docs/BRANCH.md §11. Claude가 WOLFPACK을 읽고(여러 보드·검색·기록) 브랜치에 고친다. 합치기는 사용자만(앱 화면).
 *
 * 도구 이름은 화면의 말(보드·트랙·카드)로 짓되 설명에 시스템 개념을 담는다 — 시스템에는 이벤트와 관계(포함·선행·합류·원인·참조)만 있고,
 * 동일=합치기 작업, 조합=구성(순서 없는 포함), 별칭=표현이다(docs/SYSTEM.md). 새 관계 종류를 만들지 않는다.
 * 공개 범위: 메인 DB에서 `mcp_public = 0`인 보드만 보는 칸은 읽기·검색·기록·쓰기 어디에도 나가지 않는다(브랜치에서 새로 만든 보드는 공개).
 * 쓰기는 칸 단위로 그 저장소(브랜치 파일·메인) DB에 바로 쓰고 Claude 커밋(지시 원문·이유)으로 남긴다 — 그 전에 안 남긴 사용자 편집은 '내 작업'으로.
 */
import { readSnapshot, diffSnapshots, boardsOfChanges, keyParts } from '../history/snapshot.js';

const FIELDS = { ti: 'title', s: 'start_date', e: 'end_date', ty: 'type', st: 'status', og: 'org', pg: 'progress', note: 'note' };
const COL_TO_FIELD = Object.fromEntries(Object.entries(FIELDS).map(([k, v]) => [v, k]));
const TYPES = ['bar', 'ms'];
const STATUSES = ['plan', 'run', 'done', 'late', 'hold'];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const newId = (prefix) => prefix + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);

export const INSTRUCTIONS = `WOLFPACK — 일정을 시간축 위에서 편집하는 로드맵 보드(로컬 앱)와 연결돼 있습니다.

개념(화면의 말을 시스템 개념으로 바꾸지 마세요):
- 시스템에는 이벤트(일정)와 관계만 있습니다. 관계: 포함(contain — 트랙 위 카드, 상위 카드 안 하위 카드, 태스크), 선행(dep), 참조(ref).
- 보드 = 펼친 이벤트 하나, 트랙 = 보드가 구성(조합)으로 품은 이벤트, 카드 = 트랙·상위 카드에 순서 있게 포함된 이벤트, 태스크 = 순서 없는 포함.
- 같은 이벤트가 여러 보드에 놓일 수 있습니다(같은 id = 같은 이벤트). 서로 다른 이벤트끼리 이름·본질을 옮기지 마세요.
- 날짜는 YYYY-MM-DD, 종료일은 그날 포함. 상태: plan 계획 · run 진행중 · done 완료 · late 지연 · hold 보류.

일하는 법:
1. 읽기: list_boards → read_board(요약) → 필요하면 search_events·get_event. 문서 읽는 법 전체는 read_guide.
2. 기록: list_commits·get_commit·cell_lineage·track_claude_work — 누가(나·사용자) 무엇을 왜 바꿨는지, 내 작업이 지금 살아 있는지.
3. 고치기: 사용자 지시를 받으면 create_branch(지시 원문 그대로)로 브랜치를 만들고 apply_changes(이유 필수)로 고칩니다.
   먼저 dry_run: true로 바뀔 칸을 확인하세요. 한 번의 apply_changes = 커밋 하나(사용자가 하나씩 되돌릴 수 있다).
4. 다 고쳤으면 request_review로 사용자에게 검토를 요청하세요. 메인에 합치는 것은 사용자만 합니다(앱의 '메인에 합치기').
비공개로 둔 보드는 보이지 않습니다. 사용자의 앱 설정이 '읽기만'이면 고칠 수 없습니다.`;

/**
 * @param host {mode(), ctx(branchId|null), mainDb, branches, notify(store), event(payload), guide(), version}
 */
export function makeTools(host) {
  const tools = [
    // ── 읽기 ──
    tool('list_boards', '공개된 보드 목록(id·이름·기간·트랙 수). branch_id를 주면 그 브랜치에서.', { branch_id: INT }, [], read((a) => {
      const { db, view } = open(a.branch_id);
      return db.prepare('SELECT id, name, start_date, end_date, root_event_id FROM board ORDER BY ord, id').all()
        .filter((b) => view.pub.has(b.id))
        .map((b) => ({
          id: b.id, name: b.name, start: b.start_date, end: b.end_date,
          tracks: db.prepare('SELECT COUNT(*) n FROM containment WHERE parent_id = ? AND compose = 1').get(b.root_event_id)?.n ?? 0,
        }));
    })),
    tool('read_board', '보드 문서 하나 — meta·orgs·tracks·items(일정)·relations. 필드 뜻은 read_guide. format: summary(기본, 화면 전용 값 뺌)·full.',
      { board_id: INT, branch_id: INT, format: { type: 'string', enum: ['summary', 'full'] } }, ['board_id'], read((a) => {
        const { c, view } = open(a.branch_id);
        if (!view.pub.has(a.board_id)) throw new Error('없거나 비공개인 보드입니다');
        c.repo.open(a.board_id);
        const doc = c.repo.load();
        if (!doc) throw new Error('보드를 찾을 수 없습니다');
        return a.format === 'full' ? doc : compactDoc(doc);
      })),
    tool('search_events', '제목·비고에 글자가 든 일정 찾기(공개 보드에 놓인 것만). 놓인 보드도 함께.', { query: STR, branch_id: INT, limit: INT }, ['query'], read((a) => {
      const { db, view, boardName } = open(a.branch_id);
      const q = `%${String(a.query).replace(/[%_]/g, (m) => `\\${m}`)}%`;
      const rows = db.prepare("SELECT * FROM event WHERE title LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\' LIMIT 500").all(q, q);
      return rows.filter((e) => view.visible(e.id)).slice(0, Math.min(a.limit ?? 30, 100))
        .map((e) => ({ ...eventOut(e), boards: view.eventBoards(e.id).filter((b) => view.pub.has(b)).map((b) => ({ id: b, name: boardName(b) })) }));
    })),
    tool('get_event', '일정 하나 — 본질(제목·날짜·상태…), 놓인 보드·자리, 품은 것·품은 쪽(포함), 관계(선행·참조).', { id: STR, branch_id: INT }, ['id'], read((a) => {
      const { c, db, view } = open(a.branch_id);
      const e = db.prepare('SELECT * FROM event WHERE id = ?').get(a.id);
      if (!e || !view.visible(a.id)) throw new Error('없거나 비공개 보드에만 있는 일정입니다');
      const title = (id) => db.prepare('SELECT title FROM event WHERE id = ?').get(id)?.title ?? null;
      const edge = (r, other) => ({ id: other, title: title(other), kind: r.compose ? 'compose' : r.ordered ? 'ordered' : 'task' });
      return {
        ...eventOut(e),
        places: c.repo.eventPlaces(a.id).filter((p) => view.pub.has(p.boardId)),
        parents: db.prepare('SELECT * FROM containment WHERE child_id = ?').all(a.id).filter((r) => view.visible(r.parent_id)).map((r) => edge(r, r.parent_id)),
        children: db.prepare('SELECT * FROM containment WHERE parent_id = ? ORDER BY ord').all(a.id).filter((r) => view.visible(r.child_id)).map((r) => edge(r, r.child_id)),
        relations: db.prepare('SELECT * FROM rel WHERE from_id = ? OR to_id = ?').all(a.id, a.id)
          .filter((r) => view.visible(r.from_id === a.id ? r.to_id : r.from_id))
          .map((r) => ({ id: r.id, type: r.type, from: r.from_id, to: r.to_id, other: title(r.from_id === a.id ? r.to_id : r.from_id) })),
      };
    })),
    tool('read_guide', '보드 문서(read_board)를 읽고 고치는 법 — 필드·관계·상태 코드 설명 전체(docs/JSON_FOR_LLM.md).', {}, [], read(() => host.guide())),

    // ── 기록 ──
    tool('list_commits', '커밋(변경 기록) 목록, 새것 먼저 — 누가(user·claude·system)·무엇(메시지)·지시·이유·칸 수. 메인 또는 브랜치.',
      { branch_id: INT, board_id: INT, author: { type: 'string', enum: ['user', 'claude', 'system'] }, limit: INT }, [], read((a) => {
        const { c, view, boardName } = open(a.branch_id);
        return c.history.list({ boardId: a.board_id ?? null, authorKind: a.author ?? null, limit: Math.min(a.limit ?? 30, 200) })
          .filter((x) => !x.boards.length || x.boards.some((b) => view.pub.has(b)))
          .map((x) => commitOut(x, view, boardName));
      })),
    tool('get_commit', '커밋 하나와 그 칸들(전→후). 비공개 보드에만 보이는 칸은 빠진다.', { id: INT, branch_id: INT }, ['id'], read((a) => {
      const { c, view, boardName } = open(a.branch_id);
      const d = c.history.detail(a.id);
      if (!d) throw new Error('커밋을 찾을 수 없습니다');
      const changes = d.changes.filter((ch) => view.changeVisible(ch));
      return { ...commitOut(d.commit, view, boardName), changes: changes.slice(0, 200).map((ch) => changeOut(ch, d.names)), hidden: d.changes.length - changes.length };
    })),
    tool('cell_lineage', '칸 하나의 계보 — 일정의 한 필드(ti·s·e·ty·st·og·pg·note)가 어떤 커밋들(브랜치에서 합친 것 포함)을 거쳐 지금 값이 됐나.',
      { event_id: STR, field: { type: 'string', enum: Object.keys(FIELDS) } }, ['event_id', 'field'], read((a) => {
        const { view, boardName } = open(null);
        if (!view.visible(a.event_id)) throw new Error('없거나 비공개 보드에만 있는 일정입니다');
        return host.ctx(null).history.lineage('event', a.event_id, FIELDS[a.field])
          .map((l) => ({ commit: commitOut(l.commit, view, boardName), before: l.before, after: l.after }));
      })),
    tool('track_claude_work', 'Claude 커밋들의 칸이 지금 어떤가 — alive(살아 있음)·overwritten(그 뒤 누가 덮어씀)·reverted(되돌림). 메인 기준(브랜치에서 합친 것 포함).',
      { limit: INT }, [], read((a) => {
        const { view, boardName } = open(null);
        const h = host.ctx(null).history;
        const ids = host.mainDb.prepare("SELECT id FROM \"commit\" WHERE author_kind = 'claude' ORDER BY id DESC LIMIT ?").all(Math.min(a.limit ?? 10, 50));
        return ids.map(({ id }) => {
          const s = h.survival(id);
          const items = s.changes.filter((ch) => view.changeVisible(ch));
          const count = (st) => items.filter((x) => x.state === st).length;
          return {
            commit: commitOut(s.commit, view, boardName), alive: count('alive'), overwritten: count('overwritten'), reverted: count('reverted'),
            cells: items.slice(0, 40).map((x) => ({ ...changeOut(x, s.names), state: x.state, now: x.now, by: x.by ? { id: x.by.id, kind: x.by.kind, author: x.by.author_kind, message: x.by.message } : null })),
          };
        });
      })),

    // ── 브랜치 ──
    tool('list_branches', '브랜치 목록 — 이름·범위(보드 id들, null=전체)·상태(open·merged·closed)·누가 만들었나.', {}, [], read(() =>
      host.branches.list().map((b) => ({ id: b.id, name: b.name, scope: b.scope, status: b.status, author: b.authorKind, instruction: b.instruction, created: b.createdAt })))),
    tool('branch_status', '브랜치 상태 — ahead(아직 메인에 안 합친 칸)·behind(그 뒤 메인이 바꾼 칸)·범위 밖 변경.', { branch_id: INT }, ['branch_id'], read((a) => {
      const s = host.branches.status(a.branch_id);
      return { id: s.branch.id, name: s.branch.name, status: s.branch.status, scope: s.branch.scope, ahead: s.ahead, behind: s.behind, outside: s.outside };
    })),
    tool('create_branch', '브랜치 만들기 — 메인 데이터 전체의 작업 사본. 고칠 보드(board_ids, 비우면 전체)와 사용자 지시 원문(instruction, 그대로)을 받는다. from_commit(메인 커밋 id)을 주면 그 시점에서 뜬다.',
      { name: STR, board_ids: { type: 'array', items: INT }, instruction: STR, from_commit: INT }, ['name', 'instruction'], write((a) => {
        const { view } = open(null);
        const ids = (a.board_ids ?? []).map(Number);
        for (const id of ids) if (!view.pub.has(id)) throw new Error(`없거나 비공개인 보드입니다: ${id}`);
        if (!String(a.instruction ?? '').trim()) throw new Error('instruction(사용자 지시 원문)이 필요합니다');
        const b = host.branches.create({ name: a.name, scope: ids.length ? ids : null, fromCommitId: a.from_commit ?? null, authorKind: 'claude', instruction: String(a.instruction) });
        host.event({ kind: 'branch', branchId: b.id, name: b.name });
        return { id: b.id, name: b.name, scope: b.scope };
      })),
    tool('apply_changes', `변경 묶음 하나를 브랜치(branch_id)에 쓴다 — 커밋 하나로 남는다(지시·이유). dry_run: true면 쓰지 않고 바뀔 칸만 돌려준다.
changes 항목(op):
- update_event {id, set:{ti,s,e,ty,st,og,pg,note}} — 일정 본질 고치기
- add_event {tmp_id, parent, set:{ti,s,e,ty,st,og,pg,note}, task?} — parent(트랙·상위 카드 id) 안에 새 일정(task:true면 태스크, set.done 가능). tmp_id(예 new-1)는 같은 묶음 안에서 id 대신 쓸 수 있다
- move {id, from, to} — 품은 쪽 바꾸기(다른 트랙·다른 상위 카드로)
- remove {id, from} — 그 자리에서 빼기(일정을 지우지 않는다. 어디에도 안 남으면 휴지통)
- add_relation {tmp_id?, type: dep|ref, from, to} — dep: from이 끝나야 to(선행), ref: 참조
- remove_relation {id}`,
      {
        branch_id: INT, instruction: STR, reason: STR, message: STR, dry_run: { type: 'boolean' },
        changes: { type: 'array', items: { type: 'object' } },
      }, ['instruction', 'reason', 'changes'], write((a, session) => apply(a, session))),
    tool('pull_from_main', '메인의 새 변경을 브랜치로 가져오기 — 충돌 칸은 브랜치 값 유지(사용자가 앱에서 고른다).', { branch_id: INT }, ['branch_id'], write((a) => {
      const r = host.branches.pull(a.branch_id, {});
      host.notify(a.branch_id);
      return { applied: r.applied, kept_branch_value: r.kept, failed: r.failed.map((f) => ({ reason: f.reason })) };
    })),
    tool('request_review', '사용자에게 브랜치 검토를 요청한다(앱에 알림). 합치기는 사용자가 앱에서 한다.', { branch_id: INT, message: STR }, ['branch_id'], write((a, session) => {
      const b = host.branches.get(a.branch_id);
      if (!b) throw new Error('브랜치를 찾을 수 없습니다');
      host.event({ kind: 'review', branchId: b.id, name: b.name, message: String(a.message ?? ''), client: session?.clientName });
      return { ok: true, note: '사용자에게 알렸습니다. 합치기는 사용자가 앱에서 합니다.' };
    })),
  ];

  // ── 도움 ──
  function tool(name, description, props, required, run) {
    return { def: { name, description, inputSchema: { type: 'object', properties: props, required } }, run };
  }
  function read(fn) { return (a, s) => { if (host.mode() === 'off') throw new Error('WOLFPACK 앱에서 MCP 연결이 꺼져 있습니다'); return fn(a, s); }; }
  function write(fn) {
    return (a, s) => {
      const m = host.mode();
      if (m === 'off') throw new Error('WOLFPACK 앱에서 MCP 연결이 꺼져 있습니다');
      if (m === 'read') throw new Error("WOLFPACK 앱 설정이 '읽기만'입니다 — 고칠 수 없습니다");
      return fn(a, s);
    };
  }

  /** 저장소(메인 null·브랜치 id)와 그 공개 범위 */
  function open(branchId) {
    if (branchId != null && !host.branches.get(branchId)) throw new Error('브랜치를 찾을 수 없습니다');
    const c = host.ctx(branchId ?? null);
    const db = c.db;
    const snap = readSnapshot(db);
    const mainIds = new Set(host.mainDb.prepare('SELECT id FROM board').all().map((r) => r.id));
    const mainPub = new Set(host.mainDb.prepare('SELECT id FROM board WHERE mcp_public = 1').all().map((r) => r.id));
    // 공개 = 메인에서 공개인 보드 + 브랜치에서 새로 만든 보드(메인에 없음)
    const pub = new Set(db.prepare('SELECT id FROM board').all().map((r) => r.id).filter((id) => mainPub.has(id) || !mainIds.has(id)));
    const of = boardsOfChanges(snap);
    const eventBoards = (id) => of({ tbl: 'event', key: id });
    const names = new Map(db.prepare('SELECT id, name FROM board').all().map((r) => [r.id, r.name]));
    const view = {
      pub, eventBoards,
      visible: (id) => eventBoards(id).some((b) => pub.has(b)),
      changeVisible: (ch) => of(ch).some((b) => pub.has(b)),
    };
    return { c, db, view, snap, boardName: (id) => names.get(id) ?? null };
  }

  /** apply_changes — 그 저장소에 칸 단위로 쓰고 Claude 커밋 */
  function apply(a, session) {
    const branchId = a.branch_id ?? null;
    if (branchId == null && host.mode() !== 'direct') throw new Error('branch_id가 필요합니다 — create_branch로 브랜치를 만들어 거기에 고치세요(메인에 바로 쓰기는 앱 설정 \'메인에 바로\'일 때만)');
    if (!String(a.instruction ?? '').trim()) throw new Error('instruction(사용자 지시 원문)이 필요합니다');
    if (!String(a.reason ?? '').trim()) throw new Error('reason(왜 이렇게 고치는지)이 필요합니다');
    if (!Array.isArray(a.changes) || !a.changes.length) throw new Error('changes가 비었습니다');
    let branch = null;
    if (branchId != null) {
      branch = host.branches.get(branchId);
      if (!branch || branch.status === 'closed') throw new Error('열린 브랜치가 아닙니다');
    }
    const { c, db, view } = open(branchId);
    const scope = branch?.scope ? new Set(branch.scope) : null;
    const base = branchId != null ? host.branches.base(branchId) : null;
    const inScope = (id) => !scope || view.eventBoards(id).some((b) => scope.has(b) || (base && !base.rows.board[b]));
    if (!a.dry_run) c.history.autoCommit();                 // 사용자가 아직 안 남긴 편집은 '내 작업'으로 따로
    const DRY = Symbol('dry');
    let out;
    try {
      db.transaction(() => {
        const before = readSnapshot(db);
        const created = runOps(db, a.changes, { view, inScope });
        const changes = diffSnapshots(before, readSnapshot(db));
        out = { created, changes };
        if (a.dry_run) throw DRY;
      })();
    } catch (err) { if (err !== DRY) throw err; }
    const names = { events: Object.fromEntries(db.prepare('SELECT id, title FROM event').all().map((r) => [r.id, r.title])) };
    const lines = out.changes.slice(0, 80).map((ch) => changeOut(ch, names));
    if (a.dry_run) return { dry_run: true, cells: out.changes.length, created: out.created, changes: lines };
    const commit = c.history.commit({
      kind: 'claude', authorKind: 'claude', author: session?.clientName ?? 'Claude',
      message: String(a.message ?? '').trim() || String(a.reason).trim().slice(0, 80), instruction: String(a.instruction), reason: String(a.reason),
    });
    host.notify(branchId);
    host.event({ kind: 'write', branchId, name: branch?.name ?? null, cells: out.changes.length, message: commit?.message ?? '', client: session?.clientName });
    return { commit: commit?.id ?? null, branch_id: branchId, cells: out.changes.length, created: out.created, changes: lines };
  }

  return {
    list: () => tools.map((t) => t.def),
    call: async (name, args, session) => {
      const t = tools.find((x) => x.def.name === name);
      if (!t) throw new Error(`없는 도구: ${name}`);
      return t.run(args ?? {}, session);
    },
  };
}

// ── 변경 묶음 적용 (칸 단위, 한 트랜잭션 안) ───────────────────────────────

function runOps(db, ops, { view, inScope }) {
  const tmp = {};
  const created = new Set();
  const rid = (x) => (typeof x === 'string' && tmp[x] ? tmp[x] : x);
  const exists = (id) => !!db.prepare('SELECT 1 FROM event WHERE id = ?').get(id);
  const touchable = (id, what) => {
    if (created.has(id)) return;
    if (!exists(id)) throw new Error(`${what} 일정이 없습니다: ${id}`);
    if (!view.visible(id)) throw new Error(`비공개 보드에만 있는 일정이라 고칠 수 없습니다: ${id}`);
    if (!inScope(id)) throw new Error(`브랜치 범위 밖 일정입니다: ${id}`);
  };
  const setCols = (set, { task = false } = {}) => {
    const cols = {};
    for (const [k, v] of Object.entries(set ?? {})) {
      if (k === 'done' && task) { cols.status = v ? 'done' : 'plan'; continue; }
      const col = FIELDS[k];
      if (!col) throw new Error(`모르는 필드: ${k} (ti·s·e·ty·st·og·pg·note)`);
      if ((k === 's' || k === 'e') && v != null && !DATE.test(v)) throw new Error(`날짜는 YYYY-MM-DD: ${k}=${v}`);
      if (k === 'ty' && !TYPES.includes(v)) throw new Error(`ty는 ${TYPES.join('·')}`);
      if (k === 'st' && !STATUSES.includes(v)) throw new Error(`st는 ${STATUSES.join('·')}`);
      if (k === 'pg' && !(Number.isInteger(v) && v >= 0 && v <= 100)) throw new Error('pg는 0~100 정수');
      cols[col] = v ?? (k === 'og' || k === 'note' || k === 'ti' ? '' : null);
    }
    return cols;
  };
  const reaches = db.prepare(`WITH RECURSIVE d(x) AS (SELECT child_id FROM containment WHERE parent_id = @from
    UNION SELECT c.child_id FROM containment c JOIN d ON c.parent_id = d.x) SELECT 1 FROM d WHERE x = @to LIMIT 1`);
  const depReaches = db.prepare(`WITH RECURSIVE d(x) AS (SELECT to_id FROM rel WHERE type = 'dep' AND from_id = @from
    UNION SELECT r.to_id FROM rel r JOIN d ON r.type = 'dep' AND r.from_id = d.x) SELECT 1 FROM d WHERE x = @to LIMIT 1`);
  const nextOrd = (p) => db.prepare('SELECT COALESCE(MAX(ord), -1) + 1 n FROM containment WHERE parent_id = ?').get(p).n;

  ops.forEach((op, i) => {
    const at = (msg) => { throw new Error(`변경 ${i + 1}(${op?.op}): ${msg}`); };
    try {
      switch (op?.op) {
        case 'update_event': {
          const id = rid(op.id);
          touchable(id, '고칠');
          const cols = setCols(op.set);
          const names = Object.keys(cols);
          if (!names.length) at('set이 비었습니다');
          db.prepare(`UPDATE event SET ${names.map((c) => `${c} = @${c}`).join(', ')} WHERE id = @id`).run({ ...cols, id });
          const e = db.prepare('SELECT start_date s, end_date e FROM event WHERE id = ?').get(id);
          if (e.s && e.e && e.s > e.e) at('시작일이 종료일보다 늦습니다');
          break;
        }
        case 'add_event': {
          const parent = rid(op.parent);
          touchable(parent, '품을');
          const task = !!op.task;
          const cols = setCols(op.set, { task });
          if (!String(cols.title ?? '').trim()) at('set.ti(제목)가 필요합니다');
          if (!task && (!cols.start_date || !cols.end_date)) at('카드에는 set.s·set.e(시작·종료일)가 필요합니다(마일스톤은 s = e)');
          if (cols.start_date && cols.end_date && cols.start_date > cols.end_date) at('시작일이 종료일보다 늦습니다');
          const id = newId('e');
          const row = { id, title: '', start_date: null, end_date: null, type: 'bar', status: 'plan', org: '', progress: 0, note: '', ...cols };
          db.prepare('INSERT INTO event (id, title, start_date, end_date, type, status, org, progress, note) VALUES (@id, @title, @start_date, @end_date, @type, @status, @org, @progress, @note)').run(row);
          db.prepare('INSERT INTO containment (parent_id, child_id, ordered, ord, compose) VALUES (?, ?, ?, ?, 0)').run(parent, id, task ? 0 : 1, nextOrd(parent));
          if (!task) db.prepare('INSERT INTO disp (parent_id, child_id) VALUES (?, ?)').run(parent, id);
          created.add(id);
          if (op.tmp_id) tmp[op.tmp_id] = id;
          break;
        }
        case 'move': {
          const id = rid(op.id), from = rid(op.from), to = rid(op.to);
          touchable(id, '옮길'); touchable(to, '받을');
          const e = db.prepare('SELECT * FROM containment WHERE parent_id = ? AND child_id = ?').get(from, id);
          if (!e) at(`${from} 안에 ${id}가 없습니다`);
          if (from === to) break;
          if (id === to || reaches.get({ from: id, to })) at('포함이 순환합니다');
          db.prepare('DELETE FROM containment WHERE parent_id = ? AND child_id = ?').run(from, id);
          db.prepare('INSERT OR REPLACE INTO containment (parent_id, child_id, ordered, ord, compose) VALUES (?, ?, ?, ?, ?)').run(to, id, e.ordered, nextOrd(to), e.compose);
          const d = db.prepare('SELECT 1 FROM disp WHERE parent_id = ? AND child_id = ?').get(from, id);
          if (d) {
            db.prepare('DELETE FROM disp WHERE parent_id = ? AND child_id = ?').run(to, id);
            db.prepare('UPDATE disp SET parent_id = ?, pos_x = NULL, pos_w = NULL WHERE parent_id = ? AND child_id = ?').run(to, from, id);
          }
          break;
        }
        case 'remove': {
          const id = rid(op.id), from = rid(op.from);
          touchable(id, '뺄');
          if (!db.prepare('SELECT 1 FROM containment WHERE parent_id = ? AND child_id = ?').get(from, id)) at(`${from} 안에 ${id}가 없습니다`);
          db.prepare('DELETE FROM containment WHERE parent_id = ? AND child_id = ?').run(from, id);
          db.prepare('DELETE FROM disp WHERE parent_id = ? AND child_id = ?').run(from, id);
          break;
        }
        case 'add_relation': {
          const from = rid(op.from), to = rid(op.to);
          if (!['dep', 'ref'].includes(op.type)) at('type은 dep(선행)·ref(참조)');
          touchable(from, '출발'); touchable(to, '도착');
          if (from === to) at('같은 일정끼리는 잇지 않습니다');
          if (op.type === 'dep' && depReaches.get({ from: to, to: from })) at('선행이 순환합니다');
          if (db.prepare('SELECT 1 FROM rel WHERE type = ? AND from_id = ? AND to_id = ?').get(op.type, from, to)) break;
          const id = newId('r');
          db.prepare('INSERT INTO rel (id, type, from_id, to_id) VALUES (?, ?, ?, ?)').run(id, op.type, from, to);
          if (op.tmp_id) tmp[op.tmp_id] = id;
          break;
        }
        case 'remove_relation': {
          const r = db.prepare('SELECT * FROM rel WHERE id = ?').get(rid(op.id));
          if (!r) at('관계가 없습니다');
          touchable(r.from_id, '출발'); touchable(r.to_id, '도착');
          db.prepare('DELETE FROM rel WHERE id = ?').run(r.id);
          break;
        }
        default:
          at('모르는 op (update_event·add_event·move·remove·add_relation·remove_relation)');
      }
    } catch (err) {
      if (String(err.message).startsWith('변경 ')) throw err;
      throw new Error(`변경 ${i + 1}(${op?.op}): ${err.message}`);
    }
  });
  return tmp;
}

// ── 내보내는 모양 ─────────────────────────────────────────────────────────

const INT = { type: 'integer' };
const STR = { type: 'string' };

function eventOut(e) {
  return { id: e.id, ti: e.title, s: e.start_date, e: e.end_date, ty: e.type, st: e.status, og: e.org, pg: e.progress, note: e.note };
}

function compactDoc(doc) {
  const d = JSON.parse(JSON.stringify(doc));
  const disp = d.meta?.display ?? {};
  d.meta = { name: d.meta.name, start: d.meta.start, end: d.meta.end, dated: disp.dated !== false, ...(d.meta.statusLabels ? { statusLabels: d.meta.statusLabels } : {}) };
  delete d.bands;
  d.items = (d.items ?? []).map((it) => {
    const p = it.place ?? {};
    return { ...it, place: { t: p.t, tracks: p.tracks, ...(p.slot != null ? { slot: p.slot } : {}) } };
  });
  return d;
}

function commitOut(x, view, boardName) {
  return {
    id: x.id, kind: x.kind, author: x.authorKind, client: x.authorKind === 'claude' ? x.author : undefined, message: x.message,
    instruction: x.instruction ?? undefined, reason: x.reason ?? undefined, created: x.createdAt, cells: x.changes,
    branch_id: x.branchId ?? undefined, boards: x.boards.filter((b) => view.pub.has(b)).map((b) => ({ id: b, name: boardName(b) })),
  };
}

function changeOut(ch, names) {
  const t = (id) => names?.events?.[id] ?? null;
  const base = { table: ch.tbl, key: ch.key };
  if (ch.tbl === 'event') return { ...base, event: t(ch.key), field: ch.col === '*' ? (ch.before ? 'deleted' : 'created') : (COL_TO_FIELD[ch.col] ?? ch.col), before: brief(ch.before), after: brief(ch.after) };
  if (ch.tbl === 'containment' || ch.tbl === 'disp') {
    const k = keyParts(ch.tbl, ch.key);
    return { ...base, parent: k.parent_id, parent_title: t(k.parent_id), child: k.child_id, child_title: t(k.child_id), field: ch.col === '*' ? (ch.before ? 'removed' : 'added') : ch.col, before: brief(ch.before), after: brief(ch.after) };
  }
  if (ch.tbl === 'rel') return { ...base, field: ch.col === '*' ? (ch.before ? 'removed' : 'added') : ch.col, before: brief(ch.before), after: brief(ch.after) };
  return { ...base, field: ch.col, before: brief(ch.before), after: brief(ch.after) };
}

const brief = (v) => {
  if (v == null) return null;
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > 300 ? `${s.slice(0, 300)}…` : (typeof v === 'string' ? v : v);
};
