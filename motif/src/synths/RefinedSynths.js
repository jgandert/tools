// These callbacks are copied into an AudioWorklet with Function#toString.
// Each body therefore owns its constants and DSP, including the small edge
// kernels shared conceptually by the pulse family. No per-sample allocations.
// Glides may spend part of a note above Nyquist. Private oscillators and
// strike envelopes keep running there so they re-enter with the note's age.

function pulse(ctx) {
    const step = ctx.freq / ctx.sampleRate;
    if (!(step > 0 && step < 0.5)) return 0;
    const phase = ctx.p;
    const width = 0.15;
    const gain = 0.90;
    let sample = 0;
    if (step < 0.05) {
        if (!ctx.state.edge) {
            // Integrate a symmetric Blackman-windowed sinc at sixteenth-sample
            // spacing. The table stores the residual between it and a hard step.
            const edge = new Float64Array(161);
            let area = 0;
            for (let i = 1; i < edge.length; i++) {
                const x = (i - 0.5) / 16;
                const w = Math.PI * x / 10;
                const window = 0.42 + 0.5 * Math.cos(w) + 0.08 * Math.cos(2 * w);
                area += window * Math.sin(0.8 * Math.PI * x) / x;
                edge[i] = area;
            }
            for (let i = 0; i < edge.length; i++) edge[i] = 0.5 - 0.5 * edge[i] / area;
            ctx.state.edge = edge;
        }
        sample = (phase < width ? 1 : 0) - width;
        // Apply the signed residual to each edge independently.
        for (let edge = 0; edge < 2; edge++) {
            let distance = phase - edge * width;
            distance -= Math.floor(distance + 0.5);
            const x = Math.abs(distance) * 16 / step;
            if (x >= 160) continue;
            const index = Math.floor(x);
            const curve = ctx.state.edge;
            const correction = curve[index] + (x - index) * (curve[index + 1] - curve[index]);
            sample += (edge === 0) === (distance >= 0) ? -correction : correction;
        }
    }
    if (step > 0.032) {
        // Fourier coefficients of the centered rectangle. The last partials
        // fade continuously as a glide carries them beyond the passband.
        const angle = 2 * Math.PI * (phase - 0.5 * width);
        const cos = Math.cos(angle);
        let previous = 1;
        let current = cos;
        let sum = 0;
        if (!ctx.state.weights) {
            const weights = new Float64Array(16);
            for (let h = 1; h < weights.length; h++) {
                weights[h] = 2 * Math.sin(Math.PI * h * width) / (Math.PI * h);
            }
            ctx.state.weights = weights;
        }
        for (let h = 1; h * step < 0.49; h++) {
            const u = Math.min(1, (0.49 - h * step) / 0.14);
            const rolloff = u * u * (3 - 2 * u);
            sum += ctx.state.weights[h] * current * rolloff;
            const next = 2 * cos * current - previous;
            previous = current;
            current = next;
        }
        const blend = Math.min(1, (step - 0.032) / 0.018);
        sample += blend * (sum - sample);
    }
    return sample * gain;
}

function chipPulse(ctx) {
    const step = ctx.freq / ctx.sampleRate;
    if (!(step > 0 && step < 0.5)) return 0;
    const phase = ctx.p;
    const width = 0.25;
    const gain = 1.00;
    let sample = 0;
    if (step < 0.05) {
        if (!ctx.state.edge) {
            // Integrate a symmetric Blackman-windowed sinc at sixteenth-sample
            // spacing. The table stores the residual between it and a hard step.
            const edge = new Float64Array(161);
            let area = 0;
            for (let i = 1; i < edge.length; i++) {
                const x = (i - 0.5) / 16;
                const w = Math.PI * x / 10;
                const window = 0.42 + 0.5 * Math.cos(w) + 0.08 * Math.cos(2 * w);
                area += window * Math.sin(0.8 * Math.PI * x) / x;
                edge[i] = area;
            }
            for (let i = 0; i < edge.length; i++) edge[i] = 0.5 - 0.5 * edge[i] / area;
            ctx.state.edge = edge;
        }
        sample = (phase < width ? 1 : 0) - width;
        // Apply the signed residual to each edge independently.
        for (let edge = 0; edge < 2; edge++) {
            let distance = phase - edge * width;
            distance -= Math.floor(distance + 0.5);
            const x = Math.abs(distance) * 16 / step;
            if (x >= 160) continue;
            const index = Math.floor(x);
            const curve = ctx.state.edge;
            const correction = curve[index] + (x - index) * (curve[index + 1] - curve[index]);
            sample += (edge === 0) === (distance >= 0) ? -correction : correction;
        }
    }
    if (step > 0.032) {
        // Fourier coefficients of the centered rectangle. The last partials
        // fade continuously as a glide carries them beyond the passband.
        const angle = 2 * Math.PI * (phase - 0.5 * width);
        const cos = Math.cos(angle);
        let previous = 1;
        let current = cos;
        let sum = 0;
        if (!ctx.state.weights) {
            const weights = new Float64Array(16);
            for (let h = 1; h < weights.length; h++) {
                weights[h] = 2 * Math.sin(Math.PI * h * width) / (Math.PI * h);
            }
            ctx.state.weights = weights;
        }
        for (let h = 1; h * step < 0.49; h++) {
            const u = Math.min(1, (0.49 - h * step) / 0.14);
            const rolloff = u * u * (3 - 2 * u);
            sum += ctx.state.weights[h] * current * rolloff;
            const next = 2 * cos * current - previous;
            previous = current;
            current = next;
        }
        const blend = Math.min(1, (step - 0.032) / 0.018);
        sample += blend * (sum - sample);
    }
    return sample * gain;
}

