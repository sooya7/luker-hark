// 悬浮球收纳：把其他扩展/预设的悬浮球收进一个球里，点开竖排展开
const POS_KEY = 'fd_dock_pos';
const KNOWN = ['#wcal_ball', '.yzm-floating-button', '#avt-phone-launcher', '#ruby_analyzer_orb', '.wbench .wb-pill'];
const SHADOW_KNOWN = { 'catgod-oracle-layer': '.ball' }; // 小猫之神的球在 shadow root 里
const CORE = '#send_form,#top-bar,#top-settings-holder,#chat,.drawer-content,.popup,dialog,#toast-container,.toast,#fd_dock,#sheld,#form_sheld,.mes';
const MAX_W = 240, MAX_H = 130;
const items = new Set();
const saved = new WeakMap(); // 原来的内联样式，展开时还原
const PROPS = ['display', 'position', 'left', 'top', 'right', 'bottom', 'transform', 'translate', 'rotate', 'scale', 'margin', 'z-index', 'transition', 'inset'];
const isOpen = () => document.body.classList.contains('fd-open');

function isCandidate(el) {
  if (!(el instanceof HTMLElement) || items.has(el) || el.id === 'fd_dock') return false;
  if (el.closest(CORE)) return false;
  if (KNOWN.some(s => el.matches(s))) return true;
  const cs = getComputedStyle(el);
  if (cs.position !== 'fixed' || cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0' || cs.pointerEvents === 'none') return false;
  const r = el.getBoundingClientRect();
  if (r.width < 16 || r.height < 16 || r.width > MAX_W || r.height > MAX_H) return false;
  if (el.querySelector('input,textarea,select')) return false;
  for (const it of items) if (it.contains(el)) return false;
  return true;
}

function adopt(el) {
  const s = {}; for (const p of PROPS) s[p] = [el.style.getPropertyValue(p), el.style.getPropertyPriority(p)];
  saved.set(el, s); items.add(el); el.dataset.fdItem = '';
  apply(el);
}

function scan() {
  const walk = (node, depth) => {
    for (const el of node.children) {
      if (items.has(el)) continue;
      const sel = SHADOW_KNOWN[el.tagName.toLowerCase()];
      if (sel && el.shadowRoot) { const b = el.shadowRoot.querySelector(sel); if (b && !items.has(b)) adopt(b); continue; }
      if (isCandidate(el)) { adopt(el); continue; }
      if (el.shadowRoot && depth < 3) walk(el.shadowRoot, depth + 1);
      if (depth < 3 && !el.matches(CORE)) walk(el, depth + 1);
    }
  };
  walk(document.body, 0);
  for (const it of [...items]) if (!it.isConnected) items.delete(it);
  layout();
}

function hide(el) { el.style.setProperty('display', 'none', 'important'); }
function restoreDisplay(el) {
  const s = saved.get(el); const [v, pr] = s?.display || ['', ''];
  if (v && v !== 'none') el.style.setProperty('display', v, pr); else el.style.removeProperty('display');
}
// 按视口坐标放置；遇到参照系被主题改过的情况，先测偏移再补
function placeAt(el, x, y) {
  const st = el.style;
  st.setProperty('position', 'fixed', 'important'); st.setProperty('right', 'auto', 'important'); st.setProperty('bottom', 'auto', 'important');
  st.setProperty('transform', 'none', 'important'); st.setProperty('translate', 'none', 'important'); st.setProperty('margin', '0', 'important');
  st.setProperty('z-index', '2147482999', 'important');
  // 原插件的过渡动画会让测量拿到半路位置，球就飞了；先关掉
  st.setProperty('transition', 'none', 'important'); st.setProperty('rotate', 'none', 'important'); st.setProperty('scale', 'none', 'important');
  st.removeProperty('inset');
  st.setProperty('left', '0px', 'important'); st.setProperty('top', '0px', 'important');
  const r = el.getBoundingClientRect();
  st.setProperty('left', (x - r.left) + 'px', 'important'); st.setProperty('top', (y - r.top) + 'px', 'important');
  // 再校一次
  requestAnimationFrame(() => {
    const r2 = el.getBoundingClientRect(); const dx = x - r2.left, dy = y - r2.top;
    if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
      st.setProperty('left', (parseFloat(st.getPropertyValue('left')) + dx) + 'px', 'important');
      st.setProperty('top', (parseFloat(st.getPropertyValue('top')) + dy) + 'px', 'important');
    }
  });
}
function apply(el) { if (!isOpen()) hide(el); }

