// Drawing UI: the left tool rail (TradingView layout) and the floating style bar of the selected drawing.
import { el } from '../lib.js';
import { TOOLS, COLORS, DASHES } from './tools.js';

const RAIL = [
  ['trend', 'ray', 'extended', 'arrow', 'hline', 'hray', 'vline', 'channel'],
  ['fib'],
  ['rect', 'text'],
  ['pricerange', 'datepricerange'],
  ['long', 'short'],
];

// 18x18 stroke icons; static markup.
const ICONS = {
  cursor: '<path d="M5 3l9 5.5-4 1-2 4.5z"/>',
  trend: '<path d="M4 14L14 4"/><circle cx="4" cy="14" r="1.6"/><circle cx="14" cy="4" r="1.6"/>',
  ray: '<path d="M4 14L17 1"/><circle cx="4" cy="14" r="1.6"/><circle cx="10" cy="8" r="1.6"/>',
  extended: '<path d="M1 17L17 1"/><circle cx="6" cy="12" r="1.6"/><circle cx="12" cy="6" r="1.6"/>',
  arrow: '<path d="M3 15L14 4M8 4h6v6"/>',
  hline: '<path d="M1 9h16"/><circle cx="9" cy="9" r="1.6"/>',
  hray: '<path d="M4 9h13"/><circle cx="4" cy="9" r="1.6"/>',
  vline: '<path d="M9 1v16"/><circle cx="9" cy="9" r="1.6"/>',
  channel: '<path d="M2 10L12 3M6 15L16 8"/>',
  fib: '<path d="M2 3h14M2 7h14M2 10h14M2 15h14"/>',
  rect: '<rect x="3" y="4" width="12" height="10"/>',
  text: '<path d="M4 4h10M9 4v11"/>',
  pricerange: '<path d="M3 3h12M3 15h12M9 4v10M6.5 12L9 14.5 11.5 12"/>',
  datepricerange: '<rect x="2.5" y="2.5" width="13" height="13" stroke-dasharray="2 2"/><path d="M9 5v8M5 9h8"/>',
  long: '<path d="M2 14l5-5 3 3 6-7M12 5h4v4"/>',
  short: '<path d="M2 4l5 5 3-3 6 7M12 13h4V9"/>',
  magnet: '<path d="M4 3v6a5 5 0 0010 0V3M4 6h3M11 6h3"/>',
  lock: '<rect x="4" y="8" width="10" height="7"/><path d="M6 8V5.5a3 3 0 016 0V8"/>',
  eye: '<path d="M1 9s3-5 8-5 8 5 8 5-3 5-8 5-8-5-8-5z"/><circle cx="9" cy="9" r="2"/>',
  undo: '<path d="M6 4L2 8l4 4M2 8h9a4 4 0 010 8H8"/>',
  redo: '<path d="M12 4l4 4-4 4M16 8H7a4 4 0 000 8h3"/>',
  trash: '<path d="M3 5h12M7 5V3h4v2M5 5l1 10h6l1-10"/>',
};
const DASH_LABEL = { solid: '───', dash: '- - -', dot: '·····' };

function iconButton(icon, title, onclick, { on = false, disabled = false, cls = '' } = {}) {
  const b = el('button', [on ? 'on' : '', cls].filter(Boolean).join(' '));
  b.type = 'button';
  b.title = title;
  b.setAttribute('aria-label', title);
  b.setAttribute('aria-pressed', String(on));
  b.disabled = disabled;
  b.innerHTML = `<svg viewBox="0 0 18 18" aria-hidden="true">${ICONS[icon]}</svg>`;
  b.onclick = onclick;
  return b;
}

