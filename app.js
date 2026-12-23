const DEFAULT_EMPLOYEES = [
  { id: "E001", name: "샘플 직원", department: "총무부", shift: "day", pin: "0001" },
];

const SHIFTS = {
  unspecified: { label: "근무조 미정", start: "", end: "" },
  day: { label: "주간", start: "06:00", end: "18:00" },
  night: { label: "야간", start: "18:00", end: "익일 06:00" },
  fridayNight: { label: "금요일 야간", start: "18:00", end: "24:00" },
};
const DEPARTMENTS = ["총무부", "압출실", "가공실", "부서 미정"];
const DEFAULT_EMPLOYEE_BY_ID = new Map(DEFAULT_EMPLOYEES.map((employee) => [employee.id, employee]));
const LEGACY_EMPLOYEE_NAMES = new Set([
  "김민수", "이서연", "박지훈", "최유진", "정현우", "한지민", "오준혁",
  "윤서아", "장도윤", "임하은", "신우진", "조수빈", "배건우",
]);

const STORAGE_KEY = "oneul-attendance-v1";
const EMPLOYEES_KEY = "oneul-employees-v1";
const SETTINGS_KEY = "oneul-settings-v1";
const DEVICE_EMP_KEY = "oneul-my-device-emp-v1";
const DEVICE_AUTH_KEY = "oneul-device-auth-v1";
const LAST_CLOUD_ACTIVITY_KEY = "oneul-last-cloud-activity-v1";
const MONTHLY_CSV_LOG_KEY = "oneul-monthly-csv-log-v1";
const CLOUD_INACTIVITY_WARN_DAYS = 6;
const CLOUD_PHOTO_RETENTION_DAYS = 30;
const OVERNIGHT_MAX_HOURS = 18;

const SUPABASE_SETUP_SQL = `-- Supabase SQL Editor에 붙여넣고 Run을 눌러주세요
create table if not exists public.oneul_sync (
  id text primary key,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on table public.oneul_sync to anon, authenticated;

alter table public.oneul_sync enable row level security;

drop policy if exists "Allow anon read write" on public.oneul_sync;
create policy "Allow anon read write"
  on public.oneul_sync
  for all
  to anon, authenticated
  using (true)
  with check (true);`;

const $ = (selector) => document.querySelector(selector);
const PHOTO_MODES = {
  checkin: "출근 시 실시간 촬영",
  both: "출근·퇴근 모두 실시간 촬영",
  off: "사용 안 함",
};
const PHOTO_MAX_WIDTH = 320;
const PHOTO_JPEG_QUALITY = 0.55;
const INITIAL_SETUP_HASH = (window.location.hash || "").startsWith("#setup=") ? window.location.hash : "";

let employees = loadEmployees();
let byId = new Map(employees.map((employee) => [employee.id, employee]));
let records = loadRecords();
let appliedSetupFromLink = false;
let cloudSyncState = { status: "local", message: "", lastSyncedAt: null };
let settings = loadSettings();
let activeRecordKey = null;
let adminUnlocked = false;
let deferredInstallPrompt = null;
let inappBannerDismissed = false;
let cloudInactivityBannerDismissed = false;
let inactivityWarningInfo = null;
let monthlyCsvBannerDismissed = false;
let lastMonthlyBannerMonth = null;
let lastAutoExportMinuteKey = "";
let toastTimer;
let cloudPushChain = Promise.resolve();
let activeCameraStream = null;
let cameraFacingMode = "user";
let cameraCapturedDataUrl = null;
let cameraResolve = null;

function isStandalonePwa() {
  return Boolean(window.matchMedia?.("(display-mode: standalone)")?.matches || window.navigator.standalone === true);
}

function isKakaoTalk() {
  return /KAKAOTALK/i.test(navigator.userAgent || "");
}

function isInAppBrowser() {
  return /KAKAOTALK|NAVER|FBAN|FBAV|Instagram|Line|DaumApps|BAND/i.test(navigator.userAgent || "");
}

