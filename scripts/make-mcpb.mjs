/**
 * Claude 확장 꾸러미 — dist/WOLFPACK-<버전>.mcpb (docs/BRANCH.md §11). Claude Desktop 설정 › 확장 프로그램에 끌어다 놓거나 두 번 눌러 설치한다.
 * 안에는 다리(electron/mcp/bridge.cjs)뿐 — Claude에 든 Node로 돌고, 앱이 적어 둔 %APPDATA%/wolfpack/mcp-launch.json으로 떠 있는 WOLFPACK에
 * 붙는다(앱을 띄우지 않는다 — 꺼져 있으면 '꺼져 있음', 켜지면 다시 붙는다). 도구 처리는 앱 안 서버가 한다 — 도구를 바꿔도 앱만 고치면 되고 꾸러미는 다시 안 만들어도 된다.
 * .mcpb는 zip이다 — PowerShell Compress-Archive로 묶는다.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const out = path.join(ROOT, 'dist');
const stage = path.join(out, 'mcpb');
fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(path.join(stage, 'server'), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'electron', 'mcp', 'bridge.cjs'), path.join(stage, 'server', 'bridge.cjs'));
fs.copyFileSync(path.join(ROOT, 'assets', 'icon.png'), path.join(stage, 'icon.png'));

const tools = [
  ['list_boards', '공개된 보드 목록'],
  ['read_board', '보드 하나 — 트랙·일정·관계'],
  ['search_events', '제목·비고로 일정 찾기'],
  ['get_event', '일정 하나와 놓인 보드·포함·관계'],
  ['read_guide', '보드 문서 읽는 법·고치는 법'],
  ['list_commits', '변경 기록 — 누가 무엇을 왜'],
  ['get_commit', '기록 하나의 바뀐 칸'],
  ['cell_lineage', '칸 하나가 지금 값이 되기까지'],
  ['track_claude_work', 'Claude 작업이 지금 살아 있는지'],
  ['list_branches', '브랜치 목록'],
  ['branch_status', '브랜치와 메인의 차이'],
  ['create_branch', '브랜치 만들기(지시 원문과 함께)'],
  ['apply_changes', '브랜치에 고치기 — 기록 하나로 남는다'],
  ['pull_from_main', '메인의 새 변경을 브랜치로'],
  ['request_review', '사용자에게 검토 요청(합치기는 사용자)'],
];
const manifest = {
  manifest_version: '0.2',
  name: 'wolfpack',
  display_name: 'WOLFPACK',
  version: pkg.version,
  description: '이 PC에서 켜 둔 WOLFPACK 로드맵을 Claude가 읽고, 브랜치에 고칩니다(합치기는 사용자).',
  long_description: '이 PC의 WOLFPACK 앱에 이름 있는 파이프로 붙습니다. Claude가 여러 보드를 읽고 변경 기록을 보며, 브랜치를 만들어 고칩니다 — 고친 것은 지시·이유와 함께 기록으로 남고, 메인에 합치는 것은 앱에서 사용자가 합니다. 모드(끔·읽기만·브랜치에서 작업·메인에 바로)와 보드마다 공개 범위는 앱의 도구 막대 MCP에서 정합니다. WOLFPACK을 켜 두어야 합니다 — 이 확장은 앱을 켜지 않고, 꺼져 있으면 꺼져 있다고 알립니다(켜면 다시 연결됩니다). 데이터를 이 PC 밖으로 보내지 않습니다(Claude와의 대화 말고는).',
  author: { name: pkg.author || 'WOLFPACK' },
  icon: 'icon.png',
  server: {
    type: 'node',
    entry_point: 'server/bridge.cjs',
    mcp_config: { command: 'node', args: ['${__dirname}/server/bridge.cjs'] },
  },
  tools: tools.map(([name, description]) => ({ name, description })),
  compatibility: { platforms: ['win32'], runtimes: { node: '>=18.0.0' } },
};
fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2));

const zip = path.join(out, `WOLFPACK-${pkg.version}.zip`);
const mcpb = path.join(out, `WOLFPACK-${pkg.version}.mcpb`);
fs.rmSync(zip, { force: true }); fs.rmSync(mcpb, { force: true });
execFileSync('powershell', ['-NoProfile', '-Command', `Compress-Archive -Path '${stage}\\*' -DestinationPath '${zip}'`], { stdio: 'inherit' });
fs.renameSync(zip, mcpb);
console.log('[mcpb]', mcpb, `${Math.round(fs.statSync(mcpb).size / 1024)}KB`);
