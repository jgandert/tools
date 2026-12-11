// Mono one-shots. Frequencies are in Hz and decay constants are in seconds.
// The engine supplies its seeded PRNG and current AudioContext at render time.
const TWO_PI = 2 * Math.PI;

function smoothUnit(x) {
    x = Math.max(0, Math.min(1, x));
    return x * x * (3 - 2 * x);
}

// Bilinear-transform biquads. The high-pass has a double zero at DC.
function biquad(rate, cutoff, q, highpass) {
    const k = Math.tan(Math.PI * cutoff / rate);
    const scale = 1 / (1 + k / q + k * k);
    const b0 = (highpass ? 1 : k * k) * scale;
    const b1 = (highpass ? -2 : 2) * b0;
    const a1 = 2 * (k * k - 1) * scale;
    const a2 = (1 - k / q + k * k) * scale;
    let z1 = 0, z2 = 0;
    return x => {
        const y = b0 * x + z1;
        z1 = b1 * x - a1 * y + z2;
        z2 = b0 * x - a2 * y;
        return y;
    };
}

// A two-pole high-pass and fourth-order Butterworth low-pass. At telephone
// rates retain a playable passband below Nyquist. At production rates these
// corners stay in physical Hz, including the upper limit on the crash wash.
function band(rate, low, high) {
    const hp = biquad(rate, Math.min(low, rate * 0.235), Math.SQRT1_2, true);
    const top = Math.min(high, rate * 0.435);
    const lp1 = biquad(rate, top, 0.5411961, false);
    const lp2 = biquad(rate, top, 1.306563, false);
    return x => lp2(lp1(hp(x)));
}

function whiteNoise(rate, random) {
    // Keep noise power per Hz constant before the physical filters.
    const scale = Math.sqrt(rate / 48000);
    return () => (2 * random() - 1) * scale;
}

// An exponentially damped sinusoidal mode. A rotating complex phasor
// integrates its frequency and damping without trigonometry per sample.
function addMode(data, rate, hz, amplitude, decay, phase = 0, onset = 0, rise = 0) {
    const edge = smoothUnit((0.475 * rate - hz) / (0.075 * rate));
    if (edge === 0 || amplitude === 0) return;
    const radius = Math.exp(-1 / (decay * rate));
    const angle = TWO_PI * hz / rate;
    const c = radius * Math.cos(angle), s = radius * Math.sin(angle);
    let x = amplitude * edge * Math.cos(phase);
    let y = amplitude * edge * Math.sin(phase);
    const start = Math.round(onset * rate);
    const end = Math.min(data.length, start + Math.ceil(10 * decay * rate));
    const riseStep = rise > 0 ? Math.exp(-1 / (rise * rate)) : 0;
    let attack = rise > 0 ? 1 : 0;
    for (let i = start; i < end; i++) {
        data[i] += y * (1 - attack);
        const nextX = c * x - s * y;
        y = s * x + c * y;
        x = nextX;
        attack *= riseStep;
    }
}

// Pitch drops integrate to finite phase offsets. The time constants for the
// impact and settling membrane can differ by an order of magnitude.
function fallingPhase(t, hz, fastHz, fastTime, slowHz, slowTime) {
    return TWO_PI * (hz * t + fastHz * fastTime * -Math.expm1(-t / fastTime)
        + slowHz * slowTime * -Math.expm1(-t / slowTime));
}