function isAndroid() {
  return /Android/i.test(navigator.userAgent || "");
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function encodeBase64Url(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeBase64Url(encoded) {
  const padded = encoded.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (encoded.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function buildShareSetupUrl(config) {
  const payload = {
    u: String(config.supabaseUrl || "").trim(),
    k: String(config.supabaseKey || "").trim(),
    g: Boolean(config.gpsEnabled),
    la: String(config.gpsLat || "").trim(),
    ln: String(config.gpsLng || "").trim(),
    r: Number(config.gpsRadius) || 300,
    p: ["checkin", "both", "off"].includes(config.photoMode) ? config.photoMode : "off",
  };
  const encoded = encodeBase64Url(JSON.stringify(payload));
  return `${window.location.origin}${window.location.pathname}#setup=${encoded}`;
}

function getExternalBrowserTargetUrl() {
  if (INITIAL_SETUP_HASH) {
    return `${window.location.origin}${window.location.pathname}${window.location.search}${INITIAL_SETUP_HASH}`;
  }
  if (isCloudConfigured() || (settings.gpsLat && settings.gpsLng)) {
    return buildShareSetupUrl(settings);
  }
  return `${window.location.origin}${window.location.pathname}${window.location.search}`;
}

async function openInExternalBrowser() {
  const targetUrl = getExternalBrowserTargetUrl();
  if (isKakaoTalk()) {
    window.location.href = `kakaotalk://web/openExternal?url=${encodeURIComponent(targetUrl)}`;
    return;
  }
  if (isAndroid() && targetUrl.startsWith("https://")) {
    window.location.href = `intent://${targetUrl.replace(/^https?:\/\//, "")}#Intent;scheme=https;package=com.android.chrome;end`;
    return;
  }
  try {
    await navigator.clipboard?.writeText(targetUrl);
  } catch {
    // clipboard unavailable
  }
  showToast("주소가 복사되었습니다. 크롬 또는 Safari 주소창에 붙여넣어 열어 주세요.");
}

function applySetupFromUrlHash(currentSettings) {
  try {
    const hash = window.location.hash || "";
    if (!hash.startsWith("#setup=")) return currentSettings;
    const raw = hash.slice("#setup=".length);
    if (!raw) return currentSettings;
    const parsed = JSON.parse(decodeBase64Url(raw));
    if (!parsed || typeof parsed !== "object") return currentSettings;
    const nextUrl = typeof parsed.u === "string" ? parsed.u.trim() : "";
    const nextKey = typeof parsed.k === "string" ? parsed.k.trim() : "";
    const nextLat = parsed.la !== undefined ? String(parsed.la).trim() : "";
    const nextLng = parsed.ln !== undefined ? String(parsed.ln).trim() : "";
    const next = {
      ...currentSettings,
      supabaseUrl: nextUrl || currentSettings.supabaseUrl,
      supabaseKey: nextKey || currentSettings.supabaseKey,
      gpsEnabled: typeof parsed.g === "boolean" ? parsed.g : currentSettings.gpsEnabled,
      gpsLat: nextLat || currentSettings.gpsLat,
      gpsLng: nextLng || currentSettings.gpsLng,
      gpsRadius: Number(parsed.r) > 0 ? Number(parsed.r) : currentSettings.gpsRadius,
      photoMode: ["checkin", "both", "off"].includes(parsed.p) ? parsed.p : currentSettings.photoMode,
    };
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
    appliedSetupFromLink = true;
    return next;
  } catch (error) {
    console.warn("자동 설정 링크 해석 실패:", error);
    return currentSettings;
  }
}

function defaultPinForId(id) {
  const digits = String(id).replace(/\D/g, "");
  return digits.padStart(4, "0").slice(-4) || "0000";
}

function hashEmployeePin(employeeId, pin) {
  const input = `oneul-auth-v1:${String(employeeId ?? "")}:${String(pin ?? "")}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + ((i + 1) * 31);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function loadDeviceAuth() {
  try {
    const raw = localStorage.getItem(DEVICE_AUTH_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !parsed.employeeId || !parsed.pinSig) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function saveDeviceAuth(employeeId, pin) {
  try {
    const record = {
      employeeId: String(employeeId),
      pinSig: hashEmployeePin(employeeId, pin),
      verifiedAt: new Date().toISOString(),
    };
    localStorage.setItem(DEVICE_AUTH_KEY, JSON.stringify(record));
    return true;
  } catch (error) {
    console.error("기기 인증 저장 실패:", error);
    return false;
  }
}

function clearDeviceAuth() {
  try {
    localStorage.removeItem(DEVICE_AUTH_KEY);
  } catch (error) {
    console.error("기기 인증 해제 실패:", error);
  }
}

function isDeviceAuthenticatedFor(employee) {
  if (!employee) return false;
  const auth = loadDeviceAuth();
  if (!auth || auth.employeeId !== employee.id) return false;
  const expectedPin = employee.pin || defaultPinForId(employee.id);
  if (auth.pinSig !== hashEmployeePin(employee.id, expectedPin)) {
    clearDeviceAuth();
    return false;
  }
  return true;
}

function loadEmployees() {
  try {
    const saved = localStorage.getItem(EMPLOYEES_KEY);
    if (!saved) return DEFAULT_EMPLOYEES.map((emp) => ({ ...emp }));
    const parsed = JSON.parse(saved);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return DEFAULT_EMPLOYEES.map((emp) => ({ ...emp }));
    }
    if (parsed.length === LEGACY_EMPLOYEE_NAMES.size && parsed.every((emp) => LEGACY_EMPLOYEE_NAMES.has(emp.name))) {
      localStorage.removeItem(EMPLOYEES_KEY);
      localStorage.removeItem(STORAGE_KEY);
      return DEFAULT_EMPLOYEES.map((emp) => ({ ...emp }));
    }
    return parsed.map((emp) => {
      const defaults = DEFAULT_EMPLOYEE_BY_ID.get(emp.id);
      const shouldMigrateDepartment = defaults && emp.department === "부서 미정";
      const department = shouldMigrateDepartment ? defaults.department : emp.department;
      const savedShift = shouldMigrateDepartment ? defaults.shift : emp.shift;
      return {
        ...emp,
        department,
        shift: department === "압출실"
          ? (["night", "fridayNight"].includes(savedShift) ? savedShift : "day")
          : "day",
        pin: emp.pin ? String(emp.pin) : defaultPinForId(emp.id),
      };
    });
  } catch (error) {
    console.error("직원 목록을 불러오지 못했습니다.", error);
    return DEFAULT_EMPLOYEES.map((emp) => ({ ...emp }));
  }
}

function saveEmployees(syncCloud = true) {
  try {
    localStorage.setItem(EMPLOYEES_KEY, JSON.stringify(employees));
    byId = new Map(employees.map((employee) => [employee.id, employee]));
    if (syncCloud) pushCloudState({ pushEmployees: true });
    return true;
  } catch (error) {
    console.error("직원 목록 저장 실패:", error);
    return false;
  }
}

function loadSettings() {
  const defaults = {
    supabaseUrl: "",
    supabaseKey: "",
    gpsEnabled: true,
    gpsLat: "",
    gpsLng: "",
    gpsRadius: 300,
    photoMode: "off",
    autoMonthlyCsv: true,
    adminPin: "1234",
  };
  let loaded = defaults;
  try {
    const saved = localStorage.getItem(SETTINGS_KEY);
    if (saved) {
      loaded = { ...defaults, ...JSON.parse(saved) };
      if (!loaded.gpsRadius || loaded.gpsRadius === 200) loaded.gpsRadius = 300;
      if (!["checkin", "both", "off"].includes(loaded.photoMode)) loaded.photoMode = "off";
      loaded.autoMonthlyCsv = loaded.autoMonthlyCsv !== false;
    }
  } catch {
    loaded = defaults;
  }
  const resolved = applySetupFromUrlHash(loaded);
  resolved.supabaseUrl = normalizeSupabaseUrl(resolved.supabaseUrl);
  resolved.supabaseKey = String(resolved.supabaseKey || "").trim();
  resolved.autoMonthlyCsv = resolved.autoMonthlyCsv !== false;
  return resolved;
}

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    updateSyncStatusUI();
    updateGpsStatusUI();
    updateCameraStatusUI();
    return true;
  } catch (error) {
    console.error("설정 저장 실패:", error);
    return false;
  }
}

function localDateKey(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function previousDateKey(date = new Date()) {
  const prev = new Date(date.getTime());
  prev.setDate(prev.getDate() - 1);
  return localDateKey(prev);
}

function recordKey(date, employeeId, shift) {
  return `${date}|${employeeId}|${shift}`;
}

function loadRecords() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (!saved) return {};
    const parsed = JSON.parse(saved);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("저장된 출퇴근 데이터 형식이 올바르지 않습니다.");
    }
    return parsed;
  } catch (error) {
    console.error("출퇴근 기록을 불러오지 못했습니다.", error);
    return {};
  }
}

function getRecordPhotoTimestamp(rec, field = "checkInPhoto") {
  if (!rec || typeof rec !== "object") return 0;
  const candidates =
    field === "checkOutPhoto"
      ? [rec.checkOut, rec.checkIn, rec.updatedAt, rec.editedAt]
      : [rec.checkIn, rec.checkOut, rec.updatedAt, rec.editedAt];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const ms = Date.parse(candidate);
    if (!Number.isNaN(ms) && ms > 0) return ms;
  }
  if (rec.date) {
    const ms = Date.parse(`${rec.date}T23:59:59`);
    if (!Number.isNaN(ms) && ms > 0) return ms;
  }
  return 0;
}

function pruneOldPhotos(maxAgeDays = CLOUD_PHOTO_RETENTION_DAYS, nowMs = Date.now()) {
  const cutoff = nowMs - maxAgeDays * 86400000;
  let pruned = false;
  for (const rec of Object.values(records)) {
    if (!rec || typeof rec !== "object") continue;
    const checkInTime = getRecordPhotoTimestamp(rec, "checkInPhoto");
    if (rec.checkInPhoto && checkInTime > 0 && checkInTime < cutoff) {
      delete rec.checkInPhoto;
      pruned = true;
    }
    const checkOutTime = getRecordPhotoTimestamp(rec, "checkOutPhoto");
    if (rec.checkOutPhoto && checkOutTime > 0 && checkOutTime < cutoff) {
      delete rec.checkOutPhoto;
      pruned = true;
    }
  }
  return pruned;
}

function hasExpiredCloudPhotos(recordMap, retentionDays = CLOUD_PHOTO_RETENTION_DAYS, nowMs = Date.now()) {
  if (!recordMap || typeof recordMap !== "object") return false;
  const cutoff = nowMs - retentionDays * 86400000;
  for (const rec of Object.values(recordMap)) {
    if (!rec || typeof rec !== "object") continue;
    if (rec.checkInPhoto) {
      const ts = getRecordPhotoTimestamp(rec, "checkInPhoto");
      if (ts > 0 && ts < cutoff) return true;
    }
    if (rec.checkOutPhoto) {
      const ts = getRecordPhotoTimestamp(rec, "checkOutPhoto");
      if (ts > 0 && ts < cutoff) return true;
    }
  }
  return false;
}

function buildCloudRecordsPayload(recordMap = records, retentionDays = CLOUD_PHOTO_RETENTION_DAYS, nowMs = Date.now()) {
  const cutoff = nowMs - retentionDays * 86400000;
  const next = {};
  for (const [key, rec] of Object.entries(recordMap || {})) {
    if (!rec || typeof rec !== "object") continue;
    const copy = { ...rec };
    if (copy.checkInPhoto) {
      const ts = getRecordPhotoTimestamp(copy, "checkInPhoto");
      if (ts > 0 && ts < cutoff) delete copy.checkInPhoto;
    }
    if (copy.checkOutPhoto) {
      const ts = getRecordPhotoTimestamp(copy, "checkOutPhoto");
      if (ts > 0 && ts < cutoff) delete copy.checkOutPhoto;
    }
    next[key] = copy;
  }
  return next;
}

function saveRecords(syncCloud = true) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(records));
    if (syncCloud) pushCloudState();
    return true;
  } catch (error) {
    if (pruneOldPhotos(30) || pruneOldPhotos(7)) {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(records));
        if (syncCloud) pushCloudState();
        return true;
      } catch (retryError) {
        console.error("오래된 사진 정리 후에도 저장 실패:", retryError);
      }
    }
    console.error("출퇴근 기록을 저장하지 못했습니다.", error);
    showToast("저장에 실패했습니다. 브라우저 저장 공간을 확인해 주세요.", true);
    return false;
  }
}

function isCloudConfigured() {
  return Boolean(normalizeSupabaseUrl(settings.supabaseUrl) && String(settings.supabaseKey || "").trim());
}

function normalizeSupabaseUrl(url) {
  let trimmed = String(url || "").trim();
  if (!trimmed) return "";
  if (!/^https?:\/\//i.test(trimmed)) {
    trimmed = `https://${trimmed}`;
  }
  return trimmed.replace(/\/rest\/v1.*$/i, "").replace(/\/+$/, "");
}

function isJwtLike(token) {
  return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(String(token || "").trim());
}

function buildSupabaseHeaders(extra = {}) {
  const key = String(settings.supabaseKey || "").trim();
  const headers = {
    apikey: key,
    ...extra,
  };
  if (isJwtLike(key)) {
    headers.Authorization = `Bearer ${key}`;
  }
  return headers;
}

function describeSupabaseError(status = 0, bodyText = "", rawError = null) {
  const key = String(settings.supabaseKey || "").trim();
  if (key.startsWith("sb_secret_")) {
    return "Secret 키(sb_secret_...)는 브라우저에서 차단됩니다. Supabase의 Publishable 키(sb_publishable_...) 또는 anon public 키를 입력해 주세요.";
  }
  if (status === 401) {
    return "인증 실패(HTTP 401): Supabase API Key가 올바르지 않습니다. [Project Settings → API Keys]의 Publishable key(sb_publishable_...) 또는 anon public key를 확인해 주세요.";
  }
  if (status === 404 || /PGRST205|does not exist|Could not find the table/i.test(bodyText)) {
    return "테이블 미생성(HTTP 404): Supabase SQL Editor에서 [📋 초기 테이블 생성 SQL 복사] 내용을 붙여넣고 Run을 먼저 실행해 주세요.";
  }
  if (status === 403 || /42501|row-level security|permission denied/i.test(bodyText)) {
    return "권한 차단(HTTP 403): RLS 정책이 적용되지 않았습니다. [📋 초기 테이블 생성 SQL 복사] 전체를 SQL Editor에서 다시 Run 해 주세요.";
  }
  if (status === 540 || status === 503 || status === 521 || /paused|inactive/i.test(bodyText)) {
    return "프로젝트 일시정지(Paused): 7일 이상 미사용으로 Supabase DB가 멈춰 있습니다. supabase.com에서 [Restore project]를 눌러 복구해 주세요.";
  }
  if (!status) {
    return "서버 연결 실패: 7일 미사용으로 Supabase 프로젝트가 일시정지(Paused)되었거나 URL/인터넷 연결에 문제가 있습니다. [📖 다시 세팅·복구 방법]을 확인해 주세요.";
  }
  const shortBody = String(bodyText || "").replace(/\s+/g, " ").trim().slice(0, 120);
  return `클라우드 통신 오류(HTTP ${status}): ${shortBody || rawError?.message || "알 수 없는 오류"}`;
}

function isSampleOnlyEmployees(list) {
  return Array.isArray(list) && list.length === 1 && list[0]?.id === "E001" && list[0]?.name === "샘플 직원";
}

function setCloudTestResult(message = "", isError = false) {
  const box = $("#cloud-test-result");
  if (!box) return;
  if (!message) {
    box.textContent = "";
    box.classList.add("hidden");
    box.classList.remove("is-error");
    return;
  }
  box.textContent = message;
  box.classList.toggle("is-error", Boolean(isError));
  box.classList.remove("hidden");
}

function getLatestRecordActivityTime(recordMap = records) {
  let latestMs = 0;
  for (const rec of Object.values(recordMap || {})) {
    if (!rec || typeof rec !== "object") continue;
    for (const candidate of [rec.checkOut, rec.checkIn, rec.updatedAt, rec.editedAt]) {
      if (!candidate) continue;
      const ms = Date.parse(candidate);
      if (!Number.isNaN(ms) && ms > latestMs) latestMs = ms;
    }
    if (rec.date) {
      const ms = Date.parse(`${rec.date}T00:00:00`);
      if (!Number.isNaN(ms) && ms > latestMs) latestMs = ms;
    }
  }
  return latestMs;
}

function getLastCloudActivityMs(remoteUpdatedAt = null, recordMap = records) {
  let latestMs = 0;
  try {
    const saved = localStorage.getItem(LAST_CLOUD_ACTIVITY_KEY);
    if (saved) {
      const ms = Date.parse(saved);
      if (!Number.isNaN(ms) && ms > latestMs) latestMs = ms;
    }
  } catch {
    // Ignore storage read failure
  }
  if (remoteUpdatedAt) {
    const remoteMs = Date.parse(remoteUpdatedAt);
    if (!Number.isNaN(remoteMs) && remoteMs > latestMs) latestMs = remoteMs;
  }
  const recordMs = getLatestRecordActivityTime(recordMap);
  if (recordMs > latestMs) latestMs = recordMs;
  return latestMs;
}

function recordCloudActivity(iso = new Date().toISOString()) {
  try {
    localStorage.setItem(LAST_CLOUD_ACTIVITY_KEY, iso);
  } catch {
    // Ignore storage write failure
  }
}

function evaluateCloudInactivity(options = {}) {
  if (!isCloudConfigured()) return null;
  const {
    nowMs = Date.now(),
    remoteUpdatedAt = null,
    recordMap = records,
    connectionFailed = false,
    status = 0,
    bodyText = "",
  } = options;
  const lastMs = getLastCloudActivityMs(remoteUpdatedAt, recordMap);
  const elapsedDays = lastMs > 0 ? Math.max(0, Math.floor((nowMs - lastMs) / 86400000)) : 0;
  const looksPaused =
    Boolean(connectionFailed) &&
    (status === 0 ||
      status === 503 ||
      status === 521 ||
      status === 540 ||
      /paused|inactive/i.test(bodyText || "") ||
      elapsedDays >= CLOUD_INACTIVITY_WARN_DAYS);
  if (looksPaused) {
    return {
      days: Math.max(elapsedDays, 7),
      paused: true,
      lastActivityIso: lastMs ? new Date(lastMs).toISOString() : "",
    };
  }
  if (lastMs > 0 && nowMs - lastMs >= CLOUD_INACTIVITY_WARN_DAYS * 86400000) {
    return {
      days: elapsedDays,
      paused: false,
      lastActivityIso: new Date(lastMs).toISOString(),
    };
  }
  return null;
}

function updateCloudInactivityBanner() {
  const banner = $("#cloud-inactivity-banner");
  if (!banner) return;
  if (!isCloudConfigured() || cloudInactivityBannerDismissed || !inactivityWarningInfo) {
    banner.classList.add("hidden");
    banner.classList.remove("is-paused");
    return;
  }
  const titleEl = $("#inactivity-banner-title");
  const descEl = $("#inactivity-banner-desc");
  const keepaliveBtn = $("#keepalive-sync-button");
  if (inactivityWarningInfo.paused) {
    banner.classList.add("is-paused");
    if (titleEl) {
      titleEl.textContent = "⚠️ 클라우드 DB가 7일 이상 미사용으로 일시정지되었거나 연결되지 않았습니다";
    }
    if (descEl) {
      descEl.textContent =
        "supabase.com 대시보드에서 [Restore project]를 눌러 재개한 뒤 [↻ 지금 접속 유지]를 누르세요. 90일이 지났다면 [📖 다시 세팅·복구 방법]을 확인해 주세요.";
    }
    if (keepaliveBtn) keepaliveBtn.textContent = "↻ 복구 후 다시 연결";
  } else {
    banner.classList.remove("is-paused");
    if (titleEl) {
      titleEl.textContent = `⏰ 클라우드 DB를 ${inactivityWarningInfo.days}일 연속 사용하지 않아 곧 일시정지될 수 있습니다`;
    }
    if (descEl) {
      descEl.textContent =
        "Supabase 무료 플랜은 7일 연속 미사용 시 자동 일시정지됩니다. [↻ 지금 접속 유지] 버튼을 한 번 누르면 타이머가 초기화됩니다.";
    }
    if (keepaliveBtn) keepaliveBtn.textContent = "↻ 지금 접속 유지";
  }
  banner.classList.remove("hidden");
}

function updateSyncStatusUI(overrideState = null) {
  const dot = $("#sync-dot");
  const label = $("#sync-label");
  const note = $("#storage-mode-note");
  const pill = $("#cloud-status-pill");

  if (!isCloudConfigured()) {
    dot.className = "live-dot";
    label.textContent = "로컬 저장";
    if (pill) {
      pill.textContent = "미연결 (로컬 모드)";
      pill.className = "status-badge";
    }
    if (note) {
      note.textContent =
        "현재 이 기기의 브라우저에 저장 중입니다. 전 직원 스마트폰 실시간 연동을 위해 [근태 관리 → 앱·클라우드 설정]에서 클라우드 DB를 연결할 수 있습니다.";
    }
    return;
  }

  const effectiveState = overrideState || cloudSyncState.status;
  if (effectiveState === "syncing") {
    dot.className = "live-dot cloud";
    label.textContent = "동기화 중...";
    if (pill) {
      pill.textContent = "동기화 중...";
      pill.className = "status-badge";
    }
    return;
  }

  if (effectiveState === "error") {
    dot.className = "live-dot error";
    label.textContent = "연동 오류";
    if (pill) {
      pill.textContent = "연결 오류";
      pill.className = "status-badge error";
    }
    if (note) {
      note.textContent = `연동 오류: ${cloudSyncState.message || "클라우드 연결 상태를 확인해 주세요."}`;
    }
    return;
  }

  if (effectiveState === "connected") {
    dot.className = "live-dot cloud";
    label.textContent = "클라우드 연동";
    if (pill) {
      pill.textContent = `클라우드 연결됨 (${employees.length}명)`;
      pill.className = "status-badge present";
    }
    if (note) {
      const syncedTimeText = cloudSyncState.lastSyncedAt ? formatTime(cloudSyncState.lastSyncedAt) : "방금";
      note.textContent = `클라우드 DB(Supabase) 정상 연동 중 · 직원 ${employees.length}명 (최근 동기화 ${syncedTimeText}).`;
    }
    return;
  }

  dot.className = "live-dot cloud";
  label.textContent = "연결 확인 중";
  if (pill) {
    pill.textContent = "연결 확인 중";
    pill.className = "status-badge";
  }
  if (note) {
    note.textContent = "클라우드 DB(Supabase) 연결을 확인하고 있습니다.";
  }
}

function mergeHistory(localHistory, remoteHistory) {
  const seen = new Set();
  const combined = [];
  for (const item of [...(Array.isArray(remoteHistory) ? remoteHistory : []), ...(Array.isArray(localHistory) ? localHistory : [])]) {
    if (!item || typeof item !== "object") continue;
    const dedupeKey = `${item.at || ""}|${item.reason || ""}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    combined.push(item);
  }
  combined.sort((a, b) => String(a.at || "").localeCompare(String(b.at || "")));
  return combined;
}

function mergeSingleRecord(localRec, remoteRec) {
  if (!localRec) return { ...remoteRec };
  if (!remoteRec) return { ...localRec };

  const localEdited = localRec.editedAt ? Date.parse(localRec.editedAt) || 0 : 0;
  const remoteEdited = remoteRec.editedAt ? Date.parse(remoteRec.editedAt) || 0 : 0;
  const mergedHistory = mergeHistory(localRec.history, remoteRec.history);
  const latestUpdated =
    String(localRec.updatedAt || "") >= String(remoteRec.updatedAt || "")
      ? (localRec.updatedAt || new Date().toISOString())
      : (remoteRec.updatedAt || new Date().toISOString());

  if (localEdited > 0 || remoteEdited > 0) {
    const primary = localEdited >= remoteEdited ? localRec : remoteRec;
    const secondary = localEdited >= remoteEdited ? remoteRec : localRec;
    return {
      ...secondary,
      ...primary,
      checkInGps: primary.checkIn ? (primary.checkInGps || secondary.checkInGps || null) : null,
      checkOutGps: primary.checkOut ? (primary.checkOutGps || secondary.checkOutGps || null) : null,
      checkInPhoto: primary.checkIn ? (primary.checkInPhoto || secondary.checkInPhoto || null) : null,
      checkOutPhoto: primary.checkOut ? (primary.checkOutPhoto || secondary.checkOutPhoto || null) : null,
      history: mergedHistory,
      editedAt: primary.editedAt || secondary.editedAt || null,
      updatedAt: latestUpdated,
    };
  }

  let checkIn = localRec.checkIn || remoteRec.checkIn || null;
  let checkInGps = localRec.checkInGps || remoteRec.checkInGps || null;
  let checkInPhoto = localRec.checkInPhoto || remoteRec.checkInPhoto || null;
  if (localRec.checkIn && remoteRec.checkIn) {
    const preferLocal = Date.parse(localRec.checkIn) <= Date.parse(remoteRec.checkIn);
    checkIn = preferLocal ? localRec.checkIn : remoteRec.checkIn;
    checkInGps = preferLocal ? (localRec.checkInGps || remoteRec.checkInGps || null) : (remoteRec.checkInGps || localRec.checkInGps || null);
    checkInPhoto = preferLocal ? (localRec.checkInPhoto || remoteRec.checkInPhoto || null) : (remoteRec.checkInPhoto || localRec.checkInPhoto || null);
  }

  let checkOut = localRec.checkOut || remoteRec.checkOut || null;
  let checkOutGps = localRec.checkOutGps || remoteRec.checkOutGps || null;
  let checkOutPhoto = localRec.checkOutPhoto || remoteRec.checkOutPhoto || null;
  if (localRec.checkOut && remoteRec.checkOut) {
    const preferLocal = Date.parse(localRec.checkOut) >= Date.parse(remoteRec.checkOut);
    checkOut = preferLocal ? localRec.checkOut : remoteRec.checkOut;
    checkOutGps = preferLocal ? (localRec.checkOutGps || remoteRec.checkOutGps || null) : (remoteRec.checkOutGps || localRec.checkOutGps || null);
    checkOutPhoto = preferLocal ? (localRec.checkOutPhoto || remoteRec.checkOutPhoto || null) : (remoteRec.checkOutPhoto || localRec.checkOutPhoto || null);
  }

  return {
    ...remoteRec,
    ...localRec,
    checkIn,
    checkOut,
    checkInGps,
    checkOutGps,
    checkInPhoto,
    checkOutPhoto,
    history: mergedHistory,
    updatedAt: latestUpdated,
  };
}

function mergeRecordMaps(localMap, remoteMap) {
  const merged = {};
  const allKeys = new Set([
    ...Object.keys(remoteMap || {}),
    ...Object.keys(localMap || {}),
  ]);
  for (const key of allKeys) {
    merged[key] = mergeSingleRecord(localMap?.[key], remoteMap?.[key]);
  }
  return merged;
}

function applyRemoteSettings(remote) {
  let changed = false;
  if (remote.gps && typeof remote.gps === "object") {
    settings.gpsEnabled = Boolean(remote.gps.gpsEnabled);
    settings.gpsLat = remote.gps.gpsLat ?? settings.gpsLat;
    settings.gpsLng = remote.gps.gpsLng ?? settings.gpsLng;
    settings.gpsRadius = remote.gps.gpsRadius ?? settings.gpsRadius;
    changed = true;
  }
  if (remote.camera && typeof remote.camera === "object") {
    if (["checkin", "both", "off"].includes(remote.camera.photoMode)) {
      settings.photoMode = remote.camera.photoMode;
      changed = true;
    }
  }
  if (remote.backup && typeof remote.backup === "object" && typeof remote.backup.autoMonthlyCsv === "boolean") {
    settings.autoMonthlyCsv = remote.backup.autoMonthlyCsv;
    changed = true;
  }
  if (changed) saveSettings();
}

async function fetchRemoteSyncRow() {
  const key = String(settings.supabaseKey || "").trim();
  if (key.startsWith("sb_secret_")) {
    const err = new Error("Secret key blocked in browser");
    err.status = 401;
    err.bodyText = "sb_secret_";
    throw err;
  }
  const baseUrl = normalizeSupabaseUrl(settings.supabaseUrl);
  const response = await fetch(`${baseUrl}/rest/v1/oneul_sync?id=eq.main&select=data,updated_at`, {
    headers: buildSupabaseHeaders(),
  });
  if (!response.ok) {
    const bodyText = await response.text().catch(() => "");
    const err = new Error(`HTTP ${response.status}`);
    err.status = response.status;
    err.bodyText = bodyText;
    throw err;
  }
  const rows = await response.json();
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
}

async function pullCloudState(silent = true) {
  if (!isCloudConfigured()) {
    cloudSyncState = { status: "local", message: "", lastSyncedAt: null };
    inactivityWarningInfo = null;
    updateSyncStatusUI();
    updateCloudInactivityBanner();
    return false;
  }
  updateSyncStatusUI("syncing");
  try {
    const row = await fetchRemoteSyncRow();
    if (row && row.data) {
      const remote = row.data;
      const remoteHadExpiredPhotos = Boolean(
        remote.records && hasExpiredCloudPhotos(remote.records, CLOUD_PHOTO_RETENTION_DAYS)
      );
      if (remote.records && typeof remote.records === "object") {
        records = mergeRecordMaps(records, remote.records);
        saveRecords(false);
      }
      const warningBeforeUpdate = evaluateCloudInactivity({
        remoteUpdatedAt: row.updated_at || null,
        recordMap: remote.records || records,
      });
      if (warningBeforeUpdate) {
        inactivityWarningInfo = warningBeforeUpdate;
        updateCloudInactivityBanner();
      } else {
        recordCloudActivity(row.updated_at || new Date().toISOString());
        inactivityWarningInfo = null;
        updateCloudInactivityBanner();
      }
      let needPushLocalEmployees = false;
      if (Array.isArray(remote.employees) && remote.employees.length > 0) {
        if (isSampleOnlyEmployees(remote.employees) && !isSampleOnlyEmployees(employees)) {
          needPushLocalEmployees = true;
        } else {
          employees = remote.employees;
          saveEmployees(false);
          populateEmployeeSelect();
        }
      } else if (!isSampleOnlyEmployees(employees)) {
        needPushLocalEmployees = true;
      }
      applyRemoteSettings(remote);
      updateEmployeeCard();
      updateSummary();
      renderTable();
      if (needPushLocalEmployees || remoteHadExpiredPhotos) {
        const pushed = await pushCloudState({
          pushEmployees: needPushLocalEmployees,
          keepInactivityWarning: Boolean(inactivityWarningInfo),
        });
        if (!pushed) return false;
      }
    } else {
      const pushed = await pushCloudState({ pushEmployees: true, pushSettings: true });
      if (!pushed) return false;
    }
    cloudSyncState = { status: "connected", message: "", lastSyncedAt: new Date().toISOString() };
    updateSyncStatusUI("connected");
    if (!silent) showToast(`클라우드 DB와 동기화했습니다. (직원 ${employees.length}명)`);
    return true;
  } catch (error) {
    console.error("클라우드 동기화 실패:", error);
    const reason = describeSupabaseError(error?.status, error?.bodyText, error);
    cloudSyncState = { status: "error", message: reason, lastSyncedAt: null };
    updateSyncStatusUI("error");
    const inactivity = evaluateCloudInactivity({
      connectionFailed: true,
      status: error?.status || 0,
      bodyText: error?.bodyText || error?.message || "",
    });
    if (inactivity) {
      inactivityWarningInfo = inactivity;
      updateCloudInactivityBanner();
    }
    if ($("#settings-dialog")?.open) {
      setCloudTestResult(reason, true);
    }
    if (!silent) showToast(reason, true);
    return false;
  }
}

function pushCloudState(options = {}) {
  if (!isCloudConfigured()) return Promise.resolve(false);
  const run = async () => {
    const baseUrl = normalizeSupabaseUrl(settings.supabaseUrl);
    const { pushEmployees = false, pushSettings = false, keepInactivityWarning = false } = options;
    const maxAttempts = 3;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const remoteRow = await fetchRemoteSyncRow();
        const remoteData = remoteRow?.data && typeof remoteRow.data === "object" ? remoteRow.data : null;

        if (remoteData?.records && typeof remoteData.records === "object") {
          records = mergeRecordMaps(records, remoteData.records);
          saveRecords(false);
        }

        const shouldPushEmployees =
          pushEmployees ||
          (!isSampleOnlyEmployees(employees) &&
            (!Array.isArray(remoteData?.employees) ||
              remoteData.employees.length === 0 ||
              isSampleOnlyEmployees(remoteData.employees)));

        const nextEmployees = shouldPushEmployees
          ? employees
          : (Array.isArray(remoteData?.employees) && remoteData.employees.length > 0 ? remoteData.employees : employees);

        const nextGps = pushSettings
          ? {
              gpsEnabled: settings.gpsEnabled,
              gpsLat: settings.gpsLat,
              gpsLng: settings.gpsLng,
              gpsRadius: settings.gpsRadius,
            }
          : (remoteData?.gps || {
              gpsEnabled: settings.gpsEnabled,
              gpsLat: settings.gpsLat,
              gpsLng: settings.gpsLng,
              gpsRadius: settings.gpsRadius,
            });

        const nextCamera = pushSettings
          ? { photoMode: settings.photoMode }
          : (remoteData?.camera || { photoMode: settings.photoMode });

        const nextBackup = pushSettings
          ? { autoMonthlyCsv: settings.autoMonthlyCsv !== false }
          : (remoteData?.backup || { autoMonthlyCsv: settings.autoMonthlyCsv !== false });

        const cloudRecords = buildCloudRecordsPayload(records, CLOUD_PHOTO_RETENTION_DAYS);

        const nextData = {
          records: cloudRecords,
          employees: nextEmployees,
          gps: nextGps,
          camera: nextCamera,
          backup: nextBackup,
        };
        const nextUpdatedAt = new Date().toISOString();

        if (remoteRow && remoteRow.updated_at) {
          const patchRes = await fetch(
            `${baseUrl}/rest/v1/oneul_sync?id=eq.main&updated_at=eq.${encodeURIComponent(remoteRow.updated_at)}`,
            {
              method: "PATCH",
              headers: buildSupabaseHeaders({
                "Content-Type": "application/json",
                Prefer: "return=representation",
              }),
              body: JSON.stringify({ data: nextData, updated_at: nextUpdatedAt }),
            }
          );
          if (!patchRes.ok) {
            const bodyText = await patchRes.text().catch(() => "");
            const err = new Error(`PATCH HTTP ${patchRes.status}`);
            err.status = patchRes.status;
            err.bodyText = bodyText;
            throw err;
          }
          const updatedRows = await patchRes.json();
          if (Array.isArray(updatedRows) && updatedRows.length > 0) {
            if (!shouldPushEmployees && Array.isArray(remoteData?.employees) && remoteData.employees.length > 0) {
              employees = remoteData.employees;
              saveEmployees(false);
              populateEmployeeSelect();
            }
            if (!pushSettings && remoteData) applyRemoteSettings(remoteData);
            recordCloudActivity(nextUpdatedAt);
            if (!keepInactivityWarning) {
              inactivityWarningInfo = null;
              cloudInactivityBannerDismissed = false;
              updateCloudInactivityBanner();
            }
            cloudSyncState = { status: "connected", message: "", lastSyncedAt: new Date().toISOString() };
            updateSyncStatusUI("connected");
            updateEmployeeCard();
            updateSummary();
            renderTable();
            return true;
          }
          // Concurrent write detected between GET and PATCH; retry with fresh merge
          continue;
        }

        const postRes = await fetch(`${baseUrl}/rest/v1/oneul_sync`, {
          method: "POST",
          headers: buildSupabaseHeaders({
            "Content-Type": "application/json",
            Prefer: "resolution=merge-duplicates",
          }),
          body: JSON.stringify({ id: "main", data: nextData, updated_at: nextUpdatedAt }),
        });
        if (!postRes.ok) {
          const bodyText = await postRes.text().catch(() => "");
          const err = new Error(`POST HTTP ${postRes.status}`);
          err.status = postRes.status;
          err.bodyText = bodyText;
          throw err;
        }
        recordCloudActivity(nextUpdatedAt);
        if (!keepInactivityWarning) {
          inactivityWarningInfo = null;
          cloudInactivityBannerDismissed = false;
          updateCloudInactivityBanner();
        }
        cloudSyncState = { status: "connected", message: "", lastSyncedAt: new Date().toISOString() };
        updateSyncStatusUI("connected");
        return true;
      } catch (error) {
        console.error(`클라우드 병합 저장 실패 (시도 ${attempt}/${maxAttempts}):`, error);
        if (attempt === maxAttempts || error?.status) {
          const reason = describeSupabaseError(error?.status, error?.bodyText, error);
          cloudSyncState = { status: "error", message: reason, lastSyncedAt: null };
          updateSyncStatusUI("error");
          const inactivity = evaluateCloudInactivity({
            connectionFailed: true,
            status: error?.status || 0,
            bodyText: error?.bodyText || error?.message || "",
          });
          if (inactivity) {
            inactivityWarningInfo = inactivity;
            updateCloudInactivityBanner();
          }
          if ($("#settings-dialog")?.open) {
            setCloudTestResult(reason, true);
          }
          return false;
        }
      }
    }
    return false;
  };

  cloudPushChain = cloudPushChain.then(run, run);
  return cloudPushChain;
}

function formatTime(value, baseDate = null) {
  if (!value) return "기록 전";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "기록 전";
  const timeStr = new Intl.DateTimeFormat("ko-KR", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
  if (baseDate && localDateKey(date) !== baseDate) {
    return `익일 ${timeStr}`;
  }
  return timeStr;
}

function formatDate(dateString) {
  return new Intl.DateTimeFormat("ko-KR", {
    month: "long",
    day: "numeric",
    weekday: "short",
  }).format(new Date(`${dateString}T12:00:00`));
}

function resolveActiveRecord(employeeId, shift, now = new Date()) {
  const today = localDateKey(now);
  const todayKey = recordKey(today, employeeId, shift);
  if (records[todayKey]) {
    return { key: todayKey, record: records[todayKey], date: today, isOvernight: false };
  }

  const yesterday = previousDateKey(now);
  const yesterdayKey = recordKey(yesterday, employeeId, shift);
  const yesterdayRec = records[yesterdayKey];
  if (yesterdayRec && yesterdayRec.checkIn && !yesterdayRec.checkOut) {
    const elapsedHours = (now.getTime() - new Date(yesterdayRec.checkIn).getTime()) / 3600000;
    if (elapsedHours >= 0 && elapsedHours <= OVERNIGHT_MAX_HOURS) {
      return { key: yesterdayKey, record: yesterdayRec, date: yesterday, isOvernight: true };
    }
  }

  return { key: todayKey, record: null, date: today, isOvernight: false };
}

function todayRecords() {
  const today = localDateKey();
  const yesterday = previousDateKey();
  const now = Date.now();
  return Object.entries(records).filter(([key, rec]) => {
    if (key.startsWith(`${today}|`)) return true;
    if (key.startsWith(`${yesterday}|`) && rec?.checkIn && !rec?.checkOut) {
      const elapsedHours = (now - new Date(rec.checkIn).getTime()) / 3600000;
      return elapsedHours >= 0 && elapsedHours <= OVERNIGHT_MAX_HOURS;
    }
    return false;
  });
}

function updateClock() {
  const now = new Date();
  $("#current-date").textContent = new Intl.DateTimeFormat("ko-KR", {
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "short",
  }).format(now);
  $("#current-time").textContent = new Intl.DateTimeFormat("ko-KR", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(now);
  const todayFormatted = formatDate(localDateKey(now));
  $("#today-label").textContent = todayFormatted;
  const mobileDate = $("#mobile-date");
  if (mobileDate) mobileDate.textContent = todayFormatted;

  const minuteKey = `${localDateKey(now)} ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  if (minuteKey !== lastAutoExportMinuteKey) {
    lastAutoExportMinuteKey = minuteKey;
    if (adminUnlocked) checkAutoMonthlyCsvExport(now);
  }
}

function selectedEmployee() {
  return byId.get($("#employee-select").value);
}

function updatePinAuthUI(employee) {
  const isVerified = isDeviceAuthenticatedFor(employee);
  const label = $("#pin-field-label");
  const inputWrap = $("#pin-input-wrap");
  const authBox = $("#device-auth-box");
  const authText = $("#device-auth-text");
  const pinInput = $("#employee-pin");

  if (label) {
    label.textContent = isVerified ? "본인 인증 상태" : "본인 확인 PIN (4자리)";
  }
  if (inputWrap) inputWrap.classList.toggle("hidden", isVerified);
  if (authBox) authBox.classList.toggle("hidden", !isVerified);
  if (pinInput) {
    pinInput.disabled = isVerified;
    pinInput.required = !isVerified;
  }
  if (authText && isVerified && employee) {
    authText.textContent = `${employee.name} 님 스마트폰 인증됨 · PIN 없이 원터치`;
  }
  return isVerified;
}

function updateEmployeeCard() {
  const employee = selectedEmployee();
  const isDeviceVerified = updatePinAuthUI(employee);
  const isExtrusion = employee?.department === "압출실";
  const shiftSelect = $("#shift-select");
  const shiftRow = $("#shift-row");
  if (!isExtrusion) {
    shiftSelect.value = "day";
  } else if (!["day", "night", "fridayNight"].includes(shiftSelect.value)) {
    shiftSelect.value = ["night", "fridayNight"].includes(employee.shift) ? employee.shift : "day";
  }
  shiftSelect.disabled = !isExtrusion;
  if (shiftRow) shiftRow.classList.toggle("hidden", !isExtrusion);
  const shift = isExtrusion ? shiftSelect.value : "day";
  $("#employee-department").textContent = employee ? employee.department : "부서를 선택해 주세요";
  $("#employee-shift").textContent = isExtrusion
    ? `${SHIFTS[shift].label} · ${SHIFTS[shift].start}–${SHIFTS[shift].end}`
    : "주간";

  const resolved = employee
    ? resolveActiveRecord(employee.id, shift)
    : { record: null, date: localDateKey(), isOvernight: false };
  const { record, date, isOvernight } = resolved;

  const overnightBanner = $("#overnight-banner");
  if (isOvernight && record) {
    overnightBanner.classList.remove("hidden");
    $("#overnight-banner-text").textContent = `전일(${formatDate(date)}) ${SHIFTS[shift].label} 출근 기록이 확인되어 퇴근 처리로 연결됩니다.`;
  } else {
    overnightBanner.classList.add("hidden");
  }

  const checkInBtn = $("#check-in-button");
  const checkOutBtn = $("#check-out-button");
  const hasDeptIssue = !employee || employee.department === "부서 미정";
  const hasCheckedIn = Boolean(record?.checkIn);
  const hasCheckedOut = Boolean(record?.checkOut);

  checkInBtn.classList.toggle("recorded", hasCheckedIn);
  checkOutBtn.classList.toggle("recorded", hasCheckedOut);
  checkInBtn.disabled = hasDeptIssue || hasCheckedIn;
  checkOutBtn.disabled = hasDeptIssue || !hasCheckedIn || hasCheckedOut;

  if (hasDeptIssue) {
    $("#check-in-btn-icon").textContent = "!";
    $("#check-in-btn-title").textContent = "출근하기";
    $("#check-in-value").textContent = "부서 지정 필요";
    $("#check-out-btn-icon").textContent = "↙";
    $("#check-out-btn-title").textContent = "퇴근하기";
    $("#check-out-value").textContent = "부서 지정 필요";
    $("#clock-hint").textContent = "관리자가 직원 관리에서 부서를 지정한 뒤 출퇴근을 기록할 수 있습니다.";
    return;
  }

  if (hasCheckedIn) {
    $("#check-in-btn-icon").textContent = "✓";
    $("#check-in-btn-title").textContent = "출근 완료";
    $("#check-in-value").textContent = `${formatTime(record.checkIn, date)} 기록됨`;
  } else {
    $("#check-in-btn-icon").textContent = "↗";
    $("#check-in-btn-title").textContent = "출근하기";
    $("#check-in-value").textContent = "터치하여 출근 인증";
  }

  if (hasCheckedOut) {
    $("#check-out-btn-icon").textContent = "✓";
    $("#check-out-btn-title").textContent = "퇴근 완료";
    $("#check-out-value").textContent = `${formatTime(record.checkOut, date)} 기록됨`;
    $("#clock-hint").textContent = "오늘의 출퇴근 인증이 모두 완료되었습니다. 수고하셨습니다!";
  } else if (hasCheckedIn) {
    $("#check-out-btn-icon").textContent = "↙";
    $("#check-out-btn-title").textContent = isOvernight ? "전일 퇴근하기" : "퇴근하기";
    $("#check-out-value").textContent = "터치하여 퇴근 인증";
    $("#clock-hint").textContent = isDeviceVerified
      ? "인증된 스마트폰입니다. 퇴근 시 오른쪽 [퇴근하기] 버튼만 누르세요."
      : "PIN 4자리를 입력하고 오른쪽 [퇴근하기] 버튼을 누르세요.";
  } else {
    $("#check-out-btn-icon").textContent = "↙";
    $("#check-out-btn-title").textContent = "퇴근하기";
    $("#check-out-value").textContent = "출근 후 활성화";
    $("#clock-hint").textContent = isDeviceVerified
      ? "인증된 스마트폰입니다. 아래 [출근하기] 버튼만 누르면 바로 인증됩니다."
      : "최초 1회 PIN 4자리를 입력하고 [출근하기]를 누르면 다음부터 원터치로 인증됩니다.";
  }
}

function updateSummary() {
  const entries = todayRecords();
  const presentIds = new Set(entries.filter(([, record]) => record.checkIn).map(([, record]) => record.employeeId));
  const completeIds = new Set(
    entries.filter(([, record]) => record.checkIn && record.checkOut).map(([, record]) => record.employeeId)
  );
  const present = presentIds.size;
  const complete = completeIds.size;
  $("#total-count").innerHTML = `${employees.length}<span>명</span>`;
  $("#present-count").innerHTML = `${present}<span>명</span>`;
  $("#left-count").innerHTML = `${complete}<span>명</span>`;
  $("#absent-count").innerHTML = `${Math.max(0, employees.length - present)}<span>명</span>`;
  $("#attendance-progress").textContent = `${present} / ${employees.length}명`;
  $("#progress-bar").style.width = `${employees.length ? Math.min(100, (present / employees.length) * 100) : 0}%`;

  const counts = new Map(DEPARTMENTS.map((department) => [department, { present: 0, total: 0 }]));
  for (const employee of employees) {
    if (!counts.has(employee.department)) {
      counts.set(employee.department, { present: 0, total: 0 });
    }
    counts.get(employee.department).total += 1;
  }
  for (const employeeId of presentIds) {
    const employee = byId.get(employeeId);
    if (employee && counts.has(employee.department)) {
      counts.get(employee.department).present += 1;
    }
  }
  $("#department-list").innerHTML = [...counts.entries()]
    .map(
      ([department, count]) => `
    <div class="department-row">
      <span class="department-name">${department}</span>
      <div class="department-track"><span style="width:${count.total ? (count.present / count.total) * 100 : 0}%"></span></div>
      <span class="department-count"><strong>${count.present}</strong> / ${count.total}명</span>
    </div>`
    )
    .join("");
}

function showToast(message, isError = false) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.toggle("is-error", Boolean(isError));
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toast.textContent = "";
    toast.classList.remove("is-error");
  }, 4500);
}

function calculateDistanceMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function updateGpsStatusUI() {
  const box = $("#gps-status-box");
  const text = $("#gps-status-text");
  if (!settings.gpsEnabled) {
    box.classList.add("hidden");
    return;
  }
  box.classList.remove("hidden");
  if (!settings.gpsLat || !settings.gpsLng) {
    text.textContent = "사업장 GPS 좌표가 아직 설정되지 않았습니다. (관리자 설정 필요)";
    return;
  }
  text.textContent = `사업장 반경 ${settings.gpsRadius || 300}m 이내 위치 인증이 활성화되어 있습니다.`;
}

function updateCameraStatusUI() {
  const box = $("#camera-status-box");
  const text = $("#camera-status-text");
  if (!box || !text) return;
  if (settings.photoMode === "off") {
    box.classList.add("hidden");
    return;
  }
  box.classList.remove("hidden");
  text.textContent =
    settings.photoMode === "both"
      ? "출근·퇴근 시 실시간 현장 카메라 촬영이 필요합니다. (갤러리 선택 불가)"
      : "출근 시 실시간 현장 카메라 촬영이 필요합니다. (갤러리 선택 불가)";
}

function isPhotoRequiredForAction(isCheckingOut) {
  if (settings.photoMode === "both") return true;
  if (settings.photoMode === "checkin") return !isCheckingOut;
  return false;
}

function verifyGpsLocation() {
  return new Promise((resolve) => {
    if (!settings.gpsEnabled) {
      resolve({ ok: true, skipped: true, gps: null });
      return;
    }
    if (!settings.gpsLat || !settings.gpsLng) {
      resolve({
        ok: false,
        message: "사업장 GPS 좌표가 설정되지 않았습니다. 관리자에게 사업장 현장에서 위치 설정을 요청해 주세요.",
      });
      return;
    }
    if (!navigator.geolocation) {
      resolve({ ok: false, message: "이 기기에서 GPS 위치 기능을 사용할 수 없습니다." });
      return;
    }
    $("#gps-status-text").textContent = "현재 스마트폰 위치를 확인하는 중...";
    navigator.geolocation.getCurrentPosition(
      (position) => {
        const dist = Math.round(
          calculateDistanceMeters(
            position.coords.latitude,
            position.coords.longitude,
            Number(settings.gpsLat),
            Number(settings.gpsLng)
          )
        );
        const radius = Number(settings.gpsRadius) || 300;
        const gpsInfo = {
          distance: dist,
          lat: Number(position.coords.latitude.toFixed(6)),
          lng: Number(position.coords.longitude.toFixed(6)),
          accuracy: Math.round(position.coords.accuracy || 0),
        };
        if (dist <= radius) {
          $("#gps-status-text").textContent = `사업장 위치 확인 완료 (거리 약 ${dist}m)`;
          resolve({ ok: true, distance: dist, gps: gpsInfo });
        } else {
          $("#gps-status-text").textContent = `사업장 반경 밖입니다 (현재 거리 약 ${dist}m / 허용 ${radius}m)`;
          resolve({
            ok: false,
            message: `사업장 허용 반경(${radius}m) 밖에서는 출퇴근을 기록할 수 없습니다. (현재 거리 약 ${dist}m)`,
          });
        }
      },
      () => {
        $("#gps-status-text").textContent = "위치 권한을 허용해 주세요.";
        resolve({
          ok: false,
          message: "스마트폰 브라우저의 위치(GPS) 권한을 허용해야 출퇴근 기록이 가능합니다.",
        });
      },
      { enableHighAccuracy: true, timeout: 8000, maximumAge: 0 }
    );
  });
}

function stopCameraStream() {
  if (activeCameraStream) {
    activeCameraStream.getTracks().forEach((track) => track.stop());
    activeCameraStream = null;
  }
  const video = $("#camera-video");
  if (video) video.srcObject = null;
}

function setCameraViewState(mode, errorMessage = "") {
  const video = $("#camera-video");
  const preview = $("#camera-preview");
  const errorBox = $("#camera-error-box");
  const liveActions = $("#camera-live-actions");
  const previewActions = $("#camera-preview-actions");
  const captureBtn = $("#camera-capture-button");

  video.classList.toggle("hidden", mode !== "live");
  preview.classList.toggle("hidden", mode !== "preview");
  errorBox.classList.toggle("hidden", mode !== "error");
  liveActions.classList.toggle("hidden", mode === "preview");
  previewActions.classList.toggle("hidden", mode !== "preview");
  if (captureBtn) captureBtn.disabled = mode !== "live";
  if (mode === "error") {
    $("#camera-error-text").textContent = errorMessage;
  }
}

async function startCameraPreview() {
  stopCameraStream();
  cameraCapturedDataUrl = null;
  setCameraViewState("live");

  if (!navigator.mediaDevices?.getUserMedia) {
    setCameraViewState(
      "error",
      "이 브라우저에서는 실시간 카메라를 열 수 없습니다. HTTPS 주소에서 접속했는지 확인해 주세요."
    );
    return false;
  }

  try {
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: cameraFacingMode },
          width: { ideal: 640 },
          height: { ideal: 480 },
        },
        audio: false,
      });
    } catch {
      stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    }
    activeCameraStream = stream;
    const video = $("#camera-video");
    video.srcObject = stream;
    video.classList.toggle("mirrored", cameraFacingMode === "user");
    await video.play();
    setCameraViewState("live");
    return true;
  } catch (error) {
    const isPermission = error?.name === "NotAllowedError" || error?.name === "PermissionDeniedError";
    setCameraViewState(
      "error",
      isPermission
        ? "카메라 권한이 거부되었습니다. 브라우저 주소창 또는 스마트폰 설정에서 카메라 권한을 허용한 뒤 다시 시도해 주세요."
        : "카메라를 실행하지 못했습니다. 다른 앱이 카메라를 사용 중이 아닌지 확인해 주세요."
    );
    return false;
  }
}

