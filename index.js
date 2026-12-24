import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const INDEX_SYMBOLS = new Set([
  'NIFTY',
  'BANKNIFTY',
  'FINNIFTY',
  'MIDCPNIFTY',
  'NIFTYNXT50',
]);

class CsvParser {
  static splitLine(line) {
    const fields = [];
    let current = '';
    let inQuotes = false;

    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"' && inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (ch === ',' && !inQuotes) {
        fields.push(current.trim());
        current = '';
      } else {
        current += ch;
      }
    }
    fields.push(current.trim());
    return fields;
  }

  static parseObjects(text) {
    const lines = text
      .replace(/^\uFEFF/, '')
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0);

    if (lines.length < 2) return [];

    const headers = CsvParser.splitLine(lines[0]).map((h) => h.toUpperCase());
    return lines.slice(1).map((line) => {
      const cols = CsvParser.splitLine(line);
      const row = {};
      headers.forEach((header, idx) => {
        row[header] = cols[idx] ?? '';
      });
      return row;
    });
  }
}

class NseDataSource {
  constructor(rootDir = process.cwd(), uploadDir = path.join(rootDir, 'uploads')) {
    this.rootDir = rootDir;
    this.uploadDir = uploadDir;
    this.activeUploadName = null;
    fs.mkdirSync(this.uploadDir, { recursive: true });
  }

  loadFnoUniverse() {
    const lotsPath = path.join(this.rootDir, 'fo_mktlots.csv');
    if (!fs.existsSync(lotsPath)) return new Set();

    const rows = CsvParser.parseObjects(fs.readFileSync(lotsPath, 'utf8'));
    const symbols = new Set();

    for (const r of rows) {
      const sym = (r.SYMBOL || r.UNDERLYING || Object.values(r)[1] || '')
        .trim()
        .toUpperCase();
      if (sym && sym !== 'SYMBOL' && !INDEX_SYMBOLS.has(sym)) {
        symbols.add(sym);
      }
    }
    return symbols;
  }

