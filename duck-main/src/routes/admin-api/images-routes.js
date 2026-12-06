'use strict';

/**
 * 画廊端点（契约 §5、提示词 §4.4）。
 *
 * 安全要点：图片文件只从 output/ 读，且文件名必须来自 DB 行；任何含路径分隔符 /
 * '..' / 非法扩展名的 file 一律拒绝 —— 不允许通过 :id/raw 穿越到 output/ 之外。
 * output/ 本身不做静态托管。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { sendError, badRequest, notFound, wrap, intParam, idParam } = require('./helpers');

const IMAGE_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,179}\.(?:png|jpe?g|webp|gif)$/i;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i;

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

/**
 * 把 DB 里的 file 解析成 output/ 内的绝对路径；任何可疑输入返回 null。
 * @returns {string|null}
 */
function resolveImagePath(outputDir, file) {
  if (typeof file !== 'string' || !file) return null;
  if (file.includes('\u0000')) return null;
  // basename 检查同时挡掉 '/'、'\\'、'..'、'./'、绝对路径
  if (file !== path.basename(file)) return null;
  if (!IMAGE_FILE_RE.test(file)) return null;
  const root = path.resolve(outputDir);
  const full = path.resolve(root, file);
  if (full !== path.join(root, file)) return null;
  if (!full.startsWith(root + path.sep)) return null;
  return full;
}

function mimeOf(file) {
  return MIME_BY_EXT[path.extname(String(file)).toLowerCase()] || 'application/octet-stream';
}

function createImagesRoutes(ctx) {
  const express = require('express');
  const router = express.Router();
  const { repo, outputDir } = ctx;
  let lastBackfillAt = 0;

  /** §4.4：历史文件没有元数据时按文件名回填（prompt 标"未知"），最多每 60s 扫一次。 */
  function maybeBackfill() {
    const now = Date.now();
    if (now - lastBackfillAt < 60000) return;
    lastBackfillAt = now;
    try {
      if (!outputDir || !fs.existsSync(outputDir)) return;
      const entries = fs.readdirSync(outputDir, { withFileTypes: true });
      let added = 0;
      for (const entry of entries) {
        if (!entry.isFile() || !IMAGE_EXT_RE.test(entry.name)) continue;
        const res = repo.images.ensure({ file: entry.name });
        if (res) added += 1;
        if (added >= 500) break;
      }
    } catch (error) {
      // 回填是尽力而为，失败不影响列表
    }
  }

  router.get(
    '/images',
    wrap((req, res) => {
      maybeBackfill();
      const query = req.query || {};
      const limit = intParam(query.limit, { min: 1, max: 200, fallback: 50 });
      const offset = intParam(query.offset, { min: 0, max: 1000000, fallback: 0 });
      const keyId = query.key_id === undefined ? undefined : intParam(query.key_id, { fallback: undefined });
      const model = query.model === undefined ? undefined : String(query.model);
      const from = query.from === undefined ? undefined : intParam(query.from, { fallback: undefined });
      const to = query.to === undefined ? undefined : intParam(query.to, { fallback: undefined });
      const q = query.q === undefined ? undefined : String(query.q);
      res.json(repo.images.list({ limit, offset, key_id: keyId, model, from, to, q }));
    }),
  );

  router.get(
    '/images/:id/raw',
    wrap((req, res) => {
      const id = idParam(req.params.id);
      if (!id) return badRequest(res, 'id 不合法');
      const row = repo.images.get(id);
      if (!row) return notFound(res, '图片不存在');
      const full = resolveImagePath(outputDir, row.file);
      if (!full) {
        // DB 里的 file 名非法（改造前的脏数据或被篡改）：拒绝，绝不 join 出去
        return badRequest(res, '图片文件名不合法');
      }
      let stat;
      try {
        stat = fs.statSync(full);
      } catch (error) {
        return notFound(res, '图片文件不存在');
      }
      if (!stat.isFile()) return notFound(res, '图片文件不存在');

      res.set('Content-Type', row.mime || mimeOf(row.file));
      res.set('Content-Length', String(stat.size));
      res.set('Content-Disposition', `inline; filename="${encodeURIComponent(row.file)}"`);
      res.set('Cache-Control', 'private, max-age=60');
      const stream = fs.createReadStream(full);
      stream.on('error', (error) => {
        if (!res.headersSent) sendError(res, 500, 'ERR_SERVER', '读取图片失败');
        else res.destroy(error);
      });
      stream.pipe(res);
    }),
  );

  router.delete(
    '/images/:id',
    wrap(async (req, res) => {
      const id = idParam(req.params.id);
      if (!id) return badRequest(res, 'id 不合法');
      const row = repo.images.get(id);
      if (!row) return notFound(res, '图片不存在');
      const full = resolveImagePath(outputDir, row.file);
      if (full) {
        try {
          await fsp.unlink(full);
        } catch (error) {
          if (error.code !== 'ENOENT') {
            return sendError(res, 500, 'ERR_SERVER', '删除图片文件失败');
          }
        }
      }
      repo.images.remove(id);
      return res.json({ ok: true });
    }),
  );

  return router;
}

module.exports = { createImagesRoutes, resolveImagePath, mimeOf, IMAGE_FILE_RE };
