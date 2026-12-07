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
const latestQuoteMap = new Map(); // Stores latest quotes for Demo live P&L
let lastAlertTime = 0;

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

// Live Order Book Fetcher (Top 15 levels for real fill simulation)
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

// Simulate filling tradeSizeUsd through the order book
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

// Live Wallet & Network Swiftness Checker (Public APIs: Gate, KuCoin, Bitget)
async function getWalletNetworks(exchange, coin) {
  const baseEx = exchange.replace(' (Futures)', '');
  const isFuture = exchange.includes('(Futures)');

  // Futures accounts don't withdraw/deposit the altcoin directly; they hold USDT margin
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

  return { supported: false, mode: 'UNMAPPED', chains: [], note: `${baseEx} hides chain status without an API key — verify deposit/withdraw in ${baseEx} app.` };
}

function normChainName(ch) {
  const c = String(ch || '').toUpperCase().replace(/[-_\s]/g, '');
  if (c.includes('TRC20') || c === 'TRX' || c === 'TRON') return 'TRX';
  if (c.includes('BEP20') || c === 'BSC' || c === 'BNB') return 'BSC';
  if (c.includes('ERC20') || c === 'ETH' || c === 'ETHEREUM') return 'ETH';
  if (c.includes('SOL')) return 'SOL';
  if (c.includes('ARB')) return 'ARB';
  if (c.includes('MATIC') || c.includes('POLYGON')) return 'POLYGON';
  if (c.includes('AVAX')) return 'AVAXC';
  if (c.includes('TON')) return 'TON';
  if (c.includes('BASE')) return 'BASE';
  return c;
}

const FAST_CHAINS = new Set(['SOL', 'TRX', 'BSC', 'ARB', 'POLYGON', 'TON', 'BASE', 'AVAXC', 'SUI', 'APT', 'XRP', 'XLM']);

// Discord Webhook Alerts
async function sendDiscordMessage(embed) {
  const webhookUrl = process.env.DISCORD_WEBHOOK_URL;
  if (!webhookUrl) return { ok: false, error: 'Missing DISCORD_WEBHOOK_URL' };
  await axios.post(webhookUrl, { username: 'ArbScanner Bot', embeds: [embed] });
  return { ok: true };
}

async function maybeDiscordAlert(topList) {
  const minPct = +(process.env.ALERT_MIN_PROFIT_PCT || 1.5);
  if (!process.env.DISCORD_WEBHOOK_URL || Date.now() - lastAlertTime < 60000) return;

  const hit = topList.find(x => x.netPct >= minPct && !x.walletWarning);
  if (!hit) return;
  lastAlertTime = Date.now();

  try {
    await sendDiscordMessage({
      title: `🚀 Arbitrage Signal: ${hit.symbol} (+${hit.netPct.toFixed(2)}%)`,
      color: 0x10b981,
      fields: [
        { name: 'Strategy', value: hit.strategy, inline: true },
        { name: 'Min 24h Vol', value: `$${Math.round(hit.minVol24h).toLocaleString()}`, inline: true },
        { name: 'Net Spread', value: `+${hit.netPct.toFixed(2)}%`, inline: true },
        { name: 'Buy / Long', value: `${hit.longExchange} @ $${hit.longPrice}`, inline: true },
        { name: 'Sell / Short', value: `${hit.shortExchange} @ $${hit.shortPrice}`, inline: true },
        { name: 'Gap Age', value: `${hit.ageSec}s`, inline: true },
      ],
      timestamp: new Date().toISOString(),
    });
  } catch (e) { console.error('Discord:', e.message); }
}

app.get('/api/scan', async (req, res) => {
  const minVol = +(req.query.minVol || 50000);
  const maxSpread = +(req.query.maxSpread || 75);

  const [bybit, gate, bitget, kucoin, mexc, okxBin, ng] = await Promise.all([
    fetchBybit(), fetchGate(), fetchBitget(), fetchKucoin(), fetchMexc(), fetchOkxAndBinance(), fetchNigeriaRails(),
  ]);

  const allSpot = [...bybit.spot, ...gate.spot, ...bitget.spot, ...kucoin.spot, ...mexc.spot, ...okxBin.spot, ...ng.spot];
  const allPerps = [...bybit.perps, ...gate.perps, ...bitget.perps, ...kucoin.perps, ...mexc.perps, ...okxBin.perps];

  // Cache latest quotes for Live Demo P&L tracking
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

  maybeDiscordAlert([...spotToPerp, ...perpToPerp, ...spotToSpot]);

  res.json({
    updatedAt: new Date().toISOString(),
    usdtNgn: ng.usdtNgn,
    stats: { spotMarketsLoaded: allSpot.length, perpMarketsLoaded: allPerps.length },
    spotToSpot: spotToSpot.slice(0, 100),
    spotToPerp: spotToPerp.slice(0, 100),
    perpToPerp: perpToPerp.slice(0, 100),
    fundingMatrix: fundingMatrix.slice(0, 80),
  });
});

