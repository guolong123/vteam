# 设计风格整改计划

来源：2026-12-15 对 192.168.10.78:13001 的设计风格评审。
原则：按优先级逐项修复；每项独立可验证，修完一项即停、附前后对比截图确认后再做下一项。

## P0 — 明显缺陷 / 基础体验

- [x] **P0-1 登录/注册页主题切换按钮遮挡品牌标题**
  - 现象：桌面宽度 < 1125px（实测 1024px）右上角「跟随系统」按钮压住「Agent 协作平台」。
  - 方案：ThemeToggle 从页面绝对定位移入 BrandPanel 头部 flex 流式布局，窄宽度自动换行，不再遮挡。
  - 验收：1024 / 1280 / 1920 桌面宽度与 390 移动端均无重叠；注册页同步生效。
  - 证据：`e2e-evidence/design-remediation/p0-1/`。

- [x] **P0-2 全局字体栈与字体层级落地**
  - 现象：`body` 实际为 `Arial, Helvetica, sans-serif`；`tokens.ts` 的 `fontFamily.body/display/mono` 未全局生效；声明的 Sora / JetBrains Mono 从未加载。
  - 方案：自托管 Sora / JetBrains Mono latin 子集（woff2，共 ~56KB）并在 globals.css 定义 `@font-face`；`--font-family-sans/display/mono` 作为单一来源，body 与 `@theme --font-sans/--font-mono` 与 `tokens.ts` 全部引用变量；顶栏页面标题应用 display 字体；中文按 unicode-range 回退系统 CJK 栈。
  - 验收：body computed font-family 为统一 sans 栈；Sora / JetBrains Mono 实际加载（`document.fonts` status=loaded）；标题/正文/等宽层级生效。
  - 证据：`e2e-evidence/design-remediation/p0-2/`。

## P1 — 影响整体气质

- [x] **P1-1 图标系统：Unicode 字符 → 统一线性 SVG 图标**
  - 现象：Dock / 系统侧栏用 `▣▤◉⚙◇⌗◫◈⇄▦⧉⛭` 等字符，视觉重量不一、辨识度低、跨平台字形差异大。
  - 方案：新增 `src/components/ui/icon.tsx`（24 网格、currentColor、1.7px 线性 SVG，共 23 个图标）；替换 Dock 12 项导航、系统管理侧栏 6 项、Cmd+K 导航/操作项、主题切换图标与顶栏搜索图标；选中态线宽加重到 2px。品牌字母 Logo 保留。
  - 验收：Dock 收起/展开、系统管理侧栏、主题菜单图标清晰统一，浅/深色随 currentColor 自适应。
  - 证据：`e2e-evidence/design-remediation/p1-1/compare-navigation-icons.png`（另附 `compare-theme-icons.png`）。
  - 遗留：各业务页零散的 Unicode 操作图标（skills/workers/plugins 等页面内 `◈ ⚙ ✉` 等）留待 P3-1 组件收敛时统一替换。

- [x] **P1-2 辅助文字对比度**
  - 现象：大量 `neutral[400]`（浅色 #94a3b8 / 深色 #64748b）用于说明/空态/时间戳等辅助文字，白底对比约 2.56:1、暗色底约 3.07:1，均不达 AA。
  - 方案：统一替换为既有语义化的次级文字阶 `neutral[500]`（浅色 #64748b / 深色 #94a3b8，与 `--color-text-muted` 同值）：白底 4.76:1、页面底 4.55:1、暗色卡片 5.71:1；共替换 718 处。
  - 验收：渲染页面中 `rgb(148,163,184)` 辅助文字元素清零；实测低对比文本节点 teams 23→8、agents 103→40、system 76→66（剩余多为白字压品牌色按钮/彩色标签等另行治理项）。
  - 证据：`e2e-evidence/design-remediation/p1-2/compare-subtle-text.png`。
  - 遗留：白字压 `--color-brand-fill`（3.74:1）及部分彩色标签/徽标的小字对比在 P1-3 品牌色收敛与 P3-1 组件收敛时统一处理。

