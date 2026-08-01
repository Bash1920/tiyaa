// Risk / reward profile attached to every directional signal.
//
// The R:R RATIO is not the useful number here — exits are fixed ATR multiples,
// so it is the same on every signal (2.0 under `legacy`). What varies, and what
// decides whether a trade is sane, is the SIZE of the risk: the same 1xATR stop
// is 0.2% of price on a quiet BTC bar and 1.5% on a violent one. A trader
// sizing by habit rather than by stop distance takes wildly different real risk
// on those two trades without noticing.
//
// So this reports magnitudes, not just the ratio, and gives the arithmetic for
// position size. It does NOT choose a risk amount — that is the user's decision
// and depends on account size and tolerance, neither of which this app knows.
// It converts a risk amount they supply into a position size. A calculator, not
// a recommendation.

function pct(x, base) {
  return base ? +(100 * x / base).toFixed(3) : null;
}

/**
 * @param {object} sig  analyze-chart result (needs signal, entry_price,
 *                      target_price, stop_loss, indicators.atr)
 * @param {number} [riskAmount] optional: money the user is willing to lose on
 *                 this trade. Supplied by them; never assumed.
 */
function buildRiskProfile(sig, riskAmount) {
  const side = sig?.signal;
  if (side !== 'BUY' && side !== 'SELL') return null;

  const entry = sig.entry_price;
  const target = sig.target_price;
  const stop = sig.stop_loss;
  if (![entry, target, stop].every((v) => typeof v === 'number' && Number.isFinite(v))) return null;

  const riskPts = Math.abs(entry - stop);
  const rewardPts = Math.abs(target - entry);
  if (!(riskPts > 0)) return null;

  const atr = sig.indicators?.atr;

  // Decimal places follow the instrument, or forex reads as a row of zeros.
  const dp = entry >= 1000 ? 2 : entry >= 1 ? 5 : 8;
  const round = (x) => +x.toFixed(dp);

  const profile = {
    direction: side === 'BUY' ? 'LONG' : 'SHORT',
    entry: round(entry),
    // Risk side
    stop: round(stop),
    risk_points: round(riskPts),
    risk_pct: pct(riskPts, entry),
    // Reward side
    target: round(target),
    reward_points: round(rewardPts),
    reward_pct: pct(rewardPts, entry),
    // Ratio — reported for completeness, but see the note above: it is fixed by
    // the exit profile, not by this signal.
    risk_reward: +(rewardPts / riskPts).toFixed(2),
    ratio_is_fixed_by_profile: true,
    // Volatility context. The same ATR multiple means very different real risk
    // depending on how volatile the instrument currently is, and this is the
    // number that tells you which kind of trade you are looking at.
    atr: atr != null ? round(atr) : null,
    atr_pct: atr != null ? pct(atr, entry) : null,
    // Position sizing arithmetic. Units for ONE unit of account currency risked,
    // so the caller multiplies by whatever they decide to risk.
    units_per_1_risked: +(1 / riskPts).toFixed(10),
    sizing_note: 'position size = (what you risk) / (risk_points). '
      + 'Assumes 1 unit of the quoted instrument; brokers with lot sizes or '
      + 'contract multipliers need that factor applied on top.',
  };

  if (typeof riskAmount === 'number' && riskAmount > 0) {
    const units = riskAmount / riskPts;
    const notional = units * entry;
    // Notional per unit of risk. A tight stop MUST produce a large position —
    // that is the arithmetic, not a mistake — but it is worth stating plainly,
    // because the loss on a gap through the stop scales with notional, not with
    // the risk you intended. A 0.1% stop means ~1000x your risk in exposure.
    const exposureMultiple = notional / riskAmount;
    profile.for_risk_amount = {
      risk_amount: riskAmount,
      position_units: +units.toFixed(8),
      notional: +notional.toFixed(2),
      exposure_multiple: +exposureMultiple.toFixed(1),
      // What the two outcomes are worth, so the trade is legible before it is
      // taken rather than after.
      loss_if_stopped: +riskAmount.toFixed(2),
      gain_if_target: +(units * rewardPts).toFixed(2),
      // Not a limit, a flag. Whether this exposure is acceptable depends on the
      // account and the broker's margin, neither of which this app knows.
      gap_caution: exposureMultiple >= 50
        ? `Position is ${Math.round(exposureMultiple)}x your risk amount in notional, because the stop is only `
          + `${profile.risk_pct}% away. A gap through the stop loses more than ${riskAmount}.`
        : null,
    };
  }

  return profile;
}

module.exports = { buildRiskProfile };
