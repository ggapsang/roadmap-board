/**
 * Electron 메인 프로세스.
 *
 * 렌더러는 ES 모듈로 되어 있어서 file:// 로 띄우면 모듈 로딩이 CORS에 막힌다.
 * 그래서 커스텀 app:// 프로토콜을 등록해 정적 파일을 돌려준다.
 * nodeIntegration은 끄고, DB 접근은 preload가 노출한 IPC로만 한다.
 */
import { app, BrowserWindow, protocol, net, ipcMain, shell, dialog, Menu, nativeTheme, Tray, nativeImage, clipboard, ClipboardItem, Notification } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openDatabase } from './db/index.js';
import { BoardRepository } from './db/repository.js';
import { HostingManager } from './hosting/index.js';
import { History } from './history/index.js';
import { BranchManager } from './history/branches.js';
import { McpHost, pipePath, connectionConfig } from './mcp/server.js';
// 스모크 — 기본 점검 + 고친 코드에 닿는 단계만(electron/smoke/). 렌더러와 같은 시드를 쓴다.
import { runSmoke } from './smoke/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const DEV = process.argv.includes('--dev');
/** --smoke : 창을 띄워 렌더 결과를 점검하고 바로 종료한다 (npm test) */
const SMOKE = process.argv.includes('--smoke');
/** --repro : --db(복사본)로 조합(구성)·합치기 왕복을 점검한다. DB를 고쳐 쓰므로 복사본만. */
const REPRO = process.argv.includes('--repro');
/** --background : 창을 띄우지 않고 트레이로 시작한다(다리가 꺼진 앱을 띄울 때) */
const BACKGROUND = process.argv.includes('--background');
/** --shot <디렉터리> : 스모크 중 화면을 캡처한다 */
function shotDir() {
  const i = process.argv.indexOf('--shot');
  return i >= 0 && process.argv[i + 1] ? path.resolve(process.argv[i + 1]) : null;
}

/** --db <경로> 로 DB 파일을 지정할 수 있다 (여러 과제를 따로 관리할 때) */
function resolveDbPath() {
  const i = process.argv.indexOf('--db');
  if (i >= 0 && process.argv[i + 1]) return path.resolve(process.argv[i + 1]);
  // 스모크는 문서를 고쳐 쓰므로 실제 DB를 건드리면 안 된다
  if (SMOKE) return path.join(app.getPath('temp'), `wolfpack-smoke-${process.pid}.db`);
  return path.join(app.getPath('userData'), 'wolfpack.db');
}

/**
 * Roadmap Board 시절의 DB를 이어받는다.
 * 앱 이름이 바뀌면 userData 경로가 통째로 달라져서, 그냥 두면 사용자가 만든
 * 보드가 사라진 것처럼 보인다. 새 경로가 비어 있을 때만 한 번 복사한다.
 */
function adoptLegacyDatabase(target) {
  if (fs.existsSync(target)) return;
  if (process.argv.includes('--db')) return;   // 옛 DB는 기본 위치의 것 — --db로 따로 고른 파일에 끼워 넣지 않는다
  const legacy = path.join(path.dirname(app.getPath('userData')), 'roadmap-board', 'roadmap.db');
  if (!fs.existsSync(legacy)) return;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(legacy + suffix)) fs.copyFileSync(legacy + suffix, target + suffix);
    }
    console.log('[db] 이전 버전(Roadmap Board)의 데이터를 이어받았습니다:', legacy);
  } catch (err) {
    console.error('[db] 이전 데이터를 옮기지 못했습니다:', err);
  }
}

/**
 * 설치판 첫 실행 — DB가 아직 없으면 설치 파일에 든 예시 DB(resources/example.db)로 시작한다.
 * 만드는 법은 scripts/make-example-db.mjs. 이미 DB가 있으면(쓰던 사람·재설치) 절대 덮지 않는다.
 * 개발 실행(npm start)에서는 쓰지 않는다 — 예시가 필요하면 런처의 '예시 로드맵'이 있다.
 */
function seedExampleDatabase(target) {
  if (!app.isPackaged || fs.existsSync(target)) return;
  const example = path.join(process.resourcesPath, 'example.db');
  if (!fs.existsSync(example)) return;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(example, target);
    console.log('[db] 첫 실행 — 예시 DB로 시작합니다:', example);
  } catch (err) {
    console.error('[db] 예시 DB를 복사하지 못했습니다:', err);
  }
}

// 스모크·재현은 창이 다른 창에 가려져도 끝까지 돌아야 한다. Chromium은 가려진 창의 그리기·타이머를 늦추거나
// 멈추는데(requestAnimationFrame이 안 옴), 그러면 캡처·렌더 대기 단계가 제멋대로 시간 초과가 난다.
if (SMOKE || REPRO) {
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
  app.commandLine.appendSwitch('disable-background-timer-throttling');
}

/**
 * 작업 표시줄·알림에 Electron 아이콘이 나오지 않게(2026-12-15·16 사용자 — 재현으로 확인한 것):
 * - 작업 표시줄 단추는 창의 앱 식별자(AUMID)를 단 시작 메뉴 바로가기의 아이콘을 쓴다. 바로가기에 아이콘이 없으면 대상(electron.exe)의 아톰.
 * - Windows 알림을 띄울 때마다 Electron이 프로세스 식별자로 Programs/Electron.lnk를 아이콘 없이 다시 쓴다 — 그 뒤 뜨는 창(트레이에서 다시
 *   띄운 창 포함)은 아톰, 알림 머리도 'Electron'·아톰.
 * 그래서 개발 실행(electron.exe)은
 * - 창 식별자를 프로세스 식별자와 따로(WINDOW_ID — Electron이 바로가기를 만들지 않는 식별자) 두고 창마다 아이콘을 준다 → 바로가기와 무관하게 WOLFPACK.
 * - 프로세스 식별자로 우리 바로가기 'WOLFPACK (개발)'(아이콘 있음)를 둔다 → 알림 머리가 그 이름·아이콘. 같은 식별자의 바로가기가 둘이면 먼저
 *   있던 것을 쓰므로, Electron이 만든 것(Electron.lnk)은 켤 때·알림 뒤·끌 때 지운다(알림마다 새로 생기지만 늘 우리 것보다 나중이다).
 * 설치판은 식별자가 설치기 바로가기(WOLFPACK.exe — 늑대 아이콘)와 같아 그대로 둔다. 개발 식별자를 설치판과 다르게 두는 건 같은 이름의
 * 바로가기(설치판 Programs/WOLFPACK.lnk)를 덮지 않으려는 것.
 */
const UNPACKED = !app.isPackaged;   // 개발 실행(electron.exe) — 위 DEV(--dev, 개발자 도구)와 다르다
const APP_ID = UNPACKED ? (process.env.WOLFPACK_AUMID || 'kr.daim.wolfpack.dev') : 'kr.daim.wolfpack';   // 시험은 WOLFPACK_AUMID로 떠 있는 앱과 갈린다
const WINDOW_ID = UNPACKED ? `${APP_ID}.window` : APP_ID;
const DEV_SHORTCUT = APP_ID === 'kr.daim.wolfpack.dev' ? 'WOLFPACK (개발)' : `WOLFPACK (${APP_ID})`;
if (process.platform === 'win32') app.setAppUserModelId(APP_ID);

