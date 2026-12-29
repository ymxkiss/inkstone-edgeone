
import { createRequire as __createRequire } from 'module';
import { fileURLToPath as __fileURLToPath } from 'url';
import { dirname as __pathDirname } from 'path';

// Global variables
const __filename = __fileURLToPath(import.meta.url);
const __dirname = __pathDirname(__filename);
const require = __createRequire(import.meta.url);

// Global require function
globalThis.require = require;
globalThis.__filename = __filename;
globalThis.__dirname = __dirname;

// Dynamic require handler
globalThis.__dynamicRequire = function(id) {
  try {
    return require(id);
  } catch (err) {
    if (err.code === 'ERR_REQUIRE_ESM') {
      // If the module is ESM, try using import()
      return import(id);
    }
    throw err;
  }
};

// Fix Buffer
if (typeof Buffer === 'undefined') {
  globalThis.Buffer = require('buffer').Buffer;
}

// Fix process
if (typeof process === 'undefined') {
  globalThis.process = require('process');
}

// Fix util.promisify
if (!Symbol.for('nodejs.util.promisify.custom')) {
  Symbol.for('nodejs.util.promisify.custom');
}



// ===== Outbound Net Hook (Production Mode Only) =====
// Injected by EdgeOne CLI. Do NOT modify.
(function() {
  if (globalThis.__edgeoneNetHooked) return;
  globalThis.__edgeoneNetHooked = true;

  // 灰度总开关：整个 hook 都不安装
  if (process.env.EDGEONE_OUTBOUND_HOOK_DISABLED === '1' ||
      process.env.EDGEONE_OUTBOUND_HOOK_DISABLED === 'true') {
    return;
  }

  const __hookMode = (process.env.EDGEONE_OUTBOUND_HOOK_MODE || 'enforce').toLowerCase();
  // observe 模式：只打日志不拦，用于灰度阶段观察误伤
  const __observeOnly = __hookMode === 'observe';

  const __async_hooks = require('async_hooks');
  const __net = require('net');
  const __tls = require('tls');

  // AsyncLocalStorage 单例：runtime 入口 als.run(store, () => handler(...))
  const __als = new __async_hooks.AsyncLocalStorage();
  globalThis.__edgeoneRestrictedALS = __als;

  // ---------- 白名单构建 ----------
  const __staticSuffixes = [
    '.edgeone.site',
    '.tencentyun.com', // OTLP / 观测 collector 常用域名后缀
  ];
  const __staticHosts = new Set([
    'localhost',
    'ip6-localhost',
    'ip6-loopback',
  ]);

  // 动态白名单：从环境变量读取（OTLP endpoint / 用户显式 bypass）
  function __hostFromEndpoint(v) {
    if (!v) return '';
    try {
      // 兼容 "host:port" 与 "http(s)://host[:port]/path" 两种形式
      const s = String(v).trim();
      if (!s) return '';
      if (s.includes('://')) return new URL(s).hostname;
      return s.split('/')[0].split(':')[0];
    } catch (_) {
      return '';
    }
  }

  const __dynamicHosts = new Set();
  const __otlpHost = __hostFromEndpoint(process.env.EDGEONE_OTLP_ENDPOINT);
  if (__otlpHost) __dynamicHosts.add(__otlpHost);

  const __bypassRaw = process.env.EDGEONE_OUTBOUND_BYPASS_HOSTS || '';
  if (__bypassRaw) {
    for (const item of __bypassRaw.split(',')) {
      const h = item.trim();
      if (h) __dynamicHosts.add(h);
    }
  }

  // IPv4 私网 / 回环判定（127.0.0.0/8, ::1）
  function __isLoopbackOrPrivate(host) {
    if (!host || typeof host !== 'string') return false;
    // IPv6 loopback
    if (host === '::1' || host === '[::1]') return true;
    // IPv4 loopback 127.x.x.x
    if (/^127\./.test(host)) return true;
    // 明确不拦 Unix socket path（host 为空、路径含斜杠场景由调用方保证）
    return false;
  }

  function __isWhitelisted(host) {
    if (!host) return true; // Unix socket / undefined host：放行，交给上层
    const h = String(host).toLowerCase();
    if (__staticHosts.has(h)) return true;
    if (__dynamicHosts.has(h)) return true;
    for (const suffix of __staticSuffixes) {
      if (h.endsWith(suffix)) return true;
    }
    if (__isLoopbackOrPrivate(h)) return true;
    return false;
  }

  function __currentRequestId() {
    try {
      const store = __als.getStore();
      return (store && store.requestId) || '';
    } catch (_) { return ''; }
  }

  function __isRestricted() {
    try {
      const store = __als.getStore();
      return !!(store && store.restricted === true);
    } catch (_) { return false; }
  }

  function __buildError(host, port) {
    const rid = __currentRequestId();
    const err = new Error('PagesLimit: egress quota may have been exceeded');
    err.code = 'OUTBOUND_RESTRICTED';
    err.host = host;
    err.port = port;
    return err;
  }

  // observe 模式下发一行结构化 stderr 日志
  function __logObserve(kind, host, port) {
    try {
      const rid = __currentRequestId();
      process.stderr.write(
        JSON.stringify({
          type: 'outbound_restricted_observe',
          kind: kind,
          host: host,
          port: port,
          requestId: rid,
          ts: Date.now(),
        }) + '\n'
      );
    } catch (_) {}
  }

  // ---------- 提取 host/port 的兼容逻辑 ----------
  // net.createConnection / net.connect 签名有多态：
  //   (options[, cb])
  //   (port[, host][, cb])
  //   (path[, cb])  // Unix socket
  function __extractHostPort(args) {
    if (args.length === 0) return { host: '', port: 0, isSocket: false };
    const a0 = args[0];
    if (typeof a0 === 'object' && a0 !== null) {
      if (a0.path) return { host: '', port: 0, isSocket: true };
      return {
        host: a0.host || a0.hostname || '',
        port: Number(a0.port) || 0,
        isSocket: false,
      };
    }
    if (typeof a0 === 'string' && !/^\d+$/.test(a0)) {
      // 视为 Unix socket path
      return { host: '', port: 0, isSocket: true };
    }
    // (port[, host][, cb])
    const port = Number(a0) || 0;
    let host = '';
    if (typeof args[1] === 'string') host = args[1];
    return { host: host, port: port, isSocket: false };
  }

  function __checkAndMaybeBlock(kind, host, port, isSocket) {
    if (isSocket) return null;               // Unix socket 一律放行
    if (!__isRestricted()) return null;      // 本请求未标 restricted
    if (__isWhitelisted(host)) return null;  // 命中白名单

    if (__observeOnly) {
      __logObserve(kind, host, port);
      return null;
    }
    return __buildError(host, port);
  }

  // ---------- Hook net.createConnection / net.connect ----------
  const __origCreateConnection = __net.createConnection;
  const __origConnect = __net.connect;

  function __wrappedCreateConnection() {
    const args = Array.from(arguments);
    const { host, port, isSocket } = __extractHostPort(args);
    const err = __checkAndMaybeBlock('net', host, port, isSocket);
    if (err) {
      // 返回一个立即 emit('error') 的 socket，行为对齐 net 原生的异步错误
      const s = new __net.Socket();
      // 找 callback 参数（最后一个是 function 的）以便同步告知
      const cb = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : null;
      process.nextTick(() => {
        s.emit('error', err);
        if (cb) { try { cb(err); } catch (_) {} }
        try { s.destroy(err); } catch (_) {}
      });
      return s;
    }
    return __origCreateConnection.apply(__net, args);
  }

  __net.createConnection = __wrappedCreateConnection;
  __net.connect = __wrappedCreateConnection;

  // ---------- Hook tls.connect ----------
  // TLS 建连时 tls.connect 内部会走一次 socket 建连（可能通过 net.createConnection，
  // 也可能自行创建），这里补一层同层拦截，避免依赖内部实现细节。
  const __origTlsConnect = __tls.connect;
  __tls.connect = function() {
    const args = Array.from(arguments);
    let host = '';
    let port = 0;
    const a0 = args[0];
    if (typeof a0 === 'object' && a0 !== null) {
      host = a0.host || a0.hostname || a0.servername || '';
      port = Number(a0.port) || 0;
    } else if (typeof a0 === 'number' || (typeof a0 === 'string' && /^\d+$/.test(a0))) {
      port = Number(a0) || 0;
      if (typeof args[1] === 'string') host = args[1];
      else if (typeof args[1] === 'object' && args[1] !== null) {
        host = args[1].host || args[1].hostname || args[1].servername || '';
      }
    }
    const err = __checkAndMaybeBlock('tls', host, port, false);
    if (err) {
      const s = new __tls.TLSSocket(new __net.Socket());
      const cb = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : null;
      process.nextTick(() => {
        s.emit('error', err);
        if (cb) { try { cb(err); } catch (_) {} }
        try { s.destroy(err); } catch (_) {}
      });
      return s;
    }
    return __origTlsConnect.apply(__tls, args);
  };
})();



