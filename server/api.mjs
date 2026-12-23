import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { checkFile, fileStream, loadSeed, loadState, saveChunk, saveState, serialize } from './store.mjs';
import { backupSpreadsheet, beginCloudUpload, cloudEnabled, ensureUnitFolder, removeEmptyUnitFolder, renameUnitFolder, syncDocumentDriveFolders, trashCloudFile } from './google-store.mjs';
import { checkRegulationOnBpk } from './bpk-checker.mjs';
import { renderDocumentPdf } from './pdf.mjs';
import { getDefaultVerifierUnitIds, getDefaultVerifierUserIds, isSpoCategoryLike, mapJabatanToRole, mergeUnitHome, parseUnitImportCsv, resolveImportUnits, resolveUnitHomeIds } from '../lib/format.js';
import { REGULATION_STATUSES, REGULATION_TYPES, buildRegulationKey, extractRegulationsFromSections, formatRegulationLabel, isRevokedStatus, normalizeRegulationNomor } from '../lib/regulations.js';

const MINUTE = 60_000;
const MAX_FILE = 20 * 1024 * 1024;
const CHUNK = 3 * 1024 * 1024;
const JSON_LIMIT = 2 * 1024 * 1024;
const UNIT_IMPORT_BATCH_SIZE = 8;
const EDITABLE = ['DRAF', 'DIKEMBALIKAN'];
const PENDING = 'MENUNGGU_VERIFIKASI';
const APPROVED = 'DISETUJUI';
const NIK = /^\d{4}\.\d{2}\.\d{2}$/;
const CATEGORY_CODE = /^[A-Z0-9_-]+$/;
const SECTION_TYPES = new Set(['text', 'textarea', 'list']);
const DEFAULT_USER_PASSWORD = 'annisa123';
const COOKIE = 'jdih_session';
const DUMMY_HASH = '$2b$10$fu/qFj7vaqU2YPPHjE3uz.sUNWHsY3JzI4eDgsl4Yf2.bVuKcDVDG';
const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function requireThat(condition, status, message) {
  if (!condition) throw new ApiError(status, message);
}

const invalid = (condition, message) => requireThat(condition, 422, message);
const allowed = (condition) => requireThat(condition, 403, 'Akses ditolak.');
const conflict = (condition, message) => requireThat(condition, 409, message);
const now = () => Date.now();
const clock = () => new Date().toISOString();
const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jakarta' }).format(new Date());
const tokenHash = (value) => createHash('sha256').update(value).digest('hex');
const normalize = (value) => (value || '').trim().replace(/\s+/g, ' ').toUpperCase();
const json = (value, status = 200, extra = {}) => Response.json(value, { status, headers: { ...headers, ...extra } });

