import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { normalizeLocationPath } from '../../shared/locationPath.js';
import locationTable from '../武侠地点表.yaml';
import AvatarImage from './AvatarImage';
import FullscreenButton from './FullscreenButton';
import { Icons } from './Icons';
import type {
  CharacterBuild,
  CharacterTrait,
  InitialAttributes,
  OriginCategory,
  RealmLevel,
  SetupStep,
} from '../types';
import { ATTRIBUTE_DESCRIPTIONS, ATTRIBUTE_NAMES, getTraitType } from '../types';
import {
  calculateAttributeCost,
  CHARACTER_TRAITS,
  DEFAULT_ATTRIBUTES,
  getRandomAppearance,
  getOriginRealmAndCultivation,
  getTriggeredTraitsByAttribute,
  MAX_ATTRIBUTE_VALUE,
  INITIAL_ATTRIBUTE_SCALE_VERSION,
  MIN_ATTRIBUTE_VALUE,
  ORIGIN_OPTIONS,
  REALM_CULTIVATION_MAP,
  REALM_LEVELS,
  STORY_EVENTS,
  TALENT_TIERS,
  checkMartialArtTraitRestriction,
  type EventLocation,
  type NewGameFormData,
} from '../utils/gameInitializer';
import {
  rollDivinationBoard,
  DIVINATION_BOARD_SIZE,
  MAX_EQUIPPED_TRAITS,
  REROLL_POINT_COST,
} from '../utils/traitsGacha';
import {
  getAvatarFromRef,
  getAvatarsByGender,
  getDefaultAvatarRefForGender,
  toCustomAvatarRef,
  toPresetAvatarRef,
  type AvatarGender,
} from '../utils/avatarCatalog';
import {
  createAvatarEntityKey,
  imageFileToDataUrl,
  readAvatarSelection,
  resolveAvatarSource,
  saveAvatarSelection,
  saveCustomAvatar,
} from '../utils/avatarStorage';
import {
  getAllMartialArtNames,
  getMartialArtData,
  isDatabaseLoaded,
  loadMartialArtsDatabase,
  type MartialArtData,
  type MartialArtsRank,
} from '../utils/martialArtsDatabase';
import { gameLogger } from '../utils/logger';

/**
 * 从境界字符串中提取大境界名，用于派生 CSS 类名 realm-<大境界>。
 * 兼容 OLD 格式（"三流初期" → "三流"）与裸 "不入流"（无小境界后缀，原样返回）。
 */
const realmMajor = (realm: string): string => realm.replace(/(初期|中期|后期|圆满)$/, '');
const REALM_MAJOR_OPTIONS = Array.from(new Set(REALM_LEVELS.map(realm => realmMajor(realm))));
const getRealmStageLabel = (realm: string): string => realm.replace(realmMajor(realm), '') || '本境';

// 武功品阶点数消耗（直接选择）- 统一到总点数池
const RANK_POINT_COST: Record<MartialArtsRank, number> = {
  粗浅: 2,
  传家: 4,
  上乘: 8,
  镇派: 12,
  绝世: 18,
  传说: 30,
};

type EventWorkFilter = 'all' | 'tianlong' | 'shediao' | 'shendiao';

interface EventWorkOption {
  key: EventWorkFilter;
  label: string;
  count: number;
}

type LocationTable = Record<string, Record<string, string[]>>;

interface CustomLocationSelection {
  area: string;
  region: string;
  place: string;
}

const LOCATION_TABLE = locationTable as LocationTable;
const LOCATION_AREA_OPTIONS = Object.keys(LOCATION_TABLE);

const getFirstLocationSelection = (): CustomLocationSelection => {
  const area = LOCATION_AREA_OPTIONS[0] ?? '';
  const region = area ? Object.keys(LOCATION_TABLE[area] ?? {})[0] ?? '' : '';
  const place = area && region ? LOCATION_TABLE[area]?.[region]?.[0] ?? '' : '';
  return { area, region, place };
};

const FIRST_LOCATION_SELECTION = getFirstLocationSelection();

const resolveCustomLocationSelection = (location: string): CustomLocationSelection => {
  const normalized = normalizeLocationPath(location);
  const [area = '', region = '', place = ''] = normalized ? normalized.split('/') : [];

  if (area && region && place && LOCATION_TABLE[area]?.[region]?.includes(place)) {
    return { area, region, place };
  }

  return FIRST_LOCATION_SELECTION;
};

const DEFAULT_CUSTOM_LOCATION_SELECTION = (() => {
  const preferred = resolveCustomLocationSelection('大宋/临安府/西湖');
  return preferred.area === '大宋' && preferred.region === '临安府' && preferred.place === '西湖'
    ? preferred
    : FIRST_LOCATION_SELECTION;
})();

const buildCustomLocationPath = ({ area, region, place }: CustomLocationSelection): string =>
  [area, region, place].filter(Boolean).join('/');

// 武缘寻访固定消耗：一次支付 5 点，随机显现最多 3 门候选，三择一。
const MARTIAL_ARTS_DRAW_COST = 5;
const MARTIAL_FATE_CHOICE_COUNT = 3;

const drawMartialFateCandidates = (arts: MartialArtData[]): MartialArtData[] => {
  const pool = [...arts];
  for (let index = pool.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(Math.random() * (index + 1));
    [pool[index], pool[swapIndex]] = [pool[swapIndex], pool[index]];
  }
  return pool.slice(0, Math.min(MARTIAL_FATE_CHOICE_COUNT, pool.length));
};

interface NewGameSetupProps {
  onSubmit: (formData: NewGameFormData) => void;
  onBack: () => void;
  isLoading: boolean;
  onOpenSettings?: () => void;
}

// 角色存档 localStorage key
const SAVED_BUILDS_KEY = 'wuxia_character_builds';

// 自定义天赋 localStorage key
const CUSTOM_TRAITS_KEY = 'wuxia_custom_traits';
const PLAYER_AVATAR_ENTITY_KEY = createAvatarEntityKey('player');

// 自定义天赋接口
interface CustomTrait {
  id: string;
  name: string;
  description: string;
  cost: number;
  createdAt: number;
}

/**
 * 开局设置表单组件 - 高端玻璃拟态设计
 * 新版7步流程：天资 -> 属性 -> 天赋 -> 武功 -> 出身 -> 身份 -> 确认
 */
