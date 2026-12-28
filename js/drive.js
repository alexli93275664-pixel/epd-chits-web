// Google Drive API v3 + Google Identity Services (OAuth 2.0) Client
import { APP_CONFIG } from "./config.js";

const DRIVE_API = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";

export class GoogleDriveStorage {
  constructor({ onStatusChange, onLog }) {
    this.accessToken = null;
    this.tokenExpiry = 0;
    this.tokenClient = null;
    this.folderId = null;
    this.dbFileId = null;
    this.clientId =
      localStorage.getItem(APP_CONFIG.STORAGE_KEYS.CLIENT_ID) ||
      APP_CONFIG.DEFAULT_CLIENT_ID ||
      "";
    this.onStatusChange = onStatusChange || (() => {});
    this.onLog = onLog || (() => {});
  }

  setClientId(clientId) {
    this.clientId = (clientId || "").trim();
    localStorage.setItem(APP_CONFIG.STORAGE_KEYS.CLIENT_ID, this.clientId);
    this.tokenClient = null;
  }

  getClientId() {
    return this.clientId;
  }

  isSignedIn() {
    return Boolean(this.accessToken && Date.now() < this.tokenExpiry - 30_000);
  }

  _ensureGisLoaded() {
    if (!window.google || !window.google.accounts || !window.google.accounts.oauth2) {
      throw new Error(
        "Google Identity Services script not loaded yet. Please check your internet connection and refresh."
      );
    }
    if (!this.clientId) {
      throw new Error(
        "Please configure your Google OAuth 2.0 Client ID in the 'Accounts & Drive' tab first."
      );
    }
  }

  signIn() {
    return new Promise((resolve, reject) => {
      try {
        this._ensureGisLoaded();
      } catch (err) {
        reject(err);
        return;
      }

      this.tokenClient = window.google.accounts.oauth2.initTokenClient({
        client_id: this.clientId,
        scope: APP_CONFIG.DRIVE_SCOPE,
        callback: (resp) => {
          if (resp.error) {
            reject(new Error(resp.error_description || resp.error));
            return;
          }
          this.accessToken = resp.access_token;
          const expiresIn = Number(resp.expires_in || 3600);
          this.tokenExpiry = Date.now() + expiresIn * 1000;
          this.folderId = null;
          this.dbFileId = null;
          this.onStatusChange("connected");
          this.onLog("Google Drive OAuth sign-in succeeded.");
          resolve(true);
        },
        error_callback: (err) => {
          reject(new Error(err?.message || "Google sign-in popup closed or failed."));
        },
      });

      this.tokenClient.requestAccessToken({ prompt: "" });
    });
  }

  signOut() {
    if (this.accessToken && window.google?.accounts?.oauth2) {
      try {
        window.google.accounts.oauth2.revoke(this.accessToken, () => {});
      } catch (_) {}
    }
    this.accessToken = null;
    this.tokenExpiry = 0;
    this.folderId = null;
    this.dbFileId = null;
    this.onStatusChange("disconnected");
    this.onLog("Signed out from Google Drive.");
  }

