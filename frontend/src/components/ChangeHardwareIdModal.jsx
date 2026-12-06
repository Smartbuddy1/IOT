import React, { useState, useEffect, useMemo } from 'react';
import axios from 'axios';
import toast from 'react-hot-toast';
import Modal from './Modal';

/**
 * Shared modal for reprogramming a PCB's Hardware ID, supporting both
 * renaming to a brand-new ID and safely linking to a pre-registered (QR) machine.
 */
const ChangeHardwareIdModal = ({ isOpen, onClose, machine, onSuccess }) => {
  const [mode, setMode] = useState('link'); // 'link' | 'new'
  const [newHardwareId, setNewHardwareId] = useState('');
  const [targetSearch, setTargetSearch] = useState('');
  const [existingMachines, setExistingMachines] = useState([]);
  const [loadingTargets, setLoadingTargets] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setMode('link');
    setNewHardwareId('');
    setTargetSearch('');

    let cancelled = false;
    setLoadingTargets(true);
    axios
      .get(`${import.meta.env.VITE_API_BASE_URL}/machines?include_unassigned=true`)
      .then((res) => {
        if (!cancelled) {
          setExistingMachines(res.data.machines || []);
        }
      })
      .catch(() => {
        if (!cancelled) setExistingMachines([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingTargets(false);
      });

    return () => {
      cancelled = true;
    };
  }, [isOpen, machine?.id]);

  const filteredTargets = useMemo(() => {
    const q = targetSearch.trim().toLowerCase();
    return existingMachines
      .filter((m) => m.id !== machine?.id && m.machine_id !== machine?.machine_id)
      .filter((m) => {
        if (!q) return true;
        return (
          m.machine_id?.toLowerCase().includes(q) ||
          m.client_name?.toLowerCase().includes(q) ||
          m.project_name?.toLowerCase().includes(q)
        );
      });
  }, [existingMachines, machine, targetSearch]);

  const selectedTarget = useMemo(
    () => existingMachines.find((m) => m.machine_id === newHardwareId) || null,
    [existingMachines, newHardwareId]
  );

  const isTargetOnline =
    selectedTarget &&
    ['ready', 'active', 'busy', 'online', 'water_low'].includes(
      (selectedTarget.status || '').toLowerCase()
    );

  const handleSubmit = async (e) => {
    e.preventDefault();
    const targetId = newHardwareId.trim();
    if (!targetId) {
      toast.error(
        mode === 'link'
          ? 'Please select a pre-registered Machine ID'
          : 'Please enter a new Hardware ID'
      );
      return;
    }

    setSubmitting(true);
    try {
      const res = await axios.post(
        `${import.meta.env.VITE_API_BASE_URL}/machines/${machine.id}/change-hardware-id`,
        {
          new_machine_id: targetId,
          link_existing: mode === 'link',
        }
      );
      toast.success(
        res.data?.message || `Hardware ID successfully changed to ${targetId}`
      );
      onClose();
      if (onSuccess) onSuccess();
    } catch (error) {
      console.error('Failed to change hardware ID', error);
      toast.error(
        error.response?.data?.message || 'Error changing hardware ID'
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="Change / Link PCB Hardware ID">
      <form
        onSubmit={handleSubmit}
        style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}
      >
        <div className="form-group">
          <label className="form-label">Current PCB ID</label>
          <input
            type="text"
            className="form-input"
            value={machine?.machine_id || ''}
            disabled
            style={{ backgroundColor: 'var(--slate-100)', cursor: 'not-allowed', fontWeight: 600 }}
          />
          <small style={{ color: 'var(--slate-500)', marginTop: '4px', display: 'block' }}>
            Current ID of the physical PCB in the database.
          </small>
        </div>

        <div style={{ display: 'flex', gap: '0.5rem' }}>
          <button
            type="button"
            className={`btn ${mode === 'link' ? 'btn-primary' : 'btn-secondary'}`}
            style={{ flex: 1, fontSize: '0.85rem' }}
            onClick={() => {
              setMode('link');
              setNewHardwareId('');
            }}
          >
            Link to Existing (QR) Machine
          </button>
          <button
            type="button"
            className={`btn ${mode === 'new' ? 'btn-primary' : 'btn-secondary'}`}
            style={{ flex: 1, fontSize: '0.85rem' }}
            onClick={() => {
              setMode('new');
              setNewHardwareId('');
            }}
          >
            Enter Brand New ID
          </button>
        </div>

        {mode === 'link' ? (
          <>
            <div className="form-group">
              <label className="form-label">Search Pre-Registered Machine</label>
              <input
                type="text"
                className="form-input"
                value={targetSearch}
                onChange={(e) => setTargetSearch(e.target.value)}
                placeholder="Search ID, Client, or Project (e.g. SBE2T50)..."
              />
            </div>

            <div className="form-group">
              <label className="form-label">Select Target Machine ID *</label>
              <select
                className="form-input"
                value={newHardwareId}
                onChange={(e) => setNewHardwareId(e.target.value)}
                required
                disabled={loadingTargets}
              >
                <option value="">
                  {loadingTargets
                    ? 'Loading registered machines...'
                    : `-- Select Machine (${filteredTargets.length}) --`}
                </option>
                {filteredTargets.map((m) => (
                  <option key={m.id} value={m.machine_id}>
                    {m.machine_id} — {m.client_name || 'Unassigned'}
                    {m.project_name ? ` (${m.project_name})` : ''} [{m.status || 'inactive'}]
                  </option>
                ))}
              </select>
            </div>

            {selectedTarget && (
              <div
                style={{
                  padding: '0.75rem',
                  borderRadius: '8px',
                  fontSize: '0.82rem',
                  backgroundColor: isTargetOnline ? '#fef2f2' : '#f0fdf4',
                  border: `1px solid ${isTargetOnline ? '#fecaca' : '#bbf7d0'}`,
                  color: isTargetOnline ? '#991b1b' : '#166534',
                }}
              >
                {isTargetOnline ? (
                  <div>
                    <strong>Warning:</strong> Target machine <b>{selectedTarget.machine_id}</b> currently shows status <b>{selectedTarget.status}</b>. If another PCB is live on this ID, the server will block linking for safety.
                  </div>
                ) : (
                  <div>
                    <strong>Safe Link Preview:</strong>
                    <ul style={{ margin: '4px 0 0 1rem', padding: 0 }}>
                      <li>PCB <b>{machine?.machine_id}</b> will receive <code>SET_MACHINE_ID:{selectedTarget.machine_id}</code>.</li>
                      <li>QR Code, Client (<b>{selectedTarget.client_name || '-'}</b>), Project (<b>{selectedTarget.project_name || '-'}</b>), and saved pricing/timers stay intact.</li>
                      <li>Temporary row <b>{machine?.machine_id}</b> will be merged and removed.</li>
                    </ul>
                  </div>
                )}
              </div>
            )}
          </>
        ) : (
          <div className="form-group">
            <label className="form-label">New PCB ID *</label>
            <input
              type="text"
              className="form-input"
              value={newHardwareId}
              onChange={(e) => setNewHardwareId(e.target.value)}
              required
              placeholder="e.g. SBE2T105"
            />
            <small style={{ color: 'var(--slate-500)', marginTop: '4px', display: 'block' }}>
              A 'SET_MACHINE_ID' command will be sent to the old ID to configure the PCB, and the database will be updated.
            </small>
          </div>
        )}

        <div
          style={{
            display: 'flex',
            justifyContent: 'flex-end',
            gap: '1rem',
            marginTop: '0.5rem',
          }}
        >
          <button
            type="button"
            className="btn btn-secondary"
            onClick={onClose}
            disabled={submitting}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={submitting || !newHardwareId.trim()}
          >
            {submitting
              ? 'Sending Command...'
              : mode === 'link'
              ? 'Link PCB & Send Command'
              : 'Send Command & Update'}
          </button>
        </div>
      </form>
    </Modal>
  );
};

export default ChangeHardwareIdModal;
