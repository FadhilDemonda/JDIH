'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useJdih } from '@/components/providers/JdihProvider';
import { CustomSelect } from '@/components/ui/CustomSelect';
import { Icon } from '@/components/ui/Icon';
import { PageCounts } from '@/components/ui/PageCounts';
import { getCurrentUser, getPrimaryPublishedVersion } from '@/lib/domain';
import { formatDateID } from '@/lib/format';
import {
  REGULATION_STATUSES,
  REGULATION_TYPES,
  formatRegulationLabel,
  getRegulationStatusBadge,
  isRevokedStatus,
} from '@/lib/regulations';

export function AdminRegulationsView() {
  const router = useRouter();
  const { state, saving, writeAction, showToast, openDialog } = useJdih();
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');

  const user = getCurrentUser(state);
  const allowed = Boolean(user?.is_super_admin);

  useEffect(() => {
    if (!allowed) router.replace('/403');
  }, [allowed, router]);

  const affectedDocsByRegId = useMemo(() => {
    const map = new Map();
    const activePrimaryByVersion = new Map();
    for (const doc of state.documents || []) {
      if (doc.status_aktif !== 'AKTIF') continue;
      const primary = getPrimaryPublishedVersion(state, doc.id);
      if (primary?.version?.id) {
        activePrimaryByVersion.set(primary.version.id, {
          docId: doc.id,
          judul: primary.version.judul || doc.id,
          nomor: primary.version.nomor || '',
        });
      }
    }
    for (const link of state.documentRegulations || []) {
      const target = activePrimaryByVersion.get(link.version_id);
      if (!target) continue;
      if (!map.has(link.regulation_id)) map.set(link.regulation_id, new Map());
      map.get(link.regulation_id).set(target.docId, target);
    }
    const result = new Map();
    for (const [regId, docsMap] of map.entries()) {
      result.set(regId, Array.from(docsMap.values()));
    }
    return result;
  }, [state.documents, state.versions, state.documentRegulations]);

  const catalog = state.externalRegulations || [];

  const counts = useMemo(() => {
    const revoked = catalog.filter((r) => isRevokedStatus(r.status)).length;
    const changed = catalog.filter((r) => r.status === 'DIUBAH').length;
    const manual = catalog.filter((r) => r.status === 'PERLU_CEK_MANUAL').length;
    return [
      { label: 'Total Regulasi', count: catalog.length, icon: 'doc' },
      { label: 'Dicabut / Tidak Berlaku', count: revoked, icon: 'shield' },
      { label: 'Diubah', count: changed, icon: 'edit' },
      { label: 'Perlu Cek Manual', count: manual, icon: 'clock' },
    ];
  }, [catalog]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return catalog
      .filter((r) => {
        if (statusFilter && r.status !== statusFilter) return false;
        if (!q) return true;
        return [formatRegulationLabel(r), r.judul, r.nomor, r.tahun, r.replaced_by, r.manual_note]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
          .includes(q);
      })
      .sort((a, b) => {
        const score = (s) => (isRevokedStatus(s) ? 0 : s === 'DIUBAH' ? 1 : s === 'PERLU_CEK_MANUAL' ? 2 : 3);
        const diff = score(a.status) - score(b.status);
        if (diff !== 0) return diff;
        return formatRegulationLabel(a).localeCompare(formatRegulationLabel(b), 'id');
      });
  }, [catalog, search, statusFilter]);

  if (!allowed) return null;

  async function handleBatchCheck() {
    if (saving) return;
    const res = await writeAction('admin/regulations/check', 'POST', { limit: 12 }, '');
    if (res) {
      showToast(`Cek status selesai: ${res.checked || 0} dicek, ${res.changed || 0} status berubah.`, 'success');
    }
  }

  async function handleCheckSingle(reg) {
    if (saving) return;
    const res = await writeAction('admin/regulations/check', 'POST', { id: reg.id, force: true }, '');
    if (res) {
      showToast(
        res.checked
          ? `Status ${formatRegulationLabel(reg)} diperbarui.`
          : `Gagal menghubungi sumber untuk ${formatRegulationLabel(reg)}.`,
        res.checked ? 'success' : 'error'
      );
    }
  }

  async function handleAddRegulation() {
    const res = await openDialog({
      title: 'Tambah Regulasi Eksternal',
      body: (
        <div className="stack-form">
          <div className="field">
            <label htmlFor="admin-reg-jenis">Jenis Peraturan</label>
            <select id="admin-reg-jenis" className="input" defaultValue="PERMENKES">
              {Object.values(REGULATION_TYPES).map((t) => (
                <option key={t.code} value={t.code}>{t.label} ({t.short})</option>
              ))}
            </select>
          </div>
          <div className="field-grid-2">
            <div className="field">
              <label htmlFor="admin-reg-nomor">Nomor</label>
              <input id="admin-reg-nomor" className="input" type="text" placeholder="24 atau 269/MENKES/PER/III/2008" required />
            </div>
            <div className="field">
              <label htmlFor="admin-reg-tahun">Tahun</label>
              <input id="admin-reg-tahun" className="input tabular" type="number" min="1945" max="2100" placeholder="2022" required />
            </div>
          </div>
          <div className="field">
            <label htmlFor="admin-reg-judul">Judul / Tentang (Opsional)</label>
            <input id="admin-reg-judul" className="input" type="text" placeholder="Otomatis terisi jika cocok di BPK" />
          </div>
        </div>
      ),
      confirmLabel: 'Simpan & Cek BPK',
      onValidate: (dialog) => {
        const jenis = dialog.querySelector('#admin-reg-jenis').value;
        const nomor = dialog.querySelector('#admin-reg-nomor').value.trim();
        const tahun = dialog.querySelector('#admin-reg-tahun').value.trim();
        const judul = dialog.querySelector('#admin-reg-judul').value.trim();
        if (!nomor || !/^\d{4}$/.test(tahun)) {
          dialog.querySelector('#admin-reg-nomor').reportValidity();
          dialog.querySelector('#admin-reg-tahun').reportValidity();
          return null;
        }
        return { jenis, nomor, tahun, judul };
      },
    });
    if (!res) return;
    await writeAction('admin/regulations', 'POST', res, 'Regulasi ditambahkan dan dicek ke BPK.');
  }

  async function handleOverride(reg) {
    const res = await openDialog({
      title: `Override Manual: ${formatRegulationLabel(reg)}`,
      body: (
        <div className="stack-form">
          <div className="field">
            <label htmlFor="ovr-status">Status Keberlakuan</label>
            <select id="ovr-status" className="input" defaultValue={reg.status || 'BERLAKU'}>
              {REGULATION_STATUSES.map((s) => (
                <option key={s} value={s}>{getRegulationStatusBadge(s).label}</option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="ovr-judul">Judul / Tentang</label>
            <input id="ovr-judul" className="input" type="text" defaultValue={reg.judul || ''} />
          </div>
          <div className="field">
            <label htmlFor="ovr-replaced">Dicabut / Diubah Oleh</label>
            <input
              id="ovr-replaced"
              className="input"
              type="text"
              defaultValue={reg.replaced_by || ''}
              placeholder="Contoh: Permenkes No. 24 Tahun 2022"
            />
          </div>
          <div className="field">
            <label htmlFor="ovr-url">Tautan Sumber Resmi</label>
            <input
              id="ovr-url"
              className="input"
              type="url"
              defaultValue={reg.source_url || ''}
              placeholder="https://peraturan.bpk.go.id/..."
            />
          </div>
          <div className="field">
            <label htmlFor="ovr-note">Catatan Admin / Tim Hukum</label>
            <textarea
              id="ovr-note"
              className="input"
              rows={2}
              defaultValue={reg.manual_note || ''}
              placeholder="Alasan override atau catatan verifikasi manual"
            />
          </div>
        </div>
      ),
      confirmLabel: 'Simpan Override',
      onValidate: (dialog) => ({
        status: dialog.querySelector('#ovr-status').value,
        judul: dialog.querySelector('#ovr-judul').value.trim(),
        replaced_by: dialog.querySelector('#ovr-replaced').value.trim(),
        source_url: dialog.querySelector('#ovr-url').value.trim(),
        manual_note: dialog.querySelector('#ovr-note').value.trim(),
        is_manual_override: true,
      }),
    });
    if (!res) return;
    await writeAction(`admin/regulations/${reg.id}`, 'PATCH', res, 'Status regulasi diperbarui secara manual.');
  }

  async function handleDelete(reg) {
    const res = await openDialog({
      title: 'Hapus Regulasi Eksternal',
      body: (
        <p>
          Hapus <strong>{formatRegulationLabel(reg)}</strong> dari katalog dan lepaskan tautannya dari semua dokumen?
        </p>
      ),
      confirmLabel: 'Ya, Hapus',
      confirmTone: 'danger',
    });
    if (!res) return;
    await writeAction(`admin/regulations/${reg.id}`, 'DELETE', undefined, 'Regulasi dihapus.');
  }

  return (
    <>
      <div className="page-header">
        <div>
          <h1 className="page-title">Regulasi Eksternal &amp; Status Berlaku</h1>
          <p className="page-subtitle">
            Katalog UU, PP, Perpres, Permenkes, dan Kepmenkes yang dirujuk dokumen RS AN-NISA (sumber: JDIH BPK + JDIH Kemenkes + override manual).
          </p>
        </div>
        <div className="page-actions">
          <button type="button" className="btn btn-secondary" disabled={saving || !catalog.length} onClick={handleBatchCheck}>
            <Icon name="search" />
            <span>Cek Status (Batch)</span>
          </button>
          <button type="button" className="btn btn-primary" disabled={saving} onClick={handleAddRegulation}>
            <Icon name="plus" />
            <span>Tambah Regulasi</span>
          </button>
        </div>
      </div>

      <PageCounts label="Ringkasan status regulasi" counts={counts} cards />

      <section className="surface-panel" aria-label="Filter regulasi eksternal">
        <div className="filter-bar filter-bar-3">
          <div className="field document-filter-search">
            <label htmlFor="reg-search-input">Cari regulasi</label>
            <input
              id="reg-search-input"
              className="input"
              type="search"
              value={search}
              placeholder="Nomor, tahun, judul, atau pengganti"
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <div className="field">
            <label id="lbl-reg-status" htmlFor="reg-status-filter">Status</label>
            <CustomSelect
              id="reg-status-filter"
              ariaLabelledBy="lbl-reg-status"
              value={statusFilter}
              options={[
                { value: '', label: 'Semua status' },
                ...REGULATION_STATUSES.map((s) => ({ value: s, label: getRegulationStatusBadge(s).label })),
              ]}
              onChange={(val) => setStatusFilter(val)}
            />
          </div>
        </div>
      </section>

      <section className="surface-panel" style={{ marginTop: '16px' }}>
        {filtered.length === 0 ? (
          <div className="empty-state">
            <Icon name="shield" />
            <h3>Belum ada regulasi tercatat</h3>
            <p>Regulasi akan tercatat otomatis saat dokumen template disimpan atau PDF dipindai.</p>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Peraturan</th>
                  <th>Status</th>
                  <th>Dokumen RS Terdampak</th>
                  <th>Dicek</th>
                  <th>Aksi</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((reg) => {
                  const badge = getRegulationStatusBadge(reg.status);
                  const affected = affectedDocsByRegId.get(reg.id) || [];
                  return (
                    <tr key={reg.id}>
                      <td>
                        <strong>{formatRegulationLabel(reg)}</strong>
                        {reg.judul ? <div className="table-sub">{reg.judul}</div> : null}
                        {reg.replaced_by ? (
                          <div className="table-sub">Pengganti: {reg.replaced_by}</div>
                        ) : null}
                        {reg.manual_note ? (
                          <div className="table-sub">Catatan: {reg.manual_note}</div>
                        ) : null}
                        {reg.source_url ? (
                          <div className="table-sub">
                            <a href={reg.source_url} target="_blank" rel="noopener noreferrer">
                              {reg.source_url.includes('kemkes.go.id') ? 'JDIH Kemenkes' : 'JDIH BPK'}
                            </a>
                          </div>
                        ) : null}
                      </td>
                      <td>
                        <div className="regulation-badges">
                          <span className={`status-pill status-${badge.tone}`}>{badge.label}</span>
                          {reg.is_manual_override ? (
                            <span className="status-pill status-neutral">Manual</span>
                          ) : null}
                        </div>
                      </td>
                      <td>
                        {affected.length === 0 ? (
                          <span className="table-sub">0 dokumen aktif</span>
                        ) : (
                          <div className="regulation-doc-links">
                            <strong>{affected.length} dokumen:</strong>{' '}
                            {affected.slice(0, 3).map((d, idx) => (
                              <span key={d.docId}>
                                {idx > 0 ? ', ' : ''}
                                <Link href={`/dokumen/${d.docId}`}>{d.judul}</Link>
                              </span>
                            ))}
                            {affected.length > 3 ? ` (+${affected.length - 3} lainnya)` : ''}
                          </div>
                        )}
                      </td>
                      <td className="tabular">
                        {reg.checked_at ? formatDateID(reg.checked_at) : '-'}
                      </td>
                      <td>
                        <div className="upload-file-actions">
                          <button
                            type="button"
                            className="btn btn-secondary btn-compact"
                            disabled={saving}
                            onClick={() => handleCheckSingle(reg)}
                          >
                            Cek Status
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-compact"
                            disabled={saving}
                            onClick={() => handleOverride(reg)}
                          >
                            Override
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger btn-compact"
                            disabled={saving}
                            onClick={() => handleDelete(reg)}
                          >
                            Hapus
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
