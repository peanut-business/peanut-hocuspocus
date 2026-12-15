# peanut-hocuspocus

**层级定位（独立实时协作运行依赖）**：本服务为 Module 协作能力提供技术运行时，不建立另一套 Document 业务所有权；业务权限、版本与持久化合同归 Module/业务应用既有受权接口。日常集成分支为 `dev`，单任务串行直接在主目录 `dev` 完成，多端或同仓多任务并行写代码默认使用独立 worktree 隔离；不改 `main`/tag 或无关依赖。

## 运行与打包约束

- 使用本仓 `package.json`、`pnpm-lock.yaml` 与固定官方 Node 22.23.2 镜像。认证、文档加载、保存、文件引用与版本业务一律通过显式 `BASE_URL` 对应的受认证 HTTP/HTTPS 接口完成；不要求同机或共用 Docker 网络，不自动降级 HTTPS。禁止导入/挂载应用 PHP 或前端源码，禁止直连业务数据库。
- 根 `compose.yaml` 是本地与无源码发行物的统一标准入口，运行配置与服务密钥放忽略的根 `.env`。`BASE_URL` 含版本前路径，`config/api.json` 保存默认相对路径，规范化拼接斜杠且不允许越出基路径。高级外部网络与私有 CA 使用 `docker/` 示例；私有 CA 保留正常证书验证，不导入系统信任。容器内固定 `80`，宿主机默认 `127.0.0.1:1234`；仅精确只读挂载 `dist`、`node_modules`、`package.json`、`config`，不挂整仓、不加启动包装脚本或文档数据卷。
- 发行物不含源码、秘密、Git、开发依赖及 source map；打包不隐式构建、安装、测试或部署。读取配置即监听，每次连接仍须后端校验用户 token 与租户/文档权限；实际入库回执才代表保存成功。维护者资源事实源为 `peanut-admin-project/resources/project-resources.json`，普通开发不申请自写租约，不自行启动测试套件。
