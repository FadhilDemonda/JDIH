'use client';

import { useEffect, useRef, useState } from 'react';

function pointOnPage(event) {
  const bounds = event.currentTarget.getBoundingClientRect();
  const normalize = (value) => Math.round(Math.max(0, Math.min(1, value)) * 10000) / 10000;
  return [normalize((event.clientX - bounds.left) / bounds.width),
    normalize((event.clientY - bounds.top) / bounds.height)];
}

function boxBetween([x1, y1], [x2, y2]) {
  return [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)];
}

function markerStyle([x1, y1, x2, y2]) {
  return { left: `${x1 * 100}%`, top: `${y1 * 100}%`, width: `${(x2 - x1) * 100}%`, height: `${(y2 - y1) * 100}%` };
}

export function ScanReviewViewer({ url, page, onPageChange, markers, selected, onAdd }) {
  const canvasRef = useRef(null);
  const frameRef = useRef(null);
  const selectedMarkRef = useRef(null);
  const dragRef = useRef(null);
  const lastPageRef = useRef(null);
  const selectedOnPageRef = useRef(false);
  const [pdf, setPdf] = useState(null);
  const [loadError, setLoadError] = useState(false);
  const [pageError, setPageError] = useState(false);
  const [readyPage, setReadyPage] = useState(null);
  const [width, setWidth] = useState(0);
  const [zoom, setZoom] = useState(100);
  const [pageInput, setPageInput] = useState(String(page));
  const [drawing, setDrawing] = useState(false);
  const [draftBox, setDraftBox] = useState(null);
  const [hint, setHint] = useState('');

  useEffect(() => {
    let active = true;
    let task;
    setPdf(null);
    setReadyPage(null);
    setLoadError(false);
    setPageError(false);
    lastPageRef.current = null;
    async function load() {
      try {
        const pdfjs = await import('pdfjs-dist');
        if (!active) return;
        pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).href;
        task = pdfjs.getDocument({
          url,
          cMapUrl: '/pdf-assets/cmaps/',
          cMapPacked: true,
          standardFontDataUrl: '/pdf-assets/standard_fonts/',
          wasmUrl: '/pdf-assets/wasm/',
          enableXfa: false,
          isEvalSupported: false,
        });
        const document = await task.promise;
        if (active) setPdf(document);
      } catch {
        if (active) setLoadError(true);
      }
    }
    void load();
    return () => {
      active = false;
      void task?.destroy().catch(() => {});
    };
  }, [url]);

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return undefined;
    const observer = new ResizeObserver(([entry]) => {
      const next = Math.floor(entry.contentRect.width);
      if (next > 0) setWidth((prev) => (prev === next ? prev : next));
    });
    observer.observe(frame);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    setPageInput(String(page));
    setDrawing(false);
    setDraftBox(null);
    setHint('');
    dragRef.current = null;
  }, [page]);

  const selectedOnPage = Boolean(selected && markers.some((m) => m.index === selected.index && m.note.page === page));
  selectedOnPageRef.current = selectedOnPage;

  useEffect(() => {
    if (!pdf || !width || page < 1 || page > pdf.numPages) return undefined;
    let active = true;
    let renderTask;
    let buffer;
    setPageError(false);
    async function render() {
      try {
        const pdfPage = await pdf.getPage(page);
        if (!active) return;
        const natural = pdfPage.getViewport({ scale: 1 });
        const viewport = pdfPage.getViewport({ scale: width * zoom / 100 / natural.width });
        const density = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(8000000 / (viewport.width * viewport.height)));
        buffer = document.createElement('canvas');
        buffer.width = Math.max(1, Math.floor(viewport.width * density));
        buffer.height = Math.max(1, Math.floor(viewport.height * density));
        renderTask = pdfPage.render({ canvas: buffer, viewport, transform: [density, 0, 0, density, 0, 0] });
        await renderTask.promise;
        if (!active) return;
        const canvas = canvasRef.current;
        if (!canvas) return;
        canvas.width = buffer.width;
        canvas.height = buffer.height;
        const ctx = canvas.getContext('2d');
        ctx?.drawImage(buffer, 0, 0);
        const pageChanged = lastPageRef.current !== null && lastPageRef.current !== page;
        lastPageRef.current = page;
        if (pageChanged && frameRef.current && !selectedOnPageRef.current) {
          frameRef.current.scrollTop = 0;
        }
        setReadyPage(page);
      } catch (err) {
        if (active && err?.name !== 'RenderingCancelledException') setPageError(true);
      } finally {
        if (buffer) {
          buffer.width = 0;
          buffer.height = 0;
        }
      }
    }
    void render();
    return () => {
      active = false;
      renderTask?.cancel();
    };
  }, [pdf, page, width, zoom]);

  const hasRendered = readyPage !== null;
  const invalidPage = Boolean(pdf && (page < 1 || page > pdf.numPages));
  const ready = readyPage === page && !pageError && !loadError && !invalidPage;
  const isSwitching = hasRendered && !ready && !loadError && !pageError && !invalidPage;

  useEffect(() => {
    if (!ready || !selectedOnPage) return;
    const target = selectedMarkRef.current || frameRef.current;
    target?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [ready, selected, selectedOnPage]);

  function endDrawing() {
    dragRef.current = null;
    setDraftBox(null);
    setDrawing(false);
  }

  return (
    <section className="scan-review-viewer" aria-label="Peninjau PDF">
      <div className="scan-review-toolbar">
        <form className="scan-review-page-controls" onSubmit={(event) => {
          event.preventDefault();
          const next = Number(pageInput);
          if (pdf && Number.isInteger(next) && next >= 1 && next <= pdf.numPages) onPageChange(next);
        }}>
          <button type="button" className="btn btn-secondary btn-compact" disabled={!pdf || page <= 1} onClick={() => onPageChange(page - 1)}>Sebelumnya</button>
          <label htmlFor="scan-review-page">Halaman</label>
          <input id="scan-review-page" className="input" type="number" min="1" max={pdf?.numPages} value={pageInput} disabled={!pdf}
            onChange={(event) => setPageInput(event.target.value)} />
          <span className="tabular">/ {pdf?.numPages || '…'}</span>
          <button type="submit" className="btn btn-secondary btn-compact" disabled={!pdf}>Buka</button>
          <button type="button" className="btn btn-secondary btn-compact" disabled={!pdf || page >= pdf.numPages} onClick={() => onPageChange(page + 1)}>Berikutnya</button>
        </form>
        <label className="scan-review-zoom">Pembesaran
          <select className="input" value={zoom} onChange={(event) => setZoom(Number(event.target.value))}>
            <option value="100">Pas lebar</option>
            <option value="125">125%</option>
            <option value="150">150%</option>
            <option value="200">200%</option>
          </select>
        </label>
        {onAdd ? (
          <div className="scan-review-tools">
            <button type="button" className="btn btn-primary btn-compact" disabled={!ready} aria-pressed={drawing} onClick={() => {
              setHint('');
              if (drawing) endDrawing();
              else setDrawing(true);
            }}>{drawing ? 'Batalkan Penanda' : 'Tandai Area'}</button>
            <button type="button" className="btn btn-secondary btn-compact" disabled={!ready}
              onClick={() => { endDrawing(); onAdd(page, null); }}>Catatan Halaman</button>
          </div>
        ) : null}
      </div>
      {drawing || hint ? <p className="field-help" role="status">{hint || 'Tarik kotak di sekeliling bagian yang perlu diperbaiki.'}</p> : null}
      {loadError || pageError || invalidPage ? (
        <p role="alert">{invalidPage ? 'Halaman catatan tidak tersedia pada berkas ini.' : 'PDF tidak dapat ditampilkan. Coba Buka Tab Baru.'}</p>
      ) : !hasRendered ? <p role="status">Memuat halaman PDF…</p> : null}
      <div className="scan-review-frame" ref={frameRef} aria-busy={isSwitching}>
        <div
          className={`scan-review-page${isSwitching ? ' is-loading' : ''}`}
          style={{ width: width * zoom / 100 }}
          hidden={!hasRendered || loadError || pageError || invalidPage}
        >
          <canvas ref={canvasRef} role="img" aria-label={`Halaman ${readyPage || page} dari ${pdf?.numPages || 0}`} />
          {markers.map(({ note, index }) => {
            if (note.page !== readyPage || !note.box) return null;
            const active = selected?.index === index;
            return <span key={index} ref={active ? selectedMarkRef : null} aria-hidden="true"
              className={`scan-review-box${active ? ' selected' : ''}`} style={markerStyle(note.box)} />;
          })}
          {draftBox ? <span className="scan-review-box selected" style={markerStyle(draftBox)} aria-hidden="true" /> : null}
          {drawing && onAdd ? (
            <div className="scan-review-draw" aria-hidden="true"
              onPointerDown={(event) => {
                if (event.button !== 0 || dragRef.current) return;
                dragRef.current = { id: event.pointerId, start: pointOnPage(event) };
                event.currentTarget.setPointerCapture(event.pointerId);
              }}
              onPointerMove={(event) => {
                if (dragRef.current?.id === event.pointerId) setDraftBox(boxBetween(dragRef.current.start, pointOnPage(event)));
              }}
              onPointerUp={(event) => {
                if (dragRef.current?.id !== event.pointerId) return;
                const box = boxBetween(dragRef.current.start, pointOnPage(event));
                endDrawing();
                if (box[2] - box[0] < 0.005 || box[3] - box[1] < 0.005) {
                  setHint('Kotak terlalu kecil. Pilih Tandai Area untuk mencoba lagi.');
                  return;
                }
                onAdd(page, box);
              }}
              onPointerCancel={endDrawing}
              onLostPointerCapture={() => { if (dragRef.current) endDrawing(); }}
            />
          ) : null}
        </div>
      </div>
    </section>
  );
}
