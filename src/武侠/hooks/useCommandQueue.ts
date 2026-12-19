/**
 * 指令队列管理 Hook
 * 管理待发送的指令队列
 */

import { useState, useCallback, useRef } from 'react';
import { PendingCommand, CommandType } from '../types';
import {
  decrementStatusEffectTurns,
  removePermanentAttributeModifier,
  removeStatusEffect,
  restoreEquipmentState,
  restoreItemCount,
  undoResourceDeltas,
} from '../utils/itemManager';
import { uiLogger } from '../utils/logger';
import { undoLearnMartialArtFromSecret } from '../utils/martialArtSecretManager';
import { syncPlayerAttributesFromVariables } from '../utils/variableReader';

export function useCommandQueue() {
  const [commands, setCommands] = useState<PendingCommand[]>([]);
  const [cancellingCommandIds, setCancellingCommandIds] = useState<string[]>([]);
  const pendingCancelIdsRef = useRef<Set<string>>(new Set());

  /** 设置唯一的地图移动指令；新目标会替换旧目标。 */
  const setTravelCommand = useCallback((location: string, origin: string) => {
    const command: PendingCommand = {
      id: `travel_${Date.now()}_${Math.random()}`,
      type: 'TRAVEL' as CommandType,
      text: `[地图指令]从${origin}移动到${location}`,
      data: {
        location,
        origin,
      },
      timestamp: Date.now(),
    };

    setCommands(previous => [...previous.filter(item => item.type !== 'TRAVEL'), command]);
    uiLogger.log('[useCommandQueue] 设置地图指令:', command);
  }, []);

  /** 添加物品/装备指令，并保存撤销所需数据。 */
  const addUseItemCommand = useCallback((commandText: string, data: PendingCommand['data']) => {
    const command: PendingCommand = {
      id: `use_item_${Date.now()}_${Math.random()}`,
      type: 'USE_ITEM' as CommandType,
      text: commandText,
      data,
      timestamp: Date.now(),
    };

    setCommands(prev => [...prev, command]);
    uiLogger.log('[useCommandQueue] 添加使用物品指令:', command);
  }, []);

  /** 添加功法精进后的叙事指令；取消只移除提示，不回滚已结算的数值。 */
  const addMartialArtUpgradeCommand = useCallback((commandText: string, data: PendingCommand['data']) => {
    const command: PendingCommand = {
      id: `martial_art_upgrade_${Date.now()}_${Math.random()}`,
      type: 'MARTIAL_ART_UPGRADE' as CommandType,
      text: commandText,
      data,
      timestamp: Date.now(),
    };

    setCommands(prev => [...prev, command]);
    uiLogger.log('[useCommandQueue] 添加功法精进指令:', command);
  }, []);

  /** 添加势力差事浏览/接取后的叙事指令；只记录已完成的系统事实，不承担变量写入。 */
  const addFactionTaskCommand = useCallback((commandText: string, data: PendingCommand['data']) => {
    const command: PendingCommand = {
      id: `faction_task_${Date.now()}_${Math.random()}`,
      type: 'FACTION_TASK' as CommandType,
      text: commandText,
      data,
      timestamp: Date.now(),
    };

    setCommands(prev => [...prev, command]);
    uiLogger.log('[useCommandQueue] 添加势力差事指令:', command);
  }, []);

  /**
   * 取消指令
   * @param commandId 指令ID
   */
  const cancelCommand = useCallback(
    async (commandId: string) => {
      if (pendingCancelIdsRef.current.has(commandId)) {
        uiLogger.warn('[useCommandQueue] 指令正在取消中，忽略重复点击:', commandId);
        return;
      }

      const command = commands.find(cmd => cmd.id === commandId);
      if (!command) {
        uiLogger.warn('[useCommandQueue] 未找到指令:', commandId);
        return;
      }

      pendingCancelIdsRef.current.add(commandId);
      setCancellingCommandIds(Array.from(pendingCancelIdsRef.current));
      try {
        if (command.type === 'USE_ITEM' && command.data.itemName) {
          if (command.data.martialArtLearnRollback) {
            await undoLearnMartialArtFromSecret(command.data.martialArtLearnRollback);
          } else if (command.data.equipmentRollback) {
            await restoreEquipmentState(command.data.equipmentRollback);
          } else if (command.data.originalItem) {
            await restoreItemCount(command.data.itemName, command.data.originalItem);
          } else if (command.data.originalCount !== undefined) {
            await restoreItemCount(command.data.itemName, command.data.originalCount);
          }
          if (command.data.statusEffectId) {
            await removeStatusEffect(command.data.statusEffectId);
          }
          if (command.data.permanentModifierId) {
            await removePermanentAttributeModifier(command.data.permanentModifierId);
          }
          if (command.data.resourceDeltas) {
            await undoResourceDeltas(command.data.resourceDeltas);
          }
          await syncPlayerAttributesFromVariables();
          uiLogger.log('[useCommandQueue] 恢复物品使用:', command.data.itemName);
        }

        // 从队列中移除
        setCommands(prev => prev.filter(cmd => cmd.id !== commandId));
        uiLogger.log('[useCommandQueue] 取消指令:', commandId);
      } finally {
        pendingCancelIdsRef.current.delete(commandId);
        setCancellingCommandIds(Array.from(pendingCancelIdsRef.current));
      }
    },
    [commands],
  );

  /** 将当前队列附加到玩家消息；发送成功后只移除本次附加的指令。 */
  const sendMessageWithCommands = useCallback(
    async <Result>(
      message: string,
      handleSendMessage: (content: string, options: { rawPlayerInput: string }) => Result | Promise<Result>,
    ): Promise<Result> => {
      const queuedCommands = commands;
      const rawPlayerInput = message.trim();
      const combinedMessage = [rawPlayerInput, ...queuedCommands.map(command => command.text)]
        .filter(Boolean)
        .join('\n');

      uiLogger.log('[useCommandQueue] 发送玩家消息并附加指令:', combinedMessage);
      const result = await handleSendMessage(combinedMessage, { rawPlayerInput });
      if (typeof result === 'string' && !result.trim()) {
        uiLogger.warn('[useCommandQueue] 玩家回合没有生成回复，保留待发送指令且不递减状态效果');
        return result;
      }
      try {
        await decrementStatusEffectTurns();
        await syncPlayerAttributesFromVariables();
      } catch (error) {
        uiLogger.error('[useCommandQueue] 状态效果回合递减失败:', error);
      }

      if (queuedCommands.length > 0) {
        const sentCommandIds = new Set(queuedCommands.map(command => command.id));
        setCommands(previous => previous.filter(command => !sentCommandIds.has(command.id)));
        uiLogger.log('[useCommandQueue] 已移除本次发送的指令');
      }
      return result;
    },
    [commands],
  );

  /**
   * 清空队列（不恢复物品）
   */
  const clearQueue = useCallback(() => {
    pendingCancelIdsRef.current.clear();
    setCancellingCommandIds([]);
    setCommands([]);
    uiLogger.log('[useCommandQueue] 队列已清空（不恢复物品）');
  }, []);

  return {
    commands,
    cancellingCommandIds,
    setTravelCommand,
    addUseItemCommand,
    addMartialArtUpgradeCommand,
    addFactionTaskCommand,
    cancelCommand,
    sendMessageWithCommands,
    clearQueue,
  };
}
