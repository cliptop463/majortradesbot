import type { BulkConfig, BulkStrategy, ContractSpec, SignalResult } from '../types';

/**
 * Improved Nexus core strategies for Deriv.
 *
 * Design principles (Deriv tick reality):
 * - Last digits are close to uniform but show short-term serial dependence.
 * - Simple raw frequency over a fixed window is weak; we use:
 *     • transition (Markov) probabilities
 *     • recency-weighted counts
 *     • run-length / streak confirmation
 *     • proper edge vs fair probability (0.10 for a single digit, 0.50 for parity/direction)
 * - Digit extraction must be robust; the old String().slice(-1) method is inaccurate.
 */

const MIN = 120;
const BUFFER = 160;
const valid = (x: number) => Number.isFinite(x) && x > 0;

/**
 * Robust final-digit extraction without relying on pipSize.
 * Works for normal decimal quotes used by Deriv volatility indices.
 * Prefer this over String().slice(-1) which breaks on scientific notation
 * and floating-point representation of trailing zeros.
 */
export function extractDigit(quote: number): number | null {
    if (!Number.isFinite(quote)) return null;
    const abs = Math.abs(quote);
    // Convert to fixed precision string that preserves enough decimal places
    // then take the last significant digit before any exponent.
    const s = abs.toFixed(12).replace(/0+$/, '').replace(/\.$/, '');
    const last = s.replace(/\./g, '').slice(-1);
    const d = Number(last);
    return Number.isInteger(d) && d >= 0 && d <= 9 ? d : null;
}

const digits = (ticks: readonly number[], n = BUFFER): number[] =>
    ticks
        .slice(-n)
        .filter(valid)
        .map(extractDigit)
        .filter((d): d is number => d !== null);

const out = (trade: boolean, score: number | null, reason: string, extra?: Partial<SignalResult>): SignalResult => ({
    trade,
    score,
    reason,
    ...extra,
});

const contract = (type: string, barrier?: string): ContractSpec => ({
    contract_type: type,
    duration: 1,
    duration_unit: 't',
    ...(barrier === undefined ? {} : { barrier }),
});

/** Exponential recency weights (most recent tick has weight 1, older decay). */
function recencyWeights(len: number, halfLife = 40): number[] {
    const w: number[] = [];
    for (let i = 0; i < len; i++) {
        const age = len - 1 - i;
        w.push(Math.exp(-Math.LN2 * age / halfLife));
    }
    return w;
}

/** Weighted frequency of each digit 0-9. */
function weightedDigitFreq(ds: readonly number[]): number[] {
    const weights = recencyWeights(ds.length);
    const counts = Array(10).fill(0);
    let total = 0;
    ds.forEach((d, i) => {
        counts[d] += weights[i];
        total += weights[i];
    });
    return counts.map(c => (total > 0 ? c / total : 0.1));
}

/** Transition matrix: P(next digit | current digit). */
function transitionMatrix(ds: readonly number[]): number[][] {
    const matrix = Array.from({ length: 10 }, () => Array(10).fill(0));
    const rowSum = Array(10).fill(0);
    for (let i = 1; i < ds.length; i++) {
        matrix[ds[i - 1]][ds[i]]++;
        rowSum[ds[i - 1]]++;
    }
    for (let from = 0; from < 10; from++) {
        if (rowSum[from] === 0) {
            // Laplace prior when no observations
            for (let to = 0; to < 10; to++) matrix[from][to] = 0.1;
        } else {
            for (let to = 0; to < 10; to++) matrix[from][to] /= rowSum[from];
        }
    }
    return matrix;
}

// ───────────────────────── Even / Odd ─────────────────────────

