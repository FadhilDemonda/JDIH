import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function sanitizeWinAnsi(text) {
  return String(text || '')
    .replace(/[\u2018\u2019\u201A]/g, "'")
    .replace(/[\u201C\u201D\u201E]/g, '"')
    .replace(/[\u2013\u2014\u2212]/g, '-')
    .replace(/\u2022/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\u00A0/g, ' ')
    .replace(/[^\x09\x0A\x0D\x20-\x7E\xA0-\xFF]/g, ' ');
}

function makeId(prefix = 'blk') {
  return `${prefix}-${Math.random().toString(36).slice(2, 9)}`;
}

function rgb255ToHex(r, g, b) {
  const clamp = (n) => Math.max(0, Math.min(255, Math.round(n)));
  return (
    '#' +
    [clamp(r), clamp(g), clamp(b)]
      .map((v) => v.toString(16).padStart(2, '0'))
      .join('')
  );
}

function hexToRgb01(colorStr, fallback = { r: 0.06, g: 0.07, b: 0.09 }) {
  if (!colorStr || typeof colorStr !== 'string') return fallback;
  const s = colorStr.trim();
  const hex6 = s.match(/^#([0-9a-f]{6})$/i);
  if (hex6) {
    const n = parseInt(hex6[1], 16);
    return {
      r: ((n >> 16) & 255) / 255,
      g: ((n >> 8) & 255) / 255,
      b: (n & 255) / 255,
    };
  }
  const hex3 = s.match(/^#([0-9a-f]{3})$/i);
  if (hex3) {
    const [r, g, b] = hex3[1].split('').map((c) => parseInt(c + c, 16) / 255);
    return { r, g, b };
  }
  const rgbMatch = s.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (rgbMatch) {
    return {
      r: Math.max(0, Math.min(255, Number(rgbMatch[1]))) / 255,
      g: Math.max(0, Math.min(255, Number(rgbMatch[2]))) / 255,
      b: Math.max(0, Math.min(255, Number(rgbMatch[3]))) / 255,
    };
  }
  return fallback;
}

function detectPdfFontFamily(fontName, fontFamily) {
  const combined = `${fontName || ''} ${fontFamily || ''}`.toLowerCase();
  if (/courier|mono|consolas|menlo|fixed/.test(combined)) return 'Courier';
  if (/calibri|cambria\s*math|candara|corbel/.test(combined)) return 'Calibri';
  if (/tahoma|verdana|segoe/.test(combined)) return 'Tahoma';
  if (/helvetica|arial|sans|roboto|inter|dejavu\s*sans/.test(combined)) {
    return 'Helvetica';
  }
  return 'Times';
}

export function resolveCssFontFamily(family) {
  switch (family) {
    case 'Calibri':
      return 'Calibri, Arial, Helvetica, sans-serif';
    case 'Tahoma':
      return 'Tahoma, Verdana, Arial, sans-serif';
    case 'Helvetica':
      return 'Arial, Helvetica, sans-serif';
    case 'Courier':
      return '"Courier New", Courier, monospace';
    case 'Times':
    default:
      return '"Times New Roman", Times, serif';
  }
}

export function resolvePdfStandardFamily(family) {
  if (family === 'Calibri' || family === 'Tahoma' || family === 'Helvetica') return 'Helvetica';
  if (family === 'Courier') return 'Courier';
  return 'Times';
}

export function formatListMarker(idx, listStyle = 'decimal') {
  if (listStyle === 'alpha' || listStyle === 'ALPHA') {
    let n = idx + 1;
    let label = '';
    while (n > 0) {
      const rem = (n - 1) % 26;
      label = String.fromCharCode((listStyle === 'ALPHA' ? 65 : 97) + rem) + label;
      n = Math.floor((n - 1) / 26);
    }
    return `${label}.`;
  }
  return `${idx + 1}.`;
}

const LIST_MARKER_RE = /^(\d{1,3}|[a-zA-Z])\.\s+(.+)$/;
const LIST_PREFIX_ONLY_RE = /^(?:\d{1,3}|[a-zA-Z])\.$/;
const LIST_PREFIX_STRIP_RE = /^\s*(?:\d{1,3}|[a-zA-Z])\.\s+/;

function parseListMarker(markerStr) {
  if (/^\d{1,3}$/.test(markerStr)) {
    return { listStyle: 'decimal', isFirst: Number(markerStr) === 1, num: Number(markerStr) };
  }
  if (/^[a-z]$/.test(markerStr)) {
    return { listStyle: 'alpha', isFirst: markerStr === 'a', num: markerStr.charCodeAt(0) - 96 };
  }
  if (/^[A-Z]$/.test(markerStr)) {
    return { listStyle: 'ALPHA', isFirst: markerStr === 'A', num: markerStr.charCodeAt(0) - 64 };
  }
  return null;
}

function buildLineHtml(items, stripNumberPrefix = false) {
  if (!Array.isArray(items) || items.length === 0) return '';
  const sorted = [...items].sort((a, b) => a.x - b.x);
  const runs = [];
  let prevEnd = null;

  for (const it of sorted) {
    let chunk = '';
    if (prevEnd !== null && it.x - prevEnd > 3 && !it.str.startsWith(' ')) {
      const lastRun = runs[runs.length - 1];
      if (!lastRun || !lastRun.text.endsWith(' ')) {
        chunk += ' ';
      }
    }
    chunk += it.str;
    prevEnd = it.x + (it.width || 0);
    if (!chunk) continue;

    const bold = Boolean(it.bold);
    const italic = Boolean(it.italic);
    const prev = runs[runs.length - 1];
    if (prev && prev.bold === bold && prev.italic === italic) {
      prev.text += chunk;
    } else {
      runs.push({ text: chunk, bold, italic });
    }
  }

  let normalized = runs.map((r) => ({
    ...r,
    text: r.text.replace(/[ \t]+/g, ' '),
  }));

  if (stripNumberPrefix) {
    let fullText = normalized.map((r) => r.text).join('');
    const leadingMatch = fullText.match(LIST_PREFIX_STRIP_RE);
    if (leadingMatch) {
      let toStrip = leadingMatch[0].length;
      normalized = normalized
        .map((r) => {
          if (toStrip <= 0) return r;
          if (r.text.length <= toStrip) {
            toStrip -= r.text.length;
            return { ...r, text: '' };
          }
          const rest = r.text.slice(toStrip);
          toStrip = 0;
          return { ...r, text: rest };
        })
        .filter((r) => r.text.length > 0);
    }
  }

  // Trim leading whitespace on first run and trailing whitespace on last run
  if (normalized.length > 0) {
    normalized[0].text = normalized[0].text.replace(/^\s+/, '');
    normalized[normalized.length - 1].text = normalized[normalized.length - 1].text.replace(/\s+$/, '');
  }

  return normalized
    .filter((r) => r.text.length > 0)
    .map((r) => {
      let out = escapeHtml(r.text);
      if (r.italic) out = `<i>${out}</i>`;
      if (r.bold) out = `<b>${out}</b>`;
      return out;
    })
    .join('');
}

function medianOf(arr) {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function sampleBlockColorsFromCanvas(canvas, pageWidth, pageHeight, box) {
  const fallback = { bgColor: '#ffffff', textColor: '#111827' };
  if (!canvas || !pageWidth || !pageHeight || !box || canvas.width <= 0 || canvas.height <= 0) {
    return fallback;
  }
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) return fallback;

    const scaleX = canvas.width / pageWidth;
    const scaleY = canvas.height / pageHeight;
    const px = Math.max(0, Math.floor(box.x * scaleX));
    const py = Math.max(0, Math.floor((pageHeight - box.yTop) * scaleY));
    const pw = Math.max(2, Math.min(canvas.width - px, Math.ceil(box.width * scaleX)));
    const ph = Math.max(2, Math.min(canvas.height - py, Math.ceil((box.yTop - box.yBottom) * scaleY)));

    const pad = 2;
    const rx = Math.max(0, px - pad);
    const ry = Math.max(0, py - pad);
    const rw = Math.min(canvas.width - rx, pw + pad * 2);
    const rh = Math.min(canvas.height - ry, ph + pad * 2);
    if (rw <= 0 || rh <= 0) return fallback;

    const imgData = ctx.getImageData(rx, ry, rw, rh).data;
    const stride = Math.max(1, Math.floor(Math.sqrt((rw * rh) / 2200)));
    const allLums = [];
    const lightR = [];
    const lightG = [];
    const lightB = [];
    const darkR = [];
    const darkG = [];
    const darkB = [];

    for (let y = 0; y < rh; y += stride) {
      for (let x = 0; x < rw; x += stride) {
        const idx = (y * rw + x) * 4;
        if (imgData[idx + 3] < 20) continue;
        const r = imgData[idx];
        const g = imgData[idx + 1];
        const b = imgData[idx + 2];
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        allLums.push(lum);
        if (lum >= 150) {
          lightR.push(r);
          lightG.push(g);
          lightB.push(b);
        } else if (lum < 125) {
          darkR.push(r);
          darkG.push(g);
          darkB.push(b);
        }
      }
    }

    const darkRatio = allLums.length ? darkR.length / allLums.length : 0;
    const bgIsDark = allLums.length > 0 && medianOf(allLums) < 115 && darkRatio >= 0.6;

    if (bgIsDark) {
      const bgR = darkR.length ? medianOf(darkR) : 20;
      const bgG = darkG.length ? medianOf(darkG) : 20;
      const bgB = darkB.length ? medianOf(darkB) : 20;
      const bgLum = 0.299 * bgR + 0.587 * bgG + 0.114 * bgB;
      const bgColor = rgb255ToHex(bgR, bgG, bgB);

      const lightInk = [];
      for (let y = pad; y < rh - pad; y += stride) {
        for (let x = pad; x < rw - pad; x += stride) {
          const idx = (y * rw + x) * 4;
          if (imgData[idx + 3] < 20) continue;
          const r = imgData[idx];
          const g = imgData[idx + 1];
          const b = imgData[idx + 2];
          const lum = 0.299 * r + 0.587 * g + 0.114 * b;
          if (lum > bgLum + 60) {
            lightInk.push({ r, g, b, lum });
          }
        }
      }

      let textColor = '#ffffff';
      if (lightInk.length >= 3) {
        lightInk.sort((a, b) => b.lum - a.lum);
        const top = lightInk.slice(0, Math.max(1, Math.ceil(lightInk.length * 0.15)));
        textColor = rgb255ToHex(
          medianOf(top.map((p) => p.r)),
          medianOf(top.map((p) => p.g)),
          medianOf(top.map((p) => p.b))
        );
      }
      return { bgColor, textColor };
    }

    const bgR = lightR.length ? medianOf(lightR) : 255;
    const bgG = lightG.length ? medianOf(lightG) : 255;
    const bgB = lightB.length ? medianOf(lightB) : 255;
    const bgLum = 0.299 * bgR + 0.587 * bgG + 0.114 * bgB;
    const bgColor = rgb255ToHex(bgR, bgG, bgB);

    const inkPixels = [];
    const darkThreshold = Math.min(135, bgLum - 80);
    for (let y = pad; y < rh - pad; y += stride) {
      for (let x = pad; x < rw - pad; x += stride) {
        const idx = (y * rw + x) * 4;
        if (imgData[idx + 3] < 20) continue;
        const r = imgData[idx];
        const g = imgData[idx + 1];
        const b = imgData[idx + 2];
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const chroma = Math.max(r, g, b) - Math.min(r, g, b);
        const dist = Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB);
        if (lum <= darkThreshold || (chroma >= 65 && dist >= 70)) {
          inkPixels.push({ r, g, b, score: (255 - lum) + chroma * 1.2 });
        }
      }
    }

    let textColor = '#111827';
    if (inkPixels.length >= 3) {
      inkPixels.sort((a, b) => b.score - a.score);
      const top = inkPixels.slice(0, Math.max(1, Math.ceil(inkPixels.length * 0.12)));
      const ir = medianOf(top.map((p) => p.r));
      const ig = medianOf(top.map((p) => p.g));
      const ib = medianOf(top.map((p) => p.b));
      const inkChroma = Math.max(ir, ig, ib) - Math.min(ir, ig, ib);
      const inkLum = 0.299 * ir + 0.587 * ig + 0.114 * ib;
      textColor = (inkChroma < 28 && inkLum < 120) ? '#111827' : rgb255ToHex(ir, ig, ib);
    }

    return { bgColor, textColor };
  } catch {
    return fallback;
  }
}

