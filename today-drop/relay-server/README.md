# nx2a-lan relay（远程联机中继）

给 **nx2androidX**（Switch 模拟器 App）做跨网络"局域网"联机用的中继服务：
两个人在各自家里的 Wi-Fi 上玩《洛克人 EXE 合集 Vol.1》的本地联机，由网关把双方的
UDP 游戏包在虚拟局域网里互转。

- 跑在**现有 Altare 网关进程内**，复用同一个 HTTPS 端口，不新开端口、不新开进程
- WebSocket 路径：`/nx2a-lan`
- 游戏数据端口：`12345`（UDP），单包负载上限 **1472 字节**
- 唯一新增运行时依赖：**`ws`**（其余只用 Node 内置模块）
- 语言：TypeScript（Node.js ≥ 18，本目录按 CommonJS 编译）

## 文件一览

| 文件 | 作用 |
| --- | --- |
| `relay-protocol.ts` | 线上协议：常量、14 字节帧编解码、控制消息 JSON 结构、challenge / proof 计算、房间码生成、消息校验 |
| `relay.ts` | 房间管理（创建/加入/离开）、虚拟 IP 分配、帧转发（单播/广播）、心跳计时、房间清理、P2P 信令转发 |
| `nx2a-lan-route.ts` | WebSocket 路由：把 `/nx2a-lan` 的升级请求交给 `relay.ts`，并把 `ws` 套接字适配成 relay 需要的传输层 |
| `relay.test.ts` | 单元测试（`node:test` + `node:assert`，无网络、无真实计时器） |
| `README.md` | 本文件 |

`relay.ts` 不依赖 `ws`，只依赖一个最小的传输接口：

```ts
interface RelayTransport {
  sendText(text: string): void;
  sendBinary(frame: Buffer): void;
  close(code?: number, reason?: string): void;
}
```

所以测试可以完全离线跑，也可以在不想引入 `ws` 时换成仓库里已有的 `ws.js`（见文末）。

## 协议速查

### 1. 连接与鉴权（密码明文永不上线）

```
client                                   server
  |  GET /nx2a-lan  (Upgrade: websocket)   |
  | ------------------------------------> |
  |  {"type":"CHALLENGE","challenge":"..", "bytes":64, "ttlMs":30000}
  | <------------------------------------ |   64 字节随机数，base64
  |  {"type":"JOIN","roomCode":"..","username":"..","proof":"<hex>","challenge":".."}
  | ------------------------------------> |   proof = sha1( sha1(密码) || challenge )
  |  {"type":"JOIN_OK", ...}              |
  | <------------------------------------ |
```

- 服务器只存 `sha1(密码)`（40 位小写 hex），客户端也只发 `proof`。
- `proof` 的算法：`sha1(bytes(sha1hex(密码)) + challenge_bytes)`，输出 hex。`relay-protocol.ts`
  里的 `hashPassword` / `computeProof` / `verifyProof` 就是这套算法。
- challenge 有效期 30 秒（`CHALLENGE_TTL_MS`），过期会回 `JOIN_FAIL{code:"challenge_expired"}` 并补发新的 `CHALLENGE`。
- 创建房间的 `CREATE` 直接把 `sha1(密码)` 发给服务器（作为房间密码），随后加入的人用 `proof` 验证。

### 2. 控制消息（全部 JSON 文本帧）

客户端 → 服务器：`JOIN` `CREATE` `LEAVE` `HEARTBEAT` `SCAN` `CONNECT` `SYNC` `ADV`

| 消息 | 关键字段 |
| --- | --- |
| `CREATE` | `username` `passwordHash` `challenge` `roomName?` `lcVersion?` |
| `JOIN` | `roomCode` `username` `proof` `challenge?` |
| `LEAVE` | — |
| `HEARTBEAT` | `seq` `sentAt?` |
| `SCAN` | — |
| `CONNECT` | `targetIp` 或 `targetUsername` |
| `SYNC` | `lastSeq?` |
| `ADV` | `dataHex`：本机最新广告数据（小写 hex，偶数长度，≤768 字符）；非法值直接忽略，不回包 |

- `CREATE` 的 `lcVersion` 是房主游戏的本地联机版本号（没有就是 0）；`SCAN_RESP` 的每间房会带
  `lcVersion` 和房主的 `hostAdvHex`，`SYNC` / `CREATE_OK` / `JOIN_OK` 的每位成员带 `advHex`
  （没有就是 `""`）。广告数据只透传、不校验内容，客户端拿它还原对方的 `ldn_info`。

服务器 → 客户端：`CHALLENGE`（握手）、`CREATE_OK` `JOIN_OK` `JOIN_FAIL` `MEMBER_JOINED`
`MEMBER_LEFT` `SCAN_RESP` `CONNECT_OK` `SYNC`、心跳回执 `HEARTBEAT`。

- `JOIN_FAIL.code`：`room_not_found` `auth_failed` `name_taken` `room_full` `already_in_room`
  `challenge_expired` `not_in_room` `peer_not_found` `server_busy` `bad_message` `internal_error`，
  并带 `phase: "JOIN" | "CREATE" | "CONNECT"` 说明是哪个环节失败。
