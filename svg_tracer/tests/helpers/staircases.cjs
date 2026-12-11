/* Copyright 2026 Joschua Gandert - SPDX-License-Identifier: Apache-2.0 */
'use strict';

// Input is an ordered, connected contour. A closed contour is a ring.
// "turns" counts alternating, nearly axis-aligned legs with a fixed direction
// on each axis. Two legs form an ordinary corner. Report the first witness
// that reaches the maximum, including its endpoint at that command.
function staircaseRun(segments, closed = true) {
    let xSign = 0, ySign = 0, axis = null, legStart = null, turns = 0, start = null;
    let worst = { turns: 0, start: null, end: null };
    const reset = () => {
        xSign = 0;
        ySign = 0;
        axis = null;
        legStart = null;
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
        const previousSign = nextAxis === 'x' ? xSign : ySign;
        if (previousSign && sign !== previousSign) {
            if (nextAxis === axis) reset();
            else {
                // The whole preceding perpendicular leg also starts a valid
                // suffix with the new direction, even when split into commands.
                turns = 1;
                start = legStart;
            }
        }
        if (nextAxis === 'x') xSign = sign;
        else ySign = sign;
        if (axis !== nextAxis) {
            turns++;
            legStart = segment.a;
        }
        axis = nextAxis;
        start ||= segment.a;
        if (turns > worst.turns) worst = { turns, start, end: segment.b };
    }
    return worst;
}

module.exports = { staircaseRun };
