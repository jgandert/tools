// The voice worklet reconstructs each callback from its source. Left and
// right own separate state and evaluate the same physical components.

function studioSilkPad(ctx) {
    const s = ctx.state;
    const step = ctx.freq / ctx.sampleRate;
    if (!(step > 0) || !Number.isFinite(step)) return 0;
    if (!s.core) {
        const velocity = Number.isFinite(ctx.velocity) ? Math.min(1, Math.max(0, ctx.velocity)) : 1;
        // A rounded center reed and two brighter unison sections. Both
        // speakers hear both sections, with less separation in the bass.
        s.coreShape = [0.395, 0.088, 0.096, 0.039, 0.049, 0.022, 0.023, 0.021, 0.014, 0.009];
        s.sectionShape = [0.092, 0.116, 0.085, 0.059, 0.051, 0.035, 0.034, 0.022, 0.016, 0.013];
        s.core = new Float64Array(s.coreShape.length);
        s.sectionA = new Float64Array(s.core.length);
        s.sectionB = new Float64Array(s.core.length);
        for (let i = 1; i < s.core.length; i++) {
            const tilt = 1 / (1 + (0.008 + 0.29 * (1 - velocity)) * i);
            s.coreShape[i] *= tilt;
            s.sectionShape[i] *= tilt;
        }
        s.corner = 5100 + 3300 * velocity;
        s.side = ctx.channel === 1 ? 1 : -1;
        const note = 12 * Math.log2(ctx.freq / 220);
        s.offset = 2 * Math.PI * (note * 0.381966 - Math.floor(note * 0.381966));
        const phaseA = 2 * Math.PI * (0.18 + 0.07 * Math.sin(s.offset));
        const phaseB = 2 * Math.PI * (0.72 + 0.08 * Math.cos(s.offset));
        s.unison = {
            aReal: Math.cos(phaseA), aImag: Math.sin(phaseA),
            bReal: Math.cos(phaseB), bImag: Math.sin(phaseB),
            aTurnReal: 1, aTurnImag: 0, bTurnReal: 1, bTurnImag: 0,
        };
        s.opening = 0;
        s.openRate = -Math.expm1(-1 / (ctx.sampleRate * (0.032 - 0.015 * velocity)));
        s.bloom = 0;
        s.bloomRate = -Math.expm1(-1 / (ctx.sampleRate * (0.42 - 0.14 * velocity)));
        s.controlPeriod = Math.max(1, Math.round(ctx.sampleRate / 500));
        s.tick = 0;
    }
    const core = s.core, sectionA = s.sectionA, sectionB = s.sectionB;
    const count = core.length;
    const frequencyChanged = s.frequency !== ctx.freq;
    if (frequencyChanged) {
        const coreShape = s.coreShape, sectionShape = s.sectionShape;
        for (let i = 0; i < count; i++) {
            const h = i + 1;
            const hz = h * ctx.freq;
            // Reserve room for drift, then fade each partial through the
            // top octave. The taper is continuous even on a pitch glide.
            const u = Math.max(0, Math.min(1, (0.48 - 1.004 * h * step) / 0.10));
            const band = u * u * (3 - 2 * u) / (1 + (hz / s.corner) ** 2);
            const pan = s.side * 0.85 * hz * hz / (hz * hz + 190 * 190);
            core[i] = coreShape[i] * band;
            sectionA[i] = sectionShape[i] * band * (1 - pan);
            sectionB[i] = sectionShape[i] * band * (1 + pan);
        }
        s.spread = 0.00265 / (1 + ctx.freq / 1300);
        s.frequency = ctx.freq;
    }
    const driftChanged = s.tick === 0;
    if (driftChanged) {
        // These slow variations change pitch increments. The oscillator
        // phases continue smoothly between control updates.
        s.driftA = 0.91 + 0.19 * Math.sin(1.34 * ctx.t + s.offset);
        s.driftB = 1.12 + 0.15 * Math.sin(1.91 * ctx.t + 0.7 - s.offset);
        s.tick = s.controlPeriod;
    }
    s.tick--;
    const unison = s.unison;
    if (frequencyChanged || driftChanged) {
        const angleA = 2 * Math.PI * step * (1 - s.spread * s.driftA);
        const angleB = 2 * Math.PI * step * (1 + s.spread * s.driftB);
        unison.aTurnReal = Math.cos(angleA);
        unison.aTurnImag = Math.sin(angleA);
        unison.bTurnReal = Math.cos(angleB);
        unison.bTurnImag = Math.sin(angleB);
    }
    const angle = 2 * Math.PI * ctx.p;
    const centerCos = 2 * Math.cos(angle);
    const aReal = unison.aReal, aImag = unison.aImag;
    const bReal = unison.bReal, bImag = unison.bImag;
    const aCos = 2 * aReal, bCos = 2 * bReal;
    let centerSin = Math.sin(angle), aSin = aImag, bSin = bImag;
    let prevCenter = 0, prevA = 0, prevB = 0;
    let center = 0, sections = 0;
    for (let i = 0; i < count; i++) {
        center += core[i] * centerSin;
        sections += sectionA[i] * aSin + sectionB[i] * bSin;
        const nextCenter = centerCos * centerSin - prevCenter;
        const nextA = aCos * aSin - prevA, nextB = bCos * bSin - prevB;
        prevCenter = centerSin; centerSin = nextCenter;
        prevA = aSin; aSin = nextA;
        prevB = bSin; bSin = nextB;
    }
    unison.aReal = unison.aTurnReal * aReal - unison.aTurnImag * aImag;
    unison.aImag = unison.aTurnImag * aReal + unison.aTurnReal * aImag;
    unison.bReal = unison.bTurnReal * bReal - unison.bTurnImag * bImag;
    unison.bImag = unison.bTurnImag * bReal + unison.bTurnReal * bImag;
    const result = 0.75 * s.opening * (center + (0.37 + 0.63 * s.bloom) * sections);
    s.opening += s.openRate * (1 - s.opening);
    s.bloom += s.bloomRate * (1 - s.bloom);
    return result;
}