function kick(data, rate, random, kind) {
    const acoustic = kind === "acoustic";
    const lofi = kind === "lofi";
    const noise = whiteNoise(rate, random);
    const contact = band(rate, acoustic ? 1120 : 1740, acoustic ? 5400 : 6700);
    for (let i = 0; i < data.length; i++) {
        const t = i / rate;
        if (lofi) {
            const phase = fallingPhase(t, 50, 78, 0.018, 20, 0.042);
            data[i] = (Math.sin(phase) + 0.044 * Math.sin(2 * phase) * Math.exp(-t / 0.025))
                * Math.exp(-t / 0.083);
        } else if (acoustic) {
            const phase = fallingPhase(t, 61, 58, 0.0038, 24, 0.029);
            const head = 0.86 * Math.sin(phase) * Math.exp(-t / 0.103);
            const shell = 0.35 * Math.sin(2.93 * phase + 0.16) * Math.exp(-t / 0.043)
                + 0.21 * Math.sin(4.09 * phase) * Math.exp(-t / 0.024)
                + 0.094 * Math.sin(7.11 * phase + 0.38) * Math.exp(-t / 0.011);
            const beater = 1.27 * contact(noise()) * Math.exp(-t / 0.0068);
            data[i] = head + shell + beater;
        } else {
            const phase = fallingPhase(t, 50.5, 194, 0.0024, 88, 0.014);
            const head = Math.sin(phase) + 0.19 * Math.sin(2 * phase + 0.17) * Math.exp(-t / 0.040)
                + 0.12 * Math.sin(3 * phase) * Math.exp(-t / 0.027);
            const beater = 0.78 * contact(noise()) * Math.exp(-t / 0.0040);
            data[i] = 0.94 * head * Math.exp(-t / 0.117) + beater;
        }
    }
    if (acoustic) {
        // Resonant front head and the short pitched part of a wooden beater.
        addMode(data, rate, 91, 0.14, 0.075, 0, 0.0021, 0.003);
        addMode(data, rate, 1853, 0.32, 0.0029, 0.23);
        addMode(data, rate, 3271, 0.11, 0.0015);
    } else if (!lofi) {
        addMode(data, rate, 3029, 0.16, 0.0015);
    }
}

function snare(data, rate, random, kind) {
    const acoustic = kind === "acoustic";
    const micro = kind === "micro";
    const ghost = kind === "ghost";
    const hz = micro ? 386 : ghost ? 372 : acoustic ? 185 : 198;
    const noise = whiteNoise(rate, random);
    const wire = band(rate, micro ? 2080 : acoustic ? 1120 : 930,
        micro ? 9400 : acoustic ? 8990 : 8000);
    const paper = band(rate, acoustic ? 660 : 780, acoustic ? 2780 : 3100);
    const shellDecay = micro ? 0.012 : ghost ? 0.024 : acoustic ? 0.057 : 0.067;
    const wireDecay = micro ? 0.018 : ghost ? 0.035 : acoustic ? 0.061 : 0.079;
    for (let i = 0; i < data.length; i++) {
        const t = i / rate;
        const phase = fallingPhase(t, hz, acoustic ? 74 : 53, 0.0052, 10, 0.021);
        const skin = Math.sin(phase) + (micro ? 0.16 : 0.43)
            * Math.sin(phase * (acoustic ? 1.647 : 1.55) + 0.28) * Math.exp(-t / 0.042);
        const shell = (micro ? 0.23 : ghost ? 0.53 : 0.66) * skin * Math.exp(-t / shellDecay);
        const hit = noise();
        const crisp = wire(hit);
        const papery = paper(hit);
        // Head displacement intermittently pushes the wires into the bottom
        // skin. The rattle fills in after the first stick/head contact.
        const coupling = 1 - Math.exp(-t / 0.050) * (acoustic
            ? 0.24 * Math.cos(phase) + 0.15 * Math.cos(1.647 * phase + 0.83)
            : 0.12 * Math.cos(phase));
        const wireBody = acoustic ? 0.64 - 0.24 * Math.exp(-t / 0.027) : 0.37;
        const wires = (1.14 * crisp + wireBody * papery)
            * -Math.expm1(-t / 0.0018) * Math.exp(-t / wireDecay) * coupling;
        const stick = (0.88 * crisp + 0.30 * papery) * Math.exp(-t / 0.0030);
        data[i] = shell + wires + stick;
    }
    addMode(data, rate, micro ? 1523 : acoustic ? 947 : 1243, micro ? 0.52 : 0.22, micro ? 0.003 : 0.0048);
    if (acoustic) {
        addMode(data, rate, 518, 0.22, 0.027, 0.38, 0, 0.0007);
        addMode(data, rate, 719, 0.13, 0.018, 0.7, 0.0004);
    }
}