export function extractCleanBackgroundPatch(canvas, pageWidth, pageHeight, box) {
  if (typeof document === 'undefined' || !canvas || !pageWidth || !pageHeight || !box || canvas.width <= 0 || canvas.height <= 0) {
    return null;
  }
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    const scaleX = canvas.width / pageWidth;
    const scaleY = canvas.height / pageHeight;
    const rx = Math.max(0, Math.floor(box.x * scaleX));
    const ry = Math.max(0, Math.floor((pageHeight - box.yTop) * scaleY));
    const rw = Math.max(2, Math.min(canvas.width - rx, Math.ceil(box.width * scaleX)));
    const rh = Math.max(2, Math.min(canvas.height - ry, Math.ceil((box.yTop - box.yBottom) * scaleY)));
    if (rw <= 0 || rh <= 0 || rw * rh > 1200000) return null;

    const src = ctx.getImageData(rx, ry, rw, rh);
    const data = new Uint8ClampedArray(src.data);

    // Median border color as reference background luminance
    const borderR = [];
    const borderG = [];
    const borderB = [];
    for (let y = 0; y < rh; y += 1) {
      for (let x = 0; x < rw; x += 1) {
        if (y > 1 && y < rh - 2 && x > 1 && x < rw - 2) continue;
        const i = (y * rw + x) * 4;
        borderR.push(data[i]);
        borderG.push(data[i + 1]);
        borderB.push(data[i + 2]);
      }
    }
    const bgR = borderR.length ? medianOf(borderR) : 255;
    const bgG = borderG.length ? medianOf(borderG) : 255;
    const bgB = borderB.length ? medianOf(borderB) : 255;
    const bgLum = 0.299 * bgR + 0.587 * bgG + 0.114 * bgB;

    const total = rw * rh;
    const rawInk = new Uint8Array(total);
    for (let p = 0; p < total; p += 1) {
      const i = p * 4;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const chroma = Math.abs(r - g) + Math.abs(g - b) + Math.abs(r - b);
      const dist = Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB);
      if (bgLum >= 120) {
        // Light background (white or light-grey watermark): mark dark text or saturated colored ink
        if (lum < bgLum - 65 || (chroma > 75 && dist > 65)) {
          rawInk[p] = 1;
        }
      } else if (lum > bgLum + 55) {
        rawInk[p] = 1;
      }
    }

    // Protect continuous horizontal/vertical table border lines from being erased
    const isProtectedBorder = new Uint8Array(total);
    for (let y = 0; y < rh; y += 1) {
      let darkCount = 0;
      for (let x = 0; x < rw; x += 1) if (rawInk[y * rw + x]) darkCount += 1;
      if (darkCount / rw >= 0.9) {
        for (let x = 0; x < rw; x += 1) {
          rawInk[y * rw + x] = 0;
          isProtectedBorder[y * rw + x] = 1;
        }
      }
    }
    for (let x = 0; x < rw; x += 1) {
      let darkCount = 0;
      for (let y = 0; y < rh; y += 1) if (rawInk[y * rw + x]) darkCount += 1;
      if (darkCount / rh >= 0.9) {
        for (let y = 0; y < rh; y += 1) {
          rawInk[y * rw + x] = 0;
          isProtectedBorder[y * rw + x] = 1;
        }
      }
    }

    // Dilate ink mask by 1px to remove anti-aliased glyph fringes (never overwriting protected borders)
    const mask = new Uint8Array(total);
    for (let y = 0; y < rh; y += 1) {
      const y0 = Math.max(0, y - 1);
      const y1 = Math.min(rh - 1, y + 1);
      for (let x = 0; x < rw; x += 1) {
        if (!rawInk[y * rw + x]) continue;
        const x0 = Math.max(0, x - 1);
        const x1 = Math.min(rw - 1, x + 1);
        for (let ny = y0; ny <= y1; ny += 1) {
          for (let nx = x0; nx <= x1; nx += 1) {
            if (!isProtectedBorder[ny * rw + nx]) {
              mask[ny * rw + nx] = 1;
            }
          }
        }
      }
    }

    // Inward diffusion from known background pixels (preserves watermarks & gradients)
    let remaining = 0;
    for (let p = 0; p < total; p += 1) if (mask[p]) remaining += 1;

    for (let pass = 0; pass < 18 && remaining > 0; pass += 1) {
      const nextMask = new Uint8Array(mask);
      let filledThisPass = 0;
      for (let y = 0; y < rh; y += 1) {
        for (let x = 0; x < rw; x += 1) {
          const p = y * rw + x;
          if (!mask[p]) continue;
          let sr = 0;
          let sg = 0;
          let sb = 0;
          let cnt = 0;
          for (let dy = -1; dy <= 1; dy += 1) {
            const ny = y + dy;
            if (ny < 0 || ny >= rh) continue;
            for (let dx = -1; dx <= 1; dx += 1) {
              const nx = x + dx;
              if (nx < 0 || nx >= rw || (dx === 0 && dy === 0)) continue;
              const np = ny * rw + nx;
              if (mask[np]) continue;
              const ni = np * 4;
              sr += data[ni];
              sg += data[ni + 1];
              sb += data[ni + 2];
              cnt += 1;
            }
          }
          if (cnt > 0) {
            const i = p * 4;
            data[i] = Math.round(sr / cnt);
            data[i + 1] = Math.round(sg / cnt);
            data[i + 2] = Math.round(sb / cnt);
            data[i + 3] = 255;
            nextMask[p] = 0;
            filledThisPass += 1;
          }
        }
      }
      mask.set(nextMask);
      remaining -= filledThisPass;
      if (filledThisPass === 0) break;
    }

    if (remaining > 0) {
      for (let p = 0; p < total; p += 1) {
        if (!mask[p]) continue;
        const i = p * 4;
        data[i] = bgR;
        data[i + 1] = bgG;
        data[i + 2] = bgB;
        data[i + 3] = 255;
      }
    }

    // If background is uniform/plain (no watermark/gradient), return null so PDF export uses crisp 0-byte vector fill
    const checkStride = Math.max(1, Math.floor(Math.sqrt(total / 1500)));
    let checked = 0;
    let uniformCount = 0;
    for (let y = 0; y < rh; y += checkStride) {
      for (let x = 0; x < rw; x += checkStride) {
        const i = (y * rw + x) * 4;
        const dist = Math.abs(data[i] - bgR) + Math.abs(data[i + 1] - bgG) + Math.abs(data[i + 2] - bgB);
        checked += 1;
        if (dist <= 14) uniformCount += 1;
      }
    }
    if (checked > 0 && uniformCount / checked >= 0.985) {
      return null;
    }

    const outCanvas = document.createElement('canvas');
    outCanvas.width = rw;
    outCanvas.height = rh;
    const outCtx = outCanvas.getContext('2d');
    if (!outCtx) return null;
    outCtx.putImageData(new ImageData(data, rw, rh), 0, 0);

    const maxW = Math.max(16, Math.ceil(box.width * 1.5));
    const maxH = Math.max(12, Math.ceil((box.yTop - box.yBottom) * 1.5));
    if (rw > maxW || rh > maxH) {
      const scaled = document.createElement('canvas');
      scaled.width = Math.min(rw, maxW);
      scaled.height = Math.min(rh, maxH);
      const sCtx = scaled.getContext('2d');
      if (sCtx) {
        sCtx.drawImage(outCanvas, 0, 0, scaled.width, scaled.height);
        return scaled.toDataURL('image/jpeg', 0.82);
      }
    }
    return outCanvas.toDataURL('image/jpeg', 0.82);
  } catch {
    return null;
  }
}

