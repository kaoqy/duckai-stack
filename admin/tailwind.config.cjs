'use strict';

/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./src/**/*.{ts,tsx,html}'],
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        // --- 设计系统 §3.1 ---
        bg: '#0B0F14',
        surface: '#111820',
        'surface-2': '#0E151D',
        'surface-3': '#17212C',
        line: 'rgba(255,255,255,0.06)',
        'line-strong': 'rgba(255,255,255,0.12)',
        fg: '#E8EEF4',
        muted: '#9AA7B4',
        faint: '#6E7B89',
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
      boxShadow: {
        card: '0 1px 0 rgba(255,255,255,0.03) inset, 0 10px 30px -18px rgba(0,0,0,0.9)',
        pop: '0 16px 48px -12px rgba(0,0,0,0.75), 0 0 0 1px rgba(255,255,255,0.06)',
        ring: '0 0 0 1px rgba(34,211,165,0.35)',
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
          from: { opacity: '0', transform: 'translateY(6px)' },
          to: { opacity: '1', transform: 'translateY(0)' },
        },
        'scale-in': {
          from: { opacity: '0', transform: 'scale(0.97)' },
          to: { opacity: '1', transform: 'scale(1)' },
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
