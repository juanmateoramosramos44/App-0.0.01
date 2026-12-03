import { 
  DailyRound, 
  SystemSettings,
  RoundCheckpoint,
  RoundAnomaly,
  MeterDefinition,
  MeterReadingRecord,
  TechnicianSchedule,
  HotelRequest,
  User,
  MaintenanceTask
} from '../types';
import { HISTORICAL_ROUNDS } from './historicalRounds';
import {
  SNAPSHOT_SCHEDULES,
  SNAPSHOT_REQUESTS,
  SNAPSHOT_INCIDENTS,
  SNAPSHOT_METERS,
  SNAPSHOT_METER_READINGS,
  SNAPSHOT_USERS,
  SNAPSHOT_ROUND_TEMPLATE,
  SNAPSHOT_TASKS
} from './systemDataSnapshot';

export const DEFAULT_SAUNA_COLD_PLUNGE_CHECKPOINT: RoundCheckpoint = {
  id: 'chk-sauna-cold-plunge',
  area: 'Zona Húmeda / Spa & Wellness',
  title: 'Sauna y Cold Plunge',
  type: 'numeric',
  category: 'sauna_cold_plunge',
  isCritical: false,
  allowNotes: true,
  instructions: 'Monitorear temperatura del Cold Plunge (tina fría: 4°C a 12°C), temperatura de cabina sauna seco (70°C a 90°C), filtrado de agua y estado de operación.',
  options: ['Operando', 'Standby', 'Fuera de Servicio'],
  includeStatusButtons: true,
  buttonActions: {
    'Operando': { actionType: 'turn_on', color: 'emerald' },
    'Standby': { actionType: 'default', color: 'amber' },
    'Fuera de Servicio': { actionType: 'turn_off', color: 'rose' }
  },
  measurementFields: [
    {
      id: 'fld-cold-plunge-temp',
      name: 'Cold Plunge (Tina Fría)',
      unit: '°C',
      minValue: 4,
      maxValue: 12,
      includeButtons: true,
      options: ['Operando', 'Standby', 'Apagado'],
      buttonActions: {
        'Operando': { actionType: 'turn_on', color: 'cyan' },
        'Standby': { actionType: 'default', color: 'amber' },
        'Apagado': { actionType: 'turn_off', color: 'slate' }
      }
    },
    {
      id: 'fld-sauna-temp',
      name: 'Temperatura Sauna',
      unit: '°C',
      minValue: 70,
      maxValue: 90,
      includeButtons: true,
      options: ['Operando', 'Standby', 'Apagado'],
      buttonActions: {
        'Operando': { actionType: 'turn_on', color: 'amber' },
        'Standby': { actionType: 'default', color: 'slate' },
        'Apagado': { actionType: 'turn_off', color: 'rose' }
      }
    }
  ]
};

export const STANDARD_ROUND_CHECKPOINTS: RoundCheckpoint[] = SNAPSHOT_ROUND_TEMPLATE.length > 0
  ? SNAPSHOT_ROUND_TEMPLATE
  : (HISTORICAL_ROUNDS[0]?.checkpoints?.length 
      ? HISTORICAL_ROUNDS[0].checkpoints.map(c => ({ ...c })) 
      : [DEFAULT_SAUNA_COLD_PLUNGE_CHECKPOINT]);

export const INITIAL_ROUNDS: DailyRound[] = HISTORICAL_ROUNDS;
export const INITIAL_SCHEDULES: TechnicianSchedule[] = SNAPSHOT_SCHEDULES;
export const INITIAL_REQUESTS: HotelRequest[] = SNAPSHOT_REQUESTS;
export const INITIAL_TASKS: MaintenanceTask[] = SNAPSHOT_TASKS;
export const INITIAL_USERS_SNAPSHOT: User[] = SNAPSHOT_USERS;

export const INITIAL_SETTINGS: SystemSettings = {
  hotelInfo: {
    hotelName: 'WAKE BIO HOTEL',
    propertyCode: '',
    totalRooms: 149,
    chiefEngineer: 'Juan Mateo Ramos Ramos ',
    city: 'Medellin ',
    address: 'Av. Costera Blvd. Kukulcán Km 14.5',
    contactPhone: '+1 (809) 555-0199',
    emergencyPhone: '3127551592',
    logoUrl: '/wake-bio-logo.jpg',
    defaultOccupancyPercentage: 13,
    apartments: 10,
    vipRooms: 25,
    arrivalsTomorrow: 9,
    juniorSuites: 15,
    apartmentsWithJacuzzi: 10,
    departuresToday: 9,
    arrivalsToday: 3,
    standardRooms: 89,
  },
  pressureUnit: 'psi',
  tempUnit: 'c',
  flowUnit: 'gpm',
  listSelectorStyle: 'popover',
  alertThresholds: {
    defaultMinBoosterPsi: 60,
    defaultMaxBoosterPsi: 80,
    defaultMaxPumpTempC: 75,
    defaultMaxVibrationMmS: 3.0,
    defaultMaxCurrentUnbalancePercent: 5.0,
    poolMinPh: 7.2,
    poolMaxPh: 7.6,
    poolMinChlorinePpm: 1.5,
    poolMaxChlorinePpm: 3.0,
  },
  adminPin: '1234',
  technicians: [
    'Mateo Ramos (Mecánico & Bombas)',
    'Carlos Gómez (Técnico Nocturno)',
    'Luis Peña (Fontanería & Piscinas)',
    'Andrés Salazar (Electricista)',
    'Roberto Méndez (Climatización & Chillers)'
  ]
};

export const INITIAL_INCIDENTS: RoundAnomaly[] = SNAPSHOT_INCIDENTS;

export const INITIAL_METERS: MeterDefinition[] = SNAPSHOT_METERS;

export const INITIAL_METER_READINGS: MeterReadingRecord[] = SNAPSHOT_METER_READINGS;

