//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { assert, describe, test } from 'vitest';
import EventEmitter from 'node:events';
import BatchBulk from '../../../lib/cmd/batch-bulk.js';
import PacketOutputStream from '../../../lib/io/packet-output-stream.js';
import Collations from '../../../lib/const/collations.js';
import * as FieldType from '../../../lib/const/field-type.js';
import * as Capabilities from '../../../lib/const/capabilities.js';

// A COM_STMT_BULK_EXECUTE packet has the type of each parameter in its header, then the rows.
// A value is written according to the type of its column in that header, without searching its type again:
// what is sent must still be the binary format of that type, for every kind of value.
describe('batch bulk values encoding', () => {
  const STMT_ID = 7;

  // packets sent for those rows, without their 4 bytes header
  const send = (values, utcDates = false) => {
    const opts = Object.assign(new EventEmitter(), {
      collation: Collations.fromCharset('utf8mb4'),
      debug: false,
      maxAllowedPacket: 16777216,
      logger: {},
      utcDates
    });
    const info = { threadId: 0, status: 0, clientCapabilities: Capabilities.BULK_UNIT_RESULTS };
    const out = new PacketOutputStream(opts, info);
    const packets = [];
    out.setStream({ writeBuf: (buf) => packets.push(Buffer.from(buf.subarray(4))), flush: () => {} });

    const prepare = { id: STMT_ID, parameterCount: values[0].length };
    const bulk = new BatchBulk(
      () => {},
      () => {},
      opts,
      prepare,
      { sql: 'INSERT INTO t VALUES (?)', opts: {}, values }
    );
    bulk.values = values;
    bulk.sendComStmtBulkExecute(out, opts, info);
    return packets;
  };

  const header = (...types) => {
    const buf = Buffer.alloc(7 + 2 * types.length);
    buf[0] = 0xfa;
    buf.writeInt32LE(STMT_ID, 1);
    buf.writeInt16LE(192, 5); // types are sent + unit results
    types.forEach((type, i) => buf.writeInt16LE(type, 7 + 2 * i));
    return buf;
  };

  const lengthEncoded = (data) => {
    assert.isBelow(data.length, 0xfb);
    return Buffer.concat([Buffer.from([data.length]), data]);
  };
  const int32 = (val) => {
    const buf = Buffer.alloc(4);
    buf.writeInt32LE(val);
    return buf;
  };
  const int64 = (val) => {
    const buf = Buffer.alloc(8);
    buf.writeBigInt64LE(val);
    return buf;
  };
  const double = (val) => {
    const buf = Buffer.alloc(8);
    buf.writeDoubleLE(val);
    return buf;
  };
  const date = (year, mon, day, hour, min, sec, ms) => {
    const buf = Buffer.alloc(ms === 0 ? 8 : 12);
    buf[0] = buf.length - 1;
    buf.writeInt16LE(year, 1);
    buf[3] = mon;
    buf[4] = day;
    buf[5] = hour;
    buf[6] = min;
    buf[7] = sec;
    if (ms !== 0) buf.writeInt32LE(ms * 1000, 8);
    return buf;
  };
  // WKB of a point, after its SRID
  const point = (x, y) => {
    const buf = Buffer.alloc(25);
    buf[4] = 0x01;
    buf.writeInt32LE(1, 5);
    buf.writeDoubleLE(x, 9);
    buf.writeDoubleLE(y, 17);
    return buf;
  };

  const VALUE = Buffer.from([0x00]);
  const NULL = Buffer.from([0x01]);
  const withMs = new Date(2026, 4, 17, 13, 24, 35, 678);
  const withoutMs = new Date(2026, 4, 17, 13, 24, 35);
  const utc = new Date(Date.UTC(2026, 4, 17, 13, 24, 35, 678));

  const cases = [
    ['true', true, FieldType.TINY, Buffer.from([0x01])],
    ['false', false, FieldType.TINY, Buffer.from([0x00])],
    ['integer', -123456, FieldType.INT, int32(-123456)],
    ['smallest integer', -2147483648, FieldType.INT, int32(-2147483648)],
    ['integer over 4 bytes', 2147483647, FieldType.DOUBLE, double(2147483647)],
    ['double', 1.5, FieldType.DOUBLE, double(1.5)],
    ['bigint', -5n, FieldType.BIGINT, int64(-5n)],
    ['biggest signed bigint', 2n ** 63n - 1n, FieldType.BIGINT, int64(2n ** 63n - 1n)],
    ['unsigned bigint', 2n ** 63n, FieldType.NEWDECIMAL, lengthEncoded(Buffer.from('9223372036854775808'))],
    ['string', 'aé中😀', FieldType.VAR_STRING, lengthEncoded(Buffer.from('aé中😀'))],
    ['empty string', '', FieldType.VAR_STRING, Buffer.from([0x00])],
    ['Date with milliseconds', withMs, FieldType.DATETIME, date(2026, 5, 17, 13, 24, 35, 678)],
    ['Date without milliseconds', withoutMs, FieldType.DATETIME, date(2026, 5, 17, 13, 24, 35, 0)],
    ['Buffer', Buffer.from([1, 2, 3]), FieldType.BLOB, lengthEncoded(Buffer.from([1, 2, 3]))],
    ['Uint8Array', new Uint8Array([4, 5]), FieldType.BLOB, lengthEncoded(Buffer.from([4, 5]))],
    ['GeoJSON', { type: 'Point', coordinates: [1.5, -2] }, FieldType.BLOB, lengthEncoded(point(1.5, -2))],
    ['toSqlString object', { toSqlString: () => 'abc' }, FieldType.VAR_STRING, lengthEncoded(Buffer.from('abc'))],
    ['plain object', { a: 1, b: 'é' }, FieldType.VAR_STRING, lengthEncoded(Buffer.from('{"a":1,"b":"é"}'))],
    ['array', [1, 'a'], FieldType.VAR_STRING, lengthEncoded(Buffer.from('[1,"a"]'))]
  ];

  for (const [name, value, type, data] of cases) {
    test(`${name} is sent in the format of its header type`, () => {
      const packets = send([[value], [null], [value]]);
      assert.equal(packets.length, 1);
      const expected = Buffer.concat([header(type), VALUE, data, NULL, VALUE, data]);
      assert.isTrue(packets[0].equals(expected), `${packets[0].toString('hex')} != ${expected.toString('hex')}`);
    });
  }

  test('Date is sent as UTC with option utcDates', () => {
    const packets = send([[utc]], true);
    const expected = Buffer.concat([header(FieldType.DATETIME), VALUE, date(2026, 5, 17, 13, 24, 35, 678)]);
    assert.isTrue(packets[0].equals(expected));
  });

  test('GeoJSON that cannot be encoded is sent as null', () => {
    const packets = send([[{ type: 'Point', coordinates: [1, 2] }], [{ type: 'Point', coordinates: 'wrong' }]]);
    assert.equal(packets.length, 1);
    const expected = Buffer.concat([header(FieldType.BLOB), VALUE, lengthEncoded(point(1, 2)), NULL]);
    assert.isTrue(packets[0].equals(expected));
  });

  test('values of the same header type are sent in one packet, whatever their kind', () => {
    const packets = send([
      ['a', Buffer.from([1])],
      [{ b: 2 }, { type: 'Point', coordinates: [3, 4] }],
      [{ toSqlString: () => 'c' }, new Uint8Array([5])]
    ]);
    assert.equal(packets.length, 1);
    const expected = Buffer.concat([
      header(FieldType.VAR_STRING, FieldType.BLOB),
      ...[VALUE, lengthEncoded(Buffer.from('a')), VALUE, lengthEncoded(Buffer.from([1]))],
      ...[VALUE, lengthEncoded(Buffer.from('{"b":2}')), VALUE, lengthEncoded(point(3, 4))],
      ...[VALUE, lengthEncoded(Buffer.from('c')), VALUE, lengthEncoded(Buffer.from([5]))]
    ]);
    assert.isTrue(packets[0].equals(expected), packets[0].toString('hex'));
  });

  test('each column is written with its own type', () => {
    const row = [true, 5, 2.5, 7n, 2n ** 63n, 'str', withMs, Buffer.from([9]), null];
    const packets = send([row, row]);
    assert.equal(packets.length, 1);
    const data = Buffer.concat([
      ...[VALUE, Buffer.from([0x01])],
      ...[VALUE, int32(5)],
      ...[VALUE, double(2.5)],
      ...[VALUE, int64(7n)],
      ...[VALUE, lengthEncoded(Buffer.from('9223372036854775808'))],
      ...[VALUE, lengthEncoded(Buffer.from('str'))],
      ...[VALUE, date(2026, 5, 17, 13, 24, 35, 678)],
      ...[VALUE, lengthEncoded(Buffer.from([9]))],
      NULL
    ]);
    const types = [
      FieldType.TINY,
      FieldType.INT,
      FieldType.DOUBLE,
      FieldType.BIGINT,
      FieldType.NEWDECIMAL,
      FieldType.VAR_STRING,
      FieldType.DATETIME,
      FieldType.BLOB,
      FieldType.VAR_STRING
    ];
    assert.isTrue(packets[0].equals(Buffer.concat([header(...types), data, data])));
  });

  test('a value of another type starts a packet with a new header', () => {
    const packets = send([[1], [2], ['a'], ['b'], [1.5], [3]]);
    assert.equal(packets.length, 4);
    assert.isTrue(packets[0].equals(Buffer.concat([header(FieldType.INT), VALUE, int32(1), VALUE, int32(2)])));
    const strings = [VALUE, lengthEncoded(Buffer.from('a')), VALUE, lengthEncoded(Buffer.from('b'))];
    assert.isTrue(packets[1].equals(Buffer.concat([header(FieldType.VAR_STRING), ...strings])));
    assert.isTrue(packets[2].equals(Buffer.concat([header(FieldType.DOUBLE), VALUE, double(1.5)])));
    assert.isTrue(packets[3].equals(Buffer.concat([header(FieldType.INT), VALUE, int32(3)])));
  });
});
