# 实时协同服务本地 HTTPS 与 CaddyUI

## 给 AI 的配置指令

> 按本文配置本项目的本地 HTTPS。先读取 CaddyUI 当前站点、实时路由和项目实际监听端口，按完整域名逐项比较。匹配的跳过，只新增缺项或修改本项目有差异的规则。保留其他站点、已有路径分流和请求头。不回显密钥。完成后逐域名报告解析、证书、上游、HTTPS 响应及未验证项。未启动的上游单列，不用改域名来修复 502。

## CaddyUI 站点清单

本机 Docker Desktop 的 [CaddyUI](http://127.0.0.1:8081/) 管理共享 Caddy。表中端口是宿主端口。容器内上游主机填 `host.docker.internal`，原生同机 Caddy 才填 `127.0.0.1`。新设备先确认网关所在机器和上游可达性。

| 精确域名 | 浏览器入口 | 上游 |
| --- | --- | --- |
| collab.peanut.test | wss /collaboration、HTTPS /live 和 /ready | HTTP 20382 |

## 配置顺序

1. 在访问设备的 hosts 或开发 DNS 中把表内每个主机名解析到网关。同机用 `127.0.0.1`，异机用可达的网关地址。hosts 每项写实际域名，不写协议、端口、路径或通配符。先检查已有记录，避免冲突。
2. 登录 CaddyUI，选择对应 Caddy 实例，按完整主机名查找站点。新增或编辑反向代理，域名只填主机名，监听 HTTPS 443，证书使用 Caddy 内部 CA（`tls internal`）。上游按表填写，保留浏览器 Host 和原始路径。按下节补齐特殊规则后保存。若表单不能表达规则，保留已有配置，使用该实例支持的高级路由编辑方式，不能用单条简单反代覆盖。
3. 从该网关受控取得并核对根证书，在访问设备信任它。本机 Docker 默认文件为 Caddy 容器内 `/data/caddy/pki/authorities/local/root.crt`。macOS 可用钥匙串访问导入系统钥匙串并信任。只分发根证书，不复制私钥。禁止跳过 TLS 校验。
4. 保存后核对 CaddyUI、实时路由和持久化配置。此网关使用 `--resume`，只改 Caddyfile 不足以更新现有站点。保留已有导航超时保护，等自动处理完成再核对。不要整份覆盖配置或重启共享网关。回退时只恢复本次变更的站点。

## 本项目专用规则

保留 GET WebSocket Upgrade 请求和 GET /live、/ready 转发，其他请求返回 404。根路径 404 符合预期。/ready 空闲时可能返回 503 unconfirmed，发起授权协同连接后复核。用客户端验证 wss://collab.peanut.test/collaboration。

## 验证

先确认上游进程，再从浏览器所在设备执行以下只读检查。对表中每个入口分别验证。

```sh
curl --noproxy '*' -fsS https://collab.peanut.test/live
curl --noproxy '*' -sS -w '%{http_code}\n' https://collab.peanut.test/ready
```

解析失败查 DNS 或 hosts，证书报错查域名和信任链，502 先核对上游端口、进程和容器网络。HTTP 有响应仍需核对正文或页面，避免把登录跳转、错误页或其他项目当作成功。