  loadHistoryBhavdata(maxDays = 20) {
    const byKey = new Map();

    if (fs.existsSync(this.rootDir)) {
      for (const name of fs.readdirSync(this.rootDir)) {
        const m = name.match(/^sec_bhavdata_full_(\d{2})(\d{2})(\d{4})\.csv$/i);
        if (!m) continue;
        const ts = Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
        byKey.set(`root:${name}`, {
          name,
          fullPath: path.join(this.rootDir, name),
          ts,
          isUpload: false,
          isActiveUpload: false,
        });
      }
    }

    if (fs.existsSync(this.uploadDir)) {
      for (const name of fs.readdirSync(this.uploadDir)) {
        if (!name.toLowerCase().endsWith('.csv')) continue;
        const fullPath = path.join(this.uploadDir, name);
        const stat = fs.statSync(fullPath);
        const m = name.match(/^sec_bhavdata_full_(\d{2})(\d{2})(\d{4})\.csv$/i);
        const ts = m
          ? Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1]))
          : stat.mtimeMs;
        byKey.set(`upload:${name}`, {
          name,
          fullPath,
          ts,
          isUpload: true,
          isActiveUpload: this.activeUploadName === name,
        });
      }
    }

    const files = Array.from(byKey.values())
      .sort((a, b) => {
        if (a.isActiveUpload !== b.isActiveUpload) return a.isActiveUpload ? 1 : -1;
        return a.ts - b.ts || Number(a.isUpload) - Number(b.isUpload);
      })
      .slice(-maxDays);

    return files.map((f, idx) => ({
      source: f.name,
      fileName: f.name,
      ts: f.isActiveUpload ? Date.now() + idx : f.ts,
      rows: CsvParser.parseObjects(fs.readFileSync(f.fullPath, 'utf8')),
    }));
  }

  loadHistoryFuturesOi(maxDays = 20) {
    const files = fs
      .readdirSync(this.rootDir)
      .map((name) => {
        const m = name.match(/^(?:fo_bhav|fno_oi)_(\d{2})(\d{2})(\d{4})\.csv$/i);
        if (!m) return null;
        return { name, ts: Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1])) };
      })
      .filter(Boolean)
      .sort((a, b) => a.ts - b.ts)
      .slice(-maxDays);

    const byDateSymbol = new Map();
    for (const f of files) {
      const rows = CsvParser.parseObjects(fs.readFileSync(path.join(this.rootDir, f.name), 'utf8'));
      const dayMap = new Map();
      for (const r of rows) {
        const inst = (r.INSTRUMENT || r.FININSTRMACTYP || '').trim().toUpperCase();
        if (!inst.startsWith('FUT') || inst.includes('IDX')) continue;
        const sym = (r.SYMBOL || r.TCKRSYMB || '').trim().toUpperCase();
        const oi = Number(r.OPEN_INT ?? r.OI ?? r.OPNINT);
        if (!sym || !Number.isFinite(oi)) continue;
        dayMap.set(sym, (dayMap.get(sym) || 0) + oi);
      }
      byDateSymbol.set(f.ts, dayMap);
    }
    return byDateSymbol;
  }

  static formatDate(date) {
    const dd = String(date.getDate()).padStart(2, '0');
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    return `${dd}${mm}${date.getFullYear()}`;
  }

  static sanitizeUploadedFilename(rawName) {
    const base = path.basename(String(rawName || '').trim());
    const cleaned = base.replace(/[^A-Za-z0-9._-]/g, '_');
    if (!cleaned || cleaned === '.' || cleaned === '..') {
      return 'uploaded.csv';
    }
    return cleaned.toLowerCase().endsWith('.csv') ? cleaned : `${cleaned}.csv`;
  }

  saveUploadedBhavdata(rawName, csvBuffer) {
    const fileName = NseDataSource.sanitizeUploadedFilename(rawName);
    const dest = path.join(this.uploadDir, fileName);
    const tmp = `${dest}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, csvBuffer);
    fs.renameSync(tmp, dest);
    this.activeUploadName = fileName;
    return fileName;
  }

  async fetchRemoteBhavdata(maxLookbackDays = 7) {
    const headers = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      Accept: 'text/csv,text/plain,*/*',
      Referer: 'https://www.nseindia.com/',
    };

    for (let offset = 0; offset <= maxLookbackDays; offset++) {
      const d = new Date();
      d.setDate(d.getDate() - offset);
      const stamp = NseDataSource.formatDate(d);
      const url = `https://nsearchives.nseindia.com/products/content/sec_bhavdata_full_${stamp}.csv`;

      try {
        const res = await fetch(url, {
          headers,
          signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) continue;

        const text = await res.text();
        if (text.trimStart().startsWith('<')) continue;

        const rows = CsvParser.parseObjects(text);
        if (rows.length > 0) {
          const name = `sec_bhavdata_full_${stamp}.csv`;
          return [{ source: name, fileName: name, ts: d.getTime(), rows }];
        }
      } catch {
        // Try previous calendar day
      }
    }
    return [];
  }

  async loadBhavdata(maxDays = 20) {
    const local = this.loadHistoryBhavdata(maxDays);
    return local.length ? local : await this.fetchRemoteBhavdata();
  }
}

class DiskSliceStore {
  constructor(cacheDir = path.join(process.cwd(), 'cache')) {
    this.cacheDir = cacheDir;
    fs.mkdirSync(this.cacheDir, { recursive: true });
    this.universePath = path.join(this.cacheDir, 'universe.json');
    this.slicePath = path.join(this.cacheDir, 'top_slice.json');
  }

  static writeAtomic(filePath, value) {
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value), 'utf8');
    fs.renameSync(tmp, filePath);
  }

  saveUniverse(payload) {
    DiskSliceStore.writeAtomic(this.universePath, payload);
  }

  loadUniverse() {
    if (!fs.existsSync(this.universePath)) return null;
    try {
      return JSON.parse(fs.readFileSync(this.universePath, 'utf8'));
    } catch {
      return null;
    }
  }

  saveSlice(meta, stocks) {
    const entries = stocks.map((s) => [s.symbol, s]);
    DiskSliceStore.writeAtomic(this.slicePath, { ...meta, entries });
  }

  loadSlice() {
    if (!fs.existsSync(this.slicePath)) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(this.slicePath, 'utf8'));
      const map = new Map(raw.entries || []);
      return {
        source: raw.source,
        fileName: raw.fileName ?? raw.source ?? null,
        signature: raw.signature,
        filteredTotal: raw.filteredTotal,
        stocks: Array.from(map.values()),
      };
    } catch {
      return null;
    }
  }

  clearSlice() {
    if (fs.existsSync(this.slicePath)) {
      fs.unlinkSync(this.slicePath);
    }
  }
}

class StockScreener {
  constructor(dataSource, diskStore = new DiskSliceStore()) {
    this.dataSource = dataSource;
    this.diskStore = diskStore;
    this.cache = null;
  }

