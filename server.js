const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

if (fs.existsSync(PUBLIC_DIR)) {
  app.use(express.static(PUBLIC_DIR));
}

// Fila sequencial calibrada (~2.6 req/s) para respeitar o limite de 3 req/s da API
let queuePromise = Promise.resolve();
let lastRequestAt = 0;
let rateLimitUntil = 0;
const MIN_INTERVAL_MS = 380;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function queuedFetch(url) {
  const task = queuePromise.then(async () => {
    const now = Date.now();
    if (now < rateLimitUntil) {
      await sleep(rateLimitUntil - now);
    }

    const elapsed = Date.now() - lastRequestAt;
    if (elapsed < MIN_INTERVAL_MS) {
      await sleep(MIN_INTERVAL_MS - elapsed);
    }

    lastRequestAt = Date.now();
    const response = await fetch(url, {
      headers: {
        'Accept': 'application/json',
        'Platform': 'pc',
        'Language': 'en',
        'User-Agent': 'WarframePrimeMarketMaker/7.0'
      }
    });

    if (response.status === 429) {
      rateLimitUntil = Date.now() + 3500;
    }

    return response;
  });

  queuePromise = task.catch(() => {});
  return task;
}

function calcMedian(arr) {
  if (!arr || arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0
    ? sorted[mid]
    : Math.round(((sorted[mid - 1] + sorted[mid]) / 2) * 10) / 10;
}

// Cache de 10 minutos para histórico de 7 dias (vendas fechadas + média WTB)
const statsCache = new Map();
const STATS_TTL_MS = 10 * 60 * 1000;

async function getItem7DayStats(slug, rank) {
  const cacheKey = `${slug}_r${rank}`;
  const cached = statsCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < STATS_TTL_MS) {
    return cached.data;
  }

  const statRes = await queuedFetch(`https://api.warframe.market/v1/items/${slug}/statistics`);
  if (!statRes.ok) {
    throw new Error(`Erro HTTP ${statRes.status} nas estatísticas de ${slug}`);
  }

  const statPayload = await statRes.json();
  const payload = statPayload?.payload || {};

  const closed90 = Array.isArray(payload.statistics_closed?.['90days'])
    ? payload.statistics_closed['90days']
    : [];
  const closed48 = Array.isArray(payload.statistics_closed?.['48hours'])
    ? payload.statistics_closed['48hours']
    : [];

  const live90 = Array.isArray(payload.statistics_live?.['90days'])
    ? payload.statistics_live['90days']
    : [];
  const live48 = Array.isArray(payload.statistics_live?.['48hours'])
    ? payload.statistics_live['48hours']
    : [];

  const matchRank = (entry) => {
    if (entry.mod_rank === undefined || entry.mod_rank === null) {
      return rank === 0;
    }
    return Number(entry.mod_rank) === rank;
  };

  const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const byDate = new Map();

  for (const entry of closed90) {
    if (!matchRank(entry)) continue;
    const ts = new Date(entry.datetime).getTime();
    if (Number.isNaN(ts) || ts < sevenDaysAgo) continue;

    const dateKey = entry.datetime.slice(0, 10);
    byDate.set(dateKey, {
      date: dateKey,
      timestamp: ts,
      volume: Number(entry.volume || 0),
      minPrice: Number(entry.min_price || 0),
      maxPrice: Number(entry.max_price || 0),
      avgPrice: Math.round(Number(entry.avg_price || 0) * 10) / 10,
      median: Math.round(Number(entry.median || entry.avg_price || 0) * 10) / 10
    });
  }

  // Complementa com o dia atual via 48hours caso o bucket diário ainda não tenha fechado
  const todayKey = new Date().toISOString().slice(0, 10);
  if (!byDate.has(todayKey)) {
    const todayHours = closed48.filter(
      (e) => matchRank(e) && String(e.datetime || '').startsWith(todayKey)
    );
    if (todayHours.length > 0) {
      const vol = todayHours.reduce((s, e) => s + Number(e.volume || 0), 0);
      const mins = todayHours.map((e) => Number(e.min_price || 0)).filter((v) => v > 0);
      const maxs = todayHours.map((e) => Number(e.max_price || 0)).filter((v) => v > 0);
      const meds = todayHours.map((e) => Number(e.median || e.avg_price || 0)).filter((v) => v > 0);
      const weightedAvg =
        vol > 0
          ? todayHours.reduce((s, e) => s + Number(e.avg_price || 0) * Number(e.volume || 0), 0) / vol
          : calcMedian(meds);

      byDate.set(todayKey, {
        date: todayKey,
        timestamp: Date.now(),
        volume: vol,
        minPrice: mins.length ? Math.min(...mins) : 0,
        maxPrice: maxs.length ? Math.max(...maxs) : 0,
        avgPrice: Math.round(weightedAvg * 10) / 10,
        median: calcMedian(meds)
      });
    }
  }

  const daily = Array.from(byDate.values())
    .sort((a, b) => a.timestamp - b.timestamp)
    .slice(-7);

  const weeklyVolume = daily.reduce((s, d) => s + d.volume, 0);
  const weightedAvgSale7d =
    weeklyVolume > 0
      ? Math.round((daily.reduce((s, d) => s + d.avgPrice * d.volume, 0) / weeklyVolume) * 10) / 10
      : 0;
  const medianSale7d = calcMedian(daily.map((d) => d.median).filter((v) => v > 0));
  const min7d = daily.length ? Math.min(...daily.map((d) => d.minPrice).filter((v) => v > 0)) : 0;
  const max7d = daily.length ? Math.max(...daily.map((d) => d.maxPrice).filter((v) => v > 0)) : 0;

  // Última venda registrada (prioriza hora mais recente em 48h, depois último dia em 90d)
  const recent48 = closed48
    .filter((e) => matchRank(e) && Number(e.volume || 0) > 0)
    .sort((a, b) => new Date(b.datetime).getTime() - new Date(a.datetime).getTime());

  let latestSalePrice = 0;
  if (recent48.length > 0) {
    latestSalePrice = Math.round(Number(recent48[0].median || recent48[0].avg_price || 0));
  } else if (daily.length > 0) {
    const lastDay = daily[daily.length - 1];
    latestSalePrice = Math.round(lastDay.avgPrice || lastDay.median || 0);
  }

  // Média histórica de WTB (order_type === 'buy') nos últimos 7 dias
  const buyHistory7d = live90.filter((e) => {
    if (!matchRank(e) || e.order_type !== 'buy') return false;
    const ts = new Date(e.datetime).getTime();
    return !Number.isNaN(ts) && ts >= sevenDaysAgo;
  });

  let avgWtb7d = 0;
  if (buyHistory7d.length > 0) {
    const vals = buyHistory7d.map((e) => Number(e.avg_price || e.median || 0)).filter((v) => v > 0);
    avgWtb7d = Math.round(calcMedian(vals));
  } else {
    const buy48 = live48.filter((e) => matchRank(e) && e.order_type === 'buy');
    const vals = buy48.map((e) => Number(e.avg_price || e.median || 0)).filter((v) => v > 0);
    avgWtb7d = Math.round(calcMedian(vals));
  }

  const result = {
    slug,
    rank,
    marketUrl: `https://warframe.market/items/${slug}`,
    weeklyVolume,
    weightedAvgSale7d,
    medianSale7d,
    min7d: Number.isFinite(min7d) ? min7d : 0,
    max7d: Number.isFinite(max7d) ? max7d : 0,
    latestSalePrice,
    avgWtb7d,
    daily
  };

  statsCache.set(cacheKey, { fetchedAt: Date.now(), data: result });
  return result;
}

