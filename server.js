require('dotenv').config();
const express = require('express');
const axios = require('axios');
const cors = require('cors');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const spreadFirstSeen = new Map();
const latestQuoteMap = new Map();
let latestScanCache = null;

// Autonomous Bot State (Runs Server-Side)
const botState = {
  enabled: process.env.AUTO_BOT_ENABLED === 'true',
  tradeSizeUsd: 500,     // Size per leg ($500 long + $500 short)
  minNetPct: 1.0,        // Minimum net spread % to auto-enter
  minScore: 80,          // Minimum Pre-Trade Audit score (0-100)
  maxOpenTrades: 3,      // Max simultaneous open hedges
  hedgedOnly: true,      // True = only Spot<->Futures & Futures<->Futures (instant, no transfer)
  takeProfitPct: 0.40,   // Close automatically when net ROI hits +0.40%
  stopLossPct: -3.0,     // Safety stop-loss %
  cash: 10000,           // $10,000 Demo USDT
  openTrades: [],
  closedTrades: [],
  logs: [],
  lastScanAt: null,
};

function addBotLog(msg) {
  const time = new Date().toLocaleTimeString('en-GB', { hour12: false });
  botState.logs.unshift(`[${time}] ${msg}`);
  if (botState.logs.length > 40) botState.logs.pop();
}

function normSpot(raw) {
  let s = String(raw || '').toUpperCase().replace(/[-_\/]/g, '');
  if (s.startsWith('XBT')) s = 'BTC' + s.slice(3);
  return s;
}

function normPerp(raw) {
  let s = String(raw || '').toUpperCase().replace(/[-_\/]/g, '');
  s = s.replace(/SWAP$/, '').replace(/USDTM$/, 'USDT');
  if (s.startsWith('XBT')) s = 'BTC' + s.slice(3);
  return s;
}

async function fetchBybit() {
  const spot = [], perps = [];
  try {
    const [sRes, pRes] = await Promise.all([
      axios.get('https://api.bybit.com/v5/market/tickers?category=spot', { timeout: 8000 }),
      axios.get('https://api.bybit.com/v5/market/tickers?category=linear', { timeout: 8000 }),
    ]);
    for (const t of sRes.data?.result?.list || []) {
      const bid = +t.bid1Price, ask = +t.ask1Price, vol = +t.turnover24h;
      if (bid > 0 && ask > 0 && t.symbol.endsWith('USDT')) {
        spot.push({ exchange: 'Bybit', symbol: t.symbol, bid, ask, vol24h: vol });
      }
    }
    for (const f of pRes.data?.result?.list || []) {
      const bid = +f.bid1Price, ask = +f.ask1Price, vol = +f.turnover24h;
      if (bid > 0 && ask > 0 && f.symbol.endsWith('USDT')) {
        perps.push({ exchange: 'Bybit (Futures)', symbol: f.symbol, bid, ask, vol24h: vol, fundingPct: (+f.fundingRate || 0) * 100 });
      }
    }
  } catch (e) { console.error('Bybit:', e.message); }
  return { spot, perps };
}

async function fetchGate() {
  const spot = [], perps = [], disabledCoins = new Set();
  try {
    const [sRes, pRes, cRes] = await Promise.all([
      axios.get('https://api.gateio.ws/api/v4/spot/tickers', { timeout: 8000 }),
      axios.get('https://api.gateio.ws/api/v4/futures/usdt/tickers', { timeout: 8000 }),
      axios.get('https://api.gateio.ws/api/v4/spot/currencies', { timeout: 8000 }),
    ]);
    for (const c of cRes.data || []) {
      if (c.withdraw_disabled || c.deposit_disabled) disabledCoins.add(String(c.currency || '').toUpperCase());
    }
    for (const t of sRes.data || []) {
      const sym = normSpot(t.currency_pair);
      const bid = +t.highest_bid, ask = +t.lowest_ask, vol = +t.quote_volume;
      if (bid > 0 && ask > 0 && sym.endsWith('USDT')) spot.push({ exchange: 'Gate', symbol: sym, bid, ask, vol24h: vol });
    }
    for (const f of pRes.data || []) {
      const sym = normPerp(f.contract);
      const bid = +f.highest_bid, ask = +f.lowest_ask, vol = +f.volume_24h_quote;
      if (bid > 0 && ask > 0 && sym.endsWith('USDT')) {
        perps.push({ exchange: 'Gate (Futures)', symbol: sym, bid, ask, vol24h: vol, fundingPct: (+f.funding_rate || 0) * 100 });
      }
    }
  } catch (e) { console.error('Gate:', e.message); }
  return { spot, perps, disabledCoins };
}

async function fetchBitget() {
  const spot = [], perps = [];
  try {
    const [sRes, pRes] = await Promise.all([
      axios.get('https://api.bitget.com/api/v2/spot/market/tickers', { timeout: 8000 }),
      axios.get('https://api.bitget.com/api/v2/mix/market/tickers?productType=USDT-FUTURES', { timeout: 8000 }),
    ]);
    for (const t of sRes.data?.data || []) {
      const bid = +t.bidPr, ask = +t.askPr, vol = +t.usdtVolume;
      if (bid > 0 && ask > 0 && t.symbol.endsWith('USDT')) spot.push({ exchange: 'Bitget', symbol: t.symbol, bid, ask, vol24h: vol });
    }
    for (const f of pRes.data?.data || []) {
      const bid = +f.bidPr, ask = +f.askPr, vol = +f.usdtVolume;
      if (bid > 0 && ask > 0 && f.symbol.endsWith('USDT')) {
        perps.push({ exchange: 'Bitget (Futures)', symbol: f.symbol, bid, ask, vol24h: vol, fundingPct: (+f.fundingRate || 0) * 100 });
      }
    }
  } catch (e) { console.error('Bitget:', e.message); }
  return { spot, perps };
}