function studioGlassKeys(ctx) {
    const s = ctx.state;
    const sr = ctx.sampleRate;
    const step = ctx.freq / sr;
    if (!(step > 0) || !Number.isFinite(step)) return 0;
    if (!s.real) {
        const velocity = Number.isFinite(ctx.velocity) ? Math.min(1, Math.max(0, ctx.velocity)) : 1;
        // The near-degenerate upper modes ring from different positions.
        // Their unequal decays move the shimmer around a shared fundamental.
        s.ratio = [1, 2.009, 2.638, 2.658, 4.034, 4.067, 5.386, 7.935];
        s.pan = [0, -0.34, -0.84, 0.89, 0.76, -0.88, -0.54, 0.63];
        const level = [0.49, 0.15, 0.15, 0.118, 0.098, 0.074, 0.054, 0.042];
        const lifetime = [1, 0.68, 0.52, 0.65, 0.34, 0.44, 0.28, 0.18];
        const t60 = 1.45 + 2.9 / (1 + ctx.freq / 440);
        const modes = s.ratio.length;
        s.real = new Float64Array(modes);
        s.imag = new Float64Array(modes);
        s.turnReal = new Float64Array(modes);
        s.turnImag = new Float64Array(modes);
        s.loss = new Float64Array(modes);
        s.pickup = new Float64Array(modes);
        for (let i = 0; i < modes; i++) {
            const softness = 1 / (1 + 0.78 * (1 - velocity) * (s.ratio[i] - 1));
            s.real[i] = level[i] * softness;
            s.loss[i] = Math.exp(-6.907755279 / (sr * t60 * lifetime[i]));
        }
        // A brief shared mallet contact gives the attack a separate time
        // scale. Its frequency follows the striker and its amplitude follows
        // the hardness of contact.
        const contactHz = 1720 + 1230 * velocity + 0.17 * Math.min(ctx.freq, 1500);
        const contactBand = Math.max(0, Math.min(1, (0.48 - contactHz / sr) / 0.10));
        const contactLoss = Math.exp(-1 / (sr * (0.0065 + 0.003 * (1 - velocity))));
        const contactAngle = 2 * Math.PI * contactHz / sr;
        s.contactReal = (0.016 + 0.052 * velocity * velocity) * contactBand * contactBand * (3 - 2 * contactBand);
        s.contactImag = 0;
        s.contactTurnReal = contactLoss * Math.cos(contactAngle);
        s.contactTurnImag = contactLoss * Math.sin(contactAngle);
        s.side = ctx.channel === 1 ? 1 : -1;
        s.opening = 0;
        s.openRate = -Math.expm1(-1 / (sr * (0.0035 - 0.0020 * velocity)));
        s.quietAt = t60 * 3;
    }
    if (ctx.t > s.quietAt) return 0;
    if (s.frequency !== ctx.freq) {
        for (let i = 0; i < s.ratio.length; i++) {
            const hz = ctx.freq * s.ratio[i];
            const angle = 2 * Math.PI * hz / sr;
            s.turnReal[i] = s.loss[i] * Math.cos(angle);
            s.turnImag[i] = s.loss[i] * Math.sin(angle);
            const u = Math.max(0, Math.min(1, (0.48 - hz / sr) / 0.10));
            const pan = s.side * s.pan[i] * hz * hz / (hz * hz + 170 * 170);
            s.pickup[i] = (1 + pan) * u * u * (3 - 2 * u);
        }
        s.frequency = ctx.freq;
    }
    const real = s.real, imag = s.imag, pickup = s.pickup;
    const turnReal = s.turnReal, turnImag = s.turnImag;
    let result = 0;
    for (let i = 0; i < real.length; i++) {
        // Changing frequency rotates the existing ringing state, preserving
        // the strike energy and phase through pitch automation.
        const x = real[i], y = imag[i];
        const a = turnReal[i], b = turnImag[i];
        result += pickup[i] * y;
        real[i] = a * x - b * y;
        imag[i] = b * x + a * y;
    }
    if (ctx.t < 0.19) {
        const x = s.contactReal, y = s.contactImag;
        result += s.pickup[0] * y;
        s.contactReal = s.contactTurnReal * x - s.contactTurnImag * y;
        s.contactImag = s.contactTurnImag * x + s.contactTurnReal * y;
    }
    s.opening += s.openRate * (1 - s.opening);
    return 0.79 * result * s.opening;
}

