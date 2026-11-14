/* Copyright 2026 Joschua Gandert - SPDX-License-Identifier: Apache-2.0 */
'use strict';

// A staircase alternates nearly axis-aligned legs while advancing in
// both coordinates. Reversals, ordinary corners and curved segments end a run.
function staircaseRun(segments, closed = true) {
    let xSign = 0, ySign = 0, axis = null, turns = 0, start = null;
    let worst = { turns: 0, start: null, end: null };
    const reset = () => {
        xSign = 0;
        ySign = 0;
        axis = null;
        turns = 0;
        start = null;
    };
    for (let i = 0; i < segments.length * (closed ? 2 : 1); i++) {
        const segment = segments[i % segments.length];
        const dx = segment.b.x - segment.a.x, dy = segment.b.y - segment.a.y;
        const length = Math.hypot(dx, dy);
        const nextAxis = Math.abs(dx) <= .02 ? 'y' : Math.abs(dy) <= .02 ? 'x' : null;
        if (segment.type !== 'L' || !nextAxis || length < .1) {
            reset();
            continue;
        }
        const sign = Math.sign(nextAxis === 'x' ? dx : dy);
        if (nextAxis === 'x' && xSign && sign !== xSign || nextAxis === 'y' && ySign && sign !== ySign) reset();
        if (nextAxis === 'x') xSign = sign;
        else ySign = sign;
        if (axis !== nextAxis) turns++;
        axis = nextAxis;
        start ||= segment.a;
        if (turns > worst.turns) worst = { turns, start, end: segment.b };
    }
    return worst;
}

module.exports = { staircaseRun };
