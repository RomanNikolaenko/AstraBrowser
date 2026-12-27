import {
  HALF,
  TabSplit,
  clampRatio,
  edgeArea,
  edgeAt,
  keepPairsTogether,
  outsidePair,
  paneArea,
  partnerOf,
  ratioAt,
  splitOf,
} from './split';

const split = (first: number, second: number, options: Partial<TabSplit> = {}): TabSplit => ({
  first,
  second,
  stacked: false,
  ratio: HALF,
  ...options,
});
const area = { x: 0, y: 100, width: 1016, height: 616 };

describe('split', () => {
  it('should find the pair of a tab and its other half', () => {
    const splits = [split(1, 2), split(5, 4)];
    expect(splitOf(splits, 4)).toBe(splits[1]);
    expect(partnerOf(splits, 1)).toBe(2);
    expect(partnerOf(splits, 4)).toBe(5);
    expect(partnerOf(splits, 3)).toBeUndefined();
  });

  it('should lay the halves side by side without overlapping', () => {
    const left = paneArea(area, split(1, 2), false);
    const right = paneArea(area, split(1, 2), true);
    expect(left).toEqual({ x: 6, y: 106, width: 496, height: 604 });
    expect(right).toEqual({ x: 514, y: 106, width: 496, height: 604 });
  });

  it('should lay the halves one above the other', () => {
    const top = paneArea(area, split(1, 2, { stacked: true, ratio: 0.25 }), false);
    const bottom = paneArea(area, split(1, 2, { stacked: true, ratio: 0.25 }), true);
    expect(top).toEqual({ x: 6, y: 106, width: 1004, height: 146 });
    expect(bottom).toEqual({ x: 6, y: 264, width: 1004, height: 446 });
  });

  it('should align the halves to the pixels of a scaled screen', () => {
    // Екран 125 %: половина починається на 5-му пікселі, рамка — 2 пікселі (не 2,5), отже сайт — із 7-го.
    const bounds = paneArea({ x: 0, y: 144.8, width: 1536, height: 671.2 }, split(1, 2), false, 1.25);
    const pixels = [bounds.x, bounds.y, bounds.x + bounds.width, bounds.y + bounds.height].map((edge) => edge * 1.25);
    [7, 188, 953, 1013].forEach((expected, index) => expect(pixels[index]).toBeCloseTo(expected, 6));
  });

  it('should never give a negative size in a tiny window', () => {
    const tiny = paneArea({ x: 0, y: 0, width: 5, height: 3 }, split(1, 2), true);
    expect(tiny.width).toBeGreaterThanOrEqual(0);
    expect(tiny.height).toBeGreaterThanOrEqual(0);
  });

  it('should follow the dragged divider and keep both halves usable', () => {
    expect(ratioAt(area, split(1, 2), 508, 300)).toBeCloseTo(0.5);
    expect(ratioAt(area, split(1, 2), 0, 300)).toBeCloseTo(0.2);
    expect(ratioAt(area, split(1, 2), 5000, 300)).toBeCloseTo(0.8);
    expect(ratioAt(area, split(1, 2, { stacked: true }), 0, 408)).toBeCloseTo(0.5);
    // У низькому вікні кожна половина — щонайменше 200 px.
    expect(ratioAt(area, split(1, 2, { stacked: true }), 0, 100)).toBeCloseTo(1 / 3);
    // Місця на двічі 200 px немає — рівно навпіл.
    expect(clampRatio(0.1, 300)).toBe(HALF);
    expect(clampRatio(Number.NaN)).toBe(HALF);
  });

  it('should tell the edge a tab is dragged to', () => {
    expect(edgeAt(area, 10, 400)).toBe('left');
    expect(edgeAt(area, 1000, 400)).toBe('right');
    expect(edgeAt(area, 500, 700)).toBe('bottom');
    expect(edgeAt(area, 10, 710)).toBe('left');
    expect(edgeAt(area, 500, 300)).toBeNull();
    expect(edgeAt(area, 500, 50)).toBeNull();
    for (const edge of ['left', 'right', 'bottom'] as const) {
      const zone = edgeArea(area, edge);
      expect(edgeAt(area, zone.x + zone.width / 2, zone.y + zone.height / 2)).toBe(edge);
    }
  });

  it('should keep the halves next to each other in the tab strip', () => {
    const tabs = [1, 2, 3, 4, 5].map((id) => ({ id }));
    const ids = (list: readonly { id: number }[]) => list.map((tab) => tab.id);
    expect(ids(keepPairsTogether(tabs, [split(2, 5)]))).toEqual([1, 2, 5, 3, 4]);
    expect(ids(keepPairsTogether(tabs, [split(2, 5)], 5))).toEqual([1, 3, 4, 2, 5]);
    expect(ids(keepPairsTogether(tabs, [split(4, 1)], 4))).toEqual([2, 3, 4, 1, 5]);
    // Вкладки, якої вже немає, пара не ламає.
    expect(ids(keepPairsTogether(tabs, [split(2, 9)]))).toEqual([1, 2, 3, 4, 5]);

    expect(outsidePair(tabs, [split(2, 3)], 2)).toBe(3);
    expect(outsidePair(tabs, [split(2, 3)], 1)).toBe(1);
    expect(outsidePair(tabs, [split(2, 3)], 3)).toBe(3);
    expect(outsidePair(tabs, [split(4, 5)], 5)).toBe(5);
  });
});
