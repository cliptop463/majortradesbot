import type { BulkConfig, BulkStrategy, ContractSpec, SignalDiagnostics, SignalResult } from '../types';

/**
 * Improved Nexus Tick Striker for Deriv TICKHIGH (selected tick = 5).
 *
 * Core idea:
 * - Estimate the probability that the 5th future tick will be the highest of the next 5.
 * - Use three complementary signals that are mathematically well-defined:
 *     1. Short-term upward pressure (mean of recent signed returns)
 *     2. Continuation probability conditioned on the current direction
 *     3. Distance from local resistance (avoid buying into obvious tops)
 * - Apply a hard reversal-risk gate so we do not enter when exhaustion is high.
 */

export const CONTEXT_TICKS = 800;
export const BUFFER_SIZE_NEXUS = 1000;
export const SHORT_WINDOW = 40;
export const MIN_TICKS_NEXUS = 400;
export const DURATION_NEXUS = 5;
export const ENTRY_THRESHOLD = 0.58;
export const MAX_REVERSAL_RISK = 0.38;

const valid = (q: number) => Number.isFinite(q) && q > 0;

const mean = (xs: readonly number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

/** Direction series: 1 = up, 0 = down/flat. */
function directionSeries(quotes: readonly number[]): number[] {
    return quotes.slice(1).map((q, i) => (q > quotes[i] ? 1 : 0));
}

/**
 * Continuation score: probability that the next move continues the current direction,
 * blended with the long-run up frequency.
 * Formula: 0.60 * P(same | previous was same) + 0.40 * overall up rate.
 */
export function continuationScore(directions: readonly number[]): number {
    if (directions.length < 12) return 0.5;
    const current = directions[directions.length - 1];
    const overall = mean(directions);

    let same = 0;
    let opportunities = 0;
    for (let i = 1; i < directions.length; i++) {
        if (directions[i - 1] === current) {
            opportunities++;
            if (directions[i] === current) same++;
        }
    }
    const conditional = opportunities > 0 ? same / opportunities : overall;
    return 0.6 * conditional + 0.4 * overall;
}

export interface NexusSignal {
    score: number;
    reversalRisk: number;
    longUpShare: number;
    shortUpShare: number;
    runLength: number;
    nearResistance: boolean;
}

export function analyzeNexusTicks(ticks: readonly number[]): NexusSignal | null {
    if (ticks.length < MIN_TICKS_NEXUS || ticks.some(q => !valid(q))) return null;

    const context = ticks.slice(-CONTEXT_TICKS);
    const directions = directionSeries(context);
    if (directions.length < SHORT_WINDOW) return null;

    const longUpShare = mean(directions);
    const shortUpShare = mean(directions.slice(-SHORT_WINDOW));
    const continuation = continuationScore(directions);
    const currentDirection = directions[directions.length - 1];

    // Current run length
    let runLength = 1;
    for (let i = directions.length - 2; i >= 0 && directions[i] === currentDirection; i--) {
        runLength++;
    }

    // Local resistance (last 80 ticks)
    const resistanceWindow = context.slice(-80);
    const low = Math.min(...resistanceWindow);
    const high = Math.max(...resistanceWindow);
    const position = high > low ? (context[context.length - 1] - low) / (high - low) : 0.5;
    const nearResistance = currentDirection === 1 && position >= 0.88;

    // Exhaustion grows with run length; resistance adds extra risk
    const exhaustion = Math.min(1, Math.max(0, (runLength - 4) / 10));
    const reversalRisk = Math.min(1, 0.55 * exhaustion + (nearResistance ? 0.40 : 0));

    // Final score: balanced combination of long-term, short-term and continuation
    const score =
        0.30 * longUpShare +
        0.35 * shortUpShare +
        0.35 * continuation;

    return { score, reversalRisk, longUpShare, shortUpShare, runLength, nearResistance };
}

function diagnostics(
    ticks: number,
    score: number | null,
    available: boolean,
    code: string | null,
    reason: string | null
): SignalDiagnostics {
    return {
        tickCount: ticks,
        trainingSampleCount: 0,
        positiveExamples: 0,
        negativeExamples: 0,
        positiveOutcomeRate: null,
        negativeOutcomeRate: null,
        currentModelScore: score,
        entryThreshold: ENTRY_THRESHOLD,
        modelTrained: false,
        signalAvailable: available,
        rejectionCode: code,
        rejectionReason: reason,
    };
}

function reject(ticks: number, code: string, reason: string, score: number | null = null): SignalResult {
    return {
        trade: false,
        score,
        reason,
        diagnostics: diagnostics(ticks, score, false, code, reason),
    };
}

export function evaluateNexusTicks(ticks: readonly number[]): SignalResult {
    const window = ticks.slice(-BUFFER_SIZE_NEXUS);

    if (window.some(q => !valid(q))) {
        return reject(window.length, 'invalid_tick_data', 'Quotes must be finite positive numbers.');
    }
    if (window.length < MIN_TICKS_NEXUS) {
        return reject(window.length, 'insufficient_ticks', `Need ${MIN_TICKS_NEXUS} ticks, have ${window.length}.`);
    }

    const signal = analyzeNexusTicks(window);
    if (!signal) {
        return reject(window.length, 'analysis_failed', 'Could not analyse the tick sequence.');
    }

    const reversal = signal.reversalRisk > MAX_REVERSAL_RISK;
    const upwardBias = signal.shortUpShare >= 0.52 && signal.longUpShare >= 0.48;
    const trade = signal.score >= ENTRY_THRESHOLD && upwardBias && !reversal;

    const reason = trade
        ? `Nexus score ${signal.score.toFixed(3)} ≥ ${ENTRY_THRESHOLD}, short-up ${signal.shortUpShare.toFixed(3)}, run ${signal.runLength}, reversal risk ${signal.reversalRisk.toFixed(3)}.`
        : `Rejected – score ${signal.score.toFixed(3)}, short-up ${signal.shortUpShare.toFixed(3)}, reversal risk ${signal.reversalRisk.toFixed(3)}${reversal ? ' (high)' : ''}.`;

    return {
        trade,
        score: signal.score,
        reason,
        diagnostics: diagnostics(window.length, signal.score, trade, trade ? null : 'entry_gate', reason),
    };
}

const contract = (_config: BulkConfig): ContractSpec => ({
    contract_type: 'TICKHIGH',
    duration: DURATION_NEXUS,
    duration_unit: 't',
    selected_tick: DURATION_NEXUS,
});

/**
 * Settlement for TICKHIGH selected_tick = 5:
 * the 5th tick must be strictly higher than each of the preceding 4 ticks.
 */
export function settleNexusTicks(ticksAfterEntry: readonly number[], spec: ContractSpec): boolean | undefined {
    if (ticksAfterEntry.length < DURATION_NEXUS) return undefined;
    if ((spec.selected_tick ?? DURATION_NEXUS) !== DURATION_NEXUS) return false;

    const five = ticksAfterEntry.slice(0, DURATION_NEXUS);
    if (five.some(q => !valid(q))) return false;

    const selected = five[4];
    return five[0] < selected && five[1] < selected && five[2] < selected && five[3] < selected;
}

export const nexusTickStriker: BulkStrategy = {
    id: 'nexus-tick-striker',
    label: 'Nexus Tick Striker',
    description:
        'TICKHIGH (selected tick 5) with continuation probability, short/long upward bias and a hard reversal-risk gate that blocks entries near local resistance or after long runs.',
    minTicks: MIN_TICKS_NEXUS,
    bufferSize: BUFFER_SIZE_NEXUS,
    ticksToSettle: DURATION_NEXUS,
    contract,
    evaluate: evaluateNexusTicks,
    settle: settleNexusTicks,
};
