import { PageBounds } from '../page-views/page-views';

/** Паралельний перегляд: дві вкладки поряд (чи одна над одною) в одному вікні. */
export interface TabSplit {
  /** Вкладка ліворуч (чи вгорі) і праворуч (чи внизу); у смузі вкладок вони завжди поруч і в цьому порядку. */
  readonly first: number;
  readonly second: number;
  /** Одна над одною, а не поряд. */
  readonly stacked: boolean;
  /** Частка місця, яку займає перша половина. */
  readonly ratio: number;
}

/** До якого краю вікна тягнуть вкладку: там вона й стане половиною. */
export type SplitEdge = 'left' | 'right' | 'bottom';

export const HALF = 0.5;
/** Відступ половин від країв області вмісту, px (.panes у browser.scss). */
export const SPLIT_MARGIN = 4;
/** Смуга між половинами, за яку тягнуть межу, px. */
export const SPLIT_DIVIDER = 8;
/** Рамка половини, px: сайт лежить усередині неї. */
export const SPLIT_BORDER = 2;
/** Найменша половина: менше сайти вже не читаються. */
const MIN_PANE = 200;
/** Найменша частка половини — у вузькому вікні, де двічі MIN_PANE не вміщається. */
const MIN_RATIO = 0.2;
/** Наскільки близько до краю (частка області вмісту) треба підвести вкладку, щоб вона стала половиною. */
const EDGE_ZONE = 0.18;

export function splitOf(splits: readonly TabSplit[], tab: number): TabSplit | undefined {
  return splits.find((split) => split.first === tab || split.second === tab);
}

/** Друга вкладка пари. */
export function partnerOf(splits: readonly TabSplit[], tab: number): number | undefined {
  const split = splitOf(splits, tab);
  return split && (split.first === tab ? split.second : split.first);
}

/** Частка першої половини — у межах, де обидві лишаються придатними; `length` — довжина області вздовж поділу, px. */
export function clampRatio(ratio: number, length = 0): number {
  if (!Number.isFinite(ratio)) {
    return HALF;
  }
  const space = length - 2 * SPLIT_MARGIN - SPLIT_DIVIDER;
  const min = Math.min(HALF, Math.max(MIN_RATIO, space > 0 ? MIN_PANE / space : 0));
  return Math.min(1 - min, Math.max(min, ratio));
}

/**
 * Де в області вмісту `area` лежить сайт половини: так само її малює сітка .panes (browser.scss). `scale` — масштаб
 * екрана (125 % — 1,25): край половини Chromium вирівнює по пікселях, а рамку вкорочує до цілих. Без цього між рамкою
 * й сайтом просвічувала б світла лінія.
 */
export function paneArea(area: PageBounds, split: TabSplit, second: boolean, scale = 1): PageBounds {
  const inner = {
    x: area.x + SPLIT_MARGIN,
    y: area.y + SPLIT_MARGIN,
    width: Math.max(area.width - 2 * SPLIT_MARGIN, 0),
    height: Math.max(area.height - 2 * SPLIT_MARGIN, 0),
  };
  const length = Math.max((split.stacked ? inner.height : inner.width) - SPLIT_DIVIDER, 0);
  const start = second ? length * split.ratio + SPLIT_DIVIDER : 0;
  const size = length * (second ? 1 - split.ratio : split.ratio);
  const pane = split.stacked ? { ...inner, y: inner.y + start, height: size } : { ...inner, x: inner.x + start, width: size };
  const border = Math.floor(SPLIT_BORDER * scale);
  const inside = (edge: number, extent: number) => {
    const from = Math.round(edge * scale) + border;
    return [from / scale, Math.max(Math.round((edge + extent) * scale) - border - from, 0) / scale];
  };
  const [x, width] = inside(pane.x, pane.width);
  const [y, height] = inside(pane.y, pane.height);
  return { x, y, width, height };
}

/** Частка першої половини, якщо межу відпустити в точці (x, y). */
export function ratioAt(area: PageBounds, split: TabSplit, x: number, y: number): number {
  const length = split.stacked ? area.height : area.width;
  const at = (split.stacked ? y - area.y : x - area.x) - SPLIT_MARGIN - SPLIT_DIVIDER / 2;
  return clampRatio(at / (length - 2 * SPLIT_MARGIN - SPLIT_DIVIDER), length);
}

/** Край, до якого підвели вкладку в точці (x, y) області вмісту; null — ні до якого. Кути — за лівим і правим. */
export function edgeAt(area: PageBounds, x: number, y: number): SplitEdge | null {
  if (x < area.x || y < area.y || x > area.x + area.width || y > area.y + area.height) {
    return null;
  }
  if (x <= area.x + area.width * EDGE_ZONE) {
    return 'left';
  }
  if (x >= area.x + area.width * (1 - EDGE_ZONE)) {
    return 'right';
  }
  return y >= area.y + area.height * (1 - EDGE_ZONE) ? 'bottom' : null;
}

/** Смуга при краю області вмісту — туди скидають вкладку. */
export function edgeArea(area: PageBounds, edge: SplitEdge): PageBounds {
  const [width, height] = [area.width * EDGE_ZONE, area.height * EDGE_ZONE];
  switch (edge) {
    case 'left':
      return { ...area, width };
    case 'right':
      return { ...area, x: area.x + area.width - width, width };
    case 'bottom':
      return { x: area.x + width, y: area.y + area.height - height, width: area.width - 2 * width, height };
  }
}

interface Item {
  readonly id: number;
}

/** Місце `index` у смузі вкладок, зсунуте за пару, якщо воно між її половинами: нічого чужого між ними не стає. */
export function outsidePair(tabs: readonly Item[], splits: readonly TabSplit[], index: number): number {
  const [before, after] = [tabs[index - 1], tabs[index]];
  return before && after && partnerOf(splits, before.id) === after.id ? index + 1 : index;
}

/**
 * Вкладки, де половини кожної пари — поруч і в порядку пари: друга стає одразу за першою (`anchor` — та, що лишається
 * на місці; без неї — перша).
 */
export function keepPairsTogether<T extends Item>(tabs: readonly T[], splits: readonly TabSplit[], anchor?: number): T[] {
  let result = [...tabs];
  for (const { first, second } of splits) {
    const [one, two] = [first, second].map((id) => result.find((tab) => tab.id === id));
    if (!one || !two) {
      continue;
    }
    const stays = anchor === second ? two : one;
    const at = result.indexOf(stays);
    const before = result.slice(0, at).filter((tab) => tab !== one && tab !== two);
    const after = result.slice(at + 1).filter((tab) => tab !== one && tab !== two);
    result = [...before, one, two, ...after];
  }
  return result;
}
