const DEFAULT_EMPLOYEES = [
  { id: "E001", name: "유성희", department: "총무부", shift: "unspecified", pin: "0001" },
  { id: "E002", name: "이지유", department: "총무부", shift: "unspecified", pin: "0002" },
  { id: "E003", name: "박태성", department: "가공실", shift: "unspecified", pin: "0003" },
  { id: "E004", name: "박태도", department: "압출실", shift: "day", pin: "0004" },
  { id: "E005", name: "이윤노", department: "압출실", shift: "day", pin: "0005" },
  { id: "E006", name: "라봉호", department: "압출실", shift: "day", pin: "0006" },
  { id: "E007", name: "권성준", department: "가공실", shift: "unspecified", pin: "0007" },
  { id: "E008", name: "루벨", department: "압출실", shift: "day", pin: "0008" },
  { id: "E009", name: "샤피쿨", department: "가공실", shift: "unspecified", pin: "0009" },
  { id: "E010", name: "샤킬", department: "가공실", shift: "unspecified", pin: "0010" },
  { id: "E011", name: "라뚤", department: "가공실", shift: "unspecified", pin: "0011" },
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
const OVERNIGHT_MAX_HOURS = 18;

const SUPABASE_SETUP_SQL = `-- Supabase SQL Editor에 붙여넣고 Run을 눌러주세요
create table if not exists public.oneul_sync (
  id text primary key,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.oneul_sync enable row level security;

drop policy if exists "Allow anon read write" on public.oneul_sync;
create policy "Allow anon read write"
  on public.oneul_sync
  for all
  to anon
  using (true)
  with check (true);`;

const $ = (selector) => document.querySelector(selector);
let employees = loadEmployees();
let byId = new Map(employees.map((employee) => [employee.id, employee]));
let records = loadRecords();
let settings = loadSettings();
let activeRecordKey = null;
let adminUnlocked = false;
let deferredInstallPrompt = null;
let toastTimer;

function defaultPinForId(id) {
  const digits = String(id).replace(/\D/g, "");
  return digits.padStart(4, "0").slice(-4) || "0000";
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
        name: emp.name === "권석준" ? "권성준" : emp.name,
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
    if (syncCloud) pushCloudState();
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
    adminPin: "1234",
  };
  try {
    const saved = localStorage.getItem(SETTINGS_KEY);
    if (!saved) return defaults;
    const loaded = { ...defaults, ...JSON.parse(saved) };
    if (!loaded.gpsLat || !loaded.gpsLng) loaded.gpsEnabled = true;
    if (!loaded.gpsRadius || loaded.gpsRadius === 200) loaded.gpsRadius = 300;
    return loaded;
  } catch {
    return defaults;
  }
}

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    updateSyncStatusUI();
    updateGpsStatusUI();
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

function saveRecords(syncCloud = true) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(records));
    if (syncCloud) pushCloudState();
    return true;
  } catch (error) {
    console.error("출퇴근 기록을 저장하지 못했습니다.", error);
    showToast("저장에 실패했습니다. 브라우저 저장 공간을 확인해 주세요.", true);
    return false;
  }
}

function isCloudConfigured() {
  return Boolean(settings.supabaseUrl && settings.supabaseKey);
}

function updateSyncStatusUI(syncState = null) {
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

  dot.className = "live-dot cloud";
  label.textContent = syncState === "syncing" ? "동기화 중..." : "클라우드 연동됨";
  if (pill) {
    pill.textContent = "클라우드 연결됨";
    pill.className = "status-badge present";
  }
  if (note) {
    note.textContent =
      "클라우드 DB(Supabase)와 실시간 동기화 중입니다. 전 직원이 각자 스마트폰에서 기록한 출퇴근 현황이 함께 집계됩니다.";
  }
}

