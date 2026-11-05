const { merge } = require('webpack-merge');

const baseConfig = require('./webpack.main.config');

module.exports = merge(baseConfig, {
    mode: 'production',
    // The packaged app ships no source maps: they are development aids, and the shell's source
    // does not belong inside app.asar.
    devtool: false
});
