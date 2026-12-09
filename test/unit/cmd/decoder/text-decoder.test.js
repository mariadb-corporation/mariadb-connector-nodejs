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
