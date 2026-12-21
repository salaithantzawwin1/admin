import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, fetchAll, hasPermission } from '../api';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Modal } from '../components/Modal';
import { toast } from '../components/Toast';
import { Badge, Button, Card, Empty, Input, NumberField, PageHeader, RowMenu, SearchPicker, Select } from '../components/ui';
import { useLiveReload } from '../hooks/useLiveReload';
import { useLatestRequest } from '../util/latestRequest';
import { fmtDate, fmtDateTime, fmtTime } from '../util/yangonTime';
import { FleetDocumentsModal, FleetDocType } from '../components/FleetDocumentsModal';
import { VehicleFuelModal } from '../components/VehicleFuelModal';
import { VehicleRepairsModal } from '../components/VehicleRepairsModal';
import { DriverTripHistoryModal } from '../components/DriverTripHistoryModal';
import { DriverDiscipline } from '../components/DriverDiscipline';
import { FerryTripsPanel } from '../components/FerryTripsPanel';
import { OdometerGapsPanel } from '../components/OdometerGapsPanel';
import { NavGlyph } from '../components/NavIcons';
import { VehiclePhotosModal, VehiclePhotoMeta, useVehiclePhotoBlob } from '../components/VehiclePhotosModal';

interface Driver {
  id: string;
  name: string;
  phone?: string;
  licenseNo?: string;
  licenseExpiry?: string | null;
  /** server-computed VMS §6.3 status for the licence expiry */
  licenseExpiryStatus?: string | null;
  status: string;
  vehicles?: { vehicleNo: string }[];
  telegramChatId?: string | null;
  telegramUsername?: string | null;
  employee?: { id: string; employeeNo: string; fullName: string } | null;
  /** the office this driver belongs to */
  departmentId?: string | null;
  department?: { id: string; code: string; name: string } | null;
  absences?: { startsAt: string; endsAt: string; reason?: string | null }[];
  /** live ETA pill from the driver's Telegram Delay report (present when future-dated) */
  activeEta?: string | null;
}

interface Absence {
  id: string;
  driverId: string;
  driver?: { id: string; name: string };
  startsAt: string;
  endsAt: string;
  /** Leave model against the Company Time Table */
  dayType: 'FULL' | 'HALF';
  period: 'FULL_DAY' | 'MORNING' | 'EVENING';
  reason?: string | null;
  status: string;
  createdAt: string;
}

/** A vehicle unavailability window (service / inspection / repair) — like a driver absence but for the car. */
interface VUnavail {
  id: string;
  vehicleId: string;
  vehicle?: { id: string; vehicleNo: string; brandModel: string };
  startsAt: string;
  endsAt: string;
  reason?: string | null;
  status: string;
}

/** The Company Time Table (Settings → Company Time Table). */
interface Timetable {
  fullStart: string;
  fullEnd: string;
  morningStart: string;
  morningEnd: string;
  eveningStart: string;
  eveningEnd: string;
  workDays: number[];
}

/** Telegram binding state — fleet managers only (bind codes are linking secrets). */
interface TgBinding {
  id: string;
  telegramChatId: string | null;
  telegramBindCode: string | null;
}
interface Vehicle {
  id: string;
  vehicleNo: string;
  vehicleType: string;
  brandModel: string;
  capacity: number;
  currentMileage: number;
  status: string;
  /** departure recorded, no return yet — the server holds the car (Step 3) */
  overdueReturn?: boolean;
  driver?: { name: string } | null;
  driverId?: string | null;
  vin?: string | null;
  fuelType?: string | null;
  engineNo?: string | null;
  chassisNo?: string | null;
  make?: string | null;
  model?: string | null;
  year?: number | null;
  registrationExpiry?: string | null;
  insuranceExpiry?: string | null;
  /** service reminder: remind once this many km have been driven since lastServiceKm */
  serviceIntervalKm?: number | null;
  lastServiceKm?: number | null;
  lastServiceAt?: string | null;
  /** server-computed VMS §6.3 status — EXPIRED | DUE_TODAY | UPCOMING | VALID | null */
  registrationExpiryStatus?: string | null;
  insuranceExpiryStatus?: string | null;
  /** VMS §6.5 — server-side compliance verdict (mandatory documents / licence) */
  dispatchBlocked?: boolean;
  dispatchBlockReason?: string | null;
  /** pictures on file — metadata only; the bytes come from the guarded route */
  photos?: VehiclePhotoMeta[] | null;
}

const VEHICLE_STATUS: Record<string, 'green' | 'blue' | 'yellow' | 'red'> = {
  AVAILABLE: 'green',
  IN_USE: 'blue',
  UNDER_MAINTENANCE: 'yellow',
  OUT_OF_SERVICE: 'red',
};
const DRIVER_STATUS: Record<string, 'green' | 'blue' | 'yellow' | 'red' | 'gray'> = {
  AVAILABLE: 'green',
  ON_TRIP: 'blue',
  ON_LEAVE: 'yellow',
  INACTIVE: 'gray',
};

interface VehicleTypeRow {
  id: string;
  name: string;
  active: boolean;
}
/** Compact expiry cell — colours per VMS spec §6.3: red expired/due-today,
 *  amber upcoming (≤30 days), green valid. */
function ExpiryPill({ label, date, status }: { label: string; date?: string | null; status?: string | null }) {
  if (!date) return <div className="text-xs text-gray-300">{label}: —</div>;
  const cls = status === 'EXPIRED' || status === 'DUE_TODAY' ? 'bg-red-50 text-red-700'
    : status === 'UPCOMING' ? 'bg-amber-50 text-amber-700'
    : 'bg-green-50 text-green-700';
  const flag = status === 'EXPIRED' ? ' ✕' : status === 'DUE_TODAY' ? ' TODAY' : status === 'UPCOMING' ? ' ⚠' : '';
  return (
    <div className="text-xs whitespace-nowrap" title={`${label} — ${fmtDate(date)}`}>
      {label} <span className={`px-1.5 py-0.5 rounded-full font-medium ${cls}`}>{fmtDate(date)}{flag}</span>
    </div>
  );
}

/** Fleet-table thumbnail — the vehicle's PHOTO slot, fetched with the JWT. */
function VehicleThumb({ row, onOpen }: { row: Vehicle; onOpen: () => void }) {
  const photo = row.photos?.find((p) => p.kind === 'PHOTO');
  const url = useVehiclePhotoBlob(photo ? row.id : undefined, photo?.id, photo?.updatedAt ?? null);
  return (
    <button
      type="button"
      onClick={onOpen}
      title={photo ? 'View vehicle photos' : 'No photo yet — open to upload'}
      aria-label={photo ? `View ${row.vehicleNo} photos` : `${row.vehicleNo} has no photo`}
      className="h-10 w-12 shrink-0 rounded-md border border-gray-200 bg-gray-50 overflow-hidden flex items-center justify-center text-gray-300 hover:border-yellow-500"
    >
      {url ? <img src={url} alt="" className="h-full w-full object-cover" /> : <NavGlyph name="camera" className="w-4 h-4" />}
    </button>
  );
}

const VEHICLE_STATUSES = ['AVAILABLE', 'IN_USE', 'UNDER_MAINTENANCE', 'OUT_OF_SERVICE'];
const DRIVER_STATUSES = ['AVAILABLE', 'ON_TRIP', 'ON_LEAVE', 'INACTIVE'];

const emptyVForm: Record<string, string | number> = {
  vehicleNo: '', vehicleType: '', brandModel: '', capacity: 4, driverId: '', status: 'AVAILABLE',
  vin: '', fuelType: '', engineNo: '', chassisNo: '', make: '', model: '', year: '',
  registrationExpiry: '', insuranceExpiry: '',
  serviceIntervalKm: '', lastServiceKm: '', lastServiceAt: '',
};
const FUEL_TYPES = ['PETROL', 'DIESEL', 'HYBRID', 'EV'];
const VIN_RE = /^[A-HJ-NPR-Z0-9]{17}$/i; // same rule as the backend vehicle DTO
const emptyDForm = { name: '', phone: '', licenseNo: '', licenseExpiry: '', status: 'AVAILABLE', departmentId: '' };
/** Departments for the driver form — the office a driver belongs to. */
interface DeptOption { id: string; code: string; name: string }