function pwmSweep(ctx) {
    const step = ctx.freq / ctx.sampleRate;
    if (!(step > 0) || !Number.isFinite(step)) return 0;
    const width = 0.5 + 0.4 * Math.sin(3 * ctx.t);
    const fallingStep = Math.abs(step - (width - (ctx.state.previousWidth ?? width)));
    ctx.state.previousWidth = width;
    if (step >= 0.49) return 0;
    const phase = ctx.p;
    const gain = 0.70 / Math.max(width, 1 - width);
    let sample = 0;
    if (step < 0.05) {
        if (!ctx.state.edge) {
            // Integrate a symmetric Blackman-windowed sinc at sixteenth-sample
            // spacing. The table stores the residual between it and a hard step.
            const edge = new Float64Array(161);
            let area = 0;
            for (let i = 1; i < edge.length; i++) {
                const x = (i - 0.5) / 16;
                const w = Math.PI * x / 10;
                const window = 0.42 + 0.5 * Math.cos(w) + 0.08 * Math.cos(2 * w);
                area += window * Math.sin(0.8 * Math.PI * x) / x;
                edge[i] = area;
            }
            for (let i = 0; i < edge.length; i++) edge[i] = 0.5 - 0.5 * edge[i] / area;
            ctx.state.edge = edge;
        }
        sample = (phase < width ? 1 : 0) - width;
        // Apply the signed residual to each edge independently.
        for (let edge = 0; edge < 2; edge++) {
            let distance = phase - edge * width;
            distance -= Math.floor(distance + 0.5);
            const x = Math.abs(distance) * 16 / (edge === 0 ? step : Math.max(1e-12, fallingStep));
            if (x >= 160) continue;
            const index = Math.floor(x);
            const curve = ctx.state.edge;
            const correction = curve[index] + (x - index) * (curve[index + 1] - curve[index]);
            sample += (edge === 0) === (distance >= 0) ? -correction : correction;
        }
    }
    if (step > 0.032) {
        // Fourier coefficients of the centered rectangle. The last partials
        // fade continuously as a glide carries them beyond the passband.
        const angle = 2 * Math.PI * (phase - 0.5 * width);
        const cos = Math.cos(angle);
        let previous = 1;
        let current = cos;
        let sum = 0;
        const widthCos = Math.cos(Math.PI * width);
        let lastWidthSin = 0;
        let widthSin = Math.sin(Math.PI * width);
        for (let h = 1; h * step < 0.49; h++) {
            const u = Math.min(1, (0.49 - h * step) / 0.14);
            const rolloff = u * u * (3 - 2 * u);
            sum += (2 / Math.PI) * widthSin / h * current * rolloff;
            const nextWidthSin = 2 * widthCos * widthSin - lastWidthSin;
            lastWidthSin = widthSin;
            widthSin = nextWidthSin;
            const next = 2 * cos * current - previous;
            previous = current;
            current = next;
        }
        const blend = Math.min(1, (step - 0.032) / 0.018);
        sample += blend * (sum - sample);
    }
    return sample * gain;
}

function supersaw(ctx) {
    const s = ctx.state;
    const baseStep = ctx.freq / ctx.sampleRate;
    if (!(baseStep > 0) || !Number.isFinite(baseStep)) return 0;
    if (!s.phase) {
        // Integrate a symmetric Blackman-windowed sinc at sixteenth-sample
        // spacing. The table stores the residual between it and a hard step.
        const edge = new Float64Array(161);
        let area = 0;
        for (let i = 1; i < edge.length; i++) {
            const x = (i - 0.5) / 16;
            const w = Math.PI * x / 10;
            const window = 0.42 + 0.5 * Math.cos(w) + 0.08 * Math.cos(2 * w);
            area += window * Math.sin(0.8 * Math.PI * x) / x;
            edge[i] = area;
        }
        for (let i = 0; i < edge.length; i++) edge[i] = 0.5 - 0.5 * edge[i] / area;
        ctx.state.edge = edge;
        // Each side pair opens symmetrically around the center's zero crossing.
        s.phase = [0.50, 0.14, 0.86, 0.33, 0.67];
        s.ratio = [1, 1.007, 0.993, 1.015, 0.985];
        s.weight = [0.34, 0.205, 0.205, 0.125, 0.125];
    }
    let mix = 0;
    for (let i = 0; i < 5; i++) {
        const step = baseStep * s.ratio[i];
        const phase = s.phase[i];
        s.phase[i] = phase + step - Math.floor(phase + step);
        if (step >= 0.49) continue;
        let saw = 0;
        if (step < 0.05) {
            saw = 2 * phase - 1;
            const distance = phase < 0.5 ? phase : phase - 1;
            const x = Math.abs(distance) * 16 / step;
            if (x < 160) {
                const index = Math.floor(x);
                const correction = 2 * (s.edge[index] + (x - index) * (s.edge[index + 1] - s.edge[index]));
                saw += distance >= 0 ? correction : -correction;
            }
        }
        if (step > 0.032) {
            const angle = 2 * Math.PI * phase;
            const twiceCos = 2 * Math.cos(angle);
            let previous = 0;
            let current = Math.sin(angle);
            let sum = 0;
            for (let h = 1; h * step < 0.49; h++) {
                const u = Math.min(1, (0.49 - h * step) / 0.14);
                sum -= (2 / Math.PI) * current * (u * u * (3 - 2 * u)) / h;
                const next = twiceCos * current - previous;
                previous = current;
                current = next;
            }
            saw += Math.min(1, (step - 0.032) / 0.018) * (sum - saw);
        }
        mix += s.weight[i] * saw;
    }
    return 0.88 * mix;
}