const NewGameSetup: React.FC<NewGameSetupProps> = ({ onSubmit, onBack, isLoading, onOpenSettings }) => {
  // ============================================
  // 新版7步流程状态
  // ============================================

  // 当前步骤 (新版使用 SetupStep 类型)
  const [currentStep, setCurrentStep] = useState<SetupStep>('talent');

  // 步骤1: 天资选择
  const [selectedTalentId, setSelectedTalentId] = useState<string>('talented'); // 默认选择良才
  const [savedBuilds, setSavedBuilds] = useState<CharacterBuild[]>([]);

  // 步骤2: 属性分配 (新点数系统)
  const [attributes, setAttributes] = useState<InitialAttributes>({ ...DEFAULT_ATTRIBUTES });

  // 步骤3: 天赋选择 (以八卦天命洗炼盘为主视图)
  const [activeTraitTab, setActiveTraitTab] = useState<'divination' | 'manual' | 'custom'>('divination');
  const [boardTraits, setBoardTraits] = useState<CharacterTrait[]>(() => {
    const { newBoard } = rollDivinationBoard([], [], 0, []);
    return newBoard;
  });
  const [lockedSlotIndices, setLockedSlotIndices] = useState<number[]>([]);
  const [freeBlessingUsed, setFreeBlessingUsed] = useState(false);
  const [pityCount, setPityCount] = useState(0);
  const [isRerolling, setIsRerolling] = useState(false);
  const [selectedTraits, setSelectedTraits] = useState<string[]>([]);
  const [drawnTraits, setDrawnTraits] = useState<string[]>([]); // 标记通过抽卡/洗炼盘获得的天赋
  const [traitDrawCostUsed, setTraitDrawCostUsed] = useState(0); // 天赋洗炼消耗的点数
  const [traitSearchQuery, setTraitSearchQuery] = useState('');
  const [customTraitInput, setCustomTraitInput] = useState('');

  // 自定义天赋状态
  const [customTraits, setCustomTraits] = useState<CustomTrait[]>([]);
  const [newCustomTraitName, setNewCustomTraitName] = useState('');
  const [newCustomTraitDesc, setNewCustomTraitDesc] = useState('');
  const [newCustomTraitCost, setNewCustomTraitCost] = useState(0);
  const [showCustomTraitForm, setShowCustomTraitForm] = useState(false);

  // 基础信息状态 (后续步骤使用)
  const [name, setName] = useState('');
  const [gender, setGender] = useState<'男' | '女'>('男');
  const [selectedAvatarRef, setSelectedAvatarRef] = useState<string>(
    () => readAvatarSelection(PLAYER_AVATAR_ENTITY_KEY)?.avatarRef || getDefaultAvatarRefForGender('男'),
  );
  const [appearance, setAppearance] = useState('');
  const [age, setAge] = useState(18);
  const avatarFileInputRef = useRef<HTMLInputElement | null>(null);

  // 时间地点状态
  const [useEventLocation, setUseEventLocation] = useState(true);
  const [selectedEventId, setSelectedEventId] = useState(STORY_EVENTS[0]?.id || '');
  const [eventSearchQuery, setEventSearchQuery] = useState(''); // 事件搜索关键词
  const [eventWorkFilter, setEventWorkFilter] = useState<EventWorkFilter>('all'); // 作品分卷筛选
  const [customArea, setCustomArea] = useState(DEFAULT_CUSTOM_LOCATION_SELECTION.area);
  const [customRegion, setCustomRegion] = useState(DEFAULT_CUSTOM_LOCATION_SELECTION.region);
  const [customPlace, setCustomPlace] = useState(DEFAULT_CUSTOM_LOCATION_SELECTION.place);
  const [customYear, setCustomYear] = useState(1199);
  const [customMonth, setCustomMonth] = useState(8);
  const [customDay, setCustomDay] = useState(15);

  const customRegionOptions = useMemo(() => Object.keys(LOCATION_TABLE[customArea] ?? {}), [customArea]);
  const customPlaceOptions = useMemo(
    () => LOCATION_TABLE[customArea]?.[customRegion] ?? [],
    [customArea, customRegion],
  );
  const customLocation = useMemo(
    () => buildCustomLocationPath({ area: customArea, region: customRegion, place: customPlace }),
    [customArea, customRegion, customPlace],
  );
  const applyCustomLocationSelection = useCallback((location: string) => {
    const next = resolveCustomLocationSelection(location);
    setCustomArea(next.area);
    setCustomRegion(next.region);
    setCustomPlace(next.place);
  }, []);

  // 步骤4: 武功选择状态
  const [selectedMartialArts, setSelectedMartialArts] = useState<string[]>([]); // 已选武功名称列表
  const [drawnMartialArts, setDrawnMartialArts] = useState<string[]>([]); // 武缘获得的武功（不可取消）
  const [martialFateCandidates, setMartialFateCandidates] = useState<string[]>([]); // 已付费、等待三择一的武缘候选
  const [martialArtsDrawCostUsed, setMartialArtsDrawCostUsed] = useState(0); // 武缘寻访累计消耗
  const [martialArtsDatabase, setMartialArtsDatabase] = useState<MartialArtData[]>([]); // 功法数据库
  const [martialArtsLoading, setMartialArtsLoading] = useState(false);
  const [martialArtsFilter, setMartialArtsFilter] = useState<MartialArtsRank | 'all'>('all');
  const [martialArtsSearch, setMartialArtsSearch] = useState('');
  // 注意：武功点数已统一到总点数池，不再使用独立的 martialArtsPoints 状态

  // 步骤5: 出身选择状态
  const [selectedOrigin, setSelectedOrigin] = useState<string>(ORIGIN_OPTIONS[0]?.id || '');
  const [customOrigin, setCustomOrigin] = useState('');
  const [customRealm, setCustomRealm] = useState<RealmLevel>('三流圆满'); // 自定义出身的境界选择
  const [originCategoryFilter, setOriginCategoryFilter] = useState<OriginCategory | 'all'>('all'); // 出身类别筛选

  // 错误状态
  const [errors, setErrors] = useState<Record<string, string>>({});

  // 提示消息状态
  const [notification, setNotification] = useState<{
    type: 'success' | 'error' | 'info' | 'warning';
    message: string;
  } | null>(null);
  const notificationTimerRef = useRef<number | null>(null);
  const [eventPage, setEventPage] = useState(1);

  // 显示提示消息
  const showNotification = useCallback((type: 'success' | 'error' | 'info' | 'warning', message: string) => {
    setNotification({ type, message });
    if (notificationTimerRef.current !== null) {
      window.clearTimeout(notificationTimerRef.current);
    }
    notificationTimerRef.current = window.setTimeout(() => {
      setNotification(null);
      notificationTimerRef.current = null;
    }, 3000);
  }, []);

  useEffect(
    () => () => {
      if (notificationTimerRef.current !== null) {
        window.clearTimeout(notificationTimerRef.current);
      }
    },
    [],
  );

  const genderAvatarOptions = useMemo(() => getAvatarsByGender(gender as AvatarGender), [gender]);
  const selectedAvatar = useMemo(() => getAvatarFromRef(selectedAvatarRef), [selectedAvatarRef]);
  const selectedAvatarSource = useMemo(
    () =>
      resolveAvatarSource({
        entityKey: PLAYER_AVATAR_ENTITY_KEY,
        avatarRef: selectedAvatarRef,
        name: name || '少侠',
        gender,
      }),
    [gender, name, selectedAvatarRef],
  );

  useEffect(() => {
    const isCustomAvatarRef = selectedAvatarRef?.startsWith('custom:');

    if (!selectedAvatarRef) {
      const nextAvatarRef = getDefaultAvatarRefForGender(gender);
      saveAvatarSelection(PLAYER_AVATAR_ENTITY_KEY, nextAvatarRef);
      setSelectedAvatarRef(nextAvatarRef);
      return;
    }

    if (!isCustomAvatarRef && !selectedAvatar) {
      const nextAvatarRef = getDefaultAvatarRefForGender(gender);
      saveAvatarSelection(PLAYER_AVATAR_ENTITY_KEY, nextAvatarRef);
      setSelectedAvatarRef(nextAvatarRef);
      return;
    }

    if (selectedAvatar && (selectedAvatar.gender !== gender || selectedAvatar.usage !== 'player')) {
      const nextAvatarRef = getDefaultAvatarRefForGender(gender);
      saveAvatarSelection(PLAYER_AVATAR_ENTITY_KEY, nextAvatarRef);
      setSelectedAvatarRef(nextAvatarRef);
    }
  }, [gender, selectedAvatar, selectedAvatarRef]);

  const handleAvatarUpload = useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      if (!file) {
        return;
      }

      try {
        const imageData = await imageFileToDataUrl(file);
        saveCustomAvatar(PLAYER_AVATAR_ENTITY_KEY, imageData, file.name);
        const avatarRef = toCustomAvatarRef(PLAYER_AVATAR_ENTITY_KEY);
        saveAvatarSelection(PLAYER_AVATAR_ENTITY_KEY, avatarRef);
        setSelectedAvatarRef(avatarRef);
        showNotification('success', '自定义头像已保存');
      } catch (error) {
        showNotification('error', error instanceof Error ? error.message : '头像上传失败');
      } finally {
        if (avatarFileInputRef.current) {
          avatarFileInputRef.current.value = '';
        }
      }
    },
    [showNotification],
  );

  const handlePresetAvatarSelect = useCallback((avatarId: string) => {
    const avatarRef = toPresetAvatarRef(avatarId);
    saveAvatarSelection(PLAYER_AVATAR_ENTITY_KEY, avatarRef);
    setSelectedAvatarRef(avatarRef);
  }, []);

  // ============================================
  // 加载武功数据库
  // ============================================
  useEffect(() => {
    const loadDatabase = async () => {
      setMartialArtsLoading(true);
      try {
        await loadMartialArtsDatabase();
        if (isDatabaseLoaded()) {
          const allNames = getAllMartialArtNames();
          const allArts: MartialArtData[] = [];
          for (const name of allNames) {
            const data = getMartialArtData(name);
            if (data) {
              allArts.push(data);
            }
          }
          setMartialArtsDatabase(allArts);
        }
      } catch (e) {
        gameLogger.warn('无法加载武功数据库:', e);
      } finally {
        setMartialArtsLoading(false);
      }
    };
    loadDatabase();
  }, []);

  // ============================================
  // 计算属性
  // ============================================

  // 当前选中的天资
  const selectedTalent = useMemo(() => {
    return TALENT_TIERS.find(t => t.id === selectedTalentId);
  }, [selectedTalentId]);

  // 作品分卷选项及数量统计
  const eventWorkOptions = useMemo<EventWorkOption[]>(() => {
    let tianlongCount = 0;
    let shediaoCount = 0;
    let shendiaoCount = 0;

    for (const event of STORY_EVENTS) {
      if (event.name.startsWith('天龙')) tianlongCount++;
      else if (event.name.startsWith('射雕')) shediaoCount++;
      else if (event.name.startsWith('神雕')) shendiaoCount++;
    }

    return [
      { key: 'all', label: '全部', count: STORY_EVENTS.length },
      { key: 'tianlong', label: '天龙八部', count: tianlongCount },
      { key: 'shediao', label: '射雕英雄传', count: shediaoCount },
      { key: 'shendiao', label: '神雕侠侣', count: shendiaoCount },
    ];
  }, []);

  // 按作品分卷和搜索关键词过滤事件
  const filteredStoryEvents = useMemo(() => {
    const query = eventSearchQuery.trim().toLowerCase();
    return STORY_EVENTS.filter(event => {
      if (eventWorkFilter === 'tianlong' && !event.name.startsWith('天龙')) return false;
      if (eventWorkFilter === 'shediao' && !event.name.startsWith('射雕')) return false;
      if (eventWorkFilter === 'shendiao' && !event.name.startsWith('神雕')) return false;

      if (!query) return true;
      return event.name.toLowerCase().includes(query) || event.location.toLowerCase().includes(query);
    });
  }, [eventSearchQuery, eventWorkFilter]);

  const OPENING_EVENTS_PAGE_SIZE = 48;
  const totalEventPages = Math.max(1, Math.ceil(filteredStoryEvents.length / OPENING_EVENTS_PAGE_SIZE));
  const safeEventPage = Math.min(eventPage, totalEventPages);
  const paginatedStoryEvents = useMemo(() => {
    const startIndex = (safeEventPage - 1) * OPENING_EVENTS_PAGE_SIZE;
    return filteredStoryEvents.slice(startIndex, startIndex + OPENING_EVENTS_PAGE_SIZE);
  }, [filteredStoryEvents, safeEventPage]);

  useEffect(() => {
    setEventPage(1);
  }, [eventSearchQuery, eventWorkFilter]);

  // 总可用点数
  const totalPoints = selectedTalent?.totalPoints ?? 30;

  // 七维统一使用 0～20 刻度、基础值 6 和同一套阶梯点数机制。
  const attributePointsUsed = useMemo(() => {
    let total = 0;
    for (const key of Object.keys(attributes) as Array<keyof InitialAttributes>) {
      total += calculateAttributeCost(attributes[key]);
    }
    return total;
  }, [attributes]);

  // 计算选中武功消耗的点数（统一到总点数池）
  // 注意：抽卡获得的武功不计入品阶cost，因为抽卡费用已经单独记录
  const martialArtsPointsUsed = useMemo(() => {
    let total = 0;
    for (const artName of selectedMartialArts) {
      // 抽卡获得的武功不计入品阶cost（抽卡费用已经单独记录）
      if (drawnMartialArts.includes(artName)) {
        continue;
      }
      const art = martialArtsDatabase.find(a => a.功法名称 === artName);
      if (art) {
        total += RANK_POINT_COST[art.功法品阶];
      }
    }
    return total;
  }, [selectedMartialArts, martialArtsDatabase, drawnMartialArts]);

  // 计算选中天赋消耗的点数（包含自定义天赋）
  // 机制：通过抽卡/洗炼盘获得的正面天赋不消耗品阶点数；负面缺陷依然返还点数（提款续命机制）
  const traitPointsUsed = useMemo(() => {
    let total = 0;
    for (const traitName of selectedTraits) {
      const trait = CHARACTER_TRAITS.find(t => t.name === traitName);
      if (drawnTraits.includes(traitName)) {
        // 抽卡获得的负面缺陷依然倒贴返还点数给玩家
        const traitCost = trait?.cost ?? 0;
        if (traitCost < 0) {
          total += traitCost;
        }
        continue;
      }
      // 自选模式下的预设天赋：正常计算点数消耗/返还
      if (trait && trait.cost !== undefined) {
        total += trait.cost;
      } else {
        // 自定义天赋
        const customTrait = customTraits.find(t => t.name === traitName);
        if (customTrait) {
          total += customTrait.cost;
        }
      }
    }
    return total;
  }, [selectedTraits, customTraits, drawnTraits]);

  // 剩余点数（统一点数池：总点数 - 属性消耗 - 天赋消耗 - 武功消耗 - 抽卡消耗）
  const remainingPoints =
    totalPoints -
    attributePointsUsed -
    traitPointsUsed -
    martialArtsPointsUsed -
    traitDrawCostUsed -
    martialArtsDrawCostUsed;

  // 属性触发的天赋
  const attributeTriggeredTraits = useMemo(() => {
    const triggered: CharacterTrait[] = [];
    for (const key of Object.keys(attributes) as Array<keyof InitialAttributes>) {
      const traits = getTriggeredTraitsByAttribute(key, attributes[key]);
      triggered.push(...traits);
    }
    return triggered;
  }, [attributes]);

  // 所有当前生效的天赋名（已选 + 属性触发）
  const allActiveTraitNames = useMemo(() => {
    return [...selectedTraits, ...attributeTriggeredTraits.map(t => t.name)];
  }, [selectedTraits, attributeTriggeredTraits]);

  const availableMartialFateArts = useMemo(
    () =>
      martialArtsDatabase.filter(
        art =>
          !selectedMartialArts.includes(art.功法名称) &&
          !checkMartialArtTraitRestriction(art.类型, allActiveTraitNames),
      ),
    [allActiveTraitNames, martialArtsDatabase, selectedMartialArts],
  );

  const martialFateCandidateArts = useMemo(
    () =>
      martialFateCandidates
        .map(name => martialArtsDatabase.find(art => art.功法名称 === name))
        .filter((art): art is MartialArtData => Boolean(art)),
    [martialArtsDatabase, martialFateCandidates],
  );

  const handleSeekMartialFate = useCallback(() => {
    if (martialFateCandidates.length > 0) {
      showNotification('info', '当前武缘尚未择定，请先从候选中选择一门武功');
      return;
    }
    if (remainingPoints < MARTIAL_ARTS_DRAW_COST) {
      showNotification('warning', '点数不足，寻访武缘需要 ' + MARTIAL_ARTS_DRAW_COST + ' 点');
      return;
    }
    if (availableMartialFateArts.length === 0) {
      showNotification('info', '当前没有可寻访的武功');
      return;
    }

    const candidates = drawMartialFateCandidates(availableMartialFateArts);
    setMartialFateCandidates(candidates.map(art => art.功法名称));
    setMartialArtsDrawCostUsed(prev => prev + MARTIAL_ARTS_DRAW_COST);
    showNotification(
      'success',
      '武缘已现，已消耗 ' + MARTIAL_ARTS_DRAW_COST + ' 点；请从 ' + candidates.length + ' 门武功中择一承下',
    );
  }, [availableMartialFateArts, martialFateCandidates.length, remainingPoints, showNotification]);

  const handleAcceptMartialFate = useCallback(
    (artName: string) => {
      if (!martialFateCandidates.includes(artName)) return;

      const art = martialArtsDatabase.find(item => item.功法名称 === artName);
      if (!art) {
        showNotification('error', '这门武功的数据已经失效，请重新进入武功页');
        return;
      }

      const restriction = checkMartialArtTraitRestriction(art.类型, allActiveTraitNames);
      if (restriction) {
        showNotification('error', '受天赋限制无法承下「' + artName + '」：' + restriction);
        return;
      }

      setSelectedMartialArts(prev => (prev.includes(artName) ? prev : [...prev, artName]));
      setDrawnMartialArts(prev => (prev.includes(artName) ? prev : [...prev, artName]));
      setMartialFateCandidates([]);
      showNotification('success', '已承下武缘「' + artName + '」，该武功已锁定且不再追加品阶点数');
    },
    [allActiveTraitNames, martialArtsDatabase, martialFateCandidates, showNotification],
  );

  const handleAbandonMartialFate = useCallback(() => {
    if (martialFateCandidates.length === 0) return;
    setMartialFateCandidates([]);
    showNotification('info', '已放弃本次武缘，已消耗的 5 点不返还');
  }, [martialFateCandidates.length, showNotification]);

  // ============================================
  // 存档数据验证函数
  // ============================================

  /**
   * 验证 CharacterBuild 对象是否有效
   * 处理旧版存档兼容性
   */
  const validateCharacterBuild = useCallback((build: unknown): build is CharacterBuild => {
    if (!build || typeof build !== 'object') return false;
    const b = build as Record<string, unknown>;

    // 必需字段检查
    if (typeof b.id !== 'string' || !b.id) return false;
    if (typeof b.name !== 'string') return false;
    if (typeof b.createdAt !== 'number') return false;
    if (typeof b.talentTier !== 'string') return false;

    // attributes 检查
    if (!b.attributes || typeof b.attributes !== 'object') return false;

    // traits 和 martialArts 应该是数组
    if (!Array.isArray(b.traits)) return false;
    if (!Array.isArray(b.martialArts)) return false;

    return true;
  }, []);

  /**
   * 从 localStorage 加载并验证存档列表
   */
  const loadSavedBuilds = useCallback((): CharacterBuild[] => {
    try {
      const saved = localStorage.getItem(SAVED_BUILDS_KEY);
      if (!saved) return [];

      const parsed = JSON.parse(saved);
      if (!Array.isArray(parsed)) {
        gameLogger.warn('存档数据格式错误，期望数组');
        return [];
      }

      // 过滤有效的存档并补全缺失字段；旧版角色配置的福缘使用 -6～14，
      // v2 将其一次性 +6 映射到统一的 0～20 刻度。
      const validBuilds = parsed.filter(validateCharacterBuild).map((build: CharacterBuild) => {
        const legacyLuck = Number(build.attributes?.福缘);
        const shouldMigrateLuck = build.attributeScaleVersion !== INITIAL_ATTRIBUTE_SCALE_VERSION;
        const attributes = {
          ...build.attributes,
          ...(shouldMigrateLuck && Number.isFinite(legacyLuck)
            ? { 福缘: Math.max(MIN_ATTRIBUTE_VALUE, Math.min(MAX_ATTRIBUTE_VALUE, legacyLuck + 6)) }
            : {}),
        };

        return {
          ...build,
          attributeScaleVersion: INITIAL_ATTRIBUTE_SCALE_VERSION,
          attributes,
          // 补全可能缺失的字段
          origin: build.origin || '',
          locationInfo: build.locationInfo || {
            year: 1199,
            month: 8,
            day: 15,
            location: '江湖',
          },
          characterInfo: build.characterInfo || {
            name: build.name,
            gender: '男' as const,
            appearance: '',
            age: 18,
          },
        };
      });

      localStorage.setItem(SAVED_BUILDS_KEY, JSON.stringify(validBuilds));
      return validBuilds;
    } catch (e) {
      gameLogger.error('加载存档失败:', e);
      showNotification('error', '加载存档失败');
      return [];
    }
  }, [validateCharacterBuild, showNotification]);

  // 加载已保存的角色存档
  useEffect(() => {
    const builds = loadSavedBuilds();
    setSavedBuilds(builds);
  }, [loadSavedBuilds]);

  // 加载自定义天赋
  useEffect(() => {
    try {
      const saved = localStorage.getItem(CUSTOM_TRAITS_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          setCustomTraits(parsed);
        }
      }
    } catch (e) {
      gameLogger.error('加载自定义天赋失败:', e);
    }
  }, []);

  // 保存自定义天赋
  const saveCustomTraits = useCallback(
    (traits: CustomTrait[]) => {
      try {
        localStorage.setItem(CUSTOM_TRAITS_KEY, JSON.stringify(traits));
      } catch (e) {
        gameLogger.error('保存自定义天赋失败:', e);
        showNotification('error', '保存自定义天赋失败');
      }
    },
    [showNotification],
  );

  // 添加自定义天赋
  const handleAddCustomTrait = useCallback(() => {
    if (!newCustomTraitName.trim()) {
      showNotification('error', '请输入天赋名称');
      return;
    }
    if (!newCustomTraitDesc.trim()) {
      showNotification('error', '请输入天赋描述');
      return;
    }

    // 检查天赋名称是否重复
    const isDuplicate =
      customTraits.some(t => t.name === newCustomTraitName.trim()) ||
      CHARACTER_TRAITS.some(t => t.name === newCustomTraitName.trim());
    if (isDuplicate) {
      showNotification('error', '天赋名称已存在');
      return;
    }

    const newTrait: CustomTrait = {
      id: `custom_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      name: newCustomTraitName.trim(),
      description: newCustomTraitDesc.trim(),
      cost: newCustomTraitCost,
      createdAt: Date.now(),
    };

    const updatedTraits = [...customTraits, newTrait];
    setCustomTraits(updatedTraits);
    saveCustomTraits(updatedTraits);

    // 重置表单
    setNewCustomTraitName('');
    setNewCustomTraitDesc('');
    setNewCustomTraitCost(0);
    setShowCustomTraitForm(false);

    showNotification('success', `自定义天赋「${newTrait.name}」已保存`);
  }, [newCustomTraitName, newCustomTraitDesc, newCustomTraitCost, customTraits, saveCustomTraits, showNotification]);

  // 删除自定义天赋
  const handleDeleteCustomTrait = useCallback(
    (traitId: string, traitName: string) => {
      const confirmMessage = `确定要删除自定义天赋「${traitName}」吗？`;
      if (!window.confirm(confirmMessage)) {
        return;
      }

      const updatedTraits = customTraits.filter(t => t.id !== traitId);
      setCustomTraits(updatedTraits);
      saveCustomTraits(updatedTraits);

      // 如果该天赋已被选中，也从选中列表中移除
      if (selectedTraits.includes(traitName)) {
        setSelectedTraits(prev => prev.filter(name => name !== traitName));
      }

      showNotification('success', `自定义天赋「${traitName}」已删除`);
    },
    [customTraits, saveCustomTraits, selectedTraits, showNotification],
  );

  // ============================================
  // 八卦天命洗炼盘操作函数
  // ============================================

  /**
   * 重新洗炼全部天赋
   */
  const handleRerollDivinationBoard = useCallback(() => {
    if (isRerolling) return;

    if (!freeBlessingUsed) {
      setFreeBlessingUsed(true);
    } else {
      if (remainingPoints < REROLL_POINT_COST) {
        showNotification(
          'error',
          `点数不足！洗炼需消耗 ${REROLL_POINT_COST} 点，可先在下方选择负面缺陷补充点数！`,
        );
        return;
      }
      setTraitDrawCostUsed(prev => prev + REROLL_POINT_COST);
    }

    setIsRerolling(true);
    setTimeout(() => {
      const { newBoard, newPityCount } = rollDivinationBoard(
        [],
        [],
        pityCount,
        selectedTraits,
      );
      setBoardTraits(newBoard);
      setPityCount(newPityCount);
      setIsRerolling(false);
      showNotification('success', '✨ 天赋已重新洗炼！');
    }, 350);
  }, [
    isRerolling,
    freeBlessingUsed,
    remainingPoints,
    pityCount,
    selectedTraits,
    showNotification,
  ]);

  /**
   * 在命盘上装配或卸下某张命牌
   */
  const handleToggleEquipFromBoard = useCallback(
    (trait: CharacterTrait) => {
      const isAlreadyEquipped = selectedTraits.includes(trait.name);

      if (isAlreadyEquipped) {
        // 卸下
        setSelectedTraits(prev => prev.filter(n => n !== trait.name));
        setDrawnTraits(prev => prev.filter(n => n !== trait.name));
        showNotification('info', `已从天命卡槽卸下「${trait.name}」`);
      } else {
        // 装配前检查卡槽上限
        if (selectedTraits.length >= MAX_EQUIPPED_TRAITS) {
          showNotification('warning', `天命卡槽已满（至多佩戴 ${MAX_EQUIPPED_TRAITS} 个天赋）`);
          return;
        }

        setSelectedTraits(prev => [...prev, trait.name]);
        setDrawnTraits(prev => [...prev, trait.name]);

        const traitCost = trait.cost ?? 0;
        if (traitCost < 0) {
          showNotification(
            'success',
            `已装配负面缺陷「${trait.name}」，成功提款获得 +${Math.abs(traitCost)} 点数！`,
          );
        } else {
          showNotification('success', `✨ 已契结天命「${trait.name}」！`);
        }
      }
    },
    [selectedTraits, showNotification],
  );

  /**
   * 从顶部卡槽直接卸下天赋
   */
  const handleUnequipTrait = useCallback(
    (traitName: string) => {
      setSelectedTraits(prev => prev.filter(n => n !== traitName));
      setDrawnTraits(prev => prev.filter(n => n !== traitName));
      showNotification('info', `已卸下「${traitName}」`);
    },
    [showNotification],
  );

  // 获取当前选中的事件（移到存档操作函数之前，以便在 handleSaveBuild 中使用）
  const selectedEvent = useMemo(() => {
    return STORY_EVENTS.find(e => e.id === selectedEventId);
  }, [selectedEventId]);

  // ============================================
  // 存档操作函数
  // ============================================

  /**
   * 保存当前角色配置到存档
   */
  const handleSaveBuild = useCallback(() => {
    try {
      // 询问用户是否添加备注
      const note = window.prompt('为这个存档添加备注（可选）：\n用于区分同名角色，例如：剑客、医师、反派等', '');

      // 如果用户点击取消，note 为 null，则不保存
      if (note === null) {
        return;
      }

      // 获取当前事件（使用 selectedEventId 直接查找，避免依赖问题）
      const currentEvent = STORY_EVENTS.find(e => e.id === selectedEventId);

      const newBuild: CharacterBuild = {
        id: `build_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
        name: name.trim() || `未命名角色_${new Date().toLocaleDateString()}`,
        note: note.trim() || undefined, // 保存备注，空字符串则不保存
        createdAt: Date.now(),
        attributeScaleVersion: INITIAL_ATTRIBUTE_SCALE_VERSION,
        talentTier: selectedTalentId,
        attributes: { ...attributes },
        traits: [...selectedTraits],
        martialArts: [...selectedMartialArts],
        creationState: {
          version: 1,
          drawnTraits: [...drawnTraits],
          traitDrawCostUsed,
          divination: {
            boardTraits: boardTraits.map(trait => ({ ...trait })),
            lockedSlotIndices: [...lockedSlotIndices],
            freeBlessingUsed,
            pityCount,
          },
          drawnMartialArts: [...drawnMartialArts],
          martialArtsDrawCostUsed,
          customRealm,
        },
        origin: selectedOrigin === 'custom' ? customOrigin : selectedOrigin,
        locationInfo:
          useEventLocation && currentEvent
            ? {
                year: currentEvent.year,
                month: currentEvent.month,
                day: currentEvent.day,
                ...(currentEvent.hour !== undefined ? { hour: currentEvent.hour } : {}),
                location: currentEvent.location,
                eventName: currentEvent.name,
              }
            : {
                year: customYear,
                month: customMonth,
                day: customDay,
                location: customLocation,
              },
        characterInfo: {
          name: name.trim(),
          gender,
          avatarRef: selectedAvatarRef,
          appearance,
          age,
        },
      };

      const updatedBuilds = [...savedBuilds, newBuild];
      localStorage.setItem(SAVED_BUILDS_KEY, JSON.stringify(updatedBuilds));
      setSavedBuilds(updatedBuilds);
      showNotification('success', `存档「${newBuild.name}」保存成功！`);
    } catch (e) {
      gameLogger.error('保存存档失败:', e);
      showNotification('error', '保存存档失败，请检查浏览器存储空间');
    }
  }, [
    name,
    selectedTalentId,
    attributes,
    selectedTraits,
    selectedMartialArts,
    drawnTraits,
    traitDrawCostUsed,
    boardTraits,
    lockedSlotIndices,
    freeBlessingUsed,
    pityCount,
    drawnMartialArts,
    martialArtsDrawCostUsed,
    customRealm,
    selectedOrigin,
    customOrigin,
    useEventLocation,
    selectedEventId,
    customYear,
    customMonth,
    customDay,
    customLocation,
    gender,
    selectedAvatarRef,
    appearance,
    age,
    savedBuilds,
    showNotification,
  ]);

  /**
   * 加载指定存档
   */
  const handleLoadBuild = useCallback(
    (buildToLoad: CharacterBuild) => {
      // 确认加载
      const confirmMessage = `确定要加载存档「${buildToLoad.name}」吗？当前未保存的配置将丢失。`;
      if (!window.confirm(confirmMessage)) {
        return;
      }

      try {
        // 恢复天资
        setSelectedTalentId(buildToLoad.talentTier);

        // 恢复属性
        setAttributes({ ...DEFAULT_ATTRIBUTES, ...buildToLoad.attributes });

        // 恢复天赋与完整洗炼结算状态。创建方案加载后仍可退回天赋页继续修改，
        // 因此不能只恢复最终已选项，否则会重置免费洗炼、保底与已支付点数。
        setSelectedTraits([...buildToLoad.traits]);
        const savedCreationState = buildToLoad.creationState?.version === 1 ? buildToLoad.creationState : undefined;
        setDrawnTraits(
          (savedCreationState?.drawnTraits || []).filter(traitName => buildToLoad.traits.includes(traitName)),
        );
        setTraitDrawCostUsed(
          Number.isFinite(savedCreationState?.traitDrawCostUsed)
            ? Math.max(0, Number(savedCreationState?.traitDrawCostUsed))
            : 0,
        );
        setIsRerolling(false);
        if (savedCreationState?.divination?.boardTraits?.length === DIVINATION_BOARD_SIZE) {
          setBoardTraits(savedCreationState.divination.boardTraits.map(trait => ({ ...trait })));
        } else {
          const { newBoard } = rollDivinationBoard([], [], 0, buildToLoad.traits);
          setBoardTraits(newBoard);
        }
        setLockedSlotIndices(
          (savedCreationState?.divination?.lockedSlotIndices || []).filter(
            index => Number.isInteger(index) && index >= 0 && index < DIVINATION_BOARD_SIZE,
          ),
        );
        setFreeBlessingUsed(Boolean(savedCreationState?.divination?.freeBlessingUsed));
        setPityCount(
          Number.isFinite(savedCreationState?.divination?.pityCount)
            ? Math.max(0, Math.floor(Number(savedCreationState?.divination?.pityCount)))
            : 0,
        );

        // 恢复武功与武缘结算来源。已经付过的武缘费用继续按固定费用结算，
        // 武缘所得也继续保持锁定；加载方案不会把它误算成按谱择学。
        setSelectedMartialArts([...buildToLoad.martialArts]);
        setDrawnMartialArts(
          (savedCreationState?.drawnMartialArts || []).filter(artName => buildToLoad.martialArts.includes(artName)),
        );
        setMartialArtsDrawCostUsed(
          Number.isFinite(savedCreationState?.martialArtsDrawCostUsed)
            ? Math.max(0, Number(savedCreationState?.martialArtsDrawCostUsed))
            : 0,
        );
        setMartialFateCandidates([]);

        // 自定义出身的境界也属于创建方案的一部分；即使加载后退回出身页继续修改，也应从原值开始。
        const savedCustomRealm = savedCreationState?.customRealm;
        setCustomRealm(savedCustomRealm && REALM_LEVELS.includes(savedCustomRealm) ? savedCustomRealm : '三流圆满');

        // 恢复出身
        if (buildToLoad.origin) {
          const isPresetOrigin = ORIGIN_OPTIONS.some(o => o.id === buildToLoad.origin);
          if (isPresetOrigin) {
            setSelectedOrigin(buildToLoad.origin);
            setCustomOrigin('');
          } else {
            setSelectedOrigin('custom');
            setCustomOrigin(buildToLoad.origin);
          }
        }

        // 恢复时间地点
        if (buildToLoad.locationInfo) {
          const loc = buildToLoad.locationInfo;
          if (loc.eventName) {
            const event = STORY_EVENTS.find(e => e.name === loc.eventName);
            if (event) {
              setUseEventLocation(true);
              setSelectedEventId(event.id);
            } else {
              setUseEventLocation(false);
              setCustomYear(loc.year);
              setCustomMonth(loc.month);
              setCustomDay(loc.day);
              applyCustomLocationSelection(loc.location);
            }
          } else {
            setUseEventLocation(false);
            setCustomYear(loc.year);
            setCustomMonth(loc.month);
            setCustomDay(loc.day);
            applyCustomLocationSelection(loc.location);
          }
        }

        // 恢复角色信息
        if (buildToLoad.characterInfo) {
          const info = buildToLoad.characterInfo;
          setName(info.name || '');
          setGender(info.gender || '男');
          const nextAvatarRef = info.avatarRef || getDefaultAvatarRefForGender(info.gender || '男');
          saveAvatarSelection(PLAYER_AVATAR_ENTITY_KEY, nextAvatarRef);
          setSelectedAvatarRef(nextAvatarRef);
          setAppearance(info.appearance || '');
          setAge(info.age || 18);
        }

        // 跳转到确认页面
        setCurrentStep('confirm');

        showNotification('success', `存档「${buildToLoad.name}」加载成功！`);
      } catch (e) {
        gameLogger.error('加载存档失败:', e);
        showNotification('error', '加载存档失败');
      }
    },
    [applyCustomLocationSelection, martialArtsDatabase, showNotification],
  );

  /**
   * 删除指定存档
   */
  const handleDeleteBuild = useCallback(
    (buildId: string, buildName: string) => {
      const confirmMessage = `确定要删除存档「${buildName}」吗？此操作不可撤销。`;
      if (!window.confirm(confirmMessage)) {
        return;
      }

      try {
        const updatedBuilds = savedBuilds.filter(b => b.id !== buildId);
        localStorage.setItem(SAVED_BUILDS_KEY, JSON.stringify(updatedBuilds));
        setSavedBuilds(updatedBuilds);
        showNotification('success', `存档「${buildName}」已删除`);
      } catch (e) {
        gameLogger.error('删除存档失败:', e);
        showNotification('error', '删除存档失败');
      }
    },
    [savedBuilds, showNotification],
  );

  /**
   * 编辑存档备注
   */
  const handleEditNote = useCallback(
    (buildId: string, currentNote: string) => {
      const newNote = window.prompt('编辑备注：\n用于区分同名角色，例如：剑客、医师、反派等', currentNote);

      // 如果用户点击取消，newNote 为 null，则不修改
      if (newNote === null) {
        return;
      }

      try {
        const updatedBuilds = savedBuilds.map(b =>
          b.id === buildId ? { ...b, note: newNote.trim() || undefined } : b,
        );
        localStorage.setItem(SAVED_BUILDS_KEY, JSON.stringify(updatedBuilds));
        setSavedBuilds(updatedBuilds);
        showNotification('success', '备注已更新');
      } catch (e) {
        gameLogger.error('更新备注失败:', e);
        showNotification('error', '更新备注失败');
      }
    },
    [savedBuilds, showNotification],
  );

  // ============================================
  // 新版属性调整方法（基于点数消耗系统）
  // ============================================

  // 直接设置属性值（用于滑块拖动）- 新版基于点数消耗
  const setAttributeValue = useCallback(
    (key: keyof InitialAttributes, newValue: number) => {
      setAttributes(prev => {
        const clampedValue = Math.max(MIN_ATTRIBUTE_VALUE, Math.min(MAX_ATTRIBUTE_VALUE, newValue));

        // 计算如果改变这个属性，新的总点数消耗
        const newAttrs = { ...prev, [key]: clampedValue };
        let newTotalCost = 0;
        for (const k of Object.keys(newAttrs) as Array<keyof InitialAttributes>) {
          newTotalCost += calculateAttributeCost(newAttrs[k]);
        }

        // 检查点数是否足够（需要考虑天赋点数消耗）
        const availableForAttrs = totalPoints - traitPointsUsed;
        if (newTotalCost > availableForAttrs) {
          // 如果超出可用点数，不允许增加
          if (clampedValue > prev[key]) {
            return prev; // 拒绝增加
          }
        }

        return newAttrs;
      });
    },
    [totalPoints, traitPointsUsed],
  );

  // ============================================
  // 步骤导航逻辑（新版7步流程）
  // ============================================

  // 步骤顺序
  const stepOrder: SetupStep[] = ['talent', 'attributes', 'traits', 'martial', 'origin', 'identity', 'confirm'];

  // 获取当前步骤索引
  const currentStepIndex = stepOrder.indexOf(currentStep);

  // 验证当前步骤是否可以进入下一步
  const validateCurrentStep = useCallback((): boolean => {
    const newErrors: Record<string, string> = {};

    switch (currentStep) {
      case 'talent':
        // 天资选择：必须选择一个天资
        if (!selectedTalentId) {
          newErrors.talent = '请选择天资';
        }
        break;
      case 'attributes':
        // 属性分配：剩余点数不能为负
        if (remainingPoints < 0) {
          newErrors.attributes = '点数不足，请调整属性分配';
        }
        break;
      case 'traits':
        // 天赋选择：剩余点数不能为负
        if (remainingPoints < 0) {
          newErrors.traits = '点数不足，请调整天赋选择';
        }
        // 自动清理与当前天赋冲突的已选武功（例如若在武功步骤选了内功后回退选了经脉尽断）
        {
          const conflictingArts = selectedMartialArts.filter(artName => {
            const artData = martialArtsDatabase.find(a => a.功法名称 === artName) || getMartialArtData(artName);
            return artData && checkMartialArtTraitRestriction(artData.类型, allActiveTraitNames);
          });
          if (conflictingArts.length > 0) {
            setSelectedMartialArts(prev => prev.filter(a => !conflictingArts.includes(a)));
            setDrawnMartialArts(prev => prev.filter(a => !conflictingArts.includes(a)));
            showNotification('warning', `已自动移除与所选天赋冲突的武功：${conflictingArts.join('、')}`);
          }
        }
        break;
      case 'martial':
        // 武功选择：剩余点数不能为负；已经支付的武缘必须完成三择一。
        if (remainingPoints < 0) {
          newErrors.martial = '点数不足，请调整武功选择';
        }
        {
          const forbiddenArts = selectedMartialArts.filter(artName => {
            const artData = martialArtsDatabase.find(a => a.功法名称 === artName) || getMartialArtData(artName);
            return artData && checkMartialArtTraitRestriction(artData.类型, allActiveTraitNames);
          });
          if (forbiddenArts.length > 0) {
            newErrors.martial = `以下武功受天赋限制无法选择：${forbiddenArts.join('、')}`;
          }
        }
        break;
      case 'origin':
        // 自定义地点必须进入统一的三级地点体系，可选第四层叙事场景。
        if (!useEventLocation) {
          if (!customLocation.trim()) {
            newErrors.location = '请输入所在地点';
          } else if (!normalizeLocationPath(customLocation)) {
            newErrors.location = '地点需为三级或四级路径，例如：大宋/临安府/西湖 或 大宋/临安府/西湖/断桥';
          }
        }
        break;
      case 'identity':
        // 身份设置：必须填写名号、外貌，年龄范围合法
        if (!name.trim()) {
          newErrors.name = '请输入侠客名号';
        } else if (name.length > 10) {
          newErrors.name = '名号不能超过10个字符';
        }
        if (!appearance.trim()) {
          newErrors.appearance = '请描述外貌特征（包含身材描述）';
        }
        if (age < 10 || age > 100) {
          newErrors.age = '年龄应在10-100之间';
        }
        break;
      default:
        break;
    }

    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  }, [
    age,
    allActiveTraitNames,
    appearance,
    currentStep,
    customLocation,
    martialArtsDatabase,
    name,
    remainingPoints,
    selectedMartialArts,
    selectedTalentId,
    showNotification,
    useEventLocation,
  ]);

  // 进入下一步
  const handleNextStep = useCallback(() => {
    if (validateCurrentStep()) {
      const nextIndex = currentStepIndex + 1;
      if (nextIndex < stepOrder.length) {
        setCurrentStep(stepOrder[nextIndex]);
      }
    }
  }, [validateCurrentStep, currentStepIndex, stepOrder]);

  // 返回上一步
  const handlePrevStep = useCallback(() => {
    const prevIndex = currentStepIndex - 1;
    if (prevIndex >= 0) {
      setCurrentStep(stepOrder[prevIndex]);
    }
  }, [currentStepIndex, stepOrder]);

  // 是否可以进入下一步
  const canProceedToNext = useMemo(() => {
    switch (currentStep) {
      case 'talent':
        return !!selectedTalentId;
      case 'attributes':
        return remainingPoints >= 0;
      case 'traits':
        return remainingPoints >= 0;
      case 'martial':
        return remainingPoints >= 0;
      case 'origin':
        // 如果选择自定义时间地点，必须填写地点
        return useEventLocation || customLocation.trim().length > 0;
      case 'identity':
        // 必须填写名号、外貌，年龄范围合法
        return name.trim().length > 0 && name.length <= 10 && appearance.trim().length > 0 && age >= 10 && age <= 100;
      default:
        return true;
    }
  }, [
    age,
    appearance,
    currentStep,
    customLocation,
    name,
    remainingPoints,
    selectedTalentId,
    useEventLocation,
  ]);

  // 验证身份信息（用于最终提交前的验证）
  const validateIdentityInfo = useCallback((): boolean => {
    const newErrors: Record<string, string> = {};

    if (!name.trim()) {
      newErrors.name = '请输入侠客名号';
    } else if (name.length > 10) {
      newErrors.name = '名号不能超过10个字符';
    }

    if (!appearance.trim()) {
      newErrors.appearance = '请描述外貌特征（包含身材描述）';
    }

    if (age < 10 || age > 100) {
      newErrors.age = '年龄应在10-100之间';
    }

    if (!useEventLocation) {
      if (!customLocation.trim()) {
        newErrors.location = '请输入所在地点';
      } else if (!normalizeLocationPath(customLocation)) {
        newErrors.location = '地点需为三级或四级路径，例如：大宋/临安府/西湖 或 大宋/临安府/西湖/断桥';
      }
    }

    // 新版点数系统：检查剩余点数是否为负数即可
    // 不再使用旧的 validateAttributes 函数（它检查属性总和等于固定值）
    if (remainingPoints < 0) {
      newErrors.attributes = `点数不足，还需要 ${Math.abs(remainingPoints)} 点`;
    }

    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  }, [name, appearance, age, useEventLocation, customLocation, remainingPoints]);

  // 提交表单
  const handleSubmit = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();

      // 验证身份信息
      if (!validateIdentityInfo()) {
        return;
      }

      // 获取时间地点信息
      let locationInfo: EventLocation;
      if (useEventLocation && selectedEvent) {
        locationInfo = {
          year: selectedEvent.year,
          month: selectedEvent.month,
          day: selectedEvent.day,
          ...(selectedEvent.hour !== undefined ? { hour: selectedEvent.hour } : {}),
          location: selectedEvent.location,
          eventName: selectedEvent.name,
        };
      } else {
        locationInfo = {
          year: customYear,
          month: customMonth,
          day: customDay,
          location: normalizeLocationPath(customLocation) || customLocation.trim(),
        };
      }

      // 获取出身信息
      const origin =
        selectedOrigin === 'custom' ? customOrigin : ORIGIN_OPTIONS.find(o => o.id === selectedOrigin)?.name || '';

      // 获取出身自带的物品和功法
      const selectedOriginData = ORIGIN_OPTIONS.find(o => o.id === selectedOrigin);
      const originItems = selectedOriginData?.items;
      const originMartialArts = selectedOriginData?.martial_arts;

      // 过滤掉任何与当前天赋冲突的武功
      const safeMartialArts = selectedMartialArts.filter(artName => {
        const artData = martialArtsDatabase.find(a => a.功法名称 === artName) || getMartialArtData(artName);
        return !(artData && checkMartialArtTraitRestriction(artData.类型, allActiveTraitNames));
      });

      onSubmit({
        name: name.trim(),
        gender,
        avatarRef: selectedAvatarRef,
        appearance: appearance.trim(),
        age,
        locationInfo,
        initialAttributes: attributes,
        martialArtId: safeMartialArts.length > 0 ? safeMartialArts[0] : '',
        selectedMartialArts: safeMartialArts, // 新版：传递所有已选功法名称列表
        selectedTraits: selectedTraits, // 传递选择的天赋列表
        origin,
        originId: selectedOrigin,
        customRealm: selectedOrigin === 'custom' ? customRealm : undefined,
        originItems, // 传递出身自带的物品
        originMartialArts, // 传递出身自带的功法
      });
    },
    [
      name,
      gender,
      selectedAvatarRef,
      appearance,
      age,
      useEventLocation,
      selectedEvent,
      customYear,
      customMonth,
      customDay,
      customLocation,
      attributes,
      selectedMartialArts,
      selectedTraits,
      selectedOrigin,
      customOrigin,
      customRealm,
      onSubmit,
      validateIdentityInfo,
    ],
  );

  // 随机生成外貌（包含身材描述）
  const randomAppearance = () => {
    setAppearance(
      getRandomAppearance(
        gender,
        {
          风姿: attributes.风姿,
          臂力: attributes.臂力,
          根骨: attributes.根骨,
        },
        allActiveTraitNames,
      ),
    );
  };

  // 获取选中的出身详情
  const selectedOriginDetails = useMemo(() => {
    return ORIGIN_OPTIONS.find(o => o.id === selectedOrigin);
  }, [selectedOrigin]);

  return (
    <div className="setup-screen" data-wuxia-automation="new-game-setup" data-wuxia-setup-step={currentStep}>
      {/* 通知消息 */}
      {notification && (
        <div className={`notification-toast ${notification.type}`}>
          <span className="notification-icon">
            {notification.type === 'success' && '✓'}
            {notification.type === 'error' && '✕'}
            {notification.type === 'info' && 'ℹ'}
          </span>
          <span className="notification-message">{notification.message}</span>
        </div>
      )}

      {/* 动态背景 */}
      <div className="setup-bg">
        <div className="setup-bg-gradient" />
        <div className="setup-bg-particles" />
        <div className="setup-bg-ink" />
      </div>

      {/* 返回按钮 */}
      <button className="setup-back-btn" onClick={onBack} disabled={isLoading}>
        <span className="back-icon">←</span>
        <span className="back-text">返回</span>
      </button>

      {/* 右上角工具栏：设置与全屏 */}
      <div className="screen-top-utilities">
        {onOpenSettings && (
          <button
            type="button"
            className="screen-utility-btn"
            onClick={onOpenSettings}
            title="系统设置"
            aria-label="系统设置"
          >
            <Icons.Settings size={15} />
            <span>设置</span>
          </button>
        )}
        <FullscreenButton className="screen-utility-btn" />
      </div>

      {/* 步骤指示器 - 新版7步 */}
      <div className="setup-steps seven-steps">
        {/* 步骤1: 天资 */}
        <div className={`step-item ${currentStep === 'talent' ? 'active' : currentStepIndex > 0 ? 'completed' : ''}`}>
          <div className="step-number">{currentStepIndex > 0 ? '✓' : '一'}</div>
          <div className="step-label">天资</div>
        </div>
        <div className="step-connector">
          <div className={`step-line ${currentStepIndex >= 1 ? 'active' : ''}`} />
        </div>
        {/* 步骤2: 属性 */}
        <div
          className={`step-item ${currentStep === 'attributes' ? 'active' : currentStepIndex > 1 ? 'completed' : ''}`}
        >
          <div className="step-number">{currentStepIndex > 1 ? '✓' : '二'}</div>
          <div className="step-label">属性</div>
        </div>
        <div className="step-connector">
          <div className={`step-line ${currentStepIndex >= 2 ? 'active' : ''}`} />
        </div>
        {/* 步骤3: 天赋 */}
        <div className={`step-item ${currentStep === 'traits' ? 'active' : currentStepIndex > 2 ? 'completed' : ''}`}>
          <div className="step-number">{currentStepIndex > 2 ? '✓' : '三'}</div>
          <div className="step-label">天赋</div>
        </div>
        <div className="step-connector">
          <div className={`step-line ${currentStepIndex >= 3 ? 'active' : ''}`} />
        </div>
        {/* 后续步骤预留（子任务4-7实现） */}
        <div className={`step-item ${currentStep === 'martial' ? 'active' : currentStepIndex > 3 ? 'completed' : ''}`}>
          <div className="step-number">{currentStepIndex > 3 ? '✓' : '四'}</div>
          <div className="step-label">武功</div>
        </div>
        <div className="step-connector">
          <div className={`step-line ${currentStepIndex >= 4 ? 'active' : ''}`} />
        </div>
        <div className={`step-item ${currentStep === 'origin' ? 'active' : currentStepIndex > 4 ? 'completed' : ''}`}>
          <div className="step-number">{currentStepIndex > 4 ? '✓' : '五'}</div>
          <div className="step-label">出身</div>
        </div>
        <div className="step-connector">
          <div className={`step-line ${currentStepIndex >= 5 ? 'active' : ''}`} />
        </div>
        <div className={`step-item ${currentStep === 'identity' ? 'active' : currentStepIndex > 5 ? 'completed' : ''}`}>
          <div className="step-number">{currentStepIndex > 5 ? '✓' : '六'}</div>
          <div className="step-label">身份</div>
        </div>
        <div className="step-connector">
          <div className={`step-line ${currentStepIndex >= 6 ? 'active' : ''}`} />
        </div>
        <div className={`step-item ${currentStep === 'confirm' ? 'active' : ''}`}>
          <div className="step-number">七</div>
          <div className="step-label">确认</div>
        </div>
      </div>

      <div className="setup-content">
        <h2 className="setup-title">
          <span className="title-decoration left">『</span>
          <span className="title-text">创建侠客</span>
          <span className="title-decoration right">』</span>
        </h2>

        <form className="setup-form" onSubmit={handleSubmit}>
          {/* ============================================ */}
          {/* 步骤1: 天资选择 */}
          {/* ============================================ */}
          {currentStep === 'talent' && (
            <div className="step-content talent-step">
              {/* 天资选择卡片 */}
              <div className="form-section glass-card">
                <h3 className="section-title">
                  <span className="section-icon">✨</span>
                  选择天资
                  <span className="points-badge">可用 {totalPoints} 点</span>
                </h3>
                <p className="section-desc">天资决定了你的起始点数，点数越多可分配到属性和天赋的资源就越丰富。</p>
                {errors.talent && <p className="error-text center">{errors.talent}</p>}

                <div className="talent-grid">
                  {TALENT_TIERS.map(tier => (
                    <div
                      key={tier.id}
                      className={`talent-card ${selectedTalentId === tier.id ? 'selected' : ''}`}
                      onClick={() => setSelectedTalentId(tier.id)}
                    >
                      <div className="talent-icon">{tier.icon}</div>
                      <div className="talent-info">
                        <span className="talent-name">{tier.name}</span>
                        <span className="talent-points">{tier.totalPoints} 点</span>
                      </div>
                      <p className="talent-desc">{tier.description}</p>
                      {selectedTalentId === tier.id && (
                        <div className="selected-indicator">
                          <span>✓</span>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>

              {/* 已保存的角色存档 */}
              {savedBuilds.length > 0 && (
                <div className="form-section glass-card">
                  <h3 className="section-title">
                    <span className="section-icon">📁</span>
                    已保存的角色
                    <span className="trait-count">{savedBuilds.length} 个</span>
                  </h3>
                  <p className="section-desc">加载已保存的角色配置快速开始游戏，或删除不需要的存档。</p>
                  <div className="saved-builds-list">
                    {savedBuilds.map(buildItem => (
                      <div
                        key={buildItem.id}
                        className="saved-build-item"
                        data-wuxia-automation="saved-character-build"
                        data-wuxia-build-id={buildItem.id}
                        data-wuxia-build-name={buildItem.name}
                      >
                        <div className="build-info">
                          <span className="build-name">{buildItem.name}</span>
                          {buildItem.note && (
                            <span className="build-note" title={buildItem.note}>
                              {buildItem.note}
                            </span>
                          )}
                          <span className="build-talent">
                            {TALENT_TIERS.find(t => t.id === buildItem.talentTier)?.name || buildItem.talentTier}
                          </span>
                          <span className="build-date">{new Date(buildItem.createdAt).toLocaleDateString()}</span>
                        </div>
                        <div className="build-actions">
                          <button
                            type="button"
                            className="load-build-btn"
                            data-wuxia-automation="load-character-build"
                            onClick={() => handleLoadBuild(buildItem)}
                            title="加载此存档"
                          >
                            加载
                          </button>
                          <button
                            type="button"
                            className="edit-note-btn"
                            onClick={() => handleEditNote(buildItem.id, buildItem.note || '')}
                            title="编辑备注"
                          >
                            ✏️
                          </button>
                          <button
                            type="button"
                            className="delete-build-btn"
                            onClick={() => handleDeleteBuild(buildItem.id, buildItem.name)}
                            title="删除此存档"
                          >
                            ✕
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* 下一步按钮 */}
              <div className="form-actions">
                <button
                  type="button"
                  className="next-btn"
                  data-wuxia-automation="setup-next-step"
                  onClick={handleNextStep}
                  disabled={isLoading || !canProceedToNext}
                >
                  <span className="btn-text">下一步</span>
                  <span className="btn-arrow">→</span>
                  <div className="btn-glow" />
                </button>
              </div>
            </div>
          )}

          {/* ============================================ */}
          {/* 步骤2: 七维属性分配 */}
          {/* ============================================ */}
          {currentStep === 'attributes' && (
            <div className="step-content attributes-step">
              {/* 属性分配卡片 */}
              <div className="form-section glass-card">
                <h3 className="section-title">
                  <span className="section-icon">⚔️</span>
                  七维属性分配
                  <span
                    className={`points-badge ${remainingPoints === 0 ? 'complete' : remainingPoints < 0 ? 'error' : ''}`}
                  >
                    剩余 {remainingPoints} 点
                  </span>
                </h3>
                <p className="section-desc">基础值为6，调高消耗点数，调低可获得点数。极端值会触发对应天赋。</p>
                {errors.attributes && <p className="error-text center">{errors.attributes}</p>}

                <div className="attributes-grid new-style">
                  {(Object.keys(attributes) as Array<keyof InitialAttributes>)
                    .filter(key => key !== '福缘')
                    .map(key => {
                      // 获取当前属性触发的天赋
                      const triggeredForAttr = attributeTriggeredTraits.filter(
                        t => t.attributeThreshold?.attribute === key,
                      );
                      const attrCost = calculateAttributeCost(attributes[key]);

                      return (
                        <div key={key} className="attribute-card enhanced">
                          <div className="attr-header">
                            <span className="attr-name">{ATTRIBUTE_NAMES[key]}</span>
                            <span className="attr-value">{attributes[key]}</span>
                            <span className={`attr-cost ${attrCost > 0 ? 'positive' : attrCost < 0 ? 'negative' : ''}`}>
                              {attrCost > 0 ? `+${attrCost}` : attrCost < 0 ? attrCost : '±0'}
                            </span>
                          </div>
                          <p className="attr-desc">{ATTRIBUTE_DESCRIPTIONS[key]}</p>
                          <div className="attr-controls">
                            <button
                              type="button"
                              className="attr-btn minus"
                              onClick={() => setAttributeValue(key, attributes[key] - 1)}
                              disabled={attributes[key] <= MIN_ATTRIBUTE_VALUE}
                            >
                              −
                            </button>
                            <input
                              type="range"
                              className="attr-slider"
                              min={MIN_ATTRIBUTE_VALUE}
                              max={MAX_ATTRIBUTE_VALUE}
                              value={attributes[key]}
                              onChange={e => setAttributeValue(key, Number(e.target.value))}
                              disabled={isLoading}
                            />
                            <button
                              type="button"
                              className="attr-btn plus"
                              onClick={() => setAttributeValue(key, attributes[key] + 1)}
                              disabled={attributes[key] >= MAX_ATTRIBUTE_VALUE}
                            >
                              +
                            </button>
                          </div>
                          {/* 显示触发的天赋预览 */}
                          {triggeredForAttr.length > 0 && (
                            <div className="triggered-traits-preview">
                              {triggeredForAttr.map(trait => (
                                <span
                                  key={trait.name}
                                  className={`trait-tag ${getTraitType(trait) === '正面' ? 'positive' : 'negative'}`}
                                  title={trait.description}
                                >
                                  {trait.name}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                </div>

                {/* 福缘单独一行居中显示，但数值刻度与其他六维完全一致 */}
                <div className="luck-row">
                  {(() => {
                    // 获取福缘触发的天赋
                    const triggeredForLuck = attributeTriggeredTraits.filter(
                      t => t.attributeThreshold?.attribute === '福缘',
                    );
                    const luckCost = calculateAttributeCost(attributes.福缘);

                    return (
                      <div className="attribute-card enhanced luck-card">
                        <div className="attr-header">
                          <span className="attr-name">🍀 福缘</span>
                          <span className="attr-value">{attributes.福缘}</span>
                          <span className={`attr-cost ${luckCost > 0 ? 'positive' : luckCost < 0 ? 'negative' : ''}`}>
                            {luckCost > 0 ? `+${luckCost}` : luckCost < 0 ? luckCost : '±0'}
                          </span>
                        </div>
                        <p className="attr-desc">气运与造化，影响随机事件和奇遇概率</p>
                        <div className="attr-controls">
                          <button
                            type="button"
                            className="attr-btn minus"
                            onClick={() => setAttributeValue('福缘', attributes.福缘 - 1)}
                            disabled={attributes.福缘 <= MIN_ATTRIBUTE_VALUE}
                          >
                            −
                          </button>
                          <input
                            type="range"
                            className="attr-slider"
                            min={MIN_ATTRIBUTE_VALUE}
                            max={MAX_ATTRIBUTE_VALUE}
                            value={attributes.福缘}
                            onChange={e => setAttributeValue('福缘', Number(e.target.value))}
                            disabled={isLoading}
                          />
                          <button
                            type="button"
                            className="attr-btn plus"
                            onClick={() => setAttributeValue('福缘', attributes.福缘 + 1)}
                            disabled={attributes.福缘 >= MAX_ATTRIBUTE_VALUE}
                          >
                            +
                          </button>
                        </div>
                        {/* 显示触发的天赋预览 */}
                        {triggeredForLuck.length > 0 && (
                          <div className="triggered-traits-preview">
                            {triggeredForLuck.map(trait => (
                              <span
                                key={trait.name}
                                className={`trait-tag ${getTraitType(trait) === '正面' ? 'positive' : 'negative'}`}
                                title={trait.description}
                              >
                                {trait.name}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </div>
              </div>

              {/* 属性触发天赋预览 */}
              {attributeTriggeredTraits.length > 0 && (
                <div className="form-section glass-card">
                  <h3 className="section-title">
                    <span className="section-icon">🔮</span>
                    属性触发天赋预览
                  </h3>
                  <p className="section-desc">这些天赋由你的属性值自动触发，无法取消。</p>
                  <div className="triggered-traits-list">
                    {attributeTriggeredTraits.map(trait => (
                      <div
                        key={trait.name}
                        className={`trait-preview-card ${getTraitType(trait) === '正面' ? 'positive' : 'negative'}`}
                      >
                        <div className="trait-header">
                          <span className="trait-name">{trait.name}</span>
                        </div>
                        <p className="trait-desc">{trait.description}</p>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* 导航按钮 */}
              <div className="form-actions dual">
                <button
                  type="button"
                  className="back-step-btn"
                  data-wuxia-automation="setup-previous-step"
                  onClick={handlePrevStep}
                  disabled={isLoading}
                >
                  <span className="btn-arrow">←</span>
                  <span className="btn-text">上一步</span>
                </button>
                <button
                  type="button"
                  className="next-btn"
                  data-wuxia-automation="setup-next-step"
                  onClick={handleNextStep}
                  disabled={isLoading || !canProceedToNext}
                >
                  <span className="btn-text">下一步</span>
                  <span className="btn-arrow">→</span>
                  <div className="btn-glow" />
                </button>
              </div>
            </div>
          )}

          {/* ============================================ */}
          {/* 步骤3: 天赋选择 (以天赋洗炼为主视图) */}
          {/* ============================================ */}
          {currentStep === 'traits' && (
            <div className="step-content traits-step">
              {/* 模式切换选项卡 */}
              <div className="destiny-mode-nav">
                <button
                  type="button"
                  className={`mode-tab-btn ${activeTraitTab === 'divination' ? 'active' : ''}`}
                  onClick={() => setActiveTraitTab('divination')}
                >
                  <span className="tab-icon">🎲</span>
                  <span>天赋洗炼</span>
                  <span className="recommend-tag">推荐</span>
                </button>
                <button
                  type="button"
                  className={`mode-tab-btn ${activeTraitTab === 'manual' ? 'active' : ''}`}
                  onClick={() => setActiveTraitTab('manual')}
                >
                  <span className="tab-icon">📋</span>
                  <span>天赋自选</span>
                </button>
                <button
                  type="button"
                  className={`mode-tab-btn ${activeTraitTab === 'custom' ? 'active' : ''}`}
                  onClick={() => setActiveTraitTab('custom')}
                >
                  <span className="tab-icon">✏️</span>
                  <span>自定义天赋</span>
                </button>
              </div>

              {/* ================= 模式 1: 天赋洗炼 (默认主视图) ================= */}
              {activeTraitTab === 'divination' && (
                <div className="divination-board-section">
                  <div className="board-header">
                    <div className="board-title-group">
                      <span className="bagua-icon">🎲</span>
                      <h3 className="board-main-title">天赋洗炼盘</h3>
                    </div>
                    <div className={`blessing-status-badge ${freeBlessingUsed ? 'paid' : 'free'}`}>
                      {!freeBlessingUsed ? (
                        <>✨ 免费洗炼机会：尚存 1 次</>
                      ) : (
                        <>
                          洗炼消耗：
                          <span className="cost-highlight">{REROLL_POINT_COST} 点 / 次</span>
                        </>
                      )}
                    </div>
                  </div>

                  {/* 6张洗炼卡牌 */}
                  <div className="divination-cards-grid">
                    {boardTraits.map((trait, index) => {
                      if (!trait) return null;
                      const isEquipped = selectedTraits.includes(trait.name);
                      const rank = ('rank' in trait && trait.rank) ? trait.rank : '粗浅';
                      const isNegative = (trait.cost ?? 0) < 0;

                      return (
                        <div
                          key={`board-slot-${index}-${trait.name}`}
                          className={`divination-card rank-${rank} ${isNegative ? 'is-flaw' : ''} ${isEquipped ? 'selected' : ''} ${isRerolling ? 'spinning' : ''}`}
                          onClick={() => handleToggleEquipFromBoard(trait)}
                          role="button"
                          tabIndex={0}
                          title={isEquipped ? '点击取消选择该天赋' : '点击选择该天赋'}
                        >
                          <div className="card-top-bar">
                            <span className={`rank-seal rank-${rank}`}>
                              {`【${rank}】`}
                            </span>
                            {isEquipped && (
                              <span className="selected-indicator-badge">✓ 已选</span>
                            )}
                          </div>

                          <div className="card-middle-section">
                            <h4 className="card-title">{trait.name}</h4>
                            <div className="card-divider title-divider" />
                            <p className="card-desc">{trait.description}</p>
                          </div>

                          <div className="card-bottom-section">
                            <div className="card-divider" />
                            {/* 属性/折扣/返点标签（放到底部居中展示） */}
                            <div className="card-badges">
                              {isNegative && (
                                <span className="spec-pill refund-pill">
                                  💰 返还 +{Math.abs(trait.cost ?? 0)} 点
                                </span>
                              )}
                              {trait.attributeModifiers &&
                                Object.entries(trait.attributeModifiers).map(([attr, val]) => (
                                  <span
                                    key={attr}
                                    className={`spec-pill ${val > 0 ? 'positive-pill' : 'negative-pill'}`}
                                  >
                                    {attr} {val > 0 ? `+${val}%` : `${val}%`}
                                  </span>
                                ))}
                              {trait.discounts?.martialTypeDiscount &&
                                Object.entries(trait.discounts.martialTypeDiscount).map(([mType, disc]) => (
                                  <span key={mType} className="spec-pill positive-pill">
                                    {mType}消耗 -{Math.round(disc * 100)}%
                                  </span>
                                ))}
                              {trait.discounts?.globalUpgradeDiscount && (
                                <span className="spec-pill positive-pill">
                                  全功法 -{Math.round(trait.discounts.globalUpgradeDiscount * 100)}%
                                </span>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* 重新洗炼控制台 */}
                  <div className="divination-action-bar">
                    <button
                      type="button"
                      className="reroll-cta-btn"
                      disabled={isRerolling || (freeBlessingUsed && remainingPoints < REROLL_POINT_COST)}
                      onClick={handleRerollDivinationBoard}
                    >
                      <span className="cta-icon">🎲</span>
                      <span>重新洗炼</span>
                    </button>

                    <div
                      className={`action-tip ${freeBlessingUsed && remainingPoints < REROLL_POINT_COST ? 'warning' : ''}`}
                    >
                      {!freeBlessingUsed ? (
                        <>✨ 本次洗炼免费</>
                      ) : remainingPoints < REROLL_POINT_COST ? (
                        <>
                          ⚠️ 点数不足以洗炼（需 {REROLL_POINT_COST} 点）！可先选择负面天赋补充点数。
                        </>
                      ) : (
                        <>
                          消耗 {REROLL_POINT_COST} 点洗炼全部天赋（当前剩余可用 {remainingPoints} 点）
                        </>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {/* ================= 模式 2: 天赋自选 ================= */}
              {activeTraitTab === 'manual' && (
                <div className="form-section glass-card">
                  <h3 className="section-title">
                    <span className="section-icon">📋</span>
                    天赋自选
                    <span className={`points-badge ${remainingPoints >= 0 ? '' : 'error'}`}>
                      剩余 {remainingPoints} 点
                    </span>
                  </h3>
                  <p className="section-desc">正面天赋消耗点数，负面缺陷返还点数。点击卡片进行选择（最多选择 {MAX_EQUIPPED_TRAITS} 个）。</p>
                  {errors.traits && <p className="error-text center">{errors.traits}</p>}

                  {/* 搜索和筛选 */}
                  <div className="trait-filters">
                    <div className="search-wrapper">
                      <input
                        type="text"
                        className="trait-search"
                        placeholder="搜索天赋名称或描述..."
                        value={traitSearchQuery}
                        onChange={e => setTraitSearchQuery(e.target.value)}
                      />
                      <span className="search-icon">🔍</span>
                    </div>
                  </div>

                  {/* 天赋列表 */}
                  <div className="traits-scroll-container">
                    <div className="traits-grid selectable">
                      {CHARACTER_TRAITS.filter(trait => !trait.attributeThreshold)
                        .filter(trait => {
                          if (!traitSearchQuery) return true;
                          const query = traitSearchQuery.toLowerCase();
                          return (
                            trait.name.toLowerCase().includes(query) ||
                            trait.description.toLowerCase().includes(query)
                          );
                        })
                        .map(trait => {
                          const isSelected = selectedTraits.includes(trait.name);
                          const traitCost = trait.cost ?? 0;
                          const canAfford =
                            traitCost <= 0 || remainingPoints >= traitCost || isSelected;
                          const traitType = getTraitType(trait);

                          return (
                            <div
                              key={trait.name}
                              className={`trait-card selectable ${isSelected ? 'selected' : ''} ${traitType === '正面' ? 'positive' : traitType === '负面' ? 'negative' : 'neutral'} ${!canAfford ? 'disabled' : ''}`}
                              onClick={() => {
                                if (isSelected) {
                                  handleUnequipTrait(trait.name);
                                } else {
                                  if (selectedTraits.length >= MAX_EQUIPPED_TRAITS) {
                                    showNotification(
                                      'warning',
                                      `最多只能选择 ${MAX_EQUIPPED_TRAITS} 个天赋`,
                                    );
                                    return;
                                  }
                                  if (!canAfford) return;
                                  setSelectedTraits(prev => [...prev, trait.name]);
                                  if (traitCost < 0) {
                                    showNotification(
                                      'success',
                                      `已选择负面天赋「${trait.name}」，获得 +${Math.abs(traitCost)} 点数！`,
                                    );
                                  } else {
                                    showNotification('success', `已选择天赋「${trait.name}」`);
                                  }
                                }
                              }}
                            >
                              <div className="trait-header">
                                <span className="trait-name">{trait.name}</span>
                                <span
                                  className={`trait-cost ${traitCost > 0 ? 'cost' : traitCost < 0 ? 'gain' : ''}`}
                                >
                                  {traitCost > 0
                                    ? `-${traitCost}`
                                    : traitCost < 0
                                      ? `+${Math.abs(traitCost)}`
                                      : '0'}
                                </span>
                              </div>
                              <p className="trait-desc">{trait.description}</p>
                              {isSelected && (
                                <div className="selected-indicator">
                                  <span>✓</span>
                                </div>
                              )}
                            </div>
                          );
                        })}
                    </div>
                  </div>
                </div>
              )}

              {/* ================= 模式 3: 自定义天赋 ================= */}
              {activeTraitTab === 'custom' && (
                <div className="form-section glass-card">
                  <h3 className="section-title">
                    <span className="section-icon">✏️</span>
                    自定义天赋
                    <span className="trait-count">{customTraits.length} 个已保存</span>
                  </h3>
                  <p className="section-desc">创建自定义天赋，设置名称、描述和点数消耗。正数消耗点数，负数返还点数。</p>

                  {customTraits.length > 0 && (
                    <div className="custom-traits-list">
                      <h4 className="subsection-title">已保存的自定义天赋</h4>
                      <div className="traits-grid selectable custom-traits-scroll">
                        {customTraits.map(trait => {
                          const isSelected = selectedTraits.includes(trait.name);
                          const canAfford =
                            trait.cost <= 0 || remainingPoints >= trait.cost || isSelected;
                          const traitType =
                            trait.cost > 0 ? '正面' : trait.cost < 0 ? '负面' : '中性';

                          return (
                            <div
                              key={trait.id}
                              className={`trait-card selectable custom ${isSelected ? 'selected' : ''} ${traitType === '正面' ? 'positive' : traitType === '负面' ? 'negative' : 'neutral'} ${!canAfford ? 'disabled' : ''}`}
                              onClick={() => {
                                if (isSelected) {
                                  handleUnequipTrait(trait.name);
                                } else {
                                  if (selectedTraits.length >= MAX_EQUIPPED_TRAITS) {
                                    showNotification(
                                      'warning',
                                      `最多只能选择 ${MAX_EQUIPPED_TRAITS} 个天赋`,
                                    );
                                    return;
                                  }
                                  if (!canAfford) return;
                                  setSelectedTraits(prev => [...prev, trait.name]);
                                }
                              }}
                            >
                              <div className="trait-header">
                                <span className="trait-name">{trait.name}</span>
                                <span
                                  className={`trait-cost ${trait.cost > 0 ? 'cost' : trait.cost < 0 ? 'gain' : ''}`}
                                >
                                  {trait.cost > 0
                                    ? `-${trait.cost}`
                                    : trait.cost < 0
                                      ? `+${Math.abs(trait.cost)}`
                                      : '0'}
                                </span>
                              </div>
                              <p className="trait-desc">{trait.description}</p>
                              {isSelected && (
                                <div className="selected-indicator">
                                  <span>✓</span>
                                </div>
                              )}
                              <button
                                type="button"
                                className="delete-custom-trait-btn"
                                onClick={e => {
                                  e.stopPropagation();
                                  handleDeleteCustomTrait(trait.id, trait.name);
                                }}
                                title="删除此自定义天赋"
                              >
                                ✕
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* 添加自定义天赋表单 */}
                  {showCustomTraitForm ? (
                    <div className="custom-trait-form">
                      <h4 className="subsection-title">添加新天赋</h4>
                      <div className="form-row">
                        <div className="form-group">
                          <label className="form-label">天赋名称 *</label>
                          <div className="input-wrapper">
                            <input
                              type="text"
                              className="form-input"
                              value={newCustomTraitName}
                              onChange={e => setNewCustomTraitName(e.target.value)}
                              placeholder="例如：少林弟子"
                              maxLength={10}
                            />
                            <div className="input-glow" />
                          </div>
                        </div>
                        <div className="form-group">
                          <label className="form-label">点数消耗</label>
                          <div className="cost-input-wrapper">
                            <button
                              type="button"
                              className="cost-btn minus"
                              onClick={() => setNewCustomTraitCost(prev => prev - 1)}
                            >
                              −
                            </button>
                            <input
                              type="number"
                              className="form-input cost-input"
                              value={newCustomTraitCost}
                              onChange={e => setNewCustomTraitCost(Number(e.target.value))}
                            />
                            <button
                              type="button"
                              className="cost-btn plus"
                              onClick={() => setNewCustomTraitCost(prev => prev + 1)}
                            >
                              +
                            </button>
                          </div>
                          <span className="cost-hint">
                            {newCustomTraitCost > 0
                              ? `消耗 ${newCustomTraitCost} 点`
                              : newCustomTraitCost < 0
                                ? `返还 ${Math.abs(newCustomTraitCost)} 点`
                                : '不消耗点数'}
                          </span>
                        </div>
                      </div>
                      <div className="form-group">
                        <label className="form-label">天赋描述 *</label>
                        <div className="input-wrapper">
                          <textarea
                            className="form-textarea"
                            value={newCustomTraitDesc}
                            onChange={e => setNewCustomTraitDesc(e.target.value)}
                            placeholder="描述这个天赋的效果和背景..."
                            rows={2}
                          />
                          <div className="input-glow" />
                        </div>
                      </div>
                      <div className="custom-trait-actions">
                        <button
                          type="button"
                          className="cancel-btn"
                          onClick={() => {
                            setShowCustomTraitForm(false);
                            setNewCustomTraitName('');
                            setNewCustomTraitDesc('');
                            setNewCustomTraitCost(0);
                          }}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          className="save-trait-btn"
                          onClick={handleAddCustomTrait}
                        >
                          保存天赋
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="add-custom-trait-btn"
                      onClick={() => setShowCustomTraitForm(true)}
                    >
                      <span className="btn-icon">+</span>
                      <span className="btn-text">添加自定义天赋</span>
                    </button>
                  )}

                  <div className="custom-trait-input">
                    <h4 className="subsection-title">自由描述（可选）</h4>
                    <p className="hint-text">输入额外的天赋描述，AI 会根据描述为你生成相应的效果。</p>
                    <div className="input-wrapper">
                      <textarea
                        className="form-textarea"
                        value={customTraitInput}
                        onChange={e => setCustomTraitInput(e.target.value)}
                        placeholder="例如：我曾经在少林寺学过三年武功..."
                        rows={2}
                        disabled={isLoading}
                      />
                      <div className="input-glow" />
                    </div>
                  </div>
                </div>
              )}

              {/* 已选天赋卡槽 (置于主体操作区下方，上限5个) */}
              <div className="destiny-equipped-section">
                <div className="equipped-header">
                  <h4 className="equipped-title">
                    <span className="title-icon">✓</span>
                    <span>已选天赋</span>
                  </h4>
                  <div className="equipped-counter">
                    已选：
                    <span className="count-highlight">{selectedTraits.length}</span> / {MAX_EQUIPPED_TRAITS}
                  </div>
                </div>

                <div className="destiny-slots-grid">
                  {Array.from({ length: MAX_EQUIPPED_TRAITS }).map((_, slotIdx) => {
                    const traitName = selectedTraits[slotIdx];
                    if (!traitName) {
                      return (
                        <div key={`empty-slot-${slotIdx}`} className="destiny-slot empty">
                          <span className="slot-hollow-icon">◈</span>
                          <span>未选择</span>
                        </div>
                      );
                    }

                    const trait =
                      CHARACTER_TRAITS.find(t => t.name === traitName) ||
                      customTraits.find(t => t.name === traitName) ||
                      ({ name: traitName, rank: '粗浅', cost: 0 } as CharacterTrait);
                    const rank = ('rank' in trait && trait.rank) ? trait.rank : '粗浅';
                    const isNegative = (trait.cost ?? 0) < 0;

                    return (
                      <div
                        key={`filled-slot-${slotIdx}-${traitName}`}
                        className={`destiny-slot filled rank-${rank}`}
                      >
                        <div className="slot-top">
                          <span className={`slot-rank-tag rank-${rank}`}>
                            {rank}
                          </span>
                          <button
                            type="button"
                            className="unequip-btn"
                            onClick={() => handleUnequipTrait(traitName)}
                            title="取消选择"
                          >
                            ✕ 取消
                          </button>
                        </div>
                        <div className="slot-name" title={traitName}>
                          {traitName}
                        </div>
                        <div className="slot-bottom">
                          {isNegative && (
                            <span className="refund-badge">
                              +{Math.abs(trait.cost ?? 0)} 点数
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* 属性极值触发的先天属性禀赋 (不可取消，不占已选天赋卡槽) */}
              <div className="form-section glass-card">
                <h3 className="section-title">
                  <span className="section-icon">🔒</span>
                  属性触发天赋 (自动生效)
                  <span className="trait-count">{attributeTriggeredTraits.length} 个</span>
                </h3>
                <p className="section-desc">这些天赋由你的初始属性极值自然觉醒，终生伴随，不占用已选天赋名额。</p>
                {attributeTriggeredTraits.length > 0 ? (
                  <div className="traits-grid locked">
                    {attributeTriggeredTraits.map(trait => (
                      <div
                        key={trait.name}
                        className={`trait-card locked ${getTraitType(trait) === '正面' ? 'positive' : 'negative'}`}
                      >
                        <div className="trait-header">
                          <span className="trait-name">{trait.name}</span>
                        </div>
                        <p className="trait-desc">{trait.description}</p>
                        <div className="trait-lock-icon">🔒</div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="empty-hint">暂无属性触发的天赋</p>
                )}
              </div>

              {/* ================= 模式 3: 自定义天赋 ================= */}
              {activeTraitTab === 'custom' && (
                <div className="form-section glass-card">
                  <h3 className="section-title">
                    <span className="section-icon">✏️</span>
                    自定义天赋
                    <span className="trait-count">{customTraits.length} 个已保存</span>
                  </h3>
                  <p className="section-desc">创建自定义天赋，设置名称、描述和点数消耗。正数消耗点数，负数返还点数。</p>

                  {/* 已保存的自定义天赋列表 */}
                  {customTraits.length > 0 && (
                    <div className="custom-traits-list">
                      <h4 className="subsection-title">已保存的自定义天赋</h4>
                      <div className="traits-grid selectable custom-traits-scroll">
                        {customTraits.map(trait => {
                          const isSelected = selectedTraits.includes(trait.name);
                          const canAfford = trait.cost <= 0 || remainingPoints >= trait.cost || isSelected;
                          const traitType = trait.cost > 0 ? '正面' : trait.cost < 0 ? '负面' : '中性';

                          return (
                            <div
                              key={trait.id}
                              className={`trait-card selectable custom ${isSelected ? 'selected' : ''} ${traitType === '正面' ? 'positive' : traitType === '负面' ? 'negative' : 'neutral'} ${!canAfford ? 'disabled' : ''}`}
                              onClick={() => {
                                if (isSelected) {
                                  handleUnequipTrait(trait.name);
                                } else {
                                  if (selectedTraits.length >= MAX_EQUIPPED_TRAITS) {
                                    showNotification('warning', `天命卡槽已满（至多佩戴 ${MAX_EQUIPPED_TRAITS} 个天赋）`);
                                    return;
                                  }
                                  if (!canAfford) return;
                                  setSelectedTraits(prev => [...prev, trait.name]);
                                }
                              }}
                            >
                              <div className="trait-header">
                                <span className="trait-name">{trait.name}</span>
                                <span className={`trait-cost ${trait.cost > 0 ? 'cost' : trait.cost < 0 ? 'gain' : ''}`}>
                                  {trait.cost > 0 ? `-${trait.cost}` : trait.cost < 0 ? `+${Math.abs(trait.cost)}` : '0'}
                                </span>
                              </div>
                              <p className="trait-desc">{trait.description}</p>
                              {isSelected && (
                                <div className="selected-indicator">
                                  <span>✓</span>
                                </div>
                              )}
                              <button
                                type="button"
                                className="delete-custom-trait-btn"
                                onClick={e => {
                                  e.stopPropagation();
                                  handleDeleteCustomTrait(trait.id, trait.name);
                                }}
                                title="删除此自定义天赋"
                              >
                                ✕
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* 添加自定义天赋表单 */}
                  {showCustomTraitForm ? (
                    <div className="custom-trait-form">
                      <h4 className="subsection-title">添加新天赋</h4>
                      <div className="form-row">
                        <div className="form-group">
                          <label className="form-label">天赋名称 *</label>
                          <div className="input-wrapper">
                            <input
                              type="text"
                              className="form-input"
                              value={newCustomTraitName}
                              onChange={e => setNewCustomTraitName(e.target.value)}
                              placeholder="例如：少林弟子"
                              maxLength={10}
                            />
                            <div className="input-glow" />
                          </div>
                        </div>
                        <div className="form-group">
                          <label className="form-label">点数消耗</label>
                          <div className="cost-input-wrapper">
                            <button
                              type="button"
                              className="cost-btn minus"
                              onClick={() => setNewCustomTraitCost(prev => prev - 1)}
                            >
                              −
                            </button>
                            <input
                              type="number"
                              className="form-input cost-input"
                              value={newCustomTraitCost}
                              onChange={e => setNewCustomTraitCost(Number(e.target.value))}
                            />
                            <button
                              type="button"
                              className="cost-btn plus"
                              onClick={() => setNewCustomTraitCost(prev => prev + 1)}
                            >
                              +
                            </button>
                          </div>
                          <span className="cost-hint">
                            {newCustomTraitCost > 0
                              ? `消耗 ${newCustomTraitCost} 点`
                              : newCustomTraitCost < 0
                                ? `返还 ${Math.abs(newCustomTraitCost)} 点`
                                : '不消耗点数'}
                          </span>
                        </div>
                      </div>
                      <div className="form-group">
                        <label className="form-label">天赋描述 *</label>
                        <div className="input-wrapper">
                          <textarea
                            className="form-textarea"
                            value={newCustomTraitDesc}
                            onChange={e => setNewCustomTraitDesc(e.target.value)}
                            placeholder="描述这个天赋的效果和背景..."
                            rows={2}
                          />
                          <div className="input-glow" />
                        </div>
                      </div>
                      <div className="custom-trait-actions">
                        <button
                          type="button"
                          className="cancel-btn"
                          onClick={() => {
                            setShowCustomTraitForm(false);
                            setNewCustomTraitName('');
                            setNewCustomTraitDesc('');
                            setNewCustomTraitCost(0);
                          }}
                        >
                          取消
                        </button>
                        <button type="button" className="save-trait-btn" onClick={handleAddCustomTrait}>
                          保存天赋
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button type="button" className="add-custom-trait-btn" onClick={() => setShowCustomTraitForm(true)}>
                      <span className="btn-icon">+</span>
                      <span className="btn-text">添加自定义天赋</span>
                    </button>
                  )}

                  {/* 旧版自定义天赋描述输入 - 保留用于 AI 解析 */}
                  <div className="custom-trait-input">
                    <h4 className="subsection-title">自由描述（可选）</h4>
                    <p className="hint-text">输入额外的天赋描述，AI 会根据描述为你生成相应的效果。</p>
                    <div className="input-wrapper">
                      <textarea
                        className="form-textarea"
                        value={customTraitInput}
                        onChange={e => setCustomTraitInput(e.target.value)}
                        placeholder="例如：我曾经在少林寺学过三年武功..."
                        rows={2}
                        disabled={isLoading}
                      />
                      <div className="input-glow" />
                    </div>
                  </div>
                </div>
              )}

              {/* 导航按钮 */}
              <div className="form-actions dual">
                <button
                  type="button"
                  className="back-step-btn"
                  data-wuxia-automation="setup-previous-step"
                  onClick={handlePrevStep}
                  disabled={isLoading}
                >
                  <span className="btn-arrow">←</span>
                  <span className="btn-text">上一步</span>
                </button>
                <button
                  type="button"
                  className="next-btn"
                  data-wuxia-automation="setup-next-step"
                  onClick={handleNextStep}
                  disabled={isLoading || !canProceedToNext}
                >
                  <span className="btn-text">下一步</span>
                  <span className="btn-arrow">→</span>
                  <div className="btn-glow" />
                </button>
              </div>
            </div>
          )}

          {/* ============================================ */}
          {/* 步骤4: 武功选择 */}
          {/* ============================================ */}
          {currentStep === 'martial' && (
            <div className="step-content martial-step">
              <div className="martial-selection-summary">
                <div className="martial-selection-heading">
                  <span className="martial-selection-kicker">已习武学</span>
                  <strong>{selectedMartialArts.length} 门</strong>
                </div>
                <div className="selected-martial-list compact">
                  {selectedMartialArts.length > 0 ? (
                    selectedMartialArts.map(artName => {
                      const art = martialArtsDatabase.find(item => item.功法名称 === artName);
                      const isDrawn = drawnMartialArts.includes(artName);
                      return (
                        <div key={artName} className={'selected-martial-item ' + (isDrawn ? 'drawn locked' : '')}>
                          <span className="martial-name">{artName}</span>
                          {art?.功法品阶 && (
                            <span className={'martial-rank rank-' + art.功法品阶}>{art.功法品阶}</span>
                          )}
                          {isDrawn ? (
                            <span className="lock-icon" title="武缘获得，不可移除">🔒</span>
                          ) : (
                            <button
                              type="button"
                              className="remove-btn"
                              aria-label={'移除' + artName}
                              onClick={() => setSelectedMartialArts(prev => prev.filter(name => name !== artName))}
                            >
                              ✕
                            </button>
                          )}
                        </div>
                      );
                    })
                  ) : (
                    <span className="martial-selection-empty">尚未习得武功</span>
                  )}
                </div>
                <div className={'martial-selection-points ' + (remainingPoints < 0 ? 'error' : '')}>
                  <span>剩余</span>
                  <strong>{remainingPoints}</strong>
                  <span>点</span>
                </div>
              </div>

              <div className="form-section glass-card martial-fate-section">
                <div className="martial-fate-header">
                  <div>
                    <span className="martial-fate-kicker">江湖机缘</span>
                    <h3 className="section-title">
                      <span className="section-icon">🎴</span>
                      武缘三择一
                    </h3>
                  </div>
                  <span className="martial-fate-cost">固定 {MARTIAL_ARTS_DRAW_COST} 点 / 次</span>
                </div>
                <p className="section-desc">
                  每次寻访固定消耗 {MARTIAL_ARTS_DRAW_COST} 点，随机显现最多 {MARTIAL_FATE_CHOICE_COUNT} 门武功。
                  最多承下一门，也可以全部放弃；选中的武功会锁定，不再追加品阶点数。
                </p>

                {martialFateCandidateArts.length > 0 ? (
                  <>
                    <div className="martial-fate-pending">
                      <div className="martial-fate-pending-copy">
                        <span>本次武缘已支付 {MARTIAL_ARTS_DRAW_COST} 点</span>
                        <strong>可承下一门，也可全部放弃后继续前行</strong>
                      </div>
                      <button type="button" className="abandon-martial-fate-btn" onClick={handleAbandonMartialFate}>
                        放弃本次武缘
                      </button>
                    </div>
                    <div className="martial-fate-grid">
                      {martialFateCandidateArts.map(art => (
                        <article
                          key={art.功法名称}
                          className={'martial-fate-card rank-' + art.功法品阶}
                          data-wuxia-automation="martial-fate-candidate"
                          data-wuxia-martial-name={art.功法名称}
                        >
                          <div className="martial-fate-card-top">
                            <span className={'martial-rank rank-' + art.功法品阶}>{art.功法品阶}</span>
                            <span className="martial-type">{art.类型}</span>
                          </div>
                          <h4>{art.功法名称}</h4>
                          <p>{art.功法描述 || '江湖传承，招式与心法尚待亲身参悟。'}</p>
                          <button
                            type="button"
                            className="accept-martial-fate-btn"
                            onClick={() => handleAcceptMartialFate(art.功法名称)}
                          >
                            承此武缘
                          </button>
                        </article>
                      ))}
                    </div>
                  </>
                ) : (
                  <div className="martial-fate-call">
                    <div className="martial-fate-call-copy">
                      <strong>寻访一次，显现三门武功</strong>
                      <span>
                        当前可寻访 {availableMartialFateArts.length} 门 · 费用固定 {MARTIAL_ARTS_DRAW_COST} 点
                      </span>
                    </div>
                    <button
                      type="button"
                      className="seek-martial-fate-btn"
                      disabled={
                        martialArtsLoading ||
                        remainingPoints < MARTIAL_ARTS_DRAW_COST ||
                        availableMartialFateArts.length === 0
                      }
                      onClick={handleSeekMartialFate}
                    >
                      <span>寻访武缘</span>
                      <b>-{MARTIAL_ARTS_DRAW_COST} 点</b>
                    </button>
                  </div>
                )}
              </div>

              <div className="form-section glass-card">
                <h3 className="section-title">
                  <span className="section-icon">⚔️</span>
                  按谱择学
                  <span className={'points-badge ' + (remainingPoints >= 0 ? '' : 'error')}>
                    剩余 {remainingPoints} 点
                  </span>
                </h3>
                <p className="section-desc">知道自己想学什么时，可直接按谱选择；按武功品阶正常消耗点数，也可以随时取消返还。</p>
                {errors.martial && <p className="error-text center">{errors.martial}</p>}

                <div className="martial-filters">
                  <div className="filter-tabs">
                    <button
                      type="button"
                      className={'filter-tab ' + (martialArtsFilter === 'all' ? 'active' : '')}
                      onClick={() => setMartialArtsFilter('all')}
                    >
                      全部
                    </button>
                    {(['粗浅', '传家', '上乘', '镇派', '绝世'] as MartialArtsRank[]).map(rank => (
                      <button
                        key={rank}
                        type="button"
                        className={'filter-tab ' + (martialArtsFilter === rank ? 'active' : '')}
                        onClick={() => setMartialArtsFilter(rank)}
                      >
                        {rank} ({RANK_POINT_COST[rank]}点)
                      </button>
                    ))}
                  </div>
                  <div className="search-wrapper">
                    <input
                      type="text"
                      className="martial-search"
                      placeholder="搜索武功名称..."
                      value={martialArtsSearch}
                      onChange={e => setMartialArtsSearch(e.target.value)}
                    />
                    <span className="search-icon">🔍</span>
                  </div>
                </div>

                {martialArtsLoading ? (
                  <div className="loading-hint">正在加载武功数据库...</div>
                ) : (
                  <div className="martial-scroll-container">
                    <div className="martial-arts-grid">
                      {martialArtsDatabase
                        .filter(art => {
                          if (martialArtsFilter !== 'all' && art.功法品阶 !== martialArtsFilter) return false;
                          if (martialArtsSearch && !art.功法名称.includes(martialArtsSearch)) return false;
                          return true;
                        })
                        .map(art => {
                          const isSelected = selectedMartialArts.includes(art.功法名称);
                          const isDrawn = drawnMartialArts.includes(art.功法名称);
                          const cost = RANK_POINT_COST[art.功法品阶];
                          const restriction = checkMartialArtTraitRestriction(art.类型, allActiveTraitNames);
                          const isRestricted = Boolean(restriction);
                          const canAfford = !isRestricted && (remainingPoints >= cost || isSelected);

                          return (
                            <div
                              key={art.功法名称}
                              className={
                                'martial-card ' +
                                (isSelected ? 'selected ' : '') +
                                (isDrawn ? 'drawn locked ' : '') +
                                (isRestricted ? 'restricted disabled ' : '') +
                                'rank-' +
                                art.功法品阶 +
                                (!canAfford && !isSelected ? ' disabled' : '')
                              }
                              onClick={() => {
                                if (isDrawn) return;
                                if (isRestricted) {
                                  showNotification('error', '受天赋限制无法选择「' + art.功法名称 + '」：' + restriction);
                                  return;
                                }
                                if (!canAfford && !isSelected) return;
                                if (isSelected) {
                                  setSelectedMartialArts(prev => prev.filter(name => name !== art.功法名称));
                                } else {
                                  setSelectedMartialArts(prev => [...prev, art.功法名称]);
                                }
                              }}
                            >
                              <div className="martial-header">
                                <span className="martial-name">{art.功法名称}</span>
                                <span className={'martial-rank rank-' + art.功法品阶}>{art.功法品阶}</span>
                              </div>
                              <span className="martial-type">{art.类型}</span>
                              {isRestricted && <div className="martial-restricted-tag">🚫 {restriction}</div>}
                              <p className="martial-desc">{art.功法描述?.slice(0, 50)}...</p>
                              <span className="martial-cost">
                                {isDrawn ? '武缘所得' : isRestricted ? '无法修炼' : '-' + cost + '点'}
                              </span>
                              {isSelected && (
                                <div className="selected-indicator">
                                  <span>{isDrawn ? '🔒' : '✓'}</span>
                                </div>
                              )}
                            </div>
                          );
                        })}
                    </div>
                  </div>
                )}
              </div>

              <div className="form-actions dual">
                <button
                  type="button"
                  className="back-step-btn"
                  data-wuxia-automation="setup-previous-step"
                  onClick={handlePrevStep}
                  disabled={isLoading}
                >
                  <span className="btn-arrow">←</span>
                  <span className="btn-text">上一步</span>
                </button>
                <button
                  type="button"
                  className="next-btn"
                  data-wuxia-automation="setup-next-step"
                  onClick={handleNextStep}
                  disabled={isLoading || !canProceedToNext}
                >
                  <span className="btn-text">下一步</span>
                  <span className="btn-arrow">→</span>
                  <div className="btn-glow" />
                </button>
              </div>
            </div>
          )}

          {/* ============================================ */}
          {/* 步骤5: 出身选择 */}
          {/* ============================================ */}
          {currentStep === 'origin' && (
            <div className="step-content origin-step">
              {/* 出身选择卡片 */}
              <div className="form-section glass-card">
                <h3 className="section-title">
                  <span className="section-icon">🏠</span>
                  选择出身
                  {selectedOriginDetails && (
                    <span className={`realm-badge realm-${realmMajor(selectedOriginDetails.realm)}`}>
                      {selectedOriginDetails.realm}
                    </span>
                  )}
                </h3>
                <p className="section-desc">出身决定了你的初始身份、背景故事和起始境界。不同出身对应不同的武学起点。</p>
                {errors.origin && <p className="error-text center">{errors.origin}</p>}

                {/* 出身类别筛选 */}
                <div className="origin-category-filter">
                  <button
                    type="button"
                    className={`category-tab ${originCategoryFilter === 'all' ? 'active' : ''}`}
                    onClick={() => setOriginCategoryFilter('all')}
                  >
                    全部
                  </button>
                  {(['江湖门派', '世家豪门', '平民百姓', '特殊身份', '自定义'] as OriginCategory[]).map(category => (
                    <button
                      key={category}
                      type="button"
                      className={`category-tab ${originCategoryFilter === category ? 'active' : ''}`}
                      onClick={() => setOriginCategoryFilter(category)}
                    >
                      {category}
                    </button>
                  ))}
                </div>

                {/* 出身列表 - 按类别分组显示 */}
                <div className="origin-scroll-container">
                  <div className="origin-grid">
                    {ORIGIN_OPTIONS.filter(
                      origin => originCategoryFilter === 'all' || origin.category === originCategoryFilter,
                    ).map(origin => (
                      <div
                        key={origin.id}
                        className={`origin-card ${selectedOrigin === origin.id ? 'selected' : ''} category-${origin.category}`}
                        onClick={() => setSelectedOrigin(origin.id)}
                      >
                        <div className="origin-header">
                          <span className="origin-icon">{origin.icon}</span>
                          <span className="origin-name">{origin.name}</span>
                        </div>
                        <span className={`origin-realm realm-${realmMajor(origin.realm)}`}>{origin.realm}</span>
                        <p className="origin-desc">{origin.description}</p>

                        {/* 显示出身自带的功法 */}
                        {origin.martial_arts && origin.martial_arts.length > 0 && (
                          <div className="origin-bonuses">
                            <div className="bonus-label">🥋 初始功法:</div>
                            <div className="bonus-items">
                              {origin.martial_arts.map((art, idx) => (
                                <span key={idx} className="bonus-item martial-art">
                                  {art.name} ({art.mastery})
                                </span>
                              ))}
                            </div>
                          </div>
                        )}

                        {/* 显示出身自带的物品 */}
                        {origin.items && Object.keys(origin.items).length > 0 && (
                          <div className="origin-bonuses">
                            <div className="bonus-label">🎒 初始物品:</div>
                            <div className="bonus-items">
                              {Object.entries(origin.items).map(([itemName, itemInfo]) => (
                                <span key={itemName} className="bonus-item item">
                                  {itemName} x{itemInfo.数量}
                                </span>
                              ))}
                            </div>
                          </div>
                        )}

                        <span className="origin-category-tag">{origin.category}</span>
                        {selectedOrigin === origin.id && (
                          <div className="selected-indicator">
                            <span>✓</span>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>

                {/* 自定义出身 */}
                {selectedOrigin === 'custom' && (
                  <div className="custom-origin-section">
                    <div className="custom-origin-heading">
                      <div>
                        <span className="custom-origin-kicker">自定义身份</span>
                        <h4 className="subsection-title">自定义出身设置</h4>
                        <p>大境界与小阶段分开选择，避免所有完整境界挤在同一个长列表里。</p>
                      </div>
                      <span className={`custom-origin-realm-badge realm-${realmMajor(customRealm)}`}>{customRealm}</span>
                    </div>
                    <div className="custom-origin-fields">

                    {/* 自定义境界选择 */}
                    <div className="form-group custom-origin-field">
                      <label className="form-label">起始境界</label>
                      <div className="custom-realm-selectors">
                        <div className="custom-realm-select">
                          <label className="compact-field-label" htmlFor="custom-origin-realm-major">大境界</label>
                          <div className="select-wrapper">
                            <select
                              id="custom-origin-realm-major"
                              className="setup-select"
                              aria-label="大境界"
                              value={realmMajor(customRealm)}
                              onChange={e => {
                                const nextMajor = e.target.value;
                                const sameMajorRealms = REALM_LEVELS.filter(realm => realmMajor(realm) === nextMajor);
                                const currentStage = getRealmStageLabel(customRealm);
                                const sameStageRealm = sameMajorRealms.find(
                                  realm => getRealmStageLabel(realm) === currentStage,
                                );
                                setCustomRealm((sameStageRealm || sameMajorRealms[0]) as RealmLevel);
                              }}
                              disabled={isLoading}
                            >
                              {REALM_MAJOR_OPTIONS.map(major => (
                                <option key={major} value={major}>{major}</option>
                              ))}
                            </select>
                            <span className="select-chevron" aria-hidden="true">⌄</span>
                          </div>
                        </div>
                        <div className="custom-realm-select">
                          <label className="compact-field-label" htmlFor="custom-origin-realm-stage">小境界</label>
                          <div className="select-wrapper">
                            <select
                              id="custom-origin-realm-stage"
                              className="setup-select"
                              aria-label="小境界"
                              value={customRealm}
                              onChange={e => setCustomRealm(e.target.value as RealmLevel)}
                              disabled={
                                isLoading ||
                                REALM_LEVELS.filter(realm => realmMajor(realm) === realmMajor(customRealm)).length <= 1
                              }
                            >
                              {REALM_LEVELS.filter(realm => realmMajor(realm) === realmMajor(customRealm)).map(realm => (
                                <option key={realm} value={realm}>{getRealmStageLabel(realm)}</option>
                              ))}
                            </select>
                            <span className="select-chevron" aria-hidden="true">⌄</span>
                          </div>
                        </div>
                      </div>
                      <p className="realm-hint">
                        当前 <strong>{customRealm}</strong> · 起始修为 <strong>{REALM_CULTIVATION_MAP[customRealm] ?? 0}</strong>
                      </p>
                    </div>

                    {/* 自定义出身描述 */}
                    <div className="form-group custom-origin-field custom-origin-story">
                      <label className="form-label">出身背景描述</label>
                      <div className="input-wrapper">
                        <textarea
                          className="form-textarea"
                          value={customOrigin}
                          onChange={e => setCustomOrigin(e.target.value)}
                          placeholder="描述你的出身背景，例如：曾是某大派的弃徒，因故流落江湖..."
                          rows={3}
                          disabled={isLoading}
                        />
                        <div className="input-glow" />
                      </div>
                    </div>
                    </div>
                  </div>
                )}
              </div>

              {/* 时间地点选择 */}
              <div className="form-section glass-card">
                <h3 className="section-title">
                  <span className="section-icon">📍</span>
                  开局时间地点
                </h3>
                <p className="section-desc">选择故事开始的时间和地点。</p>

                <div className="opening-mode-switch" role="group" aria-label="开局方式">
                  <button
                    type="button"
                    className={`opening-mode-option ${useEventLocation ? 'active' : ''}`}
                    aria-pressed={useEventLocation}
                    onClick={() => setUseEventLocation(true)}
                  >
                    <span className="opening-mode-icon">卷</span>
                    <span className="opening-mode-copy">
                      <strong>预设事件</strong>
                      <small>从既有江湖事件切入</small>
                    </span>
                  </button>
                  <button
                    type="button"
                    className={`opening-mode-option ${!useEventLocation ? 'active' : ''}`}
                    aria-pressed={!useEventLocation}
                    onClick={() => setUseEventLocation(false)}
                  >
                    <span className="opening-mode-icon">定</span>
                    <span className="opening-mode-copy">
                      <strong>自定义时间地点</strong>
                      <small>自定年月日与三级地点</small>
                    </span>
                  </button>
                </div>

                {useEventLocation ? (
                  <div className="event-select-section">
                    {/* 作品分卷筛选 Tab */}
                    <div className="event-work-filter" role="tablist" aria-label="作品分卷筛选">
                      {eventWorkOptions.map(tab => (
                        <button
                          key={tab.key}
                          type="button"
                          role="tab"
                          className={`event-tab ${eventWorkFilter === tab.key ? 'active' : ''}`}
                          aria-selected={eventWorkFilter === tab.key}
                          onClick={() => setEventWorkFilter(tab.key)}
                        >
                          <span className="tab-label">{tab.label}</span>
                          <span className="tab-count">({tab.count})</span>
                        </button>
                      ))}
                    </div>

                    {/* 事件搜索框 */}
                    <div className="search-wrapper event-search-wrapper">
                      <input
                        type="text"
                        className="event-search"
                        data-wuxia-automation="opening-event-search"
                        placeholder="搜索事件名称或地点..."
                        value={eventSearchQuery}
                        onChange={e => setEventSearchQuery(e.target.value)}
                      />
                      <span className="search-icon">🔍</span>
                      {(eventSearchQuery || eventWorkFilter !== 'all') && (
                        <span className="search-result-count">
                          找到 {filteredStoryEvents.length} 个事件
                        </span>
                      )}
                    </div>
                    {/* 事件列表滚动容器 */}
                    <div className="event-scroll-container">
                      <div className="event-select">
                        {paginatedStoryEvents.length > 0 ? (
                          paginatedStoryEvents.map(event => (
                            <div
                              key={event.id}
                              className={`event-card ${selectedEventId === event.id ? 'selected' : ''}`}
                              data-wuxia-automation="opening-event"
                              data-wuxia-event-id={event.id}
                              data-wuxia-event-name={event.name}
                              data-wuxia-event-selected={selectedEventId === event.id ? 'true' : 'false'}
                              onClick={() => setSelectedEventId(event.id)}
                            >
                              <span className="event-name">{event.name}</span>
                              <span className="event-time">
                                {event.year}年{event.month}月{event.day}日
                                {event.hour !== undefined ? `${event.hour}时00分` : '11时00分'}
                              </span>
                              <span className="event-location">{event.location}</span>
                              {selectedEventId === event.id && (
                                <div className="selected-indicator">
                                  <span>✓</span>
                                </div>
                              )}
                            </div>
                          ))
                        ) : (
                          <div className="empty-event-hint">
                            未找到匹配的开局事件
                          </div>
                        )}
                      </div>
                    </div>
                    {totalEventPages > 1 && (
                      <div
                        className="event-pagination"
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '0.5rem',
                          marginTop: '0.5rem',
                          fontSize: '0.82rem',
                        }}
                      >
                        <button
                          type="button"
                          className="event-tab"
                          disabled={safeEventPage <= 1}
                          onClick={() => setEventPage(prev => Math.max(1, prev - 1))}
                        >
                          上一页
                        </button>
                        <span>
                          第 {safeEventPage} / {totalEventPages} 页（共 {filteredStoryEvents.length} 条）
                        </span>
                        <button
                          type="button"
                          className="event-tab"
                          disabled={safeEventPage >= totalEventPages}
                          onClick={() => setEventPage(prev => Math.min(totalEventPages, prev + 1))}
                        >
                          下一页
                        </button>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="custom-opening-editor">
                    <div className="custom-opening-intro">
                      <div>
                        <span className="custom-opening-kicker">自定开局</span>
                        <strong>时间与地点</strong>
                      </div>
                      <span>天龙约 1092 · 射雕约 1200 · 神雕约 1238</span>
                    </div>

                    <div className="opening-time-grid">
                      <div className="form-group">
                        <label className="form-label" htmlFor="opening-year">年份</label>
                        <input
                          id="opening-year"
                          type="number"
                          className="form-input"
                          value={customYear}
                          onChange={e => setCustomYear(Number(e.target.value))}
                          min={1000}
                          max={2000}
                        />
                      </div>
                      <div className="form-group">
                        <label className="form-label" htmlFor="opening-month">月份</label>
                        <input
                          id="opening-month"
                          type="number"
                          className="form-input"
                          value={customMonth}
                          onChange={e => setCustomMonth(Number(e.target.value))}
                          min={1}
                          max={12}
                        />
                      </div>
                      <div className="form-group">
                        <label className="form-label" htmlFor="opening-day">日期</label>
                        <input
                          id="opening-day"
                          type="number"
                          className="form-input"
                          value={customDay}
                          onChange={e => setCustomDay(Number(e.target.value))}
                          min={1}
                          max={30}
                        />
                      </div>
                    </div>

                    <div className="location-cascade">
                      <div className="location-cascade-title">
                        <span>三级地点</span>
                        <small>地点来自《武侠地点表》，不再允许自由输入前三段。</small>
                      </div>
                      <div className="location-cascade-grid">
                        <div className="form-group">
                          <label className="form-label" htmlFor="opening-area">一级大域</label>
                          <div className="select-wrapper">
                            <select
                              id="opening-area"
                              className="setup-select"
                              aria-label="一级大域"
                              value={customArea}
                              onChange={e => {
                                const area = e.target.value;
                                const regions = Object.keys(LOCATION_TABLE[area] ?? {});
                                const region = regions[0] ?? '';
                                const place = region ? LOCATION_TABLE[area]?.[region]?.[0] ?? '' : '';
                                setCustomArea(area);
                                setCustomRegion(region);
                                setCustomPlace(place);
                              }}
                            >
                              {LOCATION_AREA_OPTIONS.map(area => (
                                <option key={area} value={area}>{area}</option>
                              ))}
                            </select>
                            <span className="select-chevron" aria-hidden="true">⌄</span>
                          </div>
                        </div>
                        <div className="form-group">
                          <label className="form-label" htmlFor="opening-region">二级区域</label>
                          <div className="select-wrapper">
                            <select
                              id="opening-region"
                              className="setup-select"
                              aria-label="二级区域"
                              value={customRegion}
                              onChange={e => {
                                const region = e.target.value;
                                setCustomRegion(region);
                                setCustomPlace(LOCATION_TABLE[customArea]?.[region]?.[0] ?? '');
                              }}
                            >
                              {customRegionOptions.map(region => (
                                <option key={region} value={region}>{region}</option>
                              ))}
                            </select>
                            <span className="select-chevron" aria-hidden="true">⌄</span>
                          </div>
                        </div>
                        <div className="form-group">
                          <label className="form-label" htmlFor="opening-place">三级地点</label>
                          <div className="select-wrapper">
                            <select
                              id="opening-place"
                              className="setup-select"
                              aria-label="三级地点"
                              value={customPlace}
                              onChange={e => setCustomPlace(e.target.value)}
                            >
                              {customPlaceOptions.map(place => (
                                <option key={place} value={place}>{place}</option>
                              ))}
                            </select>
                            <span className="select-chevron" aria-hidden="true">⌄</span>
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className="opening-location-preview">
                      <span>开局地点</span>
                      <strong>{customLocation}</strong>
                    </div>
                    {errors.location && <p className="error-text">{errors.location}</p>}
                  </div>
                )}
              </div>

              {/* 导航按钮 */}
              <div className="form-actions dual">
                <button
                  type="button"
                  className="back-step-btn"
                  data-wuxia-automation="setup-previous-step"
                  onClick={handlePrevStep}
                  disabled={isLoading}
                >
                  <span className="btn-arrow">←</span>
                  <span className="btn-text">上一步</span>
                </button>
                <button
                  type="button"
                  className="next-btn"
                  data-wuxia-automation="setup-next-step"
                  onClick={handleNextStep}
                  disabled={isLoading}
                >
                  <span className="btn-text">下一步</span>
                  <span className="btn-arrow">→</span>
                  <div className="btn-glow" />
                </button>
              </div>
            </div>
          )}

          {/* ============================================ */}
          {/* 步骤6: 身份设置 */}
          {/* ============================================ */}
          {currentStep === 'identity' && (
            <div className="step-content identity-step">
              {/* 基础信息 */}
              <div className="form-section glass-card">
                <h3 className="section-title">
                  <span className="section-icon">👤</span>
                  侠客身份
                </h3>
                <p className="section-desc">设置你的侠客名号和基础信息。</p>

                <div className="identity-form">
                  <div className="form-row">
                    <div className="form-group">
                      <label className="form-label">侠客名号 *</label>
                      <div className="input-wrapper">
                        <input
                          type="text"
                          className="form-input"
                          value={name}
                          onChange={e => setName(e.target.value)}
                          placeholder="请输入名号..."
                          maxLength={10}
                        />
                        <div className="input-glow" />
                      </div>
                      {errors.name && <p className="error-text">{errors.name}</p>}
                    </div>
                    <div className="form-group">
                      <label className="form-label">性别</label>
                      <div className="gender-toggle">
                        <button
                          type="button"
                          className={`gender-btn ${gender === '男' ? 'active' : ''}`}
                          onClick={() => setGender('男')}
                        >
                          男
                        </button>
                        <button
                          type="button"
                          className={`gender-btn ${gender === '女' ? 'active' : ''}`}
                          onClick={() => setGender('女')}
                        >
                          女
                        </button>
                      </div>
                    </div>
                    <div className="form-group">
                      <label className="form-label">年龄</label>
                      <input
                        type="number"
                        className="form-input"
                        value={age}
                        onChange={e => setAge(Number(e.target.value))}
                        min={10}
                        max={100}
                      />
                      {errors.age && <p className="error-text">{errors.age}</p>}
                    </div>
                  </div>

                  <div className="form-group avatar-form-group">
                    <label className="form-label">头像</label>
                    <div className="setup-avatar-panel">
                      <div className="setup-avatar-preview">
                        {selectedAvatarSource.src ? (
                          <AvatarImage
                            src={selectedAvatarSource.src}
                            alt="当前头像"
                            objectPosition={selectedAvatarSource.objectPosition}
                            rasterMode="square"
                          />
                        ) : (
                          <span>{selectedAvatarSource.fallbackInitial}</span>
                        )}
                        <div className="setup-avatar-preview-copy">
                          <strong>{selectedAvatarSource.label}</strong>
                          <small>{selectedAvatarSource.source === 'custom' ? '自定义头像' : '当前选择'}</small>
                        </div>
                      </div>

                      <div className="setup-avatar-grid" aria-label="选择头像">
                        {genderAvatarOptions.map(avatar => {
                          const avatarRef = toPresetAvatarRef(avatar.id);
                          const isSelected = selectedAvatarRef === avatarRef;

                          return (
                            <button
                              key={avatar.id}
                              type="button"
                              className={`setup-avatar-choice ${isSelected ? 'is-selected' : ''}`}
                              onClick={() => handlePresetAvatarSelect(avatar.id)}
                              aria-pressed={isSelected}
                            >
                              <AvatarImage
                                src={avatar.src}
                                alt={avatar.label}
                                objectPosition={avatar.objectPosition}
                                rasterMode="square"
                              />
                              <span>{avatar.label}</span>
                            </button>
                          );
                        })}

                        <label
                          className={`setup-avatar-choice upload ${selectedAvatarSource.source === 'custom' ? 'is-selected' : ''}`}
                        >
                          <input ref={avatarFileInputRef} type="file" accept="image/*" onChange={handleAvatarUpload} />
                          <span className="setup-avatar-upload-mark">+</span>
                          <span>上传头像</span>
                        </label>
                      </div>
                    </div>
                  </div>

                  <div className="form-group">
                    <label className="form-label">
                      外貌描述
                      <span className="label-hint">
                        （基于风姿{attributes.风姿}、臂力{attributes.臂力}和根骨{attributes.根骨}生成）
                      </span>
                    </label>
                    <div className="input-with-btn">
                      <div className="input-wrapper">
                        <textarea
                          className="form-textarea"
                          value={appearance}
                          onChange={e => setAppearance(e.target.value)}
                          placeholder="描述你的外貌和身材特征..."
                          rows={3}
                        />
                        <div className="input-glow" />
                      </div>
                      <button type="button" className="random-btn" onClick={randomAppearance}>
                        🎲 随机
                      </button>
                    </div>
                    {errors.appearance && <p className="error-text">{errors.appearance}</p>}
                  </div>
                </div>
              </div>

              {/* 导航按钮 */}
              <div className="form-actions dual">
                <button
                  type="button"
                  className="back-step-btn"
                  data-wuxia-automation="setup-previous-step"
                  onClick={handlePrevStep}
                  disabled={isLoading}
                >
                  <span className="btn-arrow">←</span>
                  <span className="btn-text">上一步</span>
                </button>
                <button
                  type="button"
                  className="next-btn"
                  data-wuxia-automation="setup-next-step"
                  onClick={handleNextStep}
                  disabled={isLoading}
                >
                  <span className="btn-text">下一步</span>
                  <span className="btn-arrow">→</span>
                  <div className="btn-glow" />
                </button>
              </div>
            </div>
          )}

          {/* ============================================ */}
          {/* 步骤7: 确认页面 */}
          {/* ============================================ */}
          {currentStep === 'confirm' && (
            <div className="step-content confirm-step">
              {/* 角色预览 */}
              <div className="form-section glass-card">
                <h3 className="section-title">
                  <span className="section-icon">📋</span>
                  角色预览
                </h3>
                <p className="section-desc">确认你的角色信息，一切准备就绪后踏入江湖！</p>

                <div className="character-preview">
                  {/* 基础信息 */}
                  <div className="preview-section">
                    <h4 className="preview-title">基础信息</h4>
                    <div className="preview-avatar-row">
                      <div className="preview-avatar">
                        {selectedAvatarSource.src ? (
                          <AvatarImage
                            src={selectedAvatarSource.src}
                            alt="头像预览"
                            objectPosition={selectedAvatarSource.objectPosition}
                            rasterMode="square"
                          />
                        ) : (
                          <span>{selectedAvatarSource.fallbackInitial}</span>
                        )}
                      </div>
                      <div>
                        <span className="preview-label">头像</span>
                        <span className="preview-value">{selectedAvatarSource.label}</span>
                      </div>
                    </div>
                    <div className="preview-grid">
                      <div className="preview-item">
                        <span className="preview-label">名号</span>
                        <span className="preview-value">{name || '未设置'}</span>
                      </div>
                      <div className="preview-item">
                        <span className="preview-label">性别</span>
                        <span className="preview-value">{gender}</span>
                      </div>
                      <div className="preview-item">
                        <span className="preview-label">年龄</span>
                        <span className="preview-value">{age}岁</span>
                      </div>
                      <div className="preview-item">
                        <span className="preview-label">天资</span>
                        <span className="preview-value">{selectedTalent?.name}</span>
                      </div>
                    </div>
                  </div>

                  {/* 属性 */}
                  <div className="preview-section">
                    <h4 className="preview-title">七维属性</h4>
                    <div className="preview-attributes">
                      {(Object.keys(ATTRIBUTE_NAMES) as Array<keyof InitialAttributes>).map(key => (
                        <span key={key}>
                          {ATTRIBUTE_NAMES[key]} {attributes[key]}
                        </span>
                      ))}
                    </div>
                  </div>

                  {/* 天赋 */}
                  <div className="preview-section">
                    <h4 className="preview-title">天赋 ({attributeTriggeredTraits.length + selectedTraits.length})</h4>
                    <div className="preview-traits">
                      {attributeTriggeredTraits.map(t => (
                        <span
                          key={t.name}
                          className={`trait-badge ${getTraitType(t) === '正面' ? 'positive' : 'negative'}`}
                        >
                          {t.name}
                        </span>
                      ))}
                      {selectedTraits.map(traitName => {
                        const trait = CHARACTER_TRAITS.find(t => t.name === traitName);
                        return trait ? (
                          <span
                            key={traitName}
                            className={`trait-badge ${getTraitType(trait) === '正面' ? 'positive' : 'negative'}`}
                          >
                            {trait.name}
                          </span>
                        ) : null;
                      })}
                    </div>
                  </div>

                  {/* 武功 */}
                  <div className="preview-section">
                    <h4 className="preview-title">武功 ({selectedMartialArts.length})</h4>
                    <div className="preview-martial">
                      {selectedMartialArts.length > 0 ? (
                        selectedMartialArts.map(name => (
                          <span key={name} className="martial-badge">
                            {name}
                          </span>
                        ))
                      ) : (
                        <span className="empty-hint">未选择武功</span>
                      )}
                    </div>
                  </div>

                  {/* 出身和地点 */}
                  <div className="preview-section">
                    <h4 className="preview-title">出身与境界</h4>
                    <div className="preview-grid">
                      <div className="preview-item">
                        <span className="preview-label">出身</span>
                        <span className="preview-value">
                          {selectedOrigin === 'custom' ? customOrigin || '自定义' : selectedOriginDetails?.name}
                        </span>
                      </div>
                      <div className="preview-item">
                        <span className="preview-label">起始境界</span>
                        <span
                          className={`preview-value realm-badge realm-${realmMajor(selectedOrigin === 'custom' ? customRealm : selectedOriginDetails?.realm || '不入流')}`}
                        >
                          {selectedOrigin === 'custom' ? customRealm : selectedOriginDetails?.realm}
                        </span>
                      </div>
                      <div className="preview-item">
                        <span className="preview-label">起始修为</span>
                        <span className="preview-value">
                          {(() => {
                            const { cultivation } = getOriginRealmAndCultivation(selectedOrigin);
                            // 如果是自定义出身，使用自定义境界对应的修为
                            if (selectedOrigin === 'custom' && customRealm) {
                              // 自定义出身：用境界系统.json 的 realmCultivationMap 查起始修为（与 gameInitializer 同源）
                              return REALM_CULTIVATION_MAP[customRealm] ?? 0;
                            }
                            return cultivation;
                          })()}
                        </span>
                      </div>
                      <div className="preview-item">
                        <span className="preview-label">时间</span>
                        <span className="preview-value">
                          {useEventLocation && selectedEvent
                            ? `${selectedEvent.year}年${selectedEvent.month}月${selectedEvent.day}日${selectedEvent.hour ?? 11}时00分`
                            : `${customYear}年${customMonth}月${customDay}日11时00分`}
                        </span>
                      </div>
                      <div className="preview-item">
                        <span className="preview-label">地点</span>
                        <span className="preview-value">
                          {useEventLocation && selectedEvent ? selectedEvent.location : customLocation}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {remainingPoints < 0 && (
                <p className="error-text center" role="alert">
                  当前创建方案按现行规则点数不足，还需要 {Math.abs(remainingPoints)} 点；可点击“上一步”返回修改。
                </p>
              )}
              {remainingPoints >= 0 && Object.keys(errors).length > 0 && (
                <div className="confirm-validation-errors" role="alert">
                  {Object.entries(errors).map(([key, message]) => (
                    <p key={key} className="error-text center">
                      {message}
                    </p>
                  ))}
                </div>
              )}

              {/* 操作按钮 */}
              <div className="form-actions triple">
                <button
                  type="button"
                  className="back-step-btn"
                  data-wuxia-automation="setup-previous-step"
                  onClick={handlePrevStep}
                  disabled={isLoading}
                >
                  <span className="btn-arrow">←</span>
                  <span className="btn-text">上一步</span>
                </button>
                <button type="button" className="save-btn" onClick={handleSaveBuild} disabled={isLoading}>
                  <span className="btn-icon">💾</span>
                  <span className="btn-text">保存存档</span>
                </button>
                <button
                  type="submit"
                  className="submit-btn"
                  data-wuxia-automation="submit-new-game"
                  disabled={isLoading || !name.trim() || remainingPoints < 0}
                >
                  <span className="btn-text">{isLoading ? '正在创建...' : '踏入江湖'}</span>
                  <span className="btn-icon">⚔️</span>
                  <div className="btn-glow" />
                </button>
              </div>
            </div>
          )}
        </form>
      </div>
    </div>
  );
};

export default NewGameSetup;
