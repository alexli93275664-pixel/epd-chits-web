# EPD Chit Ticket Record & Checking Web App
# EPD 廢料入帳票紀錄及核對系統 (GitHub Pages + Google Drive)

A static web application modeled after `EPD_Updater r10.pyw` for tracking, checking, and summarizing Hong Kong EPD Construction Waste Disposal Charging Scheme (CWDCS) chit records.

- **Frontend Hosting**: GitHub Pages (pure static HTML/CSS/JS — zero server, zero build step)
- **Cloud Storage**: Your own **Google Drive** via **Google Drive API v3 (OAuth 2.0)** (`EPD_Chits_Records/epd_chits_db.json` + optional `.xlsx` backups). No project data is ever stored on GitHub.

---

## Features / 主要功能

1. **Upload & Parse EPD Excel Files (`.xls` / `.xlsx`)**
   - Drag-and-drop raw EPD transaction files (`CWDCSYYYYMMDD-YYYYMMDD.xls`) directly in the browser.
   - Automatically scans all relevant EPD facility sheets (`SENT`, `NENT`, `WENT`, `OITF`, `TKO137FB`, `TM38--FB`, `TKO137SF`, `TM38--SF`, etc.), normalizes `TM38--FB → TM38FB` and `TM38--SF → TM38SF`, filters by configured site Account Numbers, and deduplicates by `Chit No.`.
2. **Import Existing Site Waste Flow Table (`.xlsx`)**
   - Migrate your existing Excel workbook (e.g., `VTC Water Sport Center - Waste Flow Table 7052472.xlsx`) in one click, including optional `Summary` baseline offsets.
3. **Dashboard & Monthly Waste Flow Table (`Sum` & `Summary`)**
   - Live KPI cards for **Landfill** (`SENT/NENT/WENT/OITF`), **Public Fill** (`Fill Bank` + `Sorting Facility`), **Period New** vs **Accumulated** trucks & tonnage, and **Estimated Disposal Charges** (HK\$71 / HK\$175 / HK\$200 per tonne).
   - Monthly tonnage trend chart & monthly cumulative table.
   - Export full **Waste Flow Table (`.xlsx`)** locally or upload directly to Google Drive.
4. **Chit Search & Batch Chit Checker**
   - Search & filter records by Chit No., Vehicle No., Facility, Category, Date range, or Period New.
   - **Batch Chit Checker**: paste a list of paper chit numbers from site to instantly see which ones are **Found** in EPD records and which ones are **Missing**.
5. **Bilingual UI (繁體中文 / English)**

---

## Quick Setup Guide / 快速部署教學

### 1. Deploy Frontend to GitHub Pages (免費部署至 GitHub Pages)
1. Create a new repository on GitHub (e.g. `epd-chits-web`).
2. Push all files in this folder to the `main` branch.
3. Go to **Repository Settings → Pages**:
   - **Source**: `Deploy from a branch`
   - **Branch**: `main` / `/ (root)` → click **Save**.
4. Your site will be live at `https://<your-username>.github.io/epd-chits-web/`.

### 2. Set Up Google Drive API (OAuth 2.0 Client ID)
1. Go to [Google Cloud Console](https://console.cloud.google.com/) and create a project (e.g. `EPD-Chits-Web`).
2. Go to **APIs & Services → Library**, search for **Google Drive API**, and click **Enable**.
3. Go to **APIs & Services → OAuth consent screen**:
   - Choose **External** (for personal Gmail) and fill in the app name.
   - Under **Test users**, add your own Gmail address.
4. Go to **APIs & Services → Credentials → + CREATE CREDENTIALS → OAuth client ID**:
   - **Application type**: `Web application`
   - **Authorized JavaScript origins**:
     - `https://<your-username>.github.io`
     - (Optional for local testing) `http://localhost:8080`
5. Copy the generated **Client ID** (`*.apps.googleusercontent.com`).
6. Open the website → **帳戶與雲端設定 (Accounts & Drive)** → paste the Client ID → click **儲存 Client ID** → click **登入 Google Drive**.

> The app only requests the minimal `https://www.googleapis.com/auth/drive.file` scope, meaning it can **only** access the `EPD_Chits_Records` folder and files created by this app.

### 3. Local Preview / 本地預覽
```powershell
cd C:\Users\alex9\.gemini\antigravity\scratch\epd-chits-web
python -m http.server 8080
```
Then open `http://localhost:8080` in your browser.