async function pullCloudState(silent = true) {
  if (!isCloudConfigured()) return false;
  updateSyncStatusUI("syncing");
  const baseUrl = settings.supabaseUrl.replace(/\/+$/, "");
  try {
    const response = await fetch(`${baseUrl}/rest/v1/oneul_sync?id=eq.main&select=data`, {
      headers: {
        apikey: settings.supabaseKey,
        Authorization: `Bearer ${settings.supabaseKey}`,
      },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const rows = await response.json();
    if (Array.isArray(rows) && rows.length > 0 && rows[0].data) {
      const remote = rows[0].data;
      if (remote.records && typeof remote.records === "object") {
        records = { ...records, ...remote.records };
        saveRecords(false);
      }
      if (Array.isArray(remote.employees) && remote.employees.length > 0) {
        employees = remote.employees;
        saveEmployees(false);
        populateEmployeeSelect();
      }
      if (remote.gps && typeof remote.gps === "object") {
        settings.gpsEnabled = Boolean(remote.gps.gpsEnabled);
        settings.gpsLat = remote.gps.gpsLat ?? settings.gpsLat;
        settings.gpsLng = remote.gps.gpsLng ?? settings.gpsLng;
        settings.gpsRadius = remote.gps.gpsRadius ?? settings.gpsRadius;
        saveSettings();
      }
      updateEmployeeCard();
      updateSummary();
      renderTable();
    } else {
      await pushCloudState();
    }
    updateSyncStatusUI();
    if (!silent) showToast("클라우드 DB와 최신 데이터를 동기화했습니다.");
    return true;
  } catch (error) {
    console.error("클라우드 동기화 실패:", error);
    updateSyncStatusUI();
    if (!silent) {
      showToast("클라우드 연결에 실패했습니다. URL/Key 및 SQL 테이블 생성을 확인해 주세요.", true);
    }
    return false;
  }
}

async function pushCloudState() {
  if (!isCloudConfigured()) return false;
  const baseUrl = settings.supabaseUrl.replace(/\/+$/, "");
  const payload = {
    id: "main",
    data: {
      records,
      employees,
      gps: {
        gpsEnabled: settings.gpsEnabled,
        gpsLat: settings.gpsLat,
        gpsLng: settings.gpsLng,
        gpsRadius: settings.gpsRadius,
      },
    },
    updated_at: new Date().toISOString(),
  };
  try {
    const response = await fetch(`${baseUrl}/rest/v1/oneul_sync`, {
      method: "POST",
      headers: {
        apikey: settings.supabaseKey,
        Authorization: `Bearer ${settings.supabaseKey}`,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates",
      },
      body: JSON.stringify(payload),
    });
    return response.ok;
  } catch (error) {
    console.error("클라우드 저장 실패:", error);
    return false;
  }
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
  $("#today-label").textContent = formatDate(localDateKey());
}

function selectedEmployee() {
  return byId.get($("#employee-select").value);
}

function updateEmployeeCard() {
  const employee = selectedEmployee();
  const isExtrusion = employee?.department === "압출실";
  const shiftSelect = $("#shift-select");
  if (!isExtrusion) {
    shiftSelect.value = "day";
  } else if (!["day", "night", "fridayNight"].includes(shiftSelect.value)) {
    shiftSelect.value = ["night", "fridayNight"].includes(employee.shift) ? employee.shift : "day";
  }
  shiftSelect.disabled = !isExtrusion;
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

  $("#check-in-value").textContent = formatTime(record?.checkIn, date);
  $("#check-out-value").textContent = formatTime(record?.checkOut, date);
  $("#check-in-value").classList.toggle("recorded", Boolean(record?.checkIn));
  $("#check-out-value").classList.toggle("recorded", Boolean(record?.checkOut));

  const button = $("#clock-button");
  button.disabled = !employee || employee.department === "부서 미정" || Boolean(record?.checkOut);
  if (employee?.department === "부서 미정") {
    $("#clock-button-icon").textContent = "!";
    $("#clock-button-label").textContent = "부서 지정 필요";
    $("#clock-hint").textContent = "관리자가 직원 관리에서 부서를 지정한 뒤 기록할 수 있습니다.";
    return;
  }
  if (record?.checkOut) {
    $("#clock-button-icon").textContent = "✓";
    $("#clock-button-label").textContent = "오늘 근무 완료";
    $("#clock-hint").textContent = "오늘의 출퇴근 기록이 모두 완료되었습니다.";
  } else if (record?.checkIn) {
    $("#clock-button-icon").textContent = "↙";
    $("#clock-button-label").textContent = isOvernight ? "전일 근무 퇴근하기" : "퇴근하기";
    $("#clock-hint").textContent = "본인 PIN 4자리를 입력하고 퇴근 버튼을 눌러 근무를 마무리하세요.";
  } else {
    $("#clock-button-icon").textContent = "↗";
    $("#clock-button-label").textContent = "출근하기";
    $("#clock-hint").textContent = "본인 PIN 4자리를 입력하고 버튼을 눌러 오늘의 출근을 기록하세요.";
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
  toast.style.color = isError ? "#c34d46" : "";
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toast.textContent = "";
  }, 4000);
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
  if (!settings.gpsEnabled || !settings.gpsLat || !settings.gpsLng) {
    box.classList.add("hidden");
    return;
  }
  box.classList.remove("hidden");
  text.textContent = `사업장 반경 ${settings.gpsRadius || 300}m 이내 위치 인증이 활성화되어 있습니다.`;
}

function verifyGpsLocation() {
  return new Promise((resolve) => {
    if (!settings.gpsEnabled) {
      resolve({ ok: false, message: "관리자가 사업장 GPS 반경 제한을 켜야 출퇴근을 기록할 수 있습니다." });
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
        if (dist <= radius) {
          $("#gps-status-text").textContent = `사업장 위치 확인 완료 (거리 약 ${dist}m)`;
          resolve({ ok: true, distance: dist });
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
      <td>${employee.name}</td>
      <td>${employee.department}</td>
      <td>${SHIFTS[shift]?.label || shift}</td>
      <td>${formatTime(record?.checkIn, date)}</td>
      <td>${formatTime(record?.checkOut, date)}</td>
      <td><span class="status-badge ${state[1]}">${state[0]}</span></td>
      <td><button class="edit-button" type="button" data-edit="${key}">정정</button></td>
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
      .map((item) => `<li>[${formatTime(item.at)}] 사유: ${item.reason}</li>`)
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
  const oldValues = { checkIn: record.checkIn || null, checkOut: record.checkOut || null };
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

  record.checkIn = checkIn;
  record.checkOut = checkOut;
  record.history = Array.isArray(record.history) ? record.history : [];
  record.history.push({
    at: new Date().toISOString(),
    reason,
    before: oldValues,
    after: { checkIn, checkOut },
  });
  records[activeRecordKey] = record;
  if (!saveRecords()) {
    if (isNewRecord) {
      delete records[activeRecordKey];
    } else {
      record.checkIn = oldValues.checkIn;
      record.checkOut = oldValues.checkOut;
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
    ["날짜", "직원번호", "이름", "부서", "근무조", "출근", "퇴근", "상태"],
    ...rows.map(({ employee, shift, record }) => {
      const status =
        record?.checkIn && record?.checkOut
          ? "퇴근 완료"
          : record?.checkIn
            ? "근무 중"
            : "미출근";
      return [
        date,
        employee.id,
        employee.name,
        employee.department,
        SHIFTS[shift]?.label || shift,
        formatTime(record?.checkIn, date),
        formatTime(record?.checkOut, date),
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

function populateEmployeeSelect() {
  const select = $("#employee-select");
  const previousValue = select.value;
  select.innerHTML = employees
    .map((employee) => `<option value="${employee.id}">${employee.name} · ${employee.department}</option>`)
    .join("");

  const savedDeviceEmp = localStorage.getItem(DEVICE_EMP_KEY);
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
  if (view === "admin") renderTable();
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
  updateEmployeeCard();
  updateSummary();
  renderTable();
  registerServiceWorker();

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
      $("#employee-select").disabled = false;
      showToast("직원 이름 고정이 해제되었습니다.");
    }
  });

  $("#shift-select").addEventListener("change", () => {
    const employee = selectedEmployee();
    if (employee?.department === "압출실") {
      employee.shift = $("#shift-select").value;
      saveEmployees();
    }
    updateEmployeeCard();
  });

  $("#attendance-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const employee = selectedEmployee();
    if (!employee) {
      showToast("직원을 선택해 주세요.", true);
      return;
    }
    if (employee.department === "부서 미정") {
      showToast("관리자가 먼저 직원의 부서를 지정해야 합니다.", true);
      return;
    }

    const inputPin = $("#employee-pin").value.trim();
    const expectedPin = employee.pin || defaultPinForId(employee.id);
    if (inputPin !== expectedPin) {
      showToast(`본인 확인 PIN 번호가 일치하지 않습니다. (초기값: ${defaultPinForId(employee.id)})`, true);
      $("#employee-pin").focus();
      return;
    }

    const gpsCheck = await verifyGpsLocation();
    if (!gpsCheck.ok) {
      showToast(gpsCheck.message, true);
      return;
    }

    const shift = $("#shift-select").value;
    const { key, record: existing, date: targetDate } = resolveActiveRecord(employee.id, shift);
    if (existing?.checkOut) return;

    const isCheckingOut = Boolean(existing?.checkIn);
    if (isCheckingOut) {
      existing.checkOut = new Date().toISOString();
    } else {
      records[key] = {
        date: targetDate,
        employeeId: employee.id,
        shift,
        checkIn: new Date().toISOString(),
        checkOut: null,
        history: [],
      };
    }

    if (!saveRecords()) return;
    $("#employee-pin").value = "";
    updateEmployeeCard();
    updateSummary();
    renderTable();
    showToast(
      isCheckingOut
        ? `${employee.name} 님 퇴근이 기록되었습니다. 오늘도 수고하셨습니다!`
        : `${employee.name} 님 출근이 기록되었습니다. 안전하게 근무하세요!`
    );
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

  // 앱·클라우드·GPS 설정
  $("#settings-button").addEventListener("click", () => {
    $("#supabase-url").value = settings.supabaseUrl || "";
    $("#supabase-key").value = settings.supabaseKey || "";
    $("#gps-enabled").checked = Boolean(settings.gpsEnabled);
    $("#gps-lat").value = settings.gpsLat || "";
    $("#gps-lng").value = settings.gpsLng || "";
    $("#gps-radius").value = settings.gpsRadius || 300;
    $("#new-admin-pin").value = "";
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

  $("#test-cloud-button").addEventListener("click", async () => {
    settings.supabaseUrl = $("#supabase-url").value.trim();
    settings.supabaseKey = $("#supabase-key").value.trim();
    saveSettings();
    const ok = await pullCloudState(false);
    if (ok) {
      await pushCloudState();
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
    settings.supabaseUrl = $("#supabase-url").value.trim();
    settings.supabaseKey = $("#supabase-key").value.trim();
    settings.gpsEnabled = $("#gps-enabled").checked;
    settings.gpsLat = $("#gps-lat").value.trim();
    settings.gpsLng = $("#gps-lng").value.trim();
    settings.gpsRadius = Number($("#gps-radius").value) || 300;

    const newAdminPin = $("#new-admin-pin").value.trim();
    if (newAdminPin) {
      if (!/^\d{4,8}$/.test(newAdminPin)) {
        showToast("관리자 PIN은 4~8자리 숫자로 입력해 주세요.", true);
        return;
      }
      settings.adminPin = newAdminPin;
    }

    saveSettings();
    if (isCloudConfigured()) {
      await pushCloudState();
    }
    $("#settings-dialog").close();
    showToast("앱 및 클라우드 설정이 저장되었습니다.");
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

  // 스마트폰 앱 설치 안내
  $("#install-button").addEventListener("click", async () => {
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
    } else {
      $("#install-guide-dialog").showModal();
    }
  });

  $("#filter-date").addEventListener("change", renderTable);
  $("#filter-department").addEventListener("change", renderTable);
  $("#export-button").addEventListener("click", exportCsv);
  $("#attendance-rows").addEventListener("click", (event) => {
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
