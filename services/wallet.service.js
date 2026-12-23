const mongoose = require('mongoose');
const User = require('../models/User');
const WalletLedger = require('../models/WalletLedger');
const {
  getNYMonthString,
  calculateBonusExpiry,
  getRewardConfig,
} = require('../utils/rewardHelpers');

/**
 * Credit Purchased Coins (never expire)
 */
const creditPurchasedCoins = async ({
  userId,
  amount,
  source,
  idempotencyKey,
  referenceId = null,
  description,
}) => {
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error('Credit amount must be a positive integer');
  }

  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      // Check for duplicate idempotencyKey to prevent double crediting
      if (idempotencyKey) {
        const existing = await WalletLedger.findOne({ idempotencyKey }).session(session);
        if (existing) {
          result = { duplicate: true, ledgerEntry: existing };
          return;
        }
      }

      // Create ledger entry for purchased coins
      const [ledgerEntry] = await WalletLedger.create(
        [{
          user: userId,
          walletType: 'purchased',
          entryType: 'CREDIT',
          source,
          amount,
          idempotencyKey,
          referenceId,
          description,
        }],
        { session }
      );

      // Update user's purchased coin balance atomically
      const updatedUser = await User.findByIdAndUpdate(
        userId,
        { $inc: { coinBalance: amount } },
        { new: true, session }
      );

      if (!updatedUser) throw new Error('User not found');

      result = {
        duplicate: false,
        ledgerEntry,
        purchasedBalance: updatedUser.coinBalance,
        bonusBalance: updatedUser.bonusCoinBalance,
      };
    });
    return result;
  } finally {
    await session.endSession();
  }
};

/**
 * Credit Bonus Coins (expires last day of following calendar month)
 */
const creditBonusCoins = async ({
  userId,
  amount,
  source,
  idempotencyKey,
  referenceId = null,
  description,
  earnedAt = new Date(),
}) => {
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error('Bonus credit amount must be a positive integer');
  }

  const creditMonth = getNYMonthString(earnedAt);
  const expiresAt = calculateBonusExpiry(earnedAt);

  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      if (idempotencyKey) {
        const existing = await WalletLedger.findOne({ idempotencyKey }).session(session);
        if (existing) {
          result = { duplicate: true, ledgerEntry: existing };
          return;
        }
      }

      const [ledgerEntry] = await WalletLedger.create(
        [{
          user: userId,
          walletType: 'bonus',
          entryType: 'CREDIT',
          source,
          amount,
          creditMonth,
          expiresAt,
          remainingAmount: amount, // Tracked for FIFO spend & monthly expiry sweep
          idempotencyKey,
          referenceId,
          description,
        }],
        { session }
      );

      const updatedUser = await User.findByIdAndUpdate(
        userId,
        { $inc: { bonusCoinBalance: amount } },
        { new: true, session }
      );

      if (!updatedUser) throw new Error('User not found');

      result = {
        duplicate: false,
        ledgerEntry,
        purchasedBalance: updatedUser.coinBalance,
        bonusBalance: updatedUser.bonusCoinBalance,
      };
    });
    return result;
  } finally {
    await session.endSession();
  }
};

/**
 * Unlock a chapter using PRD wallet eligibility & deduction order rules:
 * - Chapters > bonusChapterMaxCost (default 20): Purchased coins ONLY (no bonus part-pay)
 * - Chapters <= bonusChapterMaxCost: Bonus coins FIRST (FIFO by expiry), then Purchased coins
 * - Lazily sweeps any expired bonus batches inside the same transaction so cron never double-processes them
 */
