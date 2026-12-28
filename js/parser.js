// Client-side Excel (.xls / .xlsx) Parser & Waste Flow Table Exporter (SheetJS)
import {
  APP_CONFIG,
  normalizeFacility,
  getFacilityCategory,
  getFacilityGroup,
} from "./config.js";

export function normalizeId(val) {
  if (val === null || val === undefined) return "";
  const s = String(val).trim();
  if (!s || s.toLowerCase() === "nan") return "";
  return s.endsWith(".0") ? s.slice(0, -2) : s;
}

export function toFloat(val) {
  if (val === null || val === undefined || String(val).trim() === "") return 0;
  const n = Number(val);
  return Number.isFinite(n) ? n : 0;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

export function formatExcelDate(val) {
  if (val === null || val === undefined || val === "") return "";
  if (typeof val === "number" && val > 20000 && val < 90000) {
    // Excel serial date (days since 1899-12-30)
    const utcDays = Math.floor(val - 25569);
    const d = new Date(utcDays * 86400 * 1000);
    return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  }
  const s = String(val).trim();
  // YYYY-MM-DD ...
  const isoMatch = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (isoMatch) {
    return `${isoMatch[1]}-${pad2(isoMatch[2])}-${pad2(isoMatch[3])}`;
  }
  // DD/MM/YYYY or DD/MM/YY
  const dmyMatch = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (dmyMatch) {
    let yr = Number(dmyMatch[3]);
    if (yr < 100) yr += 2000;
    return `${yr}-${pad2(dmyMatch[2])}-${pad2(dmyMatch[1])}`;
  }
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) {
    return `${parsed.getFullYear()}-${pad2(parsed.getMonth() + 1)}-${pad2(parsed.getDate())}`;
  }
  return s;
}

export function formatExcelTime(val) {
  if (val === null || val === undefined || val === "") return "";
  if (typeof val === "number" && val >= 0 && val < 1.5) {
    const frac = val % 1;
    const totalSecs = Math.round(frac * 86400);
    const hh = Math.floor(totalSecs / 3600) % 24;
    const mm = Math.floor((totalSecs % 3600) / 60);
    const ss = totalSecs % 60;
    return `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`;
  }
  const s = String(val).trim();
  const timeMatch = s.match(/(\d{1,2}:\d{2}(?::\d{2})?)/);
  return timeMatch ? timeMatch[1] : s;
}

function detectColumns(headerRow) {
  const cols = {
    facility: 0,
    date: 1,
    vehicle: 2,
    account: 3,
    chit: 4,
    time_in: 5,
    time_out: 6,
    waste_depth: 7,
    weight_in: 8,
    weight_out: 9,
    net_weight: 10,
  };
  if (!Array.isArray(headerRow)) return cols;
  headerRow.forEach((cell, idx) => {
    const h = String(cell || "")
      .replace(/_x000D_/g, "")
      .toLowerCase();
    if (h.includes("facility") || h.includes("設施")) cols.facility = idx;
    else if (h.includes("date") || h.includes("交易日期")) cols.date = idx;
    else if (h.includes("vehicle") || h.includes("車牌")) cols.vehicle = idx;
    else if (h.includes("account") || h.includes("帳戶")) cols.account = idx;
    else if (h.includes("chit no") || h.includes("入帳票編號")) cols.chit = idx;
    else if (h.includes("time-in") || h.includes("進入時間")) cols.time_in = idx;
    else if (h.includes("time-out") || h.includes("離開時間")) cols.time_out = idx;
    else if (h.includes("depth") || h.includes("深度")) cols.waste_depth = idx;
    else if (h.includes("weight-in") || h.includes("入閘重量")) cols.weight_in = idx;
    else if (h.includes("weight-out") || h.includes("出閘重量")) cols.weight_out = idx;
    else if (h.includes("net weight") || h.includes("淨重量")) cols.net_weight = idx;
  });
  return cols;
}

/**
 * Parse a raw EPD transaction workbook (.xls or .xlsx)
 * @param {ArrayBuffer} arrayBuffer
 * @param {string} filename
 * @param {Set<string>|null} validAccounts - null means accept all accounts
 */
