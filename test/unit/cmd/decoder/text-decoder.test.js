//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { assert, describe, test } from 'vitest';

import Packet from '../../../../lib/io/packet.js';
import PacketNodeEncoded from '../../../../lib/io/packet-node-encoded.js';
import * as FieldType from '../../../../lib/const/field-type.js';
import * as Errors from '../../../../lib/misc/errors.js';
import { parser } from '../../../../lib/cmd/decoder/text-decoder.js';

// Build a length-encoded numeric field: a 0xfd (3-byte length) prefix followed by `len` '9' bytes.
const numericField = (len) =>
  new Packet().update(
    Buffer.concat([Buffer.from([0xfd, len & 0xff, (len >> 8) & 0xff, (len >> 16) & 0xff]), Buffer.alloc(len, 0x39)]),
    0,
    len + 4
  );

describe.concurrent('text-decoder BigInt length cap', () => {
  // BIGINT decoded as Number/BigNumber goes through the O(n^2) accumulation path; the driver must
  // refuse an over-long server-sent value rather than burning CPU parsing it.
  const decoder = parser({ columnType: FieldType.BIGINT }, { bigIntAsNumber: true });

  test('rejects a numeric value longer than the cap instead of parsing it', () => {
    const packet = numericField(5000);
    const calls = [];
    const stub = (msg, fatal, info, sqlState, errno) => {
      calls.push({ msg, fatal, sqlState, errno });
      return new Error(msg);
    };

    const result = decoder(packet, { bigIntAsNumber: true }, stub);

    assert.equal(calls.length, 1, 'should have raised exactly one error');
    assert.equal(calls[0].errno, Errors.client.ER_PARSING_PRECISION);
    assert.equal(calls[0].sqlState, '42000');
    assert.isTrue(calls[0].msg.includes('exceeds maximum'), calls[0].msg);
    assert.instanceOf(result, Error);
    // the oversized field must still be consumed so the protocol stream stays in sync
    assert.equal(packet.pos, packet.end);
  });

  test('parses a value at the cap boundary without rejecting', () => {
    const packet = numericField(1024);
    let raised = false;
    decoder(packet, { bigIntAsNumber: true }, () => {
      raised = true;
      return new Error('unexpected');
    });
    assert.isFalse(raised, 'a 1024-char value is within the cap and must not be rejected');
    assert.equal(packet.pos, packet.end);
  });

  test('parses a normal BIGINT value', () => {
    const packet = new Packet().update(Buffer.from([3, 0x31, 0x32, 0x33]), 0, 4); // "123"
    const result = decoder(packet, { bigIntAsNumber: true }, () => {
      throw new Error('should not raise');
    });
    assert.equal(result, 123);
  });
});