function bassReese(ctx) {
    const s = ctx.state;
    const sr = ctx.sampleRate;
    const baseStep = ctx.freq / sr;
    if (!(baseStep > 0) || !Number.isFinite(baseStep)) return 0;
    if (!s.phase) {
        // Integrate a symmetric Blackman-windowed sinc at sixteenth-sample
        // spacing. The table stores the residual between it and a hard step.
        const edge = new Float64Array(161);
        let area = 0;
        for (let i = 1; i < edge.length; i++) {
            const x = (i - 0.5) / 16;
            const w = Math.PI * x / 10;
            const window = 0.42 + 0.5 * Math.cos(w) + 0.08 * Math.cos(2 * w);
            area += window * Math.sin(0.8 * Math.PI * x) / x;
            edge[i] = area;
        }
        for (let i = 0; i < edge.length; i++) edge[i] = 0.5 - 0.5 * edge[i] / area;
        ctx.state.edge = edge;
        s.phase = [0.50, 0.18, 0.82];
        s.ratio = [1, 0.99596, 1.00405];
        s.sub = 0;
        s.band = 0;
        s.low = 0;
        s.tick = 0;
        s.g = 0;
    }
    let saws = 0;
    for (let i = 0; i < 3; i++) {
        const step = baseStep * s.ratio[i];
        const phase = s.phase[i];
        s.phase[i] = phase + step - Math.floor(phase + step);
        if (step >= 0.49) continue;
        let saw = 0;
        if (step < 0.05) {
            saw = 2 * phase - 1;
            const distance = phase < 0.5 ? phase : phase - 1;
            const x = Math.abs(distance) * 16 / step;
            if (x < 160) {
                const index = Math.floor(x);
                const correction = 2 * (s.edge[index] + (x - index) * (s.edge[index + 1] - s.edge[index]));
                saw += distance >= 0 ? correction : -correction;
            }
        }
        if (step > 0.032) {
            const angle = 2 * Math.PI * phase;
            const twiceCos = 2 * Math.cos(angle);
            let previous = 0;
            let current = Math.sin(angle);
            let sum = 0;
            for (let h = 1; h * step < 0.49; h++) {
                const u = Math.min(1, (0.49 - h * step) / 0.14);
                sum -= (2 / Math.PI) * current * (u * u * (3 - 2 * u)) / h;
                const next = twiceCos * current - previous;
                previous = current;
                current = next;
            }
            saw += Math.min(1, (step - 0.032) / 0.018) * (sum - saw);
        }
        saws += (i === 0 ? 0.44 : 0.28) * saw;
    }

    // Matched-coefficient TPT low-pass keeps the growl under control on bends.
    // Interpolate the slow cutoff modulation across each control interval.
    if (s.tick === 0) {
        const cutoff = Math.min(sr * 0.16, Math.max(30, ctx.freq
            * Math.pow(2, 2.2 + 1.2 * Math.sin(2 * Math.PI * 0.85 * ctx.t))));
        const target = Math.tan(Math.PI * cutoff / sr);
        if (!s.g) s.g = target;
        s.gStep = (target - s.g) / 16;
        s.tick = 16;
    }
    s.tick--;
    s.g += s.gStep;
    const band = (s.band + s.g * (saws - s.low)) / (1 + s.g * (s.g + 0.95));
    const low = s.low + s.g * band;
    s.band = 2 * band - s.band;
    s.low = 2 * low - s.low;
    // Let the filter settle after an upward bend, including long silent holds.
    if (baseStep >= 0.5 && Math.abs(s.band) + Math.abs(s.low) < 1e-18) s.band = s.low = 0;
    const driveMix = Math.min(1, Math.max(0, (0.04 - baseStep) / 0.03));
    const growl = low + driveMix * (Math.tanh(2.1 * low) - low);
    const subStep = 0.5 * baseStep;
    const subGain = Math.min(1, Math.max(0, (0.49 - subStep) / 0.12));
    const sub = Math.sin(2 * Math.PI * s.sub) * subGain;
    s.sub += subStep;
    s.sub -= Math.floor(s.sub);
    // The sub is already silent here. Fade any stored low-pass response on
    // a fast upward bend so crossing the final cutoff does not chop a sample.
    const tailBand = Math.min(1, Math.max(0, (1 - baseStep) / 0.02));
    return 0.50 * growl * tailBand * tailBand * (3 - 2 * tailBand) + 0.36 * sub;
}

function stringsEnsemble(ctx) {
    const s = ctx.state;
    const sr = ctx.sampleRate;
    const baseStep = ctx.freq / sr;
    if (!(baseStep > 0) || !Number.isFinite(baseStep)) return 0;
    if (!s.phase) {
        // Integrate a symmetric Blackman-windowed sinc at sixteenth-sample
        // spacing. The table stores the residual between it and a hard step.
        const edge = new Float64Array(161);
        let area = 0;
        for (let i = 1; i < edge.length; i++) {
            const x = (i - 0.5) / 16;
            const w = Math.PI * x / 10;
            const window = 0.42 + 0.5 * Math.cos(w) + 0.08 * Math.cos(2 * w);
            area += window * Math.sin(0.8 * Math.PI * x) / x;
            edge[i] = area;
        }
        for (let i = 0; i < edge.length; i++) edge[i] = 0.5 - 0.5 * edge[i] / area;
        ctx.state.edge = edge;
        s.phase = [0.06, 0.23, 0.51, 0.78];
        s.ratio = [0.9955, 0.9985, 1.0015, 1.0045];
        s.lfo = [0, 0.31, 0.57, 0.83];
        s.speed = [0.7 / sr, 2.3 / sr, 4.1 / sr, 5.6 / sr];
        s.low1 = s.low2 = s.noiseLow = s.noiseHigh = 0;
        s.seed = (0x4ab392cf ^ Math.round(ctx.freq * 17)) | 1;
        s.shimmerHigh = 1 - Math.exp(-2 * Math.PI * Math.min(4900 / sr, 0.35));
        s.shimmerLow = 1 - Math.exp(-2 * Math.PI * Math.min(1200 / sr, 0.15));
        s.lastFreq = -1;
    }
    if (s.lastFreq !== ctx.freq) {
        const cutoff = Math.min(0.31, (1000 + 5.6 * ctx.freq) / sr);
        s.tilt = 1 - Math.exp(-2 * Math.PI * cutoff);
        const bowBand = Math.min(1, Math.max(0, (0.49 - baseStep) / 0.10));
        s.bowGain = bowBand * bowBand * (3 - 2 * bowBand);
        // Even the lowest detune has left the passband above 0.495. Only
        // the memory of the two-pole filter needs this final fade.
        const tailBand = Math.min(1, Math.max(0, (0.5 - baseStep) / 0.005));
        s.tailGain = tailBand * tailBand * (3 - 2 * tailBand);
        s.lastFreq = ctx.freq;
    }

    let saws = 0;
    for (let i = 0; i < 4; i++) {
        const lfo = s.lfo[i];
        const vibrato = Math.abs(4 * lfo - 2) - 1;
        s.lfo[i] = lfo + s.speed[i] - Math.floor(lfo + s.speed[i]);
        const step = baseStep * (s.ratio[i] + 0.00165 * vibrato);
        const phase = s.phase[i];
        s.phase[i] = phase + step - Math.floor(phase + step);
        if (step >= 0.49) continue;
        let saw = 0;
        if (step < 0.05) {
            saw = 2 * phase - 1;
            const distance = phase < 0.5 ? phase : phase - 1;
            const x = Math.abs(distance) * 16 / step;
            if (x < 160) {
                const index = Math.floor(x);
                const correction = 2 * (s.edge[index] + (x - index) * (s.edge[index + 1] - s.edge[index]));
                saw += distance >= 0 ? correction : -correction;
            }
        }
        if (step > 0.032) {
            const angle = 2 * Math.PI * phase;
            const twiceCos = 2 * Math.cos(angle);
            let previous = 0;
            let current = Math.sin(angle);
            let sum = 0;
            for (let h = 1; h * step < 0.49; h++) {
                const u = Math.min(1, (0.49 - h * step) / 0.14);
                sum -= (2 / Math.PI) * current * (u * u * (3 - 2 * u)) / h;
                const next = twiceCos * current - previous;
                previous = current;
                current = next;
            }
            saw += Math.min(1, (step - 0.032) / 0.018) * (sum - saw);
        }
        saws += 0.25 * saw;
    }
    s.low1 += s.tilt * (saws - s.low1);
    s.low2 += s.tilt * (s.low1 - s.low2);
    // Air across the bows. Band edges remain fixed in Hz at different rates.
    s.seed ^= s.seed << 13;
    s.seed ^= s.seed >>> 17;
    s.seed ^= s.seed << 5;
    const noise = s.seed / 2147483648;
    s.noiseHigh += s.shimmerHigh * (noise - s.noiseHigh);
    s.noiseLow += s.shimmerLow * (noise - s.noiseLow);
    const bow = 0.013 * (s.noiseHigh - s.noiseLow) * s.bowGain;
    const swell = Math.min(1, Math.max(0, ctx.t * 2));
    return (0.84 * s.low2 * s.tailGain + bow) * swell * swell * (3 - 2 * swell);
}

