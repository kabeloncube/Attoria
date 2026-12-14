const express = require('express');
const fs = require('fs');
const path = require('path');
const logger = require('../logger');

module.exports = function createRefineRouter() {
  const router = express.Router();

  // -----------------------------
  // RATIOS SUPPORT (compatibility)
  // -----------------------------
  const ratiosPath = path.join(__dirname, '..', '..', 'public', 'assets', 'config', 'refine-ratios.json');
  let RATIOS = {};
  try {
    const raw = fs.readFileSync(ratiosPath, 'utf8');
    RATIOS = JSON.parse(raw);
  } catch (err) {
    if (err.code && err.code !== 'ENOENT') {
      logger.warn('Could not load refine ratios: %s', err.message);
    }
    RATIOS = {};
  }

  router.get('/ratios', (req, res) => res.json(RATIOS));

  router.get('/ratio', (req, res) => {
    const item = (req.query.item || '').toUpperCase();
    if (!item) return res.status(400).json({ error: 'item query parameter required' });
    const entry = RATIOS[item] || null;
    if (!entry) return res.status(404).json({ error: 'ratio not found' });
    res.json(entry);
  });

  router.post('/batch', express.json(), (req, res) => {
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    const results = items.map(i => {
      const item = (i.item || '').toUpperCase();
      const amount = Number(i.amount) || 0;
      const meta = RATIOS[item] || { refined: 'UNKNOWN', yieldPer: 0.5, sellPrice: 0 };
      const refinedAmount = Math.floor(amount * (meta.yieldPer || 0));
      const gross = refinedAmount * (meta.sellPrice || 0);
      return {
        item,
        rawAmount: amount,
        refinedItem: meta.refined,
        refinedAmount,
        estimatedGross: gross,
        meta
      };
    });
    const totalGross = results.reduce((s, r) => s + (r.estimatedGross || 0), 0);
    res.json({ items: results, totalEstimatedGross: totalGross });
  });

  // --------------------------------------------------
  // REFINING CALCULATION LOGIC (matches PDF spec)
  // --------------------------------------------------
  const CITY_BONUSES = {
    'Lymhurst': 'fiber',
    'Thetford': 'ore',
    'Martlock': 'hide',
    'Fort Sterling': 'wood',
    'Bridgewatch': 'rock'
  };

  const REFINING_RECIPES = {
    2: { raw: 1, previous: 0 },
    3: { raw: 2, previous: 1 },
    4: { raw: 2, previous: 1 },
    5: { raw: 3, previous: 1 },
    6: { raw: 4, previous: 1 },
    7: { raw: 5, previous: 1 },
    8: { raw: 5, previous: 1 }
  };

  const MARKET_TAX_NO_PREMIUM = 0.08;
  const MARKET_TAX_PREMIUM = 0.04;
  const SETUP_FEE_RATE = 0.025;

  const RRR_BONUS_CITY = 0.367;
  const RRR_NON_BONUS_CITY = 0.152;
  const RRR_PERSONAL_ISLAND = 0.0;
  const RRR_BONUS_CITY_FOCUS = 0.539;
  const RRR_NON_BONUS_CITY_FOCUS = 0.435;
  const RRR_PERSONAL_ISLAND_FOCUS = 0.435;

  function calculateRRR(city, resourceType, useFocus) {
    const isBonusCity = CITY_BONUSES[city] === resourceType;
    const isPersonalIsland = city === 'Personal Island';
    if (useFocus) {
      if (isPersonalIsland) return RRR_PERSONAL_ISLAND_FOCUS;
      if (isBonusCity) return RRR_BONUS_CITY_FOCUS;
      return RRR_NON_BONUS_CITY_FOCUS;
    } else {
      if (isPersonalIsland) return RRR_PERSONAL_ISLAND;
      if (isBonusCity) return RRR_BONUS_CITY;
      return RRR_NON_BONUS_CITY;
    }
  }

  function calculateProfit(params) {
    const {
      quantity, rawPrice, prevTierPrice, refinedPrice,
      stationCost, city, resourceType, tier, premium, focus
    } = params;

    const rrr = calculateRRR(city, resourceType, focus);
    const recipe = REFINING_RECIPES[Number(tier)] || REFINING_RECIPES[4];
    const rawRequired = recipe.raw * quantity;
    const prevTierRequired = recipe.previous * quantity;
    const returnedRaw = rawRequired * rrr;
    const returnedPrevTier = prevTierRequired * rrr;
    const effectiveRawUsed = rawRequired - returnedRaw;
    const effectivePrevTierUsed = prevTierRequired - returnedPrevTier;
    const materialCost = (effectiveRawUsed * rawPrice) + (effectivePrevTierUsed * prevTierPrice);
    const totalProductionCostBeforeFees = materialCost + stationCost;
    const setupFee = totalProductionCostBeforeFees * SETUP_FEE_RATE;
    const totalProductionCost = totalProductionCostBeforeFees + setupFee;
    const grossSaleValue = quantity * refinedPrice;
    const marketTaxRate = premium ? MARKET_TAX_PREMIUM : MARKET_TAX_NO_PREMIUM;
    const marketTax = grossSaleValue * marketTaxRate;
    const netSaleValue = grossSaleValue - marketTax;
    const netProfit = netSaleValue - totalProductionCost;
    const profitPerUnit = netProfit / quantity;
    const profitMargin = totalProductionCost > 0 ? (netProfit / totalProductionCost) * 100 : 0;
    const roi = profitMargin;
    const breakEvenSellPricePerUnit = totalProductionCost / quantity / (1 - marketTaxRate);

    return {
      quantity, rawPrice, prevTierPrice, refinedPrice, stationCost,
      stationCostPerUnit: quantity > 0 ? stationCost / quantity : 0,
      city, resourceType, tier, premium, focus,
      rrr, rawRequired, prevTierRequired, returnedRaw, returnedPrevTier,
      effectiveRawUsed, effectivePrevTierUsed, materialCost,
      totalProductionCostBeforeFees, setupFee, totalProductionCost,
      grossSaleValue, marketTaxRate, marketTax, netSaleValue,
      netProfit, profitPerUnit, profitMargin, roi, breakEvenSellPricePerUnit
    };
  }

  function simulateReinvestment(initialQuantity, rrr, rawPrice, prevTierPrice, stationCostPerUnit, premium, tier = 4) {
    const recipe = REFINING_RECIPES[Number(tier)] || REFINING_RECIPES[4];
    let totalRefined = 0;
    let totalCost = 0;
    let remainingRaw = initialQuantity * recipe.raw;
    let remainingPrevTier = initialQuantity * recipe.previous;
    let iterations = 0;
    const maxIterations = 10;
    const marketTaxRate = premium ? MARKET_TAX_PREMIUM : MARKET_TAX_NO_PREMIUM;

    while (iterations < maxIterations) {
      const canRefineFromRaw = Math.floor(remainingRaw / recipe.raw);
      const canRefineFromPrevTier = recipe.previous ? Math.floor(remainingPrevTier / recipe.previous) : initialQuantity;
      const canRefine = Math.min(canRefineFromRaw, canRefineFromPrevTier);
      if (canRefine <= 0) break;
      const rawUsed = canRefine * recipe.raw;
      const prevTierUsed = canRefine * recipe.previous;
      const rawReturned = rawUsed * rrr;
      const prevTierReturned = prevTierUsed * rrr;
      const effectiveRawConsumed = rawUsed - rawReturned;
      const effectivePrevTierConsumed = prevTierUsed - prevTierReturned;
      const batchMaterialCost = (effectiveRawConsumed * rawPrice) + (effectivePrevTierConsumed * prevTierPrice);
      const batchCostBeforeFees = batchMaterialCost + (stationCostPerUnit * canRefine);
      const batchSetupFee = batchCostBeforeFees * SETUP_FEE_RATE;
      const batchTotalCost = batchCostBeforeFees + batchSetupFee;
      totalRefined += canRefine;
      totalCost += batchTotalCost;
      remainingRaw = remainingRaw - rawUsed + rawReturned;
      remainingPrevTier = remainingPrevTier - prevTierUsed + prevTierReturned;
      iterations++;
    }

    const finalEffectiveCostPerUnit = totalRefined > 0 ? totalCost / totalRefined : 0;
    return {
      totalRefined,
      totalCost,
      finalEffectiveCostPerUnit,
      iterations,
      remainingRaw: Math.floor(remainingRaw),
      remainingPrevTier: Math.floor(remainingPrevTier)
    };
  }

  // -----------------------------------------
  // API ENDPOINTS FOR CALCULATION & SIMULATION
  // -----------------------------------------
  router.post('/calculate', express.json(), (req, res) => {
    try {
      const params = req.body;
      const required = ['quantity','rawPrice','prevTierPrice','refinedPrice','stationCost','city','resourceType'];
      for (const key of required) {
        if (params[key] === undefined || params[key] === null || params[key] === '') {
          return res.status(400).json({ error: `Missing parameter: ${key}` });
        }
      }
      const results = calculateProfit({
        quantity: Number(params.quantity),
        rawPrice: Number(params.rawPrice),
        prevTierPrice: Number(params.prevTierPrice),
        refinedPrice: Number(params.refinedPrice),
        stationCost: Number(params.stationCost),
        city: params.city,
        resourceType: params.resourceType,
        tier: params.tier || 0,
        premium: Boolean(params.premium),
        focus: Boolean(params.focus)
      });

      res.json(results);
    } catch (err) {
      logger.error('Calculate endpoint error: %O', err);
      res.status(500).json({ error: 'Server error' });
    }
  });

  router.post('/simulate', express.json(), (req, res) => {
    try {
      const params = req.body;
      const required = ['quantity','rawPrice','prevTierPrice','stationCost','city','resourceType'];
      for (const key of required) {
        if (params[key] === undefined || params[key] === null || params[key] === '') {
          return res.status(400).json({ error: `Missing parameter: ${key}` });
        }
      }
      const rrr = calculateRRR(params.city, params.resourceType, Boolean(params.focus));
      const sim = simulateReinvestment(
        Number(params.quantity),
        rrr,
        Number(params.rawPrice),
        Number(params.prevTierPrice),
        Number(params.stationCostPerUnit ?? (Number(params.stationCost) / Number(params.quantity))),
        Boolean(params.premium),
        params.tier || 4
      );
      res.json(sim);
    } catch (err) {
      logger.error('Simulate endpoint error: %O', err);
      res.status(500).json({ error: 'Server error' });
    }
  });

  return router;
};