function captureCameraFrame() {
  const video = $("#camera-video");
  const canvas = $("#camera-canvas");
  const preview = $("#camera-preview");
  if (!video || !video.videoWidth || !video.videoHeight) {
    showToast("카메라 화면이 준비될 때까지 잠시 기다려 주세요.", true);
    return;
  }
  const scale = Math.min(1, PHOTO_MAX_WIDTH / video.videoWidth);
  canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
  canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
  const ctx = canvas.getContext("2d");
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  cameraCapturedDataUrl = canvas.toDataURL("image/jpeg", PHOTO_JPEG_QUALITY);
  preview.src = cameraCapturedDataUrl;
  stopCameraStream();
  setCameraViewState("preview");
}

function finishCameraDialog(result) {
  stopCameraStream();
  const dialog = $("#camera-dialog");
  if (dialog?.open) dialog.close();
  const resolver = cameraResolve;
  cameraResolve = null;
  cameraCapturedDataUrl = null;
  if (resolver) resolver(result);
}

function openCameraCapture({ employeeName, isCheckingOut, distance }) {
  return new Promise((resolve) => {
    cameraResolve = resolve;
    cameraCapturedDataUrl = null;
    const actionLabel = isCheckingOut ? "퇴근" : "출근";
    $("#camera-dialog-title").textContent = `${actionLabel} 현장 사진 촬영`;
    $("#camera-meta-label").textContent = `${employeeName} 님의 ${actionLabel} 본인 확인을 위해 현장에서 실시간 촬영해 주세요. (갤러리 사진 선택 불가)`;
    $("#camera-confirm-button").textContent = `✓ 이 사진으로 ${actionLabel} 완료`;

    const badge = $("#camera-overlay-badge");
    const distText = typeof distance === "number" ? ` · 사업장 거리 약 ${distance}m` : "";
    badge.textContent = `${employeeName} · ${actionLabel}${distText}`;
    badge.classList.remove("hidden");

    $("#camera-dialog").showModal();
    startCameraPreview();
  });
}

