'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useJdih } from '@/components/providers/JdihProvider';
import { CustomSelect } from '@/components/ui/CustomSelect';
import { Icon } from '@/components/ui/Icon';
import { api, uploadChunkedFile, versionPath } from '@/lib/api';
import {
  getActiveVerifierUnitIds,
  getActiveVerifierUserIds,
  getCurrentUser,
  getMyUnitIds,
  getSortedCategories,
  getUserUnitsFor,
  isAnyAuthor,
  isCategoryActive,
  isSpoCategoryLayout,
} from '@/lib/domain';

function titleFromFilename(filename) {
  return String(filename || '')
    .replace(/\.pdf$/i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function QuickNonSpoSubmitView() {
  const router = useRouter();
  const { state, saving, setSnapshot, showToast, refreshState } = useJdih();
  const user = getCurrentUser(state);
  const allowed = isAnyAuthor(state, user);

  const fileInputRef = useRef(null);
  const [dragOver, setDragOver] = useState(false);
  const [unitId, setUnitId] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [judul, setJudul] = useState('');
  const [autoTitled, setAutoTitled] = useState(true);
  const [tglDokumen, setTglDokumen] = useState(state.today || '');
  const [file, setFile] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [progress, setProgress] = useState(0);
  const [stepLabel, setStepLabel] = useState('');
  const [formErr, setFormErr] = useState('');

  const allowedUnits = useMemo(() => {
    if (!allowed) return [];
    if (user.is_super_admin) return state.units.filter((u) => u.is_active);
    const ids = new Set([
      ...getUserUnitsFor(state, user.id, 'KOORDINATOR'),
      ...getUserUnitsFor(state, user.id, 'MANAJER'),
    ]);
    return state.units.filter((u) => u.is_active && ids.has(u.id));
  }, [allowed, state, user]);

  const nonSpoCategories = useMemo(
    () =>
      getSortedCategories(state.categories).filter(
        (c) => isCategoryActive(c) && !isSpoCategoryLayout(c)
      ),
    [state.categories]
  );

  const defaultUnitId = useMemo(() => {
    if (!allowedUnits.length) return '';
    const myIds = getMyUnitIds(state, user);
    return myIds.find((id) => allowedUnits.some((u) => u.id === id)) || allowedUnits[0]?.id || '';
  }, [allowedUnits, state, user]);

  useEffect(() => {
    if (!allowed) {
      router.replace('/403');
      return;
    }
    if (!unitId || !allowedUnits.some((u) => u.id === unitId)) {
      setUnitId(defaultUnitId);
    }
  }, [allowed, allowedUnits, defaultUnitId, unitId, router]);

  useEffect(() => {
    if (!allowed || !nonSpoCategories.length) return;
    if (!categoryId || !nonSpoCategories.some((c) => c.id === categoryId)) {
      setCategoryId(nonSpoCategories[0].id);
    }
  }, [allowed, nonSpoCategories, categoryId]);

  useEffect(() => {
    if (!tglDokumen && state.today) {
      setTglDokumen(state.today);
    }
  }, [tglDokumen, state.today]);

  if (!allowed) return null;

  const selectedCategory = nonSpoCategories.find((c) => c.id === categoryId) || nonSpoCategories[0] || null;

  function pickFile(picked) {
    if (!picked) return;
    if (!/\.pdf$/i.test(picked.name)) {
      setFormErr('Berkas harus berformat PDF (.pdf).');
      showToast('Berkas harus berformat PDF (.pdf).', 'error');
      return;
    }
    if (picked.size > 20 * 1024 * 1024) {
      setFormErr('Ukuran berkas maksimal 20 MB.');
      showToast('Ukuran berkas maksimal 20 MB.', 'error');
      return;
    }
    setFormErr('');
    setFile(picked);
    if (!judul.trim() || autoTitled) {
      setJudul(titleFromFilename(picked.name));
      setAutoTitled(true);
    }
  }

  async function handleSubmit(e) {
    e.preventDefault();
    if (submitting || saving) return;
    if (!file) {
      setFormErr('Silakan seret atau pilih berkas PDF terlebih dahulu.');
      return;
    }
    const effectiveUnitId = unitId || allowedUnits[0]?.id || '';
    const effectiveCategory = selectedCategory || nonSpoCategories[0] || null;
    const effectiveJudul = judul.trim() || titleFromFilename(file.name) || 'Dokumen PDF';
    const effectiveDate = tglDokumen || state.today || new Date().toISOString().slice(0, 10);

    if (!effectiveUnitId) {
      setFormErr('Unit pemilik belum tersedia untuk akun Anda.');
      return;
    }
    if (!effectiveCategory) {
      setFormErr('Belum ada jenis dokumen non-SPO yang aktif.');
      return;
    }

    setFormErr('');
    setSubmitting(true);
    setProgress(0);
    let createdVersionId = null;

    try {
      setStepLabel('Menyiapkan pengajuan…');
      const created = await api('documents', 'POST', {
        unit_id: effectiveUnitId,
        category_id: effectiveCategory.id,
        metode: 'UPLOAD',
      });
      if (created.state) setSnapshot(created.state);
      createdVersionId = created.versionId;
      const createdVersion = created.state?.versions?.find((v) => v.id === createdVersionId) || {
        id: createdVersionId,
        edit_version: 1,
        judul: '',
        nomor: '',
        revisi_label: '00',
        tgl_dokumen: effectiveDate,
        tgl_berlaku: effectiveDate,
        kata_kunci: '',
        ringkasan_perubahan: '',
        sections: {},
      };

      setStepLabel('Mengunggah berkas PDF…');
      const uploadedVersion = await uploadChunkedFile({
        version: createdVersion,
        file,
        kind: 'PDF',
        onProgress: setProgress,
        onState: setSnapshot,
      });

      setStepLabel('Mengirim ke verifikator…');
      await api(versionPath(createdVersionId, '/submit'), 'POST', {
        edit_version: uploadedVersion?.edit_version ?? createdVersion.edit_version ?? 1,
        judul: effectiveJudul,
        nomor: '',
        revisi_label: '00',
        tgl_dokumen: effectiveDate,
        tgl_berlaku: effectiveDate,
        kata_kunci: '',
        ringkasan_perubahan: '',
        sections: {},
      });

      await refreshState();
      showToast('Dokumen non-SPO terkirim ke verifikator.', 'success');
      router.push('/pengajuan');
    } catch (err) {
      showToast(err.message || 'Gagal mengirim pengajuan.', 'error');
      setFormErr(err.message || 'Gagal mengirim pengajuan.');
      if (createdVersionId) {
        router.push(`/pengajuan/${createdVersionId}`);
      }
    } finally {
      setSubmitting(false);
      setStepLabel('');
    }
  }

  return (
    <>
      <div className="page-header">
        <div>
          <Link href="/pengajuan" className="btn btn-ghost btn-compact back-link">
            <Icon name="arrowLeft" />
            <span>Kembali ke Pengajuan Unit</span>
          </Link>
          <h1 className="page-title">Tambah PDF</h1>
          <p className="page-subtitle">
            Seret &amp; jatuhkan berkas PDF untuk langsung diajukan ke verifikator.
          </p>
        </div>
      </div>

      <form className="surface-panel" style={{ maxWidth: '860px' }} onSubmit={handleSubmit} noValidate>
        <div
          className={`dropzone-pdf${dragOver ? ' is-dragover' : ''}${file ? ' has-file' : ''}`}
          role="button"
          tabIndex={0}
          aria-label="Seret dan jatuhkan berkas PDF di sini atau klik untuk memilih berkas"
          onClick={() => !submitting && fileInputRef.current?.click()}
          onKeyDown={(e) => {
            if ((e.key === 'Enter' || e.key === ' ') && !submitting) {
              e.preventDefault();
              fileInputRef.current?.click();
            }
          }}
          onDragOver={(e) => {
            e.preventDefault();
            if (!submitting) setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            if (submitting) return;
            const dropped = e.dataTransfer?.files?.[0];
            if (dropped) pickFile(dropped);
          }}
        >
          <input
            ref={fileInputRef}
            type="file"
            accept=".pdf,application/pdf"
            hidden
            disabled={submitting}
            onChange={(e) => {
              const picked = e.target.files?.[0];
              if (picked) pickFile(picked);
              e.target.value = '';
            }}
          />
          <Icon name="upload" size={28} />
          {file ? (
            <div className="dropzone-pdf-selected">
              <strong>{file.name}</strong>
              <span className="meta-label-sm tabular">
                {Math.max(1, Math.round(file.size / 1024))} KB · Klik atau seret berkas lain untuk mengganti
              </span>
            </div>
          ) : (
            <div className="dropzone-pdf-empty">
              <strong>Seret &amp; jatuhkan file PDF di sini</strong>
              <span className="meta-label-sm">Atau klik untuk memilih file PDF dari komputer (maksimal 20 MB)</span>
            </div>
          )}
        </div>

        <div className="field-grid" style={{ marginTop: '18px' }}>
          <div className="field col-12">
            <label id="lbl-quick-unit" htmlFor="quick-unit">
              Unit pemilik dokumen
            </label>
            <CustomSelect
              id="quick-unit"
              ariaLabelledBy="lbl-quick-unit"
              value={unitId}
              options={allowedUnits.map((u) => ({ value: u.id, label: u.nama }))}
              onChange={setUnitId}
            />
          </div>

          <div className="field col-12">
            <label>Jenis dokumen non-SPO</label>
            {nonSpoCategories.length === 0 ? (
              <p className="field-error" role="alert">Belum ada jenis dokumen non-SPO yang aktif.</p>
            ) : (
              <div className="choice-grid" role="radiogroup" aria-label="Pilih jenis dokumen non-SPO">
                {nonSpoCategories.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    className="choice-option"
                    role="radio"
                    disabled={submitting}
                    aria-checked={selectedCategory?.id === c.id}
                    onClick={() => setCategoryId(c.id)}
                  >
                    <div className="choice-option-head">
                      <strong>{c.label}</strong>
                    </div>
                    <span className="tabular meta-label-sm">Contoh: {c.contoh_nomor}</span>
                  </button>
                ))}
              </div>
            )}
            {selectedCategory ? (
              <p className="field-help">
                Verifikator &amp; penerbit nomor:{' '}
                <strong>
                  {(() => {
                    const verifierUserIds = getActiveVerifierUserIds(state, selectedCategory);
                    const verifierIds = getActiveVerifierUnitIds(state, selectedCategory);
                    if (verifierUserIds.length > 0) {
                      return verifierUserIds
                        .map((uid) => state.users.find((u) => u.id === uid)?.nama || uid)
                        .join(', ');
                    }
                    if (!verifierIds.length) return 'Manajer / Ka. Instalasi unit pemilik';
                    return verifierIds
                      .map((uid) => state.units.find((u) => u.id === uid)?.nama || uid)
                      .join(', ');
                  })()}
                </strong>
              </p>
            ) : null}
          </div>

          <div className="field col-8">
            <label htmlFor="quick-judul">
              Judul dokumen
            </label>
            <input
              id="quick-judul"
              className="input"
              value={judul}
              disabled={submitting}
              placeholder="Otomatis terisi dari nama file PDF"
              onChange={(e) => {
                setJudul(e.target.value);
                setAutoTitled(false);
                if (formErr) setFormErr('');
              }}
            />
          </div>

          <div className="field col-4">
            <label htmlFor="quick-tgl">
              Tanggal dokumen
            </label>
            <input
              id="quick-tgl"
              className="input tabular"
              type="date"
              value={tglDokumen}
              disabled={submitting}
              onChange={(e) => {
                setTglDokumen(e.target.value);
                if (formErr) setFormErr('');
              }}
            />
          </div>
        </div>

        {formErr ? (
          <p className="field-error" role="alert" style={{ marginTop: '12px' }}>
            {formErr}
          </p>
        ) : null}

        {submitting ? (
          <div className="upload-progress-box" role="status" style={{ marginTop: '12px' }}>
            <span>{stepLabel}</span>
            {progress > 0 ? <strong className="tabular"> {progress}%</strong> : null}
          </div>
        ) : null}

        <div className="action-row-end" style={{ marginTop: '18px' }}>
          <Link href="/pengajuan" className="btn btn-secondary">Batal</Link>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={submitting || saving || !nonSpoCategories.length}
          >
            <Icon name="upload" size={16} />
            <span>{submitting ? 'Mengirim…' : 'Kirim ke Verifikator'}</span>
          </button>
        </div>
      </form>
    </>
  );
}
