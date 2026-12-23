'use client';

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useJdih } from '@/components/providers/JdihProvider';
import { Icon } from '@/components/ui/Icon';
import { api, fileUrl, uploadChunkedFile, versionPath } from '@/lib/api';
import { canDecideDocument, getCurrentUser, getUnit, getVersionRegulations, isAnyDecider } from '@/lib/domain';
import { formatDateID } from '@/lib/format';
import { extractRegulationsFromPdfSource } from '@/lib/pdf-regulations';
import { REGULATION_TYPES, extractRegulationsFromText, getRegulationStatusBadge, isRevokedStatus } from '@/lib/regulations';
import {
  applyOverlaysToOriginalPdf,
  computeFlexibleLineBox,
  createAreaBlockFromSelection,
  extractCleanBackgroundPatch,
  extractSinglePdfPage,
  formatListMarker,
  resolveCssFontFamily,
  sampleBlockColorsFromCanvas,
} from '@/lib/pdf-editor';

const pdfBufferCache = new Map();
function rememberPdfBuffer(key, buffer) {
  if (!key || !buffer) return;
  if (pdfBufferCache.size >= 3 && !pdfBufferCache.has(key)) {
    const oldestKey = pdfBufferCache.keys().next().value;
    if (oldestKey) pdfBufferCache.delete(oldestKey);
  }
  pdfBufferCache.set(key, buffer);
}

function makeItemId() {
  return `itm-${Math.random().toString(36).slice(2, 9)}`;
}

function stripHtmlToText(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeHtmlText(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function getReplacementCandidate(reg) {
  if (!isRevokedStatus(reg?.status)) return null;
  const raw = String(reg?.replaced_by || '').trim();
  if (!raw) return null;
  const cleaned = raw
    .replace(/^(?:dicabut|diganti|diubah)\s+(?:dengan|oleh)\s+/i, '')
    .replace(/[.;,]+$/, '')
    .trim();
  if (!cleaned) return null;
  const parsed = extractRegulationsFromText(cleaned);
  if (parsed.length !== 1) return null;
  return {
    key: parsed[0].key,
    jenis: parsed[0].jenis,
    nomor: parsed[0].nomor,
    tahun: parsed[0].tahun,
    text: cleaned,
  };
}

const LONG_TYPE_REGEX = /^(Undang[- ]Undang|Peraturan\s+Pemerintah\s+Pengganti\s+Undang[- ]Undang|Peraturan\s+Pemerintah|Peraturan\s+Presiden|Peraturan\s+Menteri\s+Kesehatan|Keputusan\s+Menteri\s+Kesehatan)\b/i;
const ANY_TYPE_REGEX = /^(Undang[- ]Undang|Peraturan\s+Pemerintah\s+Pengganti\s+Undang[- ]Undang|Peraturan\s+Pemerintah|Peraturan\s+Presiden|Peraturan\s+Menteri\s+Kesehatan|(?:Surat\s+)?Keputusan\s+Menteri\s+Kesehatan|Perppu|Perpu|UU|PP|Perpres|Permenkes|PMK|Kepmenkes|KMK)\b/i;

function formatReplacementMatchingStyle(originalPlain, replacement) {
  if (!replacement) return '';
  const orig = String(originalPlain || '').trim();
  const origParsed = extractRegulationsFromText(orig);
  const origJenis = origParsed[0]?.jenis || '';
  const usesLongForm = LONG_TYPE_REGEX.test(orig);

  let typeLabel = '';
  if (origJenis && origJenis === replacement.jenis) {
    const typeMatch = orig.match(ANY_TYPE_REGEX);
    if (typeMatch) typeLabel = typeMatch[1];
  }
  if (!typeLabel) {
    const info = REGULATION_TYPES[replacement.jenis];
    typeLabel = usesLongForm ? (info?.label || replacement.jenis) : (info?.short || replacement.jenis);
  }

  const usesRI = /\bRI\s+(?:Nomor|No\.?)\b/i.test(orig);
  const nomorMatch = orig.match(/\b(Nomor|No\.?)\b/i);
  const nomorWord = nomorMatch ? nomorMatch[1] : (usesLongForm ? 'Nomor' : 'No.');
  const tentangMatch = replacement.text.match(/\btentang\b.+$/i);

  return `${typeLabel}${usesRI ? ' RI' : ''} ${nomorWord} ${replacement.nomor} Tahun ${replacement.tahun}${tentangMatch ? ` ${tentangMatch[0]}` : ''}`;
}

function buildReplacedItemHtml(originalHtml, replacement) {
  const plain = stripHtmlToText(originalHtml);
  const punctMatch = plain.match(/([.;]+)$/);
  const trailingPunct = punctMatch ? punctMatch[1] : '';
  const formatted = formatReplacementMatchingStyle(plain, replacement);
  return `${escapeHtmlText(formatted)}${trailingPunct}`;
}

function isBoxCoveredByAny(box, coverBoxes) {
  if (!box || !coverBoxes?.length) return false;
  const x1 = Number(box.x) || 0;
  const x2 = x1 + (Number(box.width) || 0);
  const y1 = Number(box.yBottom) || 0;
  const y2 = Number(box.yTop) || 0;
  const area = Math.max(1, (x2 - x1) * (y2 - y1));
  const cx = (x1 + x2) / 2;
  const cy = (y1 + y2) / 2;

  for (const cov of coverBoxes) {
    if (!cov) continue;
    const cx1 = Number(cov.x) || 0;
    const cx2 = cx1 + (Number(cov.width) || 0);
    const cy1 = Number(cov.yBottom) || 0;
    const cy2 = Number(cov.yTop) || 0;
    if (cx >= cx1 && cx <= cx2 && cy >= cy1 && cy <= cy2) return true;
    const ix = Math.max(0, Math.min(x2, cx2) - Math.max(x1, cx1));
    const iy = Math.max(0, Math.min(y2, cy2) - Math.max(y1, cy1));
    if ((ix * iy) / area >= 0.5) return true;
  }
  return false;
}

function extractPageBlocksText(blocks) {
  if (!Array.isArray(blocks) || !blocks.length) return '';
  const coverBoxes = blocks
    .filter((b) => b.isCustomArea && b.modified && b.box)
    .map((b) => b.box);

  const parts = [];
  for (const b of blocks) {
    if (!b.isCustomArea && isBoxCoveredByAny(b.box, coverBoxes)) continue;
    if (b.type === 'list') {
      const listText = (b.items || []).map((it) => stripHtmlToText(it.html)).filter(Boolean).join('\n');
      if (listText) parts.push(listText);
    } else {
      const lineText = stripHtmlToText(b.html);
      if (lineText) parts.push(lineText);
    }
  }
  return parts.join('\n');
}

function getDraftStorageKey(verId, fileName) {
  if (verId) return `jdih_pdf_draft_${verId}`;
  const safeName = String(fileName || '').trim().toLowerCase();
  return safeName ? `jdih_pdf_draft_local_${safeName}` : '';
}

function serializeDraftPages(pages) {
  return (pages || [])
    .map((pg) => ({
      pageIndex: pg.pageIndex,
      blocks: (pg.blocks || [])
        .filter((b) => b.modified || b.isCustomArea)
        .map(({ bgPatchDataUrl, ...rest }) => rest),
    }))
    .filter((pg) => pg.blocks.length > 0);
}

function mergeBlocksIntoPage(page, savedBlocks) {
  if (!Array.isArray(savedBlocks) || !savedBlocks.length) return { page, restoredCount: 0 };
  let restoredCount = 0;
  const nextBlocks = [...(page.blocks || [])];
  const customToPrepend = [];

  for (const saved of savedBlocks) {
    if (saved.isCustomArea) {
      customToPrepend.push({ ...saved, bgPatchDataUrl: null, modified: true });
      restoredCount += 1;
      continue;
    }
    const matchIdx = nextBlocks.findIndex(
      (b) =>
        b.id === saved.id ||
        (b.type === saved.type &&
          Math.abs((b.originalBox?.x ?? b.box.x) - (saved.originalBox?.x ?? saved.box.x)) <= 6 &&
          Math.abs((b.originalBox?.yTop ?? b.box.yTop) - (saved.originalBox?.yTop ?? saved.box.yTop)) <= 6)
    );
    if (matchIdx !== -1) {
      nextBlocks[matchIdx] = {
        ...nextBlocks[matchIdx],
        ...saved,
        id: nextBlocks[matchIdx].id,
        bgPatchDataUrl: null,
        modified: true,
      };
      restoredCount += 1;
    } else {
      customToPrepend.push({ ...saved, bgPatchDataUrl: null, modified: true });
      restoredCount += 1;
    }
  }

  return {
    page: {
      ...page,
      blocks: [...customToPrepend, ...nextBlocks],
    },
    restoredCount,
  };
}

function formatSavedTime(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function FitListOverlay({ items, listStyle = 'decimal', fontPx, lineHeightPx, numColPx, itemGapPx, align = 'left' }) {
  const ref = useRef(null);
  const [fitScale, setFitScale] = useState(1);

  const itemsSig = items.map((it) => it.html).join('|');
  const computeTopShift = (fs, lh) => Math.max(0, 0.5 * lh - 0.534 * fs);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !el.parentElement) return;
    const maxH = el.parentElement.clientHeight;
    if (maxH <= 0) return;

    const measureBottom = (s) => {
      const fs = Math.max(5.5, fontPx * s);
      const lh = Math.max(6, lineHeightPx * s);
      const shift = computeTopShift(fs, lh);
      const trailing = Math.max(0, (lh - fs * 1.1) / 2);
      el.style.fontSize = `${fs}px`;
      el.style.lineHeight = `${lh}px`;
      el.style.marginTop = `${-shift}px`;
      const last = el.lastElementChild;
      if (!last) return el.scrollHeight;
      return last.offsetTop + last.offsetHeight - shift - trailing;
    };

    let scale = 1;
    while (scale > 0.72 && measureBottom(scale) > maxH + 1.5) {
      scale = Math.round((scale - 0.025) * 1000) / 1000;
    }
    setFitScale(scale);
  }, [itemsSig, fontPx, lineHeightPx, numColPx, itemGapPx, align]);

  const scaledFont = Math.max(5.5, fontPx * fitScale);
  const scaledLh = Math.max(6, lineHeightPx * fitScale);
  const topShift = computeTopShift(scaledFont, scaledLh);

  return (
    <div
      ref={ref}
      className="pdf-overlay-list-grid"
      style={{
        fontSize: `${scaledFont}px`,
        lineHeight: `${scaledLh}px`,
        marginTop: `${-topShift}px`,
      }}
    >
      {items.map((it, idx) => (
        <div
          key={it.id}
          className="pdf-overlay-list-row"
          style={{
            gridTemplateColumns: `${numColPx}px minmax(0, 1fr)`,
            marginBottom: idx < items.length - 1 ? `${itemGapPx * fitScale}px` : 0,
          }}
        >
          <span className="pdf-overlay-list-num">{formatListMarker(idx, listStyle)}</span>
          <span style={{ textAlign: align }} dangerouslySetInnerHTML={{ __html: it.html }} />
        </div>
      ))}
    </div>
  );
}

