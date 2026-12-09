'use strict';

/**
 * 免登录公共画廊 API（站点根路径 / 的展示数据）。
 *
 * 设计要点：
 *  - 只暴露"能公开的内容"：文件名、尺寸、时间、模型、可选 prompt；**绝不暴露 key/proxy/配额**；
 *  - 展示窗口 = 配置里的本地留存窗口（`image.retentionDays`），与「后台留存」一致，
 *    超过留存期的图片本就会被清理任务删掉，公共页不会出现"列表里有、点开 404"；
 *  - 是否开放由 `gallery.public` 控制，提示词是否展示由 `gallery.showPrompt` 控制；
 *  - 图片路径始终用 `/files/<file>`（当 `image.publicUrls` 为 false 时，公共页只显示占位说明）。
 *
 * 路由：`GET /public/gallery?limit&offset&model&window`
 *   window: `auto`（默认，按留存天数）| `24h` | `7d` | `30d` | `all`
 */

const express = require('express');
const { normalizeModelId } = require('../models');

const WINDOWS = {
  '24h': 86400000,
  '7d': 7 * 86400000,
  '30d': 30 * 86400000,
};

/** 极简按 IP 限流（公共页没有鉴权，防被刷）。 */
function createLimiter({ windowMs = 60000, max = 180 } = {}) {
  const hits = new Map();
  return (req, res, next) => {
    const key = req.ip || 'unknown';
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || now - entry.start >= windowMs) {
      hits.set(key, { start: now, count: 1 });
      return next();
    }
    entry.count += 1;
    if (entry.count > max) {
      res.set('Retry-After', String(Math.ceil((entry.start + windowMs - now) / 1000)));
      return res.status(429).json({ error: { message: 'too many requests', code: 'ERR_RATE_LIMITED' } });
    }
    return next();
  };
}

function createPublicGalleryRouter({ config, repo, logger }) {
  const router = express.Router();
  const limiter = createLimiter();

  function windowFor(requested) {
    const retentionDays = Math.max(0, Number(config.value('image.retentionDays')) || 0);
    const retentionMs = retentionDays > 0 ? retentionDays * 86400000 : 0;
    const raw = String(requested || 'auto').toLowerCase();
    let ms = 0;
    if (raw === '24h' || raw === '7d' || raw === '30d') {
      ms = WINDOWS[raw];
      // 不能超过留存窗口，否则会列出即将被清理的图
      if (retentionMs > 0 && ms > retentionMs) ms = retentionMs;
    } else if (raw === 'all') {
      ms = retentionMs; // 仍受留存限制
    } else {
      ms = retentionMs;
    }
    const labelFor = { '24h': '最近 24 小时', '7d': '最近 7 天', '30d': '最近 30 天' };
    const label =
      raw === 'all'
        ? '全部'
        : labelFor[raw] || (retentionDays > 0 ? `最近 ${retentionDays} 天` : '全部');
    return {
      days: retentionDays,
      from: ms > 0 ? Date.now() - ms : null,
      to: null,
      label,
      key: raw,
    };
  }

  router.get('/gallery', limiter, (req, res) => {
    if (config.value('gallery.public') === false) {
      return res.status(404).json({ error: { message: '公共画廊未开放', code: 'ERR_GALLERY_CLOSED' } });
    }
    const query = req.query || {};
    const pageSize = Math.max(6, Math.min(120, Number(config.value('gallery.pageSize')) || 24));
    const limit = Math.max(1, Math.min(pageSize, Number(query.limit) || pageSize));
    const offset = Math.max(0, Number(query.offset) || 0);
    const window = windowFor(query.window);
    const showPrompt = config.value('gallery.showPrompt') !== false;
    const publicUrls = config.get().imagePublicUrls !== false;

    let listing;
    try {
      listing = repo.images.list({
        limit,
        offset,
        model: query.model || undefined,
        from: window.from || undefined,
      });
    } catch (error) {
      if (logger && logger.warn) logger.warn('[gallery] list failed', { error: error.message });
      return res.status(503).json({ error: { message: 'gallery unavailable', code: 'ERR_SERVICE' } });
    }

    const items = (listing.items || []).map((item) => ({
      id: item.id,
      file: item.file,
      url: publicUrls ? `/files/${item.file}` : null,
      prompt: showPrompt ? item.prompt || null : null,
      model: item.model ? normalizeModelId(item.model) : null,
      width: item.width || null,
      height: item.height || null,
      created_at: item.created_at,
      bytes: item.bytes || null,
    }));

    // 可选：模型选项（公共页筛选用），只列当前窗口内出现过的模型
    let models = [];
    try {
      const broad = repo.images.list({ limit: 200, offset: 0, from: window.from || undefined });
      models = Array.from(
        new Set((broad.items || []).map((item) => (item.model ? normalizeModelId(item.model) : null)).filter(Boolean)),
      ).sort();
    } catch (error) {
      models = [];
    }

    res.set('Cache-Control', 'no-store');
    res.json({
      items,
      total: listing.total || 0,
      limit,
      offset,
      hasMore: offset + items.length < (listing.total || 0),
      window,
      models,
      settings: {
        showPrompt,
        publicUrls,
        pageSize,
      },
    });
  });

  /** 公共页要展示的"站点信息"：版本、留存窗口、是否开放。 */
  router.get('/site', limiter, (req, res) => {
    const window = windowFor('auto');
    res.set('Cache-Control', 'no-store');
    res.json({
      gallery: {
        open: config.value('gallery.public') !== false,
        window,
        showPrompt: config.value('gallery.showPrompt') !== false,
        publicUrls: config.get().imagePublicUrls !== false,
      },
      version: process.env.npm_package_version || null,
      defaultModel: config.value('upstream.defaultModel'),
      imageModel: 'gpt-image-2',
    });
  });

  return router;
}

module.exports = { createPublicGalleryRouter, createLimiter, WINDOWS };
