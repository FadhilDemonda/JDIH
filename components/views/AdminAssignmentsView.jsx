'use client';

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useJdih } from '@/components/providers/JdihProvider';
import { CustomSelect } from '@/components/ui/CustomSelect';
import { Icon } from '@/components/ui/Icon';
import { RowMenu } from '@/components/ui/RowMenu';
import { getCurrentUser, getUnit, getUser } from '@/lib/domain';

const UNASSIGNED_FILTER = '__unassigned__';

export function AdminAssignmentsView({ peran }) {
  const router = useRouter();
  const { state, saving, writeAction, showToast } = useJdih();

  const user = getCurrentUser(state);
  const allowed = Boolean(user?.is_super_admin);
  const isKoor = peran === 'KOORDINATOR';
  const oppositePeran = isKoor ? 'MANAJER' : 'KOORDINATOR';

  const activeUsers = useMemo(() => state.users.filter((u) => u.is_active), [state.users]);
  const activeUnits = useMemo(() => state.units.filter((u) => u.is_active), [state.units]);

  const [selectedUserId, setSelectedUserId] = useState('');
  const [selectedUnitId, setSelectedUnitId] = useState('');
  const [unitFilter, setUnitFilter] = useState('');
  const [searchQuery, setSearchQuery] = useState('');

  useEffect(() => {
    if (!allowed) router.replace('/403');
  }, [allowed, router]);

  useEffect(() => {
    if (!selectedUserId && activeUsers[0]) setSelectedUserId(activeUsers[0].id);
  }, [selectedUserId, activeUsers]);

  useEffect(() => {
    if (!selectedUnitId && activeUnits[0]) setSelectedUnitId(activeUnits[0].id);
  }, [selectedUnitId, activeUnits]);

  const assignments = useMemo(
    () => state.userUnits.filter((uu) => uu.peran === peran && uu.is_active),
    [state.userUnits, peran]
  );

  const unassignedUnits = useMemo(() => {
    const assignedUnitIds = new Set(assignments.map((a) => a.unit_id));
    return activeUnits.filter((u) => !assignedUnitIds.has(u.id));
  }, [activeUnits, assignments]);

  const isUnassignedFilter = unitFilter === UNASSIGNED_FILTER;
  const normalizedQuery = searchQuery.trim().toLowerCase();

  const filteredUnassignedUnits = useMemo(() => {
    if (!normalizedQuery) return unassignedUnits;
    return unassignedUnits.filter((u) => `${u.kode || ''} ${u.nama}`.toLowerCase().includes(normalizedQuery));
  }, [unassignedUnits, normalizedQuery]);

  const totalAssignedUsers = useMemo(
    () => new Set(assignments.map((a) => a.user_id)).size,
    [assignments]
  );

  const grouped = useMemo(() => {
    const groupedMap = new Map();
    assignments.forEach((a) => {
      const u = getUser(state, a.user_id);
      const un = getUnit(state, a.unit_id);
      if (!groupedMap.has(a.user_id)) {
        groupedMap.set(a.user_id, { userId: a.user_id, user: u, entries: [] });
      }
      groupedMap.get(a.user_id).entries.push({
        id: a.id,
        unitKode: un ? un.kode : '',
        unitName: un ? un.nama : '-',
      });
    });
    const all = Array.from(groupedMap.values());
    if (!normalizedQuery) return all;
    return all.filter((g) => {
      const userText = `${g.user?.nama || ''} ${g.user?.nik || ''}`.toLowerCase();
      const unitText = g.entries.map((e) => `${e.unitKode} ${e.unitName}`).join(' ').toLowerCase();
      return userText.includes(normalizedQuery) || unitText.includes(normalizedQuery);
    });
  }, [assignments, state, normalizedQuery]);

  if (!allowed) return null;

  function handleAssign() {
    const uid = selectedUserId || activeUsers[0]?.id;
    const unitId = selectedUnitId || activeUnits[0]?.id;
    if (!uid || !unitId) return;
    const conflict = state.userUnits.some(
      (uu) => uu.user_id === uid && uu.unit_id === unitId && uu.peran === oppositePeran && uu.is_active
    );
    if (conflict) {
      showToast('Ditolak: pengguna tidak boleh menjadi Koordinator/SPV dan Manajer di unit yang sama.', 'error');
      return;
    }
    if (state.userUnits.some((uu) => uu.user_id === uid && uu.unit_id === unitId && uu.peran === peran && uu.is_active)) {
      showToast('Penugasan sudah terdaftar aktif.', 'error');
      return;
    }
    writeAction('admin/assignments', 'POST', { user_id: uid, unit_id: unitId, peran }, 'Penugasan tersimpan.');
  }

  function buildAssignMenu(g) {
    const menuItems = g.entries.map((entry) => ({
      label: `Cabut ${entry.unitName}`,
      icon: 'trash',
      danger: true,
      onClick: () => writeAction(`admin/assignments/${entry.id}`, 'DELETE', undefined, 'Penugasan dicabut.'),
    }));
    if (g.entries.length > 1) {
      menuItems.push({
        label: 'Cabut Semua Unit',
        icon: 'trash',
        danger: true,
        onClick: () =>
          writeAction('admin/assignments/revoke', 'PATCH', { ids: g.entries.map((e) => e.id) }, 'Penugasan dicabut.'),
      });
    }
    return menuItems;
  }

  function handlePickUnassignedUnit(unitId) {
    setSelectedUnitId(unitId);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function resetFilters() {
    setUnitFilter('');
    setSearchQuery('');
  }

  const hasActiveFilter = Boolean(unitFilter || normalizedQuery);

  return (
    <>
      <div className="page-header">
        <div>
          <h1 className="page-title">{isKoor ? 'Manajemen Koordinator/SPV' : 'Manajemen Manajer / Ka. Instalasi'}</h1>
          <p className="page-subtitle">
            {isKoor
              ? 'Tetapkan Koordinator/SPV penyusun dokumen per unit kerja.'
              : 'Tetapkan Manajer / Ka. Instalasi untuk satu atau beberapa unit.'}
          </p>
        </div>
      </div>

      <section className="surface-panel">
        <h2 className="section-heading">Tambah Penugasan {isKoor ? 'Koordinator/SPV' : 'Manajer / Ka. Instalasi'}</h2>
        <div className="field-grid" style={{ alignItems: 'end' }}>
          <div className="field col-5">
            <label id="lbl-assign-user" htmlFor="assign-user">Pengguna aktif</label>
            <CustomSelect
              id="assign-user"
              ariaLabelledBy="lbl-assign-user"
              value={selectedUserId}
              options={activeUsers.map((u) => ({ value: u.id, label: `${u.nama} (${u.nik})` }))}
              onChange={setSelectedUserId}
            />
          </div>
          <div className="field col-5">
            <label id="lbl-assign-unit" htmlFor="assign-unit">Unit kerja aktif</label>
            <CustomSelect
              id="assign-unit"
              ariaLabelledBy="lbl-assign-unit"
              value={selectedUnitId}
              options={activeUnits.map((u) => ({ value: u.id, label: u.nama }))}
              onChange={setSelectedUnitId}
            />
          </div>
          <div className="field col-2">
            <button type="button" className="btn btn-primary" disabled={saving} onClick={handleAssign}>
              Simpan
            </button>
          </div>
        </div>
      </section>

      <section className="surface-panel">
        <h2 className="section-heading">
          Daftar Penugasan Aktif ({totalAssignedUsers} {isKoor ? 'Koordinator/SPV' : 'Manajer'} · {assignments.length} Unit)
        </h2>

        <div className="filter-subrow">
          <div className="filter-subrow-right" style={{ flex: '1 1 420px' }}>
            <div className="field admin-search-field">
              <label htmlFor="assign-search">Cari nama, NIK, atau unit</label>
              <input
                id="assign-search"
                className="input"
                type="search"
                value={searchQuery}
                placeholder="Contoh: Dyah, 0455, MUTU"
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>
            <div className="field" style={{ flex: '0 1 260px', minWidth: 200 }}>
              <label id="lbl-assign-unit-filter" htmlFor="assign-unit-filter">Filter unit kerja</label>
              <CustomSelect
                id="assign-unit-filter"
                ariaLabelledBy="lbl-assign-unit-filter"
                value={unitFilter}
                options={[
                  { value: '', label: 'Semua unit kerja' },
                  { value: UNASSIGNED_FILTER, label: `Belum ada penugasan (${unassignedUnits.length} unit)` },
                ]}
                onChange={setUnitFilter}
              />
            </div>
          </div>
          <div className="filter-subrow-right">
            <span className="tabular meta-label-sm">
              {isUnassignedFilter
                ? `Menampilkan ${filteredUnassignedUnits.length} dari ${unassignedUnits.length} unit belum ditugaskan`
                : `Menampilkan ${grouped.length} dari ${totalAssignedUsers} ${isKoor ? 'Koordinator/SPV' : 'Manajer'}`}
            </span>
            {hasActiveFilter && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={resetFilters}>
                Reset
              </button>
            )}
          </div>
        </div>

        {isUnassignedFilter ? (
          filteredUnassignedUnits.length === 0 ? (
            <div className="empty-state">
              <Icon name={normalizedQuery ? 'building' : 'check'} />
              <h3>{normalizedQuery ? 'Unit tidak ditemukan' : 'Semua unit sudah memiliki penugasan'}</h3>
              <p>
                {normalizedQuery
                  ? 'Ubah kata kunci pencarian kode atau nama unit.'
                  : `Seluruh unit kerja aktif sudah memiliki ${isKoor ? 'Koordinator/SPV' : 'Manajer'}.`}
              </p>
              <button type="button" className="btn btn-secondary" onClick={resetFilters}>
                {normalizedQuery ? 'Reset filter' : 'Tampilkan semua unit'}
              </button>
            </div>
          ) : (
            <div className="responsive-table-region">
              <div className="table-wrap responsive-table">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Kode</th>
                      <th>Unit Kerja</th>
                      <th className="col-actions">Aksi</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredUnassignedUnits.map((u) => (
                      <tr key={u.id}>
                        <td className="tabular">{u.kode || '-'}</td>
                        <td>{u.nama}</td>
                        <td className="col-actions">
                          <div className="table-actions">
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => handlePickUnassignedUnit(u.id)}
                            >
                              Tetapkan
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <ul className="responsive-cards" role="list">
                {filteredUnassignedUnits.map((u) => (
                  <li key={u.id} className="responsive-card">
                    <div className="responsive-card-head">
                      <h3>{u.nama}</h3>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => handlePickUnassignedUnit(u.id)}
                      >
                        Tetapkan
                      </button>
                    </div>
                    <dl>
                      <div><dt>Kode</dt><dd className="tabular">{u.kode || '-'}</dd></div>
                    </dl>
                  </li>
                ))}
              </ul>
            </div>
          )
        ) : grouped.length === 0 ? (
          <div className="empty-state">
            <Icon name="users" />
            <h3>{normalizedQuery ? 'Penugasan tidak ditemukan' : 'Belum ada penugasan aktif'}</h3>
            <p>
              {normalizedQuery
                ? 'Ubah kata kunci pencarian nama, NIK, atau unit kerja.'
                : `Tambahkan penugasan ${isKoor ? 'Koordinator/SPV' : 'Manajer'} menggunakan formulir di atas.`}
            </p>
            {normalizedQuery && (
              <button type="button" className="btn btn-secondary" onClick={resetFilters}>
                Reset pencarian
              </button>
            )}
          </div>
        ) : (
          <div className="responsive-table-region">
          <div className="table-wrap responsive-table">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Pengguna</th>
                  <th>NIK</th>
                  <th>Unit Penugasan</th>
                  <th className="col-actions">Aksi</th>
                </tr>
              </thead>
              <tbody>
                {grouped.map((g) => (
                  <tr key={g.userId}>
                    <td>{g.user?.nama || '-'}</td>
                    <td className="tabular">{g.user?.nik || '-'}</td>
                    <td>{g.entries.map((e) => e.unitName).join(', ')}</td>
                    <td className="col-actions">
                      <div className="table-actions">
                        <RowMenu
                          triggerLabel={`Kelola penugasan ${g.user?.nama || 'pengguna'}`}
                          items={buildAssignMenu(g)}
                        />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <ul className="responsive-cards" role="list">
            {grouped.map((g) => (
              <li key={g.userId} className="responsive-card">
                <div className="responsive-card-head">
                  <h3>{g.user?.nama || '-'}</h3>
                  <RowMenu
                    triggerLabel={`Kelola penugasan ${g.user?.nama || 'pengguna'}`}
                    items={buildAssignMenu(g)}
                  />
                </div>
                <dl>
                  <div><dt>NIK</dt><dd className="tabular">{g.user?.nik || '-'}</dd></div>
                  <div><dt>Unit</dt><dd>{g.entries.map((e) => e.unitName).join(', ')}</dd></div>
                </dl>
              </li>
            ))}
          </ul>
        </div>
        )}
      </section>
    </>
  );
}