function nextId(list, prefix, pad = 3) {
  const re = new RegExp('^' + prefix + '-(\\d+)$');
  let max = 0;
  for (const item of list) {
    const match = String(item?.id || '').match(re);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return prefix + '-' + String(max + 1).padStart(pad, '0');
}

function makeOperationFingerprint(method, pathname, body) {
  if (method === 'PUT') return `${method} ${pathname} (${body.length} bytes)`;
  let summary = '';
  if (body?.length) {
    try {
      const parsed = JSON.parse(body.toString('utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const clean = { ...parsed };
        if ('password' in clean) clean.password = '[REDACTED]';
        if ('current' in clean) clean.current = '[REDACTED]';
        if ('default_password' in clean) clean.default_password = '[REDACTED]';
        if (Array.isArray(clean.users)) {
          clean.users = clean.users.map((entry) =>
            entry && typeof entry === 'object' && 'password' in entry
              ? { ...entry, password: entry.password ? '[REDACTED]' : '' }
              : entry);
        }
        summary = JSON.stringify(clean);
      } else {
        summary = body.toString('utf8');
      }
    } catch {
      summary = `raw:${body.length}`;
    }
  }
  return `${method} ${pathname}${summary ? ' ' + summary : ''}`.slice(0, 10000);
}

function textField(value, label, max, required = true) {
  invalid(typeof value === 'string' && value.length <= max && (!required || value.trim()), label + ' tidak valid.');
  return value.trim();
}

function validPassword(password) {
  invalid(typeof password === 'string' && password.length >= 8 && Buffer.byteLength(password) <= 72
    && /[A-Za-z]/.test(password) && /\d/.test(password), 'Password minimal 8 karakter kombinasi huruf dan angka.');
}

function validDate(value) {
  const date = new Date(value);
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function normalizeNik(raw) {
  const text = String(raw ?? '').trim();
  if (NIK.test(text)) return text;
  const digits = text.replace(/\D/g, '');
  if (digits.length === 8) return `${digits.slice(0, 4)}.${digits.slice(4, 6)}.${digits.slice(6)}`;
  return text;
}

function normalizeCategory(category, idx = 0, units = null, users = null) {
  const allowTemplate = category?.allow_template !== false;
  const rawLayout = String(category?.layout_type || '').trim().toUpperCase();
  const layoutType = !allowTemplate
    ? 'STANDARD'
    : (rawLayout === 'SPO' || rawLayout === 'STANDARD'
        ? rawLayout
        : (category?.kode === 'SPO' || category?.id === 'cat-spo' ? 'SPO' : 'STANDARD'));
  const urutan = Number(category?.urutan);
  const templateVersion = Number(category?.template_version);
  const rawVerifierMode = String(category?.verifier_mode || '').trim().toUpperCase();
  const verifierMode = rawVerifierMode === 'OWNER_MANAGER' || rawVerifierMode === 'UNIT_VERIFIER'
    ? rawVerifierMode
    : '';
  const explicitIds = Array.isArray(category?.verifier_unit_ids)
    ? Array.from(new Set(category.verifier_unit_ids.map((id) => String(id || '').trim()).filter(Boolean)))
    : [];
  const verifierUnitIds = verifierMode === 'OWNER_MANAGER'
    ? []
    : (explicitIds.length > 0
        ? explicitIds
        : (Array.isArray(units)
            ? getDefaultVerifierUnitIds(units, { ...category, layout_type: layoutType })
            : []));
  const hasExplicitUserIds = Array.isArray(category?.verifier_user_ids);
  const explicitUserIds = hasExplicitUserIds
    ? Array.from(new Set(category.verifier_user_ids.map((id) => String(id || '').trim()).filter(Boolean)))
    : [];
  const verifierUserIds = verifierMode === 'OWNER_MANAGER'
    ? []
    : (hasExplicitUserIds
        ? explicitUserIds
        : (Array.isArray(users)
            ? getDefaultVerifierUserIds(users, { ...category, layout_type: layoutType })
            : []));
  return {
    ...category,
    urutan: Number.isSafeInteger(urutan) && urutan >= 1 ? urutan : idx + 1,
    template_version: Number.isSafeInteger(templateVersion) && templateVersion >= 1 ? templateVersion : 1,
    is_active: category?.is_active !== false,
    allow_template: allowTemplate,
    layout_type: layoutType,
    verifier_mode: verifierMode,
    verifier_unit_ids: verifierUnitIds,
    ...(hasExplicitUserIds || verifierUserIds.length > 0 ? { verifier_user_ids: verifierUserIds } : {}),
    sections: Array.isArray(category?.sections) ? category.sections : [],
  };
}

function sortCategories(categories = []) {
  return [...categories].sort((a, b) => {
    const orderDiff = (Number(a?.urutan) || 999) - (Number(b?.urutan) || 999);
    if (orderDiff !== 0) return orderDiff;
    return String(a?.label || '').localeCompare(String(b?.label || ''), 'id', { sensitivity: 'base' });
  });
}

function normalizeSectionCode(raw, fallbackIndex) {
  const cleaned = String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 56);
  return cleaned || `BAGIAN_${fallbackIndex + 1}`;
}

function validateCategorySections(rawSections, allowTemplate) {
  if (!allowTemplate && (rawSections === undefined || rawSections === null)) return [];
  invalid(Array.isArray(rawSections) && rawSections.length <= 40, 'Daftar bagian template tidak valid (maksimal 40 bagian).');
  if (allowTemplate) {
    invalid(rawSections.length >= 1, 'Minimal satu bagian template wajib diisi.');
  }
  const usedCodes = new Set();
  const explicitCodes = new Set();
  return rawSections.map((item, idx) => {
    invalid(item && typeof item === 'object' && !Array.isArray(item), 'Format bagian template tidak valid.');
    const label = textField(item.label, 'Nama bagian template', 160);
    const type = item.type === undefined ? 'textarea' : item.type;
    invalid(SECTION_TYPES.has(type), 'Tipe bagian template tidak valid.');
    const rawCode = typeof item.code === 'string' ? item.code.trim() : '';
    let code;
    if (rawCode) {
      code = rawCode.toUpperCase().replace(/\s+/g, '_');
      invalid(/^[A-Z0-9_]{1,60}$/.test(code), 'Kode bagian template hanya boleh huruf kapital, angka, dan garis bawah.');
      invalid(!explicitCodes.has(code), `Kode bagian template ${code} duplikat.`);
      explicitCodes.add(code);
    } else {
      const base = normalizeSectionCode(label, idx);
      code = base;
      let suffix = 2;
      while (usedCodes.has(code)) {
        code = `${base.slice(0, 54)}_${suffix}`;
        suffix += 1;
      }
    }
    usedCodes.add(code);
    return { code, label, type };
  });
}

async function initialize() {
  const seed = await loadSeed();
  const demo = process.env.JDIH_DEMO === '1';
  const password = process.env.JDIH_ADMIN_PASSWORD;
  const nik = process.env.JDIH_ADMIN_NIK;
  if (!demo) {
    requireThat(NIK.test(nik || '') && password, 503, 'Atur akun admin awal untuk memulai JDIH.');
    validPassword(password);
  }
  const data = {
    units: seed.UNITS.map(({ drive_folder_id, ...unit }) => unit),
    categories: sortCategories(seed.CATEGORIES.map((category, idx) => normalizeCategory(category, idx))), users: [], userUnits: [], documents: [], versions: [],
    reviewLogs: [], documentLogs: [], notifications: [], externalRegulations: [], documentRegulations: [], sessions: {}, attempts: {},
    uploads: [], operations: {},
  };
  if (demo) {
    const demoHash = await bcrypt.hash('AnnisaDemo2026', 10);
    data.users = seed.USERS.map(({ demo_key, ...user }) => ({ ...user, password_hash: demoHash }));
    data.userUnits = seed.USER_UNITS;
    data.documents = seed.DOCUMENTS.filter((doc) => seed.VERSIONS.some((version) =>
      version.document_id === doc.id && version.metode === 'TEMPLATE' && version.status !== 'DIHAPUS'));
    data.versions = seed.VERSIONS.filter((version) => version.metode === 'TEMPLATE' &&
      data.documents.some((doc) => doc.id === version.document_id)).map((version) => ({
      ...version, attachments: [], template_sections: seed.CATEGORIES.find((category) =>
        category.id === data.documents.find((doc) => doc.id === version.document_id).category_id).sections,
    }));
  } else {
    data.users = [{ id: 'usr-001', nik, nama: process.env.JDIH_ADMIN_NAME || 'Super Admin',
      unit_home: 'DTO', is_super_admin: true, is_active: true, must_change_password: true,
      password_hash: await bcrypt.hash(password, 12) }];
  }
  await saveState(data);
  return data;
}

function cookie(request, token = '') {
  const secure = new URL(request.url).protocol === 'https:' || process.env.VERCEL === '1';
  return COOKIE + '=' + token + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + (token ? 1800 : 0) + (secure ? '; Secure' : '');
}

function sessionKey(request) {
  const value = request.headers.get('cookie')?.match(/(?:^|;\s*)jdih_session=([a-f0-9]{64})(?:;|$)/)?.[1];
  return value ? tokenHash(value) : '';
}

function newSession(data, user) {
  const token = randomBytes(32).toString('hex');
  for (const [id, session] of Object.entries(data.sessions)) {
    if (session.expires <= now()) delete data.sessions[id];
  }
  data.sessions[tokenHash(token)] = { userId: user.id, credential: tokenHash(user.password_hash), expires: now() + 30 * MINUTE };
  data.authDirty = true;
  return token;
}

function hasRole(data, user, role, unitId) {
  return user.is_super_admin || data.userUnits.some((entry) =>
    entry.user_id === user.id && entry.is_active && entry.peran === role
    && (!unitId || entry.unit_id === unitId) && data.units.some((unit) => unit.id === entry.unit_id && unit.is_active));
}

function canAuthor(data, user, unitId) {
  return hasRole(data, user, 'KOORDINATOR', unitId) || hasRole(data, user, 'MANAJER', unitId);
}

function activeVerifierUnitIds(data, category) {
  if (String(category?.verifier_mode || '').trim().toUpperCase() === 'OWNER_MANAGER') return [];
  const configured = Array.isArray(category?.verifier_unit_ids) && category.verifier_unit_ids.length > 0
    ? category.verifier_unit_ids
    : getDefaultVerifierUnitIds(data.units, category);
  return configured.filter((uid) => data.units.some((unit) => unit.id === uid && unit.is_active));
}

function activeVerifierUserIds(data, category) {
  if (String(category?.verifier_mode || '').trim().toUpperCase() === 'OWNER_MANAGER') return [];
  const configured = Array.isArray(category?.verifier_user_ids)
    ? category.verifier_user_ids
    : getDefaultVerifierUserIds(data.users, category);
  return configured.filter((uid) => data.users.some((u) => u.id === uid && u.is_active));
}

function userBelongsToVerifierUnit(data, user, unitIds) {
  if (user.is_super_admin) return true;
  if (unitIds.some((uid) => canAuthor(data, user, uid))) return true;
  const homeUnitIds = resolveUnitHomeIds(data.units, user.unit_home);
  return unitIds.some((uid) => homeUnitIds.includes(uid));
}

function verifiersForDocument(data, doc) {
  const category = data.categories.find((c) => c.id === doc.category_id);
  const verifierUserIds = activeVerifierUserIds(data, category);
  if (verifierUserIds.length > 0) {
    return verifierUserIds.map((user_id) => ({ user_id }));
  }
  const verifierUnitIds = activeVerifierUnitIds(data, category);
  if (verifierUnitIds.length > 0) {
    const ids = new Set();
    for (const u of data.users) {
      if (!u.is_active) continue;
      const hasAssignment = data.userUnits.some((entry) =>
        entry.user_id === u.id
        && verifierUnitIds.includes(entry.unit_id)
        && ['KOORDINATOR', 'MANAJER'].includes(entry.peran)
        && entry.is_active);
      const hasHome = resolveUnitHomeIds(data.units, u.unit_home).some((uid) => verifierUnitIds.includes(uid));
      if (hasAssignment || hasHome) ids.add(u.id);
    }
    return Array.from(ids, (user_id) => ({ user_id }));
  }
  return managers(data, doc.unit_id);
}

function isDocumentDecider(data, user, doc) {
  if (!user || !user.is_active || !doc) return false;
  if (user.is_super_admin) return true;
  const category = data.categories.find((c) => c.id === doc.category_id);
  const verifierUserIds = activeVerifierUserIds(data, category);
  if (verifierUserIds.length > 0) {
    return verifierUserIds.includes(user.id);
  }
  const verifierUnitIds = activeVerifierUnitIds(data, category);
  if (verifierUnitIds.length > 0) {
    return userBelongsToVerifierUnit(data, user, verifierUnitIds);
  }
  return hasRole(data, user, 'MANAJER', doc.unit_id);
}

function isDocumentObserver(data, user, doc) {
  if (!user || !user.is_active || !doc) return false;
  if (isDocumentDecider(data, user, doc)) return false;
  const category = data.categories.find((c) => c.id === doc.category_id);
  const verifierUserIds = activeVerifierUserIds(data, category);
  if (verifierUserIds.length === 0) return false;
  const verifierUnitIds = activeVerifierUnitIds(data, category);
  return verifierUnitIds.length > 0 && userBelongsToVerifierUnit(data, user, verifierUnitIds);
}

function isDocumentVerifier(data, user, doc) {
  return isDocumentDecider(data, user, doc) || isDocumentObserver(data, user, doc);
}

function isAnyVerifier(data, user) {
  if (user.is_super_admin || hasRole(data, user, 'MANAJER')) return true;
  return data.categories.some((cat) => {
    if (cat.is_active === false) return false;
    const verifierUserIds = activeVerifierUserIds(data, cat);
    if (verifierUserIds.includes(user.id)) return true;
    const verifierUnitIds = activeVerifierUnitIds(data, cat);
    return verifierUnitIds.length > 0 && userBelongsToVerifierUnit(data, user, verifierUnitIds);
  });
}

function canDecideReview(data, user, version, doc) {
  return isDocumentDecider(data, user, doc) && Boolean(version.submitted_at);
}

function canObserveReview(data, user, version, doc) {
  return isDocumentObserver(data, user, doc) && ['DISETUJUI', 'DIKEMBALIKAN'].includes(version.status) && Boolean(version.submitted_at);
}

function canReview(data, user, version, doc) {
  return canDecideReview(data, user, version, doc) || canObserveReview(data, user, version, doc);
}

function canRead(data, user, version, doc) {
  return version.status !== 'DIHAPUS' && (version.status === APPROVED
    || canAuthor(data, user, doc.unit_id) || canReview(data, user, version, doc));
}

function safeUser(user) {
  const { password_hash, ...profile } = user;
  return profile;
}

function safeVersion(version) {
  return {
    ...version,
    attachments: (version.attachments || []).map(({ id, nama, ukuran, mime, kind }) => ({ id, nama, ukuran, mime, kind })),
  };
}

function snapshot(data, user) {
  const base = { currentUserId: user.id, today: today(), users: [safeUser(user)], units: [], categories: [],
    userUnits: [], documents: [], versions: [], reviewLogs: [], documentLogs: [], notifications: [],
    externalRegulations: [], documentRegulations: [] };
  if (user.must_change_password) return base;
  const documentById = new Map(data.documents.map((doc) => [doc.id, doc]));
  const versions = data.versions.filter((version) => {
    const doc = documentById.get(version.document_id);
    return doc && canRead(data, user, version, doc);
  });
  const versionIds = new Set(versions.map((v) => v.id));
  const documentIds = new Set(versions.map((v) => v.document_id));
  const docRegLinks = (data.documentRegulations || []).filter((link) => versionIds.has(link.version_id));
  const referencedRegIds = new Set(docRegLinks.map((link) => link.regulation_id));
  const externalRegulations = user.is_super_admin
    ? (data.externalRegulations || [])
    : (data.externalRegulations || []).filter((reg) => referencedRegIds.has(reg.id));
  const reviewLogs = data.reviewLogs.filter((log) => {
    if (!versionIds.has(log.version_id)) return false;
    const version = versions.find((v) => v.id === log.version_id);
    const doc = documentById.get(version.document_id);
    return canAuthor(data, user, doc.unit_id) || canReview(data, user, version, doc);
  });
  const categoryVerifierUserIds = data.categories.flatMap((c) => activeVerifierUserIds(data, c));
  const references = new Set(versions.flatMap((v) => [v.created_by, v.approved_by]).concat(reviewLogs.map((log) => log.user_id)).concat(categoryVerifierUserIds));
  return {
    ...base,
    users: data.users.filter((u) => user.is_super_admin || u.id === user.id || references.has(u.id))
      .map((u) => user.is_super_admin || u.id === user.id ? safeUser(u) : { id: u.id, nama: u.nama }),
    userUnits: data.userUnits.filter((entry) => user.is_super_admin || (entry.user_id === user.id
      && data.units.some((unit) => unit.id === entry.unit_id && unit.is_active))),
    units: data.units.map(({ drive_folder_id, ...unit }) => ({ ...unit, has_manager: user.is_super_admin || managers(data, unit.id).some((entry) => entry.user_id !== user.id) })),
    categories: sortCategories(data.categories.map((category, idx) => {
      const normalized = normalizeCategory(category, idx, data.units, data.users);
      const verifierUserIds = activeVerifierUserIds(data, normalized);
      const verifierUnitIds = activeVerifierUnitIds(data, normalized);
      const hasVerifier = verifierUserIds.length > 0
        ? (user.is_super_admin || verifierUserIds.some((uid) => uid !== user.id))
        : (verifierUnitIds.length > 0
            ? (user.is_super_admin || data.users.some((u) =>
                u.is_active && u.id !== user.id && userBelongsToVerifierUnit(data, u, verifierUnitIds)))
            : null);
      return { ...normalized, has_verifier: hasVerifier };
    })),
    documents: data.documents.filter((doc) => documentIds.has(doc.id)),
    versions: versions.map(safeVersion),
    reviewLogs,
    notifications: data.notifications.filter((n) => n.user_id === user.id && n.is_relevant),
    externalRegulations,
    documentRegulations: docRegLinks,
  };
}

function publicSnapshot(data) {
  const activeDocs = data.documents.filter((doc) => doc.status_aktif === 'AKTIF' && approvedVersions(data, doc).length > 0);
  const activeDocIds = new Set(activeDocs.map((doc) => doc.id));
  const versions = data.versions.filter((v) => v.status === APPROVED && activeDocIds.has(v.document_id));
  const versionIds = new Set(versions.map((v) => v.id));
  const docRegLinks = (data.documentRegulations || []).filter((link) => versionIds.has(link.version_id));
  const referencedRegIds = new Set(docRegLinks.map((link) => link.regulation_id));
  const references = new Set(versions.flatMap((v) => [v.created_by, v.approved_by]).filter(Boolean));
  return {
    currentUserId: null,
    today: today(),
    users: data.users.filter((u) => references.has(u.id)).map((u) => ({ id: u.id, nama: u.nama })),
    units: data.units.filter((u) => u.is_active).map(({ drive_folder_id, ...unit }) => unit),
    categories: sortCategories(data.categories.map((category, idx) => normalizeCategory(category, idx, data.units))),
    userUnits: [],
    documents: activeDocs,
    versions: versions.map(safeVersion),
    reviewLogs: [],
    documentLogs: [],
    notifications: [],
    externalRegulations: (data.externalRegulations || []).filter((reg) => referencedRegIds.has(reg.id)),
    documentRegulations: docRegLinks,
  };
}

function find(list, id, label) {
  const value = list.find((entry) => entry.id === id);
  requireThat(value, 404, label + ' tidak ditemukan.');
  return value;
}

function lookupVersion(data, user, id) {
  const version = find(data.versions, id, 'Versi');
  const doc = find(data.documents, version.document_id, 'Dokumen');
  allowed(canRead(data, user, version, doc));
  return { version, doc };
}

function authorizeReplay(data, user, route, parts, input) {
  const [id, action] = parts;
  if (route === 'admin') allowed(user.is_super_admin);
  if (route === 'documents') {
    const unitId = id ? find(data.documents, id, 'Dokumen').unit_id : input.unit_id;
    allowed(canAuthor(data, user, unitId));
  }
  if (route === 'versions') {
    const version = find(data.versions, id, 'Versi');
    const doc = find(data.documents, version.document_id, 'Dokumen');
    if (action === 'review') allowed(canDecideReview(data, user, version, doc) && (user.is_super_admin || version.created_by !== user.id));
    else if (action === 'regulations') allowed(canAuthor(data, user, doc.unit_id) || isDocumentVerifier(data, user, doc) || user.is_super_admin);
    else if (action === 'files' && version.status === PENDING && isDocumentDecider(data, user, doc) && (user.is_super_admin || version.created_by !== user.id)) allowed(true);
    else allowed(canAuthor(data, user, doc.unit_id));
  }
}

function draft(data, doc, user, method, from) {
  const category = find(data.categories, doc.category_id, 'Jenis dokumen');
  const numbers = data.versions.filter((v) => v.document_id === doc.id).map((v) => Number(v.revisi_label) || 0);
  const template = structuredClone(from?.template_sections || category.sections || []);
  const sections = method === 'TEMPLATE'
    ? structuredClone(from?.sections || Object.fromEntries(template.map(({ code, type }) => [code, type === 'list' ? [''] : ''])))
    : {};
  const version = {
    id: nextId(data.versions, 'ver'), document_id: doc.id, revisi_label: from ? String(Math.max(...numbers) + 1).padStart(2, '0') : '00',
    judul: from?.judul || '', nomor: from?.nomor || '', kata_kunci: from?.kata_kunci || '',
    tgl_dokumen: today(), tgl_berlaku: today(), ringkasan_perubahan: '', metode: method,
    status: 'DRAF', edit_version: 1, created_by: user.id, submitted_at: null, approved_at: null,
    approved_by: null, template_version: from?.template_version || category.template_version,
    template_sections: template, sections, attachments: [],
  };
  data.versions.push(version);
  return version;
}

function updateDraft(version, input) {
  conflict(version.edit_version === input.edit_version, 'Draf sudah berubah. Muat ulang sebelum menyimpan.');
  for (const [field, label, limit] of [
    ['judul', 'Judul', 300], ['nomor', 'Nomor', 180], ['kata_kunci', 'Kata kunci', 500],
    ['ringkasan_perubahan', 'Ringkasan perubahan', 4000], ['revisi_label', 'Label revisi', 30],
  ]) {
    if (field in input) version[field] = textField(input[field], label, limit, false);
  }
  for (const field of ['tgl_dokumen', 'tgl_berlaku']) {
    if (!(field in input)) continue;
    invalid(validDate(input[field]), 'Tanggal dokumen atau tanggal berlaku tidak valid.');
    version[field] = input[field];
  }
  if ('sections' in input && version.metode === 'TEMPLATE') {
    invalid(input.sections && typeof input.sections === 'object' && !Array.isArray(input.sections), 'Isian template tidak valid.');
    for (const { code, label, type } of version.template_sections) {
      if (!(code in input.sections)) continue;
      const value = input.sections[code];
      if (type === 'list') {
        invalid(Array.isArray(value) && value.length <= 100, label + ' tidak valid.');
        version.sections[code] = value.map((line) => textField(line, label, 8000, false));
      } else {
        invalid(type !== 'date' || value === '' || validDate(value), label + ' tidak valid.');
        version.sections[code] = textField(value, label, 30000, false);
      }
    }
  }
  version.edit_version += 1;
}

function reviewLog(data, version, user, action, note = '', annotations = []) {
  data.reviewLogs.push({ id: nextId(data.reviewLogs, 'rlog'), version_id: version.id, user_id: user.id, aksi: action, catatan: note,
    ...(annotations.length ? { annotations } : {}), created_at: clock() });
}

function validateAnnotations(version, value) {
  if (value === undefined) return [];
  invalid(Array.isArray(value) && value.length <= 50, 'Maksimal 50 catatan untuk satu pemeriksaan.');
  const annotations = value.map((item) => {
    invalid(item && typeof item === 'object', 'Catatan sorotan tidak valid.');
    if (item.kind === 'PDF') {
      const { fileId, page, box, note } = item;
      conflict(version.attachments.some((file) => file.kind === 'PDF' && file.id === fileId),
        'PDF yang diperiksa sudah berubah. Muat ulang pengajuan.');
      invalid(Number.isSafeInteger(page) && page > 0, 'Halaman catatan PDF tidak valid.');
      invalid(box === null || (Array.isArray(box) && box.length === 4 &&
        box.every((value) => Number.isFinite(value) && value >= 0 && value <= 1) &&
        box[0] < box[2] && box[1] < box[3]), 'Area catatan PDF tidak valid.');
      return { kind: 'PDF', fileId, page, box, note: textField(note, 'Catatan PDF', 500) };
    }
    invalid(version.metode === 'TEMPLATE', 'Sorotan teks tersedia untuk dokumen dari template.');
    const { field, index, start, end, quote, note } = item;
    const source = ['judul', 'nomor', 'revisi_label'].includes(field)
      ? version[field]
      : (version.template_sections || []).some((section) => section.code === field) && version.sections[field];
    const text = Array.isArray(source) && Number.isSafeInteger(index) ? source[index] : index === null ? source : null;
    invalid(typeof text === 'string' && Number.isSafeInteger(start) && Number.isSafeInteger(end)
      && start >= 0 && end <= text.length && end > start && end - start <= 350,
      'Pilih teks dalam satu bagian, maksimal 350 karakter.');
    conflict(typeof quote === 'string' && quote.trim() && text.slice(start, end) === quote,
      'Teks yang disorot sudah berubah. Muat ulang pengajuan.');
    return { field, index, start, end, quote, note: textField(note, 'Catatan sorotan', 500) };
  });
  invalid(annotations.filter((note) => note.kind !== 'PDF').length <= 20, 'Maksimal 20 sorotan teks.');
  invalid(JSON.stringify(annotations).length <= 45000, 'Catatan terlalu panjang. Ringkas sebelum mengirim.');
  return annotations;
}

function hasPdfReviewNote(data, versionId, fileId) {
  return data.reviewLogs.some((log) => log.version_id === versionId &&
    log.annotations?.some((note) => note.kind === 'PDF' && note.fileId === fileId));
}

function documentLog(data, doc, user, action, reason = '') {
  data.documentLogs.push({ id: nextId(data.documentLogs, 'dlog'), document_id: doc.id, user_id: user.id, aksi: action, alasan: reason, created_at: clock() });
}

function notify(data, userId, type, target, url, message) {
  data.notifications.push({ id: nextId(data.notifications, 'ntf'), user_id: userId, jenis: type, target_id: target, url,
    pesan: message, is_read: false, is_relevant: true, created_at: clock() });
}

function closeNotices(data, id) {
  for (const note of data.notifications) {
    if (note.target_id === id && note.jenis === 'PENGAJUAN') note.is_relevant = false;
  }
}

function upsertRegulation(data, { jenis, nomor, tahun }) {
  const code = String(jenis || '').trim().toUpperCase();
  invalid(Boolean(REGULATION_TYPES[code]), 'Jenis peraturan tidak valid.');
  const normNomor = normalizeRegulationNomor(nomor);
  const tahunStr = String(tahun || '').trim();
  invalid(Boolean(normNomor) && normNomor.length <= 80, 'Nomor peraturan tidak valid.');
  invalid(/^\d{4}$/.test(tahunStr) && Number(tahunStr) >= 1945 && Number(tahunStr) <= 2100, 'Tahun peraturan tidak valid.');
  const key = buildRegulationKey(code, normNomor, tahunStr);
  let reg = data.externalRegulations.find((r) => r.key === key);
  if (!reg) {
    reg = {
      id: nextId(data.externalRegulations, 'reg'),
      key,
      jenis: code,
      nomor: normNomor,
      tahun: tahunStr,
      judul: '',
      status: 'BELUM_DICEK',
      replaced_by: '',
      source_url: '',
      checked_at: '',
      is_manual_override: false,
      manual_note: '',
      notified_status: '',
    };
    data.externalRegulations.push(reg);
  }
  return reg;
}

function syncVersionRegulations(data, versionId, items = [], { sumber = 'AUTO_TEMPLATE', replaceSumber = false } = {}) {
  data.externalRegulations ||= [];
  data.documentRegulations ||= [];
  if (replaceSumber === 'ALL_AUTO') {
    data.documentRegulations = data.documentRegulations.filter(
      (link) => !(link.version_id === versionId && link.sumber !== 'MANUAL')
    );
  } else if (replaceSumber) {
    data.documentRegulations = data.documentRegulations.filter(
      (link) => !(link.version_id === versionId && link.sumber === sumber)
    );
  }

  const uncheckedIds = [];
  for (const item of (Array.isArray(items) ? items : []).slice(0, 40)) {
    const code = String(item?.jenis || '').trim().toUpperCase();
    const normNomor = normalizeRegulationNomor(item?.nomor);
    const tahunStr = String(item?.tahun || '').trim();
    if (!REGULATION_TYPES[code] || !normNomor || !/^\d{4}$/.test(tahunStr)) continue;

    const reg = upsertRegulation(data, { jenis: code, nomor: normNomor, tahun: tahunStr });
    const exists = data.documentRegulations.some(
      (link) => link.version_id === versionId && link.regulation_id === reg.id
    );
    if (!exists) {
      data.documentRegulations.push({
        id: nextId(data.documentRegulations, 'dreg'),
        version_id: versionId,
        regulation_id: reg.id,
        kutipan: String(item?.kutipan || '').trim().slice(0, 180),
        sumber,
        created_at: clock(),
      });
    }
    if (reg.status === 'BELUM_DICEK' && !reg.is_manual_override && !uncheckedIds.includes(reg.id)) {
      uncheckedIds.push(reg.id);
    }
  }
  return uncheckedIds;
}

function notifyRegulationStatusChange(data, reg) {
  if (!reg) return;
  if (reg.status === 'BERLAKU') {
    reg.notified_status = '';
    for (const note of data.notifications) {
      if (note.target_id === reg.id && (note.jenis === 'REGULASI_DICABUT' || note.jenis === 'REGULASI_DIUBAH')) {
        note.is_relevant = false;
      }
    }
    return;
  }
  if (!['DICABUT', 'TIDAK_BERLAKU', 'DIUBAH'].includes(reg.status)) return;
  if (reg.notified_status === reg.status) return;

  const affectedByRecipient = new Map();
  const activeDocs = data.documents.filter((doc) => doc.status_aktif === 'AKTIF');

  for (const doc of activeDocs) {
    const primary = currentVersion(approvedVersions(data, doc));
    if (!primary) continue;
    const isLinked = (data.documentRegulations || []).some(
      (link) => link.version_id === primary.id && link.regulation_id === reg.id
    );
    if (!isLinked) continue;

    let recipients = data.userUnits
      .filter(
        (entry) =>
          entry.is_active
          && entry.unit_id === doc.unit_id
          && ['KOORDINATOR', 'MANAJER'].includes(entry.peran)
          && data.users.some((u) => u.id === entry.user_id && u.is_active)
      )
      .map((entry) => entry.user_id);

    if (!recipients.length) {
      recipients = data.users.filter((u) => u.is_active && u.is_super_admin).map((u) => u.id);
    }

    for (const userId of new Set(recipients)) {
      if (!affectedByRecipient.has(userId)) affectedByRecipient.set(userId, new Map());
      affectedByRecipient.get(userId).set(doc.id, { docId: doc.id, judul: primary.judul || doc.id });
    }
  }

  if (affectedByRecipient.size === 0) return;

  const type = isRevokedStatus(reg.status) ? 'REGULASI_DICABUT' : 'REGULASI_DIUBAH';
  const label = formatRegulationLabel(reg);
  const statusText = isRevokedStatus(reg.status) ? 'sudah tidak berlaku/dicabut' : 'mengalami perubahan';
  const replacedInfo = reg.replaced_by ? ` (${reg.replaced_by})` : '';

  for (const [userId, docsMap] of affectedByRecipient.entries()) {
    const docs = Array.from(docsMap.values());
    const docSummary =
      docs.length === 1
        ? docs[0].judul
        : `${docs.length} dokumen aktif (${docs.slice(0, 2).map((d) => d.judul).join(', ')}${docs.length > 2 ? ', ...' : ''})`;
    const url = docs.length === 1 ? `#/dokumen/${docs[0].docId}` : '#/dokumen';
    notify(data, userId, type, reg.id, url, `${label} ${statusText}${replacedInfo}. Terdampak: ${docSummary}.`);
  }

  reg.notified_status = reg.status;
}

function applyBpkCheckResults(data, results) {
  let checked = 0;
  let changed = 0;
  for (const { id, res } of results) {
    const reg = (data.externalRegulations || []).find((r) => r.id === id);
    if (!reg || reg.is_manual_override || !res?.ok) continue;
    checked += 1;
    const prevStatus = reg.status;
    reg.checked_at = clock();
    if (res.matched) {
      reg.status = res.status;
      if (res.judul) reg.judul = res.judul;
      reg.replaced_by = res.replaced_by || '';
      reg.source_url = res.source_url || '';
    } else if (reg.status === 'BELUM_DICEK') {
      reg.status = 'PERLU_CEK_MANUAL';
    }
    if (reg.status !== prevStatus) {
      changed += 1;
      notifyRegulationStatusChange(data, reg);
    }
  }
  return { checked, changed };
}

async function runBpkChecksOutsideLock(candidates) {
  const results = [];
  for (let i = 0; i < candidates.length; i += 5) {
    const batch = candidates.slice(i, i + 5);
    const settled = await Promise.all(
      batch.map(async (reg) => ({ id: reg.id, res: await checkRegulationOnBpk(reg) }))
    );
    results.push(...settled);
  }
  return results;
}

function approvedVersions(data, doc) {
  return data.versions.filter((v) => v.document_id === doc.id && v.status === APPROVED)
    .sort((a, b) => b.tgl_berlaku.localeCompare(a.tgl_berlaku) || b.approved_at.localeCompare(a.approved_at));
}

function currentVersion(versions) {
  return versions.find((v) => v.tgl_berlaku <= today()) || versions.at(-1);
}

function checkNumber(data, version, committedOnly = false) {
  const number = normalize(version.nomor);
  if (!number) return false;
  return data.versions.some((v) => v.document_id !== version.document_id &&
    (committedOnly ? v.status === PENDING || v.status === APPROVED : v.status !== 'DIHAPUS') &&
    normalize(v.nomor) === number);
}

function hasOpenVersion(data, doc) {
  return data.versions.some((v) => v.document_id === doc.id && [...EDITABLE, PENDING].includes(v.status));
}

async function createUnits(list, pending) {
  const folders = await Promise.allSettled(pending.map(ensureUnitFolder));
  const failure = folders.find(({ status }) => status === 'rejected');
  if (failure) throw failure.reason;

  return pending.map(({ kode, nama, is_active = true }, index) => {
    const unit = { id: nextId(list, 'u', 2), kode, nama, is_active, drive_folder_id: folders[index].value };
    list.push(unit);
    return unit;
  });
}

async function importUnits(list, { csv, cursor = 0 }) {
  invalid(typeof csv === 'string' && csv.trim(), 'Pilih berkas CSV yang berisi data unit.');
  const rows = parseUnitImportCsv(csv);
  invalid(rows, 'CSV wajib memiliki kolom KODE dan UNIT.');
  invalid(rows.length > 0, 'CSV belum berisi baris data unit.');
  invalid(Number.isSafeInteger(cursor) && cursor >= 0 && cursor < rows.length, 'Posisi impor tidak valid.');

  const codes = new Set(list.map((unit) => unit.kode.trim().toUpperCase()));
  const names = new Set(list.map((unit) => unit.nama.trim().toLowerCase()));
  const skipped = [];
  const pending = [];
  for (; cursor < rows.length && pending.length < UNIT_IMPORT_BATCH_SIZE; cursor += 1) {
    const { row, kode, nama, malformed } = rows[cursor];
    const code = kode.toUpperCase();
    const name = nama.toLowerCase();
    let reason;
    if (malformed || !code || !nama || code.length > 20 || nama.length > 160) {
      reason = 'Kode atau nama unit tidak valid.';
    } else if (codes.has(code)) {
      reason = 'Kode unit sudah terdaftar atau duplikat di CSV.';
    } else if (names.has(name)) {
      reason = 'Nama unit sudah terdaftar atau duplikat di CSV.';
    }
    if (reason) {
      skipped.push({ row, reason });
      continue;
    }
    pending.push({ kode: code, nama });
    codes.add(code);
    names.add(name);
  }
  await createUnits(list, pending);
  return { imported: pending.length, skipped, total: rows.length, nextCursor: cursor < rows.length ? cursor : null };
}

async function admin(data, user, method, parts, input) {
  allowed(user.is_super_admin);
  const [collection, id] = parts;
  if (collection === 'regulations') {
    if (method === 'GET') return { items: data.externalRegulations };
    if (method === 'POST' && id === 'check') {
      const force = input.force === true;
      let candidates = [];
      if (input.id) {
        const reg = find(data.externalRegulations, input.id, 'Regulasi');
        if (force) {
          reg.is_manual_override = false;
          reg.manual_note = '';
        }
        candidates = reg.is_manual_override ? [] : [{ ...reg }];
      } else {
        const limit = Math.min(20, Math.max(1, Number(input.limit) || 12));
        candidates = data.externalRegulations
          .filter((r) => !r.is_manual_override)
          .sort((a, b) => (a.checked_at || '').localeCompare(b.checked_at || ''))
          .slice(0, limit)
          .map((r) => ({ ...r }));
      }
      return {
        __bpkCandidates: candidates,
        __buildResult: ({ checked, changed }) => ({ checked, changed }),
      };
    }
    if (method === 'POST' && !id) {
      const jenis = String(input.jenis || '').trim().toUpperCase();
      const nomor = textField(input.nomor, 'Nomor peraturan', 80);
      const tahun = String(input.tahun || '').trim();
      const reg = upsertRegulation(data, { jenis, nomor, tahun });
      if (typeof input.judul === 'string' && input.judul.trim()) reg.judul = input.judul.trim().slice(0, 300);
      if (typeof input.manual_note === 'string') reg.manual_note = input.manual_note.trim().slice(0, 500);
      if (input.status && REGULATION_STATUSES.includes(input.status) && input.status !== 'BELUM_DICEK') {
        reg.status = input.status;
        reg.is_manual_override = true;
        reg.checked_at = clock();
        if (typeof input.replaced_by === 'string') reg.replaced_by = input.replaced_by.trim().slice(0, 240);
        if (typeof input.source_url === 'string') reg.source_url = input.source_url.trim().slice(0, 300);
        notifyRegulationStatusChange(data, reg);
        return { id: reg.id };
      }
      const candidates = !reg.is_manual_override && input.check !== false ? [{ ...reg }] : [];
      return {
        __bpkCandidates: candidates,
        __buildResult: () => ({ id: reg.id }),
      };
    }
    if (method === 'PATCH' && id) {
      const reg = find(data.externalRegulations, id, 'Regulasi');
      if ('status' in input) {
        invalid(REGULATION_STATUSES.includes(input.status), 'Status regulasi tidak valid.');
        reg.status = input.status;
      }
      if ('judul' in input) reg.judul = textField(input.judul, 'Judul regulasi', 300, false);
      if ('replaced_by' in input) reg.replaced_by = textField(input.replaced_by, 'Pengganti', 240, false);
      if ('source_url' in input) reg.source_url = textField(input.source_url, 'Tautan sumber', 300, false);
      if ('manual_note' in input) reg.manual_note = textField(input.manual_note, 'Catatan', 500, false);
      if (typeof input.is_manual_override === 'boolean') {
        reg.is_manual_override = input.is_manual_override;
      } else {
        reg.is_manual_override = true;
      }
      reg.checked_at = clock();
      notifyRegulationStatusChange(data, reg);
      return { id: reg.id };
    }
    if (method === 'DELETE' && id) {
      find(data.externalRegulations, id, 'Regulasi');
      data.externalRegulations = data.externalRegulations.filter((r) => r.id !== id);
      data.documentRegulations = data.documentRegulations.filter((l) => l.regulation_id !== id);
      return {};
    }
    throw new ApiError(404, 'Rute tidak ditemukan.');
  }
  const list = { units: data.units, users: data.users, assignments: data.userUnits, categories: data.categories }[collection];
  requireThat(Array.isArray(list), 404, 'Rute tidak ditemukan.');
  if (method === 'GET') return { items: collection === 'users' ? list.map(safeUser) : list };
  if (collection === 'units') {
    if (method === 'POST' && id === 'import') return importUnits(list, input);
    if (method === 'DELETE') {
      const unit = find(list, id, 'Unit');
      conflict(!data.documents.some((doc) => doc.unit_id === id), 'Unit masih memiliki dokumen.');
      conflict(await removeEmptyUnitFolder(unit), 'Folder Drive masih memiliki berkas.');
      data.units = list.filter((u) => u.id !== id);
      data.userUnits = data.userUnits.filter((entry) => entry.unit_id !== id);
      return {};
    }
    if (method === 'POST' || method === 'PATCH') {
      const unit = method === 'PATCH' ? find(list, id, 'Unit') : null;
      const kode = input.kode === undefined ? unit?.kode : textField(input.kode, 'Kode unit', 20).toUpperCase();
      const nama = input.nama === undefined ? unit?.nama : textField(input.nama, 'Nama unit', 160);
      invalid(kode && nama, 'Kode dan nama unit wajib diisi.');
      conflict(!list.some((u) => u.id !== unit?.id && (u.kode === kode || u.nama.toLowerCase() === nama.toLowerCase())), 'Kode atau nama unit sudah terdaftar.');
      if (!unit) {
        const [created] = await createUnits(list, [{ kode, nama, is_active: input.is_active !== false }]);
        return { id: created.id };
      }
      if (unit.drive_folder_id && (unit.kode !== kode || unit.nama !== nama)) {
        await renameUnitFolder(unit.drive_folder_id, kode, nama);
      }
      Object.assign(unit, { kode, nama });
      if (typeof input.is_active === 'boolean') unit.is_active = input.is_active;
      return { id: unit.id };
    }
  }
  if (collection === 'users') {
    if (method === 'POST' && id === 'import') {
      const defaultPassword = (typeof input.default_password === 'string' && input.default_password.trim())
        ? input.default_password.trim()
        : DEFAULT_USER_PASSWORD;
      validPassword(defaultPassword);
      invalid(Array.isArray(input.users) && input.users.length >= 1 && input.users.length <= 500,
        'Daftar pengguna impor wajib berisi 1 hingga 500 baris.');
      const activeUnits = data.units.filter((u) => u.is_active);
      const activeUnitMap = new Map(activeUnits.map((u) => [u.id, u]));
      const existingByNik = new Map(list.map((u) => [u.nik, u]));
      const assignedUnitIdsByNik = new Map();
      const unitNamesByNik = new Map();
      const userIdToNik = new Map(list.map((u) => [u.id, u.nik]));
      for (const u of list) {
        const names = new Set();
        for (const part of String(u.unit_home || '').split(',')) {
          const clean = part.trim().toLowerCase();
          if (clean && clean !== 'staf rs') names.add(clean);
        }
        unitNamesByNik.set(u.nik, names);
        assignedUnitIdsByNik.set(u.nik, new Set());
      }
      for (const entry of data.userUnits) {
        if (!entry.is_active) continue;
        const ownerNik = userIdToNik.get(entry.user_id);
        if (!ownerNik) continue;
        assignedUnitIdsByNik.get(ownerNik).add(entry.unit_id);
        const unitObj = activeUnitMap.get(entry.unit_id);
        if (unitObj?.nama) unitNamesByNik.get(ownerNik).add(unitObj.nama.toLowerCase());
      }

      const pendingCreateByNik = new Map();
      const newUsers = [];
      const mergeActions = [];
      const skipped = [];
      for (let index = 0; index < input.users.length; index += 1) {
        const item = input.users[index];
        const row = index + 1;
        const nik = normalizeNik(item?.nik);
        const nama = typeof item?.nama === 'string' ? item.nama.trim() : '';
        const password = (typeof item?.password === 'string' && item.password.trim())
          ? item.password.trim()
          : defaultPassword;
        if (!NIK.test(nik)) {
          skipped.push({ row, nik, nama, reason: 'Format NIK wajib 0000.00.00' });
          continue;
        }
        if (!nama || nama.length > 180) {
          skipped.push({ row, nik, nama, reason: 'Nama pengguna wajib diisi (maks 180 karakter)' });
          continue;
        }

        const explicitPeran = typeof item?.peran === 'string' ? item.peran.trim().toUpperCase() : '';
        let role = ['STAF', 'KOORDINATOR', 'MANAJER', 'SUPER_ADMIN'].includes(explicitPeran)
          ? explicitPeran
          : mapJabatanToRole(typeof item?.jabatan === 'string' ? item.jabatan : '');

        let matchedUnits = [];
        if (Array.isArray(item?.unit_ids) && item.unit_ids.length > 0) {
          const seenUnitIds = new Set();
          for (const uid of item.unit_ids) {
            const unitObj = activeUnitMap.get(uid);
            if (unitObj && !seenUnitIds.has(unitObj.id)) {
              seenUnitIds.add(unitObj.id);
              matchedUnits.push(unitObj);
            }
          }
        } else {
          const unitInput = (typeof item?.unit === 'string' && item.unit.trim())
            ? item.unit
            : (typeof item?.unit_home === 'string' ? item.unit_home : '');
          matchedUnits = resolveImportUnits(unitInput, activeUnits).matchedUnits;
        }

        const rawUnit = typeof item?.unit === 'string' ? item.unit.trim() : '';
        const requireUnit = Boolean(item?.require_unit) || rawUnit.length > 0 || role === 'KOORDINATOR' || role === 'MANAJER';
        if (requireUnit && role !== 'SUPER_ADMIN' && matchedUnits.length === 0) {
          skipped.push({
            row,
            nik,
            nama,
            reason: rawUnit ? 'Unit tidak ditemukan di daftar unit aktif' : 'Unit kosong / tidak ditemukan',
          });
          continue;
        }

        const rawUnitFallback = (typeof item?.unit_home === 'string' && item.unit_home.trim())
          || rawUnit
          || 'Staf RS';
        const candidateUnitNames = matchedUnits.length
          ? matchedUnits.map((u) => u.nama)
          : (rawUnitFallback && rawUnitFallback.toLowerCase() !== 'staf rs' ? [rawUnitFallback] : []);
        const unitHome = (matchedUnits.map((u) => u.nama).join(', ') || rawUnitFallback).slice(0, 160);

        if (!existingByNik.has(nik) && !pendingCreateByNik.has(nik)) {
          if (password.length < 8 || Buffer.byteLength(password) > 72 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) {
            skipped.push({ row, nik, nama, reason: 'Password minimal 8 karakter kombinasi huruf dan angka' });
            continue;
          }
          const createdRow = {
            nik,
            nama,
            password,
            peran: role,
            is_super_admin: role === 'SUPER_ADMIN',
            unit_home: unitHome,
            unit_ids: matchedUnits.map((u) => u.id),
          };
          pendingCreateByNik.set(nik, createdRow);
          newUsers.push(createdRow);
          assignedUnitIdsByNik.set(
            nik,
            new Set((role === 'KOORDINATOR' || role === 'MANAJER') ? createdRow.unit_ids : [])
          );
          unitNamesByNik.set(nik, new Set(candidateUnitNames.map((n) => n.toLowerCase())));
          continue;
        }

        if (existingByNik.has(nik) && !existingByNik.get(nik).is_active) {
          skipped.push({ row, nik, nama, reason: 'Akun NIK nonaktif' });
          continue;
        }

        const nikAssigned = assignedUnitIdsByNik.get(nik);
        const nikUnitNames = unitNamesByNik.get(nik);
        if ((role === 'KOORDINATOR' || role === 'MANAJER') && matchedUnits.length > 0) {
          const newUnits = matchedUnits.filter((u) => !nikAssigned.has(u.id));
          if (newUnits.length === 0) {
            skipped.push({ row, nik, nama, reason: 'Penugasan unit sudah ada atau duplikat' });
            continue;
          }
          newUnits.forEach((u) => {
            nikAssigned.add(u.id);
            nikUnitNames.add(u.nama.toLowerCase());
          });
          mergeActions.push({
            nik,
            peran: role,
            unitIds: newUnits.map((u) => u.id),
            unitHomeAppend: newUnits.map((u) => u.nama).join(', '),
          });
          continue;
        }

        if (role === 'STAF' && candidateUnitNames.some((n) => !nikUnitNames.has(n.toLowerCase()))) {
          candidateUnitNames.forEach((n) => nikUnitNames.add(n.toLowerCase()));
          mergeActions.push({
            nik,
            peran: 'STAF',
            unitIds: [],
            unitHomeAppend: candidateUnitNames.join(', '),
          });
          continue;
        }

        skipped.push({ row, nik, nama, reason: 'NIK sudah terdaftar atau duplikat' });
      }
      invalid(newUsers.length > 0 || mergeActions.length > 0, skipped[0]
        ? 'Tidak ada data valid untuk diimpor (' + skipped[0].reason + ').'
        : 'Tidak ada data valid untuk diimpor.');
      const hashByPassword = new Map();
      for (const row of newUsers) {
        if (!hashByPassword.has(row.password)) {
          hashByPassword.set(row.password, await bcrypt.hash(row.password, 12));
        }
      }
      const createdIds = [];
      const createdByNik = new Map();
      let assigned = 0;
      let merged = 0;
      for (const row of newUsers) {
        const profile = {
          id: nextId(list, 'usr'),
          nik: row.nik,
          nama: row.nama,
          unit_home: row.unit_home,
          is_active: true,
          is_super_admin: row.is_super_admin,
          must_change_password: true,
          password_hash: hashByPassword.get(row.password),
        };
        list.push(profile);
        createdByNik.set(profile.nik, profile);
        createdIds.push(profile.id);
        if ((row.peran === 'KOORDINATOR' || row.peran === 'MANAJER') && row.unit_ids.length > 0) {
          for (const unitId of row.unit_ids) {
            if (!data.userUnits.some((entry) => entry.is_active && entry.user_id === profile.id && entry.unit_id === unitId)) {
              data.userUnits.push({
                id: nextId(data.userUnits, 'uu'),
                user_id: profile.id,
                unit_id: unitId,
                peran: row.peran,
                is_active: true,
              });
              assigned += 1;
            }
          }
        }
      }
      for (const action of mergeActions) {
        const target = existingByNik.get(action.nik) || createdByNik.get(action.nik);
        if (!target) continue;
        target.unit_home = mergeUnitHome(target.unit_home, action.unitHomeAppend);
        if ((action.peran === 'KOORDINATOR' || action.peran === 'MANAJER') && action.unitIds.length > 0) {
          for (const unitId of action.unitIds) {
            if (!data.userUnits.some((entry) => entry.is_active && entry.user_id === target.id && entry.unit_id === unitId)) {
              data.userUnits.push({
                id: nextId(data.userUnits, 'uu'),
                user_id: target.id,
                unit_id: unitId,
                peran: action.peran,
                is_active: true,
              });
              assigned += 1;
            }
          }
        }
        merged += 1;
      }
      return { imported: createdIds.length, assigned, merged, skipped, ids: createdIds };
    }
    if (method === 'POST' && !id) {
      invalid(typeof input.nik === 'string' && NIK.test(input.nik), 'Format NIK wajib 0000.00.00.');
      conflict(!list.some((u) => u.nik === input.nik), 'NIK sudah terdaftar.');
      const nama = textField(input.nama, 'Nama pengguna', 180);
      const password = (typeof input.password === 'string' && input.password.trim())
        ? input.password.trim()
        : DEFAULT_USER_PASSWORD;
      validPassword(password);
      const peran = input.peran;
      if (peran !== undefined) {
        invalid(['STAF', 'KOORDINATOR', 'MANAJER', 'SUPER_ADMIN'].includes(peran), 'Peran pengguna tidak valid.');
      }
      const isSuperAdmin = input.is_super_admin === true || peran === 'SUPER_ADMIN';
      const needsUnits = peran === 'KOORDINATOR' || peran === 'MANAJER';
      let assignedUnits = [];
      if (needsUnits) {
        invalid(Array.isArray(input.unit_ids) && input.unit_ids.length >= 1 && input.unit_ids.length <= 50,
          'Pilih minimal satu unit kerja untuk peran ' + (peran === 'KOORDINATOR' ? 'Koordinator/SPV' : 'Manajer') + '.');
        const uniqueIds = Array.from(new Set(input.unit_ids));
        assignedUnits = uniqueIds.map((unitId) => {
          const unit = find(data.units, unitId, 'Unit');
          invalid(unit.is_active, 'Unit tidak aktif.');
          return unit;
        });
      }
      const unitHome = typeof input.unit_home === 'string' && input.unit_home.trim()
        ? textField(input.unit_home, 'Unit utama', 160)
        : (assignedUnits.length ? assignedUnits.map((unit) => unit.nama).join(', ').slice(0, 160) : 'Staf RS');
      const profile = { id: nextId(list, 'usr'), nik: input.nik, nama, unit_home: unitHome,
        is_active: true, is_super_admin: isSuperAdmin,
        must_change_password: true, password_hash: await bcrypt.hash(password, 12) };
      list.push(profile);
      for (const unit of assignedUnits) {
        data.userUnits.push({ id: nextId(data.userUnits, 'uu'), user_id: profile.id, unit_id: unit.id, peran, is_active: true });
      }
      return { id: profile.id, temporaryPassword: password };
    }
    if (method === 'POST' && parts[2] === 'reset') {
      const profile = find(list, id, 'Pengguna');
      conflict(profile.id !== user.id, 'Gunakan menu profil untuk mengubah password sendiri.');
      const password = DEFAULT_USER_PASSWORD;
      profile.password_hash = await bcrypt.hash(password, 12);
      profile.must_change_password = true;
      delete data.attempts[profile.nik];
      for (const [key, session] of Object.entries(data.sessions)) if (session.userId === id) delete data.sessions[key];
      data.authDirty = true;
      return { temporaryPassword: password };
    }
    if (method === 'PATCH') {
      const profile = find(list, id, 'Pengguna');
      if (input.nama !== undefined) profile.nama = textField(input.nama, 'Nama pengguna', 180);
      if (input.unit_home !== undefined) profile.unit_home = textField(input.unit_home, 'Unit utama', 160);
      if (input.nik !== undefined) {
        invalid(typeof input.nik === 'string' && NIK.test(input.nik), 'Format NIK wajib 0000.00.00.');
        conflict(!list.some((u) => u.id !== profile.id && u.nik === input.nik), 'NIK sudah terdaftar.');
        profile.nik = input.nik;
      }
      if (typeof input.is_active === 'boolean') {
        conflict(profile.id !== user.id || input.is_active, 'Akun sendiri tidak dapat dinonaktifkan.');
        profile.is_active = input.is_active;
        if (!profile.is_active) {
          for (const [key, session] of Object.entries(data.sessions)) if (session.userId === id) delete data.sessions[key];
          data.authDirty = true;
        }
      }
      return {};
    }
  }
  if (collection === 'assignments') {
    if (method === 'POST') {
      const target = find(data.users, input.user_id, 'Pengguna');
      const unit = find(data.units, input.unit_id, 'Unit');
      invalid(target.is_active && unit.is_active && ['KOORDINATOR', 'MANAJER'].includes(input.peran), 'Penugasan tidak valid.');
      conflict(!list.some((entry) => entry.is_active && entry.user_id === target.id && entry.unit_id === unit.id),
        'Pengguna sudah memiliki peran di unit tersebut.');
      list.push({ id: nextId(list, 'uu'), user_id: target.id, unit_id: unit.id, peran: input.peran, is_active: true });
      return {};
    }
    if (method === 'DELETE') {
      find(list, id, 'Penugasan').is_active = false;
      return {};
    }
    if (method === 'PATCH' && id === 'revoke') {
      invalid(Array.isArray(input.ids) && input.ids.length <= 100, 'Penugasan tidak valid.');
      for (const entry of list) if (input.ids.includes(entry.id)) entry.is_active = false;
      return {};
    }
  }
  if (collection === 'categories') {
    function validateVerifierUnitIds(raw) {
      if (raw === undefined || raw === null) return [];
      invalid(Array.isArray(raw), 'Daftar unit verifikator tidak valid.');
      const unique = Array.from(new Set(raw.map((uid) => String(uid || '').trim()).filter(Boolean)));
      for (const uid of unique) {
        const unit = data.units.find((u) => u.id === uid && u.is_active);
        invalid(Boolean(unit), 'Unit verifikator tidak ditemukan atau tidak aktif.');
      }
      return unique;
    }
    function validateVerifierUserIds(raw) {
      if (raw === undefined || raw === null) return [];
      invalid(Array.isArray(raw), 'Daftar pengguna verifikator tidak valid.');
      const unique = Array.from(new Set(raw.map((uid) => String(uid || '').trim()).filter(Boolean)));
      for (const uid of unique) {
        const target = data.users.find((u) => u.id === uid && u.is_active);
        invalid(Boolean(target), 'Pengguna verifikator tidak ditemukan atau tidak aktif.');
      }
      return unique;
    }
    if (method === 'POST' && !id) {
      const kode = textField(input.kode, 'Kode jenis dokumen', 30).toUpperCase().replace(/\s+/g, '_');
      invalid(CATEGORY_CODE.test(kode), 'Kode jenis dokumen hanya boleh huruf, angka, tanda hubung (-), atau garis bawah (_).');
      const label = textField(input.label, 'Label jenis dokumen', 120);
      const contohNomor = textField(input.contoh_nomor, 'Contoh nomor', 180);
      conflict(!list.some((c) => c.kode.toUpperCase() === kode || c.label.toLowerCase() === label.toLowerCase()),
        'Kode atau label jenis dokumen sudah terdaftar.');
      const allowTemplate = input.allow_template !== undefined ? Boolean(input.allow_template) : true;
      const isActive = input.is_active !== undefined ? Boolean(input.is_active) : true;
      let layoutType = 'STANDARD';
      if (allowTemplate) {
        layoutType = input.layout_type === undefined ? 'STANDARD' : String(input.layout_type).trim().toUpperCase();
        invalid(['STANDARD', 'SPO'].includes(layoutType), 'Format layout PDF tidak valid.');
      }
      const nextOrder = Math.max(0, ...list.map((c) => Number(c.urutan) || 0)) + 1;
      const urutan = input.urutan === undefined ? nextOrder : Number(input.urutan);
      invalid(Number.isSafeInteger(urutan) && urutan >= 1 && urutan <= 999, 'Urutan jenis dokumen tidak valid.');
      const templateVersion = input.template_version === undefined ? 1 : Number(input.template_version);
      invalid(Number.isSafeInteger(templateVersion) && templateVersion >= 1 && templateVersion <= 9999, 'Versi template tidak valid.');
      const sections = validateCategorySections(input.sections, allowTemplate);
      const verifierUnitIds = input.verifier_unit_ids === undefined
        ? getDefaultVerifierUnitIds(data.units, { kode, layout_type: layoutType })
        : validateVerifierUnitIds(input.verifier_unit_ids);
      const verifierUserIds = input.verifier_user_ids === undefined
        ? getDefaultVerifierUserIds(data.users, { kode, layout_type: layoutType })
        : validateVerifierUserIds(input.verifier_user_ids);
      const category = normalizeCategory({
        id: nextId(list, 'cat', 3),
        kode,
        label,
        contoh_nomor: contohNomor,
        urutan,
        is_active: isActive,
        allow_template: allowTemplate,
        layout_type: layoutType,
        template_version: templateVersion,
        verifier_mode: verifierUnitIds.length > 0 || verifierUserIds.length > 0 ? 'UNIT_VERIFIER' : 'OWNER_MANAGER',
        verifier_unit_ids: verifierUnitIds,
        verifier_user_ids: verifierUserIds,
        sections,
      });
      list.push(category);
      data.categories = sortCategories(list);
      return { id: category.id, category };
    }
    if (method === 'PATCH') {
      const category = find(list, id, 'Jenis dokumen');
      const normalized = normalizeCategory(category);
      const kode = input.kode === undefined
        ? normalized.kode
        : textField(input.kode, 'Kode jenis dokumen', 30).toUpperCase().replace(/\s+/g, '_');
      invalid(CATEGORY_CODE.test(kode), 'Kode jenis dokumen hanya boleh huruf, angka, tanda hubung (-), atau garis bawah (_).');
      const label = input.label === undefined ? normalized.label : textField(input.label, 'Label jenis dokumen', 120);
      conflict(!list.some((c) => c.id !== category.id && (c.kode.toUpperCase() === kode || c.label.toLowerCase() === label.toLowerCase())),
        'Kode atau label jenis dokumen sudah terdaftar.');
      const contohNomor = input.contoh_nomor === undefined
        ? normalized.contoh_nomor
        : textField(input.contoh_nomor, 'Contoh nomor', 180);
      const urutan = input.urutan === undefined ? normalized.urutan : Number(input.urutan);
      invalid(Number.isSafeInteger(urutan) && urutan >= 1 && urutan <= 999, 'Urutan jenis dokumen tidak valid.');
      const templateVersion = input.template_version === undefined ? normalized.template_version : Number(input.template_version);
      invalid(Number.isSafeInteger(templateVersion) && templateVersion >= 1 && templateVersion <= 9999, 'Versi template tidak valid.');
      const isActive = typeof input.is_active === 'boolean' ? input.is_active : normalized.is_active;
      if (!isActive) {
        conflict(list.some((c) => c.id !== category.id && c.is_active !== false), 'Minimal satu jenis dokumen harus tetap aktif.');
      }
      const nextAllowTemplate = input.allow_template !== undefined ? Boolean(input.allow_template) : normalized.allow_template;
      let nextLayoutType = 'STANDARD';
      if (nextAllowTemplate) {
        nextLayoutType = input.layout_type === undefined
          ? normalized.layout_type
          : String(input.layout_type).trim().toUpperCase();
        invalid(['STANDARD', 'SPO'].includes(nextLayoutType), 'Format layout PDF tidak valid.');
      }
      let nextSections = normalized.sections;
      if (input.sections !== undefined) {
        nextSections = validateCategorySections(input.sections, nextAllowTemplate);
      } else if (nextAllowTemplate) {
        invalid((nextSections || []).length >= 1, 'Tambahkan minimal satu bagian template sebelum mengaktifkan mode template.');
      }
      const hasVerifierInput = input.verifier_unit_ids !== undefined;
      const hasVerifierUserInput = input.verifier_user_ids !== undefined;
      const nextVerifierUnitIds = hasVerifierInput
        ? validateVerifierUnitIds(input.verifier_unit_ids)
        : normalized.verifier_unit_ids;
      const nextVerifierUserIds = hasVerifierUserInput
        ? validateVerifierUserIds(input.verifier_user_ids)
        : (Array.isArray(normalized.verifier_user_ids) ? normalized.verifier_user_ids : []);
      const nextVerifierMode = (hasVerifierInput || hasVerifierUserInput)
        ? ((nextVerifierUnitIds.length > 0 || nextVerifierUserIds.length > 0) ? 'UNIT_VERIFIER' : 'OWNER_MANAGER')
        : normalized.verifier_mode;
      Object.assign(category, {
        kode,
        label,
        contoh_nomor: contohNomor,
        urutan,
        is_active: isActive,
        allow_template: nextAllowTemplate,
        layout_type: nextLayoutType,
        template_version: templateVersion,
        verifier_mode: nextVerifierMode,
        verifier_unit_ids: nextVerifierUnitIds,
        verifier_user_ids: nextVerifierUserIds,
        sections: nextSections,
      });
      data.categories = sortCategories(list.map((c, idx) => normalizeCategory(c, idx)));
      return { category: data.categories.find((c) => c.id === category.id) };
    }
    if (method === 'DELETE') {
      find(list, id, 'Jenis dokumen');
      conflict(!data.documents.some((doc) => doc.category_id === id),
        'Jenis dokumen masih memiliki dokumen; nonaktifkan saja jika tidak dipakai lagi.');
      conflict(list.some((c) => c.id !== id && c.is_active !== false), 'Minimal satu jenis dokumen aktif harus tersedia.');
      data.categories = sortCategories(list.filter((c) => c.id !== id));
      return {};
    }
  }
  throw new ApiError(404, 'Rute tidak ditemukan.');
}

async function documents(data, user, method, parts, input, url) {
  const [id, action] = parts;
  if (method === 'GET') {
    if (id) {
      const doc = find(data.documents, id, 'Dokumen');
      const versions = data.versions.filter((v) => v.document_id === id && canRead(data, user, v, doc));
      allowed(versions.length);
      return { ...doc, versions: versions.map(safeVersion) };
    }
    const query = (url.searchParams.get('q') || '').trim().toLowerCase();
    const unit = url.searchParams.get('unitId');
    const category = url.searchParams.get('categoryId');
    const inactive = url.searchParams.get('showInactive') === 'true';
    const all = data.documents.filter((doc) => (inactive || doc.status_aktif === 'AKTIF')
      && (!unit || doc.unit_id === unit) && (!category || doc.category_id === category))
      .map((doc) => ({ ...doc, version: currentVersion(approvedVersions(data, doc)) }))
      .filter(({ version }) => version && [version.judul, version.nomor, version.kata_kunci].join(' ').toLowerCase().includes(query))
      .sort((a, b) => b.version.approved_at.localeCompare(a.version.approved_at));
    const page = Math.max(1, Number.parseInt(url.searchParams.get('page'), 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(url.searchParams.get('limit'), 10) || 10));
    return { items: all.slice((page - 1) * limit, page * limit).map(({ version, ...doc }) => ({ ...doc, version: safeVersion(version) })),
      total: all.length, page, limit };
  }
  if (method === 'POST' && !id) {
    const unit = find(data.units, input.unit_id, 'Unit');
    const category = normalizeCategory(find(data.categories, input.category_id, 'Jenis dokumen'));
    allowed(canAuthor(data, user, unit.id));
    invalid(category.is_active !== false, 'Jenis dokumen sedang tidak aktif.');
    invalid(unit.is_active && ['TEMPLATE', 'UPLOAD'].includes(input.metode), 'Unit atau metode tidak valid.');
    invalid(input.metode !== 'TEMPLATE' || category.allow_template !== false, 'Jenis dokumen ini hanya mendukung metode Unggah PDF.');
    const doc = { id: nextId(data.documents, 'doc'), unit_id: unit.id, category_id: input.category_id, status_aktif: 'AKTIF',
      alasan_tidak_aktif: '', tgl_tidak_aktif: '', created_by: user.id };
    data.documents.push(doc);
    return { documentId: doc.id, versionId: draft(data, doc, user, input.metode).id };
  }
  const doc = find(data.documents, id, 'Dokumen');
  allowed(canAuthor(data, user, doc.unit_id));
  const published = approvedVersions(data, doc);
  conflict(published.length && !hasOpenVersion(data, doc), 'Selesaikan revisi terbuka atau terbitkan dokumen terlebih dahulu.');
  if (method === 'POST' && action === 'revisions') {
    conflict(doc.status_aktif === 'AKTIF', 'Aktifkan kembali dokumen sebelum membuat revisi.');
    const docCategory = data.categories.find((c) => c.id === doc.category_id);
    invalid(isSpoCategoryLike(docCategory), 'Dokumen non-SPO tidak menggunakan alur revisi berantai. Unggah dokumen baru bila menggantikan regulasi.');
    const from = currentVersion(published);
    return { versionId: draft(data, doc, user, from.metode, from).id };
  }
  if (method === 'POST' && action === 'status') {
    const reason = textField(input.alasan, 'Alasan', 4000);
    invalid(['AKTIF', 'TIDAK_AKTIF'].includes(input.status_aktif), 'Status dokumen tidak valid.');
    conflict(doc.status_aktif !== input.status_aktif, 'Status dokumen sudah berubah.');
    const active = input.status_aktif === 'AKTIF';
    Object.assign(doc, { status_aktif: input.status_aktif, alasan_tidak_aktif: active ? '' : reason, tgl_tidak_aktif: active ? '' : today() });
    documentLog(data, doc, user, active ? 'AKTIFKAN' : 'NONAKTIFKAN', reason);
    return {};
  }
  throw new ApiError(404, 'Rute tidak ditemukan.');
}

function managers(data, unitId) {
  return data.userUnits.filter((entry) => entry.unit_id === unitId && entry.peran === 'MANAJER' && entry.is_active
    && data.users.some((user) => user.id === entry.user_id && user.is_active));
}

const FILE_TYPES = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
};

async function startUpload(data, user, version, doc, input) {
  const name = textField(input.name, 'Nama berkas', 240);
  const extension = name.split('.').at(-1).toLowerCase();
  const kind = input.kind || 'PDF';
  invalid(Object.hasOwn(FILE_TYPES, extension) && ['PDF', 'SUMBER', 'LAMPIRAN'].includes(kind)
    && (kind !== 'PDF' || extension === 'pdf')
    && (kind !== 'SUMBER' || extension === 'docx'), 'Jenis berkas tidak valid.');
  invalid(Number.isSafeInteger(input.size) && input.size > 0 && input.size <= MAX_FILE, 'Ukuran berkas maksimal 20 MB.');
  data.uploads = data.uploads.filter((file) => file.versionId !== version.id || file.expires > now() || file.ready);
  const existing = data.uploads.filter((file) => file.versionId === version.id && !file.ready);
  conflict(existing.length < 20, 'Terlalu banyak unggahan tertunda.');
  const file = { id: nextId(data.uploads, 'att'), versionId: version.id, userId: user.id, nama: name, size: input.size,
    ukuran: Math.max(1, Math.round(input.size / 1024)) + ' KB', mime: FILE_TYPES[extension], kind,
    offset: 0, offsets: [], chunk_hashes: {}, expires: now() + 60 * MINUTE, ready: false };
  if (cloudEnabled) await beginCloudUpload(file, doc, data);
  data.uploads.push(file);
  return { uploadId: file.id, chunkSize: CHUNK };
}

function fileHeaders(mime, name, download, size) {
  return {
    ...headers, 'Content-Type': mime,
    'Content-Disposition': (download ? 'attachment' : 'inline') + "; filename*=UTF-8''" +
      encodeURIComponent(name.toWellFormed()).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16)),
    ...(size ? { 'Content-Length': String(size) } : {}),
  };
}

