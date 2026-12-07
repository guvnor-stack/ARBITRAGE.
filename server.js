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
let lastAlertTime = 0;

// Normalize symbols across Spot & Perps -> e.g. BTCUSDT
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

// 1. BYBIT (Spot + Linear Perps + Funding)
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
        perps.push({
          exchange: 'Bybit (Futures)',
          symbol: f.symbol,
          bid,
          ask,
          vol24h: vol,
          fundingPct: (+f.fundingRate || 0) * 100,
        });
      }
    }
  } catch (e) { console.error('Bybit:', e.message); }
  return { spot, perps };
}

// 2. GATE.IO (Spot + USDT Perps + Wallet Withdraw/Deposit Status)
async function fetchGate() {
  const spot = [], perps = [], disabledCoins = new Set();
  try {
    const [sRes, pRes, cRes] = await Promise.all([
      axios.get('https://api.gateio.ws/api/v4/spot/tickers', { timeout: 8000 }),
      axios.get('https://api.gateio.ws/api/v4/futures/usdt/tickers', { timeout: 8000 }),
      axios.get('https://api.gateio.ws/api/v4/spot/currencies', { timeout: 8000 }),
    ]);
    for (const c of cRes.data || []) {
      if (c.withdraw_disabled || c.deposit_disabled) {
        disabledCoins.add(String(c.currency || '').toUpperCase());
      }
    }
    for (const t of sRes.data || []) {
      const sym = normSpot(t.currency_pair);
      const bid = +t.highest_bid, ask = +t.lowest_ask, vol = +t.quote_volume;
      if (bid > 0 && ask > 0 && sym.endsWith('USDT')) {
        spot.push({ exchange: 'Gate', symbol: sym, bid, ask, vol24h: vol });
      }
    }
    for (const f of pRes.data || []) {
      const sym = normPerp(f.contract);
      const bid = +f.highest_bid, ask = +f.lowest_ask, vol = +f.volume_24h_quote;
      if (bid > 0 && ask > 0 && sym.endsWith('USDT')) {
        perps.push({
          exchange: 'Gate (Futures)',
          symbol: sym,
          bid,
          ask,
          vol24h: vol,
          fundingPct: (+f.funding_rate || 0) * 100,
        });
      }
    }
  } catch (e) { console.error('Gate:', e.message); }
  return { spot, perps, disabledCoins };
}

// 3. BITGET (Spot + USDT Perps)
async function fetchBitget() {
  const spot = [], perps = [];
  try {
    const [sRes, pRes] = await Promise.all([
      axios.get('https://api.bitget.com/api/v2/spot/market/tickers', { timeout: 8000 }),
      axios.get('https://api.bitget.com/api/v2/mix/market/tickers?productType=USDT-FUTURES', { timeout: 8000 }),
    ]);
    for (const t of sRes.data?.data || []) {
      const bid = +t.bidPr, ask = +t.askPr, vol = +t.usdtVolume;
      if (bid > 0 && ask > 0 && t.symbol.endsWith('USDT')) {
        spot.push({ exchange: 'Bitget', symbol: t.symbol, bid, ask, vol24h: vol });
      }
    }
    for (const f of pRes.data?.data || []) {
      const bid = +f.bidPr, ask = +f.askPr, vol = +f.usdtVolume;
      if (bid > 0 && ask > 0 && f.symbol.endsWith('USDT')) {
        perps.push({
          exchange: 'Bitget (Futures)',
          symbol: f.symbol,
          bid,
          ask,
          vol24h: vol,
          fundingPct: (+f.fundingRate || 0) * 100,
        });
      }
    }
  } catch (e) { console.error('Bitget:', e.message); }
  return { spot, perps };
}