async function fetchKucoin() {
  const spot = [], perps = [];
  try {
    const [sRes, pRes, cRes] = await Promise.all([
      axios.get('https://api.kucoin.com/api/v1/market/allTickers', { timeout: 8000 }),
      axios.get('https://api-futures.kucoin.com/api/v1/allTickers', { timeout: 8000 }),
      axios.get('https://api-futures.kucoin.com/api/v1/contracts/active', { timeout: 8000 }),
    ]);
    const contractMap = new Map();
    for (const c of cRes.data?.data || []) {
      contractMap.set(c.symbol, { fundingPct: (+c.fundingFeeRate || 0) * 100, vol: +c.turnoverOf24h || 0 });
    }
    for (const t of sRes.data?.data?.ticker || []) {
      const sym = normSpot(t.symbol);
      const bid = +t.buy, ask = +t.sell, vol = +t.volValue;
      if (bid > 0 && ask > 0 && sym.endsWith('USDT')) spot.push({ exchange: 'KuCoin', symbol: sym, bid, ask, vol24h: vol });
    }
    for (const f of pRes.data?.data || []) {
      const sym = normPerp(f.symbol);
      const meta = contractMap.get(f.symbol) || { fundingPct: 0, vol: 0 };
      const bid = +f.bestBidPrice, ask = +f.bestAskPrice;
      if (bid > 0 && ask > 0 && sym.endsWith('USDT')) {
        perps.push({ exchange: 'KuCoin (Futures)', symbol: sym, bid, ask, vol24h: meta.vol, fundingPct: meta.fundingPct });
      }
    }
  } catch (e) { console.error('KuCoin:', e.message); }
  return { spot, perps };
}

async function fetchMexc() {
  const spot = [], perps = [];
  try {
    const [sRes, pRes] = await Promise.all([
      axios.get('https://api.mexc.com/api/v3/ticker/24hr', { timeout: 10000 }),
      axios.get('https://contract.mexc.com/api/v1/contract/ticker', { timeout: 8000 }),
    ]);
    for (const t of sRes.data || []) {
      const bid = +t.bidPrice, ask = +t.askPrice, vol = +t.quoteVolume;
      if (bid > 0 && ask > 0 && t.symbol.endsWith('USDT')) spot.push({ exchange: 'MEXC', symbol: t.symbol, bid, ask, vol24h: vol });
    }
    for (const f of pRes.data?.data || []) {
      const sym = normPerp(f.symbol);
      const bid = +f.bid1, ask = +f.ask1, vol = +f.amount24;
      if (bid > 0 && ask > 0 && sym.endsWith('USDT')) {
        perps.push({ exchange: 'MEXC (Futures)', symbol: sym, bid, ask, vol24h: vol, fundingPct: (+f.fundingRate || 0) * 100 });
      }
    }
  } catch (e) { console.error('MEXC:', e.message); }
  return { spot, perps };
}

async function fetchOkxAndBinance() {
  const spot = [], perps = [];
  try {
    const [sRes, pRes] = await Promise.all([
      axios.get('https://www.okx.com/api/v5/market/tickers?instType=SPOT', { timeout: 6000 }),
      axios.get('https://www.okx.com/api/v5/market/tickers?instType=SWAP', { timeout: 6000 }),
    ]);
    for (const t of sRes.data?.data || []) {
      const sym = normSpot(t.instId);
      const bid = +t.bidPx, ask = +t.askPx, vol = +t.volCcy24h;
      if (bid > 0 && ask > 0 && sym.endsWith('USDT')) spot.push({ exchange: 'OKX', symbol: sym, bid, ask, vol24h: vol });
    }
    for (const f of pRes.data?.data || []) {
      const sym = normPerp(f.instId);
      const bid = +f.bidPx, ask = +f.askPx, vol = (+f.volCcy24h || 0) * (+f.last || 0);
      if (bid > 0 && ask > 0 && sym.endsWith('USDT')) perps.push({ exchange: 'OKX (Futures)', symbol: sym, bid, ask, vol24h: vol, fundingPct: 0 });
    }
  } catch (_) {}

  try {
    const [sRes, pBook, pFund, pVol] = await Promise.all([
      axios.get('https://api.binance.com/api/v3/ticker/24hr', { timeout: 6000 }),
      axios.get('https://fapi.binance.com/fapi/v1/ticker/bookTicker', { timeout: 6000 }),
      axios.get('https://fapi.binance.com/fapi/v1/premiumIndex', { timeout: 6000 }),
      axios.get('https://fapi.binance.com/fapi/v1/ticker/24hr', { timeout: 6000 }),
    ]);
    const fundMap = new Map((pFund.data || []).map(x => [x.symbol, (+x.lastFundingRate || 0) * 100]));
    const volMap = new Map((pVol.data || []).map(x => [x.symbol, +x.quoteVolume || 0]));
    for (const t of sRes.data || []) {
      const bid = +t.bidPrice, ask = +t.askPrice, vol = +t.quoteVolume;
      if (bid > 0 && ask > 0 && t.symbol.endsWith('USDT')) spot.push({ exchange: 'Binance', symbol: t.symbol, bid, ask, vol24h: vol });
    }
    for (const f of pBook.data || []) {
      const bid = +f.bidPrice, ask = +f.askPrice;
      if (bid > 0 && ask > 0 && f.symbol.endsWith('USDT')) {
        perps.push({ exchange: 'Binance (Futures)', symbol: f.symbol, bid, ask, vol24h: volMap.get(f.symbol) || 0, fundingPct: fundMap.get(f.symbol) || 0 });
      }
    }
  } catch (_) {}

  return { spot, perps };
}

