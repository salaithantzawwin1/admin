import { useEffect, useState } from 'react';
import { ApiError, api, getToken } from '../api';
import { ConfirmDialog } from './ConfirmDialog';
import { Modal } from './Modal';
import { toast } from './Toast';
import { Button, Input } from './ui';
import { ZoomableImage } from './ZoomableImage';

/** The odometer fields an assignment carries (server: car_assignments). */
export interface OdometerAssignment {
  id: string;
  /** departure ("Ready") reading — car leaving the office */
  startOdoKm?: number | null;
  startOdoAt?: string | null;
  startOdoPhoto?: string | null;
  /** return ("Back at Office") reading */
  endOdoKm?: number | null;
  endOdoAt?: string | null;
  endOdoPhoto?: string | null;
  /** the driver's sent-but-not-saved dashboard photo — his typed number was
   *  rejected (or never sent), so Administration reads the true number off
   *  this photo and records it; saving reuses the same photo */
  pendingOdoStage?: string | null;
  pendingOdoPhoto?: string | null;
  pendingOdoKm?: number | null;
}

type Stage = 'READY' | 'BACK' | 'PENDING';

const MAX_BYTES = 5 * 1024 * 1024;
const ACCEPT = 'image/jpeg,image/png,image/webp';
const STAGE_LABEL: Record<Stage, string> = { READY: 'Departure (Ready)', BACK: 'Return (Back at office)', PENDING: 'Pending (driver photo)' };

/** Odometers sit behind an authenticated route, so they load as a blob. */
function useOdoPhoto(assignmentId: string, stage: Stage, version?: string | null) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let created: string | null = null;
    let cancelled = false;
    setUrl(null);
    if (version) {
      void (async () => {
        try {
          const res = await fetch(`/api/cars/assignments/${assignmentId}/odometer/${stage}/photo`, {
            headers: { Authorization: `Bearer ${getToken() ?? ''}` },
          });
          if (!res.ok) return;
          created = URL.createObjectURL(await res.blob());
          if (!cancelled) setUrl(created);
        } catch {
          /* a missing photo never breaks the card */
        }
      })();
    }
    return () => {
      cancelled = true;
      if (created) URL.revokeObjectURL(created);
    };
  }, [assignmentId, stage, version]);
  return url;
}