- `MEMBER_LEFT.reason`：`left` `disconnected` `timeout` `expired` `room_closed`；
  `reserved: true` 表示座位还在 30 秒保留期内，`roomClosed: true` 表示房主走了整间房关闭。

### 3. P2P 信令

客户端在墙上打洞前后用它交换公网 endpoint，服务器只做转发和记忆：

| 消息 | 方向 | 说明 |
| --- | --- | --- |
| `ENDPOINT` | C→S | `endpoint:{host,port}`、`candidates:[{host,port}]`（局域网地址等） |
| `PEER_ENDPOINT` | S→C | 转发给房间内其他人：`username` `virtualIp` `endpoint` `observedHost` `candidates` |
| `PUNCH_OK` | C→S / S→C | 打洞成功，带 `rttMs` |
| `PUNCH_FAIL` | C→S / S→C | 打洞失败，带 `reason`；之后 `CONNECT_OK.mode` 变成 `relay` |

服务器会记住每个成员的 endpoint（`observedHost` 用 TCP 来源地址兜底）。打洞失败不影响
游戏：所有数据帧一直都会经过中继，`mode` 只是告诉客户端"还要不要试直连"。

### 4. 游戏数据帧（二进制）

14 字节固定头 + 原始 UDP 负载（≤ 76 字节）：

| 偏移 | 长度 | 字段 |
| --- | --- | --- |
| 0 | 1 | 类型，`0x01` = 游戏数据 |
| 1 | 1 | 协议，`0x11` = UDP |
| 2 | 4 | 源虚拟 IP |
| 6 | 4 | 目标虚拟 IP |
| 10 | 2 | 源端口（大端） |
| 12 | 2 | 目标端口（大端，通常 12345） |
| 14 | 0–76 | 原始 UDP 负载 |

- 目标 IP = `10.114.255.255` → **广播**，转发给房间内除发送者以外的所有人；
- 其它目标 IP → 只发给该虚拟 IP 对应的成员，没人占用就丢弃；
- 服务器会把源 IP **改写**成发送者的虚拟 IP，防止冒充别人；
- 超过 76 字节的负载、未知类型、没进房间的连接发来的帧，一律丢弃并记入 `framesDropped`。

### 5. 虚拟 IP 与房间

- 虚拟网段 `10.114.0.1` – `10.114.0.8`，共 8 个座位；
- **建房者永远拿 `10.114.0.1`**，后来的人按 `10.114.0.2` → `.8` 顺序分配，空出来的低位地址优先复用；
- 房间码 6 位，字母表 `ABCDEFGHJKMNPQRSTUVWXYZ23456789`（去掉了 0/O/1/I 这类易混字符）；
- 房间密码是临时的（每次建房客户端生成），服务器只保存它的 sha1。

### 6. 心跳与座位保留

- 客户端每 **10 秒**发一次 `HEARTBEAT`，服务器用同一类型回执 `{seq, serverTime}`；
- 服务器每 5 秒扫一次（心跳间隔的一半），超过 **30 秒**没消息就判定掉线；
- 掉线后座位**保留 30 秒**：虚拟 IP 不变，同名重连直接回到原位（`MEMBER_JOINED.resumed = true`）；
- 30 秒内没回来，座位和虚拟 IP 回收，房间内其他人收到 `MEMBER_LEFT{reason:"expired"}`；
- 房主掉线同样保留座位；房主主动 `LEAVE` 或座位过期，整间房关闭（`roomClosed: true`，关闭码 `4001`）。

## 编译

本目录没有独立的 `package.json` / `tsconfig.json`，直接用仓库根目录的 `tsc` 编译成 CommonJS
（网关的 `index.js` 是 CommonJS，`require()` 需要 `.js`）：

```bash
npm i -D typescript @types/node ws   # ws 是运行时依赖，见下一节
npx tsc today-drop/relay-server/*.ts \
  --outDir today-drop/relay-server/dist \
  --module commonjs --target es2022 --moduleResolution node \
  --strict --esModuleInterop --skipLibCheck
```

产物：`dist/relay-protocol.js` `dist/relay.js` `dist/nx2a-lan-route.js` `dist/relay.test.js`。

也可以放一个 `today-drop/relay-server/tsconfig.json` 固定这些参数：

```json
{
  "compilerOptions": {
    "target": "es2022",
    "module": "commonjs",
    "moduleResolution": "node",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "outDir": "dist",
    "types": ["node"]
  },
  "include": ["*.ts"]
}
```

## 接进现有网关

网关入口是根目录的 `index.js`（`package.json` 的 `main`），它已经有一个
`server.on('upgrade', ...)` 只处理 `/device`。只需要加一个分支：

