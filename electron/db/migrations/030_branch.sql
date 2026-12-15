-- 브랜치(docs/BRANCH.md §6·§7) — 브랜치 파일 안의 기준(3방향 합치기의 공통 조상)과 메인 쪽 브랜치 정보.
-- branch_base: 브랜치 파일에서만 쓴다(메인 DB에선 비어 있음). 합치기·가져오기 뒤 앞으로 당긴다.
CREATE TABLE branch_base (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  data       BLOB    NOT NULL,                         -- 기준 데이터 스냅샷(zlib JSON, electron/history/snapshot.js)
  updated_at TEXT    NOT NULL DEFAULT (datetime('now','localtime'))
);
-- 합칠 때 메인으로 옮겨 온 브랜치 커밋의 끝(브랜치 파일 안 커밋 id) — 다음 합치기는 그 뒤 것만 옮긴다
ALTER TABLE branch ADD COLUMN copied_to INTEGER NOT NULL DEFAULT 0;
-- 합친 횟수·마지막 합친 때
ALTER TABLE branch ADD COLUMN merged_at TEXT;