export function parseEpdWorkbook(arrayBuffer, filename, validAccounts = null) {
  if (!window.XLSX) {
    throw new Error("SheetJS (XLSX) library is not loaded.");
  }
  const wb = window.XLSX.read(arrayBuffer, { type: "array", raw: true });
  const records = [];
  const sheetStats = {};

  for (const sheetName of wb.SheetNames) {
    if (!APP_CONFIG.RELEVANT_SHEETS.includes(sheetName)) continue;
    const ws = wb.Sheets[sheetName];
    const rows = window.XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" });
    if (!rows || rows.length < 2) continue;

    const cols = detectColumns(rows[0]);
    const normSheet = normalizeFacility(sheetName);
    let matchedInSheet = 0;

    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      if (!row || row.length < 5) continue;

      const accountId = normalizeId(row[cols.account]);
      if (!accountId) continue;
      if (validAccounts && validAccounts.size > 0 && !validAccounts.has(accountId)) {
        continue;
      }

      const chitNo = normalizeId(row[cols.chit]);
      if (!chitNo) continue;

      const rawFacility = String(row[cols.facility] || sheetName).trim();
      const facility = normalizeFacility(rawFacility || normSheet);

      records.push({
        chit_no: chitNo,
        account_id: accountId,
        facility,
        raw_facility: rawFacility || sheetName,
        date: formatExcelDate(row[cols.date]),
        vehicle_no: String(row[cols.vehicle] || "").trim(),
        time_in: formatExcelTime(row[cols.time_in]),
        time_out: formatExcelTime(row[cols.time_out]),
        waste_depth: toFloat(row[cols.waste_depth]),
        weight_in: toFloat(row[cols.weight_in]),
        weight_out: toFloat(row[cols.weight_out]),
        net_weight: round2(toFloat(row[cols.net_weight])),
        source_file: filename,
      });
      matchedInSheet++;
    }
    if (matchedInSheet > 0) {
      sheetStats[normSheet] = (sheetStats[normSheet] || 0) + matchedInSheet;
    }
  }

  return { records, sheetStats, totalSheetsScanned: wb.SheetNames.length };
}

/**
 * Parse an existing Site Waste Flow Table (.xlsx) to migrate historical chits & Summary
 */
export function parseSiteWasteFlowWorkbook(arrayBuffer, filename, fallbackAccountId) {
  if (!window.XLSX) {
    throw new Error("SheetJS (XLSX) library is not loaded.");
  }
  const wb = window.XLSX.read(arrayBuffer, { type: "array", raw: true });
  const records = [];
  const sheetStats = {};

  for (const sheetName of wb.SheetNames) {
    const norm = normalizeFacility(sheetName);
    if (
      !APP_CONFIG.LANDFILL_SHEETS.has(norm) &&
      !APP_CONFIG.PUBLIC_FILL_SHEETS.has(norm)
    ) {
      continue;
    }
    const ws = wb.Sheets[sheetName];
    const rows = window.XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" });
    if (!rows || rows.length < 2) continue;

    const cols = detectColumns(rows[0]);
    let count = 0;

    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      if (!row || row.length < 5) continue;
      const chitNo = normalizeId(row[cols.chit]);
      if (!chitNo) continue;

      const accountId = normalizeId(row[cols.account]) || normalizeId(fallbackAccountId);
      if (!accountId) continue;

      records.push({
        chit_no: chitNo,
        account_id: accountId,
        facility: norm,
        raw_facility: String(row[cols.facility] || norm).trim(),
        date: formatExcelDate(row[cols.date]),
        vehicle_no: String(row[cols.vehicle] || "").trim(),
        time_in: formatExcelTime(row[cols.time_in]),
        time_out: formatExcelTime(row[cols.time_out]),
        waste_depth: toFloat(row[cols.waste_depth]),
        weight_in: toFloat(row[cols.weight_in]),
        weight_out: toFloat(row[cols.weight_out]),
        net_weight: round2(toFloat(row[cols.net_weight])),
        source_file: filename,
      });
      count++;
    }
    if (count > 0) sheetStats[norm] = count;
  }

  // Also inspect Summary sheet if present
  let summaryFromSheet = null;
  const sumName = wb.SheetNames.find((n) => n === "Summary" || n === "工作表1");
  if (sumName) {
    const sws = wb.Sheets[sumName];
    const srows = window.XLSX.utils.sheet_to_json(sws, { header: 1, defval: "" });
    if (srows && srows.length >= 3) {
      summaryFromSheet = {
        land_trucks: Math.round(toFloat(srows[1]?.[3])),
        land_tonne: round2(toFloat(srows[1]?.[4])),
        pub_trucks: Math.round(toFloat(srows[2]?.[3])),
        pub_tonne: round2(toFloat(srows[2]?.[4])),
      };
    }
  }

  return { records, sheetStats, summaryFromSheet };
}

