//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { assert, describe, test } from 'vitest';

import Query from '../../../lib/cmd/query.js';
import ConnectionOptions from '../../../lib/config/connection-options.js';

// An empty array of values is the same as no values: the SQL must not be encoded then parsed for placeholders.
// Some callers always give an array.
describe.concurrent('query without parameter', () => {
  // packet writer that records what the command writes
  const send = (sql, values, connOpts) => {
    const calls = [];
    const out = {
      startPacket: () => {},
      writeInt8: () => {},
      flush: () => calls.push('flush'),
      noBackslashEscapes: () => false,
      writeString: (str) => calls.push(`string:${str}`),
      writeBuffer: (buf, off, len) => calls.push(`buffer:${buf.toString('utf8', off, off + len)}`),
      encodeString: (str) => {
        calls.push('parsed');
        return Buffer.from(str);
      }
    };
    let error = null;
    const cmd = new Query(
      () => {},
      (err) => (error = err),
      new ConnectionOptions(connOpts),
      { sql, values }
    );
    cmd.start(out, cmd.opts, {});
    return { calls, error: () => error };
  };

  test('no values', () => {
    assert.deepEqual(send('SELECT 1').calls, ['string:SELECT 1', 'flush']);
  });

  test('empty array of values', () => {
    assert.deepEqual(send('SELECT 1', []).calls, ['string:SELECT 1', 'flush']);
  });

  test('empty array of values, SQL with a question mark', () => {
    // SQL is not parsed to know if this is a placeholder: the server answers
    assert.deepEqual(send("SELECT 'a?'", []).calls, ["string:SELECT 'a?'", 'flush']);
    assert.deepEqual(send('SELECT ?', []).calls, ['string:SELECT ?', 'flush']);
  });

  test('empty array of values with named placeholders', () => {
    assert.deepEqual(send('SELECT 1', [], { namedPlaceholders: true }).calls, ['string:SELECT 1', 'flush']);
  });

  test('values without placeholder', () => {
    assert.deepEqual(send('SELECT 1', [1]).calls, ['parsed', 'buffer:SELECT 1', 'flush']);
  });
});
