// EPD Chits Web App — Main Application Controller
import {
  APP_CONFIG,
  I18N,
  getFacilityCategory,
  getFacilityGroup,
  normalizeFacility,
} from "./config.js";
import { GoogleDriveStorage } from "./drive.js";
import { EpdPublicIndex } from "./epdIndex.js";
import {
  parseEpdWorkbook,
  parseSiteWasteFlowWorkbook,
  computeMonthlySummary,
  buildWasteFlowWorkbook,
  triggerDownload,
  round2,
  toFloat,
  normalizeId,
} from "./parser.js";

const PAGE_SIZE = 50;

class EPDChitsApp {
  constructor() {
    this.lang = localStorage.getItem(APP_CONFIG.STORAGE_KEYS.LANG) || "zh-HK";
    this.selectedAccount = "ALL";
    this.currentPage = 1;
    this.tempLookup = null; // { filename, records: [...], isPublicIndex?: boolean, accountId?: string }
    this.db = this.loadLocalDb();
    this.epdIndex = new EpdPublicIndex();

    this.drive = new GoogleDriveStorage({
      onStatusChange: (status) => this.updateDriveStatusUI(status),
      onLog: (msg) => this.log(msg),
    });

    this.bindEvents();
    this.applyLanguage();
    this.populateAccountSelectors();
    this.renderAccountsEditor();
    this.loadClientIdInput();
    this.renderAll();
    this.initEpdIndexMeta();
    this.loadRawArchiveList();
    this.log("系統已啟動。支援一鍵同步全港 EPD 資料庫、直接輸入任何帳戶查詢，以及 Google Drive 雲端同步。");
  }

  async loadRawArchiveList() {
    const tbody = document.getElementById("rawArchiveTableBody");
    const badge = document.getElementById("rawArchiveCountBadge");
    if (!tbody) return;
    try {
      const res = await fetch(`data/epd/raw_archive.json?t=${Date.now()}`);
      if (!res.ok) {
        tbody.innerHTML =
          '<tr><td colspan="4" class="empty-hint">尚未有封存檔案。請於 GitHub Actions 執行一次「Auto-Update EPD Public Records」後即會自動列出所有可下載的 EPD 原始檔。</td></tr>';
        return;
      }
      const data = await res.json();
      const files = Array.isArray(data?.files) ? data.files : [];
      if (badge) badge.textContent = `${files.length} files`;
      if (!files.length) {
        tbody.innerHTML =
          '<tr><td colspan="4" class="empty-hint">目前封存庫內沒有檔案。</td></tr>';
        return;
      }
      tbody.innerHTML = files
        .map((f) => {
          const mb = (Number(f.size || 0) / (1024 * 1024)).toFixed(2);
          const dt = f.updated_at ? new Date(f.updated_at).toLocaleString() : "—";
          return `
            <tr>
              <td class="mono"><strong>${this.escapeHtml(f.name)}</strong></td>
              <td class="num">${mb} MB</td>
              <td class="mono">${this.escapeHtml(dt)}</td>
              <td>
                <a href="${this.escapeHtml(f.url)}" target="_blank" rel="noopener noreferrer" class="btn btn-primary btn-sm">⬇ 下載原始檔</a>
              </td>
            </tr>
          `;
        })
        .join("");
    } catch (_) {
      tbody.innerHTML =
        '<tr><td colspan="4" class="empty-hint">無法讀取封存清單（請確認已完成 GitHub Actions 抓取）。</td></tr>';
    }
  }

  async initEpdIndexMeta() {
    const [meta, pgvwMeta] = await Promise.all([
      this.epdIndex.loadMeta(),
      this.epdIndex.loadPgvw(),
    ]);
    const badge = document.getElementById("epdIndexMetaBadge");
    if (meta && badge) {
      badge.classList.remove("hidden");
      const pgvwText = pgvwMeta
        ? ` · 許可總重 ${Number(pgvwMeta.total_vehicles || 0).toLocaleString()} 車`
        : "";
      badge.textContent = `EPD 全港資料庫：${meta.date_min || ""} ~ ${meta.date_max || ""}（${Number(
        meta.total_accounts || 0
      ).toLocaleString()} 個帳戶 / ${Number(meta.total_records || 0).toLocaleString()} 筆${pgvwText}）`;
      this.log(
        `🌐 已載入 EPD 全港資料庫索引（${meta.date_min} ~ ${meta.date_max}，共 ${meta.total_accounts.toLocaleString()} 個帳戶）。`
      );
    }
    if (pgvwMeta) {
      this.log(
        `🚚 已載入運輸署許可車輛總重表（${pgvwMeta.source_file || "pgvw.json"}，共 ${pgvwMeta.total_vehicles.toLocaleString()} 部車輛），已啟用自動超重核對。`
      );
      this.renderRecordsTable();
    }
  }

  // ===================== State & Persistence =====================
  createEmptyDb() {
    return {
      version: 1,
      updated_at: null,
      accounts: APP_CONFIG.DEFAULT_ACCOUNTS.map((a) => ({
        ...a,
        baseline: { ...a.baseline },
      })),
      records: {},
      period_new_keys: [],
    };
  }

  loadLocalDb() {
    try {
      const raw = localStorage.getItem(APP_CONFIG.STORAGE_KEYS.DB);
      if (!raw) return this.createEmptyDb();
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return this.createEmptyDb();
      if (!Array.isArray(parsed.accounts) || parsed.accounts.length === 0) {
        parsed.accounts = APP_CONFIG.DEFAULT_ACCOUNTS.map((a) => ({
          ...a,
          baseline: { ...a.baseline },
        }));
      }
      if (!parsed.records || typeof parsed.records !== "object") parsed.records = {};
      if (!Array.isArray(parsed.period_new_keys)) parsed.period_new_keys = [];
      return parsed;
    } catch (_) {
      return this.createEmptyDb();
    }
  }

  async persistDb({ syncDrive = true } = {}) {
    this.db.updated_at = new Date().toISOString();
    try {
      localStorage.setItem(APP_CONFIG.STORAGE_KEYS.DB, JSON.stringify(this.db));
    } catch (e) {
      this.log(`⚠️ 本地儲存空間不足（${e.message}），建議登入 Google Drive 儲存。`);
    }

    if (syncDrive && this.drive.isSignedIn()) {
      try {
        await this.drive.saveDatabase(this.db);
        this.log("☁️ 已自動同步紀錄至 Google Drive (EPD_Chits_Records/epd_chits_db.json)。");
      } catch (err) {
        this.log(`❌ Google Drive 同步失敗：${err.message}`);
        this.toast(err.message, "error");
      }
    }
  }

  recordKey(accountId, chitNo) {
    return `${normalizeId(accountId)}__${normalizeId(chitNo)}`;
  }

  getFilteredRecords({ accountId = this.selectedAccount } = {}) {
    const all = Object.values(this.db.records);
    if (accountId === "ALL") return all;
    return all.filter((r) => r.account_id === accountId);
  }

