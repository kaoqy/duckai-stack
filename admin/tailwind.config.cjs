'use strict';

/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./src/**/*.{ts,tsx,html}'],
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        // --- 设计系统：4 层背景，每层只靠 1–3% 微明度递进（禁 #000、禁黑框）---
        bg: '#0A0C0F',          // L0 页面底
        surface: '#0F1318',     // L1 面板
        'surface-2': '#131820',  // L2 浮起
        'surface-3': '#171E27',  // L3 抽屉/弹层
        overlay: '#101820',
        line: 'rgba(255,255,255,0.08)',
        'line-strong': 'rgba(255,255,255,0.15)',
        fg: '#E9EEF3',
        muted: '#98A3AF',
        faint: '#6B7683',
        accent: {
          DEFAULT: '#22D3A5',
          50: 'rgba(34,211,165,0.06)',
          100: 'rgba(34,211,165,0.10)',
          200: 'rgba(34,211,165,0.18)',
          300: 'rgba(34,211,165,0.32)',
          fg: '#04140F',
        },
        danger: { DEFAULT: '#F87171', soft: 'rgba(248,113,113,0.12)' },
        warn: { DEFAULT: '#F5B851', soft: 'rgba(245,184,81,0.12)' },
        info: { DEFAULT: '#7DD3FC', soft: 'rgba(125,211,252,0.12)' },
      },
      fontFamily: {
        sans: [
          '-apple-system',
          'BlinkMacSystemFont',
          '"SF Pro Text"',
          '"PingFang SC"',
          '"Hiragino Sans GB"',
          '"Microsoft YaHei"',
          'system-ui',
          'sans-serif',
        ],
        mono: [
          '"SF Mono"',
          'SFMono-Regular',
          'ui-monospace',
          'Menlo',
          'Consolas',
          '"Liberation Mono"',
          'monospace',
        ],
      },
      borderRadius: {
        xl: '12px',
        '2xl': '16px',
      },
      // 暗色字重整体降 40（700→420 / 600→360 / 500→300 / 400→260）
      fontWeight: {
        normal: '260',
        medium: '300',
        semibold: '360',
        bold: '420',
      },
      boxShadow: {
        card: '0 1px 0 rgba(255,255,255,0.035) inset, 0 10px 30px -18px rgba(6,10,14,0.85)',
        pop: '0 16px 48px -12px rgba(6,10,14,0.7), 0 0 0 1px rgba(255,255,255,0.07)',
        ring: '0 0 0 1px rgba(34,211,165,0.35)',
        // 输入框聚焦：内环 + 外发光的"双环"，不用描边
        focus: 'inset 0 0 0 1px rgba(34,211,165,0.45), 0 0 0 3px rgba(34,211,165,0.14)',
        'focus-idle': 'inset 0 0 0 1px rgba(255,255,255,0.07)',
      },
      transitionDuration: {
        DEFAULT: '160ms',
        150: '150ms',
        180: '180ms',
        200: '200ms',
      },
      transitionTimingFunction: {
        DEFAULT: 'cubic-bezier(0.16, 1, 0.3, 1)',
        out: 'ease-out',
        // 零回弹（拖拽/抽屉）：松手即停，不过冲
        spring: 'cubic-bezier(0.22, 0.61, 0.36, 1)',
        // 微弹（点赞）：轻微过冲
        pop: 'cubic-bezier(0.34, 0.56, 0.55, 1.18)',
      },
      keyframes: {
        shake: {
          '0%, 100%': { transform: 'translateX(0)' },
          '15%': { transform: 'translateX(-8px)' },
          '30%': { transform: 'translateX(7px)' },
          '45%': { transform: 'translateX(-5px)' },
          '60%': { transform: 'translateX(4px)' },
          '75%': { transform: 'translateX(-2px)' },
        },
        'fade-in': {
          from: { opacity: '0' },
          to: { opacity: '1' },
        },
        'fade-up': {
          // 注意：入场动画不碰 opacity —— 浏览器在后台会把动画停在首帧，
          // 若首帧 opacity:0 就会出现"内容已加载但看不见、还占位"的空洞。
          from: { transform: 'translateY(6px)' },
          to: { transform: 'translateY(0)' },
        },
        'scale-in': {
          from: { transform: 'scale(0.985)' },
          to: { transform: 'scale(1)' },
        },
        'slide-in-right': {
          from: { transform: 'translateX(24px)', opacity: '0' },
          to: { transform: 'translateX(0)', opacity: '1' },
        },
        'slide-in-bottom': {
          from: { transform: 'translateY(12px)', opacity: '0' },
          to: { transform: 'translateY(0)', opacity: '1' },
        },
        'pulse-dot': {
          '0%': { transform: 'scale(0.85)', opacity: '0.9' },
          '70%': { transform: 'scale(2.2)', opacity: '0' },
          '100%': { transform: 'scale(2.2)', opacity: '0' },
        },
        shimmer: {
          '100%': { transform: 'translateX(100%)' },
        },
        spin: { to: { transform: 'rotate(360deg)' } },
      },
      animation: {
        shake: 'shake 400ms cubic-bezier(0.36, 0.07, 0.19, 0.97)',
        'fade-in': 'fade-in 160ms ease-out',
        'fade-up': 'fade-up 180ms ease-out',
        'scale-in': 'scale-in 160ms ease-out',
        'slide-in-right': 'slide-in-right 200ms ease-out',
        'slide-in-bottom': 'slide-in-bottom 180ms ease-out',
        'pulse-dot': 'pulse-dot 1.8s cubic-bezier(0.16, 1, 0.3, 1) infinite',
        shimmer: 'shimmer 1.6s infinite',
        spin: 'spin 800ms linear infinite',
      },
    },
  },
  plugins: [],
};
