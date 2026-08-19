# Agent Note: CLI trial-clone plugin install, safe boot, and plugin bisect

Status: implemented

[中文](2026-08-19-cli-trial-guard.zh.md)

## Problem

`dsh plugin add` 直接改正式 profile：一个在启动时崩溃的插件会让 profile 无法启动。headless 面没有桌面客户端那种 Electron 恢复窗口，崩溃循环时没有 UI 逃生口；用户只能手改 `dsh.profile.bundles` 或补丁文件。之前的保护（桌面壳里的试跑克隆、安全模式、恢复窗口）绑定在 Electron 壳上，不覆盖 `dsh` CLI 与 headless profile。

## Decision

**`dsh plugin add` 默认走试跑克隆安装。** 包操作先在硬链接克隆（顶层声明文件复制、其余硬链接，避免共享 inode 污染）上执行，`reconcilePlugins` 在克隆上运行，然后用新的无头探针验证：`dsh --profile <trial> --health-check`（web-app profile 额外传 `--port 0` 避开运行中的服务）。健康（宿主树挂载成功）才把声明文件提升进正式 profile 并 `pnpm install`；失败/挂起/超时则丢弃克隆，正式 profile 未动。WAL 存于 `$DSH_HOME/plugin-trial/<profile>.json`（含 before 镜像，提升后的 `pnpm install` 失败可回滚），下次调用会丢弃崩溃残留的 stale WAL。

**健康探针是独立的启动模式。** `--health-check` 用与正常面完全相同的 `runProfile` 引导，`boot()` settle 即健康，120s 看门狗判挂起；探针不写任何 profile 状态（`safeModeTracking: false`），所以试跑/bisect 的失败不会污染安全模式计数。

**安全模式下沉到 CLI 启动路径。** `safe-boot.ts` 用活跃标记计数：崩溃（未走优雅关闭路径）留下的标记在下次启动时计一次失败，阈值 2 后自动武装安全模式，`composeProfile` 只组合 profile 模板的核心 bundle。`dsh plugin --profile <name> safe-mode on|off|status` 管理。安全模式是粘性的，直到显式 `off`。

**`dsh plugin bisect` 自动定位肇事 bundle。** 在用户 bundle 上做二分（临时改写 manifest，每步恢复），复用 `--health-check` 作为判定，最终对唯一候选单独验证（单独健康则说明是组合问题而非单包）。

## Alternatives considered

**把试跑克隆放进 `dsh-app-boot`（profile 组合层）。** 不采用：`apps/cli` 已拥有 plugin 管理（`plugin.ts` 就是 pnpm 转发 + reconcile），把试跑放同层最小化改动面，未来其他入口需要时再下沉。

**试跑用真实渲染/浏览器健康。** 不采用：headless 面的可观测事实是宿主树挂载；web 渲染是客户端资源问题，由既有启动/加载路径兜底。

**安全模式失败阈值做成配置。** 不采用：2 次与桌面壳一致，作为启动守卫的安全不变量保持常量；不新增 schema/配置面。

**bisect 用二进制搜索但跳过最终单独验证。** 不采用：单独验证能区分"单包肇事"与"组合问题"，避免误报。

## Consequences

`dsh plugin add` 不再可能把 headless profile 装到进不去：坏插件只崩克隆。崩溃循环由安全模式兜底，bisect 定位肇事者。探针与守卫互相隔离（探针不计数、守卫不过滤探针），试跑 profile 是独立名字所以有自己的空守卫状态。WAL 与守卫状态都在 `$DSH_HOME` 下、profile 树之外，克隆不会携带。CLI 测试 44 项通过（新增 18 项覆盖试跑状态机、安全模式状态机、`--health-check` 参数）；端到端在隔离 home 上验证了成功提升与失败拦截两条路径。仍属本机安装保护：官方构建合入前，已发布 CLI 需要替换 lib 才能获得这些命令。
