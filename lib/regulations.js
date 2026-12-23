export const REGULATION_TYPES = {
  UU: { code: 'UU', label: 'Undang-Undang', short: 'UU', bpkJenis: '8' },
  PERPPU: { code: 'PERPPU', label: 'Peraturan Pemerintah Pengganti Undang-Undang', short: 'Perppu', bpkJenis: '9' },
  PP: { code: 'PP', label: 'Peraturan Pemerintah', short: 'PP', bpkJenis: '10' },
  PERPRES: { code: 'PERPRES', label: 'Peraturan Presiden', short: 'Perpres', bpkJenis: '11' },
  PERMENKES: { code: 'PERMENKES', label: 'Peraturan Menteri Kesehatan', short: 'Permenkes', bpkJenis: '182' },
  KEPMENKES: { code: 'KEPMENKES', label: 'Keputusan Menteri Kesehatan', short: 'Kepmenkes', bpkJenis: '183' },
};

export const REGULATION_STATUSES = [
  'BERLAKU',
  'DIUBAH',
  'DICABUT',
  'TIDAK_BERLAKU',
  'PERLU_CEK_MANUAL',
  'BELUM_DICEK',
];

export function isRevokedStatus(status) {
  return status === 'DICABUT' || status === 'TIDAK_BERLAKU';
}

export function getRegulationStatusBadge(status) {
  switch (status) {
    case 'BERLAKU':
      return { label: 'Berlaku', tone: 'success' };
    case 'DIUBAH':
      return { label: 'Diubah', tone: 'warning' };
    case 'DICABUT':
      return { label: 'Dicabut', tone: 'danger' };
    case 'TIDAK_BERLAKU':
      return { label: 'Tidak Berlaku', tone: 'danger' };
    case 'PERLU_CEK_MANUAL':
      return { label: 'Perlu Cek Manual', tone: 'warning' };
    case 'BELUM_DICEK':
    default:
      return { label: 'Belum Dicek', tone: 'neutral' };
  }
}

export function normalizeRegulationNomor(raw) {
  let clean = String(raw || '')
    .trim()
    .replace(/\s+/g, '')
    .toUpperCase();
  if (!clean) return '';
  if (/^\d+$/.test(clean)) {
    clean = String(Number(clean));
  }
  return clean;
}

export function buildRegulationKey(jenis, nomor, tahun) {
  const code = String(jenis || '').trim().toUpperCase();
  const normNomor = normalizeRegulationNomor(nomor);
  const year = String(tahun || '').trim();
  if (!REGULATION_TYPES[code] || !normNomor || !/^\d{4}$/.test(year)) return '';
  return `${code}|${normNomor}|${year}`;
}

export function formatRegulationLabel(reg) {
  if (!reg) return '-';
  const info = REGULATION_TYPES[reg.jenis];
  const short = info ? info.short : reg.jenis || 'Regulasi';
  const nomor = reg.nomor || '-';
  const tahun = reg.tahun || '-';
  return `${short} No. ${nomor} Tahun ${tahun}`;
}

