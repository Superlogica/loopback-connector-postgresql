'use strict';

var DataSource = require('loopback-datasource-juggler').DataSource;
var connectorModule = require('../');

function createModel() {
  var ds = new DataSource({
    initialize: function(dataSource, callback) {
      connectorModule.initialize(dataSource);
      dataSource.connector.connect = function(cb) {
        if (cb) process.nextTick(cb);
      };
      dataSource.connector.execute = function(sql, params, options, cb) {
        process.nextTick(function() {
          if (/^SELECT count/i.test(sql)) return cb(null, [{cnt: 0}]);
          if (/^(UPDATE|DELETE)/i.test(sql)) return cb(null, {affectedRows: 0});
          cb(null, []);
        });
      };
      if (callback) process.nextTick(callback);
    },
  });
  var Item = ds.define('Item', {name: String});
  return Item;
}

describe('PostgreSQL connector through the juggler', function() {
  it('runs find through the juggler without throwing', function(done) {
    createModel().find({where: {name: 'x'}}, done);
  });

  it('runs count through the juggler without throwing', function(done) {
    createModel().count({name: 'x'}, done);
  });

  it('runs updateAll through the juggler without throwing', function(done) {
    createModel().updateAll({name: 'x'}, {name: 'y'}, done);
  });

  it('runs destroyAll through the juggler without throwing', function(done) {
    createModel().destroyAll({name: 'x'}, done);
  });
});
