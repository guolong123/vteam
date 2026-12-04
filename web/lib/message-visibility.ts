/**
 * 隐藏“只有被剥离的注入上下文、没有用户原文、也没有附件”的消息。
 *
 * worker 会把发给模型的完整 prompt 写回 `content.text`，前端再 `stripInjectedContext()`
 * 清掉注入块。纯图片消息的用户原文是空的，但附件独立存在；此时不能因为
 * `cleaned === ""` 把整条消息丢掉。
 */
export function shouldHideInjectedOnlyMessage(
  rawText: string,
  cleanedText: string,
  attachmentsCount: number,
): boolean {
  return cleanedText.length === 0 && rawText.length > 0 && attachmentsCount === 0;
}
