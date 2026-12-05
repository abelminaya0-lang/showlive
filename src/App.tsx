import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import {
  GoogleAuthProvider,
  User,
  createUserWithEmailAndPassword,
  getRedirectResult,
  onIdTokenChanged,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signInWithRedirect,
  signOut,
} from 'firebase/auth';
import { ArrowLeftRight, Disc, LayoutGrid, Library, Maximize, Settings, Sliders } from 'lucide-react';
import { audioEngine } from './audio/audioEngine';
import {
  INITIAL_PLAYLISTS,
  INITIAL_SAMPLER_BANKS,
  INITIAL_TRACKS,
  getOrCreateDemoTrackUrl,
} from './audio/demoTracks';
import { LandingView } from './components/LandingView';
import { DownloadAppButton, OfflineIndicator } from './components/PWAInstallControls';
import {
  DRIVE_REDIRECT_UI_FLAG,
  auth,
  clearDriveAccessToken,
  getDriveAccessToken,
  googleProvider,
  initDriveAuth,
  setDriveAccessToken,
  signInGoogleForDrive,
} from './firebase';
import {
  checkUserIsAdmin,
  ensureAdminClientRecord,
  loadUserWorkspace,
  recordAuthorizedClientEntry,
  saveUserWorkspace,
  submitAccessRequest,
  subscribeClientAccess,
  subscribeMyAccessRequest,
} from './services/firebaseService';
import {
  DriveAuthError,
  clearDriveMediaCache,
  downloadDriveMediaObjectUrl,
  getCachedDriveTrackAnalysis,
  getDescendantFolderIds,
  listDriveFolders,
  listDriveMusicFiles,
  orderNextDriveFolders,
  setCachedDriveTrackAnalysis,
  updateDriveMediaCacheEntry,
} from './services/googleDriveService';
import {
  computeTempoSync,
  extractBpmFromTrackName,
  extractChorusFromLyrics,
  hasExplicitBpmTag,
  normalizeTrackNameKey,
  pickNextAutoDjCandidate,
} from './utils/bpmUtils';
import {
  DjTransitionPlan,
  getInterpolatedBpmAt,
  planDjTransition,
} from './audio/djDecisionEngine';
import { AutoMixController } from './audio/autoMixController';
import { BeatSyncEngine } from './audio/beatSyncEngine';
import { QueueManager } from './audio/queueManager';
import { TransitionPlanner } from './audio/transitionPlanner';

function lazyWithRetry<T extends React.ComponentType<any>>(
  loader: () => Promise<{ default: T }>
) {
  return lazy(async () => {
    try {
      return await loader();
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 250));
      return await loader();
    }
  });
}

const loadDeckPanel = () => import('./components/DeckPanel');
const loadDualWaveformStrip = () => import('./components/DualWaveformStrip');
const loadMixerPanel = () => import('./components/MixerPanel');
const loadLibraryPanel = () => import('./components/LibraryPanel');
const loadSamplerPanel = () => import('./components/SamplerPanel');
const loadTopBar = () => import('./components/TopBar');
const loadModals = () => import('./components/Modals');
const loadAdminDashboard = () => import('./components/AdminDashboardView');
const loadLoginView = () => import('./components/LoginView');

const DeckPanel = lazyWithRetry(() => loadDeckPanel().then((m) => ({ default: m.DeckPanel })));
const DualWaveformStrip = lazyWithRetry(() =>
  loadDualWaveformStrip().then((m) => ({ default: m.DualWaveformStrip }))
);
const MixerPanel = lazyWithRetry(() => loadMixerPanel().then((m) => ({ default: m.MixerPanel })));
const LibraryPanel = lazyWithRetry(() => loadLibraryPanel().then((m) => ({ default: m.LibraryPanel })));
const SamplerPanel = lazyWithRetry(() => loadSamplerPanel().then((m) => ({ default: m.SamplerPanel })));
const TopBar = lazyWithRetry(() => loadTopBar().then((m) => ({ default: m.TopBar })));
const AiLyricsModal = lazyWithRetry(() => loadModals().then((m) => ({ default: m.AiLyricsModal })));
const AiModelModal = lazyWithRetry(() => loadModals().then((m) => ({ default: m.AiModelModal })));
const PadEditorModal = lazyWithRetry(() => loadModals().then((m) => ({ default: m.PadEditorModal })));
const StemSeparatorModal = lazyWithRetry(() => loadModals().then((m) => ({ default: m.StemSeparatorModal })));
const AdminDashboardView = lazyWithRetry(() =>
  loadAdminDashboard().then((m) => ({ default: m.AdminDashboardView }))
);
const LoginView = lazyWithRetry(() => loadLoginView().then((m) => ({ default: m.LoginView })));

import {
  clearPersistedState,
  deleteMediaBlob,
  getMediaBlob,
  loadPersistedState,
  rehydrateSamplerBanks,
  saveMediaBlob,
  saveMediaBlobsBatch,
  savePersistedState,
} from './utils/localMediaStore';
import {
  AccessRequest,
  AuthorizedClient,
  AutoDjMixStyle,
  AutoDjPhase,
  AutoDjSourceType,
  AutoDjStatus,
  ChannelEqState,
  DeckId,
  DeckSource,
  DeckState,
  DriveFolder,
  DriveMusicFile,
  IAModelConfig,
  LibraryTab,
  LyricLine,
  MixerState,
  Playlist,
  SamplerBank,
  SamplerPad,
  StemMode,
  TrackItem,
  TriggerMode,
  WorkspaceMode,
  YouTubeSearchResult,
} from './types/showlive';

function createInitialDeck(id: DeckId): DeckState {
  return {
    id,
    source: 'local',
    track: null,
    isPlaying: false,
    currentTime: 0,
    duration: 0,
    pitchSemitones: 0,
    playbackRate: 1,
    syncedBpm: null,
    cuePoint: 0,
    stemMode: 'full',
    youtubeId: null,
    youtubeTitle: null,
    isExpanded: false,
    showLyricsOverlay: true,
  };
}

