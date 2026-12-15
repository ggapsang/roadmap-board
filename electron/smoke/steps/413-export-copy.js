// 스모크 단계 'export-copy' — 내보내기 미리보기의 '클립보드로 복사'(2026-12-15 사용자). PNG 형식에만 단추가 보이고, 누르면(또는 Ctrl+C)
// 저장과 같은 그림이 클립보드에 이미지로 들어간다(크기 = 미리보기 종이 × 복사 배율). 사용자의 클립보드는 단계가 끝나면 되돌린다.
import { clipboard, nativeImage, ClipboardItem } from 'electron';

// 클립보드의 이미지(image/png) 크기 — 없으면 null. Electron 44의 clipboard는 W3C 방식(read·write·has)뿐이다.
async function clipImage() {
  if (!(await clipboard.has('image/png'))) return null;
  const item = (await clipboard.read()).find((i) => i.types.includes('image/png'));
  if (!item) return null;
  const buf = Buffer.from(await (await item.getType('image/png')).arrayBuffer());
  return nativeImage.createFromBuffer(buf).getSize();
}

export default {
  name: 'export-copy',
  areas: ['data'],
  async run({ target, withTimeout }) {
    const wc = target.webContents;
    if (!(await wc.executeJavaScript('!!window.__roadmap.adapter.copyPng'))) return { skipped: true };
    // 사용자의 클립보드 — 끝나면 되돌린다. 읽은 항목을 그대로 다시 쓰면 들어가지 않아 형식마다 내용을 떠 둔다
    const keep = [];
    try {
      for (const it of await clipboard.read()) {
        const parts = {};
        for (const t of it.types) { try { parts[t] = await it.getType(t); } catch { /* 못 읽는 형식은 뺀다 */ } }
        if (Object.keys(parts).length) keep.push(parts);
      }
    } catch { /* 비었거나 못 읽으면 지우기만 */ }
    const js = (code) => withTimeout(wc.executeJavaScript(code), 30000, 'export-copy');
    // 미리보기를 PNG로 열고 종이 크기·단추 보임을 잰다
    const open = () => js(`(async () => {
      const sleep = (ms) => new Promise((s) => setTimeout(s, ms));
      document.getElementById('ex-png').click();
      await sleep(150);
      const cal = document.querySelector('.cal');
      const ex = await import('./src/ui/export.js');
      const w = parseInt(cal.style.width, 10), h = parseInt(cal.style.height, 10);
      return { w, h, scale: ex.copyScale(w, h), shown: !document.getElementById('xp-copy').hidden };
    })()`);
    const waitDone = () => js(`(async () => {
      const sleep = (ms) => new Promise((s) => setTimeout(s, ms));
      await sleep(100);
      for (let i = 0; i < 100 && document.body.classList.contains('exporting'); i++) await sleep(100);
      await sleep(200);
      const ex = await import('./src/ui/export.js');
      return { closed: !ex.exportPreview.active,
        toast: [...document.querySelectorAll('.toast')].some((t) => t.textContent.includes('클립보드에 복사했습니다')) };
    })()`);
    const near = (a, b) => Math.abs(a - b) <= 2;
    const o = {};
    try {
      // 단추 — PNG에만
      const p = await open();
      o.shownPng = p.shown;
      o.hiddenPdf = await js(`(async () => {
        document.querySelector('.xp-seg [data-key="pdf"]').click();
        const hid = document.getElementById('xp-copy').hidden;
        document.querySelector('.xp-seg [data-key="png"]').click();
        return hid && !document.getElementById('xp-copy').hidden; })()`);
      // 단추로 복사
      clipboard.clear();
      await js(`document.getElementById('xp-copy').click(), true`);
      const d1 = await waitDone();
      const s1 = await clipImage();
      o.button = !!s1 && near(s1.width, p.w * p.scale) && near(s1.height, p.h * p.scale) && d1.closed && d1.toast;
      o.size = s1 ? `${s1.width}x${s1.height} (종이 ${p.w}x${p.h} × ${p.scale.toFixed(2)})` : null;
      // Ctrl+C로 복사
      await open();
      clipboard.clear();
      await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true })), true`);
      const d2 = await waitDone();
      o.ctrlC = !!(await clipImage()) && d2.closed;
    } finally {
      // 사용자의 클립보드를 되돌린다
      try { if (keep.length) await clipboard.write(keep.map((p) => new ClipboardItem(p))); else clipboard.clear(); } catch (err) { o.restoreError = String(err?.message ?? err); }
      await wc.executeJavaScript(`(async () => { const ex = await import('./src/ui/export.js'); ex.exportPreview.close(); return true; })()`);
    }
    console.log('[smoke] export-copy ' + JSON.stringify(o));
    return o;
  },
  check: (o) => !!o && (o.skipped || (o.shownPng && o.hiddenPdf && o.button && o.ctrlC)),
};
