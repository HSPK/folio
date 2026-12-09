export interface TableLayout {
  wrap: boolean;
  widths: number[];
}

export const minColumnWidth = 56;
export const maxColumnWidth = 8192;
export const columnWidth = (value: number) => Math.max(minColumnWidth, Math.min(maxColumnWidth, Math.round(value)));

export function readTableLayout(scope: string | null, index: number, columns: number): TableLayout {
  try {
    const saved = scope && JSON.parse(localStorage.getItem(`folio.table.${scope}.${index}`) ?? "null");
    return {
      wrap: saved?.wrap !== false,
      widths:
        Array.isArray(saved?.widths) &&
        saved.widths.length === columns &&
        saved.widths.every((v: number) => Number.isInteger(v) && v === columnWidth(v))
          ? saved.widths
          : [],
    };
  } catch {
    return { wrap: true, widths: [] };
  }
}

export function storeTableLayout(scope: string | null, index: number, layout: TableLayout) {
  if (!scope || index < 0) return;
  try {
    const key = `folio.table.${scope}.${index}`;
    if (layout.wrap && !layout.widths.length) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(layout));
  } catch {
    /* The current view still works without storage. */
  }
}

const sampleRows = 24;
const minAutoColumn = 104;
const maxAutoColumn = 240;

function textUnits(text: string): number {
  let maxLine = 0;
  let current = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 10 || code === 13) {
      if (current > maxLine) maxLine = current;
      current = 0;
      continue;
    }
    current += code > 0x2e7f ? 1.8 : 1;
  }
  return Math.max(maxLine, current);
}

function preferredTableWidth(table: HTMLTableElement, columns: number): number {
  const widths = new Array<number>(columns).fill(minAutoColumn);
  const rows = table.rows;
  const limit = Math.min(rows.length, sampleRows);
  for (let r = 0; r < limit; r++) {
    const cells = rows[r].cells;
    const count = Math.min(cells.length, columns);
    for (let c = 0; c < count; c++) {
      const units = textUnits((cells[c].textContent ?? "").trim());
      if (!units) continue;
      const desired = Math.min(maxAutoColumn, Math.max(minAutoColumn, Math.ceil(units * 8.5 + 28)));
      if (desired > widths[c]) widths[c] = desired;
    }
  }
  return widths.reduce((sum, width) => sum + width, 0);
}

function setStyle(style: CSSStyleDeclaration, property: "tableLayout" | "width" | "minWidth", value: string) {
  if (style[property] !== value) style[property] = value;
}

/** Presentation only: colgroup lives outside the editable tbody and never enters Markdown. */
export function applyTableLayout(table: HTMLTableElement, columns: number, { wrap, widths }: TableLayout) {
  const wrapValue = String(wrap);
  if (table.dataset.wrap !== wrapValue) table.dataset.wrap = wrapValue;
  const fixed = widths.length > 0 && widths.length === columns;
  let group = table.querySelector("colgroup");
  if (fixed) {
    if (!group) table.prepend((group = document.createElement("colgroup")));
    while (group.childElementCount > columns) group.lastElementChild?.remove();
    for (const [index, width] of widths.entries()) {
      const col =
        (group.children[index] as HTMLTableColElement | undefined) ?? group.appendChild(document.createElement("col"));
      const next = `${width}px`;
      if (col.style.width !== next) col.style.width = next;
    }
  } else group?.remove();
  setStyle(table.style, "tableLayout", fixed ? "fixed" : "auto");
  setStyle(table.style, "width", fixed ? `${widths.reduce((a, b) => a + b, 0)}px` : wrap ? "100%" : "max-content");
  setStyle(table.style, "minWidth", fixed ? "0" : `max(100%, ${preferredTableWidth(table, columns)}px)`);
}
