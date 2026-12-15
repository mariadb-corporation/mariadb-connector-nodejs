//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

const { assert } = require('chai');
const Parser = require('../../../lib/cmd/parser');

// Parameters are displayed in the error built when the server rejects a statement, while its response is read.
// A parameter can be any value, an object of a JSON document for example: displaying it must never throw.
describe('parameters display in error message', () => {
  const display = (param) => Parser.logParam('', param);
  const UNPRINTABLE = '<unprintable parameter>';

  it('usual values', () => {
    assert.equal(display(null), 'null');
    assert.equal(display(undefined), 'undefined');
    assert.equal(display(1), '1');
    assert.equal(display(10n), '10');
    assert.equal(display(true), 'true');
    assert.equal(display('a'), "'a'");
    assert.equal(display(Buffer.from([1, 2])), '0x0102');
    assert.equal(display({ a: 1 }), '{"a":1}');
    assert.equal(display([1, 'a']), '1,a');
  });

  const cases = [
    ['array holding an object with a toString field', JSON.parse('[1,{"toString":"x"}]')],
    ['object with a null constructor field', JSON.parse('{"constructor":null}')],
    ['object with a constructor field named Date', JSON.parse('{"constructor":{"name":"Date"}}')],
    ['object with a constructor field of another name', JSON.parse('{"constructor":{"name":"Other"},"toString":1}')],
    ['object without prototype', Object.create(null)],
    ['object holding a BigInt', { a: 1n }],
    [
      'object whose toString throws',
      new (class Custom {
        toString() {
          throw new Error('toString failure');
        }
      })()
    ]
  ];

  for (const [name, value] of cases) {
    it(`${name} does not throw`, () => {
      assert.equal(display(value), UNPRINTABLE);
      assert.equal(
        Parser.logParameters({ debugLen: 256 }, 'sql - parameters:', [1, value]),
        `sql - parameters:[1,${UNPRINTABLE}]`
      );
    });
  }

  it('circular object does not throw', () => {
    const circular = {};
    circular.self = circular;
    assert.equal(display(circular), UNPRINTABLE);
  });
});
