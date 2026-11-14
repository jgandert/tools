/** Capture the exact full-image Chromium working pixels for offline studies. */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { decodePNG } = require('./helpers/png.cjs');
const { launchChromium } = require('./helpers/browser.cjs');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

async function capture() {
    if (process.argv.length > 3) throw Error('Usage: node tests/capture-sharp-raster.mjs [output-directory]');
    const destination = resolve(process.argv[2] || join(directory, '..', '.quality-work', 'sharp-chromium'));
    const source = await readFile(join(directory, 'fixtures', 'sharp_geometric_test.png'));
    const original = decodePNG(source);
    if (original.width !== original.height) throw Error('The supplied complete source must remain square');
    const browser = await launchChromium();
    try {
        const page = await browser.newPage();
        const records = [];
        await mkdir(destination, { recursive: true });
        for (const size of [1024, 2000]) {
            const encoded = await page.evaluate(async ({ source, size }) => {
                const image = new Image();
                image.src = `data:image/png;base64,${source}`;
                await image.decode();
                const canvas = document.createElement('canvas');
                canvas.width = canvas.height = size;
                const context = canvas.getContext('2d');
                context.imageSmoothingEnabled = true;
                context.imageSmoothingQuality = 'high';
                // Preserve the complete image and its white background. A crop
                // changes palette evidence and is not the supplied reproducer.
                context.drawImage(image, 0, 0, size, size);
                return canvas.toDataURL('image/png').split(',')[1];
            }, { source: source.toString('base64'), size });
            const png = Buffer.from(encoded, 'base64');
            const image = decodePNG(png);
            if (image.width !== size || image.height !== size) throw Error('Unexpected working raster dimensions');
            const filename = `sharp-${size}-chromium.png`;
            await writeFile(join(destination, filename), png);
            records.push({ filename, width: size, height: size, pngSHA256: hash(png), rgbaSHA256: hash(image.data) });
        }
        const manifest = {
            schemaVersion: 1,
            source: 'sharp_geometric_test.png',
            sourceSHA256: hash(source),
            sourceWidth: original.width,
            sourceHeight: original.height,
            browserName: 'chromium',
            chromium: browser.version(),
            userAgent: await page.evaluate(() => navigator.userAgent),
            platform: process.platform,
            architecture: process.arch,
            captureMethod: 'canvas.drawImage',
            imageSmoothingEnabled: true,
            imageSmoothingQuality: 'high',
            completeImage: true,
            records,
        };
        await writeFile(join(destination, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
        console.log(`Captured full-image Chromium working pixels in ${destination}`);
        console.log(JSON.stringify(manifest, null, 2));
    } finally {
        await browser.close();
    }
}

capture().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