export function createAreaBlockFromSelection(pageModel, box, sampledColors, bgPatchDataUrl = null) {
  const rawItems = pageModel?.rawItems || [];
  const inside = rawItems.filter((it) => {
    const itLeft = it.x;
    const itRight = it.x + Math.max(4, it.width || 0);
    const itBottom = it.y - (it.fontSize || 11) * 0.2;
    const itTop = it.y + (it.fontSize || 11) * 0.85;
    const overlapX = Math.min(itRight, box.x + box.width) - Math.max(itLeft, box.x);
    const overlapY = Math.min(itTop, box.yTop) - Math.max(itBottom, box.yBottom);
    const minItemH = Math.max(2, itTop - itBottom);
    return overlapX > 2 && overlapY >= minItemH * 0.35;
  });

  const rawGroups = [];
  for (const it of inside) {
    let group = rawGroups.find((g) => Math.abs(g.y - it.y) <= 3.5);
    if (!group) {
      group = { y: it.y, items: [] };
      rawGroups.push(group);
    }
    group.items.push(it);
  }
  rawGroups.sort((a, b) => b.y - a.y);

  let totalLen = 0;
  let sizeSum = 0;
  let boldLen = 0;
  let italicLen = 0;
  const familyWeights = { Times: 0, Helvetica: 0, Calibri: 0, Tahoma: 0, Courier: 0 };
  for (const it of inside) {
    const len = (it.str || '').trim().length;
    if (len > 0) {
      totalLen += len;
      sizeSum += (it.fontSize || 11) * len;
      if (it.bold) boldLen += len;
      if (it.italic) italicLen += len;
      const fam = it.fontFamily || 'Times';
      familyWeights[fam] = (familyWeights[fam] || 0) + len;
    }
  }

  const fontSize = totalLen > 0
    ? Math.max(6.5, Math.min(28, Math.round((sizeSum / totalLen) * 100) / 100))
    : 11;

  const blockBold = totalLen > 0 && boldLen / totalLen >= 0.7;
  const blockItalic = totalLen > 0 && italicLen / totalLen >= 0.7;

  const groupMetrics = rawGroups.map((g) => {
    const sorted = [...g.items].sort((a, b) => a.x - b.x);
    const minX = sorted[0]?.x ?? box.x;
    const maxX = sorted.reduce((m, it) => Math.max(m, it.x + (it.width || 0)), minX);
    const hasWideSpace = sorted.some((it) => it.str === ' ' && (it.width || 0) > fontSize * 0.38);
    const lineHtml = buildLineHtml(
      sorted.map((it) => ({
        ...it,
        bold: blockBold ? false : it.bold,
        italic: blockItalic ? false : it.italic,
      })),
      false
    );
    return { y: g.y, minX, maxX, hasWideSpace, lineHtml };
  }).filter((g) => Boolean(g.lineHtml));

  const areaLineDeltas = [];
  for (let i = 1; i < groupMetrics.length; i += 1) {
    const d = groupMetrics[i - 1].y - groupMetrics[i].y;
    if (d > 4 && d < 60) areaLineDeltas.push(d);
  }

  const lineHeight = areaLineDeltas.length
    ? Math.max(fontSize * 1.05, Math.min(fontSize * 2.4, Math.round(medianOf(areaLineDeltas) * 100) / 100))
    : Math.round(fontSize * 1.28 * 100) / 100;

  let fontFamily = 'Times';
  let bestWeight = -1;
  for (const fam of ['Times', 'Calibri', 'Tahoma', 'Helvetica', 'Courier']) {
    if ((familyWeights[fam] || 0) > bestWeight) {
      bestWeight = familyWeights[fam] || 0;
      fontFamily = fam;
    }
  }

  const blockMaxRight = groupMetrics.length ? Math.max(...groupMetrics.map((g) => g.maxX)) : box.x + box.width;
  const blockMinLeft = groupMetrics.length ? Math.min(...groupMetrics.map((g) => g.minX)) : box.x;
  const flushRightLines = groupMetrics.filter(
    (g, idx) => idx < groupMetrics.length - 1 && (blockMaxRight - g.maxX <= 5 || g.hasWideSpace) && (g.maxX - g.minX) > 100
  );
  const looksJustified = groupMetrics.length >= 2 && flushRightLines.length >= 1;

  // Join wrapped lines within a justified paragraph using space, keep manual breaks for standalone lines
  let finalHtml = '';
  if (groupMetrics.length === 0) {
    finalHtml = 'Teks area baru';
  } else {
    finalHtml = groupMetrics[0].lineHtml;
    for (let i = 1; i < groupMetrics.length; i += 1) {
      const prev = groupMetrics[i - 1];
      const cur = groupMetrics[i];
      const gapY = prev.y - cur.y;
      const sameLeft = Math.abs(cur.minX - blockMinLeft) <= 6 && Math.abs(prev.minX - blockMinLeft) <= 6;
      const prevReachedRight = blockMaxRight - prev.maxX <= 18;
      if (looksJustified && sameLeft && prevReachedRight && gapY <= lineHeight * 1.25) {
        finalHtml += ` ${cur.lineHtml}`;
      } else {
        finalHtml += `<br>${cur.lineHtml}`;
      }
    }
  }

  // Snap box tightly to matched text bounds and detect center/justify alignment
  let snappedBox = { ...box };
  let detectedAlign = looksJustified ? 'justify' : 'left';
  if (inside.length > 0) {
    const minX = Math.min(...inside.map((it) => it.x));
    const maxX = Math.max(...inside.map((it) => it.x + Math.max(4, it.width || 0)));
    const maxTop = Math.max(...inside.map((it) => it.y + (it.fontSize || fontSize) * 0.88));
    const minBottom = Math.min(...inside.map((it) => it.y - (it.fontSize || fontSize) * 0.3));
    const leftMargin = minX - box.x;
    const rightMargin = box.x + box.width - maxX;
    const centeredInDrag = leftMargin > 6 && rightMargin > 6 && Math.abs(leftMargin - rightMargin) < 18;
    const centeredOnPage =
      pageModel.pageWidth &&
      Math.abs((minX + maxX) / 2 - pageModel.pageWidth / 2) < 28 &&
      minX > 70 &&
      maxX < pageModel.pageWidth - 70;

    if ((centeredInDrag || centeredOnPage) && !looksJustified) {
      detectedAlign = 'center';
      const cX = Math.max(4, Math.min(box.x, minX));
      const cW = Math.max(24, Math.max(box.width, maxX - minX + 4));
      const maxRight = pageModel.pageWidth ? pageModel.pageWidth - 12 : cX + cW;
      snappedBox = {
        x: cX,
        width: Math.max(24, Math.min(maxRight - cX, cW)),
        yTop: maxTop,
        yBottom: minBottom,
      };
    } else {
      const snappedX = Math.max(4, minX);
      const draggedRight = Math.max(box.x + box.width, maxX + 2);
      const maxRight = pageModel.pageWidth ? pageModel.pageWidth - 12 : draggedRight;
      snappedBox = {
        x: snappedX,
        width: Math.max(24, Math.min(maxRight, draggedRight) - snappedX),
        yTop: maxTop,
        yBottom: minBottom,
      };
    }
  } else if (pageModel.pageWidth) {
    const maxRight = pageModel.pageWidth - 12;
    snappedBox = {
      ...snappedBox,
      width: Math.max(24, Math.min(maxRight - snappedBox.x, snappedBox.width)),
    };
  }

  const textColor = sampledColors?.textColor || '#111827';
  const bgColor = sampledColors?.bgColor || '#ffffff';
  const autoExpand = !looksJustified && groupMetrics.length <= 1;

  return {
    id: makeId('area'),
    pageIndex: pageModel.pageIndex,
    type: 'line',
    isCustomArea: true,
    modified: true,
    autoExpand,
    manualWidth: false,
    fontSize,
    lineHeight,
    fontFamily,
    bold: blockBold,
    italic: blockItalic,
    align: detectedAlign,
    textColor,
    bgColor,
    bgPatchDataUrl: bgPatchDataUrl || null,
    bgMode: 'auto',
    colorsSampled: true,
    box: snappedBox,
    originalBox: { ...snappedBox },
    html: finalHtml,
    originalHtml: finalHtml,
    originalStyle: {
      fontSize,
      lineHeight,
      fontFamily,
      bold: blockBold,
      italic: blockItalic,
      textColor,
      bgColor,
      bgMode: 'auto',
      align: detectedAlign,
      autoExpand,
    },
  };
}

