import type { BulkConfig, BulkStrategy, ContractSpec, MarketTick, SignalResult, TradeIntent } from '../types';

/**
 * Last-Ticks Matches – improved ranking.
 *
 * Instead of pure lowest-frequency (which can pick extremely rare digits that
 * have almost never appeared), we now rank by a score that balances:
 *   - low frequency (we still prefer relatively rare digits)
 *   - recency (longer time since last appearance is good for Matches)
 *   - a soft floor so we never pick a digit that has zero observations
 *     in the look-back window when better alternatives exist.
 */

export const MIN_MATCHES_TICK_COUNT = 1;
export const MAX_MATCHES_TICK_COUNT = 10;
export const DEFAULT_MATCHES_TICK_COUNT = 5;
export const MATCHES_LOOKBACK_TICK_COUNT = 100;

export function extractFinalDigit(tick: Pick<MarketTick, 'quote' | 'pipSize'>): number | null {
    const { quote, pipSize } = tick;
    if (!Number.isFinite(quote) || !Number.isInteger(pipSize) || pipSize === null || pipSize < 0 || pipSize > 12) {
        return null;
    }
    const [mantissa, exponentText = '0'] = Math.abs(quote).toString().toLowerCase().split('e');
    const [integerPart, fractionalPart = ''] = mantissa.split('.');
    const coefficient = BigInt(`${integerPart}${fractionalPart}`);
    const scaleShift = pipSize + Number(exponentText) - fractionalPart.length;
    let scaledQuote: bigint;
    if (scaleShift >= 0) {
        scaledQuote = coefficient * 10n ** BigInt(scaleShift);
    } else {
        const divisor = 10n ** BigInt(-scaleShift);
        scaledQuote = (coefficient + divisor / 2n) / divisor;
    }
    return Number(scaledQuote % 10n);
}

export function validateMatchesTickCount(count: number): boolean {
    return Number.isInteger(count) && count >= MIN_MATCHES_TICK_COUNT && count <= MAX_MATCHES_TICK_COUNT;
}

/**
 * Score for ranking digits when choosing Matches barriers.
 * Lower score = more attractive for Matches.
 * score = frequency + small penalty for never having been seen + recency bonus
 */
function digitAttractiveness(count: number, lastSeenIndex: number, windowLen: number): number {
    const freq = count / Math.max(1, windowLen);
    const neverSeenPenalty = count === 0 ? 0.15 : 0;
    // Prefer digits that have not appeared recently (higher lastSeen distance)
    const recencyBonus = lastSeenIndex >= 0 ? (windowLen - 1 - lastSeenIndex) / windowLen * 0.08 : 0;
    return freq + neverSeenPenalty - recencyBonus;
}

export function createMatchIntents(ticks: readonly MarketTick[], count: number): TradeIntent[] {
    if (!validateMatchesTickCount(count)) {
        throw new RangeError(
            `Number of recent tick digits must be a whole number from ${MIN_MATCHES_TICK_COUNT} to ${MAX_MATCHES_TICK_COUNT}.`
        );
    }

    const recent = ticks.slice(-MATCHES_LOOKBACK_TICK_COUNT);
    if (recent.length < count) return [];

    const counts = Array<number>(10).fill(0);
    const lastSeen = Array<number>(10).fill(-1);

    recent.forEach((tick, index) => {
        const digit = extractFinalDigit(tick);
        if (digit === null) {
            throw new Error('Tick precision metadata is unavailable for Last-Ticks Matches.');
        }
        counts[digit]++;
        lastSeen[digit] = index;
    });

    const ranked = Array.from({ length: 10 }, (_, digit) => digit).sort((a, b) => {
        const scoreA = digitAttractiveness(counts[a], lastSeen[a], recent.length);
        const scoreB = digitAttractiveness(counts[b], lastSeen[b], recent.length);
        return scoreA - scoreB || a - b;
    });

    return ranked.slice(0, count).map(digit => ({
        spec: {
            contract_type: 'DIGITMATCH',
            duration: 1,
            duration_unit: 't',
            barrier: String(digit),
        },
        sourceDigit: digit,
    }));
}

const contract = (_config: BulkConfig): ContractSpec => ({
    contract_type: 'DIGITMATCH',
    duration: 1,
    duration_unit: 't',
    barrier: '0',
});

function evaluateMatches(ticks: readonly number[], count: number): SignalResult {
    const trade = validateMatchesTickCount(count) && ticks.length >= count;
    return {
        trade,
        score: null,
        reason: trade
            ? `Collected ${count} fresh ticks for a batch of unique match barriers.`
            : 'Collecting fresh ticks for the next match batch.',
    };
}

export const lastTicksMatches: BulkStrategy = {
    id: 'last-ticks-matches',
    label: 'Last-Ticks Matches',
    description:
        'Each batch uses unique DIGITMATCH barriers ranked by a balanced score of low frequency + recency. Never picks completely unseen digits when better options exist. Historical heuristic only – does not guarantee wins.',
    minTicks: MIN_MATCHES_TICK_COUNT,
    bufferSize: MATCHES_LOOKBACK_TICK_COUNT,
    ticksToSettle: 1,
    contract,
    evaluate: ticks => evaluateMatches(ticks, DEFAULT_MATCHES_TICK_COUNT),
    evaluateWithConfig: (ticks, config) => evaluateMatches(ticks, config.matchesTickCount),
    settle: () => undefined,
    createTradeIntents(ticks, config) {
        return createMatchIntents(ticks, config.matchesTickCount);
    },
    settleIntent(ticksAfterEntry, intent) {
        const settlementTick = ticksAfterEntry[0];
        if (!settlementTick) return undefined;
        const settlementDigit = extractFinalDigit(settlementTick);
        const barrier = Number(intent.spec.barrier);
        if (settlementDigit === null || !Number.isInteger(barrier) || barrier < 0 || barrier > 9) return undefined;
        return settlementDigit === barrier;
    },
    batchSize: config => config.matchesTickCount,
};
