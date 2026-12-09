'use strict';

var assert = require('assert');
var connectorModule = require('../');
var ParameterizedSQL = require('loopback-connector').SqlConnector.ParameterizedSQL;
var PUBLIC_QUERY_INPUT = Symbol.for('superlogica.public-query-input');

function createConnector() {
  var dataSource = {settings: {}};
  connectorModule.initialize(dataSource);
  var connector = dataSource.connector;
  connector.tableEscaped = function() { return '"Model"'; };
  connector.buildFieldsForUpdate = function() {
    return new ParameterizedSQL('');
  };
  return connector;
}

function markCustomWhere(value, metadata) {
  Object.defineProperty(value, PUBLIC_QUERY_INPUT, {
    value: Object.assign({
      hasJoin: false,
      joinValue: undefined,
      hasCustomWhere: true,
      customWhereValue: value.customWHERE,
      customWhereLength: Array.isArray(value.customWHERE) ? value.customWHERE.length : 0,
    }, metadata),
  });
  return value;
}

function assertCallbackError(invoke, done) {
  var callbackCalled = false;
  try {
    invoke(function(err) {
      callbackCalled = true;
      try {
        assert(err);
        assert.strictEqual(err.code, 'INVALID_SQL_EXTENSION');
        assert.strictEqual(err.statusCode, 400);
        done();
      } catch (assertionError) {
        done(assertionError);
      }
    });
  } catch (err) {
    if (!callbackCalled) {
      return done(new Error('INVALID_SQL_EXTENSION was thrown synchronously'));
    }
    done(err);
  }
}

describe('public raw SQL extension rejection', function() {
  it('rejects marked customWHERE strings and arrays', function() {
    var connector = createConnector();
    [' AND 1=1', [' AND 1=1']].forEach(function(customWHERE) {
      var where = markCustomWhere({customWHERE: customWHERE});
      assert.throws(function() {
        connector.buildWhere('Model', where);
      }, {code: 'INVALID_SQL_EXTENSION', statusCode: 400});
    });
  });

  it('fails closed when customWhereLength is absent', function() {
    var connector = createConnector();
    var where = markCustomWhere({customWHERE: [' AND 1=1']}, {
      customWhereLength: undefined,
    });
    assert.throws(function() {
      connector.buildWhere('Model', where);
    }, {code: 'INVALID_SQL_EXTENSION', statusCode: 400});
  });

  it('rejects ParameterizedSQL values from marked customWHERE', function() {
    var connector = createConnector();
    var where = markCustomWhere({customWHERE: [new ParameterizedSQL('TRUE')]});
    assert.throws(function() {
      connector.buildWhere('Model', where);
    }, {code: 'INVALID_SQL_EXTENSION', statusCode: 400});
  });

  it('preserves unmarked customWHERE behavior', function() {
    var connector = createConnector();
    connector.getModelDefinition = function() {
      return {properties: {}};
    };
    var where = {customWHERE: [' AND 1=1']};
    var statement = connector.buildWhere('Model', where);
    assert.strictEqual(statement.sql, 'WHERE  TRUE  AND 1=1');
  });

  it('scans nested where trees once before recursive SQL building', function() {
    var connector = createConnector();
    connector.getModelDefinition = function() {
      return {properties: {}};
    };
    var reads = 0;
    var branch = {};
    Object.defineProperty(branch, PUBLIC_QUERY_INPUT, {
      get: function() {
        reads++;
        return undefined;
      },
    });
    var where = {and: [branch, branch]};
    Object.defineProperty(where, PUBLIC_QUERY_INPUT, {
      get: function() {
        reads++;
        return undefined;
      },
    });

    connector.buildWhere('Model', where);
    assert.strictEqual(reads, 2);
  });

  it('rejects marked joins in buildSelect', function() {
    var connector = createConnector();
    var filter = {join: ' JOIN secret ON true'};
    Object.defineProperty(filter, PUBLIC_QUERY_INPUT, {
      value: {
        hasJoin: true,
        joinValue: filter.join,
        hasCustomWhere: false,
        customWhereValue: undefined,
        customWhereLength: 0,
      },
    });
    assert.throws(function() {
      connector.buildSelect('Model', filter);
    }, {code: 'INVALID_SQL_EXTENSION', statusCode: 400});
  });

  it('returns validation errors through all callback entry points', function(done) {
    var connector = createConnector();
    var methods = [
      function(callback, where) {
        return connector.all('Model', {where: where}, {}, callback);
      },
      function(callback, where) {
        return connector.count('Model', where, {}, callback);
      },
      function(callback, where) {
        return connector.update('Model', where, {}, {}, callback);
      },
      function(callback, where) {
        return connector.destroyAll('Model', where, {}, callback);
      },
    ];

    function next(index) {
      if (index === methods.length) return done();
      var customWhere = [' AND 1=1'];
      var where = markCustomWhere({customWHERE: customWhere});
      assertCallbackError(function(callback) {
        return methods[index](callback, where);
      }, function(err) {
        if (err) return done(err);
        next(index + 1);
      });
    }

    next(0);
  });

  it('supports the legacy count callback position when reporting errors', function(done) {
    var connector = createConnector();
    var where = markCustomWhere({customWHERE: [' AND 1=1']});
    assertCallbackError(function(callback) {
      return connector.count('Model', callback, where);
    }, done);
  });
});

describe('PostgreSQL connector method arity', function() {
  // loopback-datasource-juggler 2.x chooses the call signature from arity.
  var SqlConnector = require('loopback-connector').SqlConnector;
  ['all', 'count', 'update', 'destroyAll'].forEach(function(method) {
    it('keeps SQLConnector arity for ' + method, function() {
      assert.strictEqual(
        createConnector()[method].length,
        SqlConnector.prototype[method].length
      );
    });
  });
});