let __measureCtx = null;
function getMeasureCtx() {
  if (__measureCtx) return __measureCtx;
  if (typeof document === 'undefined') return null;
  const c = document.createElement('canvas');
  __measureCtx = c.getContext('2d');
  return __measureCtx;
}

export function computeFlexibleLineBox(block, html, pageWidth = 595.3) {
  const orig = block.originalBox || block.box;
  if (!orig) return block.box;
  const ctx = getMeasureCtx();
  if (!ctx) return block.box;

  const fontSize = Number(block.fontSize) || 11;
  const cssFamily = resolveCssFontFamily(block.fontFamily);
  const runs = parseInlineRuns(html, { bold: block.bold, italic: block.italic });

  let maxLineWidth = 0;
  let curLineWidth = 0;
  for (const run of runs) {
    if (run.text === '\n') {
      if (curLineWidth > maxLineWidth) maxLineWidth = curLineWidth;
      curLineWidth = 0;
      continue;
    }
    const parts = run.text.split('\n');
    for (let i = 0; i < parts.length; i += 1) {
      if (i > 0) {
        if (curLineWidth > maxLineWidth) maxLineWidth = curLineWidth;
        curLineWidth = 0;
      }
      if (!parts[i]) continue;
      ctx.font = `${run.italic ? 'italic ' : ''}${run.bold ? '700 ' : '400 '}${fontSize}px ${cssFamily}`;
      curLineWidth += ctx.measureText(parts[i]).width;
    }
  }
  if (curLineWidth > maxLineWidth) maxLineWidth = curLineWidth;

  const neededWidth = Math.ceil(maxLineWidth * 1.04 + 6);
  const minW = Math.max(24, orig.width);
  const pw = Math.max(120, Number(pageWidth) || 595.3);
  const align = block.align || 'left';

  let targetX = orig.x;
  let targetW = minW;

  if (align === 'center') {
    const centerX = orig.x + orig.width / 2;
    targetW = Math.min(pw - 24, Math.max(minW, neededWidth));
    targetX = Math.max(12, Math.min(pw - 12 - targetW, centerX - targetW / 2));
  } else if (align === 'right') {
    const rightEdge = orig.x + orig.width;
    targetW = Math.min(Math.max(24, rightEdge - 12), Math.max(minW, neededWidth));
    targetX = Math.max(12, rightEdge - targetW);
  } else {
    targetX = orig.x;
    targetW = Math.min(Math.max(24, pw - 12 - orig.x), Math.max(minW, neededWidth));
  }

  return {
    ...block.box,
    x: Math.round(targetX * 100) / 100,
    width: Math.max(24, Math.round(targetW * 100) / 100),
  };
}

