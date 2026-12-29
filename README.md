# Inkstone for EdgeOne Makers

一个按照 [Inkstone](https://github.com/shuaiplus/inkstone) 的视觉与交互风格重新实现的轻量 Markdown 笔记本，**直接部署在 EdgeOne Makers 上**，数据存储使用 EdgeOne 提供的 **Blob 存储**，输入时自动保存。

- 暖纸色界面、朱砂强调色、衬线正文排版，浅色 / 深色主题
- CodeMirror 6 编辑器 + 实时 Markdown 预览：完整 GFM（表格对齐、任务列表、删除线）、脚注、高亮、上下标、插入、Emoji、KaTeX 数学公式、提示块（callout）、代码高亮（50+ 语言）与复制按钮、标题锚点、图片灯箱
- 笔记的新建、编辑、置顶、收藏、回收站 / 恢复 / 彻底删除、文件夹归档、搜索、导出 Markdown
- 编辑页顶部格式工具栏：标题级别、加粗 / 斜体 / 删除线 / 高亮 / 行内代码、列表与引用、链接与脚注、图片上传、代码块（带语言选择）、表格、行内 / 块级公式、提示块，以及查找替换面板（`Ctrl/Cmd + F`，界面中文化）
- 分栏模式下编辑区与预览区**双向同步滚动**：任一侧滚动时另一侧按相对进度跟随，防回环处理，切换笔记 / 视图时自动归零
- 粘贴图片自动上传到 Blob 存储并插入正文；图片从正文移除或笔记彻底删除时同步清理 Blob 中的附件
- 停止输入约 0.8 秒自动保存；`Ctrl/Cmd + S` 立即保存；切后台 / 关闭页面时强制落盘
- 单管理员登录验证：首次访问创建账号，HttpOnly Cookie 会话，支持修改密码与退出登录，连续失败自动限流
- 无任何 Cloudflare 依赖，不需要数据库申请或控制台存储绑定

## 目录结构

```
inkstone-makers/
├── cloud-functions/
│   └── api/
│       └── [[default]].js     # EdgeOne Makers 云函数：/api/* 全部接口（含认证）
├── src/
│   ├── App.tsx                # 主界面、登录门控与自动保存状态机
│   ├── api.ts                 # 前端 API 封装（含 401 自动登出处理）
│   ├── components/            # Sidebar / Topbar / Editor / Preview / StatusBar
│   │                          # EditorToolbar（格式工具栏）/ LoginPage / PasswordDialog
│   ├── lib/                   # markdown 渲染、editorCommands（编辑命令）、时间与字数格式化
│   └── styles.css             # Inkstone 风格样式
├── scripts/
│   ├── dev-api.mjs            # 本地开发 API（复用同一个云函数，落盘到 .local-data）
│   └── dev.mjs                # 同时启动本地 API 与 Vite
├── index.html
├── vite.config.ts
└── package.json
```

## 数据存储（EdgeOne Blob）

云函数通过 `@edgeone/pages-blob` 访问 Blob，命名空间为 `inkstone-notebook`，首次写入自动创建，始终使用强一致（`consistency: 'strong'`）：

| Key | 内容 |
| --- | --- |
| `notes/<id>.json` | 笔记：标题、正文、文件夹、置顶 / 收藏、回收站时间、`rev` 版本号、创建 / 更新时间 |
| `folders/<id>.json` | 文件夹：名称、创建时间 |
| `files/<id>` | 附件二进制（图片）；正文不再引用或笔记彻底删除时立即删除 |
| `file-meta/<id>.json` | 附件元数据：文件名、MIME、大小、创建时间（GC 宽限判断用） |
| `meta/seed.json` | 首次访问的欢迎笔记标记 |
| `auth/account.json` | 管理员账号：用户名、scrypt 盐与哈希、参数、创建时间 |
| `auth/throttle.json` | 登录失败计数：按客户端 IP 哈希记录时间戳窗口 |
| `sessions/<sha256>.json` | 会话记录（key 为 token 的 SHA-256，不存明文 token）：用户名、创建与过期时间 |

笔记按「一条记录一个文件」存放，避免单个大 JSON 的并发覆盖问题；每条笔记带 `rev` 版本号，保存时携带 `expectedRev`，若在别处被修改则返回 `409` 并载入最新版本。

本地开发时（`npm run dev`）同一个云函数读取 `context.env.INKSTONE_LOCAL_DATA_DIR`，把同样的 key 写到 `.local-data/` 目录，因此**本地与线上走的是同一套接口代码**。

## 自动保存

1. 编辑标题、正文，或修改置顶 / 收藏 / 文件夹后，状态变为「等待自动保存」。
2. 停止输入约 800ms 后自动调用 `PUT /api/notes/:id` 写入 Blob，状态依次显示「保存中…」→「已保存 HH:mm」。
3. `Ctrl/Cmd + S` 立即保存；页面隐藏 / 关闭时通过 `pagehide`、`beforeunload`、`visibilitychange` 强制刷新未保存内容。
4. 保存失败（断网等）会显示「保存失败」，下次输入时自动重试；版本冲突时提示并载入服务器最新版本。

## 附件生命周期

附件（粘贴 / 上传的图片）与笔记引用保持同步，避免 Blob 存储里堆积无主文件：

1. **正文移除图片**：保存笔记（`PUT /api/notes/:id`）时，服务端对比新旧正文中出现的 `/api/files/<id>` 引用；被移除的附件若不再被任何其他笔记（含回收站中的笔记）引用，立即删除 `files/<id>` 与 `file-meta/<id>.json`。
2. **彻底删除笔记**：`DELETE /api/notes/:id?permanent=1` 会清理该笔记曾引用且无其他笔记引用的附件；移到回收站不会删除附件，恢复后图片仍然可用。
3. **多笔记共享**：同一图片被多条笔记引用时，只有最后一条引用被移除或彻底删除后才会真正删除。
4. **上传后切换笔记**：上传完成时若已切换到其他笔记，前端调用 `DELETE /api/files/:id` 丢弃刚上传的附件。
5. **孤儿兜底清理**：每次加载笔记后前端静默调用 `POST /api/files/gc`，清理没有任何笔记引用的历史孤儿附件；上传不足 1 小时的附件有宽限期，避免刚粘贴、自动保存尚未落盘时被误删。

## 编辑器工具栏与分栏同步滚动

编辑页（编辑 / 分栏模式）顶部有一条固定格式工具栏，按钮直接作用于 CodeMirror 编辑器，支持选区包裹与再次点击取消：

| 分组 | 按钮 / 菜单 | 行为 |
| --- | --- | --- |
| 查找 | 放大镜 | 打开 / 关闭 CodeMirror 搜索替换面板（`Ctrl/Cmd + F`），面板按钮与提示中文化 |
| 标题 | 标题菜单 | 正文、标题 1–6（切换 `#` 前缀） |
| 行内样式 | 加粗 / 斜体 / 删除线 / 高亮 / 行内代码 | `**`、`*`、`~~`、`==`、`` ` `` 包裹或取消；空选区使用占位文本并选中 |
| 列表与引用 | 无序列表 / 有序列表 / 任务列表 / 引用 | 行首切换 `- `、`1. `、`- [ ] `、`> ` |
| 链接 | 插入链接 + 下拉 | 链接 `[文本](url)`；脚注引用 `[^n]` 并在文末追加定义 |
| 图片 | 上传图片 + 下拉 | 选择本地图片上传并插入；或插入网络图片占位 |
| 插入 | 插入菜单 | 脚注、引用块、任务列表、分隔线 |
| 代码 | 代码块 + 下拉 | 空围栏或指定语言（TypeScript / JavaScript / Python / SQL / JSON / Bash / HTML / CSS） |
| 表格 | 插入表格 | 3 列 GFM 表格骨架，光标落在首格 |
| 公式 | Σ 菜单 | 行内 `$...$`、块级 `$$ ... $$` |
| 内容块 | Blocks 菜单 | 提示块 NOTE / TIP / IMPORTANT / WARNING / CAUTION，以及折叠提示块 |

**分栏同步滚动**：`mode === 'split'` 时同时监听编辑区 `scrollDOM` 与预览区容器；任一侧滚动后按 `scrollTop / (scrollHeight - clientHeight)` 计算相对进度，把另一侧滚到相同进度。同步写入前记录预期值，对侧事件若在 ±1.5px 容差内视为回环并忽略；切换笔记、退出分栏或回收站视图时两侧滚动位置归零。预览模式（纯阅读）不显示工具栏，移动端工具栏支持横向滑动。

## Markdown 语法支持

渲染管线为 `markdown-it`（`html: false`，禁用原始 HTML 注入）+ 插件 + `DOMPurify` 净化，KaTeX 输出以占位符方式绕过净化后还原。

| 类别 | 语法 |
| --- | --- |
| 基础 | 标题 `#`–`######`（自动生成锚点 id）、段落、**粗体**、*斜体*、~~删除线~~、行内代码、引用（含嵌套）、有序 / 无序 / 嵌套列表、分割线、链接（外链自动新窗口）、图片（`title` 渲染为图注，点击放大灯箱） |
| 表格 | GFM 表格，支持 `:---` / `:---:` / `---:` 左 / 中 / 右对齐，窄屏横向滚动 |
| 任务列表 | `- [ ]` / `- [x]`，支持嵌套子项 |
| 扩展行内 | `==高亮==`、`++插入++`、`~下标~`、`^上标^`、`:smile:` Emoji 短代码 |
| 脚注 | `[^1]` 引用 + `[^1]: 内容`，自动编号并生成返回链接 |
| 数学公式 | 行内 `$E = mc^2$`、块级 `$$ ... $$`（KaTeX，`throwOnError: false`，错误公式显示原文） |
| 提示块 | `> [!NOTE]` / `[!TIP]` / `[!IMPORTANT]` / `[!WARNING]` / `[!CAUTION]`，可自定义标题；`[!TIP]-` 折叠、`[!TIP]+` 默认展开 |
| 代码块 | 围栏代码块显示语言标签与「复制」按钮；highlight.js 高亮，`lib/common` + 额外注册 dockerfile、nginx、powershell、dart、scala、elixir、haskell、graphql、http、protobuf、nix、julia、matlab、groovy、cmake、latex |

## 登录验证

除 `/api/auth/*` 与 `/api/health` 外，所有接口都要求已登录会话，未登录返回 `401 unauthenticated`。

- **首次访问**：没有 `auth/account.json` 时，页面显示「创建管理员账号」，填写用户名（2–32 位字母、数字、`_ . -`，默认 `admin`）与密码（至少 8 位）。创建成功后账号写入 Blob 并直接进入笔记本。
- **会话**：登录成功后服务端生成 32 字节随机 token，返回 `inkstone_session` Cookie（`HttpOnly; SameSite=Lax; Path=/; Max-Age=30 天`，HTTPS 下自动加 `Secure`）。Blob 中只保存 token 的 SHA-256 哈希作为 key，有效期 30 天；页面脚本无法读取该 Cookie。
- **密码存储**：Node 内置 `crypto.scrypt`（N=16384, r=8, p=1, keylen=64）配合 16 字节随机盐，比较时使用 `timingSafeEqual`，不保存明文。
- **失败限流**：同一客户端 IP（哈希后）15 分钟内连续失败 10 次后，后续登录返回 `429 too_many_attempts`，需等待窗口过期；登录成功会清空计数。
- **退出登录**：删除当前会话记录并清除 Cookie，随后前端回到登录页；若会话在服务端失效，前端收到 `401` 会自动退出到登录页。
- **修改密码**：侧栏底部「修改密码」需验证当前密码；修改后保留当前会话，**删除其他所有会话**，其他设备需重新登录。

## 本地开发

```bash
npm install
npm run dev
# 打开 http://localhost:5180
# 前端 Vite 开发服务器（5180），/api 代理到本地 API（8787）
```

本地数据保存在 `.local-data/`，删除该目录即可恢复初始欢迎笔记。单独运行 API：`npm run dev:api`。

## 部署到 EdgeOne Makers

项目根目录已按 Makers 约定组织：`cloud-functions/api/[[default]].js` 为 Node.js 云函数，Vite 构建产物输出到 `dist/`。

**方式一：控制台绑定 Git 仓库**

1. 将本项目推送到 Git 仓库，在 EdgeOne Makers 控制台新建项目并绑定仓库。
2. 构建命令：`npm run build`；输出目录：`dist`（默认值，通常无需修改）。
3. 部署完成后直接访问分配的域名。首次请求会自动创建 `inkstone-notebook` Blob 命名空间并写入欢迎笔记，无需任何额外配置。

**方式二：本地 CLI 部署**

```bash
npm install -g @edgeone/makers
npm run build          # 可选：CLI 部署时也会自动构建
makers deploy          # 首次按提示登录并关联 / 创建项目
```

**已验证：** 使用官方 `@edgeone/makers@1.0.5` 执行 `makers build` 成功，构建器识别为 `static-assets + node-function`，输出到 `.edgeone/`，云函数路由为 `^/api/(.*)$`。

## API

认证相关接口（公开）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/auth/status` | 返回 `{ initialized, authenticated, user }`，用于前端决定显示初始化、登录还是主界面 |
| POST | `/api/auth/setup` | 首次创建管理员账号 `{ username, password }`，成功 `201` 并写入会话 Cookie；已初始化返回 `409 already_initialized` |
| POST | `/api/auth/login` | 登录 `{ username, password }`；失败 `401 invalid_credentials`，限流 `429 too_many_attempts` |
| POST | `/api/auth/logout` | 退出登录，删除会话并清除 Cookie |
| POST | `/api/auth/password` | 修改密码（需登录）`{ currentPassword, newPassword }`；当前密码错误 `400 wrong_password` |

笔记与存储接口（均需登录）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查与当前存储类型（公开） |
| GET | `/api/notes` | 列出全部笔记（首次自动写入欢迎笔记） |
| POST | `/api/notes` | 新建笔记 |
| GET | `/api/notes/:id` | 读取单条笔记 |
| PUT | `/api/notes/:id` | 保存笔记，支持 `expectedRev` 乐观锁；正文中被移除引用的附件会同步清理 |
| DELETE | `/api/notes/:id` | 移到回收站；`?permanent=1` 彻底删除并清理不再被引用的附件（返回 `removedFiles`） |
| POST | `/api/notes/:id/restore` | 从回收站恢复 |
| GET / POST | `/api/folders` | 列出 / 新建文件夹 |
| DELETE | `/api/folders/:id` | 删除文件夹，其中笔记移到未归档 |
| POST | `/api/files` | 上传附件（`multipart/form-data`，字段 `file`，≤ 5 MB） |
| GET | `/api/files/:id` | 读取附件 |
| DELETE | `/api/files/:id` | 直接删除附件（用于上传后切换笔记等场景） |
| POST | `/api/files/gc` | 清理未被任何笔记引用且创建超过 1 小时的孤儿附件，返回 `{ removed }` |

## 限制与说明

- 仅支持单管理员账号；首次访问创建后，所有数据接口均需登录，忘记密码可在 Blob 控制台删除 `auth/account.json`（以及 `sessions/` 下会话文件）重新初始化。
- 部署到 HTTPS 域名后 Cookie 自动带 `Secure`；本地 `http://localhost` 开发不带 `Secure`，浏览器可正常保存。
- 笔记正文上限 1 MB，单个附件上限 5 MB（受云函数请求体 6 MB 限制）。
- 从正文删除图片并保存后，附件会立即从 Blob 删除，之后在编辑器里撤销（Ctrl/Cmd+Z）不会恢复已删除的图片文件；笔记在回收站期间附件保留，彻底删除时才清理。
- 多设备同时编辑同一条笔记时，后保存者会收到版本冲突并载入最新版本，不做自动合并。
- 本地 `npm run dev` 使用文件存储；只有部署到 EdgeOne Makers 后才会真正使用 Blob 存储。
- Markdown 渲染禁用原始 HTML（`html: false`），KaTeX 公式默认 `trust: false`，不支持 `\href` 等可注入链接的命令。
