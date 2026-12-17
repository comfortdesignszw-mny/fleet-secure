import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Building2,
  Car,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  Edit3,
  Eye,
  FileText,
  Gauge,
  MapPin,
  Minus,
  Package,
  Phone,
  Plus,
  Search,
  ShieldCheck,
  TimerReset,
  User,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import { api, ApiError } from '../lib/api';
import {
  CACHE_KEYS,
  ONLINE_RECONNECTED_EVENT,
  readCachedEntry,
  writeCachedEntry,
} from '../lib/offlineCache';
import { OFFLINE_SYNCED_EVENT, isLikelyNetworkError } from '../lib/offlineQueue';
import { MAINTENANCE_UPDATED_EVENT } from '../lib/pushNotifications';
import {
  VEHICLE_CONDITIONS,
  VEHICLE_TYPES,
  VEHICLE_TYPE_TO_CLASS,
  formatHarareTime,
  type ExternalGarage,
  type FleetMaintenanceOverview,
  type GarageVisit,
  type GarageVisitStatus,
  type GarageVisitWorkflowStage,
  type MaintenanceRecordType,
  type NextServiceStatus,
  type PartDueState,
  type PartsInventoryCategory,
  type PartsInventoryItem,
  type PartsPurchaseRequest,
  type Role,
  type Vehicle,
  type VehicleCondition,
  type VehiclePartTrackingItem,
  type VehicleServiceDueSummary,
} from '../shared/types';
import { DocumentUploadField, isPdfDataUrl } from './DocumentUploadField';

interface FleetMaintenanceViewProps {
  userRole: Role;
  onOpenVehicle?: (vehicleId: number) => void;
}

type MaintenanceTab =
  | 'service-dues'
  | 'vehicles-in-garages'
  | 'external-garages'
  | 'garage'
  | 'parts'
  | 'parts-inventory'
  | 'parts-tracking'
  | 'history';

function getHarareTodayIso(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Harare',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function deriveStageClient(visit: GarageVisit): GarageVisitWorkflowStage {
  if (visit.workflow_stage) return visit.workflow_stage;
  if (visit.approval_status === 'REJECTED') return 'REJECTED';
  if (visit.visit_status === 'CANCELLED') return 'CANCELLED';
  if (visit.approval_status === 'PENDING_APPROVAL') return 'PENDING';
  if (visit.visit_status === 'COMPLETED') return 'DONE_AND_BACK_TO_OFFICE';
  if (visit.visit_status === 'IN_GARAGE') return 'GARAGE_SERVICE_IN_PROGRESS';
  return 'APPROVED_BY_ADMIN';
}

function ServiceDueBadge({ status }: { status: NextServiceStatus }) {
  if (status === 'OVERDUE') {
    return (
      <span className="inline-flex items-center gap-1 rounded-md border border-red-200 bg-red-50 px-2 py-0.5 text-xs font-bold text-red-800">
        <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
        <span>Overdue</span>
      </span>
    );
  }
  if (status === 'DUE_SOON') {
    return (
      <span className="inline-flex items-center gap-1 rounded-md border border-amber-200 bg-amber-50 px-2 py-0.5 text-xs font-bold text-amber-800">
        <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
        <span>Due Soon</span>
      </span>
    );
  }
  if (status === 'OK') {
    return (
      <span className="inline-flex items-center gap-1 rounded-md border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-xs font-semibold text-emerald-800">
        <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
        <span>On Track</span>
      </span>
    );
  }
  return <span className="text-xs text-slate-400">Not set</span>;
}