// The same two hat plates sound on all four strokes. Foot pressure shortens
// the ringing of both plates. Split modes and a separate noise excitation keep a
// closed hat from turning into a pitched, periodically repeating click.
const HAT_MODES = [
    1679, 2197, 2681, 3173, 3547, 3891, 4339, 4691, 5147, 5507,
    6029, 6449, 6917, 7309, 7759, 8191, 8729, 9301, 9937, 10709, 11743, 13093,
];
const HATS = {
    // plate decay, noise decay, high-pass, low-pass, plate gain, noise gain
    closed: [0.026, 0.019, 3250, 11900, 0.78, 0.91],
    pedal:  [0.016, 0.021, 2120,  7850, 0.48, 0.97],
    half:   [0.068, 0.063, 3020, 12100, 0.84, 0.94],
    open:   [0.138, 0.119, 2830, 12500, 0.91, 0.95],
};

function hat(data, rate, random, kind) {
    const [decay, hissDecay, hp, lp, metalGain, noiseGain] = HATS[kind];
    HAT_MODES.forEach((hz, k) => {
        const position = hz / 7200;
        const weight = (0.055 + 0.065 * Math.exp(-1.3 * (position - 0.93) ** 2)) * metalGain;
        const damping = decay * (1.3 - 0.36 * position);
        addMode(data, rate, hz, weight, damping, TWO_PI * random(), 0, 0.0006);
        if (k % 3 === 1) {
            addMode(data, rate, hz * 1.0037, 0.55 * weight, damping * 0.81,
                TWO_PI * random(), 0.0008, 0.0012);
        }
    });
    const noise = whiteNoise(rate, random);
    const plates = band(rate, hp, lp);
    const foot = kind === "pedal";
    for (let i = 0; i < data.length; i++) {
        const t = i / rate;
        const clap = Math.exp(-t / (foot ? 0.0037 : 0.0053));
        const hiss = Math.exp(-t / hissDecay);
        const collision = foot ? 0.45 * Math.exp(-Math.abs(t - 0.0062) / 0.0018) : 0;
        data[i] = plates(data[i] + noise() * noiseGain * (0.87 * hiss + 0.35 * clap + collision));
    }
}

function cymbal(data, rate, random, kind) {
    const ride = kind === "ride";
    const bell = kind === "bell";
    const reverse = kind === "reverse";
    const crash = !ride && !bell;
    const count = crash ? 68 : 40;
    for (let k = 0; k < count; k++) {
        // Stratification prevents a new seed from moving an entire octave's
        // worth of energy. Close companions beat in the sustained plate.
        const position = (k + 0.24 + 0.52 * random()) / count;
        const hz = (crash ? 810 : 1190) * (crash ? 17.4 : 11.6) ** position;
        const shape = 0.40 + 0.60 * Math.exp(-((position - 0.61) ** 2) / 0.091);
        const amplitude = (crash ? 0.053 : bell ? 0.019 : 0.054) * shape * (0.79 + 0.38 * random());
        const decay = (crash ? 0.51 : 0.38) / (0.78 + 0.95 * position) * (0.86 + 0.28 * random());
        const rise = crash ? 0.005 + 0.022 * random() : 0.002 + 0.006 * random();
        addMode(data, rate, hz, amplitude, decay, TWO_PI * random(), 0, rise);
        if (k % 3 === 0) {
            addMode(data, rate, hz * (1.001 + 0.004 * random()), 0.63 * amplitude,
                1.12 * decay, TWO_PI * random(), 0.0014, 1.32 * rise);
        }
    }
    if (bell) {
        // A struck cup sustains a small number of prominent, unequal modes.
        addMode(data, rate, 1581, 0.23, 0.41);
        addMode(data, rate, 2339, 0.47, 0.28, 0.11);
        addMode(data, rate, 3079, 0.23, 0.18, 0.24);
        addMode(data, rate, 4417, 0.16, 0.095, 0.54);
        addMode(data, rate, 6359, 0.12, 0.045, 0.2);
    } else if (ride) {
        // The stick tip speaks through the wash, then gives way to it.
        addMode(data, rate, 2671, 0.24, 0.067, 0.20);
        addMode(data, rate, 3929, 0.15, 0.044);
        addMode(data, rate, 5531, 0.14, 0.024, 0.46);
    } else {
        addMode(data, rate, 2273, 0.17, 0.0024);
        addMode(data, rate, 4637, 0.14, 0.0033, 0.15);
    }
    const noise = whiteNoise(rate, random);
    const air = biquad(rate, Math.min(crash ? 3000 : 4260, rate * 0.23), Math.SQRT1_2, true);
    const metal = band(rate, bell ? 880 : crash ? 1510 : 2270, crash ? 11800 : 11600);
    for (let i = 0; i < data.length; i++) {
        const t = i / rate;
        const tip = (crash ? 0.68 : bell ? 0.35 : 0.80) * Math.exp(-t / (crash ? 0.033 : 0.010));
        const wash = (crash ? 0.96 : bell ? 0.12 : 0.50) * -Math.expm1(-t / (crash ? 0.017 : 0.005))
            * Math.exp(-t / (crash ? 0.29 : 0.19));
        data[i] = metal(data[i] + air(noise()) * (tip + wash));
    }
    if (reverse) data.reverse();
}