function padChoir(ctx) {
    const s = ctx.state;
    const sr = ctx.sampleRate;
    const baseStep = ctx.freq / sr;
    if (!(baseStep > 0) || !Number.isFinite(baseStep)) return 0;
    if (!s.phase) {
        s.phase = [0.07, 0.18];
        s.g = [0, 0, 0];
        s.gStep = [0, 0, 0];
        s.band = [0, 0, 0];
        s.low = [0, 0, 0];
        s.damping = [0.28, 0.24, 0.20];
        s.level = [0.95, 0.67, 0.29];
        s.tick = 0;
        s.seed = (0x4ab703f1 ^ Math.round(ctx.freq * 31)) | 1;
        s.lastNoise = 0;
    }

    // Independent glottal phases and a delayed vibrato onset make a sustained
    // vowel move even while its envelope is held. Formants stay in Hz on bends.
    if (s.tick === 0) {
        const time = ctx.t;
        const mouth = Math.sin(2 * Math.PI * 0.23 * time);
        const breath = Math.sin(2 * Math.PI * 0.13 * time + 0.4);
        const vibrato = Math.min(1, Math.max(0, (time - 0.12) * 2.5));
        const ratioA = 1 + 0.0012 * vibrato * Math.sin(2 * Math.PI * 4.7 * time);
        const ratioB = 0.9981 + 0.0014 * vibrato * Math.sin(2 * Math.PI * 5.1 * time + 1);
        if (s.pitchA === undefined) {
            s.pitchA = ratioA;
            s.pitchB = ratioB;
        }
        s.pitchStepA = (ratioA - s.pitchA) / 32;
        s.pitchStepB = (ratioB - s.pitchB) / 32;
        for (let i = 0; i < 3; i++) {
            const hz = i === 0 ? 730 + 17 * mouth : i === 1 ? 1090 - 24 * mouth : 2470 + 51 * breath;
            const target = Math.tan(Math.PI * Math.min(0.35, hz / sr));
            if (!s.g[i]) s.g[i] = target;
            s.gStep[i] = (target - s.g[i]) / 32;
        }
        s.tick = 32;
    }
    s.tick--;
    s.pitchA += s.pitchStepA;
    s.pitchB += s.pitchStepB;

    let voice = 0;
    let foundation = 0;
    for (let i = 0; i < 2; i++) {
        const phase = s.phase[i];
        const step = baseStep * (i === 0 ? s.pitchA : s.pitchB);
        s.phase[i] = phase + step - Math.floor(phase + step);
        if (step >= 0.5) continue;
        const angle = 2 * Math.PI * phase;
        const sine = Math.sin(angle);
        let glottal = 1 - 2 * phase;
        const distance = phase < 0.5 ? phase : phase - 1;
        const edge = Math.max(0, 1 - Math.abs(distance) / step);
        glottal += distance < 0 ? edge * edge : -edge * edge;
        if (step > 0.035) {
            const twiceCos = 2 * Math.cos(angle);
            let previous = 0;
            let current = sine;
            let harmonicSum = 0;
            for (let h = 1; h * step < 0.49; h++) {
                const u = Math.min(1, (0.49 - h * step) / 0.15);
                harmonicSum += (2 / Math.PI) * current * (u * u * (3 - 2 * u)) / h;
                const next = twiceCos * current - previous;
                previous = current;
                current = next;
            }
            glottal += Math.min(1, (step - 0.035) / 0.04) * (harmonicSum - glottal);
        }
        const weight = i === 0 ? 0.72 : 0.28;
        voice += weight * glottal;
        // The raw sine also drives the formants. Fade its excitation up to
        // Nyquist so their stored energy stays continuous on a return glide.
        const u = Math.min(1, (0.5 - step) / 0.01);
        foundation += weight * sine * u * u * (3 - 2 * u);
    }
    s.seed ^= s.seed << 13;
    s.seed ^= s.seed >>> 17;
    s.seed ^= s.seed << 5;
    const noise = s.seed / 2147483648;
    const excitation = voice - 0.12 * foundation + 0.013 * (noise - s.lastNoise);
    s.lastNoise = noise;

    let vowel = 0;
    for (let i = 0; i < 3; i++) {
        const g = s.g[i] += s.gStep[i];
        const k = s.damping[i];
        const band = (s.band[i] + g * (excitation - s.low[i])) / (1 + g * (g + k));
        const low = s.low[i] + g * band;
        s.band[i] = 2 * band - s.band[i];
        s.low[i] = 2 * low - s.low[i];
        vowel += s.level[i] * k * band; // k gives each resonator unit peak gain.
    }
    const swell = Math.min(1, Math.max(0, 2 * ctx.t));
    const nearNyquist = Math.min(1, Math.max(0, (0.49 - baseStep) / 0.12));
    const voiced = 0.18 * foundation + Math.min(1.22, 0.83 + 75 / (ctx.freq + 40)) * vowel;
    return voiced * swell * swell * (3 - 2 * swell) * nearNyquist;
}