export async function extractSinglePdfPage(pdf, p) {
  let charCount = 0;
  const page = await pdf.getPage(p);
  const viewport = page.getViewport({ scale: 1 });
  const textContent = await page.getTextContent();
  const styles = textContent.styles || {};

  const lineGroups = [];
  const rawItems = [];
  for (const item of textContent.items || []) {
    if (!item || typeof item.str !== 'string') continue;
    const str = item.str;
    if (!str.trim() && str !== ' ') continue;
    charCount += str.trim().length;

    const tx = item.transform || [1, 0, 0, 1, 0, 0];
    const x = tx[4] || 0;
    const y = tx[5] || 0;
    const rawFontSize = Math.hypot(tx[2] || 0, tx[3] || 0) || Math.hypot(tx[0] || 0, tx[1] || 0) || item.height || 11;
    // Skip rotated/diagonal watermark text (e.g. "COPY", "DRAFT" stamps)
    const isRotated = Math.abs(tx[1] || 0) > rawFontSize * 0.05 || Math.abs(tx[2] || 0) > rawFontSize * 0.05;
    if (isRotated) continue;
    // Skip oversized watermark stamps from text extraction
    if (rawFontSize > 32) continue;
    const fontSize = Math.max(6.5, Math.min(28, Math.round(rawFontSize * 100) / 100));
    const fontMeta = styles[item.fontName] || {};
    let realFontName = '';
    let fontObj = null;
    try {
      if (item.fontName && page.commonObjs?.has(item.fontName)) {
        fontObj = page.commonObjs.get(item.fontName);
        realFontName = fontObj?.name || '';
      }
    } catch {}
    const fontNameLower = `${realFontName} ${item.fontName || ''} ${fontMeta.fontFamily || ''}`.toLowerCase();
    const bold = Boolean(fontObj?.bold || fontObj?.black) || /bold|black|heavy|demi|semibold|[-,_]bd\b/.test(fontNameLower);
    const italic = Boolean(fontObj?.italic) || /italic|oblique|[-,_]it\b/.test(fontNameLower);
    const fontFamily = detectPdfFontFamily(realFontName || item.fontName, fontMeta.fontFamily);

    const parsedItem = { str, x, y, width: item.width || 0, fontSize, bold, italic, fontFamily };
    rawItems.push(parsedItem);

    let group = lineGroups.find(
      (g) =>
        Math.abs(g.y - y) <= 3.5 &&
        Math.abs((g.fontSize || fontSize) - fontSize) <= Math.max(3.5, Math.max(g.fontSize || fontSize, fontSize) * 0.35)
    );
    if (!group) {
      group = { y, fontSize, items: [] };
      lineGroups.push(group);
    }
    group.items.push(parsedItem);
  }

  lineGroups.sort((a, b) => b.y - a.y);

  const rawLines = [];
  for (const group of lineGroups) {
    group.items.sort((a, b) => a.x - b.x);

    // Split horizontal column segments separated by column gutters (e.g. 2-column papers/tables)
    const segments = [];
    let curSeg = [];
    let segPrevEnd = null;
    for (const it of group.items) {
      const isBlank = !it.str.trim();
      if (!isBlank && curSeg.length > 0 && segPrevEnd !== null) {
        const gap = it.x - segPrevEnd;
        const prevText = curSeg.map((s) => s.str).join('').trim();
        const isListNumPrefix = LIST_PREFIX_ONLY_RE.test(prevText);
        const curTrim = it.str.trim();
        const prevEndsWithColon = /:$/.test(prevText);
        const curStartsListMarker = /^(?:\d{1,3}|[a-zA-Z])\.(?:\s|$)/.test(curTrim);
        const maxAllowedGap = isListNumPrefix
          ? Math.max(48, (it.fontSize || 11) * 4.5)
          : Math.max(12, (it.fontSize || 11) * 1.45);
        if (gap > maxAllowedGap || (prevEndsWithColon && curStartsListMarker && gap >= 2)) {
          segments.push(curSeg);
          curSeg = [];
          segPrevEnd = null;
        }
      }
      if (isBlank && curSeg.length === 0) continue;
      curSeg.push(it);
      if (!isBlank) {
        segPrevEnd = Math.max(segPrevEnd ?? 0, it.x + (it.width || 0));
      }
    }
    if (curSeg.length > 0) segments.push(curSeg);

    for (const segItems of segments) {
      let text = '';
      let prevEnd = null;
      let boldCount = 0;
      let totalLen = 0;
      let sizeSum = 0;
      const familyWeights = { Times: 0, Helvetica: 0, Calibri: 0, Tahoma: 0, Courier: 0 };

      for (const it of segItems) {
        if (prevEnd !== null && it.x - prevEnd > 3 && !text.endsWith(' ') && !it.str.startsWith(' ')) {
          text += ' ';
        }
        text += it.str;
        prevEnd = it.x + it.width;
        const len = it.str.trim().length;
        if (len > 0) {
          totalLen += len;
          if (it.bold) boldCount += len;
          sizeSum += it.fontSize * len;
          familyWeights[it.fontFamily] = (familyWeights[it.fontFamily] || 0) + len;
        }
      }

      const clean = text.replace(/\s+/g, ' ').trim();
      if (!clean) continue;

      const nonBlankItems = segItems.filter((it) => it.str.trim().length > 0);
      if (nonBlankItems.length === 0) continue;
      const minX = Math.max(12, nonBlankItems[0].x);
      const maxX = Math.min(viewport.width - 12, nonBlankItems.reduce((m, it) => Math.max(m, it.x + it.width), minX + 40));
      const avgSize = totalLen > 0 ? Math.round((sizeSum / totalLen) * 100) / 100 : 11;
      let majorityFamily = 'Times';
      let bestFamWeight = -1;
      for (const fam of ['Times', 'Calibri', 'Tahoma', 'Helvetica', 'Courier']) {
        if ((familyWeights[fam] || 0) > bestFamWeight) {
          bestFamWeight = familyWeights[fam] || 0;
          majorityFamily = fam;
        }
      }
      const hasWideSpace = segItems.some((it) => it.str === ' ' && (it.width || 0) > avgSize * 0.38);
      const centerOffset = Math.abs((minX + maxX) / 2 - viewport.width / 2);
      const isCentered = segments.length === 1 && centerOffset < 26 && minX > 85 && maxX < viewport.width - 85;

      rawLines.push({
        text: clean,
        items: segItems,
        y: group.y,
        bold: totalLen > 0 && boldCount / totalLen >= 0.6,
        fontSize: avgSize,
        fontFamily: majorityFamily,
        hasWideSpace,
        align: isCentered ? 'center' : 'left',
        x: minX,
        maxX,
        yTop: group.y + avgSize * 0.88,
        yBottom: group.y - avgSize * 0.3,
      });
    }
  }

  const blocks = [];
  let currentList = null;

  const pushLineBlock = (line) => {
    const lineFontSize = Math.max(7, Math.min(24, line.fontSize));
    const html = buildLineHtml(line.items, false) || escapeHtml(line.text);
    const lineBox = {
      x: Math.max(4, line.x - 1),
      width: Math.max(24, Math.min(viewport.width - line.x - 12, line.maxX - line.x + 2)),
      yTop: line.yTop,
      yBottom: line.yBottom,
    };
    blocks.push({
      id: makeId('line'),
      pageIndex: p - 1,
      type: 'line',
      modified: false,
      autoExpand: true,
      manualWidth: false,
      fontSize: lineFontSize,
      align: line.align,
      fontFamily: line.fontFamily,
      textColor: '#111827',
      bgColor: '#ffffff',
      bgMode: 'auto',
      colorsSampled: false,
      originalBox: { ...lineBox },
      originalStyle: {
        fontSize: lineFontSize,
        fontFamily: line.fontFamily,
        textColor: '#111827',
        bgColor: '#ffffff',
        bgMode: 'auto',
        align: line.align,
        autoExpand: true,
      },
      box: lineBox,
      html,
      originalHtml: html,
    });
  };

  const flushList = () => {
    if (!currentList) return;
    if (currentList.items.length < 2) {
      for (const srcLine of currentList._sourceLines || []) {
        pushLineBlock(srcLine);
      }
      currentList = null;
      return;
    }

    const fs = currentList.fontSize || 11;
    const lineDeltas = currentList._lineDeltas || [];
    const itemDeltas = currentList._itemDeltas || [];
    const bodyIndents = currentList._bodyIndents || [];

    const numColWidth = bodyIndents.length
      ? Math.max(12, Math.min(54, Math.round(medianOf(bodyIndents) * 10) / 10))
      : Math.round(fs * 1.8 * 10) / 10;

    let lineHeight;
    let itemGap;
    if (lineDeltas.length > 0) {
      lineHeight = Math.max(fs * 1.05, Math.min(fs * 2.2, Math.round(medianOf(lineDeltas) * 10) / 10));
      itemGap = itemDeltas.length > 0
        ? Math.max(0, Math.min(20, Math.round((medianOf(itemDeltas) - lineHeight) * 10) / 10))
        : 2;
    } else if (itemDeltas.length > 0) {
      const step = medianOf(itemDeltas);
      lineHeight = Math.max(fs * 1.05, Math.min(fs * 1.6, Math.min(step, Math.round(fs * 1.35 * 10) / 10)));
      itemGap = Math.max(0, Math.min(24, Math.round((step - lineHeight) * 10) / 10));
    } else {
      lineHeight = Math.round(fs * 1.35 * 10) / 10;
      itemGap = 2;
    }

    currentList.numColWidth = numColWidth;
    currentList.lineHeight = lineHeight;
    currentList.itemGap = itemGap;
    const wrappedCount = currentList._wrappedRightCount || 0;
    const wideSpaceCount = currentList._wideSpaceCount || 0;
    const rightEdge = currentList.box.x + currentList.box.width;
    const flushCount = (currentList._lineRightEdges || []).filter((rx) => rightEdge - rx <= 6).length;
    const listAlign = wrappedCount >= 1 && (flushCount >= 2 || wideSpaceCount >= 1) ? 'justify' : 'left';
    currentList.align = listAlign;
    currentList.originalBox = { ...currentList.box };
    currentList.originalStyle = {
      ...(currentList.originalStyle || {}),
      numColWidth,
      lineHeight,
      itemGap,
      align: listAlign,
    };
    delete currentList._lineDeltas;
    delete currentList._itemDeltas;
    delete currentList._bodyIndents;
    delete currentList._lastLineY;
    delete currentList._wrappedRightCount;
    delete currentList._wideSpaceCount;
    delete currentList._lineRightEdges;
    delete currentList._sourceLines;

    currentList.originalItems = currentList.items.map((it) => ({ ...it }));
    blocks.push(currentList);
    currentList = null;
  };

  const detectBodyIndent = (line) => {
    const sorted = [...(line.items || [])].sort((a, b) => a.x - b.x);
    if (sorted.length >= 2) {
      const first = sorted[0];
      if (/^(?:\d{1,3}|[a-zA-Z])\.?$/.test((first.str || '').trim())) {
        const next = sorted.find((it, idx) => idx > 0 && (it.str || '').trim().length > 0);
        if (next && next.x > first.x + 8) {
          return next.x - first.x;
        }
      }
    }
    return null;
  };

  for (const line of rawLines) {
    const match = line.text.match(LIST_MARKER_RE);
    const marker = match ? parseListMarker(match[1]) : null;
    if (match && marker) {
      if (
        currentList &&
        currentList.items.length > 0 &&
        (marker.isFirst ||
          marker.listStyle !== currentList.listStyle ||
          Math.abs(line.x - currentList.box.x) > 36)
      ) {
        flushList();
      }
      const indent = detectBodyIndent(line);
      if (!currentList) {
        const listFontSize = Math.max(7, Math.min(18, line.fontSize));
        currentList = {
          id: makeId('lst'),
          pageIndex: p - 1,
          type: 'list',
          listStyle: marker.listStyle,
          modified: false,
          autoExpand: false,
          fontSize: listFontSize,
          fontFamily: line.fontFamily,
          textColor: '#111827',
          bgColor: '#ffffff',
          bgMode: 'auto',
          colorsSampled: false,
          originalStyle: {
            fontSize: listFontSize,
            fontFamily: line.fontFamily,
            textColor: '#111827',
            bgColor: '#ffffff',
            bgMode: 'auto',
          },
          box: {
            x: line.x,
            width: Math.max(120, Math.min(viewport.width - line.x - 16, line.maxX - line.x + 1)),
            yTop: line.yTop,
            yBottom: line.yBottom,
          },
          items: [],
          _lineDeltas: [],
          _itemDeltas: [],
          _bodyIndents: [],
          _wrappedRightCount: 0,
          _wideSpaceCount: line.hasWideSpace ? 1 : 0,
          _lineRightEdges: [line.maxX],
          _lastLineY: line.y,
          _sourceLines: [],
        };
      } else {
        const deltaY = currentList._lastLineY - line.y;
        if (deltaY > 4 && deltaY < 60) {
          currentList._itemDeltas.push(deltaY);
        }
        currentList._lastLineY = line.y;
        if (line.hasWideSpace) currentList._wideSpaceCount += 1;
        currentList._lineRightEdges.push(line.maxX);
        currentList.box.x = Math.min(currentList.box.x, line.x);
        currentList.box.width = Math.max(
          currentList.box.width,
          Math.min(viewport.width - currentList.box.x - 16, line.maxX - currentList.box.x + 1)
        );
        currentList.box.yBottom = Math.min(currentList.box.yBottom, line.yBottom);
      }
      if (indent !== null) {
        currentList._bodyIndents.push(indent);
      }

      currentList._sourceLines.push(line);
      const html = buildLineHtml(line.items, true) || escapeHtml(match[2].trim());
      currentList.items.push({
        id: makeId('itm'),
        origNum: marker.num,
        html,
        originalHtml: html,
      });
      continue;
    }

    if (currentList) {
      // Strict column boundary: ignore right-column lines (e.g. 2-column papers/tables)
      const isOtherColumn =
        line.maxX <= currentList.box.x + 2 ||
        line.x > currentList.box.x + 64 ||
        line.x > currentList.box.x + currentList.box.width + 8;

      if (!isOtherColumn) {
        const deltaY = currentList._lastLineY - line.y;
        const hasHangingIndent =
          currentList._bodyIndents.length > 0 &&
          medianOf(currentList._bodyIndents) >= 10;
        const expectedBodyX = hasHangingIndent
          ? currentList.box.x + medianOf(currentList._bodyIndents)
          : null;
        const alignedWithListBody =
          expectedBodyX !== null && Math.abs(line.x - expectedBodyX) <= 10;
        const startsFlushAtListMargin =
          hasHangingIndent &&
          line.x <= currentList.box.x + 4 &&
          line.text.replace(/^[\s:|.;,-]+/, '').length > 0;
        const prevItemHtml = currentList.items[currentList.items.length - 1]?.html || '';
        const prevPlain = prevItemHtml.replace(/<[^>]+>/g, '').trim();
        const looksLikeWrappedContinuation =
          Boolean(prevPlain) &&
          !/[.:;!?]$/.test(prevPlain) &&
          /^[a-z]/.test(line.text);
        const maxWrapGap = looksLikeWrappedContinuation
          ? Math.max(24, line.fontSize * 2.2)
          : Math.max(18, line.fontSize * 1.75);
        const isTrueCenteredHeading = line.align === 'center' && !alignedWithListBody;
        const looksLikeNewSection =
          isTrueCenteredHeading ||
          startsFlushAtListMargin ||
          deltaY > maxWrapGap ||
          (line.bold && /^(MENETAPKAN|MEMUTUSKAN|Ditetapkan|KESATU|KEDUA|KETIGA|Pasal|LAMPIRAN|TUJUAN|KEBIJAKAN|PROSEDUR|PENGERTIAN)/i.test(line.text)) ||
          line.yTop < currentList.box.yBottom - (looksLikeWrappedContinuation ? 20 : 12);

        if (!looksLikeNewSection && currentList.items.length > 0) {
          if (deltaY > 4 && deltaY < 45) {
            currentList._lineDeltas.push(deltaY);
          }
          currentList._lastLineY = line.y;
          currentList._wrappedRightCount += 1;
          if (line.hasWideSpace) currentList._wideSpaceCount += 1;
          if (line.x > currentList.box.x + 8 && line.x - currentList.box.x <= 54) {
            currentList._bodyIndents.push(line.x - currentList.box.x);
          }
          currentList._sourceLines.push(line);
          const lastItem = currentList.items[currentList.items.length - 1];
          const addition = buildLineHtml(line.items, false) || escapeHtml(line.text);
          lastItem.html += ` ${addition}`;
          lastItem.originalHtml = lastItem.html;
          currentList.box.yBottom = Math.min(currentList.box.yBottom, line.yBottom);
          currentList.box.width = Math.max(
            currentList.box.width,
            Math.min(viewport.width - currentList.box.x - 16, line.maxX - currentList.box.x + 1)
          );
          continue;
        }
        flushList();
      } else if (line.x > currentList.box.x + 64 && line.y < currentList.box.yBottom - 16) {
        flushList();
      }
    }

    pushLineBlock(line);
  }

  flushList();

  return {
    charCount,
    pageModel: {
      pageIndex: p - 1,
      pageWidth: viewport.width,
      pageHeight: viewport.height,
      extracted: true,
      blocks,
      rawItems,
    },
  };
}

