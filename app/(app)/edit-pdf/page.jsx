import { Suspense } from 'react';
import { PdfEditorView } from '@/components/views/PdfEditorView';

export default function EditPdfPage() {
  return (
    <Suspense fallback={<p className="empty-state" role="status">Memuat Editor PDF…</p>}>
      <PdfEditorView />
    </Suspense>
  );
}