function fmEpiano(ctx) {
    const s = ctx.state;
    const step = ctx.freq / ctx.sampleRate;
    if (!(step > 0 && step < 0.5)) return 0;
    if (s.lastStep !== step) {
        if (!s.rolloff) s.rolloff = new Float64Array(11);
        for (let h = 1; h <= 10; h++) {
            const u = Math.max(0, Math.min(1, (0.49 - h * step) / 0.10));
            s.rolloff[h] = u * u * (3 - 2 * u);
        }
        s.lastStep = step;
    }
    // The first three sideband pairs of 3:1 phase modulation make the reed
    // bark on a hard strike. Each pair decays into a longer-lived body tone.
    const velocity = Number.isFinite(ctx.velocity) ? Math.min(1, Math.max(0, ctx.velocity)) : 1;
    const age = Math.max(0, ctx.t);
    const index = (0.24 + 1.05 * velocity) * Math.exp(-age * 5.5) + 0.12 * Math.exp(-age * 1.4);
    const u = 0.5 * index;
    const z = u * u;
    const j0 = 1 - z * (1 - z * (0.25 - z / 36));
    const j1 = u * (1 - z * (0.5 - z * (1 / 12 - z / 144)));
    const j2 = 0.5 * z * (1 - z * (1 / 3 - z / 24));
    const j3 = u * z * (1 - z * (0.25 - z / 40)) / 6;

    const angle = 2 * Math.PI * ctx.p;
    const sine = Math.sin(angle);
    const cos = Math.cos(angle);
    const sin2 = 2 * sine * cos;
    const cos2 = 2 * cos * cos - 1;
    const sin4 = 2 * sin2 * cos2;
    const twiceCos3 = 2 * cos * (4 * cos * cos - 3);
    const sin5 = twiceCos3 * sin2 + sine;
    const sin7 = twiceCos3 * sin4 - sine;
    const sin8 = twiceCos3 * sin5 - sin2;
    const sin10 = twiceCos3 * sin7 - sin4;
    const w = s.rolloff;
    const reed = (0.22 + 0.78 * j0) * sine * w[1]
        + 0.78 * (j1 * (w[2] * sin2 + w[4] * sin4)
            + j2 * (w[7] * sin7 - w[5] * sin5) + j3 * (w[8] * sin8 + w[10] * sin10));
    const envelope = 0.73 * Math.exp(-age / 1.05) + 0.27 * Math.exp(-age / 2.8);
    return 0.76 * envelope * reed;
}

function keysFmHq(ctx) {
    const s = ctx.state;
    const step = ctx.freq / ctx.sampleRate;
    if (!(step > 0 && step < 0.5)) return 0;
    if (s.lastStep !== step) {
        if (!s.rolloff) s.rolloff = new Float64Array(8);
        for (let i = 0; i < 8; i++) {
            const harmonic = 2 * i + 1;
            const u = Math.max(0, Math.min(1, (0.49 - harmonic * step) / 0.12));
            s.rolloff[i] = u * u * (3 - 2 * u);
        }
        s.lastStep = step;
    }
    const velocity = Number.isFinite(ctx.velocity) ? Math.min(1, Math.max(0, ctx.velocity)) : 1;
    const age = Math.max(0, ctx.t);
    const body = 0.74 * Math.exp(-age / 0.92) + 0.26 * Math.exp(-age / 2.7);
    const transient = Math.exp(-age * 13);
    const strike = velocity * velocity;
    // Positive and negative sidebands of the original 2:1 body operator
    // coincide at odd harmonics. Evaluate their signed Bessel coefficients so
    // partials can leave the passband individually, including during a glide.
    const index = (0.38 + 1.45 * velocity) * Math.exp(-age * 3.2) + 0.16 * body;
    const u = 0.5 * index;
    const z = u * u;
    const j0 = 1 - z * (1 - z * (0.25 - z * (1 / 36 - z / 576)));
    const j1 = u * (1 - z * (0.5 - z * (1 / 12 - z * (1 / 144 - z / 2880))));
    const j2 = 0.5 * z * (1 - z * (1 / 3 - z * (1 / 24 - z / 360)));
    const j3 = u * z * (1 - z * (0.25 - z * (1 / 40 - z / 720))) / 6;
    const j4 = z * z * (1 - z * (0.2 - z / 60)) / 24;
    const j5 = z * z * u * (1 - z / 6) / 120;
    const tine = (0.08 + 0.92 * strike) * transient;
    const sine = Math.sin(2 * Math.PI * ctx.p);
    const twiceCos2 = 2 - 4 * sine * sine;
    const sin3 = sine * (twiceCos2 + 1);
    const sin5 = twiceCos2 * sin3 - sine;
    const sin7 = twiceCos2 * sin5 - sin3;
    const sin9 = twiceCos2 * sin7 - sin5;
    const sin11 = twiceCos2 * sin9 - sin7;
    const sin13 = twiceCos2 * sin11 - sin9;
    const sin15 = twiceCos2 * sin13 - sin11;
    const w = s.rolloff;
    const core = (j0 + j1) * w[0] * sine + (j1 - j2) * w[1] * sin3
        + (j2 + j3) * w[2] * sin5 + (j3 - j4) * w[3] * sin7
        + (j4 + j5) * w[4] * sin9 + j5 * w[5] * sin11;
    // A 14:1 tine colors a 1:1 carrier at 13x and 15x. Lower strike
    // components preserve some glass above the register where that pair fades.
    const bell = 0.055 * w[3] * sin7 + 0.048 * w[4] * sin9
        + 0.17 * w[6] * sin13 + 0.16 * w[7] * sin15;
    return 0.67 * body * core + tine * bell;
}

