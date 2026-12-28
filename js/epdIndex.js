// Client for sharded public EPD index hosted in data/epd/ (built by GitHub Actions / scripts/fetch_epd.py)
import { normalizeFacility } from "./config.js";
import { normalizeId, toFloat, round2 } from "./parser.js";

const INDEX_BASE = "data/epd";

export class EpdPublicIndex {
  constructor() {
    this.meta = null;
    this.shardCache = new Map();
    this.chitShardCache = new Map();
    this.pgvwMeta = null;
    this.pgvwByPrefix = new Map(); // 2-char prefix -> Array<[plate, weight]>
    this.pgvwMatchCache = new Map(); // raw vehicle_no -> { min, max, plates }
  }

  async loadPgvw() {
    try {
      const res = await fetch(`${INDEX_BASE}/pgvw.json?t=${Date.now()}`);
      if (!res.ok) return null;
      const data = await res.json();
      const vehicles = data?.vehicles || {};
      this.pgvwMeta = {
        updated_at: data.updated_at,
        source_file: data.source_file,
        total_vehicles: data.total_vehicles || Object.keys(vehicles).length,
      };
      this.pgvwByPrefix.clear();
      this.pgvwMatchCache.clear();
      for (const [plate, wgt] of Object.entries(vehicles)) {
        const key = plate.slice(0, 2);
        if (!this.pgvwByPrefix.has(key)) this.pgvwByPrefix.set(key, []);
        this.pgvwByPrefix.get(key).push([plate, Number(wgt)]);
      }
      return this.pgvwMeta;
    } catch (_) {
      return null;
    }
  }

  /**
   * Match a (possibly masked, e.g. SG7*45) vehicle plate against Transport Dept PGVW list
   */
  lookupVehiclePgvw(vehicleNo) {
    if (!this.pgvwMeta) return null;
    const raw = String(vehicleNo || "").trim().toUpperCase();
    if (!raw) return null;
    if (this.pgvwMatchCache.has(raw)) return this.pgvwMatchCache.get(raw);

    const prefix = raw.slice(0, 2);
    const candidates = this.pgvwByPrefix.get(prefix) || [];
    let matched = [];

    if (raw.includes("*")) {
      const escaped = raw.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".");
      const re = new RegExp(`^${escaped}$`);
      matched = candidates.filter(([p]) => re.test(p));
    } else {
      matched = candidates.filter(([p]) => p === raw);
    }

    if (!matched.length) {
      this.pgvwMatchCache.set(raw, null);
      return null;
    }