export default function Fleet() {
  const [bindCodeFor, setBindCodeFor] = useState<string | null>(null);
  const [bindings, setBindings] = useState<Record<string, TgBinding>>({});
  const [vehicles, setVehicles] = useState<Vehicle[]>([]);
  const [drivers, setDrivers] = useState<Driver[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [modalError, setModalError] = useState(''); // submit errors show inside the dialog, not on the page
  const [vForm, setVForm] = useState(emptyVForm);
  // Attribute known vehicle-form errors to their field so the red border comes
  // with an explanation; anything else stays on the dialog banner.
  const vinLocal = vForm.vin && !VIN_RE.test(String(vForm.vin)) ? 'VIN must be 17 characters (no I, O, Q)' : undefined;
  const vinServerError = modalError && /VIN (already registered|must be 17)/.test(modalError) ? modalError : undefined;
  const vehNoServerError = modalError === 'Vehicle number already exists' ? modalError : undefined;
  const vinError = vinLocal ?? vinServerError;
  const vehNoError = vehNoServerError;
  const vehicleBanner = modalError && !vinServerError && !vehNoServerError ? modalError : null;
  const [dForm, setDForm] = useState(emptyDForm);
  const [deptOptions, setDeptOptions] = useState<DeptOption[]>([]);
  const [showV, setShowV] = useState(false);
  const [showD, setShowD] = useState(false);
  const [editingV, setEditingV] = useState<Vehicle | null>(null);
  const [editingD, setEditingD] = useState<Driver | null>(null);
  const [deletingV, setDeletingV] = useState<Vehicle | null>(null);
  const [deletingD, setDeletingD] = useState<Driver | null>(null);
  const [deletingType, setDeletingType] = useState<VehicleTypeRow | null>(null);
  // document register (VMS Phase B §6.1/§6.2) — modal + Setup-tab master data
  const [docsFor, setDocsFor] = useState<Vehicle | null>(null);
  const [fuelFor, setFuelFor] = useState<Vehicle | null>(null);
  const [repairsFor, setRepairsFor] = useState<Vehicle | null>(null);
  const [photosFor, setPhotosFor] = useState<Vehicle | null>(null);
  const [docTypes, setDocTypes] = useState<FleetDocType[]>([]);
  const [dtForm, setDtForm] = useState({ code: '', name: '', vehicleType: '', mandatoryForDispatch: false, allowNoExpiry: false, warningDays: '30, 14, 7, 1' });
  const [editingDt, setEditingDt] = useState<FleetDocType | null>(null);
  const [dtError, setDtError] = useState('');
  const [cancelingAbsence, setCancelingAbsence] = useState<Absence | null>(null);
  // link a driver to an employee record (searchable dialog)
  const [linkEmpFor, setLinkEmpFor] = useState<Driver | null>(null);
  const [linkEmpId, setLinkEmpId] = useState('');
  const [historyFor, setHistoryFor] = useState<Driver | null>(null);
  const [empOptions, setEmpOptions] = useState<{ id: string; employeeNo: string; fullName: string; linkedDriver?: string | null }[]>([]);
  // planned absences (leave) — list + form state
  const [absences, setAbsences] = useState<Absence[]>([]);
  const [absenceForm, setAbsenceForm] = useState<{ driverId: string; date: string; dayType: 'FULL' | 'HALF'; period: 'MORNING' | 'EVENING'; reason: string }>({
    driverId: '', date: '', dayType: 'FULL', period: 'MORNING', reason: '',
  });
  // "Record driver leave" dialog (create) — opened from the absences-tab header button
  const [absenceModal, setAbsenceModal] = useState(false);
  // editing an existing row (CRUD) — holds the absence being edited
  const [editingAbsence, setEditingAbsence] = useState<Absence | null>(null);
  const [deletingAbsence, setDeletingAbsence] = useState<Absence | null>(null);
  // Company Time Table — shown in the form hint, used for window display
  const [timetable, setTimetable] = useState<Timetable | null>(null);
  // edit-in-row form (absence CRUD)
  const [editForm, setEditForm] = useState<{ date: string; dayType: 'FULL' | 'HALF'; period: 'MORNING' | 'EVENING'; reason: string }>({
    date: '', dayType: 'FULL', period: 'MORNING', reason: '',
  });
  // vehicle unavailability windows (service / inspection / repair) — Administration
  // blocks a car for a known period; respected by pickers, conflict checks and the 7-day card
  const [vUnavails, setVUnavails] = useState<VUnavail[]>([]);
  const [vuModal, setVuModal] = useState(false);
  const [vuForm, setVuForm] = useState<{ vehicleId: string; startsAt: string; endsAt: string; reason: string }>({
    vehicleId: '', startsAt: '', endsAt: '', reason: '',
  });
  const [editingVu, setEditingVu] = useState<VUnavail | null>(null);
  const [cancelingVu, setCancelingVu] = useState<VUnavail | null>(null);
  const [deletingVu, setDeletingVu] = useState<VUnavail | null>(null);
  const canManage = hasPermission('fleet.manage');
  const canSetup = hasPermission('fleet.types.manage');
  // ferry trips are their own surface (docs/FERRY_TRIP_PLAN.md §12 P6)
  const canFerry = hasPermission('ferry.manage');
  // the Odometer gaps tab mirrors the sidebar's Fleet gate (fleet.read);
  // writing a reason still needs cars.assign, checked inside the panel.
  const canReadFleet = hasPermission('fleet.read');

  // vehicle type master data (Plan §6) — no hard-coded lists
  const [types, setTypes] = useState<VehicleTypeRow[]>([]);
  const [newType, setNewType] = useState('');
  // fleet view lives in the URL (?tab=absences) so refresh / back / shared links keep it
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get('tab');
  const fleetTab: 'main' | 'absences' | 'unavail' | 'setup' | 'misses' | 'ferry' | 'gaps' =
    tabParam === 'absences' || tabParam === 'setup' || tabParam === 'unavail' || tabParam === 'misses' || tabParam === 'ferry' || tabParam === 'gaps'
      ? tabParam
      : 'main';
  const setFleetTab = (t: 'main' | 'absences' | 'unavail' | 'setup' | 'misses' | 'ferry' | 'gaps') =>
    setSearchParams(t === 'main' ? {} : { tab: t }, { replace: false });
  // Setup is split into two sub-tabs; the section lives in the URL too so a
  // refresh or a shared link lands on the same half of the page.
  const setupSub: 'types' | 'docs' = searchParams.get('sub') === 'docs' ? 'docs' : 'types';
  const setSetupSub = (sub: 'types' | 'docs') => setSearchParams({ tab: 'setup', sub }, { replace: false });
  // Vehicles and Drivers are two long tables — each gets its own sub-tab.
  const mainSub: 'vehicles' | 'drivers' = searchParams.get('sub') === 'drivers' ? 'drivers' : 'vehicles';
  const setMainSub = (sub: 'vehicles' | 'drivers') => setSearchParams(sub === 'vehicles' ? {} : { tab: 'main', sub }, { replace: false });

  const fleetLatest = useLatestRequest(); // only the newest fleet load (manual or live push) may write

  const load = useCallback(() => {
    const ok = fleetLatest.begin();
    api<Vehicle[]>('/fleet/vehicles').then((v) => { if (ok()) setVehicles(v); }).catch((e) => { if (ok()) setError(e.message); });
    api<Driver[]>('/fleet/drivers').then((v) => { if (ok()) setDrivers(v); }).catch(() => {});
    api<Absence[]>('/fleet/absences').then((v) => { if (ok()) setAbsences(v); }).catch(() => {});
    api<VUnavail[]>('/fleet/vehicles/unavailabilities').then((v) => { if (ok()) setVUnavails(v); }).catch(() => {});
    api<VehicleTypeRow[]>('/fleet/vehicle-types').then((v) => { if (ok()) setTypes(v); }).catch(() => {});
    api<FleetDocType[]>('/fleet/document-types?all=true').then((v) => { if (ok()) setDocTypes(v); }).catch(() => {});
    api<Timetable>('/settings/timetable').then((v) => { if (ok()) setTimetable(v); }).catch(() => {});
    if (hasPermission('fleet.manage')) {
      api<TgBinding[]>('/fleet/drivers/telegram-bindings')
        .then((list) => { if (ok()) setBindings(Object.fromEntries(list.map((b) => [b.id, b]))); })
        .catch(() => {});
      // every employee, not the first page — a later one must still be pickable
      fetchAll<{ id: string; employeeNo: string; fullName: string }>('/org/employees')
        .then((v) => { if (ok()) setEmpOptions(v); })
        .catch(() => {});
      api<DeptOption[] | { items?: DeptOption[] }>('/org/departments')
        .then((r) => { if (ok()) setDeptOptions(Array.isArray(r) ? r : (r.items ?? [])); })
        .catch(() => {});
    }
  }, []);

  useEffect(load, [load]);

  // live push: absence cron status flips (ON_LEAVE→AVAILABLE …) refresh this page
  // instantly; the polling on other fleet views stays as the fallback
  useLiveReload(['driver.updated'], () => load());

  const flash = (msg: string) => {
    toast(msg);
  };

  const createVehicle = async () => {
    setModalError('');
    try {
      // note: `status` is not part of the create DTO (defaults to AVAILABLE server-side).
      // Optional specs must be undefined, not '' — '' fails the backend's @IsOptional
      // validators (VIN pattern, fuel enum, year range) even when left empty.
      const opt = (v: string | number) => (v === '' ? undefined : v);
      await api('/fleet/vehicles', {
        method: 'POST',
        body: {
          vehicleNo: vForm.vehicleNo,
          vehicleType: vForm.vehicleType,
          brandModel: vForm.brandModel,
          capacity: Number(vForm.capacity),
          driverId: vForm.driverId || undefined,
          vin: opt(vForm.vin),
          fuelType: opt(vForm.fuelType),
          engineNo: opt(vForm.engineNo),
          chassisNo: opt(vForm.chassisNo),
          make: opt(vForm.make),
          model: opt(vForm.model),
          year: vForm.year === '' ? undefined : Number(vForm.year),
          registrationExpiry: opt(vForm.registrationExpiry),
          insuranceExpiry: opt(vForm.insuranceExpiry),
          serviceIntervalKm: opt(vForm.serviceIntervalKm === '' ? '' : Number(vForm.serviceIntervalKm)),
          lastServiceKm: opt(vForm.lastServiceKm === '' ? '' : Number(vForm.lastServiceKm)),
          lastServiceAt: opt(vForm.lastServiceAt),
        },
      });
      setVForm(emptyVForm);
      setShowV(false);
      flash('Vehicle added');
      load();
    } catch (e) {
      setModalError(e instanceof Error ? e.message : 'Failed');
    }
  };

  const createDriver = async () => {
    setModalError('');
    try {
      // note: `status` is not part of the create DTO (defaults to AVAILABLE server-side)
      const { status: _status, ...rest } = dForm;
      // licence expiry must be omitted (undefined) when blank — '' fails @IsDateString
      await api('/fleet/drivers', {
        method: 'POST',
        body: {
          ...rest,
          departmentId: rest.departmentId || undefined,
          ...(rest.licenseExpiry ? { licenseExpiry: rest.licenseExpiry } : {}),
        },
      });
      setDForm(emptyDForm);
      setShowD(false);
      flash('Driver added');
      load();
    } catch (e) {
      setModalError(e instanceof Error ? e.message : 'Failed');
    }
  };

  const saveVehicle = async () => {
    if (!editingV) return;
    setModalError('');
    try {
      await api(`/fleet/vehicles/${editingV.id}`, {
        method: 'PATCH',
        body: {
          brandModel: vForm.brandModel,
          vehicleType: vForm.vehicleType,
          capacity: Number(vForm.capacity),
          // null clears the default driver ("blank") — undefined would leave it unchanged
          driverId: vForm.driverId || null,
          status: vForm.status,
          // Tier 1: null clears the field, string sets it
          vin: vForm.vin || null,
          fuelType: vForm.fuelType || null,
          engineNo: vForm.engineNo || null,
          chassisNo: vForm.chassisNo || null,
          make: vForm.make || null,
          model: vForm.model || null,
          year: vForm.year ? Number(vForm.year) : null,
          // null clears the expiry date (spec §6.2 renewal replaces it elsewhere)
          registrationExpiry: vForm.registrationExpiry || null,
          insuranceExpiry: vForm.insuranceExpiry || null,
          // service reminder: blank clears it (no reminder), a number arms it
          serviceIntervalKm: vForm.serviceIntervalKm === '' ? null : Number(vForm.serviceIntervalKm),
          lastServiceKm: vForm.lastServiceKm === '' ? null : Number(vForm.lastServiceKm),
          lastServiceAt: vForm.lastServiceAt || null,
        },
      });
      setEditingV(null);
      setVForm(emptyVForm);
      flash('Vehicle updated');
      load();
    } catch (e) {
      setModalError(e instanceof Error ? e.message : 'Failed');
    }
  };

  const saveDriver = async () => {
    if (!editingD) return;
    setModalError('');
    try {
      await api(`/fleet/drivers/${editingD.id}`, {
        method: 'PATCH',
        // null clears the field ("blank") — undefined would leave it unchanged
        body: {
          name: dForm.name,
          phone: dForm.phone || null,
          licenseNo: dForm.licenseNo || null,
          licenseExpiry: dForm.licenseExpiry || null,
          status: dForm.status,
          // null clears the department, '' in the form means "no office"
          departmentId: dForm.departmentId || null,
        },
      });
      setEditingD(null);
      setDForm(emptyDForm);
      flash('Driver updated');
      load();
    } catch (e) {
      setModalError(e instanceof Error ? e.message : 'Failed');
    }
  };

  const doDeleteVehicle = async (v: Vehicle) => {
    setError('');
    try {
      await api(`/fleet/vehicles/${v.id}`, { method: 'DELETE' });
      flash(`Vehicle ${v.vehicleNo} deleted`);
      load();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to delete');
      return false;
    }
  };

  const doDeleteDriver = async (d: Driver) => {
    setError('');
    try {
      await api(`/fleet/drivers/${d.id}`, { method: 'DELETE' });
      flash(`Driver ${d.name} deleted`);
      load();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to delete');
      return false;
    }
  };

  // ---------- vehicle type setup (Plan §6 master data) ----------
  const createType = async () => {
    if (!newType.trim()) return;
    setError('');
    try {
      await api('/fleet/vehicle-types', { method: 'POST', body: { name: newType.trim() } });
      setNewType('');
      flash('Vehicle type added');
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to add type');
    }
  };

  const toggleType = async (t: VehicleTypeRow) => {
    setError('');
    try {
      await api(`/fleet/vehicle-types/${t.id}`, { method: 'PATCH', body: { active: !t.active } });
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to update type');
    }
  };

  const deleteType = async (t: VehicleTypeRow) => {
    setError('');
    try {
      await api(`/fleet/vehicle-types/${t.id}`, { method: 'DELETE' });
      setDeletingType(null);
      flash(`Type ${t.name} deleted`);
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to delete type — deactivate it instead if vehicles use it');
      throw e; // ConfirmDialog keeps itself open and shows the error inside
    }
  };

  // ---------- document types (VMS spec §6.1 — Phase B) ----------
  const dtPayload = () => ({
    code: dtForm.code.trim(),
    name: dtForm.name.trim(),
    vehicleType: dtForm.vehicleType || null,
    mandatoryForDispatch: dtForm.mandatoryForDispatch,
    allowNoExpiry: dtForm.allowNoExpiry,
    // blank field = [] = server falls back to the global 30/14/7/1 ladder
    warningDays: dtForm.warningDays.split(',').map((s) => s.trim()).filter(Boolean).map(Number),
  });

  const resetDtForm = () => {
    setEditingDt(null);
    setDtForm({ code: '', name: '', vehicleType: '', mandatoryForDispatch: false, allowNoExpiry: false, warningDays: '30, 14, 7, 1' });
  };

  const saveDocType = async () => {
    setDtError('');
    const body = dtPayload();
    if (!body.code || !body.name) {
      setDtError('Code and name are required');
      return;
    }
    try {
      if (editingDt) {
        // code is the stable key (used by the sweep dedup + legacy mirror) — never edited
        const { code: _code, ...update } = body;
        await api(`/fleet/document-types/${editingDt.id}`, { method: 'PATCH', body: update });
        flash('Document type updated');
      } else {
        await api('/fleet/document-types', { method: 'POST', body });
        flash('Document type added');
      }
      resetDtForm();
      load();
    } catch (e) {
      setDtError(e instanceof Error ? e.message : 'Failed to save document type');
    }
  };

  const patchDocType = async (t: FleetDocType, body: Record<string, unknown>) => {
    setDtError('');
    try {
      await api(`/fleet/document-types/${t.id}`, { method: 'PATCH', body });
      load();
    } catch (e) {
      setDtError(e instanceof Error ? e.message : 'Failed to update document type');
    }
  };

  const deleteDocType = async (t: FleetDocType) => {
    setDtError('');
    try {
      await api(`/fleet/document-types/${t.id}`, { method: 'DELETE' });
      flash(`Document type ${t.name} deleted`);
      load();
    } catch (e) {
      // records exist → the server refuses and tells the user to deactivate
      setDtError(e instanceof Error ? e.message : 'Failed to delete document type');
    }
  };

  return (
    <div>
      <PageHeader
        title="Fleet — Vehicles & Drivers"
        subtitle="Vehicle and driver master data (Plan §6)"
        actions={
          canManage ? (
            <>
              <Button variant="ghost" onClick={() => { setShowD(!showD); setEditingD(null); if (!showD) setDForm(emptyDForm); }}>{showD ? 'Close' : '+ Driver'}</Button>
              <Button onClick={() => { setShowV(!showV); setEditingV(null); if (!showV) setVForm(emptyVForm); }}>{showV ? 'Close' : '+ Vehicle'}</Button>
            </>
          ) : undefined
        }
      />

      {error && <div className="mb-4 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{error}</div>}
      {notice && <div className="mb-4 text-sm text-green-700 bg-green-50 rounded-lg px-3 py-2">{notice}</div>}

      {/* ---------- fleet tabs (URL-driven) ---------- */}
      <div className="flex flex-wrap gap-1 mb-4">
        {(['main', 'absences'] as const).map((t) => (
          <button
            key={t}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-full border transition-colors ${
              fleetTab === t ? 'bg-yellow-50 border-yellow-300 text-yellow-800' : 'border-gray-200 text-gray-500 hover:bg-gray-50'
            }`}
            onClick={() => setFleetTab(t)}
          >
            {t === 'main' ? (
              'Vehicles & Drivers'
            ) : (
              <>
                <NavGlyph name="calendar" className="w-3.5 h-3.5 shrink-0" />
                <span>{`Driver Absences (${absences.filter((a) => a.status === 'ACTIVE').length})`}</span>
              </>
            )}
          </button>
        ))}
        <button
          className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-full border transition-colors ${
            fleetTab === 'unavail' ? 'bg-yellow-50 border-yellow-300 text-yellow-800' : 'border-gray-200 text-gray-500 hover:bg-gray-50'
          }`}
          onClick={() => setFleetTab('unavail')}
        >
          <NavGlyph name="wrench" className="w-3.5 h-3.5 shrink-0" />
          <span>{`Vehicle Blocks (${vUnavails.filter((u) => u.status === 'ACTIVE').length})`}</span>
        </button>
        <button
          className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-full border transition-colors ${
            fleetTab === 'misses' ? 'bg-yellow-50 border-yellow-300 text-yellow-800' : 'border-gray-200 text-gray-500 hover:bg-gray-50'
          }`}
          onClick={() => setFleetTab('misses')}
        >
          <NavGlyph name="clipboard" className="w-3.5 h-3.5 shrink-0" />
          <span>Driver discipline</span>
        </button>
        {canFerry && (
          <button
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-full border transition-colors ${
              fleetTab === 'ferry' ? 'bg-yellow-50 border-yellow-300 text-yellow-800' : 'border-gray-200 text-gray-500 hover:bg-gray-50'
            }`}
            onClick={() => setFleetTab('ferry')}
          >
            <NavGlyph name="ship" className="w-3.5 h-3.5 shrink-0" />
            <span>Ferry trips</span>
          </button>
        )}
        {canReadFleet && (
          <button
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-full border transition-colors ${
              fleetTab === 'gaps' ? 'bg-yellow-50 border-yellow-300 text-yellow-800' : 'border-gray-200 text-gray-500 hover:bg-gray-50'
            }`}
            onClick={() => setFleetTab('gaps')}
          >
            <NavGlyph name="gauge" className="w-3.5 h-3.5 shrink-0" />
            <span>Odometer gaps</span>
          </button>
        )}
        {canSetup && (
          <button
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-full border transition-colors ${
              fleetTab === 'setup' ? 'bg-yellow-50 border-yellow-300 text-yellow-800' : 'border-gray-200 text-gray-500 hover:bg-gray-50'
            }`}
            onClick={() => setFleetTab('setup')}
          >
            <NavGlyph name="gear" className="w-3.5 h-3.5 shrink-0" />
            <span>Setup</span>
          </button>
        )}
      </div>

      {deletingV && (
        <ConfirmDialog
          title={`Delete vehicle ${deletingV.vehicleNo}?`}
          description="This removes the vehicle from the fleet. This cannot be undone."
          confirmLabel="Delete"
          variant="danger"
          onConfirm={async () => {
            const ok = await doDeleteVehicle(deletingV);
            if (ok) setDeletingV(null);
          }}
          onClose={() => setDeletingV(null)}
        />
      )}

      {deletingD && (
        <ConfirmDialog
          title={`Delete driver ${deletingD.name}?`}
          description="This removes the driver from the fleet. This cannot be undone."
          confirmLabel="Delete"
          variant="danger"
          onConfirm={async () => {
            const ok = await doDeleteDriver(deletingD);
            if (ok) setDeletingD(null);
          }}
          onClose={() => setDeletingD(null)}
        />
      )}

      {deletingType && (
        <ConfirmDialog
          title={`Delete vehicle type ${deletingType.name}?`}
          description="This removes the type from the master data. If vehicles still use it, delete fails — deactivate it instead."
          confirmLabel="Delete"
          variant="danger"
          onConfirm={async () => { await deleteType(deletingType); }}
          onClose={() => setDeletingType(null)}
        />
      )}

      {deletingAbsence && (
        <ConfirmDialog
          title={`Delete the absence record for ${deletingAbsence.driver?.name ?? '?'}?`}
          description="Unlike Cancel, the row is removed outright. If the leave window is current, the driver returns to AVAILABLE."
          confirmLabel="Delete"
          variant="danger"
          onConfirm={async () => {
            setError(''); setNotice('');
            try {
              await api(`/fleet/absences/${deletingAbsence.id}`, { method: 'DELETE' });
              toast('Absence record deleted.');
              setDeletingAbsence(null);
              load();
            } catch (e) {
              setError(e instanceof Error ? e.message : 'Failed to delete absence');
              setDeletingAbsence(null);
            }
          }}
          onClose={() => setDeletingAbsence(null)}
        />
      )}

      {cancelingAbsence && (
        <ConfirmDialog
          title={`Cancel the absence for ${cancelingAbsence.driver?.name ?? '?'}?`}
          description="The driver becomes available again immediately."
          confirmLabel="Cancel absence"
          variant="danger"
          onConfirm={async () => {
            setError(''); setNotice('');
            try {
              await api(`/fleet/absences/${cancelingAbsence.id}/cancel`, { method: 'POST' });
              setCancelingAbsence(null);
              toast('Absence cancelled — driver is available again.');
              load();
            } catch (e) {
              setError(e instanceof Error ? e.message : 'Cancel failed');
              throw e; // dialog stays open, error shown inside
            }
          }}
          onClose={() => setCancelingAbsence(null)}
        />
      )}

      {/* vehicle unavailability — create dialog */}
      {vuModal && (
        <Modal title="Block a vehicle" error={modalError} onClose={() => { setVuModal(false); setModalError(''); }}>
          <div className="space-y-3">
            <div className="text-xs text-gray-500">The vehicle is skipped in pickers and shown as blocked on the fleet card during the window. Existing bookings inside it are listed after saving so you can reshuffle them.</div>
            <div>
              <label htmlFor="fleet-vu-vehicle" className="block text-xs text-gray-500 mb-1">Vehicle *</label>
              <Select id="fleet-vu-vehicle" value={vuForm.vehicleId} onChange={(e) => setVuForm({ ...vuForm, vehicleId: e.target.value })}>
                <option value="">— Vehicle —</option>
                {vehicles.map((v) => (
                  <option key={v.id} value={v.id}>{v.vehicleNo} — {v.brandModel}</option>
                ))}
              </Select>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="fleet-vu-start" className="block text-xs text-gray-500 mb-1">From *</label>
                <Input id="fleet-vu-start" type="datetime-local" value={vuForm.startsAt} onChange={(e) => setVuForm({ ...vuForm, startsAt: e.target.value })} />
              </div>
              <div>
                <label htmlFor="fleet-vu-end" className="block text-xs text-gray-500 mb-1">Until *</label>
                <Input id="fleet-vu-end" type="datetime-local" value={vuForm.endsAt} onChange={(e) => setVuForm({ ...vuForm, endsAt: e.target.value })} />
              </div>
            </div>
            <div>
              <label htmlFor="fleet-vu-reason" className="block text-xs text-gray-500 mb-1">Reason</label>
              <Input id="fleet-vu-reason" placeholder="Service, inspection…" value={vuForm.reason} onChange={(e) => setVuForm({ ...vuForm, reason: e.target.value })} />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" onClick={() => setVuModal(false)}>Cancel</Button>
              <Button
                disabled={!vuForm.vehicleId || !vuForm.startsAt || !vuForm.endsAt}
                onClick={async () => {
                  setModalError('');
                  try {
                    const res = await api<{ clashes: string[] }>('/fleet/vehicles/unavailabilities', {
                      method: 'POST',
                      body: {
                        vehicleId: vuForm.vehicleId,
                        startsAt: new Date(vuForm.startsAt).toISOString(),
                        endsAt: new Date(vuForm.endsAt).toISOString(),
                        reason: vuForm.reason || undefined,
                      },
                    });
                    toast(res.clashes?.length ? `Vehicle blocked — ${res.clashes.length} booking(s) fall inside this window (${res.clashes.join(', ')}) — reshuffle them.` : 'Vehicle blocked — it is skipped in pickers for that window.', res.clashes?.length ? 'info' : 'success');
                    setVuModal(false);
                    setVuForm({ vehicleId: '', startsAt: '', endsAt: '', reason: '' });
                    load();
                  } catch (e) {
                    setModalError(e instanceof Error ? e.message : 'Failed to block the vehicle');
                  }
                }}
              >
                Block vehicle
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {/* vehicle unavailability — edit dialog */}
      {editingVu && (
        <Modal title={`Edit block — ${editingVu.vehicle?.vehicleNo ?? '?'}`} error={modalError} onClose={() => { setEditingVu(null); setModalError(''); }}>
          <div className="space-y-3">
            {(() => {
              const loc = (iso: string) => {
                const d = new Date(iso);
                const pad = (n: number) => String(n).padStart(2, '0');
                return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
              };
              return (
                <div className="space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label htmlFor="fleet-vu-start-2" className="block text-xs text-gray-500 mb-1">From *</label>
                      <Input id="fleet-vu-start-2" type="datetime-local" value={vuForm.startsAt || loc(editingVu.startsAt)} onChange={(e) => setVuForm({ ...vuForm, startsAt: e.target.value })} />
                    </div>
                    <div>
                      <label htmlFor="fleet-vu-end-2" className="block text-xs text-gray-500 mb-1">Until *</label>
                      <Input id="fleet-vu-end-2" type="datetime-local" value={vuForm.endsAt || loc(editingVu.endsAt)} onChange={(e) => setVuForm({ ...vuForm, endsAt: e.target.value })} />
                    </div>
                  </div>
                  <div>
                    <label htmlFor="fleet-vu-reason-2" className="block text-xs text-gray-500 mb-1">Reason</label>
                    <Input id="fleet-vu-reason-2" placeholder="Service, inspection…" value={vuForm.reason} onChange={(e) => setVuForm({ ...vuForm, reason: e.target.value })} />
                  </div>
                </div>
              );
            })()}
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" onClick={() => setEditingVu(null)}>Cancel</Button>
              <Button
                disabled={!vuForm.startsAt || !vuForm.endsAt}
                onClick={async () => {
                  setModalError('');
                  try {
                    await api(`/fleet/vehicles/unavailabilities/${editingVu.id}`, {
                      method: 'PATCH',
                      body: {
                        startsAt: new Date(vuForm.startsAt).toISOString(),
                        endsAt: new Date(vuForm.endsAt).toISOString(),
                        reason: vuForm.reason || editingVu.reason || undefined,
                      },
                    });
                    toast('Unavailability window updated.');
                    setEditingVu(null);
                    setVuForm({ vehicleId: '', startsAt: '', endsAt: '', reason: '' });
                    load();
                  } catch (e) {
                    setModalError(e instanceof Error ? e.message : 'Failed to update the window');
                  }
                }}
              >
                Save changes
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {deletingVu && (
        <ConfirmDialog
          title={`Delete the block record for ${deletingVu.vehicle?.vehicleNo ?? '?'}?`}
          description="This removes the unavailability window outright — the vehicle becomes bookable for that period."
          confirmLabel="Delete"
          variant="danger"
          onConfirm={async () => {
            setError(''); setNotice('');
            try {
              await api(`/fleet/vehicles/unavailabilities/${deletingVu.id}`, { method: 'DELETE' });
              toast('Unavailability record deleted.');
              setDeletingVu(null);
              load();
            } catch (e) {
              setError(e instanceof Error ? e.message : 'Failed to delete the window');
              setDeletingVu(null);
            }
          }}
          onClose={() => setDeletingVu(null)}
        />
      )}

      {cancelingVu && (
        <ConfirmDialog
          title={`Cancel the block for ${cancelingVu.vehicle?.vehicleNo ?? '?'}?`}
          description="The vehicle becomes available again for that period (the record is kept as CANCELLED)."
          confirmLabel="Cancel block"
          variant="danger"
          onConfirm={async () => {
            setError(''); setNotice('');
            try {
              await api(`/fleet/vehicles/unavailabilities/${cancelingVu.id}/cancel`, { method: 'POST' });
              setCancelingVu(null);
              toast('Block cancelled — vehicle is available again.');
              load();
            } catch (e) {
              setError(e instanceof Error ? e.message : 'Cancel failed');
              throw e; // dialog stays open, error shown inside
            }
          }}
          onClose={() => setCancelingVu(null)}
        />
      )}

      {/* Record driver leave (create) — dialog */}
      {absenceModal && (
        <Modal title="Record driver leave" error={modalError} onClose={() => { setAbsenceModal(false); setModalError(''); }}>
          <div className="space-y-3">
            <div className="text-xs text-gray-500">The driver is skipped in assign pickers and auto-set to ON_LEAVE during the window — status returns to Available after the End Time.</div>
            <div>
              <label htmlFor="fleet-driver" className="block text-xs text-gray-500 mb-1">Driver *</label>
              <SearchPicker
                id="fleet-driver"
                items={drivers.filter((d) => d.status !== 'INACTIVE')}
                value={absenceForm.driverId}
                onChange={(id) => setAbsenceForm({ ...absenceForm, driverId: id })}
                keyOf={(d) => d.id}
                label={(d) => d.name}
                placeholder="Type a driver name…"
                notFound="No driver matches."
              />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="fleet-date" className="block text-xs text-gray-500 mb-1">Date *</label>
                <Input id="fleet-date" type="date" value={absenceForm.date} onChange={(e) => setAbsenceForm({ ...absenceForm, date: e.target.value })} />
              </div>
              <div>
                <label htmlFor="fleet-leave" className="block text-xs text-gray-500 mb-1">Leave *</label>
                <Select id="fleet-leave" value={absenceForm.dayType} onChange={(e) => setAbsenceForm({ ...absenceForm, dayType: e.target.value as 'FULL' | 'HALF' })}>
                  <option value="FULL">Full day</option>
                  <option value="HALF">Half day</option>
                </Select>
              </div>
            </div>
            <div>
              <label htmlFor="fleet-period-half-day" className="block text-xs text-gray-500 mb-1">Period (half day)</label>
              <Select id="fleet-period-half-day"
                value={absenceForm.dayType === 'HALF' ? absenceForm.period : 'FULL_DAY'}
                disabled={absenceForm.dayType === 'FULL'}
                onChange={(e) => setAbsenceForm({ ...absenceForm, period: e.target.value as 'MORNING' | 'EVENING' })}
              >
                <option value="MORNING">Morning</option>
                <option value="EVENING">Evening</option>
              </Select>
            </div>
            <div>
              <label htmlFor="fleet-reason" className="block text-xs text-gray-500 mb-1">Reason</label>
              <Input id="fleet-reason" placeholder="Leave, training…" value={absenceForm.reason} onChange={(e) => setAbsenceForm({ ...absenceForm, reason: e.target.value })} />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" onClick={() => setAbsenceModal(false)}>Cancel</Button>
              <Button
                disabled={!absenceForm.driverId || !absenceForm.date}
                onClick={async () => {
                  setModalError('');
                  try {
                    const res = await api<{ clashes: string[] }>('/fleet/absences', {
                      method: 'POST',
                      body: {
                        driverId: absenceForm.driverId,
                        date: absenceForm.date,
                        dayType: absenceForm.dayType,
                        period: absenceForm.dayType === 'HALF' ? absenceForm.period : 'FULL_DAY',
                        reason: absenceForm.reason || undefined,
                      },
                    });
                    toast(res.clashes?.length ? `Leave recorded — ${res.clashes.length} assigned trip(s) fall inside this window (${res.clashes.join(', ')}) — re-assign them.` : 'Leave recorded — driver is skipped in pickers for that window.', res.clashes?.length ? 'info' : 'success');
                    setAbsenceModal(false);
                    setAbsenceForm({ driverId: '', date: '', dayType: 'FULL', period: 'MORNING', reason: '' });
                    load();
                  } catch (e) {
                    setModalError(e instanceof Error ? e.message : 'Failed to record leave');
                  }
                }}
              >
                Record absence
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {/* Edit leave — dialog (window re-derives from the Company Time Table) */}
      {editingAbsence && (
        <Modal title={`Edit leave — ${editingAbsence.driver?.name ?? '?'}`} error={modalError} onClose={() => { setEditingAbsence(null); setModalError(''); }}>
          <div className="space-y-3">
            <div className="text-xs text-gray-500">The window is re-derived from the Company Time Table for the picked leave type and date.</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="fleet-date-2" className="block text-xs text-gray-500 mb-1">Date *</label>
                <Input id="fleet-date-2" type="date" value={editForm.date} onChange={(e) => setEditForm({ ...editForm, date: e.target.value })} />
              </div>
              <div>
                <label htmlFor="fleet-leave-2" className="block text-xs text-gray-500 mb-1">Leave *</label>
                <Select id="fleet-leave-2" value={editForm.dayType} onChange={(e) => setEditForm({ ...editForm, dayType: e.target.value as 'FULL' | 'HALF' })}>
                  <option value="FULL">Full day</option>
                  <option value="HALF">Half day</option>
                </Select>
              </div>
            </div>
            <div>
              <label htmlFor="fleet-period-half-day" className="block text-xs text-gray-500 mb-1">Period (half day)</label>
              <Select
                value={editForm.dayType === 'HALF' ? editForm.period : 'FULL_DAY'}
                disabled={editForm.dayType === 'FULL'}
                onChange={(e) => setEditForm({ ...editForm, period: e.target.value as 'MORNING' | 'EVENING' })}
              >
                <option value="MORNING">Morning</option>
                <option value="EVENING">Evening</option>
              </Select>
            </div>
            <div>
              <label htmlFor="fleet-reason-2" className="block text-xs text-gray-500 mb-1">Reason</label>
              <Input id="fleet-reason-2" placeholder="Leave, training…" value={editForm.reason} onChange={(e) => setEditForm({ ...editForm, reason: e.target.value })} />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" onClick={() => setEditingAbsence(null)}>Cancel</Button>
              <Button
                disabled={!editForm.date}
                onClick={async () => {
                  setModalError('');
                  try {
                    await api(`/fleet/absences/${editingAbsence.id}`, {
                      method: 'PATCH',
                      body: {
                        date: editForm.date,
                        dayType: editForm.dayType,
                        period: editForm.dayType === 'HALF' ? editForm.period : 'FULL_DAY',
                        reason: editForm.reason || undefined,
                      },
                    });
                    toast('Absence updated.');
                    setEditingAbsence(null);
                    load();
                  } catch (e) {
                    setModalError(e instanceof Error ? e.message : 'Failed to update absence');
                  }
                }}
              >
                Save changes
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {showD && (
        <Modal
          title="Add driver"
          error={modalError}
          onClose={() => { setShowD(false); setModalError(''); }}
          footer={
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setShowD(false)}>Cancel</Button>
              <Button onClick={createDriver} disabled={!dForm.name}>Add Driver</Button>
            </div>
          }
        >
          <div className="space-y-3">
            <div>
              <label htmlFor="fleet-driver-name" className="block text-xs text-gray-500 mb-1">Driver name *</label>
              <Input id="fleet-driver-name" placeholder="e.g. U Aung Kyaw" invalid={!!modalError} value={dForm.name} onChange={(e) => setDForm({ ...dForm, name: e.target.value })} />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="fleet-phone" className="block text-xs text-gray-500 mb-1">Phone</label>
                <Input id="fleet-phone" placeholder="09-xxx" value={dForm.phone} onChange={(e) => setDForm({ ...dForm, phone: e.target.value })} />
              </div>
              <div>
                <label htmlFor="fleet-license-no" className="block text-xs text-gray-500 mb-1">License no.</label>
                <Input id="fleet-license-no" placeholder="DL-xxxx" value={dForm.licenseNo} onChange={(e) => setDForm({ ...dForm, licenseNo: e.target.value })} />
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="fleet-license-expiry" className="block text-xs text-gray-500 mb-1">License expiry</label>
                <Input id="fleet-license-expiry" type="date" value={dForm.licenseExpiry} onChange={(e) => setDForm({ ...dForm, licenseExpiry: e.target.value })} />
              </div>
              <div>
                <label htmlFor="fleet-department" className="block text-xs text-gray-500 mb-1">Department</label>
                <Select id="fleet-department" value={dForm.departmentId} onChange={(e) => setDForm({ ...dForm, departmentId: e.target.value })}>
                  <option value="">— no department —</option>
                  {deptOptions.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                </Select>
              </div>
            </div>
          </div>
        </Modal>
      )}

      {showV && (
        <Modal
          title="Add vehicle"
          error={vehicleBanner}
          onClose={() => { setShowV(false); setModalError(''); }}
          footer={
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setShowV(false)}>Cancel</Button>
              <Button onClick={createVehicle} disabled={!vForm.vehicleNo || !vForm.brandModel || !vForm.vehicleType}>Add Vehicle</Button>
            </div>
          }
        >
          <div className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="fleet-vehicle-no" className="block text-xs text-gray-500 mb-1">Vehicle no. *</label>
                <Input id="fleet-vehicle-no" placeholder="YGN-1234" error={vehNoError} value={vForm.vehicleNo} onChange={(e) => setVForm({ ...vForm, vehicleNo: e.target.value })} />
              </div>
              <div>
                <label htmlFor="fleet-type" className="block text-xs text-gray-500 mb-1">Type</label>
                <Select id="fleet-type" value={vForm.vehicleType} onChange={(e) => setVForm({ ...vForm, vehicleType: e.target.value })}>
                  <option value="">— Type —</option>
                  {types.filter((t) => t.active || t.name === vForm.vehicleType).map((t) => <option key={t.id} value={t.name}>{t.name}</option>)}
                </Select>
              </div>
            </div>
            <div>
              <label htmlFor="fleet-brand-model" className="block text-xs text-gray-500 mb-1">Brand / model *</label>
              <Input id="fleet-brand-model" placeholder="Toyota Corolla" value={vForm.brandModel} onChange={(e) => setVForm({ ...vForm, brandModel: e.target.value })} />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="fleet-default-driver" className="block text-xs text-gray-500 mb-1">Default driver</label>
                <SearchPicker
                  id="fleet-default-driver"
                  items={drivers}
                  value={String(vForm.driverId)}
                  onChange={(id) => setVForm({ ...vForm, driverId: id })}
                  keyOf={(d) => d.id}
                  label={(d) => d.name}
                  placeholder="Type a driver name…"
                  notFound="No driver matches."
                />
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="fleet-reg-expiry" className="block text-xs text-gray-500 mb-1">Registration expiry</label>
                <Input id="fleet-reg-expiry" type="date" value={vForm.registrationExpiry} onChange={(e) => setVForm({ ...vForm, registrationExpiry: e.target.value })} />
              </div>
              <div>
                <label htmlFor="fleet-ins-expiry" className="block text-xs text-gray-500 mb-1">Insurance expiry</label>
                <Input id="fleet-ins-expiry" type="date" value={vForm.insuranceExpiry} onChange={(e) => setVForm({ ...vForm, insuranceExpiry: e.target.value })} />
              </div>
            </div>
            <details className="rounded-lg border border-gray-200 px-3 py-2">
              <summary className="cursor-pointer select-none text-sm text-gray-600 font-medium">
                <span className="inline-flex items-center gap-1.5">
                  <NavGlyph name="wrench" className="w-4 h-4 shrink-0" />
                  <span>Service reminder (optional)</span>
                </span>
              </summary>
              <div className="space-y-3 pt-3">
                <p className="text-xs text-gray-500">
                  Remind Administration once this many km have been driven since the last service. Leave both blank for no reminder.
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label htmlFor="fleet-service-km" className="block text-xs text-gray-500 mb-1">Every (km)</label>
                    <Input id="fleet-service-km" type="number" min={100} placeholder="5000" value={vForm.serviceIntervalKm} onChange={(e) => setVForm({ ...vForm, serviceIntervalKm: e.target.value })} />
                  </div>
                  <div>
                    <label htmlFor="fleet-service-last-km" className="block text-xs text-gray-500 mb-1">Last service at (km)</label>
                    <Input id="fleet-service-last-km" type="number" min={0} placeholder="42000" value={vForm.lastServiceKm} onChange={(e) => setVForm({ ...vForm, lastServiceKm: e.target.value })} />
                  </div>
                  <div>
                    <label htmlFor="fleet-service-last-date" className="block text-xs text-gray-500 mb-1">Last service date</label>
                    <Input id="fleet-service-last-date" type="date" value={vForm.lastServiceAt} onChange={(e) => setVForm({ ...vForm, lastServiceAt: e.target.value })} />
                  </div>
                </div>
              </div>
            </details>
            {/* Optional paperwork/spec data — collapsed so the quick add stays quick */}
            <details className="rounded-lg border border-gray-200 px-3 py-2">
              <summary className="cursor-pointer select-none text-sm text-gray-600 font-medium">Identification &amp; specs (optional)</summary>
              <div className="space-y-3 pt-3">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label htmlFor="fleet-make" className="block text-xs text-gray-500 mb-1">Make</label>
                    <Input id="fleet-make" placeholder="Toyota" value={vForm.make} onChange={(e) => setVForm({ ...vForm, make: e.target.value })} />
                  </div>
                  <div>
                    <label htmlFor="fleet-model" className="block text-xs text-gray-500 mb-1">Model</label>
                    <Input id="fleet-model" placeholder="Corolla" value={vForm.model} onChange={(e) => setVForm({ ...vForm, model: e.target.value })} />
                  </div>
                  <div>
                    <label htmlFor="fleet-year" className="block text-xs text-gray-500 mb-1">Year</label>
                    <Input id="fleet-year" type="number" min={1950} max={2100} placeholder="2020" value={vForm.year} onChange={(e) => setVForm({ ...vForm, year: e.target.value })} />
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="fleet-vin-17" className="block text-xs text-gray-500 mb-1">VIN (17)</label>
                    <Input id="fleet-vin-17" placeholder="JTDKB20U577012345" maxLength={17} error={vinError} value={vForm.vin} onChange={(e) => setVForm({ ...vForm, vin: e.target.value.toUpperCase() })} />
                  </div>
                  <div>
                    <label htmlFor="fleet-fuel" className="block text-xs text-gray-500 mb-1">Fuel</label>
                    <Select id="fleet-fuel" value={vForm.fuelType} onChange={(e) => setVForm({ ...vForm, fuelType: e.target.value })}>
                      <option value="">— Fuel —</option>
                      {FUEL_TYPES.map((f) => <option key={f} value={f}>{f}</option>)}
                    </Select>
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="fleet-engine-no" className="block text-xs text-gray-500 mb-1">Engine no.</label>
                    <Input id="fleet-engine-no" value={vForm.engineNo} onChange={(e) => setVForm({ ...vForm, engineNo: e.target.value })} />
                  </div>
                  <div>
                    <label htmlFor="fleet-chassis-no" className="block text-xs text-gray-500 mb-1">Chassis no.</label>
                    <Input id="fleet-chassis-no" value={vForm.chassisNo} onChange={(e) => setVForm({ ...vForm, chassisNo: e.target.value })} />
                  </div>
                </div>
              </div>
            </details>
          </div>
        </Modal>
      )}

      {editingV && (
        <Modal
          title={`Edit vehicle — ${editingV.vehicleNo}`}
          error={vehicleBanner}
          onClose={() => { setEditingV(null); setModalError(''); }}
          footer={
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setEditingV(null)}>Cancel</Button>
              <Button onClick={saveVehicle} disabled={!vForm.brandModel}>Save</Button>
            </div>
          }
        >
          <div className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="fleet-vehicle-no-2" className="block text-xs text-gray-500 mb-1">Vehicle no.</label>
                <Input id="fleet-vehicle-no-2" value={vForm.vehicleNo} disabled title="Vehicle number cannot be changed" />
              </div>
              <div>
                <label htmlFor="fleet-status" className="block text-xs text-gray-500 mb-1">Status</label>
                <Select id="fleet-status" value={vForm.status} onChange={(e) => setVForm({ ...vForm, status: e.target.value })}>
                  {VEHICLE_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
                </Select>
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="fleet-brand-model-2" className="block text-xs text-gray-500 mb-1">Brand / model *</label>
                <Input id="fleet-brand-model-2" value={vForm.brandModel} onChange={(e) => setVForm({ ...vForm, brandModel: e.target.value })} />
              </div>
              <div>
                <label htmlFor="fleet-default-driver-2" className="block text-xs text-gray-500 mb-1">Default driver</label>
                <SearchPicker
                  id="fleet-default-driver-2"
                  items={drivers}
                  value={String(vForm.driverId)}
                  onChange={(id) => setVForm({ ...vForm, driverId: id })}
                  keyOf={(d) => d.id}
                  label={(d) => d.name}
                  placeholder="Type a driver name…"
                  notFound="No driver matches."
                />
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="fleet-reg-expiry-2" className="block text-xs text-gray-500 mb-1">Registration expiry</label>
                <Input id="fleet-reg-expiry-2" type="date" value={vForm.registrationExpiry} onChange={(e) => setVForm({ ...vForm, registrationExpiry: e.target.value })} />
              </div>
              <div>
                <label htmlFor="fleet-ins-expiry-2" className="block text-xs text-gray-500 mb-1">Insurance expiry</label>
                <Input id="fleet-ins-expiry-2" type="date" value={vForm.insuranceExpiry} onChange={(e) => setVForm({ ...vForm, insuranceExpiry: e.target.value })} />
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label htmlFor="fleet-service-km-2" className="block text-xs text-gray-500 mb-1">Service every (km)</label>
                <Input id="fleet-service-km-2" type="number" min={100} placeholder="5000" value={vForm.serviceIntervalKm} onChange={(e) => setVForm({ ...vForm, serviceIntervalKm: e.target.value })} />
              </div>
              <div>
                <label htmlFor="fleet-service-last-km-2" className="block text-xs text-gray-500 mb-1">Last service at (km)</label>
                <Input id="fleet-service-last-km-2" type="number" min={0} placeholder="42000" value={vForm.lastServiceKm} onChange={(e) => setVForm({ ...vForm, lastServiceKm: e.target.value })} />
              </div>
              <div>
                <label htmlFor="fleet-service-last-date-2" className="block text-xs text-gray-500 mb-1">Last service date</label>
                <Input id="fleet-service-last-date-2" type="date" value={vForm.lastServiceAt} onChange={(e) => setVForm({ ...vForm, lastServiceAt: e.target.value })} />
              </div>
            </div>
            {/* Identification & specs — rarely edited, collapsed by default to keep
                the everyday form (driver/status) one screen tall */}
            <details className="rounded-lg border border-gray-200 px-3 py-2">
              <summary className="cursor-pointer select-none text-sm text-gray-600 font-medium">
                Identification &amp; specs {(vForm.vin || vForm.fuelType || vForm.engineNo || vForm.chassisNo || vForm.make || vForm.model || vForm.year) ? '(filled)' : '(empty)'}
              </summary>
              <div className="space-y-3 pt-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="fleet-type-2" className="block text-xs text-gray-500 mb-1">Type</label>
                    <Select id="fleet-type-2" value={vForm.vehicleType} onChange={(e) => setVForm({ ...vForm, vehicleType: e.target.value })}>
                      <option value="">— Type —</option>
                      {types.filter((t) => t.active || t.name === vForm.vehicleType).map((t) => <option key={t.id} value={t.name}>{t.name}</option>)}
                    </Select>
                  </div>
                  <div>
                    <label htmlFor="fleet-capacity" className="block text-xs text-gray-500 mb-1">Capacity</label>
                    <NumberField id="fleet-capacity" min={1} max={60} integer value={vForm.capacity === '' ? null : Number(vForm.capacity)} onChange={(capacity) => setVForm({ ...vForm, capacity })} />
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label htmlFor="fleet-make-2" className="block text-xs text-gray-500 mb-1">Make</label>
                    <Input id="fleet-make-2" value={vForm.make} onChange={(e) => setVForm({ ...vForm, make: e.target.value })} />
                  </div>
                  <div>
                    <label htmlFor="fleet-model-2" className="block text-xs text-gray-500 mb-1">Model</label>
                    <Input id="fleet-model-2" value={vForm.model} onChange={(e) => setVForm({ ...vForm, model: e.target.value })} />
                  </div>
                  <div>
                    <label htmlFor="fleet-year-2" className="block text-xs text-gray-500 mb-1">Year</label>
                    <Input id="fleet-year-2" type="number" min={1950} max={2100} value={vForm.year} onChange={(e) => setVForm({ ...vForm, year: e.target.value })} />
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="fleet-vin-17-2" className="block text-xs text-gray-500 mb-1">VIN (17)</label>
                    <Input id="fleet-vin-17-2" maxLength={17} error={vinError} value={vForm.vin} onChange={(e) => setVForm({ ...vForm, vin: e.target.value.toUpperCase() })} />
                  </div>
                  <div>
                    <label htmlFor="fleet-fuel-2" className="block text-xs text-gray-500 mb-1">Fuel</label>
                    <Select id="fleet-fuel-2" value={vForm.fuelType} onChange={(e) => setVForm({ ...vForm, fuelType: e.target.value })}>
                      <option value="">— Fuel —</option>
                      {FUEL_TYPES.map((f) => <option key={f} value={f}>{f}</option>)}
                    </Select>
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="fleet-engine-no-2" className="block text-xs text-gray-500 mb-1">Engine no.</label>
                    <Input id="fleet-engine-no-2" value={vForm.engineNo} onChange={(e) => setVForm({ ...vForm, engineNo: e.target.value })} />
                  </div>
                  <div>
                    <label htmlFor="fleet-chassis-no-2" className="block text-xs text-gray-500 mb-1">Chassis no.</label>
                    <Input id="fleet-chassis-no-2" value={vForm.chassisNo} onChange={(e) => setVForm({ ...vForm, chassisNo: e.target.value })} />
                  </div>
                </div>
              </div>
            </details>
          </div>
        </Modal>
      )}

      {editingD && (
        <Modal
          title={`Edit driver — ${editingD.name}`}
          error={modalError}
          onClose={() => { setEditingD(null); setModalError(''); }}
          footer={
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setEditingD(null)}>Cancel</Button>
              <Button onClick={saveDriver} disabled={!dForm.name}>Save</Button>
            </div>
          }
        >
          <div className="space-y-3">
            <div>
              <label htmlFor="fleet-driver-name-2" className="block text-xs text-gray-500 mb-1">Driver name *</label>
              <Input id="fleet-driver-name-2" value={dForm.name} invalid={!!modalError} onChange={(e) => setDForm({ ...dForm, name: e.target.value })} />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="fleet-phone-2" className="block text-xs text-gray-500 mb-1">Phone</label>
                <Input id="fleet-phone-2" placeholder="09-xxx" value={dForm.phone} onChange={(e) => setDForm({ ...dForm, phone: e.target.value })} />
              </div>
              <div>
                <label htmlFor="fleet-license-no-2" className="block text-xs text-gray-500 mb-1">License no.</label>
                <Input id="fleet-license-no-2" placeholder="DL-xxxx" value={dForm.licenseNo} onChange={(e) => setDForm({ ...dForm, licenseNo: e.target.value })} />
              </div>
            </div>
            <div>
              <label htmlFor="fleet-status-2" className="block text-xs text-gray-500 mb-1">Status</label>
              <Select id="fleet-status-2" value={dForm.status} onChange={(e) => setDForm({ ...dForm, status: e.target.value })}>
                {DRIVER_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
              </Select>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="fleet-license-expiry-2" className="block text-xs text-gray-500 mb-1">License expiry</label>
                <Input id="fleet-license-expiry-2" type="date" value={dForm.licenseExpiry} onChange={(e) => setDForm({ ...dForm, licenseExpiry: e.target.value })} />
              </div>
              <div>
                <label htmlFor="fleet-department-2" className="block text-xs text-gray-500 mb-1">Department</label>
                <Select id="fleet-department-2" value={dForm.departmentId} onChange={(e) => setDForm({ ...dForm, departmentId: e.target.value })}>
                  <option value="">— no department —</option>
                  {deptOptions.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                </Select>
              </div>
            </div>
          </div>
        </Modal>
      )}

      {fleetTab === 'misses' && <DriverDiscipline />}

      {fleetTab === 'ferry' && canFerry && <FerryTripsPanel drivers={drivers} vehicles={vehicles} />}

      {fleetTab === 'gaps' && canReadFleet && (
        <OdometerGapsPanel canExplain={canManage || hasPermission('cars.assign')} />
      )}

      {fleetTab === 'main' && (
      <>
      {/* main sub-tabs — the two tables are unrelated and each is long */}
      <div className="flex flex-wrap gap-1 mb-3" role="tablist" aria-label="Fleet sections">
        {([
          { id: 'vehicles' as const, icon: 'truck' as const, label: 'Vehicles', count: vehicles.length },
          { id: 'drivers' as const, icon: 'user' as const, label: 'Drivers', count: drivers.length },
        ]).map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={mainSub === t.id}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-full border transition-colors ${
              mainSub === t.id ? 'bg-yellow-50 border-yellow-300 text-yellow-800' : 'border-gray-200 text-gray-500 hover:bg-gray-50'
            }`}
            onClick={() => setMainSub(t.id)}
          >
            <NavGlyph name={t.icon} className="w-3.5 h-3.5 shrink-0" />
            <span>{t.label} ({t.count})</span>
          </button>
        ))}
      </div>
      {mainSub === 'vehicles' && (
      <>
      <h2 className="font-semibold text-gray-700 mb-2">Vehicles</h2>
      <Card className="mb-6">
        <table className="w-full min-w-[880px] text-sm">
          <thead>
            <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wide">
              <th className="px-4 py-3 font-medium">Vehicle No.</th>
              <th className="px-4 py-3 font-medium">Type</th>
              <th className="px-4 py-3 font-medium">Brand / Model</th>
              <th className="px-4 py-3 font-medium">Specs</th>
              <th className="px-4 py-3 font-medium">Driver</th>
              <th className="px-4 py-3 font-medium">Documents</th>
              <th className="px-4 py-3 font-medium text-center">Status</th>
              {canManage && <th className="px-4 py-3 font-medium text-center">Actions</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {vehicles.length === 0 && <tr><td colSpan={canManage ? 8 : 7}><Empty /></td></tr>}
            {vehicles.map((v) => (
              <tr key={v.id} className="hover:bg-gray-50">
                <td className="px-4 py-3 font-medium">
                  <div className="flex items-center gap-2">
                    <VehicleThumb row={v} onOpen={() => setPhotosFor(v)} />
                    <div>
                      <div>{v.vehicleNo}</div>
                      <div className="flex flex-wrap gap-x-3">
                        <button className="text-xs text-blue-600 hover:underline" onClick={() => setPhotosFor(v)}>
                          Photos
                        </button>
                        <button className="text-xs text-blue-600 hover:underline" onClick={() => setDocsFor(v)}>
                          Docs
                        </button>
                        <button className="text-xs text-blue-600 hover:underline" onClick={() => setFuelFor(v)}>
                          Fuel
                        </button>
                        <button className="text-xs text-blue-600 hover:underline" onClick={() => setRepairsFor(v)}>
                          Repairs
                        </button>
                      </div>
                    </div>
                  </div>
                  {v.dispatchBlocked && (
                    <div
                      className="flex items-center gap-1 text-[10px] font-semibold text-red-600 whitespace-nowrap"
                      title={v.dispatchBlockReason ?? ''}
                    >
                      <NavGlyph name="ban" className="w-3.5 h-3.5 shrink-0" />
                      <span>blocked</span>
                    </div>
                  )}
                </td>
                <td className="px-4 py-3">{v.vehicleType}</td>
                <td className="px-4 py-3">{v.brandModel}</td>
                <td className="px-4 py-3 text-xs text-gray-500 whitespace-nowrap">
                  {/* compact spec summary: Make Model · Year · Fuel */}
                  {[
                    v.make ? `${v.make}${v.model && v.model !== v.make ? ` ${v.model}` : ''}` : '',
                    v.year ? String(v.year) : '',
                    v.fuelType ?? '',
                  ].filter(Boolean).join(' · ') || '—'}
                  {v.vin ? (
                    <span className="inline-flex items-center gap-1 align-middle" title={`VIN: ${v.vin}`}>
                      · <NavGlyph name="idCard" className="w-3.5 h-3.5" />
                    </span>
                  ) : null}
                </td>
                <td className="px-4 py-3">{v.driver?.name ?? '—'}</td>
                <td className="px-4 py-3">
                  <ExpiryPill label="Reg" date={v.registrationExpiry} status={v.registrationExpiryStatus} />
                  <ExpiryPill label="Insurance" date={v.insuranceExpiry} status={v.insuranceExpiryStatus} />
                </td>
                <td className="px-4 py-3 text-center">
                  <Badge color={VEHICLE_STATUS[v.status] ?? 'gray'}>{v.status}</Badge>
                  {v.overdueReturn && (
                    <div className="mt-1" title="Departure recorded, no return yet — close the trip to free the car">
                      <Badge color="red" className="inline-flex items-center gap-1">
                        <NavGlyph name="alert" className="w-3.5 h-3.5 shrink-0" />
                        <span>Overdue return</span>
                      </Badge>
                    </div>
                  )}
                </td>
                {canManage && (
                  <td className="px-4 py-3 text-center whitespace-nowrap">
                    <button
                      className="text-blue-600 hover:underline mr-3"
                      onClick={() => {
                        setEditingV(v);
                        setEditingD(null);
                        setShowV(false);
                        setShowD(false);
                        // prefill by driver id (not name — duplicate names would mismatch)
                        setVForm({
                          vehicleNo: v.vehicleNo, vehicleType: v.vehicleType, brandModel: v.brandModel, capacity: v.capacity, driverId: v.driverId ?? '', status: v.status,
                          vin: v.vin ?? '', fuelType: v.fuelType ?? '', engineNo: v.engineNo ?? '', chassisNo: v.chassisNo ?? '', make: v.make ?? '', model: v.model ?? '', year: v.year ? String(v.year) : '',
                          registrationExpiry: v.registrationExpiry ? v.registrationExpiry.slice(0, 10) : '',
                          insuranceExpiry: v.insuranceExpiry ? v.insuranceExpiry.slice(0, 10) : '',
                          serviceIntervalKm: v.serviceIntervalKm ? String(v.serviceIntervalKm) : '',
                          lastServiceKm: v.lastServiceKm != null ? String(v.lastServiceKm) : '',
                          lastServiceAt: v.lastServiceAt ? v.lastServiceAt.slice(0, 10) : '',
                        });
                        window.scrollTo({ top: 0, behavior: 'smooth' });
                      }}
                    >
                      Edit
                    </button>
                    <button className="text-red-600 hover:underline" onClick={() => setDeletingV(v)}>Delete</button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      </>
      )}

      {mainSub === 'drivers' && (
      <>
      <h2 className="font-semibold text-gray-700 mb-2">Drivers</h2>
      <Card>
        <table className="w-full min-w-[840px] text-sm">
          <thead>
            <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wide">
              <th className="px-4 py-3 font-medium">Name</th>
              <th className="px-4 py-3 font-medium">Phone</th>
              <th className="px-4 py-3 font-medium">Department</th>
              <th className="px-4 py-3 font-medium">License</th>
              <th className="px-4 py-3 font-medium">Vehicles</th>
              <th className="px-4 py-3 font-medium">Employee</th>
              <th className="px-4 py-3 font-medium">Telegram</th>
              <th className="px-4 py-3 font-medium text-center">Status</th>
              <th className="px-4 py-3 font-medium text-center">History</th>
              {canManage && <th className="px-4 py-3 font-medium text-center">Actions</th>
              }
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {drivers.length === 0 && <tr><td colSpan={canManage ? 10 : 9}><Empty /></td></tr>}
            {drivers.map((d) => (
              <tr key={d.id} className="hover:bg-gray-50">
                <td className="px-4 py-3 font-medium">{d.name}</td>
                <td className="px-4 py-3">{d.phone ?? '—'}</td>
                <td className="px-4 py-3">
                  {d.department ? (
                    <span className="text-gray-700" title={d.department.code}>{d.department.name}</span>
                  ) : (
                    <span className="text-gray-300">—</span>
                  )}
                </td>
                <td className="px-4 py-3">
                  <div>{d.licenseNo ?? '—'}</div>
                  <ExpiryPill label="Expires" date={d.licenseExpiry} status={d.licenseExpiryStatus} />
                </td>
                <td className="px-4 py-3 text-gray-500">{d.vehicles?.map((v) => v.vehicleNo).join(', ') || '—'}</td>
                <td className="px-4 py-3 whitespace-nowrap">
                  {d.employee ? (
                    <span className="text-gray-700">{d.employee.fullName} <span className="text-gray-400">({d.employee.employeeNo})</span></span>
                  ) : canManage ? (
                    <button
                      type="button"
                      className="text-xs px-2 py-1 rounded border border-gray-300 hover:bg-gray-50"
                      onClick={() => { setLinkEmpFor(d); setLinkEmpId(''); }}
                    >
                      Link employee
                    </button>
                  ) : (
                    <span className="text-gray-400">—</span>
                  )}
                </td>
                <td className="px-4 py-3 whitespace-nowrap">
                  {d.telegramChatId ? (
                    <span className="text-green-700" title={`chat ${d.telegramChatId}`}>✓ {d.telegramUsername ? `@${d.telegramUsername}` : 'Linked'}</span>
                  ) : bindings[d.id]?.telegramBindCode ? (
                    <span className="text-amber-700 inline-flex items-center gap-1" title="Driver must send this code to the AMS bot via /start">
                      <NavGlyph name="clock" className="w-3.5 h-3.5 shrink-0" />
                      <span>Code: {bindings[d.id].telegramBindCode}</span>
                    </span>
                  ) : (
                    <span className="text-gray-400">—</span>
                  )}
                </td>
                <td className="px-4 py-3 text-center">
                  <Badge color={DRIVER_STATUS[d.status] ?? 'gray'}>{d.status}</Badge>
                  {d.absences?.some((a) => new Date(a.startsAt) <= new Date() && new Date(a.endsAt) > new Date()) && (
                    <span className="ml-1 text-[10px] text-yellow-800 bg-yellow-100 border border-yellow-200 rounded-full px-1.5 py-0.5" title={d.absences.map((a) => a.reason || 'absence').join(', ')}>on leave</span>
                  )}
                  {d.absences?.some((a) => new Date(a.startsAt) > new Date()) && (
                    <span className="ml-1 text-[10px] text-gray-600 bg-gray-100 border border-gray-200 rounded-full px-1.5 py-0.5" title={`From ${fmtDateTime(d.absences.find((a) => new Date(a.startsAt) > new Date())!.startsAt)}`}>leave soon</span>
                  )}
                  {d.activeEta && (
                    <span className="ml-1 inline-flex items-center gap-1 text-[10px] text-red-700 bg-red-50 border border-red-200 rounded-full px-1.5 py-0.5" title={`Driver-reported ETA ${fmtDateTime(d.activeEta)}`}>
                      <NavGlyph name="clock" className="w-3.5 h-3.5 shrink-0" />
                      <span>{fmtTime(d.activeEta)}</span>
                    </span>
                  )}
                </td>
                <td className="px-4 py-3 text-center whitespace-nowrap">
                  <button
                    className="text-blue-600 hover:underline"
                    onClick={() => setHistoryFor(d)}
                  >History</button>
                </td>
                {canManage && (
                  <td className="px-4 py-3 text-center whitespace-nowrap">
                    <RowMenu
                      label={`Actions for ${d.name}`}
                      items={[
                        {
                          label: 'Edit driver',
                          onClick: () => {
                            setEditingD(d);
                        setEditingV(null);
                        setShowV(false);
                        setShowD(false);
                            setDForm({
                              name: d.name,
                              phone: d.phone ?? '',
                              licenseNo: d.licenseNo ?? '',
                              licenseExpiry: d.licenseExpiry ? d.licenseExpiry.slice(0, 10) : '',
                              status: d.status,
                              departmentId: d.departmentId ?? '',
                            });
                            window.scrollTo({ top: 0, behavior: 'smooth' });
                          },
                        },
                        {
                          label: d.telegramChatId ? 'Re-link Telegram' : 'Link Telegram',
                          onClick: async () => {
                            try {
                              const res = await api<{ code: string }>(`/fleet/drivers/${d.id}/telegram-bind-code`, { method: 'POST' });
                              setBindCodeFor(`${d.name}|${res.code}`);
                              load();
                            } catch { /* surfaced by reload */ }
                          },
                        },
                        ...(d.employee
                          ? [{
                              label: 'Unlink employee',
                              onClick: async () => {
                                setError('');
                                try {
                                  await api(`/fleet/drivers/${d.id}/employee`, { method: 'DELETE' });
                                  flash('Employee unlinked');
                                  load();
                                } catch (e) { setError(e instanceof Error ? e.message : 'Unlink failed'); }
                              },
                            }]
                          : []),
                        { label: 'Delete driver', danger: true, onClick: () => setDeletingD(d) },
                      ]}
                    />
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      {/* Link a driver to an employee — type-search, because the directory is long */}
      {linkEmpFor && (
        <Modal title={`Link employee — ${linkEmpFor.name}`} onClose={() => setLinkEmpFor(null)}>
          <div className="space-y-3">
            <div className="text-xs text-gray-500">The driver's leave windows and Telegram reports then follow this employee record.</div>
            <SearchPicker
              id="fleet-link-employee"
              items={empOptions}
              value={linkEmpId}
              onChange={setLinkEmpId}
              keyOf={(o) => o.id}
              label={(o) => o.fullName}
              sublabel={(o) => o.employeeNo}
              placeholder="Type a name or employee no to search…"
              notFound="No employee matches."
            />
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" onClick={() => setLinkEmpFor(null)}>Cancel</Button>
              <Button
                disabled={!linkEmpId}
                onClick={async () => {
                  setError('');
                  try {
                    await api(`/fleet/drivers/${linkEmpFor.id}/employee`, { method: 'PUT', body: { employeeId: linkEmpId } });
                    flash('Employee linked');
                    setLinkEmpFor(null);
                    load();
                  } catch (e) { setError(e instanceof Error ? e.message : 'Link failed'); }
                }}
              >
                Link
              </Button>
            </div>
          </div>
        </Modal>
      )}
      </>
      )}      </>
      )}

      {fleetTab === 'absences' && (
      <>
      {canManage ? (
      <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3 mb-4">
        <div>
          <div className="text-xs font-semibold text-gray-500 uppercase mb-1">Record driver leave — the driver is skipped in assign pickers and auto-set to ON_LEAVE</div>
          <div className="text-xs text-gray-400">
            Leave windows follow the Company Time Table
            {timetable ? `: Full Day ${timetable.fullStart}–${timetable.fullEnd} · Morning ${timetable.morningStart}–${timetable.morningEnd} · Evening ${timetable.eveningStart}–${timetable.eveningEnd}` : ' (Settings → Company Time Table)'}. Status auto-restores to Available after the range's End Time.
          </div>
        </div>
        <Button onClick={() => { setAbsenceForm({ driverId: '', date: '', dayType: 'FULL', period: 'MORNING', reason: '' }); setModalError(''); setAbsenceModal(true); }} className="inline-flex items-center gap-1.5">
          <NavGlyph name="plus" className="w-4 h-4 shrink-0" />
          <span>Record leave</span>
        </Button>
      </div>
      ) : (
        <Empty label="Only fleet managers can manage driver absences." />
      )}
      <Card>
        {absences.filter((a) => a.status === 'ACTIVE').length === 0 ? (
          <Empty label="No planned absences — drivers are assumed available." />
        ) : (
        <table className="w-full min-w-[620px] text-sm">
          <thead>
            <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wide">
              <th className="px-4 py-3 font-medium">Driver</th>
              <th className="px-4 py-3 font-medium">Date</th>
              <th className="px-4 py-3 font-medium">Leave</th>
              <th className="px-4 py-3 font-medium">Window</th>
              <th className="px-4 py-3 font-medium">Reason</th>
              {canManage && <th className="px-4 py-3 font-medium text-center">Actions</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {absences.filter((a) => a.status === 'ACTIVE').map((a) => (
              <tr key={a.id} className="hover:bg-gray-50">
                <td className="px-4 py-3 font-medium">{a.driver?.name ?? '?'}</td>
                  <td className="px-4 py-3 text-gray-600">{fmtDate(a.startsAt)}</td>
                  <td className="px-4 py-3">
                    <Badge color={a.dayType === 'FULL' ? 'blue' : 'yellow'}>
                      {a.dayType === 'FULL' ? 'Full day' : a.period === 'MORNING' ? 'Half · Morning' : 'Half · Evening'}
                    </Badge>
                  </td>
                  <td className="px-4 py-3 text-xs text-gray-500">
                    {fmtTime(a.startsAt)} – {fmtTime(a.endsAt)}
                  </td>
                  <td className="px-4 py-3 text-gray-500">{a.reason || '—'}</td>
                  {canManage && (
                  <td className="px-4 py-3 text-center whitespace-nowrap">
                    <button
                      className="text-xs font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-lg px-2.5 py-1 mr-2 transition-colors"
                      onClick={() => {
                        setError(''); setNotice(''); setModalError('');
                        const local = new Date(a.startsAt);
                        // the stored window is office-local; rebuild the YYYY-MM-DD day from it
                        const day = new Date(local.getTime() - local.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
                        setEditingAbsence(a);
                        setEditForm({ date: day, dayType: a.dayType, period: a.period === 'FULL_DAY' ? 'MORNING' : a.period, reason: a.reason ?? '' });
                      }}
                    >
                      Edit
                    </button>
                    <button
                      className="text-xs font-medium text-red-700 bg-red-50 hover:bg-red-100 border border-red-200 rounded-lg px-2.5 py-1 mr-2 transition-colors"
                      onClick={() => { setError(''); setNotice(''); setCancelingAbsence(a); }}
                    >
                      Cancel
                    </button>
                    <button
                      className="text-xs font-medium text-red-700 hover:text-red-800 underline"
                      title="Delete the record outright"
                      onClick={() => { setError(''); setNotice(''); setDeletingAbsence(a); }}
                    >
                      Delete
                    </button>
                  </td>
                  )}
              </tr>
            ))}
          </tbody>
        </table>
        )}
      </Card>
      </>
      )}

      {fleetTab === 'unavail' && (
      <>
      {canManage ? (
      <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3 mb-4">
        <div>
          <div className="text-xs font-semibold text-gray-500 uppercase mb-1">Block a vehicle for a known period (service, inspection, repair) — the car is skipped in pickers and shown as blocked on the fleet card</div>
          <div className="text-xs text-gray-400">Existing bookings inside the window are NOT cancelled — the confirmation lists them so you can reshuffle. Assignments into a blocked window are refused.</div>
        </div>
        <Button onClick={() => { setVuForm({ vehicleId: '', startsAt: '', endsAt: '', reason: '' }); setModalError(''); setVuModal(true); }} className="inline-flex items-center gap-1.5">
          <NavGlyph name="plus" className="w-4 h-4 shrink-0" />
          <span>Block vehicle</span>
        </Button>
      </div>
      ) : (
        <Empty label="Only fleet managers can manage vehicle unavailability windows." />
      )}
      <Card>
        {vUnavails.filter((u) => u.status === 'ACTIVE').length === 0 ? (
          <Empty label="No blocked windows — all vehicles are assumed available." />
        ) : (
        <table className="w-full min-w-[620px] text-sm">
          <thead>
            <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wide">
              <th className="px-4 py-3 font-medium">Vehicle</th>
              <th className="px-4 py-3 font-medium">From</th>
              <th className="px-4 py-3 font-medium">Until</th>
              <th className="px-4 py-3 font-medium">Reason</th>
              {canManage && <th className="px-4 py-3 font-medium text-center">Actions</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {vUnavails.filter((u) => u.status === 'ACTIVE').map((u) => (
              <tr key={u.id} className="hover:bg-gray-50">
                <td className="px-4 py-3 font-medium">{u.vehicle?.vehicleNo ?? '?'}</td>
                <td className="px-4 py-3 text-gray-600">{fmtDateTime(u.startsAt)}</td>
                <td className="px-4 py-3 text-gray-600">{fmtDateTime(u.endsAt)}</td>
                <td className="px-4 py-3 text-gray-500">{u.reason || '—'}</td>
                {canManage && (
                <td className="px-4 py-3 text-center whitespace-nowrap">
                  <button
                    className="text-xs font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-lg px-2.5 py-1 mr-2 transition-colors"
                    onClick={() => {
                      setError(''); setNotice(''); setModalError('');
                      setEditingVu(u);
                    }}
                  >
                    Edit
                  </button>
                  <button
                    className="text-xs font-medium text-red-700 bg-red-50 hover:bg-red-100 border border-red-200 rounded-lg px-2.5 py-1 mr-2 transition-colors"
                    onClick={() => { setError(''); setNotice(''); setCancelingVu(u); }}
                  >
                    Cancel
                  </button>
                  <button
                    className="text-xs font-medium text-red-700 hover:text-red-800 underline"
                    title="Delete the record outright"
                    onClick={() => { setError(''); setNotice(''); setDeletingVu(u); }}
                  >
                    Delete
                  </button>
                </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
        )}
      </Card>
      </>
      )}

      {/* Setup sub-tabs — two unrelated master-data lists, each on its own tab
          instead of one very long page */}
      {fleetTab === 'setup' && (canManage || canSetup) && (
        <div className="flex flex-wrap gap-1 mb-3" role="tablist" aria-label="Setup sections">
          {([
            { id: 'types' as const, icon: 'car' as const, label: 'Vehicle types', count: types.length },
            { id: 'docs' as const, icon: 'fileText' as const, label: 'Document types', count: docTypes.length },
          ]).map((t) => (
            <button
              key={t.id}
              role="tab"
              aria-selected={setupSub === t.id}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-full border transition-colors ${
                setupSub === t.id ? 'bg-yellow-50 border-yellow-300 text-yellow-800' : 'border-gray-200 text-gray-500 hover:bg-gray-50'
              }`}
              onClick={() => setSetupSub(t.id)}
            >
              <NavGlyph name={t.icon} className="w-3.5 h-3.5 shrink-0" />
              <span>{t.label} ({t.count})</span>
            </button>
          ))}
        </div>
      )}

      {fleetTab === 'setup' && setupSub === 'types' && (canManage || canSetup) && (
        <Card className="mb-6 p-5">
          <div className="flex items-center justify-between mb-3">
            <div>
              <h2 className="font-semibold text-gray-800 text-sm uppercase tracking-wide">Vehicle types</h2>
              <p className="text-xs text-gray-500 mt-0.5">Master data for the vehicle Type picker (Plan §6) — stored uppercase like SEDAN / SUV. A type that vehicles or requests already use cannot be deleted; deactivate it to hide it from pickers.</p>
            </div>
          </div>
          {canManage && (
            <div className="flex gap-2 mb-4">
              <div className="flex-1">
                <Input
                  placeholder="New type e.g. STAFF_BUS"
                  value={newType}
                  onChange={(e) => setNewType(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') createType(); }}
                />
              </div>
              <Button onClick={createType} disabled={!newType.trim()}>Add type</Button>
            </div>
          )}
          <table className="w-full min-w-[420px] text-sm">
            <thead>
              <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wide">
                <th className="px-4 py-3 font-medium">Type</th>
                <th className="px-4 py-3 font-medium text-center">Status</th>
                {canManage && <th className="px-4 py-3 font-medium text-center">Actions</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {types.length === 0 && <tr><td colSpan={canManage ? 3 : 2}><Empty label="No vehicle types yet" /></td></tr>}
              {types.map((t) => (
                <tr key={t.id} className="hover:bg-gray-50">
                  <td className="px-4 py-2.5 font-medium font-mono text-xs">{t.name}</td>
                  <td className="px-4 py-2.5 text-center"><Badge color={t.active ? 'green' : 'gray'}>{t.active ? 'ACTIVE' : 'HIDDEN'}</Badge></td>
                  {canManage && (
                    <td className="px-4 py-2.5 text-center whitespace-nowrap">
                      <button className="text-blue-600 hover:underline mr-3" onClick={() => toggleType(t)}>{t.active ? 'Hide' : 'Show'}</button>
                      <button className="text-red-600 hover:underline" onClick={() => setDeletingType(t)}>Delete</button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}

      {/* VMS §6.1 — configurable document types (Phase B): which documents a
          vehicle must carry and which of them BLOCK dispatch (§6.5) */}
      {fleetTab === 'setup' && setupSub === 'docs' && (canManage || canSetup) && (
        <Card className="mb-6 p-5">
          <div className="flex items-center justify-between mb-3">
            <div>
              <h2 className="font-semibold text-gray-800 text-sm uppercase tracking-wide">Document types</h2>
              <p className="text-xs text-gray-500 mt-0.5">
                VMS §6.1 — the documents a vehicle can carry (registration, road tax, insurance…). “Mandatory” types with a
                missing or expired record block assignment &amp; dispatch (§6.5). Driver licences live on the driver record and
                alert automatically. A type with records cannot be deleted — deactivate it instead.
              </p>
            </div>
          </div>
          {dtError && <div className="mb-3 text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{dtError}</div>}
          {canSetup && (
            <div className="space-y-2 mb-4 border border-gray-200 rounded-lg p-3 bg-gray-50/60">
              <div className="grid grid-cols-2 sm:grid-cols-12 gap-2 items-end">
                <div className="col-span-2 sm:col-span-3">
                  <label htmlFor="dt-code" className="block text-xs text-gray-500 mb-1">Code *</label>
                  <Input id="dt-code" placeholder="ROAD_TAX" value={dtForm.code} disabled={!!editingDt} onChange={(e) => setDtForm({ ...dtForm, code: e.target.value })} />
                </div>
                <div className="col-span-2 sm:col-span-3">
                  <label htmlFor="dt-name" className="block text-xs text-gray-500 mb-1">Name *</label>
                  <Input id="dt-name" placeholder="Road tax" value={dtForm.name} onChange={(e) => setDtForm({ ...dtForm, name: e.target.value })} />
                </div>
                <div className="col-span-1 sm:col-span-2">
                  <label htmlFor="dt-scope" className="block text-xs text-gray-500 mb-1">Applies to</label>
                  <Select id="dt-scope" value={dtForm.vehicleType} onChange={(e) => setDtForm({ ...dtForm, vehicleType: e.target.value })}>
                    <option value="">All vehicle types</option>
                    {types.map((t) => <option key={t.id} value={t.name}>{t.name}</option>)}
                  </Select>
                </div>
                <div className="col-span-1 sm:col-span-2">
                  <label htmlFor="dt-warn" className="block text-xs text-gray-500 mb-1">Warn days</label>
                  <Input id="dt-warn" placeholder="30, 14, 7, 1" value={dtForm.warningDays} onChange={(e) => setDtForm({ ...dtForm, warningDays: e.target.value })} />
                </div>
                <div className="col-span-2 flex flex-col gap-1 text-xs text-gray-700">
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input type="checkbox" checked={dtForm.mandatoryForDispatch} onChange={(e) => setDtForm({ ...dtForm, mandatoryForDispatch: e.target.checked })} />
                    Mandatory for dispatch
                  </label>
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input type="checkbox" checked={dtForm.allowNoExpiry} onChange={(e) => setDtForm({ ...dtForm, allowNoExpiry: e.target.checked })} />
                    Expiry date optional
                  </label>
                </div>
              </div>
              <div className="flex justify-end gap-2">
                {editingDt && <Button variant="ghost" onClick={() => { resetDtForm(); setDtError(''); }}>Cancel</Button>}
                <Button onClick={saveDocType} disabled={!dtForm.code.trim() || !dtForm.name.trim()}>
                  {editingDt ? 'Save changes' : 'Add document type'}
                </Button>
              </div>
            </div>
          )}
          <table className="w-full min-w-[680px] text-sm">
            <thead>
              <tr className="border-b border-gray-200 text-left text-xs text-gray-500 uppercase tracking-wide">
                <th className="px-4 py-3 font-medium">Document</th>
                <th className="px-4 py-3 font-medium">Applies to</th>
                <th className="px-4 py-3 font-medium">Dispatch policy</th>
                <th className="px-4 py-3 font-medium">Reminder</th>
                <th className="px-4 py-3 font-medium text-center">Status</th>
                {canSetup && <th className="px-4 py-3 font-medium text-center">Actions</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {docTypes.length === 0 && <tr><td colSpan={canSetup ? 6 : 5}><Empty label="No document types yet" /></td></tr>}
              {docTypes.map((t) => (
                <tr key={t.id} className="hover:bg-gray-50">
                  <td className="px-4 py-2.5">
                    <div className="font-medium truncate" title={t.name}>{t.name}</div>
                    <div className="text-[10px] font-mono text-gray-400">{t.code}</div>
                  </td>
                  <td className="px-4 py-2.5 text-xs">{t.vehicleType ?? <span className="text-gray-500">All vehicle types</span>}</td>
                  <td className="px-4 py-2.5">
                    <Badge color={t.mandatoryForDispatch ? 'red' : 'gray'}>
                      {t.mandatoryForDispatch ? 'MANDATORY' : 'optional'}
                    </Badge>
                  </td>
                  <td className="px-4 py-2.5 text-xs text-gray-500">
                    {t.warningDays.length ? `${t.warningDays.join('/')} d before` : 'default 30/14/7/1'}
                    <div className="text-[10px] text-gray-400">{t.allowNoExpiry ? 'expiry optional' : 'expiry required'}</div>
                  </td>
                  <td className="px-4 py-2.5 text-center"><Badge color={t.active ? 'green' : 'gray'}>{t.active ? 'ACTIVE' : 'HIDDEN'}</Badge></td>
                  {canSetup && (
                    <td className="px-4 py-2.5 text-center whitespace-nowrap text-xs">
                      <RowMenu
                        label={`Actions for ${t.name}`}
                        items={[
                          {
                            label: 'Edit document type',
                            onClick: () => {
                              setEditingDt(t);
                              setDtForm({
                                code: t.code, name: t.name, vehicleType: t.vehicleType ?? '',
                                mandatoryForDispatch: t.mandatoryForDispatch, allowNoExpiry: t.allowNoExpiry,
                                warningDays: t.warningDays.length ? t.warningDays.join(', ') : '',
                              });
                              setDtError('');
                            },
                          },
                          {
                            label: t.mandatoryForDispatch ? 'Stop blocking dispatch' : 'Make mandatory for dispatch',
                            title: t.mandatoryForDispatch ? 'Stop blocking dispatch for this document' : 'Expired/missing records will block assign & dispatch (§6.5)',
                            onClick: () => patchDocType(t, { mandatoryForDispatch: !t.mandatoryForDispatch }),
                          },
                          { label: t.active ? 'Hide' : 'Show', onClick: () => patchDocType(t, { active: !t.active }) },
                          { label: 'Delete document type', danger: true, onClick: () => deleteDocType(t) },
                        ]}
                      />
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}

      {historyFor && (
        <DriverTripHistoryModal driver={historyFor} onClose={() => setHistoryFor(null)} />
      )}

      {photosFor && (
        <VehiclePhotosModal
          vehicle={photosFor}
          canManage={canManage}
          onClose={() => setPhotosFor(null)}
          onChanged={load}
        />
      )}

      {docsFor && (
        <FleetDocumentsModal
          vehicle={docsFor}
          onClose={() => setDocsFor(null)}
          onChanged={load}
        />
      )}

      {fuelFor && (
        <VehicleFuelModal
          vehicle={fuelFor}
          onClose={() => setFuelFor(null)}
          onChanged={load}
        />
      )}

      {repairsFor && (
        <VehicleRepairsModal
          vehicle={repairsFor}
          onClose={() => setRepairsFor(null)}
          onChanged={load}
        />
      )}

      {bindCodeFor && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={() => setBindCodeFor(null)}>
          <div className="bg-white rounded-xl shadow-xl max-w-md w-full p-5" onClick={(e) => e.stopPropagation()}>
            <h3 className="font-semibold text-gray-800 mb-2">Telegram bind code</h3>
            <p className="text-sm text-gray-600 mb-3">
              Tell <b>{bindCodeFor.split('|')[0]}</b> to open the AMS bot in Telegram and send
              <code className="mx-1 px-1.5 py-0.5 bg-gray-100 rounded text-sm">/start {bindCodeFor.split('|')[1]}</code>
              — the chat links automatically and the code expires in 7 days.
            </p>
            <div className="text-center text-2xl font-mono font-bold tracking-widest text-yellow-800 bg-yellow-50 border border-yellow-200 rounded-lg py-3 mb-4">
              {bindCodeFor.split('|')[1]}
            </div>
            <div className="flex justify-end">
              <Button onClick={() => setBindCodeFor(null)}>Done</Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