  static buildScreenerRows(history, fnoSet, streakDays = 3, futuresOiByDate = new Map()) {
    const n = Math.max(1, Math.min(60, Number(streakDays) || 3));
    const bySymbol = new Map();

    for (const day of history) {
      for (const r of day.rows) {
        const symbol = (r.SYMBOL || '').trim().toUpperCase();
        const series = (r.SERIES || '').trim().toUpperCase();
        if (series !== 'EQ') continue;
        if (fnoSet.size > 0 && !fnoSet.has(symbol)) continue;

        const close = Number(r.CLOSE_PRICE ?? r.CLOSE);
        const prevClose = Number(r.PREV_CLOSE ?? r.PREVCLOSE);
        const tradedQty = Number(r.TTL_TRD_QNTY ?? r.TOTTRDQTY);
        const delivQty = Number(r.DELIV_QTY ?? r.DELIVERYQTY);
        let deliveryPct = Number(r.DELIV_PER ?? r.DELIVERYPER);
        if (!Number.isFinite(deliveryPct) && Number.isFinite(delivQty) && tradedQty > 0) {
          deliveryPct = (delivQty / tradedQty) * 100;
        }

        if (!bySymbol.has(symbol)) bySymbol.set(symbol, []);
        bySymbol.get(symbol).push({
          ts: day.ts,
          close: Number.isFinite(close) ? close : null,
          prevClose: Number.isFinite(prevClose) ? prevClose : null,
          tradedQty: Number.isFinite(tradedQty) ? tradedQty : null,
          delivQty: Number.isFinite(delivQty) ? delivQty : null,
          deliveryPct: Number.isFinite(deliveryPct) ? deliveryPct : null,
        });
      }
    }

    const out = [];
    for (const [symbol, pts] of bySymbol.entries()) {
      pts.sort((a, b) => a.ts - b.ts);
      const latest = pts[pts.length - 1];
      if (!latest) continue;

      const windowN = pts.slice(-n);
      const higherCloseStreak =
        windowN.length === n &&
        windowN.every(
          (p) => Number.isFinite(p.close) && Number.isFinite(p.prevClose) && p.close > p.prevClose
        );

      const delivWindow = pts
        .slice(-20)
        .map((p) => p.deliveryPct)
        .filter((v) => Number.isFinite(v));

      const sma20 = delivWindow.length
        ? delivWindow.reduce((sum, v) => sum + v, 0) / delivWindow.length
        : null;

      const deliveryPct = Number.isFinite(latest.deliveryPct)
        ? Number(latest.deliveryPct.toFixed(2))
        : null;
      const sma20Rounded = Number.isFinite(sma20) ? Number(sma20.toFixed(2)) : null;

      const delivQtyWindow = pts
        .slice(-20)
        .map((p) => p.delivQty)
        .filter((v) => Number.isFinite(v));

      const delivSma20 = delivQtyWindow.length
        ? delivQtyWindow.reduce((sum, v) => sum + v, 0) / delivQtyWindow.length
        : null;

      const latestDelivQty = Number.isFinite(latest.delivQty) ? latest.delivQty : null;
      const delivSma20Rounded = Number.isFinite(delivSma20) ? Math.round(delivSma20) : null;
      const aboveDelivSma20 =
        latestDelivQty !== null && delivSma20Rounded !== null && latestDelivQty > delivSma20Rounded;

      const last3Dates = pts.slice(-3).map((p) => p.ts);
      const oi3 = last3Dates.map((ts) => futuresOiByDate.get(ts)?.get(symbol));
      const futuresOiUp3d =
        oi3.length === 3 &&
        oi3.every((v) => Number.isFinite(v)) &&
        oi3[0] < oi3[1] &&
        oi3[1] < oi3[2];

      out.push({
        symbol,
        close: latest.close,
        prevClose: latest.prevClose,
        tradedQty: latest.tradedQty,
        delivQty: latestDelivQty,
        delivSma20: delivSma20Rounded,
        aboveDelivSma20,
        deliveryPct,
        sma20: sma20Rounded,
        aboveSma20: deliveryPct !== null && sma20Rounded !== null && deliveryPct > sma20Rounded,
        higherCloseStreak,
        futuresOiUp3d,
        streakDays: n,
      });
    }

    return out.sort((a, b) => (b.deliveryPct ?? -Infinity) - (a.deliveryPct ?? -Infinity));
  }

