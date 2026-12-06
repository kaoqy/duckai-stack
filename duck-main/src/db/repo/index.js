'use strict';

/**
 * 仓储层入口（契约 §3.1）。用法：
 *
 *   const repo = require('./repo');
 *   repo.keys.list() / repo.keys.create({name,quota_daily,expires_at})
 *   repo.requestLog.insert(row)
 *   repo.stats.query({window})
 *
 * 所有方法都懒绑定到当前打开的库（openDatabase 之后可用），
 * 不缓存连接，方便测试里反复 open/close。
 */

module.exports = {
  get keys() {
    return require('./keys');
  },
  get requestLog() {
    return require('./requestLog');
  },
  get images() {
    return require('./images');
  },
  get proxies() {
    return require('./proxies');
  },
  get settings() {
    return require('./settings');
  },
  get stats() {
    return require('./stats');
  },
  get admins() {
    return require('./admins');
  },
  get sessions() {
    return require('./sessions');
  },
};
