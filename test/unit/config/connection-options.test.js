//  SPDX-License-Identifier: LGPL-2.1-or-later
//  Copyright (c) 2015-2026 MariaDB plc

'use strict';

import { assert, describe, test, beforeAll, afterAll } from 'vitest';
import ConnOptions from '../../../lib/config/connection-options.js';

describe.concurrent('test connection options', () => {
  test('charset option', () => {
    let opt = new ConnOptions();
    assert.equal(opt.collation, null);

    opt = new ConnOptions({ collation: 'utf8mb4_esperanto_ci' });
    assert.equal(opt.collation.name, 'UTF8MB4_ESPERANTO_CI');

    //for compatibility, but will be removed in the future
    opt = new ConnOptions({ charset: 'utf8mb4_esperanto_ci' });
    assert.equal(opt.collation.name, 'UTF8MB4_ESPERANTO_CI');

    opt = new ConnOptions({ charset: 'utf8' });
    assert.equal(opt.collation.name, 'UTF8MB3_GENERAL_CI');

    opt = new ConnOptions({ charset: 'utf8mb4' });
    //yes standard default to UTF8MB4_GENERAL_CI, not UTF8MB4_UNICODE_CI
    assert.equal(opt.collation.name, 'UTF8MB4_GENERAL_CI');
  });

  test('charset and collation options', () => {
    // collation is the one asked, and not the default collation of the charset
    let opt = new ConnOptions({ charset: 'utf8mb4', collation: 'utf8mb4_unicode_ci' });
    assert.equal(opt.collation.name, 'UTF8MB4_UNICODE_CI');
    assert.equal(opt.collation.index, 224);

    opt = new ConnOptions({ charset: 'latin1', collation: 'LATIN1_BIN' });
    assert.equal(opt.collation.name, 'LATIN1_BIN');

    // a collation name that exists for several charsets: the one of the charset
    opt = new ConnOptions({ charset: 'utf8mb4', collation: 'UCA1400_AI_CI' });
    assert.equal(opt.collation.name, 'UCA1400_AI_CI');
    assert.equal(opt.collation.charset, 'utf8');
    assert.equal(opt.collation.maxLength, 4);
    const utf8mb4Index = opt.collation.index;

    opt = new ConnOptions({ charset: 'utf8mb3', collation: 'UCA1400_AI_CI' });
    assert.equal(opt.collation.name, 'UCA1400_AI_CI');
    assert.equal(opt.collation.maxLength, 3);
    assert.notEqual(opt.collation.index, utf8mb4Index);

    // collation of another charset
    assert.throws(
      () => new ConnOptions({ charset: 'utf8mb4', collation: 'LATIN1_BIN' }),
      RangeError,
      "Unknown collation 'LATIN1_BIN' with charset 'utf8mb4'"
    );
  });

  test('permitLocalInfile/pipelining combination ', () => {
    let opt = new ConnOptions();
    assert.isFalse(opt.permitLocalInfile);
    assert.isTrue(opt.pipelining);

    opt = new ConnOptions({ permitLocalInfile: false });
    assert.isFalse(opt.permitLocalInfile);
    assert.isTrue(opt.pipelining);

    opt = new ConnOptions({ permitLocalInfile: true });
    assert.isTrue(opt.permitLocalInfile);
    assert.isFalse(opt.pipelining);

    opt = new ConnOptions({ pipelining: false, permitLocalInfile: true });
    assert.isTrue(opt.permitLocalInfile);
    assert.isFalse(opt.pipelining);

    try {
      new ConnOptions({ pipelining: true, permitLocalInfile: true });
      throw new Error('Must have thrown error');
    } catch (e) {
      assert.isTrue(
        e.message.includes(
          'enabling options `permitLocalInfile` ' + 'and `pipelining` is not possible, options are incompatible.'
        )
      );
    }
  });

  test('unknown collation', () => {
    try {
      new ConnOptions({ collation: 'not_existing_collation' });
      throw new Error('Must have thrown error');
    } catch (e) {
      assert.isTrue(e.message.includes("Unknown collation 'not_existing_collation'"));
    }
  });

  test('wrong format', () => {
    try {
      new ConnOptions('mariasdb://root:pass@example.com:3307/db?metaAsArray=false&ssl=true&dateStrings=true');
    } catch (e) {
      e.message.includes('error parsing connection string');
    }
  });

  test('with options', () => {
    const result = new ConnOptions(
      'mariadb://root:pass@example.com:3307/db?metaAsArray=false&ssl=true&dateStrings=true&charsetNumber=200'
    );
    assert.equal(result.database, 'db');
    assert.equal(result.host, 'example.com');
    assert.equal(result.metaAsArray, false);
    assert.equal(result.password, 'pass');
    assert.equal(result.dateStrings, true);
    assert.equal(result.port, 3307);
    assert.equal(result.ssl, true);
    assert.equal(result.user, 'root');
    assert.equal(result.collation.index, 200);
  });

  test('URL decoding test', () => {
    const result = new ConnOptions(
      'mariadb://root%C3%A5:p%40ssword@example.com:3307/%D1%88db?connectAttributes=%7B"par1":"bouh","par2":"bla"%7D'
    );
    assert.equal(result.database, 'шdb');
    assert.equal(result.host, 'example.com');
    assert.equal(result.password, 'p@ssword');
    assert.equal(result.keepAliveDelay, undefined);
    assert.equal(result.port, 3307);
    assert.equal(result.user, 'rootå');
    assert.deepEqual(result.connectAttributes, { par1: 'bouh', par2: 'bla' });
  });

  test('unknown option', () => {
    const result = new ConnOptions(
      'mariadb://root:pass@example.com:3307/db?wrongOption=false&ssl=true&dateStrings=true'
    );
    assert.equal(result.database, 'db');
    assert.equal(result.host, 'example.com');
    assert.equal(result.wrongOption, undefined);
    assert.equal(result.password, 'pass');
    assert.equal(result.dateStrings, true);
    assert.equal(result.port, 3307);
    assert.equal(result.ssl, true);
    assert.equal(result.user, 'root');
  });

  test('undefined maxAllowedPacket value', () => {
    new ConnOptions({ maxAllowedPacket: undefined });
  });

  test('wrong maxAllowedPacket value', () => {
    try {
      new ConnOptions({ maxAllowedPacket: 'abc' });
      throw new Error('must have thrown exception');
    } catch (e) {
      assert.isTrue(e.message.includes("maxAllowedPacket must be an integer. was 'abc'"));
    }
  });

  test('wrong collation value', () => {
    try {
      new ConnOptions({ collation: 'wrongcollation' });
      throw new Error('must have thrown exception');
    } catch (e) {
      assert.isTrue(e.message.includes("Unknown collation 'wrongcollation'"));
    }
  });

  test('wrong value is skipped charsetNumber', () => {
    const result = new ConnOptions(
      'mariadb://root:pass@example.com:3307/db?wrongOption=false&ssl=true&dateStrings=true&charsetNumber=aaa'
    );
    assert.equal(result.database, 'db');
    assert.isUndefined(result.charsetNumber);
  });

  describe.concurrent('parsing', () => {
    test('error', () => {
      try {
        ConnOptions.parse('mariadb://localhost/');
        throw new Error('must have thrown error !');
      } catch (e) {
        assert.isTrue(e.message.includes('error parsing connection string'));
      }
    });

    test('minimum', () => {
      const result = ConnOptions.parse('mariadb://localhost/db');
      assert.deepEqual(result, {
        user: undefined,
        password: undefined,
        host: 'localhost',
        port: undefined,
        database: 'db'
      });
    });

    test('minimum constructor', () => {
      const result = new ConnOptions('mariadb://localhost/db');
      assert.equal(result.port, 3306);
    });

    test('simple', () => {
      const result = ConnOptions.parse('mariadb://localhost:3307/db');
      assert.deepEqual(result, {
        user: undefined,
        password: undefined,
        host: 'localhost',
        port: 3307,
        database: 'db'
      });
    });

    test('simple with user/pwd', () => {
      const result = ConnOptions.parse('mariadb://root:pass@localhost:3307/db');
      assert.deepEqual(result, {
        user: 'root',
        password: 'pass',
        host: 'localhost',
        port: 3307,
        database: 'db'
      });
    });

    test('single option', () => {
      const result = ConnOptions.parse('mariadb://root:pass@localhost:3307/db?metaAsArray=false');
      assert.deepEqual(result, {
        database: 'db',
        host: 'localhost',
        metaAsArray: false,
        password: 'pass',
        port: 3307,
        user: 'root'
      });
    });

    test('option with a name of one character', () => {
      const result = ConnOptions.parse('mariadb://root:pass@localhost:3307/db?a=1&metaAsArray=false');
      assert.deepEqual(result, {
        a: '1',
        database: 'db',
        host: 'localhost',
        metaAsArray: false,
        password: 'pass',
        port: 3307,
        user: 'root'
      });
    });

    test('entries without name or without value are not options', () => {
      const expected = {
        database: 'db',
        host: 'localhost',
        metaAsArray: false,
        password: 'pass',
        port: 3307,
        user: 'root'
      };
      // no '=': was set as value of an option named ''
      assert.deepEqual(ConnOptions.parse('mariadb://root:pass@localhost:3307/db?ssl&metaAsArray=false'), expected);
      // no name
      assert.deepEqual(ConnOptions.parse('mariadb://root:pass@localhost:3307/db?=foo&metaAsArray=false'), expected);
      // empty entries
      assert.deepEqual(ConnOptions.parse('mariadb://root:pass@localhost:3307/db?&&metaAsArray=false&'), expected);
      // name without value keeps the option undefined
      const result = ConnOptions.parse('mariadb://root:pass@localhost:3307/db?dateStrings=&metaAsArray=false');
      assert.isUndefined(result.dateStrings);
      assert.equal(result.metaAsArray, false);
    });

    test('unknown option', () => {
      const result = ConnOptions.parse('mariadb://root:pass@localhost:3307/db?wrongOption=false');
      assert.deepEqual(result, {
        database: 'db',
        host: 'localhost',
        password: 'pass',
        port: 3307,
        wrongOption: 'false',
        user: 'root'
      });
    });

    test('with options', () => {
      const result = ConnOptions.parse(
        'mariadb://root:pass@localhost:3307/db?metaAsArray=false&ssl=true&dateStrings=true' +
          '&collation=latin1_swedish_ci&maxAllowedPacket=1048576&permitSetMultiParamEntries=true&keepAliveDelay=1000'
      );
      assert.deepEqual(result, {
        database: 'db',
        dateStrings: true,
        host: 'localhost',
        metaAsArray: false,
        keepAliveDelay: 1000,
        password: 'pass',
        port: 3307,
        ssl: true,
        user: 'root',
        collation: 'latin1_swedish_ci',
        maxAllowedPacket: 1048576,
        permitSetMultiParamEntries: true
      });
    });

    test('mysql2 alias', () => {
      let result = new ConnOptions(
        'mariadb://root:pass@example.com:3307/db?enableKeepAlive=true&keepAliveInitialDelay=100'
      );
      assert.equal(result.keepAliveDelay, 100);

      result = new ConnOptions(
        'mariadb://root:pass@example.com:3307/db?enableKeepAlive=false&keepAliveInitialDelay=100'
      );
      assert.equal(result.keepAliveDelay, undefined);

      result = new ConnOptions('mariadb://root:pass@example.com:3307/db?enableKeepAlive=true');
      assert.equal(result.keepAliveDelay, undefined);

      result = new ConnOptions('mariadb://root:pass@example.com:3307/db?enableKeepAlive=true&keepAliveInitialDelay=-1');
      assert.equal(result.keepAliveDelay, -1);
    });

    test('jsonStrings', () => {
      let result = new ConnOptions('mariadb://root:pass@example.com:3307/db');
      assert.equal(result.autoJsonMap, true);
      assert.equal(result.jsonStrings, false);

      result = new ConnOptions('mariadb://root:pass@example.com:3307/db?autoJsonMap=false');
      assert.equal(result.autoJsonMap, false);
      assert.equal(result.jsonStrings, false);

      result = new ConnOptions('mariadb://root:pass@example.com:3307/db?jsonStrings=false');
      assert.equal(result.autoJsonMap, true);
      assert.equal(result.jsonStrings, false);
      result = new ConnOptions('mariadb://root:pass@example.com:3307/db?jsonStrings=true');
      assert.equal(result.autoJsonMap, false);
      assert.equal(result.jsonStrings, true);
    });

    test('setAsString', () => {
      assert.equal(new ConnOptions('mariadb://root:pass@example.com:3307/db').setAsString, false);
      assert.equal(new ConnOptions('mariadb://root:pass@example.com:3307/db?setAsString=false').setAsString, false);
      assert.equal(new ConnOptions('mariadb://root:pass@example.com:3307/db?setAsString=true').setAsString, true);
      assert.equal(new ConnOptions({ setAsString: true }).setAsString, true);
    });

    test('decimalAsNumber keeps not set apart from false', () => {
      assert.isUndefined(new ConnOptions('mariadb://root:pass@example.com:3307/db').decimalAsNumber);
      assert.isUndefined(new ConnOptions({}).decimalAsNumber);
      assert.isUndefined(new ConnOptions({ decimalAsNumber: null }).decimalAsNumber);
      assert.strictEqual(new ConnOptions({ decimalAsNumber: false }).decimalAsNumber, false);
      assert.strictEqual(new ConnOptions({ decimalAsNumber: true }).decimalAsNumber, true);
      assert.strictEqual(
        new ConnOptions('mariadb://root:pass@example.com:3307/db?decimalAsNumber=false').decimalAsNumber,
        false
      );
      assert.strictEqual(
        new ConnOptions('mariadb://root:pass@example.com:3307/db?decimalAsNumber=true').decimalAsNumber,
        true
      );
    });
  });

  test('utcDates', () => {
    assert.strictEqual(new ConnOptions({}).utcDates, false);
    assert.strictEqual(new ConnOptions({}).timezone, 'local');

    // the session has to be in UTC: timezone is 'Z' when not set
    let result = new ConnOptions({ utcDates: true });
    assert.strictEqual(result.utcDates, true);
    assert.strictEqual(result.timezone, 'Z');
    result = new ConnOptions('mariadb://root:pass@example.com:3307/db?utcDates=true');
    assert.strictEqual(result.utcDates, true);
    assert.strictEqual(result.timezone, 'Z');
    assert.strictEqual(new ConnOptions('mariadb://root:pass@example.com:3307/db?utcDates=false').utcDates, false);

    for (const timezone of ['Z', 'UTC', 'Etc/UTC', 'Etc/GMT', '+00:00']) {
      assert.strictEqual(new ConnOptions({ utcDates: true, timezone }).timezone, timezone);
    }
    for (const timezone of ['local', 'auto', '+01:00', 'Europe/Paris']) {
      assert.throws(
        () => new ConnOptions({ utcDates: true, timezone }),
        RangeError,
        `utcDates needs the timezone option to be 'Z'. was '${timezone}'`
      );
      assert.strictEqual(new ConnOptions({ timezone }).utcDates, false);
    }
  });

  test('redirection default value', () => {
    let result = new ConnOptions({});
    assert.equal(result.permitRedirect, false);

    result = new ConnOptions({ ssl: true });
    assert.equal(result.permitRedirect, true);

    result = new ConnOptions({ ssl: { rejectUnauthorized: false } });
    assert.equal(result.permitRedirect, false);

    result = new ConnOptions({ ssl: { rejectUnauthorized: true } });
    assert.equal(result.permitRedirect, true);

    result = new ConnOptions({ ssl: { rejectUnauthorized: true, permitRedirect: true } });
    assert.equal(result.permitRedirect, true);
  });
});
