// Money a challan still holds in each wallet, for deleting the challan.
const { WalletTransaction } = require('../models');

/**
 * Every wallet entry on the challan added up per wallet: payments in (+) and reversals out (-). Only a positive
 * remainder is still in a wallet, so only that is reversed when the challan is deleted. A payment already
 * reversed (Reverse Payments) nets to 0 and is never taken out a second time.
 *
 * remainders: one per wallet with money left, shaped like a wallet entry (latest payment's details, amount = what
 * is left). hasEntries: false when the challan never had a wallet entry (old records: callers fall back to the
 * challan's own wallet and paid amount).
 */
async function walletRemainders(challanId) {
  const entries = await WalletTransaction.find({ challanId }).sort({ createdAt: 1 }).lean();
  const byWallet = new Map();
  for (const t of entries) {
    const key = String(t.destinationWallet || '');
    const g = byWallet.get(key) || { left: 0, last: null };
    g.left += Number(t.amount) || 0;
    if ((Number(t.amount) || 0) > 0) g.last = t;
    byWallet.set(key, g);
  }
  const remainders = [...byWallet.values()]
    .filter(g => g.left > 0 && g.last)
    .map(g => ({ ...g.last, amount: Math.round(g.left * 100) / 100 }));
  return { remainders, hasEntries: entries.length > 0 };
}

module.exports = { walletRemainders };
