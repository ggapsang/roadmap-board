-- 029 · 커밋(변경 기록)·브랜치 (docs/BRANCH.md §5)
--
-- 저장은 그대로 실시간이고, 커밋은 지점에서만 생긴다. 커밋 = 마지막 커밋 뒤 바뀐 칸들(전→후) + 누가·왜.
-- 이벤트·관계가 아닌 작업 기록이라 4대상과 따로 둔다. 지우지 않는다(2026-12-15 사용자: 모든 기록은 남긴다).

CREATE TABLE "commit" (
  id              INTEGER PRIMARY KEY,
  branch_id       INTEGER,                          -- NULL = 메인
  kind            TEXT    NOT NULL,                 -- init | manual | auto | op | revert | restore | merge | pull | claude
  author_kind     TEXT    NOT NULL DEFAULT 'user',  -- user | claude | system
  author          TEXT    NOT NULL DEFAULT '',
  message         TEXT    NOT NULL DEFAULT '',
  instruction     TEXT,                             -- Claude 커밋: 사용자 지시 원문
  reason          TEXT,                             -- Claude 커밋: 이유
  parent_id       INTEGER,
  merge_parent_id INTEGER,                          -- 합치기: 브랜치 쪽 머리
  reverts_id      INTEGER,                          -- 되돌리기: 되돌린 커밋
  detail_json     TEXT,                             -- 합치기에서 뺀 것·충돌에서 고른 것 등
  changes         INTEGER NOT NULL DEFAULT 0,
  boards_json     TEXT,
  started_at      TEXT,                             -- 묶인 편집의 첫 시각(내 작업)
  created_at      TEXT    NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX commit_branch ON "commit"(branch_id, id);

-- 칸 하나 = 한 줄. 값은 JSON(행 전체·목록·한 값)
CREATE TABLE commit_change (
  commit_id INTEGER NOT NULL REFERENCES "commit"(id) ON DELETE CASCADE,
  seq       INTEGER NOT NULL,
  tbl       TEXT    NOT NULL,
  key       TEXT    NOT NULL,
  col       TEXT    NOT NULL,
  before    TEXT,
  after     TEXT,
  PRIMARY KEY (commit_id, seq)
);
CREATE INDEX commit_change_cell ON commit_change(tbl, key, col);

CREATE TABLE commit_board (
  commit_id INTEGER NOT NULL REFERENCES "commit"(id) ON DELETE CASCADE,
  board_id  INTEGER NOT NULL,
  PRIMARY KEY (commit_id, board_id)
);
CREATE INDEX commit_board_board ON commit_board(board_id, commit_id);

-- 커밋 때 데이터 전체(압축) — 과거 시점 복원을 빠르게. 50커밋마다 + 첫 커밋
CREATE TABLE checkpoint (
  commit_id INTEGER PRIMARY KEY REFERENCES "commit"(id) ON DELETE CASCADE,
  data      BLOB    NOT NULL
);

-- 마지막 커밋 때 데이터(압축) — 다음 커밋은 지금과 이것의 차이
CREATE TABLE history_head (
  id        INTEGER PRIMARY KEY CHECK (id = 1),
  commit_id INTEGER NOT NULL,
  data      BLOB    NOT NULL
);

-- 브랜치 — 어느 커밋에서 뜬 DB 데이터 전체의 작업 사본(파일 하나). 범위는 보드 id 목록(NULL = 전체)
CREATE TABLE branch (
  id             INTEGER PRIMARY KEY,
  name           TEXT    NOT NULL,
  scope_json     TEXT,
  base_commit_id INTEGER,
  file           TEXT    NOT NULL,
  status         TEXT    NOT NULL DEFAULT 'open',   -- open | merged | closed
  author_kind    TEXT    NOT NULL DEFAULT 'user',
  instruction    TEXT,
  created_at     TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at     TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  closed_at      TEXT
);