    const weights = matched.map(([, w]) => w);
    const info = {
      min: Math.min(...weights),
      max: Math.max(...weights),
      plates: matched.map(([p]) => p),
    };
    this.pgvwMatchCache.set(raw, info);
    return info;
  }

  /**
   * Counter-check whether Weight-in (t) exceeds the vehicle's Permitted Gross Vehicle Weight (PGVW)
   */
  checkOverweight(vehicleNo, weightIn) {
    const w = toFloat(weightIn);
    const info = this.lookupVehiclePgvw(vehicleNo);
    if (!info || w <= 0) {
      return { status: "unknown", pgvwMin: null, pgvwMax: null, excess: 0, plates: [] };
    }
    if (w > info.max + 0.001) {
      return {
        status: "overweight",
        pgvwMin: info.min,
        pgvwMax: info.max,
        excess: round2(w - info.max),
        plates: info.plates,
      };
    }
    if (info.min !== info.max && w > info.min + 0.001) {
      return {
        status: "possible",
        pgvwMin: info.min,
        pgvwMax: info.max,
        excess: round2(w - info.min),
        plates: info.plates,
      };
    }
    return {
      status: "ok",
      pgvwMin: info.min,
      pgvwMax: info.max,
      excess: 0,
      plates: info.plates,
    };
  }

  async loadMeta() {
    try {
      const res = await fetch(`${INDEX_BASE}/meta.json?t=${Date.now()}`);
      if (!res.ok) return null;
      this.meta = await res.json();
      return this.meta;
    } catch (_) {
      return null;
    }
  }

  getShardKey(accountId) {
    const clean = normalizeId(accountId);
    const len = this.meta?.shard_prefix_len || 5;
    return clean.length >= len ? clean.slice(0, len) : clean;
  }

  async _fetchShard(shardKey) {
    if (this.shardCache.has(shardKey)) {
      return this.shardCache.get(shardKey);
    }
    const res = await fetch(`${INDEX_BASE}/${encodeURIComponent(shardKey)}.json`);
    if (res.status === 404) {
      this.shardCache.set(shardKey, {});
      return {};
    }
    if (!res.ok) {
      throw new Error(`無法讀取 EPD 索引分片 ${shardKey}.json (HTTP ${res.status})`);
    }
    const data = await res.json();
    this.shardCache.set(shardKey, data || {});
    return data || {};
  }

  _expandRow(accountId, row) {
    // compact_row: [facility, date, vehicle_no, chit_no, time_in, time_out, depth, w_in, w_out, net_w]
    const rawFac = String(row[0] || "").trim();
    return {
      account_id: accountId,
      facility: normalizeFacility(rawFac),
      raw_facility: rawFac,
      date: String(row[1] || ""),
      vehicle_no: String(row[2] || ""),
      chit_no: normalizeId(row[3]),
      time_in: String(row[4] || ""),
      time_out: String(row[5] || ""),
      waste_depth: toFloat(row[6]),
      weight_in: toFloat(row[7]),
      weight_out: toFloat(row[8]),
      net_weight: round2(toFloat(row[9])),
      source_file: "EPD_Auto_Index",
    };
  }

  async lookupAccount(accountId) {
    const acc = normalizeId(accountId);
    if (!acc) return [];
    const shardKey = this.getShardKey(acc);
    const shard = await this._fetchShard(shardKey);
    const rows = shard[acc] || [];
    return rows.map((r) => this._expandRow(acc, r));
  }

  async _fetchChitShard(chitPrefix) {
    if (this.chitShardCache.has(chitPrefix)) {
      return this.chitShardCache.get(chitPrefix);
    }
    const res = await fetch(`${INDEX_BASE}/chits/${encodeURIComponent(chitPrefix)}.json`);
    if (res.status === 404) {
      this.chitShardCache.set(chitPrefix, {});
      return {};
    }
    if (!res.ok) {
      throw new Error(`無法讀取票號索引分片 chits/${chitPrefix}.json (HTTP ${res.status})`);
    }
    const data = await res.json();
    this.chitShardCache.set(chitPrefix, data || {});
    return data || {};
  }

  /**
   * Look up ANY list of chit numbers across the entire Hong Kong EPD index (all accounts).
   * Returns Map<chit_no, record>
   */
  async lookupChitsAcrossAll(chitNumbers) {
    const cleanChits = Array.from(new Set(chitNumbers.map(normalizeId).filter(Boolean)));
    const result = new Map();
    if (!cleanChits.length) return result;

    if (!this.meta) await this.loadMeta();
    const cLen = this.meta?.chit_prefix_len || 4;

    // 1. Fetch reverse chit_no -> account_id shards in parallel
    const cPrefixes = Array.from(
      new Set(cleanChits.map((c) => (c.length >= cLen ? c.slice(0, cLen) : c)))
    );
    await Promise.all(cPrefixes.map((p) => this._fetchChitShard(p)));

    // 2. Collect matched account IDs
    const chitToAcc = new Map();
    const accSet = new Set();
    for (const c of cleanChits) {
      const p = c.length >= cLen ? c.slice(0, cLen) : c;
      const acc = (this.chitShardCache.get(p) || {})[c];
      if (acc) {
        chitToAcc.set(c, acc);
        accSet.add(acc);
      }
    }

    if (accSet.size === 0) return result;

    // 3. Fetch only the needed account shards in parallel
    const shardKeys = Array.from(new Set(Array.from(accSet).map((a) => this.getShardKey(a))));
    await Promise.all(shardKeys.map((k) => this._fetchShard(k)));

    // 4. Extract full record for each matched chit
    for (const [chit, acc] of chitToAcc.entries()) {
      const shard = this.shardCache.get(this.getShardKey(acc)) || {};
      const rows = shard[acc] || [];
      const foundRow = rows.find((r) => normalizeId(r[3]) === chit);
      if (foundRow) {
        result.set(chit, this._expandRow(acc, foundRow));
      }
    }
    return result;
  }

  async lookupAccounts(accountIds) {
    const uniqueAccs = Array.from(new Set(accountIds.map(normalizeId).filter(Boolean)));
    const shardKeys = Array.from(new Set(uniqueAccs.map((a) => this.getShardKey(a))));
    await Promise.all(shardKeys.map((k) => this._fetchShard(k)));

    const all = [];
    for (const acc of uniqueAccs) {
      const shard = this.shardCache.get(this.getShardKey(acc)) || {};
      const rows = shard[acc] || [];
      for (const r of rows) {
        all.push(this._expandRow(acc, r));
      }
    }
    return all;
  }
}
