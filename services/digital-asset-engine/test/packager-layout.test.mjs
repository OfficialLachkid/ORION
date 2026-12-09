import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutPositions, pickRowLayout } from '../src/packager.mjs';

test('pickRowLayout balances rows so no pack is left-aligned in a 4-column grid', () => {
  // Old renderer hard-coded 4 columns. A 3-asset pack filled 3 of 4
  // columns, leaving an empty column on the right — the cover looked
  // uncared-for. The new layout: never split 5 into [4,1], prefer
  // balanced splits, cap at 2 rows / 8 assets (MAX_ASSETS_PER_MARKETING_IMAGE).
  assert.deepEqual(pickRowLayout(1), [1]);
  assert.deepEqual(pickRowLayout(2), [2]);
  assert.deepEqual(pickRowLayout(3), [3]);
  assert.deepEqual(pickRowLayout(4), [4]);
  assert.deepEqual(pickRowLayout(5), [3, 2]);
  assert.deepEqual(pickRowLayout(6), [3, 3]);
  assert.deepEqual(pickRowLayout(7), [4, 3]);
  assert.deepEqual(pickRowLayout(8), [4, 4]);
  assert.deepEqual(pickRowLayout(0), []);
});

test('layoutPositions produces a centered row for a 3-asset pack', () => {
  // 3 items in a 3-column grid: no horizontal offset needed because
  // columnsPerRow = max(layout) = 3. The whole row spans the grid.
  const { columnsPerRow, rowCount, positions } = layoutPositions(3);
  assert.equal(columnsPerRow, 3);
  assert.equal(rowCount, 1);
  assert.deepEqual(positions.map((p) => ({ row: p.row, col: p.column, off: p.rowOffsetUnits })), [
    { row: 0, col: 0, off: 0 },
    { row: 0, col: 1, off: 0 },
    { row: 0, col: 2, off: 0 },
  ]);
});

test('layoutPositions centers the trailing short row in a 5-asset pack', () => {
  // 5 items as [3, 2]: columnsPerRow = 3. Row 1 (2 items) gets a
  // half-cell offset so it sits centered beneath the 3-item row. The
  // old [4, 1] rendering parked the lone bottom item at column 0.
  const { columnsPerRow, rowCount, positions } = layoutPositions(5);
  assert.equal(columnsPerRow, 3);
  assert.equal(rowCount, 2);
  const row0 = positions.filter((p) => p.row === 0);
  const row1 = positions.filter((p) => p.row === 1);
  assert.equal(row0.length, 3);
  assert.equal(row1.length, 2);
  assert.ok(row0.every((p) => p.rowOffsetUnits === 0));
  assert.ok(row1.every((p) => p.rowOffsetUnits === 0.5));
});

test('layoutPositions leaves a full 4-asset row unoffset (no visual regression on 4 / 8 packs)', () => {
  for (const count of [4, 8]) {
    const { columnsPerRow, positions } = layoutPositions(count);
    assert.equal(columnsPerRow, 4);
    assert.ok(positions.every((p) => p.rowOffsetUnits === 0),
      `expected no offset for a balanced ${count}-pack layout`);
  }
});

test('layoutPositions centers a single-asset pack in the middle of the grid', () => {
  // A 1-asset pack with columnsPerRow=1 means the row has one cell
  // spanning the whole grid — no offset needed, and the asset
  // centers inside the cell via the existing cellWidth/2 math.
  const { columnsPerRow, positions } = layoutPositions(1);
  assert.equal(columnsPerRow, 1);
  assert.deepEqual(positions, [{ row: 0, column: 0, rowOffsetUnits: 0 }]);
});
