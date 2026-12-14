//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { assert, describe, test, beforeAll, afterAll } from 'vitest';

import Packet from '../../../lib/io/packet.js';

describe.concurrent('packet', () => {
  const head = Buffer.from([0xaa, 0xbb, 0xcc, 0x33]);
  const buf = Buffer.from([0xf0, 0x9f, 0xa4, 0x98, 0xf0, 0x9f, 0x92, 0xaa]); // 🤘💪
  const longbuf = Buffer.from([
    0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x10
  ]);

  test('skipping integer', () => {
    let packet = new Packet().update(Buffer.allocUnsafe(1000), 0, 1000);
    packet.buf[0] = 0;
    packet.buf[1] = 10;
    packet.buf[12] = -5;
    packet.buf[13] = 252;
    packet.buf[14] = 1;
    packet.buf[15] = 1;
    packet.buf[273] = 253;
    packet.buf[274] = 1;
    packet.buf[275] = 1;
    packet.buf[276] = 0;
    packet.skipLengthCodedNumber();
    packet.skipLengthCodedNumber();
    packet.skipLengthCodedNumber();
    packet.skipLengthCodedNumber();
    packet.skipLengthCodedNumber();

    assert.equal(packet.pos, 534);
  });

  test('integer of the text protocol read as BigInt', () => {
    // digits are read by groups of 15
    const values = [
      '',
      '0',
      '7',
      '-7',
      '123456789012345',
      '-123456789012345',
      '1234567890123456',
      '9007199254740993',
      '-9223372036854775808',
      '9223372036854775807',
      '18446744073709551615',
      '10000000000000000000',
      '99999999999999999999',
      // ZEROFILL
      '00000000000000000042',
      '000000000018446744073709551615',
      '0'.repeat(45),
      '123456789012345678901234567890123456789012345678'
    ];
    for (const value of values) {
      const data = Buffer.from(`ab${value}cd`);
      const packet = new Packet().update(data, 2, data.length);
      assert.strictEqual(packet.readBigIntFromLen(value.length), BigInt(value), value);
      assert.equal(packet.pos, 2 + value.length, value);

      // with its length, as a field of a row
      const row = Buffer.concat([Buffer.from([value.length]), Buffer.from(value), Buffer.from([0xfb])]);
      const rowPacket = new Packet().update(row, 0, row.length);
      assert.strictEqual(rowPacket.readBigIntLengthEncoded(), BigInt(value), value);
      assert.isNull(rowPacket.readBigIntLengthEncoded());
    }
  });
  // binary protocol: date and time values asked as strings (option dateStrings, TIME columns)
  const binaryDateTime = (len, year, month, day, hour, min, sec, microSec) => {
    const data = Buffer.alloc(12);
    data[0] = len;
    data.writeInt16LE(year, 1);
    data[3] = month;
    data[4] = day;
    data[5] = hour;
    data[6] = min;
    data[7] = sec;
    data.writeUInt32LE(microSec, 8);
    return new Packet().update(data, 0, 1 + len);
  };

  test('binary DATETIME as string', () => {
    const cases = [
      [[7, 2026, 12, 14, 16, 5, 9, 0], undefined, '2026-12-14 16:05:09'],
      [[7, 2026, 12, 14, 16, 5, 9, 0], 0, '2026-12-14 16:05:09'],
      [[7, 2026, 1, 2, 3, 4, 5, 0], 0, '2026-01-02 03:04:05'],
      [[7, 999, 10, 20, 23, 59, 59, 0], 0, '0999-10-20 23:59:59'],
      [[7, 5, 1, 1, 0, 0, 0, 0], 0, '0005-01-01 00:00:00'],
      [[7, 9999, 12, 31, 23, 59, 59, 0], 0, '9999-12-31 23:59:59'],
      [[4, 2026, 12, 14, 0, 0, 0, 0], 0, '2026-12-14 00:00:00'],
      // fractional part has the number of digits of the column
      [[11, 2026, 12, 14, 16, 5, 9, 123456], 6, '2026-12-14 16:05:09.123456'],
      [[11, 2026, 12, 14, 16, 5, 9, 123000], 3, '2026-12-14 16:05:09.123'],
      [[11, 2026, 12, 14, 16, 5, 9, 7], 6, '2026-12-14 16:05:09.000007'],
      [[11, 2026, 12, 14, 16, 5, 9, 100000], 1, '2026-12-14 16:05:09.1'],
      [[11, 2026, 12, 14, 16, 5, 9, 50], undefined, '2026-12-14 16:05:09.000050'],
      [[7, 2026, 12, 14, 16, 5, 9, 0], 6, '2026-12-14 16:05:09.000000'],
      [[7, 2026, 12, 14, 16, 5, 9, 0], 3, '2026-12-14 16:05:09.000'],
      [[7, 2026, 12, 14, 16, 5, 9, 0], 1, '2026-12-14 16:05:09.0'],
      [[7, 2026, 12, 14, 16, 5, 9, 0], 31, '2026-12-14 16:05:09.000000'],
      // zero date
      [[0, 0, 0, 0, 0, 0, 0, 0], 0, '0000-00-00 00:00:00'],
      [[0, 0, 0, 0, 0, 0, 0, 0], 3, '0000-00-00 00:00:00.000'],
      [[11, 0, 0, 0, 0, 0, 0, 0], 6, '0000-00-00 00:00:00.000000']
    ];
    for (const [fields, scale, expected] of cases) {
      const packet = binaryDateTime(...fields);
      assert.equal(packet.readBinaryDateTimeAsString(scale), expected, `${fields} scale ${scale}`);
      assert.equal(packet.pos, 1 + fields[0]);
    }
  });

  test('binary DATE as string', () => {
    const opts = { dateStrings: true };
    assert.equal(binaryDateTime(4, 2026, 12, 14, 0, 0, 0, 0).readBinaryDate(opts), '2026-12-14');
    assert.equal(binaryDateTime(4, 2026, 1, 2, 0, 0, 0, 0).readBinaryDate(opts), '2026-01-02');
    assert.equal(binaryDateTime(4, 45, 9, 30, 0, 0, 0, 0).readBinaryDate(opts), '0045-09-30');
    assert.equal(binaryDateTime(4, 9999, 10, 10, 0, 0, 0, 0).readBinaryDate(opts), '9999-10-10');
    assert.equal(binaryDateTime(0, 0, 0, 0, 0, 0, 0, 0).readBinaryDate(opts), '0000-00-00');
  });

  test('binary TIME', () => {
    const time = (len, negative, days, hour, min, sec, microSec) => {
      const data = Buffer.alloc(13);
      data[0] = len;
      data[1] = negative ? 1 : 0;
      data.writeUInt32LE(days, 2);
      data[6] = hour;
      data[7] = min;
      data[8] = sec;
      data.writeUInt32LE(microSec, 9);
      return new Packet().update(data, 0, 1 + len).readBinaryTime();
    };
    assert.equal(time(0, false, 0, 0, 0, 0, 0), '00:00:00');
    assert.equal(time(8, false, 0, 1, 2, 3, 0), '01:02:03');
    assert.equal(time(8, false, 0, 23, 59, 59, 0), '23:59:59');
    assert.equal(time(8, true, 0, 10, 0, 9, 0), '-10:00:09');
    // days are added to the hours, that can then have 3 digits
    assert.equal(time(8, false, 1, 0, 0, 0, 0), '24:00:00');
    assert.equal(time(8, false, 4, 4, 5, 6, 0), '100:05:06');
    assert.equal(time(8, true, 34, 22, 59, 59, 0), '-838:59:59');
    assert.equal(time(12, false, 0, 1, 2, 3, 123456), '01:02:03.123456');
    assert.equal(time(12, false, 0, 1, 2, 3, 120), '01:02:03.000120');
    assert.equal(time(12, true, 0, 1, 2, 3, 500000), '-01:02:03.500000');
  });
});
