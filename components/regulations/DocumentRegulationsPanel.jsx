'use client';

import { useState } from 'react';
import { useJdih } from '@/components/providers/JdihProvider';
import { Icon } from '@/components/ui/Icon';
import { fileUrl, versionPath } from '@/lib/api';
import { getScanPdfAttachment, getVersionRegulationSummary } from '@/lib/domain';
import { formatDateID } from '@/lib/format';
import { extractRegulationsFromPdfSource } from '@/lib/pdf-regulations';
import { REGULATION_TYPES, formatRegulationLabel, getRegulationStatusBadge } from '@/lib/regulations';

export function RegulationWarningBanner({ state, versionId }) {
  const { revokedItems, changedItems } = getVersionRegulationSummary(state, versionId);
  if (revokedItems.length === 0 && changedItems.length === 0) return null;

  return (
    <>
      {revokedItems.length > 0 ? (
        <div className="notice-banner danger" role="alert">
          <div>
            <strong>
              Peringatan Dasar Hukum: {revokedItems.length} peraturan rujukan sudah tidak berlaku / dicabut
            </strong>
            <ul className="regulation-banner-list">
              {revokedItems.map(({ link, reg }) => (
                <li key={link.id}>
                  <strong>{formatRegulationLabel(reg)}</strong>
                  {reg.judul ? ` — ${reg.judul}` : ''}
                  {reg.replaced_by ? ` (${reg.replaced_by})` : ''}
                  {reg.source_url ? (
                    <>
                      {' · '}
                      <a href={reg.source_url} target="_blank" rel="noopener noreferrer">
                        {reg.source_url.includes('kemkes.go.id') ? 'Cek Kemenkes' : 'Cek BPK'}
                      </a>
                    </>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}

      {changedItems.length > 0 ? (
        <div className="notice-banner warning" role="status">
          <div>
            <strong>
              Perhatian Dasar Hukum: {changedItems.length} peraturan rujukan mengalami perubahan
            </strong>
            <ul className="regulation-banner-list">
              {changedItems.map(({ link, reg }) => (
                <li key={link.id}>
                  <strong>{formatRegulationLabel(reg)}</strong>
                  {reg.replaced_by ? ` (${reg.replaced_by})` : ''}
                  {reg.source_url ? (
                    <>
                      {' · '}
                      <a href={reg.source_url} target="_blank" rel="noopener noreferrer">
                        {reg.source_url.includes('kemkes.go.id') ? 'Cek Kemenkes' : 'Cek BPK'}
                      </a>
                    </>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}
    </>
  );
}

export function DocumentRegulationsPanel({ state, version, doc, canEdit }) {
  const { saving, writeAction, showToast, openDialog } = useJdih();
  const [scanning, setScanning] = useState(false);

  if (!version) return null;

  const { items } = getVersionRegulationSummary(state, version.id);
  const scanAtt = getScanPdfAttachment(version);
  const hasPdf = version.metode === 'TEMPLATE' || Boolean(scanAtt);

  async function handleScanPdf() {
    if (scanning || saving || !hasPdf) return;
    setScanning(true);
    try {
      const target = version.metode === 'UPLOAD' || scanAtt ? 'scan' : 'pdf';
      const res = await extractRegulationsFromPdfSource({ url: fileUrl(version, target) });
      if (res.isLikelyScan) {
        showToast('PDF tampak berupa hasil scan gambar tanpa teks. Gunakan Tambah Manual untuk mencatat dasar hukum.', 'error');
        return;
      }
      if (!res.items.length) {
        showToast('Tidak ditemukan rujukan UU/PP/Perpres/Permenkes di PDF ini.', 'error');
        return;
      }
      await writeAction(
        versionPath(version.id, '/regulations/sync'),
        'POST',
        { items: res.items, sumber: 'AUTO_PDF', replaceAuto: false },
        `${res.items.length} dasar hukum dipindai dan dicek ke BPK.`
      );
    } catch (err) {
      showToast(err?.message || 'Gagal memindai dasar hukum dari PDF.', 'error');
    } finally {
      setScanning(false);
    }
  }

  async function handleAddManual() {
    let selectedJenis = 'PERMENKES';
    const res = await openDialog({
      title: 'Tambah Dasar Hukum Manual',
      body: (
        <div className="stack-form">
          <div className="field">
            <label htmlFor="reg-add-jenis">Jenis Peraturan</label>
            <select
              id="reg-add-jenis"
              className="input"
              defaultValue={selectedJenis}
              onChange={(e) => { selectedJenis = e.target.value; }}
            >
              {Object.values(REGULATION_TYPES).map((t) => (
                <option key={t.code} value={t.code}>{t.label} ({t.short})</option>
              ))}
            </select>
          </div>
          <div className="field-grid-2">
            <div className="field">
              <label htmlFor="reg-add-nomor">Nomor</label>
              <input
                id="reg-add-nomor"
                className="input"
                type="text"
                placeholder="Contoh: 24 atau 269/MENKES/PER/III/2008"
                required
              />
            </div>
            <div className="field">
              <label htmlFor="reg-add-tahun">Tahun</label>
              <input
                id="reg-add-tahun"
                className="input tabular"
                type="number"
                min="1945"
                max="2100"
                placeholder="2022"
                required
              />
            </div>
          </div>
          <p className="field-help">
            Sistem akan otomatis mengecek status keberlakuan ke JDIH BPK &amp; JDIH Kemenkes setelah disimpan.
          </p>
        </div>
      ),
      confirmLabel: 'Simpan & Cek Status',
      onValidate: (dialog) => {
        const jenis = dialog.querySelector('#reg-add-jenis').value;
        const nomor = dialog.querySelector('#reg-add-nomor').value.trim();
        const tahun = dialog.querySelector('#reg-add-tahun').value.trim();
        if (!nomor || !/^\d{4}$/.test(tahun)) {
          dialog.querySelector('#reg-add-nomor').reportValidity();
          dialog.querySelector('#reg-add-tahun').reportValidity();
          return null;
        }
        return { jenis, nomor, tahun };
      },
    });
    if (!res) return;
    await writeAction(
      versionPath(version.id, '/regulations'),
      'POST',
      res,
      'Dasar hukum ditambahkan dan dicek.'
    );
  }

  async function handleRemoveLink(linkId) {
    await writeAction(
      versionPath(version.id, `/regulations/${linkId}`),
      'DELETE',
      undefined,
      'Referensi dasar hukum dihapus.'
    );
  }

  return (
    <section className="surface-panel" style={{ marginTop: '16px' }}>
      <div className="scan-upload-head" style={{ marginBottom: '10px' }}>
        <h2 className="section-heading" style={{ margin: 0 }}>Dasar Hukum &amp; Status Berlaku</h2>
        {canEdit ? (
          <div className="upload-file-actions">
            {hasPdf ? (
              <button
                type="button"
                className="btn btn-secondary btn-compact"
                disabled={scanning || saving}
                onClick={handleScanPdf}
              >
                <Icon name="search" size={14} />
                <span>{scanning ? 'Memindai…' : 'Pindai dari PDF'}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn-secondary btn-compact"
              disabled={saving || scanning}
              onClick={handleAddManual}
            >
              <Icon name="plus" size={14} />
              <span>Tambah Manual</span>
            </button>
          </div>
        ) : null}
      </div>

      {items.length === 0 ? (
        <p className="field-help" style={{ margin: 0 }}>
          Belum ada rujukan UU/PP/Perpres/Permenkes yang tercatat pada versi ini.
          {canEdit && hasPdf ? ' Klik "Pindai dari PDF" atau "Tambah Manual" untuk mendeteksi status keberlakuan.' : ''}
        </p>
      ) : (
        <ul className="regulation-list">
          {items.map(({ link, reg }) => {
            const badge = getRegulationStatusBadge(reg.status);
            return (
              <li key={link.id} className="regulation-item">
                <div className="regulation-item-head">
                  <div>
                    <strong>{formatRegulationLabel(reg)}</strong>
                    {reg.judul ? <div className="regulation-item-title">{reg.judul}</div> : null}
                  </div>
                  <div className="regulation-badges">
                    <span className={`status-pill status-${badge.tone}`}>{badge.label}</span>
                    {reg.is_manual_override ? (
                      <span className="status-pill status-neutral">Manual</span>
                    ) : null}
                  </div>
                </div>
                {reg.replaced_by ? (
                  <div className="regulation-item-meta">
                    <strong>Pengganti/Perubahan:</strong> {reg.replaced_by}
                  </div>
                ) : null}
                {reg.manual_note ? (
                  <div className="regulation-item-meta">
                    <strong>Catatan Admin:</strong> {reg.manual_note}
                  </div>
                ) : null}
                <div className="regulation-item-meta">
                  <span>
                    {reg.checked_at ? `Dicek ${formatDateID(reg.checked_at)}` : 'Belum dicek ke BPK'}
                  </span>
                  {reg.source_url ? (
                    <>
                      {' · '}
                      <a href={reg.source_url} target="_blank" rel="noopener noreferrer">
                        {reg.source_url.includes('kemkes.go.id') ? 'Lihat di JDIH Kemenkes' : 'Lihat di JDIH BPK'}
                      </a>
                    </>
                  ) : null}
                  {canEdit ? (
                    <>
                      {' · '}
                      <button
                        type="button"
                        className="btn-link-danger"
                        disabled={saving}
                        onClick={() => handleRemoveLink(link.id)}
                      >
                        Hapus
                      </button>
                    </>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