function startMenuDir() { return path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs'); }

/** 개발 실행: 우리 바로가기를 두고, 프로세스 식별자를 단 다른 바로가기(Electron.lnk)는 지운다. 켤 때·알림 뒤·끌 때. */
function fixShortcutIcon() {
  if (process.platform !== 'win32' || !UNPACKED) return;
  const dir = startMenuDir();
  const icon = path.join(ROOT, 'build', 'icon.ico');
  try {
    const own = path.join(dir, `${DEV_SHORTCUT}.lnk`);
    let cur = null;
    try { cur = shell.readShortcutLink(own); } catch { /* 없음 */ }
    if (!cur || cur.appUserModelId !== APP_ID || (cur.icon || '').toLowerCase() !== icon.toLowerCase() || cur.target !== process.execPath) {
      shell.writeShortcutLink(own, cur ? 'replace' : 'create', { target: process.execPath, args: `"${ROOT}"`, cwd: ROOT, appUserModelId: APP_ID, icon, iconIndex: 0, description: 'WOLFPACK 개발 실행' });
    }
    for (const f of fs.readdirSync(dir)) {
      if (!/\.lnk$/i.test(f) || f === `${DEV_SHORTCUT}.lnk`) continue;
      const p = path.join(dir, f);
      let l;
      try { l = shell.readShortcutLink(p); } catch { continue; }
      if (l.appUserModelId !== APP_ID) continue;
      try { fs.unlinkSync(p); } catch { shell.writeShortcutLink(p, 'update', { icon, iconIndex: 0 }); }   // 못 지우면 아이콘이라도
    }
  } catch { /* 시작 메뉴를 못 읽음 */ }
}

protocol.registerSchemesAsPrivileged([{
  scheme: 'app',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
}]);

let db = null;
let repo = null;
let win = null;
/** 보드 호스팅(docs/SHARE.md) — 사본·이력·웹 서버 */
let hosting = null;
/** 커밋(변경 기록) — docs/BRANCH.md. 저장은 실시간, 커밋은 지점에서만 */
let history = null;
/** 브랜치(docs/BRANCH.md §6) — 창마다 메인 또는 브랜치 하나(winState st.store). MAIN은 메인 DB의 {db, repo, history} */
let branches = null;
let MAIN = null;
/** MCP 서버(앱 안) — electron/mcp/server.js */
let mcp = null;
/** 호스팅 id → 그 호스팅을 고치는 호스트 창(호스팅 창은 같은 렌더러를 ?hosting=id로 띄운다 — 탭·런처 없이 사본 하나만) */
const hostWindows = new Map();

/**
 * 시스템 트레이(작업 표시줄 오른쪽 아래 알림 영역) — **X(닫기)를 누르면 트레이로 숨는다(카카오톡처럼, 2026-12-08 사용자).**
 * 최소화는 보통 최소화(작업 표시줄)다 — 11-11에 최소화를 트레이로 숨기게 했다가 불편하다고 바꿨다. 끄는 것은 트레이 메뉴 '종료'·
 * 메뉴 파일 > 종료. 창이 여럿이면 X는 그 창만 닫고, 화면에 남은 마지막 창의 X만 숨긴다(탭·쓰던 것을 그대로 두고). 아이콘을 누르면
 * 숨은 창이 돌아오고, 오른쪽 클릭 메뉴는 열기·종료. 트레이에 숨어 있어도 앱은 돈다(호스팅 웹 서버도).
 * 스모크·재현은 트레이를 만들지 않는다(창을 숨기면 캡처가 멈춘다) — 그땐 X가 예전처럼 닫는다.
 */
let tray = null;
/** 종료 중 — 이때의 닫기는 숨기지 않는다(before-quit·Windows 로그오프/종료) */
let quitting = false;
const USE_TRAY = process.platform === 'win32' && !SMOKE && !REPRO;

/** 숨었거나 최소화된 창을 앞으로 — 트레이에 숨은 창은 restore만으로는 안 보인다 */
function bringBack(w) {
  if (!w || w.isDestroyed()) return;
  if (w.isMinimized()) w.restore();
  if (!w.isVisible()) w.show();
  w.focus();
}
/** 코드가 창을 닫는다 — X와 달리 트레이로 숨기지 않는다 */
function closeWindow(w) {
  if (!w || w.isDestroyed()) return;
  const st = winState.get(w.webContents.id);
  if (st) st.exit = true;
  w.close();
}
/** w 말고 화면에 있는(작업 표시줄 포함) 창이 있나 — 최소화한 창은 isVisible()이 false라 따로 센다, 트레이에 숨긴 창(st.tray)은 빼고 */
function otherShown(w) {
  return [...winState.values()].some((st) => st.win !== w && !st.win.isDestroyed() && !st.tray
    && (st.win.isVisible() || st.win.isMinimized()));
}
/** 트레이 아이콘을 누르면 — 숨은 창을 모두 돌려놓는다(없으면 첫 창을 앞으로) */
function showFromTray() {
  const all = [...winState.values()].map((st) => st.win).filter((w) => !w.isDestroyed());
  const hidden = all.filter((w) => !w.isVisible() || w.isMinimized());
  for (const w of hidden) bringBack(w);
  if (!hidden.length) bringBack(win ?? all[0]);
}
function createTray() {
  // 1024px 아이콘을 그대로 주면 Windows가 거칠게 줄인다 — 배율별 크기를 미리 줄여 넣는다(100%·150%·200%)
  const src = nativeImage.createFromPath(path.join(ROOT, 'assets', 'icon.png'));
  const img = nativeImage.createEmpty();
  for (const [px, scaleFactor] of [[16, 1], [24, 1.5], [32, 2]]) {
    img.addRepresentation({ scaleFactor, buffer: src.resize({ width: px, height: px, quality: 'best' }).toPNG() });
  }
  tray = new Tray(img);
  tray.setToolTip('WOLFPACK');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'WOLFPACK 열기', click: showFromTray },
    { type: 'separator' },
    { label: '종료', click: () => app.quit() },   // before-quit이 창마다 쓰던 것을 저장하고 끈다
  ]));
  tray.on('click', showFromTray);
}

// 한 번만 실행 — 트레이에 숨어 있으면 꺼진 줄 알고 다시 실행하기 쉽다. 같은 DB를 두 앱이 함께 쓰지 않게, 두 번째 실행은
// 떠 있는 앱의 숨은 창을 돌려놓고 끝난다. --db로 다른 파일을 고른 실행·스모크·재현은 따로 돌 수 있게 둔다.
const SECOND = !SMOKE && !REPRO && !process.argv.includes('--db') && !app.requestSingleInstanceLock();
if (SECOND) app.quit();
else app.on('second-instance', () => showFromTray());

function registerProtocol() {
  protocol.handle('app', (request) => {
    const { pathname } = new URL(request.url);
    const rel = decodeURIComponent(pathname === '/' ? '/index.html' : pathname);
    const target = path.join(ROOT, rel);

    // 디렉터리 탈출 차단
    if (!target.startsWith(ROOT + path.sep)) {
      return new Response('Forbidden', { status: 403 });
    }
    if (!fs.existsSync(target)) {
      return new Response('Not Found', { status: 404 });
    }
    return net.fetch(pathToFileURL(target).toString());
  });
}

/**
 * 확대·축소는 **보드만** 한다(렌더러 src/main.js setBoardZoom — 도구 모음·패널은 그대로). 창 배율은 늘 100%.
 * 보기 메뉴와 (렌더러가 못 받은) Ctrl+휠 신호는 렌더러로 보낸다. dir: +1 확대 · -1 축소 · 0 원래대로.
 */
function boardZoom(target, dir) { target?.webContents.send('view:board-zoom', dir); }

/**
 * 창마다의 상태 — 탭을 끌어 따로 뺀 창도 같은 렌더러를 띄운다. webContents.id → 상태.
 *   boards  이 창의 탭에 열린 보드들 — **한 보드는 한 창에만**(두 창에서 같은 보드를 고치면 한쪽이 덮인다, 2026-10-07 사용자)
 *   active  이 창의 저장 대상 보드 — DB 요청은 보낸 창의 보드로 간다(repo.boardId를 요청마다 맞춘다)
 *   flushed 닫기 전 저장을 마쳤나
 */
const winState = new Map();
const stateOf = (e) => winState.get(e?.sender?.id) ?? null;

/** 다른 창들에 알린다(보낸 창 빼고) — 저장·합치기로 그 창의 보드 화면이 달라졌을 때 */
function broadcast(e, channel, payload) {
  const store = stateOf(e)?.store ?? null;          // 같은 저장소(메인·같은 브랜치)의 창에만
  for (const [id, st] of winState) {
    if (id === e?.sender?.id || st.win.isDestroyed() || (st.store ?? null) !== store) continue;
    st.win.webContents.send(channel, payload);
  }
}

/** 화면 좌표(x,y) 위에 있는 다른 창 — 탭을 끌어 놓은 곳 */
function windowAt(x, y, exceptId) {
  for (const [id, st] of winState) {
    if (id === exceptId || st.win.isDestroyed() || st.win.isMinimized() || !st.win.isVisible()) continue;
    const b = st.win.getBounds();
    if (x >= b.x && x <= b.x + b.width && y >= b.y && y <= b.y + b.height) return st.win;
  }
  return null;
}

/**
 * @param {{board?:number, graph?:{scope:number|null,name:string}, hosting?:number, x?:number, y?:number}} [open] 새 창이 처음 열 탭(탭을 끌어 뺀 창)
 *   hosting이면 호스팅 창 — 그 호스팅의 사본 하나만 고친다(보드를 차지하지 않는다)
 */