async function versionFiles(data, user, version, doc, method, id, input, request, url) {
  if (method === 'GET') {
    const download = url.searchParams.get('download') === '1';
    if (id === 'pdf' && version.metode === 'TEMPLATE') {
      const name = (version.nomor || 'Dokumen') + ' - Rev ' + version.revisi_label + '.pdf';
      const stream = await renderDocumentPdf(
        version,
        doc,
        data.units.find((u) => u.id === doc.unit_id),
        data.categories.find((c) => c.id === doc.category_id),
      );
      return new Response(stream, { headers: fileHeaders('application/pdf', name, download) });
    }
    const selected = (id === 'pdf' || id === 'scan') ? version.attachments.find((file) => file.kind === 'PDF')?.id : id;
    const attached = version.attachments.some((attachment) => attachment.id === selected);
    const canReadReviewedPdf = Boolean(user) && !attached && (canAuthor(data, user, doc.unit_id) ||
      canReview(data, user, version, doc)) && hasPdfReviewNote(data, version.id, selected);
    const file = (attached || canReadReviewedPdf) &&
      data.uploads.find((entry) => entry.id === selected && entry.versionId === version.id && entry.ready);
    requireThat(file, 404, id === 'scan' ? 'Berkas PDF hasil scan belum tersedia.' : 'Berkas tidak ditemukan.');
    const isImmutableId = id !== 'pdf' && id !== 'scan';
    const etag = isImmutableId ? `"${file.id}"` : null;
    if (etag && request.headers.get('if-none-match') === etag) {
      return new Response(null, { status: 304, headers: { ...headers, 'Cache-Control': 'private, no-cache', ETag: etag } });
    }
    return { __streamFile: file, download, etag };
  }

  const isPendingVerifierEdit = Boolean(
    user
    && version.status === PENDING
    && isDocumentDecider(data, user, doc)
    && (user.is_super_admin || version.created_by !== user.id)
  );
  allowed(canAuthor(data, user, doc.unit_id) || isPendingVerifierEdit);
  const isEditableDraft = EDITABLE.includes(version.status);
  const isApprovedTemplate = version.status === APPROVED && version.metode === 'TEMPLATE';
  if (method === 'POST' && !id) {
    const requestedKind = input.kind || 'PDF';
    conflict(isEditableDraft || (isApprovedTemplate && requestedKind === 'PDF') || (isPendingVerifierEdit && requestedKind === 'PDF'), 'Versi terkunci.');
    return startUpload(data, user, version, doc, input);
  }
  if (method === 'PUT' && id) {
    const file = find(data.uploads, id, 'Unggahan');
    allowed(file.versionId === version.id && (user.is_super_admin || file.userId === user.id));
    conflict(isEditableDraft || (isApprovedTemplate && file.kind === 'PDF') || (isPendingVerifierEdit && file.kind === 'PDF'), 'Versi terkunci.');
    conflict(file.expires > now() || file.ready, 'Sesi unggah kedaluwarsa.');
    const rawOffset = request.headers.get('upload-offset') || '';
    const offset = Number(rawOffset);
    invalid(/^\d+$/.test(rawOffset) && Number.isSafeInteger(offset), 'Offset unggahan tidak valid.');
    const bytes = input;
    invalid(bytes.length > 0 && offset + bytes.length <= file.size &&
      (offset + bytes.length === file.size || bytes.length % (256 * 1024) === 0), 'Potongan unggahan tidak valid.');
    const digest = tokenHash(bytes);
    if (offset < file.offset && file.offsets.includes(offset)) {
      if (file.chunk_hashes && Object.hasOwn(file.chunk_hashes, offset)) {
        conflict(file.chunk_hashes[offset] === digest, 'Isi potongan berbeda dari unggahan sebelumnya.');
      }
      return { offset: file.offset, ready: file.ready };
    }
    conflict(offset === file.offset && !file.ready, 'Posisi unggahan berubah.');
    if (offset === 0) {
      const signature = file.kind === 'SUMBER' || file.mime.endsWith('document') ? '504b0304'
        : { 'application/pdf': '255044462d', 'image/png': '89504e470d0a1a0a', 'image/jpeg': 'ffd8ff' }[file.mime];
      invalid(signature && bytes.toString('hex', 0, signature.length / 2) === signature, 'Isi berkas tidak sesuai jenisnya.');
    }
    await saveChunk(file, offset, bytes);
    file.offsets.push(offset);
    file.chunk_hashes ||= {};
    file.chunk_hashes[offset] = digest;
    file.offset += bytes.length;
    if (file.offset === file.size) {
      file.ready = true;
      file.upload_url = '';
      if (file.kind !== 'LAMPIRAN') version.attachments = version.attachments.filter((g) => g.kind !== file.kind);
      version.attachments.push({ id: file.id, nama: file.nama, ukuran: file.ukuran, mime: file.mime, kind: file.kind });
      if (isApprovedTemplate) documentLog(data, doc, user, 'UNGGAH_SCAN', file.nama);
      if (isPendingVerifierEdit && file.kind === 'PDF') reviewLog(data, version, user, 'EDIT_PDF', 'Memperbarui berkas PDF melalui Editor PDF.');
    }
    return { offset: file.offset, ready: file.ready };
  }
  if (method === 'DELETE' && id) {
    const attachment = (id === 'scan' || id === 'pdf')
      ? version.attachments.find((file) => file.kind === 'PDF')
      : version.attachments.find((file) => file.id === id);
    requireThat(attachment, 404, 'Berkas tidak ditemukan.');
    conflict(isEditableDraft || (isApprovedTemplate && attachment.kind === 'PDF'), 'Versi terkunci.');
    const uploadEntry = data.uploads.find((entry) => entry.id === attachment.id && entry.versionId === version.id);
    const keepForReview = hasPdfReviewNote(data, version.id, attachment.id);
    if (!keepForReview && cloudEnabled && uploadEntry?.drive_id) {
      await trashCloudFile(uploadEntry.drive_id);
    }
    version.attachments = version.attachments.filter((file) => file.id !== attachment.id);
    if (!keepForReview) data.uploads = data.uploads.filter((entry) => entry.id !== attachment.id);
    if (isApprovedTemplate) documentLog(data, doc, user, 'HAPUS_SCAN', attachment.nama);
    return { version: safeVersion(version) };
  }
  throw new ApiError(404, 'Rute tidak ditemukan.');
}