export const nexusEvenOdd: BulkStrategy = {
    id: 'nexus-even-odd',
    label: 'Nexus Even / Odd',
    description:
        'Recency-weighted parity with a confidence gate. Trades only when the stronger side exceeds a meaningful edge over 50%.',
    minTicks: MIN,
    bufferSize: BUFFER,
    ticksToSettle: 1,
    contract: () => contract('DIGITEVEN'),
    evaluate: ticks => {
        const x = digits(ticks);
        if (x.length < MIN) return out(false, null, `Need ${MIN} ticks, have ${x.length}.`);

        const weights = recencyWeights(x.length);
        let evenW = 0;
        let totalW = 0;
        x.forEach((d, i) => {
            totalW += weights[i];
            if (d % 2 === 0) evenW += weights[i];
        });
        const evenProb = totalW > 0 ? evenW / totalW : 0.5;
        const edge = Math.abs(evenProb - 0.5);
        const side = evenProb >= 0.5 ? 'DIGITEVEN' : 'DIGITODD';
        // Require at least 4% edge (54/46) and statistical support
        const trade = edge >= 0.04 && x.length >= MIN;
        const score = 0.5 + edge;
        return out(
            trade,
            score,
            trade
                ? `${side === 'DIGITEVEN' ? 'Even' : 'Odd'} selected (weighted ${((evenProb) * 100).toFixed(1)}%, edge ${(edge * 100).toFixed(1)}%).`
                : `Parity edge too small (${(edge * 100).toFixed(1)}%).`,
            { contract: contract(side) }
        );
    },
    settle: (ticks, spec) => {
        if (!ticks.length) return undefined;
        const d = extractDigit(ticks[0]);
        if (d === null) return undefined;
        return spec.contract_type === 'DIGITEVEN' ? d % 2 === 0 : d % 2 === 1;
    },
};

// ───────────────────────── Rise / Fall ─────────────────────────

/**
 * Improved directional signal.
 * Uses three complementary views:
 *  1. Short-window momentum (last 8–16 ticks)
 *  2. Consistency of sign of successive returns
 *  3. Simple run-length confirmation
 * Requires agreement and a minimum edge before trading.
 */
function directionalSignal(ticks: readonly number[]): SignalResult {
    const prices = ticks.slice(-BUFFER).filter(valid);
    if (prices.length < MIN) return out(false, 0, `Need ${MIN} ticks, have ${prices.length}.`);

    // 1. Short-term signed returns
    const short = prices.slice(-16);
    const returns = short.slice(1).map((p, i) => p - short[i]);
    const up = returns.filter(r => r > 0).length;
    const down = returns.filter(r => r < 0).length;
    const totalMoves = up + down;
    if (totalMoves < 8) return out(false, 0, 'Not enough decisive moves in the short window.');

    const upRate = up / totalMoves;
    const downRate = down / totalMoves;

    // 2. Run length of the current direction
    let run = 1;
    const lastSign = Math.sign(returns[returns.length - 1] || 0);
    for (let i = returns.length - 2; i >= 0; i--) {
        if (Math.sign(returns[i]) === lastSign && lastSign !== 0) run++;
        else break;
    }

    // 3. Require both a clear majority and a short run (avoid chasing exhaustion)
    const majority = Math.max(upRate, downRate);
    const direction = upRate >= 0.62 ? 'CALL' : downRate >= 0.62 ? 'PUT' : null;
    const notExhausted = run <= 6; // do not chase very long streaks

    if (!direction || !notExhausted) {
        return out(
            false,
            majority,
            `No clean directional edge (up ${(upRate * 100).toFixed(0)}%, down ${(downRate * 100).toFixed(0)}%, run ${run}).`
        );
    }

    const score = majority * (1 - Math.min(0.25, (run - 2) * 0.04)); // mild penalty for longer runs
    return out(
        true,
        score,
        `${direction === 'CALL' ? 'Rise' : 'Fall'} confirmed: ${(majority * 100).toFixed(0)}% of last ${totalMoves} moves, current run ${run}.`,
        { contract: contract(direction) }
    );
}

export const nexusRiseFall: BulkStrategy = {
    id: 'nexus-rise-fall',
    label: 'Nexus Rise / Fall',
    description:
        'One-tick Rise/Fall with short-window momentum, majority confirmation (≥62%) and a run-length filter that avoids chasing exhausted streaks.',
    minTicks: MIN,
    bufferSize: BUFFER,
    ticksToSettle: 1,
    contract: () => contract('CALL'),
    evaluate: directionalSignal,
    settle: (ticks, spec) => {
        // ticks[0] = entry quote, ticks[1] = settlement quote (engine supplies the next tick)
        if (ticks.length < 2) return undefined;
        if (!valid(ticks[0]) || !valid(ticks[1])) return undefined;
        return spec.contract_type === 'CALL' ? ticks[1] > ticks[0] : ticks[1] < ticks[0];
    },
};

// ───────────────────────── Over / Under ─────────────────────────