async function fetchNigeriaRails() {
  const spot = [];
  let usdtNgn = 1600;
  try {
    const { data } = await axios.get('https://openapi.quidax.io/exchange-open-api/api/v1/markets/tickers', { timeout: 6000 });
    const markets = data?.data || {};
    if (markets.usdtngn) usdtNgn = +(markets.usdtngn.ticker?.last || markets.usdtngn.last || 1600);
    for (const [key, item] of Object.entries(markets)) {
      const sym = normSpot(key);
      if (!sym.endsWith('USDT')) continue;
      const t = item.ticker || item;
      const bid = +t.buy, ask = +t.sell, vol = (+t.vol || 0) * (+t.last || 0);
      if (bid > 0 && ask > 0) spot.push({ exchange: 'Quidax', symbol: sym, bid, ask, vol24h: vol });
    }
  } catch (_) {}
  return { spot, usdtNgn };
}

function buildSpreads(longList, shortList, minVol, maxSpread, disabledCoins, strategyLabel) {
  const bySymLong = new Map();
  const bySymShort = new Map();

  for (const q of longList) {
    if (q.vol24h < minVol) continue;
    if (!bySymLong.has(q.symbol)) bySymLong.set(q.symbol, []);
    bySymLong.get(q.symbol).push(q);
  }
  for (const q of shortList) {
    if (q.vol24h < minVol) continue;
    if (!bySymShort.has(q.symbol)) bySymShort.set(q.symbol, []);
    bySymShort.get(q.symbol).push(q);
  }

  const results = [];
  for (const [symbol, buys] of bySymLong.entries()) {
    const sells = bySymShort.get(symbol);
    if (!sells) continue;
    const baseCoin = symbol.replace(/USDT$/, '');
    const walletWarning = disabledCoins.has(baseCoin);

    for (const b of buys) {
      for (const s of sells) {
        if (b.exchange === s.exchange) continue;
        const grossPct = ((s.bid - b.ask) / b.ask) * 100;
        const netPct = grossPct - 0.20;

        if (netPct >= 0.30 && netPct <= maxSpread) {
          const key = `${strategyLabel}:${symbol}:${b.exchange}->${s.exchange}`;
          if (!spreadFirstSeen.has(key)) spreadFirstSeen.set(key, Date.now());
          const ageSec = Math.floor((Date.now() - spreadFirstSeen.get(key)) / 1000);

          results.push({
            strategy: strategyLabel,
            symbol,
            longExchange: b.exchange,
            longPrice: b.ask,
            longVol24h: b.vol24h,
            shortExchange: s.exchange,
            shortPrice: s.bid,
            shortVol24h: s.vol24h,
            grossPct,
            netPct,
            fundingSpreadPct: (s.fundingPct || 0) - (b.fundingPct || 0),
            minVol24h: Math.min(b.vol24h, s.vol24h),
            ageSec,
            walletWarning,
          });
        }
      }
    }
  }
  return results.sort((a, b) => b.netPct - a.netPct);
}

async function getOrderBook(exchange, symbol) {
  const isFuture = exchange.includes('(Futures)');
  const baseEx = exchange.replace(' (Futures)', '');
  const underscored = symbol.replace(/USDT$/, '_USDT');
  const dashed = symbol.replace(/USDT$/, '-USDT');

  if (baseEx === 'Bybit') {
    const cat = isFuture ? 'linear' : 'spot';
    const { data } = await axios.get(`https://api.bybit.com/v5/market/orderbook?category=${cat}&symbol=${symbol}&limit=15`, { timeout: 6000 });
    return { bids: (data?.result?.b || []).map(([p, q]) => [+p, +q]), asks: (data?.result?.a || []).map(([p, q]) => [+p, +q]) };
  }
  if (baseEx === 'Gate') {
    if (isFuture) {
      const { data } = await axios.get(`https://api.gateio.ws/api/v4/futures/usdt/order_book?contract=${underscored}&limit=15`, { timeout: 6000 });
      return { bids: (data?.bids || []).map(x => [+x.p, +x.s]), asks: (data?.asks || []).map(x => [+x.p, +x.s]) };
    }
    const { data } = await axios.get(`https://api.gateio.ws/api/v4/spot/order_book?currency_pair=${underscored}&limit=15`, { timeout: 6000 });
    return { bids: (data?.bids || []).map(([p, q]) => [+p, +q]), asks: (data?.asks || []).map(([p, q]) => [+p, +q]) };
  }
  if (baseEx === 'Bitget') {
    const url = isFuture
      ? `https://api.bitget.com/api/v2/mix/market/merge-depth?productType=USDT-FUTURES&symbol=${symbol}&limit=15`
      : `https://api.bitget.com/api/v2/spot/market/orderbook?symbol=${symbol}&limit=15`;
    const { data } = await axios.get(url, { timeout: 6000 });
    return { bids: (data?.data?.bids || []).map(([p, q]) => [+p, +q]), asks: (data?.data?.asks || []).map(([p, q]) => [+p, +q]) };
  }
  if (baseEx === 'KuCoin' && !isFuture) {
    const { data } = await axios.get(`https://api.kucoin.com/api/v1/market/orderbook/level2_20?symbol=${dashed}`, { timeout: 6000 });
    return { bids: (data?.data?.bids || []).slice(0, 15).map(([p, q]) => [+p, +q]), asks: (data?.data?.asks || []).slice(0, 15).map(([p, q]) => [+p, +q]) };
  }
  if (baseEx === 'MEXC' && !isFuture) {
    const { data } = await axios.get(`https://api.mexc.com/api/v3/depth?symbol=${symbol}&limit=15`, { timeout: 6000 });
    return { bids: (data?.bids || []).map(([p, q]) => [+p, +q]), asks: (data?.asks || []).map(([p, q]) => [+p, +q]) };
  }
  if (baseEx === 'Binance') {
    const url = isFuture
      ? `https://fapi.binance.com/fapi/v1/depth?symbol=${symbol}&limit=15`
      : `https://api.binance.com/api/v3/depth?symbol=${symbol}&limit=15`;
    const { data } = await axios.get(url, { timeout: 6000 });
    return { bids: (data?.bids || []).map(([p, q]) => [+p, +q]), asks: (data?.asks || []).map(([p, q]) => [+p, +q]) };
  }
  if (baseEx === 'OKX') {
    const instId = isFuture ? `${dashed}-SWAP` : dashed;
    const { data } = await axios.get(`https://www.okx.com/api/v5/market/books?instId=${instId}&sz=15`, { timeout: 6000 });
    const row = data?.data?.[0] || {};
    return { bids: (row.bids || []).map(x => [+x[0], +x[1]]), asks: (row.asks || []).map(x => [+x[0], +x[1]]) };
  }
  if (baseEx === 'Quidax') {
    const { data } = await axios.get(`https://openapi.quidax.io/exchange-open-api/api/v1/markets/${symbol.toLowerCase()}/order_book?ask_limit=15&bids_limit=15`, { timeout: 6000 });
    return { bids: (data?.data?.bids || []).map(x => [+x.price, +x.volume]), asks: (data?.data?.asks || []).map(x => [+x.price, +x.volume]) };
  }
  return { bids: [], asks: [], note: 'Public order book not available for this venue.' };
}

