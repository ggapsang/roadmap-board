-- MCP 공개 범위(docs/BRANCH.md §11) — 보드마다 Claude(MCP)에게 보일지. 0이면 그 보드만 보는 칸은 읽기·검색·기록·쓰기 어디에도 나가지 않는다.
-- 보드 설정이라 변경 기록(커밋)의 칸으로도 남는다.
ALTER TABLE board ADD COLUMN mcp_public INTEGER NOT NULL DEFAULT 1;