export function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

/**
 * Compute monthly Waste Flow Table rows from a list of chit records
 */
export function computeMonthlySummary(records) {
  const byMonth = new Map();

  for (const r of records) {
    const ym = r.date && r.date.length >= 7 ? r.date.slice(0, 7) : "Unknown";
    if (!byMonth.has(ym)) {
      byMonth.set(ym, {
        month: ym,
        fb_trucks: 0,
        sf_trucks: 0,
        pf_trucks: 0,
        lf_trucks: 0,
        fb_tonne: 0,
        sf_tonne: 0,
        pf_tonne: 0,
        lf_tonne: 0,
      });
    }
    const bucket = byMonth.get(ym);
    const cat = getFacilityCategory(r.facility);
    const w = toFloat(r.net_weight);
    if (cat === "fill_bank") {
      bucket.fb_trucks += 1;
      bucket.fb_tonne += w;
      bucket.pf_trucks += 1;
      bucket.pf_tonne += w;
    } else if (cat === "sorting_facility") {
      bucket.sf_trucks += 1;
      bucket.sf_tonne += w;
      bucket.pf_trucks += 1;
      bucket.pf_tonne += w;
    } else if (cat === "landfill") {
      bucket.lf_trucks += 1;
      bucket.lf_tonne += w;
    }
  }

  const sorted = Array.from(byMonth.values()).sort((a, b) =>
    a.month.localeCompare(b.month)
  );

  let accFbTrucks = 0;
  let accSfTrucks = 0;
  let accPfTrucks = 0;
  let accLfTrucks = 0;
  let accPfTonne = 0;
  let accLfTonne = 0;

  return sorted.map((m) => {
    m.fb_tonne = round2(m.fb_tonne);
    m.sf_tonne = round2(m.sf_tonne);
    m.pf_tonne = round2(m.pf_tonne);
    m.lf_tonne = round2(m.lf_tonne);

    accFbTrucks += m.fb_trucks;
    accSfTrucks += m.sf_trucks;
    accPfTrucks += m.pf_trucks;
    accLfTrucks += m.lf_trucks;
    accPfTonne = round2(accPfTonne + m.pf_tonne);
    accLfTonne = round2(accLfTonne + m.lf_tonne);

    const est_fee = round2(
      m.fb_tonne * APP_CONFIG.CHARGES_HKD_PER_TONNE.fill_bank +
        m.sf_tonne * APP_CONFIG.CHARGES_HKD_PER_TONNE.sorting_facility +
        m.lf_tonne * APP_CONFIG.CHARGES_HKD_PER_TONNE.landfill
    );

    return {
      ...m,
      acc_fb_trucks: accFbTrucks,
      acc_sf_trucks: accSfTrucks,
      acc_pf_trucks: accPfTrucks,
      acc_lf_trucks: accLfTrucks,
      acc_pf_tonne: accPfTonne,
      acc_lf_tonne: accLfTonne,
      est_fee,
    };
  });
}

/**
 * Build a styled Waste Flow Table .xlsx workbook matching the user's exact reference template:
 * 10 sheets: Summary, SENT, NENT, WENT, OITF, TKO137FB, TKO137SF, TM38FB, TM38SF, 使用說明
 * Returns Promise<ArrayBuffer>
 */
export async function buildWasteFlowWorkbook(records, summaryStats, checkOverweightFn = null) {
  if (window.ExcelJS) {
    return buildStyledWorkbookWithExcelJS(records, summaryStats, checkOverweightFn);
  }
  return buildFallbackWorkbookWithSheetJS(records, summaryStats);
}

