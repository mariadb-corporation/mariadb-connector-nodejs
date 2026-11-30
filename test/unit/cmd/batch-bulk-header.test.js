//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { assert, describe, test } from 'vitest';

import BatchBulk from '../../../lib/cmd/batch-bulk.js';
import * as FieldType from '../../../lib/const/field-type.js';

// The bulk-execute header builder (parameterHeaderFromValue) and the same-header checker
// (checkSameHeader) must agree on the field type of every parameter value. When they disagree,
// consecutive identical rows are seen as a type change, so each row flushes its own packet
// and the bulk execute degrades to one packet per row.

const newBulk = () =>
  new BatchBulk(
    () => {},
    () => {},
    {},
    {},
    { sql: 'INSERT INTO t VALUES (?)', opts: {} }
  );

const headerAndCheck = (value) => {
  const bulk = newBulk();
  const header = bulk.parameterHeaderFromValue([value], 1);
  return { header, same: bulk.checkSameHeader(header, [value], 1) };
};

describe('batch bulk BigInt parameter header consistency', () => {
  test('BigInt >= 2^63 header is accepted by the same-header checker', () => {
    const { header, same } = headerAndCheck(2n ** 63n);
    assert.equal(header[0], FieldType.NEWDECIMAL);
    assert.isTrue(same);
  });

  test('BigInt < 2^63 header is accepted by the same-header checker', () => {
    const { header, same } = headerAndCheck(2n ** 63n - 1n);
    assert.equal(header[0], FieldType.BIGINT);
    assert.isTrue(same);
  });

  test('checker still rejects a genuinely different type', () => {
    const bulk = newBulk();
    const bigIntHeader = bulk.parameterHeaderFromValue([2n ** 63n], 1);
    assert.isFalse(bulk.checkSameHeader(bigIntHeader, [42], 1));
  });
});

describe('batch bulk Date parameter header consistency', () => {
  test('Date header is accepted by the same-header checker', () => {
    const { header, same } = headerAndCheck(new Date('2026-01-02T03:04:05.678Z'));
    assert.equal(header[0], FieldType.DATETIME);
    assert.isTrue(same);
  });

  test('checker still rejects a Date against a different header type', () => {
    const bulk = newBulk();
    const stringHeader = bulk.parameterHeaderFromValue(['2026-01-02'], 1);
    assert.isFalse(bulk.checkSameHeader(stringHeader, [new Date()], 1));
  });
});

describe('batch bulk header consistency for every parameter type', () => {
  const samples = {
    boolean: true,
    'bigint < 2^63': 1n,
    'bigint >= 2^63': 2n ** 63n,
    integer: 1,
    double: 1.5,
    string: 'a',
    Date: new Date(),
    Buffer: Buffer.from('a'),
    GeoJSON: { type: 'Point', coordinates: [1, 2] },
    'toSqlString object': { toSqlString: () => 'a' },
    'plain object': { a: 1 }
  };

  for (const [name, value] of Object.entries(samples)) {
    test(`${name} header is accepted by the same-header checker`, () => {
      assert.isTrue(headerAndCheck(value).same);
    });
  }
});
