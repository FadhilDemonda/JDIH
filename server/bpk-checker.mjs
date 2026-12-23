import { REGULATION_TYPES, normalizeRegulationNomor } from '../lib/regulations.js';

const BPK_BASE = 'https://peraturan.bpk.go.id';
const KEMKES_BASE = 'https://jdih.kemkes.go.id';
const KEMKES_USER_AGENT = 'JDIH-RS-AnNisa/1.0 (internal compliance lookup)';
const KEMKES_PREFIX = {
  UU: ['undang-undang-nomor-', 'uu-nomor-'],
  PP: ['peraturan-pemerintah-nomor-', 'pp-nomor-'],
  PERPRES: ['peraturan-presiden-nomor-', 'perpres-nomor-'],
  PERMENKES: ['peraturan-menteri-kesehatan-nomor-'],
  KEPMENKES: ['keputusan-menteri-kesehatan-nomor-'],
};
const TYPE_KEYWORDS = {
  UU: [/\bUU\b/i, /Undang[- ]undang/i],
  PERPPU: [/\bPerpu\b/i, /\bPerppu\b/i, /Peraturan\s+Pemerintah\s+Pengganti/i],
  PP: [/\bPP\b/i, /Peraturan\s+Pemerintah(?!\s+Pengganti)/i],
  PERPRES: [/\bPerpres\b/i, /Peraturan\s+Presiden/i],
  PERMENKES: [/\bPermenkes\b/i, /Peraturan\s+Menteri\s+Kesehatan/i],
  KEPMENKES: [/\bKepmenkes\b/i, /Keputusan\s+Menteri\s+Kesehatan/i],
};

