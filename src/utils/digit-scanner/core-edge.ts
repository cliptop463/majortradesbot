/**
 * Shared mathematical core for digit-scanner strategies.
 *
 * Works for every trade kind the modal supports:
 *   - Matches / Differs  (10-way, barrier digit)
 *   - Even / Odd         (binary parity)
 *   - Over / Under       (binary threshold around 4.5)
 *
 * Design (Deriv reality):
 * - Digits on volatility indices are close to uniform and nearly independent.
 * - Any edge is small and short-lived; we only surface signals when several
 *   independent views agree and the estimated probability clears a minimum
 *   edge over the fair rate.
 * - We never claim a calibrated win probability — scores are ranking indices.
 */

export type TradeKind = 'matches_differs' | 'even_odd' | 'over_under';

export interface EdgeEstimate {
    /** Predicted side / digit label for display */
    label: string;
    /** Fair probability under uniformity (0.10 for a digit, 0.50 for binary) */
    fair: number;
    /** Recency-weighted empirical probability */
    empirical: number;
    /** Transition-conditioned probability (falls back to empirical when N is small) */
    conditional: number;
    /** Blended estimate used for ranking */
    blended: number;
    /** blended - fair */
    edge: number;
    /** 0..1 confidence from sample size and agreement of the two estimators */
    confidence: number;
}

const HALF_LIFE = 45;

function recencyWeights(n: number): number[] {
    const w: number[] = new Array(n);
    for (let i = 0; i < n; i++) {
        const age = n - 1 - i;
        w[i] = Math.exp((-Math.LN2 * age) / HALF_LIFE);
    }
    return w;
}

/** Recency-weighted frequency of each class 0..K-1 */
export function weightedFrequencies(values: readonly number[], classes: number): number[] {
    const weights = recencyWeights(values.length);
    const counts = new Array(classes).fill(0);
    let total = 0;
    values.forEach((v, i) => {
        if (v >= 0 && v < classes) {
            counts[v] += weights[i];
            total += weights[i];
        }
    });
    if (total <= 0) return counts.map(() => 1 / classes);
    return counts.map(c => c / total);
}

/** First-order transition matrix (Laplace-smoothed) */
export function transitionMatrix(values: readonly number[], classes: number): number[][] {
    const matrix = Array.from({ length: classes }, () => new Array(classes).fill(1)); // Laplace +1
    const rowSum = new Array(classes).fill(classes);
    for (let i = 1; i < values.length; i++) {
        const from = values[i - 1];
        const to = values[i];
        if (from >= 0 && from < classes && to >= 0 && to < classes) {
            matrix[from][to] += 1;
            rowSum[from] += 1;
        }
    }
    return matrix.map((row, from) => row.map(c => c / rowSum[from]));
}

/**
 * Map raw digits into the target space for a trade kind.
 * - matches_differs → identity 0..9
 * - even_odd        → 0 = even, 1 = odd
 * - over_under      → 0 = under (0-4), 1 = over (5-9)
 */
export function projectDigits(digits: readonly number[], kind: TradeKind): number[] {
    if (kind === 'matches_differs') return digits.slice();
    if (kind === 'even_odd') return digits.map(d => d % 2);
    return digits.map(d => (d >= 5 ? 1 : 0));
}

export function classCount(kind: TradeKind): number {
    return kind === 'matches_differs' ? 10 : 2;
}

export function fairProbability(kind: TradeKind): number {
    return kind === 'matches_differs' ? 0.1 : 0.5;
}

/**
 * Core edge estimate for the strongest class under the chosen trade kind.
 * For Matches we return the hottest digit; for Differs the caller can invert.
 */
export function estimateStrongestEdge(
    digits: readonly number[],
    kind: TradeKind,
    options?: { preferCold?: boolean }
): EdgeEstimate | null {
    if (digits.length < 40) return null;
    if (digits.some(d => !Number.isInteger(d) || d < 0 || d > 9)) return null;

    const projected = projectDigits(digits, kind);
    const K = classCount(kind);
    const fair = fairProbability(kind);
    const empirical = weightedFrequencies(projected, K);
    const trans = transitionMatrix(projected, K);
    const current = projected[projected.length - 1];
    const conditional = current >= 0 && current < K ? trans[current] : empirical;

    // Blend: more weight on conditional when we have enough transitions
    const blendWeight = Math.min(0.45, projected.length / 400);
    const blended = empirical.map((e, i) => (1 - blendWeight) * e + blendWeight * conditional[i]);

    let best = 0;
    let bestP = blended[0];
    for (let i = 1; i < K; i++) {
        const preferCold = options?.preferCold === true;
        if (preferCold ? blended[i] < bestP : blended[i] > bestP) {
            best = i;
            bestP = blended[i];
        }
    }

    const edge = options?.preferCold ? fair - bestP : bestP - fair;
    const agreement = 1 - Math.abs(empirical[best] - conditional[best]);
    const sampleFactor = Math.min(1, projected.length / 200);
    const confidence = Math.max(0, Math.min(1, 0.55 * sampleFactor + 0.45 * agreement));

    let label: string;
    if (kind === 'matches_differs') {
        label = options?.preferCold ? `Differs ${best}` : `Matches ${best}`;
    } else if (kind === 'even_odd') {
        label = best === 0 ? 'Even' : 'Odd';
    } else {
        label = best === 1 ? 'Over 4' : 'Under 5';
    }

    return {
        label,
        fair,
        empirical: empirical[best],
        conditional: conditional[best],
        blended: bestP,
        edge,
        confidence,
    };
}

/** Recommended minimum edges before a signal is considered actionable. */
export const MIN_EDGE = {
    matches_differs: 0.035, // 3.5 pp above 10%
    even_odd: 0.04,         // 4 pp above 50%
    over_under: 0.04,
} as const;

export function isActionable(estimate: EdgeEstimate, kind: TradeKind): boolean {
    return estimate.edge >= MIN_EDGE[kind] && estimate.confidence >= 0.35;
}