function formatGpsSummary(record) {
  const parts = [];
  if (typeof record?.checkInGps?.distance === "number") {
    parts.push(`출 ${record.checkInGps.distance}m`);
  }
  if (typeof record?.checkOutGps?.distance === "number") {
    parts.push(`퇴 ${record.checkOutGps.distance}m`);
  }
  return parts;
}

function renderVerificationCell(key, record) {
  if (!record || (!record.checkIn && !record.checkOut)) {
    return `<span class="gps-pill gps-pill-muted">-</span>`;
  }
  const gpsParts = formatGpsSummary(record);
  const firstPhoto = record.checkInPhoto || record.checkOutPhoto;
  const photoCount = (record.checkInPhoto ? 1 : 0) + (record.checkOutPhoto ? 1 : 0);
  const chunks = [];

  if (gpsParts.length > 0) {
    chunks.push(`<span class="gps-pill" title="사업장 기준 GPS 거리">📍 ${escapeHtml(gpsParts.join(" · "))}</span>`);
  }
  if (firstPhoto) {
    chunks.push(
      `<button class="photo-thumb-btn" type="button" data-view-photo="${escapeHtml(key)}" title="현장 촬영 사진 크게 보기">` +
        `<img class="photo-thumb-mini" src="${firstPhoto}" alt="현장 사진">` +
        `<span>사진${photoCount > 1 ? `(${photoCount})` : ""}</span>` +
      `</button>`
    );
  }
  if (chunks.length === 0) {
    return `<span class="gps-pill gps-pill-muted">미기록</span>`;
  }
  return `<div class="verify-cell">${chunks.join("")}</div>`;
}

