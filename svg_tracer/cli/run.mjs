import { mkdir, lstat, open, rename, link, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { validateTiffAlpha } from './tiff-alpha.mjs';

const sharp = createRequire('/app/package.json')('sharp');

// The source tree is mounted at runtime, including any local modules used by the core.
const { createTracer } = createRequire(import.meta.url)('../tracer.js');
const config = JSON.parse(await Bun.stdin.text());
const tracer = createTracer();
let failed = 0;

async function saveSVG(filename, svg) {
    const directory = dirname(filename);
    await mkdir(directory, { recursive: true });
    let mode;
    if (config.overwrite) {
        try {
            const destination = await lstat(filename);
            if (destination.isFile()) mode = destination.mode & 0o777;
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
    }
    const temporary = join(directory, `.svg-tracer-${randomUUID()}.tmp`);
    const file = await open(temporary, 'wx', mode);
    let closeAttempted = false;
    let renamed = false;
    try {
        await file.writeFile(svg);
        // Restore any existing permission bits filtered out when the stage was created.
        if (mode !== undefined) await file.chmod(mode);
        closeAttempted = true;
        await file.close();
        if (config.overwrite) {
            await rename(temporary, filename);
            renamed = true;
        } else {
            // Linking fails if another process created the destination after preflight.
            await link(temporary, filename);
        }
    } finally {
        if (!closeAttempted) await file.close().catch(error => {
            console.warn(`Warning: could not close temporary file ${temporary}: ${error.message}`);
        });
        if (!renamed) await unlink(temporary).catch(error => {
            if (error.code !== 'ENOENT') console.warn(`Warning: could not remove temporary file ${temporary}: ${error.message}`);
        });
    }
}

for (const [index, job] of config.jobs.entries()) {
    try {
        const filename = join('/input', job.input);
        const image = sharp(filename, { page: 0, pages: 1 });
        const metadata = await image.metadata();
        if (metadata.format === 'tiff') validateTiffAlpha(filename, metadata);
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
        if (info.channels !== 4) {
            throw new Error(`Expected four RGBA channels from ${metadata.format}, received ${info.channels}. Convert the image to an RGB or RGBA PNG.`);
        }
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