async function verifyPrimaryFile(data, version) {
  if (version.metode !== 'UPLOAD') return;
  const primary = version.attachments.find((attachment) => attachment.kind === 'PDF');
  const file = data.uploads.find((upload) => upload.id === primary?.id && upload.ready);
  conflict(file, 'Berkas PDF utama belum tersedia.');
  await checkFile(file);
}

async function versions(data, user, method, parts, input, request, url) {
  const [id, action, fileId] = parts;
  const { version, doc } = lookupVersion(data, user, id);
  if (action === 'files') return versionFiles(data, user, version, doc, method, fileId, input, request, url);
  if (action === 'regulations') {
    const canManageRegs = canAuthor(data, user, doc.unit_id) || isDocumentVerifier(data, user, doc) || user.is_super_admin;
    allowed(canManageRegs);
    if (method === 'POST' && fileId === 'sync') {
      const sumber = ['AUTO_PDF', 'AUTO_TEMPLATE'].includes(input.sumber) ? input.sumber : 'AUTO_PDF';
      const replaceSumber = input.replaceAuto ? 'ALL_AUTO' : false;
      const recheckManual = input.recheckManual === true;
      const items = Array.isArray(input.items) ? input.items : [];
      const uncheckedIds = syncVersionRegulations(data, version.id, items, { sumber, replaceSumber });
      const candidateIds = new Set(uncheckedIds);
      if (recheckManual) {
        for (const link of data.documentRegulations) {
          if (link.version_id !== version.id) continue;
          const reg = data.externalRegulations.find((r) => r.id === link.regulation_id);
          if (reg && !reg.is_manual_override && (reg.status === 'BELUM_DICEK' || reg.status === 'PERLU_CEK_MANUAL')) {
            candidateIds.add(reg.id);
          }
        }
      }
      const candidates = Array.from(candidateIds).slice(0, 20)
        .map((regId) => data.externalRegulations.find((r) => r.id === regId))
        .filter((r) => r && !r.is_manual_override)
        .map((r) => ({ ...r }));
      return {
        __bpkCandidates: candidates,
        __buildResult: () => ({ synced: items.length }),
      };
    }
    if (method === 'POST' && !fileId) {
      const jenis = String(input.jenis || '').trim().toUpperCase();
      const nomor = textField(input.nomor, 'Nomor peraturan', 80);
      const tahun = String(input.tahun || '').trim();
      const kutipan = typeof input.kutipan === 'string' ? input.kutipan.trim().slice(0, 180) : '';
      const reg = upsertRegulation(data, { jenis, nomor, tahun });
      const exists = data.documentRegulations.some(
        (link) => link.version_id === version.id && link.regulation_id === reg.id
      );
      if (!exists) {
        data.documentRegulations.push({
          id: nextId(data.documentRegulations, 'dreg'),
          version_id: version.id,
          regulation_id: reg.id,
          kutipan,
          sumber: 'MANUAL',
          created_at: clock(),
        });
      }
      const candidates = reg.status === 'BELUM_DICEK' && !reg.is_manual_override ? [{ ...reg }] : [];
      return {
        __bpkCandidates: candidates,
        __buildResult: () => ({ regulationId: reg.id }),
      };
    }
    if (method === 'DELETE' && fileId) {
      const link = find(data.documentRegulations, fileId, 'Referensi regulasi');
      allowed(link.version_id === version.id);
      data.documentRegulations = data.documentRegulations.filter((l) => l.id !== fileId);
      return {};
    }
    throw new ApiError(404, 'Rute tidak ditemukan.');
  }
  if (method === 'GET' && !action) return safeVersion(version);

  if (method === 'POST' && action === 'review') {
    allowed(canDecideReview(data, user, version, doc) && (user.is_super_admin || version.created_by !== user.id));
    conflict(version.status === PENDING, 'Pengajuan sudah diproses atau ditarik.');
    invalid(['SETUJUI', 'KEMBALIKAN'].includes(input.aksi), 'Keputusan tidak valid.');
    const approved = input.aksi === 'SETUJUI';
    if ('submitted_at' in input || input.annotations?.length) {
      conflict(input.submitted_at === version.submitted_at, 'Pengajuan sudah berubah. Muat ulang sebelum mengambil keputusan.');
    }
    const annotations = approved ? [] : validateAnnotations(version, input.annotations);
    const note = approved ? '' : textField(input.catatan ?? '', 'Catatan', 4000, annotations.length === 0)
      || 'Perbaiki bagian yang ditandai pada pratinjau dokumen.';
    if (approved) {
      const nextNomor = 'nomor' in input
        ? textField(input.nomor, 'Nomor dokumen', 180, false)
        : (version.nomor || '').trim();
      invalid(nextNomor, 'Nomor dokumen wajib diisi sebelum menyetujui dan menerbitkan dokumen.');
      conflict(!checkNumber(data, { ...version, nomor: nextNomor }, true), 'Nomor sudah dipakai dokumen lain.');
      version.nomor = nextNomor;
      await verifyPrimaryFile(data, version);
      if (version.metode === 'TEMPLATE') {
        const rendered = await renderDocumentPdf(
          version,
          doc,
          data.units.find((unit) => unit.id === doc.unit_id),
          data.categories.find((category) => category.id === doc.category_id),
        );
        await rendered.pipeTo(new WritableStream());
      }
    }
    version.status = approved ? APPROVED : 'DIKEMBALIKAN';
    if (approved) Object.assign(version, { approved_at: clock(), approved_by: user.id, return_note: '' });
    else version.return_note = note;
    if (approved && version.metode === 'TEMPLATE') {
      syncVersionRegulations(data, version.id, extractRegulationsFromSections(version.sections), {
        sumber: 'AUTO_TEMPLATE',
        replaceSumber: 'AUTO_TEMPLATE',
      });
    }
    reviewLog(data, version, user, input.aksi, note, annotations);
    closeNotices(data, version.id);
    if (approved && cloudEnabled) await syncDocumentDriveFolders(doc, version, data);
    const recipientIds = new Set([version.created_by, ...data.userUnits.filter((entry) => entry.is_active
      && entry.unit_id === doc.unit_id && ['KOORDINATOR', 'MANAJER'].includes(entry.peran)).map((entry) => entry.user_id)]);
    for (const recipientId of recipientIds) {
      if (recipientId === user.id && recipientId !== version.created_by) continue;
      notify(data, recipientId, version.status, approved ? doc.id : version.id,
        approved ? '#/dokumen/' + doc.id : '#/pengajuan/' + version.id,
        approved ? 'Disetujui: ' + version.judul : 'Dikembalikan: ' + version.judul + '. ' + note);
    }
    return {};
  }
  allowed(canAuthor(data, user, doc.unit_id));
  if (method === 'POST' && action === 'withdraw') {
    conflict(version.status === PENDING, 'Pengajuan sudah diproses atau ditarik.');
    Object.assign(version, { status: 'DRAF', submitted_at: null, edit_version: version.edit_version + 1 });
    closeNotices(data, version.id);
    reviewLog(data, version, user, 'TARIK');
    return {};
  }
  conflict(EDITABLE.includes(version.status), 'Versi terkunci.');
  if (method === 'DELETE' && !action) {
    version.status = 'DIHAPUS';
    closeNotices(data, version.id);
    documentLog(data, doc, user, 'HAPUS_DRAF', version.id);
    return {};
  }
  if (method === 'PATCH' && !action) {
    updateDraft(version, input);
    if (version.metode === 'TEMPLATE') {
      syncVersionRegulations(data, version.id, extractRegulationsFromSections(version.sections), {
        sumber: 'AUTO_TEMPLATE',
        replaceSumber: 'AUTO_TEMPLATE',
      });
    }
    if (cloudEnabled) await syncDocumentDriveFolders(doc, version, data);
    return { version: safeVersion(version), numberConflict: Boolean(version.nomor && checkNumber(data, version)) };
  }
  if (method === 'POST' && action === 'submit') {
    if ('edit_version' in input) updateDraft(version, input);
    invalid(version.judul.trim() && version.revisi_label.trim() &&
      validDate(version.tgl_dokumen) && validDate(version.tgl_berlaku), 'Judul, label revisi, dan tanggal wajib diisi.');
    invalid(!approvedVersions(data, doc).length || version.ringkasan_perubahan.trim(), 'Ringkasan perubahan wajib diisi.');
    const category = data.categories.find((c) => c.id === doc.category_id);
    const hasCategoryVerifierUnits = activeVerifierUnitIds(data, category).length > 0;
    const reviewers = verifiersForDocument(data, doc).filter((entry) => entry.user_id !== user.id);
    invalid(user.is_super_admin || reviewers.length,
      hasCategoryVerifierUnits
        ? 'Personel unit verifikator belum disetting, hubungi tim DTO.'
        : 'Manajer unit lain belum disetting, hubungi tim DTO.');
    conflict(!checkNumber(data, version, true), 'Nomor sudah dipakai dokumen lain.');
    await verifyPrimaryFile(data, version);
    version.status = PENDING;
    version.submitted_at = clock();
    version.return_note = '';
    let uncheckedIds = [];
    if (version.metode === 'TEMPLATE') {
      uncheckedIds = syncVersionRegulations(data, version.id, extractRegulationsFromSections(version.sections), {
        sumber: 'AUTO_TEMPLATE',
        replaceSumber: 'AUTO_TEMPLATE',
      });
    }
    reviewLog(data, version, user, 'AJUKAN');
    if (cloudEnabled) await syncDocumentDriveFolders(doc, version, data);
    const reviewerIds = new Set(reviewers.map((entry) => entry.user_id));
    if (user.is_super_admin && reviewerIds.size === 0) reviewerIds.add(user.id);
    for (const reviewerId of reviewerIds) notify(data, reviewerId, 'PENGAJUAN', version.id,
      '#/verifikasi/' + version.id, 'Pengajuan: ' + version.judul + ' oleh ' + user.nama + '.');
    if (uncheckedIds.length > 0) {
      const candidates = uncheckedIds.slice(0, 4)
        .map((regId) => data.externalRegulations.find((r) => r.id === regId))
        .filter((r) => r && !r.is_manual_override)
        .map((r) => ({ ...r }));
      return {
        __bpkCandidates: candidates,
        __buildResult: () => ({}),
      };
    }
    return {};
  }
  throw new ApiError(404, 'Rute tidak ditemukan.');
}

