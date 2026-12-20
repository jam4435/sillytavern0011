import { FilePenLine } from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import brandXiakeSealUrl from './assets/icons/jinyong/brand_xiake_seal.svg?url';
import AvatarImage from './components/AvatarImage';
import AvatarPreviewModal from './components/AvatarPreviewModal';
import ChatInput, { type RegenerateDraftMode, type RegenerateDraftSubmission } from './components/ChatInput';
import CommandQueueButton from './components/CommandQueueButton';
import CommandQueuePopover from './components/CommandQueuePopover';
import FullscreenButton from './components/FullscreenButton';
import GameContent from './components/GameContent';
import EventTracker from './components/EventTracker';
import { getNewlyCompletedPersonalEvents, getVisibleCompletedEvents } from './utils/eventPresentation';
import EventNotificationStack from './components/EventNotificationStack';
import { Icons } from './components/Icons';
import TurnLayerEditorModal, { type TurnLayerEditorSaveOutcome } from './components/TurnLayerEditorModal';
import Modal from './components/Modal';
import NewGameSetup from './components/NewGameSetup';
import SaveLoadPanel from './components/SaveLoadPanel';
import {
  CharacterPanel,
  EventsPanel,
  FactionPanel,
  InventoryPanel,
  MapPanel,
  MartialArtsPanel,
  SocialPanel,
} from './components/panels';
import OpeningScreen from './components/OpeningScreen';
import SettingsPanel from './components/SettingsPanel';
import SplashScreen from './components/SplashScreen';
import StartScreen from './components/StartScreen';
import StatusToast from './components/StatusToast';
import VariableChangeBar from './components/VariableChangeBar';
import {
  useDebugLogs,
  useCommandQueue,
  useEventNotifications,
  useEventListeners,
  useGameState,
  useMessageHandler,
  usePageFlow,
  useSummaryDetection,
  useToast,
  useVariableChangeTracker,
} from './hooks';
import { readLatestDebugRoundSnapshot } from './hooks/useDebugLogs';
import { shouldDeferSetupEventNotifications } from './hooks/usePageFlow';
import { ActivePanel, type ChronicleEntry, type FactionTask, InventoryItem, type MeridianNodeId, type MeridianUpgradeQuote } from './types';
import { getSummaryProgressSnapshot, subscribeSummaryProgress, type SummaryProgressSnapshot } from './utils/summaryManager';
import { claimFactionTaskReward } from './utils/factionManager';
import { acceptFactionTaskOption, generateFactionTaskOptions } from './utils/factionTaskGenerator';
import { getRandomOpeningLine, initializeNewGameSession, type NewGameFormData } from './utils/gameInitializer';
import { createAvatarEntityKey, resolveAvatarSource } from './utils/avatarStorage';
import { migrateAvatarState } from './utils/avatarState';
import { migratePlayerLuckScale } from './utils/luckScaleMigration';
import { equipInventoryItem, useMedicineItem } from './utils/itemManager';
import { buildNarrativeSecretStudyCommand, learnMartialArtFromSecret } from './utils/martialArtSecretManager';
import { upgradeMeridianNode } from './utils/meridianManager';
import { buildItemAttributePreview, type AttributePreviewRow } from './utils/inventoryAttributePreview';
import { gameLogger, getRuntimeDebugInfo, initLogger, variableTraceLogger } from './utils/logger';
import { getIsExtraVariableUpdating } from './utils/extraVariableUpdateManager';
import {
  applyConversationSummaryModeState,
  installConversationSummaryPromptFilter,
} from './utils/conversationSummaryManager';
import {
  readEditableTurnSnapshot,
  readLatestAssistantSnapshot,
  saveEditableTurnSnapshot,
  type EditableTurnSnapshot,
} from './utils/latestAssistantEditor';
import { getUserCurrentLocation } from './utils/mapUtils';
import {
  canAppendPreviousAssistantForRegenerate,
  canRegenerateLastAssistantSwipe,
  getLastRegenerateAssistantAppendText,
  getLastRegenerateUserInput,
} from './utils/messageActions';
import { finalizeCurrentTurn, resumeCheckout } from './utils/saveLoadManager';
import { renameCurrentChatAutomatically, resumePendingChatRename } from './utils/chatRenameManager';
import { readRecentInputHistory, type InputHistoryEntry } from './utils/inputHistory';
import {
  applyRegexRules,
  applySettingsToDOM,
  DisplaySettings,
  getLoadedPresetNameSafe,
  getRegexDebugSnapshot,
  getRegexRulesForDisplay,
  logRegexDebugSnapshot,
  loadSettings,
  renamePresetRegexBucket,
  saveSettings,
} from './utils/settingsManager';
import { loadMartialArtsDatabase } from './utils/martialArtsDatabase';
import { resolveVariableEditorCapability } from './utils/variableEditorPolicy';
import {
  detectGameSessionState,
  getLastMessageContent,
  normalizeDisplayedMessageContent,
  parseOptions,
  readGameDataPure,
  scheduleGameDataCompletion,
  syncPlayerAttributesFromVariables,
} from './utils/variableReader';
import {
  createWuxiaAutomation,
  WUXIA_AUTOMATION_API_VERSION,
  type WuxiaAutomationRuntimeState,
} from './utils/wuxiaAutomation';
import { recordIframeLifecycleEvent } from './utils/iframeLifecycleBlackBox';
import {
  WUXIA_GLOBAL_EVENTS,
  WUXIA_TURN_TIMEOUT_MS,
  createAutomationGlobalName,
  createRequestId,
} from '../../tools/wuxia-bridge/protocol.mjs';
import {
  HISTORY_CHECKOUT_COMMIT_EVENT,
  HISTORY_CHECKOUT_DRAFT_EVENT,
  HISTORY_CHECKOUT_STATE_EVENT,
  clearHistoryCheckoutDraft,
  isHistoryCheckoutPending,
  isHistoryCheckoutJournalExpired,
  readHistoryCheckoutJournal,
  readHistoryCheckoutDraft,
  updateHistoryCheckoutDraftMessage,
  type HistoryCheckoutDraft,
  type HistoryCheckoutJournal,
} from '../shared/historyCheckoutJournal';
import { CHAT_RENAME_COMMIT_EVENT, CHAT_RENAME_STATE_EVENT, isChatRenamePending } from '../shared/chatRenameJournal';

const PLAYER_AVATAR_ENTITY_KEY = createAvatarEntityKey('player');
const WUXIA_HISTORY_EVENT_STATE_STABLE_EVENT = 'wuxia:history-event-state-stable';
const HISTORY_CHECKOUT_STAGE_LABELS: Record<HistoryCheckoutJournal['stage'], string> = {
  navigate_source: '定位原聊天',
  create_branch: '创建历史分支',
  activate_swipe: '切换历史回复',
  sync_era: '同步 ERA 与事件状态',
  verify: '校验历史封存',
  commit: '完成历史恢复',
};

function formatAttributePreviewSummary(rows: AttributePreviewRow[]): string {
  return rows.map(({ attribute, delta }) => `${attribute}${delta >= 0 ? '+' : ''}${delta}`).join('，');
}

function readCurrentHistoryDraft(): HistoryCheckoutDraft | null {
  const chatId = String(SillyTavern.getCurrentChatId?.() ?? '').trim();
  return chatId ? readHistoryCheckoutDraft(chatId) : null;
}

function getMobileGameTime(gameTime: string): string {
  const parts = gameTime.trim().split(/\s+/).filter(Boolean);
  return parts.length > 4 ? parts.slice(0, 4).join('·') : gameTime;
}