- [x] **P1-3 品牌色 / 圆角双轨收敛**
  - 现象：`#0D9488` 硬编码 183 处、`rgba(13,148,136,...)` 约 200 处，与 `--color-primary` 的 oklch 值形成两套品牌青；`@theme` 圆角（12/8/10px）与 `tokens.ts`（6/10/14px）两套口径。
  - 方案：`globals.css` 确立品牌单一来源 `--color-primary: #0d9488` / `--color-primary-hover: #0f766e`（暗色 #14b8a6）/ `--color-primary-light`，`--color-brand-fill*` 改为别名；`@theme` brand 色阶改为同源 teal 十六进制、radius 对齐 tokens（control 6 / card 14 / frame 10）。组件内 178 处 `#0D9488` → `var(--color-primary)`，203 处 `rgba(13,148,136,a)` → `color-mix(in srgb, var(--color-primary) a%, transparent)`。
  - 验收：ts/tsx 中 `#0D9488` 与 `rgba(13,148,136,...)` 归零；computed `--color-primary` = `#0d9488`、`--color-focus` = `#0d9488`、`--radius-control` = `6px`、`--radius-frame` = `10px`，按钮/激活态计算色仍为 `rgb(13, 148, 136)` 视觉等效。
  - 证据：`e2e-evidence/design-remediation/p1-3/compare-brand-tokens.png`（视觉等效，以 token 计算值与用量归零为准）。

## P2 — 信息密度与层级

- [x] **P2-1 系统管理·触发器页信息降噪 + 双重导航弱化**
  - 触发器页：已取消（常规终态）的「取消原因」改为单行低对比次级文字（无底色/边框、ellipsis，完整内容见详情 title/详情抽屉）；仅非取消且存在 skipReason 的真实异常保留黄色警示块。
  - 系统管理二级导航：宽度 208→184px，透明底色、次级灰文字（12px）、更轻的选中底（品牌青 8%）与 2px 指示条，图标 opacity 降低；全局 Dock 与二级栏主次关系明确。
  - 验收：首屏触发器列表不再满屏黄条，单位屏可容纳更多卡片；二级导航退居次位且 active 仍清晰。
  - 证据：`e2e-evidence/design-remediation/p2-1/compare-triggers-noise-nav.png`。
- [x] **P2-2 空态与文档站层级**
  - 文档站团队选择页：从「13px 标题 + 通栏纯文字行」重构为居中 hero（文档图标块 + display 24px 标题 + 说明）+ 响应式团队卡片网格（首字渐变头像、名称、副标题、hover 浮起与箭头位移、返回按钮统一次级样式 + 箭头图标）。
  - 全局 EmptyState：品牌色低饱和图标容器（56px、淡青底细边）、统一线性 SVG 默认图标（inbox）、标题 15/600、描述 maxWidth 420 与 1.65 行高；/docs 各处空态换用 SVG 图标。
  - /teams 空态：新增团队图标与「＋ 新建团队」CTA（只读视图仍不展示动作）。
  - 验收：/docs 选择页主次清晰、卡片化；空态风格统一且可读；点击团队卡片仍正常进入（e2e 路径验证通过）。
  - 证据：`e2e-evidence/design-remediation/p2-2/compare-docs-picker.png`。
- [x] **P2-3 会话页层次优化**
  - Agent 消息气泡左缘改为 3px 角色语义色条（产品蓝 / 项目经理青 / 架构紫 / 开发绿 / 测试橙；@我 提及态保留 mention 强调色），长内容滚动/身份行在视口外时仍可辨识发言角色；用户气泡保持品牌青。
  - 消息身份栏与独立气泡的头像增加角色色 3px 软光环（16% 角色色）。
  - 发送按钮禁用态由「品牌色 + opacity .5」改为中性底（neutral[100]）+ 次级灰字 + 细边，明确不可点击；可用态维持品牌青填充并加过渡。
  - 验收：实测气泡 border-left 计算色 = 角色色（项目经理 `rgb(8,145,178)`、测试 `rgb(217,119,6)`）；禁用态发送按钮计算色 `rgb(241,245,249)` / `rgb(100,116,139)`。
  - 证据：`e2e-evidence/design-remediation/p2-3/compare-chat-hierarchy.png`。
- [x] **P2-4 中文字号下限**
  - `tokens.ts`：`fontSize.xs` 11→12（全局 xs 辅助/标签字号统一收口到 12px，与 sm 同为下限制；md 保持 13px 正文档），`messageFontSize.meta` 11→12；补充下限注释。
  - 清理散落字面量：`fontSize: 9/10/11` 共 163 处 → 12（30 个文件），`Magnify` 的 `"10px"` → `"12px"`，`dsh-tokens.css` 代码块 11px/19px → 12px/20px。
  - 验收：Playwright 实测 agents / teams / system 三页可见文本最小字号 `min(10) → 12px`，`fontSize < 12` 的文本元素数 222/29/84 → 0/0/0；关键页面截图无溢出截断。
  - 证据：`e2e-evidence/design-remediation/p2-4/compare-type-floor.png`。