export function createDrawingUi({ rail, bar, drawings, print }) {
  function pick(id) {
    drawings.setTool(id);
    if (!drawings.tool()) return;
    const n = TOOLS[id].n;
    print(`${TOOLS[id].label}: ${n === 1 ? 'KLIK CHART' : `KLIK ${n} TITIK DI CHART`} · ESC BATAL`);
  }

  function renderRail() {
    const active = drawings.tool();
    const prefs = drawings.prefs();
    const sep = () => el('div', 'sep');
    rail.replaceChildren(
      iconButton('cursor', 'KURSOR (ESC)', () => drawings.setTool(null), { on: !active }),
      ...RAIL.flatMap((group) => [sep(), ...group.map((id) => iconButton(id, TOOLS[id].label, () => pick(id), {
        on: active === id, cls: id === 'long' ? 'up' : id === 'short' ? 'down' : '',
      }))]),
      sep(),
      iconButton('magnet', 'MAGNET: TEMPEL KE O/H/L/C', () => drawings.setPref('magnet', !prefs.magnet), { on: prefs.magnet }),
      iconButton('lock', 'KUNCI SEMUA GAMBAR', () => drawings.setPref('locked', !prefs.locked), { on: prefs.locked }),
      iconButton('eye', 'SEMBUNYIKAN SEMUA GAMBAR', () => drawings.setPref('hidden', !prefs.hidden), { on: prefs.hidden }),
      sep(),
      iconButton('undo', 'UNDO (CTRL+Z)', () => drawings.undo(), { disabled: !drawings.canUndo() }),
      iconButton('redo', 'REDO (CTRL+Y)', () => drawings.redo(), { disabled: !drawings.canRedo() }),
      iconButton('trash', 'HAPUS SEMUA GAMBAR DI SIMBOL INI', () => {
        const n = drawings.count();
        if (n && confirm(`Hapus semua ${n} gambar di simbol ini? (bisa di-UNDO)`)) drawings.removeAll();
      }, { disabled: !drawings.count() }),
    );
  }

  function renderBar() {
    const d = drawings.selected();
    bar.hidden = !d;
    if (!d) { bar.replaceChildren(); return; }
    const tool = TOOLS[d.tool];
    const items = [el('span', 'dim', tool.label)];
    if (tool.styled !== false) {
      for (const color of COLORS) {
        const b = el('button', `swatch${d.style.color === color ? ' on' : ''}`);
        b.type = 'button';
        b.title = color;
        b.setAttribute('aria-label', `Warna ${color}`);
        b.style.background = color;
        b.onclick = () => drawings.edit((x) => { x.style.color = color; });
        items.push(b);
      }
      const width = el('button', '', tool.text ? `UKURAN ${d.style.width}` : `${d.style.width}PX`);
      width.type = 'button';
      width.title = tool.text ? 'Ukuran teks' : 'Tebal garis';
      width.onclick = () => drawings.edit((x) => { x.style.width = (x.style.width % 4) + 1; });
      items.push(width);
      if (!tool.text) {
        const dash = el('button', '', DASH_LABEL[d.style.dash]);
        dash.type = 'button';
        dash.title = 'Gaya garis';
        dash.onclick = () => drawings.edit((x) => { x.style.dash = DASHES[(DASHES.indexOf(x.style.dash) + 1) % DASHES.length]; });
        items.push(dash);
      }
    }
    if (tool.text) {
      const input = el('input');
      input.value = d.text;
      input.setAttribute('aria-label', 'Teks');
      input.maxLength = 200;
      input.onchange = () => { if (input.value.trim()) drawings.edit((x) => { x.text = input.value.trim(); }); };
      input.onkeydown = (e) => { if (e.key === 'Enter') input.blur(); e.stopPropagation(); };
      items.push(input);
      // A new text still says TEKS: on desktop put the cursor there so typing replaces it.
      if (d.text === 'TEKS' && matchMedia('(pointer: fine)').matches) queueMicrotask(() => { input.focus(); input.select(); });
    }
    items.push(
      iconButton('lock', d.locked ? 'BUKA KUNCI' : 'KUNCI', () => drawings.edit((x) => { x.locked = !x.locked; }), { on: Boolean(d.locked) }),
      iconButton('trash', 'HAPUS (DEL)', () => drawings.removeSelected()),
    );
    bar.replaceChildren(...items);
  }

  return {
    render() { renderRail(); renderBar(); },
  };
}
