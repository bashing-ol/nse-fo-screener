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
  constructor(rootDir = process.cwd()) {
    this.rootDir = rootDir;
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

  loadLocalBhavdata() {
    const files = fs
      .readdirSync(this.rootDir)
      .filter((f) => /^sec_bhavdata_full_.*\.csv$/i.test(f))
      .sort();

    if (!files.length) return null;
    const latest = files[files.length - 1];
    const text = fs.readFileSync(path.join(this.rootDir, latest), 'utf8');
    return { source: latest, rows: CsvParser.parseObjects(text) };
  }

  static formatDate(date) {
    const dd = String(date.getDate()).padStart(2, '0');
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    return `${dd}${mm}${date.getFullYear()}`;
  }

  static sanitizeBhavdataFilename(rawName) {
    const base = path.basename(String(rawName || '').trim());
    if (/^sec_bhavdata_full_[A-Za-z0-9_-]+\.csv$/i.test(base)) {
      return base;
    }
    const stamp = NseDataSource.formatDate(new Date());
    return `sec_bhavdata_full_${stamp}.csv`;
  }

  saveUploadedBhavdata(rawName, csvBuffer) {
    const fileName = NseDataSource.sanitizeBhavdataFilename(rawName);
    const dest = path.join(this.rootDir, fileName);
    const tmp = `${dest}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, csvBuffer);
    fs.renameSync(tmp, dest);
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
        const res = await fetch(url, { headers });
        if (!res.ok) continue;

        const text = await res.text();
        if (text.trimStart().startsWith('<')) continue;

        const rows = CsvParser.parseObjects(text);
        if (rows.length > 0) {
          return { source: `sec_bhavdata_full_${stamp}.csv`, rows };
        }
      } catch {
        // Try previous calendar day
      }
    }
    return null;
  }

  async loadBhavdata() {
    return this.loadLocalBhavdata() || (await this.fetchRemoteBhavdata());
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

  static normalizeRows(rows, fnoSet) {
    const stocks = [];

    for (const r of rows) {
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

      stocks.push({
        symbol,
        close: Number.isFinite(close) ? close : null,
        prevClose: Number.isFinite(prevClose) ? prevClose : null,
        tradedQty: Number.isFinite(tradedQty) ? tradedQty : null,
        delivQty: Number.isFinite(delivQty) ? delivQty : null,
        deliveryPct: Number.isFinite(deliveryPct) ? Number(deliveryPct.toFixed(2)) : null,
      });
    }

    return stocks.sort((a, b) => (b.deliveryPct ?? -Infinity) - (a.deliveryPct ?? -Infinity));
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

  async ensureLoaded(forceRefresh = false) {
    if (!forceRefresh && this.cache) return this.cache;

    if (!forceRefresh) {
      const diskUniverse = this.diskStore.loadUniverse();
      if (diskUniverse) {
        this.cache = diskUniverse;
        return this.cache;
      }
    }

    const fnoSet = this.dataSource.loadFnoUniverse();
    const dataset = await this.dataSource.loadBhavdata();

    this.cache = dataset
      ? {
          source: dataset.source,
          universeTotal: fnoSet.size,
          stocks: StockScreener.normalizeRows(dataset.rows, fnoSet),
        }
      : { source: null, universeTotal: fnoSet.size, stocks: [] };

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
  }) {
    const data = await this.ensureLoaded();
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
      'deliveryPct',
    ]);
    const sortKey = allowedSorts.has(sort) ? sort : 'deliveryPct';

    const signature = `${data.source}|${q}|${match}|${minDeliv}|${limitLower}`;

    let list;
    let filteredTotal;

    if (limitLower !== 'all') {
      let diskSlice = this.diskStore.loadSlice();

      if (!diskSlice || diskSlice.signature !== signature) {
        const filtered = data.stocks.filter((s) => {
          if ((s.deliveryPct ?? -Infinity) < minDeliv) return false;
          if (!q) return true;
          return match === 'starts' ? s.symbol.startsWith(q) : s.symbol.includes(q);
        });

        const topN = Math.max(1, Number(limit) || 10);
        const topStocks = [...filtered]
          .sort(StockScreener.compareStocks('deliveryPct', -1))
          .slice(0, topN);

        this.diskStore.saveSlice(
          { source: data.source, signature, filteredTotal: filtered.length },
          topStocks
        );
        diskSlice = { source: data.source, filteredTotal: filtered.length, stocks: topStocks };
      }

      filteredTotal = diskSlice.filteredTotal;
      list = [...diskSlice.stocks].sort(StockScreener.compareStocks(sortKey, dir));
    } else {
      const filtered = data.stocks.filter((s) => {
        if ((s.deliveryPct ?? -Infinity) < minDeliv) return false;
        if (!q) return true;
        return match === 'starts' ? s.symbol.startsWith(q) : s.symbol.includes(q);
      });

      filteredTotal = filtered.length;
      list = [...filtered].sort(StockScreener.compareStocks(sortKey, dir));
    }

    return {
      source: data.source,
      universeTotal: data.universeTotal,
      filteredTotal,
      returned: list.length,
      stocks: list,
    };
  }
}

class DashboardServer {
  constructor(screener, port = 3000) {
    this.screener = screener;
    this.port = port;
    this.server = http.createServer((req, res) => this.handleRequest(req, res));
  }

  static sendJson(res, status, payload) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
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

    const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
    if (!boundaryMatch) {
      return { fileName: headerName, csvBuffer: bodyBuffer };
    }

    const boundary = boundaryMatch[1] || boundaryMatch[2];
    const raw = bodyBuffer.toString('latin1');
    const marker = `--${boundary}`;
    const parts = raw.split(marker).slice(1, -1);

    for (const part of parts) {
      const splitIdx = part.indexOf('\r\n\r\n');
      if (splitIdx === -1) continue;
      const headersText = part.slice(0, splitIdx);
      let payload = part.slice(splitIdx + 4);
      if (payload.endsWith('\r\n')) payload = payload.slice(0, -2);

      const nameMatch = headersText.match(/filename="([^"]+)"/i);
      if (nameMatch || /name="file"/i.test(headersText)) {
        return {
          fileName: (nameMatch && nameMatch[1]) || headerName,
          csvBuffer: Buffer.from(payload, 'latin1'),
        };
      }
    }

    throw Object.assign(new Error('No CSV file part found'), { status: 400 });
  }

  async handleRequest(req, res) {
    const url = new URL(req.url || '/', `http://localhost:${this.port}`);

    if (req.method === 'POST' && url.pathname === '/api/upload-csv') {
      try {
        const bodyBuffer = await DashboardServer.readBodyLimited(req);
        const { fileName, csvBuffer } = DashboardServer.extractUploadedCsv(req, bodyBuffer);

        const text = csvBuffer.toString('utf8');
        if (!text.includes(',') || text.trimStart().startsWith('<')) {
          DashboardServer.sendJson(res, 400, { error: 'Invalid CSV content' });
          return;
        }

        const savedAs = this.screener.dataSource.saveUploadedBhavdata(fileName, csvBuffer);
        const data = await this.screener.ensureLoaded(true);

        DashboardServer.sendJson(res, 200, {
          uploaded: true,
          savedAs,
          source: data.source,
          universeTotal: data.universeTotal,
        });
      } catch (err) {
        DashboardServer.sendJson(res, err.status || 400, { error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/refresh') {
      const data = await this.screener.ensureLoaded(true);
      DashboardServer.sendJson(res, 200, {
        refreshed: true,
        source: data.source,
        universeTotal: data.universeTotal,
      });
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
      const result = await this.screener.query({
        search: url.searchParams.get('search') || '',
        limit: url.searchParams.get('limit') || '10',
        minDelivery: url.searchParams.get('minDelivery') || '0',
        match: url.searchParams.get('match') || 'contains',
        sort: url.searchParams.get('sort') || 'deliveryPct',
        order: url.searchParams.get('order') || 'desc',
      });
      DashboardServer.sendJson(res, 200, result);
      return;
    }

    DashboardServer.sendJson(res, 404, { error: 'Not found' });
  }

  static htmlPage({ mode = 'top', defaultLimit = '10' } = {}) {
    const title = mode === 'all' ? 'All F&O Stocks — Delivery %' : 'NSE F&O Screener';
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
    <select id="sort">
      <option value="deliveryPct" selected>Sort: Delivery %</option>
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
    <input id="csvFile" type="file" accept=".csv,text/csv" />
    <button id="uploadCsv" type="button">Upload CSV</button>
    <button id="refresh" type="button">Reload CSV</button>
    <button id="clear" type="button">Reset</button>
  </div>
  <p id="meta">Loading...</p>
  <table>
    <thead><tr><th>#</th><th>Symbol</th><th>Close</th><th>Prev Close</th><th>Traded Qty</th><th>Delivery %</th></tr></thead>
    <tbody id="rows"></tbody>
  </table>
  <script>
    const $ = (id) => document.getElementById(id);
    const controls = ['search', 'match', 'minDelivery', 'sort', 'order', 'limit'];

    function buildParams() {
      return new URLSearchParams({
        search: $('search').value,
        match: $('match').value,
        minDelivery: $('minDelivery').value || '0',
        sort: $('sort').value,
        order: $('order').value,
        limit: $('limit').value,
      });
    }

    async function load() {
      const qs = buildParams();
      $('rawJson').href = '/api/stocks?' + qs.toString();
      const res = await fetch('/api/stocks?' + qs.toString());
      const data = await res.json();
      $('meta').textContent =
        'Source: ' + (data.source || 'none') +
        ' | Showing ' + data.returned + ' of ' + data.filteredTotal +
        ' (Universe: ' + data.universeTotal + ')';
      $('rows').innerHTML = (data.stocks || []).map((s, i) =>
        '<tr><td>' + (i + 1) + '</td><td><b>' + s.symbol + '</b></td>' +
        '<td>' + (s.close ?? '-') + '</td><td>' + (s.prevClose ?? '-') + '</td>' +
        '<td>' + (s.tradedQty ? s.tradedQty.toLocaleString('en-IN') : '-') + '</td>' +
        '<td><b>' + (s.deliveryPct ?? '-') + '%</b></td></tr>'
      ).join('');
    }

    controls.forEach((id) => $(id).addEventListener('input', load));
    controls.forEach((id) => $(id).addEventListener('change', load));
    $('uploadCsv').addEventListener('click', async () => {
      const file = $('csvFile').files?.[0];
      if (!file) return;
      const form = new FormData();
      form.append('file', file, file.name);
      const res = await fetch('/api/upload-csv', { method: 'POST', body: form });
      const out = await res.json();
      if (!res.ok) {
        $('meta').textContent = 'Upload failed: ' + (out.error || res.status);
        return;
      }
      await load();
    });
    $('refresh').addEventListener('click', async () => {
      await fetch('/api/refresh', { method: 'POST' });
      load();
    });
    $('clear').addEventListener('click', () => {
      $('search').value = '';
      $('match').value = 'contains';
      $('minDelivery').value = '0';
      $('sort').value = 'deliveryPct';
      $('order').value = 'desc';
      $('limit').value = '${defaultLimit}';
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

const dataSource = new NseDataSource();
const diskStore = new DiskSliceStore();
const screener = new StockScreener(dataSource, diskStore);
const app = new DashboardServer(screener, 3000);
app.start();