function openPhotoViewer(key) {
  const record = records[key];
  const [date, employeeId, shift] = key.split("|");
  const employee = byId.get(record?.employeeId || employeeId);
  if (!employee || !record) {
    showToast("인증 기록을 찾을 수 없습니다.", true);
    return;
  }
  const recordShift = record.shift || shift;
  $("#photo-dialog-employee").textContent = `${employee.name} · ${employee.department} · ${SHIFTS[recordShift]?.label || "주간"} · ${formatDate(date)}`;

  const cards = [];
  if (record.checkIn || record.checkInPhoto || record.checkInGps) {
    const distMeta = typeof record.checkInGps?.distance === "number"
      ? `📍 사업장으로부터 약 ${record.checkInGps.distance}m`
      : "GPS 거리 미기록";
    cards.push(`
      <article class="photo-detail-card">
        <div class="photo-detail-head">
          <span>출근 인증 · ${escapeHtml(formatTime(record.checkIn, date))}</span>
          <span class="photo-detail-meta">${escapeHtml(distMeta)}</span>
        </div>
        ${record.checkInPhoto
          ? `<img class="photo-detail-img" src="${record.checkInPhoto}" alt="${escapeHtml(employee.name)} 출근 현장 사진">`
          : `<div class="photo-detail-empty">출근 시 촬영된 사진이 없습니다.</div>`}
      </article>
    `);
  }
  if (record.checkOut || record.checkOutPhoto || record.checkOutGps) {
    const distMeta = typeof record.checkOutGps?.distance === "number"
      ? `📍 사업장으로부터 약 ${record.checkOutGps.distance}m`
      : "GPS 거리 미기록";
    cards.push(`
      <article class="photo-detail-card">
        <div class="photo-detail-head">
          <span>퇴근 인증 · ${escapeHtml(formatTime(record.checkOut, date))}</span>
          <span class="photo-detail-meta">${escapeHtml(distMeta)}</span>
        </div>
        ${record.checkOutPhoto
          ? `<img class="photo-detail-img" src="${record.checkOutPhoto}" alt="${escapeHtml(employee.name)} 퇴근 현장 사진">`
          : `<div class="photo-detail-empty">퇴근 시 촬영된 사진이 없습니다.</div>`}
      </article>
    `);
  }

  $("#photo-dialog-content").innerHTML = cards.length
    ? cards.join("")
    : `<div class="photo-detail-empty">저장된 사진 또는 GPS 기록이 없습니다.</div>`;
  $("#photo-dialog").showModal();
}

function renderTable() {
  const date = $("#filter-date").value || localDateKey();
  const department = $("#filter-department").value;
  const rows = employees
    .filter((employee) => department === "all" || employee.department === department)
    .flatMap((employee) => {
      const attendance = Object.entries(records)
        .filter(([key, record]) => key.startsWith(`${date}|`) && record.employeeId === employee.id)
        .map(([key, record]) => ({ employee, shift: record.shift, key, record }));
      return attendance.length
        ? attendance
        : [{
          employee,
          shift: employee.department === "압출실" ? employee.shift : "day",
          key: recordKey(date, employee.id, employee.department === "압출실" ? employee.shift : "day"),
          record: null,
        }];
    });

  $("#filter-result").textContent = `${rows.length}건`;
  $("#attendance-rows").innerHTML = rows
    .map(({ employee, shift, key, record }) => {
      const state =
        record?.checkIn && record?.checkOut
          ? ["퇴근 완료", "complete"]
          : record?.checkIn
            ? ["근무 중", "present"]
            : ["미출근", ""];
      return `<tr>
      <td>${escapeHtml(employee.name)}</td>
      <td>${escapeHtml(employee.department)}</td>
      <td>${escapeHtml(SHIFTS[shift]?.label || shift)}</td>
      <td>${escapeHtml(formatTime(record?.checkIn, date))}</td>
      <td>${escapeHtml(formatTime(record?.checkOut, date))}</td>
      <td>${renderVerificationCell(key, record)}</td>
      <td><span class="status-badge ${state[1]}">${state[0]}</span></td>
      <td><button class="edit-button" type="button" data-edit="${escapeHtml(key)}">정정</button></td>
    </tr>`;
    })
    .join("");
  $("#empty-table").classList.toggle("hidden", rows.length > 0);
  $("table").classList.toggle("hidden", rows.length === 0);
}

function openEditor(key) {
  const record = records[key];
  const [date, employeeId, shift] = key.split("|");
  const employee = byId.get(record?.employeeId || employeeId);
  if (!employee) {
    showToast("직원 기록을 찾을 수 없습니다.", true);
    return;
  }
  activeRecordKey = key;
  const recordShift = record?.shift || shift;
  $("#edit-employee").textContent = `${employee.name} · ${employee.department} · ${SHIFTS[recordShift]?.label || "근무조 미정"} · ${formatDate(date)}`;
  $("#edit-check-in").value = toLocalInputValue(record?.checkIn);
  $("#edit-check-out").value = toLocalInputValue(record?.checkOut);
  $("#edit-reason").value = "";

  const historyBox = $("#edit-history-box");
  const historyList = $("#edit-history-list");
  if (record?.history && record.history.length > 0) {
    historyBox.classList.remove("hidden");
    historyList.innerHTML = record.history
      .slice(-3)
      .reverse()
      .map((item) => `<li>[${escapeHtml(formatTime(item.at))}] 사유: ${escapeHtml(item.reason)}</li>`)
      .join("");
  } else {
    historyBox.classList.add("hidden");
    historyList.innerHTML = "";
  }

  $("#edit-dialog").showModal();
}

function toLocalInputValue(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const offset = date.getTimezoneOffset() * 60000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 16);
}

