// 事件脚本的业务任务串行执行。旧任务尚未退出时，写入入口必须沿用它的身份，
// 不能在 await 之后重新把当前聊天当作原目标。
let activeGuard = null;

export function captureTaskGuard() {
  if (activeGuard) return activeGuard;
  const chatId = globalThis.SillyTavern?.getCurrentChatId?.();
  return () => {
    if (globalThis.SillyTavern?.getCurrentChatId?.() !== chatId) {
      throw new Error('聊天已切换，取消旧任务');
    }
  };
}

export async function runGuardedTask(guard, work) {
  guard();
  const previous = activeGuard;
  activeGuard = guard;
  try {
    const result = await work();
    guard();
    return result;
  } finally {
    activeGuard = previous;
  }
}
