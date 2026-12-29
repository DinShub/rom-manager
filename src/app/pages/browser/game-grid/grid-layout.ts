/**
 * The arithmetic behind the virtualized grid (task 5.4).
 *
 * §5 sets the target at several thousand ROMs in one system, and a DOM node per
 * game does not survive that: 7 500 tiles is 7 500 `<img>` elements, each one a
 * decode and a layout. So only the rows on screen exist, and everything else is
 * a number.
 *
 * Kept separate from the component because off-by-one errors here are invisible
 * — a row that renders one game short looks like a gap, not like a bug — and a
 * function that takes numbers and returns numbers can simply be tested.
 */

export interface GridGeometry {
  /** Tiles per row; never below one, however narrow the pane gets. */
  readonly columns: number;
  /** Distance from one row's top to the next, gap included. */
  readonly rowHeight: number;
  readonly rowCount: number;
  /** Height of the scrollable content, which is what the scrollbar reflects. */
  readonly totalHeight: number;
}

export interface GridMetrics {
  /** Smallest acceptable tile width; the real one stretches to fill the row. */
  readonly minTileWidth: number;
  readonly tileHeight: number;
  readonly gap: number;
}

export interface VisibleRange {
  readonly firstRow: number;
  /** Exclusive, so `firstRow === lastRow` means nothing is visible. */
  readonly lastRow: number;
  readonly firstIndex: number;
  /** Exclusive, and clamped to the item count. */
  readonly lastIndex: number;
  /** Pixels to push the rendered block down by, so it lands under the scroll. */
  readonly offsetY: number;
}

export function gridGeometry(
  viewportWidth: number,
  itemCount: number,
  metrics: GridMetrics,
): GridGeometry {
  const usable = Math.max(0, viewportWidth);
  // n tiles need n−1 gaps between them, so the pitch of a tile is width+gap and
  // the row is one gap shorter than n pitches.
  const columns = Math.max(
    1,
    Math.floor((usable + metrics.gap) / (metrics.minTileWidth + metrics.gap)),
  );
  const rowHeight = metrics.tileHeight + metrics.gap;
  const rowCount = Math.ceil(Math.max(0, itemCount) / columns);

  return {
    columns,
    rowHeight,
    rowCount,
    // The last row needs no trailing gap; leaving it in adds dead space under
    // the final tiles that reads as a rendering glitch.
    totalHeight: rowCount === 0 ? 0 : rowCount * rowHeight - metrics.gap,
  };
}

/**
 * Which rows to actually render. `overscan` rows above and below are kept so a
 * scroll reveals a tile that has already decoded its image rather than a blank
 * that fills in a frame later.
 */
export function visibleRange(
  scrollTop: number,
  viewportHeight: number,
  itemCount: number,
  geometry: GridGeometry,
  overscan = 2,
): VisibleRange {
  if (geometry.rowCount === 0 || geometry.rowHeight <= 0) {
    return { firstRow: 0, lastRow: 0, firstIndex: 0, lastIndex: 0, offsetY: 0 };
  }

  const top = Math.max(0, scrollTop);
  const firstVisible = Math.floor(top / geometry.rowHeight);
  const lastVisible = Math.ceil((top + Math.max(0, viewportHeight)) / geometry.rowHeight);

  const firstRow = Math.max(0, firstVisible - overscan);
  const lastRow = Math.min(geometry.rowCount, lastVisible + overscan);

  return {
    firstRow,
    lastRow,
    firstIndex: firstRow * geometry.columns,
    lastIndex: Math.min(itemCount, lastRow * geometry.columns),
    offsetY: firstRow * geometry.rowHeight,
  };
}

/**
 * How far to scroll so item `index` is fully on screen, or `undefined` when it
 * already is. Returning nothing for the common case is what stops keyboard
 * navigation from re-scrolling — and so re-rendering — on every arrow press.
 */
export function scrollToIndex(
  index: number,
  scrollTop: number,
  viewportHeight: number,
  geometry: GridGeometry,
): number | undefined {
  if (index < 0 || geometry.rowCount === 0) {
    return undefined;
  }

  const row = Math.floor(index / geometry.columns);
  const rowTop = row * geometry.rowHeight;
  const rowBottom = rowTop + geometry.rowHeight;

  if (rowTop < scrollTop) {
    return rowTop;
  }
  if (rowBottom > scrollTop + viewportHeight) {
    return Math.max(0, rowBottom - viewportHeight);
  }
  return undefined;
}

/**
 * Where an arrow key lands, clamped to the list (task 5.17).
 *
 * Up and down move by a row, which is only "one game" when there is a single
 * column. Off the top or bottom of the grid the index stays put rather than
 * wrapping — wrapping from the last tile to the first is disorienting in a
 * grid of a thousand.
 */
export function moveIndex(
  index: number,
  key: 'left' | 'right' | 'up' | 'down' | 'home' | 'end' | 'page-up' | 'page-down',
  itemCount: number,
  geometry: GridGeometry,
  viewportHeight = 0,
): number {
  if (itemCount === 0) {
    return -1;
  }
  const last = itemCount - 1;
  const current = index < 0 ? 0 : Math.min(index, last);
  const page = Math.max(1, Math.floor(viewportHeight / geometry.rowHeight)) * geometry.columns;

  switch (key) {
    case 'left':
      return Math.max(0, current - 1);
    case 'right':
      return Math.min(last, current + 1);
    case 'up':
      return current - geometry.columns < 0 ? current : current - geometry.columns;
    case 'down':
      // The last row is usually short; stepping down from above it should still
      // land on the last game rather than refuse to move.
      return current + geometry.columns > last
        ? Math.floor(current / geometry.columns) === Math.floor(last / geometry.columns)
          ? current
          : last
        : current + geometry.columns;
    case 'home':
      return 0;
    case 'end':
      return last;
    case 'page-up':
      return Math.max(0, current - page);
    case 'page-down':
      return Math.min(last, current + page);
  }
}
