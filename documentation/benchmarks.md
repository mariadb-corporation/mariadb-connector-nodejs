# Benchmarks

Performance benchmarks for the MariaDB Node.js Connector, with optional side-by-side
comparison against [`mysql`](https://www.npmjs.com/package/mysql) and
[`mysql2`](https://www.npmjs.com/package/mysql2). The benchmark sources live under
[`benchmarks/`](../benchmarks); see [`benchmarks/README.md`](../benchmarks/README.md)
for the full how-to and how to write a new benchmark.

The benchmark harness uses [`tinybench`](https://www.npmjs.com/package/tinybench).

## Running

mariadb only:

```sh
npm run benchmark
```

With `mysql` and `mysql2` for comparison:

```sh
npm run benchmark:setup   # npm install --no-save promise-mysql mysql2
npm run benchmark
```

`--no-save` installs the two extra drivers into `node_modules/` without modifying
`package.json` or `package-lock.json`. To remove them later, delete the two
directories or re-run `npm install`.

Each task runs at least `PERF_SAMPLES` iterations (default `200`) and at least
2 seconds of wall clock, after a warmup phase of `PERF_SAMPLES` queries against
the mariadb connection.

Each benchmark runs in its own process, so that the heap left by one benchmark
does not slow the following ones.

```sh
PERF_SAMPLES=500 npm run benchmark
```

The `mariadb` and `mysql2` connections are created with the `rowsAsArray` option: rows are
returned as arrays, the fastest result format of both drivers. `mysql` has no such option and
returns rows as objects.

`mysql` is exposed through the
[`promise-mysql`](https://www.npmjs.com/package/promise-mysql) wrapper since the
`mysql` package itself doesn't implement promises.

## Sample run

The figures below come from a single host running both client and server (Linux,
16-core, MariaDB 12.3, Node.js 22, `PERF_SAMPLES=500`). Performance is highly
dependent on hardware, network, server version and configuration — run the
benchmark on your own setup for numbers that mean something to you.

Packages compared:

* [**mysql**](https://www.npmjs.com/package/mysql) (via `promise-mysql` 5.2.0)
* [**mysql2**](https://www.npmjs.com/package/mysql2) 3.26.6
* [**mariadb**](https://www.npmjs.com/package/mariadb) (this connector)

```
##  do 1
do 1
          mariadb :   61,568 ops/s ± 0.1%  ( +149.9% )
            mysql : 24,639.9 ops/s ± 0.1%
           mysql2 : 33,686.3 ops/s ± 0.1%  (  +36.7% )

##  do 1000 parameter
do 1000 parameter
          mariadb :  6,843.5 ops/s ± 0.2%  (    +39% )
            mysql :  4,924.9 ops/s ± 0.2%
           mysql2 :  5,748.2 ops/s ± 0.2%  (  +16.7% )

##  do random number with pool
do <random number> with pool
          mariadb : 55,446.5 ops/s ± 0.1%  ( +318.1% )
            mysql : 13,261.3 ops/s ± 0.1%
           mysql2 : 30,424.3 ops/s ± 0.1%  ( +129.4% )

##  insert 10 VARCHAR(100)
insert 10 VARCHAR(100)
          mariadb : 22,519.8 ops/s ± 0.1%  (  +74.2% )
            mysql : 12,927.1 ops/s ± 0.2%
           mysql2 : 16,403.6 ops/s ± 0.1%  (  +26.9% )

##  100 * insert CHAR(100) using batch (for mariadb) or loop for other driver (batch doesn't exist)
100 * insert CHAR(100) using batch (for mariadb) or loop for other driver (batch doesn't exist)
          mariadb : 10,399.6 ops/s ± 0.1%  ( +3,789.3% )
            mysql :    267.4 ops/s ± 0.7%
           mysql2 :    308.8 ops/s ± 0.7%  (  +15.5% )

##  insert 10 Dates
insert 10 Dates
          mariadb : 27,814.5 ops/s ± 0.1%  (  +89.8% )
            mysql : 14,653.6 ops/s ± 0.2%
           mysql2 : 17,547.3 ops/s ± 0.2%  (  +19.7% )

##  3 * insert 100 characters pipelining
3 * insert 100 characters pipelining
          mariadb : 22,308.5 ops/s ± 0.1%  ( +159.1% )
            mysql :  8,608.8 ops/s ± 0.2%
           mysql2 :  9,853.6 ops/s ± 0.2%  (  +14.5% )

##  select 1000 rows of CHAR(32)
select 1000 rows of CHAR(32)
          mariadb :  4,202.9 ops/s ± 0.5%  ( +159.9% )
            mysql :  1,617.3 ops/s ± 0.5%
           mysql2 :  3,837.6 ops/s ± 0.3%  ( +137.3% )

##  select 1000 rows of CHAR(32) - BINARY
select 1000 rows of CHAR(32) - BINARY
          mariadb :  4,374.9 ops/s ± 0.3%  (  +20.9% )
           mysql2 :  3,619.9 ops/s ± 0.3%

##  select 100 int
select 100 int
          mariadb :   14,862 ops/s ± 0.1%  ( +169.3% )
            mysql :  5,518.3 ops/s ± 0.2%
           mysql2 : 11,141.3 ops/s ± 0.1%  ( +101.9% )

##  select 100 int - BINARY
select 100 int - BINARY
          mariadb : 19,293.5 ops/s ± 0.1%  (  +59.2% )
           mysql2 : 12,122.5 ops/s ± 0.2%

##  select 100 int no cache - BINARY
select 100 int no cache - BINARY
          mariadb : 10,298.5 ops/s ± 0.2%  (  +75.3% )
           mysql2 :  5,876.3 ops/s ± 0.2%

##  select 1 int + char(32)
select 1 int + char(32)
          mariadb :   42,447 ops/s ± 0.1%  ( +107.4% )
            mysql : 20,467.7 ops/s ± 0.1%
           mysql2 : 27,063.6 ops/s ± 0.1%  (  +32.2% )

##  select 1 int + char(32) with pool
select 1 int + char(32) with pool
          mariadb : 40,009.9 ops/s ± 0.1%  ( +238.1% )
            mysql : 11,834.4 ops/s ± 0.1%
           mysql2 : 25,100.9 ops/s ± 0.1%  ( +112.1% )

##  select 1 random int + char(32)
select 1 random int + char(32)
          mariadb : 40,956.6 ops/s ± 0.1%  (   +113% )
            mysql : 19,232.4 ops/s ± 0.1%
           mysql2 : 13,788.2 ops/s ± 0.2%  (  -28.3% )

##  select now()
select now()
          mariadb : 41,754.2 ops/s ± 0.1%  ( +108.2% )
            mysql : 20,052.4 ops/s ± 0.1%
           mysql2 : 25,891.6 ops/s ± 0.1%  (  +29.1% )
```

The percentage on each non-baseline line is computed against `mysql` (or against
`mysql2` when `mysql` was not run, e.g. for binary-protocol benchmarks the `mysql`
package doesn't support).