function karplusStrong(ctx) {
    const s = ctx.state;
    const sr = ctx.sampleRate;
    const step = ctx.freq / sr;
    if (!(step > 0) || !Number.isFinite(step)) return 0;
    if (!s.ring) {
        // A fixed ring covers the worklet's full 20 Hz lower limit plus a
        // sub-octave margin. A downward bend never reallocates or resets it.
        let capacity = 16;
        const longest = Math.min(65530, sr / 8);
        while (capacity < longest + 5) capacity *= 2;
        const ring = new Float32Array(capacity);
        const count = Math.max(4, Math.min(capacity - 4, Math.round(1 / step)));
        const velocity = Number.isFinite(ctx.velocity) ? Math.min(1, Math.max(0, ctx.velocity)) : 1;
        const pick = 0.24 - 0.07 * velocity;
        // The pickup is silent above 0.49 cycles/sample. Give those strikes
        // the same short-string texture so rounding an inaudible pitch does
        // not select a different noise burst for a later downward bend.
        const textureHz = Math.min(ctx.freq, 0.49 * sr);
        let seed = (0x4ab724d1 ^ Math.round(textureHz * 811)) | 1;
        let last = 0;
        let sum = 0;
        for (let i = 0; i < count; i++) {
            let phase = i / count + 0.5 * pick;
            phase -= Math.floor(phase);
            const displacement = 2 * (phase < pick ? phase / pick : (1 - phase) / (1 - pick)) - 1;
            seed ^= seed << 13;
            seed ^= seed >>> 17;
            seed ^= seed << 5;
            const white = seed / 2147483648;
            const texture = (0.13 + 0.19 * velocity) * (0.72 * white + 0.28 * last);
            last = white;
            const value = 0.54 * displacement + texture;
            ring[capacity - count + i] = value;
            sum += value;
        }
        const mean = sum / count;
        // A short string has fewer playable modes under the contact point.
        // Smooth its initial shape circularly, before the dispersive allpass
        // can concentrate a handful of full-band noise samples into spikes.
        const contact = 0.24 * Math.min(1, Math.max(0, (step - 0.015) / 0.065));
        const first = ring[capacity - count];
        let previous = ring[capacity - 1], current = first;
        for (let i = capacity - count; i < capacity; i++) {
            const next = i + 1 < capacity ? ring[i + 1] : first;
            ring[i] = current + contact * (previous + next - 2 * current) - mean;
            previous = current;
            current = next;
        }
        // Fill the earlier history too. Even a fast first-cycle downward bend
        // finds a continuous excitation instead of alternating signal/silence.
        let filled = count;
        while (filled < capacity) {
            const n = Math.min(filled, capacity - filled);
            ring.copyWithin(capacity - filled - n, capacity - n);
            filled += n;
        }
        s.ring = ring;
        s.mask = capacity - 1;
        s.write = 0;
        s.lastFreq = -1;
        s.dcPole = Math.exp(-2 * Math.PI * 7 / sr);
        s.dcInput = s.dcOutput = 0;
        s.modalAmplitude = 0.43;
        s.heldMode = 0;
        s.modalRelax = Math.exp(-1 / (0.32 * sr));
    }

    let fastBend = 0;
    if (s.lastFreq !== ctx.freq) {
        const period = Math.min(s.mask - 4, Math.max(3, 1 / step));
        // The symmetric loss filter costs one sample. Tune the first-order
        // allpass's phase at the fundamental, keeping its fractional delay
        // in [0.5, 1.5) to avoid a long high-frequency settling transient.
        const delay = period - 1;
        if (s.delay !== undefined) {
            fastBend = Math.min(1, Math.max(0, (Math.abs(delay - s.delay) - 0.18) / 0.52));
        }
        s.delay = delay;
        s.whole = Math.floor(delay - 0.5);
        const fraction = delay - s.whole;
        const tangentRatio = Math.tan(Math.PI * fraction / period) / Math.tan(Math.PI / period);
        s.allpass = (1 - tangentRatio) / (1 + tangentRatio);

        const hz = sr / period;
        const t60 = 0.82 + 3.8 / (1 + hz / 290);
        const target = Math.exp(-6.907755278982137 / (hz * t60));
        const sin = Math.sin(Math.PI / period);
        const loss = 4 * sin * sin;
        s.blur = Math.min(0.23, 0.48 * (1 - target) / loss);
        s.feedback = target / (1 - s.blur * loss);
        s.modalLoss = Math.exp(-6.907755278982137 / (sr * t60));
        const modal = Math.min(1, Math.max(0, (step - 0.18) / 0.14));
        s.modalTarget = modal * modal * (3 - 2 * modal);
        s.pickupGain = Math.min(1, Math.max(0, (0.49 - step) / 0.10));
        const tailBand = Math.min(1, Math.max(0, (0.5 - step) / 0.01));
        s.tailGain = tailBand * tailBand * (3 - 2 * tailBand);
        s.lastFreq = ctx.freq;
    }
    const ring = s.ring;
    const mask = s.mask;
    const i = s.write - s.whole;
    if (s.last === undefined) {
        s.last = ring[(i - 1) & mask];
        s.older = ring[(i - 2) & mask];
    }
    let sample = ring[(i - 1) & mask] + s.allpass * (ring[i & mask] - s.last);
    if (fastBend > 0) {
        // A wide, millisecond-scale dive can skip several history samples
        // per audio frame. Use a bounded interpolated tap while it slews since
        // the allpass's previous output belongs to a distant piece of string.
        const whole = Math.floor(s.delay);
        const j = s.write - whole;
        const x = ring[j & mask];
        const linear = x + (s.delay - whole) * (ring[(j - 1) & mask] - x);
        sample += fastBend * (linear - sample);
    }
    const filtered = s.last + s.blur * (sample - 2 * s.last + s.older);
    ring[s.write] = s.feedback * filtered;
    s.older = s.last;
    s.last = sample;
    s.write = (s.write + 1) & mask;

    let result = sample;
    s.modalAmplitude *= s.modalLoss;
    // Keep a tail when the single mode was the dominant source. At lower
    // blends the feedback string already carries the fundamental's phase.
    s.heldMode = Math.max(2 * s.modalTarget - 1, s.heldMode * s.modalRelax);
    const modalMix = Math.max(s.modalTarget, s.heldMode);
    if (modalMix > 0.000001) {
        // Very short strings have too few samples per cycle for a dispersive
        // feedback model. Carry the remaining fundamental through a downward
        // bend as the longer delay takes over. Its energy decays continuously.
        const modal = s.modalAmplitude * Math.sin(2 * Math.PI * ctx.p);
        result += modalMix * (modal - result);
    }
    const opening = Math.min(1, Math.max(0, 1000 * ctx.t));
    // A rapid change in delay can turn some of the stored excitation into
    // DC. Remove it at the pickup, outside the pitch-sensitive feedback loop.
    const pickup = result * opening * s.pickupGain;
    s.dcOutput = pickup - s.dcInput + s.dcPole * s.dcOutput;
    s.dcInput = pickup;
    // Fade the blocker's residual DC after the pickup itself has gone silent.
    return s.dcOutput * s.tailGain;
}