function clap(data, rate, random) {
    const last = 0.028 + 0.007 * random();
    const onsets = [0, 0.008 + 0.003 * random(), 0.018 + 0.003 * random(), last];
    const gains = [0.76, 0.58, 0.84, 1.04];
    const noise = whiteNoise(rate, random);
    onsets.forEach((onset, k) => {
        const hands = band(rate, 660 + 95 * k, 4250 + 520 * k);
        const start = Math.round(rate * onset);
        const end = Math.min(data.length, start + Math.round(0.026 * rate));
        const time = 0.0026 + 0.00031 * k;
        for (let i = start; i < end; i++) {
            const t = (i - start) / rate;
            data[i] += 2.0 * gains[k] * hands(noise()) * Math.exp(-t / time) * -Math.expm1(-t / 0.00034);
        }
        addMode(data, rate, 1031 + 97 * k, 0.20 * gains[k], 0.0025, 0, onset);
    });
    const room = band(rate, 720, 4250);
    const lateStart = Math.round(rate * (last + 0.0019));
    for (let i = lateStart; i < data.length; i++) {
        const t = (i - lateStart) / rate;
        data[i] += 0.98 * room(noise()) * -Math.expm1(-t / 0.0035) * Math.exp(-t / 0.058);
    }
}

function grains(data, rate, random, brush) {
    const noise = whiteNoise(rate, random);
    const shell = band(rate, brush ? 490 : 1530, brush ? 3900 : 8700);
    const sand = band(rate, brush ? 890 : 3280, brush ? 6230 : 10400);
    const grainRate = brush ? 1500 : 1050;
    const grainDecay = Math.exp(-1 / (rate * (brush ? 0.00078 : 0.00045)));
    let nextGrain = 0, cluster = 0;
    for (let i = 0; i < data.length; i++) {
        const t = i / rate;
        let contact = 0;
        while (i >= nextGrain) {
            contact += (random() * 2 - 1) * rate / 48000;
            cluster += 0.34 + 0.72 * random();
            nextGrain += Math.max(0.00001, -Math.log1p(-random()) / grainRate) * rate;
        }
        cluster *= grainDecay;
        const bed = sand(noise());
        const rub = (brush ? 0.82 : 1.75) * shell(contact);
        const wrist = -Math.expm1(-t / (brush ? 0.012 : 0.016)) * Math.exp(-t / (brush ? 0.073 : 0.049));
        const tap = brush ? 0.36 * Math.exp(-t / 0.0068) : 0;
        const texture = cluster / (1 + 0.43 * cluster);
        data[i] = (rub + (0.43 + 0.69 * texture) * bed) * (wrist + tap);
    }
    if (brush) {
        addMode(data, rate, 189, 0.115, 0.031, 0, 0, 0.0015);
        addMode(data, rate, 322, 0.074, 0.018, 0.23);
    }
}

