/**
 * 原型沙箱的第三方库白名单（vendor 运行时注册表）。
 *
 * 设计目标是「加库不改编译逻辑」：
 * - 每个条目 = 一个预构建的运行时脚本（public/vendor/*.js）+ 它注册的 import 说明符；
 * - 运行时脚本把库挂到 `globalThis.__PROTO_VENDOR__[<说明符>]`（见
 *   `scripts/build-proto-vendor.mjs`），沙箱的 esbuild 插件按说明符命中后桥接到该全局；
 * - 新增一个库：写它的运行时构建（或扩展现有脚本）、在下方登记说明符、更新原型规范文档。
 *
 * 注意：说明符必须与运行时脚本里的注册键**逐字一致**（含 `.js` 后缀等）。
 * 原型只在真正 import 了某个运行时里的说明符时才注入该脚本（按需，不拖慢其他原型）。
 */

export interface ProtoVendorRuntime {
  /** public/vendor 下的运行时脚本文件名。 */
  file: string;
  /** 该脚本注册的 import 说明符（精确匹配）。 */
  specifiers: readonly string[];
}

export const PROTO_VENDOR_RUNTIMES: readonly ProtoVendorRuntime[] = [
  {
    file: "three-runtime.js",
    specifiers: [
      "three",
      "three/addons/controls/OrbitControls.js",
    ],
  },
];

/** 说明符 → 提供它的运行时（未登记 → null，走 esbuild 默认解析并失败）。 */
export function resolveProtoVendor(
  specifier: string,
): ProtoVendorRuntime | null {
  return (
    PROTO_VENDOR_RUNTIMES.find((runtime) =>
      runtime.specifiers.includes(specifier),
    ) ?? null
  );
}
