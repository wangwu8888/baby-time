// Supabase REST 客户端 — 纯 XHR，无 CDN 依赖
// v115: 加入匿名登录（阶段2）。所有 REST 请求会先等 AUTH.ensure() 完成：
//   1. 已有会话 → 直接用缓存的 access_token（临期自动刷新）
//   2. 有 refresh_token → 刷新
//   3. 都没有 → 匿名注册（需要 Supabase 后台开启 Anonymous sign-ins）
// 登录失败时自动降级为旧模式（Bearer=anon key），保证在 RLS 开启前 App 永远可用。
var SUPABASE = {
  URL: 'https://dunadheorduiyxmfzlfu.supabase.co',
  KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImR1bmFkaGVvcmR1aXl4bWZ6bGZ1Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODE4OTQ0ODksImV4cCI6MjA5NzQ3MDQ4OX0.s8a5FLcmYmHv-1IaidLnu_5VRxJf6JEvsl8u20MpZcA',

  // ================= 匿名登录（阶段2） =================
  AUTH: {
    _tk: null, _rt: null, _exp: 0, _uid: null,
    _ready: false, _legacy: false, _flow: null, _waiters: [], _warned: false,
    // v128审计修复: refresh 单飞 + 网络抖动标识
    _refreshing: false, _refreshWaiters: [], _networkFail: false,

    _load: function() {
      try {
        var s = JSON.parse(localStorage.getItem('sb_auth') || 'null');
        if (s && s.rt) { this._tk = s.tk; this._rt = s.rt; this._exp = s.exp || 0; this._uid = s.uid || null; }
      } catch (e) {}
    },
    _save: function() {
      try { localStorage.setItem('sb_auth', JSON.stringify({ tk: this._tk, rt: this._rt, exp: this._exp, uid: this._uid })); } catch (e) {}
    },
    _clear: function() {
      this._tk = null; this._rt = null; this._exp = 0; this._uid = null;
      this._ready = false; this._flow = null; this._waiters = [];
      try { localStorage.removeItem('sb_auth'); } catch (e) {}
    },

    // ===== v127 邮箱账号 =====
    // hasSession(): 本地是否有可用的登录会话（供启动时判断是否要显示登录页）
    hasSession: function() {
      this._load();
      return !!(this._rt && this._uid);
    },

    // v128修复: 会话过期时回到登录页，并给出友好提示
    _kickToLogin: function() {
      try {
        if (typeof Account !== 'undefined' && Account.show) {
          Account.show('login');
          if (Account._err) Account._err('登录已过期，请用同一邮箱重新登录，记录不会丢失');
        }
      } catch (e) {}
    },

    // signIn(email, pwd, cb) — 邮箱密码登录，cb(err)
    signIn: function(email, pwd, cb) {
      var self = this;
      this._rawReq('POST', SUPABASE.URL + '/auth/v1/token?grant_type=password',
        JSON.stringify({ email: email, password: pwd }), function(status, data) {
          if (status === 200 && data && data.access_token && data.refresh_token) {
            self._tk = data.access_token; self._rt = data.refresh_token;
            self._exp = Date.now() + (data.expires_in ? data.expires_in * 1000 : 3600000);
            self._uid = (data.user && data.user.id) || self._uid;
            self._save();
            self._sessionExpired = false;
            cb(null, data.user && data.user.email ? data.user.email : email);
          } else {
            var msg = '邮箱或密码错误';
            try { if (data && data.msg) msg = data.msg; } catch (e) {}
            cb(msg);
          }
        });
    },

    // signUp(email, pwd, cb) — 注册。若后台开了邮箱确认，返回 NEED_CONFIRM
    signUp: function(email, pwd, cb) {
      var self = this;
      this._rawReq('POST', SUPABASE.URL + '/auth/v1/signup',
        JSON.stringify({ email: email, password: pwd }), function(status, data) {
          if (status === 200 && data && data.access_token && data.refresh_token) {
            self._tk = data.access_token; self._rt = data.refresh_token;
            self._exp = Date.now() + (data.expires_in ? data.expires_in * 1000 : 3600000);
            self._uid = (data.user && data.user.id) || self._uid;
            self._save();
            self._sessionExpired = false;
            cb(null, null); // 直接登录成功
          } else if (status === 200 && data && data.user && !data.access_token) {
            cb('NEED_CONFIRM'); // 需去邮箱点确认
          } else {
            var msg = '注册失败';
            try { if (data && data.msg) msg = data.msg; } catch (e) {}
            if (/already registered|already exists/i.test(msg)) msg = 'ALREADY_EXISTS';
            cb(msg);
          }
        });
    },

    // logout() — 退出登录：清会话（账号与云端数据保留，可重新登录恢复）
    logout: function() {
      this._clear();
      try { localStorage.removeItem('account_email'); } catch (e) {}
    },

    _headers: function() {
      return { 'apikey': SUPABASE.KEY, 'Authorization': 'Bearer ' + SUPABASE.KEY, 'Content-Type': 'application/json' };
    },

    _rawReq: function(method, url, body, cb) {
      var self = this;
      var x = new XMLHttpRequest();
      x.open(method, url, true);
      x.timeout = 8000;
      var h = this._headers();
      Object.keys(h).forEach(function(k) { x.setRequestHeader(k, h[k]); });
      x.onload = function() {
        var data = null;
        try { data = x.responseText ? JSON.parse(x.responseText) : null; } catch (e) {}
        cb(x.status, data);
      };
      x.onerror = function() { cb(0, null); };
      x.ontimeout = function() { cb(0, null); };
      x.send(body || null);
    },

    // ensure(cb) — cb(err)：err 为 null 表示身份就绪（token 可用）；
    // err 非空表示进入 legacy 模式（无法匿名登录，例如后台未开启 Anonymous sign-ins）。
    ensure: function(cb) {
      var self = this;
      if (this._ready) { cb(this._legacy ? 'legacy' : null); return; }
      if (this._flow) { this._waiters.push(cb); return; }
      this._flow = true; this._waiters = [cb];
      var finish = function(err) {
        var ws = self._waiters; self._waiters = []; self._flow = null;
        if (err === 'SESSION_EXPIRED') {
          // v128修复: 邮箱账号会话过期——不降级为匿名（匿名 uid 与邮箱 uid 不同，
          // 会导致 auth_links 反查落空 → 身份漂移 → 被当成全新账户）。
          // 保持未就绪，并踢回登录页，让用户用同一邮箱重新登录认领历史。
          self._ready = false; self._legacy = false;
          self._kickToLogin();
        } else if (err === 'network') {
          // v128审计: refresh 时网络抖动（status 0）不是凭证失效，也不是降级信号。
          // 保持未就绪、不匿名降级、不踢登录页——让下一次请求自然重试。
          self._ready = false; self._legacy = false;
        } else {
          self._ready = true; self._legacy = !!err;
          if (err && !self._warned) {
            self._warned = true;
            console.warn('[SUPABASE] 匿名登录不可用，已降级为旧模式：', err);
          }
        }
        for (var i = 0; i < ws.length; i++) { try { ws[i](err || null); } catch (e) {} }
      };

      this._load();
      var self2 = this;

      function afterToken(status, data) {
        if (status === 200 && data && data.access_token && data.refresh_token) {
          self2._tk = data.access_token; self2._rt = data.refresh_token;
          self2._exp = Date.now() + (data.expires_in ? data.expires_in * 1000 : 3600000);
          self2._uid = (data.user && data.user.id) || self2._uid;
          self2._save();
          // 立刻把已有 user_id（老设备升级场景）挂到身份映射表，
          // 写完（无论成败）才放行后续请求，避免 join_room 跑在映射前
          self2.bindIdentity(function() { finish(null); });
        } else {
          finish('auth failed: ' + status + ' ' + JSON.stringify(data).slice(0, 120));
        }
      }

      if (this._rt) {
        // 有会话：token 还新鲜就直接用，否则刷新
        if (this._tk && this._exp - Date.now() > 60000) {
          this.bindIdentity(function() { finish(null); });
        } else {
          this.refresh(function(ok) {
            if (ok) finish(null);
            else if (self2._sessionExpired) finish('SESSION_EXPIRED');
            else if (self2._networkFail) finish('network');
            else self2._signup(afterToken);
          });
        }
      } else {
        // v128修复: 有邮箱账号但没有会话 → 要求重新登录，绝不匿名注册
        var isEmailAcct = false;
        try { isEmailAcct = !!localStorage.getItem('account_email'); } catch (e) {}
        if (isEmailAcct) finish('SESSION_EXPIRED');
        else this._signup(afterToken);
      }
    },

    _signup: function(cb) {
      // 匿名注册：POST /auth/v1/signup（不带 email/password 即为匿名）
      // 需要后台 Authentication → Providers → Anonymous sign-ins 开启
      this._rawReq('POST', SUPABASE.URL + '/auth/v1/signup',
        JSON.stringify({ data: { app: 'baby-time' } }), cb);
    },

    refresh: function(cb) {
      var self = this;
      // v128审计: refresh 单飞（single-flight）。
      // 多条并行请求同时收到 401 时，如果各自 refresh，Supabase 的 refresh_token
      // 轮换机制会让同一 token 只有第一次成功，其余失败甚至误判「会话过期」→ 被踢登录。
      // 这里把所有并发调用合并为一次真实刷新，结果广播给全部等待者。
      if (this._refreshing) { this._refreshWaiters.push(cb); return; }
      if (!this._rt) { cb(false); return; }
      this._refreshing = true;
      this._refreshWaiters = [cb];
      this._sessionExpired = false;
      this._networkFail = false;

      function finish(ok, netFail) {
        var ws = self._refreshWaiters;
        self._refreshWaiters = [];
        self._refreshing = false;
        self._networkFail = !!netFail;
        for (var i = 0; i < ws.length; i++) { try { ws[i](ok); } catch (e) {} }
      }

      var attempt = 0;
      function doRefresh() {
        self._rawReq('POST', SUPABASE.URL + '/auth/v1/token?grant_type=refresh_token',
          JSON.stringify({ refresh_token: self._rt }), function(status, data) {
            // 成功：轮换后的新 token 落库
            if (status === 200 && data && data.access_token) {
              self._tk = data.access_token; self._rt = data.refresh_token;
              self._exp = Date.now() + (data.expires_in ? data.expires_in * 1000 : 3600000);
              self._uid = (data.user && data.user.id) || self._uid;
              self._save();
              finish(true, false);
              return;
            }
            // v128审计: status 0 = 网络抖动/超时（不是凭证失效）。
            // 手机切信号、地铁隧道等场景每次 token 续期都可能遇到，绝不能因此登出。
            // 重试 2 次；仍失败只标记 _networkFail，保留 token 与本地身份。
            if (status === 0 && attempt < 2) {
              attempt++;
              setTimeout(function() { doRefresh(); }, 800);
              return;
            }
            if (status === 0) { finish(false, true); return; }

            // 明确的 4xx/其它：refresh_token 真失效
            var wasEmail = false;
            try { wasEmail = !!localStorage.getItem('account_email'); } catch (e) {}
            self._sessionExpired = wasEmail;
            self._tk = null; self._rt = null; self._exp = 0;
            try { localStorage.removeItem('sb_auth'); } catch (e) {}
            finish(false, false);
          });
      }
      doRefresh();
    },

    // ensureLocalUid(): 本地没有身份时生成一个（新设备首次登录场景）。
    // 返回的 uid 会被 link() 反查/写入，与账号绑定。
    ensureLocalUid: function() {
      var uid = null;
      try { uid = localStorage.getItem('user_id'); } catch (e) {}
      if (!uid) {
        uid = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
          var r = Math.random() * 16 | 0, v = c === 'x' ? r : (r & 0x3 | 0x8);
          return v.toString(16);
        });
        try { localStorage.setItem('user_id', uid); localStorage.setItem('sync_userId', uid); } catch (e) {}
      }
      return uid;
    },

    // bindIdentity(cb): 确保本地有 uid，并把它与当前账号绑定（反查优先），
    // 完成后 cb。登录后调用，保证跨设备认领回同一个身份。
    bindIdentity: function(cb) {
      var self = this;
      var uid = this.ensureLocalUid();
      this.link(uid, function(ok, bound) {
        if (typeof Sync !== 'undefined') Sync.userId = bound || uid;
        cb && cb(bound || uid);
      });
    },

    // 把客户端 user_id（localStorage 里的老身份）挂到 auth.uid() 上。
    // RLS 的 current_client_uid() 靠这张表认人。幂等，可反复调用。
    // v116 修复：必须用登录后的 access_token 做 Bearer（不能用 anon key，
    // 否则 RLS 策略 to authenticated 不放行，映射永远写不进去 → 加入失败）。
    // v117：POST 撞主键（409）时不再“当作成功放过去”，而是 PATCH 纠正成当前身份。
    // 这能自动修复「同一个匿名身份换了设备/清过数据后 user_id 变了」导致的
    // 映射错位——那种情况下所有写入都会被 RLS 判越权。
    link: function(clientUid, cb) {
      if (!this._uid || !this._tk) { cb && cb(false); return; }
      var self = this;
      var base = SUPABASE.URL + '/rest/v1/auth_links';

      function send(method, url, body, done, wantBody) {
        var x = new XMLHttpRequest();
        x.open(method, url, true);
        x.timeout = 8000;
        var h = { 'apikey': SUPABASE.KEY, 'Authorization': 'Bearer ' + self._tk, 'Content-Type': 'application/json', 'Prefer': 'return=representation' };
        Object.keys(h).forEach(function(k) { x.setRequestHeader(k, h[k]); });
        x.onload = function() {
          var data = null;
          try { data = x.responseText ? JSON.parse(x.responseText) : null; } catch (e) {}
          done(x.status, data);
        };
        x.onerror = function() { done(0, null); };
        x.ontimeout = function() { done(0, null); };
        try { x.send(body ? JSON.stringify(body) : null); } catch (e) { done(0, null); }
      }

      // v128修复: 反查优先 + 网络失败保护。
      // 关键：只有 GET 明确返回 200 且为空，才认定"没有映射"→写入本地身份。
      // 若 GET 因网络/权限失败（status 0/401/400），绝不能当作"没有映射"去 POST，
      // 否则会用本地随机 user_id 建新映射 → 身份漂移成全新账户。先重试，仍失败则放弃绑定。
      var tryGet = function(attempt) {
        send('GET', base + '?auth_id=eq.' + encodeURIComponent(self._uid) + '&select=user_id&limit=1', null, function(st, rows) {
          if ((st === 200 || st === 201) && rows && rows.length && rows[0].user_id) {
            // 服务端已有映射：以服务端为准，写回本地（认领历史身份）
            var bound = rows[0].user_id;
            try { localStorage.setItem('user_id', bound); localStorage.setItem('sync_userId', bound); } catch (e) {}
            if (typeof Sync !== 'undefined') Sync.userId = bound;
            cb && cb(true, bound);
            return;
          }
          if (st !== 200 && st !== 201) {
            // 网络/权限异常：重试一次，仍失败则不建新映射，避免身份漂移
            if (attempt < 2) { setTimeout(function() { tryGet(attempt + 1); }, 800); return; }
            cb && cb(false);
            return;
          }
          // 明确 200 且为空：确实没有映射 → 写入本地身份
          if (!clientUid) { cb && cb(false); return; }
          send('POST', base, { auth_id: self._uid, user_id: clientUid }, function(st2) {
            if (st2 === 200 || st2 === 201) { cb && cb(true, clientUid); return; }
            if (st2 === 409) {
              // 并发竞争：再反查一次，以服务端为准
              send('GET', base + '?auth_id=eq.' + encodeURIComponent(self._uid) + '&select=user_id&limit=1', null, function(st3, r3) {
                var bound2 = (r3 && r3.length && r3[0].user_id) || clientUid;
                try { localStorage.setItem('user_id', bound2); localStorage.setItem('sync_userId', bound2); } catch (e) {}
                cb && cb(st3 === 200, bound2);
              });
              return;
            }
            cb && cb(false);
          });
        });
      };
      tryGet(0);
    },

    token: function() { return this._legacy ? SUPABASE.KEY : this._tk; },
    isLegacy: function() { return this._legacy; }
  },

  _headers: function() {
    return {
      'apikey': this.KEY,
      'Authorization': 'Bearer ' + this.AUTH.token(),
      'Content-Type': 'application/json',
      'Prefer': 'return=representation'
    };
  },

  // 调用 PostgREST RPC（阶段2：create_room / join_room）
  rpc: function(name, args, cb) {
    var url = this.URL + '/rest/v1/rpc/' + name;
    this._req('POST', url, JSON.stringify(args || {}), function(data, err) { cb(data, err); }, 0, false, true);
  },

  // GET /rest/v1/table?query
  get: function(table, query, cb) {
    var url = this.URL + '/rest/v1/' + table + '?' + query;
    this._req('GET', url, null, cb, 0);
  },

  // POST /rest/v1/table
  post: function(table, body, cb) {
    var url = this.URL + '/rest/v1/' + table;
    this._req('POST', url, JSON.stringify(body), cb, 0);
  },

  // PATCH /rest/v1/table?query
  patch: function(table, query, body, cb) {
    var url = this.URL + '/rest/v1/' + table + '?' + query;
    this._req('PATCH', url, JSON.stringify(body), cb, 0);
  },

  // DELETE /rest/v1/table?query
  delete: function(table, query, cb) {
    var url = this.URL + '/rest/v1/' + table + '?' + query;
    this._req('DELETE', url, null, cb, 0);
  },

  // _req(method, url, body, cb, retry, authRetry, isRpc)
  // cb 统一为 cb(data, errMsg)。所有请求先过 AUTH.ensure 闸门。
  _req: function(method, url, body, cb, retry, authRetry, isRpc) {
    retry = retry || 0;
    var self = this;
    // v128审计: POST /messages 无幂等键，弱网自动重试会插入两条相同的消息/日记。
    // 只对这类写请求关闭自动重试——宁可明确失败让用户重发，也不要悄悄产生重复。
    var noAutoRetry = method === 'POST' && url.indexOf('/rest/v1/messages') > -1;
    this.AUTH.ensure(function(authErr) {
      if (authErr === 'SESSION_EXPIRED') { cb(null, 'auth'); return; }
      if (authErr === 'network') { cb(null, 'network'); return; }
      if (authErr && !self.AUTH.isLegacy()) { cb(null, 'auth'); return; }
      // legacy 模式：继续用 anon key 发请求（RLS 开启前 App 可用）
      var x = new XMLHttpRequest();
      x.open(method, url, true);
      var h = self._headers();
      Object.keys(h).forEach(function(k) { x.setRequestHeader(k, h[k]); });
      x.timeout = 8000;
      var done = false;
      x.onload = function() {
        if (done) return; done = true;
        var ok = method === 'DELETE' ? (x.status === 200 || x.status === 204) :
                 method === 'POST' ? (x.status === 201 || x.status === 200) :
                 (x.status === 200 || x.status === 204);
        // 401/403：token 过期或被拒 → 刷新后重试一次
        if (!ok && (x.status === 401 || x.status === 403) && !authRetry && self.AUTH._rt) {
          self.AUTH.refresh(function(good) {
            if (good) { self._req(method, url, body, cb, retry, true, isRpc); }
            else { cb(null, 'auth-expired ' + x.status); }
          });
          return;
        }
        if (ok) {
          var data = null;
          try { data = x.responseText ? JSON.parse(x.responseText) : null; } catch (e) { data = null; }
          cb(data, null);
        } else if (!noAutoRetry && retry < 2 && (x.status >= 500 || x.status === 429)) {
          // 只对服务端错误/限流重试；4xx（如密码错误、房间不存在）立即返回
          setTimeout(function() { self._req(method, url, body, cb, retry + 1, authRetry, isRpc); }, 1500);
        } else {
          var msg = null;
          try { msg = JSON.parse(x.responseText).message || null; } catch (e) {}
          cb(null, msg || ('http ' + x.status));
        }
      };
      x.onerror = function() {
        if (done) return; done = true;
        if (!noAutoRetry && retry < 2) { setTimeout(function() { self._req(method, url, body, cb, retry + 1, authRetry, isRpc); }, 1500); }
        else { cb(null, 'network'); }
      };
      x.ontimeout = function() {
        if (done) return; done = true;
        if (!noAutoRetry && retry < 2) { setTimeout(function() { self._req(method, url, body, cb, retry + 1, authRetry, isRpc); }, 1500); }
        else { cb(null, 'timeout'); }
      };
      x.send(body);
    });
  }
};
SUPABASE.AUTH._load();
