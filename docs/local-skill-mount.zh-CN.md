# 本地挂载 Skills 与 Commands 目录

这个功能用于在本地运行 `pnpm dev` 或 `pnpm start` 时，把宿主机的 skills 或 commands 目录以 Docker bind mount 的方式挂载进本地 OpenCode 容器。只影响本地开发，不改变部署到 Cloudflare 的行为。

## 工作原理

```text
pnpm dev / pnpm start
  -> scripts/devLocal.mjs
       -> 读取 mounts/.dev.mounts.json
       -> 启动本地 Docker API 代理（Unix socket）
       -> 设置 DOCKER_HOST / WRANGLER_DOCKER_HOST 指向代理
       -> 执行 pnpm exec wrangler dev
  -> workerd 创建本地容器时经过代理
       -> 只对 cloudflare-dev/agentcontainer:* 注入 HostConfig.Mounts
  -> 容器启动后：
       -> OpenCode 扫描 /root/.agents/skills
       -> 入口脚本把 /root/.agents/commands 软链接到全局 commands 目录
```

代理只修改 `POST /containers/create` 请求，其他 Docker API 请求原样转发。未配置 `mounts/.dev.mounts.json` 时不启动代理，直接执行 `wrangler dev`。

## 目录结构

所有本地挂载配置放在 `mounts/` 目录下：

```text
mounts/
├── .dev.mounts.json -> active.json
└── active.json
```

`.dev.mounts.json` 是当前生效的配置，可以是指向某个配置文件的软链接。启动脚本会跟随软链接读取。配置文件都是本机路径配置，已在 `.gitignore` 中忽略，也不会进入 Docker 构建上下文。

可以用多个配置文件保存不同的 skills 集合，再通过软链接切换：

```bash
ln -sfn <config-file>.json mounts/.dev.mounts.json
```

切换后需要重启 `pnpm dev` 或 `pnpm start`。已经运行的容器不会跟随软链接变化。

## 配置格式

配置直接使用 Docker 标准 Mount 对象：

```json
{
  "mounts": [
    {
      "Type": "bind",
      "Source": "~/.agents/skills",
      "Target": "/root/.agents/skills",
      "ReadOnly": true
    }
  ]
}
```

字段说明：

| 字段     | 说明                                                       |
| -------- | ---------------------------------------------------------- |
| Type     | 必须是 `bind`                                              |
| Source   | 宿主机目录，必须是绝对路径或以 `~/` 开头；目录必须存在     |
| Target   | 容器内绝对路径；不能是 `/`；会做 `posix.normalize` 规范化  |
| ReadOnly | 可选，默认 `true`；设为 `false` 时容器内可以修改宿主机文件 |

约束：

- 只支持本地 Unix Docker socket，不支持 `tcp://` 远程 Docker socket。
- 只注入 `cloudflare-dev/agentcontainer:*` 镜像的容器创建请求，不影响 egress 代理或快照辅助容器。
- 不同配置项的 `Target` 不能相同或互相嵌套。例如同时配置 `/root/.agents/skills` 和 `/root/.agents/skills/single-skill` 会报错。Docker 在只读父挂载下无法创建子挂载点。
- `Source` 需要是 Docker daemon 能访问的宿主机路径。Linux 原生 Docker 直接可用；Docker Desktop 需要允许共享对应目录。

## 两种 skills 目录结构

OpenCode 会扫描全局兼容目录 `~/.agents/skills` 和 `~/.claude/skills`。两种结构都可以使用，但挂载目标不同。

单个 skill 目录，根目录直接包含 `SKILL.md`：

```json
{
  "mounts": [
    {
      "Type": "bind",
      "Source": "~/path/to/single-skill",
      "Target": "/root/.agents/skills/single-skill",
      "ReadOnly": true
    }
  ]
}
```

多个 skills 集合目录，子目录各自包含 `SKILL.md`：

```json
{
  "mounts": [
    {
      "Type": "bind",
      "Source": "~/path/to/skills",
      "Target": "/root/.agents/skills",
      "ReadOnly": true
    }
  ]
}
```

两组 skills 容易冲突时，不要同时挂载，只通过 `.dev.mounts.json` 切换其中一组。确实需要同时挂载时，可以把其中一个挂到不同的 OpenCode 兼容根目录，例如 `/root/.claude/skills/<skill-id>`，但不能形成父子嵌套目标。

不要把挂载目标放到 `/root/s3/...`。容器入口脚本启动时会清空并重建 `/root/s3`，配置 S3 后该目录还会被 S3 挂载覆盖。

## 挂载 Commands 目录

OpenCode 不会自动扫描 `~/.claude/commands` 或 `~/.agents/commands`。它只读取全局配置目录下的 `commands/`，也就是容器内：

```text
/root/s3/.opencode/config/opencode/commands/
```

这个路径位于 `/root/s3` 下，入口脚本启动时会清空并重建 `/root/s3`，所以不能直接 bind mount 到这里。

本项目的约定是把 commands 挂载到 `/root/.agents/commands`，入口脚本在 `setup_workspace` 之后把它软链接到 `$GLOBAL_CONFIG_DIR/commands`。OpenCode 会自动发现并热加载该目录下的 `.md` 斜杠命令。

```json
{
  "mounts": [
    {
      "Type": "bind",
      "Source": "~/.agents/commands",
      "Target": "/root/.agents/commands",
      "ReadOnly": true
    }
  ]
}
```

同时挂载本机 `~/.agents` 下的 skills 和 commands：

```json
{
  "mounts": [
    {
      "Type": "bind",
      "Source": "~/.agents/skills",
      "Target": "/root/.agents/skills",
      "ReadOnly": true
    },
    {
      "Type": "bind",
      "Source": "~/.agents/commands",
      "Target": "/root/.agents/commands",
      "ReadOnly": true
    }
  ]
}
```