function simulateOrderBookFill(levels, targetUsd) {
  if (!levels || !levels.length) return { canFill: false, totalDepthUsd: 0, avgPrice: 0, slippagePct: 0, topPrice: 0 };
  const topPrice = levels[0][0];
  let remainingUsd = targetUsd;
  let totalCoins = 0;
  let totalCostUsd = 0;
  let totalDepthUsd = 0;

  for (const [price, qty] of levels) {
    const levelUsd = price * qty;
    totalDepthUsd += levelUsd;
    if (remainingUsd > 0) {
      const takeUsd = Math.min(remainingUsd, levelUsd);
      totalCoins += takeUsd / price;
      totalCostUsd += takeUsd;
      remainingUsd -= takeUsd;
    }
  }

  const canFill = remainingUsd <= 0.01;
  const avgPrice = totalCoins > 0 ? totalCostUsd / totalCoins : topPrice;
  const slippagePct = topPrice > 0 ? Math.abs((avgPrice - topPrice) / topPrice) * 100 : 0;
  return { canFill, totalDepthUsd, avgPrice, slippagePct, topPrice };
}

async function getWalletNetworks(exchange, coin) {
  const baseEx = exchange.replace(' (Futures)', '');
  const isFuture = exchange.includes('(Futures)');

  if (isFuture) {
    return { supported: true, mode: 'FUTURES_MARGIN', chains: [], note: 'Hedged Futures leg — no coin transfer needed (uses USDT margin).' };
  }

  try {
    if (baseEx === 'Gate') {
      const { data } = await axios.get(`https://api.gateio.ws/api/v4/wallet/currency_chains?currency=${coin}`, { timeout: 6000 });
      const chains = (data || []).map(c => ({
        chain: String(c.chain || '').toUpperCase(),
        depositOpen: !c.is_disabled && !c.is_deposit_disabled,
        withdrawOpen: !c.is_disabled && !c.is_withdraw_disabled,
        congestion: 'normal',
        confirmations: null,
        withdrawFee: null,
      }));
      return { supported: true, mode: 'SPOT_WALLET', chains };
    }
    if (baseEx === 'KuCoin') {
      const { data } = await axios.get(`https://api.kucoin.com/api/v3/currencies/${coin}`, { timeout: 6000 });
      const chains = (data?.data?.chains || []).map(c => ({
        chain: String(c.chainName || c.chainId || '').toUpperCase(),
        depositOpen: Boolean(c.isDepositEnabled),
        withdrawOpen: Boolean(c.isWithdrawEnabled),
        congestion: 'normal',
        confirmations: c.preConfirms || c.confirms || null,
        withdrawFee: c.withdrawalMinFee ? +c.withdrawalMinFee : null,
      }));
      return { supported: true, mode: 'SPOT_WALLET', chains };
    }
    if (baseEx === 'Bitget') {
      const { data } = await axios.get(`https://api.bitget.com/api/v2/spot/public/coins?coin=${coin}`, { timeout: 6000 });
      const item = data?.data?.[0];
      const chains = (item?.chains || []).map(c => ({
        chain: String(c.chain || '').toUpperCase(),
        depositOpen: String(c.rechargeable) === 'true',
        withdrawOpen: String(c.withdrawable) === 'true',
        congestion: c.congestion || 'normal',
        confirmations: c.depositConfirm ? +c.depositConfirm : null,
        withdrawFee: c.withdrawFee ? +c.withdrawFee : null,
      }));
      return { supported: true, mode: 'SPOT_WALLET', chains };
    }
  } catch (e) {
    return { supported: false, mode: 'ERROR', chains: [], note: `Wallet check timeout (${e.message})` };
  }

  return { supported: false, mode: 'UNMAPPED', chains: [], note: `${baseEx} hides chain status without an API key.` };
}