function createWindow(open = null) {
  const w = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0C0A09' : '#FAFAF9',
    title: 'WOLFPACK',
    icon: path.join(ROOT, 'assets', 'icon.png'),
    show: false,
    ...(open && Number.isFinite(open.x) ? { x: Math.round(open.x), y: Math.round(open.y) } : {}),
    webPreferences: {
      preload: path.join(HERE, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: !(SMOKE || REPRO),   // 위와 같은 이유 — 검사 중엔 가려져도 늦추지 않는다
    },
  });

  // 작업 표시줄 단추 — 개발 실행은 창 식별자를 따로(위 APP_ID 설명). 설치판은 같은 식별자 + 실행 파일 아이콘
  if (process.platform === 'win32') {
    try { w.setAppDetails({ appId: WINDOW_ID, appIconPath: UNPACKED ? path.join(ROOT, 'build', 'icon.ico') : process.execPath, appIconIndex: 0, relaunchDisplayName: 'WOLFPACK' }); } catch { /* 못 정함 */ }
  }
  const wcId = w.webContents.id;
  const st = { win: w, boards: new Set(open?.board != null ? [open.board] : []), active: null, flushed: false, store: open?.store ?? null };
  winState.set(wcId, st);
  const first = !win;
  if (!win) win = w;                       // 첫 창 — 스모크·재현·메뉴의 기본 창
  // Windows 로그오프·종료 — 숨기지 말고 닫히게(막으면 종료가 멈춘다)
  w.on('show', () => { st.tray = false; });
  w.on('query-session-end', () => { quitting = true; });
  w.on('session-end', () => { quitting = true; });
  w.on('closed', () => {
    winState.delete(wcId);
    if (win === w) win = [...winState.values()][0]?.win ?? null;
  });

  // 스모크에서도 창을 띄운다. Chromium은 보이지 않는 창에 프레임을 만들지 않아
  // Page.captureScreenshot(PNG 내보내기)이 응답하지 않는다.
  // --background(다리가 띄운 앱)면 첫 창은 트레이에 숨긴 채로 — 트레이 아이콘으로 연다
  w.once('ready-to-show', () => { if (SMOKE) w.showInactive(); else if (BACKGROUND && first && tray) st.tray = true; else w.show(); });
  // 탭을 끌어 뺀 창은 그 탭(보드·그래프)을 바로 연다
  const q = new URLSearchParams();
  if (open?.board != null) q.set('board', String(open.board));
  if (open?.graph) { q.set('graph', open.graph.scope == null ? 'all' : String(open.graph.scope)); q.set('gname', open.graph.name ?? ''); }
  if (open?.hosting != null) {
    q.set('hosting', String(open.hosting));
    hostWindows.set(open.hosting, w);
    w.on('closed', () => { if (hostWindows.get(open.hosting) === w) hostWindows.delete(open.hosting); });
  }
  w.loadURL('app://board/index.html' + (q.size ? `?${q}` : ''));
  // 창 닫기(X) — 화면에 남은 마지막 창이면 트레이로 숨긴다(위 tray). 아니면 쓰던 것을 저장하고 닫는다(아래 flushWindow).
  // 코드가 닫는 창(호스팅 끝·탭 옮기기)은 st.exit·st.flushed로 숨기지 않고 닫는다.
  w.on('close', (e) => {
    if (st.flushed || SMOKE || REPRO) return;
    if (tray && !quitting && !st.exit && !otherShown(w)) { e.preventDefault(); st.tray = true; w.hide(); return; }
    e.preventDefault();
    flushWindow(w).then(() => { st.flushed = true; if (!w.isDestroyed()) w.close(); });
  });
  const win0 = w;                            // 아래는 이 창에 대한 설정
  // Alt+클릭(선행관계 잇기) 뒤 Alt를 떼면 Windows에선 창 메뉴로 초점이 넘어간다 — 렌더러가 Alt+클릭을 알리면(input:alt-used)
  // 그 Alt 떼기는 삼킨다. 그냥 Alt만 눌렀다 떼면(메뉴 열기) 그대로 둔다.
  w.webContents.on('before-input-event', (e, input) => {
    if (input.key !== 'Alt') return;
    if (input.type === 'keyDown') { if (!input.isAutoRepeat) st.altUsed = false; return; }   // 누르고 있는 동안 반복되는 keyDown은 무시
    if (input.type === 'keyUp' && st.altUsed) { st.altUsed = false; e.preventDefault(); }
  });
  // Ctrl+휠은 렌더러가 받아 보드만 확대한다(src/main.js). 렌더러가 기본 동작을 막으므로 이 이벤트는 대개 안 오지만,
  // 오면(렌더러가 못 받은 경우) 같은 보드 확대로 보낸다. 창 전체 배율은 늘 100% — 0.2.3에서 저장했던 창 배율도 지운다.
  win0.webContents.on('zoom-changed', (_e, direction) => boardZoom(win0, direction === 'in' ? 1 : -1));
  win0.webContents.on('did-finish-load', () => {
    win0.webContents.setZoomFactor(1);
    if (!SMOKE && !REPRO) { try { fs.rmSync(path.join(app.getPath('userData'), 'view.json'), { force: true }); } catch { /* 없으면 그만 */ } }
  });
  if (SMOKE) {
    // 렌더러 콘솔을 그대로 끌어온다 — 부팅 실패 원인이 여기 찍힌다
    win0.webContents.on('console-message', (e) => {
      const level = ['debug', 'info', 'warn', 'error'][e.level] ?? e.level;
      console.log(`[renderer:${level}] ${e.message}`);
    });
    win0.webContents.on('did-fail-load', (_e, code, desc, url) =>
      console.log(`[renderer] 로드 실패 ${code} ${desc} ${url}`));
    if (first) win0.webContents.once('did-finish-load', () => runSmoke(win0, {
      app, db, root: ROOT, capture, shotDir, resolveDbPath, BoardRepository, fs, path, ROOT,
      hosting: () => hosting, hostWindow: (id) => hostWindows.get(id) ?? null, BrowserWindow,
    }));
  }
  if (REPRO) {
    win0.webContents.on('console-message', (e) => {
      const level = ['debug', 'info', 'warn', 'error'][e.level] ?? e.level;
      console.log(`[renderer:${level}] ${e.message}`);
    });
    if (first) win0.webContents.once('did-finish-load', () => runRepro(win0));
  }
  if (DEV) win0.webContents.openDevTools({ mode: 'detach' });

  // 외부 링크는 기본 브라우저로
  win0.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
  return w;
}