const spendCoinsForChapter = async ({ userId, chapter, bookTitle }) => {
  if (!chapter || !chapter._id) {
    throw Object.assign(new Error('Invalid chapter'), { statusCode: 400 });
  }

  const cost = chapter.coinCost;
  if (!Number.isSafeInteger(cost) || cost <= 0) {
    throw Object.assign(new Error('Invalid chapter coin cost'), { statusCode: 400 });
  }

  const config = await getRewardConfig();
  const maxBonusEligibleCost = config.bonusChapterMaxCost ?? 20;
  const isBonusEligible = cost <= maxBonusEligibleCost;

  const session = await mongoose.startSession();
  try {
    let outcome;
    await session.withTransaction(async () => {
      const user = await User.findById(userId)
        .select('coinBalance bonusCoinBalance unlockedChapters role')
        .session(session);

      if (!user) throw Object.assign(new Error('User not found'), { statusCode: 404 });
      if (user.role === 'admin') {
        throw Object.assign(new Error('Admins do not need to unlock chapters'), { statusCode: 403 });
      }
      if (user.unlockedChapters.some((id) => id.equals(chapter._id))) {
        throw Object.assign(new Error('Chapter already unlocked'), { statusCode: 400 });
      }

      const now = new Date();
      let bonusToDeduct = 0;
      let purchasedToDeduct = 0;
      let activeBatches = [];

      if (!isBonusEligible) {
        // Strict rule: > 20 coins requires purchased coins only
        if (user.coinBalance < cost) {
          throw Object.assign(
            new Error(`Insufficient purchased coins. Chapters above ${maxBonusEligibleCost} coins require purchased coins.`),
            { statusCode: 400 }
          );
        }
        purchasedToDeduct = cost;
      } else {
        // 1. Fetch ALL bonus credit batches with remainingAmount > 0 (both expired and active)
        const unconsumedBatches = await WalletLedger.find({
          user: userId,
          walletType: 'bonus',
          entryType: 'CREDIT',
          remainingAmount: { $gt: 0 },
        })
          .sort({ expiresAt: 1, createdAt: 1 })
          .session(session);

        const expiredBatches = [];
        for (const batch of unconsumedBatches) {
          if (batch.expiresAt && batch.expiresAt <= now) {
            expiredBatches.push(batch);
          } else {
            activeBatches.push(batch);
          }
        }

        // 2. Clean up any expired batches right now inside this transaction
        if (expiredBatches.length > 0) {
          const expiredTotal = expiredBatches.reduce((sum, b) => sum + b.remainingAmount, 0);

          await WalletLedger.updateMany(
            { _id: { $in: expiredBatches.map((b) => b._id) } },
            { $set: { remainingAmount: 0 } },
            { session }
          );

          await WalletLedger.create(
            [{
              user: userId,
              walletType: 'bonus',
              entryType: 'EXPIRY',
              source: 'MONTHLY_EXPIRY',
              amount: -expiredTotal,
              description: `Expired ${expiredTotal} unused bonus coins`,
            }],
            { session }
          );
        }

        // 3. Reconcile bonusCoinBalance to the exact sum of unexpired batches
        const trueSpendableBonus = activeBatches.reduce(
          (sum, batch) => sum + batch.remainingAmount,
          0
        );
        user.bonusCoinBalance = trueSpendableBonus;

        const totalAvailable = trueSpendableBonus + user.coinBalance;
        if (totalAvailable < cost) {
          throw Object.assign(new Error('Insufficient coins'), { statusCode: 400 });
        }

        bonusToDeduct = Math.min(trueSpendableBonus, cost);
        purchasedToDeduct = cost - bonusToDeduct;
      }

      // 4. Consume active bonus coin batches FIFO (oldest expiresAt first)
      if (bonusToDeduct > 0) {
        let remainingToConsume = bonusToDeduct;

        for (const batch of activeBatches) {
          if (remainingToConsume <= 0) break;
          const take = Math.min(batch.remainingAmount, remainingToConsume);
          batch.remainingAmount -= take;
          remainingToConsume -= take;
          await batch.save({ session });
        }

        // Strict invariant guard: abort transaction if batch consumption did not match deduction
        if (remainingToConsume !== 0) {
          throw Object.assign(
            new Error(`Wallet batch reconciliation error: ${remainingToConsume} bonus coins unconsumed`),
            { statusCode: 500 }
          );
        }

        await WalletLedger.create(
          [{
            user: userId,
            walletType: 'bonus',
            entryType: 'SPEND',
            source: 'CHAPTER_UNLOCK',
            amount: -bonusToDeduct,
            idempotencyKey: `unlock:bonus:${userId}:${chapter._id}`,
            referenceId: chapter._id.toString(),
            description: `Unlocked "${bookTitle}" - Chapter ${chapter.chapterNo}`,
          }],
          { session }
        );
      }

      // 5. Deduct purchased coins if needed
      if (purchasedToDeduct > 0) {
        await WalletLedger.create(
          [{
            user: userId,
            walletType: 'purchased',
            entryType: 'SPEND',
            source: 'CHAPTER_UNLOCK',
            amount: -purchasedToDeduct,
            idempotencyKey: `unlock:purchased:${userId}:${chapter._id}`,
            referenceId: chapter._id.toString(),
            description: `Unlocked "${bookTitle}" - Chapter ${chapter.chapterNo}`,
          }],
          { session }
        );
      }

      // 6. Update User balances & unlockedChapters atomically
      user.bonusCoinBalance -= bonusToDeduct;
      user.coinBalance -= purchasedToDeduct;
      user.unlockedChapters.push(chapter._id);
      await user.save({ session });

      outcome = {
        purchasedCoinsSpent: purchasedToDeduct,
        bonusCoinsSpent: bonusToDeduct,
        remainingPurchasedCoins: user.coinBalance,
        remainingBonusCoins: user.bonusCoinBalance,
      };
    });

    return outcome;
  } catch (err) {
    // Convert concurrent duplicate-click idempotency collisions into a clean 400
    if (err.code === 11000 && err.keyPattern?.idempotencyKey) {
      throw Object.assign(new Error('Chapter already unlocked'), { statusCode: 400 });
    }
    throw err;
  } finally {
    await session.endSession();
  }
};

/**
 * Returns true unexpired bonus balance AND nearest expiring batch summary
 * Prevents stale display if queried right after month-end before the 00:05 cron sweep runs
 */
const getActiveBonusWalletSummary = async (userId) => {
  const now = new Date();
  const batches = await WalletLedger.aggregate([
    {
      $match: {
        user: new mongoose.Types.ObjectId(userId),
        walletType: 'bonus',
        entryType: 'CREDIT',
        remainingAmount: { $gt: 0 },
        expiresAt: { $gt: now },
      },
    },
    {
      $group: {
        _id: '$expiresAt',
        batchTotal: { $sum: '$remainingAmount' },
      },
    },
    { $sort: { _id: 1 } }, // Earliest expiry date first
  ]);

  if (!batches.length) {
    return {
      trueBonusBalance: 0,
      expiringAmount: 0,
      expiresAt: null,
    };
  }

  const trueBonusBalance = batches.reduce((sum, b) => sum + b.batchTotal, 0);

  return {
    trueBonusBalance,
    expiringAmount: batches[0].batchTotal,
    expiresAt: batches[0]._id,
  };
};

/**
 * Returns only the nearest expiring batch summary (kept for backwards compatibility)
 */
const getExpiringBonusSummary = async (userId) => {
  const { expiringAmount, expiresAt } = await getActiveBonusWalletSummary(userId);
  return { expiringAmount, expiresAt };
};

module.exports = {
  creditPurchasedCoins,
  creditBonusCoins,
  spendCoinsForChapter,
  getActiveBonusWalletSummary,
  getExpiringBonusSummary,
};