function normChainName(ch) {
  const c = String(ch || '').toUpperCase().replace(/[-_\s]/g, '');
  if (c.includes('TRC20') || c === 'TRX' || c === 'TRON') return 'TRX';
  if (c.includes('BEP20') || c === 'BSC' || c === 'BNB') return 'BSC';
  if (c.includes('ERC20') || c === 'ETH' || c === 'ETHEREUM') return 'ETH';
  if (c.includes('SOL')) return 'SOL';
  if (c.includes('ARB')) return 'ARB';
  if (c.includes('MATIC') || c === 'POLYGON') return 'POLYGON';
  if (c.includes('AVAX')) return 'AVAXC';
  if (c.includes('TON')) return 'TON';
  if (c.includes('BASE')) return 'BASE';
  return c;
}

const FAST_CHAINS = new Set(['SOL', 'TRX', 'BSC', 'ARB', 'POLYGON', 'TON', 'BASE', 'AVAXC', 'SUI', 'APT', 'XRP', 'XLM']);

// Reusable Pre-Trade Audit Engine
async function runPreTradeAudit({ symbol, longEx, shortEx, strategy = 'Spot → Spot', tradeSizeUsd = 1000, ageSec = 0, minVol24h = 0 }) {
  const coin = String(symbol || '').replace(/USDT$/, '');
  const [longBook, shortBook, longWallet, shortWallet] = await Promise.all([
    getOrderBook(longEx, symbol).catch(() => ({ bids: [], asks: [] })),
    getOrderBook(shortEx, symbol).catch(() => ({ bids: [], asks: [] })),
    getWalletNetworks(longEx, coin),
    getWalletNetworks(shortEx, coin),
  ]);

  const longSim = simulateOrderBookFill(longBook.asks, tradeSizeUsd);
  const shortSim = simulateOrderBookFill(shortBook.bids, tradeSizeUsd);

  const realGrossPct = (longSim.avgPrice > 0 && shortSim.avgPrice > 0)
    ? ((shortSim.avgPrice - longSim.avgPrice) / longSim.avgPrice) * 100
    : 0;
  const totalSlippagePct = longSim.slippagePct + shortSim.slippagePct;
  const realNetPct = realGrossPct - 0.20;
  const estNetUsd = tradeSizeUsd * (realNetPct / 100);

  const isHedgedStrategy = strategy !== 'Spot → Spot';
  let walletSwiftStatus = 'UNKNOWN';
  let walletSummary = '';
  let sharedFastChains = [];

  if (isHedgedStrategy) {
    walletSwiftStatus = 'HEDGED_NO_TRANSFER';
    walletSummary = 'Hedged Strategy: No coin transfer needed between exchanges. Execution is instant!';
  } else if (longWallet.supported && shortWallet.supported) {
    const openWithdraws = longWallet.chains.filter(c => c.withdrawOpen);
    const openDeposits = shortWallet.chains.filter(c => c.depositOpen);
    const depMap = new Map(openDeposits.map(c => [normChainName(c.chain), c]));

    for (const w of openWithdraws) {
      const key = normChainName(w.chain);
      if (depMap.has(key)) {
        const d = depMap.get(key);
        sharedFastChains.push({
          chain: w.chain,
          isFast: FAST_CHAINS.has(key),
          congested: w.congestion === 'congested' || d.congestion === 'congested',
          withdrawFeeCoins: w.withdrawFee,
          confirmations: d.confirmations || w.confirmations,
        });
      }
    }

    if (sharedFastChains.length === 0) {
      walletSwiftStatus = 'BLOCKED';
      walletSummary = `NO matching open Withdraw→Deposit network between ${longEx} and ${shortEx}.`;
    } else {
      const cleanFast = sharedFastChains.find(c => c.isFast && !c.congested);
      const anyClean = sharedFastChains.find(c => !c.congested);
      if (cleanFast) {
        walletSwiftStatus = 'SWIFT';
        walletSummary = `Swift transfer ready via ${cleanFast.chain} (normal congestion).`;
      } else if (anyClean) {
        walletSwiftStatus = 'NORMAL';
        walletSummary = `Open via ${anyClean.chain}, standard speed.`;
      } else {
        walletSwiftStatus = 'CONGESTED';
        walletSummary = `Network (${sharedFastChains[0].chain}) is currently CONGESTED.`;
      }
    }
  } else {
    const blockedLong = longWallet.supported && !longWallet.chains.some(c => c.withdrawOpen);
    const blockedShort = shortWallet.supported && !shortWallet.chains.some(c => c.depositOpen);
    if (blockedLong || blockedShort) {
      walletSwiftStatus = 'BLOCKED';
      walletSummary = blockedLong ? `${longEx} withdrawals DISABLED for ${coin}!` : `${shortEx} deposits DISABLED for ${coin}!`;
    } else {
      walletSwiftStatus = 'VERIFY_APP';
      walletSummary = `${longWallet.note || ''} ${shortWallet.note || ''}`.trim();
    }
  }

  let score = 100;
  const checks = [];

  if (!longSim.canFill || !shortSim.canFill) {
    score -= 40;
    checks.push({ pass: false, label: 'Order Book Liquidity', detail: `Insufficient depth to fill $${tradeSizeUsd} cleanly.` });
  } else if (totalSlippagePct > 0.5) {
    score -= 20;
    checks.push({ pass: false, label: 'Order Book Slippage', detail: `High slippage (${totalSlippagePct.toFixed(2)}%) on $${tradeSizeUsd}.` });
  } else {
    checks.push({ pass: true, label: 'Order Book Liquidity', detail: `Top book absorbs $${tradeSizeUsd} (${totalSlippagePct.toFixed(2)}% slippage).` });
  }

  if (walletSwiftStatus === 'BLOCKED') {
    score -= 60;
    checks.push({ pass: false, label: 'Wallet & Transfer Speed', detail: walletSummary });
  } else if (walletSwiftStatus === 'CONGESTED') {
    score -= 25;
    checks.push({ pass: false, label: 'Wallet & Transfer Speed', detail: walletSummary });
  } else if (walletSwiftStatus === 'VERIFY_APP') {
    score -= 15;
    checks.push({ pass: 'warn', label: 'Wallet & Transfer Speed', detail: walletSummary });
  } else {
    checks.push({ pass: true, label: 'Wallet & Transfer Speed', detail: walletSummary });
  }

  if (minVol24h > 0 && minVol24h < 100000) {
    score -= 15;
    checks.push({ pass: 'warn', label: '24h Market Volume', detail: `Moderate 24h volume ($${Math.round(minVol24h).toLocaleString()}).` });
  } else {
    checks.push({ pass: true, label: '24h Market Volume', detail: `Healthy 24h volume ($${Math.round(minVol24h).toLocaleString()}).` });
  }

  if (ageSec > 1800) {
    score -= 25;
    checks.push({ pass: false, label: 'Gap Freshness', detail: `Stuck for ${Math.floor(ageSec / 60)}m (possible trap).` });
  } else {
    checks.push({ pass: true, label: 'Gap Freshness', detail: `Fresh gap (${ageSec}s old).` });
  }

  if (realNetPct <= 0.2) {
    score -= 35;
    checks.push({ pass: false, label: 'Net Profit After Slippage', detail: `Drops to ${realNetPct.toFixed(2)}% after slippage & fees.` });
  } else {
    checks.push({ pass: true, label: 'Net Profit After Slippage', detail: `Strong net edge of +${realNetPct.toFixed(2)}% (~$${estNetUsd.toFixed(2)}).` });
  }

  score = Math.max(0, Math.min(100, score));
  let verdict = 'DO NOT ENTER';
  let verdictColor = 'red';
  if (score >= 78 && walletSwiftStatus !== 'BLOCKED' && realNetPct > 0.2) {
    verdict = 'PERFECT TO ENTER';
    verdictColor = 'green';
  } else if (score >= 50 && walletSwiftStatus !== 'BLOCKED' && realNetPct > 0) {
    verdict = 'CAUTION — CHECK MANUALLY';
    verdictColor = 'amber';
  }

  return {
    symbol, longEx, shortEx, strategy, tradeSizeUsd,
    longBook, shortBook, longSim, shortSim,
    realGrossPct, realNetPct, estNetUsd, totalSlippagePct,
    walletSwiftStatus, walletSummary, sharedFastChains,
    score, verdict, verdictColor, checks,
  };
}