async function buildStyledWorkbookWithExcelJS(records, summaryStats, checkOverweightFn = null) {
  const wb = new window.ExcelJS.Workbook();
  wb.creator = "EPD Chit Ticket Record & Checking Web App";
  wb.created = new Date();

  const fontName = "Microsoft JhengHei";
  const thinBorder = {
    top: { style: "thin", color: { argb: "FFD9E2EC" } },
    left: { style: "thin", color: { argb: "FFD9E2EC" } },
    bottom: { style: "thin", color: { argb: "FFD9E2EC" } },
    right: { style: "thin", color: { argb: "FFD9E2EC" } },
  };
  const headerFill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF2B3A4A" } };
  const headerFont = { name: fontName, size: 10, bold: true, color: { argb: "FFFFFFFF" } };
  const bodyFont = { name: fontName, size: 10, color: { argb: "FF1F2937" } };

  // ===================== 1. Summary Sheet =====================
  const wsSum = wb.addWorksheet("Summary", {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  wsSum.columns = [
    { width: 20 },
    { width: 20 },
    { width: 32 },
    { width: 24 },
    { width: 26 },
  ];

  const sumHeaders = [
    "Filling area",
    "No. of Dumptruck",
    "Total weight in the period (tonne)",
    "Accumulate no. of trucks",
    "Accumulated weight (tonne)",
  ];
  const hRow = wsSum.addRow(sumHeaders);
  hRow.height = 28;
  hRow.eachCell((cell) => {
    cell.fill = headerFill;
    cell.font = headerFont;
    cell.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
    cell.border = thinBorder;
  });

  const landRow = wsSum.addRow([
    "Landfill",
    summaryStats.period_land_trucks,
    round2(summaryStats.period_land_tonne),
    summaryStats.acc_land_trucks,
    round2(summaryStats.acc_land_tonne),
  ]);
  landRow.height = 24;
  landRow.eachCell((cell, colNumber) => {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF4EFEA" } };
    cell.font = { name: fontName, size: 10, bold: colNumber === 1 || colNumber >= 4, color: { argb: "FF1F2937" } };
    cell.border = thinBorder;
    cell.alignment = { horizontal: colNumber === 1 ? "left" : "right", vertical: "middle" };
    if (colNumber === 2 || colNumber === 4) cell.numFmt = "#,##0";
    if (colNumber === 3 || colNumber === 5) cell.numFmt = "#,##0.00";
  });

  const pubRow = wsSum.addRow([
    "Public fill",
    summaryStats.period_pub_trucks,
    round2(summaryStats.period_pub_tonne),
    summaryStats.acc_pub_trucks,
    round2(summaryStats.acc_pub_tonne),
  ]);
  pubRow.height = 24;
  pubRow.eachCell((cell, colNumber) => {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFEEF4F1" } };
    cell.font = { name: fontName, size: 10, bold: colNumber === 1 || colNumber >= 4, color: { argb: "FF1F2937" } };
    cell.border = thinBorder;
    cell.alignment = { horizontal: colNumber === 1 ? "left" : "right", vertical: "middle" };
    if (colNumber === 2 || colNumber === 4) cell.numFmt = "#,##0";
    if (colNumber === 3 || colNumber === 5) cell.numFmt = "#,##0.00";
  });

  // Rows 6-9 notes (merged A6:E6 .. A9:E9, fill #F4F6F8)
  const summaryNotes = [
    "說明：B / C 欄為「本期新增」車次與噸數；D / E 欄為「累計」車次與噸數。程式執行更新時會自動計算並寫入。",
    "注意：請勿更改本工作表名稱「Summary」，否則程式無法正確更新摘要數據。",
    "Landfill 包含設施分頁：SENT、NENT、WENT、OITF",
    "Public fill 包含設施分頁：TKO137FB、TKO137SF、TM38FB、TM38SF",
  ];
  summaryNotes.forEach((txt, i) => {
    const rIdx = 6 + i;
    wsSum.mergeCells(`A${rIdx}:E${rIdx}`);
    const cell = wsSum.getCell(`A${rIdx}`);
    cell.value = txt;
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF4F6F8" } };
    cell.font = { name: fontName, size: 9.5, color: { argb: "FF374151" } };
    cell.alignment = { horizontal: "left", vertical: "middle" };
    wsSum.getRow(rIdx).height = 20;
  });

  // ===================== 2-9. Facility Detail Sheets =====================
  const facilityHeaders = [
    "Facility\n設施",
    "Date of transaction\n交易日期",
    "Vehicle No.\n車牌號碼",
    "Account No.\n帳戶編號",
    "Chit No.\n入帳票編號",
    "Time-in\n進入時間",
    "Time-out\n離開時間",
    "Waste depth\n(meter)\n廢物深度\n(米)",
    "Weight-in\n(tonne)\n入閘重量\n(公噸)",
    "Weight-out\n(tonne)\n出閘重量\n(公噸)",
    "Net weight\n(tonne)\n淨重量\n(公噸)",
    "備註 (Remark)",
  ];
  const facilityColWidths = [13, 18, 13, 13, 14, 13, 13, 13, 13, 13, 13, 18];

  for (const fac of APP_CONFIG.EXPORT_FACILITY_SHEETS) {
    const ws = wb.addWorksheet(fac, {
      views: [{ state: "frozen", ySplit: 1 }],
    });
    ws.columns = facilityColWidths.map((w) => ({ width: w }));
    ws.autoFilter = "A1:L1";

    const fhRow = ws.addRow(facilityHeaders);
    fhRow.height = 48;
    fhRow.eachCell((cell) => {
      cell.fill = headerFill;
      cell.font = headerFont;
      cell.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
      cell.border = thinBorder;
    });

    const facRecords = records
      .filter((r) => normalizeFacility(r.facility) === fac)
      .sort((a, b) => (a.date || "").localeCompare(b.date || "") || a.chit_no.localeCompare(b.chit_no));

    facRecords.forEach((r, idx) => {
      const excelRowNum = idx + 2;
      const isOddRow = excelRowNum % 2 === 1;
      const rowFill = {
        type: "pattern",
        pattern: "solid",
        fgColor: { argb: isOddRow ? "FFF7F9FC" : "FFFFFFFF" },
      };

      const ow = checkOverweightFn ? checkOverweightFn(r.vehicle_no, r.weight_in) : null;
      const remarkText =
        ow && ow.status === "overweight"
          ? `超重 +${ow.excess.toFixed(2)}t (許可總重 ${ow.pgvwMax}t)`
          : "";

      const dataRow = ws.addRow([
        r.raw_facility || fac,
        r.date,
        r.vehicle_no,
        r.account_id,
        r.chit_no,
        r.time_in,
        r.time_out,
        toFloat(r.waste_depth),
        toFloat(r.weight_in),
        toFloat(r.weight_out),
        toFloat(r.net_weight),
        remarkText,
      ]);
      dataRow.height = 20;
      dataRow.eachCell((cell, colNumber) => {
        cell.fill = rowFill;
        cell.font =
          colNumber === 12 && remarkText
            ? { name: fontName, size: 10, bold: true, color: { argb: "FFDC2626" } }
            : bodyFont;
        cell.border = thinBorder;
        if (colNumber >= 8 && colNumber <= 11) {
          cell.numFmt = "#,##0.00";
          cell.alignment = { horizontal: "right", vertical: "middle" };
        } else {
          cell.alignment = { horizontal: "center", vertical: "middle" };
        }
      });
    });
  }

  // ===================== 10. 使用說明 Sheet =====================
  const wsGuide = wb.addWorksheet("使用說明");
  wsGuide.columns = [{ width: 22 }, { width: 82 }];
  wsGuide.mergeCells("A1:B1");
  const titleCell = wsGuide.getCell("A1");
  titleCell.value = "EPD 廢料紀錄自動更新工具 - 地盤 Waste Flow Table 標準範本";
  titleCell.fill = headerFill;
  titleCell.font = { name: fontName, size: 12, bold: true, color: { argb: "FFFFFFFF" } };
  titleCell.alignment = { horizontal: "left", vertical: "middle" };
  wsGuide.getRow(1).height = 28;

  const guideRows = [
    ["【重要】", "此檔案由 EPD 廢料入帳票網頁系統依標準範本自動匯出，各設施分頁第 2 列起均為純明細資料，可直接相容桌面版更新工具。"],
    ["必要摘要頁", "Summary（請勿更名）：B / C 欄為本期新增，D / E 欄為累計車次與噸數。"],
    ["Landfill 分頁", "SENT、NENT、WENT、OITF（堆填區明細工作表）。"],
    ["Public fill 分頁", "TKO137FB、TKO137SF、TM38FB、TM38SF（公眾填料區明細工作表）。"],
    ["套用步驟 1", "在網頁「總覽與月報」選擇指定地盤帳戶，按「匯出 Waste Flow Table (.xlsx)」或「備份 .xlsx 至 Google Drive」。"],
    ["套用步驟 2", "如需續接舊有累計基數，可於「匯入 EPD 檔案」上載既有地盤 Excel，或於「帳戶與雲端設定」填寫期初基數。"],
    ["套用步驟 3", "點擊「⚡ 一鍵同步 EPD 最新紀錄」即可自動從全港 EPD 資料庫更新並同步至 Google Drive。"],
    ["雲端備份", "所有設定與紀錄皆儲存於個人 Google Drive 的 EPD_Chits_Records 資料夾。"],
  ];

  guideRows.forEach(([label, desc], i) => {
    const rIdx = 3 + i;
    const row = wsGuide.getRow(rIdx);
    row.getCell(1).value = label;
    row.getCell(2).value = desc;
    row.height = 24;

    row.getCell(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE8EEF5" } };
    row.getCell(1).font = { name: fontName, size: 10, bold: true, color: { argb: "FF1F2937" } };
    row.getCell(1).alignment = { horizontal: "center", vertical: "middle" };
    row.getCell(1).border = thinBorder;

    row.getCell(2).fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: i % 2 === 0 ? "FFF7F9FC" : "FFFFFFFF" },
    };
    row.getCell(2).font = bodyFont;
    row.getCell(2).alignment = { horizontal: "left", vertical: "middle", wrapText: true };
    row.getCell(2).border = thinBorder;
  });

  return await wb.xlsx.writeBuffer();
}

function buildFallbackWorkbookWithSheetJS(records, summaryStats) {
  if (!window.XLSX) {
    throw new Error("ExcelJS / SheetJS library is not loaded.");
  }
  const wb = window.XLSX.utils.book_new();
  const summaryRows = [
    [
      "Filling area",
      "No. of Dumptruck",
      "Total weight in the period (tonne)",
      "Accumulate no. of trucks",
      "Accumulated weight (tonne)",
    ],
    [
      "Landfill",
      summaryStats.period_land_trucks,
      round2(summaryStats.period_land_tonne),
      summaryStats.acc_land_trucks,
      round2(summaryStats.acc_land_tonne),
    ],
    [
      "Public fill",
      summaryStats.period_pub_trucks,
      round2(summaryStats.period_pub_tonne),
      summaryStats.acc_pub_trucks,
      round2(summaryStats.acc_pub_tonne),
    ],
  ];
  window.XLSX.utils.book_append_sheet(wb, window.XLSX.utils.aoa_to_sheet(summaryRows), "Summary");

  const facilityHeaders = [
    "Facility\n設施",
    "Date of transaction\n交易日期",
    "Vehicle No.\n車牌號碼",
    "Account No.\n帳戶編號",
    "Chit No.\n入帳票編號",
    "Time-in\n進入時間",
    "Time-out\n離開時間",
    "Waste depth\n(meter)\n廢物深度\n(米)",
    "Weight-in\n(tonne)\n入閘重量\n(公噸)",
    "Weight-out\n(tonne)\n出閘重量\n(公噸)",
    "Net weight\n(tonne)\n淨重量\n(公噸)",
    "備註 (Remark)",
  ];
  for (const fac of APP_CONFIG.EXPORT_FACILITY_SHEETS) {
    const facRecords = records
      .filter((r) => normalizeFacility(r.facility) === fac)
      .sort((a, b) => (a.date || "").localeCompare(b.date || "") || a.chit_no.localeCompare(b.chit_no));
    const aoa = [
      facilityHeaders,
      ...facRecords.map((r) => [
        r.raw_facility || fac,
        r.date,
        r.vehicle_no,
        r.account_id,
        r.chit_no,
        r.time_in,
        r.time_out,
        r.waste_depth,
        r.weight_in,
        r.weight_out,
        r.net_weight,
        "",
      ]),
    ];
    window.XLSX.utils.book_append_sheet(wb, window.XLSX.utils.aoa_to_sheet(aoa), fac);
  }
  return window.XLSX.write(wb, { bookType: "xlsx", type: "array" });
}

export function triggerDownload(arrayBufferOrString, filename, mimeType) {
  const blob = new Blob([arrayBufferOrString], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