function saveEdit(event) {
  event.preventDefault();
  const reason = $("#edit-reason").value.trim();
  if (!reason) {
    $("#edit-reason").setCustomValidity("정정 사유를 입력해 주세요.");
    $("#edit-reason").reportValidity();
    return;
  }
  $("#edit-reason").setCustomValidity("");
  const [date, employeeId, shift] = activeRecordKey.split("|");
  const employee = byId.get(employeeId);
  if (!employee) {
    showToast("정정할 직원 기록을 찾을 수 없습니다.", true);
    return;
  }

  const record = records[activeRecordKey] || {
    date,
    employeeId,
    shift,
    checkIn: null,
    checkOut: null,
    history: [],
  };
  const isNewRecord = !records[activeRecordKey];
  const oldValues = {
    checkIn: record.checkIn || null,
    checkOut: record.checkOut || null,
    editedAt: record.editedAt || null,
    updatedAt: record.updatedAt || null,
  };
  const checkInValue = $("#edit-check-in").value;
  const checkOutValue = $("#edit-check-out").value;
  const checkIn = checkInValue ? new Date(checkInValue).toISOString() : null;
  const checkOut = checkOutValue ? new Date(checkOutValue).toISOString() : null;
  if (checkIn && checkOut && new Date(checkOut) < new Date(checkIn)) {
    $("#edit-check-out").setCustomValidity("퇴근 시각은 출근 시각보다 빠를 수 없습니다.");
    $("#edit-check-out").reportValidity();
    return;
  }
  $("#edit-check-out").setCustomValidity("");
  if (!checkIn && checkOut) {
    $("#edit-check-in").setCustomValidity("출근 시각 없이 퇴근 시각만 저장할 수 없습니다.");
    $("#edit-check-in").reportValidity();
    return;
  }
  $("#edit-check-in").setCustomValidity("");

  const nowIso = new Date().toISOString();
  record.checkIn = checkIn;
  record.checkOut = checkOut;
  record.editedAt = nowIso;
  record.updatedAt = nowIso;
  record.history = Array.isArray(record.history) ? record.history : [];
  record.history.push({
    at: nowIso,
    reason,
    before: { checkIn: oldValues.checkIn, checkOut: oldValues.checkOut },
    after: { checkIn, checkOut },
  });
  records[activeRecordKey] = record;
  if (!saveRecords()) {
    if (isNewRecord) {
      delete records[activeRecordKey];
    } else {
      record.checkIn = oldValues.checkIn;
      record.checkOut = oldValues.checkOut;
      record.editedAt = oldValues.editedAt;
      record.updatedAt = oldValues.updatedAt;
      record.history.pop();
    }
    return;
  }

  $("#edit-dialog").close();
  renderTable();
  updateSummary();
  updateEmployeeCard();
  showToast("정정 내용을 저장했습니다.");
}

function escapeCsv(value) {
  return `"${String(value ?? "").replaceAll('"', '""')}"`;
}