export default function App() {
  const [inStudio, setInStudio] = useState(true);
  const [workspaceMode, setWorkspaceMode] = useState<WorkspaceMode>('mixer');
  const [mobileTab, setMobileTab] = useState<'decks' | 'mixer' | 'library' | 'sampler'>('decks');
  const [mobileActiveDeck, setMobileActiveDeck] = useState<DeckId>('A');
  const [libraryTab, setLibraryTab] = useState<LibraryTab>('local');
  const [playlists, setPlaylists] = useState<Playlist[]>(INITIAL_PLAYLISTS);
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null);
  const [tracks, setTracks] = useState<TrackItem[]>(INITIAL_TRACKS);

  const [deckA, setDeckA] = useState<DeckState>(() => createInitialDeck('A'));
  const [deckB, setDeckB] = useState<DeckState>(() => createInitialDeck('B'));
  const [mixer, setMixer] = useState<MixerState>({
    A: { high: 0, mid: 0, low: 0, filter: 0, volume: 1.0 },
    B: { high: 0, mid: 0, low: 0, filter: 0, volume: 1.0 },
    crossfader: 0,
    autoMixEnabled: false,
  });

  // Sampler State
  const [samplerBanks, setSamplerBanks] = useState<SamplerBank[]>(
    INITIAL_SAMPLER_BANKS
  );
  const [activeBankId, setActiveBankId] = useState<string>(
    INITIAL_SAMPLER_BANKS[0].id
  );
  const [triggerMode, setTriggerMode] = useState<TriggerMode>('one-shot');
  const [samplerCollapsed, setSamplerCollapsed] = useState(false);
  const [isSamplerDucking, setIsSamplerDucking] = useState(false);

  // YouTube Search State
  const [ytResults, setYtResults] = useState<YouTubeSearchResult[]>([]);
  const [ytLoading, setYtLoading] = useState(false);
  const [ytError, setYtError] = useState<string | null>(null);

  // Google Drive Music State
  const [driveFiles, setDriveFiles] = useState<DriveMusicFile[]>([]);
  const [driveFolders, setDriveFolders] = useState<DriveFolder[]>([]);
  const [driveSelectedFolderId, setDriveSelectedFolderId] = useState<string | null>(null);
  const [driveQuery, setDriveQuery] = useState('');
  const [driveLoading, setDriveLoading] = useState(false);
  const [driveLoadingMore, setDriveLoadingMore] = useState(false);
  const [driveNextPageToken, setDriveNextPageToken] = useState<string | null>(null);
  const [driveLoadingFileId, setDriveLoadingFileId] = useState<string | null>(null);
  const [driveError, setDriveError] = useState<string | null>(null);
  const [needsDriveAuth, setNeedsDriveAuth] = useState(() => !getDriveAccessToken());
  const [driveConnecting, setDriveConnecting] = useState(false);
  const [driveAccountEmail, setDriveAccountEmail] = useState<string | null>(null);
  const [driveHasLoaded, setDriveHasLoaded] = useState(false);

  // AI & Modals State
  const [aiConfig, setAiConfig] = useState<IAModelConfig>({
    model: 'gemini-4-hydrogen',
    language: 'es',
    autoSyncLyrics: true,
  });
  const [lyricsModalTrackId, setLyricsModalTrackId] = useState<string | null>(null);
  const [showStemModal, setShowStemModal] = useState(false);
  const [showAiConfigModal, setShowAiConfigModal] = useState(false);
  const [editingPad, setEditingPad] = useState<SamplerPad | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  // Firebase Auth & RBAC State
  const [authUser, setAuthUser] = useState<User | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [showLoginScreen, setShowLoginScreen] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const [clientRecord, setClientRecord] = useState<AuthorizedClient | null>(null);
  const [clientChecked, setClientChecked] = useState(false);
  const [accessRequest, setAccessRequest] = useState<AccessRequest | null>(null);
  const [showAdminDashboard, setShowAdminDashboard] = useState(false);

  const [autoDjSource, setAutoDjSource] = useState<{
    sourceType: AutoDjSourceType;
    playlistId: string | null;
    driveFolderId: string | null;
    label: string;
  }>({
    sourceType: 'all-local',
    playlistId: null,
    driveFolderId: null,
    label: 'Todas las pistas',
  });
  const [autoDjPhase, setAutoDjPhase] = useState<AutoDjPhase>('idle');
  const [autoDjMixStyle, setAutoDjMixStyle] = useState<AutoDjMixStyle>('coro');
  const [cuePfl, setCuePfl] = useState<Record<DeckId, boolean>>({ A: false, B: false });
  const [autoDjQueueIds, setAutoDjQueueIds] = useState<string[]>([]);
  const [autoDjNextInfo, setAutoDjNextInfo] = useState<{
    name: string | null;
    bpm: number | null;
    targetRate: number | null;
    syncModeLabel: string | null;
    mixInSec: number | null;
    suggestedMixOutSec: number | null;
    suggestedMixInSec: number | null;
  }>({
    name: null,
    bpm: null,
    targetRate: null,
    syncModeLabel: null,
    mixInSec: null,
    suggestedMixOutSec: null,
    suggestedMixInSec: null,
  });

  const libraryRef = useRef<HTMLDivElement | null>(null);
  const autoMixTimerRef = useRef<number | null>(null);
  const autoDjBeatTimerRef = useRef<number | null>(null);
  const autoDjWaitRafRef = useRef<number | null>(null);
  const autoDjMixRafRef = useRef<number | null>(null);
  const autoDjPllTimerRef = useRef<number | null>(null);
  const autoDjGlideTimerRef = useRef<number | null>(null);
  const autoDjForceBlendNowRef = useRef<(() => void) | null>(null);
  const autoDjAccelerateBlendRef = useRef(false);
  const autoTransitionDeckRef = useRef<DeckId | null>(null);
  const autoDjPlayedIdsRef = useRef<Set<string>>(new Set());
  const autoDjPlayedNamesRef = useRef<Set<string>>(new Set());
  const autoDjVisitedDriveFolderIdsRef = useRef<Set<string>>(new Set());
  const autoDjDriveAdvancePromiseRef = useRef<Promise<AutoDjPoolEntry[] | null> | null>(null);
  const autoDjPreloadKeyRef = useRef<string | null>(null);
  const standbyPlanRef = useRef<{ pairKey: string; plan: DjTransitionPlan } | null>(null);
  const deckConsumedRef = useRef<Record<DeckId, boolean>>({ A: false, B: false });
  const hydratedUidRef = useRef<string | null>(null);
  const loggedEntryForUidRef = useRef<string | null>(null);
  const cloudSaveTimerRef = useRef<number | null>(null);
  const driveReqSeqRef = useRef(0);
  const driveFailedIdsRef = useRef<Set<string>>(new Set());
  const driveDeckLoadSeqRef = useRef<Record<DeckId, number>>({ A: 0, B: 0 });
  const driveAccountEmailRef = useRef<string | null>(null);
  driveAccountEmailRef.current = driveAccountEmail;
  const driveFoldersRef = useRef(driveFolders);
  driveFoldersRef.current = driveFolders;
  const driveFilesRef = useRef(driveFiles);
  driveFilesRef.current = driveFiles;
  const driveSelectedFolderIdRef = useRef(driveSelectedFolderId);
  driveSelectedFolderIdRef.current = driveSelectedFolderId;
  const driveNextPageTokenRef = useRef(driveNextPageToken);
  driveNextPageTokenRef.current = driveNextPageToken;
  const driveQueryRef = useRef(driveQuery);
  driveQueryRef.current = driveQuery;
  const libraryTabRef = useRef(libraryTab);
  libraryTabRef.current = libraryTab;
  const playlistsRef = useRef(playlists);
  playlistsRef.current = playlists;
  const autoDjSourceRef = useRef(autoDjSource);
  autoDjSourceRef.current = autoDjSource;
  const autoDjMixStyleRef = useRef(autoDjMixStyle);
  autoDjMixStyleRef.current = autoDjMixStyle;
  const autoDjQueueIdsRef = useRef(autoDjQueueIds);
  autoDjQueueIdsRef.current = autoDjQueueIds;
  const tracksRef = useRef(tracks);
  tracksRef.current = tracks;
  const selectedPlaylistIdRef = useRef(selectedPlaylistId);
  selectedPlaylistIdRef.current = selectedPlaylistId;
  const deckARef = useRef(deckA);
  deckARef.current = deckA;
  const deckBRef = useRef(deckB);
  deckBRef.current = deckB;
  const mixerRef = useRef(mixer);
  mixerRef.current = mixer;
  const aiConfigRef = useRef(aiConfig);
  aiConfigRef.current = aiConfig;

  const clientSuspended = Boolean(clientRecord && !clientRecord.active);
  const isAuthorized = Boolean(
    authUser && authUser.emailVerified && (isAdmin || !clientSuspended)
  );

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
  }, []);

  useEffect(() => {
    if (!toastMsg) return;
    const t = setTimeout(() => setToastMsg(null), 2600);
    return () => clearTimeout(t);
  }, [toastMsg]);

  useEffect(() => audioEngine.subscribeDuckState(setIsSamplerDucking), []);

  // Listen to Firebase Auth & ID token changes (handles email verification reloads cleanly)
  useEffect(() => {
    let unsubClient: (() => void) | null = null;
    let unsubRequest: (() => void) | null = null;
    let lastIdentityKey = '';
    let disposed = false;
    let runSeq = 0;

    const unsubAuth = onIdTokenChanged(auth, async (fbUser) => {
      const nextKey = fbUser
        ? `${fbUser.uid}:${fbUser.emailVerified ? '1' : '0'}`
        : 'signed-out';

      if (nextKey === lastIdentityKey) {
        return;
      }
      lastIdentityKey = nextKey;
      const mySeq = ++runSeq;

      if (unsubClient) {
        unsubClient();
        unsubClient = null;
      }
      if (unsubRequest) {
        unsubRequest();
        unsubRequest = null;
      }

      setAuthUser(fbUser);

      if (!fbUser || !fbUser.email) {
        setIsAdmin(false);
        setClientRecord(null);
        setAccessRequest(null);
        setClientChecked(true);
        setAuthLoading(false);
        setShowAdminDashboard(false);
        hydratedUidRef.current = null;
        loggedEntryForUidRef.current = null;
        return;
      }

      setAuthError(null);
      setShowLoginScreen(false);

      if (!fbUser.emailVerified) {
        setIsAdmin(false);
        setClientRecord(null);
        setAccessRequest(null);
        setClientChecked(true);
        setAuthLoading(false);
        return;
      }

      setAuthLoading(true);
      setClientChecked(false);

      let adminFlag = false;
      try {
        adminFlag = await checkUserIsAdmin(fbUser);
      } catch {
        adminFlag = false;
      }

      if (disposed || mySeq !== runSeq) return;
      setIsAdmin(adminFlag);

      if (adminFlag) {
        setClientRecord(null);
        setClientChecked(true);
        setAuthLoading(false);
        ensureAdminClientRecord(fbUser).catch(() => {
          // Non-blocking sync
        });
        const wantsAdminUrl =
          window.location.hash === '#admin' ||
          new URLSearchParams(window.location.search).get('admin') === '1';
        if (wantsAdminUrl) {
          setShowAdminDashboard(true);
        }
        return;
      }

      unsubClient = subscribeClientAccess(
        fbUser.email,
        (clientDoc) => {
          setClientRecord(clientDoc);
          setClientChecked(true);
          setAuthLoading(false);
        },
        () => {
          setClientRecord(null);
          setClientChecked(true);
          setAuthLoading(false);
        }
      );

      unsubRequest = subscribeMyAccessRequest(fbUser.uid, setAccessRequest);
    });

    return () => {
      disposed = true;
      unsubAuth();
      if (unsubClient) unsubClient();
      if (unsubRequest) unsubRequest();
    };
  }, []);

  // Keep in-memory Google Drive auth status synced with Firebase Auth state
  useEffect(() => {
    return initDriveAuth(
      (fbUser, _token, resolvedEmail) => {
        setNeedsDriveAuth(false);
        setDriveAccountEmail(resolvedEmail || fbUser?.email || null);
      },
      () => {
        setNeedsDriveAuth(true);
        setDriveFiles([]);
        setDriveFolders([]);
        setDriveNextPageToken(null);
      }
    );
  }, []);

  // Resolve any Google redirect result (fallback when popup was blocked on standalone browser)
  useEffect(() => {
    getRedirectResult(auth)
      .then((result) => {
        if (result) {
          const cred = GoogleAuthProvider.credentialFromResult(result);
          if (cred?.accessToken) {
            setDriveAccessToken(cred.accessToken, result.user.email || null);
            setNeedsDriveAuth(false);
            setDriveAccountEmail(result.user.email || null);
          }
          try {
            if (sessionStorage.getItem(DRIVE_REDIRECT_UI_FLAG) === '1') {
              sessionStorage.removeItem(DRIVE_REDIRECT_UI_FLAG);
              setLibraryTab('drive');
              setMobileTab('library');
            }
          } catch {
            // Ignore storage errors
          }
        }
      })
      .catch((err: any) => {
        const code = String(err?.code || '');
        if (code && code !== 'auth/null-user') {
          setAuthError(
            code === 'auth/unauthorized-domain'
              ? `El dominio "${window.location.hostname}" no está autorizado en Firebase. Agrégalo en Firebase Console (proyecto tactile-cosine-j2t1j) → Authentication → Settings → Authorized domains.`
              : `No se pudo completar el acceso con Google (${code}).`
          );
          setShowLoginScreen(true);
        }
      });
  }, []);

  // Auto-open full ShowLive Studio as soon as user signs in
  useEffect(() => {
    if (!authLoading && isAuthorized && !showAdminDashboard && !inStudio) {
      setShowLoginScreen(false);
      setInStudio(true);
    }
  }, [authLoading, isAuthorized, showAdminDashboard, inStudio]);

  // Warn if an explicitly suspended client logs in
  useEffect(() => {
    if (clientChecked && !authLoading && authUser && clientSuspended) {
      showToast('Esta cuenta está suspendida en el panel de clientes.');
    }
  }, [authLoading, authUser, clientChecked, clientSuspended, showToast]);

  // Record user studio entry log once per session
  useEffect(() => {
    if (
      authUser &&
      authUser.emailVerified &&
      clientChecked &&
      !authLoading &&
      !isAdmin &&
      !clientSuspended &&
      loggedEntryForUidRef.current !== authUser.uid
    ) {
      loggedEntryForUidRef.current = authUser.uid;
      recordAuthorizedClientEntry(authUser, clientRecord).catch(() => {
        // Handled cleanly via handleFirestoreError
      });
    }
  }, [authUser, authLoading, clientChecked, clientRecord, clientSuspended, isAdmin]);

  // Rehydrate user's cloud workspace (playlists & samplers) + local IndexedDB blobs (or guest local state)
  useEffect(() => {
    if (authLoading) return;
    const targetKey = authUser && isAuthorized ? authUser.uid : 'guest';
    if (hydratedUidRef.current === targetKey) return;
    let active = true;

    (async () => {
      const uidForCloud = authUser && isAuthorized ? authUser.uid : undefined;
      const [localData, cloudData] = await Promise.all([
        loadPersistedState(uidForCloud),
        uidForCloud ? loadUserWorkspace(uidForCloud).catch(() => null) : Promise.resolve(null),
      ]);
      if (!active) return;

      if (cloudData) {
        const cloudTracks = cloudData.tracksMeta || [];
        const localTracks = localData?.tracks || [];
        const cloudMap = new Map(cloudTracks.map((t) => [t.id, t]));
        const mergedTracks: TrackItem[] = [
          ...cloudTracks,
          ...localTracks.filter((lt) => !cloudMap.has(lt.id)),
        ];
        const nextBanks =
          cloudData.samplerBanks.length > 0
            ? await rehydrateSamplerBanks(cloudData.samplerBanks)
            : localData?.samplerBanks?.length
              ? localData.samplerBanks
              : INITIAL_SAMPLER_BANKS;

        setPlaylists(cloudData.playlists || []);
        setTracks(mergedTracks);
        setSamplerBanks(nextBanks);
        setActiveBankId(
          cloudData.activeBankId || nextBanks[0]?.id || INITIAL_SAMPLER_BANKS[0].id
        );
      } else if (localData) {
        setPlaylists(localData.playlists);
        setTracks(localData.tracks);
        if (localData.samplerBanks.length > 0) {
          setSamplerBanks(localData.samplerBanks);
          setActiveBankId(localData.activeBankId || localData.samplerBanks[0].id);
        }
      } else {
        setPlaylists(INITIAL_PLAYLISTS);
        setTracks(INITIAL_TRACKS);
        setSamplerBanks(INITIAL_SAMPLER_BANKS);
        setActiveBankId(INITIAL_SAMPLER_BANKS[0].id);
      }

      hydratedUidRef.current = targetKey;
    })();

    return () => {
      active = false;
    };
  }, [authLoading, authUser, isAuthorized]);

  // Persist locally & debounced sync to Firestore whenever playlists, tracks, or sampler changes
  useEffect(() => {
    const targetKey = authUser && isAuthorized ? authUser.uid : 'guest';
    if (hydratedUidRef.current !== targetKey) return;

    savePersistedState(
      {
        playlists,
        tracks,
        samplerBanks,
        activeBankId,
      },
      authUser && isAuthorized ? authUser.uid : undefined
    );

    if (!authUser || !isAuthorized) return;

    if (cloudSaveTimerRef.current) {
      window.clearTimeout(cloudSaveTimerRef.current);
    }
    cloudSaveTimerRef.current = window.setTimeout(() => {
      saveUserWorkspace(authUser, {
        playlists,
        tracksMeta: tracks,
        samplerBanks,
        activeBankId,
      }).catch(() => {
        // Logged in firebaseService
      });
    }, 1200);

    return () => {
      if (cloudSaveTimerRef.current) {
        window.clearTimeout(cloudSaveTimerRef.current);
      }
    };
  }, [authUser, isAuthorized, playlists, tracks, samplerBanks, activeBankId]);

  const signingInRef = useRef(false);

  const handleSignInGoogle = async () => {
    if (signingInRef.current) return;
    signingInRef.current = true;
    setAuthError(null);
    setAuthNotice(null);
    try {
      const { user, email } = await signInGoogleForDrive({
        allowRedirectFallback: false,
      });
      setNeedsDriveAuth(false);
      setDriveAccountEmail(email || user.email || null);
      setShowLoginScreen(false);
    } catch (err: any) {
      const code = String(err?.code || '');
      const isStandalone = (() => {
        try {
          return window.self === window.top;
        } catch {
          return false;
        }
      })();
      if (
        isStandalone &&
        (code === 'auth/popup-blocked' ||
          code === 'auth/operation-not-supported-in-this-environment')
      ) {
        try {
          await signInWithRedirect(auth, googleProvider);
          return;
        } catch (redirectErr: any) {
          setAuthError(
            `No se pudo abrir Google (${redirectErr?.code || 'error de redirección'}).`
          );
          return;
        }
      }
      if (code === 'auth/popup-closed-by-user') {
        setAuthError('Cerraste la ventana de Google antes de completar el ingreso.');
      } else if (code === 'auth/cancelled-popup-request') {
        setAuthError('Ya hay una ventana de Google abierta. Completa el ingreso o inténtalo de nuevo.');
      } else if (code === 'auth/popup-blocked') {
        setAuthError('Tu navegador bloqueó la ventana emergente de Google. Permite popups e intenta de nuevo.');
      } else if (code === 'auth/unauthorized-domain') {
        setAuthError(
          `El dominio "${window.location.hostname}" no está autorizado en Firebase. Agrégalo en Firebase Console (proyecto tactile-cosine-j2t1j) → Authentication → Settings → Authorized domains.`
        );
      } else if (code === 'auth/operation-not-allowed') {
        setAuthError('El inicio de sesión con Google no está habilitado en Firebase Authentication.');
      } else if (code === 'auth/account-exists-with-different-credential') {
        setAuthError('Ese correo ya existe con contraseña. Inicia con Email y Password arriba.');
      } else if (code === 'auth/user-disabled') {
        setAuthError('Esta cuenta fue deshabilitada en Firebase.');
      } else if (code === 'auth/network-request-failed') {
        setAuthError('Error de red al conectar con Google. Verifica tu conexión o desactiva bloqueadores.');
      } else {
        setAuthError(
          `No se pudo iniciar sesión con Google (${code || err?.message || 'error desconocido'}).`
        );
      }
    } finally {
      signingInRef.current = false;
    }
  };

  const handleEmailSignIn = async (email: string, password: string) => {
    setAuthError(null);
    setAuthNotice(null);
    const cleanEmail = email.trim().toLowerCase();
    try {
      await signInWithEmailAndPassword(auth, cleanEmail, password);
      setShowLoginScreen(false);
    } catch (err: any) {
      const code = String(err?.code || '');
      if (
        code === 'auth/invalid-credential' ||
        code === 'auth/wrong-password' ||
        code === 'auth/user-not-found'
      ) {
        setAuthError('Correo o contraseña incorrectos (si aún no creaste clave, pulsa Regístrate o entra con Google).');
      } else if (code === 'auth/invalid-email') {
        setAuthError('Ingresa un correo electrónico válido.');
      } else if (code === 'auth/too-many-requests') {
        setAuthError('Demasiados intentos seguidos. Espera unos minutos o restablece tu contraseña.');
      } else if (code === 'auth/operation-not-allowed') {
        setAuthError(
          'El inicio con Email/Contraseña aún no está activado en Firebase (Sign-in method). Actívalo abajo o entra directo con "Iniciar sesión con Google".'
        );
      } else if (code === 'auth/network-request-failed') {
        setAuthError('Error de red al conectar. Verifica tu conexión.');
      } else {
        setAuthError(`No se pudo iniciar sesión (${code || err?.message || 'error'}).`);
      }
    }
  };

  const handleEmailRegister = async (email: string, password: string) => {
    setAuthError(null);
    setAuthNotice(null);
    const cleanEmail = email.trim().toLowerCase();
    try {
      const cred = await createUserWithEmailAndPassword(auth, cleanEmail, password);
      try {
        await sendEmailVerification(cred.user);
      } catch {
        // User can resend from LandingView
      }
      setAuthNotice('Cuenta creada. Te enviamos un correo para confirmar tu cuenta.');
      setShowLoginScreen(false);
    } catch (err: any) {
      const code = String(err?.code || '');
      if (code === 'auth/email-already-in-use') {
        setAuthError('Ese correo ya está registrado. Inicia sesión o usa "Olvidé mi contraseña".');
      } else if (code === 'auth/weak-password') {
        setAuthError('La contraseña debe tener al menos 6 caracteres.');
      } else if (code === 'auth/invalid-email') {
        setAuthError('Ingresa un correo electrónico válido.');
      } else if (code === 'auth/too-many-requests') {
        setAuthError('Demasiados intentos seguidos. Espera unos minutos antes de reintentar.');
      } else if (code === 'auth/operation-not-allowed') {
        setAuthError(
          'El registro con Email/Contraseña aún no está activado en Firebase (Sign-in method). Actívalo abajo o entra con Google.'
        );
      } else {
        setAuthError(`No se pudo crear la cuenta (${code || err?.message || 'error'}).`);
      }
    }
  };

  const handleResetPassword = async (email: string) => {
    setAuthError(null);
    setAuthNotice(null);
    const cleanEmail = email.trim().toLowerCase();
    try {
      await sendPasswordResetEmail(auth, cleanEmail);
      setAuthNotice(
        'Te enviamos un enlace a tu correo para crear o restablecer tu contraseña. Revisa Spam si no lo ves.'
      );
    } catch (err: any) {
      const code = String(err?.code || '');
      if (code === 'auth/user-not-found') {
        setAuthError('No existe una cuenta registrada con ese correo todavía. Regístrate primero o escríbenos por WhatsApp.');
      } else if (code === 'auth/invalid-email') {
        setAuthError('Ingresa un correo electrónico válido.');
      } else if (code === 'auth/too-many-requests') {
        setAuthError('Demasiados intentos seguidos. Espera unos minutos antes de reintentar.');
      } else if (code === 'auth/operation-not-allowed') {
        setAuthError('Email/Contraseña no está activado en Firebase (Sign-in method).');
      } else {
        setAuthError(`No se pudo enviar el correo (${code || err?.message || 'error'}).`);
      }
    }
  };

  const handleResendVerification = async () => {
    if (!auth.currentUser) return;
    try {
      await sendEmailVerification(auth.currentUser);
      showToast('Correo de verificación reenviado.');
    } catch {
      showToast('Espera un minuto antes de reenviar el correo.');
    }
  };

  const handleRefreshVerification = async () => {
    if (!auth.currentUser) return;
    try {
      await auth.currentUser.reload();
      await auth.currentUser.getIdToken(true);
      if (auth.currentUser.emailVerified) {
        showToast('Correo verificado correctamente.');
      } else {
        showToast('Tu correo aún no aparece verificado. Revisa tu bandeja.');
      }
    } catch {
      showToast('No se pudo verificar el estado de tu correo.');
    }
  };

  const handleSignOut = async () => {
    setDeckA((p) => ({ ...p, isPlaying: false }));
    setDeckB((p) => ({ ...p, isPlaying: false }));
    audioEngine.stopAllPads();
    clearDriveAccessToken();
    clearDriveMediaCache();
    setNeedsDriveAuth(true);
    setDriveFiles([]);
    setDriveFolders([]);
    setDriveNextPageToken(null);
    setDriveAccountEmail(null);
    setShowAdminDashboard(false);
    setShowLoginScreen(false);
    setAuthError(null);
    setAuthNotice(null);
    hydratedUidRef.current = null;
    loggedEntryForUidRef.current = null;
    await signOut(auth);
  };

  const handleSwitchAccount = async () => {
    await handleSignOut();
    setShowLoginScreen(true);
  };

  const handleRequestAccess = async () => {
    if (!authUser) return;
    try {
      await submitAccessRequest(authUser);
      showToast('Solicitud enviada al administrador');
    } catch {
      showToast('No se pudo enviar la solicitud');
    }
  };

  // Sync Mixer EQ & Crossfader to Web Audio Engine
  useEffect(() => {
    if (!inStudio) return;
    audioEngine.updateChannelEq('A', mixer.A);
    audioEngine.updateChannelEq('B', mixer.B);
    audioEngine.updateCrossfader(mixer.crossfader);
  }, [mixer, inStudio]);

  const setDeck = (id: DeckId, updater: (prev: DeckState) => DeckState) => {
    if (id === 'A') setDeckA(updater);
    else setDeckB(updater);
  };

  // Warm up lazy Studio chunks once LandingView is idle
  useEffect(() => {
    if (inStudio) return;
    const warm = () => {
      loadLoginView();
      loadTopBar();
      loadDeckPanel();
      loadMixerPanel();
      loadLibraryPanel();
      loadSamplerPanel();
    };
    const win = window as any;
    if (typeof win.requestIdleCallback === 'function') {
      const id = win.requestIdleCallback(warm, { timeout: 1500 });
      return () => win.cancelIdleCallback(id);
    }
    const timer = globalThis.setTimeout(warm, 600);
    return () => globalThis.clearTimeout(timer);
  }, [inStudio]);

  const handleOpenStudio = (initialTab: LibraryTab = 'local') => {
    audioEngine.resume();
    setShowAdminDashboard(false);
    setShowLoginScreen(false);
    setLibraryTab(initialTab);
    setInStudio(true);
    if (initialTab === 'youtube' && ytResults.length === 0) {
      handleSearchYoutube('Salsa Karaoke');
    }
  };

  // Resolve lazy local file Blob URL if track was restored from metadata-only cache
  const resolveTrackMediaUrl = useCallback(
    async (track: TrackItem): Promise<TrackItem> => {
      if (track.sourceType !== 'file' || track.audioUrl || track.videoUrl) {
        return track;
      }
      const blob = await getMediaBlob(`track:${track.id}`);
      if (!blob) return track;
      const objectUrl = URL.createObjectURL(blob);
      const updated: TrackItem = {
        ...track,
        audioUrl: track.isVideo ? undefined : objectUrl,
        videoUrl: track.isVideo ? objectUrl : undefined,
      };
      setTracks((prev) => prev.map((t) => (t.id === track.id ? updated : t)));
      return updated;
    },
    []
  );

  // Load Local Track to Deck
  const handleLoadToDeck = async (track: TrackItem, deckId: DeckId) => {
    audioEngine.resume();
    deckConsumedRef.current[deckId] = false;
    let readyTrack = await resolveTrackMediaUrl(track);
    const mediaUrl = readyTrack.videoUrl || readyTrack.audioUrl || '';
    if (
      mediaUrl &&
      (!readyTrack.bpm ||
        readyTrack.barOffsetSec === undefined ||
        readyTrack.vocalCurve === undefined ||
        readyTrack.normGainDb === undefined ||
        readyTrack.phrases === undefined)
    ) {
      const analysis = await audioEngine.analyzeAudioUrl(mediaUrl, {
        id: readyTrack.id,
        name: readyTrack.name,
        durationSec: readyTrack.durationSec,
        hintBpm: readyTrack.bpm ?? null,
      });
      if (analysis) {
        readyTrack = {
          ...readyTrack,
          bpm:
            readyTrack.sourceType === 'demo'
              ? readyTrack.bpm || analysis.detectedBpm
              : analysis.detectedBpm || readyTrack.bpm,
          musicalKey: readyTrack.musicalKey || analysis.detectedKey,
          camelotCode: analysis.camelotCode,
          introStartSec: analysis.introStartSec ?? readyTrack.introStartSec,
          outroStartSec: analysis.outroStartSec ?? readyTrack.outroStartSec,
          beatOffsetSec: analysis.beatOffsetSec ?? readyTrack.beatOffsetSec,
          barOffsetSec: analysis.barOffsetSec ?? readyTrack.barOffsetSec,
          coroStartSec: analysis.coroStartSec ?? readyTrack.coroStartSec,
          coroMixOutSec: analysis.coroMixOutSec ?? readyTrack.coroMixOutSec,
          coroDropInSec: analysis.coroDropInSec ?? readyTrack.coroDropInSec,
          mixInCueSec: analysis.mixInCueSec ?? readyTrack.mixInCueSec,
          bpmConfidence: analysis.bpmConfidence,
          gridConfidence: analysis.gridConfidence,
          keyConfidence: analysis.keyConfidence,
          structureConfidence: analysis.structureConfidence,
          hasVocalIntro: analysis.hasVocalIntro,
          isVariableTempo: analysis.isVariableTempo,
          bpmRange: analysis.bpmRange,
          segmentBpms: analysis.segmentBpms,
          grooveProfile: analysis.grooveProfile,
          normGainDb: analysis.normGainDb,
          integratedLufs: analysis.integratedLufs,
          truePeakDb: analysis.truePeakDb,
          frameStepSec: analysis.frameStepSec,
          energyCurve: analysis.energyCurve,
          bassCurve: analysis.bassCurve,
          vocalCurve: analysis.vocalCurve,
          percussionCurve: analysis.percussionCurve,
          phrases: analysis.phrases,
          breaksSec: analysis.breaksSec,
          dropsSec: analysis.dropsSec,
        };
        if (typeof analysis.normGainDb === 'number') {
          audioEngine.setDeckLoudnessNormDb(deckId, analysis.normGainDb);
        }
      }
    }

    const otherDeckId: DeckId = deckId === 'A' ? 'B' : 'A';
    const otherDeck = otherDeckId === 'A' ? deckARef.current : deckBRef.current;

    // If Auto DJ is enabled and user sends a new Song B while Song A is playing cleanly, compute transition plan & cue B
    let startAtCue = 0;
    let initialRate = 1;
    let initialSyncedBpm: number | null = null;
    if (
      mixerRef.current.autoMixEnabled &&
      otherDeck.isPlaying &&
      otherDeck.track &&
      autoTransitionDeckRef.current === null
    ) {
      const plan = planDjTransition({
        outgoing: otherDeck.track,
        incoming: readyTrack,
        currentTimeSec: otherDeck.currentTime,
        outgoingPlaybackRate: otherDeck.playbackRate ?? 1,
        mixStyle: autoDjMixStyleRef.current,
        isManual: false,
      });
      standbyPlanRef.current = {
        pairKey: `${otherDeck.track.id}->${readyTrack.id}:${autoDjMixStyleRef.current}`,
        plan,
      };
      startAtCue = plan.inCueSec;
      initialRate = plan.beatSyncAllowed ? plan.startRatio : 1;
      initialSyncedBpm =
        plan.beatSyncAllowed && plan.sync.mode !== 'fallback' ? plan.sync.targetBpm : null;
      const rateFrom = Math.max(0.5, otherDeck.playbackRate ?? 1);
      setAutoDjNextInfo((prev) => ({
        ...prev,
        name: readyTrack.name,
        bpm: readyTrack.bpm ?? null,
        targetRate: initialRate,
        syncModeLabel: `${plan.technique.toUpperCase()} · ${plan.sync.label}`,
        mixInSec: Math.max(0, Math.ceil((plan.outCueSec - otherDeck.currentTime) / rateFrom)),
        suggestedMixOutSec: plan.outCueSec,
        suggestedMixInSec: plan.inCueSec,
      }));
    }

    setDeck(deckId, (prev) => ({
      ...prev,
      source: 'local',
      track: readyTrack,
      isPlaying: false,
      currentTime: startAtCue,
      duration: readyTrack.durationSec,
      playbackRate: initialRate,
      syncedBpm: initialSyncedBpm,
      cuePoint: readyTrack.introStartSec ?? startAtCue,
      showLyricsOverlay: aiConfigRef.current.autoSyncLyrics && readyTrack.hasAiLyrics,
    }));
    if (mixerRef.current.autoMixEnabled && !otherDeck.isPlaying) {
      ensureOppositeDeckQueued(deckId, readyTrack, false);
    }
    setMobileActiveDeck(deckId);
    showToast(`Cargado en Deck ${deckId}: ${readyTrack.name}`);
  };

  type AutoDjPoolEntry =
    | {
        kind: 'local';
        id: string;
        name: string;
        bpm: number | null;
        musicalKey?: string;
        track: TrackItem;
      }
    | {
        kind: 'drive';
        id: string;
        name: string;
        bpm: number | null;
        musicalKey?: string;
        driveFile: DriveMusicFile;
      };

  const getAutoDjPool = useCallback(
    (
      referenceTrack?: TrackItem | null,
      overrideSource?: {
        sourceType: AutoDjSourceType;
        playlistId?: string | null;
        driveFolderId?: string | null;
      },
      overrideTracks?: TrackItem[]
    ): AutoDjPoolEntry[] => {
      const src = overrideSource ?? autoDjSourceRef.current;

      if (src.sourceType === 'drive' && driveFilesRef.current.length > 0) {
        const playableDriveFiles = driveFilesRef.current.filter(
          (f) => !driveFailedIdsRef.current.has(`drive-${f.id}`)
        );
        const candidates =
          playableDriveFiles.length > 0 ? playableDriveFiles : driveFilesRef.current;
        return candidates.map((f) => {
          const cachedMeta = getCachedDriveTrackAnalysis(f.id);
          return {
            kind: 'drive' as const,
            id: `drive-${f.id}`,
            name: f.name,
            bpm: cachedMeta?.bpm ?? extractBpmFromTrackName(f.name),
            musicalKey: cachedMeta?.musicalKey,
            driveFile: f,
          };
        });
      }

      if (src.sourceType === 'queue') {
        const allTracks = overrideTracks ?? tracksRef.current;
        const mapById = new Map(allTracks.map((t) => [t.id, t]));
        const ordered = autoDjQueueIdsRef.current
          .map((id) => mapById.get(id))
          .filter((t): t is TrackItem => Boolean(t));
        const list = ordered.length > 0 ? ordered : allTracks;
        return list.map((t) => ({
          kind: 'local' as const,
          id: t.id,
          name: t.name,
          bpm: t.bpm ?? extractBpmFromTrackName(t.name),
          musicalKey: t.musicalKey,
          track: t,
        }));
      }

      const allTracks = overrideTracks ?? tracksRef.current;
      const plId =
        src.sourceType === 'playlist'
          ? src.playlistId ?? selectedPlaylistIdRef.current ?? referenceTrack?.playlistIds?.[0] ?? null
          : src.sourceType === 'all-local'
          ? null
          : selectedPlaylistIdRef.current ?? referenceTrack?.playlistIds?.[0] ?? null;

      const filtered =
        plId && allTracks.some((t) => t.playlistIds.includes(plId))
          ? allTracks.filter((t) => t.playlistIds.includes(plId))
          : allTracks;

      return filtered.map((t) => ({
        kind: 'local' as const,
        id: t.id,
        name: t.name,
        bpm: t.bpm ?? extractBpmFromTrackName(t.name),
        musicalKey: t.musicalKey,
        track: t,
      }));
    },
    []
  );

  const markAutoDjPlayed = useCallback(
    (item?: { id?: string | null; name?: string | null } | null) => {
      if (!item) return;
      if (item.id) autoDjPlayedIdsRef.current.add(item.id);
      const norm = normalizeTrackNameKey(item.name);
      if (norm) autoDjPlayedNamesRef.current.add(norm);
    },
    []
  );

  const buildDrivePoolEntries = useCallback((files: DriveMusicFile[]): AutoDjPoolEntry[] => {
    const playable = files.filter((f) => !driveFailedIdsRef.current.has(`drive-${f.id}`));
    const list = playable.length > 0 ? playable : files;
    return list.map((f) => {
      const cachedMeta = getCachedDriveTrackAnalysis(f.id);
      return {
        kind: 'drive' as const,
        id: `drive-${f.id}`,
        name: f.name,
        bpm: cachedMeta?.bpm ?? extractBpmFromTrackName(f.name),
        musicalKey: cachedMeta?.musicalKey,
        driveFile: f,
      };
    });
  }, []);

  const hasFreshUnplayedCandidate = useCallback(
    (entries: AutoDjPoolEntry[], activeTrack?: TrackItem | null): boolean => {
      const activeNorm = normalizeTrackNameKey(activeTrack?.name);
      return entries.some((entry) => {
        if (driveFailedIdsRef.current.has(entry.id)) return false;
        if (activeTrack?.id && entry.id === activeTrack.id) return false;
        if (autoDjPlayedIdsRef.current.has(entry.id)) return false;
        const norm = normalizeTrackNameKey(entry.name);
        if (norm) {
          if (activeNorm && norm === activeNorm) return false;
          if (autoDjPlayedNamesRef.current.has(norm)) return false;
        }
        return true;
      });
    },
    []
  );

  const advanceDrivePoolToNextPageOrFolder = useCallback(
    async (activeTrack?: TrackItem | null): Promise<AutoDjPoolEntry[] | null> => {
      if (autoDjDriveAdvancePromiseRef.current) {
        return autoDjDriveAdvancePromiseRef.current;
      }

      const task = (async (): Promise<AutoDjPoolEntry[] | null> => {
        const token = getDriveAccessToken();
        if (!token) return null;

        const currentFolderId =
          autoDjSourceRef.current.driveFolderId ?? driveSelectedFolderIdRef.current ?? null;
        autoDjVisitedDriveFolderIdsRef.current.add(currentFolderId ?? '__ROOT__');

        // 1. Load remaining pages in current Drive view/folder before leaving it
        let nextToken = driveNextPageTokenRef.current;
        let accumulatedFiles = driveFilesRef.current;
        let pageGuard = 0;
        while (nextToken && pageGuard < 3) {
          pageGuard++;
          try {
            const folderIds = currentFolderId
              ? getDescendantFolderIds(currentFolderId, driveFoldersRef.current)
              : undefined;
            const pageRes = await listDriveMusicFiles(token, {
              query: driveQueryRef.current,
              folderId: currentFolderId,
              folderIds,
              pageToken: nextToken,
            });
            const existingIds = new Set(accumulatedFiles.map((f) => f.id));
            const newFiles = pageRes.files.filter((f) => !existingIds.has(f.id));
            accumulatedFiles = [...accumulatedFiles, ...newFiles];
            driveFilesRef.current = accumulatedFiles;
            setDriveFiles(accumulatedFiles);
            nextToken = pageRes.nextPageToken;
            driveNextPageTokenRef.current = nextToken;
            setDriveNextPageToken(nextToken);

            const entries = buildDrivePoolEntries(accumulatedFiles);
            if (hasFreshUnplayedCandidate(entries, activeTrack)) {
              return entries;
            }
          } catch (err) {
            if (err instanceof DriveAuthError) {
              clearDriveAccessToken();
              setNeedsDriveAuth(true);
            }
            break;
          }
        }

        // 2. Ensure full Drive folder tree is known, then open another unvisited genre folder
        let allFolders = driveFoldersRef.current;
        if (allFolders.length === 0) {
          try {
            allFolders = await listDriveFolders(token);
            driveFoldersRef.current = allFolders;
            setDriveFolders(allFolders);
          } catch (err) {
            if (err instanceof DriveAuthError) {
              clearDriveAccessToken();
              setNeedsDriveAuth(true);
              return null;
            }
          }
        }

        const rankedFolders = orderNextDriveFolders(
          allFolders,
          currentFolderId,
          autoDjVisitedDriveFolderIdsRef.current
        );

        const candidateTargets: Array<{ id: string | null; key: string; name: string }> =
          rankedFolders.map((f) => ({ id: f.id, key: f.id, name: f.name }));

        if (
          currentFolderId !== null &&
          !autoDjVisitedDriveFolderIdsRef.current.has('__ROOT__')
        ) {
          candidateTargets.push({
            id: null,
            key: '__ROOT__',
            name: 'Otras carpetas de Drive',
          });
        }

        for (const target of candidateTargets.slice(0, 14)) {
          autoDjVisitedDriveFolderIdsRef.current.add(target.key);
          try {
            const folderIds = target.id
              ? getDescendantFolderIds(target.id, allFolders)
              : undefined;
            let folderRes = await listDriveMusicFiles(token, {
              query: '',
              folderId: target.id,
              folderIds,
              pageSize: 250,
            });
            let folderFiles = folderRes.files;
            let entries = buildDrivePoolEntries(folderFiles);

            // If page 1 only had already-played songs, peek at page 2 before skipping folder
            if (!hasFreshUnplayedCandidate(entries, activeTrack) && folderRes.nextPageToken) {
              const p2 = await listDriveMusicFiles(token, {
                query: '',
                folderId: target.id,
                folderIds,
                pageToken: folderRes.nextPageToken,
                pageSize: 250,
              });
              const seen = new Set(folderFiles.map((f) => f.id));
              folderFiles = [...folderFiles, ...p2.files.filter((f) => !seen.has(f.id))];
              folderRes = { ...folderRes, nextPageToken: p2.nextPageToken };
              entries = buildDrivePoolEntries(folderFiles);
            }

            if (hasFreshUnplayedCandidate(entries, activeTrack)) {
              driveFilesRef.current = folderFiles;
              setDriveFiles(folderFiles);
              driveNextPageTokenRef.current = folderRes.nextPageToken;
              setDriveNextPageToken(folderRes.nextPageToken);
              driveQueryRef.current = '';
              setDriveQuery('');
              driveSelectedFolderIdRef.current = target.id;
              setDriveSelectedFolderId(target.id);

              const nextSource = {
                sourceType: 'drive' as const,
                playlistId: null,
                driveFolderId: target.id,
                label: target.name,
              };
              autoDjSourceRef.current = nextSource;
              setAutoDjSource(nextSource);

              showToast(
                `Carpeta completada — abriendo "${target.name}" en tu Drive para seguir mezclando`
              );
              return entries;
            }
          } catch (err) {
            if (err instanceof DriveAuthError) {
              clearDriveAccessToken();
              setNeedsDriveAuth(true);
              return null;
            }
            // Skip unreadable folder and try next genre folder
          }
        }

        return null;
      })();

      autoDjDriveAdvancePromiseRef.current = task;
      try {
        return await task;
      } finally {
        if (autoDjDriveAdvancePromiseRef.current === task) {
          autoDjDriveAdvancePromiseRef.current = null;
        }
      }
    },
    [buildDrivePoolEntries, hasFreshUnplayedCandidate, showToast]
  );

  const selectNextAutoDjCandidate = useCallback(
    (
      pool: AutoDjPoolEntry[],
      opts: {
        currentId: string | null;
        currentName?: string | null;
        excludeId?: string | null;
        excludeName?: string | null;
        outgoingBpm: number | null;
        outgoingKey?: string;
        playedIds: Set<string>;
        playedNames?: Set<string>;
      }
    ) => {
      return QueueManager.pickNext(pool, {
        ...opts,
        orderedQueueIds: autoDjQueueIdsRef.current,
        isDriveSession: autoDjSourceRef.current.sourceType === 'drive',
      });
    },
    []
  );

  const computeTrackMixOutSec = useCallback(
    (track: TrackItem | null | undefined, duration: number, style: AutoDjMixStyle): number => {
      if (!duration || duration <= 5) return Math.max(2, (duration || 8) * 0.65);
      const durationMode = TransitionPlanner.resolveDurationModeFromMixStyle(style);
      const windowSpec = TransitionPlanner.computePlaytimeWindow(track, duration, durationMode);

      let rawTarget: number | null = null;
      if (style === 'any') {
        rawTarget = windowSpec.targetOutSec;
      } else if (style === 'coro') {
        const lyricChorus = extractChorusFromLyrics(track?.lyrics);
        const lyricTarget =
          lyricChorus.lastChorusEndSec ??
          (lyricChorus.lastChorusSec !== null ? lyricChorus.lastChorusSec + 10 : null);
        if (lyricTarget !== null && lyricTarget >= windowSpec.minOutSec && lyricTarget <= windowSpec.maxOutSec) {
          rawTarget = lyricTarget;
        } else if (
          track?.coroMixOutSec !== undefined &&
          track.coroMixOutSec >= windowSpec.minOutSec &&
          track.coroMixOutSec <= windowSpec.maxOutSec
        ) {
          rawTarget = track.coroMixOutSec;
        }
      }

      if (
        rawTarget === null &&
        track?.outroStartSec !== undefined &&
        track.outroStartSec >= windowSpec.minOutSec &&
        track.outroStartSec <= windowSpec.maxOutSec
      ) {
        rawTarget = track.outroStartSec;
      }

      if (rawTarget === null) {
        rawTarget = windowSpec.targetOutSec;
      }

      const bpm = track?.bpm;
      if (bpm && bpm > 40) {
        const barSec = (60 / bpm) * 4;
        const barOff = track?.barOffsetSec ?? track?.beatOffsetSec ?? track?.introStartSec ?? 0;
        const k = Math.round((rawTarget - barOff) / barSec);
        const snapped = barOff + k * barSec;
        if (snapped >= windowSpec.minOutSec && snapped <= windowSpec.maxOutSec) {
          return Number(snapped.toFixed(3));
        }
      }

      return Number(rawTarget.toFixed(3));
    },
    []
  );

  const resolveAutoDjEntryToTrack = useCallback(
    async (entry: AutoDjPoolEntry): Promise<TrackItem | null> => {
      if (entry.kind === 'local') {
        const ready = await resolveTrackMediaUrl(entry.track);
        const mediaUrl = ready.videoUrl || ready.audioUrl || '';
        if (
          mediaUrl &&
          (!ready.bpm ||
            ready.introStartSec === undefined ||
            ready.outroStartSec === undefined ||
            ready.barOffsetSec === undefined ||
            ready.coroMixOutSec === undefined ||
            ready.mixInCueSec === undefined ||
            ready.phrases === undefined)
        ) {
          const analysis = await audioEngine.analyzeAudioUrl(mediaUrl, {
            id: ready.id,
            name: ready.name,
            durationSec: ready.durationSec,
            hintBpm: ready.bpm ?? null,
          });
          if (analysis) {
            const calibratedBpm =
              ready.sourceType === 'demo'
                ? ready.bpm || analysis.detectedBpm
                : analysis.detectedBpm || ready.bpm;
            const enriched: TrackItem = {
              ...ready,
              bpm: calibratedBpm,
              musicalKey: ready.musicalKey || analysis.detectedKey,
              camelotCode: analysis.camelotCode,
              introStartSec: analysis.introStartSec ?? ready.introStartSec,
              outroStartSec: analysis.outroStartSec ?? ready.outroStartSec,
              beatOffsetSec: analysis.beatOffsetSec ?? ready.beatOffsetSec,
              barOffsetSec: analysis.barOffsetSec ?? ready.barOffsetSec,
              coroStartSec: analysis.coroStartSec ?? ready.coroStartSec,
              coroMixOutSec: analysis.coroMixOutSec ?? ready.coroMixOutSec,
              coroDropInSec: analysis.coroDropInSec ?? ready.coroDropInSec,
              mixInCueSec: analysis.mixInCueSec ?? ready.mixInCueSec,
              bpmConfidence: analysis.bpmConfidence,
              gridConfidence: analysis.gridConfidence,
              keyConfidence: analysis.keyConfidence,
              structureConfidence: analysis.structureConfidence,
              hasVocalIntro: analysis.hasVocalIntro,
              isVariableTempo: analysis.isVariableTempo,
              bpmRange: analysis.bpmRange,
              segmentBpms: analysis.segmentBpms,
              grooveProfile: analysis.grooveProfile,
              normGainDb: analysis.normGainDb,
              integratedLufs: analysis.integratedLufs,
              truePeakDb: analysis.truePeakDb,
              frameStepSec: analysis.frameStepSec,
              energyCurve: analysis.energyCurve,
              bassCurve: analysis.bassCurve,
              vocalCurve: analysis.vocalCurve,
              percussionCurve: analysis.percussionCurve,
              phrases: analysis.phrases,
              breaksSec: analysis.breaksSec,
              dropsSec: analysis.dropsSec,
            };
            setTracks((prev) => prev.map((t) => (t.id === enriched.id ? enriched : t)));
            return enriched;
          }
        }
        return ready;
      }

      const token = getDriveAccessToken();
      if (!token) {
        setNeedsDriveAuth(true);
        return null;
      }

      try {
        const { objectUrl, durationSec, isVideo } = await downloadDriveMediaObjectUrl(
          token,
          entry.driveFile
        );
        const parsedBpm = hasExplicitBpmTag(entry.driveFile.name)
          ? extractBpmFromTrackName(entry.driveFile.name)
          : null;
        const cachedMeta = getCachedDriveTrackAnalysis(entry.driveFile.id);
        const analysis = await audioEngine.analyzeAudioUrl(objectUrl, {
          id: `drive-${entry.driveFile.id}`,
          name: entry.driveFile.name,
          durationSec,
          hintBpm: parsedBpm ?? cachedMeta?.bpm ?? null,
        });
        const calibratedBpm =
          analysis?.detectedBpm ?? parsedBpm ?? cachedMeta?.bpm ?? undefined;
        if (analysis) {
          setCachedDriveTrackAnalysis(entry.driveFile.id, {
            bpm: calibratedBpm ?? analysis.detectedBpm,
            musicalKey: analysis.detectedKey,
            introStartSec: analysis.introStartSec,
            outroStartSec: analysis.outroStartSec,
            beatOffsetSec: analysis.beatOffsetSec,
            barOffsetSec: analysis.barOffsetSec,
            coroStartSec: analysis.coroStartSec,
            coroMixOutSec: analysis.coroMixOutSec,
            coroDropInSec: analysis.coroDropInSec,
            mixInCueSec: analysis.mixInCueSec,
          });
        }
        return {
          id: `drive-${entry.driveFile.id}`,
          name: entry.driveFile.name,
          bpm: calibratedBpm,
          musicalKey: analysis?.detectedKey ?? cachedMeta?.musicalKey,
          camelotCode: analysis?.camelotCode,
          durationSec,
          sourceType: 'file',
          audioUrl: isVideo ? undefined : objectUrl,
          videoUrl: isVideo ? objectUrl : undefined,
          isVideo,
          playlistIds: [],
          hasAiLyrics: false,
          introStartSec: analysis?.introStartSec ?? cachedMeta?.introStartSec,
          outroStartSec: analysis?.outroStartSec ?? cachedMeta?.outroStartSec,
          beatOffsetSec: analysis?.beatOffsetSec ?? cachedMeta?.beatOffsetSec,
          barOffsetSec: analysis?.barOffsetSec ?? cachedMeta?.barOffsetSec,
          coroStartSec: analysis?.coroStartSec ?? cachedMeta?.coroStartSec,
          coroMixOutSec: analysis?.coroMixOutSec ?? cachedMeta?.coroMixOutSec,
          coroDropInSec: analysis?.coroDropInSec ?? cachedMeta?.coroDropInSec,
          mixInCueSec: analysis?.mixInCueSec ?? cachedMeta?.mixInCueSec,
          bpmConfidence: analysis?.bpmConfidence,
          gridConfidence: analysis?.gridConfidence,
          keyConfidence: analysis?.keyConfidence,
          structureConfidence: analysis?.structureConfidence,
          hasVocalIntro: analysis?.hasVocalIntro,
          isVariableTempo: analysis?.isVariableTempo,
          bpmRange: analysis?.bpmRange,
          segmentBpms: analysis?.segmentBpms,
          grooveProfile: analysis?.grooveProfile,
          normGainDb: analysis?.normGainDb,
          integratedLufs: analysis?.integratedLufs,
          truePeakDb: analysis?.truePeakDb,
          frameStepSec: analysis?.frameStepSec,
          energyCurve: analysis?.energyCurve,
          bassCurve: analysis?.bassCurve,
          vocalCurve: analysis?.vocalCurve,
          percussionCurve: analysis?.percussionCurve,
          phrases: analysis?.phrases,
          breaksSec: analysis?.breaksSec,
          dropsSec: analysis?.dropsSec,
        };
      } catch (err: any) {
        if (err instanceof DriveAuthError) {
          clearDriveAccessToken();
          setNeedsDriveAuth(true);
          showToast(err.message);
        } else {
          driveFailedIdsRef.current.add(entry.id);
          autoDjPlayedIdsRef.current.add(entry.id);
          showToast(
            err?.message ||
              `No se pudo reproducir "${entry.driveFile.name}" de Drive; saltando pista`
          );
        }
        return null;
      }
    },
    [resolveTrackMediaUrl, showToast]
  );

  const loadPoolTrackToDeck = useCallback(
    async (
      deckId: DeckId,
      track: TrackItem,
      autoPlay: boolean,
      syncRatio = 1,
      syncedBpm: number | null = null,
      overrideStartCue?: number
    ): Promise<TrackItem> => {
      deckConsumedRef.current[deckId] = false;
      const ready = await resolveTrackMediaUrl(track);
      const startCue = overrideStartCue ?? ready.introStartSec ?? 0;
      setDeck(deckId, (prev) => ({
        ...prev,
        source: 'local',
        track: ready,
        isPlaying: autoPlay,
        currentTime: startCue,
        duration: ready.durationSec,
        playbackRate: syncRatio,
        syncedBpm,
        cuePoint: startCue,
        showLyricsOverlay: aiConfigRef.current.autoSyncLyrics && ready.hasAiLyrics,
      }));
      return ready;
    },
    [resolveTrackMediaUrl]
  );

  const ensureOppositeDeckQueued = useCallback(
    async (
      activeDeckId: DeckId,
      activeTrack?: TrackItem | null,
      forceReplace = false,
      overrideSource?: {
        sourceType: AutoDjSourceType;
        playlistId?: string | null;
        driveFolderId?: string | null;
      },
      overrideTargetBpm?: number | null
    ) => {
      const otherDeckId: DeckId = activeDeckId === 'A' ? 'B' : 'A';
      const otherDeck = otherDeckId === 'A' ? deckARef.current : deckBRef.current;
      const activeDeck = activeDeckId === 'A' ? deckARef.current : deckBRef.current;
      if (!forceReplace && otherDeck.isPlaying) return;

      let pool = getAutoDjPool(activeTrack, overrideSource);
      const isDriveSession =
        (overrideSource?.sourceType ?? autoDjSourceRef.current.sourceType) === 'drive';
      const activeNormName = normalizeTrackNameKey(activeTrack?.name);
      const otherNormName = normalizeTrackNameKey(otherDeck.track?.name);
      const hasDifferentNameInPool = pool.some((entry) => {
        const key = normalizeTrackNameKey(entry.name);
        return Boolean(key) && key !== activeNormName;
      });
      const otherIsDuplicateOrPlayed =
        Boolean(otherDeck.track && otherNormName && (hasDifferentNameInPool || isDriveSession)) &&
        ((Boolean(activeNormName) && otherNormName === activeNormName) ||
          (Boolean(activeTrack?.id) && otherDeck.track?.id === activeTrack?.id) ||
          autoDjPlayedNamesRef.current.has(otherNormName) ||
          (Boolean(otherDeck.track?.id) && autoDjPlayedIdsRef.current.has(otherDeck.track!.id)));

      const isOtherEmptyOrDone =
        forceReplace ||
        otherIsDuplicateOrPlayed ||
        (!otherDeck.track && !otherDeck.youtubeId) ||
        (otherDeck.source === 'local' && deckConsumedRef.current[otherDeckId]);

      if (!isOtherEmptyOrDone) return;

      markAutoDjPlayed(activeTrack);
      const activeEffectiveBpm =
        overrideTargetBpm && overrideTargetBpm > 40
          ? overrideTargetBpm
          : activeTrack?.bpm
          ? activeTrack.bpm * (activeDeck.playbackRate ?? 1)
          : activeTrack?.name
          ? extractBpmFromTrackName(activeTrack.name)
          : null;

      let remainingPool = pool;
      if (isDriveSession && !hasFreshUnplayedCandidate(remainingPool, activeTrack)) {
        const rotatedPool = await advanceDrivePoolToNextPageOrFolder(activeTrack);
        if (rotatedPool && rotatedPool.length > 0) {
          pool = rotatedPool;
          remainingPool = rotatedPool;
        }
      }

      const maxAttempts = Math.min(4, Math.max(1, remainingPool.length));
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        let pick = selectNextAutoDjCandidate(remainingPool, {
          currentId: activeTrack?.id || null,
          currentName: activeTrack?.name || null,
          excludeId: forceReplace || otherIsDuplicateOrPlayed ? otherDeck.track?.id || null : null,
          excludeName: forceReplace || otherIsDuplicateOrPlayed ? otherDeck.track?.name || null : null,
          outgoingBpm: activeEffectiveBpm,
          outgoingKey: activeTrack?.musicalKey,
          playedIds: autoDjPlayedIdsRef.current,
          playedNames: autoDjPlayedNamesRef.current,
        });
        if (!pick) return;

        if (pick.resetCycle && isDriveSession) {
          const rotatedPool = await advanceDrivePoolToNextPageOrFolder(activeTrack);
          if (rotatedPool && rotatedPool.length > 0) {
            remainingPool = rotatedPool;
            const rotatedPick = selectNextAutoDjCandidate(remainingPool, {
              currentId: activeTrack?.id || null,
              currentName: activeTrack?.name || null,
              excludeId: forceReplace || otherIsDuplicateOrPlayed ? otherDeck.track?.id || null : null,
              excludeName: forceReplace || otherIsDuplicateOrPlayed ? otherDeck.track?.name || null : null,
              outgoingBpm: activeEffectiveBpm,
              outgoingKey: activeTrack?.musicalKey,
              playedIds: autoDjPlayedIdsRef.current,
              playedNames: autoDjPlayedNamesRef.current,
            });
            if (rotatedPick) pick = rotatedPick;
          }
        }

        if (pick.resetCycle) {
          autoDjPlayedIdsRef.current.clear();
          autoDjPlayedNamesRef.current.clear();
          if (isDriveSession) {
            autoDjVisitedDriveFolderIdsRef.current.clear();
            autoDjVisitedDriveFolderIdsRef.current.add(
              autoDjSourceRef.current.driveFolderId ?? driveSelectedFolderIdRef.current ?? '__ROOT__'
            );
          }
          markAutoDjPlayed(activeTrack);
        }

        const preloadKey = `${otherDeckId}:${pick.item.id}`;
        if (autoDjPreloadKeyRef.current === preloadKey) return;
        autoDjPreloadKeyRef.current = preloadKey;

        setAutoDjNextInfo((prev) => ({
          ...prev,
          name: pick.item.name,
          bpm: pick.sync.incomingBaseBpm || pick.item.bpm || null,
          targetRate: pick.sync.ratio,
          syncModeLabel: pick.sync.label,
        }));

        try {
          const resolved = await resolveAutoDjEntryToTrack(pick.item);
          if (!resolved) {
            if (!getDriveAccessToken() && pick.item.kind === 'drive') {
              return;
            }
            remainingPool = remainingPool.filter((entry) => entry.id !== pick.item.id);
            if (remainingPool.length === 0) {
              if (isDriveSession) {
                const rotatedPool = await advanceDrivePoolToNextPageOrFolder(activeTrack);
                if (rotatedPool && rotatedPool.length > 0) {
                  remainingPool = rotatedPool;
                  continue;
                }
              }
              return;
            }
            continue;
          }

          // Re-check if the deck was touched while downloading
          const latestOther = otherDeckId === 'A' ? deckARef.current : deckBRef.current;
          if (latestOther.isPlaying && !forceReplace) return;

          const refinedSync = computeTempoSync(
            activeEffectiveBpm,
            resolved.bpm ?? extractBpmFromTrackName(resolved.name)
          );

          // Reset standby deck EQ cleanly so it's ready for a club transition
          setMixer((prev) => ({
            ...prev,
            [otherDeckId]: { high: 0, mid: 0, low: 0, filter: 0, volume: 1.0 },
          }));

          const outForPlan: TrackItem = activeTrack || {
            id: `temp-${activeDeckId}`,
            name: activeDeck.track?.name || 'Track',
            bpm: activeEffectiveBpm || 100,
            durationSec: activeDeck.duration || 180,
            sourceType: 'file',
            playlistIds: [],
            hasAiLyrics: false,
          };

          const standbyPlan = planDjTransition({
            outgoing: outForPlan,
            incoming: resolved,
            currentTimeSec: activeDeck.currentTime,
            outgoingPlaybackRate: activeDeck.playbackRate ?? 1,
            mixStyle: autoDjMixStyleRef.current,
            isManual: false,
          });
          standbyPlanRef.current = {
            pairKey: `${outForPlan.id}->${resolved.id}:${autoDjMixStyleRef.current}`,
            plan: standbyPlan,
          };

          const mixCueSec = standbyPlan.inCueSec;
          const standbyRate = standbyPlan.beatSyncAllowed ? standbyPlan.startRatio : 1;
          const standbySyncedBpm =
            standbyPlan.beatSyncAllowed && standbyPlan.sync.mode !== 'fallback'
              ? standbyPlan.sync.targetBpm
              : null;

          const loaded = await loadPoolTrackToDeck(
            otherDeckId,
            resolved,
            false,
            standbyRate,
            standbySyncedBpm,
            mixCueSec
          );
          if (typeof loaded.normGainDb === 'number') {
            audioEngine.setDeckLoudnessNormDb(otherDeckId, loaded.normGainDb);
          }

          const readyMixCueSec = mixCueSec;
          const mediaSrc = loaded.videoUrl || loaded.audioUrl || null;
          await audioEngine.waitForDeckReadyAndSeek(
            otherDeckId,
            readyMixCueSec,
            standbyRate,
            true,
            mediaSrc
          );

          const rateFrom = Math.max(0.5, activeDeck.playbackRate ?? 1);
          setAutoDjNextInfo((prev) => ({
            ...prev,
            name: loaded.name,
            bpm: loaded.bpm ?? refinedSync.incomingBaseBpm ?? null,
            targetRate: standbyRate,
            syncModeLabel: `${standbyPlan.technique.toUpperCase()} · ${standbyPlan.sync.label}`,
            mixInSec: activeDeck.isPlaying
              ? Math.max(0, Math.ceil((standbyPlan.outCueSec - activeDeck.currentTime) / rateFrom))
              : prev.mixInSec,
            suggestedMixOutSec: standbyPlan.outCueSec,
            suggestedMixInSec: readyMixCueSec,
          }));
          return;
        } finally {
          if (autoDjPreloadKeyRef.current === preloadKey) {
            autoDjPreloadKeyRef.current = null;
          }
        }
      }
    },
    [
      advanceDrivePoolToNextPageOrFolder,
      getAutoDjPool,
      hasFreshUnplayedCandidate,
      loadPoolTrackToDeck,
      markAutoDjPlayed,
      resolveAutoDjEntryToTrack,
      selectNextAutoDjCandidate,
    ]
  );

  const handleDeckTrackAnalysis = useCallback(
    (
      deckId: DeckId,
      analysis: {
        trackId: string;
        detectedBpm: number;
        introStartSec: number;
        outroStartSec: number;
        beatOffsetSec: number;
        barOffsetSec: number;
        coroStartSec: number;
        coroMixOutSec: number;
        coroDropInSec: number;
        mixInCueSec: number;
        detectedKey?: string;
        camelotCode?: string;
        bpmConfidence?: number;
        gridConfidence?: number;
        keyConfidence?: number;
        structureConfidence?: number;
        hasVocalIntro?: boolean;
        isVariableTempo?: boolean;
        bpmRange?: [number, number];
        segmentBpms?: Array<{ timeSec: number; bpm: number; clarity: number }>;
        grooveProfile?: TrackItem['grooveProfile'];
        normGainDb?: number;
        integratedLufs?: number;
        truePeakDb?: number;
        frameStepSec?: number;
        energyCurve?: number[];
        bassCurve?: number[];
        vocalCurve?: number[];
        percussionCurve?: number[];
        phrases?: TrackItem['phrases'];
        breaksSec?: number[];
        dropsSec?: number[];
      }
    ) => {
      setDeck(deckId, (prev) => {
        if (!prev.track || prev.track.id !== analysis.trackId) return prev;
        const nextBpm =
          prev.track.sourceType === 'demo'
            ? prev.track.bpm || analysis.detectedBpm
            : analysis.detectedBpm || prev.track.bpm;
        const rate = prev.playbackRate ?? 1;
        return {
          ...prev,
          syncedBpm:
            Math.abs(rate - 1) <= 0.004 || !nextBpm
              ? null
              : Math.round(nextBpm * rate * 10) / 10,
          track: {
            ...prev.track,
            bpm: nextBpm,
            musicalKey: prev.track.musicalKey || analysis.detectedKey,
            camelotCode: analysis.camelotCode ?? prev.track.camelotCode,
            introStartSec: prev.track.sourceType === 'demo' ? (prev.track.introStartSec ?? analysis.introStartSec) : (analysis.introStartSec ?? prev.track.introStartSec),
            outroStartSec: prev.track.sourceType === 'demo' ? (prev.track.outroStartSec ?? analysis.outroStartSec) : (analysis.outroStartSec ?? prev.track.outroStartSec),
            beatOffsetSec: prev.track.sourceType === 'demo' ? (prev.track.beatOffsetSec ?? analysis.beatOffsetSec) : (analysis.beatOffsetSec ?? prev.track.beatOffsetSec),
            barOffsetSec: prev.track.sourceType === 'demo' ? (prev.track.barOffsetSec ?? analysis.barOffsetSec) : (analysis.barOffsetSec ?? prev.track.barOffsetSec),
            coroStartSec: prev.track.sourceType === 'demo' ? (prev.track.coroStartSec ?? analysis.coroStartSec) : (analysis.coroStartSec ?? prev.track.coroStartSec),
            coroMixOutSec: prev.track.sourceType === 'demo' ? (prev.track.coroMixOutSec ?? analysis.coroMixOutSec) : (analysis.coroMixOutSec ?? prev.track.coroMixOutSec),
            coroDropInSec: prev.track.sourceType === 'demo' ? (prev.track.coroDropInSec ?? analysis.coroDropInSec) : (analysis.coroDropInSec ?? prev.track.coroDropInSec),
            mixInCueSec: prev.track.sourceType === 'demo' ? (prev.track.mixInCueSec ?? analysis.mixInCueSec) : (analysis.mixInCueSec ?? prev.track.mixInCueSec),
            bpmConfidence: analysis.bpmConfidence ?? prev.track.bpmConfidence,
            gridConfidence: analysis.gridConfidence ?? prev.track.gridConfidence,
            keyConfidence: analysis.keyConfidence ?? prev.track.keyConfidence,
            structureConfidence: analysis.structureConfidence ?? prev.track.structureConfidence,
            hasVocalIntro: analysis.hasVocalIntro ?? prev.track.hasVocalIntro,
            isVariableTempo: analysis.isVariableTempo ?? prev.track.isVariableTempo,
            bpmRange: analysis.bpmRange ?? prev.track.bpmRange,
            segmentBpms: analysis.segmentBpms ?? prev.track.segmentBpms,
            grooveProfile: analysis.grooveProfile ?? prev.track.grooveProfile,
            normGainDb: analysis.normGainDb ?? prev.track.normGainDb,
            integratedLufs: analysis.integratedLufs ?? prev.track.integratedLufs,
            truePeakDb: analysis.truePeakDb ?? prev.track.truePeakDb,
            frameStepSec: analysis.frameStepSec ?? prev.track.frameStepSec,
            energyCurve: analysis.energyCurve ?? prev.track.energyCurve,
            bassCurve: analysis.bassCurve ?? prev.track.bassCurve,
            vocalCurve: analysis.vocalCurve ?? prev.track.vocalCurve,
            percussionCurve: analysis.percussionCurve ?? prev.track.percussionCurve,
            phrases: analysis.phrases ?? prev.track.phrases,
            breaksSec: analysis.breaksSec ?? prev.track.breaksSec,
            dropsSec: analysis.dropsSec ?? prev.track.dropsSec,
          },
        };
      });
      setTracks((prev) =>
        prev.map((t) => {
          if (t.id !== analysis.trackId) return t;
          const nextBpm =
            t.sourceType === 'demo'
              ? t.bpm || analysis.detectedBpm
              : analysis.detectedBpm || t.bpm;
          return {
            ...t,
            bpm: nextBpm,
            musicalKey: t.musicalKey || analysis.detectedKey,
            camelotCode: analysis.camelotCode ?? t.camelotCode,
            introStartSec: t.sourceType === 'demo' ? (t.introStartSec ?? analysis.introStartSec) : (analysis.introStartSec ?? t.introStartSec),
            outroStartSec: t.sourceType === 'demo' ? (t.outroStartSec ?? analysis.outroStartSec) : (analysis.outroStartSec ?? t.outroStartSec),
            beatOffsetSec: t.sourceType === 'demo' ? (t.beatOffsetSec ?? analysis.beatOffsetSec) : (analysis.beatOffsetSec ?? t.beatOffsetSec),
            barOffsetSec: t.sourceType === 'demo' ? (t.barOffsetSec ?? analysis.barOffsetSec) : (analysis.barOffsetSec ?? t.barOffsetSec),
            coroStartSec: t.sourceType === 'demo' ? (t.coroStartSec ?? analysis.coroStartSec) : (analysis.coroStartSec ?? t.coroStartSec),
            coroMixOutSec: t.sourceType === 'demo' ? (t.coroMixOutSec ?? analysis.coroMixOutSec) : (analysis.coroMixOutSec ?? t.coroMixOutSec),
            coroDropInSec: t.sourceType === 'demo' ? (t.coroDropInSec ?? analysis.coroDropInSec) : (analysis.coroDropInSec ?? t.coroDropInSec),
            mixInCueSec: t.sourceType === 'demo' ? (t.mixInCueSec ?? analysis.mixInCueSec) : (analysis.mixInCueSec ?? t.mixInCueSec),
            bpmConfidence: analysis.bpmConfidence ?? t.bpmConfidence,
            gridConfidence: analysis.gridConfidence ?? t.gridConfidence,
            keyConfidence: analysis.keyConfidence ?? t.keyConfidence,
            structureConfidence: analysis.structureConfidence ?? t.structureConfidence,
            hasVocalIntro: analysis.hasVocalIntro ?? t.hasVocalIntro,
            isVariableTempo: analysis.isVariableTempo ?? t.isVariableTempo,
            bpmRange: analysis.bpmRange ?? t.bpmRange,
            segmentBpms: analysis.segmentBpms ?? t.segmentBpms,
            grooveProfile: analysis.grooveProfile ?? t.grooveProfile,
            normGainDb: analysis.normGainDb ?? t.normGainDb,
            integratedLufs: analysis.integratedLufs ?? t.integratedLufs,
            truePeakDb: analysis.truePeakDb ?? t.truePeakDb,
            frameStepSec: analysis.frameStepSec ?? t.frameStepSec,
            energyCurve: analysis.energyCurve ?? t.energyCurve,
            bassCurve: analysis.bassCurve ?? t.bassCurve,
            vocalCurve: analysis.vocalCurve ?? t.vocalCurve,
            percussionCurve: analysis.percussionCurve ?? t.percussionCurve,
            phrases: analysis.phrases ?? t.phrases,
            breaksSec: analysis.breaksSec ?? t.breaksSec,
            dropsSec: analysis.dropsSec ?? t.dropsSec,
          };
        })
      );
      if (analysis.trackId.startsWith('drive-')) {
        setCachedDriveTrackAnalysis(analysis.trackId, {
          bpm: analysis.detectedBpm,
          musicalKey: analysis.detectedKey,
          introStartSec: analysis.introStartSec,
          outroStartSec: analysis.outroStartSec,
          beatOffsetSec: analysis.beatOffsetSec,
          barOffsetSec: analysis.barOffsetSec,
          coroStartSec: analysis.coroStartSec,
          coroMixOutSec: analysis.coroMixOutSec,
          coroDropInSec: analysis.coroDropInSec,
          mixInCueSec: analysis.mixInCueSec,
        });
      }

      // Invalidate stale cached plans & refresh standby cue/BPM/rate once real DSP analysis completes
      standbyPlanRef.current = null;
      if (mixerRef.current.autoMixEnabled && autoTransitionDeckRef.current === null) {
        const dA = deckARef.current;
        const dB = deckBRef.current;
        const activeDeckId: DeckId | null =
          dA.isPlaying && !dB.isPlaying ? 'A' : dB.isPlaying && !dA.isPlaying ? 'B' : null;
        if (activeDeckId) {
          const otherDeckId: DeckId = activeDeckId === 'A' ? 'B' : 'A';
          const activeDeck = activeDeckId === 'A' ? dA : dB;
          const otherDeck = otherDeckId === 'A' ? dA : dB;
          const mergeAnalyzed = (t: TrackItem | null): TrackItem | null =>
            t && t.id === analysis.trackId
              ? {
                  ...t,
                  bpm: t.sourceType === 'demo' ? t.bpm || analysis.detectedBpm : analysis.detectedBpm || t.bpm,
                  musicalKey: t.musicalKey || analysis.detectedKey,
                  camelotCode: analysis.camelotCode ?? t.camelotCode,
                  introStartSec: t.sourceType === 'demo' ? (t.introStartSec ?? analysis.introStartSec) : (analysis.introStartSec ?? t.introStartSec),
                  outroStartSec: t.sourceType === 'demo' ? (t.outroStartSec ?? analysis.outroStartSec) : (analysis.outroStartSec ?? t.outroStartSec),
                  beatOffsetSec: t.sourceType === 'demo' ? (t.beatOffsetSec ?? analysis.beatOffsetSec) : (analysis.beatOffsetSec ?? t.beatOffsetSec),
                  barOffsetSec: t.sourceType === 'demo' ? (t.barOffsetSec ?? analysis.barOffsetSec) : (analysis.barOffsetSec ?? t.barOffsetSec),
                  coroStartSec: t.sourceType === 'demo' ? (t.coroStartSec ?? analysis.coroStartSec) : (analysis.coroStartSec ?? t.coroStartSec),
                  coroMixOutSec: t.sourceType === 'demo' ? (t.coroMixOutSec ?? analysis.coroMixOutSec) : (analysis.coroMixOutSec ?? t.coroMixOutSec),
                  coroDropInSec: t.sourceType === 'demo' ? (t.coroDropInSec ?? analysis.coroDropInSec) : (analysis.coroDropInSec ?? t.coroDropInSec),
                  mixInCueSec: t.sourceType === 'demo' ? (t.mixInCueSec ?? analysis.mixInCueSec) : (analysis.mixInCueSec ?? t.mixInCueSec),
                  bpmConfidence: analysis.bpmConfidence ?? t.bpmConfidence,
                  gridConfidence: analysis.gridConfidence ?? t.gridConfidence,
                  grooveProfile: analysis.grooveProfile ?? t.grooveProfile,
                  frameStepSec: analysis.frameStepSec ?? t.frameStepSec,
                  energyCurve: analysis.energyCurve ?? t.energyCurve,
                  bassCurve: analysis.bassCurve ?? t.bassCurve,
                  vocalCurve: analysis.vocalCurve ?? t.vocalCurve,
                  phrases: analysis.phrases ?? t.phrases,
                  breaksSec: analysis.breaksSec ?? t.breaksSec,
                  dropsSec: analysis.dropsSec ?? t.dropsSec,
                }
              : t;
          const freshOut = mergeAnalyzed(activeDeck.track);
          const freshIn = mergeAnalyzed(otherDeck.track);
          if (freshOut && freshIn && !otherDeck.isPlaying) {
            const refreshedPlan = planDjTransition({
              outgoing: freshOut,
              incoming: freshIn,
              currentTimeSec: activeDeck.currentTime,
              outgoingPlaybackRate: activeDeck.playbackRate ?? 1,
              mixStyle: autoDjMixStyleRef.current,
              isManual: false,
            });
            const rateFrom = Math.max(0.5, activeDeck.playbackRate ?? 1);
            const standbyRate = refreshedPlan.beatSyncAllowed ? refreshedPlan.startRatio : 1;
            const standbySyncedBpm =
              refreshedPlan.beatSyncAllowed && refreshedPlan.sync.mode !== 'fallback'
                ? refreshedPlan.sync.targetBpm
                : null;
            if (deckId === otherDeckId) {
              audioEngine.setDeckPlaybackRate(otherDeckId, standbyRate, true);
              setDeck(otherDeckId, (prev) =>
                prev.isPlaying || !prev.track || prev.track.id !== freshIn.id
                  ? prev
                  : {
                      ...prev,
                      currentTime: refreshedPlan.inCueSec,
                      cuePoint: refreshedPlan.inCueSec,
                      playbackRate: standbyRate,
                      syncedBpm: standbySyncedBpm,
                    }
              );
            }
            setAutoDjNextInfo((prev) => ({
              ...prev,
              name: freshIn.name,
              bpm: freshIn.bpm || prev.bpm,
              targetRate: standbyRate,
              syncModeLabel: `${refreshedPlan.technique.toUpperCase()} · ${refreshedPlan.sync.label}`,
              mixInSec: Math.max(0, Math.ceil((refreshedPlan.outCueSec - activeDeck.currentTime) / rateFrom)),
              suggestedMixOutSec: refreshedPlan.outCueSec,
              suggestedMixInSec: refreshedPlan.inCueSec,
            }));
          }
        }
      }
    },
    []
  );

  const handleDeckMediaRecovered = useCallback(
    (deckId: DeckId, trackId: string, recoveredUrl: string, isVideo: boolean) => {
      setDeck(deckId, (prev) => {
        if (!prev.track || prev.track.id !== trackId) return prev;
        return {
          ...prev,
          track: {
            ...prev.track,
            audioUrl: isVideo ? undefined : recoveredUrl,
            videoUrl: isVideo ? recoveredUrl : undefined,
            isVideo,
          },
        };
      });
      if (trackId.startsWith('drive-')) {
        updateDriveMediaCacheEntry(trackId, recoveredUrl, isVideo);
      } else {
        setTracks((prev) =>
          prev.map((t) =>
            t.id === trackId
              ? {
                  ...t,
                  audioUrl: isVideo ? undefined : recoveredUrl,
                  videoUrl: isVideo ? recoveredUrl : undefined,
                  isVideo,
                }
              : t
          )
        );
      }
    },
    []
  );

  // Transport Controls
  const handleTogglePlay = (deckId: DeckId) => {
    audioEngine.resume();
    const currentDeck = deckId === 'A' ? deckARef.current : deckBRef.current;
    if (currentDeck.source === 'local' && !currentDeck.track) {
      showToast(`Carga una pista primero en Deck ${deckId}`);
      return;
    }
    if (currentDeck.source === 'youtube' && !currentDeck.youtubeId) {
      showToast(`Carga un video YouTube en Deck ${deckId}`);
      return;
    }
    const willPlay = !currentDeck.isPlaying;
    setDeck(deckId, (prev) => ({ ...prev, isPlaying: !prev.isPlaying }));
    if (willPlay && mixerRef.current.autoMixEnabled && currentDeck.source === 'local') {
      ensureOppositeDeckQueued(deckId, currentDeck.track, false);
    }
  };

  const handleCue = (deckId: DeckId) => {
    audioEngine.resume();
    setDeck(deckId, (prev) => {
      if (!prev.track) return prev;
      if (!prev.isPlaying) {
        showToast(`Cue fijado en ${Math.floor(prev.currentTime)}s (Deck ${deckId})`);
        return { ...prev, cuePoint: prev.currentTime };
      }
      return { ...prev, isPlaying: false, currentTime: prev.cuePoint };
    });
  };

  const handleSeek = (deckId: DeckId, timeSec: number) => {
    setDeck(deckId, (prev) => ({ ...prev, currentTime: timeSec }));
  };

  const clearAutoDjTimers = useCallback(() => {
    audioEngine.setDeckAutoControlled('A', false);
    audioEngine.setDeckAutoControlled('B', false);
    audioEngine.setDeckEchoOut('A', { active: false });
    audioEngine.setDeckEchoOut('B', { active: false });
    audioEngine.setDeckHeadroomTrim('A', 1.0);
    audioEngine.setDeckHeadroomTrim('B', 1.0);
    autoDjForceBlendNowRef.current = null;
    autoDjAccelerateBlendRef.current = false;
    if (autoDjWaitRafRef.current !== null) {
      window.cancelAnimationFrame(autoDjWaitRafRef.current);
      autoDjWaitRafRef.current = null;
    }
    if (autoDjMixRafRef.current !== null) {
      window.cancelAnimationFrame(autoDjMixRafRef.current);
      autoDjMixRafRef.current = null;
    }
    if (autoMixTimerRef.current) {
      window.clearTimeout(autoMixTimerRef.current);
      window.clearInterval(autoMixTimerRef.current);
      autoMixTimerRef.current = null;
    }
    if (autoDjBeatTimerRef.current) {
      window.clearTimeout(autoDjBeatTimerRef.current);
      autoDjBeatTimerRef.current = null;
    }
    if (autoDjPllTimerRef.current) {
      window.clearTimeout(autoDjPllTimerRef.current);
      autoDjPllTimerRef.current = null;
    }
    if (autoDjGlideTimerRef.current) {
      window.clearInterval(autoDjGlideTimerRef.current);
      autoDjGlideTimerRef.current = null;
    }
  }, []);

  const triggerAutoMixTransition = useCallback(
    async (fromDeckId: DeckId, isManual = false) => {
      if (autoTransitionDeckRef.current === fromDeckId) {
        if (isManual) {
          if (autoDjForceBlendNowRef.current) {
            autoDjForceBlendNowRef.current();
          } else {
            autoDjAccelerateBlendRef.current = true;
          }
          showToast('Mezclar Ahora: acelerando transición suave...');
        }
        return;
      }
      const toDeckId: DeckId = fromDeckId === 'A' ? 'B' : 'A';
      const fromDeck = fromDeckId === 'A' ? deckARef.current : deckBRef.current;
      let toDeck = toDeckId === 'A' ? deckARef.current : deckBRef.current;

      let pool = getAutoDjPool(fromDeck.track);
      const isDriveSession = autoDjSourceRef.current.sourceType === 'drive';
      const outBpmRaw = fromDeck.track?.bpm
        ? fromDeck.track.bpm * (fromDeck.playbackRate ?? 1)
        : fromDeck.track?.name
        ? extractBpmFromTrackName(fromDeck.track.name)
        : null;

      const fromNormName = normalizeTrackNameKey(fromDeck.track?.name);
      const toNormName = normalizeTrackNameKey(toDeck.track?.name);
      const hasDifferentNamedOption = pool.some((entry) => {
        const key = normalizeTrackNameKey(entry.name);
        return Boolean(key) && key !== fromNormName;
      });
      const toIsDuplicateOrPlayed =
        Boolean(toDeck.track && toNormName && (hasDifferentNamedOption || isDriveSession)) &&
        ((Boolean(fromNormName) && toNormName === fromNormName) ||
          (Boolean(fromDeck.track?.id) && toDeck.track?.id === fromDeck.track?.id) ||
          autoDjPlayedNamesRef.current.has(toNormName) ||
          (Boolean(toDeck.track?.id) && autoDjPlayedIdsRef.current.has(toDeck.track!.id)));

      let nextTrackToLoad: TrackItem | null = null;
      const shouldLoadFromPool =
        (!toDeck.track && !toDeck.youtubeId) ||
        toIsDuplicateOrPlayed ||
        (toDeck.source === 'local' && deckConsumedRef.current[toDeckId] && (pool.length > 0 || isDriveSession));

      if (shouldLoadFromPool && (pool.length > 0 || isDriveSession)) {
        if (isDriveSession && !hasFreshUnplayedCandidate(pool, fromDeck.track)) {
          const rotatedPool = await advanceDrivePoolToNextPageOrFolder(fromDeck.track);
          if (rotatedPool && rotatedPool.length > 0) {
            pool = rotatedPool;
          }
        }
        let pick = selectNextAutoDjCandidate(pool, {
          currentId: fromDeck.track?.id || null,
          currentName: fromDeck.track?.name || null,
          excludeId: toIsDuplicateOrPlayed ? toDeck.track?.id || null : null,
          excludeName: toIsDuplicateOrPlayed ? toDeck.track?.name || null : null,
          outgoingBpm: outBpmRaw,
          outgoingKey: fromDeck.track?.musicalKey,
          playedIds: autoDjPlayedIdsRef.current,
          playedNames: autoDjPlayedNamesRef.current,
        });
        if (pick?.resetCycle && isDriveSession) {
          const rotatedPool = await advanceDrivePoolToNextPageOrFolder(fromDeck.track);
          if (rotatedPool && rotatedPool.length > 0) {
            pool = rotatedPool;
            const rotatedPick = selectNextAutoDjCandidate(pool, {
              currentId: fromDeck.track?.id || null,
              currentName: fromDeck.track?.name || null,
              excludeId: toIsDuplicateOrPlayed ? toDeck.track?.id || null : null,
              excludeName: toIsDuplicateOrPlayed ? toDeck.track?.name || null : null,
              outgoingBpm: outBpmRaw,
              outgoingKey: fromDeck.track?.musicalKey,
              playedIds: autoDjPlayedIdsRef.current,
              playedNames: autoDjPlayedNamesRef.current,
            });
            if (rotatedPick) pick = rotatedPick;
          }
        }
        let retryPool = pool;
        for (let attempt = 0; attempt < 4; attempt++) {
          const curPick =
            attempt === 0
              ? pick
              : selectNextAutoDjCandidate(retryPool, {
                  currentId: fromDeck.track?.id || null,
                  currentName: fromDeck.track?.name || null,
                  excludeId: toIsDuplicateOrPlayed ? toDeck.track?.id || null : null,
                  excludeName: toIsDuplicateOrPlayed ? toDeck.track?.name || null : null,
                  outgoingBpm: outBpmRaw,
                  outgoingKey: fromDeck.track?.musicalKey,
                  playedIds: autoDjPlayedIdsRef.current,
                  playedNames: autoDjPlayedNamesRef.current,
                });
          if (!curPick) break;
          if (curPick.resetCycle) {
            if (isDriveSession) {
              const rotatedPool = await advanceDrivePoolToNextPageOrFolder(fromDeck.track);
              if (rotatedPool && rotatedPool.length > 0) {
                retryPool = rotatedPool;
                const rotatedPick = selectNextAutoDjCandidate(retryPool, {
                  currentId: fromDeck.track?.id || null,
                  currentName: fromDeck.track?.name || null,
                  excludeId: toIsDuplicateOrPlayed ? toDeck.track?.id || null : null,
                  excludeName: toIsDuplicateOrPlayed ? toDeck.track?.name || null : null,
                  outgoingBpm: outBpmRaw,
                  outgoingKey: fromDeck.track?.musicalKey,
                  playedIds: autoDjPlayedIdsRef.current,
                  playedNames: autoDjPlayedNamesRef.current,
                });
                if (rotatedPick && !rotatedPick.resetCycle) {
                  nextTrackToLoad = await resolveAutoDjEntryToTrack(rotatedPick.item);
                  if (nextTrackToLoad) break;
                  retryPool = retryPool.filter((e) => e.id !== rotatedPick.item.id);
                  continue;
                }
              }
            }
            autoDjPlayedIdsRef.current.clear();
            autoDjPlayedNamesRef.current.clear();
            if (isDriveSession) {
              autoDjVisitedDriveFolderIdsRef.current.clear();
              autoDjVisitedDriveFolderIdsRef.current.add(
                autoDjSourceRef.current.driveFolderId ?? driveSelectedFolderIdRef.current ?? '__ROOT__'
              );
            }
            markAutoDjPlayed(fromDeck.track);
          }
          nextTrackToLoad = await resolveAutoDjEntryToTrack(curPick.item);
          if (nextTrackToLoad) break;
          if (!getDriveAccessToken() && curPick.item.kind === 'drive') break;
          retryPool = retryPool.filter((e) => e.id !== curPick.item.id);
          if (retryPool.length === 0) break;
        }
        if (toIsDuplicateOrPlayed && nextTrackToLoad) {
          showToast(`Tema repetido detectado — cambiando a "${nextTrackToLoad.name}"`);
        }
      }

      toDeck = toDeckId === 'A' ? deckARef.current : deckBRef.current;
      let incomingTrack = nextTrackToLoad || (toIsDuplicateOrPlayed ? null : toDeck.track);

      if (!incomingTrack && !toDeck.youtubeId) {
        return; // Nothing to transition to
      }

      // Use cached DSP analysis synchronously at mix time (avoid multi-second decode stalls when mixing!)
      let outgoingTrack = fromDeck.track;
      if (
        outgoingTrack &&
        outgoingTrack.sourceType === 'file' &&
        (outgoingTrack.vocalCurve === undefined ||
          outgoingTrack.grooveProfile === undefined ||
          outgoingTrack.phrases === undefined)
      ) {
        const outUrl = outgoingTrack.videoUrl || outgoingTrack.audioUrl || '';
        const cachedOut = outUrl ? audioEngine.getCachedUrlAnalysis(outUrl) : null;
        const outAnalysis =
          cachedOut ||
          (!isManual &&
          (outgoingTrack.barOffsetSec === undefined || outgoingTrack.vocalCurve === undefined) &&
          outUrl
            ? await audioEngine.analyzeAudioUrl(outUrl, {
                id: outgoingTrack.id,
                name: outgoingTrack.name,
                durationSec: outgoingTrack.durationSec,
                hintBpm: outgoingTrack.bpm ?? null,
              })
            : null);
        if (outAnalysis) {
          outgoingTrack = {
            ...outgoingTrack,
            camelotCode: outAnalysis.camelotCode,
            bpmConfidence: outAnalysis.bpmConfidence,
            gridConfidence: outAnalysis.gridConfidence,
            keyConfidence: outAnalysis.keyConfidence,
            structureConfidence: outAnalysis.structureConfidence,
            hasVocalIntro: outAnalysis.hasVocalIntro,
            isVariableTempo: outAnalysis.isVariableTempo,
            bpmRange: outAnalysis.bpmRange,
            segmentBpms: outAnalysis.segmentBpms,
            grooveProfile: outAnalysis.grooveProfile,
            normGainDb: outAnalysis.normGainDb,
            integratedLufs: outAnalysis.integratedLufs,
            truePeakDb: outAnalysis.truePeakDb,
            frameStepSec: outAnalysis.frameStepSec,
            energyCurve: outAnalysis.energyCurve,
            bassCurve: outAnalysis.bassCurve,
            vocalCurve: outAnalysis.vocalCurve,
            percussionCurve: outAnalysis.percussionCurve,
            phrases: outAnalysis.phrases,
            breaksSec: outAnalysis.breaksSec,
            dropsSec: outAnalysis.dropsSec,
          };
        }
      }

      if (incomingTrack && incomingTrack.sourceType === 'file') {
        const inUrl = incomingTrack.videoUrl || incomingTrack.audioUrl || '';
        if (
          inUrl &&
          (!incomingTrack.bpm ||
            incomingTrack.barOffsetSec === undefined ||
            incomingTrack.beatOffsetSec === undefined ||
            incomingTrack.introStartSec === undefined ||
            incomingTrack.mixInCueSec === undefined ||
            incomingTrack.vocalCurve === undefined ||
            incomingTrack.grooveProfile === undefined ||
            incomingTrack.phrases === undefined)
        ) {
          const cachedIn = audioEngine.getCachedUrlAnalysis(inUrl);
          const analysis =
            cachedIn ||
            (!isManual &&
            (incomingTrack.barOffsetSec === undefined || incomingTrack.vocalCurve === undefined)
              ? await audioEngine.analyzeAudioUrl(inUrl, {
                  id: incomingTrack.id,
                  name: incomingTrack.name,
                  durationSec: incomingTrack.durationSec,
                  hintBpm: incomingTrack.bpm ?? null,
                })
              : null);
          if (analysis) {
            incomingTrack = {
              ...incomingTrack,
              bpm: analysis.detectedBpm || incomingTrack.bpm,
              musicalKey: incomingTrack.musicalKey || analysis.detectedKey,
              camelotCode: analysis.camelotCode,
              introStartSec: analysis.introStartSec ?? incomingTrack.introStartSec,
              outroStartSec: analysis.outroStartSec ?? incomingTrack.outroStartSec,
              beatOffsetSec: analysis.beatOffsetSec ?? incomingTrack.beatOffsetSec,
              barOffsetSec: analysis.barOffsetSec ?? incomingTrack.barOffsetSec,
              coroStartSec: analysis.coroStartSec ?? incomingTrack.coroStartSec,
              coroMixOutSec: analysis.coroMixOutSec ?? incomingTrack.coroMixOutSec,
              coroDropInSec: analysis.coroDropInSec ?? incomingTrack.coroDropInSec,
              mixInCueSec: analysis.mixInCueSec ?? incomingTrack.mixInCueSec,
              bpmConfidence: analysis.bpmConfidence,
              gridConfidence: analysis.gridConfidence,
              keyConfidence: analysis.keyConfidence,
              structureConfidence: analysis.structureConfidence,
              hasVocalIntro: analysis.hasVocalIntro,
              isVariableTempo: analysis.isVariableTempo,
              bpmRange: analysis.bpmRange,
              segmentBpms: analysis.segmentBpms,
              grooveProfile: analysis.grooveProfile,
              normGainDb: analysis.normGainDb,
              integratedLufs: analysis.integratedLufs,
              truePeakDb: analysis.truePeakDb,
              frameStepSec: analysis.frameStepSec,
              energyCurve: analysis.energyCurve,
              bassCurve: analysis.bassCurve,
              vocalCurve: analysis.vocalCurve,
              percussionCurve: analysis.percussionCurve,
              phrases: analysis.phrases,
              breaksSec: analysis.breaksSec,
              dropsSec: analysis.dropsSec,
            };
          }
        }
      }

      autoTransitionDeckRef.current = fromDeckId;
      deckConsumedRef.current[fromDeckId] = true;
      deckConsumedRef.current[toDeckId] = false;
      markAutoDjPlayed(outgoingTrack);
      markAutoDjPlayed(incomingTrack);
      audioEngine.resume();
      clearAutoDjTimers();

      const fromElPre = audioEngine.getDeckMediaElement(fromDeckId);
      const liveFromPos = fromElPre ? fromElPre.currentTime : fromDeck.currentTime;
      const fromBaseBpm =
        getInterpolatedBpmAt(
          outgoingTrack,
          liveFromPos,
          outgoingTrack?.bpm ||
            (outgoingTrack?.name ? extractBpmFromTrackName(outgoingTrack.name) : null) ||
            100
        );
      const fromStartRate = fromDeck.playbackRate ?? 1;
      const effFromBpm = fromBaseBpm * fromStartRate;

      const inBpm =
        incomingTrack?.bpm ??
        (incomingTrack?.name ? extractBpmFromTrackName(incomingTrack.name) : null);

      const plan = planDjTransition({
        outgoing: outgoingTrack || {
          id: `temp-${fromDeckId}`,
          bpm: fromBaseBpm,
          durationSec: fromDeck.duration || 180,
        },
        incoming: incomingTrack || {
          id: `temp-${toDeckId}`,
          bpm: inBpm || fromBaseBpm,
          durationSec: toDeck.duration || 180,
        },
        currentTimeSec: liveFromPos,
        outgoingPlaybackRate: fromStartRate,
        mixStyle: autoDjMixStyleRef.current,
        isManual,
      });

      const sync = plan.sync;
      const initialRatio = plan.beatSyncAllowed ? plan.startRatio : 1;

      if (typeof outgoingTrack?.normGainDb === 'number') {
        audioEngine.setDeckLoudnessNormDb(fromDeckId, outgoingTrack.normGainDb);
      }
      if (typeof incomingTrack?.normGainDb === 'number') {
        audioEngine.setDeckLoudnessNormDb(toDeckId, incomingTrack.normGainDb);
      }

      const phraseCueSec = plan.inCueSec;
      const maxPreservedCueSec = Math.min(
        (incomingTrack?.durationSec || toDeck.duration || 180) * 0.4,
        phraseCueSec + 14
      );
      const startInAtSec =
        !nextTrackToLoad &&
        toDeck.currentTime > phraseCueSec + 1 &&
        toDeck.currentTime < maxPreservedCueSec
          ? toDeck.currentTime
          : phraseCueSec;

      setAutoDjPhase('cueing');
      setAutoDjNextInfo((prev) => ({
        ...prev,
        name: incomingTrack?.name || toDeck.youtubeTitle || null,
        bpm: inBpm || null,
        targetRate: initialRatio,
        syncModeLabel: `${plan.technique.toUpperCase()} · ${sync.label}`,
        mixInSec: 0,
        suggestedMixOutSec: plan.outCueSec,
        suggestedMixInSec: startInAtSec,
      }));

      // Start incoming deck silently (volume 0.0) so Beat-1 lock & play onset produce ZERO abrupt bump/cut
      const startFromEq = mixerRef.current[fromDeckId];
      const startFromVol = Math.max(0.85, startFromEq.volume ?? 1.0);
      setMixer((prev) => ({
        ...prev,
        [fromDeckId]: {
          ...startFromEq,
          volume: startFromVol,
        },
        [toDeckId]: {
          high: -2.0,
          mid: -4.5,
          low: -24,
          filter: 0,
          volume: 0.0,
        },
      }));
      audioEngine.updateChannelEq(toDeckId, {
        high: -2.0,
        mid: -4.5,
        low: -24,
        filter: 0,
        volume: 0.0,
      });

      // Load/park incoming deck PAUSED at exact planned cue and await media decode readiness BEFORE crossfading!
      if (incomingTrack && toDeck.source === 'local') {
        let readyTrack = incomingTrack;
        if (nextTrackToLoad) {
          readyTrack = await loadPoolTrackToDeck(
            toDeckId,
            incomingTrack,
            false,
            initialRatio,
            plan.beatSyncAllowed && sync.mode !== 'fallback' ? sync.targetBpm : null,
            startInAtSec
          );
        } else {
          setDeck(toDeckId, (prev) => ({
            ...prev,
            track: readyTrack,
            isPlaying: false,
            currentTime: startInAtSec,
            playbackRate: initialRatio,
            syncedBpm: plan.beatSyncAllowed && sync.mode !== 'fallback' ? sync.targetBpm : null,
          }));
        }

        const expectedSrc =
          readyTrack.sourceType === 'demo'
            ? getOrCreateDemoTrackUrl(readyTrack)
            : readyTrack.videoUrl || readyTrack.audioUrl || null;

        const existingToEl = audioEngine.getDeckMediaElement(toDeckId);
        const alreadyPrepared =
          !nextTrackToLoad &&
          existingToEl &&
          existingToEl.readyState >= 2 &&
          Math.abs(existingToEl.currentTime - startInAtSec) <= 0.25 &&
          (!expectedSrc ||
            existingToEl.currentSrc === expectedSrc ||
            existingToEl.getAttribute('src') === expectedSrc);

        if (alreadyPrepared) {
          audioEngine.setDeckPlaybackRate(toDeckId, initialRatio, true);
        } else {
          await audioEngine.waitForDeckReadyAndSeek(
            toDeckId,
            startInAtSec,
            initialRatio,
            true,
            expectedSrc
          );
        }
      }

      if (autoTransitionDeckRef.current !== fromDeckId) return;

      // Fast unit-safe beat/bar cueing without multi-second stalls
      const fromEl = audioEngine.getDeckMediaElement(fromDeckId);
      const liveFromTime = fromEl ? fromEl.currentTime : fromDeck.currentTime;
      const fromDur = fromDeck.duration || outgoingTrack?.durationSec || 180;
      const liveOutBpm = getInterpolatedBpmAt(outgoingTrack, liveFromTime, fromBaseBpm);
      const fromSrcBeat = 60 / Math.max(55, liveOutBpm);
      const fromSrcBar = fromSrcBeat * 4;
      const fromBarOff =
        outgoingTrack?.barOffsetSec ??
        outgoingTrack?.beatOffsetSec ??
        outgoingTrack?.introStartSec ??
        0;

      let waitSrcSec = 0;
      if (fromDeck.isPlaying && liveOutBpm > 40 && !isManual) {
        const remainingSrc = Math.max(0.5, fromDur - liveFromTime);
        const barPhaseSrc =
          (((liveFromTime - fromBarOff) % fromSrcBar) + fromSrcBar) % fromSrcBar;
        const rawBarWaitSrc = (fromSrcBar - barPhaseSrc) % fromSrcBar;
        // Only wait for Downbeat Beat-1 if it's already right around the corner (< 0.6s); else snap to next beat (< 0.42s)
        if (rawBarWaitSrc <= 0.6 && rawBarWaitSrc <= remainingSrc * 0.35) {
          waitSrcSec = rawBarWaitSrc < 0.03 ? 0 : rawBarWaitSrc;
        } else {
          const beatPhaseSrc =
            (((liveFromTime - fromBarOff) % fromSrcBeat) + fromSrcBeat) % fromSrcBeat;
          const nextBeatWait = (fromSrcBeat - beatPhaseSrc) % fromSrcBeat;
          waitSrcSec =
            nextBeatWait <= 0.42 && nextBeatWait <= remainingSrc * 0.25
              ? nextBeatWait < 0.03
                ? 0
                : nextBeatWait
              : 0;
        }
      }

      const targetFromSrcSec = liveFromTime + waitSrcSec;
      const beatWaitMs = Math.round((waitSrcSec / Math.max(0.5, fromStartRate)) * 1000);
      let blendStarted = false;

      const startBlendLoop = async () => {
        if (blendStarted || autoTransitionDeckRef.current !== fromDeckId) return;
        blendStarted = true;
        autoDjForceBlendNowRef.current = null;
        if (autoDjWaitRafRef.current !== null) {
          window.cancelAnimationFrame(autoDjWaitRafRef.current);
          autoDjWaitRafRef.current = null;
        }
        if (autoDjBeatTimerRef.current) {
          window.clearTimeout(autoDjBeatTimerRef.current);
          autoDjBeatTimerRef.current = null;
        }

        audioEngine.setDeckAutoControlled(fromDeckId, true);
        audioEngine.setDeckAutoControlled(toDeckId, true);

        // Ensure incoming deck starts 100% silent at hardware gain BEFORE media playback begins
        audioEngine.updateChannelEq(toDeckId, {
          high: -2.0,
          mid: -4.5,
          low: -24,
          filter: 0,
          volume: 0.0,
        });

        let startedToPlay = await audioEngine.playDeckMediaSynced(toDeckId, initialRatio, true);
        if (autoTransitionDeckRef.current !== fromDeckId) return;
        if (!startedToPlay) {
          await audioEngine.waitForDeckReadyAndSeek(toDeckId, startInAtSec, initialRatio, true);
          startedToPlay = await audioEngine.playDeckMediaSynced(toDeckId, initialRatio, true);
          if (autoTransitionDeckRef.current !== fromDeckId) return;
        }

        const activeFromEl = audioEngine.getDeckMediaElement(fromDeckId);
        const activeToEl = audioEngine.getDeckMediaElement(toDeckId);
        const toBaseBpm = getInterpolatedBpmAt(
          incomingTrack,
          startInAtSec,
          inBpm && inBpm > 40 ? inBpm : fromBaseBpm
        );
        const toSrcBeat = 60 / Math.max(55, toBaseBpm);
        const toGridMult = sync.mode === 'double' ? 0.5 : sync.mode === 'half' ? 2 : 1;
        const toBarOff =
          incomingTrack?.barOffsetSec ??
          incomingTrack?.beatOffsetSec ??
          incomingTrack?.introStartSec ??
          startInAtSec;

        const startEffBpm = effFromBpm;
        const endEffBpm =
          sync.effectiveIncomingBpm > 40 ? sync.effectiveIncomingBpm : effFromBpm;
        const avgMixBpm = plan.beatSyncAllowed ? 0.5 * (startEffBpm + endEffBpm) : effFromBpm;
        const meanBarMs = (240 / Math.max(55, avgMixBpm)) * 1000;
        const meanBeatMs = meanBarMs / 4;

        const activeTechnique = plan.technique;
        const useSyncedPll = plan.beatSyncAllowed;
        const useBarLock =
          Math.min(outgoingTrack?.gridConfidence ?? 0.75, incomingTrack?.gridConfidence ?? 0.75) >=
          0.35;

        // Instant micro-phase lock while incoming hardware volume is 0.0:
        // Absorbs el.play() startup latency so Beat-1 aligns within <20ms before opening crossfader.
        let alignedInSec = activeToEl ? activeToEl.currentTime : startInAtSec;
        if (
          useSyncedPll &&
          activeFromEl &&
          activeToEl &&
          !activeFromEl.paused &&
          !activeToEl.paused &&
          liveOutBpm > 40 &&
          toBaseBpm > 40
        ) {
          const liveBeatA = 60 / Math.max(55, getInterpolatedBpmAt(outgoingTrack, activeFromEl.currentTime, liveOutBpm));
          const liveBeatB = (60 / Math.max(55, getInterpolatedBpmAt(incomingTrack, activeToEl.currentTime, toBaseBpm))) * toGridMult;
          const pBeatFrom = ((((activeFromEl.currentTime - fromBarOff) / liveBeatA) % 1) + 1) % 1;
          const pBeatTo = ((((activeToEl.currentTime - toBarOff) / liveBeatB) % 1) + 1) % 1;
          let beatErr = pBeatFrom - pBeatTo;
          if (beatErr > 0.5) beatErr -= 1;
          if (beatErr < -0.5) beatErr += 1;
          const shiftSec = beatErr * liveBeatB;
          const candidateSeek = activeToEl.currentTime + shiftSec;
          const inDurLimit = Number.isFinite(activeToEl.duration) && activeToEl.duration > 4 ? activeToEl.duration - 2 : 9999;
          if (Math.abs(shiftSec) > 0.025 && candidateSeek >= 0 && candidateSeek < inDurLimit) {
            try {
              activeToEl.currentTime = candidateSeek;
              alignedInSec = candidateSeek;
            } catch {
              // Ignore seek failure; PLL trims smoothly
            }
          }
        }

        setDeck(toDeckId, (prev) => ({
          ...prev,
          isPlaying: true,
          currentTime: alignedInSec,
          playbackRate: initialRatio,
          syncedBpm: plan.beatSyncAllowed && sync.mode !== 'fallback' ? sync.targetBpm : null,
        }));

        // Emergency EOF loop only if outgoing track literally lacks remaining audio
        let outLoopEngaged = false;
        if (plan.useOutLoop && outgoingTrack && fromDeck.source === 'local') {
          const outSrcUrl =
            outgoingTrack.sourceType === 'demo'
              ? getOrCreateDemoTrackUrl(outgoingTrack)
              : outgoingTrack.videoUrl || outgoingTrack.audioUrl || null;
          if (outSrcUrl && activeFromEl) {
            const loopRes = await audioEngine.startDeckIntroLoop(
              fromDeckId,
              outSrcUrl,
              liveOutBpm,
              plan.outLoopBeats,
              Math.max(0, activeFromEl.currentTime - 0.04),
              fromStartRate
            );
            if (loopRes) {
              outLoopEngaged = true;
              try {
                activeFromEl.muted = true;
              } catch {
                // Ignore
              }
            }
          }
        }

        // Pre-apply gentle vocal pocket on incoming track BEFORE opening fader (keeping dry >= 0.78)
        if (plan.stemDuckTarget === 'incoming') {
          audioEngine.setDeckStemMix(
            toDeckId,
            { dry: 0.78, instrumental: 0.22, vocals: 0, drumsBass: 0.18 },
            0.03
          );
        }

        showToast(
          `${activeTechnique.toUpperCase()} (${sync.label}) · ${plan.compatibilityScore}/100 · Deck ${fromDeckId} → Deck ${toDeckId}`
        );

        // STAGE 1 — ULTRA-FAST OFF-AIR PRE-SYNC LOCK (<= 300ms so mix opens crisply without lag)
        const preSyncStartAudioSec = audioEngine.getAudioContextTime();
        const preSyncStartWallMs = performance.now();
        const preSyncMinMs = !useSyncedPll ? 20 : isManual ? 25 : 45;
        const preSyncMaxMs = !useSyncedPll
          ? 55
          : isManual
          ? 140
          : Math.min(300, Math.max(140, meanBeatMs * 0.55));
        let preSyncTrim = 1;
        let preSyncIntegral = 0;
        let preSyncLastMs = preSyncStartWallMs;

        if (
          useSyncedPll &&
          activeFromEl &&
          activeToEl &&
          !activeFromEl.paused &&
          liveOutBpm > 40 &&
          toBaseBpm > 40
        ) {
          await new Promise<void>((resolvePreSync) => {
            const stepPreSync = () => {
              if (autoTransitionDeckRef.current !== fromDeckId) {
                resolvePreSync();
                return;
              }
              const now = performance.now();
              const audioElapsedMs = Math.max(
                0,
                (audioEngine.getAudioContextTime() - preSyncStartAudioSec) * 1000
              );
              const elapsed = audioElapsedMs > 10 ? audioElapsedMs : now - preSyncStartWallMs;
              const dt = Math.min(0.08, Math.max(0.004, (now - preSyncLastMs) / 1000));
              preSyncLastMs = now;

              if (autoDjAccelerateBlendRef.current && elapsed >= 45) {
                resolvePreSync();
                return;
              }

              const liveBpmA = getInterpolatedBpmAt(
                outgoingTrack,
                activeFromEl.currentTime,
                liveOutBpm
              );
              const liveBpmB = getInterpolatedBpmAt(
                incomingTrack,
                activeToEl.currentTime,
                toBaseBpm
              );
              const activeToMult = sync.mode === 'double' && elapsed < 160 ? 1 : toGridMult;
              const pll = BeatSyncEngine.stepPhaseSync({
                fromTimeSec: activeFromEl.currentTime,
                toTimeSec: activeToEl.currentTime,
                fromBarOffSec: fromBarOff,
                toBarOffSec: toBarOff,
                fromBpm: liveBpmA,
                toBpm: liveBpmB,
                gridMult: activeToMult,
                dtSec: dt,
                prevIntegral: preSyncIntegral,
                prevTrim: preSyncTrim,
                isPreSync: true,
                syncBarPhase: useBarLock && !isManual && waitSrcSec > 0,
                elapsedMs: elapsed,
              });
              preSyncIntegral = pll.nextIntegral;
              preSyncTrim = pll.nextTrim;

              audioEngine.setDeckPlaybackRate(fromDeckId, fromStartRate, true);
              audioEngine.setDeckPlaybackRate(toDeckId, initialRatio * preSyncTrim, true);

              audioEngine.updateChannelEq(toDeckId, {
                high: -2.0,
                mid: -4.5,
                low: -24,
                filter: 0,
                volume: 0.0,
              });

              const liveBeatA = 60 / Math.max(55, liveBpmA);
              const pBeatFrom =
                ((((activeFromEl.currentTime - fromBarOff) / liveBeatA) % 1) + 1) % 1;
              const lockedEnough =
                elapsed >= preSyncMinMs &&
                Math.abs(pll.phaseErrBeats) <= 0.065 &&
                Math.abs(preSyncTrim - 1) <= 0.03;
              const onBeat = pBeatFrom <= 0.16 || pBeatFrom >= 0.84;
              const onBeatRelease =
                lockedEnough && (onBeat || elapsed >= preSyncMinMs + 110);

              if (onBeatRelease || elapsed >= preSyncMaxMs) {
                resolvePreSync();
                return;
              }

              if (typeof document !== 'undefined' && document.hidden) {
                autoMixTimerRef.current = window.setTimeout(stepPreSync, 26);
              } else {
                autoDjWaitRafRef.current = window.requestAnimationFrame(stepPreSync);
              }
            };

            stepPreSync();
          });
        }

        if (autoTransitionDeckRef.current !== fromDeckId) return;

        const targetSide = toDeckId === 'B' ? 1 : -1;
        const startXf = mixerRef.current.crossfader;
        const latestFromTime = activeFromEl ? activeFromEl.currentTime : fromDeck.currentTime;
        const remainingFromSrc = outLoopEngaged
          ? plan.durationSec + 4
          : Math.max(2.2, fromDur - latestFromTime);
        const remainingWallMs = (remainingFromSrc / Math.max(0.5, fromStartRate)) * 1000;

        const maxBudgetMs = remainingWallMs * 0.9;
        const targetMixMs = Math.max(
          1800,
          Math.min(Math.round(plan.durationBars * meanBarMs), Math.round(maxBudgetMs))
        );

        const mixStartAudioSec = audioEngine.getAudioContextTime();
        const mixStartWallMs = performance.now();
        let lastLoopWallMs = mixStartWallMs;
        let lastUiSyncMs = -100;
        let accelAnchor: { wallMs: number; tStart: number } | null = null;
        let lastPhaseState: AutoDjPhase = 'blending';

        const sessionCtx = {
          plan,
          outgoingTrack,
          incomingTrack,
          fromStartRate,
          startEffBpm,
          endEffBpm,
          toBaseBpm,
          toGridMult,
          fromBarOffSec: fromBarOff,
          toBarOffSec: toBarOff,
          startFromEq,
          startFromVol,
          startXf,
          targetSide,
          outLoopEngaged,
        };
        let stepState = AutoMixController.createStepState(plan, preSyncTrim, preSyncIntegral);

        setAutoDjPhase('blending');

        const stepBlendFrame = () => {
          if (autoTransitionDeckRef.current !== fromDeckId) return;

          const now = performance.now();
          const audioElapsedMs = Math.max(
            0,
            (audioEngine.getAudioContextTime() - mixStartAudioSec) * 1000
          );
          const elapsedMs = audioElapsedMs > 12 ? audioElapsedMs : now - mixStartWallMs;
          const dtSec = Math.min(0.1, Math.max(0.004, (now - lastLoopWallMs) / 1000));
          lastLoopWallMs = now;

          let t: number;
          if (autoDjAccelerateBlendRef.current) {
            if (accelAnchor === null) {
              accelAnchor = {
                wallMs: now,
                tStart: Math.min(0.9, Math.max(0.2, elapsedMs / targetMixMs)),
              };
            }
            const ap = Math.min(1, (now - accelAnchor.wallMs) / 1600);
            t = accelAnchor.tStart + (1 - accelAnchor.tStart) * ap;
          } else {
            t = Math.min(1, elapsedMs / targetMixMs);
          }

          if (activeToEl && activeToEl.paused && !activeToEl.ended && t < 0.85) {
            activeToEl.play().catch(() => {});
          }

          const stepOut = AutoMixController.stepFrame(sessionCtx, stepState, {
            t,
            dtSec,
            fromTimeSec: activeFromEl ? activeFromEl.currentTime : fromDeck.currentTime,
            toTimeSec: activeToEl ? activeToEl.currentTime : startInAtSec,
            fromPlaying: Boolean(activeFromEl && !activeFromEl.paused),
            toPlaying: Boolean(activeToEl && !activeToEl.paused),
            limiterReductionDb: audioEngine.getMasterLimiterReduction(),
          });
          stepState = stepOut.state;

          if (stepOut.triggeredSafetyFallback) {
            showToast('Auto-corrección DSP: ajustando transición limpia');
          }

          audioEngine.setDeckPlaybackRate(fromDeckId, stepOut.fromRate, true);
          audioEngine.setDeckPlaybackRate(toDeckId, stepOut.toRate, true);
          audioEngine.setDeckHeadroomTrim(fromDeckId, stepOut.headroomTrim);
          audioEngine.setDeckHeadroomTrim(toDeckId, stepOut.headroomTrim);

          audioEngine.setDeckEchoOut(fromDeckId, { active: false });
          audioEngine.setDeckReverb(fromDeckId, { active: false });

          if (stepOut.stemOutWeights) {
            audioEngine.setDeckStemMix(fromDeckId, stepOut.stemOutWeights, 0.05);
          }
          if (stepOut.stemInWeights) {
            audioEngine.setDeckStemMix(toDeckId, stepOut.stemInWeights, 0.05);
          }

          audioEngine.updateCrossfader(stepOut.crossfader);
          audioEngine.updateChannelEq(fromDeckId, stepOut.fromEq);
          audioEngine.updateChannelEq(toDeckId, stepOut.toEq);

          const phaseChanged = stepOut.phase !== lastPhaseState;
          if (phaseChanged) {
            lastPhaseState = stepOut.phase;
            setAutoDjPhase(stepOut.phase);
          }

          if (now - lastUiSyncMs >= 32 || t >= 1 || phaseChanged) {
            lastUiSyncMs = now;
            const uiRate = stepOut.toRate;
            setDeck(toDeckId, (prev) => ({
              ...prev,
              playbackRate: uiRate,
              syncedBpm:
                Math.abs(uiRate - 1) <= 0.004
                  ? null
                  : Math.round(toBaseBpm * uiRate * 10) / 10,
            }));
            setMixer((prev) => ({
              ...prev,
              crossfader: stepOut.crossfader,
              [fromDeckId]: stepOut.fromEq,
              [toDeckId]: stepOut.toEq,
            }));
          }

          if (t >= 1) {
            autoDjMixRafRef.current = null;
            autoDjAccelerateBlendRef.current = false;
            if (autoMixTimerRef.current) {
              window.clearTimeout(autoMixTimerRef.current);
              autoMixTimerRef.current = null;
            }

            if (outLoopEngaged) {
              audioEngine.stopDeckIntroLoop(fromDeckId);
              if (activeFromEl) {
                try {
                  activeFromEl.muted = false;
                } catch {
                  // Ignore
                }
              }
            }
            audioEngine.setDeckEchoOut(fromDeckId, { active: false });
            audioEngine.setDeckReverb(fromDeckId, { active: false });
            audioEngine.setDeckHeadroomTrim(fromDeckId, 1.0);
            audioEngine.setDeckHeadroomTrim(toDeckId, 1.0);
            const latestFromStem = (fromDeckId === 'A' ? deckARef.current : deckBRef.current).stemMode;
            const latestToStem = (toDeckId === 'A' ? deckARef.current : deckBRef.current).stemMode;
            audioEngine.setDeckStemMode(fromDeckId, latestFromStem);
            audioEngine.setDeckStemMode(toDeckId, latestToStem);

            audioEngine.setDeckAutoControlled(fromDeckId, false);
            setDeck(fromDeckId, (prev) => ({
              ...prev,
              isPlaying: false,
              currentTime: 0,
              playbackRate: 1,
              syncedBpm: null,
            }));
            audioEngine.setDeckPlaybackRate(fromDeckId, 1, true);

            const cleanNeutral: ChannelEqState = {
              high: 0,
              mid: 0,
              low: 0,
              filter: 0,
              volume: 1.0,
            };
            audioEngine.updateCrossfader(targetSide);
            audioEngine.updateChannelEq(fromDeckId, cleanNeutral);
            audioEngine.updateChannelEq(toDeckId, cleanNeutral);

            setMixer((prev) => ({
              ...prev,
              crossfader: targetSide,
              [fromDeckId]: cleanNeutral,
              [toDeckId]: cleanNeutral,
            }));

            autoTransitionDeckRef.current = null;
            standbyPlanRef.current = null;

            audioEngine.setDeckAutoControlled(toDeckId, false);
            setDeck(toDeckId, (prev) => ({
              ...prev,
              playbackRate: 1,
              syncedBpm: null,
            }));
            audioEngine.setDeckPlaybackRate(toDeckId, 1, true);
            setAutoDjPhase(mixerRef.current.autoMixEnabled ? 'standby' : 'idle');

            if (mixerRef.current.autoMixEnabled && incomingTrack) {
              const steadyBpm =
                incomingTrack.bpm ??
                (incomingTrack.name ? extractBpmFromTrackName(incomingTrack.name) : null);
              ensureOppositeDeckQueued(toDeckId, incomingTrack, true, undefined, steadyBpm);
            }
            return;
          }

          if (typeof document !== 'undefined' && document.hidden) {
            autoMixTimerRef.current = window.setTimeout(stepBlendFrame, 32);
          } else {
            autoDjMixRafRef.current = window.requestAnimationFrame(stepBlendFrame);
          }
        };

        stepBlendFrame();
      };

      if (beatWaitMs > 18 && fromEl && !fromEl.paused) {
        autoDjForceBlendNowRef.current = () => {
          startBlendLoop();
        };
        const predictiveLeadSrc = 0.028 * Math.max(0.5, fromStartRate);
        const waitTriggerAtSrc = Math.max(liveFromTime, targetFromSrcSec - predictiveLeadSrc);

        const pollBeatOne = () => {
          if (blendStarted || autoTransitionDeckRef.current !== fromDeckId) return;
          const liveNow = fromEl.currentTime;
          if (liveNow >= waitTriggerAtSrc || fromEl.paused || fromEl.ended) {
            startBlendLoop();
            return;
          }
          if (typeof document !== 'undefined' && document.hidden) {
            const remMs = Math.max(
              10,
              Math.round(((waitTriggerAtSrc - liveNow) / Math.max(0.5, fromStartRate)) * 1000)
            );
            autoDjBeatTimerRef.current = window.setTimeout(() => {
              startBlendLoop();
            }, remMs);
          } else {
            autoDjWaitRafRef.current = window.requestAnimationFrame(pollBeatOne);
          }
        };

        autoDjBeatTimerRef.current = window.setTimeout(() => {
          startBlendLoop();
        }, Math.max(120, beatWaitMs + 180));

        if (typeof document !== 'undefined' && document.hidden) {
          if (autoDjBeatTimerRef.current) {
            window.clearTimeout(autoDjBeatTimerRef.current);
          }
          autoDjBeatTimerRef.current = window.setTimeout(() => {
            startBlendLoop();
          }, beatWaitMs);
        } else {
          autoDjWaitRafRef.current = window.requestAnimationFrame(pollBeatOne);
        }
      } else if (beatWaitMs > 12) {
        autoDjForceBlendNowRef.current = () => {
          startBlendLoop();
        };
        autoDjBeatTimerRef.current = window.setTimeout(() => {
          startBlendLoop();
        }, beatWaitMs);
      } else {
        await startBlendLoop();
      }
    },
    [
      advanceDrivePoolToNextPageOrFolder,
      clearAutoDjTimers,
      ensureOppositeDeckQueued,
      getAutoDjPool,
      hasFreshUnplayedCandidate,
      loadPoolTrackToDeck,
      markAutoDjPlayed,
      resolveAutoDjEntryToTrack,
      selectNextAutoDjCandidate,
      showToast,
    ]
  );

  const handleTimeUpdate = (deckId: DeckId, currentTime: number, duration: number) => {
    setDeck(deckId, (prev) => ({
      ...prev,
      currentTime,
      duration: duration > 0 ? duration : prev.duration,
    }));

    const activeDeck = deckId === 'A' ? deckARef.current : deckBRef.current;
    if (
      !mixerRef.current.autoMixEnabled ||
      !activeDeck.isPlaying ||
      duration <= 5 ||
      autoTransitionDeckRef.current !== null
    ) {
      return;
    }

    const otherDeck = deckId === 'A' ? deckBRef.current : deckARef.current;
    const rate = activeDeck.playbackRate ?? 1;
    const realRemaining = (duration - currentTime) / Math.max(0.5, rate);

    let triggerAtSec = computeTrackMixOutSec(
      activeDeck.track,
      duration,
      autoDjMixStyleRef.current
    );

    // Use the musical decision engine's cue if standby track is analyzed and paired
    if (activeDeck.track && otherDeck.track && !otherDeck.isPlaying && autoTransitionDeckRef.current === null) {
      const pairKey = `${activeDeck.track.id}:${Math.round(activeDeck.track.bpm || 0)}:${activeDeck.track.phrases?.length || 0}:${Math.round(activeDeck.track.coroMixOutSec || 0)}->${otherDeck.track.id}:${Math.round(otherDeck.track.bpm || 0)}:${otherDeck.track.phrases?.length || 0}:${autoDjMixStyleRef.current}`;
      let cachedPlan =
        standbyPlanRef.current?.pairKey === pairKey ? standbyPlanRef.current.plan : null;
      if (!cachedPlan) {
        cachedPlan = planDjTransition({
          outgoing: activeDeck.track,
          incoming: otherDeck.track,
          currentTimeSec: currentTime,
          outgoingPlaybackRate: rate,
          mixStyle: autoDjMixStyleRef.current,
          isManual: false,
        });
        standbyPlanRef.current = { pairKey, plan: cachedPlan };
      }
      triggerAtSec = cachedPlan.outCueSec;
    }

    // Keep live countdown & suggested mix cue synced
    const mixInSec =
      autoTransitionDeckRef.current !== null
        ? 0
        : Math.max(0, Math.ceil((triggerAtSec - currentTime) / Math.max(0.5, rate)));
    setAutoDjNextInfo((prev) =>
      prev.mixInSec === mixInSec && prev.suggestedMixOutSec === triggerAtSec
        ? prev
        : { ...prev, mixInSec, suggestedMixOutSec: triggerAtSec }
    );

    // Proactively ensure opposite deck is pre-loaded & analyzed before mix point
    if ((realRemaining <= 60 || currentTime >= 10) && autoTransitionDeckRef.current !== deckId) {
      ensureOppositeDeckQueued(deckId, activeDeck.track, false);
    }

    // Anticipate ~0.55s so media playback & instant Pre-Sync open cleanly right on Beat-1 without delay
    const baseBpm = getInterpolatedBpmAt(activeDeck.track, currentTime, activeDeck.track?.bpm || 100);
    const beatSrcSec = 60 / Math.max(55, baseBpm);
    const prepareAtSec = Math.max(2.0, triggerAtSec - Math.min(0.6, beatSrcSec * 0.95));

    if (
      currentTime >= prepareAtSec &&
      autoTransitionDeckRef.current !== deckId &&
      autoTransitionDeckRef.current === null
    ) {
      triggerAutoMixTransition(deckId, false);
    }
  };

  const handleEnded = (deckId: DeckId) => {
    setDeck(deckId, (prev) => ({ ...prev, isPlaying: false, currentTime: 0 }));
    if (mixerRef.current.autoMixEnabled && autoTransitionDeckRef.current !== deckId) {
      triggerAutoMixTransition(deckId, false);
    }
  };

  const handleChangePitch = (deckId: DeckId, pitchSemitones: number) => {
    audioEngine.resume();
    setDeck(deckId, (prev) => ({ ...prev, pitchSemitones }));
  };

  const handleChangePlaybackRate = (deckId: DeckId, rawRate: number) => {
    standbyPlanRef.current = null;
    if (autoDjGlideTimerRef.current) {
      window.clearInterval(autoDjGlideTimerRef.current);
      autoDjGlideTimerRef.current = null;
    }
    audioEngine.resume();
    audioEngine.setDeckAutoControlled(deckId, false);
    const clamped = Math.max(0.78, Math.min(1.25, rawRate));
    const finalRate = Math.abs(clamped - 1) <= 0.002 ? 1 : Number(clamped.toFixed(4));
    audioEngine.setDeckPlaybackRate(deckId, finalRate, true);
    setDeck(deckId, (prev) => {
      const bpm = prev.track?.bpm;
      return {
        ...prev,
        playbackRate: finalRate,
        syncedBpm:
          finalRate === 1 || !bpm ? null : Math.round(bpm * finalRate * 10) / 10,
      };
    });
  };

  const handleSyncDeckBpm = (deckId: DeckId) => {
    standbyPlanRef.current = null;
    if (autoDjGlideTimerRef.current) {
      window.clearInterval(autoDjGlideTimerRef.current);
      autoDjGlideTimerRef.current = null;
    }
    audioEngine.resume();
    audioEngine.setDeckAutoControlled(deckId, false);

    const otherDeckId: DeckId = deckId === 'A' ? 'B' : 'A';
    const thisDeck = deckId === 'A' ? deckARef.current : deckBRef.current;
    const otherDeck = otherDeckId === 'A' ? deckARef.current : deckBRef.current;
    const curRate = thisDeck.playbackRate ?? 1;

    // Second tap when already synced/pitched -> glide smoothly back to incoming song's natural BPM (1.0x)
    if (Math.abs(curRate - 1) > 0.004) {
      const targetNaturalBpm = thisDeck.track?.bpm
        ? Math.round(thisDeck.track.bpm)
        : null;
      if (!thisDeck.isPlaying) {
        audioEngine.setDeckPlaybackRate(deckId, 1, true);
        setDeck(deckId, (prev) => ({ ...prev, playbackRate: 1, syncedBpm: null }));
        showToast(
          targetNaturalBpm
            ? `Deck ${deckId}: bloqueado al BPM natural (${targetNaturalBpm} BPM)`
            : `Deck ${deckId}: Pitch 0% (BPM original)`
        );
        return;
      }
      const startRate = curRate;
      let step = 0;
      const steps = 20;
      autoDjGlideTimerRef.current = window.setInterval(() => {
        step++;
        const p = step / steps;
        const ease = p * p * (3 - 2 * p);
        const nextRate = step >= steps ? 1 : Number((startRate + (1 - startRate) * ease).toFixed(4));
        audioEngine.setDeckPlaybackRate(deckId, nextRate, true);
        setDeck(deckId, (prev) => ({
          ...prev,
          playbackRate: nextRate,
          syncedBpm:
            nextRate === 1 || !prev.track?.bpm
              ? null
              : Math.round(prev.track.bpm * nextRate * 10) / 10,
        }));
        if (step >= steps && autoDjGlideTimerRef.current) {
          window.clearInterval(autoDjGlideTimerRef.current);
          autoDjGlideTimerRef.current = null;
        }
      }, 45);
      showToast(
        targetNaturalBpm
          ? `Deck ${deckId}: regresando suave a ${targetNaturalBpm} BPM`
          : `Deck ${deckId}: regresando al BPM original`
      );
      return;
    }

    const thisBpm =
      thisDeck.track?.bpm ??
      (thisDeck.track?.name && hasExplicitBpmTag(thisDeck.track.name)
        ? extractBpmFromTrackName(thisDeck.track.name)
        : null);
    const otherBaseBpm =
      otherDeck.track?.bpm ??
      (otherDeck.track?.name && hasExplicitBpmTag(otherDeck.track.name)
        ? extractBpmFromTrackName(otherDeck.track.name)
        : null);
    const otherEffBpm = otherBaseBpm ? otherBaseBpm * (otherDeck.playbackRate ?? 1) : null;

    if (!thisBpm || !otherEffBpm) {
      showToast('Carga dos canciones con BPM analizado para igualar con SYNC');
      return;
    }

    const sync = computeTempoSync(otherEffBpm, thisBpm);
    audioEngine.setDeckPlaybackRate(deckId, sync.ratio, true);
    setDeck(deckId, (prev) => ({
      ...prev,
      playbackRate: sync.ratio,
      syncedBpm: Math.abs(sync.ratio - 1) <= 0.004 ? null : sync.targetBpm,
    }));
    showToast(`Deck ${deckId} SYNC → ${sync.label}`);
  };

  const handleChangeSource = (deckId: DeckId, source: DeckSource) => {
    if (source !== 'local') {
      const el = audioEngine.getDeckMediaElement(deckId);
      if (el && !el.paused) {
        el.pause();
      }
      audioEngine.stopDeckIntroLoop(deckId);
      audioEngine.setDeckAutoControlled(deckId, false);
    }
    setDeck(deckId, (prev) => ({ ...prev, source, isPlaying: false }));
  };

  const handleUnloadDeck = (deckId: DeckId) => {
    deckConsumedRef.current[deckId] = false;
    setDeck(deckId, () => createInitialDeck(deckId));
    showToast(`Deck ${deckId} limpiado`);
  };

  const handleToggleFullscreen = async () => {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch {
      // Fullscreen denied in sandboxed iframe
    }
  };

  const handleChangeStemMode = (
    deckId: DeckId,
    stemMode: StemMode,
    recommendedEq?: { high: number; mid: number; low: number }
  ) => {
    const targetDeck = deckId === 'A' ? deckARef.current : deckBRef.current;
    if (stemMode !== 'full' && (targetDeck.source !== 'local' || !targetDeck.track)) {
      showToast('Carga una canción local (MP3/MP4) para quitar la voz en tiempo real');
      return;
    }
    audioEngine.resume();
    setDeck(deckId, (prev) => ({ ...prev, stemMode }));
    if (recommendedEq) {
      setMixer((prev) => ({
        ...prev,
        [deckId]: {
          ...prev[deckId],
          high: recommendedEq.high,
          mid: recommendedEq.mid,
          low: recommendedEq.low,
        },
      }));
    }
    if (stemMode === 'instrumental') {
      showToast(`Deck ${deckId}: Voz removida — Modo Pista activo`);
    } else if (stemMode === 'full') {
      showToast(`Deck ${deckId}: Audio original restaurado`);
    } else {
      showToast(`Separación IA aplicada en Deck ${deckId}: ${stemMode}`);
    }
  };

  // Mixer & Auto DJ Session
  const handleChangeChannel = (deckId: DeckId, patch: Partial<ChannelEqState>) => {
    audioEngine.resume();
    setMixer((prev) => ({
      ...prev,
      [deckId]: { ...prev[deckId], ...patch },
    }));
  };

  const handleToggleCuePfl = (deckId: DeckId) => {
    audioEngine.resume();
    setCuePfl((prev) => {
      const next = !prev[deckId];
      audioEngine.setDeckPflCue(deckId, next);
      showToast(
        next
          ? `Pre-escucha Deck ${deckId} ON — escuchas fuera del aire antes de soltar`
          : `Pre-escucha Deck ${deckId} desactivada`
      );
      return { ...prev, [deckId]: next };
    });
  };

  const startOrEnableAutoDj = useCallback(
    async (explicitSource?: {
      sourceType: AutoDjSourceType;
      playlistId?: string | null;
      driveFolderId?: string | null;
      label: string;
    }) => {
      audioEngine.resume();
      const dA = deckARef.current;
      const dB = deckBRef.current;

      const isDriveContext =
        !explicitSource &&
        driveFilesRef.current.length > 0 &&
        (libraryTabRef.current === 'drive' ||
          dA.track?.id.startsWith('drive-') ||
          dB.track?.id.startsWith('drive-'));

      const chosenSource = explicitSource
        ? {
            sourceType: explicitSource.sourceType,
            playlistId: explicitSource.playlistId ?? null,
            driveFolderId: explicitSource.driveFolderId ?? null,
            label: explicitSource.label,
          }
        : isDriveContext
        ? {
            sourceType: 'drive' as const,
            playlistId: null,
            driveFolderId: driveSelectedFolderIdRef.current ?? null,
            label:
              driveSelectedFolderIdRef.current
                ? driveFoldersRef.current.find((f) => f.id === driveSelectedFolderIdRef.current)
                    ?.name || 'Carpeta Drive'
                : 'Google Drive',
          }
        : selectedPlaylistIdRef.current
        ? {
            sourceType: 'playlist' as const,
            playlistId: selectedPlaylistIdRef.current,
            driveFolderId: null,
            label:
              playlistsRef.current.find((p) => p.id === selectedPlaylistIdRef.current)?.name ||
              'Carpeta',
          }
        : {
            sourceType: 'all-local' as const,
            playlistId: null,
            driveFolderId: null,
            label: 'Todas las pistas',
          };

      setAutoDjSource(chosenSource);
      autoDjSourceRef.current = chosenSource;
      autoDjPlayedIdsRef.current.clear();
      autoDjPlayedNamesRef.current.clear();
      autoDjVisitedDriveFolderIdsRef.current.clear();
      if (chosenSource.sourceType === 'drive') {
        autoDjVisitedDriveFolderIdsRef.current.add(chosenSource.driveFolderId ?? '__ROOT__');
      }
      driveFailedIdsRef.current.clear();
      setAutoDjPhase('standby');

      const bothEmpty = !dA.track && !dA.youtubeId && !dB.track && !dB.youtubeId;
      const pool = getAutoDjPool(dA.track || dB.track, chosenSource);

      // Auto-populate visible Auto DJ Queue when starting a local/playlist session if queue is empty
      if (chosenSource.sourceType !== 'drive' && autoDjQueueIdsRef.current.length === 0 && pool.length > 0) {
        const seededIds = pool.map((e) => e.id);
        setAutoDjQueueIds(seededIds);
        autoDjQueueIdsRef.current = seededIds;
      }

      if (pool.length === 0 && bothEmpty) {
        showToast(`No hay canciones en "${chosenSource.label}" para iniciar Auto DJ`);
        return;
      }

      standbyPlanRef.current = null;
      const playingDeckId: DeckId | null =
        dA.isPlaying && !dB.isPlaying ? 'A' : dB.isPlaying && !dA.isPlaying ? 'B' : null;
      setMixer((prev) => ({
        ...prev,
        autoMixEnabled: true,
        ...(playingDeckId
          ? {
              crossfader: playingDeckId === 'B' ? 1 : -1,
              [playingDeckId]: {
                ...prev[playingDeckId],
                high: 0,
                mid: 0,
                low: 0,
                filter: 0,
                volume: Math.max(1.0, prev[playingDeckId].volume || 1.0),
              },
            }
          : bothEmpty || explicitSource
          ? { crossfader: -1 }
          : !dA.isPlaying && !dB.isPlaying && dB.track && !dA.track
          ? { crossfader: 1 }
          : !dA.isPlaying && !dB.isPlaying && dA.track
          ? { crossfader: -1 }
          : {}),
      }));

      if (explicitSource && !dA.isPlaying && !dB.isPlaying && pool.length > 0) {
        // Fresh folder DJ session: find first playable track, load Deck A, start playing, pre-queue Deck B
        let firstTrack: TrackItem | null = null;
        for (let i = 0; i < Math.min(4, pool.length); i++) {
          firstTrack = await resolveAutoDjEntryToTrack(pool[i]);
          if (firstTrack || (!getDriveAccessToken() && pool[i].kind === 'drive')) break;
        }
        if (firstTrack) {
          markAutoDjPlayed(firstTrack);
          setMixer((prev) => ({
            ...prev,
            crossfader: -1,
            A: { high: 0, mid: 0, low: 0, filter: 0, volume: 1.0 },
          }));
          await loadPoolTrackToDeck('A', firstTrack, true, 1, null);
          await ensureOppositeDeckQueued('A', firstTrack, true, chosenSource);
          showToast(
            autoDjMixStyleRef.current === 'coro'
              ? `Auto DJ iniciado en "${chosenSource.label}": pre-sync BPM y mezcla en Coro/Drop`
              : `Auto DJ iniciado en "${chosenSource.label}": tema completo y mezcla por BPM`
          );
          return;
        }
        setMixer((prev) => ({ ...prev, autoMixEnabled: false }));
        setAutoDjPhase('idle');
        return;
      }

      const setupManualPreloadedStandby = (
        leadDeckId: DeckId,
        leadDeck: DeckState,
        standbyDeckId: DeckId,
        standbyDeck: DeckState
      ) => {
        if (!leadDeck.track || !standbyDeck.track) return;
        const plan = planDjTransition({
          outgoing: leadDeck.track,
          incoming: standbyDeck.track,
          currentTimeSec: leadDeck.currentTime,
          outgoingPlaybackRate: leadDeck.playbackRate ?? 1,
          mixStyle: autoDjMixStyleRef.current,
          isManual: false,
        });
        standbyPlanRef.current = {
          pairKey: `${leadDeck.track.id}:${Math.round(leadDeck.track.bpm || 0)}:${leadDeck.track.phrases?.length || 0}:${Math.round(leadDeck.track.coroMixOutSec || 0)}->${standbyDeck.track.id}:${Math.round(standbyDeck.track.bpm || 0)}:${standbyDeck.track.phrases?.length || 0}:${autoDjMixStyleRef.current}`,
          plan,
        };
        const standbyRate = plan.beatSyncAllowed ? plan.startRatio : 1;
        const standbySyncedBpm =
          plan.beatSyncAllowed && plan.sync.mode !== 'fallback' ? plan.sync.targetBpm : null;
        audioEngine.setDeckPlaybackRate(standbyDeckId, standbyRate, true);
        setDeck(standbyDeckId, (prev) =>
          prev.isPlaying || !prev.track || prev.track.id !== standbyDeck.track!.id
            ? prev
            : {
                ...prev,
                currentTime: plan.inCueSec,
                cuePoint: plan.inCueSec,
                playbackRate: standbyRate,
                syncedBpm: standbySyncedBpm,
              }
        );
        const rateFrom = Math.max(0.5, leadDeck.playbackRate ?? 1);
        setAutoDjNextInfo((prev) => ({
          ...prev,
          name: standbyDeck.track?.name || null,
          bpm: standbyDeck.track?.bpm || null,
          targetRate: standbyRate,
          syncModeLabel: `${plan.technique.toUpperCase()} · ${plan.sync.label}`,
          mixInSec: Math.max(0, Math.ceil((plan.outCueSec - leadDeck.currentTime) / rateFrom)),
          suggestedMixOutSec: plan.outCueSec,
          suggestedMixInSec: plan.inCueSec,
        }));
      };

      if (dA.isPlaying && dA.source === 'local') {
        markAutoDjPlayed(dA.track);
        const dupOnB =
          Boolean(dB.track && dA.track) &&
          normalizeTrackNameKey(dB.track?.name) === normalizeTrackNameKey(dA.track?.name);
        if (dB.track && !deckConsumedRef.current.B && !dupOnB) {
          setupManualPreloadedStandby('A', dA, 'B', dB);
        } else {
          await ensureOppositeDeckQueued('A', dA.track, Boolean(explicitSource) || dupOnB, chosenSource);
        }
      } else if (dB.isPlaying && dB.source === 'local') {
        markAutoDjPlayed(dB.track);
        const dupOnA =
          Boolean(dA.track && dB.track) &&
          normalizeTrackNameKey(dA.track?.name) === normalizeTrackNameKey(dB.track?.name);
        if (dA.track && !deckConsumedRef.current.A && !dupOnA) {
          setupManualPreloadedStandby('B', dB, 'A', dA);
        } else {
          await ensureOppositeDeckQueued('B', dB.track, Boolean(explicitSource) || dupOnA, chosenSource);
        }
      } else if (dA.track && dA.source === 'local') {
        // Deck A is loaded & paused: ensure clean A output, start playing Deck A, and prepare Deck B!
        markAutoDjPlayed(dA.track);
        const cleanEq: ChannelEqState = { high: 0, mid: 0, low: 0, filter: 0, volume: 1.0 };
        setMixer((prev) => ({ ...prev, crossfader: -1, A: cleanEq, B: cleanEq }));
        audioEngine.updateCrossfader(-1);
        audioEngine.updateChannelEq('A', cleanEq);
        audioEngine.updateChannelEq('B', cleanEq);
        const startPosA =
          dA.currentTime >= (dA.duration || dA.track.durationSec || 180) * 0.85
            ? (dA.track.introStartSec ?? 0)
            : dA.currentTime;
        setDeck('A', (prev) => ({ ...prev, isPlaying: true, currentTime: startPosA }));
        const dupOnB =
          Boolean(dB.track) &&
          normalizeTrackNameKey(dB.track?.name) === normalizeTrackNameKey(dA.track.name);
        if (dB.track && !deckConsumedRef.current.B && !dupOnB) {
          setupManualPreloadedStandby('A', { ...dA, currentTime: startPosA }, 'B', dB);
        } else {
          await ensureOppositeDeckQueued('A', dA.track, Boolean(explicitSource) || dupOnB, chosenSource);
        }
      } else if (dB.track && dB.source === 'local') {
        markAutoDjPlayed(dB.track);
        const cleanEq: ChannelEqState = { high: 0, mid: 0, low: 0, filter: 0, volume: 1.0 };
        setMixer((prev) => ({ ...prev, crossfader: 1, A: cleanEq, B: cleanEq }));
        audioEngine.updateCrossfader(1);
        audioEngine.updateChannelEq('A', cleanEq);
        audioEngine.updateChannelEq('B', cleanEq);
        const startPosB =
          dB.currentTime >= (dB.duration || dB.track.durationSec || 180) * 0.85
            ? (dB.track.introStartSec ?? 0)
            : dB.currentTime;
        setDeck('B', (prev) => ({ ...prev, isPlaying: true, currentTime: startPosB }));
        const dupOnA =
          Boolean(dA.track) &&
          normalizeTrackNameKey(dA.track?.name) === normalizeTrackNameKey(dB.track.name);
        if (dA.track && !deckConsumedRef.current.A && !dupOnA) {
          setupManualPreloadedStandby('B', { ...dB, currentTime: startPosB }, 'A', dA);
        } else {
          await ensureOppositeDeckQueued('B', dB.track, Boolean(explicitSource) || dupOnA, chosenSource);
        }
      } else if (bothEmpty && pool.length > 0) {
        let firstTrack: TrackItem | null = null;
        for (let i = 0; i < Math.min(4, pool.length); i++) {
          firstTrack = await resolveAutoDjEntryToTrack(pool[i]);
          if (firstTrack || (!getDriveAccessToken() && pool[i].kind === 'drive')) break;
        }
        if (firstTrack) {
          markAutoDjPlayed(firstTrack);
          await loadPoolTrackToDeck('A', firstTrack, true, 1, null);
          await ensureOppositeDeckQueued('A', firstTrack, true, chosenSource);
        } else {
          setMixer((prev) => ({ ...prev, autoMixEnabled: false }));
          setAutoDjPhase('idle');
          return;
        }
      }

      const activeLeadDeck = dA.isPlaying ? dA : dB.isPlaying ? dB : dA.track ? dA : dB;
      if (activeLeadDeck?.track && activeLeadDeck.duration > 5 && !standbyPlanRef.current) {
        const trig = computeTrackMixOutSec(
          activeLeadDeck.track,
          activeLeadDeck.duration,
          autoDjMixStyleRef.current
        );
        const initialCountdown = Math.max(
          0,
          Math.ceil((trig - activeLeadDeck.currentTime) / Math.max(0.5, activeLeadDeck.playbackRate ?? 1))
        );
        setAutoDjNextInfo((prev) => ({
          ...prev,
          mixInSec: initialCountdown,
          suggestedMixOutSec: trig,
        }));
      }

      showToast(
        autoDjMixStyleRef.current === 'coro'
          ? `Auto DJ ON (${chosenSource.label}): pre-sync BPM y mezcla en Coro`
          : autoDjMixStyleRef.current === 'any'
          ? `Auto DJ ON (${chosenSource.label}): mezcla automática en cualquier parte`
          : `Auto DJ ON (${chosenSource.label}): tema completo y mezcla en la Cola`
      );
    },
    [
      computeTrackMixOutSec,
      ensureOppositeDeckQueued,
      getAutoDjPool,
      loadPoolTrackToDeck,
      resolveAutoDjEntryToTrack,
      showToast,
    ]
  );

  const stopAutoDj = useCallback(() => {
    clearAutoDjTimers();
    autoTransitionDeckRef.current = null;
    autoDjPreloadKeyRef.current = null;
    autoDjPlayedIdsRef.current.clear();
    autoDjPlayedNamesRef.current.clear();
    autoDjVisitedDriveFolderIdsRef.current.clear();
    setAutoDjPhase('idle');
    setAutoDjNextInfo({
      name: null,
      bpm: null,
      targetRate: null,
      syncModeLabel: null,
      mixInSec: null,
      suggestedMixOutSec: null,
      suggestedMixInSec: null,
    });
    setMixer((prev) => ({
      ...prev,
      autoMixEnabled: false,
    }));
    showToast('Auto DJ detenido');
  }, [clearAutoDjTimers, showToast]);

  const handleToggleAutoMix = () => {
    if (mixerRef.current.autoMixEnabled) {
      stopAutoDj();
    } else {
      startOrEnableAutoDj();
    }
  };

  const handleSetAutoDjMixStyle = useCallback(
    (next: AutoDjMixStyle) => {
      standbyPlanRef.current = null;
      autoDjMixStyleRef.current = next;
      setAutoDjMixStyle(next);
      const dA = deckARef.current;
      const dB = deckBRef.current;
      const active = dA.isPlaying ? dA : dB.isPlaying ? dB : dA.track ? dA : dB;
      if (active?.track && active.duration > 5) {
        const trig = computeTrackMixOutSec(active.track, active.duration, next);
        const rem =
          autoTransitionDeckRef.current !== null
            ? 0
            : Math.max(0, Math.ceil((trig - active.currentTime) / Math.max(0.5, active.playbackRate ?? 1)));
        setAutoDjNextInfo((prev) => ({
          ...prev,
          mixInSec: rem,
          suggestedMixOutSec: trig,
        }));
      }
      showToast(
        next === 'outro'
          ? 'Auto DJ: tocará completo y mezclará en la Cola'
          : next === 'any'
          ? 'Auto DJ: mezclará en cualquier parte al próximo compás'
          : 'Auto DJ: mezclará cuando suene el Coro'
      );
    },
    [computeTrackMixOutSec, showToast]
  );

  const handleToggleAutoDjMixStyle = useCallback(() => {
    const order: AutoDjMixStyle[] = ['coro', 'outro', 'any'];
    const curIdx = order.indexOf(autoDjMixStyleRef.current);
    const next = order[(curIdx + 1) % order.length];
    handleSetAutoDjMixStyle(next);
  }, [handleSetAutoDjMixStyle]);

  const handleAddTracksToAutoDjQueue = useCallback(
    (trackIds: string[]) => {
      if (!trackIds.length) return;
      let addedCount = 0;
      const hadEmptyQueue = autoDjQueueIdsRef.current.length === 0;
      setAutoDjQueueIds((prev) => {
        const existing = new Set(prev);
        const toAdd = trackIds.filter((id) => !existing.has(id));
        addedCount = toAdd.length;
        const next = [...prev, ...toAdd];
        autoDjQueueIdsRef.current = next;
        return next;
      });
      if (addedCount > 0) {
        standbyPlanRef.current = null;
        if (mixerRef.current.autoMixEnabled && autoTransitionDeckRef.current === null) {
          const dA = deckARef.current;
          const dB = deckBRef.current;
          const activeDeckId: DeckId | null =
            dA.isPlaying && !dB.isPlaying ? 'A' : dB.isPlaying && !dA.isPlaying ? 'B' : null;
          if (activeDeckId) {
            const activeDeck = activeDeckId === 'A' ? dA : dB;
            const otherDeckId: DeckId = activeDeckId === 'A' ? 'B' : 'A';
            const otherDeck = otherDeckId === 'A' ? dA : dB;
            if (!otherDeck.track || deckConsumedRef.current[otherDeckId] || hadEmptyQueue) {
              ensureOppositeDeckQueued(activeDeckId, activeDeck.track, true);
            }
          }
        }
        showToast(
          addedCount === 1
            ? 'Canción añadida a Lista Auto DJ'
            : `${addedCount} canciones añadidas a Lista Auto DJ`
        );
      } else {
        showToast('Esas canciones ya están en Lista Auto DJ');
      }
    },
    [ensureOppositeDeckQueued, showToast]
  );

  const handleToggleTrackInAutoDjQueue = useCallback(
    (trackId: string) => {
      let added = false;
      setAutoDjQueueIds((prev) => {
        const exists = prev.includes(trackId);
        added = !exists;
        const next = exists ? prev.filter((id) => id !== trackId) : [...prev, trackId];
        autoDjQueueIdsRef.current = next;
        return next;
      });
      showToast(added ? 'Añadida a Lista Auto DJ' : 'Quitada de Lista Auto DJ');
    },
    [showToast]
  );

  const handleMoveAutoDjQueueItem = useCallback((trackId: string, direction: 'up' | 'down') => {
    setAutoDjQueueIds((prev) => {
      const idx = prev.indexOf(trackId);
      if (idx === -1) return prev;
      const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
      if (targetIdx < 0 || targetIdx >= prev.length) return prev;
      const next = [...prev];
      const [item] = next.splice(idx, 1);
      next.splice(targetIdx, 0, item);
      autoDjQueueIdsRef.current = next;
      return next;
    });
  }, []);

  const handleClearAutoDjQueue = useCallback(() => {
    setAutoDjQueueIds([]);
    autoDjQueueIdsRef.current = [];
    showToast('Lista Auto DJ vaciada');
  }, [showToast]);

  const handleSkipAutoDjNext = () => {
    const dA = deckARef.current;
    const dB = deckBRef.current;
    const activeDeckId: DeckId =
      dA.isPlaying && !dB.isPlaying
        ? 'A'
        : dB.isPlaying && !dA.isPlaying
        ? 'B'
        : mixerRef.current.crossfader <= 0
        ? 'A'
        : 'B';
    const activeDeck = activeDeckId === 'A' ? dA : dB;
    const otherDeckId: DeckId = activeDeckId === 'A' ? 'B' : 'A';
    const otherDeck = otherDeckId === 'A' ? dA : dB;
    if (otherDeck.track) {
      markAutoDjPlayed(otherDeck.track);
    }
    ensureOppositeDeckQueued(activeDeckId, activeDeck.track, true);
    showToast('Buscando otra pista con otro nombre en la carpeta...');
  };

  const handleManualCrossfadeNow = () => {
    const dA = deckARef.current;
    const dB = deckBRef.current;
    const fromDeckId: DeckId =
      dA.isPlaying && !dB.isPlaying
        ? 'A'
        : dB.isPlaying && !dA.isPlaying
        ? 'B'
        : mixerRef.current.crossfader <= 0 && (dA.track || dA.youtubeId)
        ? 'A'
        : 'B';
    const fromDeck = fromDeckId === 'A' ? dA : dB;
    const toDeck = fromDeckId === 'A' ? dB : dA;
    const pool = getAutoDjPool(fromDeck.track);
    if (!fromDeck.track && !fromDeck.youtubeId && !toDeck.track && !toDeck.youtubeId && pool.length === 0) {
      showToast('Carga al menos dos pistas para usar Mezclar Ahora');
      return;
    }
    triggerAutoMixTransition(fromDeckId, true);
  };

  // File, Folder & .djlurivera Import (batched IndexedDB + parallel metadata)
  const handleImportFiles = async (fileList: FileList) => {
    const files = Array.from(fileList).sort((a, b) => {
      const pathA = ((a as any).webkitRelativePath as string) || a.name;
      const pathB = ((b as any).webkitRelativePath as string) || b.name;
      return pathA.localeCompare(pathB, undefined, { numeric: true, sensitivity: 'base' });
    });
    const createdPlaylists: Playlist[] = [];
    const playlistMap = new Map(playlists.map((p) => [p.name.toLowerCase(), p.id]));
    const mediaToPrepare: Array<{
      file: File;
      trackId: string;
      isVideo: boolean;
      targetPlaylistIds: string[];
    }> = [];

    for (const file of files) {
      if (file.name.endsWith('.djlurivera') || file.name.endsWith('.json')) {
        try {
          const text = await file.text();
          const parsed = JSON.parse(text);
          if (Array.isArray(parsed.tracks)) {
            setTracks((prev) => [...parsed.tracks, ...prev]);
          }
          if (Array.isArray(parsed.banks)) {
            setSamplerBanks((prev) => [...prev, ...parsed.banks]);
          }
          showToast(`Show importado: ${file.name}`);
        } catch {
          showToast(`Archivo ${file.name} no es un paquete ShowLive válido`);
        }
        continue;
      }

      const isAudioExt = /\.(mp3|wav|ogg|oga|m4a|m4b|aac|flac|opus|wma|aiff|aif|alac|mp2|amr|ac3|dts|ape|wv|caf)$/i.test(file.name);
      const isVideoExt = /\.(mp4|webm|mkv|mov|avi|m4v|flv|3gp)$/i.test(file.name);
      if (
        !file.type.startsWith('audio/') &&
        !file.type.startsWith('video/') &&
        !isAudioExt &&
        !isVideoExt
      ) {
        continue;
      }

      const relPath = (file as any).webkitRelativePath as string | undefined;
      let targetPlaylistIds: string[] = selectedPlaylistId ? [selectedPlaylistId] : [];
      if (relPath && relPath.includes('/')) {
        const folderName = relPath.split('/')[0].trim();
        if (folderName) {
          const key = folderName.toLowerCase();
          let plId = playlistMap.get(key);
          if (!plId) {
            plId = `pl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
            playlistMap.set(key, plId);
            createdPlaylists.push({ id: plId, name: folderName });
          }
          targetPlaylistIds = [plId];
        }
      }

      const trackId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const isVideo = file.type.startsWith('video/') || isVideoExt;
      mediaToPrepare.push({ file, trackId, isVideo, targetPlaylistIds });
    }

    const activeImportedPlaylistId =
      createdPlaylists[0]?.id || mediaToPrepare[0]?.targetPlaylistIds?.[0] || null;

    if (createdPlaylists.length > 0) {
      setPlaylists((prev) => [...prev, ...createdPlaylists]);
      setSelectedPlaylistId(createdPlaylists[0].id);
      selectedPlaylistIdRef.current = createdPlaylists[0].id;
    }

    if (mediaToPrepare.length > 0) {
      // Batch-save all blobs in ONE IndexedDB transaction
      saveMediaBlobsBatch(
        mediaToPrepare.map((m) => ({ key: `track:${m.trackId}`, blob: m.file }))
      );

      // Extract metadata durations concurrently
      const addedTracks: TrackItem[] = await Promise.all(
        mediaToPrepare.map(async ({ file, trackId, isVideo, targetPlaylistIds }) => {
          const objectUrl = URL.createObjectURL(file);
          const durationSec = await new Promise<number>((resolve) => {
            const el = document.createElement(isVideo ? 'video' : 'audio');
            el.preload = 'metadata';
            const fallbackTimer = window.setTimeout(() => resolve(180), 1500);
            el.onloadedmetadata = () => {
              window.clearTimeout(fallbackTimer);
              resolve(el.duration || 180);
            };
            el.onerror = () => {
              window.clearTimeout(fallbackTimer);
              resolve(180);
            };
            el.src = objectUrl;
          });
          return {
            id: trackId,
            name: file.name,
            bpm: extractBpmFromTrackName(file.name) ?? undefined,
            durationSec,
            sourceType: 'file',
            audioUrl: isVideo ? undefined : objectUrl,
            videoUrl: isVideo ? objectUrl : undefined,
            isVideo,
            playlistIds: targetPlaylistIds,
            hasAiLyrics: false,
          };
        })
      );

      const nextTracks = [...addedTracks, ...tracksRef.current];
      tracksRef.current = nextTracks;
      setTracks(nextTracks);

      // If Auto DJ is active when uploading a folder/tracks, auto-start & queue Deck A / B by BPM
      if (mixerRef.current.autoMixEnabled && addedTracks.length > 0) {
        const uploadedFolderLabel =
          createdPlaylists[0]?.name ||
          playlistsRef.current.find((p) => p.id === activeImportedPlaylistId)?.name ||
          'Todas las pistas';
        const nextSrc = activeImportedPlaylistId
          ? {
              sourceType: 'playlist' as const,
              playlistId: activeImportedPlaylistId,
              driveFolderId: null,
              label: uploadedFolderLabel,
            }
          : autoDjSourceRef.current;
        if (activeImportedPlaylistId) {
          setAutoDjSource(nextSrc);
          autoDjSourceRef.current = nextSrc;
          autoDjPlayedIdsRef.current.clear();
          autoDjPlayedNamesRef.current.clear();
        }

        const dA = deckARef.current;
        const dB = deckBRef.current;

        if (!dA.isPlaying && !dB.isPlaying) {
          audioEngine.resume();
          setMixer((prev) => ({
            ...prev,
            crossfader: -1,
            A: { high: 0, mid: 0, low: 0, filter: 0, volume: 1.0 },
          }));
          const firstAnalyzed =
            (await resolveAutoDjEntryToTrack({
              kind: 'local',
              id: addedTracks[0].id,
              name: addedTracks[0].name,
              bpm: addedTracks[0].bpm ?? null,
              track: addedTracks[0],
            })) || addedTracks[0];
          markAutoDjPlayed(firstAnalyzed);
          await loadPoolTrackToDeck('A', firstAnalyzed, true, 1, null);
          if (addedTracks.length > 1) {
            await ensureOppositeDeckQueued('A', firstAnalyzed, true, nextSrc);
            showToast(
              `Auto DJ activo: "${firstAnalyzed.name}" en Deck A y siguiente por BPM en Deck B`
            );
          } else {
            showToast(`Auto DJ activo: reproduciendo "${firstAnalyzed.name}" en Deck A`);
          }
        } else if (dA.isPlaying && !dB.isPlaying) {
          await ensureOppositeDeckQueued('A', dA.track, true, nextSrc);
          showToast(
            `Carpeta lista: tema compatible en Deck B para Auto DJ`
          );
        } else if (dB.isPlaying && !dA.isPlaying) {
          await ensureOppositeDeckQueued('B', dB.track, true, nextSrc);
          showToast(
            `Carpeta lista: tema compatible en Deck A para Auto DJ`
          );
        } else {
          showToast(`${addedTracks.length} pista(s) guardada(s) en la carpeta`);
        }
      } else if (activeImportedPlaylistId && createdPlaylists.length > 0) {
        showToast(
          `Carpeta "${createdPlaylists[0].name}" cargada (${addedTracks.length} pistas)`
        );
      } else {
        showToast(`${addedTracks.length} pista(s) guardada(s) localmente`);
      }
    }
  };

  const handleExportTrackOrShow = (track: TrackItem) => {
    const payload =
      track.hasAiLyrics && track.lyrics?.length
        ? {
            fileName: `${track.name}.lrc`,
            content: track.lyrics
              .map((l) => {
                const m = Math.floor(l.timeSec / 60)
                  .toString()
                  .padStart(2, '0');
                const s = (l.timeSec % 60).toFixed(2).padStart(5, '0');
                return `[${m}:${s}] ${l.text}`;
              })
              .join('\n'),
            mime: 'text/plain',
          }
        : {
            fileName: `${track.name.replace(/\.[^.]+$/, '')}.djlurivera`,
            content: JSON.stringify(
              {
                app: 'ShowLive',
                exportedAt: new Date().toISOString(),
                tracks: [track],
              },
              null,
              2
            ),
            mime: 'application/json',
          };

    const blob = new Blob([payload.content], { type: payload.mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = payload.fileName;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`Exportado: ${payload.fileName}`);
  };

  // YouTube Karaoke Search (with direct link parsing + client-side mirror fallback)
  const handleSearchYoutube = async (query: string) => {
    const trimmed = query.trim();
    if (!trimmed) return;
    setYtLoading(true);
    setYtError(null);

    // 1. Instant direct YouTube link / ID detection in browser
    const urlMatch = trimmed.match(
      /(?:(?:music\.|m\.|www\.)?youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/
    );
    const idMatch = trimmed.match(/^[A-Za-z0-9_-]{11}$/);
    const directId = urlMatch?.[1] || idMatch?.[0];
    if (directId) {
      setYtResults([
        {
          videoId: directId,
          title: `YouTube Video (${directId})`,
          channel: 'Enlace directo',
          duration: 'HD',
          thumbnail: `https://i.ytimg.com/vi/${directId}/hqdefault.jpg`,
          views: 'Directo',
        },
      ]);
      setYtLoading(false);
      return;
    }

    try {
      // 2. Try fast parallel race: local/Vercel /api/youtube/search AND live CORS Piped mirror
      const fetchJsonWithTimeout = async (url: string, ms: number) => {
        const ctrl = new AbortController();
        const t = window.setTimeout(() => ctrl.abort(), ms);
        try {
          const r = await fetch(url, { signal: ctrl.signal });
          const ct = r.headers.get('content-type') || '';
          if (!r.ok || !ct.includes('application/json')) {
            throw new Error('Bad response');
          }
          return await r.json();
        } finally {
          window.clearTimeout(t);
        }
      };

      const fmtSec = (sec?: number) => {
        if (!sec || !Number.isFinite(sec) || sec <= 0) return 'HD';
        const m = Math.floor(sec / 60);
        const s = Math.floor(sec % 60);
        return `${m}:${s.toString().padStart(2, '0')}`;
      };

      const backendTask = fetchJsonWithTimeout(
        `/api/youtube/search?q=${encodeURIComponent(trimmed)}`,
        4000
      ).then((data) => {
        if (!Array.isArray(data?.items) || data.items.length === 0) {
          throw new Error('No backend items');
        }
        return data.items as YouTubeSearchResult[];
      });

      const fetchPipedMirror = (baseUrl: string) =>
        fetchJsonWithTimeout(
          `${baseUrl}/search?q=${encodeURIComponent(trimmed)}&filter=videos`,
          5000
        ).then((d) => {
          const items = (Array.isArray(d?.items) ? d.items : [])
            .map((it: any) => {
              const m = String(it?.url || '').match(/v=([A-Za-z0-9_-]{11})/);
              if (!m?.[1]) return null;
              return {
                videoId: m[1],
                title: it.title || 'YouTube Video',
                channel: it.uploaderName || 'YouTube',
                duration: fmtSec(it.duration),
                thumbnail: `https://i.ytimg.com/vi/${m[1]}/hqdefault.jpg`,
                views: it.views ? `${Number(it.views).toLocaleString()} vistas` : '',
              };
            })
            .filter(Boolean) as YouTubeSearchResult[];
          if (items.length === 0) throw new Error('No piped items');
          return items.slice(0, 16);
        });

      let resolvedItems: YouTubeSearchResult[] | null = null;
      try {
        resolvedItems = await backendTask;
      } catch {
        // Fallback to browser CORS Piped mirrors only if backend endpoint fails
        resolvedItems = await Promise.any([
          fetchPipedMirror('https://api.piped.private.coffee'),
          fetchPipedMirror('https://pipedapi.ducks.party'),
        ]);
      }
      setYtResults(resolvedItems);
    } catch {
      setYtError(
        'No se pudieron obtener resultados en este momento. Intenta de nuevo o pega la URL del video.'
      );
    } finally {
      setYtLoading(false);
    }
  };

  const handleLoadYoutubeToDeck = (video: YouTubeSearchResult, deckId: DeckId) => {
    deckConsumedRef.current[deckId] = false;
    const el = audioEngine.getDeckMediaElement(deckId);
    if (el && !el.paused) {
      el.pause();
    }
    audioEngine.stopDeckIntroLoop(deckId);
    audioEngine.setDeckAutoControlled(deckId, false);
    setDeck(deckId, (prev) => ({
      ...prev,
      source: 'youtube',
      youtubeId: video.videoId,
      youtubeTitle: video.title,
      isPlaying: false,
    }));
    setMobileActiveDeck(deckId);
    showToast(`YouTube listo en Deck ${deckId}: ${video.title} (pulsa Play)`);
  };

  // Google Drive Music Library Handlers
  const loadDriveLibrary = useCallback(
    async (
      tokenOverride?: string,
      query = '',
      folderId: string | null = null,
      refreshFolders = false
    ) => {
      const token = tokenOverride || getDriveAccessToken();
      if (!token) {
        setNeedsDriveAuth(true);
        return;
      }

      const reqId = ++driveReqSeqRef.current;
      if (refreshFolders) {
        driveFailedIdsRef.current.clear();
      }
      setDriveLoading(true);
      setDriveError(null);
      setDriveQuery(query);

      try {
        const shouldFetchFolders = refreshFolders || driveFoldersRef.current.length === 0;
        const folderIds = folderId
          ? getDescendantFolderIds(folderId, driveFoldersRef.current)
          : undefined;
        const [musicRes, foldersRes] = await Promise.all([
          listDriveMusicFiles(token, { query, folderId, folderIds }),
          shouldFetchFolders ? listDriveFolders(token) : Promise.resolve(null),
        ]);
        if (reqId !== driveReqSeqRef.current) return;
        setDriveFiles(musicRes.files);
        setDriveNextPageToken(musicRes.nextPageToken);
        if (foldersRes) {
          setDriveFolders(foldersRes);
        }
        setDriveHasLoaded(true);
        setNeedsDriveAuth(false);
      } catch (err: any) {
        if (reqId !== driveReqSeqRef.current) return;
        if (err instanceof DriveAuthError) {
          clearDriveAccessToken();
          setNeedsDriveAuth(true);
          setDriveHasLoaded(false);
          setDriveError(err.message);
        } else {
          setDriveError(err?.message || 'No se pudo cargar tu música de Google Drive.');
        }
      } finally {
        if (reqId === driveReqSeqRef.current) {
          setDriveLoading(false);
        }
      }
    },
    []
  );

  useEffect(() => {
    if (
      libraryTab === 'drive' &&
      !needsDriveAuth &&
      !driveHasLoaded &&
      !driveLoading &&
      !driveError
    ) {
      const token = getDriveAccessToken();
      if (token) {
        loadDriveLibrary(token, driveQuery, driveSelectedFolderId, true);
      }
    }
  }, [
    libraryTab,
    needsDriveAuth,
    driveHasLoaded,
    driveLoading,
    driveError,
    driveQuery,
    driveSelectedFolderId,
    loadDriveLibrary,
  ]);

  const handleConnectDrive = async () => {
    if (driveConnecting) return;
    setDriveConnecting(true);
    setDriveError(null);
    try {
      const { user, accessToken, email } = await signInGoogleForDrive({
        allowRedirectFallback: true,
      });
      const accountEmail = email || user?.email || null;
      const prevEmail = driveAccountEmailRef.current;
      if (
        prevEmail &&
        accountEmail &&
        prevEmail.toLowerCase() !== accountEmail.toLowerCase()
      ) {
        clearDriveMediaCache();
      }
      driveFailedIdsRef.current.clear();
      setDriveAccountEmail(accountEmail);
      setNeedsDriveAuth(false);
      setDriveSelectedFolderId(null);
      await loadDriveLibrary(accessToken, '', null, true);
      showToast(`Google Drive conectado (${accountEmail || 'Google'})`);
    } catch (err: any) {
      const code = String(err?.code || '');
      if (code === 'auth/redirect-started') {
        return;
      }
      let msg = err?.message || 'No se pudo conectar con Google Drive.';
      if (code === 'auth/popup-closed-by-user') {
        msg = 'Cerraste la ventana de Google antes de conectar tu Drive.';
      } else if (code === 'auth/cancelled-popup-request') {
        msg = 'Ya hay una ventana de Google abierta. Completa el acceso o intenta de nuevo.';
      } else if (
        code === 'auth/popup-blocked' ||
        code === 'auth/operation-not-supported-in-this-environment'
      ) {
        msg =
          'Tu navegador bloqueó la ventana de Google dentro de la vista previa. Pulsa "Abrir en pestaña nueva" abajo para conectar tu Google Drive.';
      } else if (code === 'auth/unauthorized-domain') {
        msg = `El dominio "${window.location.hostname}" no está autorizado en Firebase Console (Authentication → Settings → Authorized domains).`;
      }
      setDriveError(msg);
      showToast(msg);
    } finally {
      setDriveConnecting(false);
    }
  };

  const handleSearchDrive = useCallback(
    (query: string, folderId?: string | null) => {
      const resolvedFolder = folderId !== undefined ? folderId : driveSelectedFolderId;
      loadDriveLibrary(undefined, query, resolvedFolder, false);
    },
    [driveSelectedFolderId, loadDriveLibrary]
  );

  const handleLoadMoreDrive = async () => {
    const token = getDriveAccessToken();
    if (!token || !driveNextPageToken || driveLoadingMore) return;
    setDriveLoadingMore(true);
    setDriveError(null);
    try {
      const folderIds = driveSelectedFolderId
        ? getDescendantFolderIds(driveSelectedFolderId, driveFoldersRef.current)
        : undefined;
      const res = await listDriveMusicFiles(token, {
        query: driveQuery,
        folderId: driveSelectedFolderId,
        folderIds,
        pageToken: driveNextPageToken,
      });
      setDriveFiles((prev) => [...prev, ...res.files]);
      setDriveNextPageToken(res.nextPageToken);
    } catch (err: any) {
      if (err instanceof DriveAuthError) {
        clearDriveAccessToken();
        setNeedsDriveAuth(true);
        setDriveHasLoaded(false);
        setDriveError(err.message);
      } else {
        setDriveError(err?.message || 'No se pudieron cargar más canciones.');
      }
    } finally {
      setDriveLoadingMore(false);
    }
  };

  const handleLoadDriveFileToDeck = async (file: DriveMusicFile, deckId: DeckId) => {
    const token = getDriveAccessToken();
    if (!token) {
      setNeedsDriveAuth(true);
      showToast('Inicia sesión con Google para abrir esta canción de Drive');
      return;
    }

    audioEngine.resume();
    const loadSeq = ++driveDeckLoadSeqRef.current[deckId];
    setDriveLoadingFileId(file.id);
    setDriveError(null);
    showToast(`Cargando desde Drive: ${file.name}...`);

    try {
      const { objectUrl, durationSec, isVideo } = await downloadDriveMediaObjectUrl(token, file);
      if (loadSeq !== driveDeckLoadSeqRef.current[deckId]) return;

      const parsedBpm = hasExplicitBpmTag(file.name)
        ? extractBpmFromTrackName(file.name)
        : null;
      const cachedMeta = getCachedDriveTrackAnalysis(file.id);
      const analysis = await audioEngine.analyzeAudioUrl(objectUrl, {
        id: `drive-${file.id}`,
        name: file.name,
        durationSec,
        hintBpm: parsedBpm ?? cachedMeta?.bpm ?? null,
      });
      if (loadSeq !== driveDeckLoadSeqRef.current[deckId]) return;

      const calibratedBpm =
        analysis?.detectedBpm ?? parsedBpm ?? cachedMeta?.bpm ?? undefined;
      if (analysis) {
        setCachedDriveTrackAnalysis(file.id, {
          bpm: calibratedBpm ?? analysis.detectedBpm,
          musicalKey: analysis.detectedKey,
          introStartSec: analysis.introStartSec,
          outroStartSec: analysis.outroStartSec,
          beatOffsetSec: analysis.beatOffsetSec,
          barOffsetSec: analysis.barOffsetSec,
          coroStartSec: analysis.coroStartSec,
          coroMixOutSec: analysis.coroMixOutSec,
          coroDropInSec: analysis.coroDropInSec,
          mixInCueSec: analysis.mixInCueSec,
        });
      }

      let track: TrackItem = {
        id: `drive-${file.id}`,
        name: file.name,
        bpm: calibratedBpm,
        musicalKey: analysis?.detectedKey ?? cachedMeta?.musicalKey,
        camelotCode: analysis?.camelotCode,
        durationSec,
        sourceType: 'file',
        audioUrl: isVideo ? undefined : objectUrl,
        videoUrl: isVideo ? objectUrl : undefined,
        isVideo,
        playlistIds: [],
        hasAiLyrics: false,
        introStartSec: analysis?.introStartSec ?? cachedMeta?.introStartSec,
        outroStartSec: analysis?.outroStartSec ?? cachedMeta?.outroStartSec,
        beatOffsetSec: analysis?.beatOffsetSec ?? cachedMeta?.beatOffsetSec,
        barOffsetSec: analysis?.barOffsetSec ?? cachedMeta?.barOffsetSec,
        coroStartSec: analysis?.coroStartSec ?? cachedMeta?.coroStartSec,
        coroMixOutSec: analysis?.coroMixOutSec ?? cachedMeta?.coroMixOutSec,
        coroDropInSec: analysis?.coroDropInSec ?? cachedMeta?.coroDropInSec,
        mixInCueSec: analysis?.mixInCueSec ?? cachedMeta?.mixInCueSec,
        bpmConfidence: analysis?.bpmConfidence,
        gridConfidence: analysis?.gridConfidence,
        keyConfidence: analysis?.keyConfidence,
        structureConfidence: analysis?.structureConfidence,
        hasVocalIntro: analysis?.hasVocalIntro,
        isVariableTempo: analysis?.isVariableTempo,
        bpmRange: analysis?.bpmRange,
        segmentBpms: analysis?.segmentBpms,
        grooveProfile: analysis?.grooveProfile,
        normGainDb: analysis?.normGainDb,
        integratedLufs: analysis?.integratedLufs,
        truePeakDb: analysis?.truePeakDb,
        frameStepSec: analysis?.frameStepSec,
        energyCurve: analysis?.energyCurve,
        bassCurve: analysis?.bassCurve,
        vocalCurve: analysis?.vocalCurve,
        percussionCurve: analysis?.percussionCurve,
        phrases: analysis?.phrases,
        breaksSec: analysis?.breaksSec,
        dropsSec: analysis?.dropsSec,
      };
      if (typeof track.normGainDb === 'number') {
        audioEngine.setDeckLoudnessNormDb(deckId, track.normGainDb);
      }

      const otherDeckId: DeckId = deckId === 'A' ? 'B' : 'A';
      const otherDeck = otherDeckId === 'A' ? deckARef.current : deckBRef.current;
      let startAtCue = 0;
      let initialRate = 1;
      let initialSyncedBpm: number | null = null;
      if (
        mixerRef.current.autoMixEnabled &&
        otherDeck.isPlaying &&
        otherDeck.track &&
        autoTransitionDeckRef.current === null
      ) {
        const plan = planDjTransition({
          outgoing: otherDeck.track,
          incoming: track,
          currentTimeSec: otherDeck.currentTime,
          outgoingPlaybackRate: otherDeck.playbackRate ?? 1,
          mixStyle: autoDjMixStyleRef.current,
          isManual: false,
        });
        standbyPlanRef.current = {
          pairKey: `${otherDeck.track.id}->${track.id}:${autoDjMixStyleRef.current}`,
          plan,
        };
        startAtCue = plan.inCueSec;
        initialRate = plan.beatSyncAllowed ? plan.startRatio : 1;
        initialSyncedBpm =
          plan.beatSyncAllowed && plan.sync.mode !== 'fallback' ? plan.sync.targetBpm : null;
        const rateFrom = Math.max(0.5, otherDeck.playbackRate ?? 1);
        setAutoDjNextInfo((prev) => ({
          ...prev,
          name: track.name,
          bpm: track.bpm ?? null,
          targetRate: initialRate,
          syncModeLabel: `${plan.technique.toUpperCase()} · ${plan.sync.label}`,
          mixInSec: Math.max(0, Math.ceil((plan.outCueSec - otherDeck.currentTime) / rateFrom)),
          suggestedMixOutSec: plan.outCueSec,
          suggestedMixInSec: plan.inCueSec,
        }));
      }

      deckConsumedRef.current[deckId] = false;
      setDeck(deckId, (prev) => ({
        ...prev,
        source: 'local',
        track,
        isPlaying: false,
        currentTime: startAtCue,
        duration: durationSec,
        playbackRate: initialRate,
        syncedBpm: initialSyncedBpm,
        cuePoint: track.introStartSec ?? startAtCue,
        showLyricsOverlay: false,
      }));
      if (mixerRef.current.autoMixEnabled && !otherDeck.isPlaying) {
        ensureOppositeDeckQueued(deckId, track, false);
      }
      setMobileActiveDeck(deckId);
      showToast(`Listo en Deck ${deckId}: ${file.name} (pulsa Play)`);
    } catch (err: any) {
      if (loadSeq !== driveDeckLoadSeqRef.current[deckId]) return;
      if (err instanceof DriveAuthError) {
        clearDriveAccessToken();
        setNeedsDriveAuth(true);
        setDriveHasLoaded(false);
        setDriveError(err.message);
      } else {
        const errMsg = err?.message || `Error al abrir ${file.name} desde Google Drive`;
        setDriveError(errMsg);
        showToast(errMsg);
      }
    } finally {
      setDriveLoadingFileId((cur) => (cur === file.id ? null : cur));
    }
  };

  // AI Lyrics save
  const handleSaveLyrics = (
    trackId: string,
    lyrics: LyricLine[],
    meta?: { bpm?: number; musicalKey?: string; artist?: string }
  ) => {
    setTracks((prev) =>
      prev.map((t) =>
        t.id === trackId
          ? {
              ...t,
              lyrics,
              hasAiLyrics: lyrics.length > 0,
              bpm: meta?.bpm || t.bpm,
              musicalKey: meta?.musicalKey || t.musicalKey,
              artist: meta?.artist || t.artist,
            }
          : t
      )
    );
    // Update deck references if loaded
    if (deckA.track?.id === trackId) {
      setDeckA((prev) =>
        prev.track
          ? {
              ...prev,
              track: { ...prev.track, lyrics, hasAiLyrics: lyrics.length > 0 },
              showLyricsOverlay: true,
            }
          : prev
      );
    }
    if (deckB.track?.id === trackId) {
      setDeckB((prev) =>
        prev.track
          ? {
              ...prev,
              track: { ...prev.track, lyrics, hasAiLyrics: lyrics.length > 0 },
              showLyricsOverlay: true,
            }
          : prev
      );
    }
  };

  // Sampler Bank & Pad management
  const handleCreateSamplerBank = () => {
    const name = `Show Bank ${samplerBanks.length + 1}`;
    const newBank: SamplerBank = {
      id: `bank-${Date.now()}`,
      name,
      pads: INITIAL_SAMPLER_BANKS[0].pads.map((p) => ({
        ...p,
        label: 'Empty',
        color: '#181C26',
        fxPreset: undefined,
        customAudioUrl: undefined,
        customAudioName: undefined,
      })),
    };
    setSamplerBanks((prev) => [...prev, newBank]);
    setActiveBankId(newBank.id);
    showToast(`Banco creado: ${name}`);
  };

  const handleRenameSamplerBank = (nextName: string) => {
    const active = samplerBanks.find((b) => b.id === activeBankId);
    if (!active) return;
    const cleanName = nextName.trim();
    if (!cleanName) return;
    setSamplerBanks((prev) =>
      prev.map((b) => (b.id === activeBankId ? { ...b, name: cleanName } : b))
    );
    showToast(`Banco renombrado: ${cleanName}`);
  };

  const handleDeleteSamplerBank = () => {
    if (samplerBanks.length <= 1) {
      showToast('Debe existir al menos un banco de samplers.');
      return;
    }
    const remaining = samplerBanks.filter((b) => b.id !== activeBankId);
    setSamplerBanks(remaining);
    setActiveBankId(remaining[0].id);
  };

  const handleSavePad = async (updatedPad: SamplerPad, uploadedFile?: File) => {
    if (uploadedFile) {
      await saveMediaBlob(`pad:${activeBankId}:${updatedPad.id}`, uploadedFile);
    } else if (!updatedPad.customAudioName) {
      await deleteMediaBlob(`pad:${activeBankId}:${updatedPad.id}`);
    }
    setSamplerBanks((prev) =>
      prev.map((b) =>
        b.id === activeBankId
          ? {
              ...b,
              pads: b.pads.map((p) => (p.id === updatedPad.id ? updatedPad : p)),
            }
          : b
      )
    );
    audioEngine.preloadPad(updatedPad);
  };

  const handleDropAudioOnPad = async (padId: number, file: File) => {
    if (!file.type.startsWith('audio/') && !/\.(mp3|wav|ogg|m4a)$/i.test(file.name)) {
      return;
    }
    const url = URL.createObjectURL(file);
    const label = file.name.replace(/\.[^.]+$/, '').slice(0, 11);
    const activeBank = samplerBanks.find((b) => b.id === activeBankId);
    const existing = activeBank?.pads.find((p) => p.id === padId);
    if (!existing) return;

    const isLoopMode = triggerMode === 'loop';
    const analysis = await audioEngine.analyzeAudioUrl(url);
    handleSavePad(
      {
        ...existing,
        label,
        color: existing.color === '#181C26' ? '#E11D48' : existing.color,
        customAudioUrl: url,
        customAudioName: file.name,
        fxPreset: undefined,
        loopMode: isLoopMode ? 'loop' : existing.loopMode,
        loopBpm: analysis?.detectedBpm || existing.loopBpm,
        loopStartSec: analysis?.introStartSec ?? existing.loopStartSec,
      },
      file
    );
    showToast(
      analysis
        ? `Cargado en Pad ${padId}: ${label} (${analysis.detectedBpm} BPM · Cola ${analysis.introStartSec.toFixed(2)}s)`
        : `Sample cargado en Pad ${padId}: ${label}`
    );
  };

  const extractDeckIntroClip = async (deckId: DeckId) => {
    const deck = deckId === 'A' ? deckA : deckB;
    if (deck.source !== 'local' || !deck.track) return null;
    const url =
      deck.track.sourceType === 'file'
        ? deck.track.videoUrl || deck.track.audioUrl || ''
        : getOrCreateDemoTrackUrl(deck.track);
    if (!url) return null;
    const clip = await audioEngine.extractIntroClipFromUrl(
      url,
      deck.track.name,
      deck.track.bpm
    );
    if (!clip) return null;
    return {
      ...clip,
      label: deck.track.name.slice(0, 11),
    };
  };

  const handleCaptureDeckIntro = async (deckId: DeckId) => {
    const deck = deckId === 'A' ? deckA : deckB;
    if (deck.source !== 'local' || !deck.track) {
      showToast(`Carga primero una canción local en Deck ${deckId}`);
      return;
    }
    const clip = await extractDeckIntroClip(deckId);
    if (!clip) {
      showToast(`No se pudo analizar el audio del Deck ${deckId}`);
      return;
    }
    const activeBank = samplerBanks.find((b) => b.id === activeBankId) || samplerBanks[0];
    if (!activeBank) return;

    const emptyInB = activeBank.pads.find(
      (p) => p.id >= 17 && !p.fxPreset && !p.customAudioUrl
    );
    const emptyAny = activeBank.pads.find(
      (p) => !p.fxPreset && !p.customAudioUrl
    );
    const targetPad = emptyInB || emptyAny || activeBank.pads[31];
    if (!targetPad) return;

    const nextPad: SamplerPad = {
      ...targetPad,
      label: clip.label,
      color: deckId === 'A' ? '#2DD4BF' : '#EC4899',
      customAudioUrl: clip.url,
      customAudioName: clip.file.name,
      fxPreset: undefined,
      loopMode: 'loop',
      loopBpm: clip.detectedBpm,
      loopStartSec: clip.introStartSec,
      loopFullFile: false,
    };

    await handleSavePad(nextPad, clip.file);
    audioEngine.resume();
    await audioEngine.triggerPad(nextPad, 'loop', clip.detectedBpm);
    showToast(
      `Auto Loop 1ª Cola de "${deck.track.name}" (${clip.detectedBpm} BPM) en Pad ${targetPad.id}`
    );
  };

  if (showAdminDashboard && isAdmin && authUser) {
    return (
      <Suspense
        fallback={
          <div className="h-screen w-screen bg-[#080A0F] text-slate-300 flex items-center justify-center text-sm font-medium">
            Cargando panel personal...
          </div>
        }
      >
        <AdminDashboardView
          adminUid={authUser.uid}
          adminEmail={authUser.email || ''}
          onOpenStudio={() => {
            setShowAdminDashboard(false);
            handleOpenStudio('local');
          }}
          onSignOut={handleSignOut}
        />
      </Suspense>
    );
  }

  if (showLoginScreen && !authUser) {
    return (
      <Suspense
        fallback={
          <div className="min-h-screen w-full bg-[#060913] text-slate-300 flex items-center justify-center text-sm font-medium">
            Cargando inicio de sesión...
          </div>
        }
      >
        <LoginView
          onBack={() => {
            setAuthError(null);
            setAuthNotice(null);
            setShowLoginScreen(false);
          }}
          onGoogleSignIn={handleSignInGoogle}
          onEmailSignIn={handleEmailSignIn}
          onEmailRegister={handleEmailRegister}
          onResetPassword={handleResetPassword}
          onClearFeedback={() => {
            setAuthError(null);
            setAuthNotice(null);
          }}
          authError={authError}
          authNotice={authNotice}
        />
      </Suspense>
    );
  }

  if (!inStudio) {
    return (
      <LandingView
        onOpenStudio={handleOpenStudio}
        authLoading={authLoading}
        userEmail={authUser?.email || null}
        userName={authUser?.displayName || null}
        userPhoto={authUser?.photoURL || null}
        emailVerified={Boolean(authUser?.emailVerified)}
        isAuthorized={true}
        isAdmin={isAdmin}
        clientSuspended={clientSuspended}
        accessRequestStatus={accessRequest?.status || null}
        onOpenLogin={() => {
          setAuthError(null);
          setAuthNotice(null);
          setShowLoginScreen(true);
        }}
        onSwitchAccount={handleSwitchAccount}
        onSignOut={handleSignOut}
        onRequestAccess={handleRequestAccess}
        onResendVerification={handleResendVerification}
        onRefreshVerification={handleRefreshVerification}
        onOpenAdminDashboard={() => setShowAdminDashboard(true)}
        authError={authError}
        authNotice={authNotice}
      />
    );
  }

  // Compute effective channel gain for YouTube volume sync (ducks during sampler cuñas)
  const normXf = (mixer.crossfader + 1) * 0.5;
  const duckFactor = isSamplerDucking ? 0.28 : 1;
  const effVolA = mixer.A.volume * Math.cos(normXf * 0.5 * Math.PI) * duckFactor;
  const effVolB = mixer.B.volume * Math.cos((1 - normXf) * 0.5 * Math.PI) * duckFactor;
  const activeDeckBpm =
    (deckA.isPlaying ? deckA.track?.bpm : undefined) ||
    (deckB.isPlaying ? deckB.track?.bpm : undefined) ||
    deckA.track?.bpm ||
    deckB.track?.bpm ||
    100;

  const autoDjPoolSize = getAutoDjPool(deckA.track || deckB.track).length;
  const activeMixOutSuggestion = (() => {
    const focused =
      deckA.isPlaying && !deckB.isPlaying
        ? deckA
        : deckB.isPlaying && !deckA.isPlaying
        ? deckB
        : mixer.crossfader <= 0 && deckA.track
        ? deckA
        : deckB.track
        ? deckB
        : null;
    if (!focused?.track || focused.duration <= 5) return null;
    return computeTrackMixOutSec(focused.track, focused.duration, autoDjMixStyle);
  })();

  const autoDjStatus: AutoDjStatus = {
    enabled: mixer.autoMixEnabled,
    sourceType: autoDjSource.sourceType,
    playlistId: autoDjSource.playlistId,
    driveFolderId: autoDjSource.driveFolderId,
    sourceLabel: autoDjSource.label,
    phase: mixer.autoMixEnabled ? autoDjPhase : 'idle',
    mixStyle: autoDjMixStyle,
    nextTrackName: autoDjNextInfo.name,
    nextTrackBpm: autoDjNextInfo.bpm,
    targetRate: autoDjNextInfo.targetRate,
    syncModeLabel: autoDjNextInfo.syncModeLabel,
    mixInSec: autoDjNextInfo.mixInSec,
    suggestedMixOutSec: autoDjNextInfo.suggestedMixOutSec ?? activeMixOutSuggestion,
    suggestedMixInSec: autoDjNextInfo.suggestedMixInSec,
    playedCount: autoDjPlayedIdsRef.current.size,
    totalCount: autoDjPoolSize,
    queueCount: autoDjQueueIds.length,
  };

  const lyricsModalTrack = tracks.find((t) => t.id === lyricsModalTrackId) || null;

  return (
    <Suspense
      fallback={
        <div className="h-screen w-screen bg-[#080A0F] text-slate-300 flex items-center justify-center text-sm font-medium">
          Cargando consola ShowLive...
        </div>
      }
    >
      <div className="h-screen w-screen overflow-hidden bg-[#0A0B0F] text-slate-100 flex flex-col">
      <TopBar
        workspaceMode={workspaceMode}
        onChangeMode={setWorkspaceMode}
        onOpenAiConfig={() => setShowAiConfigModal(true)}
        onOpenLogin={() => {
          setAuthError(null);
          setAuthNotice(null);
          setShowLoginScreen(true);
        }}
        onLogout={handleSignOut}
        aiConfig={aiConfig}
        isAdmin={isAdmin}
        onOpenAdminDashboard={() => {
          setDeckA((p) => ({ ...p, isPlaying: false }));
          setDeckB((p) => ({ ...p, isPlaying: false }));
          setShowAdminDashboard(true);
        }}
        userPhoto={authUser?.photoURL || null}
        userEmail={authUser?.email || null}
      />

      {/* Mobile Compact Header (< md) */}
      <div className="md:hidden relative h-11 flex items-center justify-between px-3 bg-[#101218] border-b border-white/10 shrink-0">
        <div className="studio-tricolor-bar absolute bottom-0 inset-x-0 h-[2px] opacity-85 pointer-events-none" />
        <span className="font-display text-sm font-extrabold tracking-tight">
          <span className="text-[#FACC15]">Show</span>
          <span className="text-[#22D3EE]">Live</span>
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={handleToggleFullscreen}
            className="h-8 px-2 rounded bg-[#141720] border border-white/15 text-slate-200 flex items-center gap-1 text-[11px] font-semibold cursor-pointer shrink-0"
            title="Pantalla Completa"
          >
            <Maximize className="w-3.5 h-3.5 text-[#22D3EE]" />
            <span>Full</span>
          </button>
          {isAdmin && (
            <button
              type="button"
              onClick={() => {
                setDeckA((p) => ({ ...p, isPlaying: false }));
                setDeckB((p) => ({ ...p, isPlaying: false }));
                setShowAdminDashboard(true);
              }}
              className="h-8 px-2.5 rounded bg-[#141720] border border-[#FACC15]/60 text-[11px] font-bold text-[#FACC15] cursor-pointer shrink-0"
            >
              Dashboard
            </button>
          )}
          <DownloadAppButton variant="mobile" />
          {authUser && (
            <button
              type="button"
              onClick={handleSignOut}
              className="h-8 px-2.5 rounded bg-[#141720] border border-[#EC287B]/50 text-[11px] font-semibold text-slate-200 cursor-pointer shrink-0"
            >
              Salir
            </button>
          )}
        </div>
      </div>

      {/* Top Dual Scrolling Beatgrid Waveforms Banner (Desktop & Tablet) */}
      {workspaceMode !== 'pads' && (
        <DualWaveformStrip
          deckA={deckA}
          deckB={deckB}
          onSeek={(deckId, timeSec) => handleSeek(deckId, timeSec)}
        />
      )}

      {/* Main Studio Body */}
      <main className="flex-1 min-h-0 p-1.5 sm:p-2 flex flex-col gap-1.5 xl:gap-2 overflow-hidden">
        {/* Mobile Deck A / Deck B Quick Switcher (shown in mobile Decks mode) */}
        {workspaceMode !== 'pads' && mobileTab === 'decks' && (
          <div className="flex md:hidden items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setMobileActiveDeck('A')}
              className={`flex-1 min-w-0 h-10 px-2.5 rounded-lg border flex items-center justify-between gap-1.5 text-left transition-all cursor-pointer ${
                mobileActiveDeck === 'A'
                  ? 'bg-[#22D3EE]/15 border-[#22D3EE] text-white shadow-[0_0_10px_rgba(34,211,238,0.25)]'
                  : 'bg-[#101218] border-white/15 text-slate-400'
              }`}
            >
              <span className="flex items-center gap-1.5 min-w-0">
                <span className="px-1.5 py-0.5 rounded bg-[#22D3EE] text-[#090A0E] text-[10px] font-extrabold shrink-0">
                  A
                </span>
                <span className="text-[11px] font-semibold truncate">
                  {deckA.source === 'youtube'
                    ? deckA.youtubeTitle || 'YouTube'
                    : deckA.track?.name || 'Vacío'}
                </span>
              </span>
              {deckA.isPlaying && (
                <span className="w-2 h-2 rounded-full bg-[#22D3EE] shrink-0" />
              )}
            </button>

            <button
              type="button"
              onClick={handleManualCrossfadeNow}
              className="w-10 h-10 rounded-lg bg-[#101218] border border-[#FACC15]/55 text-[#FACC15] flex items-center justify-center shrink-0 cursor-pointer"
              title="Transición automática al otro Deck"
            >
              <ArrowLeftRight className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={() => setMobileActiveDeck('B')}
              className={`flex-1 min-w-0 h-10 px-2.5 rounded-lg border flex items-center justify-between gap-1.5 text-left transition-all cursor-pointer ${
                mobileActiveDeck === 'B'
                  ? 'bg-[#EC287B]/15 border-[#EC287B] text-white shadow-[0_0_10px_rgba(236,40,123,0.25)]'
                  : 'bg-[#101218] border-white/15 text-slate-400'
              }`}
            >
              <span className="flex items-center gap-1.5 min-w-0">
                <span className="px-1.5 py-0.5 rounded bg-[#EC287B] text-white text-[10px] font-extrabold shrink-0">
                  B
                </span>
                <span className="text-[11px] font-semibold truncate">
                  {deckB.source === 'youtube'
                    ? deckB.youtubeTitle || 'YouTube'
                    : deckB.track?.name || 'Vacío'}
                </span>
              </span>
              {deckB.isPlaying && (
                <span className="w-2 h-2 rounded-full bg-[#EC287B] shrink-0" />
              )}
            </button>
          </div>
        )}

        {/* UPPER SECTION: DECK A + MIXER + DECK B — Always mounted offscreen when inactive so YouTube & local playback never stop */}
        <section
          aria-hidden={workspaceMode === 'pads'}
          className={
            workspaceMode === 'pads'
              ? 'fixed -left-[10000px] top-0 w-[800px] h-[360px] opacity-0 pointer-events-none'
              : mobileTab === 'decks' || mobileTab === 'mixer'
              ? 'flex flex-col flex-1 min-h-0 gap-2 md:flex-none md:flex-row md:items-stretch md:gap-2 xl:gap-2.5 md:h-[43%] lg:h-[45%] xl:h-[47%] md:min-h-[256px] lg:min-h-[270px] xl:min-h-0 shrink-0'
              : 'fixed -left-[10000px] top-0 w-[720px] h-[320px] opacity-0 pointer-events-none md:static md:left-auto md:top-auto md:w-auto md:opacity-100 md:pointer-events-auto md:flex md:flex-none md:flex-row md:items-stretch md:gap-2 xl:gap-2.5 md:h-[43%] lg:h-[45%] xl:h-[47%] md:min-h-[256px] lg:min-h-[270px] xl:min-h-0 shrink-0'
          }
        >
          <div
            className={
              mobileTab === 'decks' && mobileActiveDeck === 'A'
                ? 'flex flex-1 min-h-0 min-w-0'
                : 'fixed -left-[10000px] top-0 w-[640px] h-[360px] opacity-0 pointer-events-none md:static md:left-auto md:top-auto md:w-auto md:h-auto md:opacity-100 md:pointer-events-auto md:flex md:flex-1 md:min-w-0'
            }
          >
            <DeckPanel
              deck={deckA}
              channelVolume={effVolA}
              onTogglePlay={() => handleTogglePlay('A')}
              onSetPlaying={(playing) =>
                setDeck('A', (prev) => ({ ...prev, isPlaying: playing }))
              }
              onCue={() => handleCue('A')}
              onSeek={(t) => handleSeek('A', t)}
              onTimeUpdate={(t, d) => handleTimeUpdate('A', t, d)}
              onEnded={() => handleEnded('A')}
              onChangePitch={(s) => handleChangePitch('A', s)}
              onChangePlaybackRate={(r) => handleChangePlaybackRate('A', r)}
              onSyncBpm={() => handleSyncDeckBpm('A')}
              onChangeTrackBaseKey={(k) => {
                if (!deckA.track) return;
                const id = deckA.track.id;
                setDeckA((p) =>
                  p.track ? { ...p, track: { ...p.track, musicalKey: k } } : p
                );
                if (id.startsWith('drive-')) {
                  setCachedDriveTrackAnalysis(id, { musicalKey: k });
                } else {
                  setTracks((prev) =>
                    prev.map((t) => (t.id === id ? { ...t, musicalKey: k } : t))
                  );
                }
              }}
              onChangeSource={(src) => handleChangeSource('A', src)}
              onToggleExpand={() =>
                setDeckA((p) => ({ ...p, isExpanded: !p.isExpanded }))
              }
              onToggleLyricsOverlay={() =>
                setDeckA((p) => ({ ...p, showLyricsOverlay: !p.showLyricsOverlay }))
              }
              onRequestAiLyrics={() => {
                if (deckA.track) setLyricsModalTrackId(deckA.track.id);
              }}
              onChangeStemMode={(mode) => handleChangeStemMode('A', mode)}
              onSelectYoutubeTab={() => {
                setLibraryTab('youtube');
                setMobileTab('library');
              }}
              onUnloadTrack={() => handleUnloadDeck('A')}
              onCaptureIntroToPad={handleCaptureDeckIntro}
              onPlaybackError={(msg) => showToast(msg)}
              onDetectedBpm={(bpm, analyzedTrackId) => {
                const trackId = analyzedTrackId || deckARef.current.track?.id;
                if (trackId?.startsWith('drive-')) {
                  setCachedDriveTrackAnalysis(trackId, { bpm });
                }
                setDeckA((p) => {
                  if (!p.track) return p;
                  if (analyzedTrackId && p.track.id !== analyzedTrackId) return p;
                  if (p.track.sourceType === 'demo' && p.track.bpm) return p;
                  if (hasExplicitBpmTag(p.track.name) && p.track.bpm) return p;
                  return { ...p, track: { ...p.track, bpm } };
                });
              }}
              onTrackAnalysis={(analysis) => handleDeckTrackAnalysis('A', analysis)}
              onTrackMediaRecovered={(trackId, recoveredUrl, isVideo) =>
                handleDeckMediaRecovered('A', trackId, recoveredUrl, isVideo)
              }
              suggestedMixOutSec={
                deckA.track && deckA.duration > 5
                  ? computeTrackMixOutSec(deckA.track, deckA.duration, autoDjMixStyle)
                  : null
              }
            />
          </div>

          <div
            className={
              mobileTab === 'mixer'
                ? 'flex flex-1 min-h-0 md:flex-none md:order-2'
                : 'hidden md:flex md:order-2 min-h-0'
            }
          >
            <MixerPanel
              mixer={mixer}
              cuePfl={cuePfl}
              autoDjStatus={autoDjStatus}
              onChangeChannel={handleChangeChannel}
              onToggleCuePfl={handleToggleCuePfl}
              onChangeCrossfader={(val) =>
                setMixer((prev) => ({ ...prev, crossfader: val }))
              }
              onToggleAutoMix={handleToggleAutoMix}
              onManualCrossfadeNow={handleManualCrossfadeNow}
              onChangeAutoDjMixStyle={handleSetAutoDjMixStyle}
              onFocusFiles={() => {
                setLibraryTab('local');
                setMobileTab('library');
                libraryRef.current?.scrollIntoView({ behavior: 'smooth' });
              }}
              deckAPlaying={deckA.isPlaying}
              deckBPlaying={deckB.isPlaying}
              deckAEnding={
                deckA.isPlaying && deckA.duration > 8 && deckA.duration - deckA.currentTime <= 15
              }
              deckBEnding={
                deckB.isPlaying && deckB.duration > 8 && deckB.duration - deckB.currentTime <= 15
              }
            />
          </div>

          <div
            className={
              mobileTab === 'decks' && mobileActiveDeck === 'B'
                ? 'flex flex-1 min-h-0 min-w-0 md:order-3'
                : 'fixed -left-[10000px] top-0 w-[640px] h-[360px] opacity-0 pointer-events-none md:static md:left-auto md:top-auto md:w-auto md:h-auto md:opacity-100 md:pointer-events-auto md:order-3 md:flex md:flex-1 md:min-w-0'
            }
          >
            <DeckPanel
              deck={deckB}
              channelVolume={effVolB}
              onTogglePlay={() => handleTogglePlay('B')}
              onSetPlaying={(playing) =>
                setDeck('B', (prev) => ({ ...prev, isPlaying: playing }))
              }
              onCue={() => handleCue('B')}
              onSeek={(t) => handleSeek('B', t)}
              onTimeUpdate={(t, d) => handleTimeUpdate('B', t, d)}
              onEnded={() => handleEnded('B')}
              onChangePitch={(s) => handleChangePitch('B', s)}
              onChangePlaybackRate={(r) => handleChangePlaybackRate('B', r)}
              onSyncBpm={() => handleSyncDeckBpm('B')}
              onChangeTrackBaseKey={(k) => {
                if (!deckB.track) return;
                const id = deckB.track.id;
                setDeckB((p) =>
                  p.track ? { ...p, track: { ...p.track, musicalKey: k } } : p
                );
                if (id.startsWith('drive-')) {
                  setCachedDriveTrackAnalysis(id, { musicalKey: k });
                } else {
                  setTracks((prev) =>
                    prev.map((t) => (t.id === id ? { ...t, musicalKey: k } : t))
                  );
                }
              }}
              onChangeSource={(src) => handleChangeSource('B', src)}
              onToggleExpand={() =>
                setDeckB((p) => ({ ...p, isExpanded: !p.isExpanded }))
              }
              onToggleLyricsOverlay={() =>
                setDeckB((p) => ({ ...p, showLyricsOverlay: !p.showLyricsOverlay }))
              }
              onRequestAiLyrics={() => {
                if (deckB.track) setLyricsModalTrackId(deckB.track.id);
              }}
              onChangeStemMode={(mode) => handleChangeStemMode('B', mode)}
              onSelectYoutubeTab={() => {
                setLibraryTab('youtube');
                setMobileTab('library');
              }}
              onUnloadTrack={() => handleUnloadDeck('B')}
              onCaptureIntroToPad={handleCaptureDeckIntro}
              onPlaybackError={(msg) => showToast(msg)}
              onDetectedBpm={(bpm, analyzedTrackId) => {
                const trackId = analyzedTrackId || deckBRef.current.track?.id;
                if (trackId?.startsWith('drive-')) {
                  setCachedDriveTrackAnalysis(trackId, { bpm });
                }
                setDeckB((p) => {
                  if (!p.track) return p;
                  if (analyzedTrackId && p.track.id !== analyzedTrackId) return p;
                  if (p.track.sourceType === 'demo' && p.track.bpm) return p;
                  if (hasExplicitBpmTag(p.track.name) && p.track.bpm) return p;
                  return { ...p, track: { ...p.track, bpm } };
                });
              }}
              onTrackAnalysis={(analysis) => handleDeckTrackAnalysis('B', analysis)}
              onTrackMediaRecovered={(trackId, recoveredUrl, isVideo) =>
                handleDeckMediaRecovered('B', trackId, recoveredUrl, isVideo)
              }
              suggestedMixOutSec={
                deckB.track && deckB.duration > 5
                  ? computeTrackMixOutSec(deckB.track, deckB.duration, autoDjMixStyle)
                  : null
              }
            />
          </div>
        </section>

        {/* LOWER SECTION: LIBRARY + SAMPLER */}
        <section
          ref={libraryRef}
          className={`${
            workspaceMode === 'pads' || mobileTab === 'library' || mobileTab === 'sampler'
              ? 'flex'
              : 'hidden md:flex'
          } flex-1 min-h-0 flex-col md:flex-row gap-2 xl:gap-2.5 overflow-hidden`}
        >
          <div
            className={
              workspaceMode === 'pads'
                ? 'hidden'
                : mobileTab === 'library'
                ? 'flex flex-1 min-h-0 min-w-0 overflow-hidden'
                : 'hidden md:flex md:flex-1 md:min-h-0 md:min-w-0 overflow-hidden'
            }
          >
            <LibraryPanel
              activeTab={libraryTab}
              onSelectTab={(tab) => {
                setLibraryTab(tab);
                if (tab === 'youtube' && ytResults.length === 0) {
                  handleSearchYoutube('Salsa Karaoke');
                }
                if (tab === 'drive') {
                  const token = getDriveAccessToken();
                  if (!token) {
                    setNeedsDriveAuth(true);
                  } else if (driveFiles.length === 0 && !driveLoading) {
                    loadDriveLibrary(token, driveQuery, driveSelectedFolderId, true);
                  }
                }
              }}
              playlists={playlists}
              selectedPlaylistId={selectedPlaylistId}
              onSelectPlaylist={setSelectedPlaylistId}
              onCreatePlaylist={(name) => {
                const id = `pl-${Date.now()}`;
                setPlaylists((prev) => [...prev, { id, name }]);
                setSelectedPlaylistId(id);
                setLibraryTab('local');
                showToast(`Carpeta creada: ${name}`);
              }}
              onDeletePlaylist={(plId) => {
                setPlaylists((prev) => prev.filter((p) => p.id !== plId));
                setTracks((prev) =>
                  prev.map((t) => ({
                    ...t,
                    playlistIds: t.playlistIds.filter((id) => id !== plId),
                  }))
                );
                if (selectedPlaylistId === plId) {
                  setSelectedPlaylistId(null);
                }
                showToast('Carpeta eliminada');
              }}
              tracks={tracks}
              onImportFiles={handleImportFiles}
              onLoadToDeck={handleLoadToDeck}
              onDeleteTrack={(id) => {
                const target = tracks.find((t) => t.id === id);
                if (target?.audioUrl?.startsWith('blob:')) {
                  URL.revokeObjectURL(target.audioUrl);
                }
                if (target?.videoUrl?.startsWith('blob:')) {
                  URL.revokeObjectURL(target.videoUrl);
                }
                deleteMediaBlob(`track:${id}`);
                setTracks((prev) => prev.filter((t) => t.id !== id));
                setAutoDjQueueIds((prev) => {
                  const next = prev.filter((qId) => qId !== id);
                  autoDjQueueIdsRef.current = next;
                  return next;
                });
              }}
              onClearLibrary={async () => {
                tracks.forEach((t) => {
                  if (t.audioUrl?.startsWith('blob:')) URL.revokeObjectURL(t.audioUrl);
                  if (t.videoUrl?.startsWith('blob:')) URL.revokeObjectURL(t.videoUrl);
                });
                await clearPersistedState(authUser?.uid);
                setTracks([]);
                setPlaylists([]);
                setSelectedPlaylistId(null);
                setAutoDjQueueIds([]);
                autoDjQueueIdsRef.current = [];
                setDeckA(createInitialDeck('A'));
                setDeckB(createInitialDeck('B'));
                showToast('Biblioteca limpiada desde cero');
              }}
              onOpenAiLyrics={(track) => setLyricsModalTrackId(track.id)}
              onOpenStemModal={() => setShowStemModal(true)}
              onExportTrackOrShow={handleExportTrackOrShow}
              autoDjStatus={autoDjStatus}
              autoDjQueueIds={autoDjQueueIds}
              onAddTracksToAutoDjQueue={handleAddTracksToAutoDjQueue}
              onToggleTrackInAutoDjQueue={handleToggleTrackInAutoDjQueue}
              onMoveAutoDjQueueItem={handleMoveAutoDjQueueItem}
              onClearAutoDjQueue={handleClearAutoDjQueue}
              computeMixOutSec={(track) =>
                computeTrackMixOutSec(track, track.durationSec || 180, autoDjMixStyle)
              }
              onStartAutoDjSession={startOrEnableAutoDj}
              onStopAutoDj={stopAutoDj}
              onManualCrossfadeNow={handleManualCrossfadeNow}
              onSkipAutoDjNext={handleSkipAutoDjNext}
              onToggleAutoDjMixStyle={handleToggleAutoDjMixStyle}
              ytResults={ytResults}
              ytLoading={ytLoading}
              ytError={ytError}
              onSearchYoutube={handleSearchYoutube}
              onLoadYoutubeToDeck={handleLoadYoutubeToDeck}
              driveFiles={driveFiles}
              driveFolders={driveFolders}
              driveSelectedFolderId={driveSelectedFolderId}
              driveLoading={driveLoading}
              driveLoadingMore={driveLoadingMore}
              driveNextPageToken={driveNextPageToken}
              driveLoadingFileId={driveLoadingFileId}
              driveError={driveError}
              needsDriveAuth={needsDriveAuth}
              driveConnecting={driveConnecting}
              driveAccountEmail={driveAccountEmail || authUser?.email || null}
              onConnectDrive={handleConnectDrive}
              onSearchDrive={handleSearchDrive}
              onLoadMoreDrive={handleLoadMoreDrive}
              onSelectDriveFolder={setDriveSelectedFolderId}
              onLoadDriveFileToDeck={handleLoadDriveFileToDeck}
              deckAStatus={{
                isPlaying: deckA.isPlaying,
                trackId: deckA.track?.id || null,
                trackName: deckA.track?.name || deckA.youtubeTitle || null,
                bpm: deckA.track?.bpm ?? null,
              }}
              deckBStatus={{
                isPlaying: deckB.isPlaying,
                trackId: deckB.track?.id || null,
                trackName: deckB.track?.name || deckB.youtubeTitle || null,
                bpm: deckB.track?.bpm ?? null,
              }}
            />
          </div>

          <div
            className={
              workspaceMode === 'pads' || mobileTab === 'sampler'
                ? 'flex flex-1 min-h-0'
                : 'hidden md:flex md:min-h-0'
            }
          >
            <SamplerPanel
              banks={samplerBanks}
              activeBankId={activeBankId}
              onSelectBank={setActiveBankId}
              onCreateBank={handleCreateSamplerBank}
              onRenameBank={handleRenameSamplerBank}
              onDeleteBank={handleDeleteSamplerBank}
              triggerMode={triggerMode}
              onChangeTriggerMode={setTriggerMode}
              fallbackBpm={activeDeckBpm}
              isDucking={isSamplerDucking}
              deckALabel={deckA.source === 'local' ? deckA.track?.name || null : null}
              deckBLabel={deckB.source === 'local' ? deckB.track?.name || null : null}
              onCaptureDeckIntro={handleCaptureDeckIntro}
              isCollapsed={
                workspaceMode === 'pads' || mobileTab === 'sampler' ? false : samplerCollapsed
              }
              onToggleCollapse={() => setSamplerCollapsed((v) => !v)}
              isFullPadsView={workspaceMode === 'pads'}
              onToggleFullPadsView={() =>
                setWorkspaceMode((m) => (m === 'pads' ? 'mixer' : 'pads'))
              }
              onEditPad={setEditingPad}
              onDropAudioOnPad={handleDropAudioOnPad}
            />
          </div>
        </section>
      </main>

      {/* Mobile Bottom Navigation Bar (< md) */}
      <nav
        aria-label="Navegación móvil"
        className="md:hidden h-[58px] shrink-0 bg-[#101218] border-t border-white/15 grid grid-cols-5 items-center px-1 select-none"
      >
        <button
          type="button"
          onClick={() => {
            setWorkspaceMode('mixer');
            setMobileTab('decks');
          }}
          className={`flex flex-col items-center justify-center gap-0.5 py-1 rounded-xl transition-colors cursor-pointer ${
            workspaceMode !== 'pads' && mobileTab === 'decks'
              ? 'text-[#FACC15]'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          <span
            className={`px-2.5 py-1 rounded-xl ${
              workspaceMode !== 'pads' && mobileTab === 'decks' ? 'bg-[#FACC15]/15 border border-[#FACC15]/50' : ''
            }`}
          >
            <Disc className="w-5 h-5" />
          </span>
          <span className="text-[10px] font-semibold leading-none">Decks</span>
        </button>

        <button
          type="button"
          onClick={() => {
            setWorkspaceMode('mixer');
            setMobileTab('mixer');
          }}
          className={`flex flex-col items-center justify-center gap-0.5 py-1 rounded-xl transition-colors cursor-pointer ${
            workspaceMode !== 'pads' && mobileTab === 'mixer'
              ? 'text-[#FACC15]'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          <span
            className={`px-2.5 py-1 rounded-xl ${
              workspaceMode !== 'pads' && mobileTab === 'mixer' ? 'bg-[#FACC15]/15 border border-[#FACC15]/50' : ''
            }`}
          >
            <Sliders className="w-5 h-5" />
          </span>
          <span className="text-[10px] font-semibold leading-none">Mixer</span>
        </button>

        <button
          type="button"
          onClick={() => {
            setWorkspaceMode('mixer');
            setMobileTab('library');
          }}
          className={`flex flex-col items-center justify-center gap-0.5 py-1 rounded-xl transition-colors cursor-pointer ${
            workspaceMode !== 'pads' && mobileTab === 'library'
              ? 'text-[#22D3EE]'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          <span
            className={`px-2.5 py-1 rounded-xl ${
              workspaceMode !== 'pads' && mobileTab === 'library' ? 'bg-[#22D3EE]/15 border border-[#22D3EE]/50' : ''
            }`}
          >
            <Library className="w-5 h-5" />
          </span>
          <span className="text-[10px] font-semibold leading-none">Música</span>
        </button>

        <button
          type="button"
          onClick={() => {
            setWorkspaceMode('mixer');
            setMobileTab('sampler');
          }}
          className={`flex flex-col items-center justify-center gap-0.5 py-1 rounded-xl transition-colors cursor-pointer ${
            workspaceMode === 'pads' || mobileTab === 'sampler'
              ? 'text-[#EC287B]'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          <span
            className={`px-2.5 py-1 rounded-xl ${
              workspaceMode === 'pads' || mobileTab === 'sampler' ? 'bg-[#EC287B]/15 border border-[#EC287B]/50' : ''
            }`}
          >
            <LayoutGrid className="w-5 h-5" />
          </span>
          <span className="text-[10px] font-semibold leading-none">Pads</span>
        </button>

        <button
          type="button"
          onClick={() => setShowAiConfigModal(true)}
          className="flex flex-col items-center justify-center gap-0.5 py-1 rounded-xl text-slate-400 hover:text-slate-200 transition-colors cursor-pointer"
        >
          <span className="px-2.5 py-1">
            <Settings className="w-5 h-5" />
          </span>
          <span className="text-[10px] font-semibold leading-none">Ajustes</span>
        </button>
      </nav>

      {/* Modals */}
      {lyricsModalTrack && (
        <AiLyricsModal
          track={lyricsModalTrack}
          aiConfig={aiConfig}
          onClose={() => setLyricsModalTrackId(null)}
          onSaveLyrics={handleSaveLyrics}
          onProjectToDeck={(trk, deck) => {
            handleLoadToDeck(trk, deck);
            setDeck(deck, (prev) => ({
              ...prev,
              showLyricsOverlay: true,
              isPlaying: true,
            }));
          }}
        />
      )}

      {showStemModal && (
        <StemSeparatorModal
          deckA={deckA}
          deckB={deckB}
          aiConfig={aiConfig}
          onApplyStem={handleChangeStemMode}
          onClose={() => setShowStemModal(false)}
        />
      )}

      {showAiConfigModal && (
        <AiModelModal
          config={aiConfig}
          onChange={setAiConfig}
          onClose={() => setShowAiConfigModal(false)}
          onLogout={handleSignOut}
          isAdmin={isAdmin}
          userEmail={authUser?.email || null}
          onOpenLogin={() => {
            setAuthError(null);
            setAuthNotice(null);
            setShowLoginScreen(true);
          }}
          onOpenAdminDashboard={() => {
            setDeckA((p) => ({ ...p, isPlaying: false }));
            setDeckB((p) => ({ ...p, isPlaying: false }));
            setShowAdminDashboard(true);
          }}
        />
      )}

      {editingPad && (
        <PadEditorModal
          pad={editingPad}
          activeDeckBpm={activeDeckBpm}
          hasDeckA={Boolean(deckA.source === 'local' && deckA.track)}
          hasDeckB={Boolean(deckB.source === 'local' && deckB.track)}
          onExtractDeckIntro={extractDeckIntroClip}
          onSave={handleSavePad}
          onClose={() => setEditingPad(null)}
        />
      )}

      {/* Subtle Bottom Toast */}
      {toastMsg && (
        <div className="fixed bottom-16 md:bottom-4 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-lg bg-[#101218]/95 border border-[#FACC15]/75 text-xs font-bold text-[#FACC15] shadow-[0_0_16px_rgba(250,204,21,0.2)] pointer-events-none">
          {toastMsg}
        </div>
      )}

      <OfflineIndicator />
      </div>
    </Suspense>
  );
}