// 4. KUCOIN (Spot + Futures + Active Contracts Funding)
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
      contractMap.set(c.symbol, {
        fundingPct: (+c.fundingFeeRate || 0) * 100,
        vol: +c.turnoverOf24h || 0,
      });
    }
    for (const t of sRes.data?.data?.ticker || []) {
      const sym = normSpot(t.symbol);
      const bid = +t.buy, ask = +t.sell, vol = +t.volValue;
      if (bid > 0 && ask > 0 && sym.endsWith('USDT')) {
        spot.push({ exchange: 'KuCoin', symbol: sym, bid, ask, vol24h: vol });
      }
    }
    for (const f of pRes.data?.data || []) {
      const sym = normPerp(f.symbol);
      const meta = contractMap.get(f.symbol) || { fundingPct: 0, vol: 0 };
      const bid = +f.bestBidPrice, ask = +f.bestAskPrice;
      if (bid > 0 && ask > 0 && sym.endsWith('USDT')) {
        perps.push({
          exchange: 'KuCoin (Futures)',
          symbol: sym,
          bid,
          ask,
          vol24h: meta.vol,
          fundingPct: meta.fundingPct,
        });
      }
    }
  } catch (e) { console.error('KuCoin:', e.message); }
  return { spot, perps };
}

// 5. MEXC (Spot 24hr + Futures)
async function fetchMexc() {
  const spot = [], perps = [];
  try {
    const [sRes, pRes] = await Promise.all([
      axios.get('https://api.mexc.com/api/v3/ticker/24hr', { timeout: 10000 }),
      axios.get('https://contract.mexc.com/api/v1/contract/ticker', { timeout: 8000 }),
    ]);
    for (const t of sRes.data || []) {
      const bid = +t.bidPrice, ask = +t.askPrice, vol = +t.quoteVolume;
      if (bid > 0 && ask > 0 && t.symbol.endsWith('USDT')) {
        spot.push({ exchange: 'MEXC', symbol: t.symbol, bid, ask, vol24h: vol });
      }
    }
    for (const f of pRes.data?.data || []) {
      const sym = normPerp(f.symbol);
      const bid = +f.bid1, ask = +f.ask1, vol = +f.amount24;
      if (bid > 0 && ask > 0 && sym.endsWith('USDT')) {
        perps.push({
          exchange: 'MEXC (Futures)',
          symbol: sym,
          bid,
          ask,
          vol24h: vol,
          fundingPct: (+f.fundingRate || 0) * 100,
        });
      }
    }
  } catch (e) { console.error('MEXC:', e.message); }
  return { spot, perps };
}

// 6. OPTIONAL: OKX & BINANCE (Auto-connects if server IP is unblocked)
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
      if (bid > 0 && ask > 0 && sym.endsWith('USDT')) {
        spot.push({ exchange: 'OKX', symbol: sym, bid, ask, vol24h: vol });
      }
    }
    for (const f of pRes.data?.data || []) {
      const sym = normPerp(f.instId);
      const bid = +f.bidPx, ask = +f.askPx, vol = (+f.volCcy24h || 0) * (+f.last || 0);
      if (bid > 0 && ask > 0 && sym.endsWith('USDT')) {
        perps.push({ exchange: 'OKX (Futures)', symbol: sym, bid, ask, vol24h: vol, fundingPct: 0 });
      }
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
      if (bid > 0 && ask > 0 && t.symbol.endsWith('USDT')) {
        spot.push({ exchange: 'Binance', symbol: t.symbol, bid, ask, vol24h: vol });
      }
    }
    for (const f of pBook.data || []) {
      const bid = +f.bidPrice, ask = +f.askPrice;
      if (bid > 0 && ask > 0 && f.symbol.endsWith('USDT')) {
        perps.push({
          exchange: 'Binance (Futures)',
          symbol: f.symbol,
          bid,
          ask,
          vol24h: volMap.get(f.symbol) || 0,
          fundingPct: fundMap.get(f.symbol) || 0,
        });
      }
    }
  } catch (_) {}

  return { spot, perps };
}

// 7. NIGERIA CERTIFIED RAILS (Quidax USDT pairs + NGN rate)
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
      if (bid > 0 && ask > 0) {
        spot.push({ exchange: 'Quidax', symbol: sym, bid, ask, vol24h: vol });
      }
    }
  } catch (_) {}
  return { spot, usdtNgn };
}