```js
// index.js 顶部
const nx2aLan = require('./today-drop/relay-server/dist/nx2a-lan-route');

// 替换现有的 upgrade 处理
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url || '/', 'http://localhost');

  if (url.pathname === '/device') {
    return handleDeviceUpgrade(req, socket);
  }

  // 新增：远程联机中继，复用同一个 HTTPS 端口
  if (nx2aLan.isNx2aLanUpgrade(req)) {
    return nx2aLan.handleNx2aLanUpgrade(req, socket, head);
  }

  socket.destroy();
});
```

注意两点：

1. 原来的 `/device` 分支没有用到 `head`；`handleNx2aLanUpgrade` 需要它（`handleUpgrade` 会把
   `head` 里已经读到的字节交回给 `ws`），所以 upgrade 回调要把 `head` 传进来；
2. 同一个进程只应有一个 relay 实例。`getNx2aLanRoute()` 自带进程级单例，重复调用是安全的；
   关停时调用 `closeNx2aLanRoute()`（可选）。

`package.json` 加 `ws` 依赖和两个脚本：

```json
{
  "dependencies": {
    "ws": "^8.18.0"
  },
  "devDependencies": {
    "typescript": "^5.6.0",
    "@types/node": "^22.0.0"
  },
  "scripts": {
    "start": "node index.js",
    "build:relay": "tsc today-drop/relay-server/*.ts --outDir today-drop/relay-server/dist --module commonjs --target es2022 --moduleResolution node --strict --esModuleInterop --skipLibCheck",
    "test:relay": "npm run build:relay && node --test today-drop/relay-server/dist/relay.test.js"
  }
}
```

`ws` 没有随包提供类型声明，`nx2a-lan-route.ts` 里只 `require('ws')` 并用一个小接口描述用到的
三个方法，所以**不需要**再加 `@types/ws`。

部署时二选一：把 `dist/` 一起提交，或在服务器上 `npm run build:relay`。若选择提交产物，就不必
把 `dist/` 写进 `.gitignore`；反之请加一条 `today-drop/relay-server/dist/`。

### 不想引入 `ws` 的话

仓库里已有一份零依赖的 `ws.js`（`acceptWebSocket(req, socket, { subprotocol, maxMessage })`，
返回带 `sendText/close/onMessage/onClose` 的 `conn`）。那就不用 `nx2a-lan-route.ts`，直接在
`index.js` 里接：

```js
const { acceptWebSocket } = require('./ws');
const { RelayServer } = require('./today-drop/relay-server/dist/relay');

const relay = new RelayServer();   // 进程级单例，只建一次
relay.start();

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url || '/', 'http://localhost');
  if (url.pathname === '/device') return handleDeviceUpgrade(req, socket);
  if (url.pathname === '/nx2a-lan') {
    const conn = acceptWebSocket(req, socket, { maxMessage: 64 * 1024 });
    const session = relay.connect({
      sendText: text => conn.sendText(text),
      sendBinary: frame => conn.sendBinary(frame),   // ws.js 需补一个二进制发送
      close: (code, reason) => conn.close(code, reason),
    }, { remoteAddress: socket.remoteAddress });
    conn.onMessage((data, isBinary) => relay.receive(session, data));
    conn.onClose(() => relay.disconnect(session));
    return;
  }
  socket.destroy();
});
```

`relay.ts` 本身一行都不用改，因为传输层就是这个接口。当前版本按需求用的是 `ws`。

## 跑测试

```bash
npm run test:relay
# 或手动：
npx tsc today-drop/relay-server/*.ts --outDir today-drop/relay-server/dist --module commonjs --target es2022 --moduleResolution node --strict --esModuleInterop --skipLibCheck
node --test today-drop/relay-server/dist/relay.test.js
```

测试用注入的时钟和假传输层，不连真实网络、不用真实计时器，覆盖：

- 64 字节 challenge、`sha1(sha1(密码)+challenge)` 证明、错密码/错 challenge；
- 14 字节帧编解码、广播地址、76 字节上限；
- 建房（房主固定 `10.114.0.1`、6 位房间码）、加人（`.2`–`.8`）、满员、离开、房主离开关房；
- 虚拟 IP 低位优先复用；
- 广播转发给房间内其他人（不回送发送者）、单播只到目标、源 IP 被改写、越界目标丢弃；
- 心跳 10 秒保活、30 秒掉线、座位保留 30 秒、同名重连拿回原 IP、过期回收、空房清理；
- P2P：`ENDPOINT` 记忆与转发、`CONNECT_OK` 上报对端 endpoint、`PUNCH_FAIL` 后落回中继；
- `SCAN` / `SYNC` 的房间快照，以及房间外乱发控制消息的失败路径。

## 边界与注意

- 单进程、单实例：房间状态在内存里，重启即清空；多实例部署需要粘性会话或外部状态存储。
- `MAX_ROOMS` 默认 64 间房，`maxPayload` 默认 64 KB（一帧最大 90 字节，够用）。
- 中继只按虚拟 IP 转发，不做乱序重排、不重传、不加密（外层 HTTPS/WSS 已加密）。
- 客户端侧要求：每 10 秒心跳；掉线 30 秒内重连可保住虚拟 IP（游戏内的房间码/存档状态由游戏自己维持）。
