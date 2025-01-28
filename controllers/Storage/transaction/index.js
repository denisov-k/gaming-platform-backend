module.exports = context => {
  return {
    async insert(document) {
      return context.db.transaction.create(document);
    },
    getOne(id) {
      return context.db.transaction.findOne({
        where: {
          id: id,
        },
      }).then(result => {
        return {
          id: result.id,
          name: result.name,
          createdAt: result.createdAt,
          updatedAt: result.updatedAt,
        }
      });
    },
    async getMany(size = 100) {

      let result = await context.db.transaction.findAll({
        limit: size,
      });

      return result.map(result => {
        return {
          id: result.id,
          name: result.name,
          createdAt: result.createdAt,
          updatedAt: result.updatedAt,
        }
      });
    },
    async getTotal(userId) {

      let transactions = await context.db.transaction.findAll({
        where: {
          user_id: userId
        },
      });

      return transactions.reduce((accum, transaction) => {
        if (transaction.type === 'increase')
          return accum + transaction.amount;
        else if (transaction.type === 'decrease')
          return accum - transaction.amount;
        else
          return accum;
      }, 0);
    }
  };
};


function base64ToUint8Array(base64) {
  const binaryString = atob(base64);

  const uint8Array = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    uint8Array[i] = binaryString.charCodeAt(i);
  }

  return uint8Array;
}