import { extractRegulationsFromText } from './regulations';

export async function extractRegulationsFromPdfSource({ file, url, data, maxPages = 15 } = {}) {
  if (!file && !url && !data) {
    return { items: [], textLength: 0, pageCount: 0, isLikelyScan: false };
  }

  const pdfjs = await import('pdfjs-dist');
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).href;

  let task;
  try {
    if (data) {
      const bytes = data instanceof Uint8Array ? data.slice(0) : new Uint8Array(data.slice(0));
      task = pdfjs.getDocument({
        data: bytes,
        cMapUrl: '/pdf-assets/cmaps/',
        cMapPacked: true,
      });
    } else if (file) {
      const buf = await file.arrayBuffer();
      task = pdfjs.getDocument({
        data: new Uint8Array(buf),
        cMapUrl: '/pdf-assets/cmaps/',
        cMapPacked: true,
      });
    } else {
      task = pdfjs.getDocument({
        url,
        cMapUrl: '/pdf-assets/cmaps/',
        cMapPacked: true,
      });
    }

    const pdf = await task.promise;
    const totalPages = pdf.numPages || 0;
    const limit = Math.min(totalPages, maxPages);
    const pagesText = [];

    for (let i = 1; i <= limit; i += 1) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      const text = (content.items || []).map((item) => item?.str || '').join(' ');
      pagesText.push(text);
    }

    const fullText = pagesText.filter((t) => t.trim()).join('\n');
    const trimmedLen = fullText.replace(/\s+/g, '').length;
    const items = extractRegulationsFromText(fullText);

    return {
      items,
      pagesText,
      textLength: trimmedLen,
      pageCount: totalPages,
      isLikelyScan: trimmedLen < 40,
    };
  } finally {
    if (task) {
      await task.destroy().catch(() => {});
    }
  }
}
