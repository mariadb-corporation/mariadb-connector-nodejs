//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { assert, describe, test } from 'vitest';
import EventEmitter from 'node:events';
import BatchBulk from '../../../lib/cmd/batch-bulk.js';
import Connection from '../../../lib/connection.js';
import { pushAll } from '../../../lib/misc/utils.js';

// The rows of each result-set of a batch are gathered in one array.
// They were appended with push(...rows): each row is then an argument of the call, and a result-set of more than
// about 125 000 rows ended with 'RangeError: Maximum call stack size exceeded'.
describe('batch with big result-sets', () => {
  // more rows than the number of arguments a call can have
  const ROWS = 200000;
  const resultSet = (from) => {
    const rows = new Array(ROWS);
    for (let i = 0; i < ROWS; i++) rows[i] = { id: from + i };
    return rows;
  };
  const assertAllRows = (rows, resultSetNb) => {
    assert.equal(rows.length, ROWS * resultSetNb);
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].id !== i) assert.fail(`row ${i} has id ${rows[i].id}`);
    }
  };

  test('pushAll', () => {
    const dest = [-1];
    pushAll(dest, resultSet(0));
    pushAll(dest, []);
    assert.equal(dest.length, ROWS + 1);
    // small arrays
    pushAll(dest, [{ id: ROWS }, { id: ROWS + 1 }]);
    pushAll(dest, [{ id: ROWS + 2 }]);
    assert.deepEqual(dest.splice(ROWS + 1), [{ id: ROWS }, { id: ROWS + 1 }, { id: ROWS + 2 }]);
    assert.equal(dest.length, ROWS + 1);
    assert.equal(dest[0], -1);
    assertAllRows(dest.slice(1), 1);
  });

  describe('bulk', () => {
    const columns = [{ name: 'id' }];
    const unitResult = [{ Id: 1, Affected_rows: 1 }];

    const rowResults = (cmdOpts, useUnitResult, rows) =>
      new Promise((resolve, reject) => {
        const opts = Object.assign(new EventEmitter(), { logger: {}, metaEnumerable: false }, cmdOpts);
        const bulk = new BatchBulk(resolve, reject, opts, { id: 1, parameterCount: 1, columns }, { sql: '', opts: {} });
        bulk.useUnitResult = useUnitResult;
        bulk._rows = rows;
        bulk._columns = columns;
        bulk.processRowResults();
      });

    test('result-sets', async () => {
      const res = await rowResults({}, false, [resultSet(0), resultSet(ROWS), resultSet(2 * ROWS)]);
      assertAllRows(res, 3);
      assert.strictEqual(res.meta, columns);
    });

    test('result-sets with metaAsArray', async () => {
      const res = await rowResults({ metaAsArray: true }, false, [resultSet(0), resultSet(ROWS)]);
      assertAllRows(res[0], 2);
      assert.strictEqual(res[1], columns);
    });

    test('result-sets followed by their unit results', async () => {
      const res = await rowResults({}, true, [resultSet(0), unitResult, resultSet(ROWS), unitResult]);
      assertAllRows(res, 2);
      assert.strictEqual(res.meta, columns);
    });

    test('result-sets followed by their unit results with metaAsArray', async () => {
      const res = await rowResults({ metaAsArray: true }, true, [
        resultSet(0),
        unitResult,
        resultSet(ROWS),
        unitResult
      ]);
      assertAllRows(res[0], 2);
      assert.strictEqual(res[1], columns);
    });
  });

  test('without bulk, with metaAsArray', () => {
    const meta = [{ name: 'id' }];
    let res;
    Connection.prototype.processBatchResults.call(
      null,
      [
        [resultSet(0), meta],
        [resultSet(ROWS), meta]
      ],
      { metaAsArray: true },
      {},
      (val) => (res = val)
    );
    assertAllRows(res[0], 2);
    assert.strictEqual(res[1], meta);
  });
});
