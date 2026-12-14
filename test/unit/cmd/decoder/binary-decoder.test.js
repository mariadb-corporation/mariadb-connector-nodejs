//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { assert, describe, test } from 'vitest';

import Packet from '../../../../lib/io/packet.js';
import * as FieldType from '../../../../lib/const/field-type.js';
import * as Errors from '../../../../lib/misc/errors.js';
import { parser } from '../../../../lib/cmd/decoder/binary-decoder.js';

// BIGINT of the binary protocol is 8 bytes. With bigIntAsNumber or supportBigNumbers, a value that is a safe integer
// is read without BigInt: results must be the ones of the BigInt implementation, mostly around the limits.
describe.concurrent('binary-decoder BIGINT as number', () => {
  const P53 = 2n ** 53n;
  const signedValues = [
    0n,
    1n,
    -1n,
    255n,
    -256n,
    2n ** 31n - 1n,
    2n ** 31n,
    -(2n ** 31n),
    2n ** 32n - 1n,
    2n ** 32n,
    2n ** 32n + 1n,
    -(2n ** 32n) + 1n,
    -(2n ** 32n),
    -(2n ** 32n) - 1n,
    123456789012345n,
    -123456789012345n,
    P53 - 2n ** 32n,
    P53 - 2n,
    P53 - 1n, // biggest safe integer
    P53,
    P53 + 1n,
    P53 + 2n ** 32n,
    -P53 + 2n ** 32n,
    -P53 + 5n,
    -P53 + 1n, // smallest safe integer
    -P53,
    -P53 - 1n,
    -P53 - 2n ** 32n,
    2n ** 63n - 1n,
    -(2n ** 63n)
  ];
  const unsignedValues = [...signedValues.filter((val) => val >= 0n), 2n ** 63n, 2n ** 64n - 2n ** 32n, 2n ** 64n - 1n];

  // a row with one column: null bitmap, then the value
  const decode = (signed, opts, val) => {
    const data = Buffer.alloc(11, 0xee);
    data[0] = 0;
    if (val === null) {
      data[0] = 0b100;
    } else if (signed) {
      data.writeBigInt64LE(val, 1);
    } else {
      data.writeBigUInt64LE(val, 1);
    }
    const packet = new Packet().update(data, 1, data.length);
    const errors = [];
    const throwUnexpectedError = (msg, fatal, info, sqlState, errno) => {
      errors.push({ msg, sqlState, errno });
      return errors;
    };
    const decoder = parser({ columnType: FieldType.BIGINT, signed: () => signed }, opts);
    const res = decoder(packet, opts, throwUnexpectedError, 0, 0);
    // value is consumed, even when it is not safe
    assert.equal(packet.pos, val === null ? 1 : 9, `position for ${val}`);
    return res === errors ? errors[0] : res;
  };

  const isSafe = (val) => val > -P53 && val < P53;

  for (const signed of [true, false]) {
    const kind = signed ? 'signed' : 'unsigned';
    const values = signed ? signedValues : unsignedValues;

    test(`${kind}, bigIntAsNumber`, () => {
      for (const val of values) {
        const res = decode(signed, { bigIntAsNumber: true }, val);
        assert.strictEqual(res, Number(val), `${val}`);
      }
      assert.isNull(decode(signed, { bigIntAsNumber: true }, null));
    });

    test(`${kind}, bigIntAsNumber and checkNumberRange`, () => {
      for (const val of values) {
        const res = decode(signed, { bigIntAsNumber: true, checkNumberRange: true }, val);
        if (isSafe(val)) {
          assert.strictEqual(res, Number(val), `${val}`);
        } else {
          assert.equal(res.errno, Errors.client.ER_PARSING_PRECISION, `${val}`);
          assert.equal(res.sqlState, '42000');
          assert.equal(res.msg, `value ${val} can't safely be converted to number`);
        }
      }
    });

    test(`${kind}, supportBigNumbers`, () => {
      for (const val of values) {
        const res = decode(signed, { supportBigNumbers: true }, val);
        assert.strictEqual(res, isSafe(val) ? Number(val) : val.toString(), `${val}`);
      }
      assert.isNull(decode(signed, { supportBigNumbers: true }, null));
    });

    test(`${kind}, supportBigNumbers and bigNumberStrings`, () => {
      for (const val of values) {
        const res = decode(signed, { supportBigNumbers: true, bigNumberStrings: true }, val);
        assert.strictEqual(res, val.toString(), `${val}`);
      }
    });

    test(`${kind}, BigInt when no option`, () => {
      for (const val of values) assert.strictEqual(decode(signed, {}, val), val);
    });
  }
});