const CITATION_PATTERNS = [
  {
    jenis: 'PERPPU',
    regex: /\b(?:Peraturan\s+Pemerintah\s+Pengganti\s+Undang[- ]Undang|Perppu|Perpu)\s+(?:RI\s+)?(?:Nomor|No\.?)\s*:?\s*([A-Za-z0-9./-]+?)(?:\s*Tahun\s+(\d{4})|\s*\/\s*(\d{4}))\b/gi,
  },
  {
    jenis: 'UU',
    regex: /\b(?:Undang[- ]Undang|UU)\s+(?:RI\s+)?(?:Nomor|No\.?)\s*:?\s*([A-Za-z0-9./-]+?)(?:\s*Tahun\s+(\d{4})|\s*\/\s*(\d{4}))\b/gi,
  },
  {
    jenis: 'UU',
    regex: /\bUU\s+(\d{1,4})\s*\/\s*(\d{4})\b/gi,
    shorthand: true,
  },
  {
    jenis: 'PP',
    regex: /\b(?:Peraturan\s+Pemerintah(?!\s+Pengganti)|PP)\s+(?:RI\s+)?(?:Nomor|No\.?)\s*:?\s*([A-Za-z0-9./-]+?)(?:\s*Tahun\s+(\d{4})|\s*\/\s*(\d{4}))\b/gi,
  },
  {
    jenis: 'PP',
    regex: /\bPP\s+(\d{1,4})\s*\/\s*(\d{4})\b/gi,
    shorthand: true,
  },
  {
    jenis: 'PERPRES',
    regex: /\b(?:Peraturan\s+Presiden|Perpres)\s+(?:RI\s+)?(?:Nomor|No\.?)\s*:?\s*([A-Za-z0-9./-]+?)(?:\s*Tahun\s+(\d{4})|\s*\/\s*(\d{4}))\b/gi,
  },
  {
    jenis: 'PERPRES',
    regex: /\bPerpres\s+(\d{1,4})\s*\/\s*(\d{4})\b/gi,
    shorthand: true,
  },
  {
    jenis: 'PERMENKES',
    regex: /\b(?:Peraturan\s+Menteri\s+Kesehatan|Permenkes|PMK)\s+(?:RI\s+)?(?:Nomor|No\.?)\s*:?\s*([A-Za-z0-9./-]+)(?:\s+Tahun\s+(\d{4}))?/gi,
  },
  {
    jenis: 'PERMENKES',
    regex: /\b(?:Permenkes|PMK)\s+(\d{1,4})\s*\/\s*(\d{4})\b/gi,
    shorthand: true,
  },
  {
    jenis: 'KEPMENKES',
    regex: /\b(?:(?:Surat\s+)?Keputusan\s+Menteri\s+Kesehatan|Kepmenkes|KMK)\s+(?:RI\s+)?(?:Nomor|No\.?)\s*:?\s*([A-Za-z0-9./-]+)(?:\s+Tahun\s+(\d{4}))?/gi,
  },
  {
    jenis: 'KEPMENKES',
    regex: /\b(?:Kepmenkes|KMK)\s+(\d{1,4})\s*\/\s*(\d{4})\b/gi,
    shorthand: true,
  },
];

function extractYearFromNomor(nomor) {
  const m = String(nomor || '').match(/\/(\d{4})$/);
  return m ? m[1] : '';
}

function isValidYear(yearStr) {
  if (!/^\d{4}$/.test(yearStr || '')) return false;
  const y = Number(yearStr);
  return y >= 1945 && y <= 2100;
}

export function extractRegulationsFromText(text) {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  if (!raw) return [];

  const found = new Map();

  for (const pat of CITATION_PATTERNS) {
    pat.regex.lastIndex = 0;
    let match;
    while ((match = pat.regex.exec(raw)) !== null) {
      if (found.size >= 40) break;
      const full = match[0];
      let nomor = match[1] || '';
      let tahun = pat.shorthand ? (match[2] || '') : (match[2] || match[3] || '');

      // Handle cases like "Nomor 24/2022" where nomor captures "24/2022"
      if (!tahun && /^\d+\/\d{4}$/.test(nomor)) {
        const parts = nomor.split('/');
        nomor = parts[0];
        tahun = parts[1];
      }

      // Handle old Kemenkes slash numbers like "269/MENKES/PER/III/2008"
      if (!tahun) {
        tahun = extractYearFromNomor(nomor);
      }

      // Trim trailing punctuation from nomor
      nomor = normalizeRegulationNomor(nomor.replace(/[.,;:)]+$/, ''));
      if (!nomor || !isValidYear(tahun)) continue;

      const key = buildRegulationKey(pat.jenis, nomor, tahun);
      if (!key || found.has(key)) continue;

      const start = Math.max(0, match.index - 20);
      const end = Math.min(raw.length, match.index + full.length + 60);
      const kutipan = raw.slice(start, end).trim().slice(0, 180);

      found.set(key, {
        key,
        jenis: pat.jenis,
        nomor,
        tahun,
        kutipan,
      });
    }
  }

  return Array.from(found.values());
}

const REFERENCE_SECTION_CODES = [
  'MENGINGAT',
  'DASAR_KEBIJAKAN',
  'KEBIJAKAN_REFERENSI',
  'MENIMBANG',
  'KETENTUAN',
  'LATAR_BELAKANG',
  'PENDAHULUAN',
];

export function extractRegulationsFromSections(sections) {
  if (!sections || typeof sections !== 'object') return [];
  const parts = [];
  for (const code of REFERENCE_SECTION_CODES) {
    const val = sections[code];
    if (Array.isArray(val)) {
      parts.push(val.filter(Boolean).join('\n'));
    } else if (typeof val === 'string' && val.trim()) {
      parts.push(val);
    }
  }
  if (!parts.length) return [];
  return extractRegulationsFromText(parts.join('\n'));
}