function studioRotorOrgan(ctx) {
    const s = ctx.state;
    const sr = ctx.sampleRate;
    const step = ctx.freq / sr;
    if (!(step > 0) || !Number.isFinite(step)) return 0;
    if (!s.drawbars) {
        const velocity = Number.isFinite(ctx.velocity) ? Math.min(1, Math.max(0, ctx.velocity)) : 1;
        // Signed drawbar phases and a separate, decaying third-harmonic
        // contact give the held note a different spectrum from its onset.
        s.drawbars = [0.45, 0.215, -0.129, 0.085, -0.055, -0.042, 0, 0.031];
        for (let i = 1; i < s.drawbars.length; i++) {
            s.drawbars[i] /= 1 + (1 - velocity) * 0.115 * i;
        }
        s.direct = new Float64Array(s.drawbars.length);
        s.horn = new Float64Array(s.drawbars.length);
        s.percussion = -0.028 - 0.155 * velocity * velocity;
        s.percussionLoss = Math.exp(-1 / (sr * (0.075 + 0.035 * velocity)));
        // Two microphone directions, 120 degrees apart on the same rotor.
        // Simultaneous chord tones begin at the same mechanical position.
        s.rotX = (ctx.channel === 1 ? -1 : 1) * Math.sqrt(0.75);
        s.rotY = 0.5;
        const turn = 2 * Math.PI * 0.95 / sr;
        s.turnX = Math.cos(turn);
        s.turnY = Math.sin(turn);
        s.travel = Math.min(0.23, ctx.freq * 0.000155) * s.rotX;
        s.travelRate = -Math.expm1(-1 / (0.0015 * sr));
        s.opening = 0;
        s.openRate = -Math.expm1(-1 / (sr * (0.0058 - 0.0030 * velocity)));
    }
    if (s.frequency !== ctx.freq) {
        for (let i = 0; i < s.drawbars.length; i++) {
            const h = i + 1, hz = h * ctx.freq;
            const u = Math.max(0, Math.min(1, (0.48 - 1.004 * h * step) / 0.10));
            const band = u * u * (3 - 2 * u);
            // The cabinet's low band stays in the middle. Preserve a direct
            // fundamental as the player moves into the top manual.
            const horn = (i === 0 ? 0.23 : 0.92) * hz * hz / (hz * hz + 410 * 410);
            s.direct[i] = band * (1 - horn) * s.drawbars[i];
            s.horn[i] = band * horn * s.drawbars[i];
            if (i === 2) {
                s.percussionDirect = band * (1 - horn);
                s.percussionHorn = band * horn;
            }
        }
        s.excursion = Math.min(0.23, ctx.freq * 0.000155);
        s.frequency = ctx.freq;
    }
    s.travel += s.travelRate * (s.excursion * s.rotX - s.travel);
    const directAngle = 2 * Math.PI * ctx.p;
    const hornAngle = 2 * Math.PI * (ctx.p - s.travel);
    const directCos = 2 * Math.cos(directAngle), hornCos = 2 * Math.cos(hornAngle);
    let directSin = Math.sin(directAngle), hornSin = Math.sin(hornAngle);
    const directThird = directSin * (3 - 4 * directSin * directSin);
    const hornThird = hornSin * (3 - 4 * hornSin * hornSin);
    let direct = s.percussion * s.percussionDirect * directThird;
    let horn = s.percussion * s.percussionHorn * hornThird;
    let previousDirect = 0, previousHorn = 0;
    const directWeights = s.direct, hornWeights = s.horn;
    for (let i = 0; i < directWeights.length; i++) {
        direct += directWeights[i] * directSin;
        horn += hornWeights[i] * hornSin;
        const nextDirect = directCos * directSin - previousDirect;
        const nextHorn = hornCos * hornSin - previousHorn;
        previousDirect = directSin; directSin = nextDirect;
        previousHorn = hornSin; hornSin = nextHorn;
    }
    const result = 0.95 * s.opening * (direct + (1 + 0.56 * s.rotY) * horn);
    const x = s.rotX, y = s.rotY;
    s.rotX = s.turnX * x - s.turnY * y;
    s.rotY = s.turnY * x + s.turnX * y;
    s.opening += s.openRate * (1 - s.opening);
    s.percussion = ctx.t < 3 ? s.percussion * s.percussionLoss : 0;
    return result;
}

studioSilkPad.stereo = true;
studioGlassKeys.stereo = true;
studioRotorOrgan.stereo = true;

export const studioStereoSynths = Object.freeze({
    "studio-silk-pad": studioSilkPad,
    "studio-glass-keys": studioGlassKeys,
    "studio-rotor-organ": studioRotorOrgan,
});
