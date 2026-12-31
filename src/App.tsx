import React, { useState, useEffect, Suspense, lazy } from 'react';
import { MaintenanceProvider, useMaintenance } from './context/MaintenanceContext';
import { Navbar } from './components/layout/Navbar';
import { ErrorBoundary } from './components/common/ErrorBoundary';
import { LoginView } from './components/auth/LoginView';
import { Bell, Sparkles, RefreshCw, Loader2 } from 'lucide-react';
import { syncPushSubscriptionWithServer } from './lib/notifications';

// Vista inicial eager para FCP inmediato; vistas secundarias en lazy-loading para acelerar arranque
import { DashboardOverview } from './components/dashboard/DashboardOverview';
import { TechnicianSchedulesView } from './components/horarios/TechnicianSchedulesView';
import { ReportIncidentModal } from './components/incidencias/ReportIncidentModal';
import { NotificationPermissionBanner } from './components/notifications/NotificationPermissionBanner';
import { PWAAutoPrompt } from './components/common/PWAAutoPrompt';

const DailyRoundsView = lazy(() => import('./components/rondas/DailyRoundsView').then(m => ({ default: m.DailyRoundsView })));
const EquipmentResumeView = lazy(() => import('./components/hojasvida/EquipmentResumeView').then(m => ({ default: m.EquipmentResumeView })));
const IncidentsLiveView = lazy(() => import('./components/incidencias/IncidentsLiveView').then(m => ({ default: m.IncidentsLiveView })));
const RequestsView = lazy(() => import('./components/solicitudes/RequestsView').then(m => ({ default: m.RequestsView })));
const TasksView = lazy(() => import('./components/tareas/TasksView').then(m => ({ default: m.TasksView })));
const SettingsView = lazy(() => import('./components/configuracion/SettingsView').then(m => ({ default: m.SettingsView })));
const UsersView = lazy(() => import('./components/usuarios/UsersView').then(m => ({ default: m.UsersView })));
const MetersView = lazy(() => import('./components/contadores/MetersView').then(m => ({ default: m.MetersView })));
const BitacoraTecnicaView = lazy(() => import('./components/bitacora/BitacoraTecnicaView').then(m => ({ default: m.BitacoraTecnicaView })));

const VALID_TAB_IDS = [
  'dashboard',
  'rondas',
  'bitacora',
  'contadores',
  'hojas_vida',
  'incidencias',
  'solicitudes',
  'tareas',
  'horarios',
  'usuarios',
  'configuraciones'
] as const;

const MODULE_PRELOADERS: Record<string, () => Promise<unknown>> = {
  rondas: () => import('./components/rondas/DailyRoundsView'),
  bitacora: () => import('./components/bitacora/BitacoraTecnicaView'),
  contadores: () => import('./components/contadores/MetersView'),
  hojas_vida: () => import('./components/hojasvida/EquipmentResumeView'),
  incidencias: () => import('./components/incidencias/IncidentsLiveView'),
  solicitudes: () => import('./components/solicitudes/RequestsView'),
  tareas: () => import('./components/tareas/TasksView'),
  usuarios: () => import('./components/usuarios/UsersView'),
  configuraciones: () => import('./components/configuracion/SettingsView')
};

const MODULE_ACCENTS: Record<string, string> = {
  dashboard: '#4C7C6B',
  rondas: '#2A7B88',
  bitacora: '#2B8A78',
  contadores: '#3E6B89',
  incidencias: '#C85E3B',
  solicitudes: '#B78338',
  tareas: '#637A4F',
  horarios: '#4F638A',
  hojas_vida: '#2F7D6D',
  usuarios: '#5C6F82',
  configuraciones: '#6E7D68'
};

