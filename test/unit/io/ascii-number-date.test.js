//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { assert, describe, test } from 'vitest';
import EventEmitter from 'node:events';
import PacketOutputStream from '../../../lib/io/packet-output-stream.js';
import TextEncoder from '../../../lib/cmd/encoder/text-encoder.js';
import Collations from '../../../lib/const/collations.js';

// Number and Date parameters of the text protocol are written directly as ASCII in the buffer when possible,
// without creating a string: what is sent must be the same as with the string.
describe('number and Date written as ASCII', () => {
  const makeOut = () => {
    const opts = Object.assign(new EventEmitter(), {
      collation: Collations.fromCharset('utf8mb4'),
      debug: false,
      maxAllowedPacket: 16777216
    });
    const out = new PacketOutputStream(opts, { threadId: 0, status: 0 });
    out.sent = [];
    out.setStream({ writeBuf: (buf) => out.sent.push(Buffer.from(buf.subarray(4))), flush: () => {} });
    return out;
  };

  // what is sent by `write`, after `before` bytes and followed by a marker
  const wire = (before, write) => {
    const out = makeOut();
    out.startPacket({ sequenceNo: -1, compressSequenceNo: -1 });
    out.writeBuffer(Buffer.alloc(before, 0x20), 0, before);
    write(out);
    out.writeInt8(0x7c);
    out.flush();
    return Buffer.concat(out.sent).toString('latin1').substring(before);
  };

  // positions in the 16K buffer: beginning, and around the end, where there is not enough space
  const positions = [0, 1, 5000, ...Array.from({ length: 45 }, (_, i) => 16384 - 4 - 35 + i)];

  const numbers = [
    ...[0, -0, 1, -1, 5, 9, 10, 11, 42, 99, 100, 101, 999, 1000, 1001, 9999, 10000, 99999, 100000, 999999, 1000000],
    ...[9999999, 10000000, 99999999, 100000000, 999999999, 1000000000, 1234567890, -1234567890],
    ...[2147483646, 2147483647, 2147483648, -2147483647, -2147483648, -2147483649, 4294967295, 4294967296],
    ...[Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 1e21, 1.5, -0.5, 0.1, 1e-7, NaN, Infinity, -Infinity]
  ];

  test('number', () => {
    for (const value of numbers) {
      assert.equal(
        wire(0, (out) => out.writeAsciiNumber(value)),
        `${value}|`
      );
    }
  });

  test('number at any position of the buffer', () => {
    for (const before of positions) {
      for (const value of [0, 7, -7, 12345, -2147483647, 2147483647, 1.5]) {
        assert.equal(
          wire(before, (out) => out.writeAsciiNumber(value)),
          `${value}|`,
          `value ${value} at position ${before}`
        );
      }
    }
  });

  test('every number of digits', () => {
    for (let value = 1; value < 2147483647; value = value * 3 + 1) {
      for (const val of [value, -value, value - 1, value + 1]) {
        assert.equal(
          wire(3, (out) => out.writeAsciiNumber(val)),
          `${val}|`
        );
      }
    }
  });

  const localDate = (year, month, day, hours, minutes, seconds, ms) => {
    // setFullYear, since the Date constructor reads a year from 0 to 99 as 19xx
    const date = new Date(2000, month - 1, day, hours, minutes, seconds, ms);
    date.setFullYear(year);
    return date;
  };
  const utcDate = (year, month, day, hours, minutes, seconds, ms) => {
    const date = new Date(Date.UTC(2000, month - 1, day, hours, minutes, seconds, ms));
    date.setUTCFullYear(year);
    return date;
  };

  const dates = [
    [[2026, 12, 31, 23, 59, 59, 999], "'2026-12-31 23:59:59.999'"],
    [[2026, 1, 1, 0, 0, 0, 0], "'2026-1-1 0:0:0'"],
    [[2026, 10, 10, 10, 10, 10, 10], "'2026-10-10 10:10:10.010'"],
    [[2026, 9, 9, 9, 9, 9, 9], "'2026-9-9 9:9:9.009'"],
    [[2026, 11, 20, 19, 30, 40, 100], "'2026-11-20 19:30:40.100'"],
    [[1999, 2, 28, 7, 8, 9, 0], "'1999-2-28 7:8:9'"],
    [[9999, 12, 31, 23, 59, 59, 0], "'9999-12-31 23:59:59'"],
    [[1000, 3, 4, 5, 6, 7, 80], "'1000-3-4 5:6:7.080'"],
    [[999, 3, 4, 5, 6, 7, 0], "'0999-3-4 5:6:7'"],
    [[50, 3, 4, 5, 6, 7, 8], "'0050-3-4 5:6:7.008'"],
    [[5, 3, 4, 5, 6, 7, 0], "'0005-3-4 5:6:7'"],
    [[0, 3, 4, 5, 6, 7, 0], "'0000-3-4 5:6:7'"]
  ];

  test('local Date', () => {
    for (const [fields, expected] of dates) {
      const date = localDate(...fields);
      assert.equal(
        wire(0, (out) => TextEncoder.writeLocalDate(out, date)),
        expected + '|'
      );
    }
  });

  test('UTC Date', () => {
    for (const [fields, expected] of dates) {
      const date = utcDate(...fields);
      assert.equal(
        wire(0, (out) => TextEncoder.writeUtcDate(out, date)),
        expected + '|'
      );
    }
  });

  test('Date at any position of the buffer', () => {
    const withMs = localDate(2026, 12, 31, 23, 59, 59, 999);
    const short = localDate(2026, 1, 2, 3, 4, 5, 0);
    for (const before of positions) {
      assert.equal(
        wire(before, (out) => TextEncoder.writeLocalDate(out, withMs)),
        "'2026-12-31 23:59:59.999'|",
        `position ${before}`
      );
      assert.equal(
        wire(before, (out) => TextEncoder.writeUtcDate(out, short)),
        TextEncoder.getUtcDate(short) + '|',
        `position ${before}`
      );
    }
  });

  test('Date that cannot be written directly is sent as before', () => {
    // year not on 4 digits, and invalid date
    const others = [
      localDate(-5, 3, 4, 5, 6, 7, 0),
      localDate(10000, 3, 4, 5, 6, 7, 8),
      new Date(8.64e15),
      new Date(NaN)
    ];
    for (const date of others) {
      assert.equal(
        wire(0, (out) => TextEncoder.writeLocalDate(out, date)),
        TextEncoder.getLocalDate(date) + '|'
      );
      assert.equal(
        wire(0, (out) => TextEncoder.writeUtcDate(out, date)),
        TextEncoder.getUtcDate(date) + '|'
      );
    }
  });

  test('every day and time of a year', () => {
    // 367 days, time changing with the day so that each field takes all its values
    for (let i = 0; i < 367 * 24; i += 5) {
      const date = new Date(2024, 0, 1, i, i % 60, (i * 7) % 60, i % 3 === 0 ? 0 : (i * 13) % 1000);
      assert.equal(
        wire(0, (out) => TextEncoder.writeLocalDate(out, date)),
        TextEncoder.getLocalDate(date) + '|'
      );
      assert.equal(
        wire(0, (out) => TextEncoder.writeUtcDate(out, date)),
        TextEncoder.getUtcDate(date) + '|'
      );
    }
  });
});