function RichEditable({ html, onChange, onFocusBlock, onBlurBlock, className = '' }) {
  const ref = useRef(null);
  const lastHtmlRef = useRef(html);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (el.innerHTML !== html && document.activeElement !== el) {
      el.innerHTML = html || '';
      lastHtmlRef.current = html;
    }
  }, [html]);

  return (
    <div
      ref={ref}
      contentEditable
      suppressContentEditableWarning
      className={`pdf-rich-input ${className}`}
      onFocus={onFocusBlock}
      onInput={(e) => {
        const next = e.currentTarget.innerHTML;
        lastHtmlRef.current = next;
        onChange(next);
      }}
      onBlur={(e) => {
        const next = e.currentTarget.innerHTML;
        if (next !== lastHtmlRef.current) {
          onChange(next);
        }
        onBlurBlock?.();
      }}
    />
  );
}

export function PdfEditorView() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const versionId = searchParams.get('versionId') || '';
  const { state, saving, setSnapshot, showToast, openDialog, writeAction } = useJdih();

  const user = getCurrentUser(state);
  const allowed = isAnyDecider(state, user);

  const ver = versionId ? state.versions.find((v) => v.id === versionId && v.status !== 'DIHAPUS') : null;
  const doc = ver ? state.documents.find((d) => d.id === ver.document_id) : null;
  const canApplyToVersion = Boolean(
    ver &&
    doc &&
    ver.status === 'MENUNGGU_VERIFIKASI' &&
    canDecideDocument(state, user, doc) &&
    (user.is_super_admin || ver.created_by !== user.id)
  );

  const fileInputRef = useRef(null);
  const originalBytesRef = useRef(null);
  const canvasRef = useRef(null);
  const frameRef = useRef(null);
  const pendingDraftRef = useRef(new Map());
  const resizingRef = useRef(null);
  const basePagesTextRef = useRef([]);
  const requestedKeysRef = useRef(new Set());
  const liveCheckTimerRef = useRef(null);
  const [pdfDocProxy, setPdfDocProxy] = useState(null);

  const [sourceName, setSourceName] = useState('');
  const [loadingPdf, setLoadingPdf] = useState(false);
  const [isScanned, setIsScanned] = useState(false);
  const [pages, setPages] = useState([]);
  const [currentPageIdx, setCurrentPageIdx] = useState(0);
  const [selectedBlockId, setSelectedBlockId] = useState('');
  const [selectMode, setSelectMode] = useState('area');
  const [marquee, setMarquee] = useState(null);
  const [canvasDisplayWidth, setCanvasDisplayWidth] = useState(0);
  const [inlineColor, setInlineColor] = useState('#111827');
  const [filterMode, setFilterMode] = useState('FOCUSED');
  const [busyAction, setBusyAction] = useState('');
  const [dragItem, setDragItem] = useState(null);
  const [lastSavedAt, setLastSavedAt] = useState('');
  const [editorRegs, setEditorRegs] = useState({ loading: false, checked: false, items: [] });
  const [liveRegsByKey, setLiveRegsByKey] = useState({});
  const [checkingKeys, setCheckingKeys] = useState(() => new Set());

  async function buildEffectiveRegulationItems(targetPages, proxyOverride = null) {
    const activeProxy = proxyOverride || pdfDocProxy;
    const baseTexts = basePagesTextRef.current || [];
    const pageTexts = [];

    for (const pg of targetPages || []) {
      const hasModified = (pg.blocks || []).some((b) => b.modified);
      if (!hasModified) {
        const base = baseTexts[pg.pageIndex];
        const txt = typeof base === 'string' && base.trim() ? base : extractPageBlocksText(pg.blocks);
        if (txt) pageTexts.push(txt);
        continue;
      }
      if (pg.extracted !== false) {
        const txt = extractPageBlocksText(pg.blocks);
        if (txt) pageTexts.push(txt);
        continue;
      }
      if (activeProxy) {
        try {
          const { pageModel } = await extractSinglePdfPage(activeProxy, pg.pageIndex + 1);
          const merged = mergeBlocksIntoPage(pageModel, pg.blocks);
          const txt = extractPageBlocksText(merged.page.blocks);
          if (txt) pageTexts.push(txt);
          continue;
        } catch {}
      }
      const fallback = extractPageBlocksText(pg.blocks);
      if (fallback) pageTexts.push(fallback);
    }

    const coveredCount = (targetPages || []).length;
    for (let i = coveredCount; i < baseTexts.length; i += 1) {
      if (baseTexts[i]?.trim()) pageTexts.push(baseTexts[i]);
    }

    return extractRegulationsFromText(pageTexts.join('\n'));
  }

  async function scanPdfRegulations(rawBytes, targetVersionId, { recheckManual = false, effectiveItems = null } = {}) {
    if (!rawBytes && !Array.isArray(effectiveItems)) return;
    setEditorRegs((prev) => ({ ...prev, loading: true }));
    try {
      let items = effectiveItems;
      if (!Array.isArray(items)) {
        const extracted = await extractRegulationsFromPdfSource({ data: rawBytes });
        basePagesTextRef.current = extracted.pagesText || [];
        items = extracted.items;
      }
      if (!items.length && !Array.isArray(effectiveItems)) {
        setEditorRegs((prev) => ({
          loading: false,
          checked: true,
          items: targetVersionId ? prev.items : [],
        }));
        return;
      }
      if (targetVersionId) {
        const res = await api(versionPath(targetVersionId, '/regulations/sync'), 'POST', {
          items,
          sumber: 'AUTO_PDF',
          replaceAuto: true,
          recheckManual,
        });
        if (res?.state) setSnapshot(res.state);
        setEditorRegs((prev) => ({ ...prev, loading: false, checked: true }));
      } else {
        if (!items.length) {
          setEditorRegs({ loading: false, checked: true, items: [] });
          return;
        }
        const res = await api('regulations/check-preview', 'POST', {
          items,
          force: recheckManual,
        });
        const nextItems = Array.isArray(res?.items) ? res.items : [];
        setEditorRegs({
          loading: false,
          checked: true,
          items: nextItems,
        });
        setLiveRegsByKey((prev) => {
          const next = { ...prev };
          for (const it of nextItems) {
            if (it?.key) {
              next[it.key] = it;
              requestedKeysRef.current.add(it.key);
            }
          }
          return next;
        });
      }
    } catch {
      setEditorRegs((prev) => ({ ...prev, loading: false, checked: true }));
    }
  }

  useEffect(() => {
    if (!allowed) {
      router.replace('/403');
    }
  }, [allowed, router]);

  async function loadPdfBuffer(buffer, name) {
    setLoadingPdf(true);
    setSourceName(name);
    setSelectedBlockId('');
    setCurrentPageIdx(0);
    setLiveRegsByKey({});
    setCheckingKeys(new Set());
    requestedKeysRef.current = new Set();
    basePagesTextRef.current = [];
    pendingDraftRef.current = new Map();
    originalBytesRef.current = new Uint8Array(buffer.slice(0));

    try {
      const pdfjs = await import('pdfjs-dist');
      pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).href;
      const task = pdfjs.getDocument({
        data: new Uint8Array(buffer.slice(0)),
        cMapUrl: '/pdf-assets/cmaps/',
        cMapPacked: true,
        standardFontDataUrl: '/pdf-assets/standard_fonts/',
        wasmUrl: '/pdf-assets/wasm/',
        enableXfa: false,
        isEvalSupported: false,
        fontExtraProperties: true,
      });
      const proxy = await task.promise;
      const pageCount = proxy.numPages || 1;
      const first = await extractSinglePdfPage(proxy, 1);
      const page0 = first.pageModel;
      setIsScanned(first.charCount < 20);

      let restoredAt = '';
      let restoredCount = 0;
      const draftByPage = new Map();
      const draftKey = getDraftStorageKey(ver?.id, name);
      if (draftKey && typeof window !== 'undefined') {
        try {
          const raw = window.localStorage.getItem(draftKey);
          if (raw) {
            const parsed = JSON.parse(raw);
            for (const dp of parsed?.pages || []) {
              if (Array.isArray(dp?.blocks) && dp.blocks.length > 0) {
                draftByPage.set(dp.pageIndex, dp.blocks);
              }
            }
            restoredAt = parsed?.savedAt || '';
          }
        } catch {}
      }

      const merged0 = mergeBlocksIntoPage(page0, draftByPage.get(0));
      restoredCount += merged0.restoredCount;
      draftByPage.delete(0);

      const loadedPages = [merged0.page];
      for (let i = 1; i < pageCount; i += 1) {
        const savedForPage = draftByPage.get(i) || [];
        if (savedForPage.length > 0) {
          pendingDraftRef.current.set(i, savedForPage);
          restoredCount += savedForPage.length;
        }
        loadedPages.push({
          pageIndex: i,
          pageWidth: page0.pageWidth,
          pageHeight: page0.pageHeight,
          extracted: false,
          blocks: savedForPage.map((b) => ({ ...b, bgPatchDataUrl: null, modified: true })),
          rawItems: [],
        });
      }

      setPages(loadedPages);
      setLastSavedAt(restoredAt);
      if (restoredCount > 0) {
        showToast(`Draf lokal dipulihkan (${restoredCount} blok).`, 'success');
      }
      if (first.charCount < 20) {
        setSelectMode('area');
      }

      setPdfDocProxy((prev) => {
        prev?.destroy?.().catch(() => {});
        return proxy;
      });
      if (!first.isScanned) {
        void (async () => {
          try {
            const extracted = await extractRegulationsFromPdfSource({ data: buffer });
            basePagesTextRef.current = extracted.pagesText || [];
            if (restoredCount > 0) {
              const effectiveItems = await buildEffectiveRegulationItems(loadedPages, proxy);
              void scanPdfRegulations(buffer, ver?.id, { effectiveItems });
            } else {
              void scanPdfRegulations(buffer, ver?.id, { effectiveItems: extracted.items });
            }
          } catch {}
        })();
      } else {
        setEditorRegs({ loading: false, checked: true, items: [] });
      }
    } catch {
      showToast('Gagal membaca isi berkas PDF.', 'error');
    } finally {
      setLoadingPdf(false);
    }
  }

  useEffect(() => {
    if (!allowed || !ver) return;
    let cancelled = false;
    async function fetchVersionPdf() {
      setLoadingPdf(true);
      try {
        const pdfAtt = ver.attachments?.find((file) => file.kind === 'PDF');
        const fileTarget = pdfAtt?.id || (ver.metode === 'TEMPLATE' ? 'pdf' : 'scan');
        const cacheKey = pdfAtt?.id ? `${ver.id}:${pdfAtt.id}` : '';
        let buf = cacheKey ? pdfBufferCache.get(cacheKey) : null;
        if (!buf) {
          const res = await fetch(fileUrl(ver, fileTarget), { credentials: 'same-origin' });
          if (!res.ok) throw new Error('Berkas PDF tidak tersedia.');
          buf = await res.arrayBuffer();
          if (cacheKey) rememberPdfBuffer(cacheKey, buf);
        }
        if (!cancelled) {
          await loadPdfBuffer(buf, pdfAtt?.nama || `${ver.judul || 'Dokumen'}.pdf`);
        }
      } catch (err) {
        if (!cancelled) {
          showToast(err.message || 'Gagal memuat PDF pengajuan.', 'error');
          setLoadingPdf(false);
        }
      }
    }
    void fetchVersionPdf();
    return () => {
      cancelled = true;
    };
  }, [allowed, ver?.id]);

  useEffect(() => {
    if (!pdfDocProxy) return undefined;
    const targetPage = pages[currentPageIdx];
    if (!targetPage || targetPage.extracted !== false) return undefined;
    let active = true;

    async function extractSelectedPage() {
      try {
        const { charCount, pageModel } = await extractSinglePdfPage(pdfDocProxy, currentPageIdx + 1);
        if (!active) return;
        if (charCount >= 20) setIsScanned(false);
        const pendingBlocks = pendingDraftRef.current.get(currentPageIdx);
        pendingDraftRef.current.delete(currentPageIdx);
        const merged = mergeBlocksIntoPage(pageModel, pendingBlocks);
        setPages((prev) =>
          prev.map((pg, idx) => (idx === currentPageIdx ? { ...merged.page, extracted: true } : pg))
        );
      } catch {}
    }

    void extractSelectedPage();
    return () => {
      active = false;
    };
  }, [pdfDocProxy, currentPageIdx, pages[currentPageIdx]?.extracted]);

  useEffect(() => {
    return () => {
      pdfDocProxy?.destroy?.().catch(() => {});
    };
  }, [pdfDocProxy]);

  useEffect(() => {
    if (loadingPdf || !pdfDocProxy || !canvasRef.current) return undefined;
    let active = true;
    let renderTask = null;

    async function renderCurrentPage() {
      try {
        const page = await pdfDocProxy.getPage(currentPageIdx + 1);
        if (!active || !canvasRef.current) return;
        const baseVp = page.getViewport({ scale: 1.45 });
        const dpr = Math.min(
          window.devicePixelRatio || 1,
          2,
          Math.sqrt(6000000 / Math.max(1, baseVp.width * baseVp.height))
        );
        const viewport = page.getViewport({ scale: 1.45 * dpr });
        const canvas = canvasRef.current;
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        const ctx = canvas.getContext('2d');
        renderTask = page.render({ canvasContext: ctx, viewport });
        await renderTask.promise;
        if (!active || !canvasRef.current) return;

        setPages((prev) =>
          prev.map((pg, idx) => {
            if (idx !== currentPageIdx) return pg;
            const needsSampling = pg.blocks.some((b) => !b.colorsSampled);
            if (!needsSampling) return pg;
            return {
              ...pg,
              blocks: pg.blocks.map((b) => {
                if (b.colorsSampled) return b;
                const sampled = sampleBlockColorsFromCanvas(canvas, pg.pageWidth, pg.pageHeight, b.box);
                return {
                  ...b,
                  colorsSampled: true,
                  bgColor: b.modified ? b.bgColor : sampled.bgColor,
                  textColor: b.modified ? b.textColor : sampled.textColor,
                  originalStyle: {
                    ...(b.originalStyle || {}),
                    bgColor: sampled.bgColor,
                    textColor: sampled.textColor,
                  },
                };
              }),
            };
          })
        );
      } catch {}
    }

    void renderCurrentPage();
    return () => {
      active = false;
      renderTask?.cancel?.();
    };
  }, [pdfDocProxy, currentPageIdx, loadingPdf]);

  const currentPage = pages[currentPageIdx] || null;

  useEffect(() => {
    const el = frameRef.current;
    if (!el) return undefined;
    const measure = () => {
      if (el.clientWidth > 0) setCanvasDisplayWidth(el.clientWidth);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [currentPage?.pageIndex, loadingPdf]);

  const previewScale = currentPage && canvasDisplayWidth ? canvasDisplayWidth / currentPage.pageWidth : 1;

  const modifiedCount = useMemo(
    () => pages.reduce((sum, pg) => sum + pg.blocks.filter((b) => b.modified).length, 0),
    [pages]
  );

  const visibleBlocks = useMemo(() => {
    if (!currentPage) return [];
    let filtered;
    if (filterMode === 'MODIFIED') filtered = currentPage.blocks.filter((b) => b.modified);
    else if (filterMode === 'LIST') filtered = currentPage.blocks.filter((b) => b.type === 'list');
    // FOCUSED (default): hanya Daftar Bernomor + Blok Area yang dibuat + blok lain yang sedang dipilih/diubah
    else {
      filtered = currentPage.blocks.filter(
        (b) => b.type === 'list' || b.isCustomArea || b.modified || b.id === selectedBlockId
      );
    }
    return filtered
      .map((block, index) => ({ block, index }))
      .sort((a, b) => ((b.block.editedAt || 0) - (a.block.editedAt || 0)) || (a.index - b.index))
      .map((entry) => entry.block);
  }, [currentPage, filterMode, selectedBlockId]);

  if (!allowed) return null;

  function applyFormat(cmd) {
    document.execCommand(cmd, false, null);
  }

  function recomputeBoxIfAuto(block, pageWidth) {
    if (!block || block.type !== 'line' || !block.autoExpand || block.manualWidth || block.align === 'justify') {
      return block;
    }
    const nextBox = computeFlexibleLineBox(block, block.html, pageWidth);
    if (Math.abs(nextBox.x - block.box.x) > 0.5 || Math.abs(nextBox.width - block.box.width) > 0.5) {
      return { ...block, box: nextBox, bgPatchDataUrl: null };
    }
    return block;
  }

  function touchBlockOrder(blockId) {
    if (!blockId) return;
    const nowTs = Date.now();
    setPages((prev) =>
      prev.map((pg, idx) =>
        idx !== currentPageIdx
          ? pg
          : {
              ...pg,
              blocks: pg.blocks.map((b) => (b.id === blockId ? { ...b, editedAt: nowTs } : b)),
            }
      )
    );
  }

  function updateBlockInPage(blockId, updater, { bumpOrder = true } = {}) {
    setPages((prev) =>
      prev.map((pg, idx) =>
        idx !== currentPageIdx
          ? pg
          : {
              ...pg,
              blocks: pg.blocks.map((b) => {
                if (b.id !== blockId) return b;
                let next = updater(b);
                if (bumpOrder && next.modified) {
                  next = { ...next, editedAt: Date.now() };
                }
                if (next.modified && next.type === 'line') {
                  next = recomputeBoxIfAuto(next, pg.pageWidth);
                }
                if (next.modified && !next.bgPatchDataUrl && canvasRef.current) {
                  const patch = extractCleanBackgroundPatch(canvasRef.current, pg.pageWidth, pg.pageHeight, next.box);
                  if (patch) return { ...next, bgPatchDataUrl: patch };
                }
                return next;
              }),
            }
      )
    );
  }

  function resetBlock(blockId) {
    updateBlockInPage(blockId, (b) => {
      const orig = b.originalStyle || {};
      const origBox = b.originalBox ? { ...b.originalBox } : b.box;
      if (b.type === 'list') {
        return {
          ...b,
          modified: false,
          editedAt: 0,
          box: origBox,
          bgPatchDataUrl: null,
          fontSize: orig.fontSize ?? b.fontSize,
          lineHeight: orig.lineHeight ?? b.lineHeight,
          numColWidth: orig.numColWidth ?? b.numColWidth,
          itemGap: orig.itemGap ?? b.itemGap,
          align: orig.align ?? b.align,
          fontFamily: orig.fontFamily ?? b.fontFamily,
          textColor: orig.textColor ?? b.textColor,
          bgColor: orig.bgColor ?? b.bgColor,
          bgMode: orig.bgMode ?? 'auto',
          items: (b.originalItems || []).map((it) => ({ ...it })),
        };
      }
      return {
        ...b,
        modified: false,
        editedAt: 0,
        manualWidth: false,
        autoExpand: orig.autoExpand ?? true,
        box: origBox,
        bgPatchDataUrl: null,
        fontSize: orig.fontSize ?? b.fontSize,
        fontFamily: orig.fontFamily ?? b.fontFamily,
        textColor: orig.textColor ?? b.textColor,
        bgColor: orig.bgColor ?? b.bgColor,
        bgMode: orig.bgMode ?? 'auto',
        align: orig.align ?? b.align,
        html: b.originalHtml,
      };
    }, { bumpOrder: false });
  }

  function removeCustomBlock(blockId) {
    setPages((prev) =>
      prev.map((pg, idx) =>
        idx !== currentPageIdx
          ? pg
          : {
              ...pg,
              blocks: pg.blocks.filter((b) => b.id !== blockId),
            }
      )
    );
    if (selectedBlockId === blockId) {
      setSelectedBlockId('');
    }
  }

  function updateLineHtml(blockId, html) {
    updateBlockInPage(blockId, (b) => ({
      ...b,
      html,
      modified: html !== b.originalHtml,
    }), { bumpOrder: false });
  }

  function updateListItemHtml(blockId, itemId, html) {
    updateBlockInPage(blockId, (b) => ({
      ...b,
      modified: true,
      items: b.items.map((it) => (it.id === itemId ? { ...it, html } : it)),
    }), { bumpOrder: false });
  }

  function moveListItem(blockId, fromIdx, toIdx) {
    updateBlockInPage(blockId, (b) => {
      if (toIdx < 0 || toIdx >= b.items.length || fromIdx === toIdx) return b;
      const nextItems = [...b.items];
      const [moved] = nextItems.splice(fromIdx, 1);
      nextItems.splice(toIdx, 0, moved);
      return { ...b, modified: true, items: nextItems };
    });
  }

  function addListItem(blockId) {
    updateBlockInPage(blockId, (b) => ({
      ...b,
      modified: true,
      items: [...b.items, { id: makeItemId(), origNum: null, html: 'Butir peraturan baru…', originalHtml: '' }],
    }));
  }

  function removeListItem(blockId, itemId) {
    updateBlockInPage(blockId, (b) => {
      if (b.items.length <= 1) return b;
      return {
        ...b,
        modified: true,
        items: b.items.filter((it) => it.id !== itemId),
      };
    });
  }

  function findDuplicateRegIndex(items, excludeIdx, targetKey) {
    if (!Array.isArray(items) || !targetKey) return -1;
    for (let i = 0; i < items.length; i += 1) {
      if (i === excludeIdx) continue;
      const regs = extractRegulationsFromText(stripHtmlToText(items[i]?.html));
      if (regs.some((r) => r.key === targetKey)) return i;
    }
    return -1;
  }

  function handleAutoReplaceListItem(blockId, itemId, originalHtml, replacement) {
    updateListItemHtml(blockId, itemId, buildReplacedItemHtml(originalHtml, replacement));
    touchBlockOrder(blockId);
    showToast('Teks diperbarui ke peraturan pengganti. Status sedang dicek…', 'success');
  }

  function handleAutoReplaceLineBlock(blockId, originalHtml, replacement) {
    updateLineHtml(blockId, buildReplacedItemHtml(originalHtml, replacement));
    touchBlockOrder(blockId);
    showToast('Teks diperbarui ke peraturan pengganti. Status sedang dicek…', 'success');
  }

  function selectBlock(blockId) {
    setSelectedBlockId(blockId);
    touchBlockOrder(blockId);
    setTimeout(() => {
      document.getElementById(`editor-block-${blockId}`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }, 30);
  }

  async function handleLocalFile(file) {
    if (!file) return;
    if (!/\.pdf$/i.test(file.name)) {
      showToast('Pilih berkas berformat PDF (.pdf).', 'error');
      return;
    }
    const buf = await file.arrayBuffer();
    await loadPdfBuffer(buf, file.name);
  }

  function handleResizeStart(e, block) {
    e.stopPropagation();
    e.preventDefault();
    if (!currentPage || !previewScale) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    resizingRef.current = {
      pointerId: e.pointerId,
      blockId: block.id,
      startClientX: e.clientX,
      startWidth: block.box.width,
      x: block.box.x,
      pageWidth: currentPage.pageWidth,
      scale: previewScale,
    };
  }

  function handleResizeMove(e) {
    const rs = resizingRef.current;
    if (!rs || rs.pointerId !== e.pointerId) return;
    e.stopPropagation();
    const deltaPts = (e.clientX - rs.startClientX) / rs.scale;
    const maxW = Math.max(24, rs.pageWidth - rs.x - 12);
    const nextWidth = Math.max(24, Math.min(maxW, Math.round((rs.startWidth + deltaPts) * 100) / 100));
    setPages((prev) =>
      prev.map((pg, idx) =>
        idx !== currentPageIdx
          ? pg
          : {
              ...pg,
              blocks: pg.blocks.map((b) =>
                b.id !== rs.blockId
                  ? b
                  : { ...b, modified: true, manualWidth: true, autoExpand: false, box: { ...b.box, width: nextWidth } }
              ),
            }
      )
    );
  }

  function finishResize(e) {
    const rs = resizingRef.current;
    if (!rs || (e?.pointerId !== undefined && rs.pointerId !== e.pointerId)) return;
    e?.stopPropagation?.();
    resizingRef.current = null;
    if (!canvasRef.current) return;
    setPages((prev) =>
      prev.map((pg, idx) =>
        idx !== currentPageIdx
          ? pg
          : {
              ...pg,
              blocks: pg.blocks.map((b) => {
                if (b.id !== rs.blockId) return b;
                const patch = extractCleanBackgroundPatch(canvasRef.current, pg.pageWidth, pg.pageHeight, b.box);
                return { ...b, editedAt: Date.now(), bgPatchDataUrl: patch || null };
              }),
            }
      )
    );
  }

  function getRelativeCoords(e) {
    const el = frameRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    return { x, y, width: rect.width, height: rect.height };
  }

  function handleCanvasPointerDown(e) {
    if (selectMode !== 'area' || !currentPage) return;
    if (e.button !== 0) return;
    const pt = getRelativeCoords(e);
    if (!pt) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setMarquee({ startX: pt.x, startY: pt.y, curX: pt.x, curY: pt.y });
  }

  function handleCanvasPointerMove(e) {
    if (!marquee) return;
    const pt = getRelativeCoords(e);
    if (!pt) return;
    setMarquee((prev) => (prev ? { ...prev, curX: pt.x, curY: pt.y } : null));
  }

  function handleCanvasPointerUp(e) {
    if (!marquee || !currentPage) return;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    const el = frameRef.current;
    const rect = el?.getBoundingClientRect();
    const minX = Math.min(marquee.startX, marquee.curX);
    const maxX = Math.max(marquee.startX, marquee.curX);
    const minY = Math.min(marquee.startY, marquee.curY);
    const maxY = Math.max(marquee.startY, marquee.curY);
    setMarquee(null);

    if (!rect || (maxX - minX) * rect.width < 10 || (maxY - minY) * rect.height < 8) {
      // Short click in area mode: select underlying numbered list or custom area if clicked
      const clickX = marquee.startX * currentPage.pageWidth;
      const clickY = currentPage.pageHeight * (1 - marquee.startY);
      const hit = currentPage.blocks.find(
        (b) =>
          (b.type === 'list' || b.isCustomArea || b.modified) &&
          clickX >= b.box.x &&
          clickX <= b.box.x + b.box.width &&
          clickY >= b.box.yBottom &&
          clickY <= b.box.yTop
      );
      if (hit) selectBlock(hit.id);
      return;
    }

    const rawBox = {
      x: Math.max(8, minX * currentPage.pageWidth),
      width: Math.max(24, (maxX - minX) * currentPage.pageWidth),
      yTop: currentPage.pageHeight * (1 - minY),
      yBottom: currentPage.pageHeight * (1 - maxY),
    };
    const draftBlock = createAreaBlockFromSelection(currentPage, rawBox, null, null);
    const sampled = sampleBlockColorsFromCanvas(canvasRef.current, currentPage.pageWidth, currentPage.pageHeight, draftBlock.box);
    const bgPatch = extractCleanBackgroundPatch(canvasRef.current, currentPage.pageWidth, currentPage.pageHeight, draftBlock.box);
    const newBlock = {
      ...draftBlock,
      editedAt: Date.now(),
      textColor: sampled.textColor,
      bgColor: sampled.bgColor,
      bgPatchDataUrl: bgPatch,
      originalStyle: {
        ...draftBlock.originalStyle,
        textColor: sampled.textColor,
        bgColor: sampled.bgColor,
      },
    };

    setPages((prev) =>
      prev.map((pg, idx) =>
        idx !== currentPageIdx ? pg : { ...pg, blocks: [newBlock, ...pg.blocks] }
      )
    );
    setSelectedBlockId(newBlock.id);
    showToast('Area dipilih — ganti teks di panel kanan.', 'success');
    setTimeout(() => {
      document.getElementById(`editor-block-${newBlock.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }, 60);
  }

  async function handleSaveDraft() {
    const draftKey = getDraftStorageKey(ver?.id, sourceName);
    if (!draftKey || typeof window === 'undefined') {
      showToast('Tidak ada berkas PDF aktif untuk disimpan.', 'error');
      return;
    }
    const serialized = serializeDraftPages(pages);
    if (serialized.length === 0) {
      try {
        window.localStorage.removeItem(draftKey);
      } catch {}
      setLastSavedAt('');
      showToast('Belum ada perubahan untuk disimpan sebagai draf.', 'info');
      return;
    }
    let savedAt = '';
    try {
      savedAt = new Date().toISOString();
      window.localStorage.setItem(draftKey, JSON.stringify({ savedAt, pages: serialized }));
      setLastSavedAt(savedAt);
    } catch {
      showToast('Gagal menyimpan draf di penyimpanan browser.', 'error');
      return;
    }

    if (ver?.id && canApplyToVersion && !isScanned) {
      setBusyAction('draft');
      try {
        const effectiveItems = await buildEffectiveRegulationItems(pages);
        const res = await api(versionPath(ver.id, '/regulations/sync'), 'POST', {
          items: effectiveItems,
          sumber: 'AUTO_PDF',
          replaceAuto: true,
          recheckManual: false,
        });
        if (res?.state) setSnapshot(res.state);
        showToast('Draf edit disimpan & status dasar hukum diperbarui.', 'success');
      } catch {
        showToast('Draf lokal disimpan, tetapi gagal memperbarui status dasar hukum di server.', 'error');
      } finally {
        setBusyAction('');
      }
      return;
    }
    showToast('Draf edit disimpan di browser. Aman jika sesi timeout/refresh.', 'success');
  }

  async function handleDownloadPdf() {
    if (!originalBytesRef.current || busyAction) return;
    setBusyAction('download');
    try {
      const bytes = await applyOverlaysToOriginalPdf(originalBytesRef.current, pages);
      const blob = new Blob([bytes], { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const baseName = (sourceName || 'Dokumen-Edit').replace(/\.pdf$/i, '');
      a.href = url;
      a.download = `${baseName}-edited.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast('PDF hasil edit berhasil diunduh.', 'success');
    } catch (err) {
      showToast(err.message || 'Gagal menyimpan perubahan ke PDF.', 'error');
    } finally {
      setBusyAction('');
    }
  }

  async function handleApplyAndApprove() {
    if (!canApplyToVersion || !originalBytesRef.current || busyAction || saving) return;
    const trimmedNomor = String(ver.nomor || '').trim();
    if (!trimmedNomor) {
      showToast('Nomor dokumen resmi wajib diisi di halaman Verifikasi sebelum menerbitkan.', 'error');
      return;
    }

    const ok = await openDialog({
      title: 'Setujui & Terbitkan Dokumen',
      body: (
        <>
          <p>
            {modifiedCount > 0 ? (
              <>
                <strong>{modifiedCount} blok perubahan</strong> akan ditimpa langsung ke PDF asli, lalu dokumen{' '}
              </>
            ) : (
              'Dokumen '
            )}
            <strong>{ver.judul}</strong> (<span className="tabular">{trimmedNomor}</span> · Rev {ver.revisi_label}) akan langsung diterbitkan dan dapat dibaca seluruh staf.
          </p>
          <p><strong>Mulai berlaku pada {formatDateID(ver.tgl_berlaku)}.</strong></p>
        </>
      ),
      confirmLabel: modifiedCount > 0 ? 'Ya, Terapkan & Terbitkan' : 'Ya, Setujui & Terbitkan',
    });
    if (!ok) return;

    setBusyAction('apply');
    try {
      if (modifiedCount > 0) {
        const bytes = await applyOverlaysToOriginalPdf(originalBytesRef.current, pages);
        const baseName = (sourceName || ver.judul || 'dokumen').replace(/\.pdf$/i, '').replace(/[^\w.-]+/g, '-');
        const pdfFile = new File([bytes], `${baseName}-edited.pdf`, { type: 'application/pdf' });
        await uploadChunkedFile({
          version: ver,
          file: pdfFile,
          kind: 'PDF',
          onState: setSnapshot,
        });
        await scanPdfRegulations(bytes, ver.id);
        const draftKey = getDraftStorageKey(ver?.id, sourceName);
        if (draftKey && typeof window !== 'undefined') {
          try {
            window.localStorage.removeItem(draftKey);
          } catch {}
        }
        setLastSavedAt('');
      }
      await writeAction(
        versionPath(ver.id, '/review'),
        'POST',
        { aksi: 'SETUJUI', nomor: trimmedNomor, submitted_at: ver.submitted_at },
        'Dokumen diterbitkan',
        () => router.push(`/dokumen/${doc.id}`)
      );
    } catch (err) {
      showToast(err.message || 'Gagal menerapkan PDF atau menerbitkan dokumen.', 'error');
    } finally {
      setBusyAction('');
    }
  }

  const unit = doc ? getUnit(state, doc.unit_id) : null;

  const detectedRegs = useMemo(() => {
    const raw = ver?.id
      ? getVersionRegulations(state, ver.id).map(({ reg }) => reg)
      : editorRegs.items;
    const score = (s) => (isRevokedStatus(s) ? 0 : s === 'DIUBAH' ? 1 : s === 'PERLU_CEK_MANUAL' ? 2 : 3);
    return [...raw].sort((a, b) => score(a.status) - score(b.status));
  }, [ver?.id, state, editorRegs.items]);

  const revokedRegCount = detectedRegs.filter((r) => isRevokedStatus(r.status)).length;

  const detectedRegsByKey = useMemo(() => {
    const map = new Map(detectedRegs.map((r) => [r.key, r]));
    for (const [k, v] of Object.entries(liveRegsByKey)) {
      if (v) map.set(k, v);
    }
    return map;
  }, [detectedRegs, liveRegsByKey]);

  useEffect(() => {
    if (liveCheckTimerRef.current) {
      clearTimeout(liveCheckTimerRef.current);
      liveCheckTimerRef.current = null;
    }
    if (editorRegs.loading || !pages.length) return undefined;

    const citationsByKey = new Map();
    for (const pg of pages) {
      for (const b of pg.blocks || []) {
        if (b.type !== 'list' && !b.modified) continue;
        const text = b.type === 'list'
          ? (b.items || []).map((it) => stripHtmlToText(it.html)).join('\n')
          : stripHtmlToText(b.html);
        if (!text) continue;
        for (const c of extractRegulationsFromText(text)) {
          if (!citationsByKey.has(c.key)) citationsByKey.set(c.key, c);
        }
      }
    }

    const missing = [];
    for (const [key, c] of citationsByKey.entries()) {
      if (!detectedRegsByKey.has(key) && !requestedKeysRef.current.has(key)) {
        missing.push(c);
      }
    }
    if (!missing.length) return undefined;

    const batch = missing.slice(0, 20);
    liveCheckTimerRef.current = setTimeout(async () => {
      const batchKeys = batch.map((c) => c.key);
      for (const k of batchKeys) requestedKeysRef.current.add(k);
      setCheckingKeys((prev) => {
        const next = new Set(prev);
        for (const k of batchKeys) next.add(k);
        return next;
      });
      try {
        const res = await api('regulations/check-preview', 'POST', { items: batch, force: true });
        let checkedItems = Array.isArray(res?.items) ? res.items : [];
        const networkFailed = checkedItems.filter((it) => it && it.status === 'PERLU_CEK_MANUAL' && !it.checked_at);
        if (networkFailed.length) {
          await new Promise((r) => setTimeout(r, 1500));
          try {
            const retryRes = await api('regulations/check-preview', 'POST', { items: networkFailed, force: true });
            const retryItems = Array.isArray(retryRes?.items) ? retryRes.items : [];
            if (retryItems.length) {
              const retryByKey = new Map(retryItems.map((it) => [it.key, it]));
              checkedItems = checkedItems.map((it) => retryByKey.get(it.key) || it);
            }
          } catch {}
        }
        if (checkedItems.length) {
          setLiveRegsByKey((prev) => {
            const next = { ...prev };
            for (const it of checkedItems) {
              if (it?.key) next[it.key] = it;
            }
            return next;
          });
        }
      } catch {
        // biarkan fallback status berjalan
      } finally {
        setCheckingKeys((prev) => {
          const next = new Set(prev);
          for (const k of batchKeys) next.delete(k);
          return next;
        });
      }
    }, 900);

    return () => {
      if (liveCheckTimerRef.current) {
        clearTimeout(liveCheckTimerRef.current);
        liveCheckTimerRef.current = null;
      }
    };
  }, [pages, detectedRegsByKey, editorRegs.loading]);

  function getItemRegulations(html) {
    const plain = stripHtmlToText(html);
    if (!plain) return [];
    return extractRegulationsFromText(plain).map((c) => {
      const matched = detectedRegsByKey.get(c.key);
      if (matched) return matched;
      const isPending = editorRegs.loading || checkingKeys.has(c.key) || !requestedKeysRef.current.has(c.key);
      return {
        ...c,
        status: isPending ? 'BELUM_DICEK' : 'PERLU_CEK_MANUAL',
        _checking: isPending,
      };
    });
  }

  async function handleRecheckSingleReg(reg) {
    if (!reg?.key || checkingKeys.has(reg.key)) return;
    requestedKeysRef.current.add(reg.key);
    setCheckingKeys((prev) => {
      const next = new Set(prev);
      next.add(reg.key);
      return next;
    });
    try {
      const res = await api('regulations/check-preview', 'POST', { items: [reg], force: true });
      const item = Array.isArray(res?.items) ? res.items[0] : null;
      if (item?.key) {
        setLiveRegsByKey((prev) => ({ ...prev, [item.key]: item }));
      }
    } catch {
      showToast('Gagal mengecek ulang status peraturan ke BPK/Kemenkes.', 'error');
    } finally {
      setCheckingKeys((prev) => {
        const next = new Set(prev);
        next.delete(reg.key);
        return next;
      });
    }
  }

  async function handleRecheckStatus() {
    if (!originalBytesRef.current || editorRegs.loading || busyAction) return;
    requestedKeysRef.current = new Set();
    const effectiveItems = await buildEffectiveRegulationItems(pages);
    await scanPdfRegulations(originalBytesRef.current, ver?.id, {
      recheckManual: true,
      effectiveItems,
    });
    if (ver?.id) {
      setLiveRegsByKey({});
    }
  }

  return (
    <>
      <div className="page-header">
        <div>
          {ver ? (
            <Link href={`/verifikasi/${ver.id}`} className="btn btn-ghost btn-compact back-link">
              <Icon name="arrowLeft" />
              <span>Kembali ke Verifikasi</span>
            </Link>
          ) : null}
          <h1 className="page-title">Live Editor PDF</h1>
        </div>
        <div className="page-actions">
          <input
            ref={fileInputRef}
            type="file"
            accept=".pdf,application/pdf"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) handleLocalFile(f);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            className="btn btn-secondary"
            disabled={loadingPdf || Boolean(busyAction)}
            onClick={() => fileInputRef.current?.click()}
          >
            <Icon name="upload" size={16} />
            <span>Buka PDF Lokal</span>
          </button>
        </div>
      </div>

      {isScanned ? (
        <div className="notice-banner info" role="status">
          <div>
            <strong>PDF terdeteksi sebagai hasil scan gambar</strong>
            <p>Ekstraksi teks otomatis tidak tersedia tanpa OCR, namun Anda tetap dapat mengedit secara manual menggunakan mode <strong>Blok Area (Tarik Kotak)</strong> lalu ketik teks pengganti di panel kanan. Latar dan watermark akan dibersihkan otomatis.</p>
          </div>
        </div>
      ) : null}

      <section className="surface-panel pdf-editor-shell">
        {loadingPdf ? (
          <p className="empty-state" role="status">Memuat PDF asli secara lokal…</p>
        ) : !currentPage ? (
          <div className="empty-state">
            <Icon name="doc" />
            <h3>Belum ada PDF yang dibuka</h3>
            <p>Klik <strong>Buka PDF Lokal</strong> di atas atau buka halaman ini dari tombol <strong>Edit PDF</strong> pada halaman verifikasi dokumen.</p>
          </div>
        ) : (
          <div className="pdf-editor-workspace with-preview">
            <aside className="pdf-editor-preview" aria-label="Pratinjau live di atas PDF asli">
              <div className="pdf-page-nav">
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <button
                    type="button"
                    className="btn btn-secondary btn-compact"
                    disabled={currentPageIdx === 0}
                    onClick={() => setCurrentPageIdx((i) => Math.max(0, i - 1))}
                  >
                    ‹ Sebelumnya
                  </button>
                  <span className="tabular meta-label-sm">
                    Hal {currentPageIdx + 1} / {pages.length}
                  </span>
                  <button
                    type="button"
                    className="btn btn-secondary btn-compact"
                    disabled={currentPageIdx >= pages.length - 1}
                    onClick={() => setCurrentPageIdx((i) => Math.min(pages.length - 1, i + 1))}
                  >
                    Berikutnya ›
                  </button>
                </div>
                <div className="pdf-mode-toggle" role="group" aria-label="Mode pilih pada PDF">
                  <button
                    type="button"
                    className={`btn btn-compact ${selectMode === 'area' ? 'btn-primary' : 'btn-secondary'}`}
                    onClick={() => setSelectMode('area')}
                  >
                    Blok Area (Tarik Kotak)
                  </button>
                  <button
                    type="button"
                    className={`btn btn-compact ${selectMode === 'block' ? 'btn-primary' : 'btn-secondary'}`}
                    disabled={isScanned}
                    title={isScanned ? 'Pilih Baris hanya untuk PDF berbasis teks' : 'Pilih baris teks otomatis'}
                    onClick={() => {
                      setSelectMode('block');
                      setMarquee(null);
                    }}
                  >
                    Pilih Baris
                  </button>
                </div>
              </div>

              <div className="pdf-canvas-stage">
                <div
                  ref={frameRef}
                  className={`pdf-canvas-frame${selectMode === 'area' ? ' is-area-mode' : ''}`}
                  style={{ aspectRatio: `${currentPage.pageWidth} / ${currentPage.pageHeight}` }}
                  onPointerDown={handleCanvasPointerDown}
                  onPointerMove={handleCanvasPointerMove}
                  onPointerUp={handleCanvasPointerUp}
                  onPointerCancel={() => setMarquee(null)}
                  onLostPointerCapture={() => setMarquee(null)}
                >
                  <canvas ref={canvasRef} className="pdf-canvas-el" />
                  <div className="pdf-overlay-layer">
                    {currentPage.blocks
                      .filter((b) => selectMode === 'block' || b.type === 'list' || b.isCustomArea || b.modified)
                      .map((block) => {
                      const leftPct = (block.box.x / currentPage.pageWidth) * 100;
                      const topPct = ((currentPage.pageHeight - block.box.yTop) / currentPage.pageHeight) * 100;
                      const widthPct = (block.box.width / currentPage.pageWidth) * 100;
                      const heightPct = ((block.box.yTop - block.box.yBottom) / currentPage.pageHeight) * 100;
                      const isSelected = selectedBlockId === block.id;
                      const cssFamily = resolveCssFontFamily(block.fontFamily);
                      const overlayBgStyle =
                        block.bgMode === 'transparent'
                          ? { backgroundColor: 'transparent' }
                          : block.bgMode === 'white'
                            ? { backgroundColor: '#ffffff' }
                            : block.bgPatchDataUrl
                              ? {
                                  backgroundColor: block.bgColor || '#ffffff',
                                  backgroundImage: `url(${block.bgPatchDataUrl})`,
                                  backgroundSize: '100% 100%',
                                  backgroundRepeat: 'no-repeat',
                                }
                              : { backgroundColor: block.bgColor || '#ffffff' };
                      const liveFontPx = Math.max(6, (block.fontSize || 11) * previewScale);
                      const isMultiLine = block.type === 'list' || /<br\s*\/?>/i.test(block.html || '');
                      const liveLineHeightPx = isMultiLine
                        ? Math.max(liveFontPx * 1.05, (block.lineHeight || (block.fontSize || 11) * 1.35) * previewScale)
                        : liveFontPx * 1.12;
                      const liveNumColPx = Math.max(10, (block.numColWidth || (block.fontSize || 11) * 1.8) * previewScale);
                      const liveItemGapPx = Math.max(0, (block.itemGap ?? 2) * previewScale);
                      const lineTopShiftPx = Math.max(0, 0.5 * liveLineHeightPx - 0.534 * liveFontPx);

                      return (
                        <div
                          key={block.id}
                          role="button"
                          tabIndex={0}
                          className={`pdf-overlay-box${block.modified ? ' is-modified' : ''}${isSelected ? ' is-selected' : ''}`}
                          style={{
                            left: `${leftPct}%`,
                            top: `${topPct}%`,
                            width: `${widthPct}%`,
                            ...(block.type === 'list'
                              ? { height: `${heightPct}%` }
                              : { minHeight: `${heightPct}%` }),
                            fontFamily: cssFamily,
                            ...(block.modified
                              ? {
                                  fontSize: `${liveFontPx}px`,
                                  lineHeight: `${liveLineHeightPx}px`,
                                  fontWeight: block.bold ? 700 : 400,
                                  fontStyle: block.italic ? 'italic' : 'normal',
                                  color: block.textColor || '#111827',
                                  ...overlayBgStyle,
                                }
                              : {}),
                          }}
                          title={block.type === 'list' ? 'Klik untuk ubah urutan / edit daftar bernomor' : 'Klik untuk edit teks ini'}
                          onClick={() => selectBlock(block.id)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              selectBlock(block.id);
                            }
                          }}
                        >
                          {block.modified ? (
                            block.type === 'list' ? (
                              <FitListOverlay
                                items={block.items}
                                listStyle={block.listStyle || 'decimal'}
                                fontPx={liveFontPx}
                                lineHeightPx={liveLineHeightPx}
                                numColPx={liveNumColPx}
                                itemGapPx={liveItemGapPx}
                                align={block.align || 'left'}
                              />
                            ) : (
                              <div
                                style={{
                                  textAlign: block.align || 'left',
                                  marginTop: `${-lineTopShiftPx}px`,
                                }}
                                dangerouslySetInnerHTML={{ __html: block.html }}
                              />
                            )
                          ) : null}
                          {isSelected ? (
                            <span
                              className="pdf-resize-handle"
                              role="separator"
                              aria-orientation="vertical"
                              aria-label="Tarik untuk atur lebar kotak"
                              title="Tarik untuk atur lebar kotak"
                              onPointerDown={(e) => handleResizeStart(e, block)}
                              onPointerMove={handleResizeMove}
                              onPointerUp={finishResize}
                              onPointerCancel={finishResize}
                              onLostPointerCapture={finishResize}
                              onClick={(e) => e.stopPropagation()}
                            />
                          ) : null}
                        </div>
                      );
                    })}
                    {marquee ? (
                      <div
                        className="pdf-marquee-box"
                        style={{
                          left: `${Math.min(marquee.startX, marquee.curX) * 100}%`,
                          top: `${Math.min(marquee.startY, marquee.curY) * 100}%`,
                          width: `${Math.abs(marquee.curX - marquee.startX) * 100}%`,
                          height: `${Math.abs(marquee.curY - marquee.startY) * 100}%`,
                        }}
                      />
                    ) : null}
                  </div>
                </div>
              </div>
            </aside>

            <div className="pdf-editor-pane">
              <div className="pdf-editor-toolbar" role="toolbar" aria-label="Alat format teks">
                <div className="pdf-toolbar-group">
                  <button type="button" className="btn btn-ghost btn-compact" title="Tebal (Bold)" onMouseDown={(e) => { e.preventDefault(); applyFormat('bold'); }}>
                    <strong>B</strong>
                  </button>
                  <button type="button" className="btn btn-ghost btn-compact" title="Miring (Italic)" onMouseDown={(e) => { e.preventDefault(); applyFormat('italic'); }}>
                    <em>I</em>
                  </button>
                  <button type="button" className="btn btn-ghost btn-compact" title="Garis bawah (Underline)" onMouseDown={(e) => { e.preventDefault(); applyFormat('underline'); }}>
                    <u>U</u>
                  </button>
                  <label className="pdf-toolbar-group" title="Warna teks terpilih">
                    <span className="meta-label-sm">Warna:</span>
                    <input
                      type="color"
                      aria-label="Warna teks terpilih"
                      className="pdf-color-input"
                      value={inlineColor}
                      onChange={(e) => {
                        setInlineColor(e.target.value);
                        document.execCommand('foreColor', false, e.target.value);
                      }}
                    />
                  </label>
                </div>

                <div className="pdf-toolbar-group">
                  {revokedRegCount > 0 ? (
                    <span className="status-pill status-danger">{revokedRegCount} Dicabut</span>
                  ) : null}
                  {!isScanned ? (
                    <button
                      type="button"
                      className="btn btn-ghost btn-compact"
                      title="Cek ulang status dasar hukum ke JDIH BPK & Kemenkes"
                      disabled={editorRegs.loading || Boolean(busyAction)}
                      onClick={handleRecheckStatus}
                    >
                      <Icon name="search" size={14} />
                      <span>{editorRegs.loading ? 'Mengecek…' : 'Cek Status'}</span>
                    </button>
                  ) : null}
                  <select
                    aria-label="Filter blok"
                    className="input pdf-toolbar-select"
                    value={filterMode}
                    onChange={(e) => setFilterMode(e.target.value)}
                  >
                    <option value="FOCUSED">Area &amp; Daftar Bernomor</option>
                    <option value="LIST">Hanya Daftar Bernomor ({currentPage.blocks.filter((b) => b.type === 'list').length})</option>
                    <option value="MODIFIED">Yang Diubah ({currentPage.blocks.filter((b) => b.modified).length})</option>
                  </select>
                </div>
              </div>

              <div className="pdf-editor-blocks">
                {visibleBlocks.length === 0 ? (
                  <div className="empty-state">
                    <p>Tarik kotak (Blok Area) atau klik teks (Pilih Baris) di PDF sebelah kiri untuk mulai mengedit.</p>
                  </div>
                ) : (
                  visibleBlocks.map((block) => (
                    <div
                      key={block.id}
                      id={`editor-block-${block.id}`}
                      className={`pdf-block-card${selectedBlockId === block.id ? ' is-selected' : ''}`}
                      onClick={() => setSelectedBlockId(block.id)}
                    >
                      <div className="pdf-block-head">
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                          <span className={`status-pill ${block.type === 'list' ? 'status-info' : 'status-neutral'}`}>
                            {block.isCustomArea
                              ? 'Blok Area'
                              : block.type === 'list'
                                ? `Daftar Bernomor (${block.items.length} poin)`
                                : 'Teks Baris'}
                          </span>
                          {block.modified ? <span className="status-pill status-warning">Diubah</span> : null}
                        </div>

                        <div className="pdf-block-controls" onClick={(e) => e.stopPropagation()}>
                          <select
                            aria-label="Jenis font blok"
                            className="input pdf-mini-select"
                            value={block.fontFamily || 'Times'}
                            onChange={(e) => updateBlockInPage(block.id, (b) => ({ ...b, modified: true, fontFamily: e.target.value }))}
                          >
                            <option value="Helvetica">Arial / Helvetica</option>
                            <option value="Calibri">Calibri</option>
                            <option value="Tahoma">Tahoma / Verdana</option>
                            <option value="Times">Times New Roman</option>
                            <option value="Courier">Courier</option>
                          </select>
                          <label className="pdf-pt-wrap" title="Ukuran font (pt)">
                            <input
                              type="number"
                              aria-label="Ukuran font (pt)"
                              className="input pdf-pt-input"
                              min={6.5}
                              max={28}
                              step={0.1}
                              value={Number(block.fontSize || 11)}
                              onChange={(e) => {
                                const val = Math.max(6.5, Math.min(28, Number(e.target.value) || 11));
                                updateBlockInPage(block.id, (b) => ({ ...b, modified: true, fontSize: val }));
                              }}
                            />
                            <span className="meta-label-sm">pt</span>
                          </label>
                          {block.type === 'list' ? (
                            <label className="pdf-pt-wrap" title="Spasi antar baris (pt)">
                              <span className="meta-label-sm">Spasi</span>
                              <input
                                type="number"
                                aria-label="Spasi baris (pt)"
                                className="input pdf-pt-input"
                                min={8}
                                max={36}
                                step={0.5}
                                value={Number(block.lineHeight || Math.round((block.fontSize || 11) * 1.35 * 10) / 10)}
                                onChange={(e) => {
                                  const val = Math.max(8, Math.min(36, Number(e.target.value) || 14));
                                  updateBlockInPage(block.id, (b) => ({ ...b, modified: true, lineHeight: val }));
                                }}
                              />
                            </label>
                          ) : null}
                          <input
                            type="color"
                            aria-label="Warna teks blok"
                            title="Warna teks blok"
                            className="pdf-color-input"
                            value={block.textColor || '#111827'}
                            onChange={(e) => updateBlockInPage(block.id, (b) => ({ ...b, modified: true, textColor: e.target.value }))}
                          />
                          {block.type === 'line' ? (
                            <button
                              type="button"
                              className={`btn btn-compact ${block.bold ? 'btn-primary' : 'btn-ghost'}`}
                              title="Tebalkan seluruh blok (Bold)"
                              onClick={() => updateBlockInPage(block.id, (b) => ({ ...b, modified: true, bold: !b.bold }))}
                            >
                              <strong>B</strong>
                            </button>
                          ) : null}
                          <select
                            aria-label="Latar belakang blok"
                            title="Latar belakang blok"
                            className="input pdf-mini-select"
                            value={block.bgMode || 'auto'}
                            onChange={(e) => updateBlockInPage(block.id, (b) => ({ ...b, modified: true, bgMode: e.target.value }))}
                          >
                            <option value="auto">Latar: Asli</option>
                            <option value="white">Latar: Putih</option>
                            <option value="transparent">Latar: Transparan</option>
                          </select>
                          <select
                            aria-label="Perataan"
                            className="input pdf-mini-select"
                            value={block.align || 'left'}
                            onChange={(e) => updateBlockInPage(block.id, (b) => ({ ...b, modified: true, align: e.target.value }))}
                          >
                            <option value="left">Rata Kiri</option>
                            <option value="justify">Rata Kiri-Kanan</option>
                            <option value="center">Tengah</option>
                            <option value="right">Kanan</option>
                          </select>
                          {block.isCustomArea ? (
                            <button
                              type="button"
                              className="btn btn-ghost btn-compact"
                              title="Hapus blok area"
                              onClick={() => removeCustomBlock(block.id)}
                            >
                              Hapus
                            </button>
                          ) : block.modified ? (
                            <button
                              type="button"
                              className="btn btn-ghost btn-compact"
                              title="Kembalikan ke teks asli PDF"
                              onClick={() => resetBlock(block.id)}
                            >
                              Reset
                            </button>
                          ) : null}
                        </div>
                      </div>

                      {block.type === 'list' ? (
                        <div className="pdf-list-items">
                          {block.items.map((item, idx) => {
                            const itemRegs = getItemRegulations(item.html);
                            const hasRevokedItem = itemRegs.some((r) => isRevokedStatus(r.status));
                            return (
                              <div
                                key={item.id}
                                className={`pdf-list-row${hasRevokedItem ? ' is-reg-revoked' : ''}`}
                                draggable
                                onDragStart={() => setDragItem({ blockId: block.id, idx })}
                                onDragOver={(e) => e.preventDefault()}
                                onDrop={(e) => {
                                  e.preventDefault();
                                  if (dragItem && dragItem.blockId === block.id) {
                                    moveListItem(block.id, dragItem.idx, idx);
                                  }
                                  setDragItem(null);
                                }}
                              >
                                <span className="pdf-list-num tabular" title="Seret untuk memindahkan urutan nomor">
                                  {formatListMarker(idx, block.listStyle || 'decimal')}
                                </span>
                                <div className="pdf-list-content">
                                  <RichEditable
                                    html={item.html}
                                    onFocusBlock={() => setSelectedBlockId(block.id)}
                                    onBlurBlock={() => { if (block.modified) touchBlockOrder(block.id); }}
                                    onChange={(val) => updateListItemHtml(block.id, item.id, val)}
                                    className="pdf-list-input"
                                  />
                                  {itemRegs.length > 0 ? (
                                    <div className="pdf-item-reg-row">
                                      {itemRegs.map((reg) => {
                                        const badge = getRegulationStatusBadge(reg.status);
                                        const replacement = itemRegs.length === 1 ? getReplacementCandidate(reg) : null;
                                        const dupIdx = replacement ? findDuplicateRegIndex(block.items, idx, replacement.key) : -1;
                                        const isCheckingItem = editorRegs.loading || reg._checking || checkingKeys.has(reg.key);
                                        return (
                                          <span key={reg.id || reg.key} className="regulation-badges">
                                            <span className={`status-pill status-${isCheckingItem ? 'neutral' : badge.tone}`}>
                                              {isCheckingItem ? 'Memeriksa…' : badge.label}
                                            </span>
                                            {reg.replaced_by ? (
                                              <span>→ {reg.replaced_by}</span>
                                            ) : null}
                                            {!isCheckingItem && reg.status === 'PERLU_CEK_MANUAL' ? (
                                              <button
                                                type="button"
                                                className="btn btn-secondary btn-compact"
                                                onClick={(e) => {
                                                  e.stopPropagation();
                                                  void handleRecheckSingleReg(reg);
                                                }}
                                              >
                                                Cek Ulang
                                              </button>
                                            ) : null}
                                            {replacement ? (
                                              dupIdx !== -1 && block.items.length > 1 ? (
                                                <button
                                                  type="button"
                                                  className="btn btn-secondary btn-compact"
                                                  onClick={(e) => {
                                                    e.stopPropagation();
                                                    removeListItem(block.id, item.id);
                                                    showToast('Poin duplikat dihapus dan nomor urut disesuaikan.', 'success');
                                                  }}
                                                >
                                                  Sudah ada di {formatListMarker(dupIdx, block.listStyle || 'decimal')} · Hapus
                                                </button>
                                              ) : dupIdx === -1 ? (
                                                <button
                                                  type="button"
                                                  className="btn btn-secondary btn-compact"
                                                  onClick={(e) => {
                                                    e.stopPropagation();
                                                    handleAutoReplaceListItem(block.id, item.id, item.html, replacement);
                                                  }}
                                                >
                                                  Ganti Otomatis
                                                </button>
                                              ) : null
                                            ) : null}
                                            {reg.source_url ? (
                                              <a href={reg.source_url} target="_blank" rel="noopener noreferrer">
                                                {reg.source_url.includes('kemkes.go.id') ? 'Cek Kemenkes' : 'Cek BPK'}
                                              </a>
                                            ) : null}
                                          </span>
                                        );
                                      })}
                                    </div>
                                  ) : null}
                                </div>
                                <div className="pdf-list-actions">
                                <button
                                  type="button"
                                  className="icon-btn"
                                  title="Geser ke atas (nomor urut otomatis menyesuaikan)"
                                  disabled={idx === 0}
                                  onClick={() => moveListItem(block.id, idx, idx - 1)}
                                >
                                  <Icon name="up" size={14} />
                                </button>
                                <button
                                  type="button"
                                  className="icon-btn"
                                  title="Geser ke bawah (nomor urut otomatis menyesuaikan)"
                                  disabled={idx === block.items.length - 1}
                                  onClick={() => moveListItem(block.id, idx, idx + 1)}
                                >
                                  <Icon name="down" size={14} />
                                </button>
                                <button
                                  type="button"
                                  className="icon-btn"
                                  title="Hapus poin"
                                  disabled={block.items.length <= 1}
                                  onClick={() => removeListItem(block.id, item.id)}
                                >
                                  <Icon name="trash" size={14} />
                                </button>
                              </div>
                            </div>
                            );
                          })}
                          <button
                            type="button"
                            className="btn btn-ghost btn-compact"
                            style={{ marginTop: '4px' }}
                            onClick={() => addListItem(block.id)}
                          >
                            <Icon name="plus" size={14} />
                            <span>Tambah Poin Bernomor</span>
                          </button>
                        </div>
                      ) : (
                        <>
                          <RichEditable
                            html={block.html}
                            onFocusBlock={() => setSelectedBlockId(block.id)}
                            onBlurBlock={() => { if (block.modified) touchBlockOrder(block.id); }}
                            onChange={(val) => updateLineHtml(block.id, val)}
                            className={`align-${block.align || 'left'}`}
                          />
                          {(() => {
                            const lineRegs = getItemRegulations(block.html);
                            if (!lineRegs.length) return null;
                            return (
                              <div className="pdf-item-reg-row" style={{ marginTop: '6px' }}>
                                {lineRegs.map((reg) => {
                                  const badge = getRegulationStatusBadge(reg.status);
                                  const replacement = lineRegs.length === 1 ? getReplacementCandidate(reg) : null;
                                  const isCheckingItem = editorRegs.loading || reg._checking || checkingKeys.has(reg.key);
                                  return (
                                    <span key={reg.id || reg.key} className="regulation-badges">
                                      <span className={`status-pill status-${isCheckingItem ? 'neutral' : badge.tone}`}>
                                        {isCheckingItem ? 'Memeriksa…' : badge.label}
                                      </span>
                                      {reg.replaced_by ? (
                                        <span>→ {reg.replaced_by}</span>
                                      ) : null}
                                      {!isCheckingItem && reg.status === 'PERLU_CEK_MANUAL' ? (
                                        <button
                                          type="button"
                                          className="btn btn-secondary btn-compact"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            void handleRecheckSingleReg(reg);
                                          }}
                                        >
                                          Cek Ulang
                                        </button>
                                      ) : null}
                                      {replacement ? (
                                        <button
                                          type="button"
                                          className="btn btn-secondary btn-compact"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            handleAutoReplaceLineBlock(block.id, block.html, replacement);
                                          }}
                                        >
                                          Ganti Otomatis
                                        </button>
                                      ) : null}
                                      {reg.source_url ? (
                                        <a href={reg.source_url} target="_blank" rel="noopener noreferrer">
                                          {reg.source_url.includes('kemkes.go.id') ? 'Cek Kemenkes' : 'Cek BPK'}
                                        </a>
                                      ) : null}
                                    </span>
                                  );
                                })}
                              </div>
                            );
                          })()}
                        </>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        )}
      </section>

      {currentPage ? (
        <div className="bottom-action-bar">
          {ver ? (
            <Link href={`/verifikasi/${ver.id}`} className="btn btn-ghost">
              Kembali ke Verifikasi
            </Link>
          ) : null}
          <span className="meta-label-sm tabular" style={{ marginRight: 'auto' }}>
            {modifiedCount} blok diubah di PDF asli
            {lastSavedAt ? ` · Draf tersimpan ${formatSavedTime(lastSavedAt)}` : ''}
          </span>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={Boolean(busyAction)}
            onClick={handleSaveDraft}
          >
            <Icon name="doc" size={16} />
            <span>{busyAction === 'draft' ? 'Menyimpan Draf…' : 'Simpan Draf'}</span>
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={Boolean(busyAction)}
            onClick={handleDownloadPdf}
          >
            <Icon name="download" size={16} />
            <span>{busyAction === 'download' ? 'Menyimpan PDF…' : 'Unduh PDF Hasil Edit'}</span>
          </button>
          {canApplyToVersion ? (
            <button
              type="button"
              className="btn btn-primary"
              disabled={Boolean(busyAction) || saving}
              onClick={handleApplyAndApprove}
            >
              <Icon name="check" size={16} />
              <span>{busyAction === 'apply' ? 'Menerbitkan…' : 'Setujui & Terbitkan'}</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
