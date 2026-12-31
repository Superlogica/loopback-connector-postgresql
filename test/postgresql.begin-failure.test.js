'use strict';

require('should');
var EventEmitter = require('events').EventEmitter;
var util = require('util');
var Pool = require('pg').Pool;
var connectorModule = require('../');

// Real pg-pool and connector; only the database client is fake.
describe('beginTransaction when BEGIN fails', function() {
  var MAX = 2;
  var failBegin, connector;

  function FakeClient() {
    EventEmitter.call(this);
    // pg-pool only reuses clients that are still queryable.
    this._queryable = true;
  }
  util.inherits(FakeClient, EventEmitter);
  FakeClient.prototype.connect = function(cb) {
    setImmediate(cb);
  };
  FakeClient.prototype.end = function(cb) {
    if (cb) setImmediate(cb);
  };
  FakeClient.prototype.query = function(sql, cb) {
    var fail = failBegin && /^BEGIN/.test(sql);
    setImmediate(cb, fail ? new Error('BEGIN failed') : null, {rows: []});
  };

  function begin(cb) {
    connector.beginTransaction('READ COMMITTED', cb);
  }

  function failTimes(times, cb) {
    if (!times) return cb();
    begin(function(err) {
      err.message.should.equal('BEGIN failed');
      failTimes(times - 1, cb);
    });
  }

  beforeEach(function() {
    failBegin = true;
    var dataSource = {settings: {lazyConnect: true}};
    connectorModule.initialize(dataSource);
    connector = dataSource.connector;
    connector.pg = new Pool({
      Client: FakeClient,
      max: MAX,
      connectionTimeoutMillis: 200,
    });
  });

  it('removes the connection from the pool', function(done) {
    begin(function(err) {
      err.message.should.equal('BEGIN failed');
      connector.pg.totalCount.should.equal(0);
      done();
    });
  });

  it('does not exhaust the pool after repeated failures', function(done) {
    failTimes(MAX + 1, function() {
      failBegin = false;
      begin(function(err, tx) {
        if (err) return done(err);
        connector.pg.totalCount.should.equal(1);
        connector.commit(tx.connection, function(err) {
          if (err) return done(err);
          connector.pg.idleCount.should.equal(1);
          done();
        });
      });
    });
  });
});
