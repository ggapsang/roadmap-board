/**
 * 도구 막대 'MCP' — Claude(MCP) 연결 상태·모드·공개 범위·연결 설정 복사(docs/BRANCH.md §11).
 * 모드는 이 PC 설정(메인 userData/mcp.json), 공개 범위는 메인 DB의 보드 값. Claude가 브랜치에 쓰거나 검토를 요청하면 알림(토스트).
 * 앱 안에서 Claude와 대화하지 않는다 — 대화는 Claude 쪽에서, 여기는 연결과 안전장치만.
 */
import { $, el } from './dom.js';
import { toast } from './toast.js';

const MODE_LABEL = { off: '끔', read: '읽기만', branch: '브랜치에서 작업', direct: '메인에 바로' };
const MODE_NOTE = {
  off: 'Claude가 아무것도 읽거나 고치지 못합니다.',
  read: '공개한 보드를 읽고 변경 기록을 봅니다. 고치지 못합니다.',
  branch: '브랜치를 만들어 거기에 고칩니다. 메인에 합치는 것은 내가 합니다.',
  direct: '메인을 바로 고칩니다. 고친 것은 Claude 커밋으로 남아 되돌릴 수 있습니다.',
};

export class McpUI {
  /** @param o {api: roadmapDB.mcp, branchUi} */
  constructor({ api, branchUi }) {
    this.api = api;
    this.branchUi = branchUi;
    this.state = null;
    this.#bind();
  }

  async init() {
    this.state = await this.api.state();
    this.#paint();
    this.api.onState((s) => { this.state = s; this.#paint(); if (!$('mcpPop').hidden) this.#fillState(); });
    this.api.onEvent((p) => this.#event(p));
  }

  #bind() {
    $('mcpWrap').hidden = false;
    const pop = $('mcpPop');
    const close = () => { pop.hidden = true; $('btnMcp').setAttribute('aria-expanded', 'false'); };
    $('btnMcp').addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!pop.hidden) { close(); return; }
      pop.hidden = false;
      $('btnMcp').setAttribute('aria-expanded', 'true');
      await this.#fill();
    });
    pop.addEventListener('click', (e) => e.stopPropagation());
    document.addEventListener('click', close);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !pop.hidden) close(); });
    $('mcpMode').addEventListener('click', async (e) => {
      const b = e.target.closest('button[data-mode]');
      if (!b) return;
      try { this.state = await this.api.setMode(b.dataset.mode); } catch (err) { toast(err.message, 'warn'); }
      this.#paint(); this.#fillState();
    });
    $('mcpPublicToggle').addEventListener('click', () => {
      const box = $('mcpBoards');
      box.hidden = !box.hidden;
      $('mcpPublicToggle').setAttribute('aria-expanded', String(!box.hidden));
    });
    for (const b of pop.querySelectorAll('button[data-copy]')) {
      b.addEventListener('click', async () => {
        try {
          await this.api.config(b.dataset.copy, true);
          toast(b.dataset.copy === 'desktop' ? 'Claude Desktop 연결 설정을 복사했습니다 — claude_desktop_config.json에 넣으세요' : 'Claude Code 명령을 복사했습니다 — 터미널에 붙여 실행하세요');
        } catch (err) { toast(err.message, 'warn'); }
      });
    }
  }

  /** 도구 막대 단추 — 연결 점(연결됨·켜짐·끔) */
  #paint() {
    const s = this.state;
    const dot = $('mcpDot');
    const on = s && s.mode !== 'off';
    const linked = on && s.clients.length > 0;
    dot.className = 'mcp-dot' + (linked ? ' linked' : on ? ' on' : '');
    $('btnMcp').title = !s ? 'MCP' : !on ? 'MCP — 꺼짐' : linked ? `MCP — ${s.clients.map((c) => c.name).join(', ')} 연결됨 · ${MODE_LABEL[s.mode]}` : `MCP — ${MODE_LABEL[s.mode]} · 연결 기다리는 중`;
  }

  async #fill() {
    this.state = await this.api.state();
    this.#paint();
    this.#fillState();
    const boards = await this.api.boards();
    const box = $('mcpBoards');
    box.replaceChildren(...(boards.length ? boards.map((b) => {
      const cb = el('input', { type: 'checkbox' });
      cb.checked = b.public;
      cb.addEventListener('change', async () => {
        await this.api.setPublic(b.id, cb.checked);
        row.classList.toggle('off', !cb.checked);
        this.#countPublic(box);
      });
      const row = el('label.mcp-board' + (b.public ? '' : '.off'), {}, [cb, el('span', { text: b.name || '(이름 없음)' }), el('span.mcp-hid', { text: '숨김' })]);
      return row;
    }) : [el('div.muted', { text: '보드가 없습니다' })]));
    this.#countPublic(box);
  }

  #countPublic(box) {
    const all = box.querySelectorAll('input').length;
    const hid = [...box.querySelectorAll('input')].filter((i) => !i.checked).length;
    $('mcpPublicSum').textContent = hid ? `${all}개 중 ${hid}개 숨김` : '모두 공개';
  }

  #fillState() {
    const s = this.state;
    if (!s) return;
    for (const b of $('mcpMode').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.mode === s.mode));
    $('mcpModeNote').textContent = MODE_NOTE[s.mode] ?? '';
    const st = $('mcpStatus');
    if (s.error) st.textContent = `서버를 열지 못했습니다: ${s.error}`;
    else if (s.mode === 'off') st.textContent = '꺼짐';
    else if (s.clients.length) st.textContent = s.clients.map((c) => `${c.name} 연결됨`).join(' · ');
    else st.textContent = '연결 기다리는 중 — 아래 연결 설정을 Claude에 넣으세요';
    st.className = 'mcp-status' + (s.clients.length && s.mode !== 'off' ? ' linked' : '');
  }

  /** Claude가 한 일 — 알림. 그 브랜치를 보고 있지 않으면 열기 단추 */
  #event(p) {
    const here = (this.branchUi?.current?.id ?? null) === (p.branchId ?? null);
    const open = p.branchId != null && !here && this.branchUi ? { label: '브랜치 열기', on: () => this.branchUi.enter(p.branchId) } : null;
    if (p.kind === 'write') toast(`${p.client ?? 'Claude'}가 ${p.branchId != null ? `⎇ ${p.name}` : '메인'}에 ${p.cells}칸을 고쳤습니다 — ${p.message}`, '', open);
    else if (p.kind === 'branch') toast(`Claude가 브랜치 ⎇ ${p.name}을 만들었습니다`, '', open);
    else if (p.kind === 'review') toast(`Claude 검토 요청 — ⎇ ${p.name}${p.message ? `: ${p.message}` : ''}`, '', open ?? { label: '메인에 합치기…', on: () => this.branchUi?.merge?.() });
  }
}