  loadFromUploadedCsv(fileName, csvText, streakDays = 3) {
    const n = Math.max(1, Math.min(60, Number(streakDays) || 3));
    const fnoSet = this.dataSource.loadFnoUniverse();
    const rows = CsvParser.parseObjects(csvText);

    const singleDayHistory = [
      {
        source: fileName,
        fileName,
        ts: Date.now(),
        rows,
      },
    ];

    this.cache = {
      source: fileName,
      fileName,
      streakDays: n,
      universeTotal: fnoSet.size,
      stocks: StockScreener.buildScreenerRows(singleDayHistory, fnoSet, n, new Map()),
    };

    this.diskStore.saveUniverse(this.cache);
    this.diskStore.clearSlice();
    return this.cache;
  }

  static compareStocks(sortKey, dir) {
    return (a, b) => {
      if (sortKey === 'symbol') {
        const cmp = a.symbol.localeCompare(b.symbol);
        return cmp !== 0 ? cmp * dir : 0;
      }
      const av = Number.isFinite(a[sortKey]) ? a[sortKey] : null;
      const bv = Number.isFinite(b[sortKey]) ? b[sortKey] : null;
      if (av === null && bv === null) return a.symbol.localeCompare(b.symbol);
      if (av === null) return 1;
      if (bv === null) return -1;
      if (av === bv) return a.symbol.localeCompare(b.symbol);
      return (av - bv) * dir;
    };
  }

  async ensureLoaded(forceRefresh = false, streakDays = 3, activeFileName = null) {
    const n = Math.max(1, Math.min(60, Number(streakDays) || 3));

    if (!forceRefresh && this.cache && this.cache.streakDays === n) {
      return this.cache;
    }

    if (!forceRefresh) {
      const diskUniverse = this.diskStore.loadUniverse();
      if (diskUniverse && diskUniverse.streakDays === n) {
        this.cache = diskUniverse;
        return this.cache;
      }
    }

    const fnoSet = this.dataSource.loadFnoUniverse();
    const maxWindow = Math.max(20, n);
    const history = await this.dataSource.loadBhavdata(maxWindow);
    const futuresOiByDate = this.dataSource.loadHistoryFuturesOi(maxWindow);
    const latestDay = history.length ? history[history.length - 1] : null;
    const latestSource = latestDay ? latestDay.source : null;
    const prevFileName = this.cache?.fileName ?? this.diskStore.loadUniverse()?.fileName ?? null;
    const resolvedFileName = activeFileName || prevFileName || latestDay?.fileName || latestSource;

    this.cache = {
      source: latestSource,
      fileName: resolvedFileName,
      streakDays: n,
      universeTotal: fnoSet.size,
      stocks: StockScreener.buildScreenerRows(history, fnoSet, n, futuresOiByDate),
    };

    this.diskStore.saveUniverse(this.cache);
    this.diskStore.clearSlice();

    return this.cache;
  }

  async query({
    search = '',
    limit = '10',
    minDelivery = '0',
    match = 'contains',
    sort = 'deliveryPct',
    order = 'desc',
    streakDays = '3',
    requireStreak = 'false',
    requireDelivSma = 'false',
    requireOi3d = 'false',
  }) {
    const n = Math.max(1, Math.min(60, Number(streakDays) || 3));
    const mustStreak = String(requireStreak).toLowerCase() === 'true' || String(requireStreak) === '1';
    const mustDelivSma = String(requireDelivSma).toLowerCase() === 'true' || String(requireDelivSma) === '1';
    const mustOi3d = String(requireOi3d).toLowerCase() === 'true' || String(requireOi3d) === '1';
    const data = await this.ensureLoaded(false, n);

    const q = String(search).trim().toUpperCase();
    const minDeliv = Number.isFinite(Number(minDelivery)) ? Number(minDelivery) : 0;
    const limitLower = String(limit).toLowerCase();
    const dir = String(order).toLowerCase() === 'asc' ? 1 : -1;

    const allowedSorts = new Set([
      'symbol',
      'close',
      'prevClose',
      'tradedQty',
      'delivQty',
      'delivSma20',
      'deliveryPct',
      'sma20',
    ]);
    const sortKey = allowedSorts.has(sort) ? sort : 'deliveryPct';

    const fileName = data.fileName ?? data.source ?? null;
    const signature = `${data.source}|${fileName}|${n}|${mustStreak}|${mustDelivSma}|${mustOi3d}|${q}|${match}|${minDeliv}|${limitLower}`;

    let list;
    let filteredTotal;

    const filterFn = (s) => {
      if (mustStreak && !s.higherCloseStreak) return false;
      if (mustDelivSma && !s.aboveDelivSma20) return false;
      if (mustOi3d && !s.futuresOiUp3d) return false;
      if ((s.deliveryPct ?? -Infinity) < minDeliv) return false;
      if (!q) return true;
      return match === 'starts' ? s.symbol.startsWith(q) : s.symbol.includes(q);
    };

    if (limitLower !== 'all') {
      let diskSlice = this.diskStore.loadSlice();

      if (!diskSlice || diskSlice.signature !== signature) {
        const filtered = data.stocks.filter(filterFn);
        const topN = Math.max(1, Number(limit) || 10);
        const topStocks = [...filtered]
          .sort(StockScreener.compareStocks('deliveryPct', -1))
          .slice(0, topN);

        this.diskStore.saveSlice(
          { source: data.source, fileName, signature, filteredTotal: filtered.length },
          topStocks
        );
        diskSlice = { source: data.source, fileName, signature, filteredTotal: filtered.length, stocks: topStocks };
      }

      filteredTotal = diskSlice.filteredTotal;
      list = [...diskSlice.stocks].sort(StockScreener.compareStocks(sortKey, dir));
    } else {
      const filtered = data.stocks.filter(filterFn);
      filteredTotal = filtered.length;
      list = [...filtered].sort(StockScreener.compareStocks(sortKey, dir));
    }

    return {
      source: data.source,
      fileName,
      streakDays: n,
      universeTotal: data.universeTotal,
      filteredTotal,
      returned: list.length,
      stocks: list,
    };
  }
}

