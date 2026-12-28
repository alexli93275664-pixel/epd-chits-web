#!/usr/bin/env python3
"""
Fetch public EPD Construction Waste Disposal Charging Scheme (CWDCS) Excel files
from https://www.epd.gov.hk/epd/misc/cdm/scheme.htm (or parse local .xls/.xlsx files)
and build fast, sharded JSON files under data/epd/ for instant any-account lookup on GitHub Pages.
"""

import argparse
import json
import os
import re
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urljoin

import pandas as pd
import requests
from bs4 import BeautifulSoup

EPD_PAGE_URL = "https://www.epd.gov.hk/epd/misc/cdm/scheme.htm"
EPD_KEYWORD = "Construction waste transaction records for Form 1, 2 and 3 accounts"
PGVW_KEYWORD = "Permitted gross vehicle weight"

RELEVANT_SHEETS = [
    "CW--PFBP", "MW--PFRF", "TKO137FB", "TM38--FB",
    "TKO137SF", "TM38--SF", "NENT", "SENT", "WENT", "OITF",
]

SHEET_MAP = {
    "TM38--FB": "TM38FB",
    "TM38--SF": "TM38SF",
}


def normalize_id(val) -> str:
    if val is None:
        return ""
    try:
        if pd.isna(val):
            return ""
    except Exception:
        pass
    s = str(val).strip()
    if not s or s.lower() == "nan":
        return ""
    return s[:-2] if s.endswith(".0") else s


def to_float(val) -> float:
    if val is None:
        return 0.0
    try:
        if pd.isna(val):
            return 0.0
        return round(float(val), 2)
    except Exception:
        return 0.0


def fmt_date(val) -> str:
    if val is None:
        return ""
    try:
        if pd.isna(val):
            return ""
    except Exception:
        pass
    if hasattr(val, "strftime"):
        return val.strftime("%Y-%m-%d")
    s = str(val).strip()
    m = re.match(r"^(\d{4})[-/](\d{1,2})[-/](\d{1,2})", s)
    if m:
        return f"{m.group(1)}-{int(m.group(2)):02d}-{int(m.group(3)):02d}"
    return s[:10]


def fmt_time(val) -> str:
    if val is None:
        return ""
    try:
        if pd.isna(val):
            return ""
    except Exception:
        pass
    if hasattr(val, "strftime"):
        return val.strftime("%H:%M:%S")
    s = str(val).strip()
    m = re.search(r"(\d{1,2}:\d{2}(?::\d{2})?)", s)
    return m.group(1) if m else s


def download_latest_epd_files(download_dir: Path) -> tuple[list[Path], Path | None]:
    download_dir.mkdir(parents=True, exist_ok=True)
    headers = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"}
    print(f"Fetching EPD page: {EPD_PAGE_URL}")
    resp = requests.get(EPD_PAGE_URL, headers=headers, timeout=30)
    resp.raise_for_status()
    resp.encoding = resp.apparent_encoding

    soup = BeautifulSoup(resp.text, "html.parser")
    keyword_node = soup.find(string=re.compile(re.escape(EPD_KEYWORD), re.IGNORECASE))
    search_scope = keyword_node.find_parent(["table", "div", "section", "ul"]) if keyword_node else None
    anchors = (search_scope or soup).find_all("a", href=True)

    excel_links = []
    pgvw_link = None
    for a in anchors:
        href = a["href"].strip()
        if not href.lower().endswith((".xls", ".xlsx")):
            continue
        full_url = urljoin(EPD_PAGE_URL, href)
        link_text = a.get_text(" ", strip=True).lower()
        if "pgvw" in href.lower() or PGVW_KEYWORD.lower() in link_text:
            pgvw_link = full_url
        elif full_url not in excel_links:
            excel_links.append(full_url)

    # Always scan full page for PGVW link in case it sits outside the CWDCS parent block
    if not pgvw_link:
        for a in soup.find_all("a", href=True):
            href = a["href"].strip()
            if not href.lower().endswith((".xls", ".xlsx")):
                continue
            link_text = a.get_text(" ", strip=True).lower()
            if "pgvw" in href.lower() or PGVW_KEYWORD.lower() in link_text:
                pgvw_link = urljoin(EPD_PAGE_URL, href)
                break

    print(f"Found {len(excel_links)} EPD transaction Excel link(s), PGVW link: {pgvw_link or 'None'}")
    saved_files = []
    for url in excel_links:
        filename = os.path.basename(url.split("?")[0])
        dest = download_dir / filename
        if not dest.exists() or dest.stat().st_size == 0:
            print(f"Downloading {filename}...")
            r = requests.get(url, headers=headers, timeout=120)
            r.raise_for_status()
            dest.write_bytes(r.content)
        else:
            print(f"Using cached {filename}")
        saved_files.append(dest)

    pgvw_file = None
    if pgvw_link:
        pgvw_name = os.path.basename(pgvw_link.split("?")[0])
        pgvw_dest = download_dir / pgvw_name
        if not pgvw_dest.exists() or pgvw_dest.stat().st_size == 0:
            print(f"Downloading PGVW file: {pgvw_name}...")
            r = requests.get(pgvw_link, headers=headers, timeout=60)
            r.raise_for_status()
            pgvw_dest.write_bytes(r.content)
        pgvw_file = pgvw_dest

    return saved_files, pgvw_file