describe.concurrent('text-decoder BigInt as number or string', () => {
  const field = (str) => {
    const buf = Buffer.from(str);
    return new Packet().update(Buffer.concat([Buffer.from([buf.length]), buf]), 0, buf.length + 1);
  };

  // what the options are documented to return, computed from the exact value
  const expected = (str, opts) => {
    const val = BigInt(str);
    const safe = Number.isSafeInteger(Number(val));
    if (opts.bigIntAsNumber && opts.checkNumberRange && !safe) return 'error';
    if (opts.supportBigNumbers && (opts.bigNumberStrings || !safe)) return val.toString();
    return Number(val);
  };

  const values = [
    '0',
    '-1',
    '123456789012345', // 15 digits
    '1234567890123456', // 16 digits, safe
    '-1234567890123456',
    '9007199254740991', // max safe integer
    '-9007199254740991',
    '9007199254740992', // first that is not safe
    '-9007199254740992',
    '9007199254740993', // not exact as a number
    '-9007199254740993',
    '9223372036854775807', // max signed
    '-9223372036854775808', // min signed
    '18446744073709551615', // max unsigned
    '10000000000000000000',
    // ZEROFILL
    '00000000000000000000',
    '00000000000000000123',
    '00009007199254740991',
    '00009007199254740993',
    '0000000001'
  ];
  const optionSets = [
    { bigIntAsNumber: true },
    { bigIntAsNumber: true, checkNumberRange: true },
    { supportBigNumbers: true },
    { supportBigNumbers: true, bigNumberStrings: true },
    { supportBigNumbers: true, bigIntAsNumber: true },
    { supportBigNumbers: true, bigIntAsNumber: true, checkNumberRange: true },
    { supportBigNumbers: true, bigNumberStrings: true, bigIntAsNumber: true }
  ];

  for (const opts of optionSets) {
    test(`options ${JSON.stringify(opts)}`, () => {
      const decoder = parser({ columnType: FieldType.BIGINT }, opts);
      for (const str of values) {
        const packet = field(str);
        const errors = [];
        const result = decoder(packet, opts, (msg, fatal, info, sqlState, errno) => {
          errors.push({ msg, errno });
          return 'error';
        });
        const exp = expected(str, opts);
        assert.strictEqual(result, exp, `value ${str}`);
        assert.equal(packet.pos, packet.end, `value ${str} must be consumed`);
        if (exp === 'error') {
          assert.equal(errors.length, 1);
          assert.equal(errors[0].errno, Errors.client.ER_PARSING_PRECISION);
          assert.equal(errors[0].msg, `value ${BigInt(str)} can't safely be converted to number`);
        } else {
          assert.equal(errors.length, 0, `value ${str}`);
        }
      }
    });
  }

  test('null value', () => {
    const packet = new Packet().update(Buffer.from([0xfb]), 0, 1);
    assert.isNull(parser({ columnType: FieldType.BIGINT }, { supportBigNumbers: true })(packet, {}, () => {}));
  });

  test('value at the length cap', () => {
    // 1024 digits: not a number anymore, still the exact value as a string
    const opts = { supportBigNumbers: true };
    const digits = '9'.repeat(1024);
    assert.strictEqual(
      parser({ columnType: FieldType.BIGINT }, opts)(numericField(1024), opts, () => {}),
      digits
    );
    const asNumber = { bigIntAsNumber: true };
    assert.strictEqual(
      parser({ columnType: FieldType.BIGINT }, asNumber)(numericField(1024), asNumber, () => {}),
      Infinity
    );
  });
});

describe.concurrent('text-decoder JSON', () => {
  const decoder = parser({ columnType: FieldType.JSON }, {});
  const field = (str) => {
    const buf = Buffer.from(str);
    return new PacketNodeEncoded('utf8').update(Buffer.concat([Buffer.from([buf.length]), buf]), 0, buf.length + 1);
  };

  test('reports an invalid JSON value instead of throwing', () => {
    // what JSON_ARRAYAGG() returns when its result is cut at group_concat_max_len
    const packet = field('[1,2,]');
    const calls = [];
    const stub = (msg, fatal, info, sqlState, errno) => {
      calls.push({ msg, fatal, sqlState, errno });
      return new Error(msg);
    };

    const result = decoder(packet, {}, stub);

    assert.equal(calls.length, 1, 'should have raised exactly one error');
    assert.equal(calls[0].errno, Errors.client.ER_PARSING_JSON);
    assert.equal(calls[0].sqlState, '22032');
    assert.isFalse(calls[0].fatal);
    assert.isTrue(calls[0].msg.startsWith('invalid JSON value: '), calls[0].msg);
    assert.instanceOf(result, Error);
    // the field is consumed, so that the following ones are read at their place
    assert.equal(packet.pos, packet.end);
  });

  test('parses a valid JSON value', () => {
    const result = decoder(field('{"id":2,"val":[1,2]}'), {}, () => {
      throw new Error('should not raise');
    });
    assert.deepEqual(result, { id: 2, val: [1, 2] });
  });

  test('parses a null value', () => {
    const packet = new PacketNodeEncoded('utf8').update(Buffer.from([0xfb]), 0, 1);
    const result = decoder(packet, {}, () => {
      throw new Error('should not raise');
    });
    assert.isNull(result);
  });
});

describe.concurrent('text-decoder DECIMAL decoder selection', () => {
  const column = (scale) => ({ columnType: FieldType.NEWDECIMAL, scale });
  const decode = (decoder, opts, val) => {
    const data = val === null ? Buffer.from([0xfb]) : Buffer.concat([Buffer.from([val.length]), Buffer.from(val)]);
    return decoder(new Packet().update(data, 0, data.length), opts, () => assert.fail('no error expected'));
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
      assert.isNull(decode(parser(col, {}), {}, null));
      for (const opts of [{ decimalAsNumber: true }, { supportBigNumbers: true }]) {
        assert.strictEqual(decode(parser(col, opts), opts, val), Number(val));
        assert.isNull(decode(parser(col, opts), opts, null));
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