// Spread Calculation Engine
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
        const feePct = 0.20; // ~0.10% taker buy + ~0.10% taker sell
        const netPct = grossPct - feePct;

        if (netPct >= 0.30 && netPct <= maxSpread) {
          const key = `${strategyLabel}:${symbol}:${b.exchange}->${s.exchange}`;
          if (!spreadFirstSeen.has(key)) spreadFirstSeen.set(key, Date.now());
          const ageSec = Math.floor((Date.now() - spreadFirstSeen.get(key)) / 1000);

          const fundingSpreadPct = (s.fundingPct || 0) - (b.fundingPct || 0);
          results.push({
            strategy: strategyLabel,
            symbol,
            longExchange: b.exchange,
            longPrice: b.ask,
            shortExchange: s.exchange,
            shortPrice: s.bid,
            grossPct,
            netPct,
            fundingSpreadPct,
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

// Telegram Alert Helper
async function sendTelegramMessage(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return { ok: false, error: 'Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID in .env' };
  const res = await axios.post(`https://api.telegram.org/bot${token}/sendMessage`, {
    chat_id: chatId,
    text,
    parse_mode: 'Markdown',
  });
  return { ok: true, data: res.data };
}

async function maybeTelegramAlert(topList) {
  const minPct = +(process.env.ALERT_MIN_PROFIT_PCT || 1.5);
  if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.TELEGRAM_CHAT_ID) return;
  if (Date.now() - lastAlertTime < 60000) return;

  const hit = topList.find(x => x.netPct >= minPct && !x.walletWarning);
  if (!hit) return;
  lastAlertTime = Date.now();

  const text =
    `🚀 *Global Arb Signal (${hit.strategy})*\n` +
    `Pair: *${hit.symbol}*\n` +
    `Buy/Long: *${hit.longExchange}* @ $${hit.longPrice}\n` +
    `Sell/Short: *${hit.shortExchange}* @ $${hit.shortPrice}\n` +
    `Net Spread: *+${hit.netPct.toFixed(2)}%*\n` +
    `Min 24h Vol: $${Math.round(hit.minVol24h).toLocaleString()}`;

  try { await sendTelegramMessage(text); } catch (_) {}
}

// Fetch live top-5 Order Book for any supported exchange
async function getOrderBook(exchange, symbol) {
  const isFuture = exchange.includes('(Futures)');
  const baseEx = exchange.replace(' (Futures)', '');
  const underscored = symbol.replace(/USDT$/, '_USDT');
  const dashed = symbol.replace(/USDT$/, '-USDT');

  if (baseEx === 'Bybit') {
    const cat = isFuture ? 'linear' : 'spot';
    const { data } = await axios.get(`https://api.bybit.com/v5/market/orderbook?category=${cat}&symbol=${symbol}&limit=5`, { timeout: 6000 });
    return {
      bids: (data?.result?.b || []).map(([p, q]) => [+p, +q]),
      asks: (data?.result?.a || []).map(([p, q]) => [+p, +q]),
    };
  }
  if (baseEx === 'Gate') {
    if (isFuture) {
      const { data } = await axios.get(`https://api.gateio.ws/api/v4/futures/usdt/order_book?contract=${underscored}&limit=5`, { timeout: 6000 });
      return {
        bids: (data?.bids || []).map(x => [+x.p, +x.s]),
        asks: (data?.asks || []).map(x => [+x.p, +x.s]),
      };
    }
    const { data } = await axios.get(`https://api.gateio.ws/api/v4/spot/order_book?currency_pair=${underscored}&limit=5`, { timeout: 6000 });
    return {
      bids: (data?.bids || []).map(([p, q]) => [+p, +q]),
      asks: (data?.asks || []).map(([p, q]) => [+p, +q]),
    };
  }
  if (baseEx === 'Bitget') {
    const url = isFuture
      ? `https://api.bitget.com/api/v2/mix/market/merge-depth?productType=USDT-FUTURES&symbol=${symbol}&limit=5`
      : `https://api.bitget.com/api/v2/spot/market/orderbook?symbol=${symbol}&limit=5`;
    const { data } = await axios.get(url, { timeout: 6000 });
    return {
      bids: (data?.data?.bids || []).map(([p, q]) => [+p, +q]),
      asks: (data?.data?.asks || []).map(([p, q]) => [+p, +q]),
    };
  }
  if (baseEx === 'KuCoin' && !isFuture) {
    const { data } = await axios.get(`https://api.kucoin.com/api/v1/market/orderbook/level2_20?symbol=${dashed}`, { timeout: 6000 });
    return {
      bids: (data?.data?.bids || []).slice(0, 5).map(([p, q]) => [+p, +q]),
      asks: (data?.data?.asks || []).slice(0, 5).map(([p, q]) => [+p, +q]),
    };
  }
  if (baseEx === 'MEXC' && !isFuture) {
    const { data } = await axios.get(`https://api.mexc.com/api/v3/depth?symbol=${symbol}&limit=5`, { timeout: 6000 });
    return {
      bids: (data?.bids || []).map(([p, q]) => [+p, +q]),
      asks: (data?.asks || []).map(([p, q]) => [+p, +q]),
    };
  }
  if (baseEx === 'Quidax') {
    const { data } = await axios.get(`https://openapi.quidax.io/exchange-open-api/api/v1/markets/${symbol.toLowerCase()}/order_book?ask_limit=5&bids_limit=5`, { timeout: 6000 });
    return {
      bids: (data?.data?.bids || []).map(x => [+x.price, +x.volume]),
      asks: (data?.data?.asks || []).map(x => [+x.price, +x.volume]),
    };
  }
  return { bids: [], asks: [], note: 'Live depth preview not mapped for this leg.' };
}

// Routes
app.get('/api/scan', async (req, res) => {
  const minVol = +(req.query.minVol || 50000);
  const maxSpread = +(req.query.maxSpread || 75);

  const [bybit, gate, bitget, kucoin, mexc, okxBin, ng] = await Promise.all([
    fetchBybit(),
    fetchGate(),
    fetchBitget(),
    fetchKucoin(),
    fetchMexc(),
    fetchOkxAndBinance(),
    fetchNigeriaRails(),
  ]);

  const allSpot = [...bybit.spot, ...gate.spot, ...bitget.spot, ...kucoin.spot, ...mexc.spot, ...okxBin.spot, ...ng.spot];
  const allPerps = [...bybit.perps, ...gate.perps, ...bitget.perps, ...kucoin.perps, ...mexc.perps, ...okxBin.perps];

  const spotToSpot = buildSpreads(allSpot, allSpot, minVol, maxSpread, gate.disabledCoins, 'Spot → Spot');
  const spotToPerp = buildSpreads(allSpot, allPerps, minVol, maxSpread, gate.disabledCoins, 'Spot → Futures');
  const perpToPerp = buildSpreads(allPerps, allPerps, minVol, maxSpread, gate.disabledCoins, 'Futures → Futures');

  // Funding Rate Matrix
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
    const maxSpreadFunding = entries[entries.length - 1][1] - entries[0][1];
    if (maxSpreadFunding > 0.01) {
      fundingMatrix.push({
        symbol,
        longExchange: entries[0][0],
        longRate: entries[0][1],
        shortExchange: entries[entries.length - 1][0],
        shortRate: entries[entries.length - 1][1],
        spreadPct: maxSpreadFunding,
        aprPct: maxSpreadFunding * 3 * 365,
      });
    }
  }
  fundingMatrix.sort((a, b) => b.spreadPct - a.spreadPct);

  maybeTelegramAlert([...spotToPerp, ...perpToPerp, ...spotToSpot]);

  res.json({
    updatedAt: new Date().toISOString(),
    usdtNgn: ng.usdtNgn,
    stats: {
      spotMarketsLoaded: allSpot.length,
      perpMarketsLoaded: allPerps.length,
    },
    spotToSpot: spotToSpot.slice(0, 100),
    spotToPerp: spotToPerp.slice(0, 100),
    perpToPerp: perpToPerp.slice(0, 100),
    fundingMatrix: fundingMatrix.slice(0, 80),
  });
});

app.get('/api/inspect', async (req, res) => {
  const { symbol, longEx, shortEx } = req.query;
  try {
    const [longBook, shortBook] = await Promise.all([
      getOrderBook(longEx, symbol).catch(e => ({ bids: [], asks: [], note: e.message })),
      getOrderBook(shortEx, symbol).catch(e => ({ bids: [], asks: [], note: e.message })),
    ]);
    res.json({ symbol, longEx, shortEx, longBook, shortBook });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/test-telegram', async (req, res) => {
  try {
    const out = await sendTelegramMessage('✅ *Test Alert:* Your Crypto Arbitrage Scanner is connected!');
    res.json(out);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.listen(PORT, () => console.log(`Global Crypto Arb Scanner running on http://localhost:${PORT}`));