function studioFeltPiano(ctx) {
    const s = ctx.state;
    const sr = ctx.sampleRate;
    const step = ctx.freq / sr;
    if (!(step > 0) || !Number.isFinite(step)) return 0;
    if (!s.real) {
        const v = Number.isFinite(ctx.velocity) ? Math.min(1, Math.max(0, ctx.velocity)) : 1;
        // The three lowest partials have paired strings with slightly different
        // losses. Their beating and two-stage decay continue under held chords.
        const orders = [1, 1, 2, 2, 3, 3, 4, 5, 6, 8, 10, 12];
        const level = [0.34, 0.20, 0.18, 0.095, 0.10, 0.055, 0.083, 0.067, 0.052, 0.034, 0.025, 0.017];
        const tuning = [0.99966, 1.00058, 0.99958, 1.00062, 0.99951, 1.00071, 1, 1, 1, 1, 1, 1];
        const n = orders.length;
        s.real = new Float64Array(n);
        s.imag = new Float64Array(n);
        s.turnReal = new Float64Array(n);
        s.turnImag = new Float64Array(n);
        s.ratio = new Float64Array(n);
        s.loss = new Float64Array(n);
        s.inBand = new Float64Array(n);
        const stiffness = 0.00009 + 0.00018 * ctx.freq / (ctx.freq + 1100);
        const hammer = 0.105 + 0.035 * (1 - v);
        const t60 = 1.25 + 4.2 / (1 + ctx.freq / 290);
        // Three 60 dB decay times of the longest-lived coupled string.
        s.framesLeft = Math.ceil(3 * t60 * 1.65 * sr);
        for (let i = 0; i < n; i++) {
            const h = orders[i];
            const soft = 1 / (1 + (0.03 + 0.50 * (1 - v)) * (h - 1));
            const strike = Math.sin(Math.PI * h * hammer) / (Math.PI * h * hammer);
            s.ratio[i] = tuning[i] * h * Math.sqrt((1 + stiffness * h * h) / (1 + stiffness));
            s.real[i] = level[i] * soft * strike;
            const coupled = i < 6 && i % 2 === 1 ? 1.65 : 1;
            s.loss[i] = Math.exp(-6.907755279 * (1 + 0.37 * (h - 1)) / (sr * t60 * coupled));
        }
        s.hammer = 0.009 + 0.027 * v * v;
        s.hammerLoss = Math.exp(-1 / (0.0105 * sr));
        s.noise = 0;
        s.seed = (0x4ab79c3b ^ Math.round(ctx.freq * 73)) | 1;
        s.hammerTone = 1 - Math.exp(-2 * Math.PI * Math.min(0.35, (850 + 1550 * v) / sr));
        s.opening = 0;
        s.openRate = 1 - Math.exp(-1 / ((0.0038 - 0.0021 * v) * sr));
        s.lastStep = -1;
    }
    if (s.framesLeft === 0) return 0;
    s.framesLeft--;
    if (s.lastStep !== step) {
        for (let i = 0; i < s.ratio.length; i++) {
            const increment = step * s.ratio[i];
            const angle = 2 * Math.PI * increment;
            s.turnReal[i] = s.loss[i] * Math.cos(angle);
            s.turnImag[i] = s.loss[i] * Math.sin(angle);
            const u = Math.min(1, Math.max(0, (0.49 - increment) / 0.12));
            s.inBand[i] = u * u * (3 - 2 * u);
        }
        s.lastStep = step;
    }
    let strings = 0;
    for (let i = 0; i < s.real.length; i++) {
        // Rotate and damp each mode together. A pitch ramp changes its next
        // angle without resetting the complex amplitude of the ringing string.
        const x = s.real[i], y = s.imag[i];
        const a = s.turnReal[i], b = s.turnImag[i];
        strings += s.inBand[i] * y;
        s.real[i] = a * x - b * y;
        s.imag[i] = b * x + a * y;
    }
    s.hammer = s.hammer > 1e-18 ? s.hammer * s.hammerLoss : 0;
    if (s.hammer) {
        s.seed ^= s.seed << 13;
        s.seed ^= s.seed >>> 17;
        s.seed ^= s.seed << 5;
        s.noise += s.hammerTone * (s.seed / 2147483648 - s.noise);
    }
    s.opening += s.openRate * (1 - s.opening);
    return (0.91 * strings + s.hammer * s.noise * s.inBand[0]) * s.opening;
}