const App: React.FC = () => {
  // 使用自定义 hooks
  const { latestDebugRound, beginDebugRound, patchLatestDebugRound, clearDebugLogs } = useDebugLogs();
  const { toastState, showLoading, showError, dismissToast } = useToast();
  const { notifications: eventNotifications, dismissNotification: dismissEventNotification } = useEventNotifications();
  const {
    currentPage,
    setCurrentPage,
    resolveInitialPage,
    savedGameExists,
    setSavedGameExists,
    isLoading,
    setIsLoading,
    handleStart,
    handleNewGame,
    handleSetupBack,
  } = usePageFlow();
  const {
    gameState,
    setGameState,
    updateGameState,
    activePanel,
    setActivePanel,
    closeModal,
    isSidebarOpen,
    toggleSidebar,
    closeSidebar,
    handleNavClick,
    currentMaintext,
    setCurrentMaintext,
    currentOptions,
    setCurrentOptions,
  } = useGameState();
  const {
    commands,
    cancellingCommandIds,
    setTravelCommand,
    addUseItemCommand,
    addMartialArtUpgradeCommand,
    addFactionTaskCommand,
    cancelCommand,
    sendMessageWithCommands,
    clearQueue,
  } = useCommandQueue();
  const playerSendInFlightRef = useRef(false);
  const [playerAvatarVersion, setPlayerAvatarVersion] = useState(0);
  const [historyCheckoutJournal, setHistoryCheckoutJournal] = useState<HistoryCheckoutJournal | null>(
    () => readHistoryCheckoutJournal(),
  );
  const [chatRenamePending, setChatRenamePending] = useState(() => isChatRenamePending());
  const [isMeridianUpgradePending, setIsMeridianUpgradePending] = useState(false);
  const [historyInputDraft, setHistoryInputDraft] = useState<HistoryCheckoutDraft | null>(() =>
    readCurrentHistoryDraft(),
  );
  const historyResumeAttemptedRef = useRef(false);
  const chatRenameResumeAttemptedRef = useRef(false);
  const currentChatIdForJournal = String(SillyTavern.getCurrentChatId?.() ?? '').trim();
  const isUnrelatedStaleCheckoutJournal = Boolean(
    historyCheckoutJournal &&
      (historyCheckoutJournal.failure || isHistoryCheckoutJournalExpired(historyCheckoutJournal)) &&
      currentChatIdForJournal &&
      historyCheckoutJournal.sourceChatId !== currentChatIdForJournal &&
      historyCheckoutJournal.targetLocator?.chatId !== currentChatIdForJournal,
  );
  // 进行中的恢复全局锁定；已失败或超时的旧恢复日志只锁定涉事聊天，避免跨聊天误锁其他无关存档。
  const historyMutationPending =
    (Boolean(historyCheckoutJournal) && !isUnrelatedStaleCheckoutJournal) || chatRenamePending;
  const historyRestoreMessage = historyCheckoutJournal?.failure
    ? `历史恢复失败：${historyCheckoutJournal.failure.message}`
    : historyCheckoutJournal
      ? isHistoryCheckoutJournalExpired(historyCheckoutJournal)
        ? '历史恢复已超时，需在存档页选择重试、返回来源聊天或放弃恢复。'
        : `正在恢复历史节点 · ${HISTORY_CHECKOUT_STAGE_LABELS[historyCheckoutJournal.stage]}`
      : chatRenamePending
        ? '正在完成聊天分支命名，暂时不能发送。'
        : null;

  const playerAvatarSource = useMemo(
    () =>
      resolveAvatarSource({
        entityKey: PLAYER_AVATAR_ENTITY_KEY,
        avatarRef: gameState.stats.avatarRef,
        name: gameState.stats.name,
        gender: gameState.stats.gender === '女' ? '女' : '男',
      }),
    [gameState.stats.avatarRef, gameState.stats.gender, gameState.stats.name, playerAvatarVersion],
  );

  // 显示设置状态
  const [displaySettings, setDisplaySettings] = useState<DisplaySettings>(() => loadSettings());
  const [summaryProgress, setSummaryProgress] = useState<SummaryProgressSnapshot>(() => getSummaryProgressSnapshot());

  useEffect(() => subscribeSummaryProgress(setSummaryProgress), []);
  const initialConversationSummaryRef = useRef({
    mode: displaySettings.summarySettings.conversationSummaryMode,
    recentReplies: displaySettings.summarySettings.conversationSummaryRecentReplies,
  });
  const [currentPresetName, setCurrentPresetName] = useState(() => getLoadedPresetNameSafe());
  const [openingWelcomeLine, setOpeningWelcomeLine] = useState(() => getRandomOpeningLine());
  const [canRegenerate, setCanRegenerate] = useState(false);
  const [regenerateDraftMode, setRegenerateDraftMode] = useState<RegenerateDraftMode | null>(null);
  const [regenerateDraftPrefill, setRegenerateDraftPrefill] = useState<{
    key: string;
    drafts: Record<RegenerateDraftMode, string>;
  } | null>(null);
  const [isCommandQueueOpen, setIsCommandQueueOpen] = useState(false);
  const [recentInputHistory, setRecentInputHistory] = useState<InputHistoryEntry[]>(() => readRecentInputHistory());
  const [inputPrefill, setInputPrefill] = useState<{ key: string; message: string } | null>(null);
  const inputPrefillSequenceRef = useRef(0);
  const bottomActionDockRef = useRef<HTMLDivElement | null>(null);
  const [isPlayerAvatarPreviewOpen, setIsPlayerAvatarPreviewOpen] = useState(false);
  const [isLatestReplyEditorOpen, setIsLatestReplyEditorOpen] = useState(false);
  const [displayedTurnSnapshot, setDisplayedTurnSnapshot] = useState<EditableTurnSnapshot | null>(null);
  const [mapDraftDestination, setMapDraftDestination] = useState<string | null>(null);
  const [assistantDisplayCommitKey, setAssistantDisplayCommitKey] = useState<string | null>(null);
  const [streamingPreviewText, setStreamingPreviewText] = useState<string | null>(null);
  // 只在当前 iframe 内回顾本回合刚归档的亲历事件，不保存到 stat_data 或浏览器存储。
  const [recentlyCompletedEvents, setRecentlyCompletedEvents] = useState<{
    messageId: number;
    events: ChronicleEntry[];
  } | null>(null);
  const eventChronicleAtRoundStartRef = useRef<{
    roundId: string;
    chatId: string;
    chronicle: ChronicleEntry[];
  } | null>(null);

  useEffect(() => {
    const dock = bottomActionDockRef.current;
    const mainColumn = dock?.closest('.main-column') as HTMLElement | null;
    if (!dock || !mainColumn) {
      return;
    }

    const syncDockHeight = () => {
      const height = Math.max(0, Math.ceil(dock.getBoundingClientRect().height));
      mainColumn.style.setProperty('--wuxia-bottom-action-dock-height', `${height}px`);
    };

    syncDockHeight();

    const resizeObserver =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(syncDockHeight);
    resizeObserver?.observe(dock);

    if (!resizeObserver) {
      window.addEventListener('resize', syncDockHeight);
    }

    return () => {
      resizeObserver?.disconnect();
      if (!resizeObserver) {
        window.removeEventListener('resize', syncDockHeight);
      }
      mainColumn.style.removeProperty('--wuxia-bottom-action-dock-height');
    };
  }, [currentPage]);

  const handleAssistantDisplayCommit = useCallback((assistantMessageId: number, assistantSwipeId: number) => {
    // 同一楼层重新生成时，旧 swipe 的“已完成”标记立即失效，待新结算重新判定。
    setRecentlyCompletedEvents(current => current?.messageId === assistantMessageId ? null : current);
    setAssistantDisplayCommitKey(`${assistantMessageId}:${assistantSwipeId}`);
    try {
      setDisplayedTurnSnapshot(readEditableTurnSnapshot(assistantMessageId));
    } catch (error) {
      gameLogger.warn('[turn-layer] 新回复已提交，但楼层导航快照刷新失败:', error);
      setDisplayedTurnSnapshot(null);
    }
  }, []);
  const {
    variableChanges,
    handleVariableTurnStart,
    handleGlobalMessageSent,
    handleVariableAssistantReply,
    handleVariableAssistantRevision,
    handleVariableExtraDeclaredBlocks,
    handleVariableMessageBoundary,
    handleEraWriteDone,
    handleDirectVariableWriteDone,
    handleEraVariableWriteDone,
    handleVariableTurnSettled,
    markVariableApiWriteAsAi,
    clearVariableChanges,
  } = useVariableChangeTracker();

  // 使用消息处理 hook
  const { handleSendMessage, handleAutoAdvanceTurn, handleRegenerateLastAssistant } = useMessageHandler({
    setIsLoading,
    showLoading,
    showError,
    dismissToast,
    updateGameState,
    setCurrentMaintext,
    setCurrentOptions,
    beginDebugRound,
    patchLatestDebugRound,
    currentMaintext,
    currentOptions,
    summarySettings: displaySettings.summarySettings,
    onVariableTurnStart: handleVariableTurnStart,
    onVariableAssistantReply: handleVariableAssistantReply,
    onVariableExtraDeclaredBlocks: handleVariableExtraDeclaredBlocks,
    onVariableAiWriteTarget: markVariableApiWriteAsAi,
    onVariableTurnSettled: handleVariableTurnSettled,
    onAssistantDisplayCommit: handleAssistantDisplayCommit,
    onStreamingPreview: setStreamingPreviewText,
  });

  const refreshRecentInputHistory = useCallback(() => {
    setRecentInputHistory(readRecentInputHistory());
  }, []);

  const handleAppMessageBoundary = useCallback(
    (
      messageId?: number,
      reason?: 'received' | 'swiped' | 'updated' | 'chat-changed',
    ) => {
      handleVariableMessageBoundary(messageId, {
        replaceAssistantReply: reason === 'swiped',
      });
      refreshRecentInputHistory();
    },
    [handleVariableMessageBoundary, refreshRecentInputHistory],
  );

  const handleAppChatChanged = useCallback(() => {
    eventChronicleAtRoundStartRef.current = null;
    setRecentlyCompletedEvents(null);
    clearVariableChanges();
    clearQueue();
    setInputPrefill(null);
    setRegenerateDraftMode(null);
    setRegenerateDraftPrefill(null);
    setMapDraftDestination(null);
    setIsPlayerAvatarPreviewOpen(false);
    setIsCommandQueueOpen(false);
    setIsLatestReplyEditorOpen(false);
    setDisplayedTurnSnapshot(null);
    refreshRecentInputHistory();
  }, [clearQueue, clearVariableChanges, refreshRecentInputHistory]);

  useEffect(() => {
    variableTraceLogger.log('[App] 组件已挂载', getRuntimeDebugInfo());
    return () => {
      variableTraceLogger.warn('[App] 组件即将卸载', getRuntimeDebugInfo());
    };
  }, []);

  useEffect(() => {
    const syncCheckoutLock = () => {
      const next = readHistoryCheckoutJournal();
      setHistoryCheckoutJournal(current =>
        current?.transactionId === next?.transactionId &&
        current?.stage === next?.stage &&
        current?.lastTouchedAt === next?.lastTouchedAt &&
        current?.failure?.message === next?.failure?.message &&
        current?.failure?.details === next?.failure?.details
          ? current
          : next,
      );
    };
    const handleCheckoutCommit = (event: Event) => {
      syncCheckoutLock();
      scheduleGameDataCompletion('history-checkout-commit', { fullScan: true });
      const postCommitChatName = (event as CustomEvent<{ postCommitChatName?: string | null }>).detail
        ?.postCommitChatName;
      if (!postCommitChatName) return;
      void renameCurrentChatAutomatically(postCommitChatName).then(result => {
        if (result.status !== 'committed') {
          showError(`新分支已建立，但自动命名未完成：${result.message} 已保留酒馆自动名称。`);
        }
      });
    };
    window.addEventListener(HISTORY_CHECKOUT_STATE_EVENT, syncCheckoutLock);
    window.addEventListener(HISTORY_CHECKOUT_COMMIT_EVENT, handleCheckoutCommit);
    window.addEventListener('storage', syncCheckoutLock);
    syncCheckoutLock();
    return () => {
      window.removeEventListener(HISTORY_CHECKOUT_STATE_EVENT, syncCheckoutLock);
      window.removeEventListener(HISTORY_CHECKOUT_COMMIT_EVENT, handleCheckoutCommit);
      window.removeEventListener('storage', syncCheckoutLock);
    };
  }, [showError]);

  useEffect(() => {
    if (!historyCheckoutJournal) return;
    const timer = window.setInterval(() => {
      const next = readHistoryCheckoutJournal();
      setHistoryCheckoutJournal(current =>
        current?.transactionId === next?.transactionId &&
        current?.stage === next?.stage &&
        current?.lastTouchedAt === next?.lastTouchedAt &&
        current?.failure?.message === next?.failure?.message &&
        current?.failure?.details === next?.failure?.details
          ? current
          : next,
      );
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [historyCheckoutJournal]);

  useEffect(() => {
    const syncRenameLock = () => setChatRenamePending(isChatRenamePending());
    const handleRenameCommit = (event: Event) => {
      syncRenameLock();
      setHistoryInputDraft(readCurrentHistoryDraft());
      scheduleGameDataCompletion('chat-rename-commit', { fullScan: true });
      const detail = (event as CustomEvent<{ reopenHistoryPanel?: boolean }>).detail;
      if (detail?.reopenHistoryPanel) setActivePanel(ActivePanel.SAVE_LOAD);
    };
    window.addEventListener(CHAT_RENAME_STATE_EVENT, syncRenameLock);
    window.addEventListener(CHAT_RENAME_COMMIT_EVENT, handleRenameCommit);
    window.addEventListener('storage', syncRenameLock);
    syncRenameLock();
    return () => {
      window.removeEventListener(CHAT_RENAME_STATE_EVENT, syncRenameLock);
      window.removeEventListener(CHAT_RENAME_COMMIT_EVENT, handleRenameCommit);
      window.removeEventListener('storage', syncRenameLock);
    };
  }, [setActivePanel]);

  useEffect(() => {
    if (!chatRenamePending) return;
    const timer = window.setInterval(() => setChatRenamePending(isChatRenamePending()), 1_000);
    return () => window.clearInterval(timer);
  }, [chatRenamePending]);

  useEffect(() => {
    const syncHistoryDraft = () => setHistoryInputDraft(readCurrentHistoryDraft());
    window.addEventListener(HISTORY_CHECKOUT_DRAFT_EVENT, syncHistoryDraft);
    window.addEventListener('storage', syncHistoryDraft);
    syncHistoryDraft();
    return () => {
      window.removeEventListener(HISTORY_CHECKOUT_DRAFT_EVENT, syncHistoryDraft);
      window.removeEventListener('storage', syncHistoryDraft);
    };
  }, []);

  useEffect(() => {
    // 失败记录应由玩家选择恢复操作；重新挂载 iframe 不应悄悄重复执行已失败的 verify。
    if (historyResumeAttemptedRef.current || !isHistoryCheckoutPending() || readHistoryCheckoutJournal()?.failure) return;
    historyResumeAttemptedRef.current = true;
    void resumeCheckout()
      .then(result => {
        setHistoryCheckoutJournal(readHistoryCheckoutJournal());
        // 恢复失败由输入栏和存档页统一提示，不再重复弹出全局 Toast。
        if (result && result.status !== 'commit' && !readHistoryCheckoutJournal()) {
          showError('历史恢复未完成，请打开存档页处理。');
        }
      })
      .catch(error => {
        setHistoryCheckoutJournal(readHistoryCheckoutJournal());
        gameLogger.error('[history] 自动恢复异常:', error);
        if (!readHistoryCheckoutJournal()) {
          showError('历史恢复未完成，请打开存档页处理。');
        }
      });
  }, [showError]);

  // 仅在 iframe 新挂载时续接。运行中的改名刚写 journal 时不可立即探测，否则会把尚未调用
  // SillyTavern.renameChat 的事务误判为失败。
  useEffect(() => {
    if (chatRenameResumeAttemptedRef.current || !isChatRenamePending()) return;
    chatRenameResumeAttemptedRef.current = true;
    void resumePendingChatRename().then(result => {
      setChatRenamePending(isChatRenamePending());
      if (result.status === 'failed' || result.status === 'expired') {
        showError(result.message);
      }
    });
  }, [showError]);

  useEffect(() => {
    const listener = eventOn(WUXIA_HISTORY_EVENT_STATE_STABLE_EVENT, async () => {
      if (isHistoryCheckoutPending() || isChatRenamePending()) return;
      try {
        const gameData = readGameDataPure();
        const time = gameData?.worldTime;
        await finalizeCurrentTurn({
          location: gameData?.currentLocation || gameData?.stats?.location || '',
          worldTimeText:
            gameData?.gameTime ||
            (time
              ? `${time.year}年${time.month}月${time.day}日${time.hour}时${String(time.minute).padStart(2, '0')}分`
              : ''),
        });
      } catch (error) {
        gameLogger.error('[history] 聊天切换后的事件状态封存失败', error);
      }
    });
    return () => listener.stop();
  }, []);

  const handleEventRoundStart = useCallback((detail: { roundId: string; chatId?: string }) => {
    const data = readGameDataPure();
    eventChronicleAtRoundStartRef.current = data
      ? { roundId: detail.roundId, chatId: detail.chatId || '', chronicle: data.chronicle }
      : null;
  }, []);

  const handleEventRoundSettled = useCallback((detail: {
    roundId: string;
    chatId: string;
    messageId: number;
    status: 'success' | 'failed';
  }) => {
    const baseline = eventChronicleAtRoundStartRef.current;
    if (!baseline || baseline.roundId !== detail.roundId || baseline.chatId !== detail.chatId) return;
    eventChronicleAtRoundStartRef.current = null;
    if (detail.status !== 'success') return;

    const after = readGameDataPure();
    if (!after) return;
    const completed = getNewlyCompletedPersonalEvents(baseline.chronicle, after.chronicle);
    // 一次有效结算覆盖上一回合的临时回顾；没有新完成事件就直接清空。
    setRecentlyCompletedEvents(completed.length > 0 ? { messageId: detail.messageId, events: completed } : null);
  }, []);

  useEffect(() => {
    if (!historyMutationPending) return;
    eventChronicleAtRoundStartRef.current = null;
    setRecentlyCompletedEvents(null);
  }, [historyMutationPending]);

  // 使用事件监听 hook
  useEventListeners({
    updateGameState,
    setCurrentMaintext,
    setCurrentOptions,
    onMessageSent: handleGlobalMessageSent,
    onMessageBoundary: handleAppMessageBoundary,
    onChatChanged: handleAppChatChanged,
    onEraWriteDone: handleEraWriteDone,
    onDirectVariableWriteDone: handleDirectVariableWriteDone,
    onEraVariableWriteDone: handleEraVariableWriteDone,
    onEventRoundStart: handleEventRoundStart,
    onEventRoundSettled: handleEventRoundSettled,
  });

  // 使用自动总结检测 hook
  useSummaryDetection({
    summarySettings: displaySettings.summarySettings,
    onSummaryComplete: results => {
      gameLogger.log('[App] 自动总结完成:', results);
      if (results.totalFailed > 0) {
        showError(`总结完成，但有 ${results.totalFailed} 个角色处理失败`);
      }
    },
    onSummaryError: error => {
      gameLogger.error('[App] 自动总结失败:', error);
      showError(`自动总结失败: ${error.message}`);
    },
  });

  const summaryProgressIndicator = summaryProgress.active && activePanel === ActivePanel.NONE ? (
    <div className="summary-global-progress" role="status" aria-live="polite">
      <div className="summary-global-progress-header">
        <strong>人物总结</strong>
        <span>{summaryProgress.source === 'automatic' ? '自动' : '手动'} · {summaryProgress.totalProcessed}/{summaryProgress.total}</span>
      </div>
      <div
        className="summary-progress-track"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={summaryProgress.total > 0
          ? Math.round(summaryProgress.totalProcessed / summaryProgress.total * 100)
          : 0}
      >
        <div
          className="summary-progress-fill"
          style={{
            width: `${summaryProgress.total > 0
              ? Math.round(summaryProgress.totalProcessed / summaryProgress.total * 100)
              : 0}%`,
          }}
        />
      </div>
      <p>
        {summaryProgress.activeCharacters.length > 0
          ? summaryProgress.activeCharacters.map(character => character.displayName).join('、')
          : summaryProgress.message || '正在处理人物经历'}
      </p>
    </div>
  ) : null;

  useEffect(() => {
    const canUseChatInputRegenerate = currentPage === 'game' || currentPage === 'opening';
    if (!canUseChatInputRegenerate || isLoading || historyMutationPending) {
      setCanRegenerate(false);
      return;
    }

    setCanRegenerate(canRegenerateLastAssistantSwipe());
  }, [currentPage, currentMaintext, currentOptions, historyMutationPending, isLoading]);

  // 检查是否存在存档，如果存在则直接进入游戏
  useEffect(() => {
    const initializeApp = async () => {
      initLogger.log('');
      initLogger.log('初始化开始...');

      initLogger.log('检查游戏会话状态');
      const sessionState = detectGameSessionState();
      initLogger.log('detectGameSessionState() 返回:', sessionState);
      setSavedGameExists(sessionState !== 'empty');
      initLogger.log('savedGameExists 设置为:', sessionState !== 'empty');

      await loadMartialArtsDatabase();

      if (sessionState !== 'empty') {
        try {
          const luckMigration = await migratePlayerLuckScale();
          if (luckMigration.migrated) {
            initLogger.log('[attributes] 旧版福缘刻度已迁移到 0～20', luckMigration);
          }
        } catch (error) {
          initLogger.error('[attributes] 福缘刻度迁移失败，本次保留旧数据以便重试', error);
        }

        try {
          const migration = await migrateAvatarState();
          if (migration.migrated) {
            initLogger.log('[avatar] 头像引用已迁移到前端变量', migration);
          }
        } catch (error) {
          initLogger.error('[avatar] 头像变量迁移失败，本次保留旧数据以便重试', error);
        }
      }

      if (sessionState === 'active') {
        initLogger.log('检测到存档，直接进入游戏界面');

        const savedData = readGameDataPure();
        initLogger.log('readGameDataPure 返回:', savedData ? '有数据' : 'null');
        if (savedData) {
          initLogger.log('功法数据:', savedData.stats?.martialArts);
          initLogger.log('属性数据:', savedData.stats?.attributes);
          setGameState(prev => ({ ...prev, ...savedData }));
        }
        scheduleGameDataCompletion('startup-existing-save', { fullScan: true });

        const lastContent = getLastMessageContent();
        initLogger.log('getLastMessageContent 返回长度:', lastContent.length);
        if (lastContent) {
          setCurrentMaintext(lastContent);
          setCurrentOptions(parseOptions(lastContent));
          initLogger.log('已设置 maintext 和 options');
        }

        if (resolveInitialPage('game')) {
          initLogger.log('✅ 已跳转到游戏界面');
        } else {
          initLogger.log('页面已由用户操作接管，跳过首屏游戏页跳转');
        }
      } else if (sessionState === 'opening') {
        initLogger.log('检测到已初始化但尚未开局的存档，进入开局输入界面');

        const savedData = readGameDataPure();
        initLogger.log('readGameDataPure 返回:', savedData ? '有数据' : 'null');
        if (savedData) {
          setGameState(prev => ({ ...prev, ...savedData }));
        }
        scheduleGameDataCompletion('startup-opening-save', { fullScan: true });
        setCurrentMaintext('');
        setCurrentOptions([]);
        setOpeningWelcomeLine(getRandomOpeningLine());
        if (resolveInitialPage('opening')) {
          initLogger.log('✅ 已跳转到开局输入界面');
        } else {
          initLogger.log('页面已由用户操作接管，跳过首屏开局页跳转');
        }
      } else {
        initLogger.log('未检测到存档，进入开始界面');
        if (resolveInitialPage('start')) {
          initLogger.log('✅ 已跳转到开始界面');
        } else {
          initLogger.log('页面已由用户操作接管，跳过首屏开始页跳转');
        }
      }
    };

    initializeApp().catch(error => {
      initLogger.error('❌ 初始化失败:', error);
    });
  }, [resolveInitialPage]);

  // 初始化并应用设置到 DOM
  useEffect(() => {
    applySettingsToDOM(displaySettings);
  }, [displaySettings]);

  useEffect(() => {
    void (async () => {
      try {
        const summaryStatus=await applyConversationSummaryModeState(
          initialConversationSummaryRef.current.mode,
          initialConversationSummaryRef.current.recentReplies,
        );
        initLogger.log(`[对话摘要模式] 初始化校验完成：${summaryStatus}`);
      } catch(error) {
        initLogger.error('[对话摘要模式] 初始化校验失败:',error);
      }
    })();
  }, []);

  useEffect(() => installConversationSummaryPromptFilter(), []);

  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }

    window.WuxiaRegexDebug = {
      dump: (reason?: string) => logRegexDebugSnapshot(displaySettings, currentPresetName, reason ?? '控制台手动调用'),
      getSnapshot: () => getRegexDebugSnapshot(displaySettings, currentPresetName),
    };

    return () => {
      if (window.WuxiaRegexDebug?.getSnapshot) {
        delete window.WuxiaRegexDebug;
      }
    };
  }, [currentPresetName, displaySettings]);

  const persistDisplaySettings = useCallback(
    (updater: DisplaySettings | ((previousSettings: DisplaySettings) => DisplaySettings)) => {
      setDisplaySettings(previousSettings => {
        const nextSettings =
          typeof updater === 'function'
            ? (updater as (previousSettings: DisplaySettings) => DisplaySettings)(previousSettings)
            : updater;
        saveSettings(nextSettings);
        return nextSettings;
      });
    },
    [],
  );

  // 设置更改处理函数
  const handleSettingsChange = useCallback(
    (newSettings: DisplaySettings) => {
      persistDisplaySettings(newSettings);
    },
    [persistDisplaySettings],
  );

  useEffect(() => {
    const syncCurrentPresetName = () => {
      setCurrentPresetName(getLoadedPresetNameSafe());
    };

    const presetChangedListener = eventOn(tavern_events.PRESET_CHANGED, data => {
      const nextPresetName = (data?.name || '').trim();
      setCurrentPresetName(nextPresetName || getLoadedPresetNameSafe());
    });
    const oaiPresetChangedListener = eventOn(tavern_events.OAI_PRESET_CHANGED_AFTER, syncCurrentPresetName);
    const presetRenamedListener = eventOn(tavern_events.PRESET_RENAMED, data => {
      const oldName = (data?.oldName || '').trim();
      const newName = (data?.newName || '').trim();
      if (!oldName || !newName || oldName === newName) {
        return;
      }

      persistDisplaySettings(previousSettings => renamePresetRegexBucket(previousSettings, oldName, newName));
      setCurrentPresetName(previousPresetName => (previousPresetName === oldName ? newName : previousPresetName));
    });

    return () => {
      presetChangedListener.stop();
      oaiPresetChangedListener.stop();
      presetRenamedListener.stop();
    };
  }, [persistDisplaySettings]);

  const activeRegexRules = useMemo(
    () => getRegexRulesForDisplay(displaySettings, currentPresetName),
    [displaySettings, currentPresetName],
  );
  const variableEditorCapability = useMemo(() => resolveVariableEditorCapability(), []);
  const queuedTravelLocations = useMemo(
    () =>
      commands.flatMap(command => (command.type === 'TRAVEL' && command.data.location ? [command.data.location] : [])),
    [commands],
  );
  const mapPreviewLocations = useMemo(
    () => (mapDraftDestination ? [mapDraftDestination] : queuedTravelLocations),
    [mapDraftDestination, queuedTravelLocations],
  );

  const refreshGameStateFromVariables = useCallback(() => {
    const savedData = readGameDataPure();
    if (savedData) {
      setGameState(prev => ({ ...prev, ...savedData }));
    }
  }, [setGameState]);

  const showTurnSnapshot = useCallback(
    (snapshot: EditableTurnSnapshot) => {
      const displayText = normalizeDisplayedMessageContent(snapshot.assistant.rawText) || snapshot.assistant.rawText;
      setDisplayedTurnSnapshot(snapshot);
      setCurrentMaintext(displayText);
      setCurrentOptions(parseOptions(snapshot.assistant.rawText));
    },
    [setCurrentMaintext, setCurrentOptions],
  );

  useEffect(() => {
    if (currentPage !== 'game' || displayedTurnSnapshot) return;
    try {
      const latest = readEditableTurnSnapshot();
      if (latest) {
        setDisplayedTurnSnapshot(latest);
      }
    } catch (error) {
      gameLogger.warn('[turn-layer] 初始化当前楼层导航失败:', error);
    }
  }, [currentMaintext, currentPage, displayedTurnSnapshot]);

  const canEditLatestReply = useMemo(() => {
    if (currentPage !== 'game' || isLoading || historyMutationPending) return false;
    try {
      return Boolean(readEditableTurnSnapshot(displayedTurnSnapshot?.assistant.messageId));
    } catch {
      return false;
    }
  }, [currentMaintext, currentOptions, currentPage, displayedTurnSnapshot, historyMutationPending, isLoading]);

  const handleNavigateStoryLayer = useCallback(
    (messageId?: number): EditableTurnSnapshot | null => {
      try {
        const snapshot = readEditableTurnSnapshot(messageId);
        if (!snapshot) {
          showError('找不到这个可浏览回合。可以输入该回合的 User 楼层号或 AI 楼层号。');
          return null;
        }
        showTurnSnapshot(snapshot);
        return snapshot;
      } catch (error) {
        showError(`读取聊天楼层失败：${error instanceof Error ? error.message : String(error)}`);
        return null;
      }
    },
    [showError, showTurnSnapshot],
  );

  const handleOpenLatestReplyEditor = useCallback(() => {
    if (isLoading || historyMutationPending) {
      showError('当前回合、历史分叉或聊天改名仍在处理中，暂时不能编辑聊天楼层。');
      return;
    }
    if (getIsExtraVariableUpdating()) {
      showError('额外变量仍在写入或校验中，请稍后再编辑聊天楼层。');
      return;
    }

    const snapshot = readEditableTurnSnapshot(displayedTurnSnapshot?.assistant.messageId);
    if (!snapshot) {
      showError('当前没有可编辑的 User/AI 回合。');
      return;
    }

    closeModal();
    setIsCommandQueueOpen(false);
    showTurnSnapshot(snapshot);
    setIsLatestReplyEditorOpen(true);
  }, [
    closeModal,
    displayedTurnSnapshot,
    historyMutationPending,
    isLoading,
    showError,
    showTurnSnapshot,
  ]);

  const handleSaveLatestReply = useCallback(
    async (
      snapshot: EditableTurnSnapshot,
      userDraftText: string,
      assistantDraftText: string,
    ): Promise<TurnLayerEditorSaveOutcome> => {
      if (isLoading || historyMutationPending) {
        throw new Error('当前回合、历史分叉或聊天改名仍在处理中，不能覆写聊天楼层。');
      }
      if (getIsExtraVariableUpdating()) {
        throw new Error('额外变量仍在写入或校验中，请等待完成后再保存。');
      }

      const latestBeforeSave = readLatestAssistantSnapshot();
      const isLatestAssistant = latestBeforeSave?.messageId === snapshot.assistant.messageId;
      const result = await saveEditableTurnSnapshot(snapshot, userDraftText, assistantDraftText);
      const warnings: string[] = [];

      if (result.assistantChanged && isLatestAssistant) {
        handleVariableAssistantRevision(result.assistantFinalText, snapshot.assistant.messageId);
      }
      if (result.variableActionsChanged) {
        refreshGameStateFromVariables();
      }

      try {
        showTurnSnapshot(result.snapshot);
      } catch (error) {
        gameLogger.warn('[turn-layer] 楼层已保存，但主界面投影刷新失败:', error);
        warnings.push(`主界面刷新失败：${error instanceof Error ? error.message : String(error)}`);
      }

      if (isLatestAssistant) {
        try {
          const latestGameData = readGameDataPure();
          await finalizeCurrentTurn({
            location: latestGameData?.currentLocation || latestGameData?.stats?.location || '',
            worldTimeText:
              latestGameData?.gameTime ||
              (latestGameData?.worldTime
                ? `${latestGameData.worldTime.year}年${latestGameData.worldTime.month}月${latestGameData.worldTime.day}日 ${String(latestGameData.worldTime.hour).padStart(2, '0')}:${String(latestGameData.worldTime.minute).padStart(2, '0')}`
                : ''),
          });
        } catch (error) {
          gameLogger.warn('[turn-layer] 最新回复已保存，但历史预览刷新失败:', error);
          warnings.push(
            `历史预览刷新失败，可稍后在存档面板重试：${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      return {
        snapshot: result.snapshot,
        warning: warnings.length > 0 ? warnings.join('；') : undefined,
      };
    },
    [
      handleVariableAssistantRevision,
      historyMutationPending,
      isLoading,
      refreshGameStateFromVariables,
      showTurnSnapshot,
    ],
  );

  const handleInventoryItemAction = useCallback(
    async (item: InventoryItem, martialArtName?: string) => {
      try {
        const previewRows = gameState.stats.baseAttributes
          ? buildItemAttributePreview(
              item,
              gameState.inventory,
              gameState.statusEffects,
              gameState.stats.baseAttributes,
              gameState.stats.attributes,
            )
          : [];
        const previewSummary = formatAttributePreviewSummary(previewRows);

        if (item.type === 'EQUIP') {
          const result = await equipInventoryItem(item.name);
          if (result) {
            addUseItemCommand(
              previewSummary ? `装备${item.name}，（属性已变化：${previewSummary}）` : result.commandText,
              {
                itemName: result.itemName,
                equipmentRollback: result.rollback,
              },
            );
            await syncPlayerAttributesFromVariables();
            refreshGameStateFromVariables();
          }
          return;
        }

        if (item.type === 'SECRET') {
          const recognizedArts = item.martialArtInfos?.map(art => art.name) || (item.martialArtInfo ? [item.name] : []);
          if (recognizedArts.length === 0) {
            addUseItemCommand(buildNarrativeSecretStudyCommand(item.name), {});
            return;
          }

          const targetArtName = martialArtName || (recognizedArts.length === 1 ? recognizedArts[0] : undefined);
          if (!targetArtName) {
            showError(`秘籍《${item.name}》记载多门功法，请先选择要参悟的武学。`);
            return;
          }

          const result = await learnMartialArtFromSecret(item.name, targetArtName);
          if (!result.success || !result.commandText || !result.rollback) {
            showError(result.error || `参悟《${targetArtName}》失败`);
            return;
          }
          addUseItemCommand(result.commandText, { itemName: result.itemName, martialArtLearnRollback: result.rollback });
          await syncPlayerAttributesFromVariables();
          refreshGameStateFromVariables();
          return;
        }


        if (item.type === 'ELIXIR') {
          const result = await useMedicineItem(item.name);
          if (result) {
            const effectType = item.elixirInfo?.effectType;
            const commandText =
              previewSummary && (effectType === '临时增幅' || effectType === '永久增幅')
                ? `使用${item.name}，（属性已变化：${previewSummary}${effectType === '临时增幅' && item.elixirInfo?.duration ? `，持续${item.elixirInfo.duration}时` : '，永久生效'}）`
                : result.commandText;
            addUseItemCommand(commandText, {
              itemName: result.itemName,
              originalCount: result.originalItem.数量,
              originalItem: result.originalItem,
              statusEffectId: result.statusEffectId,
              permanentModifierId: result.permanentModifierId,
              resourceDeltas: result.resourceDeltas,
            });
            await syncPlayerAttributesFromVariables();
            refreshGameStateFromVariables();
          }
        }
      } catch (error) {
        gameLogger.error('[App] 行囊物品操作失败:', error);
        showError(`物品操作失败：${error instanceof Error ? error.message : String(error)}`);
      }
    },
    [
      addUseItemCommand,
      gameState.inventory,
      gameState.stats.attributes,
      gameState.stats.baseAttributes,
      gameState.statusEffects,
      refreshGameStateFromVariables,
      showError,
    ],
  );

  const handleMartialArtUpgradeResult = useCallback(
    (result: {
      success: boolean;
      martialArtName: string;
      previousMastery?: string;
      newMastery?: string;
      spentCultivation?: number;
      newCultivation?: number;
      error?: string;
    }) => {
      if (!result.success) {
        showError(`功法精进失败：${result.error || '变量写入未完成'}`);
        refreshGameStateFromVariables();
        return;
      }

      const previousMastery = result.previousMastery || '当前境界';
      const newMastery = result.newMastery || '下一境界';
      const spentText =
        typeof result.spentCultivation === 'number' ? `消耗${result.spentCultivation}点修为，` : '';
      addMartialArtUpgradeCommand(
        `[功法指令]User${spentText}将《${result.martialArtName}》从「${previousMastery}」精进至「${newMastery}」。`,
        {
          martialArtName: result.martialArtName,
          previousMastery,
          newMastery,
          spentCultivation: result.spentCultivation,
        },
      );

      if (typeof toastr !== 'undefined' && toastr.success) {
        toastr.success(`《${result.martialArtName}》已精进至${newMastery}`);
      }
      refreshGameStateFromVariables();
    },
    [addMartialArtUpgradeCommand, refreshGameStateFromVariables, showError],
  );

  const handleCharacterBreakthrough = useCallback(
    async (result: { success: boolean; newRealm?: string; newCultivation?: number; error?: string }) => {
      if (result.success) {
        try {
          await syncPlayerAttributesFromVariables();
        } catch (error) {
          gameLogger.warn('[App] 境界突破后同步派生属性失败:', error);
        }
        refreshGameStateFromVariables();
      } else if (result.error) {
        showError(`突破失败：${result.error}`);
      }
    },
    [refreshGameStateFromVariables, showError],
  );

  const handleMeridianUpgrade = useCallback(
    async (nodeId: MeridianNodeId, quote: MeridianUpgradeQuote) => {
      if (isLoading || historyMutationPending) {
        throw new Error('生成、聊天改名或历史分叉同步期间暂时不能冲穴。');
      }

      setIsMeridianUpgradePending(true);
      try {
        const result = await upgradeMeridianNode(nodeId, quote);
        await syncPlayerAttributesFromVariables();
        refreshGameStateFromVariables();
        return result;
      } catch (error) {
        gameLogger.error('[App] 奇经八脉冲穴失败:', error);
        showError(`冲穴失败：${error instanceof Error ? error.message : String(error)}`);
        throw error;
      } finally {
        setIsMeridianUpgradePending(false);
      }
    },
    [historyMutationPending, isLoading, refreshGameStateFromVariables, showError],
  );

  const handlePlayerSend = useCallback(
    async (message: string): Promise<string> => {
      if (playerSendInFlightRef.current || isLoading) {
        return '';
      }
      if (historyMutationPending) {
        showError('历史分叉或聊天改名仍在同步中，暂时不能发送新行动。');
        return '';
      }
      playerSendInFlightRef.current = true;
      let rawReply: string;
      try {
        try {
          rawReply = await sendMessageWithCommands(message, handleSendMessage);
        } finally {
          setInputPrefill(null);
          setRegenerateDraftMode(null);
          setRegenerateDraftPrefill(null);
        }
      } finally {
        playerSendInFlightRef.current = false;
      }
      refreshRecentInputHistory();
      if (historyInputDraft) {
        clearHistoryCheckoutDraft(historyInputDraft.transactionId);
        setHistoryInputDraft(null);
      }
      setIsCommandQueueOpen(false);
      refreshGameStateFromVariables();
      if (currentPage === 'opening') {
        const lastContent = getLastMessageContent();
        if (lastContent) {
          setCurrentMaintext(lastContent);
          setCurrentOptions(parseOptions(lastContent));
          setCurrentPage('game');
        }
      }
      return rawReply;
    },
    [
      currentPage,
      handleSendMessage,
      historyMutationPending,
      historyInputDraft,
      isLoading,
      refreshGameStateFromVariables,
      refreshRecentInputHistory,
      sendMessageWithCommands,
      setCurrentMaintext,
      setCurrentOptions,
      setCurrentPage,
      showError,
    ],
  );

  const handleHistoryDraftChange = useCallback(
    (message: string) => {
      setInputPrefill(null);
      if (!historyInputDraft) return;
      updateHistoryCheckoutDraftMessage(historyInputDraft.transactionId, message);
    },
    [historyInputDraft],
  );

  const handleInputHistorySelect = useCallback(
    (entry: InputHistoryEntry) => {
      setRegenerateDraftMode(null);
      setRegenerateDraftPrefill(null);
      inputPrefillSequenceRef.current += 1;
      setInputPrefill({
        key: `input-history-${entry.messageId}-${inputPrefillSequenceRef.current}`,
        message: entry.text,
      });

      if (historyInputDraft) {
        const updatedDraft = updateHistoryCheckoutDraftMessage(historyInputDraft.transactionId, entry.text);
        if (updatedDraft) {
          setHistoryInputDraft(updatedDraft);
        }
      }

      setIsCommandQueueOpen(false);
    },
    [historyInputDraft],
  );

  const handlePrepareRegenerateDraftMode = useCallback(
    (mode: RegenerateDraftMode) => {
      if (historyMutationPending || isLoading) {
        showError('当前回合或历史同步仍在处理中，暂时不能进入重新生成编辑模式。');
        return;
      }

      if (mode === 'assistant-append' && !canAppendPreviousAssistantForRegenerate()) {
        showError('当前没有可追加信息的上一轮 AI 输出。');
        return;
      }

      // 首次进入编辑态时一次性读取两侧的持久草稿：
      // 玩家输入只保留可编辑正文；上一轮 AI 追加段若已存在则回填，后续标签切换完全由 ChatInput 本地保留。
      if (regenerateDraftMode === null) {
        const previousInput = getLastRegenerateUserInput();
        if (!previousInput) {
          showError('当前没有可修改并重新生成的上一轮玩家输入。');
          return;
        }
        const previousAssistantAppend = getLastRegenerateAssistantAppendText() || '';
        inputPrefillSequenceRef.current += 1;
        setInputPrefill(null);
        setRegenerateDraftPrefill({
          key: `regenerate-editor-${inputPrefillSequenceRef.current}`,
          drafts: {
            'user-input': previousInput,
            'assistant-append': previousAssistantAppend,
          },
        });
      }

      setRegenerateDraftMode(mode);
      setIsCommandQueueOpen(false);
    },
    [historyMutationPending, isLoading, regenerateDraftMode, showError],
  );

  const handlePrepareRegenerateInputEdit = useCallback(
    () => handlePrepareRegenerateDraftMode('user-input'),
    [handlePrepareRegenerateDraftMode],
  );

  const handleCancelRegenerateInputEdit = useCallback(() => {
    setRegenerateDraftMode(null);
    setRegenerateDraftPrefill(null);
    setInputPrefill(null);
  }, []);

  const handleSafeRegenerate = useCallback(
    async (draft?: RegenerateDraftSubmission): Promise<boolean | void> => {
      if (historyMutationPending) {
        showError('历史分叉或聊天改名仍在同步中，暂时不能重新生成。');
        return false;
      }

      const request = draft
        ? {
            replacementUserInput: draft.replacementUserInput,
            previousAssistantAppendText: draft.previousAssistantAppendText,
          }
        : {};
      const success = await handleRegenerateLastAssistant(request);
      if (success === true) {
        refreshRecentInputHistory();
        setRegenerateDraftMode(null);
        setRegenerateDraftPrefill(null);
        setInputPrefill(null);

        if (currentPage === 'opening') {
          const lastContent = getLastMessageContent();
          if (lastContent) {
            setCurrentMaintext(lastContent);
            setCurrentOptions(parseOptions(lastContent));
            setCurrentPage('game');
          }
        }
      }
      return success;
    },
    [
      currentPage,
      handleRegenerateLastAssistant,
      historyMutationPending,
      refreshRecentInputHistory,
      setCurrentMaintext,
      setCurrentOptions,
      setCurrentPage,
      showError,
    ],
  );

  const handleSafeAutoAdvance = useCallback(
    async (message: string) => {
      if (historyMutationPending) {
        const error = new Error('历史分叉或聊天改名仍在同步中，暂时不能推进新回合。');
        showError(error.message);
        throw error;
      }
      return handleAutoAdvanceTurn(message);
    },
    [handleAutoAdvanceTurn, historyMutationPending, showError],
  );

  const automationRuntimeRef = useRef<WuxiaAutomationRuntimeState>({
    page: currentPage === 'opening' ? 'game' : currentPage,
    busy: isLoading || historyMutationPending,
    maintext: currentMaintext,
    options: currentOptions,
    latestDebugRound,
    variableChanges,
    turnTimeoutMs: WUXIA_TURN_TIMEOUT_MS.EXTENDED,
  });
  automationRuntimeRef.current = {
    page: currentPage === 'opening' ? 'game' : currentPage,
    busy: isLoading || historyMutationPending,
    maintext: currentMaintext,
    options: currentOptions,
    latestDebugRound,
    variableChanges,
    turnTimeoutMs: WUXIA_TURN_TIMEOUT_MS.EXTENDED,
  };

  const automationPlayerTurnRef = useRef(handlePlayerSend);
  automationPlayerTurnRef.current = handlePlayerSend;
  const automationIdentityRef = useRef<{ instanceId: string; globalName: string } | null>(null);

  useEffect(() => {
    const controller = createWuxiaAutomation({
      getRuntimeState: () => {
        const runtime = automationRuntimeRef.current;
        const persistedDebugRound = readLatestDebugRoundSnapshot();
        const latestDebugRound =
          persistedDebugRound &&
          (!runtime.latestDebugRound || persistedDebugRound.updatedAt > runtime.latestDebugRound.updatedAt)
            ? persistedDebugRound
            : runtime.latestDebugRound;
        return { ...runtime, latestDebugRound };
      },
      runPlayerTurn: input => automationPlayerTurnRef.current(input),
    });
    const instanceId = createRequestId('frontend');
    const globalName = createAutomationGlobalName(instanceId);
    const identity = { instanceId, globalName };
    const announceReady = () =>
      eventEmit(WUXIA_GLOBAL_EVENTS.READY, {
        version: WUXIA_AUTOMATION_API_VERSION,
        instanceId,
        globalName,
      });

    window.WuxiaAutomation = controller.api;
    document.documentElement.dataset.wuxiaAutomationVersion = String(WUXIA_AUTOMATION_API_VERSION);
    document.documentElement.dataset.wuxiaAutomationInstance = instanceId;
    initializeGlobal(globalName, controller.api);
    automationIdentityRef.current = identity;
    recordIframeLifecycleEvent('wuxia-frontend', 'automation-instance-ready', {
      instanceId,
      globalName,
    });
    const discoveryListener = eventOn(WUXIA_GLOBAL_EVENTS.DISCOVER, () => {
      void announceReady();
    });
    void announceReady();

    return () => {
      recordIframeLifecycleEvent('wuxia-frontend', 'automation-instance-disposed', {
        instanceId,
        globalName,
        snapshotBusy: controller.api.getSnapshot().busy,
      });
      discoveryListener.stop();
      controller.dispose();
      if (automationIdentityRef.current === identity) {
        automationIdentityRef.current = null;
      }
      if (window.WuxiaAutomation === controller.api) {
        delete window.WuxiaAutomation;
      }
      delete document.documentElement.dataset.wuxiaAutomationVersion;
      delete document.documentElement.dataset.wuxiaAutomationInstance;
      void eventEmit(WUXIA_GLOBAL_EVENTS.DISPOSED, {
        version: WUXIA_AUTOMATION_API_VERSION,
        instanceId,
        globalName,
      });
    };
  }, []);

  useEffect(() => {
    const identity = automationIdentityRef.current;
    if (!identity) return;
    void eventEmit(WUXIA_GLOBAL_EVENTS.STATE_CHANGED, {
      version: WUXIA_AUTOMATION_API_VERSION,
      ...identity,
      page: currentPage === 'opening' ? 'game' : currentPage,
      busy: isLoading || historyMutationPending,
    }).catch(error => {
      gameLogger.warn('[automation] 广播运行状态变化失败:', error);
    });
  }, [currentPage, historyMutationPending, isLoading]);

  const handleMapNavClick = useCallback(() => {
    setMapDraftDestination(null);
    handleNavClick(ActivePanel.MAP);
  }, [handleNavClick]);

  const handleModalClose = useCallback(() => {
    if (activePanel === ActivePanel.MAP && mapDraftDestination) {
      const origin = getUserCurrentLocation() || gameState.currentLocation || '未知位置';
      setTravelCommand(mapDraftDestination, origin);
    }

    setMapDraftDestination(null);
    closeModal();
  }, [activePanel, closeModal, gameState.currentLocation, mapDraftDestination, setTravelCommand]);

  // 事件页点击地点徽章：直接设置地图移动指令并关闭面板，让玩家看到待发送指令
  const handleEventTravelTo = useCallback(
    (destination: string) => {
      const origin = getUserCurrentLocation() || gameState.currentLocation || '未知位置';
      setTravelCommand(destination, origin);
      closeModal();
    },
    [closeModal, gameState.currentLocation, setTravelCommand],
  );

  // 应用正则替换到主文本
  const processedMaintext = useMemo(() => {
    if (!currentMaintext || activeRegexRules.length === 0) {
      return currentMaintext;
    }
    return applyRegexRules(currentMaintext, activeRegexRules);
  }, [activeRegexRules, currentMaintext]);
  const hasCustomBackground = Boolean(displaySettings.backgroundImage);
  const shouldReplaceBaseBackground = displaySettings.uiTheme !== 'ink-wash' && hasCustomBackground;
  const shouldStackCustomBackground = displaySettings.uiTheme === 'ink-wash' && hasCustomBackground;
  const stackedBackgroundStyle =
    shouldStackCustomBackground && displaySettings.backgroundImage
      ? {
          backgroundImage: `url(${displaySettings.backgroundImage})`,
          opacity: displaySettings.backgroundOpacity,
          ...(displaySettings.backgroundBlur > 0 ? { filter: `blur(${displaySettings.backgroundBlur}px)` } : {}),
        }
      : undefined;
  const backgroundOverlayStyle =
    displaySettings.uiTheme === 'ink-wash'
      ? shouldStackCustomBackground
        ? {
            background: `linear-gradient(
              to bottom,
              ${displaySettings.backgroundColor}3d 0%,
              ${displaySettings.backgroundColor}12 22%,
              transparent 46%,
              transparent 78%,
              ${displaySettings.backgroundColor}14 92%,
              ${displaySettings.backgroundColor}33 100%
            )`,
          }
        : {
            background: `linear-gradient(
              to bottom,
              ${displaySettings.backgroundColor}80 0%,
              ${displaySettings.backgroundColor}2b 28%,
              transparent 52%,
              transparent 72%,
              ${displaySettings.backgroundColor}2e 90%,
              ${displaySettings.backgroundColor}73 100%
            )`,
          }
      : {
          background: `linear-gradient(
            to bottom,
            ${displaySettings.backgroundColor}99 0%,
            ${displaySettings.backgroundColor}33 28%,
            transparent 52%,
            transparent 72%,
            ${displaySettings.backgroundColor}33 90%,
            ${displaySettings.backgroundColor}99 100%
          )`,
        };

  // 续写江湖处理
  const handleContinue = useCallback(async () => {
    await loadMartialArtsDatabase();
    gameLogger.log('');
    gameLogger.log('续写江湖 - 加载存档');
    clearVariableChanges();

    const savedData = readGameDataPure();
    gameLogger.log('readGameDataPure 返回:', savedData ? '有数据' : 'null');
    if (savedData) {
      setGameState(prev => ({ ...prev, ...savedData }));
    }
    scheduleGameDataCompletion('continue-existing-save', { fullScan: true });

    const lastContent = getLastMessageContent();
    gameLogger.log('getLastMessageContent 返回长度:', lastContent.length);
    if (lastContent) {
      setCurrentMaintext(lastContent);
      setCurrentOptions(parseOptions(lastContent));
      gameLogger.log('🔧 调试模式：直接显示完整消息内容');
    }

    setCurrentPage('game');
    gameLogger.log('✅ 加载完成，进入游戏');
  }, [clearVariableChanges, setGameState, setCurrentMaintext, setCurrentOptions, setCurrentPage]);

  // 新游戏设置提交处理
  const handleSetupSubmit = useCallback(
    async (formData: NewGameFormData) => {
      setIsLoading(true);
      showLoading('正在初始化角色...');

      try {
        const result = await initializeNewGameSession(formData);
        await loadMartialArtsDatabase();

        if (result.success && result.content) {
          setOpeningWelcomeLine(result.content);

          dismissToast();

          gameLogger.log('📖 从变量表重新读取游戏状态...');
          const savedData = readGameDataPure();
          gameLogger.log('readGameDataPure 返回:', savedData ? '有数据' : 'null');
          if (savedData) {
            gameLogger.log('变量表中的 stats:', savedData.stats);
            setGameState(prev => ({ ...prev, ...savedData }));
          } else {
            gameLogger.warn('⚠️ 变量表读取失败，使用表单数据');
            setGameState(prev => ({
              ...prev,
              currentLocation: formData.locationInfo.location,
              worldTime: {
                year: formData.locationInfo.year,
                month: formData.locationInfo.month,
                day: formData.locationInfo.day,
                hour: formData.locationInfo.hour ?? 11,
                minute: 0,
              },
              stats: {
                ...prev.stats,
                name: formData.name,
                gender: formData.gender,
                avatarRef: formData.avatarRef,
                appearance: formData.appearance,
                birthYear: formData.locationInfo.year - formData.age,
                location: formData.locationInfo.location,
                identities: { [formData.origin]: '初入江湖的新人' },
                initialAttributes: formData.initialAttributes,
                realm: '三流圆满',
                cultivation: 200,
                attributes: {
                  hp: 1000,
                  mp: 800,
                  臂力: formData.initialAttributes.臂力 * 10,
                  根骨: formData.initialAttributes.根骨 * 10,
                  机敏: formData.initialAttributes.机敏 * 10,
                  悟性: formData.initialAttributes.悟性 * 10,
                  洞察: formData.initialAttributes.洞察 * 10,
                },
                biography: formData.origin,
              },
            }));
          }
          scheduleGameDataCompletion('new-game-setup-submit', { fullScan: true });

          setSavedGameExists(true);
          setCurrentMaintext('');
          setCurrentOptions([]);
          clearVariableChanges();
          gameLogger.log('✅ 欢迎语已设置到开局输入界面');
          gameLogger.log('欢迎语:', result.content);

          setCurrentPage('opening');
        } else {
          gameLogger.error('创建开局失败:', result.error);
          showError(`初始化失败：${result.error || '创建开局楼层时出错'}，请重试`);
        }
      } catch (error) {
        gameLogger.error('创建开局出错:', error);
        const errorMessage = error instanceof Error ? error.message : String(error);
        showError(`生成失败：${errorMessage}`);
      } finally {
        setIsLoading(false);
      }
    },
    [
      clearVariableChanges,
      setIsLoading,
      showLoading,
      showError,
      dismissToast,
      setGameState,
      setCurrentMaintext,
      setCurrentOptions,
      setSavedGameExists,
      setCurrentPage,
    ],
  );

  const handleOpeningSend = useCallback(
    async (message: string) => {
      if (historyMutationPending) {
        const error = new Error('聊天改名或历史分叉仍在处理中，暂时不能开始新行动。');
        showError(error.message);
        throw error;
      }
      await handleSendMessage(message, { rawPlayerInput: message.trim() });
      refreshRecentInputHistory();

      const lastContent = getLastMessageContent();
      if (lastContent) {
        setCurrentMaintext(lastContent);
        setCurrentOptions(parseOptions(lastContent));
        setCurrentPage('game');
      }
    },
    [
      handleSendMessage,
      historyMutationPending,
      refreshRecentInputHistory,
      setCurrentMaintext,
      setCurrentOptions,
      setCurrentPage,
      showError,
    ],
  );

  const handleGenerateFactionTaskOptions = useCallback(
    async (sectName: string) => {
      const res = await generateFactionTaskOptions({
        sectName,
        applicantName: gameState.stats.name,
        realm: gameState.stats.realm,
        settings: displaySettings.summarySettings,
      });
      if (!res.success) {
        showError(res.error || '查看差事失败');
        return;
      }
      if (res.commandText) {
        addFactionTaskCommand(res.commandText, { factionName: sectName, taskAction: 'browse' });
      }
      refreshGameStateFromVariables();
      if (typeof toastr !== 'undefined' && toastr.success) {
        toastr.success(`已生成 ${Object.keys(res.tasks || {}).length} 项可选差事`);
      }
    },
    [
      addFactionTaskCommand,
      displaySettings.summarySettings,
      gameState.stats.name,
      gameState.stats.realm,
      refreshGameStateFromVariables,
      showError,
    ],
  );

  const handleAcceptFactionTask = useCallback(
    async (sectName: string, taskName: string) => {
      const res = await acceptFactionTaskOption(sectName, taskName);
      if (!res.success) {
        showError(res.error || '接取差事失败');
        return;
      }
      if (res.commandText) {
        addFactionTaskCommand(res.commandText, {
          factionName: sectName,
          taskName,
          taskAction: 'accept',
        });
      }
      refreshGameStateFromVariables();
      if (typeof toastr !== 'undefined' && toastr.success) {
        toastr.success(`已接取差事《${taskName}》`);
      }
    },
    [addFactionTaskCommand, refreshGameStateFromVariables, showError],
  );

  const handleClaimFactionTask = useCallback(
    async (taskName: string, task: FactionTask) => {
      const res = await claimFactionTaskReward(taskName, task);
      if (!res.success) {
        showError(res.error || '领取差事奖励失败');
        return;
      }
      if (typeof toastr !== 'undefined' && toastr.success) {
        toastr.success(
          `交付差事《${taskName}》成功！获得贡献+${res.earnedContribution || 0}，修为+${res.earnedCultivation || 0}`,
        );
      }
      refreshGameStateFromVariables();
    },
    [refreshGameStateFromVariables, showError],
  );

  const getModalTitle = (panel: ActivePanel) => {
    switch (panel) {
      case ActivePanel.CHARACTER:
        return '侠客状态';
      case ActivePanel.MARTIAL_ARTS:
        return '武学秘籍';
      case ActivePanel.FACTION:
        return '江湖势力';
      case ActivePanel.EVENTS:
        return '江湖轶事';
      case ActivePanel.INVENTORY:
        return '行囊包裹';
      case ActivePanel.MAP:
        return '九州舆图';
      case ActivePanel.SOCIAL:
        return '江湖侠缘';
      case ActivePanel.SETTINGS:
        return '界面设置';
      case ActivePanel.SAVE_LOAD:
        return '存档与分叉';
      default:
        return '';
    }
  };

  const renderModalContent = () => {
    switch (activePanel) {
      case ActivePanel.CHARACTER:
        return (
          <CharacterPanel
            stats={gameState.stats}
            worldTime={gameState.worldTime}
            isBusy={isLoading || historyMutationPending || isMeridianUpgradePending}
            onBreakthrough={handleCharacterBreakthrough}
            onUpgradeMeridian={handleMeridianUpgrade}
            onAvatarUpdated={() => setPlayerAvatarVersion(version => version + 1)}
          />
        );
      case ActivePanel.MARTIAL_ARTS:
        return (
          <MartialArtsPanel
            martialArts={gameState.stats.martialArts}
            cultivation={gameState.stats.cultivation}
            comprehension={gameState.stats.initialAttributes?.悟性 ?? 10}
            traits={gameState.stats.traits}
            onUpgrade={handleMartialArtUpgradeResult}
          />
        );
      case ActivePanel.FACTION:
        return (
          <FactionPanel
            stats={gameState.stats}
            currentLocation={gameState.currentLocation}
            tasks={gameState.tasks}
            availableTasksByFaction={gameState.availableFactionTasks}
            onSendMessage={handlePlayerSend}
            onClaimTask={handleClaimFactionTask}
            onGenerateTaskOptions={handleGenerateFactionTaskOptions}
            onAcceptTask={handleAcceptFactionTask}
            onNavigateLocation={handleEventTravelTo}
            onClose={closeModal}
            isBusy={isLoading || historyMutationPending}
          />
        );
      case ActivePanel.EVENTS:
        return (
          <EventsPanel
            events={gameState.events}
            chronicle={gameState.chronicle}
            gameTime={gameState.gameTime}
            currentLocation={gameState.currentLocation}
            onTravelTo={handleEventTravelTo}
          />
        );
      case ActivePanel.MAP:
        return (
          <MapPanel
            currentLocation={gameState.currentLocation}
            plannedLocations={mapPreviewLocations}
            onDestinationSelect={setMapDraftDestination}
          />
        );
      case ActivePanel.INVENTORY:
        return (
          <InventoryPanel
            items={gameState.inventory}
            baseAttributes={gameState.stats.baseAttributes}
            attributes={gameState.stats.attributes}
            statusEffects={gameState.statusEffects}
            initialAttributes={gameState.stats.initialAttributes}
            traits={gameState.stats.traits}
            knownMartialArts={gameState.stats.martialArts}
            onItemAction={handleInventoryItemAction}
          />
        );
      case ActivePanel.SOCIAL:
        return <SocialPanel npcs={gameState.social} />;
      case ActivePanel.SETTINGS:
        return (
          <SettingsPanel
            currentPresetName={currentPresetName}
            settings={displaySettings}
            onSettingsChange={handleSettingsChange}
            variableEditorCapability={variableEditorCapability}
            latestDebugRound={latestDebugRound}
            onClearDebugLogs={clearDebugLogs}
            onAutoAdvanceTurn={handleSafeAutoAdvance}
            isGenerating={isLoading || historyMutationPending}
          />
        );
      case ActivePanel.SAVE_LOAD:
        return (
          <SaveLoadPanel gameState={gameState} onClose={closeModal} isBusy={isLoading || historyMutationPending} />
        );
      default:
        return null;
    }
  };

  // 根据页面状态渲染不同内容
  const historyRestoreBanner = historyRestoreMessage ? (
    <div
      className={`history-restore-notice ${historyCheckoutJournal?.failure || (historyCheckoutJournal && isHistoryCheckoutJournalExpired(historyCheckoutJournal)) ? 'failed' : ''}`}
      role="status"
      aria-live="polite"
      data-wuxia-automation="history-restore-notice"
    >
      <span>{historyRestoreMessage}</span>
      <button type="button" onClick={() => setActivePanel(ActivePanel.SAVE_LOAD)}>
        打开存档恢复
      </button>
    </div>
  ) : null;
  const eventNotificationLayer = shouldDeferSetupEventNotifications(currentPage, isLoading) ? null : (
    <EventNotificationStack notifications={eventNotifications} onDismiss={dismissEventNotification} />
  );

  if (currentPage === 'booting') {
    return (
      <>
        {eventNotificationLayer}
        {summaryProgressIndicator}
        <div className="booting-screen" aria-label="正在载入"></div>
      </>
    );
  }

  if (currentPage === 'start') {
    return (
      <>
        {eventNotificationLayer}
        {summaryProgressIndicator}
        <StartScreen onStart={handleStart} />
      </>
    );
  }

  if (currentPage === 'splash') {
    return (
      <>
        {eventNotificationLayer}
        {summaryProgressIndicator}
        <SplashScreen
          hasSavedGame={savedGameExists}
          onNewGame={handleNewGame}
          onContinue={handleContinue}
          onOpenSettings={() => setActivePanel(ActivePanel.SETTINGS)}
        />
        <Modal
          isOpen={activePanel !== ActivePanel.NONE}
          onClose={handleModalClose}
          title={getModalTitle(activePanel)}
          type={activePanel}
        >
          {renderModalContent()}
        </Modal>
      </>
    );
  }

  if (currentPage === 'setup') {
    return (
      <>
        {eventNotificationLayer}
        {summaryProgressIndicator}
        <StatusToast state={toastState} onDismiss={dismissToast} autoHideDelay={8000} />
        <NewGameSetup
          onSubmit={handleSetupSubmit}
          onBack={handleSetupBack}
          isLoading={isLoading}
          onOpenSettings={() => setActivePanel(ActivePanel.SETTINGS)}
        />
        <Modal
          isOpen={activePanel !== ActivePanel.NONE}
          onClose={handleModalClose}
          title={getModalTitle(activePanel)}
          type={activePanel}
        >
          {renderModalContent()}
        </Modal>
      </>
    );
  }

  if (currentPage === 'opening') {
    return (
      <>
        {eventNotificationLayer}
        {summaryProgressIndicator}
        <StatusToast state={toastState} onDismiss={dismissToast} autoHideDelay={8000} />
        <OpeningScreen
          welcomeLine={openingWelcomeLine}
          playerName={gameState.stats.name}
          location={gameState.currentLocation}
          isLoading={isLoading || historyMutationPending}
          onSend={handleOpeningSend}
          onRegenerate={handleSafeRegenerate}
          onEditRegenerateInput={handlePrepareRegenerateInputEdit}
          onRegenerateDraftModeChange={handlePrepareRegenerateDraftMode}
          onCancelRegenerateDraft={handleCancelRegenerateInputEdit}
          canRegenerate={canRegenerate && !historyMutationPending}
          isRegenerating={isLoading}
          restoreNotice={historyRestoreBanner}
          regenerateDraftMode={regenerateDraftMode}
          regenerateDraftPrefill={regenerateDraftPrefill}
          onOpenSettings={() => setActivePanel(ActivePanel.SETTINGS)}
        />
        <Modal
          isOpen={activePanel !== ActivePanel.NONE}
          onClose={handleModalClose}
          title={getModalTitle(activePanel)}
          type={activePanel}
        >
          {renderModalContent()}
        </Modal>
      </>
    );
  }

  // 主游戏界面
  return (
    <>
      {eventNotificationLayer}
      {summaryProgressIndicator}
      <div className={`app-container ${shouldStackCustomBackground ? 'has-custom-bg' : ''}`}>
        <StatusToast state={toastState} onDismiss={dismissToast} autoHideDelay={8000} />

        {/* Background Ambience Layer */}
        <div className="bg-layer">
          <div
            className="bg-img"
            style={
              shouldReplaceBaseBackground && displaySettings.backgroundImage
                ? {
                    backgroundImage: `url(${displaySettings.backgroundImage})`,
                    opacity: displaySettings.backgroundOpacity,
                    ...(displaySettings.backgroundBlur > 0
                      ? { filter: `blur(${displaySettings.backgroundBlur}px)` }
                      : {}),
                  }
                : undefined
            }
          ></div>
          {shouldStackCustomBackground && displaySettings.backgroundImage && (
            <div className="bg-custom-img is-stacked" style={stackedBackgroundStyle}></div>
          )}
          <div className="bg-gradient-vert" style={backgroundOverlayStyle}></div>
          <div className="bg-radial"></div>
        </div>

        <div className="max-w-1920">
          {/* 移动端菜单按钮 */}
          <button
            className={`nav-menu-toggle ${isSidebarOpen ? 'active' : ''}`}
            onClick={toggleSidebar}
            aria-label="切换菜单"
          >
            <div className="menu-icon">
              <span></span>
              <span></span>
              <span></span>
            </div>
          </button>

          {/* 移动端侧边栏遮罩层 */}
          <div className={`nav-sidebar-overlay ${isSidebarOpen ? 'active' : ''}`} onClick={closeSidebar} />

          {/* Navigation Sidebar */}
          <nav className={`nav-sidebar ${isSidebarOpen ? 'open' : ''}`}>
            <div className="logo-box">
              <img className="logo-mark" src={brandXiakeSealUrl} alt="" aria-hidden="true" />
            </div>

            <NavButton
              icon={<Icons.Character />}
              label="状态"
              isActive={activePanel === ActivePanel.CHARACTER}
              onClick={() => handleNavClick(ActivePanel.CHARACTER)}
            />
            <NavButton
              icon={<Icons.Manual />}
              label="功法"
              isActive={activePanel === ActivePanel.MARTIAL_ARTS}
              onClick={() => handleNavClick(ActivePanel.MARTIAL_ARTS)}
            />
            <NavButton
              icon={<Icons.Faction />}
              label="势力"
              isActive={activePanel === ActivePanel.FACTION}
              onClick={() => handleNavClick(ActivePanel.FACTION)}
            />
            <NavButton
              icon={<Icons.Inventory />}
              label="行囊"
              isActive={activePanel === ActivePanel.INVENTORY}
              onClick={() => handleNavClick(ActivePanel.INVENTORY)}
            />
            <NavButton
              icon={<Icons.Quest />}
              label="事件"
              isActive={activePanel === ActivePanel.EVENTS}
              onClick={() => handleNavClick(ActivePanel.EVENTS)}
            />
            <NavButton
              icon={<Icons.Map />}
              label="地图"
              isActive={activePanel === ActivePanel.MAP}
              onClick={handleMapNavClick}
            />
            <NavButton
              icon={<Icons.Social />}
              label="侠缘"
              isActive={activePanel === ActivePanel.SOCIAL}
              onClick={() => handleNavClick(ActivePanel.SOCIAL)}
            />
            <NavButton
              icon={<Icons.Settings />}
              label="设置"
              automationId="open-settings"
              isActive={activePanel === ActivePanel.SETTINGS}
              onClick={() => handleNavClick(ActivePanel.SETTINGS)}
            />
            <NavButton
              className="mobile-header-utility"
              icon={<Icons.Variables />}
              label="存档"
              isActive={activePanel === ActivePanel.SAVE_LOAD}
              onClick={() => handleNavClick(ActivePanel.SAVE_LOAD)}
            />
            <FullscreenButton className="mobile-header-utility mobile-nav-fullscreen" showLabel />
          </nav>

          {/* Main Content */}
          <main className="main-column">
            <header className="game-header">
              <div className="location-group">
                <div className="loc-value">
                  <Icons.Compass className="loc-icon" />
                  <span className="loc-name" title={gameState.currentLocation}>
                    {gameState.currentLocation}
                  </span>
                </div>
                <div className="time-value" title={gameState.gameTime} aria-label={gameState.gameTime}>
                  <span className="time-value-full">{gameState.gameTime}</span>
                  <span className="time-value-compact" aria-hidden="true">
                    {getMobileGameTime(gameState.gameTime)}
                  </span>
                </div>
              </div>

              <div className="header-right">
                <button
                  type="button"
                  className={`header-action-btn mobile-turn-edit-btn ${canEditLatestReply ? '' : 'is-unavailable'}`}
                  onClick={handleOpenLatestReplyEditor}
                  title={canEditLatestReply ? '编辑当前显示回合的 User 输入与 AI 输出' : '当前回复暂不可编辑，点击查看原因'}
                  aria-label="编辑当前聊天回合"
                  data-wuxia-automation="open-latest-reply-editor-mobile"
                  data-wuxia-editable={canEditLatestReply ? 'true' : 'false'}
                >
                  <FilePenLine size={16} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className={`header-action-btn ${activePanel === ActivePanel.SAVE_LOAD ? 'active' : ''}`}
                  onClick={() => setActivePanel(ActivePanel.SAVE_LOAD)}
                  title="存档与分叉"
                  aria-label="存档与分叉"
                  data-wuxia-automation="open-history-panel"
                >
                  <Icons.Variables size={14} />
                </button>
                <FullscreenButton className="header-fullscreen-btn header-fullscreen-btn-small" />

                <div className="status-bars-container">
                  <div className="bar-group">
                    <span className="bar-label">血</span>
                    <div className="bar-bg">
                      <div
                        className="bar-fill-hp"
                        style={{
                          width: `${Math.min(100, ((gameState.stats.attributes.hpCurrent ?? gameState.stats.attributes.hp) / Math.max(1, gameState.stats.attributes.hp)) * 100)}%`,
                        }}
                      ></div>
                    </div>
                  </div>
                  <div className="bar-group">
                    <span className="bar-label">气</span>
                    <div className="bar-bg">
                      <div
                        className="bar-fill-mp"
                        style={{
                          width: `${Math.min(100, ((gameState.stats.attributes.mpCurrent ?? gameState.stats.attributes.mp) / Math.max(1, gameState.stats.attributes.mp)) * 100)}%`,
                        }}
                      ></div>
                    </div>
                  </div>
                </div>

                <div className="player-info">
                  <div className="player-name">{gameState.stats.name}</div>
                  <div className="player-realm">{gameState.stats.realm}</div>
                </div>

                {playerAvatarSource.src ? (
                  <button
                    type="button"
                    className="avatar-small avatar-small--button"
                    onClick={() => setIsPlayerAvatarPreviewOpen(true)}
                    aria-label={`查看${gameState.stats.name}头像`}
                  >
                    <div className="avatar-glow"></div>
                    <AvatarImage
                      src={playerAvatarSource.src}
                      alt={`${gameState.stats.name}头像`}
                      objectPosition={playerAvatarSource.objectPosition}
                      rasterMode="square"
                    />
                  </button>
                ) : (
                  <div className="avatar-small">
                    <div className="avatar-glow"></div>
                    <span>{playerAvatarSource.fallbackInitial}</span>
                  </div>
                )}
              </div>
            </header>

            <EventTracker
              events={gameState.events}
              completedEvents={getVisibleCompletedEvents(recentlyCompletedEvents, displayedTurnSnapshot?.assistant.messageId)}
              currentLocation={gameState.currentLocation}
              onTravelTo={handleEventTravelTo}
              onOpenAll={() => setActivePanel(ActivePanel.EVENTS)}
            />

            {/* 游戏主体内容区域 */}
            <section className="game-content-wrapper">
              <div className="story-stage">
                <GameContent
                  maintext={isLoading && streamingPreviewText ? streamingPreviewText : processedMaintext}
                  options={isLoading && streamingPreviewText ? [] : currentOptions}
                  onSelectOption={handlePlayerSend}
                  optionsDisabled={isLoading || historyMutationPending}
                  settings={displaySettings}
                  scrollCommitKey={assistantDisplayCommitKey}
                  onEditLatestReply={handleOpenLatestReplyEditor}
                  canEditLatestReply={canEditLatestReply}
                />
              </div>
            </section>

            <div ref={bottomActionDockRef} className="bottom-action-dock">
              <div className="variable-change-dock">
                <VariableChangeBar summary={variableChanges || null} />
              </div>

              {historyRestoreBanner}
              {/* 底部聊天输入区域 */}
              <ChatInput
              onSend={handlePlayerSend}
              prefill={
                inputPrefill ??
                (historyInputDraft
                  ? {
                      key: historyInputDraft.transactionId,
                      message: historyInputDraft.message,
                    }
                  : null)
              }
              onMessageChange={handleHistoryDraftChange}
              extraActions={
                <div className="chat-extra-actions">
                  <div className="command-queue-anchor">
                    <CommandQueueButton commands={commands} onClick={() => setIsCommandQueueOpen(open => !open)} />
                    {isCommandQueueOpen && (
                      <CommandQueuePopover
                        commands={commands}
                        cancellingCommandIds={cancellingCommandIds}
                        recentHistory={recentInputHistory}
                        onCancel={cancelCommand}
                        onHistorySelect={handleInputHistorySelect}
                        onClose={() => setIsCommandQueueOpen(false)}
                      />
                    )}
                  </div>
                </div>
              }
              onRegenerate={handleSafeRegenerate}
              onEditRegenerateInput={handlePrepareRegenerateInputEdit}
              onRegenerateDraftModeChange={handlePrepareRegenerateDraftMode}
              onCancelRegenerateDraft={handleCancelRegenerateInputEdit}
              canRegenerate={canRegenerate && !historyMutationPending}
              isRegenerating={isLoading}
              regenerateDraftMode={regenerateDraftMode}
              regenerateDraftPrefill={regenerateDraftPrefill}
              disabled={isLoading || historyMutationPending}
              placeholder={
                regenerateDraftMode === 'user-input'
                  ? '修改上一轮输入后，点击右侧重新生成...'
                  : regenerateDraftMode === 'assistant-append'
                    ? '输入要追加到上一轮 AI 输出的信息...'
                    : '书写你的江湖故事...'
              }
            />
            </div>
          </main>
        </div>

        {/* Modals */}
        <Modal
          isOpen={activePanel !== ActivePanel.NONE}
          onClose={handleModalClose}
          title={getModalTitle(activePanel)}
          type={activePanel}
        >
          {renderModalContent()}
        </Modal>
        <AvatarPreviewModal
          isOpen={isPlayerAvatarPreviewOpen}
          onClose={() => setIsPlayerAvatarPreviewOpen(false)}
          title={`${gameState.stats.name}头像`}
          subtitle={playerAvatarSource.label}
          src={playerAvatarSource.src}
          type={ActivePanel.CHARACTER}
          objectPosition={playerAvatarSource.objectPosition}
        />
        <TurnLayerEditorModal
          isOpen={isLatestReplyEditorOpen}
          snapshot={displayedTurnSnapshot}
          onClose={() => {
            setIsLatestReplyEditorOpen(false);
          }}
          onNavigate={handleNavigateStoryLayer}
          onSave={handleSaveLatestReply}
        />
      </div>
    </>
  );
};

const NavButton = ({
  icon,
  label,
  automationId,
  className,
  isActive,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  automationId?: string;
  className?: string;
  isActive: boolean;
  onClick: () => void;
}) => (
  <button
    onClick={onClick}
    className={`nav-btn ${isActive ? 'active' : ''} ${className || ''}`}
    data-wuxia-automation={automationId}
  >
    {isActive && <div className="nav-btn-indicator"></div>}
    <div className="nav-icon-wrapper">{icon}</div>
    <span className="nav-label">{label}</span>
  </button>
);

export default App;
