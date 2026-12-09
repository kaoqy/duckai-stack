'use strict';

const path = require('path');
const webpack = require('webpack');
const HtmlWebpackPlugin = require('html-webpack-plugin');
const MiniCssExtractPlugin = require('mini-css-extract-plugin');

/**
 * 本机 Vite/esbuild 不可用（原生二进制缺失），因此用 webpack 5 + Babel 构建。
 * 产物: admin/dist/index.html + admin/dist/assets/*，publicPath=/assets/（/ 与 /admin 共用同一份资源）。
 */
module.exports = (env, argv = {}) => {
  const isProd = argv.mode !== 'development';

  return {
    mode: isProd ? 'production' : 'development',
    entry: path.resolve(__dirname, 'src/index.tsx'),
    output: {
      path: path.resolve(__dirname, 'dist'),
      filename: 'assets/[name].[contenthash:8].js',
      chunkFilename: 'assets/[name].[contenthash:8].js',
      publicPath: '/',
      clean: true,
      pathinfo: false,
    },
    devtool: isProd ? false : 'eval-cheap-module-source-map',
    resolve: {
      extensions: ['.tsx', '.ts', '.jsx', '.js'],
      alias: { '@': path.resolve(__dirname, 'src') },
    },
    module: {
      rules: [
        {
          test: /\.[jt]sx?$/,
          exclude: /node_modules/,
          use: {
            loader: 'babel-loader',
            options: {
              babelrc: false,
              configFile: false,
              presets: [
                [
                  '@babel/preset-env',
                  { targets: { safari: '15', chrome: '100', firefox: '100' }, modules: false },
                ],
                ['@babel/preset-react', { runtime: 'automatic', development: !isProd }],
                '@babel/preset-typescript',
              ],
              cacheDirectory: true,
            },
          },
        },
        {
          test: /\.css$/,
          use: [
            MiniCssExtractPlugin.loader,
            { loader: 'css-loader', options: { importLoaders: 1 } },
            'postcss-loader',
          ],
        },
        {
          test: /\.(png|jpe?g|gif|svg|webp|woff2?)$/i,
          type: 'asset',
          parser: { dataUrlCondition: { maxSize: 4096 } },
          generator: { filename: 'assets/media/[name].[hash:8][ext]' },
        },
      ],
    },
    plugins: [
      new HtmlWebpackPlugin({
        template: path.resolve(__dirname, 'src/index.html'),
        inject: 'body',
        scriptLoading: 'defer',
        minify: isProd
          ? { collapseWhitespace: true, removeComments: true, removeRedundantAttributes: true }
          : false,
      }),
      new MiniCssExtractPlugin({
        filename: 'assets/[name].[contenthash:8].css',
        chunkFilename: 'assets/[name].[contenthash:8].css',
      }),
      new webpack.DefinePlugin({
        __DEV__: JSON.stringify(!isProd),
      }),
    ],
    optimization: {
      runtimeChunk: 'single',
      splitChunks: {
        chunks: 'all',
        cacheGroups: {
          react: {
            test: /[\\/]node_modules[\\/](react|react-dom|scheduler|react-router|react-router-dom|@remix-run)[\\/]/,
            name: 'react-vendor',
            priority: 40,
            enforce: true,
          },
          charts: {
            test: /[\\/]node_modules[\\/](recharts|d3-[a-z-]+|victory-vendor|internmap|decimal\.js-light|fast-equals)[\\/]/,
            name: 'charts',
            priority: 30,
            enforce: true,
          },
          ui: {
            test: /[\\/]node_modules[\\/](@radix-ui|cmdk|lucide-react|clsx)[\\/]/,
            name: 'ui-vendor',
            priority: 25,
            enforce: true,
          },
          defaultVendors: {
            test: /[\\/]node_modules[\\/]/,
            name: 'vendor',
            priority: 10,
            reuseExistingChunk: true,
          },
        },
      },
    },
    performance: { hints: false },
    stats: 'errors-warnings',
  };
};