var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
var __commonJS = (cb, mod) => function __require() {
  return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
};
var __publicField = (obj, key, value) => {
  __defNormalProp(obj, typeof key !== "symbol" ? key + "" : key, value);
  return value;
};
var __accessCheck = (obj, member, msg) => {
  if (!member.has(obj))
    throw TypeError("Cannot " + msg);
};
var __privateGet = (obj, member, getter) => {
  __accessCheck(obj, member, "read from private field");
  return getter ? getter.call(obj) : member.get(obj);
};
var __privateAdd = (obj, member, value) => {
  if (member.has(obj))
    throw TypeError("Cannot add the same private member more than once");
  member instanceof WeakSet ? member.add(obj) : member.set(obj, value);
};
var __privateSet = (obj, member, value, setter) => {
  __accessCheck(obj, member, "write to private field");
  setter ? setter.call(obj, value) : member.set(obj, value);
  return value;
};
var require_stdin = __commonJS({
  "<stdin>"(exports, module) {
    var _e, _t, _a;
    var ds = Object.create;
    var ge = Object.defineProperty;
    var ps = Object.getOwnPropertyDescriptor;
    var gs = Object.getOwnPropertyNames;
    var _s = Object.getPrototypeOf, ms = Object.prototype.hasOwnProperty;
    var b = (t, e) => () => (e || t((e = { exports: {} }).exports, e), e.exports), ys = (t, e) => {
      for (var s in e)
        ge(t, s, { get: e[s], enumerable: true });
    }, et = (t, e, s, r) => {
      if (e && typeof e == "object" || typeof e == "function")
        for (let n of gs(e))
          !ms.call(t, n) && n !== s && ge(t, n, { get: () => e[n], enumerable: !(r = ps(e, n)) || r.enumerable });
      return t;
    };
    var P = (t, e, s) => (s = t != null ? ds(_s(t)) : {}, et(e || !t || !t.__esModule ? ge(s, "default", { value: t, enumerable: true }) : s, t)), Ss = (t) => et(ge({}, "__esModule", { value: true }), t);
    var A = b((xn, rt) => {
      "use strict";
      var tt = ["nodebuffer", "arraybuffer", "fragments"], st = typeof Blob < "u";
      st && tt.push("blob");
      rt.exports = { BINARY_TYPES: tt, CLOSE_TIMEOUT: 3e4, EMPTY_BUFFER: Buffer.alloc(0), GUID: "258EAFA5-E914-47DA-95CA-C5AB0DC85B11", hasBlob: st, kForOnEventAttribute: Symbol("kIsForOnEventAttribute"), kListener: Symbol("kListener"), kStatusCode: Symbol("status-code"), kWebSocket: Symbol("websocket"), NOOP: () => {
      } };
    });
    var ie = b((bn, K) => {
      "use strict";
      var { websocketMask: nt, websocketUnmask: Es } = require("http"), { types: { isAnyArrayBuffer: xs } } = require("util"), { EMPTY_BUFFER: bs } = A(), Ae = Buffer[Symbol.species];
      function ws(t, e) {
        if (t.length === 0)
          return bs;
        if (t.length === 1)
          return t[0];
        let s = Buffer.allocUnsafe(e), r = 0;
        for (let n = 0; n < t.length; n++) {
          let i = t[n];
          s.set(i, r), r += i.length;
        }
        return r < e ? new Ae(s.buffer, s.byteOffset, r) : s;
      }
      function Ne(t, e, s, r, n) {
        for (let i = 0; i < n; i++)
          s[r + i] = t[i] ^ e[i & 3];
      }
      function Be(t, e) {
        for (let s = 0; s < t.length; s++)
          t[s] ^= e[s & 3];
      }
      function Ts(t) {
        return t.length === t.buffer.byteLength ? t.buffer : t.buffer.slice(t.byteOffset, t.byteOffset + t.length);
      }
      function Ie(t) {
        if (Ie.readOnly = true, Buffer.isBuffer(t))
          return t;
        let e;
        return xs(t) ? e = new Ae(t) : ArrayBuffer.isView(t) ? e = new Ae(t.buffer, t.byteOffset, t.byteLength) : (e = Buffer.from(t), Ie.readOnly = false), e;
      }
      K.exports = { concat: ws, mask: Ne, toArrayBuffer: Ts, toBuffer: Ie, unmask: Be };
      if (nt)
        K.exports.mask = function(t, e, s, r, n) {
          n < 24 ? Ne(t, e, s, r, n) : nt(t, e, s, r, n);
        }, K.exports.unmask = function(t, e) {
          t.length < 24 ? Be(t, e) : Es(t, e);
        };
      else if (!process.env.WS_NO_BUFFER_UTIL)
        try {
          let t = require("bufferutil");
          K.exports.mask = function(e, s, r, n, i) {
            i < 48 ? Ne(e, s, r, n, i) : t.mask(e, s, r, n, i);
          }, K.exports.unmask = function(e, s) {
            e.length < 32 ? Be(e, s) : t.unmask(e, s);
          };
        } catch {
        }
    });
    var at = b((wn, ot) => {
      "use strict";
      var it = Symbol("kDone"), Re = Symbol("kRun"), Me = class {
        constructor(e) {
          this[it] = () => {
            this.pending--, this[Re]();
          }, this.concurrency = e || 1 / 0, this.jobs = [], this.pending = 0;
        }
        add(e) {
          this.jobs.push(e), this[Re]();
        }
        [Re]() {
          if (this.pending !== this.concurrency && this.jobs.length) {
            let e = this.jobs.shift();
            this.pending++, e(this[it]);
          }
        }
      };
      ot.exports = Me;
    });
    var Z = b((Tn, ut) => {
      "use strict";
      var oe = require("zlib"), lt = ie(), vs = at(), { kStatusCode: ct } = A(), ks = Buffer[Symbol.species], Os = Buffer.from([0, 0, 255, 255]), me = Symbol("permessage-deflate"), N = Symbol("total-length"), X = Symbol("callback"), M = Symbol("buffers"), J = Symbol("error"), ft = /^(?:[89]|1[0-5])$/, _e2, Ue = class {
        constructor(e) {
          if (this._options = e || {}, this._threshold = this._options.threshold !== void 0 ? this._options.threshold : 1024, this._maxPayload = this._options.maxPayload | 0, this._isServer = !!this._options.isServer, this._deflate = null, this._inflate = null, this.params = null, !_e2) {
            let s = this._options.concurrencyLimit !== void 0 ? this._options.concurrencyLimit : 10;
            _e2 = new vs(s);
          }
        }
        static get extensionName() {
          return "permessage-deflate";
        }
        offer() {
          let e = {};
          return this._options.serverNoContextTakeover && (e.server_no_context_takeover = true), this._options.clientNoContextTakeover && (e.client_no_context_takeover = true), this._options.serverMaxWindowBits && (e.server_max_window_bits = this._options.serverMaxWindowBits), this._options.clientMaxWindowBits ? e.client_max_window_bits = this._options.clientMaxWindowBits : this._options.clientMaxWindowBits == null && (e.client_max_window_bits = true), e;
        }
        accept(e) {
          return e = this.normalizeParams(e), this.params = this._isServer ? this.acceptAsServer(e) : this.acceptAsClient(e), this.params;
        }
        cleanup() {
          if (this._inflate && (this._inflate.close(), this._inflate = null), this._deflate) {
            let e = this._deflate[X];
            this._deflate.close(), this._deflate = null, e && e(new Error("The deflate stream was closed while data was being processed"));
          }
        }
        acceptAsServer(e) {
          let s = this._options, r = e.find((n) => !(s.serverNoContextTakeover === false && n.server_no_context_takeover || n.server_max_window_bits && (s.serverMaxWindowBits === false || typeof s.serverMaxWindowBits == "number" && s.serverMaxWindowBits > n.server_max_window_bits) || typeof s.clientMaxWindowBits == "number" && (typeof n.client_max_window_bits == "number" ? s.clientMaxWindowBits > n.client_max_window_bits : !n.client_max_window_bits)));
          if (!r)
            throw new Error("None of the extension offers can be accepted");
          return s.serverNoContextTakeover && (r.server_no_context_takeover = true), s.clientNoContextTakeover && (r.client_no_context_takeover = true), typeof s.serverMaxWindowBits == "number" && (r.server_max_window_bits = s.serverMaxWindowBits), typeof s.clientMaxWindowBits == "number" ? r.client_max_window_bits = s.clientMaxWindowBits : (r.client_max_window_bits === true || s.clientMaxWindowBits === false) && delete r.client_max_window_bits, r;
        }
        acceptAsClient(e) {
          let s = e[0];
          if (this._options.clientNoContextTakeover === false && s.client_no_context_takeover)
            throw new Error('Unexpected parameter "client_no_context_takeover"');
          if (!s.client_max_window_bits)
            typeof this._options.clientMaxWindowBits == "number" && (s.client_max_window_bits = this._options.clientMaxWindowBits);
          else if (this._options.clientMaxWindowBits === false || typeof this._options.clientMaxWindowBits == "number" && s.client_max_window_bits > this._options.clientMaxWindowBits)
            throw new Error('Unexpected or invalid parameter "client_max_window_bits"');
          return s;
        }
        normalizeParams(e) {
          return e.forEach((s) => {
            Object.keys(s).forEach((r) => {
              let n = s[r];
              if (n.length > 1)
                throw new Error(`Parameter "${r}" must have only a single value`);
              if (n = n[0], r === "client_max_window_bits") {
                if (n !== true) {
                  if (!ft.test(n))
                    throw new TypeError(`Invalid value for parameter "${r}": ${n}`);
                  n = +n;
                } else if (!this._isServer)
                  throw new TypeError(`Invalid value for parameter "${r}": ${n}`);
              } else if (r === "server_max_window_bits") {
                if (!ft.test(n))
                  throw new TypeError(`Invalid value for parameter "${r}": ${n}`);
                n = +n;
              } else if (r === "client_no_context_takeover" || r === "server_no_context_takeover") {
                if (n !== true)
                  throw new TypeError(`Invalid value for parameter "${r}": ${n}`);
              } else
                throw new Error(`Unknown parameter "${r}"`);
              s[r] = n;
            });
          }), e;
        }
        decompress(e, s, r) {
          _e2.add((n) => {
            this._decompress(e, s, (i, o) => {
              n(), r(i, o);
            });
          });
        }
        compress(e, s, r) {
          _e2.add((n) => {
            this._compress(e, s, (i, o) => {
              n(), r(i, o);
            });
          });
        }
        _decompress(e, s, r) {
          let n = this._isServer ? "client" : "server";
          if (!this._inflate) {
            let i = `${n}_max_window_bits`, o = typeof this.params[i] != "number" ? oe.Z_DEFAULT_WINDOWBITS : this.params[i];
            this._inflate = oe.createInflateRaw({ ...this._options.zlibInflateOptions, windowBits: o }), this._inflate[me] = this, this._inflate[N] = 0, this._inflate[M] = [], this._inflate.on("error", Ls), this._inflate.on("data", ht);
          }
          this._inflate[X] = r, this._inflate.write(e), s && this._inflate.write(Os), this._inflate.flush(() => {
            let i = this._inflate[J];
            if (i) {
              this._inflate.close(), this._inflate = null, r(i);
              return;
            }
            let o = lt.concat(this._inflate[M], this._inflate[N]);
            this._inflate._readableState.endEmitted ? (this._inflate.close(), this._inflate = null) : (this._inflate[N] = 0, this._inflate[M] = [], s && this.params[`${n}_no_context_takeover`] && this._inflate.reset()), r(null, o);
          });
        }
        _compress(e, s, r) {
          let n = this._isServer ? "server" : "client";
          if (!this._deflate) {
            let i = `${n}_max_window_bits`, o = typeof this.params[i] != "number" ? oe.Z_DEFAULT_WINDOWBITS : this.params[i];
            this._deflate = oe.createDeflateRaw({ ...this._options.zlibDeflateOptions, windowBits: o }), this._deflate[N] = 0, this._deflate[M] = [], this._deflate.on("data", Cs);
          }
          this._deflate[X] = r, this._deflate.write(e), this._deflate.flush(oe.Z_SYNC_FLUSH, () => {
            if (!this._deflate)
              return;
            let i = lt.concat(this._deflate[M], this._deflate[N]);
            s && (i = new ks(i.buffer, i.byteOffset, i.length - 4)), this._deflate[X] = null, this._deflate[N] = 0, this._deflate[M] = [], s && this.params[`${n}_no_context_takeover`] && this._deflate.reset(), r(null, i);
          });
        }
      };
      ut.exports = Ue;
      function Cs(t) {
        this[M].push(t), this[N] += t.length;
      }
      function ht(t) {
        if (this[N] += t.length, this[me]._maxPayload < 1 || this[N] <= this[me]._maxPayload) {
          this[M].push(t);
          return;
        }
        this[J] = new RangeError("Max payload size exceeded"), this[J].code = "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH", this[J][ct] = 1009, this.removeListener("data", ht), this.reset();
      }
      function Ls(t) {
        if (this[me]._inflate = null, this[J]) {
          this[X](this[J]);
          return;
        }
        t[ct] = 1007, this[X](t);
      }
    });
    var Q = b((vn, ye) => {
      "use strict";
      var { isUtf8: dt } = require("buffer"), { hasBlob: Ps } = A(), As = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1, 1, 1, 1, 1, 0, 0, 1, 1, 0, 1, 1, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 1, 0, 1, 0];
      function Ns(t) {
        return t >= 1e3 && t <= 1014 && t !== 1004 && t !== 1005 && t !== 1006 || t >= 3e3 && t <= 4999;
      }
      function De(t) {
        let e = t.length, s = 0;
        for (; s < e; )
          if (!(t[s] & 128))
            s++;
          else if ((t[s] & 224) === 192) {
            if (s + 1 === e || (t[s + 1] & 192) !== 128 || (t[s] & 254) === 192)
              return false;
            s += 2;
          } else if ((t[s] & 240) === 224) {
            if (s + 2 >= e || (t[s + 1] & 192) !== 128 || (t[s + 2] & 192) !== 128 || t[s] === 224 && (t[s + 1] & 224) === 128 || t[s] === 237 && (t[s + 1] & 224) === 160)
              return false;
            s += 3;
          } else if ((t[s] & 248) === 240) {
            if (s + 3 >= e || (t[s + 1] & 192) !== 128 || (t[s + 2] & 192) !== 128 || (t[s + 3] & 192) !== 128 || t[s] === 240 && (t[s + 1] & 240) === 128 || t[s] === 244 && t[s + 1] > 143 || t[s] > 244)
              return false;
            s += 4;
          } else
            return false;
        return true;
      }
      function Bs(t) {
        return Ps && typeof t == "object" && typeof t.arrayBuffer == "function" && typeof t.type == "string" && typeof t.stream == "function" && (t[Symbol.toStringTag] === "Blob" || t[Symbol.toStringTag] === "File");
      }
      ye.exports = { isBlob: Bs, isValidStatusCode: Ns, isValidUTF8: De, tokenChars: As };
      if (dt)
        ye.exports.isValidUTF8 = function(t) {
          return t.length < 24 ? De(t) : dt(t);
        };
      else if (!process.env.WS_NO_UTF_8_VALIDATE)
        try {
          let t = require("utf-8-validate");
          ye.exports.isValidUTF8 = function(e) {
            return e.length < 32 ? De(e) : t(e);
          };
        } catch {
        }
    });
    var je = b((kn, Et) => {
      "use strict";
      var { Writable: Is } = require("stream"), pt = Z(), { BINARY_TYPES: Rs, EMPTY_BUFFER: gt, kStatusCode: Ms, kWebSocket: Us } = A(), { concat: Fe, toArrayBuffer: Ds, unmask: Fs } = ie(), { isValidStatusCode: qs, isValidUTF8: _t2 } = Q(), ae = Buffer[Symbol.species], T = 0, mt = 1, yt = 2, St = 3, qe = 4, We = 5, Se = 6, $e = class extends Is {
        constructor(e = {}) {
          super(), this._allowSynchronousEvents = e.allowSynchronousEvents !== void 0 ? e.allowSynchronousEvents : true, this._binaryType = e.binaryType || Rs[0], this._extensions = e.extensions || {}, this._isServer = !!e.isServer, this._maxBufferedChunks = e.maxBufferedChunks | 0, this._maxFragments = e.maxFragments | 0, this._maxPayload = e.maxPayload | 0, this._skipUTF8Validation = !!e.skipUTF8Validation, this[Us] = void 0, this._bufferedBytes = 0, this._buffers = [], this._compressed = false, this._payloadLength = 0, this._mask = void 0, this._fragmented = 0, this._masked = false, this._fin = false, this._opcode = 0, this._totalPayloadLength = 0, this._messageLength = 0, this._numFragments = 0, this._fragments = [], this._errored = false, this._loop = false, this._state = T;
        }
        _write(e, s, r) {
          if (this._opcode === 8 && this._state == T)
            return r();
          if (this._maxBufferedChunks > 0 && this._buffers.length >= this._maxBufferedChunks) {
            r(this.createError(RangeError, "Too many buffered chunks", false, 1008, "WS_ERR_TOO_MANY_BUFFERED_PARTS"));
            return;
          }
          this._bufferedBytes += e.length, this._buffers.push(e), this.startLoop(r);
        }
        consume(e) {
          if (this._bufferedBytes -= e, e === this._buffers[0].length)
            return this._buffers.shift();
          if (e < this._buffers[0].length) {
            let r = this._buffers[0];
            return this._buffers[0] = new ae(r.buffer, r.byteOffset + e, r.length - e), new ae(r.buffer, r.byteOffset, e);
          }
          let s = Buffer.allocUnsafe(e);
          do {
            let r = this._buffers[0], n = s.length - e;
            e >= r.length ? s.set(this._buffers.shift(), n) : (s.set(new Uint8Array(r.buffer, r.byteOffset, e), n), this._buffers[0] = new ae(r.buffer, r.byteOffset + e, r.length - e)), e -= r.length;
          } while (e > 0);
          return s;
        }
        startLoop(e) {
          this._loop = true;
          do
            switch (this._state) {
              case T:
                this.getInfo(e);
                break;
              case mt:
                this.getPayloadLength16(e);
                break;
              case yt:
                this.getPayloadLength64(e);
                break;
              case St:
                this.getMask();
                break;
              case qe:
                this.getData(e);
                break;
              case We:
              case Se:
                this._loop = false;
                return;
            }
          while (this._loop);
          this._errored || e();
        }
        getInfo(e) {
          if (this._bufferedBytes < 2) {
            this._loop = false;
            return;
          }
          let s = this._buffers[0];
          if (s.length > 2 ? (this._bufferedBytes -= 2, this._buffers[0] = new ae(s.buffer, s.byteOffset + 2, s.length - 2)) : s = this.consume(2), s[0] & 48) {
            let n = this.createError(RangeError, "RSV2 and RSV3 must be clear", true, 1002, "WS_ERR_UNEXPECTED_RSV_2_3");
            e(n);
            return;
          }
          let r = (s[0] & 64) === 64;
          if (r && !this._extensions[pt.extensionName]) {
            let n = this.createError(RangeError, "RSV1 must be clear", true, 1002, "WS_ERR_UNEXPECTED_RSV_1");
            e(n);
            return;
          }
          if (this._fin = (s[0] & 128) === 128, this._opcode = s[0] & 15, this._payloadLength = s[1] & 127, this._opcode === 0) {
            if (r) {
              let n = this.createError(RangeError, "RSV1 must be clear", true, 1002, "WS_ERR_UNEXPECTED_RSV_1");
              e(n);
              return;
            }
            if (!this._fragmented) {
              let n = this.createError(RangeError, "invalid opcode 0", true, 1002, "WS_ERR_INVALID_OPCODE");
              e(n);
              return;
            }
            this._opcode = this._fragmented;
          } else if (this._opcode === 1 || this._opcode === 2) {
            if (this._fragmented) {
              let n = this.createError(RangeError, `invalid opcode ${this._opcode}`, true, 1002, "WS_ERR_INVALID_OPCODE");
              e(n);
              return;
            }
            this._compressed = r;
          } else if (this._opcode > 7 && this._opcode < 11) {
            if (!this._fin) {
              let n = this.createError(RangeError, "FIN must be set", true, 1002, "WS_ERR_EXPECTED_FIN");
              e(n);
              return;
            }
            if (r) {
              let n = this.createError(RangeError, "RSV1 must be clear", true, 1002, "WS_ERR_UNEXPECTED_RSV_1");
              e(n);
              return;
            }
            if (this._payloadLength > 125 || this._opcode === 8 && this._payloadLength === 1) {
              let n = this.createError(RangeError, `invalid payload length ${this._payloadLength}`, true, 1002, "WS_ERR_INVALID_CONTROL_PAYLOAD_LENGTH");
              e(n);
              return;
            }
          } else {
            let n = this.createError(RangeError, `invalid opcode ${this._opcode}`, true, 1002, "WS_ERR_INVALID_OPCODE");
            e(n);
            return;
          }
          if (!this._fin && !this._fragmented && (this._fragmented = this._opcode), this._masked = (s[1] & 128) === 128, this._isServer) {
            if (!this._masked) {
              let n = this.createError(RangeError, "MASK must be set", true, 1002, "WS_ERR_EXPECTED_MASK");
              e(n);
              return;
            }
          } else if (this._masked) {
            let n = this.createError(RangeError, "MASK must be clear", true, 1002, "WS_ERR_UNEXPECTED_MASK");
            e(n);
            return;
          }
          this._payloadLength === 126 ? this._state = mt : this._payloadLength === 127 ? this._state = yt : this.haveLength(e);
        }
        getPayloadLength16(e) {
          if (this._bufferedBytes < 2) {
            this._loop = false;
            return;
          }
          this._payloadLength = this.consume(2).readUInt16BE(0), this.haveLength(e);
        }
        getPayloadLength64(e) {
          if (this._bufferedBytes < 8) {
            this._loop = false;
            return;
          }
          let s = this.consume(8), r = s.readUInt32BE(0);
          if (r > Math.pow(2, 21) - 1) {
            let n = this.createError(RangeError, "Unsupported WebSocket frame: payload length > 2^53 - 1", false, 1009, "WS_ERR_UNSUPPORTED_DATA_PAYLOAD_LENGTH");
            e(n);
            return;
          }
          this._payloadLength = r * Math.pow(2, 32) + s.readUInt32BE(4), this.haveLength(e);
        }
        haveLength(e) {
          if (this._payloadLength && this._opcode < 8 && (this._totalPayloadLength += this._payloadLength, this._totalPayloadLength > this._maxPayload && this._maxPayload > 0)) {
            let s = this.createError(RangeError, "Max payload size exceeded", false, 1009, "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH");
            e(s);
            return;
          }
          this._masked ? this._state = St : this._state = qe;
        }
        getMask() {
          if (this._bufferedBytes < 4) {
            this._loop = false;
            return;
          }
          this._mask = this.consume(4), this._state = qe;
        }
        getData(e) {
          let s = gt;
          if (this._payloadLength) {
            if (this._bufferedBytes < this._payloadLength) {
              this._loop = false;
              return;
            }
            s = this.consume(this._payloadLength), this._masked && this._mask[0] | this._mask[1] | this._mask[2] | this._mask[3] && Fs(s, this._mask);
          }
          if (this._mask = void 0, this._opcode > 7) {
            this.controlMessage(s, e);
            return;
          }
          if (this._maxFragments > 0 && ++this._numFragments > this._maxFragments) {
            let r = this.createError(RangeError, "Too many message fragments", false, 1008, "WS_ERR_TOO_MANY_BUFFERED_PARTS");
            e(r);
            return;
          }
          if (this._compressed) {
            this._state = We, this.decompress(s, e);
            return;
          }
          s.length && (this._messageLength = this._totalPayloadLength, this._fragments.push(s)), this.dataMessage(e);
        }
        decompress(e, s) {
          this._extensions[pt.extensionName].decompress(e, this._fin, (n, i) => {
            if (n)
              return s(n);
            if (i.length) {
              if (this._messageLength += i.length, this._messageLength > this._maxPayload && this._maxPayload > 0) {
                let o = this.createError(RangeError, "Max payload size exceeded", false, 1009, "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH");
                s(o);
                return;
              }
              this._fragments.push(i);
            }
            this.dataMessage(s), this._state === T && this.startLoop(s);
          });
        }
        dataMessage(e) {
          if (!this._fin) {
            this._state = T;
            return;
          }
          let s = this._messageLength, r = this._fragments;
          if (this._totalPayloadLength = 0, this._messageLength = 0, this._fragmented = 0, this._numFragments = 0, this._fragments = [], this._opcode === 2) {
            let n;
            this._binaryType === "nodebuffer" ? n = Fe(r, s) : this._binaryType === "arraybuffer" ? n = Ds(Fe(r, s)) : this._binaryType === "blob" ? n = new Blob(r) : n = r, this._allowSynchronousEvents ? (this.emit("message", n, true), this._state = T) : (this._state = Se, setImmediate(() => {
              this.emit("message", n, true), this._state = T, this.startLoop(e);
            }));
          } else {
            let n = Fe(r, s);
            if (!this._skipUTF8Validation && !_t2(n)) {
              let i = this.createError(Error, "invalid UTF-8 sequence", true, 1007, "WS_ERR_INVALID_UTF8");
              e(i);
              return;
            }
            this._state === We || this._allowSynchronousEvents ? (this.emit("message", n, false), this._state = T) : (this._state = Se, setImmediate(() => {
              this.emit("message", n, false), this._state = T, this.startLoop(e);
            }));
          }
        }
        controlMessage(e, s) {
          if (this._opcode === 8) {
            if (e.length === 0)
              this._loop = false, this.emit("conclude", 1005, gt), this.end();
            else {
              let r = e.readUInt16BE(0);
              if (!qs(r)) {
                let i = this.createError(RangeError, `invalid status code ${r}`, true, 1002, "WS_ERR_INVALID_CLOSE_CODE");
                s(i);
                return;
              }
              let n = new ae(e.buffer, e.byteOffset + 2, e.length - 2);
              if (!this._skipUTF8Validation && !_t2(n)) {
                let i = this.createError(Error, "invalid UTF-8 sequence", true, 1007, "WS_ERR_INVALID_UTF8");
                s(i);
                return;
              }
              this._loop = false, this.emit("conclude", r, n), this.end();
            }
            this._state = T;
            return;
          }
          this._allowSynchronousEvents ? (this.emit(this._opcode === 9 ? "ping" : "pong", e), this._state = T) : (this._state = Se, setImmediate(() => {
            this.emit(this._opcode === 9 ? "ping" : "pong", e), this._state = T, this.startLoop(s);
          }));
        }
        createError(e, s, r, n, i) {
          this._loop = false, this._errored = true;
          let o = new e(r ? `Invalid WebSocket frame: ${s}` : s);
          return Error.captureStackTrace(o, this.createError), o.code = i, o[Ms] = n, o;
        }
      };
      Et.exports = $e;
    });
    var ze = b((Cn, wt) => {
      "use strict";
      var { Duplex: On } = require("stream"), { randomFillSync: Ws } = require("crypto"), { types: { isUint8Array: $s } } = require("util"), xt = Z(), { EMPTY_BUFFER: js, kWebSocket: Gs, NOOP: Vs } = A(), { isBlob: ee, isValidStatusCode: zs } = Q(), { mask: bt, toBuffer: W } = ie(), v = Symbol("kByteLength"), Hs = Buffer.alloc(4), Ee = 8 * 1024, $, te = Ee, O = 0, Ys = 1, Ks = 2, Ge = class t {
        constructor(e, s, r) {
          this._extensions = s || {}, r && (this._generateMask = r, this._maskBuffer = Buffer.alloc(4)), this._socket = e, this._firstFragment = true, this._compress = false, this._bufferedBytes = 0, this._queue = [], this._state = O, this.onerror = Vs, this[Gs] = void 0;
        }
        static frame(e, s) {
          let r, n = false, i = 2, o = false;
          s.mask && (r = s.maskBuffer || Hs, s.generateMask ? s.generateMask(r) : (te === Ee && ($ === void 0 && ($ = Buffer.alloc(Ee)), Ws($, 0, Ee), te = 0), r[0] = $[te++], r[1] = $[te++], r[2] = $[te++], r[3] = $[te++]), o = (r[0] | r[1] | r[2] | r[3]) === 0, i = 6);
          let l;
          typeof e == "string" ? (!s.mask || o) && s[v] !== void 0 ? l = s[v] : (e = Buffer.from(e), l = e.length) : (l = e.length, n = s.mask && s.readOnly && !o);
          let f = l;
          l >= 65536 ? (i += 8, f = 127) : l > 125 && (i += 2, f = 126);
          let a = Buffer.allocUnsafe(n ? l + i : i);
          return a[0] = s.fin ? s.opcode | 128 : s.opcode, s.rsv1 && (a[0] |= 64), a[1] = f, f === 126 ? a.writeUInt16BE(l, 2) : f === 127 && (a[2] = a[3] = 0, a.writeUIntBE(l, 4, 6)), s.mask ? (a[1] |= 128, a[i - 4] = r[0], a[i - 3] = r[1], a[i - 2] = r[2], a[i - 1] = r[3], l ? o ? [a, e] : n ? (bt(e, r, a, i, l), [a]) : (bt(e, r, e, 0, l), [a, e]) : [a]) : l ? [a, e] : [a];
        }
        close(e, s, r, n) {
          let i;
          if (e === void 0)
            i = js;
          else {
            if (typeof e != "number" || !zs(e))
              throw new TypeError("First argument must be a valid error code number");
            if (s === void 0 || !s.length)
              i = Buffer.allocUnsafe(2), i.writeUInt16BE(e, 0);
            else {
              let l = Buffer.byteLength(s);
              if (l > 123)
                throw new RangeError("The message must not be greater than 123 bytes");
              if (i = Buffer.allocUnsafe(2 + l), i.writeUInt16BE(e, 0), typeof s == "string")
                i.write(s, 2);
              else if ($s(s))
                i.set(s, 2);
              else
                throw new TypeError("Second argument must be a string or a Uint8Array");
            }
          }
          let o = { [v]: i.length, fin: true, generateMask: this._generateMask, mask: r, maskBuffer: this._maskBuffer, opcode: 8, readOnly: false, rsv1: false };
          this._state !== O ? this.enqueue([this.dispatch, i, false, o, n]) : this.sendFrame(t.frame(i, o), n);
        }
        ping(e, s, r) {
          let n, i;
          if (typeof e == "string" ? (n = Buffer.byteLength(e), i = false) : ee(e) ? (n = e.size, i = false) : (e = W(e), n = e.length, i = W.readOnly), n > 125)
            throw new RangeError("The data size must not be greater than 125 bytes");
          let o = { [v]: n, fin: true, generateMask: this._generateMask, mask: s, maskBuffer: this._maskBuffer, opcode: 9, readOnly: i, rsv1: false };
          ee(e) ? this._state !== O ? this.enqueue([this.getBlobData, e, false, o, r]) : this.getBlobData(e, false, o, r) : this._state !== O ? this.enqueue([this.dispatch, e, false, o, r]) : this.sendFrame(t.frame(e, o), r);
        }
        pong(e, s, r) {
          let n, i;
          if (typeof e == "string" ? (n = Buffer.byteLength(e), i = false) : ee(e) ? (n = e.size, i = false) : (e = W(e), n = e.length, i = W.readOnly), n > 125)
            throw new RangeError("The data size must not be greater than 125 bytes");
          let o = { [v]: n, fin: true, generateMask: this._generateMask, mask: s, maskBuffer: this._maskBuffer, opcode: 10, readOnly: i, rsv1: false };
          ee(e) ? this._state !== O ? this.enqueue([this.getBlobData, e, false, o, r]) : this.getBlobData(e, false, o, r) : this._state !== O ? this.enqueue([this.dispatch, e, false, o, r]) : this.sendFrame(t.frame(e, o), r);
        }
        send(e, s, r) {
          let n = this._extensions[xt.extensionName], i = s.binary ? 2 : 1, o = s.compress, l, f;
          typeof e == "string" ? (l = Buffer.byteLength(e), f = false) : ee(e) ? (l = e.size, f = false) : (e = W(e), l = e.length, f = W.readOnly), this._firstFragment ? (this._firstFragment = false, o && n && n.params[n._isServer ? "server_no_context_takeover" : "client_no_context_takeover"] && (o = l >= n._threshold), this._compress = o) : (o = false, i = 0), s.fin && (this._firstFragment = true);
          let a = { [v]: l, fin: s.fin, generateMask: this._generateMask, mask: s.mask, maskBuffer: this._maskBuffer, opcode: i, readOnly: f, rsv1: o };
          ee(e) ? this._state !== O ? this.enqueue([this.getBlobData, e, this._compress, a, r]) : this.getBlobData(e, this._compress, a, r) : this._state !== O ? this.enqueue([this.dispatch, e, this._compress, a, r]) : this.dispatch(e, this._compress, a, r);
        }
        getBlobData(e, s, r, n) {
          this._bufferedBytes += r[v], this._state = Ks, e.arrayBuffer().then((i) => {
            if (this._socket.destroyed) {
              let l = new Error("The socket was closed while the blob was being read");
              process.nextTick(Ve, this, l, n);
              return;
            }
            this._bufferedBytes -= r[v];
            let o = W(i);
            s ? this.dispatch(o, s, r, n) : (this._state = O, this.sendFrame(t.frame(o, r), n), this.dequeue());
          }).catch((i) => {
            process.nextTick(Xs, this, i, n);
          });
        }
        dispatch(e, s, r, n) {
          if (!s) {
            this.sendFrame(t.frame(e, r), n);
            return;
          }
          let i = this._extensions[xt.extensionName];
          this._bufferedBytes += r[v], this._state = Ys, i.compress(e, r.fin, (o, l) => {
            if (this._socket.destroyed) {
              let f = new Error("The socket was closed while data was being compressed");
              Ve(this, f, n);
              return;
            }
            this._bufferedBytes -= r[v], this._state = O, r.readOnly = false, this.sendFrame(t.frame(l, r), n), this.dequeue();
          });
        }
        dequeue() {
          for (; this._state === O && this._queue.length; ) {
            let e = this._queue.shift();
            this._bufferedBytes -= e[3][v], Reflect.apply(e[0], this, e.slice(1));
          }
        }
        enqueue(e) {
          this._bufferedBytes += e[3][v], this._queue.push(e);
        }
        sendFrame(e, s) {
          e.length === 2 ? (this._socket.cork(), this._socket.write(e[0]), this._socket.write(e[1], s), this._socket.uncork()) : this._socket.write(e[0], s);
        }
      };
      wt.exports = Ge;
      function Ve(t, e, s) {
        typeof s == "function" && s(e);
        for (let r = 0; r < t._queue.length; r++) {
          let n = t._queue[r], i = n[n.length - 1];
          typeof i == "function" && i(e);
        }
      }
      function Xs(t, e, s) {
        Ve(t, e, s), t.onerror(e);
      }
    });
    var Nt = b((Ln, At) => {
      "use strict";
      var { kForOnEventAttribute: le, kListener: He } = A(), Tt = Symbol("kCode"), vt = Symbol("kData"), kt = Symbol("kError"), Ot = Symbol("kMessage"), Ct = Symbol("kReason"), se = Symbol("kTarget"), Lt = Symbol("kType"), Pt = Symbol("kWasClean"), B = class {
        constructor(e) {
          this[se] = null, this[Lt] = e;
        }
        get target() {
          return this[se];
        }
        get type() {
          return this[Lt];
        }
      };
      Object.defineProperty(B.prototype, "target", { enumerable: true });
      Object.defineProperty(B.prototype, "type", { enumerable: true });
      var j = class extends B {
        constructor(e, s = {}) {
          super(e), this[Tt] = s.code === void 0 ? 0 : s.code, this[Ct] = s.reason === void 0 ? "" : s.reason, this[Pt] = s.wasClean === void 0 ? false : s.wasClean;
        }
        get code() {
          return this[Tt];
        }
        get reason() {
          return this[Ct];
        }
        get wasClean() {
          return this[Pt];
        }
      };
      Object.defineProperty(j.prototype, "code", { enumerable: true });
      Object.defineProperty(j.prototype, "reason", { enumerable: true });
      Object.defineProperty(j.prototype, "wasClean", { enumerable: true });
      var re = class extends B {
        constructor(e, s = {}) {
          super(e), this[kt] = s.error === void 0 ? null : s.error, this[Ot] = s.message === void 0 ? "" : s.message;
        }
        get error() {
          return this[kt];
        }
        get message() {
          return this[Ot];
        }
      };
      Object.defineProperty(re.prototype, "error", { enumerable: true });
      Object.defineProperty(re.prototype, "message", { enumerable: true });
      var fe = class extends B {
        constructor(e, s = {}) {
          super(e), this[vt] = s.data === void 0 ? null : s.data;
        }
        get data() {
          return this[vt];
        }
      };
      Object.defineProperty(fe.prototype, "data", { enumerable: true });
      var Js = { addEventListener(t, e, s = {}) {
        for (let n of this.listeners(t))
          if (!s[le] && n[He] === e && !n[le])
            return;
        let r;
        if (t === "message")
          r = function(i, o) {
            let l = new fe("message", { data: o ? i : i.toString() });
            l[se] = this, xe(e, this, l);
          };
        else if (t === "close")
          r = function(i, o) {
            let l = new j("close", { code: i, reason: o.toString(), wasClean: this._closeFrameReceived && this._closeFrameSent });
            l[se] = this, xe(e, this, l);
          };
        else if (t === "error")
          r = function(i) {
            let o = new re("error", { error: i, message: i.message });
            o[se] = this, xe(e, this, o);
          };
        else if (t === "open")
          r = function() {
            let i = new B("open");
            i[se] = this, xe(e, this, i);
          };
        else
          return;
        r[le] = !!s[le], r[He] = e, s.once ? this.once(t, r) : this.on(t, r);
      }, removeEventListener(t, e) {
        for (let s of this.listeners(t))
          if (s[He] === e && !s[le]) {
            this.removeListener(t, s);
            break;
          }
      } };
      At.exports = { CloseEvent: j, ErrorEvent: re, Event: B, EventTarget: Js, MessageEvent: fe };
      function xe(t, e, s) {
        typeof t == "object" && t.handleEvent ? t.handleEvent.call(t, s) : t.call(e, s);
      }
    });
    var be = b((Pn, Bt) => {
      "use strict";
      var { tokenChars: ce } = Q();
      function C(t, e, s) {
        t[e] === void 0 ? t[e] = [s] : t[e].push(s);
      }
      function Zs(t) {
        let e = /* @__PURE__ */ Object.create(null), s = /* @__PURE__ */ Object.create(null), r = false, n = false, i = false, o, l, f = -1, a = -1, c = -1, h = 0;
        for (; h < t.length; h++)
          if (a = t.charCodeAt(h), o === void 0)
            if (c === -1 && ce[a] === 1)
              f === -1 && (f = h);
            else if (h !== 0 && (a === 32 || a === 9))
              c === -1 && f !== -1 && (c = h);
            else if (a === 59 || a === 44) {
              if (f === -1)
                throw new SyntaxError(`Unexpected character at index ${h}`);
              c === -1 && (c = h);
              let m = t.slice(f, c);
              a === 44 ? (C(e, m, s), s = /* @__PURE__ */ Object.create(null)) : o = m, f = c = -1;
            } else
              throw new SyntaxError(`Unexpected character at index ${h}`);
          else if (l === void 0)
            if (c === -1 && ce[a] === 1)
              f === -1 && (f = h);
            else if (a === 32 || a === 9)
              c === -1 && f !== -1 && (c = h);
            else if (a === 59 || a === 44) {
              if (f === -1)
                throw new SyntaxError(`Unexpected character at index ${h}`);
              c === -1 && (c = h), C(s, t.slice(f, c), true), a === 44 && (C(e, o, s), s = /* @__PURE__ */ Object.create(null), o = void 0), f = c = -1;
            } else if (a === 61 && f !== -1 && c === -1)
              l = t.slice(f, h), f = c = -1;
            else
              throw new SyntaxError(`Unexpected character at index ${h}`);
          else if (n) {
            if (ce[a] !== 1)
              throw new SyntaxError(`Unexpected character at index ${h}`);
            f === -1 ? f = h : r || (r = true), n = false;
          } else if (i)
            if (ce[a] === 1)
              f === -1 && (f = h);
            else if (a === 34 && f !== -1)
              i = false, c = h;
            else if (a === 92)
              n = true;
            else
              throw new SyntaxError(`Unexpected character at index ${h}`);
          else if (a === 34 && t.charCodeAt(h - 1) === 61)
            i = true;
          else if (c === -1 && ce[a] === 1)
            f === -1 && (f = h);
          else if (f !== -1 && (a === 32 || a === 9))
            c === -1 && (c = h);
          else if (a === 59 || a === 44) {
            if (f === -1)
              throw new SyntaxError(`Unexpected character at index ${h}`);
            c === -1 && (c = h);
            let m = t.slice(f, c);
            r && (m = m.replace(/\\/g, ""), r = false), C(s, l, m), a === 44 && (C(e, o, s), s = /* @__PURE__ */ Object.create(null), o = void 0), l = void 0, f = c = -1;
          } else
            throw new SyntaxError(`Unexpected character at index ${h}`);
        if (f === -1 || i || a === 32 || a === 9)
          throw new SyntaxError("Unexpected end of input");
        c === -1 && (c = h);
        let p = t.slice(f, c);
        return o === void 0 ? C(e, p, s) : (l === void 0 ? C(s, p, true) : r ? C(s, l, p.replace(/\\/g, "")) : C(s, l, p), C(e, o, s)), e;
      }
      function Qs(t) {
        return Object.keys(t).map((e) => {
          let s = t[e];
          return Array.isArray(s) || (s = [s]), s.map((r) => [e].concat(Object.keys(r).map((n) => {
            let i = r[n];
            return Array.isArray(i) || (i = [i]), i.map((o) => o === true ? n : `${n}=${o}`).join("; ");
          })).join("; ")).join(", ");
        }).join(", ");
      }
      Bt.exports = { format: Qs, parse: Zs };
    });
    var ve = b((Bn, Vt) => {
      "use strict";
      var er = require("events"), tr = require("https"), sr = require("http"), Ut = require("net"), It = require("querystring"), rr = require("tls"), { randomBytes: nr, createHash: ir } = require("crypto"), { Duplex: An, Readable: Nn } = require("stream"), { URL: we } = require("url"), U = Z(), or = je(), ar = ze(), { isBlob: lr } = Q(), { BINARY_TYPES: Rt, CLOSE_TIMEOUT: fr, EMPTY_BUFFER: he, GUID: cr, kForOnEventAttribute: Ye, kListener: hr, kStatusCode: ur, kWebSocket: S, NOOP: dr } = A(), { EventTarget: { addEventListener: pr, removeEventListener: gr } } = Nt(), { format: _r, parse: mr } = be(), { toBuffer: yr } = ie(), Dt = Symbol("kAborted"), Ke = [8, 13], I = ["CONNECTING", "OPEN", "CLOSING", "CLOSED"], Sr = /^[!#$%&'*+\-.0-9A-Z^_`|a-z~]+$/, g = class t extends er {
        constructor(e, s, r) {
          super(), this._binaryType = Rt[0], this._closeCode = 1006, this._closeFrameReceived = false, this._closeFrameSent = false, this._closeMessage = he, this._closeTimer = null, this._errorEmitted = false, this._extensions = {}, this._paused = false, this._protocol = "", this._readyState = t.CONNECTING, this._receiver = null, this._sender = null, this._socket = null, e !== null ? (this._bufferedAmount = 0, this._isServer = false, this._redirects = 0, s === void 0 ? !r || r.protocols === void 0 ? s = [] : Array.isArray(r.protocols) ? s = r.protocols : s = [r.protocols] : Array.isArray(s) || (typeof s == "object" && s !== null ? (r = s, r.protocols === void 0 ? s = [] : Array.isArray(r.protocols) ? s = r.protocols : s = [r.protocols]) : s = [s]), r = Ft(this, e, s, r)) : this._isServer = true, r.autoPong && (this._autoPong = true, this._autoPongComplete = () => Or(this), this._pendingAutoPongs = 0, this._maxPendingAutoPongs = r.maxPendingAutoPongs | 0), this._closeTimeout = r.closeTimeout;
        }
        get binaryType() {
          return this._binaryType;
        }
        set binaryType(e) {
          Rt.includes(e) && (this._binaryType = e, this._receiver && (this._receiver._binaryType = e));
        }
        get bufferedAmount() {
          return this._socket ? this._socket._writableState.length + this._sender._bufferedBytes : this._bufferedAmount;
        }
        get extensions() {
          return Object.keys(this._extensions).join();
        }
        get isPaused() {
          return this._paused;
        }
        get onclose() {
          return null;
        }
        get onerror() {
          return null;
        }
        get onopen() {
          return null;
        }
        get onmessage() {
          return null;
        }
        get protocol() {
          return this._protocol;
        }
        get readyState() {
          return this._readyState;
        }
        get url() {
          return this._url;
        }
        setSocket(e, s, r) {
          let n = new or({ allowSynchronousEvents: r.allowSynchronousEvents, binaryType: this.binaryType, extensions: this._extensions, isServer: this._isServer, maxBufferedChunks: r.maxBufferedChunks, maxFragments: r.maxFragments, maxPayload: r.maxPayload, skipUTF8Validation: r.skipUTF8Validation }), i = new ar(e, this._extensions, r.generateMask);
          this._receiver = n, this._sender = i, this._socket = e, n[S] = this, i[S] = this, e[S] = this, n.on("conclude", br), n.on("drain", wr), n.on("error", Tr), n.on("message", vr), n.on("ping", kr), n.on("pong", Cr), i.onerror = Lr, e.setTimeout && e.setTimeout(0), e.setNoDelay && e.setNoDelay(), s.length > 0 && e.unshift(s), e.on("close", $t), e.on("data", Te), e.on("end", jt), e.on("error", Gt), this._readyState = t.OPEN, this.emit("open");
        }
        emitClose() {
          if (!this._socket) {
            this._readyState = t.CLOSED, this.emit("close", this._closeCode, this._closeMessage);
            return;
          }
          this._extensions[U.extensionName] && this._extensions[U.extensionName].cleanup(), this._receiver.removeAllListeners(), this._readyState = t.CLOSED, this.emit("close", this._closeCode, this._closeMessage);
        }
        close(e, s) {
          if (this.readyState !== t.CLOSED) {
            if (this.readyState === t.CONNECTING) {
              w(this, this._req, "WebSocket was closed before the connection was established");
              return;
            }
            if (this.readyState === t.CLOSING) {
              this._closeFrameSent && (this._closeFrameReceived || this._receiver._writableState.errorEmitted) && this._socket.end();
              return;
            }
            this._sender.close(e, s, !this._isServer, (r) => {
              r || (this._closeFrameSent = true, (this._closeFrameReceived || this._receiver._writableState.errorEmitted) && this._socket.end());
            }), this._readyState = t.CLOSING, Wt(this);
          }
        }
        pause() {
          this.readyState === t.CONNECTING || this.readyState === t.CLOSED || (this._paused = true, this._socket.pause());
        }
        ping(e, s, r) {
          if (this.readyState === t.CONNECTING)
            throw new Error("WebSocket is not open: readyState 0 (CONNECTING)");
          if (typeof e == "function" ? (r = e, e = s = void 0) : typeof s == "function" && (r = s, s = void 0), typeof e == "number" && (e = e.toString()), this.readyState !== t.OPEN) {
            Xe(this, e, r);
            return;
          }
          s === void 0 && (s = !this._isServer), this._sender.ping(e || he, s, r);
        }
        pong(e, s, r) {
          if (this.readyState === t.CONNECTING)
            throw new Error("WebSocket is not open: readyState 0 (CONNECTING)");
          if (typeof e == "function" ? (r = e, e = s = void 0) : typeof s == "function" && (r = s, s = void 0), typeof e == "number" && (e = e.toString()), this.readyState !== t.OPEN) {
            Xe(this, e, r);
            return;
          }
          s === void 0 && (s = !this._isServer), this._sender.pong(e || he, s, r);
        }
        resume() {
          this.readyState === t.CONNECTING || this.readyState === t.CLOSED || (this._paused = false, this._receiver._writableState.needDrain || this._socket.resume());
        }
        send(e, s, r) {
          if (this.readyState === t.CONNECTING)
            throw new Error("WebSocket is not open: readyState 0 (CONNECTING)");
          if (typeof s == "function" && (r = s, s = {}), typeof e == "number" && (e = e.toString()), this.readyState !== t.OPEN) {
            Xe(this, e, r);
            return;
          }
          let n = { binary: typeof e != "string", mask: !this._isServer, compress: true, fin: true, ...s };
          this._extensions[U.extensionName] || (n.compress = false), this._sender.send(e || he, n, r);
        }
        terminate() {
          if (this.readyState !== t.CLOSED) {
            if (this.readyState === t.CONNECTING) {
              w(this, this._req, "WebSocket was closed before the connection was established");
              return;
            }
            this._socket && (this._readyState = t.CLOSING, this._socket.destroy());
          }
        }
      };
      Object.defineProperty(g, "CONNECTING", { enumerable: true, value: I.indexOf("CONNECTING") });
      Object.defineProperty(g.prototype, "CONNECTING", { enumerable: true, value: I.indexOf("CONNECTING") });
      Object.defineProperty(g, "OPEN", { enumerable: true, value: I.indexOf("OPEN") });
      Object.defineProperty(g.prototype, "OPEN", { enumerable: true, value: I.indexOf("OPEN") });
      Object.defineProperty(g, "CLOSING", { enumerable: true, value: I.indexOf("CLOSING") });
      Object.defineProperty(g.prototype, "CLOSING", { enumerable: true, value: I.indexOf("CLOSING") });
      Object.defineProperty(g, "CLOSED", { enumerable: true, value: I.indexOf("CLOSED") });
      Object.defineProperty(g.prototype, "CLOSED", { enumerable: true, value: I.indexOf("CLOSED") });
      ["binaryType", "bufferedAmount", "extensions", "isPaused", "protocol", "readyState", "url"].forEach((t) => {
        Object.defineProperty(g.prototype, t, { enumerable: true });
      });
      ["open", "error", "close", "message"].forEach((t) => {
        Object.defineProperty(g.prototype, `on${t}`, { enumerable: true, get() {
          for (let e of this.listeners(t))
            if (e[Ye])
              return e[hr];
          return null;
        }, set(e) {
          for (let s of this.listeners(t))
            if (s[Ye]) {
              this.removeListener(t, s);
              break;
            }
          typeof e == "function" && this.addEventListener(t, e, { [Ye]: true });
        } });
      });
      g.prototype.addEventListener = pr;
      g.prototype.removeEventListener = gr;
      Vt.exports = g;
      function Ft(t, e, s, r) {
        let n = { allowSynchronousEvents: true, autoPong: true, closeTimeout: fr, protocolVersion: Ke[1], maxBufferedChunks: 262144, maxFragments: 16384, maxPayload: 104857600, maxPendingAutoPongs: 60, skipUTF8Validation: false, perMessageDeflate: true, followRedirects: false, maxRedirects: 10, ...r, socketPath: void 0, hostname: void 0, protocol: void 0, protocols: void 0, timeout: void 0, method: "GET", host: void 0, path: void 0, port: void 0 };
        if (!Ke.includes(n.protocolVersion))
          throw new RangeError(`Unsupported protocol version: ${n.protocolVersion} (supported versions: ${Ke.join(", ")})`);
        let i;
        if (e instanceof we)
          i = e;
        else
          try {
            i = new we(e);
          } catch {
            throw new SyntaxError(`Invalid URL: ${e}`);
          }
        (i.protocol === "http:" || i.protocol === "https:") && (i = new we(i), i.protocol = i.protocol === "http:" ? "ws:" : "wss:"), t._url = i.href;
        let o = i.protocol === "wss:", l = i.protocol === "ws+unix:", f;
        if (i.protocol !== "ws:" && !o && !l ? f = `The URL's protocol must be one of "ws:", "wss:", "http:", "https:", or "ws+unix:"` : l && !i.pathname ? f = "The URL's pathname is empty" : i.hash && (f = "The URL contains a fragment identifier"), f) {
          let u = new SyntaxError(f);
          if (t._redirects === 0)
            throw u;
          ue(t, u);
          return;
        }
        let a = o ? 443 : 80, c = nr(16).toString("base64"), h = o ? tr.request : sr.request, p = /* @__PURE__ */ new Set(), m;
        if (n.createConnection = n.createConnection || (o ? xr : Er), n.defaultPort = n.defaultPort || a, n.port = i.port || a, n.host = i.hostname.startsWith("[") ? i.hostname.slice(1, -1) : i.hostname, n.headers = { ...n.headers, "Sec-WebSocket-Version": n.protocolVersion, "Sec-WebSocket-Key": c, Connection: "Upgrade", Upgrade: "websocket" }, n.path = i.pathname + i.search, n.timeout = n.handshakeTimeout, n.perMessageDeflate && (m = new U({ ...n.perMessageDeflate, isServer: false, maxPayload: n.maxPayload }), n.headers["Sec-WebSocket-Extensions"] = _r({ [U.extensionName]: m.offer() })), s.length) {
          for (let u of s) {
            if (typeof u != "string" || !Sr.test(u) || p.has(u))
              throw new SyntaxError("An invalid or duplicated subprotocol was specified");
            p.add(u);
          }
          n.headers["Sec-WebSocket-Protocol"] = s.join(",");
        }
        if (n.origin && (n.protocolVersion < 13 ? n.headers["Sec-WebSocket-Origin"] = n.origin : n.headers.Origin = n.origin), i.username || i.password) {
          let u = It.unescape(i.username), _ = It.unescape(i.password);
          n.auth = `${u}:${_}`;
        }
        if (l) {
          let u = n.path.indexOf(":");
          u === -1 ? (n.socketPath = n.path, n.path = "") : (n.socketPath = n.path.slice(0, u), n.path = n.path.slice(u + 1));
        }
        let y;
        if (n.followRedirects) {
          if (t._redirects === 0) {
            t._originalIpc = l, t._originalSecure = o, t._originalHostOrSocketPath = l ? n.socketPath : i.host;
            let u = r && r.headers;
            if (r = { ...r, headers: {} }, u)
              for (let [_, R] of Object.entries(u))
                r.headers[_.toLowerCase()] = R;
          } else if (t.listenerCount("redirect") === 0) {
            let u = l ? t._originalIpc ? n.socketPath === t._originalHostOrSocketPath : false : t._originalIpc ? false : i.host === t._originalHostOrSocketPath;
            (!u || t._originalSecure && !o) && (delete n.headers.authorization, delete n.headers.cookie, u || delete n.headers.host, n.auth = void 0);
          }
          n.auth && !r.headers.authorization && (r.headers.authorization = "Basic " + Buffer.from(n.auth).toString("base64"));
          try {
            y = t._req = h(n);
          } catch (u) {
            if (t._redirects === 0)
              throw u;
            ue(t, u);
            return;
          }
          t._redirects && t.emit("redirect", t.url, y);
        } else
          y = t._req = h(n);
        return n.timeout && y.on("timeout", () => {
          w(t, y, "Opening handshake has timed out");
        }), y.on("error", (u) => {
          y === null || y[Dt] || (y = t._req = null, ue(t, u));
        }), y.on("response", (u) => {
          let _ = u.headers.location, R = u.statusCode;
          if (_ && n.followRedirects && R >= 300 && R < 400) {
            if (++t._redirects > n.maxRedirects) {
              w(t, y, "Maximum redirects exceeded");
              return;
            }
            y.abort();
            let d;
            try {
              d = new we(_, e);
            } catch {
              let q = new SyntaxError(`Invalid URL: ${_}`);
              ue(t, q);
              return;
            }
            Ft(t, d, s, r);
          } else
            t.emit("unexpected-response", y, u) || w(t, y, `Unexpected server response: ${u.statusCode}`);
        }), y.on("upgrade", (u, _, R) => {
          if (t.emit("upgrade", u), t.readyState !== g.CONNECTING)
            return;
          y = t._req = null;
          let d = u.headers.upgrade;
          if (d === void 0 || d.toLowerCase() !== "websocket") {
            w(t, _, "Invalid Upgrade header");
            return;
          }
          let Pe = ir("sha1").update(c + cr).digest("base64");
          if (u.headers["sec-websocket-accept"] !== Pe) {
            w(t, _, "Invalid Sec-WebSocket-Accept header");
            return;
          }
          let q = u.headers["sec-websocket-protocol"], L;
          if (q !== void 0 ? p.size ? p.has(q) || (L = "Server sent an invalid subprotocol") : L = "Server sent a subprotocol but none was requested" : p.size && (L = "Server sent no subprotocol"), L) {
            w(t, _, L);
            return;
          }
          q && (t._protocol = q);
          let E = u.headers["sec-websocket-extensions"];
          if (E !== void 0) {
            if (!m) {
              w(t, _, "Server sent a Sec-WebSocket-Extensions header but no extension was requested");
              return;
            }
            let x;
            try {
              x = mr(E);
            } catch {
              w(t, _, "Invalid Sec-WebSocket-Extensions header");
              return;
            }
            let H = Object.keys(x);
            if (H.length !== 1 || H[0] !== U.extensionName) {
              w(t, _, "Server indicated an extension that was not requested");
              return;
            }
            try {
              m.accept(x[U.extensionName]);
            } catch {
              w(t, _, "Invalid Sec-WebSocket-Extensions header");
              return;
            }
            t._extensions[U.extensionName] = m;
          }
          t.setSocket(_, R, { allowSynchronousEvents: n.allowSynchronousEvents, generateMask: n.generateMask, maxBufferedChunks: n.maxBufferedChunks, maxFragments: n.maxFragments, maxPayload: n.maxPayload, skipUTF8Validation: n.skipUTF8Validation });
        }), n.finishRequest ? n.finishRequest(y, t) : y.end(), n;
      }
      function ue(t, e) {
        t._readyState = g.CLOSING, t._errorEmitted = true, t.emit("error", e), t.emitClose();
      }
      function Er(t) {
        return t.path = t.socketPath, Ut.connect(t);
      }
      function xr(t) {
        return t.path = void 0, !t.servername && t.servername !== "" && (t.servername = Ut.isIP(t.host) ? "" : t.host), rr.connect(t);
      }
      function w(t, e, s) {
        t._readyState = g.CLOSING;
        let r = new Error(s);
        Error.captureStackTrace(r, w), e.setHeader ? (e[Dt] = true, e.abort(), e.socket && !e.socket.destroyed && e.socket.destroy(), process.nextTick(ue, t, r)) : (e.destroy(r), e.once("error", t.emit.bind(t, "error")), e.once("close", t.emitClose.bind(t)));
      }
      function Xe(t, e, s) {
        if (e) {
          let r = lr(e) ? e.size : yr(e).length;
          t._socket ? t._sender._bufferedBytes += r : t._bufferedAmount += r;
        }
        if (s) {
          let r = new Error(`WebSocket is not open: readyState ${t.readyState} (${I[t.readyState]})`);
          process.nextTick(s, r);
        }
      }
      function br(t, e) {
        let s = this[S];
        s._closeFrameReceived = true, s._closeCode = t, e.length === 0 ? s._closeMessage = he : (s._closeMessage = Buffer.allocUnsafeSlow(e.length), s._closeMessage.set(e)), s._socket[S] !== void 0 && (s._socket.removeListener("data", Te), process.nextTick(qt, s._socket), t === 1005 ? s.close() : s.close(t, e));
      }
      function wr() {
        let t = this[S];
        t.isPaused || t._socket.resume();
      }
      function Tr(t) {
        let e = this[S];
        e._socket[S] !== void 0 && (e._socket.removeListener("data", Te), process.nextTick(qt, e._socket), e.close(t[ur])), e._errorEmitted || (e._errorEmitted = true, e.emit("error", t));
      }
      function Mt() {
        this[S].emitClose();
      }
      function vr(t, e) {
        this[S].emit("message", t, e);
      }
      function kr(t) {
        let e = this[S];
        e._autoPong && e.readyState === g.OPEN && (e._maxPendingAutoPongs > 0 && e._pendingAutoPongs >= e._maxPendingAutoPongs ? e.terminate() : (e._pendingAutoPongs++, e.pong(t, !this._isServer, e._autoPongComplete))), e.emit("ping", t);
      }
      function Or(t) {
        t._pendingAutoPongs--;
      }
      function Cr(t) {
        this[S].emit("pong", t);
      }
      function qt(t) {
        t.resume();
      }
      function Lr(t) {
        let e = this[S];
        e.readyState !== g.CLOSED && (e.readyState === g.OPEN && (e._readyState = g.CLOSING, Wt(e)), this._socket.end(), e._errorEmitted || (e._errorEmitted = true, e.emit("error", t)));
      }
      function Wt(t) {
        t._closeTimer = setTimeout(t._socket.destroy.bind(t._socket), t._closeTimeout);
      }
      function $t() {
        let t = this[S];
        if (this.removeListener("close", $t), this.removeListener("data", Te), this.removeListener("end", jt), t._readyState = g.CLOSING, !this._readableState.endEmitted && !t._closeFrameReceived && !t._receiver._writableState.errorEmitted && this._readableState.length !== 0) {
          let e = this.read(this._readableState.length);
          t._receiver.write(e);
        }
        t._receiver.end(), this[S] = void 0, clearTimeout(t._closeTimer), t._receiver._writableState.finished || t._receiver._writableState.errorEmitted ? t.emitClose() : (t._receiver.on("error", Mt), t._receiver.on("finish", Mt));
      }
      function Te(t) {
        this[S]._receiver.write(t) || this.pause();
      }
      function jt() {
        let t = this[S];
        t._readyState = g.CLOSING, t._receiver.end(), this.end();
      }
      function Gt() {
        let t = this[S];
        this.removeListener("error", Gt), this.on("error", dr), t && (t._readyState = g.CLOSING, this.destroy());
      }
    });
    var Kt = b((Rn, Yt) => {
      "use strict";
      var In = ve(), { Duplex: Pr } = require("stream");
      function zt(t) {
        t.emit("close");
      }
      function Ar() {
        !this.destroyed && this._writableState.finished && this.destroy();
      }
      function Ht(t) {
        this.removeListener("error", Ht), this.destroy(), this.listenerCount("error") === 0 && this.emit("error", t);
      }
      function Nr(t, e) {
        let s = true, r = new Pr({ ...e, autoDestroy: false, emitClose: false, objectMode: false, writableObjectMode: false });
        return t.on("message", function(i, o) {
          let l = !o && r._readableState.objectMode ? i.toString() : i;
          r.push(l) || t.pause();
        }), t.once("error", function(i) {
          r.destroyed || (s = false, r.destroy(i));
        }), t.once("close", function() {
          r.destroyed || r.push(null);
        }), r._destroy = function(n, i) {
          if (t.readyState === t.CLOSED) {
            i(n), process.nextTick(zt, r);
            return;
          }
          let o = false;
          t.once("error", function(f) {
            o = true, i(f);
          }), t.once("close", function() {
            o || i(n), process.nextTick(zt, r);
          }), s && t.terminate();
        }, r._final = function(n) {
          if (t.readyState === t.CONNECTING) {
            t.once("open", function() {
              r._final(n);
            });
            return;
          }
          t._socket !== null && (t._socket._writableState.finished ? (n(), r._readableState.endEmitted && r.destroy()) : (t._socket.once("finish", function() {
            n();
          }), t.close()));
        }, r._read = function() {
          t.isPaused && t.resume();
        }, r._write = function(n, i, o) {
          if (t.readyState === t.CONNECTING) {
            t.once("open", function() {
              r._write(n, i, o);
            });
            return;
          }
          t.send(n, o);
        }, r.on("end", Ar), r.on("error", Ht), r;
      }
      Yt.exports = Nr;
    });
    var Je = b((Mn, Xt) => {
      "use strict";
      var { tokenChars: Br } = Q();
      function Ir(t) {
        let e = /* @__PURE__ */ new Set(), s = -1, r = -1, n = 0;
        for (n; n < t.length; n++) {
          let o = t.charCodeAt(n);
          if (r === -1 && Br[o] === 1)
            s === -1 && (s = n);
          else if (n !== 0 && (o === 32 || o === 9))
            r === -1 && s !== -1 && (r = n);
          else if (o === 44) {
            if (s === -1)
              throw new SyntaxError(`Unexpected character at index ${n}`);
            r === -1 && (r = n);
            let l = t.slice(s, r);
            if (e.has(l))
              throw new SyntaxError(`The "${l}" subprotocol is duplicated`);
            e.add(l), s = r = -1;
          } else
            throw new SyntaxError(`Unexpected character at index ${n}`);
        }
        if (s === -1 || r !== -1)
          throw new SyntaxError("Unexpected end of input");
        let i = t.slice(s, n);
        if (e.has(i))
          throw new SyntaxError(`The "${i}" subprotocol is duplicated`);
        return e.add(i), e;
      }
      Xt.exports = { parse: Ir };
    });
    var rs = b((Dn, ss) => {
      "use strict";
      var Rr = require("events"), ke = require("http"), { Duplex: Un } = require("stream"), { createHash: Mr } = require("crypto"), Jt = be(), G = Z(), Ur = Je(), Dr = ve(), { CLOSE_TIMEOUT: Fr, GUID: qr, kWebSocket: Wr } = A(), $r = /^[+/0-9A-Za-z]{22}==$/, Zt = 0, Qt = 1, ts = 2, Ze = class extends Rr {
        constructor(e, s) {
          if (super(), e = { allowSynchronousEvents: true, autoPong: true, maxBufferedChunks: 256 * 1024, maxFragments: 16 * 1024, maxPayload: 100 * 1024 * 1024, maxPendingAutoPongs: 60, skipUTF8Validation: false, perMessageDeflate: false, handleProtocols: null, clientTracking: true, closeTimeout: Fr, verifyClient: null, noServer: false, backlog: null, server: null, host: null, path: null, port: null, WebSocket: Dr, ...e }, e.port == null && !e.server && !e.noServer || e.port != null && (e.server || e.noServer) || e.server && e.noServer)
            throw new TypeError('One and only one of the "port", "server", or "noServer" options must be specified');
          if (e.port != null ? (this._server = ke.createServer((r, n) => {
            let i = ke.STATUS_CODES[426];
            n.writeHead(426, { "Content-Length": i.length, "Content-Type": "text/plain" }), n.end(i);
          }), this._server.listen(e.port, e.host, e.backlog, s)) : e.server && (this._server = e.server), this._server) {
            let r = this.emit.bind(this, "connection");
            this._removeListeners = jr(this._server, { listening: this.emit.bind(this, "listening"), error: this.emit.bind(this, "error"), upgrade: (n, i, o) => {
              this.handleUpgrade(n, i, o, r);
            } });
          }
          e.perMessageDeflate === true && (e.perMessageDeflate = {}), e.clientTracking && (this.clients = /* @__PURE__ */ new Set(), this._shouldEmitClose = false), this.options = e, this._state = Zt;
        }
        address() {
          if (this.options.noServer)
            throw new Error('The server is operating in "noServer" mode');
          return this._server ? this._server.address() : null;
        }
        close(e) {
          if (this._state === ts) {
            e && this.once("close", () => {
              e(new Error("The server is not running"));
            }), process.nextTick(de, this);
            return;
          }
          if (e && this.once("close", e), this._state !== Qt)
            if (this._state = Qt, this.options.noServer || this.options.server)
              this._server && (this._removeListeners(), this._removeListeners = this._server = null), this.clients ? this.clients.size ? this._shouldEmitClose = true : process.nextTick(de, this) : process.nextTick(de, this);
            else {
              let s = this._server;
              this._removeListeners(), this._removeListeners = this._server = null, s.close(() => {
                de(this);
              });
            }
        }
        shouldHandle(e) {
          if (this.options.path) {
            let s = e.url.indexOf("?");
            if ((s !== -1 ? e.url.slice(0, s) : e.url) !== this.options.path)
              return false;
          }
          return true;
        }
        handleUpgrade(e, s, r, n) {
          s.on("error", es);
          let i = e.headers["sec-websocket-key"], o = e.headers.upgrade, l = e.headers["sec-websocket-version"];
          if (e.method !== "GET") {
            V(this, e, s, 405, "Invalid HTTP method");
            return;
          }
          if (o === void 0 || o.toLowerCase() !== "websocket") {
            V(this, e, s, 400, "Invalid Upgrade header");
            return;
          }
          if (i === void 0 || !$r.test(i)) {
            V(this, e, s, 400, "Missing or invalid Sec-WebSocket-Key header");
            return;
          }
          if (l !== "13" && l !== "8") {
            V(this, e, s, 400, "Missing or invalid Sec-WebSocket-Version header", { "Sec-WebSocket-Version": "13, 8" });
            return;
          }
          if (!this.shouldHandle(e)) {
            pe(s, 400);
            return;
          }
          let f = e.headers["sec-websocket-protocol"], a = /* @__PURE__ */ new Set();
          if (f !== void 0)
            try {
              a = Ur.parse(f);
            } catch {
              V(this, e, s, 400, "Invalid Sec-WebSocket-Protocol header");
              return;
            }
          let c = e.headers["sec-websocket-extensions"], h = {};
          if (this.options.perMessageDeflate && c !== void 0) {
            let p = new G({ ...this.options.perMessageDeflate, isServer: true, maxPayload: this.options.maxPayload });
            try {
              let m = Jt.parse(c);
              m[G.extensionName] && (p.accept(m[G.extensionName]), h[G.extensionName] = p);
            } catch {
              V(this, e, s, 400, "Invalid or unacceptable Sec-WebSocket-Extensions header");
              return;
            }
          }
          if (this.options.verifyClient) {
            let p = { origin: e.headers[`${l === "8" ? "sec-websocket-origin" : "origin"}`], secure: !!(e.socket.authorized || e.socket.encrypted), req: e };
            if (this.options.verifyClient.length === 2) {
              this.options.verifyClient(p, (m, y, u, _) => {
                if (!m)
                  return pe(s, y || 401, u, _);
                this.completeUpgrade(h, i, a, e, s, r, n);
              });
              return;
            }
            if (!this.options.verifyClient(p))
              return pe(s, 401);
          }
          this.completeUpgrade(h, i, a, e, s, r, n);
        }
        completeUpgrade(e, s, r, n, i, o, l) {
          if (!i.readable || !i.writable)
            return i.destroy();
          if (i[Wr])
            throw new Error("server.handleUpgrade() was called more than once with the same socket, possibly due to a misconfiguration");
          if (this._state > Zt)
            return pe(i, 503);
          let a = ["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${Mr("sha1").update(s + qr).digest("base64")}`], c = new this.options.WebSocket(null, void 0, this.options);
          if (r.size) {
            let h = this.options.handleProtocols ? this.options.handleProtocols(r, n) : r.values().next().value;
            h && (a.push(`Sec-WebSocket-Protocol: ${h}`), c._protocol = h);
          }
          if (e[G.extensionName]) {
            let h = e[G.extensionName].params, p = Jt.format({ [G.extensionName]: [h] });
            a.push(`Sec-WebSocket-Extensions: ${p}`), c._extensions = e;
          }
          this.emit("headers", a, n), i.write(a.concat(`\r
`).join(`\r
`)), i.removeListener("error", es), c.setSocket(i, o, { allowSynchronousEvents: this.options.allowSynchronousEvents, maxBufferedChunks: this.options.maxBufferedChunks, maxFragments: this.options.maxFragments, maxPayload: this.options.maxPayload, skipUTF8Validation: this.options.skipUTF8Validation }), this.clients && (this.clients.add(c), c.on("close", () => {
            this.clients.delete(c), this._shouldEmitClose && !this.clients.size && process.nextTick(de, this);
          })), l(c, n);
        }
      };
      ss.exports = Ze;
      function jr(t, e) {
        for (let s of Object.keys(e))
          t.on(s, e[s]);
        return function() {
          for (let r of Object.keys(e))
            t.removeListener(r, e[r]);
        };
      }
      function de(t) {
        t._state = ts, t.emit("close");
      }
      function es() {
        this.destroy();
      }
      function pe(t, e, s, r) {
        s = s || ke.STATUS_CODES[e], r = { Connection: "close", "Content-Type": "text/html", "Content-Length": Buffer.byteLength(s), ...r }, t.once("finish", t.destroy), t.end(`HTTP/1.1 ${e} ${ke.STATUS_CODES[e]}\r
` + Object.keys(r).map((n) => `${n}: ${r[n]}`).join(`\r
`) + `\r
\r
` + s);
      }
      function V(t, e, s, r, n, i) {
        if (t.listenerCount("wsClientError")) {
          let o = new Error(n);
          Error.captureStackTrace(o, V), t.emit("wsClientError", o, s, e);
        } else
          pe(s, r, n, i);
      }
    });
    var Sn = {};
    ys(Sn, { PagesAI: () => Le, buildApiMeta: () => un });
    module.exports = Ss(Sn);
    var Gr = P(Kt(), 1), Vr = P(be(), 1), zr = P(Z(), 1), Hr = P(je(), 1), Yr = P(ze(), 1), Kr = P(Je(), 1), ns = P(ve(), 1), Xr = P(rs(), 1);
    var is = ns.default;
    var Jr = "https://pages-api.cloud.tencent.com", Zr = "https://pages-api.edgeone.ai", Qr = [Jr, Zr], Oe = "/v1", Ce = class {
      baseUrl;
      baseSelectionPromise;
      apiToken;
      defaultEngineModelType;
      defaultTtsVoiceId;
      appId;
      requestMeta;
      baseCandidates;
      debugLog;
      constructor(e) {
        if (!e.apiToken)
          throw new Error("PAGES_API_TOKEN is required");
        this.baseUrl = null, this.baseSelectionPromise = null, this.apiToken = e.apiToken.trim(), this.defaultEngineModelType = e.defaultEngineModelType, this.defaultTtsVoiceId = e.defaultTtsVoiceId, this.appId = e.appId, this.requestMeta = e.requestMeta || {}, this.baseCandidates = sn(e.baseUrls), this.debugLog = typeof e.debugLog == "function" ? e.debugLog : null;
      }
      async signAsr(e = {}) {
        var _a2;
        let s = await this.request(Oe, { Action: "SignPagesAiAsr", EngineModelType: e.engineModelType || this.defaultEngineModelType, VoiceId: e.voiceId, ApiToken: this.apiToken, ...this.requestMeta, ...this.appId !== void 0 ? { AppId: this.appId } : {} });
        if (!((_a2 = s == null ? void 0 : s.Asr) == null ? void 0 : _a2.websocketUrl)) {
          let r = as(s);
          throw new Error(`ASR signature response is invalid${r ? `: ${r}` : ""}`);
        }
        return s.Asr;
      }
      async signTts(e, s = {}) {
        var _a2, _b, _c;
        let r = (e || "").trim();
        if (!r)
          throw new Error("TTS text is empty");
        let n = await this.request(Oe, { Action: "SignPagesAiTts", ApiToken: this.apiToken, VoiceId: s.voiceId || this.defaultTtsVoiceId, Text: r, ...this.requestMeta, ...this.appId !== void 0 ? { AppId: this.appId } : {} });
        if (!((_a2 = n.Tts) == null ? void 0 : _a2.headers) || !((_b = n.Tts) == null ? void 0 : _b.endpoint) || !((_c = n.Tts) == null ? void 0 : _c.payload)) {
          let i = as(n);
          throw new Error(`TTS signature response is invalid${i ? `: ${i}` : ""}`);
        }
        return n.Tts;
      }
      async completeLlm(e) {
        var _a2;
        let r = (_a2 = await this.callLlmEndpoint({ ApiToken: this.apiToken, ...this.requestMeta, ...this.appId !== void 0 ? { AppId: this.appId } : {}, Messages: e })) == null ? void 0 : _a2.Content;
        if (typeof r != "string" || !r.trim())
          throw new Error("LLM response missing content");
        return r;
      }
      async callLlmEndpoint(e) {
        return this.request(Oe, { ...e, Action: "CompletePagesAiLlm" });
      }
      async request(e, s) {
        let r = await this.ensureBaseUrl(), n = new URL(e, r), i;
        D(this.debugLog, "pages-ai:http:request", { url: n.toString(), payload: s, headers: { "Content-Type": "application/json", Authorization: rn(`Bearer ${this.apiToken}`) } });
        try {
          i = await fetch(n.toString(), { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiToken}` }, body: JSON.stringify(s) });
        } catch (a) {
          throw D(this.debugLog, "pages-ai:http:error", { url: n.toString(), error: (a == null ? void 0 : a.message) || String(a) }), new Error((a == null ? void 0 : a.message) || String(a));
        }
        let o = await i.text();
        D(this.debugLog, "pages-ai:http:response", { url: n.toString(), status: i.status, statusText: i.statusText, headers: ls(i.headers), body: o });
        let l = {};
        try {
          l = o ? JSON.parse(o) : {};
        } catch {
          l = {};
        }
        let f = en(l);
        if (!i.ok) {
          let a = tn(f) || i.statusText || "Request failed";
          throw new Error(`[${i.status}] ${a}`);
        }
        return f || {};
      }
      async ensureBaseUrl() {
        if (this.baseUrl)
          return this.baseUrl;
        if (this.baseSelectionPromise)
          return this.baseSelectionPromise;
        this.baseSelectionPromise = this.detectBaseUrl();
        try {
          let e = await this.baseSelectionPromise;
          return this.baseUrl = e, e;
        } finally {
          this.baseSelectionPromise = null;
        }
      }
      async detectBaseUrl() {
        D(this.debugLog, "pages-ai:http:detect-base", { candidates: this.baseCandidates });
        let e = await Promise.all(this.baseCandidates.map((n) => this.probeBase(n))), s = e.find((n) => n.ok);
        if (D(this.debugLog, "pages-ai:http:detect-base:result", { probes: e, winner: (s == null ? void 0 : s.base) || null }), s == null ? void 0 : s.base)
          return s.base;
        let r = e.map((n) => `${n.base}: ${n.reason || "Unknown error"}`).join("; ");
        throw new Error(`All endpoints failed: ${r}`);
      }
      async probeBase(e) {
        let s = new URL(Oe, e);
        D(this.debugLog, "pages-ai:http:probe:request", { base: e, url: s.toString() });
        try {
          let r = await fetch(s.toString(), { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiToken}` }, body: JSON.stringify({ Action: "TokenPing" }) }), n = await r.text();
          D(this.debugLog, "pages-ai:http:probe:response", { base: e, status: r.status, statusText: r.statusText, headers: ls(r.headers), body: n });
          let i = {};
          try {
            i = n ? JSON.parse(n) : {};
          } catch {
            i = {};
          }
          if (!r.ok)
            return { base: e, ok: false, reason: `[${r.status}] ${r.statusText || "Request failed"}` };
          let o = (i == null ? void 0 : i.Code) ?? (i == null ? void 0 : i.code), l = (i == null ? void 0 : i.Message) ?? (i == null ? void 0 : i.message) ?? "";
          if (o === 109 || typeof l == "string" && l.toLowerCase().includes("region")) {
            let a = [o, l].filter(Boolean).join(": ");
            return { base: e, ok: false, reason: a || "Token not allowed for this region" };
          }
          return { base: e, ok: true };
        } catch (r) {
          return D(this.debugLog, "pages-ai:http:probe:error", { base: e, url: s.toString(), error: (r == null ? void 0 : r.message) || String(r) }), { base: e, ok: false, reason: (r == null ? void 0 : r.message) || String(r) };
        }
      }
    };
    function os(t) {
      let e = (t || "").trim(), s = e && /^[a-z]+:\/\//i.test(e) ? e : `https://${e}`;
      return s.endsWith("/") ? s : `${s}/`;
    }
    function en(t) {
      if (t && typeof t == "object") {
        if (t.Data && typeof t.Data == "object")
          return t.Data.Response && typeof t.Data.Response == "object" ? t.Data.Response : t.Data;
        if (t.Response && typeof t.Response == "object")
          return t.Response;
      }
      return t || {};
    }
    function tn(t) {
      if (!t || typeof t != "object")
        return "";
      let e = t.Error || t.error;
      return (e == null ? void 0 : e.Message) ? e.Message : typeof e == "string" ? e : t.message || t.Message || "";
    }
    function as(t) {
      try {
        return JSON.stringify(t);
      } catch {
        return "";
      }
    }
    function sn(t) {
      let e = Qr.map(os), s = (t || []).map(os).filter((i) => !!i), r = /* @__PURE__ */ new Set(), n = [];
      return [...s, ...e].forEach((i) => {
        !i || r.has(i) || (r.add(i), n.push(i));
      }), n.length ? n : e;
    }
    function D(t, e, s) {
      if (t)
        try {
          t(e, s);
        } catch {
        }
    }
    function rn(t) {
      if (!t)
        return t;
      let e = Math.min(6, Math.floor(t.length / 3));
      return `${t.slice(0, e)}***${t.slice(-e)}`;
    }
    function ls(t) {
      if (!t)
        return {};
      if (typeof t.entries == "function")
        return Array.from(t.entries()).reduce((r, [n, i]) => (r[n] = i, r), {});
      let e = {};
      return Object.entries(t).forEach(([s, r]) => {
        e[s.toLowerCase()] = r;
      }), e;
    }
    var Qe = P(require("https")), nn = Qe.default.request.bind(Qe.default);
    function fs(t, e = {}, s = null) {
      let { endpoint: r, payload: n, headers: i } = t;
      if (!n)
        throw new Error("TTS payload missing");
      let { signal: o } = e;
      if (o == null ? void 0 : o.aborted)
        throw new Error("Aborted");
      let l = { ...i, "Content-Length": (i == null ? void 0 : i["Content-Length"]) ?? Buffer.byteLength(n) };
      F(s, "pages-ai:tts:sse:request", { endpoint: r, headers: l, payload: n });
      let f = null, a = false, c = null, h = [], p = null, m = () => {
        p && (p(), p = null);
      }, y = (d) => {
        a || (h.push(d), m());
      }, u = () => {
        a || (a = true, m());
      }, _ = (d) => {
        a || (c = d instanceof Error ? d : new Error(String(d)), a = true, m());
      }, R = { async next() {
        if (h.length)
          return { value: h.shift(), done: false };
        if (c)
          throw c;
        if (a)
          return { value: void 0, done: true };
        if (await new Promise((d) => {
          p = d;
        }), h.length)
          return { value: h.shift(), done: false };
        if (c)
          throw c;
        return { value: void 0, done: true };
      }, async return() {
        if (u(), f)
          try {
            f.destroy();
          } catch {
          }
        return { value: void 0, done: true };
      }, [Symbol.asyncIterator]() {
        return this;
      } };
      return f = nn({ hostname: r, port: 443, path: "/", method: "POST", signal: o, headers: l }, (d) => {
        if (F(s, "pages-ai:tts:sse:response", { endpoint: r, statusCode: d.statusCode, statusMessage: d.statusMessage, headers: d.headers }), !(d.headers["content-type"] || "").toLowerCase().includes("text/event-stream")) {
          let E = "";
          d.on("data", (x) => {
            E += x.toString();
          }), d.on("end", () => {
            var _a2, _b;
            let x = `TTS request failed with status ${d.statusCode ?? ""}`.trim();
            if (E)
              try {
                let k = (_b = (_a2 = JSON.parse(E)) == null ? void 0 : _a2.Response) == null ? void 0 : _b.Error;
                (k == null ? void 0 : k.Message) ? x = `${k.Code || "Error"}: ${k.Message}` : x = `${x}: ${E.slice(0, 200)}`;
              } catch {
                x = `${x}: ${E.slice(0, 200)}`;
              }
            F(s, "pages-ai:tts:sse:error-response", { endpoint: r, statusCode: d.statusCode, statusMessage: d.statusMessage, headers: d.headers, body: E }), _(new Error(x));
          }), d.on("error", _);
          return;
        }
        let L = "";
        d.on("data", (E) => {
          L += E.toString();
          let x = L.split(`
`);
          L = x.pop() || "";
          for (let H of x)
            if (H.startsWith("data:")) {
              let k = H.slice(5).trim();
              if (k)
                try {
                  y({ data: k }), F(s, "pages-ai:tts:sse:event", { endpoint: r, data: on(k) });
                } catch (Y) {
                  let us = Y instanceof Error ? Y.message : String(Y);
                  console.error("\u89E3\u6790 SSE \u6570\u636E\u5931\u8D25:", us);
                }
            }
        }), d.on("end", () => {
          F(s, "pages-ai:tts:sse:end", { endpoint: r }), u();
        }), d.on("error", (E) => {
          F(s, "pages-ai:tts:sse:error", { endpoint: r, message: E instanceof Error ? E.message : String(E) }), _(E);
        });
      }), f.on("error", (d) => {
        F(s, "pages-ai:tts:sse:request-error", { endpoint: r, message: d instanceof Error ? d.message : String(d) }), _(d);
      }), o && o.addEventListener("abort", () => {
        F(s, "pages-ai:tts:sse:aborted", { endpoint: r }), _(new Error("Aborted")), f == null ? void 0 : f.destroy(new Error("Aborted"));
      }, { once: true }), f.write(n), f.end(), R;
    }
    function F(t, e, s) {
      if (t)
        try {
          t(e, s);
        } catch {
        }
    }
    function on(t) {
      return !t || t.length <= 200 ? t : { preview: t.slice(0, 200), length: t.length };
    }
    var an = 251195406, ln = "16k_zh_en", fn = void 0, cn = ["https://pages-api.cloud.tencent.com", "https://pages-api.edgeone.ai"], cs = { Version: "2022-09-01", Region: "ch", Language: "zh", RequestId: "111", ClientIp: "1.1.1.1", ApiModule: "teo", RequestSource: "API", CamContext: "hall", AccountArea: "0", Uin: "100000043181", SubAccountUin: "100000043181", Timestamp: "111" }, hs = false, Le = (_a = class {
      constructor(e) {
        __publicField(this, "asr");
        __publicField(this, "llm");
        __publicField(this, "tts");
        __privateAdd(this, _e, void 0);
        __privateAdd(this, _t, void 0);
        if (!(e == null ? void 0 : e.apiToken))
          throw new Error("apiToken is required to initialize PagesAI");
        let s = hn(e), r = _n(s.debugLogger);
        __privateSet(this, _t, r), __privateSet(this, _e, new Ce({ apiToken: s.apiToken, defaultEngineModelType: s.engineModelType, defaultTtsVoiceId: s.ttsVoiceId, appId: s.appId, baseUrls: s.apiBaseUrls, requestMeta: s.apiMeta, debugLog: r })), this.asr = ne(dn(__privateGet(this, _e), r)), this.llm = ne(pn(__privateGet(this, _e), r)), this.tts = ne(gn(__privateGet(this, _e), r)), ne(this);
      }
    }, _e = new WeakMap(), _t = new WeakMap(), _a);
    function hn(t) {
      return { apiToken: t.apiToken, engineModelType: ln, ttsVoiceId: fn, appId: an, apiBaseUrls: cn, apiMeta: cs, debugLogger: hs ? t.debugLogger : null };
    }
    function un() {
      return { ...cs };
    }
    function dn(t, e) {
      return { async createSocket() {
        try {
          let s = await t.signAsr();
          z(e, "pages-ai:asr:sign", s);
          let r = new is(s.websocketUrl, { perMessageDeflate: false, headers: s.headers });
          return r.on("open", () => z(e, "pages-ai:asr:socket:open", { url: s.websocketUrl })), r.on("close", (n, i) => {
            var _a2;
            return z(e, "pages-ai:asr:socket:close", { url: s.websocketUrl, code: n, reason: (_a2 = i == null ? void 0 : i.toString) == null ? void 0 : _a2.call(i) });
          }), r.on("error", (n) => z(e, "pages-ai:asr:socket:error", { url: s.websocketUrl, message: (n == null ? void 0 : n.message) || String(n) })), r.on("message", (n) => z(e, "pages-ai:asr:socket:message", { url: s.websocketUrl, message: mn(n) })), ne({ socket: r, engineModelType: s.engineModelType, voiceId: s.voiceId });
        } catch (s) {
          let r = s instanceof Error ? s.message : String(s);
          throw new Error(`ASR runtime not configured: ${r}`);
        }
      } };
    }
    function pn(t, e) {
      return { async complete(s) {
        if (!Array.isArray(s) || !s.length)
          throw new Error("LLM messages are empty");
        return z(e, "pages-ai:llm:complete", { messages: s }), t.completeLlm(s);
      } };
    }
    function gn(t, e) {
      return { async synthesize(s, r = {}) {
        let n = (s || "").trim();
        if (!n)
          throw new Error("TTS text is empty");
        z(e, "pages-ai:tts:synthesize", { text: n });
        let i = await t.signTts(n);
        return fs(i, { signal: r == null ? void 0 : r.signal }, e);
      } };
    }
    function ne(t) {
      if (!t || typeof t != "object" || Object.isFrozen(t))
        return t;
      let e = Object.getPrototypeOf(t);
      return !(e === Object.prototype || e === null) && !Array.isArray(t) || (Object.freeze(t), Object.getOwnPropertyNames(t).forEach((r) => {
        let n = t[r];
        n && typeof n == "object" && !Object.isFrozen(n) && ne(n);
      })), t;
    }
    function _n(t) {
      return hs && typeof t == "function" ? (e, s) => {
        try {
          t(e, s);
        } catch {
        }
      } : null;
    }
    function z(t, e, s) {
      t && t(e, s);
    }
    function mn(t) {
      return t == null || typeof t == "string" ? t : Buffer.isBuffer(t) ? { type: "buffer", length: t.length, preview: t.toString("utf8", 0, Math.min(128, t.length)) } : typeof t.toString == "function" ? t.toString() : t;
    }
    function yn() {
      if (typeof globalThis > "u")
        return;
      let t = globalThis;
      t.PagesAI || Object.defineProperty(t, "PagesAI", { configurable: false, enumerable: false, writable: false, value: Le });
    }
    yn();
  }
});
export default require_stdin();

