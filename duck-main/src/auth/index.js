'use strict';

/**
 * 鉴权层入口。
 *
 * 两套凭证严禁混用：
 *   - /v1/*、/files、/models、/health：API Key（DB 多密钥 + 旧 env/文件 key）
 *   - /admin/api/*、/admin/*：cookie `ds_admin`（后台只认 cookie）
 *
 * lead 在 server.js 的组装方式：
 *   const { createApiKeyAuth, createRequireAdmin } = require('./src/auth');
 *   const requireApiKey = createApiKeyAuth({ repo, config, logger, legacyKey: API_KEY });
 *   const requireAdmin = createRequireAdmin({ repo, config });
 *   app.use(requireApiKey);                    // 保持现有位置（全局）
 *   app.use('/admin/api', requireAdmin);       // 后台路由
 */

module.exports = {
  get apiKey() {
    return require('./api-key');
  },
  get password() {
    return require('./password');
  },
  get adminSession() {
    return require('./admin-session');
  },
  get loginLimit() {
    return require('./login-limit');
  },
  get createApiKeyAuth() {
    return require('./api-key').createApiKeyAuth;
  },
  get createRequireAdmin() {
    return require('./admin-session').createRequireAdmin;
  },
};
