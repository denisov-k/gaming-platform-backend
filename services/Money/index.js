const MONEY_SCALE = 100;

function normalizeAmount(value) {
  const amount = Number(value);

  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Amount must be greater than zero');
  }

  return roundAmount(amount);
}

function roundAmount(value) {
  return Math.round(Number(value) * MONEY_SCALE) / MONEY_SCALE;
}

function sumAmounts(values) {
  return roundAmount(values.reduce((total, value) => total + Number(value || 0), 0));
}

module.exports = {
  normalizeAmount,
  roundAmount,
  sumAmounts
};
