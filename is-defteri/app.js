/* İş Defteri — local-first MVP. Data stays in this browser profile. */
(() => {
  "use strict";

  const DB_NAME = "is-defteri-private";
  const DB_VERSION = 1;
  const MAX_FILE_SIZE = 8 * 1024 * 1024;
  const MAX_BACKUP_SIZE = 80 * 1024 * 1024;
  const STATUS = { planned: "Planlandı", in_progress: "Devam ediyor", postponed: "Ertelendi", completed: "Tamamlandı", closed: "Kapandı" };
  const PRIORITY = { high: "Yüksek", medium: "Normal", low: "Düşük" };
  const SCOPE = { personal: "Kişisel", company: "Şirket" };
  const ACTIVE = new Set(["planned", "in_progress", "postponed"]);
  const $ = id => document.getElementById(id);
  let db;
  let supabaseClient = null;
  let cloudUser = null;
  let cloudReady = false;
  let syncPromise = null;
  let syncErrorShown = false;
  let authMode = "signin";
  let tasks = [];
  let projects = [];
  let settings = { morningTime: "09:00", eveningTime: "20:00" };
  let activeView = "dashboard-view";
  let reportType = "morning";
  let currentReportSections = [];
  let toastTimer;
  let objectUrls = [];

  const uuid = () => crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const localDate = (date = new Date()) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  const today = () => localDate();
  const dayOf = value => value ? localDate(new Date(value)) : "";
  const dateLabel = value => {
    if (!value) return "Tarih belirlenmedi";
    const date = new Date(`${value}T12:00:00`);
    return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat("tr-TR", { day: "numeric", month: "short", year: "numeric" }).format(date);
  };
  const timeLabel = value => value ? new Intl.DateTimeFormat("tr-TR", { hour: "2-digit", minute: "2-digit" }).format(new Date(value)) : "";
  const byId = (list, id) => list.find(item => item.id === id);
  const textNode = (tag, text, className) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.textContent = text == null ? "" : String(text);
    return node;
  };
  const button = (text, className, action, id) => {
    const node = document.createElement("button");
    node.type = "button";
    node.className = className;
    node.textContent = text;
    if (action) node.dataset.action = action;
    if (id) node.dataset.id = id;
    return node;
  };
  const replace = (node, children) => node.replaceChildren(...children);

  function openDatabase() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = event => {
        const storeDb = event.target.result;
        if (!storeDb.objectStoreNames.contains("tasks")) storeDb.createObjectStore("tasks", { keyPath: "id" });
        if (!storeDb.objectStoreNames.contains("projects")) storeDb.createObjectStore("projects", { keyPath: "id" });
        if (!storeDb.objectStoreNames.contains("attachments")) storeDb.createObjectStore("attachments", { keyPath: "id" });
        if (!storeDb.objectStoreNames.contains("settings")) storeDb.createObjectStore("settings", { keyPath: "key" });
      };
      request.onsuccess = () => { db = request.result; resolve(); };
      request.onerror = () => reject(request.error || new Error("Yerel veri alanı açılamadı."));
      request.onblocked = () => reject(new Error("Veri alanı başka bir sekmede meşgul. Diğer İş Defteri sekmelerini kapatıp yeniden dene."));
    });
  }

  function transact(storeNames, mode, work) {
    return new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(storeNames, mode); }
      catch (error) { reject(error); return; }
      let result;
      try { result = work(tx); }
      catch (error) { tx.abort(); reject(error); return; }
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error || new Error("Veri kaydedilemedi."));
      tx.onabort = () => reject(tx.error || new Error("İşlem tamamlanamadı."));
    });
  }

  function readAll(store) {
    return new Promise((resolve, reject) => {
      const request = db.transaction(store, "readonly").objectStore(store).getAll();
      request.onsuccess = () => resolve(request.result || []);
      request.onerror = () => reject(request.error || new Error("Kayıtlar okunamadı."));
    });
  }

  function readOne(store, id) {
    return new Promise((resolve, reject) => {
      const request = db.transaction(store, "readonly").objectStore(store).get(id);
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error || new Error("Kayıt okunamadı."));
    });
  }

  function setSyncStatus(state, label) {
    const element = $("sync-status");
    element.dataset.state = state;
    element.textContent = label;
  }

  function settingKey() { return cloudUser ? `preferences:${cloudUser.id}` : "preferences"; }

  function showAuth(message = "") {
    $("app-root").hidden = true;
    $("auth-screen").hidden = false;
    $("auth-submit").disabled = !supabaseClient;
    $("auth-mode-toggle").hidden = !supabaseClient;
    $("auth-message").textContent = message;
    $("auth-message").classList.remove("success");
    setSyncStatus("idle", "Giriş gerekli");
  }

  function setAuthMode(mode) {
    authMode = mode === "signup" ? "signup" : "signin";
    $("auth-title").textContent = authMode === "signup" ? "Kişisel hesabını oluştur" : "İş Defteri’ne giriş yap";
    $("auth-submit").textContent = authMode === "signup" ? "Hesap oluştur" : "Giriş yap";
    $("auth-mode-toggle").textContent = authMode === "signup" ? "Zaten hesabın var mı? Giriş yap" : "İlk kullanım mı? Hesap oluştur";
    $("auth-form").elements.password.autocomplete = authMode === "signup" ? "new-password" : "current-password";
    $("auth-message").textContent = "";
  }

  async function activateUser(user) {
    if (!user?.id) return;
    const alreadyActive = cloudUser?.id === user.id && $("auth-screen").hidden;
    cloudUser = user;
    cloudReady = true;
    $("auth-screen").hidden = true;
    $("app-root").hidden = false;
    $("sign-out").hidden = false;
    if (!alreadyActive) await loadState();
  }

  function deactivateUser() {
    cloudUser = null;
    cloudReady = false;
    tasks = [];
    projects = [];
    settings = { morningTime: "09:00", eveningTime: "20:00" };
    setAuthMode("signin");
    $("sign-out").hidden = true;
    showAuth();
  }

  async function initSupabase() {
    const config = window.APP_CONFIG;
    if (!config?.configured || !config.url || !config.key) {
      showAuth("Supabase bağlantı ayarı bulunamadı. Uygulama klasöründeki .env dosyasında SUPABASE_URL ve publishable SUPABASE_KEY olmalı.");
      return;
    }
    if (!window.supabase?.createClient) {
      showAuth("Supabase istemcisi yüklenemedi. Bağlantını kontrol edip sayfayı yenile.");
      return;
    }
    supabaseClient = window.supabase.createClient(config.url, config.key, {
      auth: { autoRefreshToken: true, persistSession: true, detectSessionInUrl: true, flowType: "pkce" }
    });
    supabaseClient.auth.onAuthStateChange((_event, session) => {
      setTimeout(() => {
        if (session?.user) activateUser(session.user).catch(error => { console.error(error); toast("Oturum açıldı; veriler okunamadı."); });
        else if (cloudUser) deactivateUser();
      }, 0);
    });
    const { data, error } = await supabaseClient.auth.getSession();
    if (error) { showAuth("Oturum bilgisi okunamadı. Yeniden dene."); return; }
    if (data.session?.user) await activateUser(data.session.user);
    else showAuth();
  }

  function toProjectRow(project) {
    return { id: project.id, owner_id: cloudUser.id, name: project.name, scope: project.scope, description: project.description || "", created_at: project.createdAt, updated_at: project.updatedAt };
  }

  function fromProjectRow(row) {
    return { id: row.id, localOwnerId: cloudUser.id, name: row.name, scope: row.scope, description: row.description || "", createdAt: row.created_at, updatedAt: row.updated_at };
  }

  function toTaskRow(task) {
    return {
      id: task.id, owner_id: cloudUser.id, title: task.title, scope: task.scope, project_id: task.projectId || null,
      assignee: task.assignee || "", due_date: task.dueDate || null, priority: task.priority, status: task.status,
      postpone_reason: task.postponeReason || "", follow_up_date: task.followUpDate || null, description: task.description || "",
      attachment_ids: task.attachmentIds || [], attachment_meta: task.attachmentMeta || [], history: task.history || [],
      created_at: task.createdAt, updated_at: task.updatedAt
    };
  }

  function fromTaskRow(row) {
    const metadata = Array.isArray(row.attachment_meta) ? row.attachment_meta : [];
    return {
      id: row.id, localOwnerId: cloudUser.id, title: row.title, scope: row.scope, projectId: row.project_id || "",
      assignee: row.assignee || "", dueDate: row.due_date || "", priority: row.priority || "medium", status: row.status || "planned",
      postponeReason: row.postpone_reason || "", followUpDate: row.follow_up_date || "", description: row.description || "",
      attachmentIds: Array.isArray(row.attachment_ids) ? row.attachment_ids : metadata.map(item => item.id),
      attachmentMeta: metadata, history: Array.isArray(row.history) ? row.history : [], createdAt: row.created_at, updatedAt: row.updated_at
    };
  }

  function isNewer(local, remote) {
    if (local.syncPending) return true;
    const localTime = Date.parse(local.updatedAt || local.createdAt || "") || 0;
    const remoteTime = Date.parse(remote.updatedAt || remote.createdAt || "") || 0;
    return localTime > remoteTime;
  }

  function mergeTaskRecords(local, remote) {
    const history = new Map();
    for (const event of [...(remote.history || []), ...(local.history || [])]) if (event?.id) history.set(event.id, event);
    const metadata = new Map();
    for (const item of [...(remote.attachmentMeta || []), ...(local.attachmentMeta || [])]) {
      if (!item?.id) continue;
      const previous = metadata.get(item.id);
      metadata.set(item.id, { ...(previous || {}), ...item, storagePath: item.storagePath || previous?.storagePath || "" });
    }
    return {
      ...remote,
      ...local,
      attachmentIds: [...new Set([...(remote.attachmentIds || []), ...(local.attachmentIds || [])])],
      attachmentMeta: [...metadata.values()],
      history: [...history.values()].sort((a, b) => String(a.at || "").localeCompare(String(b.at || "")))
    };
  }

  function remoteError(error) {
    const text = String(error?.message || "");
    if (text.includes("work_tasks") || text.includes("work_projects") || text.includes("work_settings") || error?.code === "PGRST205") {
      return new Error("Supabase tabloları hazır değil. supabase/schema.sql dosyasını Supabase SQL Editor’da çalıştır.");
    }
    return new Error(text || "Supabase eşitlemesi başarısız oldu.");
  }

  function safeFileName(value) {
    return String(value || "ek").normalize("NFKD").replace(/[^a-zA-Z0-9._-]/g, "_").slice(-80) || "ek";
  }

  async function compressPhoto(file) {
    const supportedTypes = new Set(["image/jpeg", "image/png", "image/webp"]);
    const maxSourceSize = 32 * 1024 * 1024;
    if (!supportedTypes.has(file.type) || file.size > maxSourceSize || typeof createImageBitmap !== "function") return file;

    let bitmap = null;
    let canvas = null;
    try {
      bitmap = await createImageBitmap(file);
      if (!bitmap.width || !bitmap.height) return file;
      canvas = document.createElement("canvas");
      let bestBlob = null;

      for (const maxDimension of [1920, 1600, 1280]) {
        const scale = Math.min(1, maxDimension / Math.max(bitmap.width, bitmap.height));
        canvas.width = Math.max(1, Math.round(bitmap.width * scale));
        canvas.height = Math.max(1, Math.round(bitmap.height * scale));
        const context = canvas.getContext("2d");
        if (!context) return file;
        context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);

        for (const quality of [0.82, 0.7, 0.55]) {
          const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/webp", quality));
          if (!blob || blob.type !== "image/webp") return file;
          if (blob.size < file.size && (!bestBlob || blob.size < bestBlob.size)) bestBlob = blob;
          if (blob.size <= MAX_FILE_SIZE && blob.size < file.size) {
            const baseName = file.name.replace(/\.[^/.]+$/, "") || "photo";
            return new File([blob], `${baseName}.webp`, { type: blob.type, lastModified: file.lastModified || Date.now() });
          }
        }
      }

      if (!bestBlob) return file;
      const baseName = file.name.replace(/\.[^/.]+$/, "") || "photo";
      return new File([bestBlob], `${baseName}.webp`, { type: bestBlob.type, lastModified: file.lastModified || Date.now() });
    } catch {
      return file;
    } finally {
      bitmap?.close();
      if (canvas) { canvas.width = 0; canvas.height = 0; }
    }
  }
  async function uploadTaskFiles(task) {
    const metadata = [...(task.attachmentMeta || [])];
    const byAttachmentId = new Map(metadata.map(item => [item.id, item]));
    for (const id of task.attachmentIds || []) {
      const record = await readOne("attachments", id);
      if (!record) continue;
      let item = byAttachmentId.get(id) || { id, name: record.name, type: record.type, size: record.size, createdAt: record.createdAt };
      if (record.blob && !item.storagePath) {
        const storagePath = `${cloudUser.id}/${task.id}/${id}-${safeFileName(record.name)}`;
        const { error } = await supabaseClient.storage.from("work-files").upload(storagePath, record.blob, { upsert: true, contentType: record.type || "application/octet-stream" });
        if (error) throw remoteError(error);
        item = { ...item, storagePath };
        record.remotePath = storagePath;
        record.localOwnerId = cloudUser.id;
        byAttachmentId.set(id, item);
        await transact(["attachments"], "readwrite", tx => tx.objectStore("attachments").put(record));
      } else if (!item.storagePath && record.remotePath) item = { ...item, storagePath: record.remotePath };
      byAttachmentId.set(id, item);
    }
    return [...byAttachmentId.values()].filter(item => (task.attachmentIds || []).includes(item.id));
  }

  async function pushTask(task) {
    task.localOwnerId = cloudUser.id;
    task.attachmentMeta = await uploadTaskFiles(task);
    const { error } = await supabaseClient.from("work_tasks").upsert(toTaskRow(task), { onConflict: "id" });
    if (error) throw remoteError(error);
    task.syncPending = false;
  }

  async function claimUnownedRows() {
    const [allTasks, allProjects, oldSettings] = await Promise.all([readAll("tasks"), readAll("projects"), readOne("settings", "preferences")]);
    const unownedTasks = allTasks.filter(row => !row.localOwnerId);
    const unownedProjects = allProjects.filter(row => !row.localOwnerId);
    if (unownedTasks.length || unownedProjects.length) {
      await transact(["tasks", "projects"], "readwrite", tx => {
        for (const row of unownedTasks) tx.objectStore("tasks").put({ ...row, localOwnerId: cloudUser.id });
        for (const row of unownedProjects) tx.objectStore("projects").put({ ...row, localOwnerId: cloudUser.id });
      });
    }
    if (oldSettings && !oldSettings.localOwnerId) {
      const migrated = { key: `preferences:${cloudUser.id}`, value: oldSettings.value, updatedAt: oldSettings.updatedAt || new Date().toISOString(), localOwnerId: cloudUser.id };
      await transact(["settings"], "readwrite", tx => { tx.objectStore("settings").put(migrated); tx.objectStore("settings").delete("preferences"); });
    }
  }

  async function performCloudSync() {
    if (!cloudReady || !cloudUser || !supabaseClient) return;
    setSyncStatus("busy", "Eşitleniyor…");
    await claimUnownedRows();
    const [projectResult, taskResult, settingResult] = await Promise.all([
      supabaseClient.from("work_projects").select("*"),
      supabaseClient.from("work_tasks").select("*"),
      supabaseClient.from("work_settings").select("*").maybeSingle()
    ]);
    const failed = projectResult.error || taskResult.error || settingResult.error;
    if (failed) throw remoteError(failed);
    const localProjectRows = (await readAll("projects")).filter(row => row.localOwnerId === cloudUser.id);
    const localTaskRows = (await readAll("tasks")).filter(row => row.localOwnerId === cloudUser.id);
    const remoteProjects = (projectResult.data || []).map(fromProjectRow);
    const remoteTasks = (taskResult.data || []).map(fromTaskRow);
    const projectMap = new Map(remoteProjects.map(row => [row.id, row]));
    for (const local of localProjectRows) {
      const remote = projectMap.get(local.id);
      if (!remote || isNewer(local, remote)) {
        const { error } = await supabaseClient.from("work_projects").upsert(toProjectRow(local), { onConflict: "id" });
        if (error) throw remoteError(error);
        projectMap.set(local.id, { ...local, syncPending: false });
      }
    }
    const taskMap = new Map(remoteTasks.map(row => [row.id, row]));
    for (const local of localTaskRows) {
      const remote = taskMap.get(local.id);
      if (!remote || isNewer(local, remote)) {
        const merged = remote ? mergeTaskRecords(local, remote) : local;
        await pushTask(merged);
        taskMap.set(local.id, { ...merged, syncPending: false });
      }
    }
    const mergedProjects = [...projectMap.values()];
    const mergedTasks = [...taskMap.values()];
    const localSettings = await readOne("settings", settingKey());
    const remoteSettings = settingResult.data;
    const migrateEveningTime = (remoteSettings && String(remoteSettings.evening_time).slice(0, 5) === "19:00") || localSettings?.value?.eveningTime === "19:00";
    let settingsRow;
    if (remoteSettings) {
      settingsRow = { key: settingKey(), localOwnerId: cloudUser.id, value: { morningTime: String(remoteSettings.morning_time).slice(0, 5), eveningTime: String(remoteSettings.evening_time).slice(0, 5) }, updatedAt: remoteSettings.updated_at };
    }
    if (!remoteSettings || migrateEveningTime || localSettings && isNewer(localSettings, settingsRow)) {
      const value = { ...(localSettings?.value || settings), ...(migrateEveningTime ? { eveningTime: "20:00" } : {}) };
      const { error } = await supabaseClient.from("work_settings").upsert({ owner_id: cloudUser.id, morning_time: value.morningTime || "09:00", evening_time: value.eveningTime || "19:00" }, { onConflict: "owner_id" });
      if (error) throw remoteError(error);
      settingsRow = { key: settingKey(), localOwnerId: cloudUser.id, value, updatedAt: new Date().toISOString() };
    }
    if (settingsRow) settings = { ...settings, ...settingsRow.value };
    await transact(["projects", "tasks", "attachments", "settings"], "readwrite", tx => {
      const projectStore = tx.objectStore("projects");
      const taskStore = tx.objectStore("tasks");
      for (const row of mergedProjects) projectStore.put({ ...row, localOwnerId: cloudUser.id, syncPending: false });
      for (const row of mergedTasks) {
        const safeRow = { ...row, localOwnerId: cloudUser.id, syncPending: false };
        taskStore.put(safeRow);
        for (const item of safeRow.attachmentMeta || []) {
          if (!item?.id || !item.storagePath) continue;
          const request = tx.objectStore("attachments").get(item.id);
          request.onsuccess = () => {
            const current = request.result;
            tx.objectStore("attachments").put({ ...(current || {}), id: item.id, taskId: safeRow.id, name: item.name || current?.name || "Ek dosya", type: item.type || current?.type || "application/octet-stream", size: item.size || current?.size || 0, createdAt: item.createdAt || current?.createdAt || safeRow.createdAt, remotePath: item.storagePath, localOwnerId: cloudUser.id, blob: current?.blob || null });
          };
        }
      }
      if (settingsRow) tx.objectStore("settings").put({ ...settingsRow, syncPending: false });
    });
    setSyncStatus("ok", "Eşitlendi");
    syncErrorShown = false;
  }

  async function syncCloud() {
    if (syncPromise) return syncPromise;
    syncPromise = performCloudSync().catch(error => {
      setSyncStatus("error", "Eşitleme bekliyor");
      if (!syncErrorShown) { toast(error.message || "Veriler bu cihazda saklandı; bulut bağlantısı kurulamadı."); syncErrorShown = true; }
      throw error;
    }).finally(() => { syncPromise = null; });
    return syncPromise;
  }

  async function loadState() {
    if (cloudReady && cloudUser) {
      try { await syncCloud(); }
      catch { /* Keep the IndexedDB copy available when the network/schema is unavailable. */ }
      tasks = (await readAll("tasks")).filter(row => row.localOwnerId === cloudUser.id);
      projects = (await readAll("projects")).filter(row => row.localOwnerId === cloudUser.id);
      const savedSettings = await readOne("settings", settingKey());
      if (savedSettings) {
        settings = { ...settings, ...savedSettings.value };
        if (settings.eveningTime === "19:00") {
          settings = { ...settings, eveningTime: "20:00", updatedAt: new Date().toISOString() };
          await transact(["settings"], "readwrite", tx => tx.objectStore("settings").put({ ...savedSettings, value: settings, updatedAt: settings.updatedAt, syncPending: true }));
        }
      }
    } else {
      tasks = await readAll("tasks");
      projects = await readAll("projects");
      const savedSettings = await readOne("settings", "preferences");
      if (savedSettings) {
        settings = { ...settings, ...savedSettings.value };
        if (settings.eveningTime === "19:00") {
          settings = { ...settings, eveningTime: "20:00", updatedAt: new Date().toISOString() };
          await transact(["settings"], "readwrite", tx => tx.objectStore("settings").put({ ...savedSettings, value: settings, updatedAt: settings.updatedAt, syncPending: true }));
        }
      }
    }
    renderEverything();
  }

  function toast(message) {
    const element = $("toast");
    element.textContent = message;
    element.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { element.hidden = true; }, 3400);
  }

  function addHistory(task, type, note) {
    if (!Array.isArray(task.history)) task.history = [];
    task.history.push({ id: uuid(), type, note: String(note || "").trim(), at: new Date().toISOString() });
  }

  function dueDate(task) {
    return task.status === "postponed" && task.followUpDate ? task.followUpDate : task.dueDate;
  }

  function projectName(id) {
    return byId(projects, id)?.name || "Projesiz";
  }

  function makeBadge(label, className) {
    const badge = textNode("span", label, `badge ${className || ""}`.trim());
    return badge;
  }

  function showView(viewId) {
    if (!$(`${viewId}`)) return;
    activeView = viewId;
    document.querySelectorAll(".view").forEach(view => { view.hidden = view.id !== viewId; });
    document.querySelectorAll("[data-view]").forEach(link => {
      const active = link.dataset.view === viewId;
      link.classList.toggle("active", active);
      if (active) link.setAttribute("aria-current", "page"); else link.removeAttribute("aria-current");
    });
    if (viewId === "dashboard-view") renderDashboard();
    if (viewId === "tasks-view") renderTasks();
    if (viewId === "projects-view") renderProjects();
    if (viewId === "report-view") renderReport();
  }

  function renderEverything() {
    renderTopbar();
    renderMetricCards();
    renderDashboard();
    renderFilterOptions();
    renderTasks();
    renderProjects();
    renderSettings();
    renderReport();
    showView(activeView);
  }

  function renderTopbar() {
    $("topbar-date").textContent = new Intl.DateTimeFormat("tr-TR", { weekday: "long", day: "numeric", month: "long" }).format(new Date());
    const hour = new Date().getHours();
    $("greeting").textContent = hour < 12 ? "Günaydın" : hour < 18 ? "Merhaba" : "İyi akşamlar";
  }

  function eventsOn(task, date) {
    return (task.history || []).filter(event => dayOf(event.at) === date);
  }

  function latestComparisonData(task) {
    return [...(task.history || [])].reverse().find(event => event.type === "data")?.note || "";
  }

  function parseComparisonData(value) {
    const lines = String(value || "").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (lines.length < 2) return { headers: [], rows: [] };
    const first = lines[0];
    const delimiter = [";", "\t", ","].map((char, order) => ({ char, order, count: first.split(char).length - 1 })).sort((a, b) => b.count - a.count || a.order - b.order)[0].char;
    const split = line => {
      const cells = []; let cell = ""; let quoted = false;
      for (let i = 0; i < line.length; i++) {
        const char = line[i];
        if (char === '"' && line[i + 1] === '"' && quoted) { cell += '"'; i++; }
        else if (char === '"') quoted = !quoted;
        else if (char === delimiter && !quoted) { cells.push(cell.trim()); cell = ""; }
        else cell += char;
      }
      cells.push(cell.trim()); return cells;
    };
    const headers = split(first);
    return { headers, rows: lines.slice(1).map(split).filter(row => row.some(Boolean)) };
  }

  const historyLabel = type => ({ postponed: "İş ertelendi", status: "Durum değişti", note: "Kişisel not", data: "Karşılaştırma verisi", created: "Görev oluşturuldu", attachment: "Dosya eklendi", updated: "Kayıt güncellendi" }[type] || "Kayıt güncellendi");
  function reportEventText(event) {
    if (event.type !== "data") return event.note || "Not girilmedi.";
    const { headers, rows } = parseComparisonData(event.note);
    return headers.length ? `${rows.length} satırlık veri tablosu eklendi. Alanlar: ${headers.join(" · ")}.` : "Karşılaştırma verisi eklendi.";
  }

  function renderMetricCards() {
    const date = today();
    const open = tasks.filter(task => ACTIVE.has(task.status));
    const overdue = open.filter(task => dueDate(task) && dueDate(task) < date);
    const postponed = tasks.filter(task => task.status === "postponed");
    const completedToday = tasks.filter(task => eventsOn(task, date).some(event => event.type === "status" && /Tamamlandı|Kapandı/.test(event.note))).length;
    const cards = [
      { label: "Takipteki işler", value: open.length, foot: "Açık ve sıradaki kayıtlar", tone: "" },
      { label: "Geciken", value: overdue.length, foot: "Yeni bir tarih belirlemek isteyebilirsin", tone: "overdue" },
      { label: "Ertelenen", value: postponed.length, foot: "Takip gününü bekleyen işler", tone: "postponed" },
      { label: "Bugün tamamlanan", value: completedToday, foot: "Gün içindeki tamamlamalar", tone: "completed" }
    ];
    replace($("metrics"), cards.map(card => {
      const item = document.createElement("article"); item.className = `metric-card ${card.tone}`.trim();
      item.append(textNode("span", card.label, "metric-label"), textNode("div", card.value, "metric-value"), textNode("p", card.foot, "metric-foot"));
      const dot = document.createElement("span"); dot.className = "metric-dot"; dot.setAttribute("aria-hidden", "true"); item.append(dot);
      return item;
    }));
  }

  function makeTaskCard(task, compact = false) {
    const card = document.createElement("article"); card.className = "task-card";
    card.dataset.taskId = task.id;
    const main = document.createElement("div"); main.className = "task-main";
    const top = document.createElement("div"); top.className = "task-card-top";
    const titleLine = document.createElement("div"); titleLine.className = "task-title-line";
    const title = textNode("h3", task.title, "task-title"); titleLine.append(title);
    top.append(titleLine, makeBadge(STATUS[task.status] || "Planlandı", `status-${task.status}`));
    main.append(top);
    if (task.description) main.append(textNode("p", task.description, "task-description"));
    const meta = document.createElement("div"); meta.className = "task-meta";
    meta.append(makeBadge(task.scope === "company" ? "Şirket" : "Şahsi", task.scope === "company" ? "company" : "personal"));
    const proj = document.createElement("span"); proj.textContent = `▦ ${projectName(task.projectId)}`; meta.append(proj);
    if (task.assignee) { const person = document.createElement("span"); person.textContent = `◎ ${task.assignee}`; meta.append(person); }
    const taskDay = dueDate(task);
    if (taskDay) {
      const due = document.createElement("span"); due.textContent = `◷ ${task.status === "postponed" ? "Takip" : "Son tarih"}: ${dateLabel(taskDay)}`;
      if (taskDay < today() && ACTIVE.has(task.status)) due.className = "due-overdue";
      else if (taskDay === today() && ACTIVE.has(task.status)) due.className = "due-today";
      meta.append(due);
    }
    meta.append(makeBadge(PRIORITY[task.priority] || "Normal", `priority-${task.priority || "medium"}`));
    if (task.attachmentIds?.length) { const files = document.createElement("span"); files.textContent = `▧ ${task.attachmentIds.length} ek`; meta.append(files); }
    main.append(meta);
    const actions = document.createElement("div"); actions.className = "task-actions";
    actions.append(button("Aç / düzenle", "button-secondary", "edit", task.id));
    if (ACTIVE.has(task.status)) {
      actions.append(button("Ertele", "button-secondary", "postpone", task.id));
      actions.append(button("Tamamlandı", "button-primary", "complete", task.id));
    }
    card.append(main, actions);
    if (compact) card.classList.add("task-card-compact");
    return card;
  }

  function activeSorted(list) {
    return [...list].sort((a, b) => {
      const aDue = dueDate(a) || "9999-12-31";
      const bDue = dueDate(b) || "9999-12-31";
      return aDue.localeCompare(bDue) || ({ high: 0, medium: 1, low: 2 }[a.priority] - { high: 0, medium: 1, low: 2 }[b.priority]);
    });
  }

  function emptyState(title, copy, actionText, actionId) {
    const box = document.createElement("div"); box.className = "empty-state";
    box.append(textNode("div", "✳", "empty-icon"), textNode("strong", title), textNode("p", copy));
    if (actionText) box.append(button(actionText, "button-primary", "new-task", actionId || ""));
    return box;
  }

  function renderDashboard() {
    if (!$("today-list")) return;
    const date = today();
    const openTasks = tasks.filter(task => ACTIVE.has(task.status));
    $("today-personal-count").textContent = `Şahsi: ${openTasks.filter(task => task.scope !== "company").length}`;
    $("today-company-count").textContent = `Şirket: ${openTasks.filter(task => task.scope === "company").length}`;
    let due = activeSorted(tasks.filter(task => ACTIVE.has(task.status) && dueDate(task) && dueDate(task) <= date));
    if (!due.length) due = activeSorted(tasks.filter(task => ACTIVE.has(task.status) && dueDate(task) && dueDate(task) > date)).slice(0, 5);
    replace($("today-list"), due.length ? due.slice(0, 6).map(task => makeTaskCard(task, true)) : [emptyState("Henüz sıraya alınmış iş yok", "Aklındaki ilk işi kaydet; proje seçmek isteğe bağlı.", "Yeni görev ekle")]);
    const dayEvents = tasks.flatMap(task => eventsOn(task, date).map(event => ({ task, event }))).sort((a, b) => b.event.at.localeCompare(a.event.at));
    const updatedTaskCount = new Set(dayEvents.map(item => item.task.id)).size;
    const completed = dayEvents.filter(item => item.event.type === "status" && /Tamamlandı|Kapandı/.test(item.event.note)).length;
    const postponedCount = dayEvents.filter(item => item.event.type === "postponed").length;
    $("daily-summary-title").textContent = dayEvents.length ? `${completed} tamamlanan · ${postponedCount} ertelenen` : "Günün özeti hazır";
    const activeCount = tasks.filter(task => ACTIVE.has(task.status) && dueDate(task) && dueDate(task) <= date).length;
    $("daily-summary-copy").textContent = dayEvents.length ? `${updatedTaskCount} görevde güncelleme var. ${activeCount} iş bugün veya daha önce için takipte.` : `${settings.morningTime || "09:00"} sabah ve ${settings.eveningTime || "20:00"} akşam raporunu istediğin zaman Raporlar bölümünden açabilirsin.`;
  }

  function renderFilterOptions() {
    const selects = [$("filter-project"), $("task-project")];
    for (const select of selects) {
      const current = select.value;
      const firstText = select.id === "filter-project" ? "Tüm projeler" : "Projesiz görev";
      const firstValue = select.id === "filter-project" ? "all" : "";
      const options = [new Option(firstText, firstValue), ...projects.map(project => new Option(project.name, project.id))];
      select.replaceChildren(...options);
      if ([...select.options].some(option => option.value === current)) select.value = current;
    }
  }

  function filteredTasks() {
    const query = $("task-search").value.trim().toLocaleLowerCase("tr-TR");
    const scope = $("filter-scope").value;
    const projectId = $("filter-project").value;
    const status = $("filter-status").value;
    const priority = $("filter-priority").value;
    return activeSorted(tasks.filter(task => {
      const matchQuery = !query || [task.title, task.description, task.assignee, projectName(task.projectId), task.postponeReason].some(value => String(value || "").toLocaleLowerCase("tr-TR").includes(query));
      return matchQuery && (scope === "all" || task.scope === scope) && (projectId === "all" || task.projectId === projectId) && (status === "all" || task.status === status) && (priority === "all" || task.priority === priority);
    }));
  }

  function renderTasks() {
    if (!$("task-list")) return;
    const visible = filteredTasks();
    $("task-count").textContent = `${visible.length} görev`;
    replace($("task-list"), visible.length ? visible.map(task => makeTaskCard(task)) : [emptyState("Bu filtreyle eşleşen görev yok", tasks.length ? "Aramanı veya filtrelerini değiştir." : "İlk görevini kaydet; çalışan adı ve proje seçimi isteğe bağlı.", tasks.length ? "" : "Yeni görev ekle")]);
  }

  function renderProjects() {
    const root = $("project-list");
    if (!root) return;
    const cards = projects.map(project => {
      const card = document.createElement("article"); card.className = "project-card";
      card.append(makeBadge(SCOPE[project.scope] || "Kişisel", project.scope), textNode("h2", project.name));
      if (project.description) card.append(textNode("p", project.description));
      const foot = document.createElement("div"); foot.className = "project-card-foot";
      const count = tasks.filter(task => task.projectId === project.id).length;
      foot.append(textNode("span", `${count} görev`, "project-count"));
      const actions = document.createElement("div"); actions.className = "project-actions";
      actions.append(button("Düzenle", "button-secondary", "edit-project", project.id));
      actions.append(button("Görev ekle", "button-primary", "project-task", project.id));
      foot.append(actions); card.append(foot); return card;
    });
    replace(root, cards.length ? cards : [emptyState("Henüz proje yok", "Proje oluşturup görevlerini gruplayabilirsin; projesiz görevler de ekleyebilirsin.", "Yeni proje ekle")]);
  }

  function renderSettings() {
    const form = $("settings-form");
    form.elements.morningTime.value = settings.morningTime || "09:00";
    form.elements.eveningTime.value = settings.eveningTime || "20:00";
  }

  function flattenEvents(date) {
    return tasks.flatMap(task => (task.history || []).filter(event => !date || dayOf(event.at) === date).map(event => ({ task, event }))).sort((a, b) => b.event.at.localeCompare(a.event.at));
  }

  function renderTimeline(root, items) {
    const rows = items.map(({ task, event }) => {
      const row = document.createElement("div"); row.className = "timeline-entry";
      row.append(textNode("time", timeLabel(event.at), "timeline-time"));
      const body = document.createElement("div");
      const title = button(task.title, "timeline-task", "edit", task.id);
      body.append(title, textNode("p", event.note || event.type));
      row.append(body); return row;
    });
    replace(root, rows.length ? rows : [textNode("p", "Bu tarih için kayıtlı güncelleme yok.", "report-empty")]);
  }

  function reportSection(title, items, emptyCopy) {
    const section = document.createElement("section"); section.className = "report-section";
    section.append(textNode("h3", `${title} · ${items.length}`));
    if (!items.length) { section.append(textNode("p", emptyCopy, "report-empty")); return section; }
    const list = document.createElement("ul"); list.className = "report-items";
    for (const task of items) {
      const li = document.createElement("li");
      const extra = task.status === "postponed" && task.postponeReason ? ` — ${task.postponeReason}` : "";
      li.textContent = `${task.title}${task.assignee ? ` · ${task.assignee}` : ""}${extra}`;
      list.append(li);
    }
    section.append(list); return section;
  }

  function renderReport() {
    const root = $("report-content");
    if (!root) return;
    const date = $("report-date").value || today();
    const events = flattenEvents(date);
    const isMorning = reportType === "morning";
    const openDue = activeSorted(tasks.filter(task => ACTIVE.has(task.status) && dueDate(task) && dueDate(task) <= date));
    const highPriority = activeSorted(tasks.filter(task => ACTIVE.has(task.status) && task.priority === "high" && (!dueDate(task) || dueDate(task) >= date)));
    const dayCompleted = tasks.filter(task => eventsOn(task, date).some(event => event.type === "status" && /Tamamlandı|Kapandı/.test(event.note)));
    const dayPostponed = tasks.filter(task => eventsOn(task, date).some(event => event.type === "postponed"));
    const content = document.createElement("div");
    currentReportSections = [];
    content.append(textNode("p", isMorning ? "SABAH ÖZETİ" : "AKŞAM ÖZETİ", "eyebrow"));
    content.append(textNode("h2", `${dateLabel(date)} · ${isMorning ? "Güne hazırlık" : "Gün sonu"}`));
    content.append(textNode("p", isMorning ? "Bugün veya önceki günler için takipte kalan işler ve öncelikler." : "Bugün yaptığın güncellemeler, tamamlanan işler ve sonraki güne kalanlar.", "report-intro"));
    if (isMorning) {
      currentReportSections.push({ title: "Takipte kalan işler", items: openDue, emptyCopy: "Bugün veya önceki günlerden kalan açık iş yok." });
      currentReportSections.push({ title: "Yüksek öncelikli işler", items: highPriority, emptyCopy: "Açık yüksek öncelikli iş görünmüyor." });
      const yesterdayDate = new Date(`${date}T12:00:00`);
      yesterdayDate.setDate(yesterdayDate.getDate() - 1);
      const yesterday = localDate(yesterdayDate);
      const yesterdayTasks = [...new Map(flattenEvents(yesterday).map(item => [item.task.id, item.task])).values()];
      currentReportSections.push({ title: "Dünkü hareketler", items: yesterdayTasks, emptyCopy: "Dün için güncelleme kaydı yok." });
    } else {
      const changedToday = [...new Map(events.map(item => [item.task.id, item.task])).values()];
      currentReportSections.push({ title: "Bugün tamamlanan veya kapatılan", items: dayCompleted, emptyCopy: "Bugün tamamlanan kayıt yok." });
      currentReportSections.push({ title: "Bugün ertelenen", items: dayPostponed, emptyCopy: "Bugün ertelenen kayıt yok." });
      currentReportSections.push({ title: "Açık kalan işler", items: activeSorted(tasks.filter(task => ACTIVE.has(task.status))), emptyCopy: "Takipte açık iş kalmadı." });
      currentReportSections.push({ title: "Gün içindeki güncellemeler", items: changedToday, emptyCopy: "Bugün kayıtlı güncelleme yok." });
    }
    for (const section of currentReportSections) content.append(reportSection(section.title, section.items, section.emptyCopy));
    const readableNotes = events.filter(({ event }) => ["note", "postponed", "data", "status"].includes(event.type));
    const notesSection = document.createElement("section"); notesSection.className = "report-section";
    notesSection.append(textNode("h3", `Notlar ve kararlar · ${readableNotes.length}`));
    if (!readableNotes.length) notesSection.append(textNode("p", "Bu gün için ayrıca not veya karar kaydı yok.", "report-empty"));
    else {
      const list = document.createElement("ul"); list.className = "report-items report-notes";
      for (const { task, event } of readableNotes) {
        const item = document.createElement("li");
        item.append(textNode("strong", `${timeLabel(event.at)} · ${task.title} · ${historyLabel(event.type)}`));
        item.append(textNode("p", reportEventText(event)));
        list.append(item);
      }
      notesSection.append(list);
    }
    content.append(notesSection);
    replace(root, [content]);
    document.querySelectorAll("[data-report-type]").forEach(control => control.classList.toggle("selected", control.dataset.reportType === reportType));
    renderTimeline($("activity-list"), events.slice(0, 20));
  }

  function exportReportExcel() {
    const date = $("report-date").value || today();
    const sheetTasks = [...new Map(currentReportSections.flatMap(section => section.items).map(task => [task.id, task])).values()];
    const dayEvents = flattenEvents(date);
    const allDataTasks = tasks.map(task => ({ task, parsed: parseComparisonData(latestComparisonData(task)) })).filter(item => item.parsed.headers.length && item.parsed.rows.length);
    const dataHeaders = [...new Set(allDataTasks.flatMap(item => item.parsed.headers))];
    const rowsForTasks = [["Rapor bölümü", "Görev", "İş alanı", "Proje", "Durum", "Öncelik", "Sorumlu", "Son tarih", "Takip tarihi", "Erteleme nedeni", "Açıklama", "Ek sayısı", "Ek dosya adları", "Veri satırı sayısı", "Oluşturulma", "Son güncelleme"]];
    const exportedTaskIds = new Set();
    for (const section of currentReportSections) {
      for (const task of section.items) {
        if (exportedTaskIds.has(task.id)) continue;
        exportedTaskIds.add(task.id);
        const parsed = parseComparisonData(latestComparisonData(task));
        rowsForTasks.push([section.title, task.title, SCOPE[task.scope] || "Kişisel", projectName(task.projectId), STATUS[task.status] || task.status, PRIORITY[task.priority] || "Normal", task.assignee, task.dueDate, task.followUpDate, task.postponeReason, task.description, (task.attachmentIds || []).length, (task.attachmentMeta || []).map(file => file.name).join(", "), parsed.rows.length, task.createdAt ? new Intl.DateTimeFormat("tr-TR", { dateStyle: "short", timeStyle: "short" }).format(new Date(task.createdAt)) : "", task.updatedAt ? new Intl.DateTimeFormat("tr-TR", { dateStyle: "short", timeStyle: "short" }).format(new Date(task.updatedAt)) : ""]);
      }
    }
    const notesRows = [["Saat", "Görev", "Kayıt türü", "Not / karar"]];
    for (const { task, event } of dayEvents) notesRows.push([timeLabel(event.at), task.title, historyLabel(event.type), event.note || ""]);
    const comparisonRows = [["Görev", "Proje", "Kayıt tarihi", "Satır", ...dataHeaders]];
    for (const { task, parsed } of allDataTasks) for (const [index, values] of parsed.rows.entries()) {
      const record = [task.title, projectName(task.projectId), dateLabel(dayOf(task.history?.filter(event => event.type === "data").slice(-1)[0]?.at)), index + 1];
      comparisonRows.push([...record, ...dataHeaders.map(header => values[parsed.headers.indexOf(header)] || "")]);
    }
    const completed = sheetTasks.filter(task => task.status === "completed" || task.status === "closed").length;
    const summaryRows = [["GÜNLÜK İŞ RAPORU"], ["Tarih", dateLabel(date)], ["Rapor türü", reportType === "morning" ? "Sabah özeti" : "Akşam özeti"], ["Görev", sheetTasks.length], ["Gün içi kayıt", dayEvents.length], ["Tamamlanan / kapatılan", completed], ["Karşılaştırma verisi bulunan görev", allDataTasks.length], [], ["Rapor bölümleri"], ...currentReportSections.map(section => [section.title, section.items.length]), [], ["Günün notları ve kararları"], ["Saat", "Görev", "Tür", "Not / karar"], ...notesRows.slice(1)];
    const workbook = spreadsheetXml([
      { name: "Özet", rows: summaryRows },
      { name: "Görevler", rows: [["GÖREV LİSTESİ"], ["Seçili rapor günündeki işler ve güncel görev ayrıntıları."], ...rowsForTasks] },
      { name: "Günlük Notlar", rows: [["GÜNLÜK NOTLAR VE KARARLAR"], ["Seçilen gündeki notlar, ertelemeler, durum değişiklikleri ve ek kayıtları."], ...notesRows] },
      { name: "Karşılaştırma Verisi", rows: [["GRAFİK VE TABLO İÇİN VERİ"], ["Görevlerde kaydedilmiş güncel veri satırları; Excel’de bu sayfayı seçip Ekle > Grafik kullanabilirsin."], ...comparisonRows] }
    ]);
    const url = URL.createObjectURL(new Blob([workbook], { type: "application/xml;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `is-defteri-rapor-${date}-${reportType === "morning" ? "sabah" : "aksam"}.xml`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function spreadsheetXml(sheets) {
    const esc = value => String(value ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const cellXml = (value, style) => `<Cell ss:StyleID="${style}"><Data ss:Type="String" xml:space="preserve">${esc(value)}</Data></Cell>`;
    const worksheet = sheet => {
      const rows = sheet.rows.map((row, index) => {
        const style = index === 0 ? "Title" : (index === 1 && row.length === 1 ? "Subtitle" : (row[0] && row.length > 1 && index > 0 && (row[0] === "Rapor bölümleri" || row[0] === "Günün notları ve kararları" || String(row[0]).startsWith("GÜNLÜK") || String(row[0]).startsWith("GÖREV") || String(row[0]).startsWith("GRAFİK")) ? "Section" : "Cell"));
        return `<Row>${row.map((value, col) => {
          const headerRow = (sheet.name === "Görevler" && index === 2) || (sheet.name === "Günlük Notlar" && index === 2) || (sheet.name === "Karşılaştırma Verisi" && index === 2) || (sheet.name === "Özet" && row[0] === "Saat");
          return cellXml(value, headerRow ? "Header" : style);
        }).join("")}</Row>`;
      }).join("");
      return `<Worksheet ss:Name="${esc(sheet.name)}"><Table>${rows}</Table><WorksheetOptions xmlns="urn:schemas-microsoft-com:office:excel"><ProtectObjects>False</ProtectObjects><ProtectScenarios>False</ProtectScenarios><FreezePanes>True</FreezePanes><FrozenNoSplit>1</FrozenNoSplit><SplitHorizontal>1</SplitHorizontal><TopRowBottomPane>1</TopRowBottomPane><ActivePane>2</ActivePane></WorksheetOptions></Worksheet>`;
    };
    return `<?xml version="1.0" encoding="UTF-8"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet" xmlns:x="urn:schemas-microsoft-com:office:excel"><Styles><Style ss:ID="Default" ss:Name="Normal"><Alignment ss:Vertical="Top"/><Font ss:FontName="Aptos" ss:Size="10"/><Interior ss:Color="#FFFFFF" ss:Pattern="Solid"/></Style><Style ss:ID="Title"><Alignment ss:Vertical="Center"/><Font ss:FontName="Aptos Display" ss:Size="16" ss:Bold="1" ss:Color="#17483F"/><Interior ss:Color="#DFF2E8" ss:Pattern="Solid"/></Style><Style ss:ID="Subtitle"><Font ss:FontName="Aptos" ss:Size="10" ss:Italic="1" ss:Color="#64756E"/><Interior ss:Color="#F3F7F5" ss:Pattern="Solid"/></Style><Style ss:ID="Section"><Font ss:Bold="1" ss:Color="#17483F"/><Interior ss:Color="#E8F3ED" ss:Pattern="Solid"/></Style><Style ss:ID="Header"><Font ss:Bold="1" ss:Color="#FFFFFF"/><Interior ss:Color="#247A68" ss:Pattern="Solid"/><Alignment ss:Vertical="Center" ss:WrapText="1"/></Style><Style ss:ID="Cell"><Alignment ss:Vertical="Top" ss:WrapText="1"/><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Color="#E4EBE7"/></Borders></Style></Styles>${sheets.map(worksheet).join("")}</Workbook>`;
  }

  function closeTaskDialog() {
    $("task-dialog").close();
    objectUrls.forEach(url => URL.revokeObjectURL(url));
    objectUrls = [];
  }

  async function attachmentBlob(record) {
    if (record?.blob) return record.blob;
    if (!record?.remotePath || !supabaseClient || !cloudUser) return null;
    const { data, error } = await supabaseClient.storage.from("work-files").download(record.remotePath);
    if (error) return null;
    record.blob = data;
    await transact(["attachments"], "readwrite", tx => tx.objectStore("attachments").put(record));
    return data;
  }

  async function renderAttachments(task) {
    const root = $("existing-attachments"); root.replaceChildren();
    for (const id of task.attachmentIds || []) {
      const record = await readOne("attachments", id);
      if (!record) continue;
      const blob = await attachmentBlob(record);
      if (!blob) { toast("Ek dosya indirilemedi. Bağlantını kontrol et."); continue; }
      const item = document.createElement("div"); item.className = "attachment-item";
      const url = URL.createObjectURL(blob); objectUrls.push(url);
      if (record.type?.startsWith("image/")) {
        const image = document.createElement("img"); image.src = url; image.alt = `Eklenen görsel: ${record.name}`; image.width = 42; image.height = 42; image.loading = "lazy"; image.style.objectFit = "cover"; image.style.borderRadius = "6px"; item.append(image);
      }
      const link = document.createElement("a"); link.href = url; link.download = record.name || "ek"; link.textContent = record.name || "Ek dosya"; item.append(link);
      root.append(item);
    }
  }

  async function openTaskDialog(task = null, defaults = {}) {
    const form = $("task-form"); form.reset();
    objectUrls.forEach(url => URL.revokeObjectURL(url)); objectUrls = [];
    renderFilterOptions();
    form.elements.id.value = task?.id || "";
    form.elements.title.value = task?.title || "";
    form.elements.scope.value = task?.scope || defaults.scope || "personal";
    form.elements.projectId.value = task?.projectId || defaults.projectId || "";
    form.elements.assignee.value = task?.assignee || "";
    form.elements.dueDate.value = task?.dueDate || "";
    form.elements.priority.value = task?.priority || "medium";
    form.elements.status.value = task?.status || "planned";
    form.elements.postponeReason.value = task?.postponeReason || "";
    form.elements.followUpDate.value = task?.followUpDate || defaults.followUpDate || "";
    form.elements.description.value = task?.description || "";
    form.elements.note.value = "";
    form.elements.comparisonData.value = task ? latestComparisonData(task) : "";
    $("task-dialog-title").textContent = task ? "Görevi güncelle" : "Yeni görev";
    $("task-dialog-kicker").textContent = task ? "KAYDI DÜZENLE" : "YENİ KAYIT";
    $("task-history-wrap").hidden = !task;
    $("task-history").replaceChildren();
    $("existing-attachments").replaceChildren();
    updatePostponeFields();
    if (task) {
      const historyRows = [...(task.history || [])].reverse().map(event => {
        const row = document.createElement("div"); row.className = "timeline-entry";
        row.append(textNode("time", `${dateLabel(dayOf(event.at))} ${timeLabel(event.at)}`, "timeline-time"));
        const body = document.createElement("div"); body.append(textNode("strong", historyLabel(event.type)), textNode("p", event.note)); row.append(body); return row;
      });
      replace($("task-history"), historyRows.length ? historyRows : [textNode("p", "Henüz güncelleme yok.", "report-empty")]);
      await renderAttachments(task);
    }
    $("task-dialog").showModal();
    $("task-title").focus();
  }

  function updatePostponeFields() {
    const isPostponed = $("task-status").value === "postponed";
    $("postpone-fields").hidden = !isPostponed;
    $("postpone-reason").required = isPostponed;
    $("follow-up-date").required = isPostponed;
  }

  function sameField(a, b, field) { return (a[field] || "") === (b[field] || ""); }

  async function saveTask(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const id = String(data.get("id") || uuid());
    const previous = byId(tasks, id) || null;
    const status = String(data.get("status") || "planned");
    const due = String(data.get("dueDate") || "");
    const reason = String(data.get("postponeReason") || "").trim();
    const followUpDate = String(data.get("followUpDate") || "");
    if (status === "postponed" && (!reason || !followUpDate)) { toast("Erteleme için neden ve yeni takip günü gir."); return; }
    if (!["planned", "in_progress", "postponed", "completed", "closed"].includes(status)) { toast("Durum seçimi geçersiz."); return; }
    const chosenFiles = [];
    for (const file of $("task-files").files) chosenFiles.push(await compressPhoto(file));
    if (chosenFiles.some(file => file.size > MAX_FILE_SIZE)) { toast("Her dosya 8 MB sınırını aşmamalı."); return; }
    const task = {
      id,
      localOwnerId: cloudUser?.id || previous?.localOwnerId,
      syncPending: true,
      title: String(data.get("title") || "").trim(),
      scope: data.get("scope") === "company" ? "company" : "personal",
      projectId: String(data.get("projectId") || ""),
      assignee: String(data.get("assignee") || "").trim(),
      dueDate: due,
      priority: ["high", "medium", "low"].includes(data.get("priority")) ? data.get("priority") : "medium",
      status,
      postponeReason: status === "postponed" ? reason : "",
      followUpDate: status === "postponed" ? followUpDate : "",
      description: String(data.get("description") || "").trim(),
      attachmentIds: [...(previous?.attachmentIds || [])],
      attachmentMeta: [...(previous?.attachmentMeta || [])],
      history: [...(previous?.history || [])],
      createdAt: previous?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    if (task.projectId && !byId(projects, task.projectId)) task.projectId = "";
    if (!previous) addHistory(task, "created", "Görev oluşturuldu.");
    else {
      const changed = ["title", "scope", "projectId", "assignee", "dueDate", "priority", "description"].some(field => !sameField(previous, task, field));
      if (changed) addHistory(task, "updated", "Görev bilgileri güncellendi.");
      if (previous.status !== status) addHistory(task, "status", `${STATUS[previous.status] || previous.status} → ${STATUS[status]}`);
      if (status === "postponed" && (previous.status !== status || previous.postponeReason !== reason || previous.followUpDate !== followUpDate)) {
        addHistory(task, "postponed", `${reason} · Yeni takip günü: ${dateLabel(followUpDate)}`);
      }
    }
    const note = String(data.get("note") || "").trim();
    if (note) addHistory(task, "note", note);
    const comparisonData = String(data.get("comparisonData") || "").trim();
    if (comparisonData && comparisonData !== latestComparisonData(previous || { history: [] })) {
      const parsed = parseComparisonData(comparisonData);
      if (!parsed.headers.length || !parsed.rows.length || parsed.rows.some(row => row.length !== parsed.headers.length)) {
        toast("Veri tablosunda başlık satırı ve her satırda aynı sayıda sütun olmalı."); return;
      }
      addHistory(task, "data", comparisonData);
    }
    const now = new Date().toISOString();
    const newRecords = chosenFiles.map(file => ({ id: uuid(), taskId: task.id, name: file.name, type: file.type || "application/octet-stream", size: file.size, blob: file, createdAt: now }));
    task.attachmentIds.push(...newRecords.map(record => record.id));
    task.attachmentMeta.push(...newRecords.map(record => ({ id: record.id, name: record.name, type: record.type, size: record.size, createdAt: record.createdAt, storagePath: "" })));
    if (newRecords.length) addHistory(task, "attachment", `${newRecords.length} dosya eklendi.`);
    try {
      await transact(["tasks", "attachments"], "readwrite", tx => {
        const attachmentStore = tx.objectStore("attachments");
        for (const record of newRecords) attachmentStore.put(record);
        tx.objectStore("tasks").put(task);
      });
      closeTaskDialog();
      toast(previous ? "Görev güncellendi." : "Görev kaydedildi.");
      await loadState();
    } catch (error) { console.error(error); toast("Kayıt saklanamadı. Depolama alanını kontrol et."); }
  }

  async function setTaskStatus(id, status) {
    const task = byId(tasks, id);
    if (!task) return;
    const updated = { ...task, history: [...(task.history || [])], status, updatedAt: new Date().toISOString() };
    if (status !== "postponed") { updated.postponeReason = ""; updated.followUpDate = ""; }
    updated.syncPending = true;
    addHistory(updated, "status", `${STATUS[task.status]} → ${STATUS[status]}`);
    try {
      await transact(["tasks"], "readwrite", tx => tx.objectStore("tasks").put(updated));
      toast(status === "completed" ? "İş tamamlandı olarak kaydedildi." : "İş durumu güncellendi.");
      await loadState();
    } catch (error) { console.error(error); toast("Durum güncellenemedi."); }
  }

  async function openProjectDialog(project = null) {
    const form = $("project-form"); form.reset();
    form.elements.id.value = project?.id || "";
    form.elements.name.value = project?.name || "";
    form.elements.scope.value = project?.scope || "company";
    form.elements.description.value = project?.description || "";
    $("project-dialog-title").textContent = project ? "Projeyi düzenle" : "Yeni proje";
    $("project-dialog").showModal();
    $("project-name").focus();
  }

  async function saveProject(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const id = String(data.get("id") || uuid());
    const previous = byId(projects, id);
    const project = { id, localOwnerId: cloudUser?.id || previous?.localOwnerId, syncPending: true, name: String(data.get("name") || "").trim(), scope: data.get("scope") === "personal" ? "personal" : "company", description: String(data.get("description") || "").trim(), createdAt: previous?.createdAt || new Date().toISOString(), updatedAt: new Date().toISOString() };
    try {
      await transact(["projects"], "readwrite", tx => tx.objectStore("projects").put(project));
      $("project-dialog").close(); toast(previous ? "Proje güncellendi." : "Proje oluşturuldu."); await loadState();
    } catch (error) { console.error(error); toast("Proje kaydedilemedi."); }
  }

  function renderProjectTask(projectId) {
    const project = byId(projects, projectId);
    openTaskDialog(null, { projectId, scope: project?.scope || "company" });
  }

  async function saveSettings(event) {
    event.preventDefault();
    settings = { morningTime: event.currentTarget.elements.morningTime.value || "09:00", eveningTime: event.currentTarget.elements.eveningTime.value || "20:00", updatedAt: new Date().toISOString() };
    try {
      await transact(["settings"], "readwrite", tx => tx.objectStore("settings").put({ key: settingKey(), value: settings, updatedAt: settings.updatedAt, localOwnerId: cloudUser?.id || null, syncPending: true }));
      toast("Rapor saatleri kaydedildi."); await loadState();
    } catch (error) { console.error(error); toast("Ayarlar kaydedilemedi."); }
  }

  function setReportType(type) { reportType = type === "evening" ? "evening" : "morning"; renderReport(); }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error || new Error("Dosya okunamadı."));
      reader.readAsDataURL(blob);
    });
  }

  async function exportBackup() {
    try {
      const taskIds = new Set(tasks.map(task => task.id));
      const [allAttachments, settingsRows] = await Promise.all([readAll("attachments"), readAll("settings")]);
      const allSettings = settingsRows.filter(item => !cloudUser || item.localOwnerId === cloudUser.id || item.key === settingKey());
      const attachments = [];
      for (const item of allAttachments.filter(row => taskIds.has(row.taskId))) {
        const blob = await attachmentBlob(item);
        if (blob) attachments.push({ id: item.id, taskId: item.taskId, name: item.name, type: item.type, size: blob.size, createdAt: item.createdAt, data: await blobToDataUrl(blob) });
      }
      const backup = { app: "is-defteri", version: 1, exportedAt: new Date().toISOString(), tasks, projects, settings: allSettings, attachments };
      const url = URL.createObjectURL(new Blob([JSON.stringify(backup)], { type: "application/json" }));
      const link = document.createElement("a"); link.href = url; link.download = `is-defteri-yedek-${today()}.json`; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1200);
      toast("Yedek dosyası hazırlandı.");
    } catch (error) { console.error(error); toast("Yedek oluşturulamadı. Dosya boyutunu kontrol et."); }
  }

  function safeText(value, max = 2000) { return typeof value === "string" ? value.slice(0, max) : ""; }
  function validHistory(value) {
    if (!Array.isArray(value)) return [];
    return value.slice(-1000).filter(event => event && typeof event === "object").map(event => ({ id: safeText(event.id, 100) || uuid(), type: safeText(event.type, 40) || "updated", note: safeText(event.note, event.type === "data" ? 6000 : 2000), at: typeof event.at === "string" && !Number.isNaN(Date.parse(event.at)) ? event.at : new Date().toISOString() }));
  }

  async function importBackup(event) {
    const file = event.target.files?.[0]; event.target.value = "";
    if (!file) return;
    if (file.size > MAX_BACKUP_SIZE) { toast("Yedek dosyası 80 MB sınırını aşmamalı."); return; }
    try {
      const parsed = JSON.parse(await file.text());
      if (!parsed || parsed.app !== "is-defteri" || parsed.version !== 1 || !Array.isArray(parsed.tasks) || !Array.isArray(parsed.projects) || !Array.isArray(parsed.attachments)) throw new Error("Bu dosya İş Defteri yedeği değil veya biçimi desteklenmiyor.");
      if (!window.confirm(`Yedekte ${parsed.tasks.length} görev, ${parsed.projects.length} proje ve ${parsed.attachments.length} ek var. Yeni kayıtlar eklenecek; aynı kimliğe sahip kayıtlar korunup atlanacak. Devam edilsin mi?`)) return;
      const [existingTasks, existingProjects, existingAttachments] = await Promise.all([readAll("tasks"), readAll("projects"), readAll("attachments")]);
      const taskIds = new Set(existingTasks.map(item => item.id));
      const projectIds = new Set(existingProjects.map(item => item.id));
      const attachmentIds = new Set(existingAttachments.map(item => item.id));
      const projectRows = parsed.projects.filter(project => project && typeof project.id === "string" && typeof project.name === "string" && !projectIds.has(project.id)).map(project => ({ id: project.id, localOwnerId: cloudUser?.id, syncPending: true, name: safeText(project.name, 100), scope: project.scope === "personal" ? "personal" : "company", description: safeText(project.description, 400), createdAt: safeText(project.createdAt, 80) || new Date().toISOString(), updatedAt: safeText(project.updatedAt, 80) || new Date().toISOString() }));
      const validProjectIds = new Set([...projectIds, ...projectRows.map(project => project.id)]);
      const taskRows = parsed.tasks.filter(task => task && typeof task.id === "string" && typeof task.title === "string" && !taskIds.has(task.id)).map(task => ({ id: task.id, localOwnerId: cloudUser?.id, syncPending: true, title: safeText(task.title, 140), scope: task.scope === "company" ? "company" : "personal", projectId: validProjectIds.has(task.projectId) ? task.projectId : "", assignee: safeText(task.assignee, 100), dueDate: safeText(task.dueDate, 10), priority: ["high", "medium", "low"].includes(task.priority) ? task.priority : "medium", status: Object.hasOwn(STATUS, task.status) ? task.status : "planned", postponeReason: safeText(task.postponeReason, 240), followUpDate: safeText(task.followUpDate, 10), description: safeText(task.description, 2000), attachmentIds: Array.isArray(task.attachmentIds) ? task.attachmentIds.filter(id => typeof id === "string") : [], history: validHistory(task.history), createdAt: safeText(task.createdAt, 80) || new Date().toISOString(), updatedAt: safeText(task.updatedAt, 80) || new Date().toISOString() }));
      const importTaskIds = new Set(taskRows.map(task => task.id));
      const attachmentRows = [];
      for (const item of parsed.attachments) {
        if (!item || typeof item.id !== "string" || typeof item.taskId !== "string" || !importTaskIds.has(item.taskId) || attachmentIds.has(item.id) || typeof item.data !== "string" || !item.data.startsWith("data:")) continue;
        const comma = item.data.indexOf(",");
        if (comma < 0 || !item.data.slice(0, comma).includes(";base64")) continue;
        const binary = atob(item.data.slice(comma + 1));
        if (binary.length > MAX_FILE_SIZE) continue;
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        attachmentRows.push({ id: item.id, taskId: item.taskId, name: safeText(item.name, 250) || "Ek dosya", type: safeText(item.type, 120) || "application/octet-stream", size: bytes.length, blob: new Blob([bytes], { type: safeText(item.type, 120) || "application/octet-stream" }), createdAt: safeText(item.createdAt, 80) || new Date().toISOString() });
      }
      const importedPreferences = Array.isArray(parsed.settings) ? parsed.settings.find(item => item?.key === "preferences" || String(item?.key || "").startsWith("preferences:"))?.value : null;
      const safePreferences = importedPreferences && typeof importedPreferences === "object" ? {
        morningTime: /^([01]\d|2[0-3]):[0-5]\d$/.test(importedPreferences.morningTime) ? importedPreferences.morningTime : settings.morningTime,
        eveningTime: /^([01]\d|2[0-3]):[0-5]\d$/.test(importedPreferences.eveningTime) ? importedPreferences.eveningTime : settings.eveningTime
      } : null;
      await transact(["tasks", "projects", "attachments", "settings"], "readwrite", tx => {
        const attachmentStore = tx.objectStore("attachments");
        for (const row of attachmentRows) attachmentStore.put(row);
        const available = new Set([...attachmentIds, ...attachmentRows.map(row => row.id)]);
        for (const row of taskRows) row.attachmentIds = row.attachmentIds.filter(id => available.has(id));
        for (const row of projectRows) tx.objectStore("projects").put(row);
        for (const row of taskRows) tx.objectStore("tasks").put(row);
        if (safePreferences) {
          const importedValue = { ...safePreferences, updatedAt: new Date().toISOString() };
          tx.objectStore("settings").put({ key: settingKey(), value: importedValue, updatedAt: importedValue.updatedAt, localOwnerId: cloudUser?.id || null, syncPending: true });
        }
      });
      if (safePreferences) settings = { ...safePreferences, updatedAt: new Date().toISOString() };
      await loadState();
      toast(`${taskRows.length} görev ve ${projectRows.length} proje eklendi.`);
    } catch (error) { console.error(error); toast(error.message || "Yedek açılamadı; dosya biçimini kontrol et."); }
  }

  function startTask(taskId) { openTaskDialog(byId(tasks, taskId)); }
  function delegateClick(event) {
    const nav = event.target.closest("[data-view]");
    if (nav) { showView(nav.dataset.view); return; }
    const action = event.target.closest("[data-action]");
    if (!action) return;
    const id = action.dataset.id;
    if (action.dataset.action === "new-task") { openTaskDialog(); return; }
    if (action.dataset.action === "edit") { startTask(id); return; }
    if (action.dataset.action === "complete") { setTaskStatus(id, "completed"); return; }
    if (action.dataset.action === "postpone") {
      const task = byId(tasks, id);
      const date = new Date(); date.setDate(date.getDate() + 1);
      openTaskDialog(task, { followUpDate: localDate(date) });
      $("task-status").value = "postponed"; updatePostponeFields(); return;
    }
    if (action.dataset.action === "edit-project") { openProjectDialog(byId(projects, id)); return; }
    if (action.dataset.action === "project-task") { renderProjectTask(id); return; }
    if (action.dataset.action === "new-project") { openProjectDialog(); }
  }

  function clearFilters() {
    $("task-search").value = ""; $("filter-scope").value = "all"; $("filter-project").value = "all"; $("filter-status").value = "all"; $("filter-priority").value = "all"; renderTasks();
  }

  function checkInAppReportTime() {
    if (!cloudUser) return;
    const now = new Date();
    const hhmm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    const type = hhmm === settings.morningTime ? "morning" : hhmm === settings.eveningTime ? "evening" : "";
    if (!type) return;
    const markKey = `report-${type}-${today()}`;
    if (sessionStorage.getItem(markKey)) return;
    sessionStorage.setItem(markKey, "shown");
    toast(`${type === "morning" ? "Sabah" : "Akşam"} raporun hazır. Raporlar bölümünden açabilirsin.`);
  }

  async function submitAuth(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const email = form.elements.email.value.trim();
    const password = form.elements.password.value;
    const submit = $("auth-submit");
    submit.disabled = true;
    $("auth-message").textContent = "Bağlanıyor…";
    try {
      if (authMode === "signup") {
        const { data, error } = await supabaseClient.auth.signUp({ email, password, options: { emailRedirectTo: `${window.location.origin}${window.location.pathname}` } });
        if (error) throw error;
        if (data.session?.user) await activateUser(data.session.user);
        else {
          setAuthMode("signin");
          $("auth-message").textContent = "Hesap kaydı alındı. E-posta onayı istendiyse gelen kutunu kontrol et; sonra giriş yap.";
          $("auth-message").classList.add("success");
        }
      } else {
        const { data, error } = await supabaseClient.auth.signInWithPassword({ email, password });
        if (error) throw error;
        await activateUser(data.user);
      }
    } catch (error) {
      $("auth-message").textContent = error.message || "Giriş yapılamadı. E-posta ve şifreni kontrol et.";
      $("auth-message").classList.remove("success");
    } finally { submit.disabled = false; }
  }

  async function signOut() {
    try {
      const { error } = await supabaseClient.auth.signOut();
      if (error) throw error;
      deactivateUser();
    } catch (error) { toast(error.message || "Çıkış yapılamadı."); }
  }

  function refreshWhenSafe() {
    if (cloudUser && !$("task-dialog").open && !$("project-dialog").open && document.visibilityState === "visible") loadState();
  }

  function bindEvents() {
    document.addEventListener("click", delegateClick);
    $("new-task-top").addEventListener("click", () => openTaskDialog());
    $("new-task-mobile").addEventListener("click", () => openTaskDialog());
    $("new-task-list").addEventListener("click", () => openTaskDialog());
    $("new-project").addEventListener("click", () => openProjectDialog());
    $("task-form").addEventListener("submit", saveTask);
    $("project-form").addEventListener("submit", saveProject);
    $("settings-form").addEventListener("submit", saveSettings);
    $("task-status").addEventListener("change", updatePostponeFields);
    for (const id of ["task-search", "filter-scope", "filter-project", "filter-status", "filter-priority"]) $(id).addEventListener(id === "task-search" ? "input" : "change", renderTasks);
    $("clear-filters").addEventListener("click", clearFilters);
    $("report-date").value = today();
    $("report-date").addEventListener("change", renderReport);
    $("export-report").addEventListener("click", exportReportExcel);
    document.querySelectorAll("[data-report-type]").forEach(control => control.addEventListener("click", () => setReportType(control.dataset.reportType)));
    document.querySelectorAll("[data-close-dialog]").forEach(control => control.addEventListener("click", () => {
      if ($("task-dialog").open) $("task-dialog").close();
      if ($("project-dialog").open) $("project-dialog").close();
      objectUrls.forEach(url => URL.revokeObjectURL(url)); objectUrls = [];
    }));
    $("task-dialog").addEventListener("click", event => { if (event.target === $("task-dialog")) closeTaskDialog(); });
    $("project-dialog").addEventListener("click", event => { if (event.target === $("project-dialog")) $("project-dialog").close(); });
    $("task-dialog").addEventListener("close", () => { objectUrls.forEach(url => URL.revokeObjectURL(url)); objectUrls = []; });
    $("export-data").addEventListener("click", exportBackup);
    $("import-file").addEventListener("change", importBackup);
    $("auth-form").addEventListener("submit", submitAuth);
    $("auth-mode-toggle").addEventListener("click", () => setAuthMode(authMode === "signin" ? "signup" : "signin"));
    $("sign-out").addEventListener("click", signOut);
    window.addEventListener("focus", refreshWhenSafe);
    window.addEventListener("online", refreshWhenSafe);
    document.addEventListener("visibilitychange", refreshWhenSafe);
  }

  async function init() {
    try {
      await openDatabase();
      bindEvents();
      await initSupabase();
      if (cloudUser) checkInAppReportTime();
      setInterval(checkInAppReportTime, 30000);
      setInterval(refreshWhenSafe, 45000);
      if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
    } catch (error) {
      console.error(error);
      toast(error.message || "Uygulama verileri açılamadı.");
    }
  }

  document.addEventListener("DOMContentLoaded", init, { once: true });
})();
