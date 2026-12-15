/**
 * 데이터 스냅샷 · 칸 차이 · 칸 적용 (docs/BRANCH.md §2·§4) — 메인·브랜치 DB 어느 쪽에서도 같은 코드.
 *
 * 스냅샷 = 데이터 표(이벤트·포함·배치·관계·보드 + 보드의 구간·조직 목록)를 칸 단위로 비교할 수 있게 읽은 것.
 *   { rows: { event: { [key]: {열: 값} }, containment, disp, rel, board }, lists: { band: { [boardId]: [...] }, org } }
 * 보드의 meta_json은 맨 위 키 하나하나를 `meta.<키>` 칸으로(JSON 글자), 구간·조직은 보드마다 목록 하나를 한 칸으로.
 *
 * 변경 = { tbl, key, col, before, after }
 *   col '*'    행이 생김(before null) / 없어짐(after null) — 값은 행 전체
 *   col 'list' 구간·조직 목록 통째
 *   그 밖      한 칸(열)의 값
 * 열 목록은 PRAGMA로 읽는다 — 마이그레이션이 열을 더해도 그대로 기록된다.
 */
import zlib from 'node:zlib';

export const ROW_TABLES = ['board', 'event', 'containment', 'disp', 'rel'];
export const LIST_TABLES = ['band', 'org'];
const KEYS = { event: ['id'], containment: ['parent_id', 'child_id'], disp: ['parent_id', 'child_id'], rel: ['id'], board: ['id'] };
// 기록하지 않는 열 — 시각·화면 캐시(본질도 표시 값도 아니다)
const SKIP = { board: ['id', 'created_at', 'updated_at', 'opened_at', 'meta_json'] };
const SEP = '\u001f';

export const keyOf = (tbl, row) => KEYS[tbl].map((k) => String(row[k])).join(SEP);
export const keyParts = (tbl, key) => {
  const parts = key.split(SEP);
  return Object.fromEntries(KEYS[tbl].map((k, i) => [k, tbl === 'board' ? Number(parts[i]) : parts[i]]));
};

const colCache = new WeakMap();
function columns(db, tbl) {
  let m = colCache.get(db);
  if (!m) colCache.set(db, (m = {}));
  if (!m[tbl]) {
    const skip = new Set([...(SKIP[tbl] ?? []), ...KEYS[tbl]]);
    m[tbl] = db.prepare(`PRAGMA table_info(${tbl})`).all().map((c) => c.name).filter((c) => !skip.has(c));
  }
  return m[tbl];
}

function metaCells(json) {
  const out = {};
  if (!json) return out;
  let m;
  try { m = JSON.parse(json); } catch { return out; }
  for (const [k, v] of Object.entries(m ?? {})) if (v != null) out[`meta.${k}`] = JSON.stringify(v);
  return out;
}

/** 지금 DB의 데이터 스냅샷 */
export function readSnapshot(db) {
  const rows = {};
  for (const tbl of ROW_TABLES) {
    const cols = columns(db, tbl);
    const out = (rows[tbl] = {});
    for (const r of db.prepare(`SELECT * FROM ${tbl}`).all()) {
      const v = {};
      for (const c of cols) v[c] = r[c] ?? null;
      if (tbl === 'board') Object.assign(v, metaCells(r.meta_json));
      out[keyOf(tbl, r)] = v;
    }
  }
  const lists = { band: {}, org: {} };
  for (const r of db.prepare('SELECT * FROM band ORDER BY board_id, ord').all()) {
    (lists.band[r.board_id] ??= []).push({ id: r.id, mode: r.mode, from: r.from_date, to: r.to_date, label: r.label, scale: r.scale });
  }
  for (const r of db.prepare('SELECT * FROM org ORDER BY board_id, ord').all()) (lists.org[r.board_id] ??= []).push(r.name);
  return { rows, lists };
}

export const emptySnapshot = () => ({ rows: Object.fromEntries(ROW_TABLES.map((t) => [t, {}])), lists: { band: {}, org: {} } });

const same = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);

