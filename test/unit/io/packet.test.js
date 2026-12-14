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
});
