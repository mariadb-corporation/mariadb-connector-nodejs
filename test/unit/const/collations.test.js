//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import Collations from '../../../lib/const/collations.js';
import { assert, describe, test, beforeAll, afterAll } from 'vitest';

describe.concurrent('collations', () => {
  test('fromCharset wrong charset', () => {
    assert.strictEqual(Collations.fromCharset('unknown'), undefined);
  });

  test('fromCharset with the name of an Array or Object property', () => {
    // charsets are not searched in an Array or an Object, that would answer its own properties
    for (const name of ['constructor', 'length', 'push', 'toString', 'hasOwnProperty', '__proto__', 'valueOf']) {
      assert.isUndefined(Collations.fromCharset(name), name);
    }
  });

  test('fromCharset good charset', () => {
    assert.equal(Collations.fromCharset('utf8mb4').name, 'UTF8MB4_GENERAL_CI');
  });

  test('fromName wrong value', () => {
    assert.equal(Collations.fromName('unknown'), undefined);
  });

  test('fromName good value', () => {
    assert.equal(Collations.fromName('UTF8MB4_GENERAL_CI').name, 'UTF8MB4_GENERAL_CI');
  });

  test('fromIndex wrong index', () => {
    assert.isTrue(Collations.fromIndex(999999) === undefined);
  });

  test('fromIndex good index', () => {
    assert.equal(Collations.fromIndex(33).name, 'UTF8MB3_GENERAL_CI');
  });

  test('fromName utf8mb4 default value', () => {
    const collation = Collations.fromName('UCA1400_AI_CI');
    assert.isDefined(collation);
    assert.equal(collation.name, 'UCA1400_AI_CI');
    assert.equal(collation.maxLength, 4);
  });

  test('isUtf8', () => {
    assert.isTrue(Collations.fromCharset('utf8mb4').isUtf8());
    assert.isTrue(Collations.fromCharset('utf8mb3').isUtf8());
    assert.isTrue(Collations.fromName('UTF8MB4_UNICODE_CI').isUtf8());
    assert.isFalse(Collations.fromCharset('latin1').isUtf8());
    assert.isFalse(Collations.fromCharset('binary').isUtf8());
    assert.isFalse(Collations.fromName('BIG5_CHINESE_CI').isUtf8());
  });
});