async function sendDiscordMessage(embed) {
  const webhookUrl = process.env.DISCORD_WEBHOOK_URL;
  if (!webhookUrl) return { ok: false, error: 'Missing DISCORD_WEBHOOK_URL' };
  try {
    await axios.post(webhookUrl, { username: 'ArbScanner Auto-Bot', embeds: [embed] });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function runFullMarketScan(minVol = 50000, maxSpread = 75) {
  const [bybit, gate, bitget, kucoin, mexc, okxBin, ng] = await Promise.all([
    fetchBybit(), fetchGate(), fetchBitget(), fetchKucoin(), fetchMexc(), fetchOkxAndBinance(), fetchNigeriaRails(),
  ]);

  const allSpot = [...bybit.spot, ...gate.spot, ...bitget.spot, ...kucoin.spot, ...mexc.spot, ...okxBin.spot, ...ng.spot];
  const allPerps = [...bybit.perps, ...gate.perps, ...bitget.perps, ...kucoin.perps, ...mexc.perps, ...okxBin.perps];

  for (const q of [...allSpot, ...allPerps]) {
    latestQuoteMap.set(`${q.symbol}:${q.exchange}`, q);
  }

  const spotToSpot = buildSpreads(allSpot, allSpot, minVol, maxSpread, gate.disabledCoins, 'Spot → Spot');
  const spotToPerp = buildSpreads(allSpot, allPerps, minVol, maxSpread, gate.disabledCoins, 'Spot → Futures');
  const perpToPerp = buildSpreads(allPerps, allPerps, minVol, maxSpread, gate.disabledCoins, 'Futures → Futures');

  const fundingBySym = new Map();
  for (const p of allPerps) {
    if (p.vol24h < minVol) continue;
    if (!fundingBySym.has(p.symbol)) fundingBySym.set(p.symbol, {});
    fundingBySym.get(p.symbol)[p.exchange.replace(' (Futures)', '')] = p.fundingPct;
  }
  const fundingMatrix = [];
  for (const [symbol, rates] of fundingBySym.entries()) {
    const entries = Object.entries(rates);
    if (entries.length < 2) continue;
    entries.sort((a, b) => a[1] - b[1]);
    const spreadPct = entries[entries.length - 1][1] - entries[0][1];
    if (spreadPct > 0.01) {
      fundingMatrix.push({
        symbol, longExchange: entries[0][0], longRate: entries[0][1],
        shortExchange: entries[entries.length - 1][0], shortRate: entries[entries.length - 1][1],
        spreadPct, aprPct: spreadPct * 3 * 365,
      });
    }
  }
  fundingMatrix.sort((a, b) => b.spreadPct - a.spreadPct);

  latestScanCache = {
    updatedAt: new Date().toISOString(),
    usdtNgn: ng.usdtNgn,
    stats: { spotMarketsLoaded: allSpot.length, perpMarketsLoaded: allPerps.length },
    spotToSpot: spotToSpot.slice(0, 100),
    spotToPerp: spotToPerp.slice(0, 100),
    perpToPerp: perpToPerp.slice(0, 100),
    fundingMatrix: fundingMatrix.slice(0, 80),
  };
  return latestScanCache;
}

// AUTONOMOUS BOT ENGINE (Runs every 25 seconds when enabled)
let botRunningTick = false;
async function botTick() {
  if (!botState.enabled || botRunningTick) return;
  botRunningTick = true;

  try {
    const scan = await runFullMarketScan(50000, 75);
    botState.lastScanAt = scan.updatedAt;

    // 1. Check Open Trades for Auto-Exit (Take Profit / Convergence / Stop Loss)
    for (let i = botState.openTrades.length - 1; i >= 0; i--) {
      const t = botState.openTrades[i];
      const longQ = latestQuoteMap.get(`${t.symbol}:${t.longEx}`);
      const shortQ = latestQuoteMap.get(`${t.symbol}:${t.shortEx}`);
      if (!longQ || !shortQ) continue;

      const longLive = longQ.bid;
      const shortLive = shortQ.ask;
      const longPnl = (longLive - t.entryLong) * t.coins;
      const shortPnl = (t.entryShort - shortLive) * t.coins;
      const feesUsd = (t.sizePerLeg * 2) * 0.002;
      const netPnl = longPnl + shortPnl - feesUsd;
      const roiPct = (netPnl / (t.sizePerLeg * 2)) * 100;
      const currentGapPct = ((shortLive - longLive) / longLive) * 100;

      let closeReason = null;
      if (roiPct >= botState.takeProfitPct) closeReason = `Take Profit Hit (+${roiPct.toFixed(2)}%)`;
      else if (currentGapPct <= 0.10 && roiPct > 0.05) closeReason = `Gap Converged (+${roiPct.toFixed(2)}%)`;
      else if (roiPct <= botState.stopLossPct) closeReason = `Stop Loss Triggered (${roiPct.toFixed(2)}%)`;

      if (closeReason) {
        botState.openTrades.splice(i, 1);
        botState.cash += (t.sizePerLeg * 2) + netPnl;
        const closed = { ...t, longPnl, shortPnl, netPnl, roiPct, closeReason, closedAt: new Date().toISOString() };
        botState.closedTrades.unshift(closed);
        addBotLog(`💰 AUTO-CLOSED ${t.symbol}: ${netPnl >= 0 ? '+' : ''}$${netPnl.toFixed(2)} (${closeReason})`);

        sendDiscordMessage({
          title: `💰 Auto-Bot Closed Trade: ${t.symbol}`,
          color: netPnl >= 0 ? 0x10b981 : 0xef4444,
          fields: [
            { name: 'Reason', value: closeReason, inline: true },
            { name: 'Net Profit', value: `${netPnl >= 0 ? '+' : ''}$${netPnl.toFixed(2)}`, inline: true },
            { name: 'Demo Balance', value: `$${botState.cash.toFixed(2)}`, inline: true },
          ],
          timestamp: new Date().toISOString(),
        });
      }
    }

    // 2. Look for New Trades if slots & cash available
    const neededCash = botState.tradeSizeUsd * 2;
    if (botState.openTrades.length < botState.maxOpenTrades && botState.cash >= neededCash) {
      const pool = botState.hedgedOnly
        ? [...scan.spotToPerp, ...scan.perpToPerp]
        : [...scan.spotToPerp, ...scan.perpToPerp, ...scan.spotToSpot];

      const candidates = pool
        .filter(c =>
          c.netPct >= botState.minNetPct &&
          !c.walletWarning &&
          !botState.openTrades.some(o => o.symbol === c.symbol)
        )
        .slice(0, 3); // Audit top 3 candidates per cycle

      for (const c of candidates) {
        if (botState.openTrades.length >= botState.maxOpenTrades || botState.cash < neededCash) break;

        const audit = await runPreTradeAudit({
          symbol: c.symbol,
          longEx: c.longExchange,
          shortEx: c.shortExchange,
          strategy: c.strategy,
          tradeSizeUsd: botState.tradeSizeUsd,
          ageSec: c.ageSec,
          minVol24h: c.minVol24h,
        });

        if (audit.verdict === 'PERFECT TO ENTER' && audit.score >= botState.minScore && audit.realNetPct >= botState.minNetPct) {
          const entryLong = audit.longSim.avgPrice;
          const entryShort = audit.shortSim.avgPrice;
          const coins = botState.tradeSizeUsd / entryLong;

          botState.cash -= neededCash;
          botState.openTrades.unshift({
            id: Date.now() + Math.floor(Math.random() * 1000),
            symbol: c.symbol,
            strategy: c.strategy,
            longEx: c.longExchange,
            shortEx: c.shortExchange,
            sizePerLeg: botState.tradeSizeUsd,
            coins,
            entryLong,
            entryShort,
            auditScore: audit.score,
            entryEdgePct: audit.realNetPct,
            openedAt: new Date().toISOString(),
          });

          addBotLog(`🤖 AUTO-ENTERED ${c.symbol} (${c.strategy}) | Score: ${audit.score}/100 | Edge: +${audit.realNetPct.toFixed(2)}%`);

          sendDiscordMessage({
            title: `🤖 Auto-Bot Entered: ${c.symbol} (+${audit.realNetPct.toFixed(2)}%)`,
            color: 0x3b82f6,
            fields: [
              { name: 'Strategy', value: c.strategy, inline: true },
              { name: 'Audit Score', value: `${audit.score}/100 (PERFECT)`, inline: true },
              { name: 'Size / Leg', value: `$${botState.tradeSizeUsd}`, inline: true },
              { name: 'Long / Buy', value: `${c.longExchange} @ $${entryLong.toPrecision(6)}`, inline: true },
              { name: 'Short / Sell', value: `${c.shortExchange} @ $${entryShort.toPrecision(6)}`, inline: true },
            ],
            timestamp: new Date().toISOString(),
          });
        } else {
          addBotLog(`⏭️ Skipped ${c.symbol} (${c.longExchange}→${c.shortExchange}): ${audit.verdict} (Score ${audit.score}, Net ${audit.realNetPct.toFixed(2)}%)`);
        }
      }
    }
  } catch (err) {
    addBotLog(`⚠️ Bot cycle error: ${err.message}`);
  } finally {
    botRunningTick = false;
  }
}

setInterval(botTick, 25000); // Run Auto-Bot every 25 seconds

// Health endpoint (For keeping Render Free Tier awake via cron-job.org)
app.get('/health', (req, res) => {
  res.json({ ok: true, botEnabled: botState.enabled, openTrades: botState.openTrades.length });
});

app.get('/api/scan', async (req, res) => {
  const minVol = +(req.query.minVol || 50000);
  const maxSpread = +(req.query.maxSpread || 75);
  const data = await runFullMarketScan(minVol, maxSpread);
  res.json(data);
});

app.get('/api/pretrade', async (req, res) => {
  try {
    const result = await runPreTradeAudit({
      symbol: req.query.symbol,
      longEx: req.query.longEx,
      shortEx: req.query.shortEx,
      strategy: req.query.strategy || 'Spot → Spot',
      tradeSizeUsd: Math.max(10, +(req.query.tradeSizeUsd || 1000)),
      ageSec: +(req.query.ageSec || 0),
      minVol24h: +(req.query.minVol24h || 0),
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Auto-Bot Status & Live Unrealized P&L
app.get('/api/bot/status', (req, res) => {
  const enrichedOpen = botState.openTrades.map(t => {
    const longLive = latestQuoteMap.get(`${t.symbol}:${t.longEx}`)?.bid || t.entryLong;
    const shortLive = latestQuoteMap.get(`${t.symbol}:${t.shortEx}`)?.ask || t.entryShort;
    const longPnl = (longLive - t.entryLong) * t.coins;
    const shortPnl = (t.entryShort - shortLive) * t.coins;
    const netPnl = longPnl + shortPnl - (t.sizePerLeg * 2 * 0.002);
    return { ...t, longLive, shortLive, longPnl, shortPnl, netPnl };
  });

  res.json({
    ...botState,
    openTrades: enrichedOpen,
    usdtNgn: latestScanCache?.usdtNgn || 1600,
  });
});

app.post('/api/bot/config', (req, res) => {
  const { enabled, tradeSizeUsd, minNetPct, minScore, maxOpenTrades, hedgedOnly, takeProfitPct, stopLossPct } = req.body || {};
  if (typeof enabled === 'boolean') {
    botState.enabled = enabled;
    addBotLog(enabled ? '🟢 Auto-Bot STARTED by user.' : '🔴 Auto-Bot PAUSED by user.');
    if (enabled) botTick(); // Run immediately on start
  }
  if (tradeSizeUsd >= 10) botState.tradeSizeUsd = +tradeSizeUsd;
  if (minNetPct >= 0.2) botState.minNetPct = +minNetPct;
  if (minScore >= 50 && minScore <= 100) botState.minScore = +minScore;
  if (maxOpenTrades >= 1 && maxOpenTrades <= 10) botState.maxOpenTrades = +maxOpenTrades;
  if (typeof hedgedOnly === 'boolean') botState.hedgedOnly = hedgedOnly;
  if (takeProfitPct >= 0.1) botState.takeProfitPct = +takeProfitPct;
  if (stopLossPct <= -0.5) botState.stopLossPct = +stopLossPct;
  res.json({ ok: true, botState });
});

app.post('/api/bot/close/:id', (req, res) => {
  const id = +req.params.id;
  const idx = botState.openTrades.findIndex(t => t.id === id);
  if (idx === -1) return res.status(404).json({ error: 'Trade not found' });
  const t = botState.openTrades[idx];
  const longLive = latestQuoteMap.get(`${t.symbol}:${t.longEx}`)?.bid || t.entryLong;
  const shortLive = latestQuoteMap.get(`${t.symbol}:${t.shortEx}`)?.ask || t.entryShort;
  const longPnl = (longLive - t.entryLong) * t.coins;
  const shortPnl = (t.entryShort - shortLive) * t.coins;
  const netPnl = longPnl + shortPnl - (t.sizePerLeg * 2 * 0.002);

  botState.openTrades.splice(idx, 1);
  botState.cash += (t.sizePerLeg * 2) + netPnl;
  botState.closedTrades.unshift({ ...t, longPnl, shortPnl, netPnl, closeReason: 'Manual Close', closedAt: new Date().toISOString() });
  addBotLog(`🖐️ Manually closed ${t.symbol}: ${netPnl >= 0 ? '+' : ''}$${netPnl.toFixed(2)}`);
  res.json({ ok: true });
});

app.post('/api/bot/reset', (req, res) => {
  botState.cash = 10000;
  botState.openTrades = [];
  botState.closedTrades = [];
  botState.logs = [];
  addBotLog('🔄 Demo Auto-Bot account reset to $10,000.00');
  res.json({ ok: true });
});

app.post('/api/test-discord', async (req, res) => {
  const out = await sendDiscordMessage({
    title: '✅ Discord Alert Connected!',
    description: 'Your Autonomous Crypto Arbitrage Bot will ping you here whenever it opens or closes a trade.',
    color: 0x3b82f6,
    timestamp: new Date().toISOString(),
  });
  res.json(out);
});

app.listen(PORT, () => console.log(`Autonomous Scanner running on port ${PORT}`));