function AppContent() {
  const { 
    selectedTab, 
    setSelectedTab, 
    settings, 
    currentUser, 
    activeRound,
    isSectionAllowed,
    hasNewAppVersion, 
    reloadAppForUpdate
  } = useMaintenance();
  const [isReloading, setIsReloading] = useState<boolean>(false);

  const effectiveTab = VALID_TAB_IDS.includes(selectedTab as any) && isSectionAllowed(selectedTab)
    ? selectedTab
    : (['dashboard', 'rondas', 'solicitudes', 'incidencias'].find(t => isSectionAllowed(t)) || 'rondas');

  const [visitedTabs, setVisitedTabs] = useState<Record<string, boolean>>(() => ({
    [effectiveTab]: true
  }));

  useEffect(() => {
    setVisitedTabs(prev => (prev[effectiveTab] ? prev : { ...prev, [effectiveTab]: true }));
  }, [effectiveTab]);

  // Pre-carga silenciosa en segundo plano para que los chunks ya estén en memoria antes de hacer clic
  useEffect(() => {
    if (!currentUser) return;
    let cancelled = false;
    const preloadModules = () => {
      if (cancelled) return;
      Object.entries(MODULE_PRELOADERS).forEach(([tabId, loadChunk]) => {
        if (isSectionAllowed(tabId)) {
          void loadChunk().catch(() => {});
        }
      });
    };
    const w = window as any;
    if (typeof w.requestIdleCallback === 'function') {
      const idleId = w.requestIdleCallback(preloadModules, { timeout: 1200 });
      return () => {
        cancelled = true;
        w.cancelIdleCallback?.(idleId);
      };
    }
    const timer = setTimeout(preloadModules, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [currentUser?.id]);

  if (!currentUser) {
    return (
      <div className="h-dvh max-h-dvh w-full overflow-y-auto overflow-x-hidden">
        <ErrorBoundary sectionTitle="el Inicio de Sesión">
          <LoginView />
        </ErrorBoundary>
      </div>
    );
  }

  const handleUpdateClick = () => {
    if (isReloading || activeRound) return;
    setIsReloading(true);
    reloadAppForUpdate();
  };

  const handleStartRoundFromDashboard = () => {
    setSelectedTab('rondas');
  };

  const activeModuleAccent = MODULE_ACCENTS[effectiveTab] || '#4C7C6B';

  return (
    <div
      className="h-dvh max-h-dvh bg-[#E4ECE8] flex flex-col overflow-hidden selection:bg-[#24786A] selection:text-white relative"
      style={{ '--module-accent': activeModuleAccent } as React.CSSProperties}
    >
      {/* Fixed Header with Hotel Identity, Shift & Admin Switcher (never invaded by content scrollbar) */}
      <div className="shrink-0 relative z-[45]">
        <Navbar />
      </div>

      {/* Dedicated Scrollable Inner Content Area (min-height: 0 so scrollbar never climbs over header/modules) */}
      <div
        id="app-scroll-container"
        className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden flex flex-col overscroll-contain module-ambient-shell"
      >
        {/* Franja fija superior de 3px con el color de acento del módulo activo */}
        <div className="module-accent-bar" aria-hidden="true" />

        {/* Banner para activar alertas en dispositivos donde aún no se hayan concedido permisos */}
        <NotificationPermissionBanner />

        {/* Promoción automática de instalación en navegador móvil */}
        <PWAAutoPrompt />

        {/* Floating Instant Update Notification Banner (oculto mientras hay una ronda activa) */}
        {hasNewAppVersion && !activeRound && (
          <div
            className="fixed bottom-4 left-4 right-4 sm:left-auto sm:right-6 sm:bottom-6 z-[2300] bg-slate-900/95 backdrop-blur-md border border-emerald-500/40 text-white p-4 rounded-2xl shadow-2xl flex items-center space-x-4 max-w-md ring-1 ring-emerald-500/20 transition-all duration-300 transform translate-y-0 opacity-100"
          >
            <div className="p-3 bg-emerald-500/20 text-emerald-400 rounded-xl flex items-center justify-center shrink-0">
              <Sparkles className="w-6 h-6 animate-pulse" />
            </div>
            <div className="flex-1 min-w-0">
              <h4 className="text-sm font-semibold text-white flex items-center gap-1.5">
                <span>¡Actualización al instante!</span>
              </h4>
              <p className="text-xs text-slate-300 mt-0.5 leading-relaxed">
                {isReloading ? 'Reiniciando aplicación con la nueva versión...' : 'Inyectando el nuevo código de inmediato...'}
              </p>
            </div>
            <button
              onClick={handleUpdateClick}
              disabled={isReloading}
              className={`px-3.5 py-2 text-white font-medium text-xs rounded-xl transition-all shadow-md flex items-center space-x-1.5 shrink-0 ${
                isReloading
                  ? 'bg-emerald-700/90 cursor-wait shadow-emerald-950/40 ring-1 ring-emerald-400/40'
                  : 'bg-emerald-600 hover:bg-emerald-500 hover:shadow-emerald-900/40 cursor-pointer active:scale-95'
              }`}
            >
              {isReloading ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-200" />
                  <span className="font-semibold text-emerald-100">Actualizando...</span>
                </>
              ) : (
                <>
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" style={{ animationDuration: '2.5s' }} />
                  <span>Actualizar</span>
                </>
              )}
            </button>
          </div>
        )}

        {/* Main Content Area: módulos visitados permanecen montados en el DOM ocultos por CSS para transición instantánea */}
        <main id="app-main-container" className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-6">
        {(effectiveTab === 'dashboard' || visitedTabs['dashboard']) && isSectionAllowed('dashboard') && (
          <div className={effectiveTab === 'dashboard' ? 'block module-wipe-active' : 'hidden'}>
            <ErrorBoundary sectionTitle="el Panel Principal">
              <DashboardOverview
                onStartRound={handleStartRoundFromDashboard}
              />
            </ErrorBoundary>
          </div>
        )}

        {(effectiveTab === 'horarios' || visitedTabs['horarios']) && isSectionAllowed('horarios') && (
          <div className={effectiveTab === 'horarios' ? 'block module-wipe-active' : 'hidden'}>
            <ErrorBoundary sectionTitle="Horarios">
              <TechnicianSchedulesView />
            </ErrorBoundary>
          </div>
        )}

        {(effectiveTab === 'rondas' || visitedTabs['rondas']) && isSectionAllowed('rondas') && (
          <div className={effectiveTab === 'rondas' ? 'block module-wipe-active' : 'hidden'}>
            <ErrorBoundary sectionTitle="Rondas Diarias">
              <Suspense fallback={<div className="h-48 rounded-2xl bg-white/80 border border-[#D5DFDA] animate-pulse" />}>
                <DailyRoundsView />
              </Suspense>
            </ErrorBoundary>
          </div>
        )}

        {(effectiveTab === 'bitacora' || visitedTabs['bitacora']) && isSectionAllowed('bitacora') && (
          <div className={effectiveTab === 'bitacora' ? 'block module-wipe-active' : 'hidden'}>
            <ErrorBoundary sectionTitle="Bitácoras">
              <Suspense fallback={<div className="h-48 rounded-2xl bg-white/80 border border-[#D5DFDA] animate-pulse" />}>
                <BitacoraTecnicaView />
              </Suspense>
            </ErrorBoundary>
          </div>
        )}

        {(effectiveTab === 'contadores' || visitedTabs['contadores']) && isSectionAllowed('contadores') && (
          <div className={effectiveTab === 'contadores' ? 'block module-wipe-active' : 'hidden'}>
            <ErrorBoundary sectionTitle="Contadores">
              <Suspense fallback={<div className="h-48 rounded-2xl bg-white/80 border border-[#D5DFDA] animate-pulse" />}>
                <MetersView />
              </Suspense>
            </ErrorBoundary>
          </div>
        )}

        {(effectiveTab === 'hojas_vida' || visitedTabs['hojas_vida']) && isSectionAllowed('hojas_vida') && (
          <div className={effectiveTab === 'hojas_vida' ? 'block module-wipe-active' : 'hidden'}>
            <ErrorBoundary sectionTitle="Hojas de Equipos">
              <Suspense fallback={<div className="h-48 rounded-2xl bg-white/80 border border-[#D5DFDA] animate-pulse" />}>
                <EquipmentResumeView />
              </Suspense>
            </ErrorBoundary>
          </div>
        )}

        {(effectiveTab === 'incidencias' || visitedTabs['incidencias']) && isSectionAllowed('incidencias') && (
          <div className={effectiveTab === 'incidencias' ? 'block module-wipe-active' : 'hidden'}>
            <ErrorBoundary sectionTitle="Incidencias">
              <Suspense fallback={<div className="h-48 rounded-2xl bg-white/80 border border-[#D5DFDA] animate-pulse" />}>
                <IncidentsLiveView />
              </Suspense>
            </ErrorBoundary>
          </div>
        )}

        {(effectiveTab === 'solicitudes' || visitedTabs['solicitudes']) && isSectionAllowed('solicitudes') && (
          <div className={effectiveTab === 'solicitudes' ? 'block module-wipe-active' : 'hidden'}>
            <ErrorBoundary sectionTitle="Solicitudes">
              <Suspense fallback={<div className="h-48 rounded-2xl bg-white/80 border border-[#D5DFDA] animate-pulse" />}>
                <RequestsView />
              </Suspense>
            </ErrorBoundary>
          </div>
        )}

        {(effectiveTab === 'tareas' || visitedTabs['tareas']) && isSectionAllowed('tareas') && (
          <div className={effectiveTab === 'tareas' ? 'block module-wipe-active' : 'hidden'}>
            <ErrorBoundary sectionTitle="Tareas">
              <Suspense fallback={<div className="h-48 rounded-2xl bg-white/80 border border-[#D5DFDA] animate-pulse" />}>
                <TasksView />
              </Suspense>
            </ErrorBoundary>
          </div>
        )}

        {(effectiveTab === 'usuarios' || visitedTabs['usuarios']) && isSectionAllowed('usuarios') && (
          <div className={effectiveTab === 'usuarios' ? 'block module-wipe-active' : 'hidden'}>
            <ErrorBoundary sectionTitle="Usuarios">
              <Suspense fallback={<div className="h-48 rounded-2xl bg-white/80 border border-[#D5DFDA] animate-pulse" />}>
                <UsersView />
              </Suspense>
            </ErrorBoundary>
          </div>
        )}

        {(effectiveTab === 'configuraciones' || visitedTabs['configuraciones']) && isSectionAllowed('configuraciones') && (
          <div className={effectiveTab === 'configuraciones' ? 'block module-wipe-active' : 'hidden'}>
            <ErrorBoundary sectionTitle="Configuraciones">
              <Suspense fallback={<div className="h-48 rounded-2xl bg-white/80 border border-[#D5DFDA] animate-pulse" />}>
                <SettingsView />
              </Suspense>
            </ErrorBoundary>
          </div>
        )}
      </main>

      {/* Global Real-Time Incident Report Modal */}
      <ReportIncidentModal />

        {/* Footer */}
        <footer className="bg-[#F4F7F5] border-t border-[#D5DFDA] text-[#5A6B64] text-xs py-4 shrink-0">
          <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 flex flex-col sm:flex-row items-center justify-between gap-2">
            <p className="font-medium text-[#1E2B26]">
              {settings?.hotelInfo?.hotelName && !settings.hotelInfo.hotelName.includes('Grand Horizon') ? settings.hotelInfo.hotelName : 'WAKE BIO HOTEL'} <span className="font-normal text-[#5A6B64]">— Departamento de Ingeniería y Mantenimiento Hotelero.</span>
            </p>
            <div className="flex items-center space-x-4 text-[#5A6B64]">
              <span>Rondas Técnicas Diarias</span>
              <span>•</span>
              <span>Control de Medidores</span>
              <span>•</span>
              <span>Tareas & Solicitudes</span>
            </div>
          </div>
        </footer>
      </div>
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <MaintenanceProvider>
        <AppContent />
      </MaintenanceProvider>
    </ErrorBoundary>
  );
}
