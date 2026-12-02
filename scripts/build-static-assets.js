import path from 'node:path';
import { parseArgs } from 'node:util';
import { serverDirectory } from '../src/server-directory.js';
import { buildStaticAssets } from '../src/static-assets.js';
import getPublicLibConfig from '../webpack.config.js';

const { values } = parseArgs({ options: {
    output: { type: 'string', default: './dist/static-assets' },
    bundles: { type: 'string' },
} });
const webpackConfig = getPublicLibConfig({ forceDist: true });
let bundlesRoot = values.bundles && path.resolve(values.bundles);
if (!bundlesRoot) {
    const { default: webpack } = await import('webpack');
    const compiler = webpack(webpackConfig);
    try {
        await new Promise((resolve, reject) => compiler.run((error, stats) => {
            if (error) reject(error);
            else if (stats.hasErrors()) reject(new Error(stats.toString({ all: false, errors: true })));
            else resolve(stats);
        }));
    } finally {
        await new Promise((resolve, reject) => compiler.close(error => error ? reject(error) : resolve()));
    }
    bundlesRoot = webpackConfig.output.path;
}
const outputRoot = path.resolve(values.output);
const manifest = buildStaticAssets({
    outputRoot,
    bundlesRoot,
    publicRoot: path.join(serverDirectory, 'public'),
    bundleFiles: Object.keys(webpackConfig.entry).map(entry => `${entry}.js`),
});
console.log(`Built ${Object.keys(manifest).length} immutable assets in ${outputRoot}`);