function ApprovalStatusBadge({ status }: { status: string }) {
  if (status === 'APPROVED' || status === 'PURCHASED') {
    return (
      <span className="inline-flex items-center gap-1 rounded-md border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-xs font-semibold text-emerald-800">
        <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
        <span>{status === 'PURCHASED' ? 'Purchased' : 'Admin Approved'}</span>
      </span>
    );
  }
  if (status === 'REJECTED') {
    return (
      <span className="inline-flex items-center gap-1 rounded-md border border-red-200 bg-red-50 px-2 py-0.5 text-xs font-semibold text-red-800">
        <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
        <span>Rejected</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-md border border-amber-200 bg-amber-50 px-2 py-0.5 text-xs font-semibold text-amber-900">
      <Clock className="h-3.5 w-3.5" aria-hidden="true" />
      <span>Pending Admin</span>
    </span>
  );
}

function PartDueBadge({ state }: { state: PartDueState }) {
  if (state === 'OVERDUE') {
    return (
      <span className="inline-flex items-center gap-1 rounded-md border border-red-300 bg-red-50 px-2 py-0.5 text-xs font-bold text-red-800">
        <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
        <span>Part Change Required</span>
      </span>
    );
  }
  if (state === 'DUE_SOON') {
    return (
      <span className="inline-flex items-center gap-1 rounded-md border border-amber-300 bg-amber-50 px-2 py-0.5 text-xs font-bold text-amber-900">
        <Clock className="h-3.5 w-3.5" aria-hidden="true" />
        <span>Due Soon</span>
      </span>
    );
  }
  if (state === 'REPLACED') {
    return (
      <span className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-slate-100 px-2 py-0.5 text-xs font-semibold text-slate-700">
        <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
        <span>Replaced</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-md border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-xs font-semibold text-emerald-800">
      <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
      <span>Active Countdown</span>
    </span>
  );
}

function GarageStageStepper({ stage }: { stage: GarageVisitWorkflowStage }) {
  if (stage === 'REJECTED' || stage === 'CANCELLED') {
    return (
      <div className="mt-2 inline-flex items-center gap-1.5 rounded-md border border-red-200 bg-red-50 px-2.5 py-1 text-xs font-semibold text-red-800">
        <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
        <span>{stage === 'REJECTED' ? 'Rejected by Admin' : 'Visit Cancelled'}</span>
      </div>
    );
  }

  const steps: Array<{ key: GarageVisitWorkflowStage; label: string }> = [
    { key: 'PENDING', label: '1. Pending' },
    { key: 'APPROVED_BY_ADMIN', label: '2. Approved' },
    { key: 'GARAGE_SERVICE_IN_PROGRESS', label: '3. In Garage' },
    { key: 'DONE_AND_BACK_TO_OFFICE', label: '4. Done & Back' },
  ];
  const currentIdx = steps.findIndex((s) => s.key === stage);

  return (
    <div className="mt-2 flex flex-wrap items-center gap-1.5" aria-label="Garage workflow stages">
      {steps.map((step, idx) => {
        const completed = idx < currentIdx || (stage === 'DONE_AND_BACK_TO_OFFICE' && idx === 3);
        const current = idx === currentIdx && stage !== 'DONE_AND_BACK_TO_OFFICE';
        return (
          <span
            key={step.key}
            className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-semibold ${
              completed
                ? 'border-emerald-300 bg-emerald-50 text-emerald-800'
                : current
                  ? 'border-cyan-400 bg-cyan-50 text-blue-950'
                  : 'border-slate-200 bg-slate-50 text-slate-400'
            }`}
          >
            {completed && <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />}
            <span>{step.label}</span>
          </span>
        );
      })}
    </div>
  );
}

export const FleetMaintenanceView: React.FC<FleetMaintenanceViewProps> = ({
  userRole,
  onOpenVehicle,
}) => {
  const canMaintain = userRole === 'FLEET_MANAGER' || userRole === 'ADMIN';
  const isAdmin = userRole === 'ADMIN';

  const [initialMaintCache] = useState(() =>
    readCachedEntry<FleetMaintenanceOverview>(CACHE_KEYS.fleetMaintenance)
  );
  const [initialVehCache] = useState(() =>
    readCachedEntry<{ items: Vehicle[] }>(CACHE_KEYS.vehiclesAll)
  );

  const [activeTab, setActiveTab] = useState<MaintenanceTab>('service-dues');
  const [overview, setOverview] = useState<FleetMaintenanceOverview | null>(
    () => initialMaintCache?.data ?? null
  );
  const [vehicles, setVehicles] = useState<Vehicle[]>(() => initialVehCache?.data.items ?? []);
  const [vehicleFilter, setVehicleFilter] = useState<string>('');
  const [loading, setLoading] = useState(() => !initialMaintCache);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Filters within subsections
  const [garageSearch, setGarageSearch] = useState('');
  const [inventoryFilter, setInventoryFilter] = useState<'ALL' | PartsInventoryCategory>('ALL');
  const [trackingFilter, setTrackingFilter] = useState<'ACTIVE' | 'ALL'>('ACTIVE');

  // Inline Edit Next Service Due Modal
  const [editingDueVehicle, setEditingDueVehicle] = useState<VehicleServiceDueSummary | null>(null);
  const [dueKmInput, setDueKmInput] = useState('');
  const [savingDue, setSavingDue] = useState(false);

  // Mechanical / Service History Modal
  const [showLogModal, setShowLogModal] = useState(false);
  const [logVehicleId, setLogVehicleId] = useState('');
  const [logType, setLogType] = useState<MaintenanceRecordType>('SERVICE');
  const [logDate, setLogDate] = useState(getHarareTodayIso);
  const [logOdometer, setLogOdometer] = useState('');
  const [logSummary, setLogSummary] = useState('');
  const [logDetails, setLogDetails] = useState('');
  const [logWorkshop, setLogWorkshop] = useState('');
  const [logCost, setLogCost] = useState('');
  const [logNextDue, setLogNextDue] = useState('');
  const [savingLog, setSavingLog] = useState(false);

  // Request Garage Visit Modal (linked to External Garages Directory + inline create)
  const [showGarageModal, setShowGarageModal] = useState(false);
  const [garageVehicleId, setGarageVehicleId] = useState('');
  const [garageDate, setGarageDate] = useState(getHarareTodayIso);
  const [garageSelectionMode, setGarageSelectionMode] = useState<string>(''); // '' custom, '__NEW__' create, or numeric id
  const [garageWorkshop, setGarageWorkshop] = useState('');
  const [newExtName, setNewExtName] = useState('');
  const [newExtLocation, setNewExtLocation] = useState('');
  const [newExtAddress, setNewExtAddress] = useState('');
  const [newExtContactPerson, setNewExtContactPerson] = useState('');
  const [newExtContactNumber, setNewExtContactNumber] = useState('');
  const [newExtSpecialty, setNewExtSpecialty] = useState('');
  const [garageReason, setGarageReason] = useState('');
  const [garageOdometer, setGarageOdometer] = useState('');
  const [garageEstCost, setGarageEstCost] = useState('');
  const [garageNotes, setGarageNotes] = useState('');
  const [savingGarage, setSavingGarage] = useState(false);

  // Garage Visit Update Status Modal
  const [updatingVisit, setUpdatingVisit] = useState<GarageVisit | null>(null);
  const [visitStatusInput, setVisitStatusInput] = useState<GarageVisitStatus>('IN_GARAGE');
  const [visitActualCost, setVisitActualCost] = useState('');
  const [visitNotesInput, setVisitNotesInput] = useState('');
  const [savingVisitStatus, setSavingVisitStatus] = useState(false);

  // External Garage Directory Add/Edit Modal
  const [showExtGarageModal, setShowExtGarageModal] = useState(false);
  const [editingExtGarage, setEditingExtGarage] = useState<ExternalGarage | null>(null);
  const [extName, setExtName] = useState('');
  const [extLocation, setExtLocation] = useState('');
  const [extAddress, setExtAddress] = useState('');
  const [extContactPerson, setExtContactPerson] = useState('');
  const [extContactNumber, setExtContactNumber] = useState('');
  const [extSpecialty, setExtSpecialty] = useState('');
  const [extNotes, setExtNotes] = useState('');
  const [extActive, setExtActive] = useState(true);
  const [savingExtGarage, setSavingExtGarage] = useState(false);

  // Parts & Service Kits Purchase Request Form Modal
  const [showPartsModal, setShowPartsModal] = useState(false);
  const [partsRequestDate, setPartsRequestDate] = useState(getHarareTodayIso);
  const [partsVehicleMode, setPartsVehicleMode] = useState<'existing' | 'new'>('existing');
  const [partsVehicleId, setPartsVehicleId] = useState('');
  const [newVehReg, setNewVehReg] = useState('');
  const [newVehType, setNewVehType] = useState<string>(VEHICLE_TYPES[0]);
  const [newVehMakeModel, setNewVehMakeModel] = useState('');
  const [newVehCondition, setNewVehCondition] = useState<VehicleCondition>('Needs Little Attention');
  const [newVehMileage, setNewVehMileage] = useState('0');
  const [partsIsFullKit, setPartsIsFullKit] = useState(false);
  const [partsRequiredText, setPartsRequiredText] = useState('');
  const [partsDateRequired, setPartsDateRequired] = useState(getHarareTodayIso);
  const [partsEstAmount, setPartsEstAmount] = useState('');
  const [partsQuotationFile, setPartsQuotationFile] = useState<string | null>(null);
  const [partsQuotationFilename, setPartsQuotationFilename] = useState('');
  const [savingParts, setSavingParts] = useState(false);

  // Parts Inventory Add/Edit Modal
  const [showInventoryModal, setShowInventoryModal] = useState(false);
  const [editingInventory, setEditingInventory] = useState<PartsInventoryItem | null>(null);
  const [invPartName, setInvPartName] = useState('');
  const [invPartNumber, setInvPartNumber] = useState('');
  const [invCategory, setInvCategory] = useState<PartsInventoryCategory>('ORDINARY_STOCK');
  const [invVehicleId, setInvVehicleId] = useState('');
  const [invQty, setInvQty] = useState('1');
  const [invUnit, setInvUnit] = useState('pcs');
  const [invUnitCost, setInvUnitCost] = useState('');
  const [invSupplier, setInvSupplier] = useState('');
  const [invSourceRequestId, setInvSourceRequestId] = useState<number | null>(null);
  const [invNotes, setInvNotes] = useState('');
  const [savingInventory, setSavingInventory] = useState(false);

  // Vehicle Parts Tracking Modal
  const [showTrackingModal, setShowTrackingModal] = useState(false);
  const [trackVehicleId, setTrackVehicleId] = useState('');
  const [trackInventoryPartId, setTrackInventoryPartId] = useState('');
  const [trackPartName, setTrackPartName] = useState('');
  const [trackInstalledDate, setTrackInstalledDate] = useState(getHarareTodayIso);
  const [trackInstalledOdo, setTrackInstalledOdo] = useState('0');
  const [trackIntervalKm, setTrackIntervalKm] = useState('10000');
  const [trackDeductStock, setTrackDeductStock] = useState(false);
  const [trackNotes, setTrackNotes] = useState('');
  const [savingTracking, setSavingTracking] = useState(false);

  // Replace Tracked Part Confirmation Modal
  const [replacingPart, setReplacingPart] = useState<VehiclePartTrackingItem | null>(null);
  const [replaceOdoInput, setReplaceOdoInput] = useState('');
  const [replaceNotesInput, setReplaceNotesInput] = useState('');
  const [savingReplace, setSavingReplace] = useState(false);

  // Admin Decision Modal (shared for Garage Visit & Parts Requests)
  const [decisionTarget, setDecisionTarget] = useState<
    | { kind: 'garage'; visit: GarageVisit; decision: 'APPROVED' | 'REJECTED' }
    | { kind: 'parts'; req: PartsPurchaseRequest; decision: 'APPROVED' | 'REJECTED' }
    | null
  >(null);
  const [decisionNotes, setDecisionNotes] = useState('');
  const [savingDecision, setSavingDecision] = useState(false);

  // Quotation Preview Modal
  const [quotationPreview, setQuotationPreview] = useState<{
    title: string;
    file: string;
    filename: string;
  } | null>(null);
  const [loadingQuotationId, setLoadingQuotationId] = useState<number | null>(null);

  const loadData = useCallback(
    async (silent = false) => {
      const cachedMaint = readCachedEntry<FleetMaintenanceOverview>(
        CACHE_KEYS.fleetMaintenance
      );
      if (!silent && !cachedMaint && !overview) {
        setLoading(true);
      }
      if (!silent) {
        setError(null);
      }
      const vFilterNum = vehicleFilter ? Number(vehicleFilter) : undefined;
      try {
        const [maintRes, vehRes] = await Promise.all([
          api.getFleetMaintenanceOverview(vFilterNum),
          api.listVehicles({ includeInactive: true, limit: 500 }),
        ]);
        setOverview(maintRes);
        setVehicles(vehRes.items);
        if (!vFilterNum) {
          writeCachedEntry<FleetMaintenanceOverview>(CACHE_KEYS.fleetMaintenance, maintRes);
        }
      } catch (err) {
        if (isLikelyNetworkError(err) || (typeof navigator !== 'undefined' && !navigator.onLine)) {
          const cachedVeh = readCachedEntry<{ items: Vehicle[] }>(CACHE_KEYS.vehiclesAll);
          if (cachedMaint) {
            setOverview(cachedMaint.data);
            if (cachedVeh?.data.items) setVehicles(cachedVeh.data.items);
          } else if (!silent) {
            setError('No cached fleet maintenance records saved yet for offline viewing.');
          }
        } else if (!silent) {
          setError(err instanceof ApiError ? err.message : 'Could not load fleet maintenance data.');
        }
      } finally {
        if (!silent) {
          setLoading(false);
        }
      }
    },
    [vehicleFilter, overview]
  );

  useEffect(() => {
    void loadData(false);
  }, [loadData]);

  useEffect(() => {
    const refreshSilent = () => {
      void loadData(true);
    };
    window.addEventListener(MAINTENANCE_UPDATED_EVENT, refreshSilent);
    window.addEventListener(OFFLINE_SYNCED_EVENT, refreshSilent);
    window.addEventListener(ONLINE_RECONNECTED_EVENT, refreshSilent);
    const interval = window.setInterval(() => {
      if (typeof navigator === 'undefined' || navigator.onLine) {
        void loadData(true);
      }
    }, 15_000);
    return () => {
      window.removeEventListener(MAINTENANCE_UPDATED_EVENT, refreshSilent);
      window.removeEventListener(OFFLINE_SYNCED_EVENT, refreshSilent);
      window.removeEventListener(ONLINE_RECONNECTED_EVENT, refreshSilent);
      window.clearInterval(interval);
    };
  }, [loadData]);

  const activeVehicles = useMemo(() => vehicles.filter((v) => v.active), [vehicles]);
  const externalGarages = useMemo(() => overview?.externalGarages ?? [], [overview]);
  const activeExternalGarages = useMemo(
    () => externalGarages.filter((g) => g.active),
    [externalGarages]
  );

  const selectedDirectoryGarage = useMemo(() => {
    const idNum = Number(garageSelectionMode);
    if (!Number.isInteger(idNum) || idNum <= 0) return null;
    return externalGarages.find((g) => g.id === idNum) ?? null;
  }, [externalGarages, garageSelectionMode]);

  const filteredExternalGarages = useMemo(() => {
    const q = garageSearch.trim().toLowerCase();
    if (!q) return externalGarages;
    return externalGarages.filter((g) =>
      [g.name, g.location, g.address, g.contact_person, g.contact_number, g.specialty]
        .join(' ')
        .toLowerCase()
        .includes(q)
    );
  }, [externalGarages, garageSearch]);

  const filteredInventory = useMemo(() => {
    const list = overview?.partsInventory ?? [];
    if (inventoryFilter === 'ALL') return list;
    return list.filter((item) => item.category === inventoryFilter);
  }, [overview, inventoryFilter]);

  const filteredTracking = useMemo(() => {
    const list = overview?.partsTracking ?? [];
    if (trackingFilter === 'ALL') return list;
    return list.filter((item) => item.status === 'ACTIVE');
  }, [overview, trackingFilter]);

  const handleOpenDueEdit = (row: VehicleServiceDueSummary) => {
    setEditingDueVehicle(row);
    setDueKmInput(row.next_service_due_km !== null ? String(row.next_service_due_km) : '');
    setError(null);
  };

  const handleSaveNextDue = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingDueVehicle) return;
    setSavingDue(true);
    setError(null);
    try {
      const parsed = dueKmInput.trim() === '' ? null : Number(dueKmInput);
      await api.updateVehicleNextService(editingDueVehicle.vehicle_id, parsed);
      setNotice(
        parsed !== null
          ? `Next service due for ${editingDueVehicle.reg_number} updated to ${parsed.toLocaleString()} km.`
          : `Cleared next service due mileage for ${editingDueVehicle.reg_number}.`
      );
      setEditingDueVehicle(null);
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not update next service due km.');
    } finally {
      setSavingDue(false);
    }
  };

  const openCreateLogModal = () => {
    const firstVeh = activeVehicles[0];
    setLogVehicleId(firstVeh ? String(firstVeh.id) : '');
    setLogType('SERVICE');
    setLogDate(getHarareTodayIso());
    setLogOdometer(firstVeh ? String(firstVeh.last_known_mileage) : '0');
    setLogSummary('');
    setLogDetails('');
    setLogWorkshop('');
    setLogCost('');
    setLogNextDue('');
    setError(null);
    setShowLogModal(true);
  };

  const handleCreateLog = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingLog(true);
    setError(null);
    try {
      const res = await api.createMaintenanceLog({
        vehicle_id: Number(logVehicleId),
        record_type: logType,
        service_date: logDate,
        odometer_km: Number(logOdometer),
        summary: logSummary.trim(),
        details: logDetails.trim(),
        workshop_name: logWorkshop.trim(),
        cost: logCost.trim() === '' ? null : Number(logCost),
        next_service_due_km: logNextDue.trim() === '' ? null : Number(logNextDue),
      });
      setShowLogModal(false);
      setNotice(
        `Saved ${res.log.record_type.toLowerCase()} record for ${res.log.reg_number} (${res.log.summary}).`
      );
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save maintenance history entry.');
    } finally {
      setSavingLog(false);
    }
  };

  const openCreateGarageModal = () => {
    const firstVeh = activeVehicles[0];
    const firstGarage = activeExternalGarages[0];
    setGarageVehicleId(firstVeh ? String(firstVeh.id) : '');
    setGarageDate(getHarareTodayIso());
    if (firstGarage) {
      setGarageSelectionMode(String(firstGarage.id));
      setGarageWorkshop(firstGarage.name);
    } else {
      setGarageSelectionMode('__NEW__');
      setGarageWorkshop('');
    }
    setNewExtName('');
    setNewExtLocation('');
    setNewExtAddress('');
    setNewExtContactPerson('');
    setNewExtContactNumber('');
    setNewExtSpecialty('');
    setGarageReason('');
    setGarageOdometer(firstVeh ? String(firstVeh.last_known_mileage) : '0');
    setGarageEstCost('');
    setGarageNotes('');
    setError(null);
    setShowGarageModal(true);
  };

  const handleCreateGarageVisit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingGarage(true);
    setError(null);
    try {
      const payload: Parameters<typeof api.createGarageVisit>[0] = {
        vehicle_id: Number(garageVehicleId),
        visit_date: garageDate,
        reason: garageReason.trim(),
        odometer_km: Number(garageOdometer),
        estimated_cost: garageEstCost.trim() === '' ? null : Number(garageEstCost),
        notes: garageNotes.trim(),
      };

      if (garageSelectionMode === '__NEW__') {
        payload.new_garage = {
          name: newExtName.trim(),
          location: newExtLocation.trim(),
          address: newExtAddress.trim(),
          contact_person: newExtContactPerson.trim(),
          contact_number: newExtContactNumber.trim(),
          specialty: newExtSpecialty.trim(),
        };
      } else if (garageSelectionMode && Number(garageSelectionMode) > 0) {
        payload.garage_id = Number(garageSelectionMode);
        payload.workshop_name = garageWorkshop.trim();
      } else {
        payload.workshop_name = garageWorkshop.trim();
      }

      const res = await api.createGarageVisit(payload);
      setShowGarageModal(false);
      setNotice(
        res.createdGarage
          ? `Added "${res.createdGarage.name}" to External Garages Directory and submitted garage visit for ${res.visit.reg_number} (Pending Admin Approval).`
          : `Garage visit submitted for ${res.visit.reg_number} at ${res.visit.workshop_name}. Waiting for Admin approval.`
      );
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not submit garage visit.');
    } finally {
      setSavingGarage(false);
    }
  };

  const handleQuickVisitTransition = async (visit: GarageVisit, nextStatus: GarageVisitStatus) => {
    setError(null);
    try {
      const res = await api.updateGarageVisitStatus(visit.id, { visit_status: nextStatus });
      setNotice(
        nextStatus === 'COMPLETED'
          ? `${res.visit.reg_number} marked Done & Back to Office.`
          : `${res.visit.reg_number} moved to Garage Service in Progress.`
      );
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not update garage stage.');
    }
  };

  const handleUpdateVisitStatus = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!updatingVisit) return;
    setSavingVisitStatus(true);
    setError(null);
    try {
      const res = await api.updateGarageVisitStatus(updatingVisit.id, {
        visit_status: visitStatusInput,
        actual_cost: visitActualCost.trim() === '' ? null : Number(visitActualCost),
        notes: visitNotesInput.trim(),
      });
      setUpdatingVisit(null);
      setNotice(
        res.visit.visit_status === 'COMPLETED'
          ? `${res.visit.reg_number} marked Done & Back to Office.`
          : `Updated garage visit for ${res.visit.reg_number} to ${res.visit.visit_status}.`
      );
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not update garage visit status.');
    } finally {
      setSavingVisitStatus(false);
    }
  };

  const openCreateExtGarageModal = () => {
    setEditingExtGarage(null);
    setExtName('');
    setExtLocation('');
    setExtAddress('');
    setExtContactPerson('');
    setExtContactNumber('');
    setExtSpecialty('');
    setExtNotes('');
    setExtActive(true);
    setError(null);
    setShowExtGarageModal(true);
  };

  const openEditExtGarageModal = (garage: ExternalGarage) => {
    setEditingExtGarage(garage);
    setExtName(garage.name);
    setExtLocation(garage.location);
    setExtAddress(garage.address);
    setExtContactPerson(garage.contact_person);
    setExtContactNumber(garage.contact_number);
    setExtSpecialty(garage.specialty);
    setExtNotes(garage.notes);
    setExtActive(garage.active);
    setError(null);
    setShowExtGarageModal(true);
  };

  const handleSaveExtGarage = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingExtGarage(true);
    setError(null);
    try {
      if (editingExtGarage) {
        const res = await api.updateExternalGarage(editingExtGarage.id, {
          name: extName.trim(),
          location: extLocation.trim(),
          address: extAddress.trim(),
          contact_person: extContactPerson.trim(),
          contact_number: extContactNumber.trim(),
          specialty: extSpecialty.trim(),
          notes: extNotes.trim(),
          active: extActive,
        });
        setNotice(`Updated external garage "${res.garage.name}".`);
      } else {
        const res = await api.createExternalGarage({
          name: extName.trim(),
          location: extLocation.trim(),
          address: extAddress.trim(),
          contact_person: extContactPerson.trim(),
          contact_number: extContactNumber.trim(),
          specialty: extSpecialty.trim(),
          notes: extNotes.trim(),
        });
        setNotice(`Added "${res.garage.name}" to External Garages Directory.`);
      }
      setShowExtGarageModal(false);
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save external garage.');
    } finally {
      setSavingExtGarage(false);
    }
  };

  const openPartsRequestModal = () => {
    const firstVeh = activeVehicles[0];
    setPartsRequestDate(getHarareTodayIso());
    setPartsVehicleMode(firstVeh ? 'existing' : 'new');
    setPartsVehicleId(firstVeh ? String(firstVeh.id) : '');
    setNewVehReg('');
    setNewVehType(VEHICLE_TYPES[0]);
    setNewVehMakeModel('');
    setNewVehCondition('Needs Little Attention');
    setNewVehMileage('0');
    setPartsIsFullKit(false);
    setPartsRequiredText('');
    setPartsDateRequired(getHarareTodayIso());
    setPartsEstAmount('');
    setPartsQuotationFile(null);
    setPartsQuotationFilename('');
    setError(null);
    setShowPartsModal(true);
  };

  const handleSubmitPartsRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingParts(true);
    setError(null);
    try {
      const payload =
        partsVehicleMode === 'new'
          ? {
              request_date: partsRequestDate,
              new_vehicle: {
                reg_number: newVehReg.trim(),
                vehicle_type: newVehType,
                make_model: newVehMakeModel.trim(),
                condition: newVehCondition,
                last_known_mileage: Number(newVehMileage),
              },
              parts_required: partsRequiredText.trim(),
              is_full_service_kit: partsIsFullKit,
              date_required: partsDateRequired,
              estimated_amount: Number(partsEstAmount),
              quotation_file: partsQuotationFile,
              quotation_filename: partsQuotationFilename.trim() || null,
            }
          : {
              request_date: partsRequestDate,
              vehicle_id: Number(partsVehicleId),
              parts_required: partsRequiredText.trim(),
              is_full_service_kit: partsIsFullKit,
              date_required: partsDateRequired,
              estimated_amount: Number(partsEstAmount),
              quotation_file: partsQuotationFile,
              quotation_filename: partsQuotationFilename.trim() || null,
            };

      const res = await api.createPartsRequest(payload);
      setShowPartsModal(false);
      setNotice(
        `Submitted parts purchase request for ${res.request.reg_number} ($${res.request.estimated_amount.toFixed(2)}). Waiting for Admin Authorization.`
      );
      await loadData();
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : 'Could not submit parts & service kit request.'
      );
    } finally {
      setSavingParts(false);
    }
  };

  const openCreateInventoryModal = (prefillReq?: PartsPurchaseRequest) => {
    setEditingInventory(null);
    if (prefillReq) {
      setInvPartName(prefillReq.parts_required);
      setInvPartNumber('');
      setInvCategory('VEHICLE_SPECIFIC');
      setInvVehicleId(String(prefillReq.vehicle_id));
      setInvQty('1');
      setInvUnit(prefillReq.is_full_service_kit ? 'kit' : 'pcs');
      setInvUnitCost(String(prefillReq.estimated_amount));
      setInvSupplier('');
      setInvSourceRequestId(prefillReq.id);
      setInvNotes(`From parts request #${prefillReq.id} (${prefillReq.reg_number})`);
    } else {
      setInvPartName('');
      setInvPartNumber('');
      setInvCategory('ORDINARY_STOCK');
      setInvVehicleId('');
      setInvQty('1');
      setInvUnit('pcs');
      setInvUnitCost('');
      setInvSupplier('');
      setInvSourceRequestId(null);
      setInvNotes('');
    }
    setError(null);
    setShowInventoryModal(true);
  };

  const openEditInventoryModal = (item: PartsInventoryItem) => {
    setEditingInventory(item);
    setInvPartName(item.part_name);
    setInvPartNumber(item.part_number);
    setInvCategory(item.category);
    setInvVehicleId(item.vehicle_id ? String(item.vehicle_id) : '');
    setInvQty(String(item.quantity_on_hand));
    setInvUnit(item.unit || 'pcs');
    setInvUnitCost(item.unit_cost !== null ? String(item.unit_cost) : '');
    setInvSupplier(item.supplier);
    setInvSourceRequestId(item.source_request_id);
    setInvNotes(item.notes);
    setError(null);
    setShowInventoryModal(true);
  };

  const handleSaveInventory = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingInventory(true);
    setError(null);
    try {
      const payload = {
        part_name: invPartName.trim(),
        part_number: invPartNumber.trim(),
        category: invCategory,
        vehicle_id: invCategory === 'VEHICLE_SPECIFIC' && invVehicleId ? Number(invVehicleId) : null,
        quantity_on_hand: Number(invQty),
        unit: invUnit.trim() || 'pcs',
        unit_cost: invUnitCost.trim() === '' ? null : Number(invUnitCost),
        supplier: invSupplier.trim(),
        source_request_id: invSourceRequestId,
        notes: invNotes.trim(),
      };
      if (editingInventory) {
        const res = await api.updatePartsInventoryItem(editingInventory.id, payload);
        setNotice(`Updated stock part "${res.item.part_name}".`);
      } else {
        const res = await api.createPartsInventoryItem(payload);
        setNotice(`Added "${res.item.part_name}" to Parts Inventory.`);
      }
      setShowInventoryModal(false);
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save inventory item.');
    } finally {
      setSavingInventory(false);
    }
  };

  const handleAdjustStockQty = async (item: PartsInventoryItem, delta: number) => {
    const nextQty = Math.max(0, item.quantity_on_hand + delta);
    setError(null);
    try {
      await api.updatePartsInventoryItem(item.id, { quantity_on_hand: nextQty });
      setNotice(`Updated stock for "${item.part_name}" to ${nextQty} ${item.unit}.`);
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not update stock quantity.');
    }
  };

  const openTrackingModal = (prefillStock?: PartsInventoryItem) => {
    const targetVeh =
      (prefillStock?.vehicle_id
        ? vehicles.find((v) => v.id === prefillStock.vehicle_id)
        : undefined) ?? activeVehicles[0];
    setTrackVehicleId(targetVeh ? String(targetVeh.id) : '');
    setTrackInventoryPartId(prefillStock ? String(prefillStock.id) : '');
    setTrackPartName(prefillStock ? prefillStock.part_name : '');
    setTrackInstalledDate(getHarareTodayIso());
    setTrackInstalledOdo(targetVeh ? String(targetVeh.last_known_mileage) : '0');
    setTrackIntervalKm('10000');
    setTrackDeductStock(Boolean(prefillStock && prefillStock.quantity_on_hand > 0));
    setTrackNotes('');
    setError(null);
    setShowTrackingModal(true);
  };

  const handleCreateTracking = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingTracking(true);
    setError(null);
    try {
      const res = await api.createVehiclePartTracking({
        vehicle_id: Number(trackVehicleId),
        part_id: trackInventoryPartId ? Number(trackInventoryPartId) : null,
        part_name: trackPartName.trim(),
        installed_date: trackInstalledDate,
        installed_odometer_km: Number(trackInstalledOdo),
        service_interval_km: Number(trackIntervalKm),
        notes: trackNotes.trim(),
        deduct_stock: trackDeductStock,
      });
      setShowTrackingModal(false);
      setNotice(
        `Tracking "${res.tracking.part_name}" on ${res.tracking.reg_number} — replacement due at ${res.tracking.due_odometer_km.toLocaleString()} km.`
      );
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not log part tracking entry.');
    } finally {
      setSavingTracking(false);
    }
  };

  const openReplacePartModal = (item: VehiclePartTrackingItem) => {
    setReplacingPart(item);
    setReplaceOdoInput(String(item.current_mileage_km));
    setReplaceNotesInput('');
    setError(null);
  };

  const handleConfirmReplacePart = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!replacingPart) return;
    setSavingReplace(true);
    setError(null);
    try {
      const res = await api.markVehiclePartReplaced(replacingPart.id, {
        replaced_odometer_km: Number(replaceOdoInput),
        notes: replaceNotesInput.trim(),
      });
      setReplacingPart(null);
      setNotice(
        `Marked "${res.tracking.part_name}" on ${res.tracking.reg_number} as Replaced at ${Number(replaceOdoInput).toLocaleString()} km.`
      );
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not mark part replaced.');
    } finally {
      setSavingReplace(false);
    }
  };

  const handleSubmitDecision = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!decisionTarget) return;
    setSavingDecision(true);
    setError(null);
    try {
      if (decisionTarget.kind === 'garage') {
        const res = await api.decideGarageVisit(decisionTarget.visit.id, {
          decision: decisionTarget.decision,
          approval_notes: decisionNotes.trim(),
        });
        setNotice(
          `Garage visit for ${res.visit.reg_number} marked ${res.visit.approval_status}.`
        );
      } else {
        const res = await api.decidePartsRequest(decisionTarget.req.id, {
          decision: decisionTarget.decision,
          admin_notes: decisionNotes.trim(),
        });
        setNotice(
          `Parts request for ${res.request.reg_number} ${res.request.status.toLowerCase()}.`
        );
      }
      setDecisionTarget(null);
      setDecisionNotes('');
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not record Admin decision.');
    } finally {
      setSavingDecision(false);
    }
  };

  const handleMarkPurchased = async (req: PartsPurchaseRequest) => {
    setError(null);
    try {
      const res = await api.markPartsRequestPurchased(req.id);
      setNotice(`Marked parts request for ${res.request.reg_number} as Purchased.`);
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not mark request as Purchased.');
    }
  };

  const handleViewQuotation = async (req: PartsPurchaseRequest) => {
    setLoadingQuotationId(req.id);
    setError(null);
    try {
      const res = await api.getPartsRequestQuotation(req.id);
      setQuotationPreview({
        title: `Quotation · ${req.reg_number} (${req.parts_required})`,
        file: res.quotation_file,
        filename: res.quotation_filename,
      });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load quotation file.');
    } finally {
      setLoadingQuotationId(null);
    }
  };

  const summary = useMemo(() => {
    const serverSummary = overview?.summary;
    const serviceDues = overview?.serviceDues ?? [];
    const logs = overview?.maintenanceLogs ?? [];
    const visits = overview?.garageVisits ?? [];
    const parts = overview?.partsRequests ?? [];
    const tracking = overview?.partsTracking ?? [];

    const serviceOverdueCount =
      serverSummary?.serviceOverdueCount ??
      serviceDues.filter((d) => d.service_due_status === 'OVERDUE').length;
    const serviceDueSoonCount =
      serverSummary?.serviceDueSoonCount ??
      serviceDues.filter((d) => d.service_due_status === 'DUE_SOON').length;
    const serviceDueSoonOrOverdueCount =
      serverSummary?.serviceDueSoonOrOverdueCount ?? serviceOverdueCount + serviceDueSoonCount;
    const groundedVehiclesCount =
      serverSummary?.groundedVehiclesCount ??
      serviceDues.filter((d) => d.condition === 'Grounded').length;

    const pendingGarageApprovals =
      serverSummary?.pendingGarageApprovals ??
      visits.filter((v) => v.approval_status === 'PENDING_APPROVAL').length;
    const approvedGarageCount =
      serverSummary?.approvedGarageCount ??
      visits.filter((v) => v.approval_status === 'APPROVED').length;
    const inGarageCount =
      serverSummary?.inGarageCount ??
      visits.filter((v) => v.approval_status === 'APPROVED' && v.visit_status === 'IN_GARAGE')
        .length;
    const completedGarageCount =
      serverSummary?.completedGarageCount ??
      visits.filter((v) => v.visit_status === 'COMPLETED').length;

    const pendingPartsAuthorizations =
      serverSummary?.pendingPartsAuthorizations ??
      parts.filter((p) => p.status === 'PENDING_ADMIN_AUTHORIZATION').length;
    const approvedPartsCount =
      serverSummary?.approvedPartsCount ?? parts.filter((p) => p.status === 'APPROVED').length;
    const purchasedPartsCount =
      serverSummary?.purchasedPartsCount ?? parts.filter((p) => p.status === 'PURCHASED').length;

    const partsTrackingOverdueCount =
      serverSummary?.partsTrackingOverdueCount ??
      tracking.filter((p) => p.status === 'ACTIVE' && p.due_state === 'OVERDUE').length;
    const partsTrackingDueCount =
      serverSummary?.partsTrackingDueCount ??
      tracking.filter(
        (p) => p.status === 'ACTIVE' && (p.due_state === 'OVERDUE' || p.due_state === 'DUE_SOON')
      ).length;

    const externalGaragesCount =
      serverSummary?.externalGaragesCount ?? (overview?.externalGarages?.length ?? 0);
    const ordinaryPartsStockCount =
      serverSummary?.ordinaryPartsStockCount ??
      (overview?.partsInventory?.filter((i) => i.category === 'ORDINARY_STOCK').length ?? 0);

    const totalLogs = serverSummary?.totalLogs ?? logs.length;
    const serviceLogsCount =
      serverSummary?.serviceLogsCount ?? logs.filter((l) => l.record_type === 'SERVICE').length;
    const mechanicalLogsCount =
      serverSummary?.mechanicalLogsCount ??
      logs.filter((l) => l.record_type === 'MECHANICAL').length;

    return {
      totalLogs,
      serviceLogsCount,
      mechanicalLogsCount,
      pendingGarageApprovals,
      approvedGarageCount,
      inGarageCount,
      completedGarageCount,
      externalGaragesCount,
      pendingPartsAuthorizations,
      approvedPartsCount,
      purchasedPartsCount,
      ordinaryPartsStockCount,
      partsTrackingOverdueCount,
      partsTrackingDueCount,
      serviceDueSoonOrOverdueCount,
      serviceOverdueCount,
      serviceDueSoonCount,
      groundedVehiclesCount,
    };
  }, [overview]);

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="page-heading-fluid font-bold text-blue-950">
            Fleet Maintenance Dashboard
          </h1>
          <p className="mt-1 text-base text-slate-600">
            Service dues, external garages directory, garage repair workflow, parts inventory, and live part mileage tracking.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {canMaintain && (
            <>
              <button
                type="button"
                onClick={openCreateLogModal}
                className="cyan-glow-outline inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-blue-200 bg-white px-4 text-sm font-semibold text-blue-900"
              >
                <Wrench className="h-4 w-4 text-cyan-600" aria-hidden="true" />
                <span>Log Service / Repair</span>
              </button>
              <button
                type="button"
                onClick={openCreateGarageModal}
                className="cyan-glow-outline inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-blue-200 bg-white px-4 text-sm font-semibold text-blue-900"
              >
                <Car className="h-4 w-4 text-blue-600" aria-hidden="true" />
                <span>Request Garage Visit</span>
              </button>
              <button
                type="button"
                onClick={() => openTrackingModal()}
                className="cyan-glow-outline inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-blue-200 bg-white px-4 text-sm font-semibold text-blue-900"
              >
                <TimerReset className="h-4 w-4 text-cyan-700" aria-hidden="true" />
                <span>Track Vehicle Part</span>
              </button>
              <button
                type="button"
                onClick={openPartsRequestModal}
                className="cyan-glow-btn inline-flex min-h-[44px] items-center gap-1.5 rounded-xl px-4 text-sm font-semibold"
              >
                <Package className="h-4 w-4" aria-hidden="true" />
                <span>Request Parts / Service Kit</span>
              </button>
            </>
          )}
        </div>
      </div>

      {!canMaintain && (
        <div
          role="note"
          className="flex items-start gap-3 rounded-2xl border border-blue-200 bg-blue-50/75 p-4 text-sm text-blue-950"
        >
          <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-blue-700" aria-hidden="true" />
          <div>
            <span className="font-semibold">Read-Only Maintenance View:</span> External garages, garage visits, parts inventory, parts tracking, and service due mileages are maintained by the Fleet Manager / Supervisor and authorized by the Administrator.
          </div>
        </div>
      )}

      {summary.partsTrackingOverdueCount > 0 && (
        <div
          role="alert"
          className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between rounded-2xl border border-red-300 bg-red-50/90 p-4 text-sm text-red-950"
        >
          <div className="flex items-start gap-3">
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-red-700" aria-hidden="true" />
            <div>
              <div className="font-bold">
                {summary.partsTrackingOverdueCount} Tracked Vehicle{' '}
                {summary.partsTrackingOverdueCount === 1 ? 'Part Has' : 'Parts Have'} Reached Replacement Mileage
              </div>
              <p className="text-xs sm:text-sm text-red-900 mt-0.5">
                Administrator alerts are sent automatically when a vehicle&apos;s mileage reaches the logged part change threshold. Review Vehicle Parts Tracking to replace due components.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setActiveTab('parts-tracking')}
            className="min-h-[40px] rounded-xl border border-red-300 bg-white px-4 text-xs font-bold text-red-800 hover:bg-red-100 shrink-0"
          >
            View Parts Tracking &rarr;
          </button>
        </div>
      )}

      {notice && (
        <div
          role="status"
          className="rounded-xl border border-cyan-300 bg-cyan-50 p-4 text-sm font-medium text-cyan-900"
        >
          {notice}
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm font-medium text-red-800"
        >
          {error}
        </div>
      )}

      {/* KPI Summary Grid */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <button
          type="button"
          onClick={() => setActiveTab('service-dues')}
          className={`text-left rounded-2xl border bg-white p-4 shadow-xs transition-all cyan-glow-card ${
            activeTab === 'service-dues' ? 'border-cyan-400 ring-1 ring-cyan-300' : 'border-blue-200/80'
          }`}
        >
          <div className="text-xs font-medium text-slate-500">Service Due / Overdue</div>
          <div
            className={`mt-1 font-mono text-2xl font-bold tabular-nums ${
              summary.serviceOverdueCount > 0
                ? 'text-red-700'
                : summary.serviceDueSoonOrOverdueCount > 0
                  ? 'text-amber-700'
                  : 'text-blue-950'
            }`}
          >
            {summary.serviceDueSoonOrOverdueCount}
          </div>
          <div className="mt-1 text-[11px] font-medium text-slate-500">
            {summary.serviceOverdueCount} overdue · {summary.serviceDueSoonCount} due soon
          </div>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('vehicles-in-garages')}
          className={`text-left rounded-2xl border bg-white p-4 shadow-xs transition-all cyan-glow-card ${
            activeTab === 'vehicles-in-garages'
              ? 'border-cyan-400 ring-1 ring-cyan-300'
              : 'border-blue-200/80'
          }`}
        >
          <div className="text-xs font-medium text-slate-500">Vehicles in Garage</div>
          <div className="mt-1 font-mono text-2xl font-bold tabular-nums text-cyan-700">
            {summary.inGarageCount}
          </div>
          <div className="mt-1 text-[11px] font-medium text-slate-500">
            {summary.externalGaragesCount} external garages listed
          </div>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('garage')}
          className={`text-left rounded-2xl border bg-white p-4 shadow-xs transition-all cyan-glow-card ${
            activeTab === 'garage' ? 'border-cyan-400 ring-1 ring-cyan-300' : 'border-blue-200/80'
          }`}
        >
          <div className="text-xs font-medium text-slate-500">Garage Pending Admin</div>
          <div
            className={`mt-1 font-mono text-2xl font-bold tabular-nums ${
              summary.pendingGarageApprovals > 0 ? 'text-amber-700' : 'text-blue-950'
            }`}
          >
            {summary.pendingGarageApprovals}
          </div>
          <div className="mt-1 text-[11px] font-medium text-slate-500">
            {summary.approvedGarageCount} approved · {summary.completedGarageCount} back
          </div>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('parts')}
          className={`text-left rounded-2xl border bg-white p-4 shadow-xs transition-all cyan-glow-card ${
            activeTab === 'parts' ? 'border-cyan-400 ring-1 ring-cyan-300' : 'border-blue-200/80'
          }`}
        >
          <div className="text-xs font-medium text-slate-500">Parts Pending Admin</div>
          <div
            className={`mt-1 font-mono text-2xl font-bold tabular-nums ${
              summary.pendingPartsAuthorizations > 0 ? 'text-amber-700' : 'text-blue-950'
            }`}
          >
            {summary.pendingPartsAuthorizations}
          </div>
          <div className="mt-1 text-[11px] font-medium text-slate-500">
            {summary.approvedPartsCount} ready · {summary.purchasedPartsCount} purchased
          </div>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('parts-inventory')}
          className={`text-left rounded-2xl border bg-white p-4 shadow-xs transition-all cyan-glow-card ${
            activeTab === 'parts-inventory'
              ? 'border-cyan-400 ring-1 ring-cyan-300'
              : 'border-blue-200/80'
          }`}
        >
          <div className="text-xs font-medium text-slate-500">Parts Inventory</div>
          <div className="mt-1 font-mono text-2xl font-bold tabular-nums text-blue-950">
            {overview?.partsInventory?.length ?? 0}
          </div>
          <div className="mt-1 text-[11px] font-medium text-slate-500">
            {summary.ordinaryPartsStockCount} stock · {overview?.partsRequests?.length ?? 0} requested
          </div>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('parts-tracking')}
          className={`text-left rounded-2xl border bg-white p-4 shadow-xs transition-all cyan-glow-card ${
            activeTab === 'parts-tracking'
              ? 'border-cyan-400 ring-1 ring-cyan-300'
              : 'border-blue-200/80'
          }`}
        >
          <div className="text-xs font-medium text-slate-500">Parts Mileage Alerts</div>
          <div
            className={`mt-1 font-mono text-2xl font-bold tabular-nums ${
              summary.partsTrackingOverdueCount > 0
                ? 'text-red-700'
                : summary.partsTrackingDueCount > 0
                  ? 'text-amber-700'
                  : 'text-blue-950'
            }`}
          >
            {summary.partsTrackingDueCount}
          </div>
          <div className="mt-1 text-[11px] font-medium text-slate-500">
            {summary.partsTrackingOverdueCount} overdue · {overview?.partsTracking?.length ?? 0} tracked
          </div>
        </button>
      </div>

      {/* Filter & Sub-tab Controls */}
      <div className="flex flex-col gap-3 rounded-2xl border border-blue-200/80 bg-white p-4 shadow-xs lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-wrap gap-2">
          {(
            [
              { id: 'service-dues', label: 'Next Service Dues (km)', icon: Gauge },
              {
                id: 'vehicles-in-garages',
                label: `Vehicles in Garages (${overview?.vehiclesInGarages?.length ?? 0})`,
                icon: Car,
              },
              {
                id: 'external-garages',
                label: `External Garages (${overview?.externalGarages?.length ?? 0})`,
                icon: Building2,
              },
              {
                id: 'garage',
                label: `Garage Visits (${overview?.garageVisits?.length ?? 0})`,
                icon: Wrench,
              },
              {
                id: 'parts',
                label: `Parts Requests (${overview?.partsRequests?.length ?? 0})`,
                icon: Package,
              },
              {
                id: 'parts-inventory',
                label: 'Parts Inventory',
                icon: ClipboardCheck,
              },
              {
                id: 'parts-tracking',
                label: 'Vehicle Parts Tracking',
                icon: TimerReset,
              },
              { id: 'history', label: 'Service History', icon: FileText },
            ] as const
          ).map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border px-3 text-xs sm:text-sm font-semibold transition-all ${
                  active
                    ? 'cyan-glow-active'
                    : 'cyan-glow-outline border-blue-200 bg-white text-blue-900'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <label htmlFor="maint-veh-filter" className="text-xs font-semibold text-slate-500">
            Vehicle:
          </label>
          <select
            id="maint-veh-filter"
            value={vehicleFilter}
            onChange={(e) => setVehicleFilter(e.target.value)}
            className="cyan-glow-input min-h-[40px] rounded-xl border border-blue-200 bg-white px-3 text-sm text-blue-950"
          >
            <option value="">All Vehicles</option>
            {vehicles.map((v) => (
              <option key={v.id} value={String(v.id)}>
                {v.reg_number} · {v.make_model}
              </option>
            ))}
          </select>
        </div>
      </div>

      {loading ? (
        <div className="rounded-2xl border border-blue-200/80 bg-white p-6 text-base text-slate-500">
          Loading maintenance records...
        </div>
      ) : (
        <>
          {/* TAB 1: NEXT SERVICE DUES (KM) */}
          {activeTab === 'service-dues' && (
            <div className="overflow-hidden rounded-2xl border border-blue-200/80 bg-white shadow-xs">
              <div className="border-b border-blue-100 bg-blue-50/40 px-5 py-3.5">
                <h2 className="text-base font-bold text-blue-950">
                  Next Service Dues &amp; Fleet Condition ({overview?.serviceDues.length ?? 0})
                </h2>
              </div>

              {(overview?.serviceDues.length ?? 0) === 0 ? (
                <div className="p-6 text-sm text-slate-600">No vehicles match this filter.</div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-sm">
                    <thead>
                      <tr className="border-b border-blue-100 bg-blue-50/60 text-xs font-semibold text-blue-900">
                        <th className="py-3 px-4">Vehicle</th>
                        <th className="py-3 px-4">Condition</th>
                        <th className="py-3 px-4 text-right">Current Odometer</th>
                        <th className="py-3 px-4 text-right">Next Service Due</th>
                        <th className="py-3 px-4 text-right">Remaining (km)</th>
                        <th className="py-3 px-4">Status</th>
                        {canMaintain && <th className="py-3 px-4 text-right">Action</th>}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-blue-100">
                      {(overview?.serviceDues ?? []).map((s) => (
                        <tr key={s.vehicle_id} className="hover:bg-cyan-50/35">
                          <td className="py-3 px-4">
                            <button
                              type="button"
                              onClick={() => onOpenVehicle?.(s.vehicle_id)}
                              className="text-left group"
                            >
                              <div className="font-mono font-bold text-blue-950 group-hover:text-cyan-700">
                                {s.reg_number}
                                {!s.active && (
                                  <span className="ml-2 text-xs font-sans text-red-700">
                                    (Disabled)
                                  </span>
                                )}
                              </div>
                              <div className="text-xs text-slate-600">
                                {s.make_model} · {s.vehicle_type}
                              </div>
                            </button>
                          </td>
                          <td className="py-3 px-4 font-medium text-blue-900">
                            <span
                              className={
                                s.condition === 'Grounded' || s.condition === 'Accident'
                                  ? 'font-semibold text-red-700'
                                  : ''
                              }
                            >
                              {s.condition}
                            </span>
                          </td>
                          <td className="py-3 px-4 text-right font-mono tabular-nums text-blue-950">
                            {s.last_known_mileage.toLocaleString()} km
                          </td>
                          <td className="py-3 px-4 text-right font-mono tabular-nums text-blue-950">
                            {s.next_service_due_km !== null
                              ? `${s.next_service_due_km.toLocaleString()} km`
                              : '—'}
                          </td>
                          <td
                            className={`py-3 px-4 text-right font-mono tabular-nums font-semibold ${
                              s.service_due_status === 'OVERDUE'
                                ? 'text-red-700'
                                : s.service_due_status === 'DUE_SOON'
                                  ? 'text-amber-700'
                                  : 'text-slate-700'
                            }`}
                          >
                            {s.remaining_km !== null ? `${s.remaining_km.toLocaleString()} km` : '—'}
                          </td>
                          <td className="py-3 px-4">
                            <ServiceDueBadge status={s.service_due_status} />
                          </td>
                          {canMaintain && (
                            <td className="py-2 px-4 text-right">
                              <button
                                type="button"
                                onClick={() => handleOpenDueEdit(s)}
                                className="cyan-glow-outline min-h-[38px] rounded-lg border border-blue-200 bg-white px-3 text-xs font-semibold text-blue-900"
                              >
                                Set Due km
                              </button>
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* TAB 2: VEHICLES CURRENTLY IN GARAGES */}
          {activeTab === 'vehicles-in-garages' && (
            <div className="overflow-hidden rounded-2xl border border-blue-200/80 bg-white shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-blue-100 bg-blue-50/40 px-5 py-3.5">
                <div>
                  <h2 className="text-base font-bold text-blue-950">
                    Vehicles Currently in Garages ({overview?.vehiclesInGarages?.length ?? 0})
                  </h2>
                  <p className="text-xs text-slate-600 mt-0.5">
                    Active approved garage repairs showing the assigned garage, contact person, and type of maintenance being performed.
                  </p>
                </div>
                {canMaintain && (
                  <button
                    type="button"
                    onClick={openCreateGarageModal}
                    className="cyan-glow-btn inline-flex min-h-[38px] items-center gap-1.5 rounded-xl px-3.5 text-xs font-semibold"
                  >
                    <Plus className="h-4 w-4" aria-hidden="true" />
                    <span>Request Garage Visit</span>
                  </button>
                )}
              </div>

              {(overview?.vehiclesInGarages?.length ?? 0) === 0 ? (
                <div className="p-6 text-sm text-slate-600">
                  No vehicles are currently checked into an external garage. Once a garage visit is Approved by Admin and moved to &quot;Garage Service in Progress&quot;, it appears here.
                </div>
              ) : (
                <div className="divide-y divide-blue-100">
                  {(overview?.vehiclesInGarages ?? []).map((visit) => (
                    <div
                      key={visit.id}
                      className="p-4 sm:px-5 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between"
                    >
                      <div className="space-y-1.5 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => onOpenVehicle?.(visit.vehicle_id)}
                            className="font-mono font-bold text-blue-950 hover:text-cyan-700"
                          >
                            {visit.reg_number}
                          </button>
                          <span className="text-sm text-slate-600">{visit.make_model}</span>
                          <span className="rounded-md border border-cyan-300 bg-cyan-50 px-2 py-0.5 text-xs font-semibold text-blue-950">
                            Garage Service in Progress
                          </span>
                        </div>
                        <div className="text-sm font-semibold text-blue-950">
                          Maintenance Type: {visit.reason}
                        </div>
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-600">
                          <span className="inline-flex items-center gap-1 font-semibold text-blue-900">
                            <Building2 className="h-3.5 w-3.5 text-cyan-600" aria-hidden="true" />
                            <span>{visit.garage_name || visit.workshop_name}</span>
                          </span>
                          {visit.garage_location && (
                            <span className="inline-flex items-center gap-1">
                              <MapPin className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                              <span>{visit.garage_location}</span>
                            </span>
                          )}
                          {visit.garage_contact_person && (
                            <span className="inline-flex items-center gap-1">
                              <User className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                              <span>{visit.garage_contact_person}</span>
                            </span>
                          )}
                          {visit.garage_contact_number && (
                            <span className="inline-flex items-center gap-1 font-mono">
                              <Phone className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                              <span>{visit.garage_contact_number}</span>
                            </span>
                          )}
                        </div>
                        <div className="text-xs font-mono tabular-nums text-slate-500 flex flex-wrap gap-x-3 gap-y-1">
                          <span>Visit Date: {visit.visit_date}</span>
                          <span>Odometer: {visit.odometer_km.toLocaleString()} km</span>
                          {visit.estimated_cost !== null && (
                            <span>Est. Cost: ${visit.estimated_cost.toFixed(2)}</span>
                          )}
                        </div>
                      </div>

                      {canMaintain && (
                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() => {
                              setUpdatingVisit(visit);
                              setVisitStatusInput('COMPLETED');
                              setVisitActualCost(
                                visit.actual_cost !== null ? String(visit.actual_cost) : ''
                              );
                              setVisitNotesInput(visit.notes);
                            }}
                            className="cyan-glow-btn inline-flex min-h-[38px] items-center gap-1.5 rounded-lg px-3 text-xs font-semibold"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Done &amp; Back to Office</span>
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* TAB 3: EXTERNAL GARAGES DIRECTORY */}
          {activeTab === 'external-garages' && (
            <div className="overflow-hidden rounded-2xl border border-blue-200/80 bg-white shadow-xs">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between border-b border-blue-100 bg-blue-50/40 px-5 py-3.5">
                <div>
                  <h2 className="text-base font-bold text-blue-950">
                    External Garages Directory ({filteredExternalGarages.length})
                  </h2>
                  <p className="text-xs text-slate-600 mt-0.5">
                    Approved service workshops, addresses, contact persons, phone numbers, and locations linked to Garage Visit requests.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative">
                    <Search
                      className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
                      aria-hidden="true"
                    />
                    <input
                      type="search"
                      value={garageSearch}
                      onChange={(e) => setGarageSearch(e.target.value)}
                      placeholder="Search garages..."
                      className="cyan-glow-input min-h-[38px] rounded-xl border border-blue-200 bg-white pl-9 pr-3 text-xs text-blue-950"
                    />
                  </div>
                  {canMaintain && (
                    <button
                      type="button"
                      onClick={openCreateExtGarageModal}
                      className="cyan-glow-btn inline-flex min-h-[38px] items-center gap-1.5 rounded-xl px-3.5 text-xs font-semibold"
                    >
                      <Plus className="h-4 w-4" aria-hidden="true" />
                      <span>Add External Garage</span>
                    </button>
                  )}
                </div>
              </div>

              {filteredExternalGarages.length === 0 ? (
                <div className="p-6 text-sm text-slate-600">
                  {externalGarages.length === 0
                    ? 'No external garages recorded yet. Add your company garages here or directly when requesting a garage visit.'
                    : 'No external garages match your search.'}
                </div>
              ) : (
                <div className="divide-y divide-blue-100">
                  {filteredExternalGarages.map((g) => (
                    <div
                      key={g.id}
                      className="p-4 sm:px-5 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between"
                    >
                      <div className="space-y-1.5 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-base text-blue-950">{g.name}</span>
                          {g.specialty && (
                            <span className="rounded border border-cyan-200 bg-cyan-50 px-2 py-0.5 text-[11px] font-semibold text-blue-950">
                              {g.specialty}
                            </span>
                          )}
                          {!g.active && (
                            <span className="rounded border border-slate-300 bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-600">
                              Inactive
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600">
                          {g.location && (
                            <span className="inline-flex items-center gap-1">
                              <MapPin className="h-3.5 w-3.5 text-cyan-600" aria-hidden="true" />
                              <span>{g.location}</span>
                            </span>
                          )}
                          {g.address && <span>Address: {g.address}</span>}
                        </div>
                        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-700">
                          {g.contact_person && (
                            <span className="inline-flex items-center gap-1">
                              <User className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                              <span>Contact: {g.contact_person}</span>
                            </span>
                          )}
                          {g.contact_number && (
                            <span className="inline-flex items-center gap-1 font-mono">
                              <Phone className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                              <span>{g.contact_number}</span>
                            </span>
                          )}
                        </div>
                        {g.notes && <p className="text-xs text-slate-500">{g.notes}</p>}
                      </div>

                      {canMaintain && (
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() => openEditExtGarageModal(g)}
                            className="cyan-glow-outline inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-blue-200 bg-white px-3 text-xs font-semibold text-blue-900"
                          >
                            <Edit3 className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Edit</span>
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* TAB 4: GARAGE VISITS & WORKFLOW STAGES */}
          {activeTab === 'garage' && (
            <div className="overflow-hidden rounded-2xl border border-blue-200/80 bg-white shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-blue-100 bg-blue-50/40 px-5 py-3.5">
                <h2 className="text-base font-bold text-blue-950">
                  Garage Visits &amp; Workflow Stages ({overview?.garageVisits.length ?? 0})
                </h2>
                {canMaintain && (
                  <button
                    type="button"
                    onClick={openCreateGarageModal}
                    className="cyan-glow-btn inline-flex min-h-[38px] items-center gap-1.5 rounded-xl px-3.5 text-xs font-semibold"
                  >
                    <Plus className="h-4 w-4" aria-hidden="true" />
                    <span>Request Garage Visit</span>
                  </button>
                )}
              </div>

              {(overview?.garageVisits.length ?? 0) === 0 ? (
                <div className="p-6 text-sm text-slate-600">No garage visits recorded yet.</div>
              ) : (
                <div className="divide-y divide-blue-100">
                  {(overview?.garageVisits ?? []).map((visit) => {
                    const stage = deriveStageClient(visit);
                    return (
                      <div
                        key={visit.id}
                        className="p-4 sm:px-5 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between"
                      >
                        <div className="space-y-1.5 min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              onClick={() => onOpenVehicle?.(visit.vehicle_id)}
                              className="font-mono font-bold text-blue-950 hover:text-cyan-700"
                            >
                              {visit.reg_number}
                            </button>
                            <span className="text-sm text-slate-600">{visit.make_model}</span>
                            <ApprovalStatusBadge status={visit.approval_status} />
                          </div>
                          <div className="text-sm font-semibold text-blue-950">
                            {visit.garage_name || visit.workshop_name} — {visit.reason}
                          </div>
                          {(visit.garage_location || visit.garage_contact_number) && (
                            <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-slate-600">
                              {visit.garage_location && <span>Location: {visit.garage_location}</span>}
                              {visit.garage_contact_person && (
                                <span>Contact: {visit.garage_contact_person}</span>
                              )}
                              {visit.garage_contact_number && (
                                <span className="font-mono">{visit.garage_contact_number}</span>
                              )}
                            </div>
                          )}
                          <div className="text-xs font-mono tabular-nums text-slate-600 flex flex-wrap gap-x-3 gap-y-1">
                            <span>Date: {visit.visit_date}</span>
                            <span>Odometer: {visit.odometer_km.toLocaleString()} km</span>
                            {visit.estimated_cost !== null && (
                              <span>Est: ${visit.estimated_cost.toFixed(2)}</span>
                            )}
                            {visit.actual_cost !== null && (
                              <span>Actual: ${visit.actual_cost.toFixed(2)}</span>
                            )}
                          </div>
                          <GarageStageStepper stage={stage} />
                          {visit.notes && <p className="text-xs text-slate-600">{visit.notes}</p>}
                          {visit.approval_notes && (
                            <p className="text-xs font-medium text-blue-900">
                              Admin note: {visit.approval_notes}
                            </p>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          {isAdmin && visit.approval_status === 'PENDING_APPROVAL' && (
                            <>
                              <button
                                type="button"
                                onClick={() => {
                                  setDecisionTarget({ kind: 'garage', visit, decision: 'APPROVED' });
                                  setDecisionNotes('');
                                }}
                                className="cyan-glow-btn min-h-[38px] rounded-lg px-3 text-xs font-semibold"
                              >
                                Approve
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setDecisionTarget({ kind: 'garage', visit, decision: 'REJECTED' });
                                  setDecisionNotes('');
                                }}
                                className="min-h-[38px] rounded-lg border border-red-300 bg-white px-3 text-xs font-semibold text-red-700 hover:bg-red-50"
                              >
                                Reject
                              </button>
                            </>
                          )}

                          {canMaintain &&
                            visit.approval_status === 'APPROVED' &&
                            visit.visit_status === 'SCHEDULED' && (
                              <button
                                type="button"
                                onClick={() => void handleQuickVisitTransition(visit, 'IN_GARAGE')}
                                className="cyan-glow-btn min-h-[38px] rounded-lg px-3 text-xs font-semibold"
                              >
                                Start Garage Service
                              </button>
                            )}

                          {canMaintain &&
                            visit.approval_status === 'APPROVED' &&
                            visit.visit_status === 'IN_GARAGE' && (
                              <button
                                type="button"
                                onClick={() => {
                                  setUpdatingVisit(visit);
                                  setVisitStatusInput('COMPLETED');
                                  setVisitActualCost(
                                    visit.actual_cost !== null ? String(visit.actual_cost) : ''
                                  );
                                  setVisitNotesInput(visit.notes);
                                }}
                                className="cyan-glow-btn min-h-[38px] rounded-lg px-3 text-xs font-semibold"
                              >
                                Done &amp; Back to Office
                              </button>
                            )}

                          {canMaintain && visit.approval_status === 'APPROVED' && (
                            <button
                              type="button"
                              onClick={() => {
                                setUpdatingVisit(visit);
                                setVisitStatusInput(
                                  visit.visit_status === 'SCHEDULED' ? 'IN_GARAGE' : 'COMPLETED'
                                );
                                setVisitActualCost(
                                  visit.actual_cost !== null ? String(visit.actual_cost) : ''
                                );
                                setVisitNotesInput(visit.notes);
                              }}
                              className="cyan-glow-outline min-h-[38px] rounded-lg border border-blue-200 bg-white px-3 text-xs font-semibold text-blue-900"
                            >
                              Update Stage
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* TAB 5: PARTS & SERVICE KITS PURCHASE REQUESTS */}
          {activeTab === 'parts' && (
            <div className="overflow-hidden rounded-2xl border border-blue-200/80 bg-white shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-blue-100 bg-blue-50/40 px-5 py-3.5">
                <h2 className="text-base font-bold text-blue-950">
                  Parts &amp; Service Kits Purchases ({overview?.partsRequests.length ?? 0})
                </h2>
                {canMaintain && (
                  <button
                    type="button"
                    onClick={openPartsRequestModal}
                    className="cyan-glow-btn inline-flex min-h-[38px] items-center gap-1.5 rounded-xl px-3.5 text-xs font-semibold"
                  >
                    <Plus className="h-4 w-4" aria-hidden="true" />
                    <span>New Purchase Request</span>
                  </button>
                )}
              </div>

              {(overview?.partsRequests.length ?? 0) === 0 ? (
                <div className="p-6 text-sm text-slate-600">
                  No parts or service kit purchase requests submitted yet.
                </div>
              ) : (
                <div className="divide-y divide-blue-100">
                  {(overview?.partsRequests ?? []).map((req) => (
                    <div
                      key={req.id}
                      className="p-4 sm:px-5 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between"
                    >
                      <div className="space-y-1.5 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono font-bold text-blue-950">
                            {req.reg_number}
                          </span>
                          <span className="text-sm text-slate-600">{req.make_model}</span>
                          {req.is_full_service_kit && (
                            <span className="rounded bg-cyan-100 px-2 py-0.5 text-[11px] font-bold text-cyan-900">
                              Full Service Kit
                            </span>
                          )}
                          <ApprovalStatusBadge status={req.status} />
                        </div>

                        <div className="text-sm font-semibold text-blue-950">
                          {req.parts_required}
                        </div>

                        <div className="text-xs font-mono tabular-nums text-slate-600 flex flex-wrap gap-x-3 gap-y-1">
                          <span>Date: {req.request_date}</span>
                          <span>Required by: {req.date_required}</span>
                          <span className="font-semibold text-blue-950">
                            Est. Amount: ${req.estimated_amount.toFixed(2)}
                          </span>
                        </div>

                        <div className="text-xs text-slate-500 flex flex-wrap gap-x-3 gap-y-1">
                          {req.requested_by_name && (
                            <span>Requested by: {req.requested_by_name}</span>
                          )}
                          {req.authorized_by_name && (
                            <span>Authorized by: {req.authorized_by_name}</span>
                          )}
                          {req.admin_notes && (
                            <span className="font-medium text-blue-900">
                              Admin notes: {req.admin_notes}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        {req.has_quotation_file && (
                          <button
                            type="button"
                            disabled={loadingQuotationId === req.id}
                            onClick={() => void handleViewQuotation(req)}
                            className="cyan-glow-outline inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-blue-200 bg-white px-3 text-xs font-semibold text-blue-900"
                          >
                            <Eye className="h-3.5 w-3.5 text-cyan-600" aria-hidden="true" />
                            <span>
                              {loadingQuotationId === req.id ? 'Loading...' : 'View Quotation'}
                            </span>
                          </button>
                        )}

                        {isAdmin && req.status === 'PENDING_ADMIN_AUTHORIZATION' && (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                setDecisionTarget({ kind: 'parts', req, decision: 'APPROVED' });
                                setDecisionNotes('');
                              }}
                              className="cyan-glow-btn min-h-[38px] rounded-lg px-3 text-xs font-semibold"
                            >
                              Authorize
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setDecisionTarget({ kind: 'parts', req, decision: 'REJECTED' });
                                setDecisionNotes('');
                              }}
                              className="min-h-[38px] rounded-lg border border-red-300 bg-white px-3 text-xs font-semibold text-red-700 hover:bg-red-50"
                            >
                              Reject
                            </button>
                          </>
                        )}

                        {canMaintain && req.status === 'APPROVED' && (
                          <button
                            type="button"
                            onClick={() => void handleMarkPurchased(req)}
                            className="cyan-glow-outline inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-emerald-300 bg-emerald-50 px-3 text-xs font-semibold text-emerald-900"
                          >
                            <ClipboardCheck className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Mark Purchased</span>
                          </button>
                        )}

                        {canMaintain &&
                          (req.status === 'APPROVED' || req.status === 'PURCHASED') && (
                            <button
                              type="button"
                              onClick={() => openCreateInventoryModal(req)}
                              className="cyan-glow-outline inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-blue-200 bg-white px-3 text-xs font-semibold text-blue-900"
                            >
                              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>Add to Inventory</span>
                            </button>
                          )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* TAB 6: PARTS INVENTORY (ALL REQUESTED PARTS PER VEHICLE + ORDINARY STOCK INVENTORY) */}
          {activeTab === 'parts-inventory' && (
            <div className="space-y-6">
              {/* Stock Parts Inventory */}
              <div className="overflow-hidden rounded-2xl border border-blue-200/80 bg-white shadow-xs">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between border-b border-blue-100 bg-blue-50/40 px-5 py-3.5">
                  <div>
                    <h2 className="text-base font-bold text-blue-950">
                      Parts Stock Inventory ({filteredInventory.length})
                    </h2>
                    <p className="text-xs text-slate-600 mt-0.5">
                      General workshop consumables, service kits, and purchased parts stocked for fleet maintenance.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      aria-label="Filter inventory category"
                      value={inventoryFilter}
                      onChange={(e) =>
                        setInventoryFilter(e.target.value as 'ALL' | PartsInventoryCategory)
                      }
                      className="cyan-glow-input min-h-[38px] rounded-xl border border-blue-200 bg-white px-3 text-xs text-blue-950"
                    >
                      <option value="ALL">All Categories</option>
                      <option value="ORDINARY_STOCK">Ordinary Stock</option>
                      <option value="VEHICLE_SPECIFIC">Vehicle-Specific Stock</option>
                    </select>
                    {canMaintain && (
                      <button
                        type="button"
                        onClick={() => openCreateInventoryModal()}
                        className="cyan-glow-btn inline-flex min-h-[38px] items-center gap-1.5 rounded-xl px-3.5 text-xs font-semibold"
                      >
                        <Plus className="h-4 w-4" aria-hidden="true" />
                        <span>Add Stock Part</span>
                      </button>
                    )}
                  </div>
                </div>

                {filteredInventory.length === 0 ? (
                  <div className="p-6 text-sm text-slate-600">
                    No inventory items recorded in this category yet.
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse text-sm">
                      <thead>
                        <tr className="border-b border-blue-100 bg-blue-50/60 text-xs font-semibold text-blue-900">
                          <th className="py-3 px-4">Part / Item</th>
                          <th className="py-3 px-4">Category</th>
                          <th className="py-3 px-4">Vehicle / Supplier</th>
                          <th className="py-3 px-4 text-right">Qty on Hand</th>
                          <th className="py-3 px-4 text-right">Unit Cost</th>
                          {canMaintain && <th className="py-3 px-4 text-right">Actions</th>}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-blue-100">
                        {filteredInventory.map((item) => (
                          <tr key={item.id} className="hover:bg-cyan-50/35">
                            <td className="py-3 px-4">
                              <div className="font-semibold text-blue-950">{item.part_name}</div>
                              <div className="text-xs font-mono text-slate-500">
                                {item.part_number ? `#${item.part_number}` : 'No part code'}
                                {item.notes ? ` · ${item.notes}` : ''}
                              </div>
                            </td>
                            <td className="py-3 px-4">
                              <span
                                className={`rounded border px-2 py-0.5 text-[11px] font-semibold ${
                                  item.category === 'ORDINARY_STOCK'
                                    ? 'border-blue-200 bg-blue-50 text-blue-900'
                                    : 'border-cyan-200 bg-cyan-50 text-cyan-900'
                                }`}
                              >
                                {item.category === 'ORDINARY_STOCK'
                                  ? 'Ordinary Stock'
                                  : 'Vehicle-Specific'}
                              </span>
                            </td>
                            <td className="py-3 px-4 text-xs text-slate-600">
                              {item.reg_number ? (
                                <span className="font-mono font-semibold text-blue-950">
                                  {item.reg_number}
                                </span>
                              ) : (
                                <span>General Fleet</span>
                              )}
                              {item.supplier && <div>Supplier: {item.supplier}</div>}
                            </td>
                            <td className="py-3 px-4 text-right font-mono tabular-nums font-bold text-blue-950">
                              <span className={item.quantity_on_hand === 0 ? 'text-red-700' : ''}>
                                {item.quantity_on_hand} {item.unit}
                              </span>
                            </td>
                            <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-700">
                              {item.unit_cost !== null ? `$${item.unit_cost.toFixed(2)}` : '—'}
                            </td>
                            {canMaintain && (
                              <td className="py-2 px-4 text-right">
                                <div className="inline-flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    aria-label={`Decrease quantity for ${item.part_name}`}
                                    disabled={item.quantity_on_hand <= 0}
                                    onClick={() => void handleAdjustStockQty(item, -1)}
                                    className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-blue-200 bg-white text-blue-900 disabled:opacity-40"
                                  >
                                    <Minus className="h-3.5 w-3.5" aria-hidden="true" />
                                  </button>
                                  <button
                                    type="button"
                                    aria-label={`Increase quantity for ${item.part_name}`}
                                    onClick={() => void handleAdjustStockQty(item, 1)}
                                    className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-blue-200 bg-white text-blue-900"
                                  >
                                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => openTrackingModal(item)}
                                    className="cyan-glow-outline min-h-[32px] rounded-lg border border-cyan-300 bg-cyan-50/70 px-2.5 text-xs font-semibold text-blue-950"
                                  >
                                    Fit to Vehicle
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => openEditInventoryModal(item)}
                                    className="cyan-glow-outline min-h-[32px] rounded-lg border border-blue-200 bg-white px-2.5 text-xs font-semibold text-blue-900"
                                  >
                                    Edit
                                  </button>
                                </div>
                              </td>
                            )}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* All Requested Parts Per Vehicle */}
              <div className="overflow-hidden rounded-2xl border border-blue-200/80 bg-white shadow-xs">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-blue-100 bg-blue-50/40 px-5 py-3.5">
                  <div>
                    <h2 className="text-base font-bold text-blue-950">
                      Requested Parts &amp; Service Kits per Vehicle ({overview?.partsRequests?.length ?? 0})
                    </h2>
                    <p className="text-xs text-slate-600 mt-0.5">
                      Complete register of parts requested via the Parts &amp; Service Kits Purchase Request Form.
                    </p>
                  </div>
                </div>

                {(overview?.partsRequests?.length ?? 0) === 0 ? (
                  <div className="p-6 text-sm text-slate-600">
                    No parts purchase requests have been submitted yet.
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse text-sm">
                      <thead>
                        <tr className="border-b border-blue-100 bg-blue-50/60 text-xs font-semibold text-blue-900">
                          <th className="py-3 px-4">Vehicle</th>
                          <th className="py-3 px-4">Parts / Kit Requested</th>
                          <th className="py-3 px-4">Request Date</th>
                          <th className="py-3 px-4 text-right">Est. Amount</th>
                          <th className="py-3 px-4">Status</th>
                          {canMaintain && <th className="py-3 px-4 text-right">Stock</th>}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-blue-100">
                        {(overview?.partsRequests ?? []).map((req) => (
                          <tr key={req.id} className="hover:bg-cyan-50/35">
                            <td className="py-3 px-4">
                              <div className="font-mono font-bold text-blue-950">{req.reg_number}</div>
                              <div className="text-xs text-slate-600">{req.make_model}</div>
                            </td>
                            <td className="py-3 px-4">
                              <div className="font-medium text-blue-950">{req.parts_required}</div>
                              {req.is_full_service_kit && (
                                <span className="mt-1 inline-block rounded bg-cyan-100 px-2 py-0.5 text-[11px] font-bold text-cyan-900">
                                  Full Service Kit
                                </span>
                              )}
                            </td>
                            <td className="py-3 px-4 font-mono tabular-nums text-xs text-slate-600">
                              {req.request_date}
                            </td>
                            <td className="py-3 px-4 text-right font-mono tabular-nums font-semibold text-blue-950">
                              ${req.estimated_amount.toFixed(2)}
                            </td>
                            <td className="py-3 px-4">
                              <ApprovalStatusBadge status={req.status} />
                            </td>
                            {canMaintain && (
                              <td className="py-2 px-4 text-right">
                                <button
                                  type="button"
                                  onClick={() => openCreateInventoryModal(req)}
                                  className="cyan-glow-outline min-h-[34px] rounded-lg border border-blue-200 bg-white px-2.5 text-xs font-semibold text-blue-900"
                                >
                                  Stock Part
                                </button>
                              </td>
                            )}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB 7: VEHICLE PARTS TRACKING & AUTO MILEAGE COUNTDOWN */}
          {activeTab === 'parts-tracking' && (
            <div className="overflow-hidden rounded-2xl border border-blue-200/80 bg-white shadow-xs">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between border-b border-blue-100 bg-blue-50/40 px-5 py-3.5">
                <div>
                  <h2 className="text-base font-bold text-blue-950">
                    Vehicle Parts Tracking &amp; Mileage Countdown ({filteredTracking.length})
                  </h2>
                  <p className="text-xs text-slate-600 mt-0.5">
                    Log newly fitted parts and their replacement mileage interval (e.g. 10,000 km). The system tracks live odometer distance and automatically alerts Administrators when change is due.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    aria-label="Filter tracked parts status"
                    value={trackingFilter}
                    onChange={(e) => setTrackingFilter(e.target.value as 'ACTIVE' | 'ALL')}
                    className="cyan-glow-input min-h-[38px] rounded-xl border border-blue-200 bg-white px-3 text-xs text-blue-950"
                  >
                    <option value="ACTIVE">Active Tracked Parts</option>
                    <option value="ALL">Include Replaced History</option>
                  </select>
                  {canMaintain && (
                    <button
                      type="button"
                      onClick={() => openTrackingModal()}
                      className="cyan-glow-btn inline-flex min-h-[38px] items-center gap-1.5 rounded-xl px-3.5 text-xs font-semibold"
                    >
                      <Plus className="h-4 w-4" aria-hidden="true" />
                      <span>Log Part Fitted</span>
                    </button>
                  )}
                </div>
              </div>

              {filteredTracking.length === 0 ? (
                <div className="p-6 text-sm text-slate-600">
                  No fitted parts are currently tracked. Log any new part installed on a vehicle to start automatic mileage countdown and Admin due alerts.
                </div>
              ) : (
                <div className="divide-y divide-blue-100">
                  {filteredTracking.map((item) => {
                    const pct = Math.min(
                      100,
                      Math.max(
                        0,
                        item.service_interval_km > 0
                          ? Math.round((item.km_travelled / item.service_interval_km) * 100)
                          : 0
                      )
                    );
                    const overdueKm = Math.max(0, item.current_mileage_km - item.due_odometer_km);

                    return (
                      <div
                        key={item.id}
                        className="p-4 sm:px-5 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
                      >
                        <div className="space-y-2 flex-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              onClick={() => onOpenVehicle?.(item.vehicle_id)}
                              className="font-mono font-bold text-blue-950 hover:text-cyan-700"
                            >
                              {item.reg_number}
                            </button>
                            <span className="text-sm text-slate-600">{item.make_model}</span>
                            <span className="font-semibold text-blue-950">· {item.part_name}</span>
                            <PartDueBadge state={item.due_state} />
                          </div>

                          <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs font-mono tabular-nums text-slate-600 sm:flex sm:flex-wrap sm:items-center">
                            <span>Installed: {item.installed_date}</span>
                            <span>
                              Start Odo: {item.installed_odometer_km.toLocaleString()} km
                            </span>
                            <span>
                              Interval: {item.service_interval_km.toLocaleString()} km
                            </span>
                            <span className="font-semibold text-blue-950">
                              Due At: {item.due_odometer_km.toLocaleString()} km
                            </span>
                            <span>
                              Current Vehicle Odo: {item.current_mileage_km.toLocaleString()} km
                            </span>
                          </div>

                          {item.status === 'ACTIVE' ? (
                            <div className="max-w-xl space-y-1">
                              <div className="flex items-center justify-between text-xs font-mono tabular-nums">
                                <span className="text-slate-600">
                                  Travelled since fit:{' '}
                                  <strong className="text-blue-950">
                                    {item.km_travelled.toLocaleString()} km
                                  </strong>{' '}
                                  ({pct}%)
                                </span>
                                <span
                                  className={`font-bold ${
                                    item.due_state === 'OVERDUE'
                                      ? 'text-red-700'
                                      : item.due_state === 'DUE_SOON'
                                        ? 'text-amber-700'
                                        : 'text-emerald-700'
                                  }`}
                                >
                                  {item.due_state === 'OVERDUE'
                                    ? overdueKm > 0
                                      ? `Overdue by ${overdueKm.toLocaleString()} km`
                                      : 'Due Now (0 km left)'
                                    : `${item.remaining_km.toLocaleString()} km left`}
                                </span>
                              </div>
                              <div className="h-2 w-full overflow-hidden rounded-md bg-slate-100 border border-slate-200">
                                <div
                                  className={`h-full transition-all ${
                                    item.due_state === 'OVERDUE'
                                      ? 'bg-red-600'
                                      : item.due_state === 'DUE_SOON'
                                        ? 'bg-amber-500'
                                        : 'bg-cyan-600'
                                  }`}
                                  style={{ width: `${pct}%` }}
                                />
                              </div>
                            </div>
                          ) : (
                            <div className="text-xs font-mono tabular-nums text-slate-500">
                              Replaced on {formatHarareTime(item.replaced_at)} at{' '}
                              {(item.replaced_odometer_km ?? 0).toLocaleString()} km
                            </div>
                          )}

                          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-500">
                            {item.notified_due_at && (
                              <span className="font-semibold text-red-700">
                                Admin alerted on {formatHarareTime(item.notified_due_at)}
                              </span>
                            )}
                            {item.notes && <span>Notes: {item.notes}</span>}
                          </div>
                        </div>

                        {canMaintain && item.status === 'ACTIVE' && (
                          <div className="flex items-center gap-2 shrink-0">
                            <button
                              type="button"
                              onClick={() => openReplacePartModal(item)}
                              className="cyan-glow-outline inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-blue-200 bg-white px-3 text-xs font-semibold text-blue-900"
                            >
                              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
                              <span>Mark Replaced</span>
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* TAB 8: MECHANICAL & SERVICE HISTORY */}
          {activeTab === 'history' && (
            <div className="overflow-hidden rounded-2xl border border-blue-200/80 bg-white shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-blue-100 bg-blue-50/40 px-5 py-3.5">
                <h2 className="text-base font-bold text-blue-950">
                  Mechanical &amp; Service History ({overview?.maintenanceLogs.length ?? 0})
                </h2>
                {canMaintain && (
                  <button
                    type="button"
                    onClick={openCreateLogModal}
                    className="cyan-glow-btn inline-flex min-h-[38px] items-center gap-1.5 rounded-xl px-3.5 text-xs font-semibold"
                  >
                    <Plus className="h-4 w-4" aria-hidden="true" />
                    <span>Add History Entry</span>
                  </button>
                )}
              </div>

              {(overview?.maintenanceLogs.length ?? 0) === 0 ? (
                <div className="p-6 text-sm text-slate-600">
                  No mechanical or service logs recorded yet.
                </div>
              ) : (
                <div className="divide-y divide-blue-100">
                  {(overview?.maintenanceLogs ?? []).map((log) => (
                    <div key={log.id} className="p-4 sm:px-5 space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`rounded px-2 py-0.5 text-[11px] font-bold uppercase tracking-wide ${
                              log.record_type === 'SERVICE'
                                ? 'bg-cyan-100 text-cyan-900'
                                : 'bg-blue-100 text-blue-900'
                            }`}
                          >
                            {log.record_type}
                          </span>
                          <span className="font-mono font-bold text-blue-950">{log.reg_number}</span>
                          <span className="text-sm text-slate-600">{log.make_model}</span>
                        </div>
                        <div className="flex items-center gap-3 text-xs font-mono tabular-nums text-slate-600">
                          <span>{log.service_date}</span>
                          <span>{log.odometer_km.toLocaleString()} km</span>
                          {log.cost !== null && (
                            <span className="font-semibold text-blue-950">
                              ${log.cost.toFixed(2)}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="text-sm font-semibold text-blue-950">{log.summary}</div>
                      {log.details && <p className="text-sm text-slate-700">{log.details}</p>}
                      <div className="text-xs text-slate-500 flex flex-wrap gap-x-3 gap-y-1">
                        {log.workshop_name && <span>Workshop: {log.workshop_name}</span>}
                        {log.next_service_due_km !== null && (
                          <span>
                            Next service set: {log.next_service_due_km.toLocaleString()} km
                          </span>
                        )}
                        {log.created_by_name && <span>Logged by: {log.created_by_name}</span>}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </>
      )}

      {/* MODAL: SET NEXT SERVICE DUE KM */}
      {editingDueVehicle && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-blue-950/50 backdrop-blur-xs p-4">
          <div className="w-full max-w-md rounded-2xl border border-blue-200 bg-white p-6 shadow-xl">
            <div className="flex items-center justify-between gap-4">
              <h2 className="font-display text-lg font-bold text-blue-950">
                Next Service Due · {editingDueVehicle.reg_number}
              </h2>
              <button
                type="button"
                onClick={() => setEditingDueVehicle(null)}
                aria-label="Close"
                className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-500 hover:bg-blue-50"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              Current odometer: {editingDueVehicle.last_known_mileage.toLocaleString()} km
            </p>
            <form onSubmit={handleSaveNextDue} className="mt-4 space-y-4">
              <div>
                <label htmlFor="due-km-input" className="block text-sm font-semibold text-blue-950">
                  Next Service Due Mileage (km)
                </label>
                <input
                  id="due-km-input"
                  type="number"
                  min={0}
                  step="1"
                  value={dueKmInput}
                  onChange={(e) => setDueKmInput(e.target.value)}
                  placeholder="Leave blank to clear"
                  className="cyan-glow-input mt-1.5 block w-full min-h-[48px] rounded-xl border border-blue-200 px-3.5 font-mono text-base text-blue-950"
                />
              </div>
              <div className="flex gap-3">
                <button
                  type="submit"
                  disabled={savingDue}
                  className="cyan-glow-btn flex-1 min-h-[44px] rounded-xl px-4 text-sm font-semibold disabled:opacity-60"
                >
                  {savingDue ? 'Saving...' : 'Save Service Due'}
                </button>
                <button
                  type="button"
                  onClick={() => setEditingDueVehicle(null)}
                  className="cyan-glow-outline min-h-[44px] rounded-xl border border-blue-200 bg-white px-4 text-sm font-medium text-blue-900"
                >
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: ADD MECHANICAL / SERVICE HISTORY ENTRY */}
      {showLogModal && (
        <div className="fixed inset-0 z-50 flex items-start justify-center bg-blue-950/50 backdrop-blur-xs p-4 overflow-y-auto">
          <div className="w-full max-w-lg rounded-2xl border border-blue-200 bg-white p-6 shadow-xl my-6">
            <div className="flex items-center justify-between gap-4">
              <h2 className="font-display text-xl font-bold text-blue-950">
                Record Mechanical / Service History
              </h2>
              <button
                type="button"
                onClick={() => setShowLogModal(false)}
                aria-label="Close"
                className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-500 hover:bg-blue-50"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <form onSubmit={handleCreateLog} className="mt-4 space-y-4">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="log-veh" className="block text-sm font-semibold text-blue-950">
                    Vehicle *
                  </label>
                  <select
                    id="log-veh"
                    required
                    value={logVehicleId}
                    onChange={(e) => {
                      setLogVehicleId(e.target.value);
                      const v = vehicles.find((x) => String(x.id) === e.target.value);
                      if (v) setLogOdometer(String(v.last_known_mileage));
                    }}
                    className="cyan-glow-input mt-1.5 block w-full min-h-[46px] rounded-xl border border-blue-200 bg-white px-3 text-sm text-blue-950"
                  >
                    {vehicles.map((v) => (
                      <option key={v.id} value={String(v.id)}>
                        {v.reg_number} · {v.make_model}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="log-type" className="block text-sm font-semibold text-blue-950">
                    Entry Type *
                  </label>
                  <select
                    id="log-type"
                    value={logType}
                    onChange={(e) => setLogType(e.target.value as MaintenanceRecordType)}
                    className="cyan-glow-input mt-1.5 block w-full min-h-[46px] rounded-xl border border-blue-200 bg-white px-3 text-sm text-blue-950"
                  >
                    <option value="SERVICE">Service History</option>
                    <option value="MECHANICAL">Mechanical Repair</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="log-date" className="block text-sm font-semibold text-blue-950">
                    Service Date *
                  </label>
                  <input
                    id="log-date"
                    type="date"
                    required
                    value={logDate}
                    onChange={(e) => setLogDate(e.target.value)}
                    className="cyan-glow-input mt-1.5 block w-full min-h-[46px] rounded-xl border border-blue-200 px-3 font-mono text-sm text-blue-950"
                  />
                </div>
                <div>
                  <label htmlFor="log-odo" className="block text-sm font-semibold text-blue-950">
                    Odometer (km) *
                  </label>
                  <input
                    id="log-odo"
                    type="number"
                    min={0}
                    step="1"
                    required
                    value={logOdometer}
                    onChange={(e) => setLogOdometer(e.target.value)}
                    className="cyan-glow-input mt-1.5 block w-full min-h-[46px] rounded-xl border border-blue-200 px-3 font-mono text-sm text-blue-950"
                  />
                </div>
              </div>

              <div>
                <label htmlFor="log-summary" className="block text-sm font-semibold text-blue-950">
                  Work Summary *
                </label>
                <input
                  id="log-summary"
                  type="text"
                  required
                  value={logSummary}
                  onChange={(e) => setLogSummary(e.target.value)}
                  placeholder="e.g. 10,000 km full oil & filter service / Brake pad replacement"
                  className="cyan-glow-input mt-1.5 block w-full min-h-[46px] rounded-xl border border-blue-200 px-3.5 text-sm text-blue-950"
                />
              </div>

              <div>
                <label htmlFor="log-details" className="block text-sm font-semibold text-blue-950">
                  Technical Details (optional)
                </label>
                <textarea
                  id="log-details"
                  rows={2}
                  value={logDetails}
                  onChange={(e) => setLogDetails(e.target.value)}
                  placeholder="Parts changed, mechanic findings, notes..."
                  className="cyan-glow-input mt-1.5 block w-full rounded-xl border border-blue-200 p-3 text-sm text-blue-950"
                />
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                <div>
                  <label htmlFor="log-workshop" className="block text-sm font-semibold text-blue-950">
                    Workshop
                  </label>
                  <input
                    id="log-workshop"
                    type="text"
                    value={logWorkshop}
                    onChange={(e) => setLogWorkshop(e.target.value)}
                    placeholder="e.g. In-house / AutoCare"
                    className="cyan-glow-input mt-1.5 block w-full min-h-[44px] rounded-xl border border-blue-200 px-3 text-sm text-blue-950"
                  />
                </div>
                <div>
                  <label htmlFor="log-cost" className="block text-sm font-semibold text-blue-950">
                    Cost ($)
                  </label>
                  <input
                    id="log-cost"
                    type="number"
                    min={0}
                    step="0.01"
                    value={logCost}
                    onChange={(e) => setLogCost(e.target.value)}
                    placeholder="0.00"
                    className="cyan-glow-input mt-1.5 block w-full min-h-[44px] rounded-xl border border-blue-200 px-3 font-mono text-sm text-blue-950"
                  />
                </div>
                <div>
                  <label htmlFor="log-next-due" className="block text-sm font-semibold text-blue-950">
                    Next Due (km)
                  </label>
                  <input
                    id="log-next-due"
                    type="number"
                    min={0}
                    step="1"
                    value={logNextDue}
                    onChange={(e) => setLogNextDue(e.target.value)}
                    placeholder="e.g. 135000"
                    className="cyan-glow-input mt-1.5 block w-full min-h-[44px] rounded-xl border border-blue-200 px-3 font-mono text-sm text-blue-950"
                  />
                </div>
              </div>

              <div className="flex gap-3 pt-2">
                <button
                  type="submit"
                  disabled={savingLog}
                  className="cyan-glow-btn flex-1 min-h-[46px] rounded-xl px-4 text-sm font-semibold disabled:opacity-60"
                >
                  {savingLog ? 'Saving...' : 'Save History Entry'}
                </button>
                <button
                  type="button"
                  onClick={() => setShowLogModal(false)}
                  className="cyan-glow-outline min-h-[46px] rounded-xl border border-blue-200 bg-white px-4 text-sm font-medium text-blue-900"
                >
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: REQUEST GARAGE VISIT (WITH EXTERNAL GARAGE DIRECTORY LINK OR CREATE NEW) */}
      {showGarageModal && (
        <div className="fixed inset-0 z-50 flex items-start justify-center bg-blue-950/50 backdrop-blur-xs p-4 overflow-y-auto">
          <div className="w-full max-w-lg rounded-2xl border border-blue-200 bg-white p-6 shadow-xl my-6">
            <div className="flex items-center justify-between gap-4">
              <div>
                <h2 className="font-display text-xl font-bold text-blue-950">
                  Request Garage Visit
                </h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  Stage 1 (Pending) &rarr; Stage 2 (Approved by Admin) &rarr; Stage 3 (In Garage) &rarr; Stage 4 (Done &amp; Back).
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowGarageModal(false)}
                aria-label="Close"
                className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-500 hover:bg-blue-50"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <form onSubmit={handleCreateGarageVisit} className="mt-4 space-y-4">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="gar-veh" className="block text-sm font-semibold text-blue-950">
                    Vehicle *
                  </label>
                  <select
                    id="gar-veh"
                    required
                    value={garageVehicleId}
                    onChange={(e) => {
                      setGarageVehicleId(e.target.value);
                      const v = vehicles.find((x) => String(x.id) === e.target.value);
                      if (v) setGarageOdometer(String(v.last_known_mileage));
                    }}
                    className="cyan-glow-input mt-1.5 block w-full min-h-[46px] rounded-xl border border-blue-200 bg-white px-3 text-sm text-blue-950"
                  >
                    {vehicles.map((v) => (
                      <option key={v.id} value={String(v.id)}>
                        {v.reg_number} · {v.make_model}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="gar-date" className="block text-sm font-semibold text-blue-950">
                    Visit Date *
                  </label>
                  <input
                    id="gar-date"
                    type="date"
                    required
                    value={garageDate}
                    onChange={(e) => setGarageDate(e.target.value)}
                    className="cyan-glow-input mt-1.5 block w-full min-h-[46px] rounded-xl border border-blue-200 px-3 font-mono text-sm text-blue-950"
                  />
                </div>
              </div>

              <div className="rounded-xl border border-blue-200/80 bg-blue-50/30 p-3.5 space-y-3">
                <div>
                  <label htmlFor="gar-dir" className="block text-sm font-semibold text-blue-950">
                    Select External Garage *
                  </label>
                  <select
                    id="gar-dir"
                    value={garageSelectionMode}
                    onChange={(e) => {
                      const val = e.target.value;
                      setGarageSelectionMode(val);
                      const g = externalGarages.find((x) => String(x.id) === val);
                      if (g) {
                        setGarageWorkshop(g.name);
                      } else if (val === '') {
                        setGarageWorkshop('');
                      }
                    }}
                    className="cyan-glow-input mt-1.5 block w-full min-h-[44px] rounded-xl border border-blue-200 bg-white px-3 text-sm text-blue-950"
                  >
                    {activeExternalGarages.map((g) => (
                      <option key={g.id} value={String(g.id)}>
                        {g.name}
                        {g.location ? ` (${g.location})` : ''}
                      </option>
                    ))}
                    <option value="__NEW__">+ Create Another External Garage</option>
                    <option value="">Enter One-off Workshop Name</option>
                  </select>
                </div>

                {selectedDirectoryGarage && (
                  <div className="rounded-lg border border-blue-200/70 bg-white p-2.5 text-xs text-slate-600 space-y-0.5">
                    <div className="font-semibold text-blue-950">
                      {selectedDirectoryGarage.name}
                      {selectedDirectoryGarage.location
                        ? ` · ${selectedDirectoryGarage.location}`
                        : ''}
                    </div>
                    {selectedDirectoryGarage.address && (
                      <div>Address: {selectedDirectoryGarage.address}</div>
                    )}
                    {(selectedDirectoryGarage.contact_person ||
                      selectedDirectoryGarage.contact_number) && (
                      <div>
                        Contact: {selectedDirectoryGarage.contact_person || '—'} ·{' '}
                        <span className="font-mono">
                          {selectedDirectoryGarage.contact_number || '—'}
                        </span>
                      </div>
                    )}
                  </div>
                )}

                {garageSelectionMode === '__NEW__' && (
                  <div className="space-y-3 border-t border-blue-200/70 pt-3">
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div>
                        <label
                          htmlFor="new-gar-name"
                          className="block text-xs font-semibold text-blue-950"
                        >
                          Garage Name *
                        </label>
                        <input
                          id="new-gar-name"
                          type="text"
                          required
                          value={newExtName}
                          onChange={(e) => setNewExtName(e.target.value)}
                          placeholder="e.g. Harare Motor Works"
                          className="cyan-glow-input mt-1 block w-full min-h-[42px] rounded-xl border border-blue-200 px-3 text-sm text-blue-950"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor="new-gar-loc"
                          className="block text-xs font-semibold text-blue-950"
                        >
                          Location / City
                        </label>
                        <input
                          id="new-gar-loc"
                          type="text"
                          value={newExtLocation}
                          onChange={(e) => setNewExtLocation(e.target.value)}
                          placeholder="e.g. Msasa, Harare"
                          className="cyan-glow-input mt-1 block w-full min-h-[42px] rounded-xl border border-blue-200 px-3 text-sm text-blue-950"
                        />
                      </div>
                    </div>
                    <div>
                      <label
                        htmlFor="new-gar-addr"
                        className="block text-xs font-semibold text-blue-950"
                      >
                        Street Address
                      </label>
                      <input
                        id="new-gar-addr"
                        type="text"
                        value={newExtAddress}
                        onChange={(e) => setNewExtAddress(e.target.value)}
                        placeholder="e.g. 42 Martin Drive, Msasa"
                        className="cyan-glow-input mt-1 block w-full min-h-[42px] rounded-xl border border-blue-200 px-3 text-sm text-blue-950"
                      />
                    </div>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                      <div>
                        <label
                          htmlFor="new-gar-person"
                          className="block text-xs font-semibold text-blue-950"
                        >
                          Contact Person
                        </label>
                        <input
                          id="new-gar-person"
                          type="text"
                          value={newExtContactPerson}
                          onChange={(e) => setNewExtContactPerson(e.target.value)}
                          placeholder="e.g. T. Moyo"
                          className="cyan-glow-input mt-1 block w-full min-h-[42px] rounded-xl border border-blue-200 px-3 text-sm text-blue-950"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor="new-gar-phone"
                          className="block text-xs font-semibold text-blue-950"
                        >
                          Contact Number
                        </label>
                        <input
                          id="new-gar-phone"
                          type="text"
                          value={newExtContactNumber}
                          onChange={(e) => setNewExtContactNumber(e.target.value)}
                          placeholder="e.g. +263 77 123 4567"
                          className="cyan-glow-input mt-1 block w-full min-h-[42px] rounded-xl border border-blue-200 px-3 font-mono text-sm text-blue-950"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor="new-gar-spec"
                          className="block text-xs font-semibold text-blue-950"
                        >
                          Specialty
                        </label>
                        <input
                          id="new-gar-spec"
                          type="text"
                          value={newExtSpecialty}
                          onChange={(e) => setNewExtSpecialty(e.target.value)}
                          placeholder="e.g. Suspension & Diesel"
                          className="cyan-glow-input mt-1 block w-full min-h-[42px] rounded-xl border border-blue-200 px-3 text-sm text-blue-950"
                        />
                      </div>
                    </div>
                  </div>
                )}

                {garageSelectionMode === '' && (
                  <div>
                    <label htmlFor="gar-shop" className="block text-xs font-semibold text-blue-950">
                      Workshop Name *
                    </label>
                    <input
                      id="gar-shop"
                      type="text"
                      required
                      value={garageWorkshop}
                      onChange={(e) => setGarageWorkshop(e.target.value)}
                      placeholder="e.g. Harare Motor Works"
                      className="cyan-glow-input mt-1 block w-full min-h-[42px] rounded-xl border border-blue-200 px-3.5 text-sm text-blue-950"
                    />
                  </div>
                )}
              </div>

              <div>
                <label htmlFor="gar-reason" className="block text-sm font-semibold text-blue-950">
                  Type of Maintenance / Fault Description *
                </label>
                <input
                  id="gar-reason"
                  type="text"
                  required
                  value={garageReason}
                  onChange={(e) => setGarageReason(e.target.value)}
                  placeholder="e.g. Suspension inspection and wheel alignment"
                  className="cyan-glow-input mt-1.5 block w-full min-h-[46px] rounded-xl border border-blue-200 px-3.5 text-sm text-blue-950"
                />
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="gar-odo" className="block text-sm font-semibold text-blue-950">
                    Odometer (km) *
                  </label>
                  <input
                    id="gar-odo"
                    type="number"
                    min={0}
                    step="1"
                    required
                    value={garageOdometer}
                    onChange={(e) => setGarageOdometer(e.target.value)}
                    className="cyan-glow-input mt-1.5 block w-full min-h-[46px] rounded-xl border border-blue-200 px-3 font-mono text-sm text-blue-950"
                  />
                </div>
                <div>
                  <label htmlFor="gar-est" className="block text-sm font-semibold text-blue-950">
                    Estimated Cost ($)
                  </label>
                  <input
                    id="gar-est"
                    type="number"
                    min={0}
                    step="0.01"
                    value={garageEstCost}
                    onChange={(e) => setGarageEstCost(e.target.value)}
                    placeholder="0.00"
                    className="cyan-glow-input mt-1.5 block w-full min-h-[46px] rounded-xl border border-blue-200 px-3 font-mono text-sm text-blue-950"
                  />
                </div>
              </div>

              <div>
                <label htmlFor="gar-notes" className="block text-sm font-semibold text-blue-950">
                  Notes (optional)
                </label>
                <textarea
                  id="gar-notes"
                  rows={2}
                  value={garageNotes}
                  onChange={(e) => setGarageNotes(e.target.value)}
                  className="cyan-glow-input mt-1.5 block w-full rounded-xl border border-blue-200 p-3 text-sm text-blue-950"
                />
              </div>

              <div className="flex gap-3 pt-2">
                <button
                  type="submit"
                  disabled={savingGarage}
                  className="cyan-glow-btn flex-1 min-h-[46px] rounded-xl px-4 text-sm font-semibold disabled:opacity-60"
                >
                  {savingGarage ? 'Submitting...' : 'Submit for Admin Approval'}
                </button>
                <button
                  type="button"
                  onClick={() => setShowGarageModal(false)}
                  className="cyan-glow-outline min-h-[46px] rounded-xl border border-blue-200 bg-white px-4 text-sm font-medium text-blue-900"
                >
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: ADD / EDIT EXTERNAL GARAGE DIRECTORY ENTRY */}
      {showExtGarageModal && (
        <div className="fixed inset-0 z-50 flex items-start justify-center bg-blue-950/50 backdrop-blur-xs p-4 overflow-y-auto">
          <div className="w-full max-w-lg rounded-2xl border border-blue-200 bg-white p-6 shadow-xl my-6">
            <div className="flex items-center justify-between gap-4">
              <h2 className="font-display text-xl font-bold text-blue-950">
                {editingExtGarage ? 'Edit External Garage' : 'Add External Garage'}
              </h2>
              <button
                type="button"
                onClick={() => setShowExtGarageModal(false)}
                aria-label="Close"
                className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-500 hover:bg-blue-50"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <form onSubmit={handleSaveExtGarage} className="mt-4 space-y-4">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="eg-name" className="block text-sm font-semibold text-blue-950">
                    Garage Name *
                  </label>
                  <input
                    id="eg-name"
                    type="text"
                    required
                    value={extName}
                    onChange={(e) => setExtName(e.target.value)}
                    placeholder="e.g. Mutare Auto Diesel"
                    className="cyan-glow-input mt-1.5 block w-full min-h-[46px] rounded-xl border border-blue-200 px-3.5 text-sm text-blue-950"
                  />
                </div>
                <div>
                  <label htmlFor="eg-loc" className="block text-sm font-semibold text-blue-950">
                    Location / Branch Area
                  </label>
                  <input
                    id="eg-loc"
                    type="text"
                    value={extLocation}
                    onChange={(e) => setExtLocation(e.target.value)}
                    placeholder="e.g. Workington, Harare"
                    className="cyan-glow-input mt-1.5 block w-full min-h-[46px] rounded-xl border border-blue-200 px-3.5 text-sm text-blue-950"
                  />
                </div>
              </div>

              <div>
                <label htmlFor="eg-addr" className="block text-sm font-semibold text-blue-950">
                  Address
                </label>
                <input
                  id="eg-addr"
                  type="text"
                  value={extAddress}
                  onChange={(e) => setExtAddress(e.target.value)}
                  placeholder="Street address"
                  className="cyan-glow-input mt-1.5 block w-full min-h-[46px] rounded-xl border border-blue-200 px-3.5 text-sm text-blue-950"
                />
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="eg-person" className="block text-sm font-semibold text-blue-950">
                    Contact Person
                  </label>
                  <input
                    id="eg-person"
                    type="text"
                    value={extContactPerson}
                    onChange={(e) => setExtContactPerson(e.target.value)}
                    placeholder="Workshop manager name"
                    className="cyan-glow-input mt-1.5 block w-full min-h-[46px] rounded-xl border border-blue-200 px-3.5 text-sm text-blue-950"
                  />
                </div>
                <div>
                  <label htmlFor="eg-phone" className="block text-sm font-semibold text-blue-950">
                    Contact Number
                  </label>
                  <input
                    id="eg-phone"
                    type="text"
                    value={extContactNumber}
                    onChange={(e) => setExtContactNumber(e.target.value)}
                    placeholder="+263 ..."
                    className="cyan-glow-input mt-1.5 block w-full min-h-[46px] rounded-xl border border-blue-200 px-3.5 font-mono text-sm text-blue-950"
                  />
                </div>
              </div>

              <div>
                <label htmlFor="eg-spec" className="block text-sm font-semibold text-blue-950">
                  Specialty / Services Offered
                </label>
                <input
                  id="eg-spec"
                  type="text"
                  value={extSpecialty}
                  onChange={(e) => setExtSpecialty(e.target.value)}
                  placeholder="e.g. Bodywork, Electrical, Engine Overhauls"
                  className="cyan-glow-input mt-1.5 block w-full min-h-[46px] rounded-xl border border-blue-200 px-3.5 text-sm text-blue-950"
                />
              </div>

              <div>
                <label htmlFor="eg-notes" className="block text-sm font-semibold text-blue-950">
                  Notes
                </label>
                <textarea
                  id="eg-notes"
                  rows={2}
                  value={extNotes}
                  onChange={(e) => setExtNotes(e.target.value)}
                  className="cyan-glow-input mt-1.5 block w-full rounded-xl border border-blue-200 p-3 text-sm text-blue-950"
                />
              </div>

              {editingExtGarage && (
                <label className="inline-flex items-center gap-2.5 text-sm font-medium text-blue-950 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={extActive}
                    onChange={(e) => setExtActive(e.target.checked)}
                    className="h-4 w-4 rounded border-blue-300 text-cyan-600 accent-cyan-600"
                  />
                  <span>Active in Garage Visit selector</span>
                </label>
              )}

              <div className="flex gap-3 pt-2">
                <button
                  type="submit"
                  disabled={savingExtGarage}
                  className="cyan-glow-btn flex-1 min-h-[46px] rounded-xl px-4 text-sm font-semibold disabled:opacity-60"
                >
                  {savingExtGarage
                    ? 'Saving...'
                    : editingExtGarage
                      ? 'Save Garage Details'
                      : 'Add External Garage'}
                </button>
                <button
                  type="button"
                  onClick={() => setShowExtGarageModal(false)}
                  className="cyan-glow-outline min-h-[46px] rounded-xl border border-blue-200 bg-white px-4 text-sm font-medium text-blue-900"
                >
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: UPDATE GARAGE VISIT STATUS */}
      {updatingVisit && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-blue-950/50 backdrop-blur-xs p-4">
          <div className="w-full max-w-md rounded-2xl border border-blue-200 bg-white p-6 shadow-xl">
            <div className="flex items-center justify-between gap-4">
              <h2 className="font-display text-lg font-bold text-blue-950">
                Update Garage Stage · {updatingVisit.reg_number}
              </h2>
              <button
                type="button"
                onClick={() => setUpdatingVisit(null)}
                aria-label="Close"
                className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-500 hover:bg-blue-50"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <form onSubmit={handleUpdateVisitStatus} className="mt-4 space-y-4">
              <div>
                <label htmlFor="gv-status" className="block text-sm font-semibold text-blue-950">
                  Workflow Stage
                </label>
                <select
                  id="gv-status"
                  value={visitStatusInput}
                  onChange={(e) => setVisitStatusInput(e.target.value as GarageVisitStatus)}
                  className="cyan-glow-input mt-1.5 block w-full min-h-[46px] rounded-xl border border-blue-200 bg-white px-3 text-sm text-blue-950"
                >
                  <option value="SCHEDULED">Approved by Admin (Scheduled)</option>
                  <option value="IN_GARAGE">Garage Service in Progress</option>
                  <option value="COMPLETED">Done &amp; Back to Office</option>
                  <option value="CANCELLED">Cancelled</option>
                </select>
              </div>
              <div>
                <label htmlFor="gv-actual" className="block text-sm font-semibold text-blue-950">
                  Actual Cost ($)
                </label>
                <input
                  id="gv-actual"
                  type="number"
                  min={0}
                  step="0.01"
                  value={visitActualCost}
                  onChange={(e) => setVisitActualCost(e.target.value)}
                  className="cyan-glow-input mt-1.5 block w-full min-h-[46px] rounded-xl border border-blue-200 px-3 font-mono text-sm text-blue-950"
                />
              </div>
              <div>
                <label htmlFor="gv-notes" className="block text-sm font-semibold text-blue-950">
                  Notes
                </label>
                <textarea
                  id="gv-notes"
                  rows={2}
                  value={visitNotesInput}
                  onChange={(e) => setVisitNotesInput(e.target.value)}
                  className="cyan-glow-input mt-1.5 block w-full rounded-xl border border-blue-200 p-3 text-sm text-blue-950"
                />
              </div>
              <div className="flex gap-3">
                <button
                  type="submit"
                  disabled={savingVisitStatus}
                  className="cyan-glow-btn flex-1 min-h-[44px] rounded-xl px-4 text-sm font-semibold disabled:opacity-60"
                >
                  {savingVisitStatus ? 'Saving...' : 'Save Stage'}
                </button>
                <button
                  type="button"
                  onClick={() => setUpdatingVisit(null)}
                  className="cyan-glow-outline min-h-[44px] rounded-xl border border-blue-200 bg-white px-4 text-sm font-medium text-blue-900"
                >
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: PARTS & SERVICE KITS PURCHASE REQUEST FORM */}
      {showPartsModal && (
        <div className="fixed inset-0 z-50 flex items-start justify-center bg-blue-950/50 backdrop-blur-xs p-4 overflow-y-auto">
          <div className="w-full max-w-lg rounded-2xl border border-blue-200 bg-white p-6 shadow-xl my-6">
            <div className="flex items-center justify-between gap-4">
              <div>
                <h2 className="font-display text-xl font-bold text-blue-950">
                  Parts &amp; Service Kits Purchase Request
                </h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  Submit for Administrator authorization before purchasing.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowPartsModal(false)}
                aria-label="Close"
                className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-500 hover:bg-blue-50"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <form onSubmit={handleSubmitPartsRequest} className="mt-4 space-y-4">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="pr-date" className="block text-sm font-semibold text-blue-950">
                    Date *
                  </label>
                  <input
                    id="pr-date"
                    type="date"
                    required
                    value={partsRequestDate}
                    onChange={(e) => setPartsRequestDate(e.target.value)}
                    className="cyan-glow-input mt-1.5 block w-full min-h-[46px] rounded-xl border border-blue-200 px-3 font-mono text-sm text-blue-950"
                  />
                </div>
                <div>
                  <label htmlFor="pr-date-req" className="block text-sm font-semibold text-blue-950">
                    Date Required *
                  </label>
                  <input
                    id="pr-date-req"
                    type="date"
                    required
                    value={partsDateRequired}
                    onChange={(e) => setPartsDateRequired(e.target.value)}
                    className="cyan-glow-input mt-1.5 block w-full min-h-[46px] rounded-xl border border-blue-200 px-3 font-mono text-sm text-blue-950"
                  />
                </div>
              </div>

              {/* Vehicle needs Parts/Service (Pick from Fleet Database OR Add New) */}
              <div className="rounded-xl border border-blue-200/80 bg-blue-50/30 p-3.5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-blue-950">
                    Vehicle Needs Parts / Service *
                  </span>
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      onClick={() => setPartsVehicleMode('existing')}
                      className={`rounded-lg border px-2.5 py-1 text-xs font-semibold ${
                        partsVehicleMode === 'existing'
                          ? 'cyan-glow-active'
                          : 'border-blue-200 bg-white text-blue-900'
                      }`}
                    >
                      Fleet Database
                    </button>
                    <button
                      type="button"
                      onClick={() => setPartsVehicleMode('new')}
                      className={`rounded-lg border px-2.5 py-1 text-xs font-semibold ${
                        partsVehicleMode === 'new'
                          ? 'cyan-glow-active'
                          : 'border-blue-200 bg-white text-blue-900'
                      }`}
                    >
                      + Add New Vehicle
                    </button>
                  </div>
                </div>

                {partsVehicleMode === 'existing' ? (
                  <select
                    aria-label="Select vehicle from fleet database"
                    required
                    value={partsVehicleId}
                    onChange={(e) => setPartsVehicleId(e.target.value)}
                    className="cyan-glow-input block w-full min-h-[46px] rounded-xl border border-blue-200 bg-white px-3 text-sm text-blue-950"
                  >
                    <option value="">Select a vehicle...</option>
                    {vehicles.map((v) => (
                      <option key={v.id} value={String(v.id)}>
                        {v.reg_number} · {v.make_model} ({v.condition})
                      </option>
                    ))}
                  </select>
                ) : (
                  <div className="space-y-3 border-t border-blue-200/70 pt-3">
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div>
                        <label
                          htmlFor="nv-reg"
                          className="block text-xs font-semibold text-blue-950"
                        >
                          Registration Number *
                        </label>
                        <input
                          id="nv-reg"
                          type="text"
                          required
                          value={newVehReg}
                          onChange={(e) => setNewVehReg(e.target.value)}
                          placeholder="e.g. AGB 9102"
                          className="cyan-glow-input mt-1 block w-full min-h-[42px] rounded-xl border border-blue-200 px-3 font-mono uppercase text-sm text-blue-950"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor="nv-type"
                          className="block text-xs font-semibold text-blue-950"
                        >
                          Vehicle Type *
                        </label>
                        <select
                          id="nv-type"
                          value={newVehType}
                          onChange={(e) => setNewVehType(e.target.value)}
                          className="cyan-glow-input mt-1 block w-full min-h-[42px] rounded-xl border border-blue-200 bg-white px-3 text-sm text-blue-950"
                        >
                          {VEHICLE_TYPES.map((vt) => (
                            <option key={vt} value={vt}>
                              {vt} ({VEHICLE_TYPE_TO_CLASS[vt]})
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                      <div className="sm:col-span-2">
                        <label
                          htmlFor="nv-make"
                          className="block text-xs font-semibold text-blue-950"
                        >
                          Make &amp; Model *
                        </label>
                        <input
                          id="nv-make"
                          type="text"
                          required
                          value={newVehMakeModel}
                          onChange={(e) => setNewVehMakeModel(e.target.value)}
                          placeholder="e.g. Isuzu D-Max"
                          className="cyan-glow-input mt-1 block w-full min-h-[42px] rounded-xl border border-blue-200 px-3 text-sm text-blue-950"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor="nv-km"
                          className="block text-xs font-semibold text-blue-950"
                        >
                          Odometer (km) *
                        </label>
                        <input
                          id="nv-km"
                          type="number"
                          min={0}
                          step="1"
                          required
                          value={newVehMileage}
                          onChange={(e) => setNewVehMileage(e.target.value)}
                          className="cyan-glow-input mt-1 block w-full min-h-[42px] rounded-xl border border-blue-200 px-3 font-mono text-sm text-blue-950"
                        />
                      </div>
                    </div>

                    <div>
                      <label
                        htmlFor="nv-cond"
                        className="block text-xs font-semibold text-blue-950"
                      >
                        Condition
                      </label>
                      <select
                        id="nv-cond"
                        value={newVehCondition}
                        onChange={(e) => setNewVehCondition(e.target.value as VehicleCondition)}
                        className="cyan-glow-input mt-1 block w-full min-h-[42px] rounded-xl border border-blue-200 bg-white px-3 text-sm text-blue-950"
                      >
                        {VEHICLE_CONDITIONS.map((cond) => (
                          <option key={cond} value={cond}>
                            {cond}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                )}
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="pr-parts" className="block text-sm font-semibold text-blue-950">
                    Parts Required / Full Service Kit *
                  </label>
                  <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-blue-900 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={partsIsFullKit}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setPartsIsFullKit(checked);
                        if (checked && !partsRequiredText.trim()) {
                          setPartsRequiredText('Full Service Kit');
                        }
                      }}
                      className="h-4 w-4 rounded border-blue-300 text-cyan-600 accent-cyan-600"
                    />
                    <span>Full Service Kit</span>
                  </label>
                </div>
                <textarea
                  id="pr-parts"
                  rows={2}
                  required
                  value={partsRequiredText}
                  onChange={(e) => setPartsRequiredText(e.target.value)}
                  placeholder="List parts required (e.g. Full Service Kit: oil filter, air filter, fuel filter, 5W-30 oil, front brake pads)"
                  className="cyan-glow-input block w-full rounded-xl border border-blue-200 p-3 text-sm text-blue-950"
                />
              </div>

              <div>
                <label htmlFor="pr-amount" className="block text-sm font-semibold text-blue-950">
                  Amount (EST) ($) *
                </label>
                <input
                  id="pr-amount"
                  type="number"
                  min={0}
                  step="0.01"
                  required
                  value={partsEstAmount}
                  onChange={(e) => setPartsEstAmount(e.target.value)}
                  placeholder="e.g. 245.00"
                  className="cyan-glow-input mt-1.5 block w-full min-h-[46px] rounded-xl border border-blue-200 px-3.5 font-mono text-base text-blue-950"
                />
              </div>

              <div className="space-y-2">
                <DocumentUploadField
                  label="Attach Quotation File (if available)"
                  value={partsQuotationFile}
                  onChange={setPartsQuotationFile}
                  hint="Optional · Upload supplier quotation PDF (<700 KB) / image or take photo"
                />
                {partsQuotationFile && (
                  <input
                    type="text"
                    value={partsQuotationFilename}
                    onChange={(e) => setPartsQuotationFilename(e.target.value)}
                    placeholder="Quotation reference / file label (optional, e.g. Q-2026-104.pdf)"
                    className="cyan-glow-input block w-full min-h-[40px] rounded-xl border border-blue-200 px-3 text-xs text-blue-950"
                  />
                )}
              </div>

              <div className="flex gap-3 pt-2">
                <button
                  type="submit"
                  disabled={savingParts}
                  className="cyan-glow-btn flex-1 min-h-[48px] rounded-xl px-4 text-sm font-semibold disabled:opacity-60"
                >
                  {savingParts ? 'Submitting...' : 'Submit & Wait for Admin Authorization'}
                </button>
                <button
                  type="button"
                  onClick={() => setShowPartsModal(false)}
                  className="cyan-glow-outline min-h-[48px] rounded-xl border border-blue-200 bg-white px-4 text-sm font-medium text-blue-900"
                >
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: ADD / EDIT PARTS INVENTORY ITEM */}
      {showInventoryModal && (
        <div className="fixed inset-0 z-50 flex items-start justify-center bg-blue-950/50 backdrop-blur-xs p-4 overflow-y-auto">
          <div className="w-full max-w-lg rounded-2xl border border-blue-200 bg-white p-6 shadow-xl my-6">
            <div className="flex items-center justify-between gap-4">
              <h2 className="font-display text-xl font-bold text-blue-950">
                {editingInventory ? 'Edit Inventory Part' : 'Add Part to Inventory'}
              </h2>
              <button
                type="button"
                onClick={() => setShowInventoryModal(false)}
                aria-label="Close"
                className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-500 hover:bg-blue-50"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <form onSubmit={handleSaveInventory} className="mt-4 space-y-4">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="inv-name" className="block text-sm font-semibold text-blue-950">
                    Part / Kit Name *
                  </label>
                  <input
                    id="inv-name"
                    type="text"
                    required
                    value={invPartName}
                    onChange={(e) => setInvPartName(e.target.value)}
                    placeholder="e.g. Toyota D-4D Oil Filter"
                    className="cyan-glow-input mt-1.5 block w-full min-h-[46px] rounded-xl border border-blue-200 px-3.5 text-sm text-blue-950"
                  />
                </div>
                <div>
                  <label htmlFor="inv-code" className="block text-sm font-semibold text-blue-950">
                    Part Number (optional)
                  </label>
                  <input
                    id="inv-code"
                    type="text"
                    value={invPartNumber}
                    onChange={(e) => setInvPartNumber(e.target.value)}
                    placeholder="e.g. 90915-YZZD2"
                    className="cyan-glow-input mt-1.5 block w-full min-h-[46px] rounded-xl border border-blue-200 px-3.5 font-mono text-sm text-blue-950"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="inv-cat" className="block text-sm font-semibold text-blue-950">
                    Inventory Category *
                  </label>
                  <select
                    id="inv-cat"
                    value={invCategory}
                    onChange={(e) => setInvCategory(e.target.value as PartsInventoryCategory)}
                    className="cyan-glow-input mt-1.5 block w-full min-h-[46px] rounded-xl border border-blue-200 bg-white px-3 text-sm text-blue-950"
                  >
                    <option value="ORDINARY_STOCK">Ordinary Stock (General Parts)</option>
                    <option value="VEHICLE_SPECIFIC">Vehicle-Specific Part</option>
                  </select>
                </div>

                {invCategory === 'VEHICLE_SPECIFIC' && (
                  <div>
                    <label htmlFor="inv-veh" className="block text-sm font-semibold text-blue-950">
                      Assigned Vehicle
                    </label>
                    <select
                      id="inv-veh"
                      value={invVehicleId}
                      onChange={(e) => setInvVehicleId(e.target.value)}
                      className="cyan-glow-input mt-1.5 block w-full min-h-[46px] rounded-xl border border-blue-200 bg-white px-3 text-sm text-blue-950"
                    >
                      <option value="">Any / Unassigned</option>
                      {vehicles.map((v) => (
                        <option key={v.id} value={String(v.id)}>
                          {v.reg_number} · {v.make_model}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                <div>
                  <label htmlFor="inv-qty" className="block text-sm font-semibold text-blue-950">
                    Quantity *
                  </label>
                  <input
                    id="inv-qty"
                    type="number"
                    min={0}
                    step="1"
                    required
                    value={invQty}
                    onChange={(e) => setInvQty(e.target.value)}
                    className="cyan-glow-input mt-1.5 block w-full min-h-[44px] rounded-xl border border-blue-200 px-3 font-mono text-sm text-blue-950"
                  />
                </div>
                <div>
                  <label htmlFor="inv-unit" className="block text-sm font-semibold text-blue-950">
                    Unit
                  </label>
                  <input
                    id="inv-unit"
                    type="text"
                    value={invUnit}
                    onChange={(e) => setInvUnit(e.target.value)}
                    placeholder="pcs / litres / kit"
                    className="cyan-glow-input mt-1.5 block w-full min-h-[44px] rounded-xl border border-blue-200 px-3 text-sm text-blue-950"
                  />
                </div>
                <div>
                  <label htmlFor="inv-cost" className="block text-sm font-semibold text-blue-950">
                    Unit Cost ($)
                  </label>
                  <input
                    id="inv-cost"
                    type="number"
                    min={0}
                    step="0.01"
                    value={invUnitCost}
                    onChange={(e) => setInvUnitCost(e.target.value)}
                    placeholder="0.00"
                    className="cyan-glow-input mt-1.5 block w-full min-h-[44px] rounded-xl border border-blue-200 px-3 font-mono text-sm text-blue-950"
                  />
                </div>
              </div>

              <div>
                <label htmlFor="inv-sup" className="block text-sm font-semibold text-blue-950">
                  Supplier
                </label>
                <input
                  id="inv-sup"
                  type="text"
                  value={invSupplier}
                  onChange={(e) => setInvSupplier(e.target.value)}
                  placeholder="e.g. AutoZone Zimbabwe"
                  className="cyan-glow-input mt-1.5 block w-full min-h-[44px] rounded-xl border border-blue-200 px-3.5 text-sm text-blue-950"
                />
              </div>

              <div>
                <label htmlFor="inv-notes" className="block text-sm font-semibold text-blue-950">
                  Notes
                </label>
                <textarea
                  id="inv-notes"
                  rows={2}
                  value={invNotes}
                  onChange={(e) => setInvNotes(e.target.value)}
                  className="cyan-glow-input mt-1.5 block w-full rounded-xl border border-blue-200 p-3 text-sm text-blue-950"
                />
              </div>

              <div className="flex gap-3 pt-2">
                <button
                  type="submit"
                  disabled={savingInventory}
                  className="cyan-glow-btn flex-1 min-h-[46px] rounded-xl px-4 text-sm font-semibold disabled:opacity-60"
                >
                  {savingInventory
                    ? 'Saving...'
                    : editingInventory
                      ? 'Save Changes'
                      : 'Save to Inventory'}
                </button>
                <button
                  type="button"
                  onClick={() => setShowInventoryModal(false)}
                  className="cyan-glow-outline min-h-[46px] rounded-xl border border-blue-200 bg-white px-4 text-sm font-medium text-blue-900"
                >
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: LOG VEHICLE PART TRACKING (AUTO MILEAGE COUNTDOWN + ADMIN ALERT) */}
      {showTrackingModal && (
        <div className="fixed inset-0 z-50 flex items-start justify-center bg-blue-950/50 backdrop-blur-xs p-4 overflow-y-auto">
          <div className="w-full max-w-lg rounded-2xl border border-blue-200 bg-white p-6 shadow-xl my-6">
            <div className="flex items-center justify-between gap-4">
              <div>
                <h2 className="font-display text-xl font-bold text-blue-950">
                  Log Vehicle Part for Mileage Tracking
                </h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  Tracks distance travelled from installation and sends an alert to the Admin once due mileage is reached.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowTrackingModal(false)}
                aria-label="Close"
                className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-500 hover:bg-blue-50"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <form onSubmit={handleCreateTracking} className="mt-4 space-y-4">
              <div>
                <label htmlFor="trk-veh" className="block text-sm font-semibold text-blue-950">
                  Vehicle *
                </label>
                <select
                  id="trk-veh"
                  required
                  value={trackVehicleId}
                  onChange={(e) => {
                    setTrackVehicleId(e.target.value);
                    const v = vehicles.find((x) => String(x.id) === e.target.value);
                    if (v) setTrackInstalledOdo(String(v.last_known_mileage));
                  }}
                  className="cyan-glow-input mt-1.5 block w-full min-h-[46px] rounded-xl border border-blue-200 bg-white px-3 text-sm text-blue-950"
                >
                  {vehicles.map((v) => (
                    <option key={v.id} value={String(v.id)}>
                      {v.reg_number} · {v.make_model} ({v.last_known_mileage.toLocaleString()} km)
                    </option>
                  ))}
                </select>
              </div>

              {(overview?.partsInventory?.length ?? 0) > 0 && (
                <div>
                  <label htmlFor="trk-inv" className="block text-sm font-semibold text-blue-950">
                    Link From Parts Inventory (optional)
                  </label>
                  <select
                    id="trk-inv"
                    value={trackInventoryPartId}
                    onChange={(e) => {
                      const val = e.target.value;
                      setTrackInventoryPartId(val);
                      const inv = overview?.partsInventory.find((i) => String(i.id) === val);
                      if (inv) {
                        setTrackPartName(inv.part_name);
                        setTrackDeductStock(inv.quantity_on_hand > 0);
                      } else {
                        setTrackDeductStock(false);
                      }
                    }}
                    className="cyan-glow-input mt-1.5 block w-full min-h-[44px] rounded-xl border border-blue-200 bg-white px-3 text-sm text-blue-950"
                  >
                    <option value="">Custom part (not linked to stock)</option>
                    {(overview?.partsInventory ?? []).map((inv) => (
                      <option key={inv.id} value={String(inv.id)}>
                        {inv.part_name} ({inv.quantity_on_hand} {inv.unit} in stock)
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div>
                <label htmlFor="trk-part" className="block text-sm font-semibold text-blue-950">
                  Part Fitted *
                </label>
                <input
                  id="trk-part"
                  type="text"
                  required
                  value={trackPartName}
                  onChange={(e) => setTrackPartName(e.target.value)}
                  placeholder="e.g. Front Brake Pads / Engine Oil & Filter"
                  className="cyan-glow-input mt-1.5 block w-full min-h-[46px] rounded-xl border border-blue-200 px-3.5 text-sm text-blue-950"
                />
              </div>

              {trackInventoryPartId && (
                <label className="inline-flex items-center gap-2 text-xs font-semibold text-blue-900 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={trackDeductStock}
                    onChange={(e) => setTrackDeductStock(e.target.checked)}
                    className="h-4 w-4 rounded border-blue-300 text-cyan-600 accent-cyan-600"
                  />
                  <span>Deduct 1 unit from Parts Inventory on save</span>
                </label>
              )}

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                <div>
                  <label htmlFor="trk-date" className="block text-sm font-semibold text-blue-950">
                    Installed Date *
                  </label>
                  <input
                    id="trk-date"
                    type="date"
                    required
                    value={trackInstalledDate}
                    onChange={(e) => setTrackInstalledDate(e.target.value)}
                    className="cyan-glow-input mt-1.5 block w-full min-h-[44px] rounded-xl border border-blue-200 px-3 font-mono text-sm text-blue-950"
                  />
                </div>
                <div>
                  <label htmlFor="trk-odo" className="block text-sm font-semibold text-blue-950">
                    Installed Odo (km) *
                  </label>
                  <input
                    id="trk-odo"
                    type="number"
                    min={0}
                    step="1"
                    required
                    value={trackInstalledOdo}
                    onChange={(e) => setTrackInstalledOdo(e.target.value)}
                    className="cyan-glow-input mt-1.5 block w-full min-h-[44px] rounded-xl border border-blue-200 px-3 font-mono text-sm text-blue-950"
                  />
                </div>
                <div>
                  <label htmlFor="trk-int" className="block text-sm font-semibold text-blue-950">
                    Change After (km) *
                  </label>
                  <input
                    id="trk-int"
                    type="number"
                    min={1}
                    step="1"
                    required
                    value={trackIntervalKm}
                    onChange={(e) => setTrackIntervalKm(e.target.value)}
                    className="cyan-glow-input mt-1.5 block w-full min-h-[44px] rounded-xl border border-blue-200 px-3 font-mono text-sm text-blue-950"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-cyan-200 bg-cyan-50/70 px-3.5 py-2.5 text-xs">
                <span className="font-semibold text-blue-950">
                  Admin Alert Due At:{' '}
                  <span className="font-mono tabular-nums text-cyan-800">
                    {(
                      (Number(trackInstalledOdo) || 0) + (Number(trackIntervalKm) || 0)
                    ).toLocaleString()}{' '}
                    km
                  </span>
                </span>
                <div className="flex gap-1.5">
                  {[5000, 10000, 20000, 40000].map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setTrackIntervalKm(String(preset))}
                      className="rounded border border-cyan-300 bg-white px-2 py-0.5 font-mono text-[11px] font-semibold text-blue-900 hover:bg-cyan-100"
                    >
                      {(preset / 1000).toFixed(0)}k
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label htmlFor="trk-notes" className="block text-sm font-semibold text-blue-950">
                  Notes (optional)
                </label>
                <textarea
                  id="trk-notes"
                  rows={2}
                  value={trackNotes}
                  onChange={(e) => setTrackNotes(e.target.value)}
                  placeholder="Part brand, warranty, or mechanic notes..."
                  className="cyan-glow-input mt-1.5 block w-full rounded-xl border border-blue-200 p-3 text-sm text-blue-950"
                />
              </div>

              <div className="flex gap-3 pt-2">
                <button
                  type="submit"
                  disabled={savingTracking}
                  className="cyan-glow-btn flex-1 min-h-[46px] rounded-xl px-4 text-sm font-semibold disabled:opacity-60"
                >
                  {savingTracking ? 'Saving...' : 'Start Mileage Countdown'}
                </button>
                <button
                  type="button"
                  onClick={() => setShowTrackingModal(false)}
                  className="cyan-glow-outline min-h-[46px] rounded-xl border border-blue-200 bg-white px-4 text-sm font-medium text-blue-900"
                >
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: MARK TRACKED PART AS REPLACED */}
      {replacingPart && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-blue-950/50 backdrop-blur-xs p-4">
          <div className="w-full max-w-md rounded-2xl border border-blue-200 bg-white p-6 shadow-xl">
            <div className="flex items-center justify-between gap-4">
              <h2 className="font-display text-lg font-bold text-blue-950">
                Replace Part · {replacingPart.reg_number}
              </h2>
              <button
                type="button"
                onClick={() => setReplacingPart(null)}
                aria-label="Close"
                className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-500 hover:bg-blue-50"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <p className="mt-1 text-sm text-slate-700">
              Confirm replacement of <strong>{replacingPart.part_name}</strong> (fitted at{' '}
              {replacingPart.installed_odometer_km.toLocaleString()} km).
            </p>
            <form onSubmit={handleConfirmReplacePart} className="mt-4 space-y-4">
              <div>
                <label htmlFor="rep-odo" className="block text-sm font-semibold text-blue-950">
                  Replacement Odometer (km) *
                </label>
                <input
                  id="rep-odo"
                  type="number"
                  min={0}
                  step="1"
                  required
                  value={replaceOdoInput}
                  onChange={(e) => setReplaceOdoInput(e.target.value)}
                  className="cyan-glow-input mt-1.5 block w-full min-h-[46px] rounded-xl border border-blue-200 px-3 font-mono text-sm text-blue-950"
                />
              </div>
              <div>
                <label htmlFor="rep-notes" className="block text-sm font-semibold text-blue-950">
                  Replacement Notes (optional)
                </label>
                <textarea
                  id="rep-notes"
                  rows={2}
                  value={replaceNotesInput}
                  onChange={(e) => setReplaceNotesInput(e.target.value)}
                  className="cyan-glow-input mt-1.5 block w-full rounded-xl border border-blue-200 p-3 text-sm text-blue-950"
                />
              </div>
              <div className="flex gap-3">
                <button
                  type="submit"
                  disabled={savingReplace}
                  className="cyan-glow-btn flex-1 min-h-[44px] rounded-xl px-4 text-sm font-semibold disabled:opacity-60"
                >
                  {savingReplace ? 'Saving...' : 'Confirm Replaced'}
                </button>
                <button
                  type="button"
                  onClick={() => setReplacingPart(null)}
                  className="cyan-glow-outline min-h-[44px] rounded-xl border border-blue-200 bg-white px-4 text-sm font-medium text-blue-900"
                >
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: ADMIN APPROVAL / AUTHORIZATION DECISION */}
      {decisionTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-blue-950/50 backdrop-blur-xs p-4">
          <div className="w-full max-w-md rounded-2xl border border-blue-200 bg-white p-6 shadow-xl">
            <div className="flex items-center justify-between gap-4">
              <h2 className="font-display text-lg font-bold text-blue-950">
                Admin{' '}
                {decisionTarget.decision === 'APPROVED'
                  ? decisionTarget.kind === 'parts'
                    ? 'Authorize Purchase'
                    : 'Approve Garage Visit'
                  : 'Reject Request'}
              </h2>
              <button
                type="button"
                onClick={() => setDecisionTarget(null)}
                aria-label="Close"
                className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-500 hover:bg-blue-50"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <p className="mt-2 text-sm text-slate-700">
              {decisionTarget.kind === 'garage'
                ? `${decisionTarget.visit.reg_number} at ${decisionTarget.visit.garage_name || decisionTarget.visit.workshop_name}: ${decisionTarget.visit.reason}`
                : `${decisionTarget.req.reg_number} — ${decisionTarget.req.parts_required} (Est. $${decisionTarget.req.estimated_amount.toFixed(2)})`}
            </p>
            <form onSubmit={handleSubmitDecision} className="mt-4 space-y-4">
              <div>
                <label htmlFor="dec-notes" className="block text-sm font-semibold text-blue-950">
                  Admin Notes (optional)
                </label>
                <textarea
                  id="dec-notes"
                  rows={2}
                  value={decisionNotes}
                  onChange={(e) => setDecisionNotes(e.target.value)}
                  placeholder="Authorization reference or reason..."
                  className="cyan-glow-input mt-1.5 block w-full rounded-xl border border-blue-200 p-3 text-sm text-blue-950"
                />
              </div>
              <div className="flex gap-3">
                <button
                  type="submit"
                  disabled={savingDecision}
                  className={`flex-1 min-h-[44px] rounded-xl px-4 text-sm font-semibold ${
                    decisionTarget.decision === 'APPROVED'
                      ? 'cyan-glow-btn'
                      : 'bg-red-700 text-white hover:bg-red-800'
                  } disabled:opacity-60`}
                >
                  {savingDecision
                    ? 'Saving...'
                    : decisionTarget.decision === 'APPROVED'
                      ? 'Confirm Authorization'
                      : 'Confirm Rejection'}
                </button>
                <button
                  type="button"
                  onClick={() => setDecisionTarget(null)}
                  className="cyan-glow-outline min-h-[44px] rounded-xl border border-blue-200 bg-white px-4 text-sm font-medium text-blue-900"
                >
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: QUOTATION PREVIEW */}
      {quotationPreview && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center bg-blue-950/60 backdrop-blur-xs p-4"
          onClick={() => setQuotationPreview(null)}
        >
          <div
            className="w-full max-w-2xl rounded-2xl border border-blue-200 bg-white p-4 shadow-2xl space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                <FileText className="h-5 w-5 text-cyan-600 shrink-0" aria-hidden="true" />
                <h3 className="font-display text-base font-bold text-blue-950 truncate">
                  {quotationPreview.title}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setQuotationPreview(null)}
                aria-label="Close quotation preview"
                className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-500 hover:bg-blue-50"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            {isPdfDataUrl(quotationPreview.file) ? (
              <div className="space-y-3">
                <iframe
                  title={quotationPreview.title}
                  src={quotationPreview.file}
                  className="h-[65vh] w-full rounded-xl border border-blue-200 bg-slate-50"
                />
                <div className="flex justify-end">
                  <a
                    href={quotationPreview.file}
                    download={quotationPreview.filename || 'quotation.pdf'}
                    className="cyan-glow-btn inline-flex min-h-[40px] items-center rounded-xl px-4 text-xs font-semibold"
                  >
                    Download PDF
                  </a>
                </div>
              </div>
            ) : (
              <div className="flex flex-col items-center gap-3">
                <img
                  src={quotationPreview.file}
                  alt={quotationPreview.title}
                  className="max-h-[70vh] w-auto rounded-xl border border-blue-200 object-contain"
                />
                <a
                  href={quotationPreview.file}
                  download={quotationPreview.filename || 'quotation.jpg'}
                  className="cyan-glow-outline inline-flex min-h-[40px] items-center rounded-xl border border-blue-200 bg-white px-4 text-xs font-semibold text-blue-900"
                >
                  Download Image
                </a>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
