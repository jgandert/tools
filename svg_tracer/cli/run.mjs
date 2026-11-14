import { mkdir, open, rename, link, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

const sharp = createRequire('/app/package.json')('sharp');

// The source tree is mounted at runtime, including any local modules used by the core.
const { createTracer } = createRequire(import.meta.url)('../tracer.js');
const config = JSON.parse(await Bun.stdin.text());
const tracer = createTracer();
let failed = 0;

async function saveSVG(filename, svg) {
    await mkdir(dirname(filename), { recursive: true });
    const temporary = join(dirname(filename), `.svg-tracer-${randomUUID()}.tmp`);
    try {
        const file = await open(temporary, 'wx');
        try {
            await file.writeFile(svg);
        } finally {
            await file.close();
        }
        if (config.overwrite) {
            await rename(temporary, filename);
        } else {
            // Linking fails if another process created the destination after preflight.
            await link(temporary, filename);
        }
    } finally {
        await unlink(temporary).catch(error => {
            if (error.code !== 'ENOENT') throw error;
        });
    }
}

for (const [index, job] of config.jobs.entries()) {
    try {
        const image = sharp(join('/input', job.input), { pages: 1 });
        const metadata = await image.metadata();
        const rotated = [5, 6, 7, 8].includes(metadata.orientation);
        const height = metadata.pageHeight || metadata.height;
        const outputWidth = rotated ? height : metadata.width;
        const outputHeight = rotated ? metadata.width : height;
        const { data, info } = await image
            .autoOrient()
            .resize(config.maxSize, config.maxSize, { fit: 'inside', withoutEnlargement: true })
            .toColourspace('srgb')
            .ensureAlpha()
            .raw()
            .toBuffer({ resolveWithObject: true });
        const result = tracer.trace({
            width: info.width,
            height: info.height,
            data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength),
        }, { ...config.options, outputWidth, outputHeight });
        await saveSVG(join('/output', job.output), result.svg);
        console.log(`[${index + 1}/${config.jobs.length}] ${job.input} -> ${job.output} (${result.stats.colors} paints, ${result.stats.segments} segments)`);
        for (const warning of result.stats.warnings) console.error(`  ${job.input}: ${warning}`);
    } catch (error) {
        failed++;
        console.error(`Failed: ${job.input}: ${error.message}`);
    }
}

console.log(`${config.jobs.length - failed} succeeded; ${failed} failed.`);
process.exitCode = failed ? 1 : 0;