  computeSummaryStats(accountId = this.selectedAccount) {
    const records = this.getFilteredRecords({ accountId });
    const periodSet = new Set(this.db.period_new_keys || []);

    let recLandTrucks = 0;
    let recLandTonne = 0;
    let recFbTrucks = 0;
    let recFbTonne = 0;
    let recSfTrucks = 0;
    let recSfTonne = 0;

    let periodLandTrucks = 0;
    let periodLandTonne = 0;
    let periodPubTrucks = 0;
    let periodPubTonne = 0;

    for (const r of records) {
      const cat = getFacilityCategory(r.facility);
      const grp = getFacilityGroup(r.facility);
      const w = toFloat(r.net_weight);
      const isNew = periodSet.has(this.recordKey(r.account_id, r.chit_no));

      if (cat === "landfill") {
        recLandTrucks++;
        recLandTonne += w;
      } else if (cat === "fill_bank") {
        recFbTrucks++;
        recFbTonne += w;
      } else if (cat === "sorting_facility") {
        recSfTrucks++;
        recSfTonne += w;
      }

      if (isNew) {
        if (grp === "landfill") {
          periodLandTrucks++;
          periodLandTonne += w;
        } else if (grp === "public_fill") {
          periodPubTrucks++;
          periodPubTonne += w;
        }
      }
    }

    // Add optional baseline offsets
    const relevantAccounts =
      accountId === "ALL"
        ? this.db.accounts
        : this.db.accounts.filter((a) => a.account_id === accountId);

    let baseLandTrucks = 0;
    let baseLandTonne = 0;
    let basePubTrucks = 0;
    let basePubTonne = 0;
    for (const acc of relevantAccounts) {
      const b = acc.baseline || {};
      baseLandTrucks += Math.round(toFloat(b.land_trucks));
      baseLandTonne += toFloat(b.land_tonne);
      basePubTrucks += Math.round(toFloat(b.pub_trucks));
      basePubTonne += toFloat(b.pub_tonne);
    }

    const fbCost = round2(recFbTonne * APP_CONFIG.CHARGES_HKD_PER_TONNE.fill_bank);
    const sfCost = round2(recSfTonne * APP_CONFIG.CHARGES_HKD_PER_TONNE.sorting_facility);
    const lfCost = round2(recLandTonne * APP_CONFIG.CHARGES_HKD_PER_TONNE.landfill);

    return {
      total_chits: records.length,
      period_land_trucks: periodLandTrucks,
      period_land_tonne: round2(periodLandTonne),
      period_pub_trucks: periodPubTrucks,
      period_pub_tonne: round2(periodPubTonne),
      acc_land_trucks: baseLandTrucks + recLandTrucks,
      acc_land_tonne: round2(baseLandTonne + recLandTonne),
      acc_pub_trucks: basePubTrucks + recFbTrucks + recSfTrucks,
      acc_pub_tonne: round2(basePubTonne + recFbTonne + recSfTonne),
      fb_tonne: round2(recFbTonne),
      sf_tonne: round2(recSfTonne),
      fb_cost: fbCost,
      sf_cost: sfCost,
      lf_cost: lfCost,
      total_cost: round2(fbCost + sfCost + lfCost),
    };
  }