function stripTags(html) {
  return String(html || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesExpectedRegulation(text, reg) {
  const clean = String(text || '');
  const typePatterns = TYPE_KEYWORDS[reg.jenis];
  if (!typePatterns || !typePatterns.some((re) => re.test(clean))) return false;

  const yearRe = new RegExp(`(?:Tahun|\\/)\\s*${escapeRegExp(String(reg.tahun))}\\b`, 'i');
  if (!yearRe.test(clean)) return false;

  const normNomor = normalizeRegulationNomor(reg.nomor);
  const nomorPatterns = [normNomor];
  if (/^\d+$/.test(normNomor) && normNomor.length < 2) {
    nomorPatterns.push(normNomor.padStart(2, '0'));
  }
  return nomorPatterns.some((candidate) => {
    const re = new RegExp(`(?:No\\.?|Nomor)\\s*${escapeRegExp(candidate)}(?![A-Za-z0-9/])`, 'i');
    return re.test(clean);
  });
}

function extractRelationText(html, labelRe) {
  const idx = html.search(labelRe);
  if (idx === -1) return '';
  const slice = html.slice(idx).replace(labelRe, '');
  const endIdx = slice.search(/(?:Dicabut\s+dengan|Diubah\s+dengan|Mencabut|Mengubah|Uji\s+Materi|Status\s+Peraturan|Lampiran|<\/ol|<\/section|<\/table)/i);
  const chunk = endIdx === -1 ? slice.slice(0, 800) : slice.slice(0, Math.min(endIdx, 800));
  return stripTags(chunk).replace(/^:\s*/, '').slice(0, 240);
}

function parseDetailHtml(html, detailUrl, reg) {
  const title = stripTags(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '');
  const metaDesc = stripTags(
    html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i)?.[1]
    || html.match(/<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["']/i)?.[1]
    || ''
  );

  const combinedIdentity = `${title} ${metaDesc}`;
  if (!matchesExpectedRegulation(combinedIdentity, reg)) {
    return null;
  }

  const judul = title.replace(/\s*-\s*JDIH\s+BPK.*$/i, '').trim() || metaDesc.split('. Status:')[0].trim();

  const dicabutText = extractRelationText(html, /Dicabut\s+dengan\s*:?/i);
  const diubahText = extractRelationText(html, /Diubah\s+dengan\s*:?/i);

  let status = 'PERLU_CEK_MANUAL';
  let replacedBy = '';

  const isPartialRevoke = /dicabut\s+sebagian/i.test(html) || /sebagian/i.test(dicabutText);

  if (/Status\s*:\s*Tidak\s+Berlaku/i.test(metaDesc) || (dicabutText && !isPartialRevoke)) {
    status = 'DICABUT';
    replacedBy = dicabutText;
  } else if (diubahText || isPartialRevoke) {
    status = 'DIUBAH';
    replacedBy = diubahText || dicabutText;
  } else if (/Status\s*:\s*Berlaku/i.test(metaDesc)) {
    status = 'BERLAKU';
  }

  return {
    ok: true,
    matched: true,
    status,
    judul,
    replaced_by: replacedBy,
    source_url: detailUrl,
  };
}

function buildKemkesCandidateSlugs(reg) {
  const prefixes = KEMKES_PREFIX[reg?.jenis];
  if (!prefixes?.length || !reg?.nomor || !reg?.tahun) return [];
  const normNomor = normalizeRegulationNomor(reg.nomor);
  const tahun = String(reg.tahun).trim();
  const slugs = [];

  for (const prefix of prefixes) {
    if (/^\d+$/.test(normNomor)) {
      slugs.push(`${prefix}${normNomor}-tahun-${tahun}`);
      if (normNomor.length === 1) {
        slugs.push(`${prefix}0${normNomor}-tahun-${tahun}`);
      }
    } else {
      const compact = normNomor.toLowerCase().replace(/[^a-z0-9]+/g, '');
      if (compact) {
        slugs.push(`${prefix}${compact}`);
        if (!compact.endsWith(tahun)) {
          slugs.push(`${prefix}${compact}-tahun-${tahun}`);
        }
      }
      const hyphenated = normNomor.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      if (hyphenated && hyphenated !== compact) {
        slugs.push(`${prefix}${hyphenated}`);
      }
    }
  }

  return Array.from(new Set(slugs)).slice(0, 4);
}

function extractKemkesRelation(html, labelPattern) {
  const re = new RegExp(`<p>\\s*${labelPattern}\\s*:?\\s*<\\/p>\\s*<p>([\\s\\S]*?)<\\/p>`, 'i');
  const match = html.match(re);
  if (!match) return '';
  return stripTags(match[1]).slice(0, 240);
}

function parseKemkesDetailHtml(html, detailUrl, reg) {
  const h1 = stripTags(html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] || '');
  const rows = {};
  for (const rowMatch of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [];
    for (const tdMatch of rowMatch[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)) {
      cells.push(stripTags(tdMatch[1]));
      if (cells.length === 2) break;
    }
    if (cells.length === 2 && cells[0]) {
      rows[cells[0].toLowerCase()] = cells[1];
    }
  }

  const combinedIdentity = [
    h1,
    rows.judul,
    rows['no. peraturan'],
    rows['singkatan/jenis/bentuk peraturan'],
  ].filter(Boolean).join(' ');

  if (!matchesExpectedRegulation(combinedIdentity, reg)) {
    return null;
  }

  const judul = rows.judul || h1;
  const dicabutText = extractKemkesRelation(html, 'Dicabut(?:\\s+sebagian)?');
  const diubahText = extractKemkesRelation(html, 'Diubah(?:\\s+sebagian)?');
  const statusCell = String(rows.status || '').trim();
  const isPartialRevoke = /dicabut\s+sebagian/i.test(statusCell) || /sebagian/i.test(dicabutText);

  let status = 'PERLU_CEK_MANUAL';
  let replacedBy = '';

  if ((/tidak\s+berlaku|dicabut/i.test(statusCell) && !isPartialRevoke) || (dicabutText && !isPartialRevoke)) {
    status = 'DICABUT';
    replacedBy = dicabutText;
  } else if (/diubah/i.test(statusCell) || diubahText || isPartialRevoke) {
    status = 'DIUBAH';
    replacedBy = diubahText || dicabutText;
  } else if (/^berlaku$/i.test(statusCell)) {
    status = 'BERLAKU';
  }

  return {
    ok: true,
    matched: true,
    status,
    judul,
    replaced_by: replacedBy,
    source_url: detailUrl,
  };
}

export async function checkRegulationOnKemkes(reg, { fetchImpl = fetch } = {}) {
  const slugs = buildKemkesCandidateSlugs(reg);
  if (!slugs.length) {
    return { ok: true, matched: false, status: 'PERLU_CEK_MANUAL', judul: '', replaced_by: '', source_url: '' };
  }

  let hadError = false;
  let lastError = '';

  for (const slug of slugs) {
    const detailUrl = `${KEMKES_BASE}/documents/${slug}`;
    try {
      const res = await fetchImpl(detailUrl, {
        headers: { 'User-Agent': KEMKES_USER_AGENT },
        signal: AbortSignal.timeout(7000),
      });
      if (res.status === 404) continue;
      if (!res.ok) {
        hadError = true;
        lastError = `JDIH Kemenkes HTTP ${res.status}`;
        continue;
      }
      const html = await res.text();
      const parsed = parseKemkesDetailHtml(html, detailUrl, reg);
      if (parsed) return parsed;
    } catch (err) {
      hadError = true;
      lastError = err?.message || 'Gagal menghubungi jdih.kemkes.go.id';
    }
  }

  if (hadError) {
    return { ok: false, error: lastError };
  }

  return {
    ok: true,
    matched: false,
    status: 'PERLU_CEK_MANUAL',
    judul: '',
    replaced_by: '',
    source_url: '',
  };
}

export async function checkRegulationOnBpk(reg, { fetchImpl = fetch } = {}) {
  const typeInfo = REGULATION_TYPES[reg?.jenis];
  if (!typeInfo || !reg?.nomor || !reg?.tahun) {
    return { ok: true, matched: false, status: 'PERLU_CEK_MANUAL', judul: '', replaced_by: '', source_url: '' };
  }

  const params = new URLSearchParams({
    nomor: String(reg.nomor),
    tahun: String(reg.tahun),
    jenis: typeInfo.bpkJenis,
  });
  const searchUrl = `${BPK_BASE}/Search?${params.toString()}`;

  let bpkResult;
  try {
    const searchRes = await fetchImpl(searchUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(5500),
    });
    if (!searchRes.ok) {
      bpkResult = { ok: false, error: `BPK HTTP ${searchRes.status}` };
    } else {
      const searchHtml = await searchRes.text();
      const candidates = Array.from(
        new Set([...searchHtml.matchAll(/href="(\/Details\/\d+\/[^"#?]+)"/gi)].map((m) => m[1]))
      ).slice(0, 5);

      for (const relPath of candidates) {
        const detailUrl = `${BPK_BASE}${relPath}`;
        const detailRes = await fetchImpl(detailUrl, {
          headers: { 'User-Agent': 'Mozilla/5.0' },
          signal: AbortSignal.timeout(5500),
        });
        if (!detailRes.ok) continue;
        const detailHtml = await detailRes.text();
        const parsed = parseDetailHtml(detailHtml, detailUrl, reg);
        if (parsed) return parsed;
      }

      bpkResult = {
        ok: true,
        matched: false,
        status: 'PERLU_CEK_MANUAL',
        judul: '',
        replaced_by: '',
        source_url: '',
      };
    }
  } catch (err) {
    bpkResult = { ok: false, error: err?.message || 'Gagal menghubungi peraturan.bpk.go.id' };
  }

  if (KEMKES_PREFIX[reg.jenis]) {
    const kemkesRes = await checkRegulationOnKemkes(reg, { fetchImpl });
    if (kemkesRes.ok && kemkesRes.matched) {
      return kemkesRes;
    }
  }

  return bpkResult;
}