/** 두 스냅샷의 칸 차이 (a → b) */
export function diffSnapshots(a, b) {
  const out = [];
  for (const tbl of ROW_TABLES) {
    const A = a.rows[tbl] ?? {}, B = b.rows[tbl] ?? {};
    for (const [key, rb] of Object.entries(B)) {
      const ra = A[key];
      if (!ra) { out.push({ tbl, key, col: '*', before: null, after: rb }); continue; }
      for (const col of new Set([...Object.keys(ra), ...Object.keys(rb)])) {
        const va = ra[col] ?? null, vb = rb[col] ?? null;
        if (!same(va, vb)) out.push({ tbl, key, col, before: va, after: vb });
      }
    }
    for (const [key, ra] of Object.entries(A)) if (!B[key]) out.push({ tbl, key, col: '*', before: ra, after: null });
  }
  for (const tbl of LIST_TABLES) {
    const A = a.lists[tbl] ?? {}, B = b.lists[tbl] ?? {};
    for (const key of new Set([...Object.keys(A), ...Object.keys(B)])) {
      const va = A[key]?.length ? A[key] : null, vb = B[key]?.length ? B[key] : null;
      if (!same(va, vb)) out.push({ tbl, key: String(key), col: 'list', before: va, after: vb });
    }
  }
  return out;
}

/** 스냅샷에서 칸 하나의 값 (행이면 행 전체, 없으면 null) */
export function cellOf(snap, { tbl, key, col }) {
  if (col === 'list') { const v = snap.lists[tbl]?.[key]; return v?.length ? v : null; }
  const row = snap.rows[tbl]?.[key];
  if (col === '*') return row ?? null;
  return row ? (row[col] ?? null) : null;
}
export const sameValue = same;

/** 스냅샷(메모리)에 변경을 적용한다 — dir 'after'면 앞으로, 'before'면 거꾸로 */
export function applyToSnapshot(snap, changes, dir = 'after') {
  const list = dir === 'after' ? changes : [...changes].reverse();
  for (const ch of list) {
    const v = ch[dir];
    if (ch.col === 'list') { if (v) snap.lists[ch.tbl][ch.key] = v; else delete snap.lists[ch.tbl][ch.key]; continue; }
    const rows = snap.rows[ch.tbl];
    if (ch.col === '*') { if (v) rows[ch.key] = { ...v }; else delete rows[ch.key]; continue; }
    if (rows[ch.key]) rows[ch.key][ch.col] = v;
  }
  return snap;
}

export const cloneSnapshot = (s) => JSON.parse(JSON.stringify(s));

/**
 * 변경 → 그 칸을 보는 보드들(docs/BRANCH.md §3). 포함을 거슬러 보드 루트까지 — 스냅샷들의 포함을 합쳐서 본다.
 * 보드·구간·조직 칸은 그 보드. 관계는 양 끝 중 어느 쪽이든 보이는 보드.
 * @returns (ch) => number[]
 */
export function boardsOfChanges(...snaps) {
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
  return (ch) => {
    if (ch.tbl === 'board' || ch.tbl === 'band' || ch.tbl === 'org') return [Number(ch.key)];
    let ids = [];
    if (ch.tbl === 'event') ids = [ch.key];
    else if (ch.tbl === 'containment' || ch.tbl === 'disp') ids = [keyParts(ch.tbl, ch.key).parent_id];
    else if (ch.tbl === 'rel') {
      const r = ch.after ?? ch.before ?? snaps.map((s) => s.rows.rel[ch.key]).find(Boolean) ?? {};
      ids = [r.from_id, r.to_id].filter(Boolean);
    }
    const out = new Set();
    for (const id of ids) for (const b of reach(id)) out.add(b);
    return [...out];
  };
}
export const pack = (s) => zlib.deflateSync(Buffer.from(JSON.stringify(s)));
export const unpack = (b) => JSON.parse(zlib.inflateSync(b).toString());

// ── DB에 적용 ───────────────────────────────────────────────────────────

const ORDER = { board: 0, event: 1, containment: 2, disp: 3, rel: 4, band: 5, org: 6 };

/**
 * 변경들을 DB에 쓴다. values: 각 변경에 쓸 값(같은 순서) — 보통 ch.after(앞으로) 또는 ch.before(되돌리기).
 * 생기는 것은 보드 → 이벤트 → 포함 → 배치 → 관계 → 목록 순, 없어지는 것은 그 반대(보드가 마지막).
 * 호출하는 쪽이 트랜잭션으로 감싼다.
 */