## P3 — 结构与一致性

- [x] **P3-1 组件样式收敛**
  - 新增 4 个 UI 基元并从 `ui/index.ts` 导出：`Button`（primary/outline/ghost/danger/subtle × sm/md，交互态集中 globals `.ui-btn`）、`Input`（`.ui-input`：34px 高/10px 圆角/统一聚焦环）、`Badge`（10 种语义 tone + 可选状态圆点）、`Card`（surface+边框+阴影，interactive hover 抬升）；`PrimaryButton` 改为委托 `Button`，保留原 API。
  - 全局 `::placeholder` 从 50% currentColor 改为 `var(--color-text-muted)`（AA 可读）。
  - 触发器页作为首个完整迁移页：行卡片 → `Card`、类型/状态/来源徽章 → `Badge`、详情/取消/新建按钮 → `Button`、搜索框 → `Input`（带 SVG 搜索图标），并移除该页全部 Unicode 图标（机制 Tab / 来源 Tab / 详情分组 / 空态 / 帮助区）。
  - 统一其余页面图标：插件 / 集成渠道 / 仓库 / 工作空间 / 技能 / Agent 当前模型 / 统计图表空态 / TeamSession 刷新按钮等改用 `Icon`（新增 refresh / sparkles / key / filter）。
  - 验收：构建通过；testid 全部保留（trigger-row/kind/status/source/detail/cancel/search/create-open）；实测新建按钮 13px/37.5px → 12px/36px，搜索框改为 34px 高/10px 圆角。
  - 证据：`e2e-evidence/design-remediation/p3-1/compare-ui-primitives.png`。
  - 遗留：少量页面内状态符号/数据配置字符（插件同步状态 mark、技能 Tab 配置、个别 SectionHeader 图标等约 30 处）涉及页面数据模型，建议后续随各页迭代统一。
- [x] **P3-2 图表配色与品牌主色对齐**
  - `globals.css` 新增图表语义色板（light/dark 双套）：`--color-chart-primary`（品牌青，暗色 #2dd4bf）、success/accent/info/warn/danger/violet/pink/cyan。
  - `charts.tsx` 的 `CHART_COLORS` 全部改引用图表 token：主序列（新建任务/输入 token）锚定品牌青，完成/输出用绿、产出物用紫、推理/评审用琥珀、缓存读用天蓝、成本/返工用红；`PALETTE` 重排为「品牌青领衔」。
  - 统计看板筛选 chip / 团队行 hover 由硬编码蓝 `#2563EB/#EFF6FF` 改为品牌青 token；团队统计页状态色与告警块同步 token 化；图表警告块改 `--color-warn-*`。
  - 验收：computed `--color-chart-primary` = `#0d9488`、`--color-chart-success` = `#059669`；趋势图主序列、KPI sparkline、排行条、热力图与筛选激活态均呈品牌青。
  - 证据：`e2e-evidence/design-remediation/p3-2/compare-chart-palette.png`。
- [x] **P3-3 登录页与应用内视觉语言衔接**
  - 品牌区去营销化：长特性段落 + 5 条 ✓ 清单 → 一句话主张 + 2×2 能力卡片（复用统一 `Icon` 与 Card 式边框/圆角语言），文案压缩为一句；品牌标题/主张使用 display 字体。
  - 底部团队角色色点改用 `roles.*.color` 语义色（产品/架构/开发/测试），不再手写色值；次级文字改用 `--color-neutral-500`。
  - 认证表单控件对齐 UI 基元：输入框接入 `.ui-input`（42px 高/聚焦光环/统一边框）、主提交按钮接入 `.ui-btn[data-variant=primary]`（hover/focus/disabled 与全站一致）、文本链接改用 `--color-accent-text`（暗色可读）。
  - 验收：登录/注册页与主应用共用同一套字体、图标、按钮/输入交互态与圆角色阶；构建通过并重启 13001。
  - 证据：`e2e-evidence/design-remediation/p3-3/compare-auth-language.png`。

## 复核说明

- 初审提到的「登录页首屏高度溢出」在 1080 / 1218 视口高度下实测 `scrollHeight === innerHeight`，未复现，为不同窗口高度造成的误判，已从计划移除。