function exportCsv() {
  const date = $("#filter-date").value || localDateKey();
  const department = $("#filter-department").value;
  const filteredEmployees = employees.filter(
    (employee) => department === "all" || employee.department === department
  );
  const rows = filteredEmployees.flatMap((employee) => {
    const attendance = Object.entries(records)
      .filter(([key, record]) => key.startsWith(`${date}|`) && record.employeeId === employee.id)
      .map(([, record]) => ({ employee, shift: record.shift, record }));
    return attendance.length
      ? attendance
      : [{ employee, shift: employee.shift, record: null }];
  });
  const csvRows = [
    ["날짜", "직원번호", "이름", "부서", "근무조", "출근", "퇴근", "출근거리(m)", "퇴근거리(m)", "사진인증", "상태"],
    ...rows.map(({ employee, shift, record }) => {
      const status =
        record?.checkIn && record?.checkOut
          ? "퇴근 완료"
          : record?.checkIn
            ? "근무 중"
            : "미출근";
      const photoNote =
        record?.checkInPhoto && record?.checkOutPhoto
          ? "출근·퇴근"
          : record?.checkInPhoto
            ? "출근"
            : record?.checkOutPhoto
              ? "퇴근"
              : "-";
      return [
        date,
        employee.id,
        employee.name,
        employee.department,
        SHIFTS[shift]?.label || shift,
        formatTime(record?.checkIn, date),
        formatTime(record?.checkOut, date),
        typeof record?.checkInGps?.distance === "number" ? record.checkInGps.distance : "-",
        typeof record?.checkOutGps?.distance === "number" ? record.checkOutGps.distance : "-",
        photoNote,
        status,
      ];
    }),
  ];
  const content = "\uFEFF" + csvRows.map((row) => row.map(escapeCsv).join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob([content], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `근태기록_${date}.csv`;
  link.click();
  URL.revokeObjectURL(url);
}

function loadMonthlyCsvLog() {
  try {
    const raw = localStorage.getItem(MONTHLY_CSV_LOG_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function saveMonthlyCsvLog(logMap) {
  try {
    localStorage.setItem(MONTHLY_CSV_LOG_KEY, JSON.stringify(logMap || {}));
  } catch {
    // Ignore storage write failure
  }
}

function formatYearMonth(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

function getDatesInMonth(yearMonth, maxDateKey = null) {
  const [yearStr, monthStr] = String(yearMonth || "").split("-");
  const year = Number(yearStr);
  const month = Number(monthStr);
  if (!year || !month || month < 1 || month > 12) return [];
  const lastDay = new Date(year, month, 0).getDate();
  const dates = [];
  for (let day = 1; day <= lastDay; day += 1) {
    const dateKey = `${yearStr}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    if (maxDateKey && dateKey > maxDateKey) break;
    dates.push(dateKey);
  }
  return dates;
}

function buildMonthlyCsvContent(yearMonth, department = "all") {
  const dates = getDatesInMonth(yearMonth);
  const filteredEmployees = employees.filter(
    (employee) => department === "all" || employee.department === department
  );
  const csvRows = [
    ["날짜", "직원번호", "이름", "부서", "근무조", "출근", "퇴근", "출근거리(m)", "퇴근거리(m)", "사진인증", "상태"],
  ];

  for (const date of dates) {
    for (const employee of filteredEmployees) {
      const attendance = Object.entries(records)
        .filter(([key, record]) => key.startsWith(`${date}|`) && record.employeeId === employee.id)
        .map(([, record]) => ({ employee, shift: record.shift, record }));
      const rowItems = attendance.length
        ? attendance
        : [{ employee, shift: employee.shift, record: null }];
      for (const item of rowItems) {
        const rec = item.record;
        const status =
          rec?.checkIn && rec?.checkOut
            ? "퇴근 완료"
            : rec?.checkIn
              ? "근무 중"
              : "미출근";
        const photoNote =
          rec?.checkInPhoto && rec?.checkOutPhoto
            ? "출근·퇴근"
            : rec?.checkInPhoto
              ? "출근"
              : rec?.checkOutPhoto
                ? "퇴근"
                : "-";
        csvRows.push([
          date,
          item.employee.id,
          item.employee.name,
          item.employee.department,
          SHIFTS[item.shift]?.label || item.shift,
          formatTime(rec?.checkIn, date),
          formatTime(rec?.checkOut, date),
          typeof rec?.checkInGps?.distance === "number" ? rec.checkInGps.distance : "-",
          typeof rec?.checkOutGps?.distance === "number" ? rec.checkOutGps.distance : "-",
          photoNote,
          status,
        ]);
      }
    }
  }

  return {
    content: "\uFEFF" + csvRows.map((row) => row.map(escapeCsv).join(",")).join("\r\n"),
    rowCount: csvRows.length - 1,
  };
}

function updateMonthlyCsvStatusNote() {
  const note = $("#monthly-csv-status-note");
  if (!note) return;
  const log = loadMonthlyCsvLog();
  const months = Object.keys(log).sort();
  if (!months.length) {
    note.textContent = "아직 자동 내보내기 이력이 없습니다.";
    return;
  }
  const latestMonth = months[months.length - 1];
  const exportedIso = log[latestMonth];
  const exportedDate = exportedIso ? new Date(exportedIso) : null;
  const whenText =
    exportedDate && !Number.isNaN(exportedDate.getTime())
      ? ` (${formatDate(localDateKey(exportedDate))} 처리)`
      : "";
  note.textContent = `최근 자동 내보내기 완료: ${latestMonth}${whenText}`;
}

function exportMonthlyCsv(yearMonth = null, options = {}) {
  const { department = "all", markAutoExported = false } = options;
  const resolvedYm = (yearMonth || ($("#filter-date")?.value || localDateKey()).slice(0, 7)).trim();
  const { content, rowCount } = buildMonthlyCsvContent(resolvedYm, department);
  const filename = `월간근태기록_${resolvedYm}.csv`;

  if (typeof URL?.createObjectURL === "function") {
    const url = URL.createObjectURL(new Blob([content], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
  }

  if (markAutoExported) {
    const log = loadMonthlyCsvLog();
    log[resolvedYm] = new Date().toISOString();
    saveMonthlyCsvLog(log);
    updateMonthlyCsvStatusNote();
  }

  return { yearMonth: resolvedYm, rowCount, filename, content };
}

function hasAnyRecordInMonth(yearMonth, recordMap = records) {
  const prefix = `${yearMonth}-`;
  return Object.keys(recordMap || {}).some((key) => key.startsWith(prefix));
}

function getPendingAutoExportMonth(now = new Date(), exportedMap = loadMonthlyCsvLog(), recordMap = records) {
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  const day = now.getDate();
  const lastDay = new Date(year, month, 0).getDate();
  const currentYm = `${year}-${String(month).padStart(2, "0")}`;

  if (day === lastDay && !exportedMap?.[currentYm]) {
    return { yearMonth: currentYm, reason: "month_end" };
  }

  const prevMonthDate = new Date(year, month - 2, 1);
  const prevYm = formatYearMonth(prevMonthDate);
  if (!exportedMap?.[prevYm] && hasAnyRecordInMonth(prevYm, recordMap)) {
    return { yearMonth: prevYm, reason: "missed_month_end" };
  }

  return null;
}

function updateMonthlyCsvBanner(yearMonth = null, reason = "month_end") {
  const banner = $("#monthly-csv-banner");
  if (!banner) return;
  if (!yearMonth || monthlyCsvBannerDismissed) {
    banner.classList.add("hidden");
    return;
  }
  const titleEl = $("#monthly-csv-banner-title");
  const descEl = $("#monthly-csv-banner-desc");
  if (titleEl) {
    titleEl.textContent = `📥 ${yearMonth} 월간 근태 CSV 자동 내보내기 완료`;
  }
  if (descEl) {
    descEl.textContent =
      reason === "missed_month_end"
        ? `지난달(${yearMonth}) 말일 백업이 누락되어 전체 월간 CSV 다운로드를 실행했습니다. 파일이 보이지 않으면 오른쪽 버튼으로 다시 저장할 수 있습니다.`
        : `매달 말일 자동 백업 설정에 따라 ${yearMonth} 전체 월간 근태 CSV를 다운로드했습니다. 파일이 보이지 않으면 오른쪽 버튼으로 다시 저장하세요.`;
  }
  banner.classList.remove("hidden");
}

function checkAutoMonthlyCsvExport(now = new Date()) {
  if (settings.autoMonthlyCsv === false || !adminUnlocked) return null;
  const pending = getPendingAutoExportMonth(now);
  if (!pending) return null;

  lastMonthlyBannerMonth = pending.yearMonth;
  monthlyCsvBannerDismissed = false;
  const result = exportMonthlyCsv(pending.yearMonth, {
    department: "all",
    markAutoExported: true,
  });
  updateMonthlyCsvBanner(pending.yearMonth, pending.reason);
  showToast(`📥 ${pending.yearMonth} 월간 근태 CSV가 자동으로 내보내졌습니다.`);
  return result;
}

function populateEmployeeSelect() {
  const select = $("#employee-select");
  const previousValue = select.value;
  select.innerHTML = employees
    .map((employee) => `<option value="${employee.id}">${employee.name} · ${employee.department}</option>`)
    .join("");

  const savedDeviceAuth = loadDeviceAuth();
  if (savedDeviceAuth && !isSampleOnlyEmployees(employees) && !byId.has(savedDeviceAuth.employeeId)) {
    clearDeviceAuth();
  }
  const hasValidSavedAuth = Boolean(
    savedDeviceAuth &&
    byId.has(savedDeviceAuth.employeeId) &&
    isDeviceAuthenticatedFor(byId.get(savedDeviceAuth.employeeId))
  );
  const savedDeviceEmp = hasValidSavedAuth
    ? savedDeviceAuth.employeeId
    : localStorage.getItem(DEVICE_EMP_KEY);
  if (savedDeviceEmp && byId.has(savedDeviceEmp)) {
    select.value = savedDeviceEmp;
    select.disabled = true;
    $("#remember-employee").checked = true;
  } else if (previousValue && byId.has(previousValue)) {
    select.value = previousValue;
    select.disabled = false;
    $("#remember-employee").checked = false;
  } else if (employees.length > 0) {
    select.value = employees[0].id;
    select.disabled = false;
    $("#remember-employee").checked = false;
  }
}

function renderEmployeeManageTable() {
  $("#emp-manage-rows").innerHTML = employees
    .map(
      (emp) => `<tr>
      <td>${emp.id}</td>
      <td>${emp.name}</td>
      <td><select data-set-department="${emp.id}" aria-label="${emp.name} 부서">${DEPARTMENTS.map((department) => `<option value="${department}" ${department === emp.department ? "selected" : ""}>${department}</option>`).join("")}</select></td>
      <td>${emp.department === "압출실"
        ? `<select data-set-shift="${emp.id}" aria-label="${emp.name} 이번 주 근무조">
            <option value="day" ${emp.shift === "day" ? "selected" : ""}>주간 · 06:00–18:00</option>
            <option value="night" ${emp.shift === "night" ? "selected" : ""}>야간 · 18:00–익일 06:00</option>
            <option value="fridayNight" ${emp.shift === "fridayNight" ? "selected" : ""}>금요일 야간 · 18:00–24:00</option>
          </select>`
        : "주간"}</td>
      <td><button class="edit-button" type="button" data-reset-pin="${emp.id}">PIN 초기화(${defaultPinForId(emp.id)})</button></td>
      <td><button class="danger-button" type="button" data-delete-emp="${emp.id}">삭제</button></td>
    </tr>`
    )
    .join("");
}

function switchTab(view) {
  document.querySelectorAll(".tab").forEach((item) => {
    item.classList.toggle("active", item.dataset.view === view);
  });
  $("#employee-view").classList.toggle("hidden", view !== "employee");
  $("#admin-view").classList.toggle("hidden", view !== "admin");
  $("#admin-lock-icon").textContent = adminUnlocked ? "🔓" : "🔒";
  if (view === "admin") {
    renderTable();
    if (adminUnlocked) checkAutoMonthlyCsvExport();
  }
}

function updateInstallEnvironmentUI() {
  const installBtn = $("#install-button");
  const banner = $("#inapp-banner");
  const bannerTitle = $("#inapp-banner-title");
  const modalCard = $("#inapp-install-card");

  if (isStandalonePwa()) {
    if (installBtn) installBtn.classList.add("hidden");
    if (banner) banner.classList.add("hidden");
    if (modalCard) modalCard.classList.add("hidden");
    return;
  }

  if (installBtn) installBtn.classList.remove("hidden");
  if (isInAppBrowser()) {
    if (bannerTitle) {
      bannerTitle.textContent = isKakaoTalk()
        ? "카카오톡 안에서는 홈 화면 추가가 안 됩니다."
        : "앱 내 화면에서는 홈 화면 추가가 안 됩니다.";
    }
    if (banner) banner.classList.toggle("hidden", inappBannerDismissed);
    if (modalCard) modalCard.classList.remove("hidden");
  } else {
    if (banner) banner.classList.add("hidden");
    if (modalCard) modalCard.classList.add("hidden");
  }
}

function registerServiceWorker() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch((err) => {
      console.warn("Service Worker 등록 생략:", err);
    });
  }
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    deferredInstallPrompt = event;
    updateInstallEnvironmentUI();
  });
  window.addEventListener("appinstalled", () => {
    deferredInstallPrompt = null;
    updateInstallEnvironmentUI();
    showToast("오늘근무 앱이 홈 화면에 설치되었습니다!");
  });
}

function initialize() {
  populateEmployeeSelect();
  const firstEmployee = selectedEmployee();
  if (firstEmployee) {
    $("#shift-select").value = ["night", "fridayNight"].includes(firstEmployee.shift) ? firstEmployee.shift : "day";
  }
  $("#filter-date").value = localDateKey();
  updateClock();
  window.setInterval(updateClock, 1000);
  updateSyncStatusUI();
  updateGpsStatusUI();
  updateCameraStatusUI();
  updateMonthlyCsvStatusNote();
  inactivityWarningInfo = evaluateCloudInactivity();
  updateCloudInactivityBanner();
  updateEmployeeCard();
  updateSummary();
  renderTable();
  registerServiceWorker();
  updateInstallEnvironmentUI();

  if (appliedSetupFromLink) {
    showToast("사업장 설정(클라우드·GPS·카메라)이 자동으로 적용되었습니다!");
  }

  if (isCloudConfigured()) {
    pullCloudState(true);
    window.setInterval(() => pullCloudState(true), 30000);
  }

  $("#employee-select").addEventListener("change", () => {
    const emp = selectedEmployee();
    if (emp) {
      $("#shift-select").value = ["night", "fridayNight"].includes(emp.shift) ? emp.shift : "day";
      if ($("#remember-employee").checked) {
        localStorage.setItem(DEVICE_EMP_KEY, emp.id);
      }
    }
    $("#employee-pin").value = "";
    updateEmployeeCard();
  });

  $("#remember-employee").addEventListener("change", (event) => {
    const emp = selectedEmployee();
    if (event.target.checked && emp) {
      localStorage.setItem(DEVICE_EMP_KEY, emp.id);
      $("#employee-select").disabled = true;
      showToast(`이 스마트폰에 [${emp.name}] 님이 고정되었습니다.`);
    } else {
      localStorage.removeItem(DEVICE_EMP_KEY);
      clearDeviceAuth();
      $("#employee-select").disabled = false;
      $("#employee-pin").value = "";
      updateEmployeeCard();
      showToast("직원 이름 고정 및 기기 인증이 해제되었습니다.");
    }
  });

  $("#clear-device-auth-button")?.addEventListener("click", () => {
    clearDeviceAuth();
    localStorage.removeItem(DEVICE_EMP_KEY);
    $("#remember-employee").checked = false;
    $("#employee-select").disabled = false;
    $("#employee-pin").value = "";
    updateEmployeeCard();
    showToast("스마트폰 기기 등록이 해제되었습니다. 다른 직원을 선택하거나 PIN을 다시 입력해 주세요.");
  });

  $("#shift-select").addEventListener("change", () => {
    const employee = selectedEmployee();
    if (employee?.department === "압출실") {
      employee.shift = $("#shift-select").value;
      saveEmployees();
    }
    updateEmployeeCard();
  });

  async function handleClockAction(requestedAction = null) {
    const employee = selectedEmployee();
    if (!employee) {
      showToast("직원을 선택해 주세요.", true);
      return;
    }
    if (employee.department === "부서 미정") {
      showToast("관리자가 먼저 직원의 부서를 지정해야 합니다.", true);
      return;
    }

    const shift = employee.department === "압출실" ? $("#shift-select").value : "day";
    const { key, record: existing, date: targetDate } = resolveActiveRecord(employee.id, shift);
    if (existing?.checkOut) {
      showToast("오늘 출퇴근 인증이 이미 모두 완료되었습니다.");
      return;
    }
    const isCheckingOut = Boolean(existing?.checkIn);
    if (requestedAction === "in" && isCheckingOut) {
      showToast("이미 출근이 기록되어 있습니다. 퇴근 시 오른쪽 [퇴근하기]를 눌러 주세요.");
      return;
    }
    if (requestedAction === "out" && !isCheckingOut) {
      showToast("먼저 왼쪽 [출근하기] 버튼을 눌러 출근 인증을 완료해 주세요.", true);
      return;
    }

    const isDeviceVerified = isDeviceAuthenticatedFor(employee);
    let newlyRegisteredDevice = false;
    if (!isDeviceVerified) {
      const inputPin = $("#employee-pin").value.trim();
      const expectedPin = employee.pin || defaultPinForId(employee.id);
      if (inputPin !== expectedPin) {
        showToast(`본인 확인 PIN 번호가 일치하지 않습니다. (초기값: ${defaultPinForId(employee.id)})`, true);
        $("#employee-pin").focus();
        return;
      }
      if ($("#remember-device-auth")?.checked) {
        saveDeviceAuth(employee.id, expectedPin);
        localStorage.setItem(DEVICE_EMP_KEY, employee.id);
        $("#remember-employee").checked = true;
        $("#employee-select").disabled = true;
        newlyRegisteredDevice = true;
      }
    }

    $("#check-in-button").disabled = true;
    $("#check-out-button").disabled = true;
    let gpsCheck;
    try {
      gpsCheck = await verifyGpsLocation();
    } finally {
      updateEmployeeCard();
    }
    if (!gpsCheck.ok) {
      showToast(gpsCheck.message, true);
      return;
    }

    let capturedPhoto = null;
    if (isPhotoRequiredForAction(isCheckingOut)) {
      const photoResult = await openCameraCapture({
        employeeName: employee.name,
        isCheckingOut,
        distance: gpsCheck.distance,
      });
      if (!photoResult.ok) {
        showToast("현장 사진 촬영이 취소되어 기록되지 않았습니다.", true);
        return;
      }
      capturedPhoto = photoResult.photoDataUrl;
    }

    const nowIso = new Date().toISOString();
    if (isCheckingOut) {
      existing.checkOut = nowIso;
      if (gpsCheck.gps) existing.checkOutGps = gpsCheck.gps;
      if (capturedPhoto) existing.checkOutPhoto = capturedPhoto;
      existing.updatedAt = nowIso;
    } else {
      records[key] = {
        date: targetDate,
        employeeId: employee.id,
        shift,
        checkIn: nowIso,
        checkOut: null,
        checkInGps: gpsCheck.gps || null,
        checkOutGps: null,
        checkInPhoto: capturedPhoto || null,
        checkOutPhoto: null,
        history: [],
        updatedAt: nowIso,
      };
    }

    if (!saveRecords()) return;
    $("#employee-pin").value = "";
    updateEmployeeCard();
    updateSummary();
    renderTable();
    const distNote = typeof gpsCheck.distance === "number" ? ` (위치 약 ${gpsCheck.distance}m)` : "";
    const regNote = newlyRegisteredDevice ? " · 이 스마트폰이 등록되어 다음부터 PIN 없이 원터치로 인증됩니다." : "";
    showToast(
      isCheckingOut
        ? `${employee.name} 님 퇴근 인증이 완료되었습니다.${distNote}${regNote}`
        : `${employee.name} 님 출근 인증이 완료되었습니다.${distNote}${regNote}`
    );
  }

  $("#check-in-button").addEventListener("click", () => handleClockAction("in"));
  $("#check-out-button").addEventListener("click", () => handleClockAction("out"));
  $("#attendance-form").addEventListener("submit", (event) => {
    event.preventDefault();
    handleClockAction();
  });

  // 실시간 카메라 다이얼로그 제어
  $("#camera-switch-button").addEventListener("click", () => {
    cameraFacingMode = cameraFacingMode === "user" ? "environment" : "user";
    startCameraPreview();
  });
  $("#camera-capture-button").addEventListener("click", captureCameraFrame);
  $("#camera-retake-button").addEventListener("click", startCameraPreview);
  $("#camera-retry-button").addEventListener("click", startCameraPreview);
  $("#camera-confirm-button").addEventListener("click", () => {
    if (!cameraCapturedDataUrl) {
      showToast("먼저 사진을 촬영해 주세요.", true);
      return;
    }
    finishCameraDialog({ ok: true, photoDataUrl: cameraCapturedDataUrl });
  });
  $("#camera-close-button").addEventListener("click", () => {
    finishCameraDialog({ ok: false, canceled: true });
  });
  $("#camera-dialog").addEventListener("cancel", (event) => {
    event.preventDefault();
    finishCameraDialog({ ok: false, canceled: true });
  });

  // 내 PIN 변경
  $("#change-pin-button").addEventListener("click", () => {
    const emp = selectedEmployee();
    if (!emp) return;
    $("#pin-change-employee-label").textContent = `${emp.name} (${emp.department}) 님의 본인 확인용 4자리 PIN을 변경합니다.`;
    $("#current-emp-pin").value = "";
    $("#new-emp-pin").value = "";
    $("#employee-pin-dialog").showModal();
  });

  $("#employee-pin-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const emp = selectedEmployee();
    if (!emp) return;
    const currentPin = $("#current-emp-pin").value.trim();
    const newPin = $("#new-emp-pin").value.trim();
    const expectedPin = emp.pin || defaultPinForId(emp.id);

    if (currentPin !== expectedPin) {
      showToast("현재 PIN 번호가 일치하지 않습니다.", true);
      return;
    }
    if (!/^\d{4}$/.test(newPin)) {
      showToast("새 PIN은 숫자 4자리로 입력해 주세요.", true);
      return;
    }
    emp.pin = newPin;
    saveEmployees();
    if (loadDeviceAuth()?.employeeId === emp.id) {
      saveDeviceAuth(emp.id, newPin);
      updateEmployeeCard();
    }
    $("#employee-pin-dialog").close();
    showToast(`${emp.name} 님의 PIN 번호가 변경되었습니다.`);
  });

  // 탭 전환 및 관리자 PIN 잠금
  document.querySelectorAll(".tab").forEach((tab) =>
    tab.addEventListener("click", () => {
      const targetView = tab.dataset.view;
      if (targetView === "admin" && !adminUnlocked) {
        $("#admin-pin-input").value = "";
        $("#admin-pin-error").classList.add("hidden");
        $("#admin-pin-dialog").showModal();
        return;
      }
      switchTab(targetView);
    })
  );

  $("#admin-pin-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const entered = $("#admin-pin-input").value.trim();
    if (entered === (settings.adminPin || "1234")) {
      adminUnlocked = true;
      $("#admin-pin-dialog").close();
      switchTab("admin");
    } else {
      $("#admin-pin-error").classList.remove("hidden");
      $("#admin-pin-input").select();
    }
  });

  $("#lock-admin-button").addEventListener("click", () => {
    adminUnlocked = false;
    switchTab("employee");
    showToast("관리자 화면이 잠겼습니다.");
  });

  // 직원 명단 관리
  $("#manage-employees-button").addEventListener("click", () => {
    renderEmployeeManageTable();
    $("#employees-dialog").showModal();
  });

  $("#add-employee-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const name = $("#new-emp-name").value.trim();
    const department = $("#new-emp-dept").value;
    const shift = $("#new-emp-shift").value;
    const customPin = $("#new-emp-init-pin").value.trim();
    if (!name) return;

    const maxNum = employees.reduce((max, emp) => {
      const num = parseInt(String(emp.id).replace(/\D/g, ""), 10);
      return Number.isNaN(num) ? max : Math.max(max, num);
    }, 0);
    const nextId = `E${String(maxNum + 1).padStart(3, "0")}`;
    const pin = /^\d{4}$/.test(customPin) ? customPin : defaultPinForId(nextId);

    employees.push({
      id: nextId,
      name,
      department,
      shift: department === "압출실"
        ? (["night", "fridayNight"].includes(shift) ? shift : "day")
        : "day",
      pin,
    });
    saveEmployees();
    populateEmployeeSelect();
    renderEmployeeManageTable();
    updateSummary();
    renderTable();
    $("#new-emp-name").value = "";
    $("#new-emp-init-pin").value = "";
  });

  $("#emp-manage-rows").addEventListener("click", (event) => {
    const resetBtn = event.target.closest("[data-reset-pin]");
    if (resetBtn) {
      const emp = byId.get(resetBtn.dataset.resetPin);
      if (emp) {
        emp.pin = defaultPinForId(emp.id);
        saveEmployees();
        updateEmployeeCard();
        showToast(`${emp.name} 님의 PIN이 ${emp.pin}(으)로 초기화되었습니다.`);
      }
      return;
    }

    const delBtn = event.target.closest("[data-delete-emp]");
    if (delBtn) {
      const empId = delBtn.dataset.deleteEmp;
      const emp = byId.get(empId);
      if (!emp) return;
      if (employees.length <= 1) {
        showToast("최소 1명의 직원은 남아있어야 합니다.", true);
        return;
      }
      employees = employees.filter((item) => item.id !== empId);
      saveEmployees();
      populateEmployeeSelect();
      renderEmployeeManageTable();
      updateEmployeeCard();
      updateSummary();
      renderTable();
    }
  });

  $("#emp-manage-rows").addEventListener("change", (event) => {
    const shiftSelect = event.target.closest("[data-set-shift]");
    if (shiftSelect) {
      const employee = byId.get(shiftSelect.dataset.setShift);
      if (!employee || employee.department !== "압출실") return;
      employee.shift = shiftSelect.value;
      saveEmployees();
      if (selectedEmployee()?.id === employee.id) {
        $("#shift-select").value = employee.shift;
        updateEmployeeCard();
      }
      showToast(`${employee.name} 님의 이번 주 근무조를 ${SHIFTS[employee.shift].label}(으)로 변경했습니다.`);
      return;
    }

    const select = event.target.closest("[data-set-department]");
    if (!select) return;
    const employee = byId.get(select.dataset.setDepartment);
    if (!employee) return;
    employee.department = select.value;
    employee.shift = "day";
    saveEmployees();
    renderEmployeeManageTable();
    populateEmployeeSelect();
    updateEmployeeCard();
    updateSummary();
    renderTable();
  });

  // 앱·클라우드·GPS·카메라·자동백업 설정
  function populateSettingsFormFromState() {
    $("#supabase-url").value = settings.supabaseUrl || "";
    $("#supabase-key").value = settings.supabaseKey || "";
    $("#gps-enabled").checked = Boolean(settings.gpsEnabled);
    $("#gps-lat").value = settings.gpsLat || "";
    $("#gps-lng").value = settings.gpsLng || "";
    $("#gps-radius").value = settings.gpsRadius || 300;
    $("#photo-mode").value = settings.photoMode || "off";
    if ($("#auto-monthly-csv")) $("#auto-monthly-csv").checked = settings.autoMonthlyCsv !== false;
  }

  $("#settings-button").addEventListener("click", () => {
    populateSettingsFormFromState();
    $("#new-admin-pin").value = "";
    const previewInput = $("#share-link-preview");
    previewInput.value = "";
    previewInput.classList.add("hidden");
    if (cloudSyncState.status === "error" && cloudSyncState.message) {
      setCloudTestResult(cloudSyncState.message, true);
    } else {
      setCloudTestResult("");
    }
    updateMonthlyCsvStatusNote();
    updateSyncStatusUI();
    $("#settings-dialog").showModal();
  });

  $("#copy-sql-button").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(SUPABASE_SETUP_SQL);
      showToast("초기 테이블 생성 SQL이 복사되었습니다. Supabase SQL Editor에 붙여넣어 실행하세요.");
    } catch {
      alert(SUPABASE_SETUP_SQL);
    }
  });

  $("#copy-share-link-button").addEventListener("click", async () => {
    const draftConfig = {
      supabaseUrl: normalizeSupabaseUrl($("#supabase-url").value),
      supabaseKey: $("#supabase-key").value.trim(),
      gpsEnabled: $("#gps-enabled").checked,
      gpsLat: $("#gps-lat").value.trim(),
      gpsLng: $("#gps-lng").value.trim(),
      gpsRadius: Number($("#gps-radius").value) || 300,
      photoMode: $("#photo-mode").value || "off",
    };
    const previewInput = $("#share-link-preview");
    if (!draftConfig.supabaseUrl || !draftConfig.supabaseKey) {
      previewInput.value = "";
      previewInput.classList.add("hidden");
      const msg = "먼저 위 [1. 실시간 클라우드 DB 연동]에 Supabase Project URL과 API Key를 입력한 뒤 링크를 복사해 주세요.";
      setCloudTestResult(msg, true);
      showToast(msg, true);
      (!draftConfig.supabaseUrl ? $("#supabase-url") : $("#supabase-key")).focus();
      return;
    }
    const shareUrl = buildShareSetupUrl(draftConfig);
    previewInput.value = shareUrl;
    previewInput.classList.remove("hidden");
    previewInput.focus();
    previewInput.select();
    try {
      await navigator.clipboard.writeText(shareUrl);
      showToast("직원 배포용 자동 설정 링크가 복사되었습니다. 단톡방에 공유해 주세요!");
    } catch {
      showToast("아래 표시된 링크를 복사해 직원에게 공유해 주세요.");
    }
  });

  $("#test-cloud-button").addEventListener("click", async () => {
    settings.supabaseUrl = normalizeSupabaseUrl($("#supabase-url").value);
    settings.supabaseKey = $("#supabase-key").value.trim();
    $("#supabase-url").value = settings.supabaseUrl;
    saveSettings();
    if (!isCloudConfigured()) {
      const msg = "먼저 Supabase Project URL과 API Key를 입력해 주세요.";
      setCloudTestResult(msg, true);
      showToast(msg, true);
      return;
    }
    setCloudTestResult("클라우드 DB 연결을 확인하는 중...", false);
    const ok = await pullCloudState(true);
    if (ok) {
      populateSettingsFormFromState();
      updateMonthlyCsvStatusNote();
      const msg = `✓ 클라우드 연결 성공! 현재 동기화된 직원: ${employees.length}명`;
      setCloudTestResult(msg, false);
      showToast(msg);
    } else {
      const msg = cloudSyncState.message || "클라우드 연결에 실패했습니다.";
      setCloudTestResult(msg, true);
      showToast(msg, true);
    }
  });

  $("#push-employees-cloud-button").addEventListener("click", async () => {
    settings.supabaseUrl = normalizeSupabaseUrl($("#supabase-url").value);
    settings.supabaseKey = $("#supabase-key").value.trim();
    $("#supabase-url").value = settings.supabaseUrl;
    saveSettings();
    if (!isCloudConfigured()) {
      const msg = "먼저 Supabase Project URL과 API Key를 입력해 주세요.";
      setCloudTestResult(msg, true);
      showToast(msg, true);
      return;
    }
    setCloudTestResult("이 기기의 직원 명단을 클라우드로 올리는 중...", false);
    const ok = await pushCloudState({ pushEmployees: true, pushSettings: true });
    if (ok) {
      const msg = `✓ 이 기기의 직원 ${employees.length}명과 설정을 클라우드에 올렸습니다! 이제 핸드폰에서 [↻ 동기화]를 눌러 주세요.`;
      setCloudTestResult(msg, false);
      showToast(msg);
    } else {
      const msg = cloudSyncState.message || "직원 명단을 클라우드로 올리지 못했습니다.";
      setCloudTestResult(msg, true);
      showToast(msg, true);
    }
  });

  $("#set-current-gps-button").addEventListener("click", () => {
    if (!navigator.geolocation) {
      showToast("이 브라우저에서는 GPS 좌표를 가져올 수 없습니다.", true);
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        $("#gps-lat").value = pos.coords.latitude.toFixed(6);
        $("#gps-lng").value = pos.coords.longitude.toFixed(6);
        showToast("현재 위치가 사업장 좌표로 입력되었습니다.");
      },
      () => {
        showToast("위치 권한을 허용해야 현재 좌표를 가져올 수 있습니다.", true);
      },
      { enableHighAccuracy: true, timeout: 8000 }
    );
  });

  $("#settings-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    settings.supabaseUrl = normalizeSupabaseUrl($("#supabase-url").value);
    settings.supabaseKey = $("#supabase-key").value.trim();
    settings.gpsEnabled = $("#gps-enabled").checked;
    settings.gpsLat = $("#gps-lat").value.trim();
    settings.gpsLng = $("#gps-lng").value.trim();
    settings.gpsRadius = Number($("#gps-radius").value) || 300;
    settings.photoMode = $("#photo-mode").value || "off";
    if ($("#auto-monthly-csv")) {
      settings.autoMonthlyCsv = $("#auto-monthly-csv").checked;
    }

    const newAdminPin = $("#new-admin-pin").value.trim();
    if (newAdminPin) {
      if (!/^\d{4,8}$/.test(newAdminPin)) {
        showToast("관리자 PIN은 4~8자리 숫자로 입력해 주세요.", true);
        return;
      }
      settings.adminPin = newAdminPin;
    }

    saveSettings();
    updateMonthlyCsvStatusNote();
    if (isCloudConfigured()) {
      setCloudTestResult("설정 저장 및 클라우드 동기화 중...", false);
      const pushed = await pushCloudState({ pushSettings: true });
      if (!pushed) {
        const msg = cloudSyncState.message || "클라우드 동기화에 실패했습니다.";
        setCloudTestResult(msg, true);
        showToast(msg, true);
        return;
      }
      $("#settings-dialog").close();
      showToast("앱 및 클라우드 설정이 저장되고 동기화되었습니다.");
      return;
    }

    cloudSyncState = { status: "local", message: "", lastSyncedAt: null };
    inactivityWarningInfo = null;
    updateSyncStatusUI();
    updateCloudInactivityBanner();
    $("#settings-dialog").close();
    showToast("앱 설정이 저장되었습니다.");
  });

  $("#refresh-sync-button").addEventListener("click", async () => {
    if (isCloudConfigured()) {
      await pullCloudState(false);
    } else {
      records = loadRecords();
      employees = loadEmployees();
      populateEmployeeSelect();
      updateEmployeeCard();
      updateSummary();
      renderTable();
      showToast("화면을 최신 상태로 새로고침했습니다.");
    }
  });

  // 클라우드 6일 미사용 경고 / 복구 안내 버튼
  $("#keepalive-sync-button").addEventListener("click", async () => {
    if (!isCloudConfigured()) return;
    const btn = $("#keepalive-sync-button");
    if (btn) btn.disabled = true;
    const ok = await pushCloudState({});
    if (btn) btn.disabled = false;
    if (ok) {
      showToast("클라우드 DB 접속을 갱신했습니다. 7일 일시정지 카운트가 초기화되었습니다.");
    } else {
      showToast(cloudSyncState.message || "DB에 연결할 수 없습니다. [다시 세팅·복구 방법]을 확인해 주세요.", true);
    }
  });

  $("#open-recovery-guide-button").addEventListener("click", () => {
    $("#recovery-guide-dialog").showModal();
  });

  $("#settings-recovery-guide-button").addEventListener("click", () => {
    $("#recovery-guide-dialog").showModal();
  });

  $("#dismiss-inactivity-banner").addEventListener("click", () => {
    cloudInactivityBannerDismissed = true;
    updateCloudInactivityBanner();
  });

  $("#recovery-open-settings-button").addEventListener("click", () => {
    $("#recovery-guide-dialog").close();
    if (adminUnlocked) {
      $("#settings-button").click();
    } else {
      $("#admin-pin-input").value = "";
      $("#admin-pin-error").classList.add("hidden");
      $("#admin-pin-dialog").showModal();
    }
  });

  // 스마트폰 앱 설치 및 외부 브라우저 전환
  $("#install-button").addEventListener("click", async () => {
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      if (choice?.outcome === "accepted") {
        updateInstallEnvironmentUI();
      }
    } else {
      updateInstallEnvironmentUI();
      $("#install-guide-dialog").showModal();
    }
  });
  $("#open-external-browser-button").addEventListener("click", openInExternalBrowser);
  $("#modal-open-external-button").addEventListener("click", openInExternalBrowser);
  $("#dismiss-inapp-banner").addEventListener("click", () => {
    inappBannerDismissed = true;
    $("#inapp-banner").classList.add("hidden");
  });
  $("#copy-app-url-button").addEventListener("click", async () => {
    const targetUrl = getExternalBrowserTargetUrl();
    try {
      await navigator.clipboard.writeText(targetUrl);
      showToast("앱 주소가 복사되었습니다. 크롬이나 Safari 주소창에 붙여넣어 열어 주세요.");
    } catch {
      window.prompt("아래 주소를 복사해 크롬이나 Safari에서 열어 주세요.", targetUrl);
    }
  });

  $("#filter-date").addEventListener("change", renderTable);
  $("#filter-department").addEventListener("change", renderTable);
  $("#export-button").addEventListener("click", exportCsv);
  $("#export-monthly-button").addEventListener("click", () => {
    const ym = ($("#filter-date").value || localDateKey()).slice(0, 7);
    const department = $("#filter-department").value;
    exportMonthlyCsv(ym, { department });
    showToast(`${ym} 월간 근태 CSV 파일을 내보냈습니다.`);
  });
  $("#monthly-csv-banner-download").addEventListener("click", () => {
    const ym = lastMonthlyBannerMonth || ($("#filter-date").value || localDateKey()).slice(0, 7);
    exportMonthlyCsv(ym, { markAutoExported: true, department: "all" });
    showToast(`${ym} 월간 근태 CSV 파일을 저장했습니다.`);
  });
  $("#dismiss-monthly-csv-banner").addEventListener("click", () => {
    monthlyCsvBannerDismissed = true;
    $("#monthly-csv-banner").classList.add("hidden");
  });
  $("#attendance-rows").addEventListener("click", (event) => {
    const photoBtn = event.target.closest("[data-view-photo]");
    if (photoBtn) {
      openPhotoViewer(photoBtn.dataset.viewPhoto);
      return;
    }
    const button = event.target.closest("[data-edit]");
    if (button) openEditor(button.dataset.edit);
  });
  $("#edit-form").addEventListener("submit", saveEdit);

  // 모든 다이얼로그 닫기 버튼 공통 처리
  document.querySelectorAll("[data-close-dialog]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const dialog = document.getElementById(btn.dataset.closeDialog);
      if (dialog) dialog.close();
    });
  });
}

initialize();
