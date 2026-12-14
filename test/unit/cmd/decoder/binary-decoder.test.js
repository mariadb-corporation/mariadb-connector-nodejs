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

// DECIMAL without scale is sent as a string, with its length.
describe.concurrent('binary-decoder DECIMAL without scale', () => {
  const safe = ['0', '1', '-1', '123456789012345', '9007199254740991', '-9007199254740991'];
  const notSafe = ['9007199254740992', '-9007199254740992', '9007199254740993', '123456789012345678901234567890'];

  // a row with one column: null bitmap, then the length of the value and the value
  const decode = (opts, val) => {
    const data = val === null ? Buffer.from([0b100]) : Buffer.concat([Buffer.from([0, val.length]), Buffer.from(val)]);
    const packet = new Packet().update(data, 1, data.length);
    const errors = [];
    const throwUnexpectedError = (msg, fatal, info, sqlState, errno) => {
      errors.push({ msg, sqlState, errno });
      return errors;
    };
    const decoder = parser({ columnType: FieldType.NEWDECIMAL, scale: 0, signed: () => true }, opts);
    const res = decoder(packet, opts, throwUnexpectedError, 0, 0);
    assert.equal(packet.pos, data.length, `position for ${val}`);
    return res === errors ? errors[0] : res;
  };

  test('decimalAsNumber', () => {
    for (const val of [...safe, ...notSafe]) {
      assert.strictEqual(decode({ decimalAsNumber: true }, val), Number(val), val);
    }
    assert.isNull(decode({ decimalAsNumber: true }, null));
  });

  test('decimalAsNumber and checkNumberRange', () => {
    const opts = { decimalAsNumber: true, checkNumberRange: true };
    for (const val of safe) assert.strictEqual(decode(opts, val), Number(val), val);
    for (const val of notSafe) {
      const res = decode(opts, val);
      assert.equal(res.errno, Errors.client.ER_PARSING_PRECISION, val);
      assert.equal(res.sqlState, '42000');
      assert.equal(res.msg, `value ${val} can't safely be converted to number`);
    }
  });

  test('supportBigNumbers', () => {
    for (const val of safe) assert.strictEqual(decode({ supportBigNumbers: true }, val), Number(val), val);
    for (const val of notSafe) assert.strictEqual(decode({ supportBigNumbers: true }, val), val, val);
  });

  test('supportBigNumbers and bigNumberStrings', () => {
    const opts = { supportBigNumbers: true, bigNumberStrings: true };
    for (const val of [...safe, ...notSafe]) assert.strictEqual(decode(opts, val), val, val);
  });

  test('decimalAsNumber, checkNumberRange and supportBigNumbers', () => {
    const opts = { decimalAsNumber: true, checkNumberRange: true, supportBigNumbers: true };
    for (const val of safe) assert.strictEqual(decode(opts, val), Number(val), val);
    for (const val of notSafe) assert.equal(decode(opts, val).errno, Errors.client.ER_PARSING_PRECISION, val);
  });

  test('string when no option', () => {
    for (const val of [...safe, ...notSafe]) assert.strictEqual(decode({}, val), val, val);
    for (const val of [...safe, ...notSafe]) assert.strictEqual(decode({ decimalAsNumber: false }, val), val, val);
  });
});

describe.concurrent('binary-decoder DECIMAL decoder selection', () => {
  const column = (scale) => ({ columnType: FieldType.NEWDECIMAL, scale, signed: () => true });
  const decode = (decoder, opts, val) => {
    const data = Buffer.concat([Buffer.from([0, val.length]), Buffer.from(val)]);
    return decoder(new Packet().update(data, 1, data.length), opts, () => assert.fail('no error expected'), 0, 0);
  };

  test('string decoder is selected once when value is not asked as a number', () => {
    for (const scale of [0, 2]) {
      const stringDecoder = parser(column(scale), { decimalAsNumber: false });
      // default options
      assert.strictEqual(parser(column(scale), {}), stringDecoder);
      assert.strictEqual(
        parser(column(scale), { decimalAsNumber: undefined, supportBigNumbers: false }),
        stringDecoder
      );
      // decimalAsNumber: false has priority over supportBigNumbers
      assert.strictEqual(parser(column(scale), { decimalAsNumber: false, supportBigNumbers: true }), stringDecoder);
      // asked as a number
      assert.notStrictEqual(parser(column(scale), { decimalAsNumber: true }), stringDecoder);
      assert.notStrictEqual(parser(column(scale), { supportBigNumbers: true }), stringDecoder);
    }
  });

  test('value according to the options', () => {
    for (const [scale, val] of [
      [0, '1234'],
      [2, '12.34']
    ]) {
      const col = column(scale);
      assert.strictEqual(decode(parser(col, {}), {}, val), val);
      for (const opts of [{ decimalAsNumber: true }, { supportBigNumbers: true }]) {
        assert.strictEqual(decode(parser(col, opts), opts, val), Number(val));
      }
      const strings = { supportBigNumbers: true, bigNumberStrings: true };
      assert.strictEqual(decode(parser(col, strings), strings, val), val);
    }
    // not a safe integer
    const big = '123456789012345678901234567890';
    const bigOpts = { supportBigNumbers: true };
    assert.strictEqual(decode(parser(column(0), bigOpts), bigOpts, big), big);
    assert.strictEqual(decode(parser(column(2), bigOpts), bigOpts, big + '.00'), big + '.00');
  });
});