export async function extractPdfPages(arrayBuffer) {
  const pdfjs = await import('pdfjs-dist');
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).href;

  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(arrayBuffer.slice(0)),
    cMapUrl: '/pdf-assets/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: '/pdf-assets/standard_fonts/',
    wasmUrl: '/pdf-assets/wasm/',
    enableXfa: false,
    isEvalSupported: false,
    fontExtraProperties: true,
  });

  const pdf = await loadingTask.promise;
  const pageCount = pdf.numPages;
  let totalChars = 0;
  const pages = [];

  try {
    for (let p = 1; p <= pageCount; p += 1) {
      const { charCount, pageModel } = await extractSinglePdfPage(pdf, p);
      totalChars += charCount;
      pages.push(pageModel);
    }
  } finally {
    await loadingTask.destroy().catch(() => {});
  }

  return {
    isScanned: totalChars < 20,
    pageCount,
    pages,
  };
}

export function parseInlineRuns(html, baseStyle = {}) {
  const defaultBold = Boolean(baseStyle.bold);
  const defaultItalic = Boolean(baseStyle.italic);
  const runs = [];
  if (typeof window === 'undefined' || typeof DOMParser === 'undefined') {
    return [{ text: String(html || '').replace(/<[^>]+>/g, ''), bold: defaultBold, italic: defaultItalic, underline: false, color: '' }];
  }
  const doc = new DOMParser().parseFromString(`<div>${html || ''}</div>`, 'text/html');
  const root = doc.body.firstChild;

  function walk(node, style) {
    if (!node) return;
    if (node.nodeType === 3) {
      const val = sanitizeWinAnsi(node.nodeValue || '');
      if (val) runs.push({ text: val, ...style });
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.tagName.toUpperCase();
    if (tag === 'BR') {
      runs.push({ text: '\n', ...style });
      return;
    }
    const inlineColor = node.style?.color || node.getAttribute?.('color') || '';
    const nextStyle = {
      bold: style.bold || tag === 'B' || tag === 'STRONG' || node.style?.fontWeight === 'bold' || Number(node.style?.fontWeight) >= 600,
      italic: style.italic || tag === 'I' || tag === 'EM' || node.style?.fontStyle === 'italic',
      underline: style.underline || tag === 'U' || String(node.style?.textDecoration || '').includes('underline'),
      color: inlineColor || style.color || '',
    };
    for (const child of node.childNodes) {
      walk(child, nextStyle);
    }
  }

  walk(root, { bold: defaultBold, italic: defaultItalic, underline: false, color: '' });
  return runs.length ? runs : [{ text: '', bold: defaultBold, italic: defaultItalic, underline: false, color: '' }];
}

function wrapStyledRuns(runs, maxWidth, fontSize, pickFont) {
  const tokens = [];
  for (const run of runs) {
    const parts = run.text.split(/(\s+|\n)/);
    for (const part of parts) {
      if (!part) continue;
      tokens.push({ text: part, bold: run.bold, italic: run.italic, underline: run.underline, color: run.color || '' });
    }
  }

  const lines = [];
  let currentLine = [];
  let currentWidth = 0;

  const pushLine = () => {
    while (currentLine.length && /^\s+$/.test(currentLine[currentLine.length - 1].text)) {
      currentLine.pop();
    }
    lines.push(currentLine);
    currentLine = [];
    currentWidth = 0;
  };

  for (const tok of tokens) {
    if (tok.text === '\n') {
      pushLine();
      continue;
    }
    const font = pickFont(tok.bold, tok.italic);
    const tokWidth = font.widthOfTextAtSize(tok.text, fontSize);
    const isSpace = /^\s+$/.test(tok.text);

    if (isSpace && currentLine.length === 0) continue;

    if (!isSpace && currentWidth + tokWidth > maxWidth && currentLine.length > 0) {
      pushLine();
    }

    currentLine.push({ ...tok, width: tokWidth, font });
    currentWidth += tokWidth;
  }

  if (currentLine.length > 0 || lines.length === 0) {
    pushLine();
  }
  return lines;
}

export async function applyOverlaysToOriginalPdf(originalBytes, pages, { defaultFontFamily = 'Times' } = {}) {
  const pdfDoc = await PDFDocument.load(originalBytes);
  const families = {
    Times: {
      regular: await pdfDoc.embedFont(StandardFonts.TimesRoman),
      bold: await pdfDoc.embedFont(StandardFonts.TimesRomanBold),
      italic: await pdfDoc.embedFont(StandardFonts.TimesRomanItalic),
      boldItalic: await pdfDoc.embedFont(StandardFonts.TimesRomanBoldItalic),
    },
    Helvetica: {
      regular: await pdfDoc.embedFont(StandardFonts.Helvetica),
      bold: await pdfDoc.embedFont(StandardFonts.HelveticaBold),
      italic: await pdfDoc.embedFont(StandardFonts.HelveticaOblique),
      boldItalic: await pdfDoc.embedFont(StandardFonts.HelveticaBoldOblique),
    },
    Courier: {
      regular: await pdfDoc.embedFont(StandardFonts.Courier),
      bold: await pdfDoc.embedFont(StandardFonts.CourierBold),
      italic: await pdfDoc.embedFont(StandardFonts.CourierOblique),
      boldItalic: await pdfDoc.embedFont(StandardFonts.CourierBoldOblique),
    },
  };

  const pdfPages = pdfDoc.getPages();

  for (const pageModel of pages || []) {
    const pdfPage = pdfPages[pageModel.pageIndex];
    if (!pdfPage) continue;

    for (const block of pageModel.blocks || []) {
      if (!block.modified) continue;
      const pdfFamKey = resolvePdfStandardFamily(block.fontFamily || defaultFontFamily);
      const fam = families[pdfFamKey] || families.Times;
      const pickFont = (bold, italic) => {
        if (bold && italic) return fam.boldItalic;
        if (bold) return fam.bold;
        if (italic) return fam.italic;
        return fam.regular;
      };

      const padX = 0.5;
      const padTop = 0.5;
      const padBottom = 0.5;
      const boxX = Math.max(0, block.box.x - padX);
      const boxY = Math.max(0, block.box.yBottom - padBottom);
      const boxW = block.box.width + padX * 2;
      const boxH = Math.max(8, block.box.yTop - block.box.yBottom + padTop + padBottom);

      if (block.bgMode !== 'transparent') {
        let drewPatch = false;
        if (block.bgMode !== 'white' && typeof block.bgPatchDataUrl === 'string') {
          const isJpeg = block.bgPatchDataUrl.startsWith('data:image/jpeg;base64,');
          const isPng = block.bgPatchDataUrl.startsWith('data:image/png;base64,');
          if (isJpeg || isPng) {
            try {
              const prefix = isJpeg ? 'data:image/jpeg;base64,' : 'data:image/png;base64,';
              const b64 = block.bgPatchDataUrl.slice(prefix.length);
              const bin = atob(b64);
              const imgBytes = new Uint8Array(bin.length);
              for (let i = 0; i < bin.length; i += 1) imgBytes[i] = bin.charCodeAt(i);
              const embeddedImg = isJpeg ? await pdfDoc.embedJpg(imgBytes) : await pdfDoc.embedPng(imgBytes);
              pdfPage.drawImage(embeddedImg, { x: boxX, y: boxY, width: boxW, height: boxH });
              drewPatch = true;
            } catch {}
          }
        }
        if (!drewPatch) {
          const bgRgb = block.bgMode === 'white'
            ? { r: 1, g: 1, b: 1 }
            : hexToRgb01(block.bgColor, { r: 1, g: 1, b: 1 });
          pdfPage.drawRectangle({
            x: boxX,
            y: boxY,
            width: boxW,
            height: boxH,
            color: rgb(bgRgb.r, bgRgb.g, bgRgb.b),
          });
        }
      }

      const blockRgb = hexToRgb01(block.textColor, { r: 0.06, g: 0.07, b: 0.09 });

      const drawTokens = (
        lineTokens,
        startX,
        y,
        fontSize,
        align = 'left',
        maxLineWidth = block.box.width,
        isLastLineOfParagraph = true
      ) => {
        const lineWidth = lineTokens.reduce((sum, t) => sum + t.width, 0);
        let x = startX;
        let extraSpaceGap = 0;

        if (align === 'justify' && !isLastLineOfParagraph && maxLineWidth > lineWidth + 2) {
          const spaceCount = lineTokens.filter((t) => /^\s+$/.test(t.text)).length;
          if (spaceCount > 0) {
            extraSpaceGap = Math.min((maxLineWidth - lineWidth) / spaceCount, fontSize * 1.4);
          }
        } else if (align === 'center') {
          x = startX + Math.max(0, (maxLineWidth - lineWidth) / 2);
        } else if (align === 'right') {
          x = startX + Math.max(0, maxLineWidth - lineWidth);
        }

        for (const tok of lineTokens) {
          const tokRgb = tok.color ? hexToRgb01(tok.color, blockRgb) : blockRgb;
          const color = rgb(tokRgb.r, tokRgb.g, tokRgb.b);
          const isSpace = /^\s+$/.test(tok.text);
          if (!isSpace) {
            pdfPage.drawText(tok.text, {
              x,
              y,
              size: fontSize,
              font: tok.font,
              color,
            });
          }
          const advance = tok.width + (isSpace ? extraSpaceGap : 0);
          if (tok.underline && tok.text.trim()) {
            pdfPage.drawLine({
              start: { x, y: y - 1.3 },
              end: { x: x + advance, y: y - 1.3 },
              thickness: 0.65,
              color,
            });
          }
          x += advance;
        }
      };

      if (block.type === 'list') {
        const items = Array.isArray(block.items) ? block.items : [];
        let fontSize = Math.max(6.5, Math.min(18, Number(block.fontSize) || 11));
        const numColWidth = Math.max(12, Math.min(54, Number(block.numColWidth) || fontSize * 1.8));
        const bodyWidth = Math.max(60, block.box.width - numColWidth);
        const baseRatio = block.lineHeight ? Number(block.lineHeight) / fontSize : 1.35;
        let lineHeight = Number(block.lineHeight) || fontSize * 1.35;
        let itemGap = block.itemGap !== undefined ? Math.max(0, Number(block.itemGap)) : 2;

        const measureTotalHeight = (fs, lh, gap) => {
          let totalLines = 0;
          for (const item of items) {
            const runs = parseInlineRuns(item.html);
            totalLines += wrapStyledRuns(runs, bodyWidth, fs, pickFont).length;
          }
          return Math.max(0, totalLines - 1) * lh + fs * 1.15 + Math.max(0, items.length - 1) * gap;
        };

        const availHeight = block.box.yTop - block.box.yBottom;
        while (fontSize > 6.5 && measureTotalHeight(fontSize, lineHeight, itemGap) > availHeight + 1.5) {
          fontSize = Math.round((fontSize - 0.25) * 20) / 20;
          lineHeight = Math.max(fontSize * 1.1, fontSize * Math.min(baseRatio, 1.32));
          itemGap = Math.max(0, itemGap * 0.8);
        }

        let cursorY = block.box.yTop - fontSize * 0.88;
        items.forEach((item, idx) => {
          const numLabel = formatListMarker(idx, block.listStyle);
          const runs = parseInlineRuns(item.html);
          const lines = wrapStyledRuns(runs, bodyWidth, fontSize, pickFont);
          const firstRunBold = Boolean(runs[0]?.bold);
          lines.forEach((lineTokens, lineIdx) => {
            if (lineIdx === 0) {
              pdfPage.drawText(numLabel, {
                x: block.box.x,
                y: cursorY,
                size: fontSize,
                font: firstRunBold ? fam.bold : fam.regular,
                color: rgb(blockRgb.r, blockRgb.g, blockRgb.b),
              });
            }
            const isLast = lineIdx === lines.length - 1;
            drawTokens(
              lineTokens,
              block.box.x + numColWidth,
              cursorY,
              fontSize,
              block.align || 'left',
              bodyWidth,
              isLast
            );
            cursorY -= lineHeight;
          });
          cursorY -= itemGap;
        });
        continue;
      }

      const fontSize = Math.max(6.5, Math.min(28, Number(block.fontSize) || 11));
      const lineHeight = Number(block.lineHeight) || fontSize * 1.32;
      const runs = parseInlineRuns(block.html, { bold: block.bold, italic: block.italic });
      const lines = wrapStyledRuns(runs, block.box.width, fontSize, pickFont);
      let cursorY = block.box.yTop - fontSize * 0.88;
      lines.forEach((lineTokens, idx) => {
        const isLast = idx === lines.length - 1;
        drawTokens(lineTokens, block.box.x, cursorY, fontSize, block.align || 'left', block.box.width, isLast);
        cursorY -= lineHeight;
      });
    }
  }

  return pdfDoc.save();
}