  async _fetchDrive(url, options = {}) {
    if (!this.isSignedIn()) {
      throw new Error("Not signed in to Google Drive (or token expired). Please sign in again.");
    }
    const headers = new Headers(options.headers || {});
    headers.set("Authorization", `Bearer ${this.accessToken}`);
    const res = await fetch(url, { ...options, headers });
    if (res.status === 401) {
      this.accessToken = null;
      this.tokenExpiry = 0;
      this.onStatusChange("disconnected");
      throw new Error("Google Drive session expired. Please sign in again.");
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`Google Drive API error (${res.status}): ${errText.slice(0, 200)}`);
    }
    return res;
  }

  async ensureAppFolder() {
    if (this.folderId) return this.folderId;

    const q = encodeURIComponent(
      `name='${APP_CONFIG.DRIVE_FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`
    );
    const res = await this._fetchDrive(
      `${DRIVE_API}/files?q=${q}&fields=files(id,name)&spaces=drive`
    );
    const data = await res.json();
    if (data.files && data.files.length > 0) {
      this.folderId = data.files[0].id;
      return this.folderId;
    }

    const createRes = await this._fetchDrive(`${DRIVE_API}/files`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: APP_CONFIG.DRIVE_FOLDER_NAME,
        mimeType: "application/vnd.google-apps.folder",
      }),
    });
    const created = await createRes.json();
    this.folderId = created.id;
    this.onLog(`Created Google Drive folder: ${APP_CONFIG.DRIVE_FOLDER_NAME}`);
    return this.folderId;
  }

  async _findFileInFolder(folderId, filename) {
    const safeName = filename.replace(/'/g, "\\'");
    const q = encodeURIComponent(
      `name='${safeName}' and '${folderId}' in parents and trashed=false`
    );
    const res = await this._fetchDrive(
      `${DRIVE_API}/files?q=${q}&fields=files(id,name,modifiedTime)&spaces=drive`
    );
    const data = await res.json();
    return data.files && data.files.length > 0 ? data.files[0] : null;
  }

  async loadDatabase() {
    this.onStatusChange("syncing");
    try {
      const folderId = await this.ensureAppFolder();
      const file = await this._findFileInFolder(folderId, APP_CONFIG.DRIVE_DB_FILENAME);
      if (!file) {
        this.dbFileId = null;
        this.onStatusChange("connected");
        return null;
      }
      this.dbFileId = file.id;
      const res = await this._fetchDrive(`${DRIVE_API}/files/${file.id}?alt=media`);
      const json = await res.json();
      this.onStatusChange("connected");
      this.onLog(`Loaded database from Google Drive (${APP_CONFIG.DRIVE_DB_FILENAME}).`);
      return json;
    } catch (err) {
      this.onStatusChange(this.isSignedIn() ? "connected" : "disconnected");
      throw err;
    }
  }

  async saveDatabase(dbObject) {
    this.onStatusChange("syncing");
    try {
      const folderId = await this.ensureAppFolder();
      if (!this.dbFileId) {
        const existing = await this._findFileInFolder(folderId, APP_CONFIG.DRIVE_DB_FILENAME);
        if (existing) this.dbFileId = existing.id;
      }

      const content = JSON.stringify(dbObject, null, 2);
      const metadata = this.dbFileId
        ? { name: APP_CONFIG.DRIVE_DB_FILENAME }
        : {
            name: APP_CONFIG.DRIVE_DB_FILENAME,
            parents: [folderId],
            mimeType: "application/json",
          };

      const boundary = "-------epdChitsBoundary" + Date.now();
      const body =
        `--${boundary}\r\n` +
        `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
        `${JSON.stringify(metadata)}\r\n` +
        `--${boundary}\r\n` +
        `Content-Type: application/json\r\n\r\n` +
        `${content}\r\n` +
        `--${boundary}--`;

      const url = this.dbFileId
        ? `${DRIVE_UPLOAD_API}/files/${this.dbFileId}?uploadType=multipart`
        : `${DRIVE_UPLOAD_API}/files?uploadType=multipart`;

      const res = await this._fetchDrive(url, {
        method: this.dbFileId ? "PATCH" : "POST",
        headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
        body,
      });
      const result = await res.json();
      this.dbFileId = result.id;
      this.onStatusChange("connected");
      return result;
    } catch (err) {
      this.onStatusChange(this.isSignedIn() ? "connected" : "disconnected");
      throw err;
    }
  }

  async uploadExcelFile(filename, arrayBuffer) {
    this.onStatusChange("syncing");
    try {
      const folderId = await this.ensureAppFolder();
      const existing = await this._findFileInFolder(folderId, filename);
      const mimeType =
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

      const metadata = existing
        ? { name: filename }
        : { name: filename, parents: [folderId], mimeType };

      const form = new FormData();
      form.append(
        "metadata",
        new Blob([JSON.stringify(metadata)], { type: "application/json" })
      );
      form.append("file", new Blob([arrayBuffer], { type: mimeType }));

      const url = existing
        ? `${DRIVE_UPLOAD_API}/files/${existing.id}?uploadType=multipart`
        : `${DRIVE_UPLOAD_API}/files?uploadType=multipart`;

      const res = await this._fetchDrive(url, {
        method: existing ? "PATCH" : "POST",
        body: form,
      });
      const result = await res.json();
      this.onStatusChange("connected");
      this.onLog(`Uploaded Excel to Google Drive: ${APP_CONFIG.DRIVE_FOLDER_NAME}/${filename}`);
      return result;
    } catch (err) {
      this.onStatusChange(this.isSignedIn() ? "connected" : "disconnected");
      throw err;
    }
  }

  getFolderUrl() {
    if (!this.folderId) return "https://drive.google.com/drive/my-drive";
    return `https://drive.google.com/drive/folders/${this.folderId}`;
  }
}
