// Client for sharded public EPD index hosted in data/epd/ (built by GitHub Actions / scripts/fetch_epd.py)
import { normalizeFacility } from "./config.js";
import { normalizeId, toFloat, round2 } from "./parser.js";

const INDEX_BASE = "data/epd";

export class EpdPublicIndex {
  constructor() {
    this.meta = null;
    this.shardCache = new Map();
    this.chitShardCache = new Map();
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