function layout() {
  const dock = document.getElementById('fd_dock'); if (!dock) return;
  const c = dock.querySelector('.fd-count'); if (c) { c.textContent = items.size; c.style.display = items.size ? '' : 'none'; }
  if (!isOpen()) { items.forEach(hide); return; }
  const r = dock.getBoundingClientRect();
  const goUp = r.top > innerHeight / 2;
  let edge = goUp ? r.top - 10 : r.bottom + 10;
  let i = 0;
  for (const it of items) {
    if (it.hidden) continue; // 工作台展开时它的入口会自己隐藏，不占位
    restoreDisplay(it);
    const ir = it.getBoundingClientRect(); const w = ir.width || 48, h = ir.height || 48;
    const x = Math.min(innerWidth - w - 4, Math.max(4, r.right - (r.width + w) / 2 - (w - r.width) / 2 + 0));
    const y = goUp ? edge - h : edge;
    placeAt(it, Math.min(innerWidth - w - 4, Math.max(4, r.left + r.width / 2 - w / 2)), y);
    i++;
    edge = goUp ? y - 10 : y + h + 10;
  }
}

function placeDock(d, x, y) {
  x = Math.min(innerWidth - 50, Math.max(4, x)); y = Math.min(innerHeight - 50, Math.max(4, y));
  d.style.left = '0px'; d.style.top = '0px';
  const r = d.getBoundingClientRect();
  d.style.left = (x - r.left) + 'px'; d.style.top = (y - r.top) + 'px';
  d.dataset.vx = x; d.dataset.vy = y;
}
const SVG = '<svg viewBox="0 0 24 24" fill="none"><g fill="#c0628a"><circle cx="7" cy="7" r="2.6"/><circle cx="17" cy="7" r="2.6" opacity=".75"/><circle cx="7" cy="17" r="2.6" opacity=".75"/></g><path d="M17 13.2v7.6M13.2 17h7.6" stroke="#c0628a" stroke-width="2.2" stroke-linecap="round"/></svg>';
function dockFromPrefs(d) { const p = JSON.parse(localStorage.getItem(POS_KEY) || 'null'); placeDock(d, (p?.fx ?? 1) * innerWidth - 56, (p?.fy ?? 0.72) * innerHeight); }

function makeDock() {
  if (document.getElementById('fd_dock')) return;
  const d = document.createElement('div');
  d.id = 'fd_dock'; d.title = '悬浮球收纳'; d.innerHTML = SVG + '<span class="fd-count"></span>';
  document.body.appendChild(d); dockFromPrefs(d);
  let sx, sy, ox, oy, moved = false;
  d.addEventListener('pointerdown', e => { sx = e.clientX; sy = e.clientY; ox = +d.dataset.vx; oy = +d.dataset.vy; moved = false; d.setPointerCapture(e.pointerId); });
  d.addEventListener('pointermove', e => {
    if (sx === undefined) return;
    const dx = e.clientX - sx, dy = e.clientY - sy;
    if (!moved && Math.hypot(dx, dy) < 6) return; moved = true;
    placeDock(d, ox + dx, oy + dy); if (isOpen()) layout();
  });
  d.addEventListener('pointerup', () => {
    if (sx === undefined) return; sx = undefined;
    if (moved) { localStorage.setItem(POS_KEY, JSON.stringify({ fx: (+d.dataset.vx + 56) / innerWidth, fy: +d.dataset.vy / innerHeight })); return; }
    document.body.classList.toggle('fd-open'); scan();
  });
}

jQuery(() => {
  makeDock(); scan();
  let t; new MutationObserver(() => { clearTimeout(t); t = setTimeout(scan, 400); }).observe(document.body, { childList: true });
  setInterval(() => { scan(); }, 3000);
  addEventListener('resize', () => { const d = document.getElementById('fd_dock'); if (d) dockFromPrefs(d); layout(); });
});

