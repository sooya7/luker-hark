# luker-hark

基于 funnycups/luker v2.9.0 的自改版本（117 perf 优化镜像 luker:hark-290-perf-20261201-bgready2），
含全局第三方扩展（public/scripts/extensions/third-party）和插件（plugins/）。

不含：node_modules、data、config/config.yaml、backups、dist 构建缓存、任何密钥。

部署：`npm ci && node server.js`（需 Node 20+，config.yaml 自备）。
来源快照：2026-12-03 从 Ohio /data/luker/app 导出。