function studioFingerBass(ctx) {
    const s = ctx.state;
    const sr = ctx.sampleRate;
    const step = ctx.freq / sr;
    if (!(step > 0) || !Number.isFinite(step)) return 0;
    if (!s.level) {
        const v = Number.isFinite(ctx.velocity) ? Math.min(1, Math.max(0, ctx.velocity)) : 1;
        const pickup = 0.17;
        const finger = 0.20 + 0.055 * (1 - v);
        s.level = new Float64Array(11);
        s.loss = new Float64Array(11);
        s.inBand = new Float64Array(11);
        const reference = Math.sin(Math.PI * pickup) * Math.sin(Math.PI * finger);
        const t60 = 1.35 + 3.5 / (1 + ctx.freq / 140);
        s.framesLeft = Math.ceil(3 * t60 * sr);
        for (let h = 1; h <= 10; h++) {
            // String displacement at the pluck and pickup positions gives
            // different spectral notches from an open acoustic string.
            const pick = Math.sin(Math.PI * h * finger) * Math.sin(Math.PI * h * pickup) / reference;
            const soft = 1 / (1 + (0.09 + 0.34 * (1 - v)) * (h - 1));
            s.level[h] = 0.54 * soft * pick / Math.pow(h, 1.82);
            s.loss[h] = Math.exp(-6.907755279 * (1 + 0.33 * (h - 1)) / (sr * t60));
        }
        s.phase = 0;
        s.tension = 0.0065 * v * v;
        s.tensionLoss = Math.exp(-1 / (0.025 * sr));
        s.fret = 0.035 * v * v * v;
        s.fretLoss = Math.exp(-1 / (0.017 * sr));
        s.seed = (0x4ab2d1f3 ^ Math.round(ctx.freq * 59)) | 1;
        s.noiseHigh = s.noiseLow = 0;
        s.highRate = 1 - Math.exp(-2 * Math.PI * Math.min(0.36, 3800 / sr));
        s.lowRate = 1 - Math.exp(-2 * Math.PI * Math.min(0.15, 750 / sr));
        s.opening = 0;
        s.openRate = 1 - Math.exp(-1 / ((0.0048 - 0.0022 * v) * sr));
        s.lastStep = -1;
    }
    if (s.framesLeft === 0) return 0;
    s.framesLeft--;
    if (s.lastStep !== step) {
        for (let h = 1; h <= 10; h++) {
            // Allow the small initial tension rise inside the antialias margin.
            const u = Math.min(1, Math.max(0, (0.49 - 1.007 * h * step) / 0.12));
            s.inBand[h] = u * u * (3 - 2 * u);
        }
        s.lastStep = step;
    }
    const angle = 2 * Math.PI * s.phase;
    const twiceCos = 2 * Math.cos(angle);
    let current = Math.sin(angle), previous = 0, string = 0;
    for (let h = 1; h <= 10; h++) {
        string += s.inBand[h] * s.level[h] * current;
        s.level[h] *= s.loss[h];
        const next = twiceCos * current - previous;
        previous = current;
        current = next;
    }
    s.phase += step * (1 + s.tension);
    s.phase -= Math.floor(s.phase);
    s.tension = s.tension > 1e-18 ? s.tension * s.tensionLoss : 0;
    s.fret = s.fret > 1e-18 ? s.fret * s.fretLoss : 0;
    if (s.fret) {
        s.seed ^= s.seed << 13;
        s.seed ^= s.seed >>> 17;
        s.seed ^= s.seed << 5;
        const white = s.seed / 2147483648;
        s.noiseHigh += s.highRate * (white - s.noiseHigh);
        s.noiseLow += s.lowRate * (white - s.noiseLow);
    }
    s.opening += s.openRate * (1 - s.opening);
    return (string + s.fret * (s.noiseHigh - s.noiseLow) * s.inBand[1]) * s.opening;
}

function studioClarinet(ctx) {
    const s = ctx.state;
    const sr = ctx.sampleRate;
    const step = ctx.freq / sr;
    if (!(step > 0) || !Number.isFinite(step)) return 0;
    if (!s.weights) {
        s.v = Number.isFinite(ctx.velocity) ? Math.min(1, Math.max(0, ctx.velocity)) : 1;
        s.weights = new Float64Array(14);
        s.phase = 0;
        s.tick = 0;
        s.ratio = 0.996;
        s.opening = 0;
        s.openRate = 1 - Math.exp(-1 / ((0.025 - 0.012 * s.v) * sr));
        s.noiseHigh = s.noiseLow = 0;
        s.highRate = 1 - Math.exp(-2 * Math.PI * Math.min(0.36, 4600 / sr));
        s.lowRate = 1 - Math.exp(-2 * Math.PI * Math.min(0.18, 1150 / sr));
        s.seed = (0x4abdf023 ^ Math.round(ctx.freq * 43)) | 1;
        s.lastStep = -1;
    }
    if (s.lastStep !== step) {
        const upper = Math.max(0, Math.min(1, Math.log2(ctx.freq / 270) / 1.7));
        for (let h = 1; h <= 13; h++) {
            const hz = h * ctx.freq;
            const u = Math.max(0, Math.min(1, (0.49 - 1.003 * h * step) / 0.12));
            const x = (hz - 1320) / 660, y = (hz - 2770) / 760;
            const bore = 0.76 + 0.46 / (1 + x * x) + 0.29 / (1 + y * y);
            // A closed cylindrical bore favors odd partials downstairs. Even
            // harmonics gain weight gradually in the brighter clarion register.
            const voicing = h % 2 === 1 ? 1 : 0.035 + 0.25 * upper;
            const reed = 1 / (1 + (0.045 + 0.19 * (1 - s.v)) * (h - 1));
            s.weights[h] = 0.55 * voicing * bore * reed / h * u * u * (3 - 2 * u);
        }
        s.lastStep = step;
    }
    if (s.tick === 0) {
        const breath = Math.min(1, Math.max(0, (ctx.t - 0.16) * 2.7));
        const target = 1 - 0.004 * Math.exp(-ctx.t / 0.026)
            + breath * (0.00115 * Math.sin(2 * Math.PI * 4.8 * ctx.t)
                + 0.00042 * Math.sin(2 * Math.PI * 0.37 * ctx.t));
        s.ratioStep = (target - s.ratio) / 32;
        s.tick = 32;
    }
    s.tick--;
    s.ratio += s.ratioStep;
    const angle = 2 * Math.PI * s.phase;
    const twiceCos = 2 * Math.cos(angle);
    let current = Math.sin(angle), previous = 0, tone = 0;
    for (let h = 1; h <= 13; h++) {
        tone += s.weights[h] * current;
        const next = twiceCos * current - previous;
        previous = current;
        current = next;
    }
    s.phase += step * s.ratio;
    s.phase -= Math.floor(s.phase);
    s.seed ^= s.seed << 13;
    s.seed ^= s.seed >>> 17;
    s.seed ^= s.seed << 5;
    const white = s.seed / 2147483648;
    s.noiseHigh += s.highRate * (white - s.noiseHigh);
    s.noiseLow += s.lowRate * (white - s.noiseLow);
    s.opening += s.openRate * (1 - s.opening);
    const air = (0.010 + 0.009 * s.v + 0.057 * (1 - s.opening)) * (s.noiseHigh - s.noiseLow);
    const ceiling = Math.min(1, Math.max(0, (0.49 - step) / 0.10));
    return (tone + air * ceiling) * s.opening;
}

export const refinedSynths = Object.freeze({
    "pulse": pulse,
    "chip-pulse": chipPulse,
    "pwm-sweep": pwmSweep,
    "supersaw": supersaw,
    "bass-reese": bassReese,
    "pad-choir": padChoir,
    "strings-ensemble": stringsEnsemble,
    "fm-epiano": fmEpiano,
    "keys-fm-hq": keysFmHq,
    "karplus-strong": karplusStrong,
    "studio-felt-piano": studioFeltPiano,
    "studio-finger-bass": studioFingerBass,
    "studio-clarinet": studioClarinet,
});