/** --repro : 실제 데이터에서 조합(구성)·합치기·복사붙여넣기 왕복 점검. 반드시 DB 복사본으로. */
async function runRepro(target) {
  const boardId = (() => { const i = process.argv.indexOf('--board'); return i >= 0 ? Number(process.argv[i + 1]) : 1; })();
  // --probe <렌더러 스크립트.js> [--probe-shot <png>] — 실제 DB 복사본에서 임의 점검 스크립트를 돌린다(조사용).
  // 스크립트는 async 함수 본문이고 반환값이 JSON으로 찍힌다. window.__roadmap이 준비된 뒤 실행된다.
  const argAt = (flag) => { const i = process.argv.indexOf(flag); return i >= 0 ? process.argv[i + 1] : null; };
  const probe = argAt('--probe');
  if (probe) {
    let code = 0;
    try {
      await new Promise((r) => setTimeout(r, 700));
      const body = fs.readFileSync(path.resolve(probe), 'utf8');
      let out = await target.webContents.executeJavaScript(`(async () => { ${body}\n})()`);
      // 스크립트가 { mouse: [[종류, x, y], ...] }를 돌려주면 진짜 마우스 입력으로 재생한다(합성 이벤트와 달리
      // 화면에서 맨 위 요소가 받는다 — 가려진 손잡이 같은 것을 잡아낸다). 끝나면 window.__probeAfter()의 결과를 붙인다.
      if (Array.isArray(out?.mouse)) {
        let down = false;                                  // 누른 채 움직이면 끌기 — 이동에도 버튼 상태를 싣는다
        for (const [type, x, y] of out.mouse) {
          if (type === 'wait') { await new Promise((r) => setTimeout(r, x)); continue; }
          if (type === 'mouseDown') down = true;
          target.webContents.sendInputEvent({ type, x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1,
            modifiers: down && type === 'mouseMove' ? ['leftButtonDown'] : [] });
          if (type === 'mouseUp') down = false;
          await new Promise((r) => setTimeout(r, 30));
        }
        await new Promise((r) => setTimeout(r, 300));
        out = { ...out, mouse: undefined, after: await target.webContents.executeJavaScript('(async () => window.__probeAfter?.())()') };
      }
      console.log('[probe] ' + JSON.stringify(out, null, 1));
      const shot = argAt('--probe-shot');
      if (shot) { fs.writeFileSync(path.resolve(shot), (await target.webContents.capturePage()).toPNG()); console.log('[probe] 캡처 ' + shot); }
    } catch (err) { console.log('[probe] FAIL ' + (err?.stack ?? err)); code = 1; }
    app.exit(code);
    return;
  }
  try {
    await new Promise((r) => setTimeout(r, 700));
    const out = await target.webContents.executeJavaScript(`(async () => {
      const r = window.__roadmap;
      const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
      const boards = (await r.adapter.listProjects()).map((p) => p.id);
      for (const b of boards) { await r.tabs.openBoard(b); await sleep(300); }
      await r.tabs.openBoard(${boardId});
      r.launcher.hide();
      await sleep(500);
      const activeStr = String(${boardId});
      const evs = await r.adapter.listEvents();
      // 다른 보드 트랙 하나를 조합 대상으로
      const otherTrack = evs.find((e) => e.kind === 'track' && !String(e.boardIds||'').split(',').includes(activeStr));
      const card = r.store.items.find((x) => !x.parent && x.ty !== 'ms' && x.ti);
      if (!otherTrack || !card) return { error: 'no target/card', otherTrack: !!otherTrack, card: !!card };
      const cid = card.id, tgt = otherTrack.id, tgtTitle = otherTrack.title;
      const itemsBefore = r.store.items.length;
      document.querySelector('[data-id="' + cid + '"]').click();
      await sleep(300);
      document.querySelector('#pItem .ptab[data-tab="rel"]').click();
      await sleep(350);
      // 조합 = 팝업 트리(펼침·검색). '다른 프로젝트에서 조합…' 버튼.
      const combBtn = document.querySelector('#i-combine button');
      if (combBtn) combBtn.click();
      await sleep(700);   // listEvents + eventCards 로 트리 구성
      const treeShown = document.querySelectorAll('.dlg-tree-row').length > 0;
      const hasSearch = !!document.querySelector('.dlg .fl-search input');
      const chev = !!document.querySelector('.dlg-tree-chev');   // 펼침 가능(트리)
      const applyBtn = () => [...document.querySelectorAll('.dlg-actions .btn.cta')].pop();
      // 체크박스 하나만 → 적용 비활성(조합은 둘 이상)
      const cbs = [...document.querySelectorAll('.dlg-tree-row input[type=checkbox]')];
      const chosen = [];
      if (cbs[0]) { cbs[0].click(); const rr = cbs[0].closest('.dlg-tree-row'); if (rr) chosen.push(rr.dataset.id); }
      await sleep(80);
      const disabledAt1 = applyBtn() ? applyBtn().disabled : true;
      // 둘째 체크 → 활성
      for (const cb of [...document.querySelectorAll('.dlg-tree-row input[type=checkbox]')]) {
        if (!cb.checked) { cb.click(); const rr = cb.closest('.dlg-tree-row'); if (rr) chosen.push(rr.dataset.id); break; }
      }
      await sleep(80);
      const enabledAt2 = applyBtn() ? !applyBtn().disabled : false;
      if (applyBtn() && !applyBtn().disabled) applyBtn().click();
      await sleep(300);
      const refs = (r.store.doc.compose || []).filter((x) => x.parent === cid).map((x) => x.child);
      const twoRefs = chosen.length === 2 && chosen.every((id) => refs.includes(id));
      // 조합은 카드를 새로 그리지 않는다 — 같은 보드 대상이면 원래 자리의 카드 그대로, 다른 보드면 없음.
      const itemsUnchanged = r.store.items.length === itemsBefore;
      // 상세 탭에 나오나(조합 그룹)
      document.querySelector('#pItem .ptab[data-tab="task"]').click();
      await sleep(450);
      const inDetail = !document.getElementById('i-children').textContent.includes('세부내역이 없습니다');
      // 저장 대기 후 재로드해서 지속 확인
      await sleep(400);
      await r.openProject(${boardId});
      await sleep(500);
      const persisted = (r.store.doc.compose || []).filter((x) => x.parent === cid).length >= 2;
      const persistedNoCard = r.store.items.length === itemsBefore;

      // ── 동일 = 합치기(merge) — 팝업 버튼 → 트리에서 하나 고름 → 본질 선택 → 합침 ──
      const evs2 = await r.adapter.listEvents();
      const otherCard = evs2.find((e) => e.kind === 'card' && !String(e.boardIds||'').split(',').includes(activeStr));
      let merge = { skipped: true };
      if (otherCard) {
        const card2 = r.store.items.find((x) => !x.parent && x.ty !== 'ms' && x.ti);
        const keep = card2.id, drop = otherCard.id;
        document.querySelector('[data-id="' + keep + '"]').click();
        await sleep(300);
        document.querySelector('#pItem .ptab[data-tab="rel"]').click();
        await sleep(300);
        const sameBtn = document.querySelector('#i-same button');
        const sameBtnShown = !!sameBtn;
        if (sameBtn) sameBtn.click();
        await sleep(700);
        const dropRow = document.querySelector('.dlg-tree-row[data-id="' + drop + '"] .dlg-tree-label');
        const dropInTree = !!dropRow;
        if (dropRow) dropRow.click();     // single-select → 확정
        await sleep(300);
        const choiceBtns = [...document.querySelectorAll('.dlg-choice')];
        const dialogShown = choiceBtns.length === 2;
        if (choiceBtns[0]) choiceBtns[0].click();
        await sleep(700);
        const after = await r.adapter.listEvents();
        const dropGone = !after.some((e) => e.id === drop);
        const keepStays = after.some((e) => e.id === keep);
        const undoBtn = document.querySelector('.toast-action');
        const undoShown = !!undoBtn;
        if (undoBtn) undoBtn.click();
        await sleep(700);
        const dropBack = (await r.adapter.listEvents()).some((e) => e.id === drop);
        merge = { sameBtnShown, dropInTree, dialogShown, dropGone, keepStays, undoShown, dropBack };
      }

      // ── 트랙도 조합할 수 있다 (ConfigPanel) ──
      let trackCombine = { skipped: true };
      document.getElementById('btnTracks').click();
      await sleep(450);
      const trow = document.querySelector('#tlist .trow');
      const trackCombBtn = trow ? trow.querySelector('.mini') : null;
      if (trackCombBtn) {
        const trackId = r.store.tracks[0].id;
        trackCombBtn.click();
        await sleep(700);
        const rows2 = [...document.querySelectorAll('.dlg-tree-row')];
        let checkedN = 0;   // 조합은 둘 이상
        for (const cb of [...document.querySelectorAll('.dlg-tree-row input[type=checkbox]')]) {
          if (!cb.checked) { cb.click(); checkedN++; if (checkedN >= 2) break; }
        }
        const applyBtn2 = [...document.querySelectorAll('.dlg-actions .btn.cta')].pop();
        if (applyBtn2 && !applyBtn2.disabled) applyBtn2.click();
        await sleep(300);
        const trackRef = (r.store.doc.compose || []).filter((x) => x.parent === trackId).length >= 2;
        trackCombine = { opened: rows2.length > 0, checkedN, trackRef };
      }
      // 구성 패널 닫기
      document.querySelector('#pTrack [data-close]')?.click();
      await sleep(150);

      // ── 우클릭 복사/붙여넣기 ──
      let copyPaste = { skipped: true };
      const cardEl = document.querySelector('.col .ev:not(.ms)');
      if (cardEl) {
        const beforeN = r.store.items.length;
        cardEl.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 120, clientY: 120 }));
        await sleep(120);
        const copyBtn = [...document.querySelectorAll('.ctx-menu button')].find((b) => b.textContent.includes('복사'));
        const copyShown = !!copyBtn;
        if (copyBtn) copyBtn.click();
        await sleep(120);
        const copied = !!r.board._clip;
        const col = document.querySelector('.col');
        col.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 220, clientY: 320 }));
        await sleep(120);
        const pasteBtn = [...document.querySelectorAll('.ctx-menu button')].find((b) => b.textContent.includes('붙여넣기'));
        const pasteShown = !!pasteBtn && !pasteBtn.disabled;
        if (pasteBtn && !pasteBtn.disabled) pasteBtn.click();
        await sleep(250);
        copyPaste = { copyShown, copied, pasteShown, pasted: r.store.items.length > beforeN };
      }

      // ── 상위·선행도 팝업 버튼인지 + 선행 픽커 동작 ──
      let relBtns = { skipped: true };
      {
        const card3 = r.store.items.find((x) => !x.parent && x.ty !== 'ms' && x.ti);
        document.querySelector('[data-id="' + card3.id + '"]').click();
        await sleep(300);
        document.querySelector('#pItem .ptab[data-tab="rel"]').click();
        await sleep(200);
        const parentBtn = !!document.querySelector('#i-parent button.btn');
        const depsBtn = !!document.querySelector('#i-deps button.btn');
        const noInline = document.querySelectorAll('#i-parent .fl-opt, #i-deps .fl-opt').length === 0;
        // 선행 픽커 열어 하나 골라 적용
        const depsBefore = r.store.relations.filter((x) => x.type === 'dep' && x.to === card3.id).length;
        document.querySelector('#i-deps button.btn').click();
        await sleep(300);
        const depTreeShown = document.querySelectorAll('.dlg-tree-row').length > 0;
        const cb = [...document.querySelectorAll('.dlg-tree-row input[type=checkbox]')].find((x) => !x.checked);
        if (cb) cb.click();
        await sleep(80);
        const apply = [...document.querySelectorAll('.dlg-actions .btn.cta')].pop();
        if (apply && !apply.disabled) apply.click();
        await sleep(200);
        const depsAfter = r.store.relations.filter((x) => x.type === 'dep' && x.to === card3.id).length;
        relBtns = { parentBtn, depsBtn, noInline, depTreeShown, depAdded: depsAfter > depsBefore };
        document.querySelector('#pItem [data-close]')?.click();
      }

      // ── 키보드 탭 (Ctrl+T 새 탭, Ctrl+Tab 전환) ──
      const tabsBefore = r.tabs.tabs.length;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 't', ctrlKey: true, bubbles: true }));
      await sleep(300);
      const tAddsTab = r.tabs.tabs.length > tabsBefore;
      const activeBefore = r.tabs.active;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', ctrlKey: true, bubbles: true }));
      await sleep(300);
      const ctrlTabSwitches = r.tabs.active !== activeBefore;
      const keyboardTabs = { tAddsTab, ctrlTabSwitches };

      return { treeShown, hasSearch, chev, disabledAt1, enabledAt2, twoRefs, itemsUnchanged, inDetail, persisted, persistedNoCard, merge, trackCombine, copyPaste, keyboardTabs, relBtns };
    })()`);
    console.log('[repro] ' + JSON.stringify(out));
  } catch (err) {
    console.log('[repro] ERROR ' + String(err));
  }
  try { db.close(); } catch { /* noop */ }
  app.exit(0);
}

