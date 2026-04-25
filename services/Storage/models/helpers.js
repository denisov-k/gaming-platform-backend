function normalizeMoneyValue(value, defaultValue = '0.00') {
  if (value === null || value === undefined || value === '') {
    return defaultValue;
  }

  const amount = Number(value);

  if (!Number.isFinite(amount)) {
    throw new Error('Money value must be a finite number');
  }

  return amount.toFixed(2);
}

function createMoneyColumn(fieldName, Sequelize, options = {}) {
  const defaultValue = options.defaultValue ?? '0.00';

  return {
    type: Sequelize.DECIMAL(18, 2),
    allowNull: options.allowNull ?? false,
    defaultValue,
    get() {
      const rawValue = this.getDataValue(fieldName);

      if (rawValue === null || rawValue === undefined) {
        return 0;
      }

      return Number(rawValue);
    },
    set(value) {
      this.setDataValue(fieldName, normalizeMoneyValue(value, defaultValue));
    }
  };
}

module.exports = {
  createMoneyColumn,
  normalizeMoneyValue
};