// FULL PRE-TRADE AUDIT ENDPOINT (Order Book + Slippage + Swift Wallet Check + Risk Score + Verdict)
app.get('/api/pretrade', async (req, res) => {
  const { symbol, longEx, shortEx, strategy = 'Spot → Spot' } = req.query;
  const tradeSizeUsd = Math.max(10, +(req.query.tradeSizeUsd || 1000));
  const ageSec = +(req.query.ageSec || 0);
  const minVol24h = +(req.query.minVol24h || 0);
  const coin = String(symbol || '').replace(/USDT$/, '');

  try {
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
    const estFeesPct = 0.20;
    const realNetPct = realGrossPct - estFeesPct;
    const estNetUsd = tradeSizeUsd * (realNetPct / 100);

    // Evaluate Wallet & Network Swiftness
    const isHedgedStrategy = strategy !== 'Spot → Spot';
    let walletSwiftStatus = 'UNKNOWN'; // SWIFT, CONGESTED, BLOCKED, HEDGED_NO_TRANSFER, VERIFY_APP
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
        walletSummary = `NO matching open Withdraw→Deposit network between ${longEx} and ${shortEx}. Risk of trapped funds!`;
      } else {
        const cleanFast = sharedFastChains.find(c => c.isFast && !c.congested);
        const anyClean = sharedFastChains.find(c => !c.congested);
        if (cleanFast) {
          walletSwiftStatus = 'SWIFT';
          walletSummary = `Swift transfer ready via ${cleanFast.chain} (${cleanFast.confirmations ? cleanFast.confirmations + ' confirms' : 'fast chain'}, normal congestion).`;
        } else if (anyClean) {
          walletSwiftStatus = 'NORMAL';
          walletSummary = `Open via ${anyClean.chain}, but chain may take a few minutes (ERC20/BTC speed).`;
        } else {
          walletSwiftStatus = 'CONGESTED';
          walletSummary = `Matching chain found (${sharedFastChains[0].chain}), but network is currently CONGESTED.`;
        }
      }
    } else {
      // One or both exchanges hide wallet chain status publicly
      const blockedLong = longWallet.supported && !longWallet.chains.some(c => c.withdrawOpen);
      const blockedShort = shortWallet.supported && !shortWallet.chains.some(c => c.depositOpen);
      if (blockedLong || blockedShort) {
        walletSwiftStatus = 'BLOCKED';
        walletSummary = blockedLong
          ? `${longEx} currently has ALL withdrawals DISABLED for ${coin}!`
          : `${shortEx} currently has ALL deposits DISABLED for ${coin}!`;
      } else {
        walletSwiftStatus = 'VERIFY_APP';
        walletSummary = `${longWallet.note || ''} ${shortWallet.note || ''}`.trim();
      }
    }

    // Risk Score & Final Verdict Engine
    let score = 100;
    const checks = [];

    // Check 1: Order Book Depth & Slippage
    if (!longSim.canFill || !shortSim.canFill) {
      score -= 40;
      checks.push({ pass: false, label: 'Order Book Liquidity', detail: `Insufficient book depth to fill $${tradeSizeUsd} cleanly (Long depth: $${Math.round(longSim.totalDepthUsd)}, Short depth: $${Math.round(shortSim.totalDepthUsd)}).` });
    } else if (totalSlippagePct > 0.5) {
      score -= 20;
      checks.push({ pass: false, label: 'Order Book Slippage', detail: `High slippage of ${totalSlippagePct.toFixed(2)}% on $${tradeSizeUsd} size.` });
    } else {
      checks.push({ pass: true, label: 'Order Book Liquidity', detail: `Top book absorbs $${tradeSizeUsd} with only ${totalSlippagePct.toFixed(2)}% slippage.` });
    }

    // Check 2: Wallet Swiftness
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

    // Check 3: 24h Volume & Spread Age (Trap Detector)
    if (minVol24h > 0 && minVol24h < 100000) {
      score -= 15;
      checks.push({ pass: 'warn', label: '24h Market Volume', detail: `Moderate/Low 24h volume ($${Math.round(minVol24h).toLocaleString()}). Watch for thin liquidity.` });
    } else {
      checks.push({ pass: true, label: '24h Market Volume', detail: `Healthy 24h volume ($${Math.round(minVol24h).toLocaleString()}).` });
    }

    if (ageSec > 1800) {
      score -= 25;
      checks.push({ pass: false, label: 'Gap Freshness', detail: `Gap has been stuck for ${Math.floor(ageSec / 60)} mins — often indicates a hidden transfer issue or delisting.` });
    } else {
      checks.push({ pass: true, label: 'Gap Freshness', detail: `Fresh gap (${ageSec}s old).` });
    }

    // Check 4: Real Net Profit After Slippage & Fees
    if (realNetPct <= 0.2) {
      score -= 35;
      checks.push({ pass: false, label: 'Net Profit After Slippage', detail: `After slippage & 0.20% fees, net profit drops to ${realNetPct.toFixed(2)}% ($${estNetUsd.toFixed(2)}). Too thin!` });
    } else {
      checks.push({ pass: true, label: 'Net Profit After Slippage', detail: `Strong real net edge of +${realNetPct.toFixed(2)}% (~$${estNetUsd.toFixed(2)} on $${tradeSizeUsd}).` });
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

    res.json({
      symbol, longEx, shortEx, strategy, tradeSizeUsd,
      longBook, shortBook,
      longSim, shortSim,
      realGrossPct, realNetPct, estNetUsd, totalSlippagePct,
      walletSwiftStatus, walletSummary, sharedFastChains,
      score, verdict, verdictColor, checks,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Live Prices Endpoint for Open Demo Positions
app.post('/api/demo-prices', (req, res) => {
  const queries = req.body?.queries || [];
  const prices = {};
  for (const { symbol, exchange } of queries) {
    const q = latestQuoteMap.get(`${symbol}:${exchange}`);
    if (q) prices[`${symbol}:${exchange}`] = { bid: q.bid, ask: q.ask };
  }
  res.json({ prices });
});

app.post('/api/test-discord', async (req, res) => {
  try {
    const out = await sendDiscordMessage({
      title: '✅ Discord Alert Connected!',
      description: 'Your Global Crypto Arbitrage Scanner is live and ready to send spread alerts.',
      color: 0x3b82f6,
      timestamp: new Date().toISOString(),
    });
    res.json(out);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.listen(PORT, () => console.log(`Scanner running on port ${PORT}`));