def parse_pgvw_to_json(pgvw_file: Path, out_dir: Path):
    """Parse Transport Department Permitted Gross Vehicle Weight (PGVW) Excel into data/epd/pgvw.json"""
    print(f"Parsing PGVW file: {pgvw_file.name}...")
    try:
        engine = "openpyxl" if pgvw_file.suffix.lower() == ".xlsx" else "xlrd"
        df = pd.read_excel(pgvw_file, engine=engine)
    except Exception:
        df = pd.read_excel(pgvw_file)

    vehicles = {}
    if df.shape[1] >= 2:
        for row in df.iloc[:, :2].values.tolist():
            plate = "" if pd.isna(row[0]) else str(row[0]).strip().upper()
            wgt = to_float(row[1])
            if plate and wgt > 0:
                vehicles[plate] = wgt

    out_dir.mkdir(parents=True, exist_ok=True)
    payload = {
        "updated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source_file": pgvw_file.name,
        "total_vehicles": len(vehicles),
        "vehicles": vehicles,
    }
    (out_dir / "pgvw.json").write_text(
        json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )
    print(f"Saved PGVW index: {len(vehicles):,} vehicles -> {out_dir / 'pgvw.json'}")


def parse_epd_files_to_shards(excel_files: list[Path], out_dir: Path, merge_existing: bool = True):
    # account_id -> { chit_no -> compact_row }
    # compact_row: [facility, date, vehicle_no, chit_no, time_in, time_out, depth, w_in, w_out, net_w]
    accounts_map: dict[str, dict[str, list]] = defaultdict(dict)
    source_names = []
    min_date = None
    max_date = None

    # 1. Preserve existing historical records so older dates are not lost when EPD rolls off old files
    if merge_existing and out_dir.exists():
        meta_path = out_dir / "meta.json"
        if meta_path.exists():
            try:
                old_meta = json.loads(meta_path.read_text(encoding="utf-8"))
                for sn in old_meta.get("source_files", []):
                    if sn not in source_names:
                        source_names.append(sn)
            except Exception:
                pass
        for shard_file in out_dir.glob("*.json"):
            if shard_file.name in ("meta.json", "pgvw.json", "raw_archive.json"):
                continue
            try:
                shard_data = json.loads(shard_file.read_text(encoding="utf-8"))
                for acc, rows in shard_data.items():
                    for row in rows:
                        if len(row) >= 10:
                            chit = normalize_id(row[3])
                            if chit:
                                accounts_map[acc][chit] = row
                                d_str = str(row[1] or "")
                                if len(d_str) == 10:
                                    if min_date is None or d_str < min_date:
                                        min_date = d_str
                                    if max_date is None or d_str > max_date:
                                        max_date = d_str
            except Exception:
                pass

    for fpath in sorted(excel_files):
        if fpath.name.startswith("~$") or fpath.suffix.lower() not in (".xls", ".xlsx"):
            continue
        if fpath.name not in source_names:
            source_names.append(fpath.name)
        print(f"Parsing {fpath.name}...")
        try:
            engine = "openpyxl" if fpath.suffix.lower() == ".xlsx" else "xlrd"
            xl = pd.ExcelFile(fpath, engine=engine)
        except Exception:
            xl = pd.ExcelFile(fpath)

        with xl:
            for sheet in RELEVANT_SHEETS:
                if sheet not in xl.sheet_names:
                    continue
                df = pd.read_excel(xl, sheet_name=sheet)
                if df.empty or df.shape[1] < 11:
                    continue
                norm_fac = SHEET_MAP.get(sheet, sheet)
                rows = df.iloc[:, :11].values.tolist()
                for r in rows:
                    acc = normalize_id(r[3])
                    chit = normalize_id(r[4])
                    if not acc or not chit:
                        continue
                    d_str = fmt_date(r[1])
                    if d_str and len(d_str) == 10:
                        if min_date is None or d_str < min_date:
                            min_date = d_str
                        if max_date is None or d_str > max_date:
                            max_date = d_str

                    fac = SHEET_MAP.get(str(r[0] or norm_fac).strip(), str(r[0] or norm_fac).strip())
                    veh = "" if pd.isna(r[2]) else str(r[2]).strip()
                    accounts_map[acc][chit] = [
                        fac or norm_fac,
                        d_str,
                        veh,
                        chit,
                        fmt_time(r[5]),
                        fmt_time(r[6]),
                        to_float(r[7]),
                        to_float(r[8]),
                        to_float(r[9]),
                        to_float(r[10]),
                    ]

    # Shard by 5-digit prefix of account_id for tiny, fast GitHub Pages fetches
    shards: dict[str, dict[str, list]] = defaultdict(dict)
    # Also build reverse chit_no -> account_id index sharded by first 4 digits of chit_no
    chit_shards: dict[str, dict[str, str]] = defaultdict(dict)
    total_records = 0
    for acc, chits_dict in accounts_map.items():
        prefix = acc[:5] if len(acc) >= 5 else acc
        sorted_rows = sorted(chits_dict.values(), key=lambda x: (x[1], x[3]))
        shards[prefix][acc] = sorted_rows
        total_records += len(sorted_rows)
        for chit in chits_dict.keys():
            c_prefix = chit[:4] if len(chit) >= 4 else chit
            chit_shards[c_prefix][chit] = acc

    out_dir.mkdir(parents=True, exist_ok=True)
    # Remove stale account shard files (preserve meta/pgvw/raw_archive)
    for old_f in out_dir.glob("*.json"):
        if old_f.name not in ("meta.json", "pgvw.json", "raw_archive.json"):
            old_f.unlink()

    for prefix, acc_dict in shards.items():
        shard_path = out_dir / f"{prefix}.json"
        shard_path.write_text(
            json.dumps(acc_dict, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )

    chits_dir = out_dir / "chits"
    chits_dir.mkdir(parents=True, exist_ok=True)
    for old_cf in chits_dir.glob("*.json"):
        old_cf.unlink()

    for c_prefix, c_map in chit_shards.items():
        (chits_dir / f"{c_prefix}.json").write_text(
            json.dumps(c_map, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )

    meta = {
        "updated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source_files": source_names,
        "total_records": total_records,
        "total_accounts": len(accounts_map),
        "shard_prefix_len": 5,
        "shard_count": len(shards),
        "chit_prefix_len": 4,
        "chit_shard_count": len(chit_shards),
        "date_min": min_date,
        "date_max": max_date,
        "fields": [
            "facility", "date", "vehicle_no", "chit_no",
            "time_in", "time_out", "waste_depth",
            "weight_in", "weight_out", "net_weight",
        ],
    }
    (out_dir / "meta.json").write_text(
        json.dumps(meta, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    print(
        f"Done! Wrote {total_records:,} records across {len(accounts_map):,} accounts "
        f"into {len(shards)} account shards and {len(chit_shards)} chit shards in {out_dir}"
    )


def main():
    parser = argparse.ArgumentParser(description="Build sharded EPD JSON index for GitHub Pages.")
    parser.add_argument(
        "--local-dir",
        type=str,
        default="",
        help="Optional local directory containing EPD .xls/.xlsx files (skips downloading from epd.gov.hk).",
    )
    parser.add_argument(
        "--out-dir",
        type=str,
        default="data/epd",
        help="Output directory for sharded JSON files.",
    )
    args = parser.parse_args()

    out_dir = Path(args.out_dir)
    pgvw_file = None
    if args.local_dir:
        local_dir = Path(args.local_dir)
        all_files = [f for f in local_dir.iterdir() if f.is_file() and f.suffix.lower() in (".xls", ".xlsx")]
        files = [f for f in all_files if "pgvw" not in f.name.lower()]
        pgvw_candidates = [f for f in all_files if "pgvw" in f.name.lower()]
        if pgvw_candidates:
            pgvw_file = sorted(pgvw_candidates)[-1]
    else:
        files, pgvw_file = download_latest_epd_files(Path(".epd_tmp_downloads"))

    if pgvw_file:
        parse_pgvw_to_json(pgvw_file, out_dir)

    if not files:
        print("No EPD Excel files found.")
        return

    parse_epd_files_to_shards(files, out_dir)


if __name__ == "__main__":
    main()
