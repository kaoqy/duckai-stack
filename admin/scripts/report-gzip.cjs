/**
 * 构建后 gzip 体积报告。
 * 用法：node scripts/report-gzip.cjs [--json]
 * 读取 admin/dist/assets/*，按 gzip level 9 计算，输出每 chunk 体积与首屏预算校验。
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const DIST = path.resolve(__dirname, '..', 'dist');
const ASSETS = path.join(DIST, 'assets');
const BUDGET_KB = 250;

/** 首屏（登录页）加载的 chunk 名称前缀，未列出的 chunk 均按需加载。 */
const FIRST_SCREEN = ['runtime', 'react-vendor', 'ui-vendor', 'vendor', 'main', 'page-login'];

function gzipSize(file) {
  return zlib.gzipSync(fs.readFileSync(file), { level: 9 }).length;
}

function main() {
  if (!fs.existsSync(ASSETS)) {
    console.error('未找到 ' + ASSETS + '，请先运行构建');
    process.exit(1);
  }

  const html = fs.readFileSync(path.join(DIST, 'index.html'), 'utf8');
  const referenced = [...html.matchAll(/\/admin\/assets\/([^"'>]+)/g)].map((m) => m[1]);

  const rows = fs
    .readdirSync(ASSETS)
    .filter((f) => f.endsWith('.js') || f.endsWith('.css'))
    .map((file) => {
      const raw = fs.statSync(path.join(ASSETS, file)).size;
      return {
        file,
        chunk: file.replace(/\.[a-f0-9]{8}\.(js|css)$/, ''),
        raw,
        gzip: gzipSize(path.join(ASSETS, file)),
      };
    })
    .sort((a, b) => b.gzip - a.gzip);

  const firstScreen = rows.filter((r) => FIRST_SCREEN.some((p) => r.chunk === p || r.chunk.startsWith(p + '.')));
  const firstScreenGzip = firstScreen.reduce((sum, r) => sum + r.gzip, 0);
  const totalJs = rows.filter((r) => r.file.endsWith('.js')).reduce((s, r) => s + r.gzip, 0);
  const totalCss = rows.filter((r) => r.file.endsWith('.css')).reduce((s, r) => s + r.gzip, 0);

  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ rows, firstScreenGzip, totalJs, totalCss, budget: BUDGET_KB }, null, 2));
    return;
  }

  const kb = (n) => (n / 1024).toFixed(1).padStart(7) + ' KB';
  console.log('\n=== admin/dist gzip 实测（level 9）===');
  console.log('chunk'.padEnd(32) + 'raw'.padStart(11) + 'gzip'.padStart(11) + '  首屏');
  console.log('-'.repeat(70));
  for (const r of rows) {
    const isFirst = FIRST_SCREEN.some((p) => r.chunk === p || r.chunk.startsWith(p + '.'));
    console.log(
      r.file.padEnd(32) + kb(r.raw) + kb(r.gzip) + (isFirst ? '   ✓' : ''),
    );
  }
  console.log('-'.repeat(70));
  console.log('首屏 JS 合计（gzip）: ' + kb(firstScreenGzip) + `  预算 ${BUDGET_KB}KB → ` + (firstScreenGzip / 1024 <= BUDGET_KB ? '通过' : '超限'));
  console.log('全部 JS 合计（gzip）: ' + kb(totalJs));
  console.log('全部 CSS 合计（gzip）: ' + kb(totalCss));
  console.log('index.html 引用: ' + referenced.join(', '));

  if (firstScreenGzip / 1024 > BUDGET_KB) {
    process.exitCode = 2;
  }
}

main();
