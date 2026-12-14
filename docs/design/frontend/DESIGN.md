---
version: alpha
name: Seamfold Console Design System
colors:
  canvas: "#F4F7F6"
  surface: "#FFFFFF"
  ink: "#162923"
  muted: "#4D635C"
  border: "#D7E1DD"
  control-border: "#738780"
  primary: "#0C6250"
  on-primary: "#FFFFFF"
  focus: "#166D99"
  success: "#166044"
  success-surface: "#E6F3EB"
  warning: "#744500"
  warning-surface: "#FFF2D7"
  danger: "#972E2A"
  danger-surface: "#FDEDEA"
  info: "#214C72"
  info-surface: "#EAF2FA"
  shadow-ink: "#12261F24"
typography:
  heading:
    fontFamily: "Inter, Noto Sans SC, Microsoft YaHei, sans-serif"
    fontSize: 1.75rem
    fontWeight: 650
    lineHeight: 1.25
  section:
    fontFamily: "Inter, Noto Sans SC, Microsoft YaHei, sans-serif"
    fontSize: 1.125rem
    fontWeight: 600
    lineHeight: 1.45
  body:
    fontFamily: "Inter, Noto Sans SC, Microsoft YaHei, sans-serif"
    fontSize: 0.875rem
    fontWeight: 400
    lineHeight: 1.6
  mono:
    fontFamily: "IBM Plex Mono, Consolas, monospace"
    fontSize: 0.8125rem
    fontWeight: 400
    lineHeight: 1.5
rounded:
  control: 6px
  panel: 10px
  badge: 12px
spacing:
  xs: 4px
  sm: 8px
  md: 12px
  lg: 16px
  xl: 24px
  xxl: 32px
  target: 44px
  nav-width: 224px
  detail-width: 480px
  shadow-offset: 8px
  shadow-blur: 24px
  compact-breakpoint: 1024px
  single-column-breakpoint: 768px
components:
  app-shell:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.ink}"
  secondary-note:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.muted}"
  status-success:
    backgroundColor: "{colors.success-surface}"
    textColor: "{colors.success}"
    rounded: "{rounded.badge}"
  status-info:
    backgroundColor: "{colors.info-surface}"
    textColor: "{colors.info}"
    rounded: "{rounded.badge}"
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    rounded: "{rounded.control}"
    padding: "{spacing.md}"
    height: "{spacing.target}"
  table-row:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    typography: "{typography.body}"
    height: "{spacing.target}"
  status-warning:
    backgroundColor: "{colors.warning-surface}"
    textColor: "{colors.warning}"
    rounded: "{rounded.badge}"
  status-danger:
    backgroundColor: "{colors.danger-surface}"
    textColor: "{colors.danger}"
    rounded: "{rounded.badge}"
  detail-panel:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.panel}"
    padding: "{spacing.xl}"
    width: "{spacing.detail-width}"
---

# Seamfold 控制台设计系统

## Overview

评审草案。Seamfold 提供两个独立 Web 应用和登录入口。团队使用后台服务组织成员、工作区管理员和组织管理员。SaaS 平台管理与运维后台服务内部平台管理、运维、审批和审计人员。两端共用视觉令牌与基础组件，各自拥有导航、页面与授权上下文。

- [团队使用后台](team-console.md) 面向团队日常使用 DSH、管理工作区和组织设置。
- [SaaS 平台管理与运维后台](platform-console.md) 面向租户生命周期、全局容量、发布治理与故障处置。
- [后台与控制面交互](../backend/admin-ui-interaction.md#api-map) 定义两端的接口和权限。

## Colors

用 `canvas` 区分工作区背景，`surface` 承载表格、表单和详情。`primary` 用于当前页面的首要动作。状态通过文字和图标同时表达，颜色补充区分成功、等待、失败与信息。`border` 用于分隔，`control-border` 用于需要清晰边界的交互控件。键盘焦点使用 `focus` 并保留清晰轮廓。当前 Google 设计 lint 的组件 schema 不支持边框、outline 和 box-shadow 属性，因此 `border`、`control-border`、`focus` 与 `shadow-ink` 由应用基础 CSS 消费；前端实现落地时须把这些令牌接入基础样式并复跑 lint，不能忽略孤立令牌警告。

## Typography

页面名使用 `heading`，区块名使用 `section`，列表和表单使用 `body`。资源 ID、摘要、计数和时间戳用 `mono` 或等宽数字对齐。中文文案优先使用「执行环境」「排空」「待核对」等可辨认的状态，详情说明用户下一步能做什么。

## Layout

桌面使用左侧导航、顶部作用域栏和主内容。团队端顶部显示当前组织，可在已获授权的组织间切换。平台端标题固定为「Seamfold 平台管理」，全局列表中的租户筛选用于查询运营投影。两个应用分别定义自己的首屏与导航。

列表按搜索与筛选、列头、数据、分页排列。返回列表时保留筛选、滚动位置和键盘焦点。中等宽度收起侧栏。窄屏将详情改为全宽，次要列放入详情。高风险动作使用单独确认页或对话框。尺寸、间距和交互目标使用相应令牌。

## Elevation & Depth

表格和面板使用边框。仅浮层、对话框等覆盖内容的部件使用 `shadow-ink`、`shadow-offset` 和 `shadow-blur` 组合的阴影。

## Shapes

控件使用 `rounded.control`，面板使用 `rounded.panel`，状态标记使用 `rounded.badge`。排空、重新加载和轮询刷新保持内容原位，遵循系统减少动态效果偏好。

## Components

| 组件 | 共用交互 |
| --- | --- |
| 表格与详情 | 首次加载显示同布局骨架。空状态区分「尚无资源」与「无筛选结果」。刷新保留已有行并标明数据新鲜度。 |
| 状态标记 | 状态由文字、图标和颜色共同表达，容量或用量未知时显示「暂无数据」。 |
| 表单 | 冲突时保留用户输入，提示重新读取当前版本。错误提示提供重试入口与请求编号。 |
| 受限页面 | 对当前角色公开可用操作。受限资源的名称与内容以服务端授权投影为准。 |
| 审批与操作详情 | 分别呈现申请、授权决定和执行结果；收到接纳回执后显示「已提交」，服务端确认完成后显示终态。 |

状态更新经可访问性实时区域播报，操作无需依赖颜色或悬停。页面专属组件和状态见对应应用的设计说明。

## Do's and Don'ts

- 使用语义化表格和表单。交互按键盘顺序可达，弹窗关闭后恢复焦点。
- 团队后台切换组织时清空旧请求、缓存、实时连接和临时表单，收到服务器确认后载入新作用域。链接只携带页面、筛选键或不透明资源 ID。
- 各应用仅调用自身同源的相应接口。平台租户详情展示运营投影，避免把组织成员的 DSH 会话内容带入运维界面。
- 破坏性操作展示目标、影响和当前版本，审批与执行由服务端校验。按钮可见性用于反馈权限。
