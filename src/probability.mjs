// Probability under the unmodified joiner distribution, including blank. Context
// bias affects token selection, but must not inflate the reported model score.
// This is conditional on the greedy alignment, not a sum over RNN-T alignments.
export function selectedLogProbability(logits, selected) {
  let maximum = -Infinity;
  for (const value of logits) {
    if (!Number.isFinite(value)) throw new Error('Non-finite joiner output.');
    maximum = Math.max(maximum, value);
  }
  let sum = 0;
  for (const value of logits) sum += Math.exp(value - maximum);
  return logits[selected] - maximum - Math.log(sum);
}