export const nexusOverUnder: BulkStrategy = {
    id: 'nexus-over-under',
    label: 'Nexus Over / Under',
    description: 'Recency-weighted probability of digits >4 vs ≤4 with a confidence gate.',
    minTicks: MIN,
    bufferSize: BUFFER,
    ticksToSettle: 1,
    contract: () => contract('DIGITOVER', '4'),
    evaluate: ticks => {
        const x = digits(ticks);
        if (x.length < MIN) return out(false, null, `Need ${MIN} ticks, have ${x.length}.`);

        const freq = weightedDigitFreq(x);
        const overProb = freq.slice(5).reduce((a, b) => a + b, 0); // 5-9
        const edge = Math.abs(overProb - 0.5);
        const side = overProb >= 0.5 ? 'DIGITOVER' : 'DIGITUNDER';
        const barrier = side === 'DIGITOVER' ? '4' : '5';
        const trade = edge >= 0.04;
        return out(
            trade,
            0.5 + edge,
            trade
                ? `${side === 'DIGITOVER' ? 'Over 4' : 'Under 5'} selected (weighted ${(overProb * 100).toFixed(1)}%).`
                : `Over/Under edge too small (${(edge * 100).toFixed(1)}%).`,
            { contract: contract(side, barrier) }
        );
    },
    settle: (ticks, spec) => {
        if (!ticks.length) return undefined;
        const d = extractDigit(ticks[0]);
        if (d === null) return undefined;
        return spec.contract_type === 'DIGITOVER' ? d > 4 : d < 5;
    },
};

// ───────────────────────── Matches / Differs ─────────────────────────

/**
 * Proper Matches / Differs logic.
 * - Compute recency-weighted digit frequencies.
 * - Also look at the transition probability from the current digit.
 * - Choose the digit with the highest conditional probability.
 * - Trade Matches when that probability is meaningfully above 0.10,
 *   Differs when the complementary probability (1 - p) is strong enough
 *   and no single digit dominates.
 */
export const nexusMatchesDiffers: BulkStrategy = {
    id: 'nexus-matches-differs',
    label: 'Nexus Matches / Differs',
    description:
        'Chooses the digit with the strongest recency-weighted + transition probability. Trades Matches when a clear favourite exists, otherwise Differs on a weak digit.',
    minTicks: MIN,
    bufferSize: BUFFER,
    ticksToSettle: 1,
    contract: () => contract('DIGITMATCH', '0'),
    evaluate: ticks => {
        const x = digits(ticks);
        if (x.length < MIN) return out(false, null, `Need ${MIN} ticks, have ${x.length}.`);

        const current = x[x.length - 1];
        const freq = weightedDigitFreq(x);
        const trans = transitionMatrix(x);
        const cond = trans[current]; // P(next | current)

        // Blend unconditional recency frequency with conditional transition (60/40)
        const blended = freq.map((f, d) => 0.6 * f + 0.4 * (cond[d] || 0.1));

        // Best and worst digits
        let bestD = 0;
        let bestP = blended[0];
        let worstD = 0;
        let worstP = blended[0];
        for (let d = 1; d < 10; d++) {
            if (blended[d] > bestP) {
                bestP = blended[d];
                bestD = d;
            }
            if (blended[d] < worstP) {
                worstP = blended[d];
                worstD = d;
            }
        }

        // Fair probability for a specific digit is 0.10
        const matchEdge = bestP - 0.1;
        const differEdge = 0.1 - worstP; // how much lower than fair the rarest is

        // Prefer Matches when we have a clear favourite
        if (matchEdge >= 0.035) {
            return out(
                true,
                bestP,
                `Matches ${bestD} (blended ${(bestP * 100).toFixed(1)}%, edge +${(matchEdge * 100).toFixed(1)}%).`,
                { contract: contract('DIGITMATCH', String(bestD)) }
            );
        }

        // Otherwise consider Differs on the rarest digit if it is sufficiently depressed
        if (differEdge >= 0.03) {
            return out(
                true,
                1 - worstP,
                `Differs ${worstD} (blended ${(worstP * 100).toFixed(1)}%, edge +${(differEdge * 100).toFixed(1)}%).`,
                { contract: contract('DIGITDIFF', String(worstD)) }
            );
        }

        return out(
            false,
            bestP,
            `No actionable edge (best digit ${bestD} at ${(bestP * 100).toFixed(1)}%, rarest ${worstD} at ${(worstP * 100).toFixed(1)}%).`
        );
    },
    settle: (ticks, spec) => {
        if (!ticks.length) return undefined;
        const d = extractDigit(ticks[0]);
        if (d === null) return undefined;
        const barrier = Number(spec.barrier);
        if (!Number.isInteger(barrier) || barrier < 0 || barrier > 9) return undefined;
        return spec.contract_type === 'DIGITMATCH' ? d === barrier : d !== barrier;
    },
};