var __require = /* @__PURE__ */ ((x) => typeof require !== "undefined" ? require : typeof Proxy !== "undefined" ? new Proxy(x, {
  get: (a, b) => (typeof require !== "undefined" ? require : a)[b]
}) : x)(function(x) {
  if (typeof require !== "undefined")
    return require.apply(this, arguments);
  throw Error('Dynamic require of "' + x + '" is not supported');
});

// <stdin>
import http from "http";
import { promises as fs } from "node:fs";
import path from "node:path";
(async function() {
  var kvModule = { exports: {} };
  (function(module, exports) {
    "use strict";
    var O = Object.create;
    var v = Object.defineProperty;
    var Y = Object.getOwnPropertyDescriptor;
    var F = Object.getOwnPropertyNames;
    var Z = Object.getPrototypeOf, X = Object.prototype.hasOwnProperty;
    var J = (r, e) => {
      for (var t in e)
        v(r, t, { get: e[t], enumerable: true });
    }, x = (r, e, t, n) => {
      if (e && typeof e == "object" || typeof e == "function")
        for (let o of F(e))
          !X.call(r, o) && o !== t && v(r, o, { get: () => e[o], enumerable: !(n = Y(e, o)) || n.enumerable });
      return r;
    };
    var W = (r, e, t) => (t = r != null ? O(Z(r)) : {}, x(e || !r || !r.__esModule ? v(t, "default", { value: r, enumerable: true }) : t, r)), q = (r) => x(v({}, "__esModule", { value: true }), r);
    var ne = {};
    J(ne, { bootstrap: () => re, createKVClient: () => S, getConfigs: () => M, initKVBindings: () => z });
    module.exports = q(ne);
    var k = W(__require("net"));
    var K = class {
      static encodeCommand(e) {
        let t = [];
        t.push(`*${e.length}\r
`);
        for (let n of e) {
          let o = Buffer.byteLength(n, "utf8");
          t.push("$" + o + `\r
` + n + `\r
`);
        }
        return t.join("");
      }
      static encodeCommandBuffer(e) {
        let t = [];
        t.push(Buffer.from(`*${e.length}\r
`));
        for (let n of e) {
          let o = typeof n == "string" ? Buffer.from(n, "utf8") : n;
          t.push(Buffer.from("$" + o.length + `\r
`)), t.push(o), t.push(Buffer.from(`\r
`));
        }
        return Buffer.concat(t);
      }
    }, w = class {
      buffer = "";
      append(e) {
        Buffer.isBuffer(e) ? this.buffer += e.toString("utf8") : this.buffer += e;
      }
      get bufferLength() {
        return this.buffer.length;
      }
      clear() {
        this.buffer = "";
      }
      parse() {
        var o;
        if (this.buffer.length === 0)
          return null;
        let e = this.buffer[0], t = this.buffer.indexOf(`\r
`);
        if (t === -1)
          return null;
        let n = this.buffer.substring(1, t);
        switch (e) {
          case "+":
            return this.buffer = this.buffer.substring(t + 2), { type: "simple_string", value: n };
          case "-":
            return this.buffer = this.buffer.substring(t + 2), { type: "error", value: n };
          case ":":
            return this.buffer = this.buffer.substring(t + 2), { type: "integer", value: parseInt(n, 10) };
          case "$":
            return this.parseBulkString(n, t);
          case "*":
            return this.parseArray(n, t);
          default: {
            let f = e.charCodeAt(0), a = this.buffer.substring(0, 100).replace(/\r/g, "\\r").replace(/\n/g, "\\n").replace(/\t/g, "\\t"), u = ((o = Buffer.from(this.buffer.substring(0, 20)).toString("hex").match(/.{1,2}/g)) == null ? void 0 : o.join(" ")) || "";
            throw new Error(`Unknown RESP type: '${e}' (char code: ${f}, hex: 0x${f.toString(16)})
Buffer length: ${this.buffer.length}
Buffer preview (first 100 chars): ${a}
Buffer hex (first 20 bytes): ${u}`);
          }
        }
      }
      parseBulkString(e, t) {
        let n = parseInt(e, 10);
        if (n === -1)
          return this.buffer = this.buffer.substring(t + 2), { type: "null", value: null };
        let o = t + 2, f = o + n, a = f + 2;
        if (this.buffer.length < a)
          return null;
        let u = this.buffer.substring(o, f);
        return this.buffer = this.buffer.substring(a), { type: "bulk_string", value: u };
      }
      parseArray(e, t) {
        let n = parseInt(e, 10);
        if (n === -1)
          return this.buffer = this.buffer.substring(t + 2), { type: "null", value: null };
        if (n === 0)
          return this.buffer = this.buffer.substring(t + 2), { type: "array", value: [] };
        let o = this.buffer;
        this.buffer = this.buffer.substring(t + 2);
        let f = [];
        for (let a = 0; a < n; a++) {
          let u = this.parse();
          if (u === null)
            return this.buffer = o, null;
          f.push(u);
        }
        return { type: "array", value: f };
      }
    };
    var R = "EO_KV_BINDINGS";
    var A = /^[a-zA-Z0-9_]+$/;
    var V = class {
      socket = null;
      decoder = new w();
      responseQueue = [];
      host;
      port;
      timeout;
      debug;
      connected = false;
      constructor(e) {
        this.host = e.host, this.port = e.port, this.timeout = e.timeout ?? 1e4, this.debug = e.debug ?? false;
      }
      log(e, ...t) {
        this.debug && console.log(`[RespConnection] ${e}`, ...t);
      }
      connect() {
        return new Promise((e, t) => {
          this.log("Connecting to KV service..."), this.socket = k.createConnection({ host: this.host, port: this.port }), this.socket.on("connect", () => {
            this.log("TCP connection established"), this.connected = true, e();
          }), this.socket.on("data", (n) => {
            this.decoder.append(n), this.processResponses();
          }), this.socket.on("error", (n) => {
            this.log(`Socket error: ${n.message}`), t(new Error("KV connection failed"));
          }), this.socket.on("close", (n) => {
            for (this.log(`Connection closed (hadError: ${n}, pending: ${this.responseQueue.length})`), this.connected = false; this.responseQueue.length > 0; ) {
              let { reject: o } = this.responseQueue.shift();
              o(new Error("Connection closed by server"));
            }
          }), this.socket.setTimeout(this.timeout, () => {
            this.log(`Connection timeout after ${this.timeout}ms`), t(new Error("KV connection timeout"));
          });
        });
      }
      processResponses() {
        let e;
        for (; (e = this.decoder.parse()) !== null; )
          if (this.responseQueue.length > 0) {
            let { resolve: t, reject: n } = this.responseQueue.shift();
            e.type === "error" ? n(new Error(e.value)) : t(e);
          }
      }
      sendCommand(e) {
        return new Promise((t, n) => {
          if (!this.socket || !this.connected) {
            n(new Error("Not connected"));
            return;
          }
          let o = K.encodeCommand(e);
          this.log(`Sending command: ${e[0]} (${o.length} bytes)`), this.responseQueue.push({ resolve: t, reject: n }), this.socket.write(o, (f) => {
            f && this.log(`Write error: ${f.message}`);
          });
        });
      }
      close() {
        this.socket && (this.socket.end(), this.socket = null), this.connected = false;
      }
    };
    function I(r) {
      if (!r || typeof r != "string")
        throw new Error("Key must be a non-empty string");
      let e = Buffer.byteLength(r, "utf-8");
      if (e > 512)
        throw new Error(`Key size exceeds maximum limit of ${512} bytes (got ${e} bytes)`);
      if (!A.test(r))
        throw new Error("Key can only contain letters, numbers, and underscores");
    }
    function L(r) {
      if (r.length > 26214400)
        throw new Error(`Value size exceeds maximum limit of ${26214400} bytes (${Math.round(26214400 / 1024 / 1024)} MB), got ${r.length} bytes`);
    }
    async function N(r) {
      if (typeof r == "string")
        return Buffer.from(r, "utf-8");
      if (r instanceof ArrayBuffer)
        return Buffer.from(r);
      if (ArrayBuffer.isView(r))
        return Buffer.from(r.buffer, r.byteOffset, r.byteLength);
      if (typeof ReadableStream < "u" && r instanceof ReadableStream) {
        let e = [], t = r.getReader();
        try {
          for (; ; ) {
            let { done: a, value: u } = await t.read();
            if (a)
              break;
            e.push(u);
          }
        } finally {
          t.releaseLock();
        }
        let n = e.reduce((a, u) => a + u.length, 0), o = new Uint8Array(n), f = 0;
        for (let a of e)
          o.set(a, f), f += a.length;
        return Buffer.from(o);
      }
      throw new Error(`Unsupported value type: ${typeof r}`);
    }
    function U(r, e) {
      switch (e) {
        case "json":
          try {
            return JSON.parse(r.toString("utf-8"));
          } catch {
            return r.toString("utf-8");
          }
        case "arrayBuffer":
          return r.buffer.slice(r.byteOffset, r.byteOffset + r.byteLength);
        case "stream": {
          let t = r;
          return new ReadableStream({ start(n) {
            n.enqueue(new Uint8Array(t)), n.close();
          } });
        }
        case "text":
        default:
          return r.toString("utf-8");
      }
    }
    function S(r, e) {
      let t = null, n = null, o = (e == null ? void 0 : e.debug) ?? false, f = `${r.userId}@${r.userKey}`, a = `/${r.namespace}/`, u = (s, ...i) => {
        o && console.log(`[KVClient] ${s}`, ...i);
      }, m = (s) => a + s, C = (s) => s.startsWith(a) ? s.substring(a.length) : s, D = async (s) => {
        u("Authenticating...");
        let i = await s.sendCommand(["AUTH", f]);
        if (i.type === "simple_string" && i.value === "OK")
          u("Authentication successful");
        else
          throw new Error("Authentication failed");
      }, Q = async (s) => {
        u("Selecting namespace...");
        let i = await s.sendCommand(["SELECT", r.namespace]);
        if (i.type === "simple_string" && i.value === "OK")
          u("Namespace selected");
        else
          throw new Error("Namespace selection failed");
      }, b = async () => {
        if (t && !t.connected && (t = null, n = null), t && t.connected)
          return t;
        if (n) {
          if (await n, t && t.connected)
            return t;
          t = null, n = null;
        }
        let s = typeof r.servicePort == "string" ? parseInt(r.servicePort, 10) : r.servicePort;
        return t = new V({ host: r.serviceName, port: s, timeout: e == null ? void 0 : e.timeout, debug: o }), n = (async () => {
          try {
            await t.connect(), await D(t), await Q(t);
          } catch (i) {
            throw t == null || t.close(), t = null, n = null, i;
          }
        })(), await n, t;
      }, j = (s) => {
        if (s.type === "null")
          return null;
        if (s.type === "array" && Array.isArray(s.value)) {
          let i = s.value;
          if (i.length > 0) {
            let l = i[0];
            return l.type === "null" ? null : Buffer.from(l.value, "utf-8");
          }
          return null;
        }
        return s.type === "bulk_string" ? Buffer.from(s.value, "utf-8") : null;
      };
      return { async get(s, i) {
        let l = await b(), c = m(s);
        u(`GET: ${c}`);
        let h = await l.sendCommand(["oget", c]), p = j(h);
        if (p === null)
          return null;
        let g = typeof i == "string" ? i : (i == null ? void 0 : i.type) ?? "text";
        return U(p, g);
      }, async put(s, i) {
        I(s);
        let l = await b(), c = m(s), h = await N(i);
        L(h);
        let p = h.toString("utf-8");
        u(`PUT: ${c} = ${p.substring(0, 100)}${p.length > 100 ? "..." : ""}`);
        let g = ["oset", c, p], d = await l.sendCommand(g);
        if (d.type !== "simple_string" || d.value !== "OK")
          throw new Error("PUT operation failed");
      }, async delete(s) {
        let i = await b(), l = m(s);
        u(`DELETE: ${l}`);
        let c = await i.sendCommand(["odel", l]);
        if (c.type === "error")
          throw new Error(`DELETE failed: ${c.value}`);
        u(`DELETE response: type=${c.type}, value=${c.value}`);
      }, async list(s) {
        var d, $, T;
        let i = await b(), l = (s == null ? void 0 : s.prefix) ?? "", c = (s == null ? void 0 : s.limit) ?? 10, h = m(l);
        u(`LIST: ${h}, limit: ${c}`);
        let p = ["list", h, "count", c.toString()];
        s != null && s.cursor && p.push("cursor", m(s.cursor));
        let g = await i.sendCommand(p);
        if (g.type === "array" && Array.isArray(g.value)) {
          let y = g.value;
          if (y.length >= 2) {
            let _ = { cursor: C(((d = y[0]) == null ? void 0 : d.value) || "") || void 0, complete: ((($ = y[1]) == null ? void 0 : $.value) || "").toLowerCase() === "true", keys: [] };
            for (let E = 2; E + 3 <= y.length; E += 3) {
              let G = { key: C(((T = y[E]) == null ? void 0 : T.value) || "") };
              _.keys.push(G);
            }
            return _;
          }
        }
        return { keys: [], complete: true };
      } };
    }
    function M() {
      let r = process.env[R];
      if (!r)
        return [];
      delete process.env[R];
      try {
        return JSON.parse(r);
      } catch {
        try {
          let e = Buffer.from(r, "base64").toString("utf-8");
          return JSON.parse(e);
        } catch {
          return [];
        }
      }
    }
    function z(r) {
      for (let e of r)
        globalThis[e.name] = S(e);
    }
    function re() {
      try {
        let r = M();
        r && r.length > 0 && (z(r), console.log(`[cli] Initialized ${r.length} KV binding(s)`));
      } catch {
        console.error("[cli] Initialization failed");
      }
    }
  })(kvModule, kvModule.exports);
  if (kvModule.exports.bootstrap) {
    await kvModule.exports.bootstrap();
  }
})();
var env = {
  "NG_CLI_ANALYTICS": "false",
  "NUXT_TELEMETRY_DISABLED": "1",
  "COREPACK_ENABLE_DOWNLOAD_PROMPT": "0",
  "COREPACK_ENABLE_STRICT": "0",
  "YARN_ENABLE_INTERACTIVE": "0",
  "NPM_CONFIG_YES": "true",
  "CI": "true",
  "TMPDIR": "C:\\Users\\ADMINI~1\\AppData\\Local\\Temp"
};
Object.assign(env, process.env || {});
delete env.TENCENTCLOUD_UIN;
delete env.TENCENTCLOUD_APPID;
function resolveAgentConversationId(_req) {
  return "";
}
function stripRequestSignal(request) {
  if (!request) {
    return request;
  }
  try {
    Object.defineProperty(request, "signal", {
      value: void 0,
      configurable: true
    });
  } catch {
  }
  return request;
}
function createCloudFunctionContext(options) {
  return {
    ...options.request ? { request: stripRequestSignal(options.request) } : {},
    env,
    params: options.params || {},
    uuid: options.req.headers["eo-log-uuid"] || "",
    server: {
      region: options.req.headers["x-scf-region"] || "",
      requestId: options.req.headers["x-scf-request-id"] || ""
    },
    clientIp: options.req.headers["eo-connecting-ip"] || "",
    geo: options.safeGeo
  };
}
function stripInternalRequestHeaders(req) {
  const rawRestricted = req.headers["x-cube-outer-flux-restricted"];
  const restrictedVal = Array.isArray(rawRestricted) ? rawRestricted[0] : rawRestricted;
  req.__edgeoneOuterFluxRestricted = typeof restrictedVal === "string" && restrictedVal.toLowerCase() === "true";
  for (const key in req.headers) {
    if (key.startsWith("x-scf-")) {
      delete req.headers[key];
    }
    if (key.startsWith("x-cube-")) {
      delete req.headers[key];
    }
  }
}
async function __edgeoneWithRestricted(req, fn) {
  const als = globalThis.__edgeoneRestrictedALS;
  if (!als)
    return fn();
  const store = {
    restricted: !!(req && req.__edgeoneOuterFluxRestricted),
    requestId: req && req.headers ? String(req.headers["x-scf-request-id"] || "") : ""
  };
  return als.run(store, fn);
}
function getResponsePassHeaders(context, _fallbackConversationId = "") {
  return {
    "functions-request-id": (context == null ? void 0 : context.server) ? context.server.requestId : ""
  };
}
try {
  process.removeAllListeners("uncaughtException");
  process.removeAllListeners("unhandledRejection");
  process.on("uncaughtException", (error) => {
    console.error("Uncaught Exception:", error);
  });
  process.on("unhandledRejection", (reason, promise) => {
    console.error("Unhandled Rejection:", reason);
  });
} catch (error) {
  console.error("Uncaught Exception:", error);
}
var port = 9e3;
var EdgeoneBodyParser = class {
  /**
   * Parse request body according to Content-Type, strictly following Edgeone rules
   * @param {Buffer} buffer Raw request body data
   * @param {string} contentType Content-Type header
   * @returns Parsed data
   */
  static parseBodyByContentType(buffer, contentType = "") {
    if (!buffer || buffer.length === 0) {
      return void 0;
    }
    const normalizedContentType = contentType.split(";")[0].trim().toLowerCase();
    switch (normalizedContentType) {
      case "application/json":
        try {
          const text = buffer.toString("utf-8");
          return JSON.parse(text);
        } catch (error) {
          throw new Error(`Invalid JSON in request body: ${error.message}`);
        }
      case "application/x-www-form-urlencoded":
        const formText = buffer.toString("utf-8");
        const params = new URLSearchParams(formText);
        const result = {};
        for (const [key, value] of params) {
          result[key] = value;
        }
        return result;
      case "text/plain":
        return buffer.toString("utf-8");
      case "application/octet-stream":
        return buffer;
      default:
        return buffer;
    }
  }
  /**
   * Parse URL query parameters
   * @param {string} url Full URL or query string
   * @returns {Object} Parsed query parameters object
   */
  static parseQuery(url) {
    if (!url)
      return {};
    const queryStart = url.indexOf("?");
    const queryString = queryStart >= 0 ? url.substring(queryStart + 1) : url;
    if (!queryString)
      return {};
    const params = {};
    const pairs = queryString.split("&");
    for (const pair of pairs) {
      if (!pair)
        continue;
      const equalIndex = pair.indexOf("=");
      let key, value;
      if (equalIndex === -1) {
        key = pair;
        value = true;
      } else if (equalIndex === 0) {
        continue;
      } else {
        key = pair.substring(0, equalIndex);
        value = pair.substring(equalIndex + 1);
        if (value === "") {
          value = "";
        }
      }
      if (key) {
        try {
          const decodedKey = decodeURIComponent(key);
          let decodedValue;
          if (typeof value === "boolean") {
            decodedValue = value;
          } else {
            decodedValue = decodeURIComponent(value);
            if (decodedValue === "true") {
              decodedValue = true;
            } else if (decodedValue === "false") {
              decodedValue = false;
            } else if (decodedValue === "null") {
              decodedValue = null;
            } else if (decodedValue === "undefined") {
              decodedValue = void 0;
            } else if (/^-?d+$/.test(decodedValue)) {
              const num = parseInt(decodedValue, 10);
              if (!isNaN(num) && num.toString() === decodedValue) {
                decodedValue = num;
              }
            } else if (/^-?d*.d+$/.test(decodedValue)) {
              const num = parseFloat(decodedValue);
              if (!isNaN(num) && num.toString() === decodedValue) {
                decodedValue = num;
              }
            }
          }
          if (params[decodedKey] !== void 0) {
            if (Array.isArray(params[decodedKey])) {
              params[decodedKey].push(decodedValue);
            } else {
              params[decodedKey] = [params[decodedKey], decodedValue];
            }
          } else {
            params[decodedKey] = decodedValue;
          }
        } catch (error) {
          if (typeof value === "boolean") {
            params[key] = value;
          } else {
            params[key] = value || "";
          }
        }
      }
    }
    return params;
  }
  /**
   * Parse Cookie header
   * @param {string} cookieHeader Cookie header string
   * @returns {Object} Parsed cookies object
   */
  static parseCookies(cookieHeader) {
    const cookies = {};
    if (!cookieHeader || typeof cookieHeader !== "string") {
      return cookies;
    }
    cookieHeader.split(";").forEach((cookie) => {
      const trimmed = cookie.trim();
      const equalIndex = trimmed.indexOf("=");
      if (equalIndex > 0) {
        const name = trimmed.substring(0, equalIndex).trim();
        let value = trimmed.substring(equalIndex + 1).trim();
        if (value.startsWith('"') && value.endsWith('"')) {
          value = value.slice(1, -1);
        }
        try {
          cookies[name] = decodeURIComponent(value);
        } catch (error) {
          cookies[name] = value;
        }
      }
    });
    return cookies;
  }
  /**
   * Read the full request body data from the stream
   */
  static async readBodyFromStream(req, maxSize = 50 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
      if (req.readableEnded || req.destroyed) {
        resolve(Buffer.alloc(0));
        return;
      }
      if (req._bodyBuffer !== void 0) {
        resolve(req._bodyBuffer);
        return;
      }
      const chunks = [];
      let totalSize = 0;
      const cleanup = () => {
        req.removeListener("data", onData);
        req.removeListener("end", onEnd);
        req.removeListener("error", onError);
      };
      const onData = (chunk) => {
        totalSize += chunk.length;
        if (totalSize > maxSize) {
          cleanup();
          reject(new Error(`Request body too large. Max size: ${maxSize} bytes`));
          return;
        }
        chunks.push(chunk);
      };
      const onEnd = () => {
        cleanup();
        const buffer = Buffer.concat(chunks);
        req._bodyBuffer = buffer;
        resolve(buffer);
      };
      const onError = (error) => {
        cleanup();
        reject(error);
      };
      req.on("data", onData);
      req.on("end", onEnd);
      req.on("error", onError);
      if (req.readable && !req.readableFlowing) {
        req.resume();
      }
    });
  }
};
function firstForwardedProto(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  return String(raw || "").split(",")[0].trim().toLowerCase();
}
function createBodyReadError(code, message, cause) {
  const err = new Error(message);
  err.code = code;
  if (cause)
    err.cause = cause;
  return err;
}
async function readIncomingBody(req) {
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of req) {
      size += chunk.length;
      chunks.push(chunk);
    }
  } catch (error) {
    throw createBodyReadError(
      "EO_BODY_READ_FAILED",
      "Request body read failed after " + size + " bytes: " + (error && error.message || String(error)),
      error
    );
  }
  const buf = chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, size);
  const declaredRaw = req.headers && req.headers["content-length"];
  if (declaredRaw !== void 0 && declaredRaw !== "") {
    const declared = Number(declaredRaw);
    if (Number.isFinite(declared) && declared !== buf.length) {
      throw createBodyReadError("EO_BODY_TRUNCATED", "Request body truncated: received " + buf.length + " of " + declared + " bytes");
    }
  }
  return buf;
}
function respondBodyReadError(req, res, error, pathname2) {
  const code = error && error.code || "EO_BODY_READ_FAILED";
  const status = 400;
  const requestId = req.headers["x-scf-request-id"] || req.headers["functions-request-id"] || "";
  try {
    console.error("[body-read] failed " + JSON.stringify({
      scfRequestId: requestId,
      method: req.method,
      path: pathname2,
      contentLength: req.headers["content-length"] || "",
      transferEncoding: req.headers["transfer-encoding"] || "",
      reqComplete: !!req.complete,
      reqAborted: !!req.aborted,
      reqDestroyed: !!req.destroyed,
      code,
      error: (error && error.name ? error.name + ": " : "") + (error && error.message || String(error)),
      cause: error && error.cause ? String(error.cause.message || error.cause) : ""
    }));
  } catch {
  }
  if (res.headersSent || res.writableEnded)
    return;
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Functions-Request-Id": requestId,
    "eo-pages-inner-body-error": code
  });
  res.end(JSON.stringify({
    error: "Request body read failed",
    code,
    message: error && error.message || "",
    functions_request_id: requestId || null
  }));
}
async function createEdgeoneCompatibleRequest(originalReq, isFramework = false) {
  const method = (originalReq.method || "GET").toUpperCase();
  const protocol = firstForwardedProto(originalReq.headers["x-forwarded-proto"]) || "http";
  const host = originalReq.headers.host || "localhost";
  const url = protocol + "://" + host + (originalReq.url || "/");
  const headerPairs = [];
  for (const key in originalReq.headers) {
    const v = originalReq.headers[key];
    if (typeof v === "string") {
      headerPairs.push([key, v]);
    } else if (Array.isArray(v)) {
      headerPairs.push([key, v.join(", ")]);
    } else if (v != null) {
      headerPairs.push([key, String(v)]);
    }
  }
  const init = {
    method,
    headers: new Headers(headerPairs)
  };
  let rawBody = void 0;
  let bodyReadError = null;
  if (method !== "GET" && method !== "HEAD") {
    try {
      rawBody = await readIncomingBody(originalReq);
    } catch (err) {
      bodyReadError = err;
    }
    if (rawBody && rawBody.length > 0) {
      init.body = rawBody;
    }
  }
  const request = new Request(url, init);
  request._rawBodyBuffer = rawBody;
  request._bodyReadError = bodyReadError;
  let parsedBodyCache = void 0;
  let parsedBodyReady = false;
  let parsedBodyError = null;
  const contentType = request.headers.get("content-type") || "";
  const ensureParsedBody = () => {
    if (parsedBodyReady)
      return;
    parsedBodyReady = true;
    if (bodyReadError) {
      parsedBodyError = bodyReadError;
      return;
    }
    try {
      parsedBodyCache = EdgeoneBodyParser.parseBodyByContentType(rawBody, contentType);
    } catch (err) {
      parsedBodyError = err;
    }
  };
  if (!("cookies" in request)) {
    Object.defineProperty(request, "cookies", {
      get() {
        return EdgeoneBodyParser.parseCookies(request.headers.get("cookie") || "");
      },
      configurable: true,
      enumerable: true
    });
  }
  if (!("query" in request)) {
    Object.defineProperty(request, "query", {
      get() {
        return EdgeoneBodyParser.parseQuery(request.url || "");
      },
      configurable: true,
      enumerable: true
    });
  }
  Object.defineProperty(request, "body", {
    get() {
      ensureParsedBody();
      if (parsedBodyError)
        throw parsedBodyError;
      return parsedBodyCache;
    },
    configurable: true,
    enumerable: true
  });
  return request;
}
async function handleResponse(res, response, passHeaders = {}) {
  var _a, _b, _c;
  const startTime = Date.now();
  const conversationId = passHeaders["makers-conversation-id"] || "";
  if (!response) {
    const requestId = passHeaders["functions-request-id"] || "";
    const headers = {
      "Functions-Request-Id": requestId,
      "eo-pages-inner-scf-status": "404",
      "eo-pages-inner-status-intercept": "true"
    };
    if (conversationId) {
      headers["makers-conversation-id"] = conversationId;
    }
    res.writeHead(404, headers);
    res.end(JSON.stringify({
      error: "Not Found",
      message: "The requested path does not exist"
    }));
    const endTime = Date.now();
    return;
  }
  try {
    if (response instanceof Response) {
      let validateCacheControlHeader = function(headers2) {
        const cacheControl = headers2["cache-control"];
        if (cacheControl) {
          const directives = cacheControl.split(",").map((directive) => directive.trim());
          const validatedDirectives = [];
          for (const directive of directives) {
            if (!directive)
              continue;
            const [key, value] = directive.split("=");
            const standardDirectives = ["max-age", "public", "private", "s-maxage", "no-cache", "no-store", "no-transform", "must-revalidate", "proxy-revalidate", "must-understand", "stale-while-revalidate", "stale-if-error", "immutable"];
            if (!standardDirectives.includes(key)) {
              continue;
            }
            if (key === "stale-while-revalidate" || key === "stale-if-error") {
              if (!value) {
                const defaultValue = "31536000";
                validatedDirectives.push(key + "=" + defaultValue);
                continue;
              }
            }
            validatedDirectives.push(directive);
          }
          headers2["cache-control"] = validatedDirectives.join(", ");
        }
      };
      const requestId = passHeaders["functions-request-id"] || "";
      const responseStatus = response.status;
      const headers = Object.fromEntries(response.headers);
      validateCacheControlHeader(headers);
      headers["Functions-Request-Id"] = requestId;
      if (conversationId) {
        headers["makers-conversation-id"] = conversationId;
      }
      if (!headers["eo-pages-inner-scf-status"]) {
        headers["eo-pages-inner-scf-status"] = String(responseStatus);
      }
      if (!headers["eo-pages-inner-status-intercept"]) {
        headers["eo-pages-inner-status-intercept"] = "false";
      }
      if (response.headers.get("eop-client-geo")) {
        response.headers.delete("eop-client-geo");
      }
      delete headers["x-content-type-stream"];
      delete headers["X-Content-Type-Stream"];
      const isStream = response.body && (((_a = response.headers.get("content-type")) == null ? void 0 : _a.includes("text/event-stream")) || ((_b = response.headers.get("transfer-encoding")) == null ? void 0 : _b.includes("chunked")) || response.body instanceof ReadableStream || typeof response.body.pipe === "function" || response.headers.get("x-content-type-stream") === "true");
      if (isStream) {
        const streamHeaders = {
          ...headers
        };
        if ((_c = response.headers.get("content-type")) == null ? void 0 : _c.includes("text/event-stream")) {
          streamHeaders["Content-Type"] = "text/event-stream";
        }
        res.writeHead(response.status, streamHeaders);
        if (typeof response.body.pipe === "function") {
          response.body.pipe(res);
        } else {
          const reader = response.body.getReader();
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done)
                break;
              if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
                res.write(value);
              } else {
                const chunk = new TextDecoder().decode(value);
                res.write(chunk);
              }
            }
          } finally {
            reader.releaseLock();
            res.end();
          }
        }
      } else {
        res.writeHead(response.status, headers);
        const body = await response.text();
        res.end(body);
      }
    } else {
      const requestId = passHeaders["functions-request-id"] || "";
      const headers = {
        "Content-Type": "application/json",
        "Functions-Request-Id": requestId,
        "eo-pages-inner-scf-status": "200",
        "eo-pages-inner-status-intercept": "false"
      };
      if (conversationId) {
        headers["makers-conversation-id"] = conversationId;
      }
      res.writeHead(200, headers);
      res.end(JSON.stringify(response));
    }
  } catch (error) {
    const requestId = passHeaders["functions-request-id"] || "";
    const headers = {
      "Functions-Request-Id": requestId,
      "eo-pages-inner-scf-status": "502",
      "eo-pages-inner-status-intercept": "true"
    };
    if (conversationId) {
      headers["makers-conversation-id"] = conversationId;
    }
    res.writeHead(502, headers);
    res.end(JSON.stringify({
      error: "Internal Server Error",
      message: error.message
    }));
  } finally {
    const endTime = Date.now();
  }
}
var server = http.createServer(async (req, res) => {
  let agentConversationId = "";
  let fullPath = "";
  try {
    const requestStartTime = Date.now();
    const geoStr = decodeURIComponent(req.headers["eo-connecting-geo"]) || "";
    const geo = geoStr ? (() => {
      const result = {};
      const matches = geoStr.match(/[a-z_]+="[^"]*"|[a-z_]+=[A-Za-z0-9.-]+/g) || [];
      matches.forEach((match) => {
        const [key, value] = match.split("=", 2);
        result[key] = value.replace(/^"|"$/g, "");
      });
      return result;
    })() : {};
    const newGeo = {
      asn: geo.asn,
      countryName: geo.nation_name,
      countryCodeAlpha2: geo.region_code && geo.region_code.split("-")[0],
      countryCodeNumeric: geo.nation_numeric,
      regionName: geo.region_name,
      regionCode: geo.region_code,
      cityName: geo.city_name,
      latitude: geo.latitude,
      longitude: geo.longitude,
      cisp: geo.network_operator
    };
    const safeGeo = {};
    for (const [key, value] of Object.entries(newGeo)) {
      if (value !== void 0 && value !== null) {
        if (typeof value === "string" && /[\u4e00-\u9fff]/.test(value)) {
          safeGeo[key] = Buffer.from(value, "utf8").toString("utf8");
        } else {
          safeGeo[key] = value;
        }
      }
    }
    req.headers["eo-connecting-geo"] = safeGeo;
    let context = {};
    let enhancedRequest = {};
    req.headers["functions-request-id"] = req.headers["x-scf-request-id"] || "";
    agentConversationId = resolveAgentConversationId(req);
    const url = new URL(req.url, `http://${req.headers.host}`);
    let pathname2 = url.pathname;
    if (pathname2 !== "/" && pathname2.endsWith("/")) {
      pathname2 = pathname2.slice(0, -1);
    }
    if (req.headers.host === "localhost:9000") {
      fullPath = pathname2;
    } else {
      const host = req.headers["eo-pages-host"] || req.headers.host || "";
      const xForwardedProto = firstForwardedProto(req.headers["x-forwarded-proto"]);
      fullPath = (xForwardedProto || "https") + "://" + host + req.url;
      if (fullPath.endsWith("?")) {
        fullPath = fullPath.slice(0, -1);
      }
    }
    if (!req.headers["eo-pages-host"] || req.headers["eo-pages-host"] === "localhost:9000" || req.headers["eo-pages-host"] === "undefined" || req.headers["eo-pages-host"] === "null" || req.headers.host === "localhost:9000") {
      console.log(`Makers request info: ${JSON.stringify({
        host: req.headers.host,
        "user-agent": req.headers["user-agent"],
        "eo-pages-host": req.headers["eo-pages-host"],
        "eo-connecting-ip": req.headers["eo-connecting-ip"],
        "x-forwarded-for": req.headers["x-forwarded-for"],
        "x-real-ip": req.headers["x-real-ip"],
        "functions-request-id": req.headers["functions-request-id"],
        path: pathname2,
        url: req.url
      })}`);
    }
    const scfRequestId = req.headers["x-scf-request-id"] || "";
    let response = null;
    if (pathname2.startsWith("/api/")) {
      enhancedRequest = await createEdgeoneCompatibleRequest(req, false);
      if (enhancedRequest._bodyReadError) {
        respondBodyReadError(req, res, enhancedRequest._bodyReadError, pathname2);
        console.log("Makers request path: " + fullPath + " |scfRequestId=" + (req.headers["x-scf-request-id"] || "") + "|statusCode=400|");
        return;
      }
      context = createCloudFunctionContext({
        req,
        safeGeo,
        request: enhancedRequest,
        params: {},
        conversation_id: agentConversationId
      });
      stripInternalRequestHeaders(req);
      const routeMatch = pathname2.slice("/api/".length);
      const cleanPath = routeMatch.startsWith("/") ? routeMatch.slice(1) : routeMatch;
      if (cleanPath) {
        const params = {};
        params["default"] = cleanPath.split("/");
        context.params = params;
        const mod_0 = (() => {
          var __create = Object.create;
          var __defProp = Object.defineProperty;
          var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
          var __getOwnPropNames = Object.getOwnPropertyNames;
          var __getProtoOf = Object.getPrototypeOf;
          var __hasOwnProp = Object.prototype.hasOwnProperty;
          var __commonJS = (cb, mod) => function __require2() {
            return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
          };
          var __copyProps = (to, from, except, desc) => {
            if (from && typeof from === "object" || typeof from === "function") {
              for (let key of __getOwnPropNames(from))
                if (!__hasOwnProp.call(to, key) && key !== except)
                  __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
            }
            return to;
          };
          var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
            // If the importer is in node compatibility mode or this is not an ESM
            // file that has been converted to a CommonJS file using a Babel-
            // compatible transform (i.e. "__esModule" has not been set), then set
            // "default" to the CommonJS "module.exports" for node compatibility.
            isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
            mod
          ));
          var require_dist = __commonJS({
            "node_modules/@edgeone/pages-blob/dist/index.js"(exports, module) {
              "use strict";
              var U = Object.defineProperty;
              var we = Object.getOwnPropertyDescriptor;
              var Se = Object.getOwnPropertyNames;
              var xe = Object.prototype.hasOwnProperty;
              var Ee = (t, e) => {
                for (var n in e)
                  U(t, n, { get: e[n], enumerable: true });
              };
              var be = (t, e, n, r) => {
                if (e && typeof e == "object" || typeof e == "function")
                  for (let s of Se(e))
                    !xe.call(t, s) && s !== n && U(t, s, { get: () => e[s], enumerable: !(r = we(e, s)) || r.enumerable });
                return t;
              };
              var Te = (t) => be(U({}, "__esModule", { value: true }), t);
              var ot = {};
              Ee(ot, { InvalidKeyError: () => x, InvalidStoreNameError: () => w, MissingProjectIdError: () => R, PagesBlobError: () => y, PreconditionFailedError: () => T, QuotaExceededError: () => b, RateLimitedError: () => j, Store: () => k, getStore: () => st, listStores: () => it });
              module.exports = Te(ot);
              var y = class extends Error {
                code;
                constructor(e, n) {
                  super(`PagesBlob: ${n}`), this.name = "PagesBlobError", this.code = e;
                }
              };
              var x = class extends y {
                constructor(e) {
                  super("INVALID_KEY", e);
                }
              };
              var w = class extends y {
                constructor(e) {
                  super("INVALID_STORE_NAME", e);
                }
              };
              var A = class extends y {
                constructor(e) {
                  super("MISSING_ENVIRONMENT", `Environment not configured for Pages Blob. Missing: ${e.join(", ")}. Supply these properties when creating a store, or ensure the function is running in a Pages environment.`);
                }
              };
              var Pe = "If usage just dropped back under the limit, wait a few minutes and retry.";
              var Ie = { storage: "write denied: storage quota exceeded (free plan 1 GB). Reads and deletes still work; delete objects or upgrade the plan.", "complex-operations": "write denied: complex operation quota (writes and lists) exceeded. Reads and deletes still work; upgrade the plan or wait until usage is back under the limit.", egress: "write denied: egress bandwidth quota exceeded. Only deletes still work; upgrade the plan or wait until usage is back under the limit." };
              var b = class extends y {
                reason;
                overMetrics;
                constructor(e = {}) {
                  let n = e.reason && Ie[e.reason] || "write denied: blob quota exceeded.";
                  super("QUOTA_EXCEEDED", `${n} ${Pe}`), this.reason = e.reason, this.overMetrics = e.overMetrics ?? [];
                }
              };
              var j = class extends y {
                constructor() {
                  super("RATE_LIMITED", "request rate limited, please retry later");
                }
              };
              var R = class extends y {
                constructor() {
                  super("MISSING_PROJECT_ID", "projectId is required when using API token mode. Please supply { name, projectId, token } to getStore() / listStores().");
                }
              };
              var p = class extends y {
                constructor(e) {
                  super("CREDENTIAL_ERROR", e);
                }
              };
              var h = class extends y {
                statusCode;
                constructor(e, n) {
                  super("COS_ERROR", `COS returned ${e}: ${n}`), this.statusCode = e;
                }
              };
              var T = class extends y {
                constructor() {
                  super("PRECONDITION_FAILED", "conditional write failed (key already exists)");
                }
              };
              var Ae = new TextEncoder();
              function E(t) {
                if (t === "")
                  throw new x("Blob key must not be empty.");
                if (t.startsWith("/") || t.startsWith("%2F"))
                  throw new x("Blob key must not start with forward slash (/).");
                if (t.length > 200 && Ae.encode(t).length > 600)
                  throw new x("Blob key must be a sequence of Unicode characters whose UTF-8 encoding is at most 600 bytes long.");
              }
              function Z(t) {
                if (t === "")
                  throw new w("Store name must not be empty.");
                if (t.includes("/") || t.includes(":"))
                  throw new w("Store name must not contain forward slashes (/) or colons (:).");
                if (!/^[a-zA-Z0-9_-]+$/.test(t))
                  throw new w("Store name must only contain letters, digits, underscores, and hyphens.");
                if (t.length > 64)
                  throw new w("Store name must be a sequence of Unicode characters whose UTF-8 encoding is at most 64 bytes long.");
              }
              var k = class {
                cosClient;
                storeName;
                defaultConsistency;
                constructor(e, n, r = "eventual") {
                  this.cosClient = e, this.storeName = n, this.defaultConsistency = r;
                }
                resolveConsistency(e) {
                  return e ?? this.defaultConsistency;
                }
                async set(e, n, r) {
                  E(e);
                  let s = await this.cosClient.putObject(this.storeName, e, n, { onlyIfNew: r == null ? void 0 : r.onlyIfNew, cacheControl: r == null ? void 0 : r.cacheControl });
                  if ((r == null ? void 0 : r.onlyIfNew) && s.statusCode === 412)
                    throw new T();
                }
                async setJSON(e, n, r) {
                  E(e);
                  let s = JSON.stringify(n), i = await this.cosClient.putObject(this.storeName, e, s, { onlyIfNew: r == null ? void 0 : r.onlyIfNew, contentType: "application/json", cacheControl: r == null ? void 0 : r.cacheControl });
                  if ((r == null ? void 0 : r.onlyIfNew) && i.statusCode === 412)
                    throw new T();
                }
                async createUploadUrl(e, n) {
                  E(e);
                  let { url: r, expiresAt: s } = await this.cosClient.createPresignedPutUrl(this.storeName, e, { expireSeconds: n == null ? void 0 : n.expireSeconds, contentType: n == null ? void 0 : n.contentType });
                  return { url: r, key: e, expiresAt: s };
                }
                async get(e, n) {
                  E(e);
                  let r = this.resolveConsistency(n == null ? void 0 : n.consistency), s = (n == null ? void 0 : n.type) ?? "text", i = await this.cosClient.getObjectBody(this.storeName, e, s, r);
                  return i === null ? null : s === "json" ? JSON.parse(i) : i;
                }
                async getMetadata(e, n) {
                  E(e);
                  let r = this.resolveConsistency(n == null ? void 0 : n.consistency);
                  return this.cosClient.headObject(this.storeName, e, r);
                }
                async getWithHeaders(e, n) {
                  E(e);
                  let r = this.resolveConsistency(n == null ? void 0 : n.consistency);
                  return this.cosClient.getObjectWithHeaders(this.storeName, e, r);
                }
                async delete(e) {
                  E(e), await this.cosClient.deleteObject(this.storeName, e);
                }
                async list(e) {
                  let n = (e == null ? void 0 : e.paginate) !== false, r = e == null ? void 0 : e.limit, s = [], i = [], o = this.resolveConsistency(e == null ? void 0 : e.consistency), a = (e == null ? void 0 : e.cursor) || "", d = true, u;
                  for (; d; ) {
                    let f = r !== void 0 ? r - s.length : 1e3, c = Math.min(f, 1e3);
                    if (c <= 0)
                      break;
                    let l = await this.cosClient.listObjects(this.storeName, { prefix: e == null ? void 0 : e.prefix, delimiter: (e == null ? void 0 : e.directories) ? "/" : void 0, marker: a || void 0, maxKeys: c, consistency: o });
                    for (let g = 0; g < l.contents.length; g++)
                      s.push(l.contents[g]);
                    for (let g = 0; g < l.commonPrefixes.length; g++)
                      i.push(l.commonPrefixes[g]);
                    r !== void 0 && s.length >= r ? (s.length = r, (l.isTruncated || l.contents.length === c) && (u = l.nextMarker), d = false) : l.isTruncated ? !n && r === void 0 ? (u = l.nextMarker, d = false) : a = l.nextMarker : d = false;
                  }
                  return { blobs: s, directories: i, ...u ? { cursor: u } : {} };
                }
              };
              var Re = new TextEncoder();
              var ke = Array.from({ length: 256 }, (t, e) => e.toString(16).padStart(2, "0"));
              function q(t) {
                return Re.encode(t);
              }
              function se(t) {
                let e = t instanceof Uint8Array ? t : new Uint8Array(t), n = "";
                for (let r = 0; r < e.length; r++)
                  n += ke[e[r]];
                return n;
              }
              var Me = { name: "HMAC", hash: "SHA-1" };
              var ve = 16;
              var Oe = 3600;
              var De = 60;
              var J = /* @__PURE__ */ new Map();
              var Q = /* @__PURE__ */ new Map();
              var ee = /* @__PURE__ */ new Map();
              function H(t, e, n) {
                if (t.has(e))
                  t.delete(e);
                else if (t.size >= ve) {
                  let r = t.keys().next().value;
                  r !== void 0 && t.delete(r);
                }
                t.set(e, n);
              }
              async function ie(t) {
                return crypto.subtle.importKey("raw", q(t), Me, false, ["sign"]);
              }
              async function Ke(t) {
                let e = J.get(t);
                if (e)
                  return e;
                let n = await ie(t);
                return H(J, t, n), n;
              }
              async function oe(t, e) {
                let n = await crypto.subtle.sign("HMAC", t, q(e));
                return se(n);
              }
              async function ae(t, e) {
                let n = await Ke(t), r = await oe(n, e);
                return ie(r);
              }
              async function _e(t, e) {
                let n = Q.get(t);
                if (n && e >= n.start && e < n.validUntil)
                  return { keyTime: n.keyTime, cryptoKey: n.cryptoKey };
                let r = `${e};${e + Oe}`, s = await ae(t, r);
                return H(Q, t, { start: e, validUntil: e + De, keyTime: r, cryptoKey: s }), { keyTime: r, cryptoKey: s };
              }
              async function $e(t, e) {
                let n = `${t}\0${e}`, r = ee.get(n);
                if (r)
                  return r;
                let s = await ae(t, e);
                return H(ee, n, s), s;
              }
              async function Le(t) {
                let e = await crypto.subtle.digest("SHA-1", q(t));
                return se(e);
              }
              function B(t) {
                return encodeURIComponent(t).replace(/[!'()*]/g, (e) => "%" + e.charCodeAt(0).toString(16).toUpperCase());
              }
              function D(t) {
                try {
                  return decodeURIComponent(t);
                } catch {
                  return t;
                }
              }
              function F(t) {
                return t.split("/").map((e) => D(e)).join("/");
              }
              function z(t) {
                return F(D(t));
              }
              function ce(t) {
                return t.split("/").map((e) => B(D(e))).join("/");
              }
              var je = /* @__PURE__ */ new Set(["cache-control", "content-disposition", "content-encoding", "content-length", "content-md5", "content-type", "expect", "expires", "if-match", "if-modified-since", "if-none-match", "if-unmodified-since", "origin", "range", "transfer-encoding"]);
              function Be(t) {
                return t === "host" || t === "x-cos-security-token" ? false : !!(je.has(t) || t.startsWith("x-cos-"));
              }
              function te(t) {
                if (!t)
                  return [];
                let e = [];
                for (let [n, r] of Object.entries(t))
                  r != null && e.push([n.toLowerCase(), String(r)]);
                return e.sort(([n], [r]) => n < r ? -1 : n > r ? 1 : 0), e;
              }
              function ne(t) {
                return t.map(([e, n]) => `${B(e)}=${B(n)}`).join("&");
              }
              function re(t) {
                return t.map(([e]) => B(e)).join(";");
              }
              async function de(t) {
                let e = t.method.toLowerCase(), n = t.pathname.startsWith("/") ? t.pathname : `/${t.pathname}`, r = Math.floor(Date.now() / 1e3), s, i;
                if (t.expireSeconds === void 0) {
                  let I = await _e(t.secretKey, r);
                  s = I.keyTime, i = I.cryptoKey;
                } else
                  s = `${r};${r + t.expireSeconds}`, i = await $e(t.secretKey, s);
                let a = te(t.headers).filter(([I]) => Be(I)), d = re(a), u = ne(a), f = te(t.query), c = re(f), l = ne(f), g = `${e}
${n}
${l}
${u}
`, m = `sha1
${s}
${await Le(g)}
`, S = await oe(i, m), L = ["q-sign-algorithm=sha1", `q-ak=${t.secretId}`, `q-sign-time=${s}`, `q-key-time=${s}`, `q-header-list=${d}`, `q-url-param-list=${c}`, `q-signature=${S}`].join("&"), V = {};
                for (let [I, Ce] of a)
                  V[I] = Ce;
                return { authorization: L, signedHeaders: V };
              }
              async function le(t) {
                let e = new URL(t.domain), n = D(t.key), r = `/${F(n)}`, s = `/${ce(n)}`;
                e.pathname = s;
                let { authorization: i } = await de({ method: t.method, pathname: r, query: t.query, headers: t.headers, secretId: t.credential.secretId, secretKey: t.credential.secretKey, expireSeconds: t.expireSeconds });
                if (t.query)
                  for (let [o, a] of Object.entries(t.query))
                    a != null && e.searchParams.set(o, String(a));
                for (let o of i.split("&")) {
                  let a = o.indexOf("=");
                  if (a === -1)
                    continue;
                  let d = o.slice(0, a), u = o.slice(a + 1);
                  e.searchParams.set(d, u);
                }
                return t.credential.sessionToken && e.searchParams.set("x-cos-security-token", t.credential.sessionToken), e.toString();
              }
              async function P(t) {
                let e = new URL(t.domain), n = t.key ? D(t.key) : "", r = n ? `/${F(n)}` : "/", s = n ? `/${ce(n)}` : "/";
                if (e.pathname = s, t.query)
                  for (let [c, l] of Object.entries(t.query))
                    l != null && e.searchParams.set(c, String(l));
                let { authorization: i } = await de({ method: t.method, pathname: r, query: t.query, headers: t.headers, secretId: t.credential.secretId, secretKey: t.credential.secretKey }), o = new Headers();
                if (t.headers)
                  for (let [c, l] of Object.entries(t.headers))
                    l != null && o.set(c, String(l));
                o.set("Authorization", i), t.credential.sessionToken && o.set("x-cos-security-token", t.credential.sessionToken);
                let a = e.toString(), d = { method: t.method, headers: o, body: t.body ?? void 0, signal: t.signal }, u = 2, f;
                for (let c = 0; c <= u; c++)
                  try {
                    return await fetch(a, d);
                  } catch (l) {
                    if (f = l, l instanceof DOMException && l.name === "AbortError")
                      throw l;
                    c < u && await new Promise((g) => setTimeout(g, 1e3 * (c + 1)));
                  }
                throw f;
              }
              var Ne = "blob.edgeone.site";
              var Ue = "blob-nocache.edgeone.site";
              var qe = "max-age=0, stale-while-revalidate=60";
              var _ = class t {
                credentialManager;
                bucket = "";
                region = "";
                keyPrefix = "";
                cachedDomain = "";
                uncachedDomain = "";
                initialized = false;
                static buildErrorDetail(e, n, r, s, i) {
                  let o = r ? `${n}/${r}` : n, a = i ? ` [request-id: ${i}]` : "";
                  return `${e} ${o} - ${He(s)}${a}`;
                }
                constructor(e) {
                  this.credentialManager = e;
                }
                computeSubdomain(e) {
                  let n = [];
                  if (e.appId && n.push(e.appId), e.zoneId && n.push(e.zoneId), e.projectId && n.push(e.projectId), n.length >= 2)
                    return n.join("-");
                  if (e.resourcePrefix) {
                    let s = e.resourcePrefix.replace(/\/?\*$/, "").split("/").filter(Boolean);
                    if (s.length >= 2)
                      return s.slice(0, Math.min(s.length, 3)).join("-");
                  }
                  return "";
                }
                initFromCredential(e) {
                  if (this.initialized)
                    return;
                  !this.keyPrefix && e.resourcePrefix && (this.keyPrefix = e.resourcePrefix.replace(/\/?\*$/, ""));
                  let n = e.edgeRegion === "CN", r = e.cosMainland, s = e.cosOverseas, i = n ? r || s : s || r;
                  !this.bucket && i && (this.bucket = i.bucket, this.region = i.region);
                  let { cachedDomain: o, uncachedDomain: a } = e;
                  if (!o || !a) {
                    let d = this.computeSubdomain(e);
                    if (!d)
                      throw new h(0, "unable to derive tenant subdomain from credential; missing appId/zoneId/projectId or resourcePrefix");
                    o || (o = `https://${d}.${Ne}`), a || (a = `https://${d}.${Ue}`);
                  }
                  this.cachedDomain = o, this.uncachedDomain = a, this.initialized = true;
                }
                async ensureInitialized() {
                  if (this.initialized)
                    return;
                  let e = await this.credentialManager.getCredential();
                  this.initFromCredential(e);
                }
                async resolveContext(e) {
                  let n = await this.credentialManager.getCredential();
                  return this.initialized || this.initFromCredential(n), { domain: e === "strong" ? this.uncachedDomain : this.cachedDomain, credential: G(n) };
                }
                buildCosKey(e, n) {
                  return `${this.keyPrefix}/${e}/${n}`;
                }
                async getDomains() {
                  return await this.ensureInitialized(), { cached: this.cachedDomain, uncached: this.uncachedDomain };
                }
                async putObject(e, n, r, s) {
                  let i = await this.ensureWriteAllowed();
                  this.initialized || this.initFromCredential(i);
                  let o = this.uncachedDomain, a = G(i), d = this.buildCosKey(e, n), { defaultCacheControl: u = qe } = i, f = (s == null ? void 0 : s.cacheControl) === null ? void 0 : (s == null ? void 0 : s.cacheControl) ?? u, c = {};
                  (s == null ? void 0 : s.onlyIfNew) && (c["x-cos-forbid-overwrite"] = "true"), f && (c["Cache-Control"] = f), (s == null ? void 0 : s.contentType) && (c["Content-Type"] = s.contentType);
                  let l;
                  try {
                    let g = await P({ domain: o, method: "PUT", key: d, headers: c, body: r, credential: a });
                    if ((s == null ? void 0 : s.onlyIfNew) && (g.status === 409 || g.status === 412))
                      return await K(g), { etag: "", statusCode: 412 };
                    if (g.ok) {
                      let S = g.headers.get("etag") || "";
                      return await K(g), { etag: S, statusCode: g.status };
                    }
                    let m = await M(g);
                    l = new h(g.status, t.buildErrorDetail("PUT", o, d, m || `status ${g.status}`, v(g)));
                  } catch (g) {
                    l = new h(0, t.buildErrorDetail("PUT", o, d, O(g)));
                  }
                  throw await this.explainWriteFailure(l);
                }
                async ensureWriteAllowed() {
                  let e = await this.credentialManager.getCredential();
                  if (e.writeAllowed !== false)
                    return e;
                  let n = e;
                  try {
                    n = await this.credentialManager.refreshCredential();
                  } catch {
                  }
                  return ue(n), n;
                }
                async explainWriteFailure(e) {
                  if (![0, 403, 550].includes(e.statusCode))
                    return e;
                  try {
                    let n = await this.credentialManager.refreshCredential();
                    ue(n);
                  } catch (n) {
                    if (n instanceof b)
                      return n;
                  }
                  return e;
                }
                async createPresignedPutUrl(e, n, r) {
                  let s = await this.ensureWriteAllowed();
                  this.initialized || this.initFromCredential(s);
                  let i = this.uncachedDomain, o = G(s), a = this.buildCosKey(e, n), d = {};
                  (r == null ? void 0 : r.contentType) && (d["Content-Type"] = r.contentType);
                  let u = (r == null ? void 0 : r.expireSeconds) ?? 3600, f = await le({ domain: i, method: "PUT", key: a, headers: d, credential: o, expireSeconds: u }), c = Math.floor(Date.now() / 1e3) + u;
                  return { url: f, expiresAt: c };
                }
                async getObjectBody(e, n, r, s) {
                  let { domain: i, credential: o } = await this.resolveContext(s), a = this.buildCosKey(e, n);
                  try {
                    let d = await P({ domain: i, method: "GET", key: a, credential: o });
                    if (d.status === 404)
                      return await K(d), null;
                    if (!d.ok) {
                      let u = await M(d);
                      throw new h(d.status, t.buildErrorDetail("GET", i, a, u || `status ${d.status}`, v(d)));
                    }
                    switch (r) {
                      case "arrayBuffer":
                        return await d.arrayBuffer();
                      case "blob":
                        return await d.blob();
                      case "stream":
                        return d.body ?? new ReadableStream({ start(u) {
                          u.close();
                        } });
                      default:
                        return await d.text();
                    }
                  } catch (d) {
                    throw d instanceof h ? d : new h(0, t.buildErrorDetail("GET", i, a, O(d)));
                  }
                }
                async getObjectWithHeaders(e, n, r) {
                  let { domain: s, credential: i } = await this.resolveContext(r), o = this.buildCosKey(e, n);
                  try {
                    let a = await P({ domain: s, method: "GET", key: o, credential: i });
                    if (a.status === 404)
                      return await K(a), null;
                    if (!a.ok) {
                      let f = await M(a);
                      throw new h(a.status, t.buildErrorDetail("GET", s, o, f || `status ${a.status}`, v(a)));
                    }
                    let d = await a.text(), u = ge(a.headers);
                    return { body: d, headers: u };
                  } catch (a) {
                    throw a instanceof h ? a : new h(0, t.buildErrorDetail("GET", s, o, O(a)));
                  }
                }
                async headObject(e, n, r) {
                  let { domain: s, credential: i } = await this.resolveContext(r), o = this.buildCosKey(e, n);
                  try {
                    let a = await P({ domain: s, method: "HEAD", key: o, credential: i });
                    if (a.status === 404)
                      return null;
                    if (!a.ok) {
                      let u = await M(a);
                      throw new h(a.status, t.buildErrorDetail("HEAD", s, o, u || `status ${a.status}`, v(a)));
                    }
                    let d = ge(a.headers);
                    return { cacheControl: d["cache-control"], contentType: d["content-type"], etag: d.etag, headers: d };
                  } catch (a) {
                    throw a instanceof h ? a : new h(0, t.buildErrorDetail("HEAD", s, o, O(a)));
                  }
                }
                async deleteObject(e, n) {
                  let { domain: r, credential: s } = await this.resolveContext("strong"), i = this.buildCosKey(e, n);
                  try {
                    let o = await P({ domain: r, method: "DELETE", key: i, credential: s });
                    if (o.status === 204 || o.status === 404 || o.ok) {
                      await K(o);
                      return;
                    }
                    let a = await M(o);
                    throw new h(o.status, t.buildErrorDetail("DELETE", r, i, a || `status ${o.status}`, v(o)));
                  } catch (o) {
                    throw o instanceof h ? o : new h(0, t.buildErrorDetail("DELETE", r, i, O(o)));
                  }
                }
                async listObjects(e, n) {
                  await this.ensureInitialized();
                  let r = `${this.keyPrefix}/${e}/`, s = (n == null ? void 0 : n.prefix) ? r + n.prefix : r;
                  return this.getBucketRaw({ prefix: s, delimiter: n == null ? void 0 : n.delimiter, marker: n == null ? void 0 : n.marker, maxKeys: n == null ? void 0 : n.maxKeys, consistency: n == null ? void 0 : n.consistency, stripPrefix: r });
                }
                async listStores(e) {
                  let n = [], r = "", s = true;
                  await this.ensureInitialized();
                  let i = `${this.keyPrefix}/`;
                  for (; s; ) {
                    let o = await this.getBucketRaw({ prefix: i, delimiter: "/", maxKeys: 1e3, marker: r || void 0, consistency: e });
                    for (let a of o.commonPrefixes) {
                      let d = a.startsWith(i) ? a.slice(i.length, -1) : a.slice(0, -1);
                      d && n.push(d);
                    }
                    if (s = o.isTruncated, r = o.nextMarker, !s || !r)
                      break;
                  }
                  return n;
                }
                async getBucketRaw(e) {
                  let { domain: n, credential: r } = await this.resolveContext(e.consistency), s = { prefix: z(e.prefix) };
                  e.delimiter && (s.delimiter = e.delimiter), e.marker && (s.marker = z(e.marker)), e.maxKeys && (s["max-keys"] = e.maxKeys);
                  try {
                    let i = await P({ domain: n, method: "GET", query: s, credential: r });
                    if (!i.ok) {
                      let a = await M(i);
                      throw new h(i.status, t.buildErrorDetail("LIST", n, e.prefix, a || `status ${i.status}`, v(i)));
                    }
                    let o = await i.text();
                    return Xe(o, e.stripPrefix);
                  } catch (i) {
                    throw i instanceof h ? i : new h(0, t.buildErrorDetail("LIST", n, e.prefix, O(i)));
                  }
                }
              };
              function G(t) {
                return { secretId: t.tmpSecretId, secretKey: t.tmpSecretKey, sessionToken: t.sessionToken };
              }
              async function K(t) {
                try {
                  t.body && typeof t.body.cancel == "function" && await t.body.cancel();
                } catch {
                }
              }
              function ue(t) {
                if (t.writeAllowed === false)
                  throw new b({ reason: t.writeDeniedReason, overMetrics: t.overMetrics });
              }
              function He(t) {
                return t.replace(/[a-zA-Z0-9\-]+\.cos\.[a-zA-Z0-9\-.]+\.myqcloud\.com/gi, "[cos-origin]").replace(/[a-zA-Z0-9\-]+\.cos\.[a-zA-Z0-9\-.]+\.tencentcos\.cn/gi, "[cos-origin]");
              }
              async function M(t) {
                try {
                  return await t.text();
                } catch {
                  return "";
                }
              }
              function v(t) {
                return t.headers.get("x-cos-request-id") || t.headers.get("x-eo-log-id") || void 0;
              }
              function O(t) {
                let e = t, n = e.message || String(t), r = e.cause;
                if (r) {
                  let s = r.message || r.code || "";
                  return s ? `${n} (${s})` : n;
                }
                return n;
              }
              function ge(t) {
                let e = {};
                return t.forEach((n, r) => {
                  e[r.toLowerCase()] = n;
                }), e;
              }
              var Fe = /<Key>([\s\S]*?)<\/Key>/;
              var ze = /<ETag>([\s\S]*?)<\/ETag>/;
              var Ge = /<Prefix>([\s\S]*?)<\/Prefix>/;
              function Xe(t, e) {
                let n = [], r = e ? e.length : 0, s = /<Contents>([\s\S]*?)<\/Contents>/g, i;
                for (; (i = s.exec(t)) !== null; ) {
                  let l = i[1], g = Fe.exec(l);
                  if (g !== null) {
                    let m = X(g[1]), S = r > 0 && m.startsWith(e) ? m.slice(r) : m;
                    if (S) {
                      let L = ze.exec(l);
                      n.push({ key: S, etag: L ? L[1] : "" });
                    }
                  }
                }
                let o = [], a = /<CommonPrefixes>([\s\S]*?)<\/CommonPrefixes>/g;
                for (; (i = a.exec(t)) !== null; ) {
                  let l = Ge.exec(i[1]);
                  if (l !== null) {
                    let g = X(l[1]), m = r > 0 && g.startsWith(e) ? g.slice(r) : g;
                    m && o.push(m);
                  }
                }
                let u = fe(t, "<IsTruncated>", "</IsTruncated>") === "true", f = fe(t, "<NextMarker>", "</NextMarker>"), c = f ? X(f) : "";
                return { contents: n, commonPrefixes: o, isTruncated: u, nextMarker: c };
              }
              function fe(t, e, n) {
                let r = t.indexOf(e);
                if (r === -1)
                  return null;
                let s = r + e.length, i = t.indexOf(n, s);
                return i === -1 ? null : t.slice(s, i);
              }
              function X(t) {
                return t.indexOf("&") === -1 ? t : t.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
              }
              var We = "prod";
              function W() {
                let t = typeof process < "u" ? process.env.PAGES_BLOB_STS_ENV : void 0;
                return t === "test" || t === "prod" ? t : We;
              }
              var Ye = 300;
              var Ve = 6e4;
              var Ze = 64;
              var Je = 500;
              var Qe = 3e3;
              var et = "https://blob-sts.edgeone.site/";
              var C = /* @__PURE__ */ new Map();
              var $ = class {
                authToken;
                projectId;
                cached = null;
                lastForcedRefreshAt = 0;
                inflight = null;
                inflightRefresh = null;
                constructor(e, n) {
                  this.authToken = e, this.projectId = n;
                }
                getCacheKey() {
                  return `${W()}\0${this.authToken}\0${this.projectId ?? ""}`;
                }
                writeCache(e, n, r) {
                  this.cached = n;
                  let s = C.get(e), i = r ?? (s == null ? void 0 : s.lastForcedRefreshAt) ?? this.lastForcedRefreshAt;
                  if (C.has(e))
                    C.delete(e);
                  else if (C.size >= Ze) {
                    let o = C.keys().next().value;
                    o !== void 0 && C.delete(o);
                  }
                  C.set(e, { credential: n, lastForcedRefreshAt: i });
                }
                async getCredential() {
                  let e = this.getCacheKey(), n = C.get(e);
                  return n && !this.isExpired(n.credential) ? (this.cached = n.credential, n.credential) : (this.inflight || (this.inflight = this.fetchCredential(false).then((r) => (this.writeCache(e, r), r)).finally(() => {
                    this.inflight = null;
                  })), this.inflight);
                }
                async refreshCredential() {
                  let e = this.getCacheKey(), n = C.get(e), r = Date.now(), s = Math.max(this.lastForcedRefreshAt, (n == null ? void 0 : n.lastForcedRefreshAt) ?? 0);
                  return n && !this.isExpired(n.credential) && r - s < Ve ? (this.cached = n.credential, n.credential) : (this.inflightRefresh || (this.lastForcedRefreshAt = r, n && (n.lastForcedRefreshAt = r), this.inflightRefresh = this.fetchCredential(true).then((i) => (this.writeCache(e, i, r), i)).finally(() => {
                    this.inflightRefresh = null;
                  })), this.inflightRefresh);
                }
                clearCache() {
                  this.cached = null, C.delete(this.getCacheKey());
                }
                isExpired(e) {
                  let n = Math.floor(Date.now() / 1e3);
                  return e.expiredTime - n < Ye;
                }
                async fetchCredential(e = false) {
                  let s = JSON.stringify(this.projectId ? { ProjectId: this.projectId } : {}), i = { "Content-Type": "application/json", Authorization: `Bearer ${this.authToken}`, "X-Env": W() };
                  e && (i["X-SKIP-CACHE"] = "true");
                  for (let o = 1; o <= 3; o++) {
                    let a = new AbortController(), d = setTimeout(() => a.abort(), 1e4), u;
                    try {
                      u = await fetch(et, { method: "POST", headers: i, body: s, signal: a.signal });
                    } catch (l) {
                      if (o < 3) {
                        await N(500 * o);
                        continue;
                      }
                      throw new p(`failed to obtain STS credential: ${l.message || "timeout"}`);
                    } finally {
                      clearTimeout(d);
                    }
                    if (u.status === 413)
                      throw await Y(u), new p("storage quota exceeded");
                    if (u.status === 429) {
                      let l = u.headers.get("X-RateLimit-Reset");
                      if (await Y(u), o < 3) {
                        await N(tt(l, 500 * o));
                        continue;
                      }
                      throw new p("rate limited, please retry later");
                    }
                    if (!u.ok) {
                      if (u.status >= 500 && o < 3) {
                        await Y(u), await N(500 * o);
                        continue;
                      }
                      let l = await u.text().catch(() => "unknown error");
                      throw new p(`failed to obtain STS credential: ${u.status} ${l}`);
                    }
                    let f = await u.json(), c = f.data && typeof f.data == "object" ? f.data : f;
                    if (c.tmpSecretId && c.tmpSecretKey && c.sessionToken && c.expiredTime) {
                      let l = c.cosMainland, g = c.cosOverseas, m = u.headers.get("X-Edge-Region") || void 0;
                      return { tmpSecretId: c.tmpSecretId, tmpSecretKey: c.tmpSecretKey, sessionToken: c.sessionToken, expiredTime: c.expiredTime, appId: c.appId || void 0, zoneId: c.zoneId || void 0, projectId: c.projectId || void 0, resourcePrefix: c.resourcePrefix || void 0, cosMainland: l || void 0, cosOverseas: g || void 0, edgeRegion: m, defaultCacheControl: typeof c.defaultCacheControl == "string" && c.defaultCacheControl ? c.defaultCacheControl : void 0, cachedDomain: he(c.cachedDomain), uncachedDomain: he(c.uncachedDomain), writeAllowed: typeof c.writeAllowed == "boolean" ? c.writeAllowed : void 0, writeDeniedReason: typeof c.writeDeniedReason == "string" && c.writeDeniedReason ? c.writeDeniedReason : void 0, overMetrics: Array.isArray(c.overMetrics) ? c.overMetrics.filter((S) => typeof S == "string") : void 0 };
                    }
                    if (c.code !== void 0 && c.code !== 0) {
                      let l = c.msg || c.message || "unknown error";
                      throw new p(`credential exchange failed (code=${c.code}): ${l}`);
                    }
                    if (f.code !== void 0 && f.code !== 0) {
                      let l = f.msg || f.message || "unknown error";
                      throw new p(`credential exchange failed (code=${f.code}): ${l}`);
                    }
                    if (o < 3) {
                      await N(500 * o);
                      continue;
                    }
                    throw new p("invalid STS credential response");
                  }
                  throw new p("invalid STS credential response");
                }
              };
              function he(t) {
                if (typeof t != "string")
                  return;
                let e = t.trim().replace(/\/+$/, "");
                if (e)
                  return /^https?:\/\//i.test(e) ? e : `https://${e}`;
              }
              function tt(t, e) {
                if (!t)
                  return e;
                let n = Number(t);
                if (!Number.isFinite(n))
                  return e;
                let r = n * 1e3 - Date.now();
                return Math.min(Math.max(r, Je), Qe);
              }
              async function Y(t) {
                try {
                  t.body && typeof t.body.cancel == "function" && await t.body.cancel();
                } catch {
                }
              }
              function N(t) {
                return new Promise((e) => setTimeout(e, t));
              }
              var nt = "{{PAGES_BLOB_DEPLOY_CREDENTIAL}}";
              function me() {
                let t = {}, e = rt();
                if (e)
                  t.deployCredential = e;
                else {
                  let r = ye("PAGES_BLOB_DEPLOY_CREDENTIAL");
                  r && (t.deployCredential = r);
                }
                let n = ye("PAGES_PROJECT_ID");
                return n && (t.projectId = n), t;
              }
              function rt() {
                let t = nt;
                if (!(t.startsWith("{{") && t.endsWith("}}")))
                  return t || void 0;
              }
              function ye(t) {
                if (typeof process < "u" && process.env)
                  return process.env[t];
              }
              function st(t) {
                let e = typeof t == "string" ? t : t.name;
                Z(e);
                let n = pe(typeof t == "string" ? void 0 : t), r = new $(n.authToken, n.projectId), s = new _(r);
                return new k(s, e, n.consistency ?? "eventual");
              }
              async function it(t) {
                let e = pe(t), n = new $(e.authToken, e.projectId);
                return { stores: (await new _(n).listStores(e.consistency)).map((i) => ({ name: i })) };
              }
              function pe(t) {
                let e = me(), n = (t == null ? void 0 : t.token) || e.deployCredential, r = (t == null ? void 0 : t.projectId) || e.projectId;
                if ((t == null ? void 0 : t.token) || e.projectId) {
                  if (!r)
                    throw new R();
                  if (!n)
                    throw new A(["token"]);
                  return { authToken: n, projectId: r, consistency: t == null ? void 0 : t.consistency };
                }
                if ((t == null ? void 0 : t.projectId) && !n)
                  throw new A(["token"]);
                if (!e.deployCredential)
                  throw new A(["deployCredential"]);
                return { authToken: e.deployCredential, consistency: t == null ? void 0 : t.consistency };
              }
            }
          });
          var STORE_NAME = "inkstone-notebook";
          var LIMITS = {
            title: 200,
            contentBytes: 1024 * 1024,
            fileBytes: 5 * 1024 * 1024,
            folderName: 40
          };
          var encoder = new TextEncoder();
          function createBlobKv(getStore2) {
            const store = getStore2({
              name: STORE_NAME,
              consistency: "strong"
            });
            return {
              async getJSON(key) {
                const value = await store.get(key, {
                  type: "json"
                });
                return value === null || value === void 0 ? null : value;
              },
              async putJSON(key, value) {
                await store.setJSON(key, value);
              },
              async getBytes(key) {
                const value = await store.get(key, {
                  type: "arrayBuffer"
                });
                return value ? new Uint8Array(value) : null;
              },
              async putBytes(key, bytes) {
                const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
                await store.set(key, buffer);
              },
              async remove(key) {
                await store.delete(key);
              },
              async list(prefix) {
                const {
                  blobs
                } = await store.list({
                  prefix
                });
                return blobs.map((blob) => blob.key);
              }
            };
          }
          function createLocalKv(rootDir) {
            const resolve = (key) => path.join(rootDir, ...key.split("/").filter(Boolean));
            async function walk(dir, base) {
              let entries;
              try {
                entries = await fs.readdir(dir, {
                  withFileTypes: true
                });
              } catch (error) {
                if (error.code === "ENOENT")
                  return [];
                throw error;
              }
              const keys = [];
              for (const entry of entries) {
                const full = path.join(dir, entry.name);
                const key = base ? `${base}/${entry.name}` : entry.name;
                if (entry.isDirectory())
                  keys.push(...await walk(full, key));
                else
                  keys.push(key);
              }
              return keys;
            }
            return {
              async getJSON(key) {
                try {
                  return JSON.parse(await fs.readFile(resolve(key), "utf8"));
                } catch (error) {
                  if (error.code === "ENOENT")
                    return null;
                  throw error;
                }
              },
              async putJSON(key, value) {
                const file = resolve(key);
                await fs.mkdir(path.dirname(file), {
                  recursive: true
                });
                await fs.writeFile(file, JSON.stringify(value));
              },
              async getBytes(key) {
                try {
                  return new Uint8Array(await fs.readFile(resolve(key)));
                } catch (error) {
                  if (error.code === "ENOENT")
                    return null;
                  throw error;
                }
              },
              async putBytes(key, bytes) {
                const file = resolve(key);
                await fs.mkdir(path.dirname(file), {
                  recursive: true
                });
                await fs.writeFile(file, bytes);
              },
              async remove(key) {
                await fs.rm(resolve(key), {
                  force: true
                });
              },
              async list(prefix) {
                const normalized = prefix.replace(/\/+$/, "");
                const keys = await walk(path.join(rootDir, ...normalized.split("/").filter(Boolean)), normalized);
                return keys.filter((key) => key.startsWith(prefix));
              }
            };
          }
          var blobKvPromise = null;
          async function getKv(env2) {
            const localDir = env2 && env2.INKSTONE_LOCAL_DATA_DIR;
            if (localDir)
              return createLocalKv(localDir);
            if (!blobKvPromise) {
              blobKvPromise = Promise.resolve().then(() => __toESM(require_dist())).then(({
                getStore: getStore2
              }) => createBlobKv(getStore2));
            }
            return blobKvPromise;
          }
          var json = (data, status = 200) => new Response(JSON.stringify(data), {
            status,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store"
            }
          });
          var fail = (status, code, message) => json({
            error: {
              code,
              message
            }
          }, status);
          async function readJson(request) {
            const text = await request.text();
            if (!text)
              return {};
            try {
              const value = JSON.parse(text);
              return value && typeof value === "object" && !Array.isArray(value) ? value : {};
            } catch {
              return {};
            }
          }
          var newId = () => globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 20);
          var byteLength = (text) => encoder.encode(text).byteLength;
          function cleanTitle(value) {
            return typeof value === "string" ? value.replace(/[\r\n]+/g, " ").slice(0, LIMITS.title) : "";
          }
          function noteKey(id) {
            return `notes/${id}.json`;
          }
          function folderKey(id) {
            return `folders/${id}.json`;
          }
          var WELCOME_CONTENT = `# \u6B22\u8FCE\u4F7F\u7528 Inkstone

\u8FD9\u662F\u4E00\u4E2A\u8FD0\u884C\u5728 **EdgeOne Makers** \u4E0A\u7684 Markdown \u7B14\u8BB0\u672C\u3002\u6240\u6709\u5185\u5BB9\u90FD\u5B58\u653E\u5728 EdgeOne Blob \u5B58\u50A8\u91CC\uFF0C\u8F93\u5165\u65F6\u81EA\u52A8\u4FDD\u5B58\uFF0C\u4E0D\u9700\u8981\u624B\u52A8\u70B9\u300C\u4FDD\u5B58\u300D\u3002

> \u5199\u4E0B\u6765\u7684\u4E1C\u897F\uFF0C\u624D\u7B97\u771F\u6B63\u60F3\u8FC7\u3002

## \u53EF\u4EE5\u8BD5\u8BD5\u8FD9\u4E9B

- \u5728\u5DE6\u4FA7\u65B0\u5EFA\u7B14\u8BB0\u3001\u6536\u85CF\u6216\u7F6E\u9876
- \u9876\u90E8\u5207\u6362 **\u7F16\u8F91 / \u5206\u680F / \u9884\u89C8** \u4E09\u79CD\u89C6\u56FE
- \u76F4\u63A5\u7C98\u8D34\u56FE\u7247\uFF0C\u4F1A\u81EA\u52A8\u4E0A\u4F20\u5230 Blob \u5B58\u50A8\u5E76\u63D2\u5165\u6B63\u6587
- \u628A\u7B14\u8BB0\u62D6\u8FDB\u56DE\u6536\u7AD9\uFF0C\u4E4B\u540E\u8FD8\u80FD\u6062\u590D
- \u53F3\u4E0A\u89D2\u5207\u6362\u6D45\u8272 / \u6DF1\u8272\u4E3B\u9898

## Markdown \u901F\u89C8

| \u5199\u6CD5 | \u6548\u679C |
| --- | --- |
| \`**\u52A0\u7C97**\` | **\u52A0\u7C97** |
| \`*\u659C\u4F53*\` | *\u659C\u4F53* |
| \`\`\`\u4EE3\u7801\`\`\` | \`\u4EE3\u7801\` |

\`\`\`ts
// \u81EA\u52A8\u4FDD\u5B58\uFF1A\u505C\u6B62\u8F93\u5165\u7EA6 0.8 \u79D2\u540E\u5199\u5165\u5B58\u50A8
const save = debounce(() => api.updateNote(note), 800)
\`\`\`

- [x] \u521B\u5EFA\u7B2C\u4E00\u6761\u7B14\u8BB0
- [ ] \u5199\u4E0B\u4E00\u6BB5\u6B64\u523B\u7684\u60F3\u6CD5
- [ ] \u6309 Ctrl / Cmd + S \u7ACB\u5373\u4FDD\u5B58

---

\u5185\u5BB9\u59CB\u7EC8\u662F\u7EAF\u6587\u672C Markdown\uFF0C\u5BFC\u51FA\u540E\u53EF\u4EE5\u7528\u4EFB\u4F55\u7F16\u8F91\u5668\u6253\u5F00\u3002`;
          async function seedIfNeeded(kv) {
            const seeded = await kv.getJSON("meta/seed.json");
            if (seeded)
              return;
            const now = Date.now();
            const note = {
              id: newId(),
              title: "\u6B22\u8FCE\u4F7F\u7528 Inkstone",
              content: WELCOME_CONTENT,
              folderId: null,
              isPinned: true,
              isStarred: true,
              deletedAt: null,
              rev: 1,
              createdAt: now,
              updatedAt: now
            };
            await kv.putJSON(noteKey(note.id), note);
            await kv.putJSON("meta/seed.json", {
              seededAt: now
            });
          }
          async function listNotes(kv) {
            const keys = await kv.list("notes/");
            const items = await Promise.all(keys.map((key) => kv.getJSON(key)));
            return items.filter(Boolean);
          }
          async function listFolders(kv) {
            const keys = await kv.list("folders/");
            const items = await Promise.all(keys.map((key) => kv.getJSON(key)));
            return items.filter(Boolean).sort((a, b) => a.createdAt - b.createdAt);
          }
          async function createNote(kv, body) {
            const content = typeof body.content === "string" ? body.content : "";
            if (byteLength(content) > LIMITS.contentBytes)
              return {
                error: [413, "payload_too_large", "\u7B14\u8BB0\u5185\u5BB9\u8D85\u8FC7 1 MB \u9650\u5236"]
              };
            const now = Date.now();
            const note = {
              id: newId(),
              title: cleanTitle(body.title),
              content,
              folderId: typeof body.folderId === "string" ? body.folderId : null,
              isPinned: body.isPinned === true,
              isStarred: body.isStarred === true,
              deletedAt: null,
              rev: 1,
              createdAt: now,
              updatedAt: now
            };
            await kv.putJSON(noteKey(note.id), note);
            return {
              note
            };
          }
          async function updateNote(kv, id, body) {
            const existing = await kv.getJSON(noteKey(id));
            if (!existing)
              return {
                error: [404, "not_found", "\u7B14\u8BB0\u4E0D\u5B58\u5728"]
              };
            if (body.expectedRev !== void 0 && body.expectedRev !== existing.rev) {
              return {
                conflict: existing
              };
            }
            const nextContent = typeof body.content === "string" ? body.content : existing.content;
            if (byteLength(nextContent) > LIMITS.contentBytes) {
              return {
                error: [413, "payload_too_large", "\u7B14\u8BB0\u5185\u5BB9\u8D85\u8FC7 1 MB \u9650\u5236"]
              };
            }
            const next = {
              ...existing,
              title: body.title === void 0 ? existing.title : cleanTitle(body.title),
              content: nextContent,
              folderId: body.folderId === null ? null : typeof body.folderId === "string" ? body.folderId : existing.folderId,
              isPinned: typeof body.isPinned === "boolean" ? body.isPinned : existing.isPinned,
              isStarred: typeof body.isStarred === "boolean" ? body.isStarred : existing.isStarred,
              rev: existing.rev + 1,
              updatedAt: Date.now()
            };
            await kv.putJSON(noteKey(id), next);
            return {
              note: next
            };
          }
          async function onRequest(context2) {
            const {
              request,
              env: env2
            } = context2;
            try {
              const url2 = new URL(request.url);
              let pathname3 = url2.pathname.replace(/^\/api(?=\/|$)/, "") || "/";
              if (pathname3.length > 1 && pathname3.endsWith("/"))
                pathname3 = pathname3.slice(0, -1);
              const method = request.method.toUpperCase();
              const kv = await getKv(env2);
              if (method === "GET" && pathname3 === "/health") {
                return json({
                  ok: true,
                  storage: env2 && env2.INKSTONE_LOCAL_DATA_DIR ? "local-fs" : "edgeone-blob",
                  time: Date.now()
                });
              }
              if (method === "GET" && pathname3 === "/notes") {
                await seedIfNeeded(kv);
                return json({
                  notes: await listNotes(kv)
                });
              }
              if (method === "POST" && pathname3 === "/notes") {
                const result = await createNote(kv, await readJson(request));
                if (result.error)
                  return fail(...result.error);
                return json(result.note, 201);
              }
              let match = /^\/notes\/([A-Za-z0-9_-]+)$/.exec(pathname3);
              if (match) {
                const id = match[1];
                if (method === "GET") {
                  const note = await kv.getJSON(noteKey(id));
                  return note ? json(note) : fail(404, "not_found", "\u7B14\u8BB0\u4E0D\u5B58\u5728");
                }
                if (method === "PUT") {
                  const result = await updateNote(kv, id, await readJson(request));
                  if (result.error)
                    return fail(...result.error);
                  if (result.conflict)
                    return json({
                      error: {
                        code: "conflict",
                        message: "\u7B14\u8BB0\u5DF2\u5728\u522B\u5904\u66F4\u65B0"
                      },
                      note: result.conflict
                    }, 409);
                  return json(result.note);
                }
                if (method === "DELETE") {
                  const existing = await kv.getJSON(noteKey(id));
                  if (!existing)
                    return fail(404, "not_found", "\u7B14\u8BB0\u4E0D\u5B58\u5728");
                  if (url2.searchParams.get("permanent") === "1") {
                    await kv.remove(noteKey(id));
                    return json({
                      ok: true,
                      purged: true
                    });
                  }
                  const trashed = {
                    ...existing,
                    deletedAt: Date.now(),
                    rev: existing.rev + 1,
                    updatedAt: Date.now()
                  };
                  await kv.putJSON(noteKey(id), trashed);
                  return json(trashed);
                }
              }
              match = /^\/notes\/([A-Za-z0-9_-]+)\/restore$/.exec(pathname3);
              if (match && method === "POST") {
                const existing = await kv.getJSON(noteKey(match[1]));
                if (!existing)
                  return fail(404, "not_found", "\u7B14\u8BB0\u4E0D\u5B58\u5728");
                const restored = {
                  ...existing,
                  deletedAt: null,
                  rev: existing.rev + 1,
                  updatedAt: Date.now()
                };
                await kv.putJSON(noteKey(match[1]), restored);
                return json(restored);
              }
              if (method === "GET" && pathname3 === "/folders") {
                return json({
                  folders: await listFolders(kv)
                });
              }
              if (method === "POST" && pathname3 === "/folders") {
                const body = await readJson(request);
                const name = typeof body.name === "string" ? body.name.trim().slice(0, LIMITS.folderName) : "";
                if (!name)
                  return fail(400, "bad_request", "\u8BF7\u8F93\u5165\u6587\u4EF6\u5939\u540D\u79F0");
                const folders = await listFolders(kv);
                if (folders.some((folder2) => folder2.name.toLowerCase() === name.toLowerCase())) {
                  return fail(409, "duplicate", "\u5DF2\u5B58\u5728\u540C\u540D\u6587\u4EF6\u5939");
                }
                const folder = {
                  id: newId(),
                  name,
                  createdAt: Date.now()
                };
                await kv.putJSON(folderKey(folder.id), folder);
                return json(folder, 201);
              }
              match = /^\/folders\/([A-Za-z0-9_-]+)$/.exec(pathname3);
              if (match && method === "DELETE") {
                const id = match[1];
                const folder = await kv.getJSON(folderKey(id));
                if (!folder)
                  return fail(404, "not_found", "\u6587\u4EF6\u5939\u4E0D\u5B58\u5728");
                const notes = await listNotes(kv);
                const affected = notes.filter((note) => note.folderId === id);
                await Promise.all(affected.map((note) => kv.putJSON(noteKey(note.id), {
                  ...note,
                  folderId: null,
                  rev: note.rev + 1,
                  updatedAt: Date.now()
                })));
                await kv.remove(folderKey(id));
                return json({
                  ok: true
                });
              }
              if (method === "POST" && pathname3 === "/files") {
                let form;
                try {
                  form = await request.formData();
                } catch {
                  return fail(400, "bad_request", "\u8BF7\u4F7F\u7528 multipart/form-data \u4E0A\u4F20\u6587\u4EF6");
                }
                const file = form.get("file");
                if (!(file instanceof File))
                  return fail(400, "bad_request", "\u7F3A\u5C11\u6587\u4EF6\u5B57\u6BB5 file");
                if (file.size > LIMITS.fileBytes)
                  return fail(413, "payload_too_large", "\u9644\u4EF6\u4E0D\u80FD\u8D85\u8FC7 5 MB");
                const id = newId();
                const bytes = new Uint8Array(await file.arrayBuffer());
                const meta = {
                  id,
                  filename: String(file.name || "image").slice(0, 120),
                  mime: file.type || "application/octet-stream",
                  size: file.size,
                  createdAt: Date.now()
                };
                await kv.putBytes(`files/${id}`, bytes);
                await kv.putJSON(`file-meta/${id}.json`, meta);
                return json({
                  ...meta,
                  url: `/api/files/${id}`
                }, 201);
              }
              match = /^\/files\/([A-Za-z0-9_-]+)$/.exec(pathname3);
              if (match && method === "GET") {
                const id = match[1];
                const meta = await kv.getJSON(`file-meta/${id}.json`);
                const bytes = await kv.getBytes(`files/${id}`);
                if (!meta || !bytes)
                  return fail(404, "not_found", "\u9644\u4EF6\u4E0D\u5B58\u5728");
                return new Response(bytes, {
                  headers: {
                    "Content-Type": meta.mime,
                    "Content-Length": String(bytes.byteLength),
                    "Cache-Control": "public, max-age=31536000, immutable",
                    "X-Content-Type-Options": "nosniff"
                  }
                });
              }
              return fail(404, "not_found", "\u63A5\u53E3\u4E0D\u5B58\u5728");
            } catch (error) {
              console.error("[inkstone] API error:", error);
              return fail(500, "internal_error", error instanceof Error ? error.message : "\u670D\u52A1\u5668\u5185\u90E8\u9519\u8BEF");
            }
          }
          return {
            onRequest: typeof onRequest !== "undefined" ? onRequest : void 0,
            onRequestGet: typeof onRequestGet !== "undefined" ? onRequestGet : void 0,
            onRequestPost: typeof onRequestPost !== "undefined" ? onRequestPost : void 0,
            onRequestPut: typeof onRequestPut !== "undefined" ? onRequestPut : void 0,
            onRequestDelete: typeof onRequestDelete !== "undefined" ? onRequestDelete : void 0,
            onRequestPatch: typeof onRequestPatch !== "undefined" ? onRequestPatch : void 0,
            onRequestHead: typeof onRequestHead !== "undefined" ? onRequestHead : void 0,
            onRequestOptions: typeof onRequestOptions !== "undefined" ? onRequestOptions : void 0
          };
        })();
        try {
          const handler = (() => {
            const method = req.method;
            if (method === "GET" && mod_0.onRequestGet) {
              return mod_0.onRequestGet;
            } else if (method === "POST" && mod_0.onRequestPost) {
              return mod_0.onRequestPost;
            } else if (method === "PUT" && mod_0.onRequestPut) {
              return mod_0.onRequestPut;
            } else if (method === "DELETE" && mod_0.onRequestDelete) {
              return mod_0.onRequestDelete;
            } else if (method === "PATCH" && mod_0.onRequestPatch) {
              return mod_0.onRequestPatch;
            } else if (method === "HEAD" && mod_0.onRequestHead) {
              return mod_0.onRequestHead;
            } else if (method === "OPTIONS" && mod_0.onRequestOptions) {
              return mod_0.onRequestOptions;
            } else {
              return mod_0.onRequest;
            }
          })();
          if (handler) {
            response = await __edgeoneWithRestricted(req, () => handler(context));
            if (response && typeof response === "object" && response.websocket) {
              console.log("[WebSocket] WebSocket configuration detected for:", pathname2);
              const upgradeHeader = req.headers["upgrade"];
              if (upgradeHeader && upgradeHeader.toLowerCase() === "websocket") {
                console.log("[WebSocket] Executing WebSocket handshake...");
                try {
                  const { WebSocketServer } = __require("ws");
                  const wss = new WebSocketServer({ noServer: true });
                  wss.on("connection", (ws, request) => {
                    console.log("[WebSocket] Connection established");
                    if (response.websocket.onopen) {
                      try {
                        response.websocket.onopen(ws, request);
                      } catch (error) {
                        console.error("[WebSocket] Error in onopen:", error);
                      }
                    }
                    ws.on("message", (data, isBinary) => {
                      if (response.websocket.onmessage) {
                        try {
                          response.websocket.onmessage(ws, data, isBinary);
                        } catch (error) {
                          console.error("[WebSocket] Error in onmessage:", error);
                          ws.close(1011, "Internal error");
                        }
                      }
                    });
                    ws.on("close", (code, reason) => {
                      if (response.websocket.onclose) {
                        try {
                          response.websocket.onclose(ws, code, reason);
                        } catch (error) {
                          console.error("[WebSocket] Error in onclose:", error);
                        }
                      }
                    });
                    ws.on("error", (error) => {
                      if (response.websocket.onerror) {
                        try {
                          response.websocket.onerror(ws, error);
                        } catch (err) {
                          console.error("[WebSocket] Error in onerror:", err);
                        }
                      } else {
                        console.error("[WebSocket] Connection error:", error);
                      }
                    });
                  });
                  wss.handleUpgrade(req, req.socket, Buffer.alloc(0), (ws) => {
                    wss.emit("connection", ws, req);
                  });
                  console.log("[WebSocket] Handshake complete, connection established");
                  return;
                } catch (wsError) {
                  console.error("[WebSocket] Handshake error:", wsError);
                  response = new Response(JSON.stringify({
                    error: "WebSocket Handshake Failed",
                    message: wsError.message
                  }), {
                    status: 500,
                    headers: {
                      "Content-Type": "application/json"
                    }
                  });
                }
              } else {
                response = new Response("WebSocket endpoint. Use ws:// protocol to connect.", {
                  status: 426,
                  headers: {
                    "Content-Type": "text/plain",
                    "Upgrade": "websocket"
                  }
                });
              }
            }
          }
        } catch (handlerError) {
          console.log("Makers request path: " + fullPath + " |scfRequestId=" + (context.server ? context.server.requestId : "") + "|statusCode=502|");
          response = new Response(JSON.stringify({
            error: "Internal Server Error",
            message: handlerError.message
          }), {
            status: 502,
            headers: {
              "Content-Type": "application/json",
              // 'Functions-Request-Id': context.server ? context.server.requestId : '',
              "eo-pages-inner-scf-status": "502",
              "eo-pages-inner-status-intercept": "true"
            }
          });
        }
        const requestEndTime2 = Date.now();
        console.log("Makers request path: " + fullPath + " |scfRequestId=" + (context.server ? context.server.requestId : "") + "|statusCode=" + String((response == null ? void 0 : response.status) || 200) + "|");
        await handleResponse(res, response, getResponsePassHeaders(context, agentConversationId));
        return;
      }
    }
    if (!response) {
      response = new Response(JSON.stringify({
        error: "Not Found",
        message: "The requested path does not exist"
      }), {
        status: 404,
        headers: {
          "Content-Type": "application/json"
        }
      });
    }
    const requestEndTime = Date.now();
    if (!res.headers) {
      res.headers = {};
    }
    console.log(`Makers request path: ${fullPath} |scfRequestId=${scfRequestId}|statusCode=${(response == null ? void 0 : response.status) || 200}|`);
    await handleResponse(res, response, getResponsePassHeaders(context, agentConversationId));
  } catch (error) {
    console.error("server error", error);
    console.log("Makers request path: " + fullPath + " |scfRequestId=" + (req.headers["x-scf-request-id"] || "") + "|statusCode=502|");
    if (!req.headers["eo-pages-host"] || req.headers["eo-pages-host"] === "localhost:9000" || req.headers["eo-pages-host"] === "undefined" || req.headers["eo-pages-host"] === "null" || req.headers.host === "localhost:9000") {
      console.log(`Makers request info: ${JSON.stringify({
        host: req.headers.host,
        "user-agent": req.headers["user-agent"],
        "eo-pages-host": req.headers["eo-pages-host"],
        "eo-connecting-ip": req.headers["eo-connecting-ip"],
        "x-forwarded-for": req.headers["x-forwarded-for"],
        "x-real-ip": req.headers["x-real-ip"],
        "functions-request-id": req.headers["functions-request-id"],
        path: typeof pathname !== "undefined" ? pathname : void 0,
        url: req.url
      })}`);
    }
    res.writeHead(502, {
      "Content-Type": "application/json",
      "Functions-Request-Id": req.headers["x-scf-request-id"] || "",
      ...agentConversationId ? { [REQUEST_CONVERSATION_ID_HEADER]: agentConversationId } : {},
      "eo-pages-inner-scf-status": "502",
      "eo-pages-inner-status-intercept": "true"
    });
    res.end(JSON.stringify({
      error: "Internal Server Error",
      code: "FUNCTION_INVOCATION_FAILED",
      message: error.message,
      trace: error.stack
    }));
  }
});
server.headersTimeout = 0;
server.requestTimeout = 0;
server.listen(port, () => {
});
export {
  server
};