/** --shot이 켜져 있으면 현재 화면을 PNG로 남긴다 */
async function capture(target, name) {
  const dir = shotDir();
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  // 직전 DOM 변경이 실제로 그려질 때까지 기다린다
  await target.webContents.executeJavaScript(
    'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))',
  );
  await new Promise((r) => setTimeout(r, 250));
  const image = await target.webContents.capturePage();
  const file = path.join(dir, `${name}.png`);
  fs.writeFileSync(file, image.toPNG());
  console.log('[smoke] 캡처 ' + file);
}

function buildMenu() {
  const template = [
    {
      label: '파일',
      submenu: [
        {
          label: 'DB 파일 위치 열기',
          click: () => shell.showItemInFolder(resolveDbPath()),
        },
        { type: 'separator' },
        { role: 'quit', label: '종료' },
      ],
    },
    {
      label: '편집',
      submenu: [
        { role: 'undo', label: '되돌리기' },
        { role: 'redo', label: '다시 실행' },
        { type: 'separator' },
        { role: 'cut', label: '잘라내기' },
        { role: 'copy', label: '복사' },
        { role: 'paste', label: '붙여넣기' },
        { role: 'selectAll', label: '전체 선택' },
      ],
    },
    {
      label: '보기',
      submenu: [
        { role: 'reload', label: '새로고침' },
        // 보드 확대·축소 — Ctrl+휠과 같다(도구 모음·패널은 그대로). 단축키(Ctrl +/-/0)는 카드 글자 크기가 쓰므로 달지 않는다.
        { label: '보드 원래 크기 (100%)', click: () => boardZoom(BrowserWindow.getFocusedWindow() ?? win, 0) },
        { label: '보드 확대 (Ctrl+휠 위)', click: () => boardZoom(BrowserWindow.getFocusedWindow() ?? win, 1) },
        { label: '보드 축소 (Ctrl+휠 아래)', click: () => boardZoom(BrowserWindow.getFocusedWindow() ?? win, -1) },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '전체 화면' },
        { role: 'toggleDevTools', label: '개발자 도구' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/**
 * 저장 위치를 묻는다. 스모크에서는 대화상자를 띄울 수 없으므로
 * --shot 디렉터리(또는 임시 폴더)에 바로 떨군다.
 */
async function askSavePath({ title, defaultPath, filters, parent = null }) {
  if (SMOKE) {
    const dir = shotDir() ?? app.getPath('temp');
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, defaultPath);
  }
  const { canceled, filePath } = await dialog.showSaveDialog(parent ?? win, { title, defaultPath, filters });
  return canceled ? null : filePath;
}

/** 호스팅 창을 연다(이미 있으면 앞으로) */
function openHostWindow(id) {
  const had = hostWindows.get(id);
  if (had && !had.isDestroyed()) { bringBack(had); return had; }
  return createWindow({ hosting: id });
}

/** 호스팅 IPC — {ok, data, error}로 돌려준다(preload call). 호스팅 목록이 바뀌면 모든 창의 첫 화면이 다시 읽는다 */
function registerHostingIpc() {
  const safe = (fn) => async (e, ...args) => {
    try { return { ok: true, data: await fn(e, ...args) }; } catch (err) {
      console.error('[hosting]', err);
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };
  const changed = () => { for (const st of winState.values()) if (!st.win.isDestroyed()) st.win.webContents.send('hosting:changed'); };
  const withChange = (fn) => safe(async (...a) => { const r = await fn(...a); changed(); return r; });
  ipcMain.handle('hosting:list', safe(() => hosting.list()));
  // 보드를 떼어 내 호스팅을 시작하고 호스팅 창을 연다(이 보드에 이미 있으면 그것을)
  ipcMain.handle('hosting:start', withChange(async (_e, payload) => { const r = await hosting.start(payload); openHostWindow(r.id); return r; }));
  ipcMain.handle('hosting:window', withChange(async (_e, id) => { const r = await hosting.open(id); openHostWindow(id); return r; }));
  ipcMain.handle('hosting:pause', withChange((_e, id) => hosting.pause(id)));
  ipcMain.handle('hosting:discard', withChange((_e, id) => hosting.discard(id)));
  ipcMain.handle('hosting:revive', withChange(async (_e, id) => { const r = await hosting.revive(id); openHostWindow(id); return r; }));
  ipcMain.handle('hosting:remove', withChange((_e, id) => hosting.remove(id)));
  ipcMain.handle('hosting:state', safe((_e, id) => hosting.state(id)));
  ipcMain.handle('hosting:submit', safe((_e, id, payload) => hosting.submit(id, 'host', payload ?? {})));
  ipcMain.handle('hosting:presence', safe((_e, id, payload) => hosting.presence(id, 'host', payload ?? {})));
  ipcMain.handle('hosting:role', safe((_e, id, cid, role) => hosting.setRole(id, cid, role)));
  ipcMain.handle('hosting:kick', safe((_e, id, cid) => hosting.kick(id, cid)));
  ipcMain.handle('hosting:history', safe((_e, id) => hosting.history(id)));
  // 거두기(§5) — 재료(기준·사본·고친 사람)를 주고, 원래 보드에 합치는 일은 렌더러가 그 보드 문서로 한다(지금 저장 경로 그대로)
  ipcMain.handle('hosting:material', safe((_e, id) => hosting.material(id)));
  // 거두기 전 DB 백업(LESSONS 8)
  ipcMain.handle('hosting:backup', safe((_e, id) => {
    history.autoCommit();             // 거두기 직전 — 안 남긴 내 편집을 먼저(docs/BRANCH.md §4)
    const file = resolveDbPath();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const dest = `${file}.harvest${id}-${stamp}.bak`;
    db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
    return dest;
  }));
  ipcMain.handle('hosting:finish', withChange((_e, id, result) => {
    hosting.finish(id, result);
    if (result?.mode !== 'discard') history.commit({ kind: 'op', message: `호스팅 거두기${result?.mode === 'independent' ? ' (새 보드로)' : ''}` });
    closeWindow(hostWindows.get(id));
    return true;
  }));
  // 독립된 보드로 거두기 — 새 id 전부로 새 보드(원래 보드와 남)
  ipcMain.handle('hosting:independent', withChange((e, id, name) => {
    history.autoCommit();
    const doc = hosting.independentDoc(id, name);
    const st = stateOf(e);
    const boardId = repo.createProject(doc, doc.meta.name);
    if (st) repo.open(st.active);
    hosting.finish(id, { mode: 'independent', boardId });
    history.commit({ kind: 'op', message: `호스팅 거두기 (새 보드: ${doc.meta.name})` });
    closeWindow(hostWindows.get(id));
    return boardId;
  }));
}

function registerIpc() {
  registerHostingIpc();
  // DB 요청은 보낸 창의 보드로 — 창마다 저장 대상 보드가 다르다(repo.boardId를 요청마다 맞춘다. better-sqlite3는 동기라
  // 요청 사이에 끼어들 틈이 없다).
  // 브랜치 창이면 그 요청 동안만 db·repo·history를 브랜치 것으로 바꿔 끼운다(처리는 모두 동기라 끼어들 틈이 없다) — 끝나면 메인으로.
  const guard = (fn) => (e, ...args) => {
    try {
      const st = stateOf(e);
      if (st?.store) { const c = branches.ctx(st.store); db = c.db; repo = c.repo; history = c.history; }
      if (st) repo.open(st.active);
      return { ok: true, data: fn(e, ...args) };
    } catch (err) {
      console.error('[ipc]', err);
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      ({ db, repo, history } = MAIN);
    }
  };

  ipcMain.handle('db:load', guard(() => repo.load()));
  // 저장은 바뀐 것만 적용한다(docs/SAVE.md). 영향받은 다른 보드·순환이라 넣지 않은 간선을 돌려준다.
  ipcMain.handle('db:save', guard((e, doc, label) => {
    const st = stateOf(e);
    if (st?.store && !branches.writable(st.store, st.active)) throw new Error('이 브랜치의 범위 밖 보드라 고칠 수 없습니다(읽기 전용)');
    const res = repo.save(doc, label ?? '');
    // 이 저장으로 화면이 달라진 보드가 다른 창에 열려 있으면 그 창이 다시 읽게 한다
    if (res?.affected?.length) broadcast(e, 'boards:stale', res.affected);
    return res;
  }));

  // 프로젝트
  ipcMain.handle('project:list', guard(() => repo.listProjects()));
  ipcMain.handle('event:list', guard(() => repo.listEvents()));
  ipcMain.handle('project:reorder', guard((_e, ids) => { repo.reorderProjects(ids ?? []); return true; }));
  // 렌더러가 보드를 연다 — 받은 문서가 그 보드의 저장 기준이 된다(docs/SAVE.md §3).
  ipcMain.handle('project:open', guard((e, id) => {
    const st = stateOf(e);
    if (st) { st.active = id; st.boards.add(id); }
    return repo.openView(id);
  }));
  // 활성 보드만 바꾼다(문서는 안 읽음). 탭 캐시에서 즉시 전환할 때 저장 대상을 맞춘다.
  ipcMain.handle('project:select', guard((e, id) => {
    const st = stateOf(e);
    if (st) st.active = id;
    repo.open(id); repo.touchOpened(id); return true;
  }));

  // ── 창 — 탭을 끌어 따로 빼거나 다른 창으로 옮긴다. 한 보드는 한 창에만.
  // 보드를 열려는 창이 묻는다 — 다른 창에 이미 열려 있으면 그 창을 앞으로 가져와 그 탭을 보이고 거절한다
  ipcMain.handle('board:claim', (e, id) => {
    const me = e.sender.id;
    const store = stateOf(e)?.store ?? null;
    for (const [wid, st] of winState) {
      if (wid === me || !st.boards.has(id) || st.win.isDestroyed() || (st.store ?? null) !== store) continue;
      bringBack(st.win);
      st.win.webContents.send('tab:activate', id);
      return { ok: false, elsewhere: true };
    }
    stateOf(e)?.boards.add(id);
    return { ok: true };
  });
  ipcMain.on('input:alt-used', (e) => { const st = stateOf(e); if (st) st.altUsed = true; });
  // 이 창의 탭에 열린 보드들(탭을 열고 닫을 때마다)
  ipcMain.on('tabs:report', (e, ids) => {
    const st = stateOf(e);
    if (st) st.boards = new Set((ids ?? []).filter((x) => x != null));
  });
  // 탭을 탭 줄 밖으로 끌어 놓았다 — 다른 창 위면 그 창의 탭으로, 빈 곳이면 새 창으로(탭이 하나뿐이면 창을 그리로 옮긴다)
  ipcMain.handle('tab:detach', (e, { tab, x, y, last }) => {
    const src = stateOf(e);
    let target = windowAt(x, y, e.sender.id);
    if (target && (winState.get(target.webContents.id)?.store ?? null) !== (src?.store ?? null)) target = null;   // 다른 저장소 창엔 못 옮긴다
    const move = (st) => { if (tab.boardId != null) { src?.boards.delete(tab.boardId); st?.boards.add(tab.boardId); } };
    if (target) {
      move(winState.get(target.webContents.id));
      target.webContents.send('tab:adopt', tab);
      target.focus();
      if (last && src) { src.flushed = true; setTimeout(() => { if (!src.win.isDestroyed()) src.win.close(); }, 50); }
      return { to: 'window' };
    }
    if (last) {                                   // 탭 하나뿐인 창 — 새 창 대신 이 창을 놓은 곳으로
      src?.win.setPosition(Math.round(x - 120), Math.round(y - 16));
      return { to: 'moved' };
    }
    const opened = createWindow({
      board: tab.boardId ?? undefined, graph: tab.kind === 'graph' ? { scope: tab.scope ?? null, name: tab.name ?? '' } : null,
      x: x - 120, y: y - 16, store: src?.store ?? null,
    });
    move(winState.get(opened.webContents.id));
    return { to: 'new' };
  });
  // 한 이벤트가 품은 카드들 — '상세' 탭에서 조합한 이벤트의 안쪽 일정을 펼칠 때.
  ipcMain.handle('event:cards', guard((_e, id, opts) => repo.eventCards(id, opts ?? {})));
  ipcMain.handle('event:places', guard((_e, id) => repo.eventPlaces(id)));
  // DB 전체를 바꾸는 작업(항등 해제·합치기·삭제·이름·휴지통) — 다른 창들은 열린 보드를 다시 읽는다
  const wide = (fn) => guard((e, ...args) => { const r = fn(e, ...args); broadcast(e, 'boards:stale', null); return r; });
  // DB 전체 작업 — 앞: 안 남긴 내 편집 / 뒤: 작업 이름으로 커밋(docs/BRANCH.md §4)
  const op = (name, fn) => wide((e, ...args) => {
    history.autoCommit();
    const r = fn(e, ...args);
    history.commit({ kind: 'op', message: typeof name === 'function' ? name(...args) : name });
    return r;
  });
  ipcMain.handle('event:split', op('항등 해제', (_e, boardId, id) => repo.splitEvent(boardId, id)));
  ipcMain.handle('event:unsplit', op('항등 해제 되돌리기', (_e, snap) => repo.unsplitEvent(snap)));
  // 이벤트 몇 개의 본질 · 조상(조합 대상에서 빼야 순환이 안 생긴다)
  ipcMain.handle('event:get', guard((_e, ids) => repo.eventsById(ids)));
  // 그래프 뷰 — 이벤트·포함·관계 전체(읽기 전용)
  ipcMain.handle('graph:data', guard((_e, boardId) => repo.graphData(boardId ?? null)));
  ipcMain.handle('event:ancestors', guard((_e, id) => repo.ancestorsOf(id)));
  // 휴지통 — 부모를 모두 잃은 이벤트 (docs/SAVE.md §7)
  ipcMain.handle('trash:list', guard(() => repo.listTrash()));
  ipcMain.handle('trash:purge', op((_e, ids) => `영구 삭제 (${(ids ?? []).length}개)`, (_e, ids) => repo.purgeTrash(ids ?? [])));
  ipcMain.handle('trash:empty', op('휴지통 비우기', () => repo.emptyTrash()));
  // 동일 매핑 = 두 이벤트를 하나로 합치기(§7.2). 되돌리기 스냅샷을 돌려준다.
  ipcMain.handle('event:merge', op('항등설정 — 두 일정을 하나로', (_e, keepId, dropId) => repo.mergeEvents(keepId, dropId)));
  ipcMain.handle('event:unmerge', op('항등설정 되돌리기', (_e, snapshot) => repo.unmergeEvents(snapshot)));
  ipcMain.handle('project:create', guard((_e, doc, name) => repo.createProject(doc, name)));
  ipcMain.handle('project:rename', wide((_e, id, name) => { repo.renameProject(id, name); return true; }));
  ipcMain.handle('project:duplicate', guard((_e, id, name) => repo.duplicateProject(id, name)));
  ipcMain.handle('project:delete', op('보드 삭제', (_e, id) => { repo.deleteProject(id); return true; }));
  ipcMain.handle('project:deletePreview', guard((_e, id) => repo.deletePreview(id)));
  ipcMain.handle('db:revisions', guard((_e, limit) => repo.listRevisions(limit ?? 50)));
  ipcMain.handle('db:revision', guard((_e, id) => repo.getRevision(id)));
  // ── 커밋(변경 기록) — docs/BRANCH.md. 되돌리기·이 시점으로는 DB 전체를 바꾸므로 다른 창도 다시 읽는다
  ipcMain.handle('history:pending', guard(() => history.pendingSummary()));
  ipcMain.handle('history:commit', guard((_e, message) => history.commit({ kind: 'manual', message: String(message ?? '').trim() })));
  ipcMain.handle('history:list', guard((_e, filter) => history.list(filter ?? {})));
  ipcMain.handle('history:detail', guard((_e, id) => history.detail(id)));
  ipcMain.handle('history:lineage', guard((_e, tbl, key, col) => history.lineage(tbl, key, col)));
  ipcMain.handle('history:survival', guard((_e, id) => history.survival(id)));
  ipcMain.handle('history:merged', guard((_e, id) => history.mergedCommits(id)));
  // 아직 메인에 합치지 않은 브랜치 작업 — 메인 창의 변경 이력 맨 위에(합치기 전에 보고 합친다). 브랜치 창에선 자기 기록이 곧 그것이라 없음
  ipcMain.handle('history:openBranches', guard((e, f) => {
    if (stateOf(e)?.store) return [];
    const out = [];
    for (const b of branches.list()) {
      if (b.status !== 'open') continue;
      let c;
      try { c = branches.ctx(b.id); } catch { continue; }
      const q = { limit: 50 };
      if (f?.authorKind) q.authorKind = f.authorKind;
      if (f?.boardId != null) q.boardId = f.boardId;
      let ahead = 0;
      try { ahead = branches.status(b.id).ahead; } catch { /* 셀 수 없음 */ }
      if (!ahead) continue;                                   // 다 합쳤거나 고친 것이 없다
      const commits = c.history.list(q).filter((x) => x.kind !== 'init' && x.changes);
      if (!commits.length) continue;
      out.push({ id: b.id, name: b.name, scope: b.scope, authorKind: b.authorKind, instruction: b.instruction, ahead, commits });
    }
    return out;
  }));
  ipcMain.handle('history:branchDetail', guard((_e, bid, id) => branches.ctx(bid).history.detail(id)));
  ipcMain.handle('history:revertPlan', guard((_e, id) => history.revertPlan(id)));
  ipcMain.handle('history:revert', wide((_e, id, force) => history.revert(id, force ?? [])));
  ipcMain.handle('history:restorePlan', guard((_e, id) => history.restorePlan(id)));
  ipcMain.handle('history:restore', wide((_e, id) => {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const dest = `${db.name}.restore${id}-${stamp}.bak`;   // 브랜치 창이면 그 브랜치 파일
    db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);   // 데이터 전체를 되쓰기 전에 백업(LESSONS 8)
    return { ...history.restore(id), backup: dest };
  }));

  // ── 브랜치 — docs/BRANCH.md §6·§7. 합치기·가져오기는 사용자만(이 IPC는 앱 화면에서만 부른다). 메인 DB를 직접 쓴다(guard 바꿔 끼우기 없음)
  const plain = (fn) => (e, ...args) => {
    try { return { ok: true, data: fn(e, ...args) }; } catch (err) {
      console.error('[branch]', err);
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };
  /** 그 저장소(메인 null·브랜치 id)를 연 창들에 다시 읽기를 알린다(보낸 창 빼고) */
  const notifyStore = (store, e) => {
    for (const [wid, st] of winState) if (wid !== e?.sender?.id && !st.win.isDestroyed() && (st.store ?? null) === store) st.win.webContents.send('boards:stale', null);
  };
  const backupMain = (tag) => {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const dest = `${MAIN.db.name}.${tag}-${stamp}.bak`;
    MAIN.db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
    return dest;
  };
  ipcMain.handle('branch:list', plain((e) => ({ store: stateOf(e)?.store ?? null, branches: branches.list() })));
  ipcMain.handle('branch:current', plain((e) => { const id = stateOf(e)?.store ?? null; return id ? branches.get(id) : null; }));
  ipcMain.handle('branch:create', plain((_e, o) => branches.create({ name: o?.name, scope: o?.scope ?? null, fromCommitId: o?.fromCommitId ?? null })));
  // 이 창을 브랜치(또는 메인 null)로 — 창을 다시 불러 그 저장소로 연다(탭 캐시는 메인 문서라 버린다)
  ipcMain.handle('branch:enter', plain((e, id, boardId) => {
    const st = stateOf(e);
    if (!st) return false;
    if (id != null) {
      const b = branches.get(id);
      if (!b || b.status === 'closed') throw new Error('열 수 없는 브랜치입니다');
      branches.ctx(id);
    }
    st.store = id ?? null; st.boards = new Set(); st.active = null;
    const q = new URLSearchParams();
    if (boardId != null) q.set('board', String(boardId));
    setTimeout(() => { if (!st.win.isDestroyed()) st.win.loadURL('app://board/index.html' + (q.size ? `?${q}` : '')); }, 30);
    return true;
  }));
  ipcMain.handle('branch:status', plain((_e, id) => branches.status(id)));
  ipcMain.handle('branch:mergePlan', plain((_e, id, boards) => branches.mergePlan(id, { boards })));
  ipcMain.handle('branch:merge', plain((e, id, opts) => {
    const backup = backupMain(`merge${id}`);
    const r = branches.merge(id, opts ?? {});
    notifyStore(null, e); notifyStore(id, e);
    return { ...r, commit: r.commit?.id ?? null, backup };
  }));
  ipcMain.handle('branch:pullPlan', plain((_e, id) => branches.pullPlan(id)));
  ipcMain.handle('branch:pull', plain((e, id, opts) => {
    const r = branches.pull(id, opts ?? {});
    notifyStore(id, e);
    return { ...r, commit: r.commit?.id ?? null };
  }));
  ipcMain.handle('branch:rename', plain((_e, id, name) => branches.rename(id, name)));
  // 닫기 — 그 브랜치를 연 창은 메인으로 돌아간다. 파일·기록은 남는다
  ipcMain.handle('branch:close', plain((_e, id) => {
    for (const st of winState.values()) {
      if (st.store !== id || st.win.isDestroyed()) continue;
      st.store = null; st.boards = new Set(); st.active = null;
      st.win.loadURL('app://board/index.html');
    }
    return branches.close(id);
  }));

  // ── MCP(도구 막대 MCP 단추) — 연결 상태·모드·공개 범위·연결 설정 복사. 공개 범위는 메인 DB의 보드 값(커밋 칸으로도 남는다)
  ipcMain.handle('mcp:state', plain(() => mcp?.state() ?? null));
  ipcMain.handle('mcp:setMode', plain((_e, m) => mcp.setMode(m)));
  ipcMain.handle('mcp:boards', plain(() => MAIN.db.prepare('SELECT id, name, mcp_public FROM board ORDER BY ord, id').all().map((b) => ({ id: b.id, name: b.name, public: !!b.mcp_public }))));
  ipcMain.handle('mcp:setPublic', plain((_e, id, pub) => { MAIN.db.prepare('UPDATE board SET mcp_public = ? WHERE id = ?').run(pub ? 1 : 0, id); return true; }));
  ipcMain.handle('mcp:config', plain((_e, kind, copy) => {
    const text = connectionConfig(kind === 'desktop' ? 'desktop' : 'code', bridgeCommand());
    if (copy) clipboard.writeText(text);
    return text;
  }));

  ipcMain.handle('db:info', guard(() => ({
    file: db.name,
    schema: db.pragma('user_version', { simple: true }),
    projects: repo.listProjects().length,
  })));

  /**
   * 보드 전체를 PNG 한 장으로. 화면에 보이는 부분만이 아니라 스크롤 밖까지 담는다.
   * capturePage()는 뷰포트까지만 찍으므로 CDP의 Page.captureScreenshot에
   * captureBeyondViewport를 켜서 쓴다.
   */
  ipcMain.handle('export:png', async (e, clip, suggested) => {
    const filePath = await askSavePath({
      parent: BrowserWindow.fromWebContents(e.sender),
      title: '보드를 PNG로 내보내기',
      defaultPath: suggested ?? 'roadmap.png',
      filters: [{ name: 'PNG 이미지', extensions: ['png'] }],
    });
    if (!filePath) return { ok: false, error: null };
    try {
      fs.writeFileSync(filePath, await captureBoard(e.sender, clip));
      return { ok: true, data: filePath };
    } catch (err) {
      return { ok: false, error: String(err?.message ?? err) };
    }
  });
  // 같은 그림을 파일 대신 클립보드로(2026-12-15 사용자 — 내보내기 미리보기의 '클립보드로 복사'). 붙여 넣는 곳(PPT·메신저)이 이미지로 받는다.
  // Electron 44의 clipboard는 W3C 방식(write([ClipboardItem]))뿐이다 — image/png를 넣으면 Windows엔 PNG와 비트맵(DIB)이 함께 들어간다.
  ipcMain.handle('export:png-copy', async (e, clip) => {
    try {
      const png = await captureBoard(e.sender, clip);
      const { width, height } = nativeImage.createFromBuffer(png).getSize();
      if (!width || !height) return { ok: false, error: '그림을 만들지 못했습니다' };
      await clipboard.write([new ClipboardItem({ 'image/png': new Blob([png], { type: 'image/png' }) })]);
      return { ok: true, data: { width, height } };
    } catch (err) {
      return { ok: false, error: String(err?.message ?? err) };
    }
  });

  /** 보드의 한 영역(clip, 보드 px·scale 배)을 PNG 바이트로 — 뷰포트 밖까지(CDP captureBeyondViewport) */
  async function captureBoard(wc, clip) {
    let attached = false;
    // 개발자 도구가 열려 있으면 CDP 디버거가 이미 붙어 있어 attach가 실패한다.
    // 잠시 닫았다가 캡처 후 다시 연다 (npm run dev로 켠 경우의 실패를 막는다).
    const devtoolsWasOpen = wc.isDevToolsOpened();
    try {
      if (devtoolsWasOpen) { wc.closeDevTools(); await new Promise((r) => setTimeout(r, 200)); }
      // 이전 시도가 남긴 오래된 세션이 있으면 떼고 새로 붙인다
      try { if (wc.debugger.isAttached()) wc.debugger.detach(); } catch { /* noop */ }
      wc.debugger.attach('1.3'); attached = true;
      const { data } = await wc.debugger.sendCommand('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: true,
        clip: {
          x: clip.x, y: clip.y, width: clip.width, height: clip.height, scale: clip.scale ?? 2,
        },
      });
      return Buffer.from(data, 'base64');
    } finally {
      if (attached) { try { wc.debugger.detach(); } catch { /* noop */ } }
      if (devtoolsWasOpen) { try { wc.openDevTools(); } catch { /* noop */ } }
    }
  }

  /**
   * 보드 전체를 PDF 한 장으로. 페이지를 보드 크기에 맞춰 잘리지 않게 한다.
   * 로드맵을 A4로 쪼개면 읽을 수 없어서 단일 페이지로 뽑는다.
   */
  ipcMain.handle('export:pdf', async (e, size, suggested) => {
    const filePath = await askSavePath({
      parent: BrowserWindow.fromWebContents(e.sender),
      title: '보드를 PDF로 내보내기',
      defaultPath: suggested ?? 'roadmap.pdf',
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    if (!filePath) return { ok: false, error: null };

    try {
      const PX_PER_INCH = 96;
      const margin = 0.2;
      const data = await e.sender.printToPDF({
        printBackground: true,
        pageSize: {
          width: size.width / PX_PER_INCH + margin * 2,
          height: size.height / PX_PER_INCH + margin * 2,
        },
        margins: { top: margin, bottom: margin, left: margin, right: margin },
      });
      fs.writeFileSync(filePath, data);
      return { ok: true, data: filePath };
    } catch (err) {
      return { ok: false, error: String(err?.message ?? err) };
    }
  });

  // 파일로 반출(JSON · AI용 YAML — 제안 이름의 확장자로 고른다) / 반입(JSON·YAML)
  ipcMain.handle('file:export', async (e, json, suggested) => {
    const yaml = /\.ya?ml$/i.test(suggested ?? '');
    const { canceled, filePath } = await dialog.showSaveDialog(BrowserWindow.fromWebContents(e.sender) ?? win, {
      title: yaml ? 'AI용 반출' : '로드맵 반출',
      defaultPath: suggested ?? 'roadmap.json',
      filters: [yaml ? { name: 'YAML', extensions: ['yaml', 'yml'] } : { name: 'JSON', extensions: ['json'] }],
    });
    if (canceled || !filePath) return { ok: false, error: null };
    try {
      fs.writeFileSync(filePath, json, 'utf8');
      return { ok: true, data: filePath };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  ipcMain.handle('file:import', async (e) => {
    const { canceled, filePaths } = await dialog.showOpenDialog(BrowserWindow.fromWebContents(e.sender) ?? win, {
      title: '로드맵 반입',
      properties: ['openFile'],
      filters: [{ name: 'JSON·YAML', extensions: ['json', 'yaml', 'yml'] }, { name: '모든 파일', extensions: ['*'] }],
    });
    if (canceled || !filePaths[0]) return { ok: false, error: null };
    try {
      return { ok: true, data: fs.readFileSync(filePaths[0], 'utf8') };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });
}

app.whenReady().then(() => {
  fixShortcutIcon();                 // 창보다 먼저 — 작업 표시줄은 창이 뜰 때 바로가기 아이콘을 읽는다
  if (SECOND) return;                // 두 번째 실행 — 떠 있는 앱이 창을 돌려놓는다(위 requestSingleInstanceLock)
  const file = resolveDbPath();
  if (!SMOKE && !REPRO) { adoptLegacyDatabase(file); seedExampleDatabase(file); }
  console.log('[db] 파일:', file);
  db = openDatabase(file);
  repo = new BoardRepository(db);   // 프로젝트는 런처에서 연다
  history = new History(db);
  history.ensureInit();
  MAIN = { db, repo, history };
  branches = new BranchManager({
    mainDb: db, mainHistory: history, dir: path.join(path.dirname(file), `${path.basename(file).replace(/\.db$/i, '')}-branches`),
    openDb: openDatabase, makeRepo: (d) => new BoardRepository(d),
  });
  if (!REPRO) startMcp(file);
  hosting = new HostingManager({
    db, root: ROOT, localOnly: SMOKE || REPRO,   // 검사 중엔 127.0.0.1에만(방화벽 창을 띄우지 않게)
    toHost: (id, msg) => { const w = hostWindows.get(id); if (w && !w.isDestroyed()) w.webContents.send('hosting:event', id, msg); },
  });

  registerProtocol();
  registerIpc();
  buildMenu();
  if (USE_TRAY) createTray();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

/** 앱 안 MCP 서버 — 모드·공개 범위는 앱 화면(도구 막대 MCP)에서. 스모크는 이 PC 설정을 건드리지 않게 임시 설정 파일 */
function startMcp(file) {
  const sendAll = (ch, payload) => { for (const st of winState.values()) if (!st.win.isDestroyed()) st.win.webContents.send(ch, payload); };
  mcp = new McpHost({
    settingsFile: SMOKE ? path.join(app.getPath('temp'), `wolfpack-smoke-mcp-${process.pid}.json`) : path.join(app.getPath('userData'), 'mcp.json'),
    pipe: pipePath(file), version: app.getVersion(),
    host: {
      ctx: (id) => (id == null ? MAIN : branches.ctx(id)),
      mainDb: MAIN.db, branches,
      // Claude가 쓴 저장소를 연 창들은 다시 읽는다
      notify: (store) => { for (const st of winState.values()) if (!st.win.isDestroyed() && (st.store ?? null) === (store ?? null)) st.win.webContents.send('boards:stale', null); },
      event: (p) => {
        sendAll('mcp:event', p);
        if (p.kind === 'review' && !SMOKE) {
          // 스모크·재현은 Windows 알림을 띄우지 않는다(사용자 화면에 시험 알림이 뜨고, 바로가기를 다시 쓴다)
          if (!SMOKE && !REPRO) {
            try { new Notification({ title: `Claude 검토 요청 — ⎇ ${p.name}`, body: p.message || '브랜치를 열어 메인에 합칠지 보세요.' }).show(); } catch { /* 알림 못 띄움 */ }
            fixShortcutIcon(); setTimeout(fixShortcutIcon, 1500);   // 알림이 바로가기를 아이콘 없이 다시 썼다 — 돌린다
          }
        }
      },
      guide: () => {
        const md = fs.readFileSync(path.join(ROOT, 'docs', 'JSON_FOR_LLM.md'), 'utf8');
        const i = md.indexOf('\n---');
        return i >= 0 ? md.slice(md.indexOf('\n', i + 1) + 1) : md;
      },
    },
    onState: () => sendAll('mcp:state', mcp.state()),
  });
  mcp.start();
  writeLaunchInfo(file);
}

/**
 * Claude 확장(WOLFPACK.mcpb, docs/BRANCH.md §11)이 이 앱을 찾는 길 — userData/mcp-launch.json에 파이프와 앱을 띄울 명령을 적어 둔다.
 * 확장의 다리는 설정 없이 이 파일만 읽는다(개발 실행·설치판 어느 쪽이든 마지막에 켠 쪽). --db로 연 앱·스모크·재현은 적지 않는다(기본 DB만).
 */
function writeLaunchInfo(file) {
  if (SMOKE || REPRO || process.argv.includes('--db')) return;
  // 다리는 앱을 띄우지 않는다 — 파이프와, 앱이 꺼져 있을 때 Claude에게 보여 줄 도구 목록만(electron/mcp/bridge.cjs)
  try {
    fs.writeFileSync(path.join(app.getPath('userData'), 'mcp-launch.json'),
      JSON.stringify({ pipe: pipePath(file), version: app.getVersion(), server: mcp.manifest() }, null, 2));
  } catch (err) { console.error('[mcp] 실행 정보를 적지 못했습니다:', err.message); }
}

/**
 * 연결 설정에 넣을 명령 — 이 실행 파일을 Node로(ELECTRON_RUN_AS_NODE) 돌려 다리(electron/mcp/bridge.cjs)를 띄운다. 다리는 이 앱의 파이프로
 * 붙는다 — 앱을 띄우지 않는다(꺼져 있으면 '꺼져 있음'으로 답하고, 켜지면 다시 붙는다). 설치판의 다리 파일은 asar 밖(asarUnpack)에 있다.
 */
function bridgeCommand() {
  const bridge = app.isPackaged
    ? path.join(process.resourcesPath, 'app.asar.unpacked', 'electron', 'mcp', 'bridge.cjs')
    : path.join(HERE, 'mcp', 'bridge.cjs');
  return { command: process.execPath, args: [bridge, '--pipe', pipePath(resolveDbPath())], env: { ELECTRON_RUN_AS_NODE: '1' } };
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

/**
 * 닫기 전 저장 — 비고처럼 '칸에서 나갈 때' 저장하는 것은 창을 바로 닫으면 나가는 일이 없어 빠진다. 창을 닫거나 종료하기 전에
 * 렌더러에 쓰던 것을 저장하게 하고(app:flush), 끝났다는 알림(app:flushed)을 받은 뒤 닫는다. 렌더러가 멈췄으면 2초 뒤 그냥 닫는다.
 */
function flushWindow(w, ms = 2000) {
  return new Promise((resolve) => {
    if (!w || w.isDestroyed()) { resolve(); return; }
    const id = w.webContents.id;
    const onDone = (e) => { if (e.sender.id === id) done(); };
    const done = () => { clearTimeout(timer); ipcMain.removeListener('app:flushed', onDone); resolve(); };
    const timer = setTimeout(done, ms);
    ipcMain.on('app:flushed', onDone);
    w.webContents.send('app:flush');
  });
}
const unflushed = () => (SMOKE || REPRO ? [] : [...winState.values()].filter((st) => !st.flushed && !st.win.isDestroyed()));

app.on('will-quit', () => fixShortcutIcon());   // 끄기 직전에도 — 알림 직후 바로 끄면 위 1.5초 고침이 못 돈다
app.on('before-quit', (e) => {
  quitting = true;
  const left = unflushed();
  if (left.length) {
    e.preventDefault();
    Promise.all(left.map((st) => flushWindow(st.win).then(() => { st.flushed = true; }))).then(() => app.quit());
    return;
  }
  try { hosting?.shutdown(); } catch { /* noop */ }
  try { db?.close(); } catch { /* noop */ }
  try { tray?.destroy(); tray = null; } catch { /* noop */ }
});