class DashboardServer {
  constructor(screener, port = 3000, adminToken = process.env.UPLOAD_TOKEN || '') {
    this.screener = screener;
    this.port = port;
    this.adminToken = adminToken;
    this.server = http.createServer((req, res) => this.handleRequest(req, res));
  }

  isAuthorized(req) {
    if (!this.adminToken) return true;
    const provided = String(req.headers['x-admin-token'] || '');
    return provided === this.adminToken;
  }

  static sendJson(res, status, payload) {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(payload));
  }

  static readBodyLimited(req, maxBytes = 25 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;

      req.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          reject(Object.assign(new Error('CSV payload too large'), { status: 413 }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });

      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  static extractUploadedCsv(req, bodyBuffer) {
    const contentType = String(req.headers['content-type'] || '');
    const headerName = req.headers['x-filename'];

    const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
    if (!boundaryMatch) {
      return { fileName: headerName, csvBuffer: bodyBuffer };
    }

    const boundary = Buffer.from(`--${boundaryMatch[1] || boundaryMatch[2]}`, 'utf8');
    const headerSep = Buffer.from('\r\n\r\n', 'utf8');
    const crlf = Buffer.from('\r\n', 'utf8');
    const dashDash = Buffer.from('--', 'utf8');

    let pos = bodyBuffer.indexOf(boundary);
    if (pos === -1) {
      throw Object.assign(new Error('Invalid multipart boundary'), { status: 400 });
    }

    while (pos !== -1) {
      pos += boundary.length;
      if (bodyBuffer.subarray(pos, pos + 2).equals(dashDash)) break;
      if (bodyBuffer.subarray(pos, pos + 2).equals(crlf)) pos += 2;

      const nextBoundary = bodyBuffer.indexOf(boundary, pos);
      if (nextBoundary === -1) break;

      const part = bodyBuffer.subarray(pos, nextBoundary);
      const splitIdx = part.indexOf(headerSep);
      if (splitIdx !== -1) {
        const headersText = part.subarray(0, splitIdx).toString('utf8');
        let payload = part.subarray(splitIdx + headerSep.length);
        if (payload.subarray(-2).equals(crlf)) {
          payload = payload.subarray(0, -2);
        }

        const nameMatch = headersText.match(/filename=(?:"([^"]+)"|([^;\r\n]+))/i);
        const extractedName = (nameMatch && (nameMatch[1] || nameMatch[2]))?.trim();
        if (extractedName || /name="file"/i.test(headersText)) {
          return {
            fileName: extractedName || headerName,
            csvBuffer: Buffer.from(payload),
          };
        }
      }
      pos = nextBoundary;
    }

    throw Object.assign(new Error('No CSV file part found'), { status: 400 });
  }

  async handleRequest(req, res) {
    const url = new URL(req.url || '/', `http://localhost:${this.port}`);

    if (req.method === 'POST' && url.pathname === '/api/upload-csv') {
      if (!this.isAuthorized(req)) {
        DashboardServer.sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }
      try {
        const bodyBuffer = await DashboardServer.readBodyLimited(req);
        const { fileName, csvBuffer } = DashboardServer.extractUploadedCsv(req, bodyBuffer);
        const text = csvBuffer.toString('utf8');
        if (!text.includes(',') || text.trimStart().startsWith('<')) {
          DashboardServer.sendJson(res, 400, { error: 'Invalid CSV content' });
          return;
        }

        const savedAs = this.screener.dataSource.saveUploadedBhavdata(fileName, csvBuffer);
        const streakDays = Number(url.searchParams.get('streakDays') || 3);
        const data = this.screener.loadFromUploadedCsv(savedAs, text, streakDays);

        DashboardServer.sendJson(res, 200, {
          uploaded: true,
          savedAs,
          fileName: savedAs,
          source: savedAs,
          streakDays: data.streakDays,
          universeTotal: data.universeTotal,
          filteredTotal: data.stocks.length,
          returned: data.stocks.length,
          stocks: data.stocks,
        });
      } catch (err) {
        DashboardServer.sendJson(res, err.status || 400, { error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/refresh') {
      if (!this.isAuthorized(req)) {
        DashboardServer.sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }
      try {
        const streakDays = Number(url.searchParams.get('streakDays') || 3);
        this.screener.dataSource.activeUploadName = null;
        this.screener.cache = null;
        this.screener.diskStore.clearSlice();
        const data = await this.screener.ensureLoaded(true, streakDays);
        DashboardServer.sendJson(res, 200, {
          refreshed: true,
          fileName: data.fileName ?? data.source,
          source: data.source,
          universeTotal: data.universeTotal,
          stocksCount: data.stocks.length,
        });
      } catch (err) {
        DashboardServer.sendJson(res, err.status || 500, { error: err.message || 'Refresh failed' });
      }
      return;
    }

    if (url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(DashboardServer.htmlPage({ mode: 'top', defaultLimit: '10' }));
      return;
    }

    if (url.pathname === '/all') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(DashboardServer.htmlPage({ mode: 'all', defaultLimit: 'all' }));
      return;
    }

    if (url.pathname === '/api/stocks') {
      try {
        const result = await this.screener.query({
          search: url.searchParams.get('search') || '',
          limit: url.searchParams.get('limit') || '10',
          minDelivery: url.searchParams.get('minDelivery') || '0',
          match: url.searchParams.get('match') || 'contains',
          sort: url.searchParams.get('sort') || 'deliveryPct',
          order: url.searchParams.get('order') || 'desc',
          streakDays: url.searchParams.get('streakDays') || '3',
          requireStreak: url.searchParams.get('requireStreak') || 'false',
          requireDelivSma: url.searchParams.get('requireDelivSma') || 'false',
          requireOi3d: url.searchParams.get('requireOi3d') || 'false',
        });
        DashboardServer.sendJson(res, 200, result);
      } catch (err) {
        DashboardServer.sendJson(res, err.status || 500, { error: err.message || 'Query failed' });
      }
      return;
    }

    DashboardServer.sendJson(res, 404, { error: 'Not found' });
  }

  static htmlPage({ mode = 'top', defaultLimit = '10' } = {}) {
    const title = mode === 'all' ? 'All F&O Stocks' : 'NSE F&O Screener';
    return `<!doctype html>
<html><head><meta charset="utf-8"><title>${title}</title>
<style>
  body{font-family:system-ui;margin:24px;background:#0f172a;color:#e2e8f0}
  nav{display:flex;gap:12px;margin-bottom:16px}
  nav a{color:#93c5fd;text-decoration:none;padding:6px 10px;border:1px solid #334155;border-radius:6px}
  nav a.active{background:#1d4ed8;color:#fff;border-color:#1d4ed8}
  .bar{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
  select,input,button{padding:7px 10px;background:#1e293b;color:#fff;border:1px solid #334155;border-radius:6px}
  table{width:100%;border-collapse:collapse;margin-top:14px;background:#1e293b}
  th,td{padding:8px 10px;border-bottom:1px solid #334155;text-align:left}
  th{position:sticky;top:0;background:#0f172a}
  tr.above-sma{background:rgba(22,163,74,.18);border-left:3px solid #22c55e}
  tr.above-deliv-qty{box-shadow:inset 0 -2px 0 #38bdf8}
  #status{margin-left:8px;color:#93c5fd;font-size:0.95rem}
  .meta-table{width:auto;margin-top:10px;margin-bottom:6px;background:#0f172a;border:1px solid #334155}
  .meta-table th,.meta-table td{padding:6px 12px;border-bottom:none;border-right:1px solid #334155;font-size:0.9rem}
  .meta-table th{position:static;color:#94a3b8;font-weight:600}
  .meta-table td:last-child,.meta-table th:last-child{border-right:none}
</style>
</head><body>
  <nav>
    <a href="/" class="${mode === 'top' ? 'active' : ''}">Top / Selector</a>
    <a href="/all" class="${mode === 'all' ? 'active' : ''}">All F&amp;O Data</a>
    <a id="rawJson" href="/api/stocks?limit=all" target="_blank">Raw JSON</a>
  </nav>
  <h2>${title}</h2>
  <div class="bar">
    <input id="search" type="search" placeholder="Search symbol (e.g. TCS, HDFCBANK)" />
    <select id="match">
      <option value="contains" selected>Contains</option>
      <option value="starts">Starts with</option>
    </select>
    <input id="minDelivery" type="number" min="0" max="100" step="5" value="0" style="width:110px" placeholder="Min Deliv %" />
    <input id="streakDays" type="number" min="1" max="60" value="3" style="width:90px" title="N days close > prevClose" />
    <label><input id="requireStreak" type="checkbox" /> N-Day Up</label>
    <label><input id="requireDelivSma" type="checkbox" /> Deliv Qty &gt; SMA20</label>
    <label><input id="requireOi3d" type="checkbox" /> OI 3d Up</label>
    <select id="sort">
      <option value="deliveryPct" selected>Sort: Delivery %</option>
      <option value="sma20">Sort: SMA 20d %</option>
      <option value="delivQty">Sort: Deliv Qty</option>
      <option value="delivSma20">Sort: Deliv SMA 20d</option>
      <option value="symbol">Sort: Symbol</option>
      <option value="close">Sort: Close</option>
      <option value="tradedQty">Sort: Traded Qty</option>
    </select>
    <select id="order">
      <option value="desc" selected>Desc</option>
      <option value="asc">Asc</option>
    </select>
    <select id="limit">
      <option value="10" ${defaultLimit === '10' ? 'selected' : ''}>Top 10</option>
      <option value="25" ${defaultLimit === '25' ? 'selected' : ''}>Top 25</option>
      <option value="50" ${defaultLimit === '50' ? 'selected' : ''}>Top 50</option>
      <option value="all" ${defaultLimit === 'all' ? 'selected' : ''}>All</option>
    </select>
    <input id="adminToken" type="password" placeholder="Admin token (optional)" style="width:170px" />
    <input id="csvFile" type="file" accept=".csv,text/csv" />
    <button id="refresh" type="button">Reload CSV</button>
    <button id="clear" type="button">Reset</button>
    <span id="status"></span>
  </div>
  <table class="meta-table" aria-label="Metadata">
    <thead><tr><th>File</th><th>Source</th><th>Streak</th><th>Showing</th><th>Universe</th></tr></thead>
    <tbody><tr>
      <td id="metaFile">Loading...</td>
      <td id="metaSource">-</td>
      <td id="metaStreak">-</td>
      <td id="metaShowing">-</td>
      <td id="metaUniverse">-</td>
    </tr></tbody>
  </table>
  <table>
    <thead><tr><th>#</th><th>Symbol</th><th>Close</th><th>Prev Close</th><th>Traded Qty</th><th>Delivery %</th><th>SMA 20d %</th><th>Deliv Qty</th><th>Deliv SMA 20d</th><th>Streak</th><th>OI 3d Up</th></tr></thead>
    <tbody id="rows"></tbody>
  </table>
  <script>
    const $ = (id) => document.getElementById(id);
    const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
    const controls = ['search', 'match', 'minDelivery', 'streakDays', 'requireStreak', 'requireDelivSma', 'requireOi3d', 'sort', 'order', 'limit'];

    function authHeaders() {
      const token = $('adminToken').value.trim();
      return token ? { 'x-admin-token': token } : {};
    }

    function buildParams() {
      return new URLSearchParams({
        search: $('search').value,
        match: $('match').value,
        minDelivery: $('minDelivery').value || '0',
        streakDays: $('streakDays').value || '3',
        requireStreak: String($('requireStreak').checked),
        requireDelivSma: String($('requireDelivSma').checked),
        requireOi3d: String($('requireOi3d').checked),
        sort: $('sort').value,
        order: $('order').value,
        limit: $('limit').value,
      });
    }

    function renderTable(data) {
      $('metaFile').textContent = data.fileName || data.source || 'none';
      $('metaSource').textContent = data.source || 'none';
      $('metaStreak').textContent = data.streakDays + 'd';
      $('metaShowing').textContent = data.returned + ' of ' + data.filteredTotal;
      $('metaUniverse').textContent = String(data.universeTotal);

      $('rows').innerHTML = (data.stocks || []).map((s, i) => {
        const rowCls = [
          s.aboveSma20 ? 'above-sma' : '',
          s.aboveDelivSma20 ? 'above-deliv-qty' : '',
        ].filter(Boolean).join(' ');
        return '<tr class="' + rowCls + '">' +
          '<td>' + (i + 1) + '</td><td><b>' + esc(s.symbol) + '</b></td>' +
          '<td>' + (s.close ?? '-') + '</td><td>' + (s.prevClose ?? '-') + '</td>' +
          '<td>' + (s.tradedQty ? s.tradedQty.toLocaleString('en-IN') : '-') + '</td>' +
          '<td><b>' + (s.deliveryPct ?? '-') + '%</b></td>' +
          '<td>' + (s.sma20 ?? '-') + '%</td>' +
          '<td>' + (s.delivQty ? s.delivQty.toLocaleString('en-IN') : '-') + '</td>' +
          '<td>' + (s.delivSma20 ? s.delivSma20.toLocaleString('en-IN') : '-') + '</td>' +
          '<td>' + (s.higherCloseStreak ? 'YES' : 'no') + '</td>' +
          '<td>' + (s.futuresOiUp3d ? 'YES' : 'no') + '</td></tr>';
      }).join('');
    }

    async function load() {
      const qs = buildParams();
      qs.set('_t', String(Date.now()));
      $('rawJson').href = '/api/stocks?' + buildParams().toString();
      const res = await fetch('/api/stocks?' + qs.toString(), { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok) {
        $('metaFile').textContent = 'Error: ' + (data.error || res.status);
        return;
      }
      renderTable(data);
    }

    async function uploadAndRender(file) {
      if (!file) return;
      $('status').textContent = 'Parsing ' + file.name + '...';
      const form = new FormData();
      form.append('file', file, file.name);
      const res = await fetch('/api/upload-csv?streakDays=' + encodeURIComponent($('streakDays').value || '3'), {
        method: 'POST',
        headers: authHeaders(),
        body: form,
        cache: 'no-store',
      });
      const out = await res.json();
      if (!res.ok) {
        $('status').textContent = 'Upload failed: ' + (out.error || res.status);
        return;
      }
      $('status').textContent = 'Rendered ' + out.fileName + ' (' + out.returned + ' rows)';
      renderTable(out);
      $('csvFile').value = '';
    }

    controls.forEach((id) => $(id).addEventListener('input', load));
    controls.forEach((id) => $(id).addEventListener('change', load));
    $('csvFile').addEventListener('change', async () => {
      const file = $('csvFile').files?.[0];
      if (file) await uploadAndRender(file);
    });
    $('refresh').addEventListener('click', async () => {
      $('status').textContent = 'Reloading...';
      const res = await fetch('/api/refresh?streakDays=' + encodeURIComponent($('streakDays').value || '3'), {
        method: 'POST',
        headers: authHeaders(),
        cache: 'no-store',
      });
      const out = await res.json();
      if (!res.ok) {
        $('status').textContent = 'Refresh failed: ' + (out.error || res.status);
        return;
      }
      $('status').textContent = 'Reloaded (' + out.stocksCount + ' rows)';
      await load();
    });
    $('clear').addEventListener('click', () => {
      $('search').value = '';
      $('match').value = 'contains';
      $('minDelivery').value = '0';
      $('streakDays').value = '3';
      $('requireStreak').checked = false;
      $('requireDelivSma').checked = false;
      $('requireOi3d').checked = false;
      $('sort').value = 'deliveryPct';
      $('order').value = 'desc';
      $('limit').value = '${defaultLimit}';
      $('status').textContent = '';
      load();
    });
    load();
  </script>
</body></html>`;
  }

  start() {
    this.server.listen(this.port, () => {
      console.log(`Dashboard running at http://localhost:${this.port}`);
      console.log(`All F&O view: http://localhost:${this.port}/all`);
    });
  }
}

const port = Number(process.env.PORT) || 3000;
const dataSource = new NseDataSource();
const diskStore = new DiskSliceStore();
const screener = new StockScreener(dataSource, diskStore);
const app = new DashboardServer(screener, port);
app.start();