// Endpoint unificado de tick em tempo real: ordens WTB/WTS online + estatísticas 7d
app.get('/api/market-tick/:slug', async (req, res) => {
  const slug = String(req.params.slug || '').toLowerCase().trim();
  const rankParam = req.query.rank;
  const rank = rankParam !== undefined && rankParam !== '' ? Number(rankParam) : 0;

  if (!/^[a-z0-9_]+$/.test(slug)) {
    return res.status(400).json({ error: 'Slug inválido.' });
  }

  try {
    const topRes = await queuedFetch(`https://api.warframe.market/v2/orders/item/${slug}/top?rank=${rank}`);
    if (!topRes.ok) {
      return res.status(topRes.status).json({
        error: `Erro HTTP ${topRes.status} ao consultar ${slug}`,
        rateLimited: topRes.status === 429
      });
    }

    const topPayload = await topRes.json();
    let sellOrders = (topPayload?.data?.sell || []).filter((o) => Number(o.rank ?? 0) === rank);
    let buyOrders = (topPayload?.data?.buy || []).filter((o) => Number(o.rank ?? 0) === rank);

    // Fallback para /orders completo caso /top não traga ordens suficientes para o Rank Máximo
    if (rank > 0 && (sellOrders.length < 3 || buyOrders.length < 2)) {
      const fullRes = await queuedFetch(`https://api.warframe.market/v2/orders/item/${slug}`);
      if (fullRes.ok) {
        const fullPayload = await fullRes.json();
        const allOrders = Array.isArray(fullPayload?.data) ? fullPayload.data : [];
        sellOrders = allOrders.filter(
          (o) => o.type === 'sell' && o.user?.status === 'ingame' && Number(o.rank ?? 0) === rank
        );
        buyOrders = allOrders.filter(
          (o) => o.type === 'buy' && o.user?.status === 'ingame' && Number(o.rank ?? 0) === rank
        );
      }
    }

    sellOrders.sort((a, b) => Number(a.platinum) - Number(b.platinum));
    buyOrders.sort((a, b) => Number(b.platinum) - Number(a.platinum));

    const sell = sellOrders.slice(0, 5).map((o) => ({
      id: o.id,
      platinum: Number(o.platinum),
      quantity: Number(o.quantity || 1),
      rank: Number(o.rank ?? 0),
      seller: o.user?.ingameName || 'Desconhecido'
    }));

    const buy = buyOrders.slice(0, 5).map((o) => ({
      id: o.id,
      platinum: Number(o.platinum),
      quantity: Number(o.quantity || 1),
      rank: Number(o.rank ?? 0),
      buyer: o.user?.ingameName || 'Desconhecido'
    }));

    const stats = await getItem7DayStats(slug, rank);

    res.json({
      slug,
      rank,
      timestamp: Date.now(),
      sell,
      buy,
      stats
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Fallback para SPA
app.get('*', (req, res) => {
  const indexPath = path.join(PUBLIC_DIR, 'index.html');
  if (fs.existsSync(indexPath)) {
    res.sendFile(indexPath);
  } else {
    res.status(404).send('index.html não encontrado.');
  }
});

if (require.main === module) {
  const server = app.listen(PORT, () => {
    console.log('===========================================================');
    console.log('  WARFRAME PRIME MARKET MAKER v7.0 ATIVO');
    console.log(`  Acesse: http://localhost:${PORT}`);
    console.log('===========================================================');
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`\n[ERRO] A porta ${PORT} já está em uso!`);
      process.exit(1);
    }
    throw err;
  });
}

module.exports = app;