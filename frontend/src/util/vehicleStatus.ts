export type VehicleBadgeColor = 'green' | 'blue' | 'yellow' | 'red' | 'gray';

const VEHICLE_STATUS_COLOR: Record<string, VehicleBadgeColor> = {
  AVAILABLE: 'green',
  IN_USE: 'blue',
  UNDER_MAINTENANCE: 'yellow',
  OUT_OF_SERVICE: 'red',
};

export const vehicleStatusColor = (status: string): VehicleBadgeColor =>
  VEHICLE_STATUS_COLOR[status] ?? 'gray';