function rim(data, rate, random, crossStick) {
    const modes = crossStick
        ? [[544, 0.49, 0.018], [939, 0.34, 0.011], [1627, 0.43, 0.0045], [2897, 0.14, 0.0023]]
        : [[803, 0.72, 0.022], [1679, 0.48, 0.010], [2339, 0.20, 0.0035], [431, 0.19, 0.019]];
    for (const [hz, amplitude, decay] of modes) addMode(data, rate, hz, amplitude, decay);
    const wood = band(rate, crossStick ? 1050 : 1630, crossStick ? 4960 : 7600);
    const noise = whiteNoise(rate, random);
    for (let i = 0; i < Math.min(data.length, Math.ceil(0.024 * rate)); i++) {
        data[i] += (crossStick ? 0.48 : 0.71) * wood(noise()) * Math.exp(-i / (0.0023 * rate));
    }
}

function cowbell(data, rate) {
    // Band-limited odd partials of the 540/800 Hz square-wave pair. Upper
    // modes lose energy fastest under the virtual band-pass and mute.
    for (const [hz, amplitude] of [[540, 0.58], [800, 0.70]]) {
        for (let h = 1; h <= 13; h += 2) {
            addMode(data, rate, h * hz, amplitude / h ** 1.28, 0.071 / h ** 0.37);
        }
    }
    const struckBell = band(rate, 413, 4350);
    for (let i = 0; i < data.length; i++) data[i] = struckBell(data[i]);
}

// Fundamental, pitch drop, decay, second/third head modes, stick/slap level.
const MEMBRANES = {
    electronic: [110, 142, 0.141, 1.53, 2.48, 0.18, 0.09, 0.16],
    rack:       [147,  37, 0.137, 1.57, 2.15, 0.38, 0.22, 0.75],
    floor:      [ 84,  24, 0.207, 1.49, 2.07, 0.40, 0.25, 0.61],
    conga:      [205,  27, 0.102, 1.49, 2.20, 0.48, 0.26, 0.63],
    bongo:      [470,  67, 0.046, 1.53, 2.19, 0.52, 0.32, 0.82],
};

function membrane(data, rate, random, kind) {
    const [hz, drop, decay, r2, r3, a2, a3, strike] = MEMBRANES[kind];
    const noise = whiteNoise(rate, random);
    const slap = band(rate, kind === "bongo" ? 1700 : 780, kind === "conga" ? 3350 : 5600);
    for (let i = 0; i < data.length; i++) {
        const t = i / rate;
        const phase = fallingPhase(t, hz, 0.72 * drop, 0.010, 0.28 * drop, 0.031);
        data[i] = 0.82 * Math.sin(phase) * Math.exp(-t / decay)
            + a2 * Math.sin(r2 * phase + 0.17) * Math.exp(-t / (0.45 * decay))
            + a3 * Math.sin(r3 * phase) * Math.exp(-t / (0.24 * decay))
            + strike * slap(noise()) * Math.exp(-t / 0.0056);
    }
    // The undriven lower head responds after the wave crosses an acoustic tom.
    if (kind === "rack" || kind === "floor") {
        addMode(data, rate, 0.947 * hz, 0.28, decay * 1.13, 0.3, 0.004, 0.008);
        addMode(data, rate, 3.04 * hz, 0.14, decay * 0.16, 0.58);
    }
}

function tambourine(data, rate, random) {
    const jingles = [2399, 3191, 4261, 5113, 5701, 6197, 6691, 7247, 7883, 8543, 9239, 10111];
    jingles.forEach((hz, k) => {
        const hit = 0.0015 * (k % 5) + 0.0027 * random();
        const tau = 0.045 + 0.038 * random();
        const a = 0.09 + 0.057 * random();
        addMode(data, rate, hz, a, tau, 0.15 * random(), hit, 0.00055);
        addMode(data, rate, 1.011 * hz, a * 0.73, tau * 0.88, 0.3, hit + 0.0022, 0.00075);
    });
    const body = band(rate, 2170, 11600);
    const noise = whiteNoise(rate, random);
    for (let i = 0; i < data.length; i++) {
        const t = i / rate;
        data[i] = body(data[i] + 0.73 * noise() * Math.exp(-t / 0.023));
    }
}