export function writeCells(db, changes, values) {
  const items = changes.map((ch, i) => ({ ch, v: values[i] }));
  const removing = (x) => x.ch.col === '*' && x.v == null;
  const adds = items.filter((x) => !removing(x)).sort((a, b) => ORDER[a.ch.tbl] - ORDER[b.ch.tbl]);
  const dels = items.filter(removing).sort((a, b) => ORDER[b.ch.tbl] - ORDER[a.ch.tbl]);
  for (const { ch, v } of [...adds, ...dels]) writeCell(db, ch, v);
}

function writeCell(db, { tbl, key, col }, v) {
  if (col === 'list') {
    const bid = Number(key);
    if (!db.prepare('SELECT 1 FROM board WHERE id = ?').get(bid)) return;   // 보드가 없으면 목록도 없다
    db.prepare(`DELETE FROM ${tbl} WHERE board_id = ?`).run(bid);
    if (tbl === 'band') {
      const ins = db.prepare('INSERT INTO band (board_id, id, ord, mode, from_date, to_date, label, scale) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      (v ?? []).forEach((b, i) => ins.run(bid, b.id, i, b.mode ?? 'month-week', b.from, b.to, b.label ?? '', b.scale ?? 1));
    } else {
      const ins = db.prepare('INSERT INTO org (board_id, ord, name) VALUES (?, ?, ?)');
      (v ?? []).forEach((name, i) => ins.run(bid, i, name));
    }
    return;
  }
  const where = KEYS[tbl].map((k) => `${k} = @${k}`).join(' AND ');
  const keys = keyParts(tbl, key);
  if (col === '*') {
    if (v == null) { db.prepare(`DELETE FROM ${tbl} WHERE ${where}`).run(keys); return; }
    const cols = columns(db, tbl);
    const row = { ...keys };
    for (const c of cols) row[c] = v[c] ?? null;
    if (tbl === 'board') row.meta_json = metaJson(v);
    const names = Object.keys(row).filter((c) => row[c] !== null || !NOT_NULL(db, tbl).has(c));
    const exists = db.prepare(`SELECT 1 FROM ${tbl} WHERE ${where}`).get(keys);
    if (exists) {
      const sets = names.filter((c) => !KEYS[tbl].includes(c)).map((c) => `${c} = @${c}`).join(', ');
      if (sets) db.prepare(`UPDATE ${tbl} SET ${sets} WHERE ${where}`).run(pick(row, names));
    } else {
      db.prepare(`INSERT INTO ${tbl} (${names.join(', ')}) VALUES (${names.map((c) => '@' + c).join(', ')})`).run(pick(row, names));
    }
    return;
  }
  if (col.startsWith('meta.')) {
    const r = db.prepare(`SELECT meta_json FROM board WHERE ${where}`).get(keys);
    if (!r) return;
    let m = {};
    try { m = JSON.parse(r.meta_json || '{}') ?? {}; } catch { m = {}; }
    const k = col.slice(5);
    if (v == null) delete m[k]; else m[k] = JSON.parse(v);
    db.prepare(`UPDATE board SET meta_json = @m WHERE ${where}`).run({ ...keys, m: JSON.stringify(m) });
    return;
  }
  db.prepare(`UPDATE ${tbl} SET ${col} = @v WHERE ${where}`).run({ ...keys, v });
}

const pick = (o, names) => Object.fromEntries(names.map((n) => [n, o[n]]));
function metaJson(row) {
  const m = {};
  for (const [k, v] of Object.entries(row)) if (k.startsWith('meta.') && v != null) m[k.slice(5)] = JSON.parse(v);
  return JSON.stringify(m);
}
const nnCache = new WeakMap();
function NOT_NULL(db, tbl) {
  let m = nnCache.get(db);
  if (!m) nnCache.set(db, (m = {}));
  // NOT NULL이면서 기본값이 있는 열은 null을 넣지 말고 기본값에 맡긴다
  m[tbl] ??= new Set(db.prepare(`PRAGMA table_info(${tbl})`).all().filter((c) => c.notnull && c.dflt_value != null).map((c) => c.name));
  return m[tbl];
}
