'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useJdih, useLeaveProtection } from '@/components/providers/JdihProvider';
import { AnnotationList, DocumentPreviewStage } from '@/components/preview/DocumentPreviewStage';
import { RegulationWarningBanner } from '@/components/regulations/DocumentRegulationsPanel';
import { Icon } from '@/components/ui/Icon';
import { fileUrl, versionPath } from '@/lib/api';
import {
  canDecideDocument,
  canObserveDocumentHistory,
  checkNumberConflict,
  checkNumberDateSequenceWarning,
  getCategory,
  getCurrentUser,
  getScanPdfAttachment,
  getUnit,
  getUser,
  getVersionRegulationSummary,
  returnedAnnotations,
} from '@/lib/domain';
import { formatDateID, formatReviewActionLabel, formatTimestamp, getStatusBadge } from '@/lib/format';

export function VerificationDetailView({ versionId }) {
  const router = useRouter();
  const {
    state,
    saving,
    writeAction,
    openDialog,
    previewModeByVersion,
    setPreviewModeByVersion,
  } = useJdih();

  const user = getCurrentUser(state);
  const ver = state.versions.find((v) => v.id === versionId && v.status !== 'DIHAPUS');
  const doc = ver ? state.documents.find((d) => d.id === ver.document_id) : null;
  const isDecider = Boolean(ver && ver.submitted_at && doc && canDecideDocument(state, user, doc));
  const isObserver = Boolean(ver && ver.submitted_at && doc && canObserveDocumentHistory(state, user, doc) && ['DISETUJUI', 'DIKEMBALIKAN'].includes(ver.status));
  const authorized = isDecider || isObserver;
  const canDecide = isDecider && ver.status === 'MENUNGGU_VERIFIKASI' && (user.is_super_admin || ver.created_by !== user.id);
  const noteStorageKey = canDecide ? `jdih-review:${ver.id}:${ver.submitted_at}:${user.id}` : '';

  const [draftNotes, setDraftNotes] = useState({ key: '', notes: [] });
  const [issuedNomor, setIssuedNomor] = useState(ver?.nomor || '');
  const [nomorErr, setNomorErr] = useState('');
  const [localPdfDraft, setLocalPdfDraft] = useState({ count: 0, savedAt: '' });
  const draftAnnotations = draftNotes.key === noteStorageKey ? draftNotes.notes : [];

  useEffect(() => {
    if (!authorized) {
      router.replace('/403');
    }
  }, [authorized, router]);

  useEffect(() => {
    setIssuedNomor(ver?.nomor || '');
    setNomorErr('');
  }, [ver?.id, ver?.nomor]);

  useEffect(() => {
    if (!ver?.id || !canDecide || typeof window === 'undefined') {
      setLocalPdfDraft({ count: 0, savedAt: '' });
      return;
    }
    try {
      const raw = window.localStorage.getItem(`jdih_pdf_draft_${ver.id}`);
      if (!raw) {
        setLocalPdfDraft({ count: 0, savedAt: '' });
        return;
      }
      const parsed = JSON.parse(raw);
      const count = (parsed?.pages || []).reduce((sum, pg) => sum + ((pg?.blocks || []).length), 0);
      setLocalPdfDraft({ count, savedAt: parsed?.savedAt || '' });
    } catch {
      setLocalPdfDraft({ count: 0, savedAt: '' });
    }
  }, [ver?.id, canDecide]);

  useEffect(() => {
    if (!noteStorageKey) return;
    let notes = [];
    try {
      const stored = JSON.parse(sessionStorage.getItem(noteStorageKey) || '[]');
      if (Array.isArray(stored)) notes = stored;
    } catch {}
    setDraftNotes({ key: noteStorageKey, notes });
  }, [noteStorageKey]);

  function setDraftAnnotations(notes) {
    setDraftNotes({ key: noteStorageKey, notes });
    try {
      if (notes.length) sessionStorage.setItem(noteStorageKey, JSON.stringify(notes));
      else sessionStorage.removeItem(noteStorageKey);
    } catch {}
  }

  const returnedList = useMemo(() => (ver ? returnedAnnotations(state, ver) : []), [state, ver]);

  useLeaveProtection(authorized && ver?.status === 'MENUNGGU_VERIFIKASI' && draftAnnotations.length > 0, async () => {
    if (saving) return false;
    const choice = await openDialog({
      title: 'Catatan belum dikirim',
      body: <p>{draftAnnotations.length} catatan belum dikirim. Buka kembali pengajuan di tab yang sama untuk melanjutkan.</p>,
      cancelLabel: 'Kembali memeriksa',
      confirmLabel: 'Keluar sementara',
    });
    return Boolean(choice);
  });

  if (!authorized || !ver || !doc) {
    return <p className="empty-state" role="status">Memuat detail verifikasi…</p>;
  }

  const unit = getUnit(state, doc.unit_id);
  const cat = getCategory(state, doc.category_id);
  const submitter = getUser(state, ver.created_by);
  const logs = state.reviewLogs.filter((l) => l.version_id === ver.id);
  const canAnnotate = canDecide && ver.metode === 'TEMPLATE';
  const annotations = canDecide ? draftAnnotations : returnedList;

  const scanAtt = getScanPdfAttachment(ver);
  const chosenMode = previewModeByVersion[ver.id];
  const verifPreviewMode =
    chosenMode === 'CURRENT' || chosenMode === 'SCAN'
      ? chosenMode
      : ver.metode === 'UPLOAD' && scanAtt
        ? 'SCAN'
        : 'CURRENT';

  const statusBadge = getStatusBadge(ver.status);
  const trimmedNomor = issuedNomor.trim();
  const nomorConflict = trimmedNomor ? checkNumberConflict(state, trimmedNomor, doc.id) : null;
  const liveNomorErr = nomorErr || (nomorConflict && !nomorConflict.sameDoc
    ? `Nomor sudah dipakai oleh ${nomorConflict.conflict.judul}`
    : '');
  const seqWarning = canDecide && trimmedNomor ? checkNumberDateSequenceWarning(state, {
    nomor: trimmedNomor,
    tgl_dokumen: ver.tgl_dokumen,
    category_id: doc.category_id,
    document_id: doc.id,
    version_id: ver.id,
  }) : null;
  const regSummary = getVersionRegulationSummary(state, ver.id);

  async function handleApprove() {
    if (!trimmedNomor) {
      setNomorErr('Nomor dokumen resmi wajib diisi sebelum menyetujui dan menerbitkan dokumen.');
      document.getElementById('review-nomor')?.focus();
      return;
    }
    if (nomorConflict && !nomorConflict.sameDoc) {
      setNomorErr(`Nomor sudah dipakai oleh ${nomorConflict.conflict.judul}`);
      document.getElementById('review-nomor')?.focus();
      return;
    }
    const res = await openDialog({
      title: 'Setujui dan Terbitkan Dokumen',
      body: (
        <>
          <p>
            Dokumen <strong>{ver.judul}</strong> (<span className="tabular">{trimmedNomor}</span> · Rev {ver.revisi_label}) akan langsung diterbitkan dan dapat dibaca seluruh staf.
          </p>
          <p><strong>Mulai berlaku pada {formatDateID(ver.tgl_berlaku)}.</strong></p>
          {regSummary.revokedCount > 0 ? (
            <p className="field-warning" role="status">
              Perhatian: {regSummary.revokedCount} dasar hukum rujukan berstatus Tidak Berlaku / Dicabut.
            </p>
          ) : null}
          {seqWarning ? (
            <p className="field-warning" role="status">{seqWarning.message}</p>
          ) : null}
          {draftAnnotations.length > 0 ? (
            <p>{draftAnnotations.length} catatan sorotan belum dikirim dan akan dibuang jika dokumen diterbitkan.</p>
          ) : null}
        </>
      ),
      cancelLabel: draftAnnotations.length ? 'Kembali memeriksa' : undefined,
      confirmLabel: draftAnnotations.length ? 'Terbitkan tanpa catatan' : 'Ya, Setujui & Terbitkan',
    });
    if (!res) return;
    await writeAction(
      versionPath(ver.id, '/review'),
      'POST',
      { aksi: 'SETUJUI', nomor: trimmedNomor, submitted_at: ver.submitted_at },
      'Dokumen diterbitkan',
      () => {
        setDraftAnnotations([]);
        router.push(`/dokumen/${doc.id}`);
      }
    );
  }

  async function handleReturn() {
    const res = await openDialog({
      title: 'Kembalikan Pengajuan',
      body: (
        <p>
          Pengajuan akan dikembalikan ke <strong>{submitter?.nama || 'Koordinator/SPV'}</strong> untuk diperbaiki tanpa membuat versi baru.
        </p>
      ),
      confirmLabel: 'Kembalikan Pengajuan',
      confirmTone: 'danger',
      requireNote: true,
      noteOptional: annotations.length > 0,
      noteLabel: 'Catatan perbaikan untuk Koordinator/SPV',
      notePlaceholder: 'Tuliskan bagian yang harus dilengkapi atau diperbaiki...',
    });
    if (!res) return;
    await writeAction(
      versionPath(ver.id, '/review'),
      'POST',
      { aksi: 'KEMBALIKAN', catatan: res.note, annotations, submitted_at: ver.submitted_at },
      'Pengajuan dikembalikan ke Koordinator/SPV.',
      () => {
        setDraftAnnotations([]);
        router.push('/verifikasi');
      }
    );
  }

  return (
    <>
      <div className="page-header">
        <div>
          <Link href="/verifikasi" className="btn btn-ghost btn-compact back-link">
            <Icon name="arrowLeft" />
            <span>Kembali ke Antrean Verifikasi</span>
          </Link>
          <h1 className="page-title">{ver.judul}</h1>
          <p className="page-subtitle tabular">
            {ver.nomor || 'Belum bernomor'} · {unit ? unit.nama : '-'} · Diajukan {formatTimestamp(ver.submitted_at)} oleh {submitter?.nama || '-'}
          </p>
        </div>
        {canDecide && (ver.metode === 'UPLOAD' || scanAtt) ? (
          <div className="page-actions">
            <Link href={`/edit-pdf?versionId=${ver.id}`} className="btn btn-secondary">
              <Icon name="edit" size={16} />
              <span>Edit PDF</span>
            </Link>
          </div>
        ) : null}
      </div>

      <RegulationWarningBanner state={state} versionId={ver.id} />

      {canDecide && localPdfDraft.count > 0 ? (
        <div className="notice-banner info" role="status">
          <div>
            <strong>Perubahan sementara tersimpan</strong>
            <p style={{ margin: '4px 0 0' }}>
              Peringatan dasar hukum sudah menyesuaikan perbaikan terakhir Anda. Tampilan file PDF akan ikut berubah setelah dokumen disetujui dan diterbitkan melalui menu Edit PDF.
              {' · '}
              <Link href={`/edit-pdf?versionId=${ver.id}`}>Lanjutkan Edit PDF</Link>
            </p>
          </div>
        </div>
      ) : null}

      <div className="workbench-grid">
        <div>
          <section className="surface-panel">
            <h2 className="section-heading">Ringkasan Pengajuan</h2>
            <dl className="meta-dl">
              <div>
                <dt>Status Saat Ini</dt>
                <dd><span className={`status-pill status-${statusBadge.tone}`}>{statusBadge.label}</span></dd>
              </div>
              <div><dt>Jenis Dokumen</dt><dd>{cat ? cat.label : '-'}</dd></div>
              <div><dt>Label Revisi</dt><dd className="tabular">Rev {ver.revisi_label}</dd></div>
              <div><dt>Tanggal Mulai Berlaku</dt><dd className="tabular">{formatDateID(ver.tgl_berlaku)}</dd></div>
              <div><dt>Metode Penyusunan</dt><dd>{ver.metode === 'TEMPLATE' ? 'Template Sistem' : 'Upload PDF'}</dd></div>
              <div><dt>Kata Kunci</dt><dd>{ver.kata_kunci || '-'}</dd></div>
            </dl>
            <div className="panel-divider">
              <div className="meta-label-sm">Ringkasan Perubahan</div>
              <div style={{ marginTop: '4px' }}>{ver.ringkasan_perubahan || '-'}</div>
            </div>
            {canDecide ? (
              <div className="panel-divider">
                <div className="field">
                  <label htmlFor="review-nomor">
                    Penetapan Nomor Dokumen Resmi <span className="req-mark">*</span>
                  </label>
                  <input
                    id="review-nomor"
                    className={`input tabular${liveNomorErr ? ' is-invalid' : ''}`}
                    value={issuedNomor}
                    disabled={saving}
                    placeholder={cat?.contoh_nomor || 'Masukkan nomor dokumen resmi'}
                    aria-invalid={liveNomorErr ? 'true' : undefined}
                    aria-describedby={liveNomorErr ? 'err-review-nomor' : undefined}
                    onChange={(e) => {
                      setIssuedNomor(e.target.value);
                      if (nomorErr) setNomorErr('');
                    }}
                  />
                  <p className="field-help">
                    Contoh: <strong className="tabular">{cat?.contoh_nomor || '-'}</strong>
                  </p>
                  <p id="err-review-nomor" className="field-error" role="alert" hidden={!liveNomorErr}>
                    {liveNomorErr}
                  </p>
                  {seqWarning ? (
                    <p className="field-warning" role="status">{seqWarning.message}</p>
                  ) : null}
                </div>
              </div>
            ) : null}
          </section>

          <section className="surface-panel">
            <h2 className="section-heading">Jejak Pengajuan &amp; Keputusan</h2>
            <ul className="timeline">
              {logs.length ? (
                logs.map((l) => (
                  <li key={l.id} className="timeline-item" style={{ cursor: 'default' }}>
                    <div className="timeline-top">
                      <strong>{formatReviewActionLabel(l.aksi)} - {getUser(state, l.user_id)?.nama || '-'}</strong>
                      <span className="timeline-meta tabular">{formatTimestamp(l.created_at)}</span>
                    </div>
                    <div style={{ fontSize: 'var(--text-sm)' }}>{l.catatan}</div>
                    <AnnotationList annotations={l.annotations || []} />
                  </li>
                ))
              ) : (
                <li className="timeline-item" style={{ cursor: 'default' }}>Belum ada riwayat keputusan.</li>
              )}
            </ul>
          </section>
        </div>

        <DocumentPreviewStage
          id="review-preview-stage"
          ariaLabel="Pemeriksaan berkas dokumen"
          stageLabel={verifPreviewMode === 'SCAN' ? 'Pemeriksaan PDF Hasil Scan' : 'Pemeriksaan Berkas Dokumen'}
          version={canDecide ? { ...ver, nomor: trimmedNomor || ver.nomor } : ver}
          doc={doc}
          mode={verifPreviewMode}
          onModeChange={(nextMode) => setPreviewModeByVersion((prev) => ({ ...prev, [ver.id]: nextMode }))}
          annotations={annotations}
          canAnnotate={canAnnotate}
          canAnnotatePdf={Boolean(canDecide && scanAtt?.id)}
          showReturnedDetails={!canDecide}
          onChangeAnnotations={saving ? undefined : setDraftAnnotations}
          footer={
            ver.attachments?.length ? (
              <ul className="file-pickers">
                {ver.attachments.map((file) => (
                  <li key={file.id || file.nama}>
                    {file.id ? <a href={fileUrl(ver, file.id, true)}>{file.nama}</a> : file.nama}
                  </li>
                ))}
              </ul>
            ) : null
          }
        />
      </div>

      {canDecide ? (
        <div className="bottom-action-bar">
          <a
            href="https://jdih.kemkes.go.id"
            target="_blank"
            rel="noopener noreferrer"
            className="btn btn-ghost"
          >
            <Icon name="externalLink" size={16} />
            <span>Cek JDIH Kemenkes</span>
          </a>
          <button type="button" className="btn btn-danger" disabled={saving} onClick={handleReturn}>
            Kembalikan dengan Catatan
          </button>
          <button type="button" className="btn btn-primary" disabled={saving} onClick={handleApprove}>
            Setujui &amp; Terbitkan
          </button>
        </div>
      ) : null}
    </>
  );
}
