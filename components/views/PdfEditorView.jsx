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
import { extractRegulationsFromText, getRegulationStatusBadge, isRevokedStatus } from '@/lib/regulations';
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

  async function scanPdfRegulations(rawBytes, targetVersionId, { recheckManual = false } = {}) {
    if (!rawBytes) return;
    setEditorRegs((prev) => ({ ...prev, loading: true }));
    try {
      const extracted = await extractRegulationsFromPdfSource({ data: rawBytes });
      if (!extracted.items.length) {
        setEditorRegs((prev) => ({
          loading: false,
          checked: true,
          items: targetVersionId ? prev.items : [],
        }));
        return;
      }
      if (targetVersionId) {
        const res = await api(versionPath(targetVersionId, '/regulations/sync'), 'POST', {
          items: extracted.items,
          sumber: 'AUTO_PDF',
          replaceAuto: true,
          recheckManual,
        });
        if (res?.state) setSnapshot(res.state);
        setEditorRegs((prev) => ({ ...prev, loading: false, checked: true }));
      } else {
        const res = await api('regulations/check-preview', 'POST', {
          items: extracted.items,
          force: recheckManual,
        });
        setEditorRegs({
          loading: false,
          checked: true,
          items: Array.isArray(res?.items) ? res.items : [],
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
        void scanPdfRegulations(buffer, ver?.id);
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
    if (!pdfDocProxy || !canvasRef.current) return undefined;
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
  }, [pdfDocProxy, currentPageIdx]);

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

  function handleSaveDraft() {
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
    try {
      const savedAt = new Date().toISOString();
      window.localStorage.setItem(draftKey, JSON.stringify({ savedAt, pages: serialized }));
      setLastSavedAt(savedAt);
      showToast('Draf edit disimpan di browser. Aman jika sesi timeout/refresh.', 'success');
    } catch {
      showToast('Gagal menyimpan draf di penyimpanan browser.', 'error');
    }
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

  const detectedRegsByKey = useMemo(
    () => new Map(detectedRegs.map((r) => [r.key, r])),
    [detectedRegs]
  );

  function getItemRegulations(html) {
    const plain = String(html || '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!plain) return [];
    return extractRegulationsFromText(plain).map((c) => {
      const matched = detectedRegsByKey.get(c.key);
      if (matched) return matched;
      return {
        ...c,
        status: editorRegs.loading ? 'BELUM_DICEK' : 'PERLU_CEK_MANUAL',
      };
    });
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
                      onClick={() => scanPdfRegulations(originalBytesRef.current, ver?.id, { recheckManual: true })}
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
                                        return (
                                          <span key={reg.id || reg.key} className="regulation-badges">
                                            <span className={`status-pill status-${badge.tone}`}>
                                              {reg.status === 'BELUM_DICEK' && editorRegs.loading ? 'Memeriksa…' : badge.label}
                                            </span>
                                            {reg.replaced_by ? (
                                              <span>→ {reg.replaced_by}</span>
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
                        <RichEditable
                          html={block.html}
                          onFocusBlock={() => setSelectedBlockId(block.id)}
                          onBlurBlock={() => { if (block.modified) touchBlockOrder(block.id); }}
                          onChange={(val) => updateLineHtml(block.id, val)}
                          className={`align-${block.align || 'left'}`}
                        />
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
            <span>Simpan Draf</span>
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
