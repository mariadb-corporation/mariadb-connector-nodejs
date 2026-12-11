//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { assert, describe, test } from 'vitest';

import TextEncoder from '../../../../lib/cmd/encoder/text-encoder.js';

// A Date parameter of the text protocol is a datetime literal: the year must have 4 digits, since the server
// reads a 2 digits year as 19xx or 20xx ('50-3-4' is 2050-03-04), when the binary protocol sends the year 50.
describe.concurrent('text encoder Date', () => {
  // setFullYear, since the Date constructor and Date.UTC() read a year from 0 to 99 as 19xx
  const utc = (year, ms) => {
    const date = new Date(Date.UTC(2000, 2, 4, 5, 6, 7, ms));
    date.setUTCFullYear(year);
    return date;
  };
  const local = (year, ms) => {
    const date = new Date(2000, 2, 4, 5, 6, 7, ms);
    date.setFullYear(year);
    return date;
  };

  const expected = [
    [0, '0000'],
    [5, '0005'],
    [50, '0050'],
    [99, '0099'],
    [100, '0100'],
    [999, '0999'],
    [1000, '1000'],
    [2024, '2024'],
    [9999, '9999']
  ];

  test('UTC date', () => {
    for (const [year, str] of expected) {
      assert.equal(TextEncoder.getUtcDate(utc(year, 0)), `'${str}-3-4 5:6:7'`);
      assert.equal(TextEncoder.getUtcDate(utc(year, 8)), `'${str}-3-4 5:6:7.008'`);
      assert.equal(TextEncoder.getFixedFormatUtcDate(utc(year, 80)), `'${str}-03-04 05:06:07.080'`);
    }
  });

  test('local date', () => {
    for (const [year, str] of expected) {
      assert.equal(TextEncoder.getLocalDate(local(year, 0)), `'${str}-3-4 5:6:7'`);
      assert.equal(TextEncoder.getLocalDate(local(year, 890)), `'${str}-3-4 5:6:7.890'`);
      assert.equal(TextEncoder.getFixedFormatDate(local(year, 80)), `'${str}-03-04 05:06:07.080'`);
    }
  });
});
