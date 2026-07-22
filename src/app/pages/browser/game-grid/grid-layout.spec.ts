import { gridGeometry, moveIndex, scrollToIndex, visibleRange } from './grid-layout';
import type { GridMetrics } from './grid-layout';

const METRICS: GridMetrics = { minTileWidth: 150, tileHeight: 200, gap: 10 };

describe('gridGeometry', () => {
  it('fits as many tiles per row as the width allows, gaps included', () => {
    // 3 tiles need 2 gaps: 3×150 + 2×10 = 470 ≤ 480, but a 4th needs
    // 4×150 + 3×10 = 630, so the 4th column only appears at 630px.
    expect(gridGeometry(480, 100, METRICS).columns).toBe(3);
    expect(gridGeometry(629, 100, METRICS).columns).toBe(3);
    expect(gridGeometry(630, 100, METRICS).columns).toBe(4);
  });

  it('never drops below one column, however narrow the pane', () => {
    expect(gridGeometry(40, 10, METRICS).columns).toBe(1);
    expect(gridGeometry(0, 10, METRICS).columns).toBe(1);
  });

  it('rounds the row count up so a partial last row still exists', () => {
    const geometry = gridGeometry(480, 10, METRICS); // 3 columns → 4 rows
    expect(geometry.rowCount).toBe(4);
    expect(geometry.rowHeight).toBe(210);
  });

  it('leaves no trailing gap under the final row', () => {
    // 4 rows × 210 pitch, minus the last gap = 830, not 840.
    expect(gridGeometry(480, 10, METRICS).totalHeight).toBe(830);
  });

  it('is empty for an empty system', () => {
    const geometry = gridGeometry(480, 0, METRICS);
    expect(geometry.rowCount).toBe(0);
    expect(geometry.totalHeight).toBe(0);
  });
});

describe('visibleRange', () => {
  const geometry = gridGeometry(480, 300, METRICS); // 3 columns, 100 rows

  it('renders only the rows on screen plus an overscan margin', () => {
    // Scrolled to row 10 (2100px), a 600px viewport shows rows 10–12.
    const range = visibleRange(2100, 600, 300, geometry, 2);
    expect(range.firstRow).toBe(8); // 10 − 2 overscan
    expect(range.lastRow).toBe(15); // ceil((2100+600)/210)=13, +2
    expect(range.firstIndex).toBe(24); // 8 × 3
    expect(range.offsetY).toBe(1680); // 8 × 210
  });

  it('clamps the last index to the item count on the final row', () => {
    const range = visibleRange(geometry.totalHeight, 600, 300, geometry, 2);
    expect(range.lastIndex).toBe(300);
  });

  it('never starts before the first row', () => {
    expect(visibleRange(0, 600, 300, geometry).firstRow).toBe(0);
    expect(visibleRange(0, 600, 300, geometry).offsetY).toBe(0);
  });
});

describe('scrollToIndex', () => {
  const geometry = gridGeometry(480, 300, METRICS); // 3 columns

  it('returns nothing when the item is already fully visible', () => {
    // Row 2 spans 420–630, inside a 0–600… not quite; row 1 (210–420) is.
    expect(scrollToIndex(3, 0, 600, geometry)).toBeUndefined();
  });

  it('scrolls up to reveal an item above the viewport', () => {
    // Item 30 is row 10, top 2100; from a scroll of 3000 we go back to 2100.
    expect(scrollToIndex(30, 3000, 600, geometry)).toBe(2100);
  });

  it('scrolls down just enough to reveal an item below', () => {
    // Item 30 row 10 bottom 2310; a 600 viewport at 0 must move to 1710.
    expect(scrollToIndex(30, 0, 600, geometry)).toBe(1710);
  });
});

describe('moveIndex', () => {
  const geometry = gridGeometry(480, 100, METRICS); // 3 columns

  it('moves within a row and clamps at the ends', () => {
    expect(moveIndex(0, 'right', 100, geometry)).toBe(1);
    expect(moveIndex(0, 'left', 100, geometry)).toBe(0);
    expect(moveIndex(99, 'right', 100, geometry)).toBe(99);
  });

  it('moves by a whole row up and down', () => {
    expect(moveIndex(5, 'down', 100, geometry)).toBe(8);
    expect(moveIndex(5, 'up', 100, geometry)).toBe(2);
    expect(moveIndex(1, 'up', 100, geometry)).toBe(1); // already top row
  });

  it('drops onto the last game when stepping down past a short final row', () => {
    // 10 games, 3 columns: last row is index 9 alone. Down from 8 lands on 9.
    const small = gridGeometry(480, 10, METRICS);
    expect(moveIndex(8, 'down', 10, small)).toBe(9);
    // Down from the last full row's index 7 also reaches 9, not off the end.
    expect(moveIndex(7, 'down', 10, small)).toBe(9);
  });

  it('jumps to the first and last game', () => {
    expect(moveIndex(50, 'home', 100, geometry)).toBe(0);
    expect(moveIndex(50, 'end', 100, geometry)).toBe(99);
  });

  it('has nowhere to go in an empty grid', () => {
    expect(moveIndex(-1, 'down', 0, geometry)).toBe(-1);
  });
});