function finish(data, rate, gain, ceiling, drive, attack, release) {
    const attackFrames = Math.max(1, rate * attack);
    const releaseFrames = Math.max(1, rate * release);
    const last = data.length - 1;
    const edge = i => smoothUnit(i / attackFrames) * smoothUnit((last - i) / releaseFrames);
    const dcPole = Math.exp(-TWO_PI * 7 / rate);
    const follow = -Math.expm1(-1 / (0.006 * rate));
    let previous = 0, high = 0, level = 0, sum = 0, weights = 0;
    for (let i = 0; i < data.length; i++) {
        const raw = data[i];
        high = raw - previous + dcPole * high;
        previous = raw;
        // Unity small-signal gain lets quiet details retain their dynamics.
        const shaped = high / Math.sqrt(1 + drive * drive * high * high);
        const window = edge(i);
        data[i] = gain * shaped * window;
        const value = data[i];
        level += follow * (Math.abs(value) - level);
        weights += level * window;
        sum += value;
    }
    // The remaining finite-buffer mean is removed through a slow envelope.
    // Weighting keeps both the last decay and exact boundary silence intact.
    const offset = weights > 0 ? sum / weights : 0;
    level = 0;
    let peak = 0;
    for (let i = 0; i < data.length; i++) {
        const value = data[i];
        level += follow * (Math.abs(value) - level);
        data[i] = value - offset * level * edge(i);
        peak = Math.max(peak, Math.abs(data[i]));
    }
    // Fixed musical gain with a cut-only, per-role headroom ceiling.
    if (peak > ceiling) {
        const trim = ceiling / peak;
        for (let i = 0; i < data.length; i++) data[i] *= trim;
    }
    data[0] = 0;
    data[last] = 0;
}

// Render the same stick, wires and metal phases at standard studio rates.
// Centered windowed-sinc interpolation also removes out-of-band components
// on downsampling. Coefficients are built once for the current output rate.
const STUDIO_RATE = 48000;
function studioRateConverter(outputRate) {
    const ratio = STUDIO_RATE / outputRate;
    const bandwidth = Math.min(1, 1 / ratio);
    const halfWidth = Math.ceil(22 / bandwidth);
    const width = 2 * halfWidth, phases = 512;
    const kernel = new Float32Array((phases + 1) * width);
    const cutoff = 0.92 * bandwidth;
    for (let p = 0; p <= phases; p++) {
        const offset = p * width;
        let sum = 0;
        for (let k = 0; k < width; k++) {
            const distance = k - (halfWidth - 1) - p / phases;
            const a = Math.PI * distance / halfWidth;
            const blackman = 0.42 + 0.50 * Math.cos(a) + 0.08 * Math.cos(2 * a);
            const x = Math.PI * cutoff * distance;
            const value = cutoff * (x === 0 ? 1 : Math.sin(x) / x) * blackman;
            kernel[offset + k] = value;
            sum += value;
        }
        for (let k = 0; k < width; k++) kernel[offset + k] /= sum;
    }
    return (input, output) => {
        for (let i = 0; i < output.length; i++) {
            const position = i * ratio;
            const center = Math.floor(position);
            const first = center - (halfWidth - 1);
            const offset = Math.round((position - center) * phases) * width;
            const begin = Math.max(0, -first), end = Math.min(width, input.length - first);
            let value = 0;
            for (let k = begin; k < end; k++) value += input[first + k] * kernel[offset + k];
            output[i] = value;
        }
    };
}

/**
 * Returns lazy sample-registry entries. Constructing the map allocates no
 * audio buffers. Each invocation reads the current context and sample seed.
 * seedRandom is Motif's existing mulberry32 factory.
 */