说明：

- commands 目录内的 `.md` 文件会按文件名暴露为斜杠命令。
- `Target` 需要使用 `/root/.agents/commands`，入口脚本通过这个路径建立到全局 commands 目录的软链接。
- 如果持久化配置里已经存在真实的 `$GLOBAL_CONFIG_DIR/commands` 目录，入口脚本会打印警告并跳过链接，不会覆盖已有目录。
- 容器日志中应出现：

```text
[INFO] Linked mounted commands: /root/.agents/commands -> /root/s3/.opencode/config/opencode/commands
```

## 使用与验证

1. 确认 Docker 正在运行，并且存在 `mounts/.dev.mounts.json`。
2. 启动本地开发：

```bash
pnpm dev
# 或
pnpm start
```

启动日志中应出现：

```text
[mount] Config: .../mounts/.dev.mounts.json
[mount] Bind /home/.../.agents/skills -> /root/.agents/skills (ro)
[mount] Bind /home/.../.agents/commands -> /root/.agents/commands (ro)
[mount] Docker proxy unix://.../.wrangler/docker-mount-proxy.sock -> unix:///var/run/docker.sock
```

3. 首次通过鉴权的请求会触发容器创建和启动，代理日志应出现注入记录：

```text
[mount] Injected bind /home/.../.agents/skills -> /root/.agents/skills (ro)
[mount] Injected bind /home/.../.agents/commands -> /root/.agents/commands (ro)
```

4. 检查 Docker 容器挂载：

```bash
docker ps
docker inspect <container-id> --format '{{json .Mounts}}'
```

5. 通过 Worker 查看已发现的 skills：

```bash
curl -su admin:change-me http://localhost:8787/api/skill
```

把 `admin:change-me` 换成 `.dev.vars` 中配置的用户名和密码。冷启动时第一次查询可能只返回部分或空列表，重试几次即可。单个 skill 目录会返回目录名对应的 skill ID；skills 集合目录会返回各子目录对应的 skill ID。

6. 通过 Worker 查看已注册的斜杠命令：

```bash
curl -su admin:change-me http://localhost:8787/api/command
```

返回的 `data` 应包含 commands 目录中 `.md` 文件对应的命令名称。

7. 在宿主机修改 skill 或 command 文件，容器内同名路径立即可见。新增或删除目录后，可能需要重载 OpenCode 或新建会话：

```bash
curl -s -X POST -u "opencode:$OPENCODE_PASSWORD" \
  http://127.0.0.1:2633/api/location/reload
```

## 注意事项

- 默认只读挂载可以防止容器内 Agent 修改宿主机文件。设置 `"ReadOnly": false` 会允许修改宿主机目录，请谨慎使用。
- 挂载整个 skill 仓库时，目录内的 `.git` 和其他文件也会一起暴露。Docker bind mount 无法在保留根目录 `SKILL.md` 的同时排除子目录。
- skills 集合包含大量 skill 时，`oh-my-opencode-slim` 的 orchestrator 默认配置是 `"skills": ["*"]`，会把所有 skill 的名称和描述加入可用列表。如果上下文开销过大，需要在 `oh-my-opencode-slim.json` 中收窄 skills 列表。oracle、fixer 等子代理默认只允许各自配置的 skill。
- 本地挂载只对本地开发生效。部署到 Cloudflare 时不会包含这些配置，也不能读取宿主机目录。
- commands 目录必须挂载到 `/root/.agents/commands`。挂载到其他路径时入口脚本不会建立软链接，OpenCode 无法发现这些命令。
- 挂载 commands 目录后，命令里的 `!` 反引号 shell 代码会在容器内执行，只挂载可信来源的目录。

## 故障排查

| 现象                                                  | 原因与处理                                                                                                                                               |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Mount config symlink is broken`                      | `.dev.mounts.json` 软链接目标不存在，重新执行 `ln -sfn` 或检查 `mounts/` 文件                                                                            |
| `Failed to read mount config`                         | JSON 格式错误或文件不可读                                                                                                                                |
| `mounts[0].Type must be "bind"`                       | 只支持 Docker bind mount                                                                                                                                 |
| `mounts[0].Source does not exist`                     | 宿主机路径不存在，或 `~/` 展开后路径不对                                                                                                                 |
| `Target overlaps another mount`                       | 两个挂载目标相同或存在父子嵌套，只保留一个或改用不同兼容根目录                                                                                           |
| `Local container mounts require a Unix Docker socket` | 当前 `DOCKER_HOST` / `WRANGLER_DOCKER_HOST` 不是 `unix://...`                                                                                            |
| `Docker socket not found`                             | Docker 未启动，或 socket 路径与 Docker context 不一致                                                                                                    |
| 容器创建时报 `Read-only file system`                  | 在只读父挂载下配置了嵌套子挂载，改为同级挂载或只保留一个                                                                                                 |
| `/api/skill` 看不到挂载的 skill                       | 确认 Target 在 `/root/.agents/skills` 或 `/root/.claude/skills` 下；确认 `SKILL.md` 存在；冷启动重试或重载；检查 orchestrator 的 skills 允许列表         |
| `/api/command` 看不到挂载的命令                       | 确认 command 挂载的 Target 是 `/root/.agents/commands`；查看容器日志是否有 `Linked mounted commands`；确认全局 commands 目录没有已有真实目录导致跳过链接 |
| 挂载生效但容器内看不到更新                            | 重启开发会话或重建容器；新增 skill 或 command 文件后调用 reload 或新建会话                                                                               |
