#!/usr/bin/env node
'use strict';

/**
 * 一条命令起开发环境：
 *   - webpack --watch 持续构建 admin/dist
 *   - dev/mock-api.js 按契约造数据（8788）
 *   - dev/serve.js 托管 dist 并代理 /admin/api → mock（8899）
 *
 * 想对真实后端联调：ADMIN_API=http://127.0.0.1:8901 npm run dev
 */

const { spawn } = require('node:child_process');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const ADMIN_API = process.env.ADMIN_API || 'http://127.0.0.1:8788';

const children = [];
let shuttingDown = false;

function run(name, args, env) {
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, ...env },
  });
  child.on('exit', (code) => {
    if (!shuttingDown) {
      // eslint-disable-next-line no-console
      console.error(`[dev] ${name} 退出（code ${code}），停止其它进程`);
      shutdown(code ?? 1);
    }
  });
  children.push(child);
  return child;
}

function shutdown(code) {
  shuttingDown = true;
  for (const child of children) {
    if (!child.killed) child.kill('SIGTERM');
  }
  setTimeout(() => process.exit(code), 150);
}

run('webpack-watch', [
  path.join(ROOT, 'node_modules', 'webpack-cli', 'bin', 'cli.js'),
  '--config',
  'webpack.config.cjs',
  '--mode',
  'development',
  '--watch',
]);

run('mock-api', [path.join(ROOT, 'dev', 'mock-api.js')]);

run('dev-serve', [path.join(ROOT, 'dev', 'serve.js')], { ADMIN_API });

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

// eslint-disable-next-line no-console
console.log(`[dev] 前端 http://127.0.0.1:8899/admin ，API 代理到 ${ADMIN_API}`);