export function createStudioDrums(engine, seedRandom) {
    let converterRate = 0, convert = null;
    function sample(seconds, salt, render, kind, gain, ceiling, drive, attack = 0.00065, release = 0.012) {
        return () => {
            if (!engine.ctx) return null;
            const rate = engine.ctx.sampleRate;
            const buffer = engine.ctx.createBuffer(1, Math.floor(rate * seconds), rate);
            const data = buffer.getChannelData(0);
            const random = seedRandom(engine._sampleSeed ^ salt);
            // Below 32 kHz the full modeled plate cannot fit. Render natively
            // so its filters preserve a useful band and omit unavailable modes.
            if (rate === STUDIO_RATE || rate < 32000) {
                render(data, rate, random, kind);
            } else {
                if (converterRate !== rate) {
                    convert = studioRateConverter(rate);
                    converterRate = rate;
                }
                const source = new Float32Array(Math.floor(STUDIO_RATE * seconds));
                render(source, STUDIO_RATE, random, kind);
                convert(source, data);
            }
            finish(data, rate, gain, ceiling, drive, attack, release);
            return buffer;
        };
    }
    return {
        "kick-electronic": sample(0.50, 0x16758ef1, kick, "electronic", 0.99, 0.87, 0.73),
        "kick-acoustic": sample(0.50, 0x7feb352d, kick, "acoustic", 0.95, 0.86, 0.46, 0.0008),
        "kick-lofi": sample(0.40, 0, kick, "lofi", 0.77, 0.76, 0.28, 0.0017),
        "snare-electronic": sample(0.35, 0x9e3779b1, snare, "electronic", 0.83, 0.79, 0.65),
        "snare-acoustic": sample(0.32, 0x846ca68b, snare, "acoustic", 0.84, 0.79, 0.56),
        "snare-micro": sample(0.10, 0xd3a2646c, snare, "micro", 0.70, 0.64, 0.58, 0.00045, 0.008),
        "break-snare-ghost": sample(0.20, 0x1b873593, snare, "ghost", 0.78, 0.65, 1.17),
        "tom-electronic": sample(0.60, 0x97e8213d, membrane, "electronic", 0.82, 0.77, 0.43),
        "rimshot": sample(0.15, 0x264e7893, rim, false, 0.68, 0.63, 0.63, 0.00036),
        "hihat-closed": sample(0.15, 0x73c4e097, hat, "closed", 0.45, 0.40, 0.28, 0.00045),
        "hihat-open": sample(0.70, 0x85ebca77, hat, "open", 0.45, 0.45, 0.25, 0.0005, 0.025),
        "hihat-pedal": sample(0.13, 0xc2b2ae3d, hat, "pedal", 0.35, 0.33, 0.34, 0.0011),
        "cymbal-ride": sample(1.50, 0x43f52bd1, cymbal, "ride", 0.68, 0.55, 0.24, 0.00055, 0.060),
        "cymbal-crash": sample(2.20, 0x428a2f98, cymbal, "crash", 0.74, 0.64, 0.29, 0.0016, 0.11),
        "cymbal-reverse": sample(1.80, 0x71374491, cymbal, "reverse", 0.72, 0.62, 0.27, 0.060, 0.006),
        "shaker-soft": sample(0.25, 0x27d4eb2f, grains, false, 0.57, 0.24, 0.32, 0.0034),
        "clap-vintage": sample(0.30, 0x165667b1, clap, null, 0.94, 0.74, 0.66, 0.00048),
        "cowbell-808": sample(0.40, 0, cowbell, null, 0.70, 0.56, 0.57),
        "tambourine": sample(0.28, 0x2545f491, tambourine, null, 0.54, 0.45, 0.32, 0.0009),
        "conga": sample(0.40, 0x9e3779b9, membrane, "conga", 0.66, 0.64, 0.38, 0.0009),
        "bongo": sample(0.20, 0x6c078965, membrane, "bongo", 0.58, 0.60, 0.35, 0.00055),
        "studio-hat-half-open": sample(0.36, 0xcab95da3, hat, "half", 0.45, 0.43, 0.26, 0.0005),
        "studio-ride-bell": sample(1.40, 0x89f712a5, cymbal, "bell", 0.72, 0.59, 0.30, 0.00048, 0.055),
        "studio-snare-brush": sample(0.36, 0x9d1c6b75, grains, true, 0.81, 0.38, 0.29, 0.0012),
        "studio-cross-stick": sample(0.17, 0x3c2579f1, rim, true, 0.65, 0.49, 0.47, 0.00036),
        "studio-tom-rack": sample(0.62, 0xaf9658c1, membrane, "rack", 0.79, 0.73, 0.44, 0.00085),
        "studio-tom-floor": sample(0.92, 0x2fdc74b9, membrane, "floor", 0.85, 0.77, 0.47, 0.0010, 0.033),
    };
}