  // ===================== UI Event Binding =====================
  bindEvents() {
    // Tabs
    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const target = btn.dataset.tab;
        document.querySelectorAll(".tab-btn").forEach((b) => {
          b.classList.toggle("active", b === btn);
          b.setAttribute("aria-selected", b === btn ? "true" : "false");
        });
        document.querySelectorAll(".tab-panel").forEach((p) => {
          p.classList.toggle("active", p.id === `tab-${target}`);
        });
      });
    });

    // Language toggle
    document.getElementById("btnLangToggle").addEventListener("click", () => {
      this.lang = this.lang === "zh-HK" ? "en" : "zh-HK";
      localStorage.setItem(APP_CONFIG.STORAGE_KEYS.LANG, this.lang);
      this.applyLanguage();
      this.populateAccountSelectors();
      this.renderAll();
    });

    // Global Account Filter & Quick Manage Accounts shortcut
    document.getElementById("globalAccountSelect").addEventListener("change", (e) => {
      this.selectedAccount = e.target.value;
      this.currentPage = 1;
      this.renderAll();
    });
    document.getElementById("btnManageAccountsShortcut").addEventListener("click", () => {
      document.querySelector('.tab-btn[data-tab="settings"]').click();
      document.getElementById("accountsEditorList")?.scrollIntoView({ behavior: "smooth", block: "center" });
    });

    // Google Drive Header & Auth Gate Actions
    document.getElementById("btnGateSignIn")?.addEventListener("click", () => this.handleSignIn());
    document.getElementById("btnHeaderSignIn").addEventListener("click", () => this.handleSignIn());
    document.getElementById("btnHeaderSignOut").addEventListener("click", () => {
      this.drive.signOut();
      this.lockAppGate();
      this.toast("已登出 Google Drive。");
    });
    document.getElementById("btnHeaderSync").addEventListener("click", () => this.handleManualSync());

    // Dashboard Export & Auto-Sync Buttons
    document.getElementById("btnAutoSyncEpd").addEventListener("click", () => this.handleAutoSyncFromEpdIndex());
    document.getElementById("btnExportExcel").addEventListener("click", () => this.handleExportExcel(false));
    document.getElementById("btnBackupExcelDrive").addEventListener("click", () => this.handleExportExcel(true));
    document.getElementById("btnCopySummaryTable").addEventListener("click", () => this.handleCopySummaryTable());

    // EPD Dropzone
    const epdZone = document.getElementById("epdDropzone");
    const epdInput = document.getElementById("epdFileInput");
    epdZone.addEventListener("click", () => epdInput.click());
    epdZone.addEventListener("dragover", (e) => {
      e.preventDefault();
      epdZone.classList.add("dragover");
    });
    epdZone.addEventListener("dragleave", () => epdZone.classList.remove("dragover"));
    epdZone.addEventListener("drop", (e) => {
      e.preventDefault();
      epdZone.classList.remove("dragover");
      if (e.dataTransfer.files?.length) this.handleEpdFilesUpload(e.dataTransfer.files);
    });
    epdInput.addEventListener("change", (e) => {
      if (e.target.files?.length) this.handleEpdFilesUpload(e.target.files);
      e.target.value = "";
    });

    // Site Waste Flow Table Import Dropzone
    const siteZone = document.getElementById("siteDropzone");
    const siteInput = document.getElementById("siteFileInput");
    siteZone.addEventListener("click", () => siteInput.click());
    siteZone.addEventListener("dragover", (e) => {
      e.preventDefault();
      siteZone.classList.add("dragover");
    });
    siteZone.addEventListener("dragleave", () => siteZone.classList.remove("dragover"));
    siteZone.addEventListener("drop", (e) => {
      e.preventDefault();
      siteZone.classList.remove("dragover");
      if (e.dataTransfer.files?.[0]) this.handleSiteExcelImport(e.dataTransfer.files[0]);
    });
    siteInput.addEventListener("change", (e) => {
      if (e.target.files?.[0]) this.handleSiteExcelImport(e.target.files[0]);
      e.target.value = "";
    });

    // Clear Log
    document.getElementById("btnClearLog").addEventListener("click", () => {
      document.getElementById("activityLog").textContent = "";
    });

    // Search & Filters
    [
      "filterAccountInput",
      "searchChitInput",
      "filterCategory",
      "filterFacility",
      "filterDateFrom",
      "filterDateTo",
      "filterOnlyNew",
      "filterOnlyOverweight",
    ].forEach((id) => {
      document.getElementById(id).addEventListener("input", () => {
        this.currentPage = 1;
        this.renderRecordsTable();
      });
    });
    document.getElementById("btnDateSameDay").addEventListener("click", () => {
      const fromVal = document.getElementById("filterDateFrom").value;
      if (fromVal) {
        document.getElementById("filterDateTo").value = fromVal;
        this.currentPage = 1;
        this.renderRecordsTable();
      } else {
        this.toast("請先選擇開始日期 / Select a start date first");
      }
    });
    document.getElementById("btnClearFilters").addEventListener("click", () => {
      document.getElementById("filterAccountInput").value = "";
      document.getElementById("searchChitInput").value = "";
      document.getElementById("filterCategory").value = "all";
      document.getElementById("filterFacility").value = "all";
      document.getElementById("filterDateFrom").value = "";
      document.getElementById("filterDateTo").value = "";
      document.getElementById("filterOnlyNew").checked = false;
      document.getElementById("filterOnlyOverweight").checked = false;
      this.currentPage = 1;
      this.renderRecordsTable();
    });
    document.getElementById("btnExportCsv").addEventListener("click", () => this.handleExportCsv());

    // Instant Lookup ANY Account from sharded EPD public index
    document.getElementById("btnLookupEpdAccount").addEventListener("click", () => this.handleLookupAnyAccountFromIndex());
    document.getElementById("filterAccountInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        this.handleLookupAnyAccountFromIndex();
      }
    });

    // Clear EPD Public Index lookup mode
    document.getElementById("btnClearTempEpd").addEventListener("click", () => {
      this.tempLookup = null;
      document.getElementById("tempEpdBanner").classList.add("hidden");
      this.currentPage = 1;
      this.renderRecordsTable();
      this.toast("已返回主資料庫查詢模式");
    });

    // Batch Chit Checker
    document.getElementById("btnRunBatch").addEventListener("click", () => this.runBatchCheck());
    document.getElementById("btnClearBatch").addEventListener("click", () => {
      document.getElementById("batchChitInput").value = "";
      document.getElementById("batchResultBox").innerHTML =
        '<div class="empty-hint">輸入票號後點擊「開始核對票號」 / Paste chit numbers and click Check Chits.</div>';
    });

    // Accounts Editor
    document.getElementById("btnAddAccount").addEventListener("click", () => {
      this.db.accounts.push({
        account_id: "",
        site_name: "",
        baseline: { land_trucks: 0, land_tonne: 0, pub_trucks: 0, pub_tonne: 0 },
      });
      this.renderAccountsEditor();
    });
    document.getElementById("btnSaveAccounts").addEventListener("click", () => this.saveAccountsFromEditor());

    // Google Client ID
    document.getElementById("btnSaveClientId").addEventListener("click", () => {
      const val = document.getElementById("googleClientIdInput").value.trim();
      this.drive.setClientId(val);
      this.toast(val ? "已儲存 Google Client ID" : "已清除 Google Client ID", "success");
      this.log(val ? "💾 已更新 Google OAuth Client ID。" : "已清除 Google OAuth Client ID。");
    });

    // Setup Guide Modal
    const modal = document.getElementById("setupGuideModal");
    document.getElementById("btnOpenSetupGuide").addEventListener("click", () => modal.classList.remove("hidden"));
    document.getElementById("btnCloseModal").addEventListener("click", () => modal.classList.add("hidden"));
    document.getElementById("modalBackdrop").addEventListener("click", () => modal.classList.add("hidden"));

    // JSON Backup & Maintenance
    document.getElementById("btnDownloadJson").addEventListener("click", () => {
      const ts = new Date().toISOString().slice(0, 10);
      triggerDownload(JSON.stringify(this.db, null, 2), `epd_chits_backup_${ts}.json`, "application/json");
      this.toast("已下載 JSON 備份", "success");
    });

    const jsonInput = document.getElementById("jsonFileInput");
    document.getElementById("btnUploadJson").addEventListener("click", () => jsonInput.click());
    jsonInput.addEventListener("change", (e) => {
      if (e.target.files?.[0]) this.handleJsonRestore(e.target.files[0]);
      e.target.value = "";
    });

    document.getElementById("btnResetPeriod").addEventListener("click", async () => {
      this.db.period_new_keys = [];
      await this.persistDb();
      this.renderAll();
      this.toast("已重設「本期新增」標記", "success");
    });

    document.getElementById("btnClearAllData").addEventListener("click", async () => {
      if (!confirm("確定要清除所有入帳票紀錄嗎？此動作會同時清空本地資料（如已登入 Drive 也會覆蓋雲端檔案）。")) {
        return;
      }
      this.db.records = {};
      this.db.period_new_keys = [];
      await this.persistDb();
      this.renderAll();
      this.toast("已清除所有紀錄", "success");
    });
  }

  // ===================== Google Drive Handlers =====================
  updateDriveStatusUI(status) {
    const pill = document.getElementById("driveStatusBadge");
    const text = document.getElementById("driveStatusText");
    const btnIn = document.getElementById("btnHeaderSignIn");
    const btnSync = document.getElementById("btnHeaderSync");
    const btnOut = document.getElementById("btnHeaderSignOut");
    const driveLink = document.getElementById("linkOpenDriveFolder");

    pill.classList.remove("status-local", "status-connected", "status-syncing");
    const dict = I18N[this.lang];

    if (status === "connected") {
      pill.classList.add("status-connected");
      text.textContent = dict.driveConnected;
      btnIn.classList.add("hidden");
      btnSync.classList.remove("hidden");
      btnOut.classList.remove("hidden");
      driveLink.href = this.drive.getFolderUrl();
    } else if (status === "syncing") {
      pill.classList.add("status-syncing");
      text.textContent = dict.driveSyncing;
    } else {
      pill.classList.add("status-local");
      text.textContent = dict.driveDisconnected;
      btnIn.classList.remove("hidden");
      btnSync.classList.add("hidden");
      btnOut.classList.add("hidden");
    }
  }

  unlockAppGate() {
    document.getElementById("authGate")?.classList.add("hidden");
    document.getElementById("appShell")?.classList.remove("hidden");
    document.getElementById("gateErrorMsg")?.classList.add("hidden");
  }

  lockAppGate() {
    document.getElementById("appShell")?.classList.add("hidden");
    document.getElementById("authGate")?.classList.remove("hidden");
  }

  async handleSignIn() {
    const gateErr = document.getElementById("gateErrorMsg");
    if (gateErr) gateErr.classList.add("hidden");

    if (!this.drive.getClientId()) {
      this.unlockAppGate();
      this.toast("請先在「帳戶與雲端設定」輸入 Google OAuth Client ID", "error");
      document.querySelector('.tab-btn[data-tab="settings"]').click();
      return;
    }
    try {
      await this.drive.signIn();
      this.unlockAppGate();
      this.toast("已登入 Google Drive，正在載入雲端紀錄...", "success");
      const remoteDb = await this.drive.loadDatabase();
      if (remoteDb && typeof remoteDb === "object") {
        // Merge remote + any local-only records so nothing is lost
        const mergedRecords = { ...(remoteDb.records || {}), ...(this.db.records || {}) };
        const mergedAccounts =
          Array.isArray(remoteDb.accounts) && remoteDb.accounts.length > 0
            ? remoteDb.accounts
            : this.db.accounts;
        this.db = {
          version: 1,
          updated_at: new Date().toISOString(),
          accounts: mergedAccounts,
          records: mergedRecords,
          period_new_keys: remoteDb.period_new_keys || this.db.period_new_keys || [],
        };
        await this.persistDb({ syncDrive: true });
        this.populateAccountSelectors();
        this.renderAccountsEditor();
        this.renderAll();
        this.toast("Google Drive 同步完成！", "success");
      } else {
        // First time on Drive — push current local DB
        await this.persistDb({ syncDrive: true });
        this.toast("已在 Google Drive 建立 EPD_Chits_Records 資料庫！", "success");
      }
      document.getElementById("linkOpenDriveFolder").href = this.drive.getFolderUrl();
    } catch (err) {
      this.log(`❌ Google 登入失敗：${err.message}`);
      if (gateErr && !document.getElementById("authGate")?.classList.contains("hidden")) {
        gateErr.textContent = `登入失敗：${err.message}`;
        gateErr.classList.remove("hidden");
      }
      this.toast(err.message, "error");
    }
  }

  async handleManualSync() {
    try {
      await this.persistDb({ syncDrive: true });
      this.toast("Google Drive 同步成功！", "success");
    } catch (err) {
      this.toast(err.message, "error");
    }
  }

  // ===================== Import Handlers =====================
  async handleEpdFilesUpload(fileList) {
    const files = Array.from(fileList);
    if (!files.length) return;

    const filterConfigured = document.getElementById("chkFilterConfiguredAccounts").checked;
    const validAccounts = filterConfigured
      ? new Set(this.db.accounts.map((a) => normalizeId(a.account_id)).filter(Boolean))
      : null;

    this.log(`=== 開始解析 ${files.length} 個 EPD 檔案 ===`);
    let totalMatched = 0;
    let totalNew = 0;
    let totalDup = 0;
    const newKeysThisRun = [];
    const nowIso = new Date().toISOString();

    for (const file of files) {
      try {
        const buf = await file.arrayBuffer();
        const { records, sheetStats } = parseEpdWorkbook(buf, file.name, validAccounts);
        let fileNew = 0;

        for (const rec of records) {
          const key = this.recordKey(rec.account_id, rec.chit_no);
          if (!this.db.records[key]) {
            this.db.records[key] = { ...rec, imported_at: nowIso };
            newKeysThisRun.push(key);
            fileNew++;
            totalNew++;
          } else {
            totalDup++;
          }
          totalMatched++;

          // Auto-register account if user disabled account filter
          if (!this.db.accounts.some((a) => a.account_id === rec.account_id)) {
            this.db.accounts.push({
              account_id: rec.account_id,
              site_name: `Account ${rec.account_id}`,
              baseline: { land_trucks: 0, land_tonne: 0, pub_trucks: 0, pub_tonne: 0 },
            });
          }
        }

        const breakdown = Object.entries(sheetStats)
          .map(([k, v]) => `${k}: ${v}`)
          .join(", ");
        this.log(
          `✅ ${file.name} → 符合 ${records.length} 筆（新增 ${fileNew} 筆）${breakdown ? " [" + breakdown + "]" : ""}`
        );
      } catch (err) {
        this.log(`❌ 解析 ${file.name} 失敗：${err.message}`);
      }
    }

    if (newKeysThisRun.length > 0) {
      this.db.period_new_keys = newKeysThisRun;
    }

    await this.persistDb({ syncDrive: true });
    this.populateAccountSelectors();
    this.renderAccountsEditor();
    this.renderAll();

    this.log(
      `🎉 匯入完成：共符合 ${totalMatched} 筆，新增 ${totalNew} 筆，略過重複 ${totalDup} 筆。`
    );
    this.toast(`匯入完成：新增 ${totalNew} 筆入帳票`, "success");
  }

  async handleSiteExcelImport(file) {
    const targetAccount = document.getElementById("importSiteAccountSelect").value;
    const applyBaseline = document.getElementById("chkApplySummaryBaseline").checked;

    this.log(`=== 開始匯入地盤 Waste Flow Table：${file.name} ===`);
    try {
      const buf = await file.arrayBuffer();
      const { records, sheetStats, summaryFromSheet } = parseSiteWasteFlowWorkbook(
        buf,
        file.name,
        targetAccount
      );

      let added = 0;
      const nowIso = new Date().toISOString();
      for (const rec of records) {
        const key = this.recordKey(rec.account_id, rec.chit_no);
        if (!this.db.records[key]) {
          this.db.records[key] = { ...rec, imported_at: nowIso };
          added++;
        }
      }

      // Compute baseline offset if Excel Summary has historical totals beyond the rows in sheets
      if (applyBaseline && summaryFromSheet && targetAccount) {
        const accObj = this.db.accounts.find((a) => a.account_id === targetAccount);
        if (accObj) {
          const accRecords = Object.values(this.db.records).filter(
            (r) => r.account_id === targetAccount
          );
          let sheetLandCnt = 0,
            sheetLandWgt = 0,
            sheetPubCnt = 0,
            sheetPubWgt = 0;
          for (const r of accRecords) {
            const grp = getFacilityGroup(r.facility);
            if (grp === "landfill") {
              sheetLandCnt++;
              sheetLandWgt += toFloat(r.net_weight);
            } else if (grp === "public_fill") {
              sheetPubCnt++;
              sheetPubWgt += toFloat(r.net_weight);
            }
          }
          accObj.baseline = {
            land_trucks: Math.max(0, summaryFromSheet.land_trucks - sheetLandCnt),
            land_tonne: round2(Math.max(0, summaryFromSheet.land_tonne - sheetLandWgt)),
            pub_trucks: Math.max(0, summaryFromSheet.pub_trucks - sheetPubCnt),
            pub_tonne: round2(Math.max(0, summaryFromSheet.pub_tonne - sheetPubWgt)),
          };
          this.log(
            `📋 已同步 Summary 基數差額（Landfill +${accObj.baseline.land_trucks} 車 / +${accObj.baseline.land_tonne}t；Public fill +${accObj.baseline.pub_trucks} 車 / +${accObj.baseline.pub_tonne}t）。`
          );
        }
      }

      await this.persistDb({ syncDrive: true });
      this.renderAccountsEditor();
      this.renderAll();

      const breakdown = Object.entries(sheetStats)
        .map(([k, v]) => `${k}: ${v}`)
        .join(", ");
      this.log(`✅ 匯入 ${file.name} 完成：共讀取 ${records.length} 筆，新增 ${added} 筆 [${breakdown}]`);
      this.toast(`成功匯入 ${added} 筆歷史紀錄`, "success");
    } catch (err) {
      this.log(`❌ 匯入 ${file.name} 失敗：${err.message}`);
      this.toast(err.message, "error");
    }
  }

  // ===================== Export Handlers =====================
  async handleExportExcel(uploadToDrive = false) {
    const records = this.getFilteredRecords();
    const summaryStats = this.computeSummaryStats();
    const accInfo =
      this.selectedAccount === "ALL"
        ? { site_name: "All_Sites", account_id: "ALL" }
        : this.db.accounts.find((a) => a.account_id === this.selectedAccount) || {
            site_name: "Site",
            account_id: this.selectedAccount,
          };

    const safeSite = (accInfo.site_name || "Site").replace(/[\\/:*?"<>|]/g, "_");
    const ts = new Date().toISOString().slice(0, 10);
    const filename = `${safeSite} - Waste Flow Table ${accInfo.account_id}_${ts}.xlsx`;

    try {
      const arrayBuffer = await buildWasteFlowWorkbook(records, summaryStats, (veh, wIn) =>
        this.epdIndex.checkOverweight(veh, wIn)
      );
      if (uploadToDrive) {
        if (!this.drive.isSignedIn()) {
          this.toast("請先登入 Google Drive 才能備份 .xlsx 至雲端", "error");
          return;
        }
        await this.drive.uploadExcelFile(filename, arrayBuffer);
        this.toast(`已備份至 Google Drive：${filename}`, "success");
      } else {
        triggerDownload(
          arrayBuffer,
          filename,
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        );
        this.toast(`已匯出：${filename}`, "success");
      }
    } catch (err) {
      this.toast(err.message, "error");
    }
  }

  handleExportCsv() {
    const filtered = this.getSearchFilteredRecords();
    const headers = [
      "Date",
      "Facility",
      "Account No.",
      "Chit No.",
      "Vehicle No.",
      "Time-in",
      "Time-out",
      "Waste depth (m)",
      "Weight-in (t)",
      "Weight-out (t)",
      "Net weight (t)",
    ];
    const rows = filtered.map((r) =>
      [
        r.date,
        r.facility,
        r.account_id,
        r.chit_no,
        r.vehicle_no,
        r.time_in,
        r.time_out,
        r.waste_depth,
        r.weight_in,
        r.weight_out,
        r.net_weight,
      ]
        .map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`)
        .join(",")
    );
    const csv = "\uFEFF" + [headers.join(","), ...rows].join("\r\n");
    triggerDownload(csv, `EPD_Chits_Filtered_${new Date().toISOString().slice(0, 10)}.csv`, "text/csv;charset=utf-8");
  }

  async handleAutoSyncFromEpdIndex() {
    const activeIds = this.db.accounts.map((a) => normalizeId(a.account_id)).filter(Boolean);
    if (!activeIds.length) {
      this.toast("請先設定至少一個帳戶編號", "error");
      return;
    }
    this.toast("正在從 EPD 全港資料庫同步最新紀錄...");
    try {
      if (!this.epdIndex.meta) await this.epdIndex.loadMeta();
      if (!this.epdIndex.meta) {
        this.toast("尚未建立 EPD 全港索引（請先執行 GitHub Action 或 scripts/fetch_epd.py）", "error");
        return;
      }
      const records = await this.epdIndex.lookupAccounts(activeIds);
      const nowIso = new Date().toISOString();
      const newKeys = [];
      let added = 0;

      for (const rec of records) {
        const key = this.recordKey(rec.account_id, rec.chit_no);
        if (!this.db.records[key]) {
          this.db.records[key] = { ...rec, imported_at: nowIso };
          newKeys.push(key);
          added++;
        }
      }

      if (newKeys.length > 0) {
        this.db.period_new_keys = newKeys;
      }
      await this.persistDb({ syncDrive: true });
      this.renderAll();
      this.log(`⚡ 一鍵同步完成：已掃描 ${activeIds.length} 個登記帳戶，共找到 ${records.length} 筆，新增 ${added} 筆。`);
      this.toast(`同步完成：找到 ${records.length} 筆（新增 ${added} 筆）`, "success");
    } catch (err) {
      this.log(`❌ 自動同步失敗：${err.message}`);
      this.toast(err.message, "error");
    }
  }

  async handleLookupAnyAccountFromIndex() {
    const acc = normalizeId(document.getElementById("filterAccountInput").value);
    if (!acc) {
      this.toast("請先輸入帳戶編號（例如 7052472 或任何香港 EPD 帳戶）", "error");
      return;
    }
    try {
      if (!this.epdIndex.meta) await this.epdIndex.loadMeta();
      if (!this.epdIndex.meta) {
        this.toast("找不到 EPD 全港資料庫索引（data/epd/meta.json）", "error");
        return;
      }
      let records = await this.epdIndex.lookupAccount(acc);
      let matchedAsChit = false;

      // Smart fallback: if 0 records as Account No., check if the user entered a Chit No.!
      if (records.length === 0) {
        const chitMap = await this.epdIndex.lookupChitsAcrossAll([acc]);
        if (chitMap.has(acc)) {
          records = [chitMap.get(acc)];
          matchedAsChit = true;
        }
      }

      this.tempLookup = {
        filename: matchedAsChit
          ? `EPD 全港資料庫（票號 ${acc}）`
          : `EPD 全港資料庫（帳戶 ${acc}）`,
        records,
        isPublicIndex: true,
        accountId: matchedAsChit ? records[0].account_id : acc,
        matchedAsChit,
      };

      const targetAcc = matchedAsChit ? records[0].account_id : acc;
      const isRegistered = this.db.accounts.some((a) => normalizeId(a.account_id) === targetAcc);
      const banner = document.getElementById("tempEpdBanner");
      const bannerText = document.getElementById("tempEpdBannerText");
      bannerText.innerHTML = matchedAsChit
        ? `⚡ 已自動辨識為入帳票編號 <code class="mono">${this.escapeHtml(
            acc
          )}</code>（所屬帳戶：<code class="mono">${this.escapeHtml(targetAcc)}</code>）`
        : `⚡ EPD 全港即時查詢：帳戶 <code class="mono">${this.escapeHtml(
            acc
          )}</code> 共找到 <strong>${records.length}</strong> 筆傾倒紀錄（資料範圍：${this.escapeHtml(
            this.epdIndex.meta.date_min || ""
          )} ~ ${this.escapeHtml(this.epdIndex.meta.date_max || "")}）${
            !isRegistered
              ? ` <button type="button" id="btnQuickRegisterAcc" class="btn btn-primary btn-sm" style="margin-left:8px;">+ 加入為已登記帳戶</button>`
              : ""
          }`;
      banner.classList.remove("hidden");

      document.getElementById("btnQuickRegisterAcc")?.addEventListener("click", async () => {
        const siteName = prompt(`請輸入帳戶 ${acc} 的地盤名稱：`, `Site ${acc}`);
        if (!siteName) return;
        this.db.accounts.push({
          account_id: acc,
          site_name: siteName.trim(),
          baseline: { land_trucks: 0, land_tonne: 0, pub_trucks: 0, pub_tonne: 0 },
        });
        await this.persistDb({ syncDrive: true });
        this.populateAccountSelectors();
        this.renderAccountsEditor();
        this.toast(`已將帳戶 ${acc} 加入登記清單！`, "success");
        await this.handleAutoSyncFromEpdIndex();
      });

      this.currentPage = 1;
      this.renderRecordsTable();
      this.toast(
        records.length > 0
          ? `帳戶 ${acc}：找到 ${records.length} 筆 EPD 紀錄`
          : `帳戶 ${acc} 在目前 EPD 期間內沒有紀錄`,
        records.length > 0 ? "success" : "info"
      );
    } catch (err) {
      this.toast(`查詢失敗：${err.message}`, "error");
    }
  }

  // ===================== Batch Chit Checker =====================
  async runBatchCheck() {
    const raw = document.getElementById("batchChitInput").value;
    const tokens = raw
      .split(/[\s,;]+/)
      .map((t) => normalizeId(t))
      .filter(Boolean);
    const uniqueChits = Array.from(new Set(tokens));

    const container = document.getElementById("batchResultBox");
    if (uniqueChits.length === 0) {
      container.innerHTML =
        '<div class="empty-hint">請先貼上至少一個入帳票編號 / Please paste at least one chit number.</div>';
      return;
    }

    container.innerHTML = '<div class="empty-hint">正在核對全港 EPD 資料庫及本地紀錄...</div>';

    // 1. Check all saved DB records + currently loaded tempLookup records first
    const byChit = new Map();
    for (const r of Object.values(this.db.records)) {
      byChit.set(normalizeId(r.chit_no), r);
    }
    if (this.tempLookup?.records) {
      for (const r of this.tempLookup.records) {
        byChit.set(normalizeId(r.chit_no), r);
      }
    }

    // 2. For any chits not found locally, search the ENTIRE Hong Kong EPD public index!
    const notFoundLocally = uniqueChits.filter((c) => !byChit.has(c));
    if (notFoundLocally.length > 0) {
      try {
        const indexMatches = await this.epdIndex.lookupChitsAcrossAll(notFoundLocally);
        for (const [c, rec] of indexMatches.entries()) {
          byChit.set(c, rec);
        }
      } catch (err) {
        this.log(`⚠️ 查詢全港票號索引失敗：${err.message}`);
      }
    }

    const found = [];
    const missing = [];
    for (const c of uniqueChits) {
      if (byChit.has(c)) found.push(byChit.get(c));
      else missing.push(c);
    }

    const dict = I18N[this.lang];
    let html = `
      <div class="batch-summary-pills">
        <span class="badge badge-green">${dict.batchFound}: ${found.length}</span>
        <span class="badge badge-red">${dict.batchMissing}: ${missing.length}</span>
        <span class="badge badge-slate">Total Checked: ${uniqueChits.length}</span>
      </div>
    `;

    if (missing.length > 0) {
      html += `<div style="font-size:12px;font-weight:700;margin-bottom:6px;color:#991b1b;">${dict.batchMissing}:</div>`;
      html += `<div class="missing-chips">${missing
        .map((c) => `<span class="badge badge-red mono">${this.escapeHtml(c)}</span>`)
        .join("")}</div>`;
    }

    if (found.length > 0) {
      html += `
        <div class="table-wrap" style="max-height:240px;overflow-y:auto;">
          <table class="data-table">
            <thead>
              <tr>
                <th>${dict.colChit}</th>
                <th>${dict.colAccount}</th>
                <th>${dict.colDate}</th>
                <th>${dict.colFacility}</th>
                <th>${dict.colVehicle}</th>
                <th class="num">${dict.colWeightIn}</th>
                <th class="num">許可總重 / 超重</th>
                <th class="num">${dict.colNetWeight}</th>
              </tr>
            </thead>
            <tbody>
              ${found
                .map((r) => {
                  const ow = this.epdIndex.checkOverweight(r.vehicle_no, r.weight_in);
                  return `
                <tr>
                  <td class="mono"><strong>${this.escapeHtml(r.chit_no)}</strong></td>
                  <td class="mono">${this.escapeHtml(r.account_id)}</td>
                  <td>${this.escapeHtml(r.date)}</td>
                  <td><span class="badge ${this.facilityBadgeClass(r.facility)}">${this.escapeHtml(r.facility)}</span></td>
                  <td class="mono">${this.escapeHtml(r.vehicle_no)}</td>
                  <td class="num">${toFloat(r.weight_in).toFixed(2)}</td>
                  <td class="num">${this.formatPgvwBadge(ow)}</td>
                  <td class="num">${toFloat(r.net_weight).toFixed(2)}</td>
                </tr>`;
                })
                .join("")}
            </tbody>
          </table>
        </div>
      `;
    }

    container.innerHTML = html;
  }

  // ===================== Rendering =====================
  applyLanguage() {
    const dict = I18N[this.lang] || I18N["zh-HK"];
    document.querySelectorAll("[data-i18n]").forEach((el) => {
      const key = el.dataset.i18n;
      if (dict[key]) el.textContent = dict[key];
    });
    document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
      const key = el.dataset.i18nPlaceholder;
      if (dict[key]) el.placeholder = dict[key];
    });
    this.updateDriveStatusUI(this.drive.isSignedIn() ? "connected" : "disconnected");
  }

  populateAccountSelectors() {
    const dict = I18N[this.lang];
    const globalSel = document.getElementById("globalAccountSelect");
    const importSel = document.getElementById("importSiteAccountSelect");
    const dataList = document.getElementById("accountDatalist");

    globalSel.innerHTML = `<option value="ALL">${dict.accountFilterAll}</option>`;
    importSel.innerHTML = "";
    if (dataList) dataList.innerHTML = "";

    for (const acc of this.db.accounts) {
      if (!acc.account_id) continue;
      const label = `${acc.account_id} — ${acc.site_name || "Site"}`;
      const opt1 = document.createElement("option");
      opt1.value = acc.account_id;
      opt1.textContent = label;
      globalSel.appendChild(opt1);

      const opt2 = document.createElement("option");
      opt2.value = acc.account_id;
      opt2.textContent = label;
      importSel.appendChild(opt2);

      if (dataList) {
        const opt3 = document.createElement("option");
        opt3.value = acc.account_id;
        opt3.label = acc.site_name || "";
        dataList.appendChild(opt3);
      }
    }

    if (
      this.selectedAccount !== "ALL" &&
      !this.db.accounts.some((a) => a.account_id === this.selectedAccount)
    ) {
      this.selectedAccount = "ALL";
    }
    globalSel.value = this.selectedAccount;
  }

  renderAll() {
    this.renderDashboard();
    this.renderRecordsTable();
  }

  renderDashboard() {
    const dict = I18N[this.lang];
    const stats = this.computeSummaryStats();

    document.getElementById("kpiLandfillTonne").innerHTML = `${stats.acc_land_tonne.toFixed(
      2
    )} <span class="unit">${dict.tonnes}</span>`;
    document.getElementById("kpiLandfillTrucks").textContent = stats.acc_land_trucks;
    document.getElementById("kpiLandfillNewBadge").textContent = `${dict.periodNew}: +${
      stats.period_land_trucks
    } / ${stats.period_land_tonne.toFixed(2)}t`;

    document.getElementById("kpiPublicFillTonne").innerHTML = `${stats.acc_pub_tonne.toFixed(
      2
    )} <span class="unit">${dict.tonnes}</span>`;
    document.getElementById("kpiPublicFillTrucks").textContent = stats.acc_pub_trucks;
    document.getElementById("kpiPublicFillNewBadge").textContent = `${dict.periodNew}: +${
      stats.period_pub_trucks
    } / ${stats.period_pub_tonne.toFixed(2)}t`;
    document.getElementById("kpiPublicFillBreakdown").textContent = `FB: ${stats.fb_tonne.toFixed(
      2
    )}t | SF: ${stats.sf_tonne.toFixed(2)}t`;

    document.getElementById("kpiTotalChits").textContent = stats.total_chits.toLocaleString();
    document.getElementById("kpiAccountsCount").textContent = `${this.db.accounts.length} sites`;
    document.getElementById("kpiLastUpdated").textContent = this.db.updated_at
      ? `Updated: ${new Date(this.db.updated_at).toLocaleString()}`
      : "—";

    document.getElementById("kpiEstCost").textContent = `HK$ ${Math.round(
      stats.total_cost
    ).toLocaleString()}`;
    document.getElementById("kpiCostBreakdown").textContent = `FB $${Math.round(
      stats.fb_cost
    ).toLocaleString()} · SF $${Math.round(stats.sf_cost).toLocaleString()} · LF $${Math.round(
      stats.lf_cost
    ).toLocaleString()}`;

    const scopeAcc = this.db.accounts.find((a) => a.account_id === this.selectedAccount);
    document.getElementById("dashboardScopeHint").textContent =
      this.selectedAccount === "ALL"
        ? `${dict.accountFilterAll} (${this.db.accounts.length})`
        : `${scopeAcc?.account_id} · ${scopeAcc?.site_name || ""}`;

    // Exact Excel Summary Table (A1:E3) + Per-Account Breakdown
    this.renderExactSummaryTable(stats, scopeAcc);

    // Monthly Table & Chart
    const monthly = computeMonthlySummary(this.getFilteredRecords());
    this.renderMonthlyChart(monthly);
    this.renderMonthlyTable(monthly);
  }

  renderExactSummaryTable(stats, scopeAcc) {
    const titleEl = document.getElementById("summarySheetCardTitle");
    if (titleEl) {
      titleEl.textContent =
        this.selectedAccount === "ALL"
          ? "Summary 累計摘要表（全部已登記帳戶合計 · 與地盤 Excel「Summary」格式一致）"
          : `Summary 累計摘要表（${scopeAcc?.account_id || this.selectedAccount} — ${scopeAcc?.site_name || ""}）`;
    }

    const tbody = document.getElementById("exactSummaryTableBody");
    if (tbody) {
      tbody.innerHTML = `
        <tr>
          <td><strong>Landfill</strong></td>
          <td class="num">${stats.period_land_trucks}</td>
          <td class="num">${stats.period_land_tonne.toFixed(2)}</td>
          <td class="num"><strong>${stats.acc_land_trucks}</strong></td>
          <td class="num"><strong>${stats.acc_land_tonne.toFixed(2)}</strong></td>
        </tr>
        <tr>
          <td><strong>Public fill</strong></td>
          <td class="num">${stats.period_pub_trucks}</td>
          <td class="num">${stats.period_pub_tonne.toFixed(2)}</td>
          <td class="num"><strong>${stats.acc_pub_trucks}</strong></td>
          <td class="num"><strong>${stats.acc_pub_tonne.toFixed(2)}</strong></td>
        </tr>
      `;
    }

    const allWrap = document.getElementById("allAccountsSummaryWrap");
    const allBody = document.getElementById("allAccountsSummaryBody");
    if (!allWrap || !allBody) return;

    if (this.selectedAccount === "ALL" && this.db.accounts.length > 0) {
      allWrap.classList.remove("hidden");
      allBody.innerHTML = this.db.accounts
        .filter((a) => a.account_id)
        .map((acc) => {
          const s = this.computeSummaryStats(acc.account_id);
          return `
            <tr>
              <td class="mono"><strong>${this.escapeHtml(acc.account_id)}</strong></td>
              <td>${this.escapeHtml(acc.site_name)}</td>
              <td class="num">${s.period_land_trucks} / ${s.period_land_tonne.toFixed(2)} t</td>
              <td class="num"><strong>${s.acc_land_trucks} / ${s.acc_land_tonne.toFixed(2)} t</strong></td>
              <td class="num">${s.period_pub_trucks} / ${s.period_pub_tonne.toFixed(2)} t</td>
              <td class="num"><strong>${s.acc_pub_trucks} / ${s.acc_pub_tonne.toFixed(2)} t</strong></td>
              <td>
                <button class="btn btn-outline btn-sm btn-view-acc" data-acc="${this.escapeHtml(acc.account_id)}">查看</button>
              </td>
            </tr>
          `;
        })
        .join("");

      allBody.querySelectorAll(".btn-view-acc").forEach((btn) => {
        btn.addEventListener("click", () => {
          this.selectedAccount = btn.dataset.acc;
          document.getElementById("globalAccountSelect").value = this.selectedAccount;
          this.renderAll();
        });
      });
    } else {
      allWrap.classList.add("hidden");
    }
  }

  async handleCopySummaryTable() {
    const stats = this.computeSummaryStats();
    const tsv = [
      "Filling area\tNo. of Dumptruck\tTotal weight in the period (tonne)\tAccumulate no. of trucks\tAccumulated weight (tonne)",
      `Landfill\t${stats.period_land_trucks}\t${stats.period_land_tonne.toFixed(2)}\t${stats.acc_land_trucks}\t${stats.acc_land_tonne.toFixed(2)}`,
      `Public fill\t${stats.period_pub_trucks}\t${stats.period_pub_tonne.toFixed(2)}\t${stats.acc_pub_trucks}\t${stats.acc_pub_tonne.toFixed(2)}`,
    ].join("\n");
    try {
      await navigator.clipboard.writeText(tsv);
      this.toast("已複製 Summary 表格（可直接貼入 Excel / Email）！", "success");
    } catch (_) {
      this.toast("複製失敗，請手動選取表格複製", "error");
    }
  }

  renderMonthlyChart(monthly) {
    const container = document.getElementById("monthlyChartContainer");
    if (!monthly.length) {
      container.innerHTML = `<div class="empty-hint">${I18N[this.lang].noRecords}</div>`;
      return;
    }

    const recent = monthly.slice(-14);
    const maxVal = Math.max(
      10,
      ...recent.map((m) => Math.max(m.pf_tonne, m.lf_tonne))
    );
    const barGroupW = 68;
    const width = Math.max(560, recent.length * barGroupW + 60);
    const height = 210;
    const chartBottom = 175;
    const chartTop = 20;
    const chartH = chartBottom - chartTop;

    const barsSvg = recent
      .map((m, i) => {
        const x = 44 + i * barGroupW;
        const pfH = (m.pf_tonne / maxVal) * chartH;
        const lfH = (m.lf_tonne / maxVal) * chartH;
        return `
          <g>
            <rect x="${x}" y="${chartBottom - pfH}" width="20" height="${pfH}" rx="3" fill="#2563eb">
              <title>${m.month} Public Fill: ${m.pf_tonne.toFixed(2)} t (${m.pf_trucks} trucks)</title>
            </rect>
            <rect x="${x + 23}" y="${chartBottom - lfH}" width="20" height="${lfH}" rx="3" fill="#d97706">
              <title>${m.month} Landfill: ${m.lf_tonne.toFixed(2)} t (${m.lf_trucks} trucks)</title>
            </rect>
            <text x="${x + 21}" y="${chartBottom + 18}" text-anchor="middle" font-size="11" fill="#64748b">${m.month}</text>
          </g>
        `;
      })
      .join("");

    container.innerHTML = `
      <svg viewBox="0 0 ${width} ${height}" width="100%" height="${height}" style="min-width:${width}px">
        <line x1="36" y1="${chartBottom}" x2="${width - 12}" y2="${chartBottom}" stroke="#cbd5e1" />
        <line x1="36" y1="${chartTop}" x2="${width - 12}" y2="${chartTop}" stroke="#f1f5f9" stroke-dasharray="4" />
        <text x="30" y="${chartTop + 4}" text-anchor="end" font-size="10" fill="#94a3b8">${Math.ceil(maxVal)}t</text>
        <text x="30" y="${chartBottom}" text-anchor="end" font-size="10" fill="#94a3b8">0</text>
        ${barsSvg}
      </svg>
    `;
  }

  renderMonthlyTable(monthly) {
    const tbody = document.getElementById("monthlyTableBody");
    if (!monthly.length) {
      tbody.innerHTML = `<tr><td colspan="12" class="empty-hint">${I18N[this.lang].noRecords}</td></tr>`;
      return;
    }

    tbody.innerHTML = monthly
      .map(
        (m) => `
      <tr>
        <td class="mono"><strong>${this.escapeHtml(m.month)}</strong></td>
        <td class="num">${m.fb_trucks}</td>
        <td class="num">${m.sf_trucks}</td>
        <td class="num"><strong>${m.pf_trucks}</strong></td>
        <td class="num">${m.lf_trucks}</td>
        <td class="num">${m.fb_tonne.toFixed(2)}</td>
        <td class="num">${m.sf_tonne.toFixed(2)}</td>
        <td class="num"><strong>${m.pf_tonne.toFixed(2)}</strong></td>
        <td class="num">${m.acc_pf_tonne.toFixed(2)}</td>
        <td class="num">${m.lf_tonne.toFixed(2)}</td>
        <td class="num">${m.acc_lf_tonne.toFixed(2)}</td>
        <td class="num">$${Math.round(m.est_fee).toLocaleString()}</td>
      </tr>`
      )
      .join("");
  }

  getSearchFilteredRecords() {
    const accQuery = normalizeId(document.getElementById("filterAccountInput")?.value || "");
    const q = document.getElementById("searchChitInput").value.trim().toLowerCase();
    const cat = document.getElementById("filterCategory").value;
    const fac = document.getElementById("filterFacility").value;
    const dateFrom = document.getElementById("filterDateFrom").value;
    const dateTo = document.getElementById("filterDateTo").value;
    const onlyNew = document.getElementById("filterOnlyNew").checked;
    const onlyOverweight = document.getElementById("filterOnlyOverweight")?.checked;
    const periodSet = new Set(this.db.period_new_keys || []);

    // If temporary EPD lookup file is loaded, search across ALL records in that file (including unregistered accounts)
    // Otherwise, if user typed a specific Account No., search across all saved records
    const baseRecords = this.tempLookup
      ? this.tempLookup.records
      : accQuery
      ? Object.values(this.db.records)
      : this.getFilteredRecords();

    return baseRecords
      .filter((r) => {
        if (accQuery && !this.tempLookup?.matchedAsChit && !normalizeId(r.account_id).includes(accQuery)) {
          return false;
        }
        if (q) {
          const hay = `${r.chit_no} ${r.vehicle_no} ${r.account_id} ${r.facility}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        if (cat !== "all" && getFacilityCategory(r.facility) !== cat) return false;
        if (fac !== "all" && normalizeFacility(r.facility) !== fac) return false;
        if (dateFrom && r.date < dateFrom) return false;
        if (dateTo && r.date > dateTo) return false;
        if (onlyNew && !periodSet.has(this.recordKey(r.account_id, r.chit_no))) return false;
        if (onlyOverweight) {
          const ow = this.epdIndex.checkOverweight(r.vehicle_no, r.weight_in);
          if (ow.status !== "overweight" && ow.status !== "possible") return false;
        }
        return true;
      })
      .sort((a, b) => (b.date || "").localeCompare(a.date || "") || b.chit_no.localeCompare(a.chit_no));
  }

  renderFilteredSummaryStrip(filtered) {
    const strip = document.getElementById("filteredSummaryStrip");
    if (!strip) return;
    if (!filtered.length) {
      strip.classList.add("hidden");
      return;
    }

    let lfCnt = 0,
      lfWgt = 0,
      pfCnt = 0,
      pfWgt = 0,
      estFee = 0,
      owCnt = 0;
    for (const r of filtered) {
      const cat = getFacilityCategory(r.facility);
      const w = toFloat(r.net_weight);
      if (cat === "landfill") {
        lfCnt++;
        lfWgt += w;
        estFee += w * APP_CONFIG.CHARGES_HKD_PER_TONNE.landfill;
      } else if (cat === "fill_bank") {
        pfCnt++;
        pfWgt += w;
        estFee += w * APP_CONFIG.CHARGES_HKD_PER_TONNE.fill_bank;
      } else if (cat === "sorting_facility") {
        pfCnt++;
        pfWgt += w;
        estFee += w * APP_CONFIG.CHARGES_HKD_PER_TONNE.sorting_facility;
      }
      const ow = this.epdIndex.checkOverweight(r.vehicle_no, r.weight_in);
      if (ow.status === "overweight") owCnt++;
    }

    const totalWgt = round2(lfWgt + pfWgt);
    strip.classList.remove("hidden");
    strip.innerHTML = `
      <span class="sum-item"><strong>查詢統計 Summary:</strong></span>
      <span class="badge badge-slate">總計 ${filtered.length} 車 / ${totalWgt.toFixed(2)} t</span>
      <span class="badge badge-amber">Landfill: ${lfCnt} 車 / ${round2(lfWgt).toFixed(2)} t</span>
      <span class="badge badge-blue">Public Fill: ${pfCnt} 車 / ${round2(pfWgt).toFixed(2)} t</span>
      <span class="badge badge-green">Est. HK$ ${Math.round(estFee).toLocaleString()}</span>
      ${owCnt > 0 ? `<span class="badge badge-red">⚠️ 超重: ${owCnt} 車</span>` : ""}
    `;
  }

  formatPgvwBadge(ow) {
    if (!ow || ow.status === "unknown") {
      return '<span class="badge badge-slate">—</span>';
    }
    if (ow.status === "overweight") {
      return `<span class="badge badge-red" title="配對車牌: ${this.escapeHtml(ow.plates.join(", "))}">⚠️ 超重 +${ow.excess.toFixed(2)}t (限${ow.pgvwMax}t)</span>`;
    }
    if (ow.status === "possible") {
      return `<span class="badge badge-amber" title="配對車牌: ${this.escapeHtml(ow.plates.join(", "))}">? 限${ow.pgvwMin}–${ow.pgvwMax}t</span>`;
    }
    return `<span class="badge badge-green" title="配對車牌: ${this.escapeHtml(ow.plates.join(", "))}">✓ 限${ow.pgvwMax}t</span>`;
  }

  renderRecordsTable() {
    const filtered = this.getSearchFilteredRecords();
    const tbody = document.getElementById("recordsTableBody");
    const countLbl = document.getElementById("recordsCountLabel");
    const pagEl = document.getElementById("recordsPagination");
    const dict = I18N[this.lang];

    countLbl.textContent = `${filtered.length} records`;
    this.renderFilteredSummaryStrip(filtered);

    if (filtered.length === 0) {
      tbody.innerHTML = `<tr><td colspan="13" class="empty-hint">${dict.noRecords}</td></tr>`;
      pagEl.innerHTML = "";
      return;
    }

    const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    if (this.currentPage > totalPages) this.currentPage = totalPages;
    const start = (this.currentPage - 1) * PAGE_SIZE;
    const pageRows = filtered.slice(start, start + PAGE_SIZE);
    const periodSet = new Set(this.db.period_new_keys || []);

    tbody.innerHTML = pageRows
      .map((r) => {
        const isNew = periodSet.has(this.recordKey(r.account_id, r.chit_no));
        const ow = this.epdIndex.checkOverweight(r.vehicle_no, r.weight_in);
        return `
          <tr>
            <td class="mono">${this.escapeHtml(r.date)}</td>
            <td><span class="badge ${this.facilityBadgeClass(r.facility)}">${this.escapeHtml(r.facility)}</span></td>
            <td class="mono">${this.escapeHtml(r.account_id)}</td>
            <td class="mono"><strong>${this.escapeHtml(r.chit_no)}</strong></td>
            <td class="mono">${this.escapeHtml(r.vehicle_no)}</td>
            <td class="mono">${this.escapeHtml(r.time_in)}</td>
            <td class="mono">${this.escapeHtml(r.time_out)}</td>
            <td class="num">${toFloat(r.waste_depth).toFixed(2)}</td>
            <td class="num">${toFloat(r.weight_in).toFixed(2)}</td>
            <td class="num">${this.formatPgvwBadge(ow)}</td>
            <td class="num">${toFloat(r.weight_out).toFixed(2)}</td>
            <td class="num"><strong>${toFloat(r.net_weight).toFixed(2)}</strong></td>
            <td>
              <span class="badge ${isNew ? "badge-green" : "badge-slate"}">
                ${isNew ? dict.statusNew : dict.statusCounted}
              </span>
            </td>
          </tr>`;
      })
      .join("");

    pagEl.innerHTML = `
      <span>Showing ${start + 1}–${Math.min(start + PAGE_SIZE, filtered.length)} of ${filtered.length}</span>
      <div style="display:flex;gap:6px;">
        <button class="btn btn-outline btn-sm" id="btnPrevPage" ${this.currentPage <= 1 ? "disabled" : ""}>← Prev</button>
        <span style="padding:4px 8px;">${this.currentPage} / ${totalPages}</span>
        <button class="btn btn-outline btn-sm" id="btnNextPage" ${this.currentPage >= totalPages ? "disabled" : ""}>Next →</button>
      </div>
    `;

    document.getElementById("btnPrevPage")?.addEventListener("click", () => {
      this.currentPage = Math.max(1, this.currentPage - 1);
      this.renderRecordsTable();
    });
    document.getElementById("btnNextPage")?.addEventListener("click", () => {
      this.currentPage = Math.min(totalPages, this.currentPage + 1);
      this.renderRecordsTable();
    });
  }

  // ===================== Settings: Accounts Editor =====================
  renderAccountsEditor() {
    const container = document.getElementById("accountsEditorList");
    const header = `
      <div class="account-row-header">
        <span>Account No.</span>
        <span>Site Name / 地盤名稱</span>
        <span>Base LF Trucks</span>
        <span>Base LF (t)</span>
        <span>Base PF Trucks</span>
        <span>Base PF (t)</span>
        <span></span>
      </div>
    `;
    const rows = this.db.accounts
      .map((acc, idx) => {
        const b = acc.baseline || {};
        return `
          <div class="account-row" data-idx="${idx}">
            <input type="text" class="input-control mono acc-id" value="${this.escapeHtml(acc.account_id)}" placeholder="7052472" />
            <input type="text" class="input-control acc-name" value="${this.escapeHtml(acc.site_name)}" placeholder="Site Name" />
            <input type="number" class="input-control base-lt" value="${b.land_trucks || 0}" step="1" min="0" />
            <input type="number" class="input-control base-lw" value="${b.land_tonne || 0}" step="0.01" min="0" />
            <input type="number" class="input-control base-pt" value="${b.pub_trucks || 0}" step="1" min="0" />
            <input type="number" class="input-control base-pw" value="${b.pub_tonne || 0}" step="0.01" min="0" />
            <button class="btn btn-danger btn-sm btn-del-acc" data-idx="${idx}">✕</button>
          </div>
        `;
      })
      .join("");

    container.innerHTML = header + rows;
    container.querySelectorAll(".btn-del-acc").forEach((btn) => {
      btn.addEventListener("click", () => {
        const i = Number(btn.dataset.idx);
        if (this.db.accounts.length <= 1) {
          this.toast("至少需保留一組帳戶", "error");
          return;
        }
        this.db.accounts.splice(i, 1);
        this.renderAccountsEditor();
      });
    });
  }

  async saveAccountsFromEditor() {
    const rows = document.querySelectorAll("#accountsEditorList .account-row");
    const updated = [];
    rows.forEach((row) => {
      const id = normalizeId(row.querySelector(".acc-id").value);
      const name = row.querySelector(".acc-name").value.trim();
      if (!id) return;
      updated.push({
        account_id: id,
        site_name: name || `Site ${id}`,
        baseline: {
          land_trucks: Math.max(0, Math.round(toFloat(row.querySelector(".base-lt").value))),
          land_tonne: round2(Math.max(0, toFloat(row.querySelector(".base-lw").value))),
          pub_trucks: Math.max(0, Math.round(toFloat(row.querySelector(".base-pt").value))),
          pub_tonne: round2(Math.max(0, toFloat(row.querySelector(".base-pw").value))),
        },
      });
    });

    if (!updated.length) {
      this.toast("請至少輸入一組有效帳戶編號", "error");
      return;
    }

    this.db.accounts = updated;
    await this.persistDb({ syncDrive: true });
    this.populateAccountSelectors();
    this.renderAccountsEditor();
    this.renderAll();
    this.toast(`已儲存 ${updated.length} 組帳戶設定`, "success");
  }

  loadClientIdInput() {
    document.getElementById("googleClientIdInput").value = this.drive.getClientId();
  }

  async handleJsonRestore(file) {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || !parsed.records) {
        throw new Error("無效的備份檔案格式");
      }
      this.db = parsed;
      await this.persistDb({ syncDrive: true });
      this.populateAccountSelectors();
      this.renderAccountsEditor();
      this.renderAll();
      this.toast("已成功還原 JSON 備份", "success");
    } catch (err) {
      this.toast(`還原失敗：${err.message}`, "error");
    }
  }

  // ===================== Utilities =====================
  facilityBadgeClass(facility) {
    const cat = getFacilityCategory(facility);
    if (cat === "landfill") return "badge-amber";
    if (cat === "fill_bank") return "badge-blue";
    if (cat === "sorting_facility") return "badge-green";
    return "badge-slate";
  }

  escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  log(message) {
    const el = document.getElementById("activityLog");
    if (!el) return;
    const ts = new Date().toTimeString().slice(0, 8);
    el.textContent += `[${ts}] ${message}\n`;
    el.scrollTop = el.scrollHeight;
  }

  toast(message, type = "info") {
    const container = document.getElementById("toastContainer");
    const div = document.createElement("div");
    div.className = `toast ${type === "success" ? "toast-success" : type === "error" ? "toast-error" : ""}`;
    div.textContent = message;
    container.appendChild(div);
    setTimeout(() => div.remove(), 3800);
  }
}

window.addEventListener("DOMContentLoaded", () => {
  window.epdApp = new EPDChitsApp();
});