/** Small clickable thumbnail of one dashboard photo — opens it in a dialog. */
function OdoThumb({ assignmentId, stage, version, label }: { assignmentId: string; stage: Stage; version?: string | null; label: string }) {
  const url = useOdoPhoto(assignmentId, stage, version);
  const [open, setOpen] = useState(false);
  if (!version) return null;
  const caption = `${label} — odometer photo`;
  return (
    <>
      <button
        type="button"
        onClick={() => url && setOpen(true)}
        disabled={!url}
        title={url ? `${caption} — click to enlarge` : `${caption} — loading…`}
        aria-label={caption}
        className="inline-flex items-center gap-1 rounded text-[11px] text-blue-600 hover:underline disabled:text-gray-400 disabled:no-underline"
      >
        📷{' '}
        {url ? (
          <img
            src={url}
            alt={`${label} odometer`}
            className="h-8 w-12 rounded border border-gray-200 object-cover transition-shadow hover:ring-2 hover:ring-blue-300"
          />
        ) : (
          'photo'
        )}
      </button>
      {open && url && (
        <Modal title={caption} onClose={() => setOpen(false)} wide>
          <div className="flex flex-col items-center gap-2">
            <ZoomableImage
              src={url}
              alt={`${label} odometer`}
              resetKey={`${assignmentId}-${stage}-${version ?? ''}`}
              className="h-[70vh] w-full max-w-4xl overflow-hidden rounded-xl bg-slate-950"
              imgClassName="rounded-lg"
            />
            <div className="text-xs text-gray-400">
              {label} — the dashboard photo submitted with this trip
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}

/** Human copy + stable code for a failed clear-pending response. */
const CLEAR_PENDING_ERROR_TEXT: Record<string, string> = {
  ODO_PENDING_NOT_FOUND: 'No live assignment is waiting for Ready on this request.',
  ODO_PENDING_NOT_READY: 'This capture is no longer pending Ready.',
  ODO_READING_ALREADY_EXISTS: 'A reading is already recorded — close the trip with the return km instead.',
  ODO_TRIP_ALREADY_STARTED: 'This trip already has a trip row — close it with the return km instead.',
  ODO_PENDING_CLEAR_FAILED: 'The server could not clear the pending capture. Nothing was changed — try again.',
};

function clearPendingDialogError(e: unknown): Error {
  if (e instanceof ApiError) {
    const details = e.details as { code?: string; message?: string } | undefined;
    const code = details?.code;
    if (code) {
      return new Error(`${code} — ${CLEAR_PENDING_ERROR_TEXT[code] ?? details?.message ?? e.message}`);
    }
    return new Error(details?.message ?? e.message);
  }
  return e instanceof Error ? e : new Error('Could not clear pending Ready');
}

/**
 * Clear a pending READY capture — admin confirms the car did not leave and
 * writes a required note. The button is only for `cars.assign` holders.
 */
export function ClearPendingReadyButton({
  requestId,
  onCleared,
  label = 'Clear pending Ready',
}: {
  requestId: string;
  onCleared?: () => void;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="text-amber-700 hover:underline font-medium" onClick={() => setOpen(true)}>
        {label}
      </button>
      {open && (
        <ConfirmDialog
          title="Clear pending Ready?"
          description={
            <>
              Confirm the car has <b>not left the office</b>. This clears the driver's pending Ready photo/number and
              writes an audit note. After it succeeds, <b>Change vehicle / driver</b> becomes available.
            </>
          }
          confirmLabel="Clear pending Ready"
          variant="danger"
          withNote
          noteRequired
          notePlaceholder="Admin note (required, 2–500 characters)"
          onConfirm={async (note) => {
            const comment = note.trim();
            if (comment.length < 2 || comment.length > 500) {
              throw new Error('Enter an admin note of 2–500 characters.');
            }
            try {
              await api(`/cars/requests/${requestId}/odometer/clear-pending`, {
                method: 'POST',
                body: { comment },
              });
            } catch (e) {
              throw clearPendingDialogError(e);
            }
            setOpen(false);
            toast('Pending Ready capture cleared — Change vehicle / driver is available now');
            onCleared?.();
          }}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

/**
 * Odometer (car kilo) of one trip — the departure reading comes from the driver's
 * "Ready" tap and the return reading from "Back at office". Usage for the trip is
 * the difference; the monthly per-vehicle total is the sum of these.
 *
 * Administration can record a reading when the driver phoned it in (the same
 * action stamps the stage, frees the car and closes the request), or correct a
 * mistyped number. A reading always needs the dashboard photo as evidence.
 */
export function OdometerBox({
  assignment,
  canManage,
  canAssign = false,
  requestId,
  onSaved,
  belowReturnRejection,
}: {
  assignment?: OdometerAssignment | null;
  canManage: boolean;
  /** cars.assign — gates the clear-pending action (not canManageOdometer) */
  canAssign?: boolean;
  requestId?: string;
  onSaved?: () => void;
  /** RC-9: latest refused departure reading below the car's last return */
  belowReturnRejection?: { km: number; reason?: string | null } | null;
}) {
  const [stage, setStage] = useState<Stage | null>(null);
  const [overrideOpen, setOverrideOpen] = useState(false);
  const [km, setKm] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  if (!assignment) return null;
  const start = assignment.startOdoKm ?? null;
  const end = assignment.endOdoKm ?? null;
  const usage = start != null && end != null ? end - start : null;

  const open = (s: Stage) => {
    setStage(s);
    setKm(String((s === 'READY' ? assignment.startOdoKm : assignment.endOdoKm) ?? ''));
    setFile(null);
    setError('');
  };

  const save = async () => {
    if (!stage) return;
    const reading = Number(km);
    if (!Number.isInteger(reading) || reading < 0) {
      setError('Enter the odometer as whole kilometres');
      return;
    }
    if (
      !file &&
      !(stage === 'READY' ? assignment.startOdoPhoto : assignment.endOdoPhoto) &&
      !(assignment.pendingOdoPhoto && assignment.pendingOdoStage === stage)
    ) {
      setError('Attach the dashboard photo — it is the evidence for this reading');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const fd = new FormData();
      fd.append('stage', stage);
      fd.append('km', String(reading));
      if (file) fd.append('file', file);
      const res = await fetch(`/api/cars/assignments/${assignment.id}/odometer`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${getToken() ?? ''}` },
        body: fd,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        const msg = Array.isArray(body?.message) ? body.message.join(', ') : body?.message;
        throw new Error(msg || `Could not save the reading (${res.status})`);
      }
      const saved = await res.json().catch(() => null);
      toast(
        saved?.usageKm != null
          ? `Odometer saved — this trip used ${Number(saved.usageKm).toLocaleString()} km`
          : 'Odometer saved',
      );
      setStage(null);
      onSaved?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save the reading');
    } finally {
      setBusy(false);
    }
  };

  const overrideReading = async (note: string) => {
    const res = await api<{ usageKm?: number | null }>(`/cars/assignments/${assignment.id}/odometer/override`, {
      method: 'POST',
      body: { stage: 'READY', note },
    });
    setOverrideOpen(false);
    toast(
      res?.usageKm != null
        ? `Departure reading accepted — override recorded (${Number(res.usageKm).toLocaleString()} km used)`
        : 'Departure reading accepted — override recorded in the audit trail',
    );
    onSaved?.();
  };

  return (
    <div className="mt-2 rounded-md border border-gray-200 bg-white px-2.5 py-1.5 text-xs text-gray-600">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-medium text-gray-600">🛣️ Odometer</span>
        <span className="flex items-center gap-1">
          🚦
          {start != null ? (
            <>
              <b className="text-gray-800">{start.toLocaleString()} km</b>
              <OdoThumb assignmentId={assignment.id} stage="READY" version={assignment.startOdoPhoto} label="Departure" />
            </>
          ) : (
            <span className="text-amber-700">not recorded</span>
          )}
          {canManage && (
            <button type="button" className="text-blue-600 hover:underline" onClick={() => open('READY')}>
              {start != null ? 'edit' : 'record'}
            </button>
          )}
        </span>
        {start == null && canManage && belowReturnRejection && (
          <button
            type="button"
            className="text-amber-700 hover:underline font-medium"
            onClick={() => setOverrideOpen(true)}
            title={belowReturnRejection.reason ?? undefined}
          >
            Approve refused reading ({belowReturnRejection.km.toLocaleString()} km below last return)
          </button>
        )}
        {assignment.pendingOdoStage === 'READY' && !assignment.pendingOdoPhoto && (
          <span className="flex items-center gap-1 text-amber-700">
            🚦 Driver tapped Ready — waiting for odometer photo/number
          </span>
        )}
        {assignment.pendingOdoPhoto && assignment.pendingOdoStage && (
          <span className="flex items-center gap-1 text-amber-700">
            📷 Driver sent photo ({assignment.pendingOdoStage === 'BACK' ? 'return' : 'departure'})
            <OdoThumb
              assignmentId={assignment.id}
              stage="PENDING"
              version={assignment.pendingOdoPhoto}
              label={assignment.pendingOdoStage === 'BACK' ? 'Return (driver photo, number rejected)' : 'Departure (driver photo, number rejected)'}
            />
            {assignment.pendingOdoKm != null && <span>typed {assignment.pendingOdoKm.toLocaleString()} km — rejected</span>}
          </span>
        )}
        {canAssign && requestId && assignment.pendingOdoStage === 'READY' && start == null && (
          <ClearPendingReadyButton requestId={requestId} onCleared={onSaved} />
        )}
        <span className="flex items-center gap-1">
          🏁
          {end != null ? (
            <>
              <b className="text-gray-800">{end.toLocaleString()} km</b>
              <OdoThumb assignmentId={assignment.id} stage="BACK" version={assignment.endOdoPhoto} label="Return" />
            </>
          ) : (
            <span className="text-amber-700">not recorded</span>
          )}
          {canManage && (
            <button type="button" className="text-blue-600 hover:underline" onClick={() => open('BACK')}>
              {end != null ? 'edit' : 'record'}
            </button>
          )}
        </span>
        {usage != null && (
          <span className="px-2 py-0.5 rounded-full border border-green-200 bg-green-50 text-green-700 font-medium">
            {usage.toLocaleString()} km this trip
          </span>
        )}
      </div>

      {overrideOpen && belowReturnRejection && (
        <ConfirmDialog
          title="Approve the refused departure reading?"
          description={`Accept ${belowReturnRejection.km.toLocaleString()} km even though it is below the last recorded return. A note is required; the override is audited and the driver is told.`}
          confirmLabel="Approve reading"
          withNote
          noteRequired
          notePlaceholder="Why this reading is accepted (required — goes into the audit trail)"
          onConfirm={overrideReading}
          onClose={() => setOverrideOpen(false)}
        />
      )}

      {stage && (
        <Modal title={`${STAGE_LABEL[stage]} — odometer`} onClose={() => setStage(null)}>
          <div className="space-y-3">
            <div>
              <label htmlFor="odo-km" className="block text-xs text-gray-500 mb-1">
                Kilo (km) on the dashboard *
              </label>
              <Input
                id="odo-km"
                type="number"
                min={0}
                inputMode="numeric"
                value={km}
                onChange={(e) => setKm(e.target.value)}
                placeholder="e.g. 45210"
              />
              <p className="text-[11px] text-gray-400 mt-1">
                {stage === 'BACK' && start != null
                  ? `Departure was ${start.toLocaleString()} km — the return cannot be lower.`
                  : 'Whole kilometres, exactly as the dashboard shows.'}
              </p>
            </div>
            <div>
              <label htmlFor="odo-photo" className="block text-xs text-gray-500 mb-1">
                Dashboard photo {stage === 'READY' ? '(departure)' : '(return)'}
                {(stage === 'READY' ? assignment.startOdoPhoto : assignment.endOdoPhoto) ||
                (assignment.pendingOdoPhoto && assignment.pendingOdoStage === stage)
                  ? ' — optional, an existing photo is kept'
                  : ' *'}
              </label>
              <input
                id="odo-photo"
                type="file"
                accept={ACCEPT}
                onChange={(e) => {
                  const f = e.target.files?.[0] ?? null;
                  if (f && f.size > MAX_BYTES) {
                    setError('Photo too large (max 5 MB)');
                    setFile(null);
                    return;
                  }
                  setError('');
                  setFile(f);
                }}
                className="block w-full text-xs text-gray-600 file:mr-2 file:rounded-md file:border file:border-gray-300 file:bg-white file:px-2 file:py-1 file:text-xs file:font-medium hover:file:bg-gray-50"
              />
            </div>
            {error && <div className="text-sm text-red-600 bg-red-50 rounded px-2 py-1">{error}</div>}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setStage(null)} disabled={busy}>
                Cancel
              </Button>
              <Button onClick={() => void save()} disabled={busy || !km.trim()}>
                {busy ? 'Saving…' : 'Save reading'}
              </Button>
            </div>
            <p className="text-[11px] text-gray-400">
              Saving a stage that the driver has not tapped yet records the tap too — the car is freed and the request
              closed exactly as if the driver pressed it in Telegram.
            </p>
          </div>
        </Modal>
      )}
    </div>
  );
}