async function readBody(request, limit) {
  const stream = request.body;
  if (!stream) return Buffer.alloc(0);
  requireThat(Number(request.headers.get('content-length') || 0) <= limit, 413, 'Ukuran permintaan melebihi batas.');
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.length;
      if (size > limit) {
        await reader.cancel();
        throw new ApiError(413, 'Ukuran permintaan melebihi batas.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

function parseJson(bytes) {
  if (!bytes.length) return {};
  try {
    const parsed = JSON.parse(bytes.toString('utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {}
  throw new ApiError(422, 'Isian permintaan tidak valid.');
}

function isSameOrigin(request, url) {
  if (request.headers.get('sec-fetch-site') === 'cross-site') return false;
  const origin = request.headers.get('origin');
  if (!origin) return true;
  try {
    const actual = new URL(origin);
    const authority = request.headers.get('host') || url.host;
    const scheme = process.env.VERCEL === '1' ? 'https:' : url.protocol;
    return actual.host === authority && actual.protocol === scheme;
  } catch {
    return false;
  }
}

async function login(request, data, input) {
  const { nik, password } = input;
  invalid(typeof nik === 'string' && NIK.test(nik), 'Format NIK wajib 0000.00.00.');
  invalid(typeof password === 'string' && Buffer.byteLength(password) <= 72, 'Password tidak valid.');
  data.authDirty = true;
  for (const [key, entry] of Object.entries(data.attempts)) {
    if (entry.expires <= now()) delete data.attempts[key];
  }
  const previous = data.attempts[nik];
  requireThat(!previous || previous.count < 5, 429, 'Akun dikunci selama 15 menit.');
  const user = data.users.find((entry) => entry.nik === nik);
  const valid = await bcrypt.compare(password, user?.password_hash || DUMMY_HASH);
  if (!user?.is_active || !valid) {
    const count = (previous?.count || 0) + 1;
    data.attempts[nik] = { count, expires: now() + 15 * MINUTE };
    await saveState(data);
    return json({ error: count >= 5 ? 'Akun dikunci selama 15 menit.' : 'NIK atau password salah.' }, count >= 5 ? 429 : 401);
  }
  delete data.attempts[nik];
  const token = newSession(data, user);
  await saveState(data);
  return json({ state: snapshot(data, user) }, 200, { 'Set-Cookie': cookie(request, token) });
}

async function dispatch(data, user, method, route, parts, input, request, url) {
  if (route === 'auth' && parts[0] === 'ping' && method === 'GET') return { ok: true };
  if (route === 'state' && method === 'GET') return snapshot(data, user);
  if (route === 'documents') return documents(data, user, method, parts, input, url);
  if (route === 'versions') return versions(data, user, method, parts, input, request, url);
  if (route === 'admin') return admin(data, user, method, parts, input);
  if (route === 'notifications') {
    if (method === 'GET') return { items: data.notifications.filter((n) => n.user_id === user.id && n.is_relevant) };
    if (parts[0] === 'read' && method === 'POST') {
      for (const note of data.notifications) {
        if (note.user_id === user.id && (input.all === true || note.id === input.id)) note.is_read = true;
      }
      return {};
    }
  }
  if (route === 'reviews' && method === 'GET') {
    allowed(isAnyVerifier(data, user));
    const view = snapshot(data, user);
    return { items: view.versions.filter((v) => v.submitted_at && canReview(data, user, v,
      data.documents.find((doc) => doc.id === v.document_id))) };
  }
  if (route === 'regulations' && parts[0] === 'check-preview' && method === 'POST') {
    allowed(
      user.is_super_admin
      || hasRole(data, user, 'KOORDINATOR')
      || hasRole(data, user, 'MANAJER')
      || isAnyVerifier(data, user)
    );
    const rawItems = Array.isArray(input.items) ? input.items.slice(0, 20) : [];
    const normalizedItems = [];
    const seen = new Set();
    for (const item of rawItems) {
      const code = String(item?.jenis || '').trim().toUpperCase();
      const normNomor = normalizeRegulationNomor(item?.nomor);
      const tahunStr = String(item?.tahun || '').trim();
      const key = buildRegulationKey(code, normNomor, tahunStr);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      normalizedItems.push({
        key,
        jenis: code,
        nomor: normNomor,
        tahun: tahunStr,
        kutipan: String(item?.kutipan || '').trim().slice(0, 180),
      });
    }
    const force = input.force === true;
    const cachedByKey = {};
    const toFetch = [];
    for (const item of normalizedItems) {
      const existing = (data.externalRegulations || []).find((r) => r.key === item.key);
      const useCached = existing && (
        existing.is_manual_override
        || (existing.status !== 'BELUM_DICEK' && !(force && existing.status === 'PERLU_CEK_MANUAL'))
      );
      if (useCached) {
        cachedByKey[item.key] = existing;
      } else if (toFetch.length < 20) {
        toFetch.push(item);
      }
    }
    return { __previewCheck: { normalizedItems, cachedByKey, toFetch } };
  }
  throw new ApiError(404, 'Rute tidak ditemukan.');
}

export async function handleApi(request, [route, ...parts]) {
  const { method } = request;
  const url = new URL(request.url);
  const read = method === 'GET';
  try {
    if (route === 'cron' && parts[0] === 'backup' && read) {
      const secret = process.env.CRON_SECRET;
      requireThat(secret && cloudEnabled, 404, 'Rute tidak ditemukan.');
      const hash = (value) => Buffer.from(tokenHash(value), 'hex');
      requireThat(timingSafeEqual(hash(request.headers.get('authorization') || ''), hash('Bearer ' + secret)),
        401, 'Akses ditolak.');
      await serialize(() => backupSpreadsheet(today()));
      return json({ ok: true });
    }
    if (route === 'cron' && parts[0] === 'check-regulations' && read) {
      const secret = process.env.CRON_SECRET;
      requireThat(secret, 404, 'Rute tidak ditemukan.');
      const hash = (value) => Buffer.from(tokenHash(value), 'hex');
      requireThat(timingSafeEqual(hash(request.headers.get('authorization') || ''), hash('Bearer ' + secret)),
        401, 'Akses ditolak.');
      const staleCutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
      const candidates = await serialize(async () => {
        const data = await loadState();
        if (!data) return [];
        data.externalRegulations ||= [];
        return data.externalRegulations
          .filter((r) => !r.is_manual_override && (!r.checked_at || r.checked_at < staleCutoff))
          .sort((a, b) => (a.checked_at || '').localeCompare(b.checked_at || ''))
          .slice(0, 12)
          .map((r) => ({ ...r }));
      });
      if (!candidates.length) return json({ ok: true, checked: 0, changed: 0 });
      const bpkResults = await runBpkChecksOutsideLock(candidates);
      const summary = await serialize(async () => {
        const data = await loadState();
        if (!data) return { checked: 0, changed: 0 };
        data.externalRegulations ||= [];
        data.documentRegulations ||= [];
        const resSummary = applyBpkCheckResults(data, bpkResults);
        if (resSummary.checked > 0) await saveState(data);
        return resSummary;
      });
      return json({ ok: true, ...summary });
    }
    if (!read) allowed(isSameOrigin(request, url));
    const body = read ? null : await readBody(request, method === 'PUT' ? CHUNK : JSON_LIMIT);
    const input = read ? {} : method === 'PUT' ? body : parseJson(body);
    const wantState = !read && request.headers.get('x-jdih-state') === '1';
    const serialized = await serialize(async () => {
      const data = await loadState() || await initialize();
      data.externalRegulations ||= [];
      data.documentRegulations ||= [];
      data.categories = sortCategories((data.categories || []).map((category, idx) => normalizeCategory(category, idx)));
      if (route === 'auth' && parts[0] === 'login' && method === 'POST') return login(request, data, input);
      const key = sessionKey(request);
      const session = Object.hasOwn(data.sessions, key) ? data.sessions[key] : null;
      if (route === 'auth' && parts[0] === 'logout' && method === 'POST') {
        if (session) {
          delete data.sessions[key];
          data.authDirty = true;
          await saveState(data);
        }
        return json({}, 200, { 'Set-Cookie': cookie(request) });
      }
      if (read && route === 'public' && parts[0] === 'state' && parts.length === 1) {
        return json(publicSnapshot(data));
      }
      const user = session && session.expires > now() && data.users.find((u) => u.id === session.userId &&
        u.is_active && session.credential === tokenHash(u.password_hash));
      if (!user && read && route === 'versions' && parts[1] === 'files' && parts[2]) {
        const version = data.versions.find((entry) => entry.id === parts[0]);
        const doc = version && data.documents.find((entry) => entry.id === version.document_id);
        if (doc && doc.status_aktif === 'AKTIF' && version.status === APPROVED) {
          return await versionFiles(data, null, version, doc, method, parts[2], input, request, url);
        }
      }
      requireThat(user, 401, 'Sesi berakhir. Silakan masuk kembali.');
      if (route === 'auth' && parts[0] === 'password' && method === 'POST') {
        validPassword(input.password);
        if (!user.must_change_password) {
          invalid(typeof input.current === 'string' && Buffer.byteLength(input.current) <= 72
            && await bcrypt.compare(input.current, user.password_hash), 'Password saat ini salah.');
        }
        invalid(!await bcrypt.compare(input.password, user.password_hash), 'Gunakan password baru yang berbeda.');
        user.password_hash = await bcrypt.hash(input.password, 12);
        user.must_change_password = false;
        for (const [id, entry] of Object.entries(data.sessions)) if (entry.userId === user.id) delete data.sessions[id];
        const token = newSession(data, user);
        await saveState(data);
        return json({ state: snapshot(data, user) }, 200, { 'Set-Cookie': cookie(request, token) });
      }
      allowed(route === 'state' || (route === 'auth' && parts[0] === 'ping') || !user.must_change_password);

      const idempotency = request.headers.get('idempotency-key');
      if (idempotency) invalid(/^[\w-]{1,128}$/.test(idempotency), 'Idempotency-Key tidak valid.');
      const operationId = !read && idempotency && (user.id + ':' + idempotency);
      const fingerprint = operationId && makeOperationFingerprint(method, url.pathname, body);
      const existing = operationId && data.operations[operationId];
      if (existing && existing.expires > now()) {
        conflict(existing.fingerprint === fingerprint, 'Idempotency-Key sudah dipakai untuk permintaan lain.');
        authorizeReplay(data, user, route, parts, input);
        return json(request.headers.get("x-jdih-state") === "1" ? { ...existing.result, state: snapshot(data, user) } : existing.result);
      }

      const result = await dispatch(data, user, method, route, parts, input, request, url);
      if (result instanceof Response || result?.__streamFile) return result;
      if (result?.__previewCheck) {
        const refresh = session.expires - now() < 29 * MINUTE;
        if (refresh) {
          session.expires = now() + 30 * MINUTE;
          data.authDirty = true;
          await saveState(data);
        }
        const rawToken = request.headers.get('cookie')?.match(/(?:^|;\s*)jdih_session=([a-f0-9]{64})(?:;|$)/)?.[1];
        return {
          __previewCheck: {
            ...result.__previewCheck,
            extraHeaders: refresh ? { 'Set-Cookie': cookie(request, rawToken) } : {},
          },
        };
      }
      if (result?.__bpkCandidates) {
        const candidates = result.__bpkCandidates;
        const buildResult = result.__buildResult || (() => ({}));
        const refresh = session.expires - now() < 29 * MINUTE;
        if (refresh) {
          session.expires = now() + 30 * MINUTE;
          data.authDirty = true;
        }
        await saveState(data);
        const rawToken = request.headers.get('cookie')?.match(/(?:^|;\s*)jdih_session=([a-f0-9]{64})(?:;|$)/)?.[1];
        return {
          __postLockBpkCheck: {
            candidates,
            buildResult,
            userId: user.id,
            operationId,
            fingerprint,
            actionLabel: method + ' ' + url.pathname,
            extraHeaders: refresh ? { 'Set-Cookie': cookie(request, rawToken) } : {},
          },
        };
      }
      const output = wantState ? { ...result, state: snapshot(data, user) } : result;
      if (operationId) {
        for (const [id, entry] of Object.entries(data.operations)) if (entry.expires <= now()) delete data.operations[id];
        const { temporaryPassword, ...replay } = result;
        data.operations[operationId] = { user_id: user.id, aksi: method + ' ' + url.pathname, fingerprint, result: replay, expires: now() + 24 * 60 * MINUTE };
      }
      const refresh = session.expires - now() < 29 * MINUTE;
      if (refresh) {
        session.expires = now() + 30 * MINUTE;
        data.authDirty = true;
      }
      if (!read || refresh) await saveState(data);
      const rawToken = request.headers.get('cookie')?.match(/(?:^|;\s*)jdih_session=([a-f0-9]{64})(?:;|$)/)?.[1];
      return json(output, 200, refresh ? { 'Set-Cookie': cookie(request, rawToken) } : {});
    });
    if (serialized?.__previewCheck) {
      const { normalizedItems, cachedByKey, toFetch, extraHeaders } = serialized.__previewCheck;
      const fetchedByKey = {};
      for (let i = 0; i < toFetch.length; i += 5) {
        const batch = toFetch.slice(i, i + 5);
        const settled = await Promise.all(
          batch.map(async (item) => ({ key: item.key, res: await checkRegulationOnBpk(item) }))
        );
        for (const { key, res } of settled) {
          if (res?.ok) fetchedByKey[key] = res;
        }
      }
      const matchedEntries = toFetch
        .map((item) => ({ item, fetched: fetchedByKey[item.key] }))
        .filter(({ fetched }) => fetched?.ok && fetched?.matched);
      if (matchedEntries.length > 0) {
        try {
          await serialize(async () => {
            const data = await loadState();
            if (!data) return;
            data.externalRegulations ||= [];
            let dirty = false;
            const nowTs = clock();
            for (const { item, fetched } of matchedEntries) {
              const reg = upsertRegulation(data, item);
              if (reg.is_manual_override) continue;
              reg.status = fetched.status;
              if (fetched.judul) reg.judul = fetched.judul;
              reg.replaced_by = fetched.replaced_by || '';
              reg.source_url = fetched.source_url || '';
              reg.checked_at = nowTs;
              dirty = true;
            }
            if (dirty) await saveState(data);
          });
        } catch {}
      }
      const items = normalizedItems.map((item) => {
        const cached = cachedByKey[item.key];
        if (cached) {
          return {
            key: item.key,
            jenis: item.jenis,
            nomor: item.nomor,
            tahun: item.tahun,
            kutipan: item.kutipan,
            status: cached.status,
            judul: cached.judul || '',
            replaced_by: cached.replaced_by || '',
            source_url: cached.source_url || '',
            checked_at: cached.checked_at || '',
            is_manual_override: Boolean(cached.is_manual_override),
          };
        }
        const fetched = fetchedByKey[item.key];
        return {
          key: item.key,
          jenis: item.jenis,
          nomor: item.nomor,
          tahun: item.tahun,
          kutipan: item.kutipan,
          status: fetched?.matched ? fetched.status : 'PERLU_CEK_MANUAL',
          judul: fetched?.judul || '',
          replaced_by: fetched?.replaced_by || '',
          source_url: fetched?.source_url || '',
          checked_at: fetched ? clock() : '',
          is_manual_override: false,
        };
      });
      return json({ items }, 200, extraHeaders);
    }
    if (serialized?.__postLockBpkCheck) {
      const { candidates, buildResult, userId, operationId, fingerprint, actionLabel, extraHeaders } = serialized.__postLockBpkCheck;
      const bpkResults = candidates.length ? await runBpkChecksOutsideLock(candidates) : [];
      const finalPayload = await serialize(async () => {
        const data = await loadState();
        if (!data) return buildResult({ checked: 0, changed: 0 });
        data.externalRegulations ||= [];
        data.documentRegulations ||= [];
        const summary = bpkResults.length ? applyBpkCheckResults(data, bpkResults) : { checked: 0, changed: 0 };
        const baseResult = buildResult(summary);
        if (operationId) {
          for (const [id, entry] of Object.entries(data.operations)) if (entry.expires <= now()) delete data.operations[id];
          data.operations[operationId] = { user_id: userId, aksi: actionLabel, fingerprint, result: baseResult, expires: now() + 24 * 60 * MINUTE };
        }
        if (summary.checked > 0 || operationId) await saveState(data);
        const currentUser = data.users.find((u) => u.id === userId);
        return wantState && currentUser ? { ...baseResult, state: snapshot(data, currentUser) } : baseResult;
      });
      return json(finalPayload, 200, extraHeaders);
    }
    if (serialized?.__streamFile) {
      const streamFile = serialized.__streamFile;
      return new Response(await fileStream(streamFile), {
        headers: {
          ...fileHeaders(streamFile.mime, streamFile.nama, serialized.download, streamFile.size),
          ...(serialized.etag ? { 'Cache-Control': 'private, no-cache', ETag: serialized.etag } : {}),
        },
      });
    }
    return serialized;
  } catch (error) {
    if (error.unavailable) return json({ error: error.message }, 503);
    if (error instanceof ApiError) {
      if (error.status === 403) console.warn('Akses API ditolak', method, route);
      return json({ error: error.message }, error.status);
    }
    console.error('JDIH', error.code || error.name, error.message);
    return json({ error: 'Permintaan gagal diproses. Coba lagi.' }, 500);
  }
}

