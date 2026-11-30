import assert from 'node:assert/strict';
import { randomBytes, randomInt } from 'node:crypto';
import { after, before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { importJWK, jwtVerify, type JWK } from 'jose';

import { buildApp } from '../src/app.js';
import { MemoryCache } from '../src/lib/cache.js';
import { config } from '../src/config.js';
import { pool } from '../src/db.js';
import type { BiliDeps } from '../src/deps.js';
import { ROW_QUOTA } from '../src/repos.js';
import { runMigrations } from '../src/scripts/migrate.js';

/**
 * 端到端跑通整条链：
 *   认领（start → verify）→ 过桥 authorize → 换 code 拿 JWT → 用 JWKS 验签
 *
 * B站的接口和外网抓取用桩替代，其余（DB、状态机、签名）都是真的。
 */

const RUN = randomBytes(4).toString('hex');
const SLUG = `testtoy${RUN}`;
const TOY_ID = String(randomInt(1_000_000_000_000, 9_000_000_000_000));
const AUTHOR_OPENID = `author_${RUN}_openid`;
const PLAYER_OPENID = `player_${RUN}_openid`;

let app: FastifyInstance;
/** 进程内假缓存：真缓存的行为一样（含 TTL 和删键），只是不依赖 Redis */
const testCache = new MemoryCache();
let nonce = '';
let clientId = '';

const stubBili: BiliDeps = {
  async fetchToyDetail(slug) {
    if (slug !== SLUG) return null;
    return {
      toyId: TOY_ID,
      slug,
      title: '测试 toy',
      iconUrl: null,
      version: 1,
      authorMid: '12345',
      authorName: '测试作者',
      authorFace: null,
    };
  },
  async fetchToySource(slug) {
    return {
      shellUrl: `https://www.bilibili.com/toy/${slug}/index.html`,
      contentUrl: `https://www.bilibilitoy.com/toy/${slug}/${TOY_ID}-v1/index.html`,
      // nonce 在 start 阶段才生成，所以这里在调用时读取
      html: `<html><head><meta name="xmeta-verify" content="${nonce}"></head><body>toy</body></html>`,
    };
  },
};

async function post(url: string, body: unknown): Promise<{ status: number; json: any }> {
  const res = await app.inject({
    method: 'POST',
    url,
    payload: body as object,
    headers: { 'content-type': 'application/json' },
  });
  return { status: res.statusCode, json: JSON.parse(res.body) };
}

/**
 * 换一个来源 IP 发请求。
 *
 * 过桥接口按 IP 限流 30 次/分钟，而整套用例默认都从 127.0.0.1 出来 ——
 * 老用例正好用满那个额度，新用例再挤进来就会把别人挤成 429（表现为 token
 * 拿不到、后面的请求 401）。新增用例换一个 IP，不动老用例的预算。
 */
async function postFrom(ip: string, url: string, body: unknown): Promise<{ status: number; json: any }> {
  const res = await app.inject({
    method: 'POST',
    url,
    payload: body as object,
    headers: { 'content-type': 'application/json' },
    remoteAddress: ip,
  });
  return { status: res.statusCode, json: JSON.parse(res.body) };
}

before(async () => {
  await runMigrations();
  app = await buildApp({ bili: stubBili, cache: testCache });
  await app.ready();
});

after(async () => {
  // 联机数据那几个用例会临时造人（stranger_/friend_/quota_/nosy_…），
  // 它们的 openid 都带这一轮的 RUN —— 一并清掉，别留垃圾用户污染统计。
  const suffix = `%_${RUN}_openid`;
  // 先清引用再删主体：auth_code 指向 toy_client，不清掉删不动 toy
  await pool.query(`delete from auth_code where client_id = $1`, [clientId]);
  await pool.query(`delete from toy where toy_id = $1`, [TOY_ID]);
  await pool.query(`delete from app_user where home_toy_id = $1 and toy_open_id like $2`, [
    config.MY_TOY_ID,
    suffix,
  ]);

  await app.close();
  await pool.end();
});

test('认领第一步：下发一次性 nonce', async () => {
  const { status, json } = await post('/api/claim/start', {
    slug: SLUG,
    toyOpenId: AUTHOR_OPENID,
    nickname: '测试作者',
  });

  assert.equal(status, 200);
  assert.equal(json.state, 'pending');
  assert.equal(json.toyId, TOY_ID);
  assert.ok(json.nonce, '应该下发 nonce');
  assert.match(json.nonce, /^[A-Za-z0-9]+$/, 'nonce 必须是 HTML 安全的字符集');
  nonce = json.nonce;
});

test('中途退出再进来，验证码不变', async () => {
  // 重新发布一次 toy 要十几分钟，用户中途退出是常态。
  // 如果这里换了 nonce，他已经发布出去的那个就作废了，
  // 之后验证只会得到一个莫名其妙的「源码里没找到验证码」。
  const { status, json } = await post('/api/claim/start', {
    slug: SLUG,
    toyOpenId: AUTHOR_OPENID,
    nickname: '测试作者',
  });

  assert.equal(status, 200);
  assert.equal(json.state, 'pending');
  assert.equal(json.reused, true, '应该标明是沿用上次的验证码');
  assert.equal(json.nonce, nonce, '同一个用户 + 同一个 toy 必须拿到同一个验证码');
});

test('认领第二步：源码里搜到 nonce 才放行', async () => {
  const { status, json } = await post('/api/claim/verify', {
    slug: SLUG,
    toyOpenId: AUTHOR_OPENID,
  });

  assert.equal(status, 200);
  assert.equal(json.state, 'verified');
  assert.ok(json.clientId, '应该下发 client_id');
  clientId = json.clientId;
});

test('已认领的 toy 不再接受第二个认领人', async () => {
  const { status, json } = await post('/api/claim/start', {
    slug: SLUG,
    toyOpenId: PLAYER_OPENID,
  });

  assert.equal(status, 409);
  assert.equal(json.error.code, 'toy_already_claimed');
});

test('原作者可以查询自己认领了哪些 toy', async () => {
  const { status, json } = await post('/api/toy/mine', { toyOpenId: AUTHOR_OPENID });

  assert.equal(status, 200);
  assert.equal(json.toys.length, 1);
  assert.equal(json.toys[0].slug, SLUG);
  assert.equal(json.toys[0].clientId, clientId);
});

test('过桥：玩家的 toyOpenId 换到一次性 code', async () => {
  const { status, json } = await post('/api/bridge/authorize', {
    cid: clientId,
    fromToyId: TOY_ID,
    toyOpenId: PLAYER_OPENID,
    nickname: '玩家',
  });

  assert.equal(status, 200);
  assert.ok(json.code);
  // 回跳目标必须由服务端给出，不能被调用方指定
  assert.equal(json.returnSlug, SLUG);
});

test('client_id 对不上的兑换失败，而且 code 会被烧掉', async () => {
  const { json: auth } = await post('/api/bridge/authorize', {
    cid: clientId,
    fromToyId: TOY_ID,
    toyOpenId: PLAYER_OPENID,
  });

  const { status, json } = await post('/api/oauth/token', {
    grant_type: 'authorization_code',
    code: auth.code,
    client_id: 'xmeta_someone_else',
  });

  assert.equal(status, 400);
  assert.equal(json.error.code, 'invalid_code');

  // code 取走即作废，再用对的 client_id 也不行
  const retry = await post('/api/oauth/token', {
    grant_type: 'authorization_code',
    code: auth.code,
    client_id: clientId,
  });
  assert.equal(retry.json.error.code, 'code_used');
});

test('过桥资料：自己填的昵称/头像能预填，也能随 JWT 一起带回', async () => {
  const openid = `prof_${RUN}_openid`;
  const nick = '玩家甲乙丙';

  const auth = await postFrom('10.9.0.1', '/api/bridge/authorize', {
    cid: clientId,
    fromToyId: TOY_ID,
    toyOpenId: openid,
    nickname: nick,
    // 相对协议地址：服务端要把它升成 https
    avatar: '//i0.hdslb.com/bfs/face/x.png',
  });
  assert.equal(auth.status, 200);

  const saved = await postFrom('10.9.0.1', '/api/bridge/profile', {
    cid: clientId,
    fromToyId: TOY_ID,
    toyOpenId: openid,
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.nickname, nick, '预填要能拿回用户自己填的值');
  assert.equal(saved.json.avatar, 'https://i0.hdslb.com/bfs/face/x.png', '相对协议地址要升级成 https');

  const tok = await postFrom('10.9.0.1', '/api/oauth/token', {
    grant_type: 'authorization_code',
    code: auth.json.code,
    client_id: clientId,
  });
  assert.equal(tok.status, 200);
  assert.equal(tok.json.nickname, nick, '换 JWT 时要把资料带回来');
  assert.equal(tok.json.avatar, 'https://i0.hdslb.com/bfs/face/x.png');
});

test('过桥资料：不传就保留，传 null 才清空', async () => {
  const openid = `prof2_${RUN}_openid`;
  const base = { cid: clientId, fromToyId: TOY_ID, toyOpenId: openid };
  const get = () => post('/api/bridge/profile', base);

  // 第一次：都填上
  await postFrom('10.9.0.1', '/api/bridge/authorize', {
    ...base,
    nickname: '甲',
    avatar: 'https://i0.hdslb.com/bfs/face/a.png',
  });

  // 只传昵称 → 头像保留
  await postFrom('10.9.0.1', '/api/bridge/authorize', { ...base, nickname: '乙' });
  let p = await get();
  assert.equal(p.json.nickname, '乙');
  assert.equal(p.json.avatar, 'https://i0.hdslb.com/bfs/face/a.png', '没传的字段要保留');

  // 昵称传 null → 清空；头像仍然保留
  await postFrom('10.9.0.1', '/api/bridge/authorize', { ...base, nickname: null });
  p = await get();
  assert.equal(p.json.nickname, null, 'null 是明确清空');
  assert.equal(p.json.avatar, 'https://i0.hdslb.com/bfs/face/a.png');

  // 空串也等于清空
  await postFrom('10.9.0.1', '/api/bridge/authorize', { ...base, avatar: '' });
  p = await get();
  assert.equal(p.json.avatar, 'https://p0.hdslb.com/bfs/face/member/noface.jpg', '空串落默认头像');
});

test('过桥资料：没填过的人预填返回两个 null，不报错也不建用户', async () => {
  const openid = `nobody_${RUN}_openid`;
  const res = await postFrom('10.9.0.1', '/api/bridge/profile', {
    cid: clientId,
    fromToyId: TOY_ID,
    toyOpenId: openid,
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.nickname, null);
  assert.equal(res.json.avatar, null);

  // 预填不该把人“造”出来
  const row = await pool.query(`select id from app_user where toy_open_id = $1`, [openid]);
  assert.equal(row.rowCount, 0, '预填只读，不能建用户');
});

test('过桥资料：预填接口也要核对 cid 和来源', async () => {
  const openid = `src_${RUN}_openid`;

  const wrongSource = await postFrom('10.9.0.1', '/api/bridge/profile', {
    cid: clientId,
    fromToyId: '1',
    toyOpenId: openid,
  });
  assert.equal(wrongSource.status, 403);
  assert.equal(wrongSource.json.error.code, 'source_toy_mismatch');

  const badCid = await postFrom('10.9.0.1', '/api/bridge/profile', {
    cid: 'xmeta_not_a_client',
    fromToyId: TOY_ID,
    toyOpenId: openid,
  });
  assert.equal(badCid.status, 404);
});

test('过桥资料：昵称的长度和字符会被挡', async () => {
  const base = { cid: clientId, fromToyId: TOY_ID, toyOpenId: `bad_${RUN}_openid` };
  const cases: Record<string, unknown>[] = [
    { nickname: 'x'.repeat(33) }, // 超过 32 个字符
    { nickname: 'a\u0000b' },      // 控制字符
    { nickname: '<script>' },     // 尖括号
  ];
  for (const c of cases) {
    const res = await postFrom('10.9.0.1', '/api/bridge/authorize', { ...base, ...c });
    assert.equal(res.status, 400, `应该被拒：${JSON.stringify(c)}`);
  }
});

test('过桥资料：头像只保留 B站 图床，其它地址回落成默认图', async () => {
  const DEF = 'https://p0.hdslb.com/bfs/face/member/noface.jpg';
  const base = { cid: clientId, fromToyId: TOY_ID, toyOpenId: `av_${RUN}_openid` };

  for (const avatar of [
    'https://evil.example/x.png',
    'ftp://x/y.png',
    'data:image/png;base64,xxx',
    'javascript:alert(1)',
    'not a url',
  ]) {
    const r = await postFrom('10.9.0.3', '/api/bridge/authorize', { ...base, avatar });
    assert.equal(r.status, 200, `${avatar} 不该被拒`);
    const p = await postFrom('10.9.0.3', '/api/bridge/profile', base);
    assert.equal(p.json.avatar, DEF, `${avatar} 应该回落成默认头像`);
  }

  // B站 自己的图床照常保留；http / 相对协议会升成 https
  for (const avatar of ['https://i0.hdslb.com/bfs/face/x.png', 'http://i0.hdslb.com/bfs/face/y.png']) {
    await postFrom('10.9.0.3', '/api/bridge/authorize', { ...base, avatar });
    const p = await postFrom('10.9.0.3', '/api/bridge/profile', base);
    assert.ok(
      p.json.avatar.startsWith('https://i0.hdslb.com/bfs/face/'),
      `${avatar} 应该保留，实际 ${p.json.avatar}`,
    );
  }
});

test('个人中心：能改自己的展示资料，头像同样收敛到 B站 图床', async () => {
  const openid = `meprof_${RUN}_openid`;
  const ip = '10.9.0.4';

  // 先让这个人存在
  await postFrom(ip, '/api/bridge/authorize', {
    cid: clientId,
    fromToyId: TOY_ID,
    toyOpenId: openid,
  });

  const saved = await postFrom(ip, '/api/me/profile', {
    toyOpenId: openid,
    nickname: '作者甲',
    avatar: 'https://evil.example/x.png',
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.nickname, '作者甲');
  assert.equal(saved.json.avatar, 'https://p0.hdslb.com/bfs/face/member/noface.jpg');

  // 只改昵称，头像不动
  const again = await postFrom(ip, '/api/me/profile', { toyOpenId: openid, nickname: '作者乙' });
  assert.equal(again.json.nickname, '作者乙');
  assert.equal(again.json.avatar, 'https://p0.hdslb.com/bfs/face/member/noface.jpg');
});

test('申请 JWT 时会把昵称/头像刷进缓存', async () => {
  const openid = `pcache_${RUN}_openid`;
  const ip = '10.9.0.5';
  const nick = '缓存甲';
  const avatar = 'https://i0.hdslb.com/bfs/face/p.png';

  const auth = await postFrom(ip, '/api/bridge/authorize', {
    cid: clientId,
    fromToyId: TOY_ID,
    toyOpenId: openid,
    nickname: nick,
    avatar,
  });
  const tok = await postFrom(ip, '/api/oauth/token', {
    grant_type: 'authorization_code',
    code: auth.json.code,
    client_id: clientId,
  });
  assert.equal(tok.status, 200);

  const uid = uidOf(tok.json.access_token);
  assert.deepEqual(
    await testCache.get(`kv:profile:${TOY_ID}:${uid}`),
    { uid, nickname: nick, avatar },
    '换 JWT 之后缓存里应该已经是新资料',
  );
});

test('个人中心改资料会刷新他已经用过的 toy 的缓存', async () => {
  const openid = `pcache2_${RUN}_openid`;
  const ip = '10.9.0.6';

  // 先换一次 token，产生 identity_usage（缓存刷新的前提）
  const auth = await postFrom(ip, '/api/bridge/authorize', {
    cid: clientId,
    fromToyId: TOY_ID,
    toyOpenId: openid,
  });
  const tok = await postFrom(ip, '/api/oauth/token', {
    grant_type: 'authorization_code',
    code: auth.json.code,
    client_id: clientId,
  });
  const uid = uidOf(tok.json.access_token);

  await postFrom(ip, '/api/me/profile', { toyOpenId: openid, nickname: '缓存乙', avatar: '' });

  const cached = await testCache.get<{ nickname: string; avatar: string }>(
    `kv:profile:${TOY_ID}:${uid}`,
  );
  assert.equal(cached?.nickname, '缓存乙');
  assert.equal(cached?.avatar, 'https://p0.hdslb.com/bfs/face/member/noface.jpg');
});

test('认领：不再接收昵称/头像', async () => {
  const openid = `claimprof_${RUN}_openid`;
  // 认领的是本测试自己的 toy（已经认领过），会 409；
  // 但 upsertUser 在这之前就跑完了，正好用来验证字段有没有落库。
  const res = await postFrom('10.9.0.1', '/api/claim/start', {
    slug: SLUG,
    toyOpenId: openid,
    nickname: '不该落库',
    avatar: 'https://x.example/y.png',
  });
  assert.ok(res.status === 409 || res.status === 200, `实际 ${res.status}`);

  const row = await pool.query<{ nickname: string | null; avatar: string | null }>(
    `select nickname, avatar from app_user where toy_open_id = $1`,
    [openid],
  );
  assert.equal(row.rowCount, 1, '用户应该已经建出来了');
  assert.equal(row.rows[0]!.nickname, null, '认领不再写昵称');
  assert.equal(row.rows[0]!.avatar, 'https://p0.hdslb.com/bfs/face/member/noface.jpg',
    '认领不写平台头像，落默认图');
});

test('过桥：拿不到来源 toy_id 时放行（App 内偶发不拼 from_spmid）', async () => {
  const openid = `nosrc_${RUN}_openid`;
  const ip = '10.9.0.7';

  const auth = await postFrom(ip, '/api/bridge/authorize', {
    cid: clientId,
    toyOpenId: openid,
  });
  assert.equal(auth.status, 200, '没有来源应该放行');
  assert.ok(auth.json.code);

  const saved = await postFrom(ip, '/api/bridge/profile', {
    cid: clientId,
    toyOpenId: openid,
  });
  assert.equal(saved.status, 200, '预填接口同样放行');

  // 有来源但对不上，照样拒
  const bad = await postFrom(ip, '/api/bridge/authorize', {
    cid: clientId,
    fromToyId: '1',
    toyOpenId: openid,
  });
  assert.equal(bad.status, 403);
  assert.equal(bad.json.error.code, 'source_toy_mismatch');
});

test('换 JWT：签名与 claims 都正确', async () => {

  const { json: auth } = await post('/api/bridge/authorize', {
    cid: clientId,
    fromToyId: TOY_ID,
    toyOpenId: PLAYER_OPENID,
  });

  const { status, json } = await post('/api/oauth/token', {
    grant_type: 'authorization_code',
    code: auth.code,
    client_id: clientId,
  });

  assert.equal(status, 200);
  assert.equal(json.token_type, 'Bearer');
  assert.ok('nickname' in json, '响应里带昵称字段');
  assert.ok('avatar' in json, '响应里带头像字段');
  assert.equal(json.audience, TOY_ID);

  // 用发布的 JWKS 验签
  const jwksRes = await app.inject({ method: 'GET', url: '/.well-known/jwks.json' });
  const { keys } = JSON.parse(jwksRes.body) as { keys: JWK[] };
  assert.ok(keys.length >= 1);

  const key = await importJWK(keys[0]!, 'ES256');
  const { payload, protectedHeader } = await jwtVerify(json.access_token, key, {
    issuer: config.PUBLIC_BASE_URL,
    audience: TOY_ID,
  });

  assert.equal(protectedHeader.alg, 'ES256');
  assert.equal(protectedHeader.kid, keys[0]!.kid);
  assert.ok(payload.sub, 'sub 应该是 uid');
  assert.ok(payload.jti);
  assert.equal(payload.aud, TOY_ID);

  // aud 绑定：拿同一个 token 去验另一个 toy 的 audience 必须失败
  await assert.rejects(
    jwtVerify(json.access_token, key, { audience: '999999999999' }),
    'token 不能被用于 aud 之外的 toy',
  );
});

test('授权码是一次性的', async () => {
  const { json: auth } = await post('/api/bridge/authorize', {
    cid: clientId,
    fromToyId: TOY_ID,
    toyOpenId: PLAYER_OPENID,
  });

  const first = await post('/api/oauth/token', {
    grant_type: 'authorization_code',
    code: auth.code,
    client_id: clientId,
  });
  assert.equal(first.status, 200);

  const second = await post('/api/oauth/token', {
    grant_type: 'authorization_code',
    code: auth.code,
    client_id: clientId,
  });
  assert.equal(second.status, 409);
  assert.equal(second.json.error.code, 'code_used');
});
/** 走一遍过桥，拿一枚 access token */
async function bridgeOnce(ttlHours?: number): Promise<{ accessToken: string; expiresIn: number }> {
  const { json: auth } = await post('/api/bridge/authorize', {
    cid: clientId,
    fromToyId: TOY_ID,
    toyOpenId: PLAYER_OPENID,
    ...(ttlHours ? { ttl: ttlHours } : {}),
  });
  const { json } = await post('/api/oauth/token', {
    grant_type: 'authorization_code',
    code: auth.code,
    client_id: clientId,
  });
  return { accessToken: json.access_token, expiresIn: json.expires_in };
}

test('用户选的授权时长会体现在 token 的有效期上', async () => {
  assert.equal((await bridgeOnce(3)).expiresIn, 3 * 3600);
  assert.equal((await bridgeOnce(12)).expiresIn, 12 * 3600);
  assert.equal((await bridgeOnce(24)).expiresIn, 24 * 3600);
});

test('用户没选时用默认的 6 小时', async () => {
  assert.equal((await bridgeOnce()).expiresIn, 6 * 3600);
});

test('不在档位里的时长会被服务端拒绝', async () => {
  const { status, json } = await post('/api/bridge/authorize', {
    cid: clientId,
    fromToyId: TOY_ID,
    toyOpenId: PLAYER_OPENID,
    ttl: 5,
  });
  assert.equal(status, 400);
  assert.equal(json.error.code, 'invalid_param');
});

test('被篡改的 token 在 introspect 里一律无效', async () => {
  const { accessToken } = await bridgeOnce();
  const tampered = accessToken.slice(0, -4) + 'AAAA';
  const { json } = await post('/api/oauth/introspect', { token: tampered });
  assert.equal(json.active, false);
});

test('拿别的字符串也能安全地问，不会报错', async () => {
  const { status, json } = await post('/api/oauth/introspect', { token: 'not-a-jwt' });
  assert.equal(status, 200);
  assert.equal(json.active, false);
});


test('个人中心：一次请求拿全身份、使用记录', async () => {
  const { status, json } = await post('/api/me', { toyOpenId: PLAYER_OPENID });

  assert.equal(status, 200);
  assert.ok(json.user, '玩家已经有身份了');
  assert.ok(json.user.uid, '要有 uid');
  assert.ok(json.usage.length >= 1, '应该有用过这个 toy 的记录');

  const row = json.usage.find((u: any) => u.slug === SLUG);
  assert.ok(row, '使用记录里应该有这个 toy');
  assert.ok(row.clientId, '要带上 clientId');
  assert.ok(row.lastUsedAt, '要有最近使用时间');
  assert.ok(row.uses >= 1);
});

test('个人中心：作者视角能看到自己认领的 toy', async () => {
  const { json } = await post('/api/me', { toyOpenId: AUTHOR_OPENID });

  assert.equal(json.ownedToys.length, 1);
  assert.equal(json.ownedToys[0].slug, SLUG);
  assert.equal(json.ownedToys[0].clientId, clientId);
  assert.equal(json.ownedToys[0].state, 'verified');
});

test('个人中心：没见过的身份返回空壳而不是报错', async () => {
  const { status, json } = await post('/api/me', { toyOpenId: 'toid_never_seen_zzz9' });

  assert.equal(status, 200);
  assert.equal(json.user, null);
  assert.deepEqual(json.ownedToys, []);
  assert.deepEqual(json.usage, []);
});

test('未认领的 toy 不能过桥', async () => {
  const { status, json } = await post('/api/bridge/authorize', {
    cid: 'xmeta_does_not_exist',
    fromToyId: TOY_ID,
    toyOpenId: PLAYER_OPENID,
  });

  assert.equal(status, 404);
  assert.equal(json.error.code, 'client_not_found');
});

test('统计接口：五个数都在，且随发放增长', async () => {
  const res = await app.inject({ method: 'GET', url: '/api/stats' });
  assert.equal(res.statusCode, 200);

  const stats = JSON.parse(res.body) as {
    toys: number;
    users: number;
    toyServices: number;
    tokens: number;
    guardSeconds: number;
  };
  assert.deepEqual(
    Object.keys(stats).sort(),
    ['guardSeconds', 'tokens', 'toyServices', 'toys', 'users'],
  );
  for (const [k, v] of Object.entries(stats)) {
    assert.equal(typeof v, 'number', `${k} 应该是数字，不是字符串`);
    assert.ok(v >= 0, `${k} 不该是负数`);
  }

  // 库里有真实数据，所以只能断言「至少」：这一轮 e2e 至少造了一个 toy、
  // 两个用户（作者 + 玩家），发放过带时长的凭证
  assert.ok(stats.toys >= 1, '至少这一个测试 toy');
  assert.ok(stats.users >= 2, '至少作者和玩家两个用户');
  assert.ok(stats.toyServices >= 1, '至少一对「用户 × toy」');
  assert.ok(stats.tokens >= 1, '至少发过一次凭证');
  assert.ok(stats.guardSeconds >= 3 * 3600, '至少发过一张 3 小时的凭证');
});

test('来源 toy 和 client_id 对不上：拒签，且不透露原 toy 的 id', async () => {
  const { status, json } = await post('/api/bridge/authorize', {
    cid: clientId,
    fromToyId: '123456789012',   // 别人的 toy
    toyOpenId: PLAYER_OPENID,
  });

  assert.equal(status, 403);
  assert.equal(json.error.code, 'source_toy_mismatch');
  // 提示里不能回带原 toy 的 id —— 那等于告诉抄包体的人该伪造什么
  assert.ok(!String(json.error.message).includes(TOY_ID), '不该透露原 toy 的 id');
});

test('fromToyId：不传就放行；传了就必须是数字', async () => {
  // App 内偶尔不拼 from_spmid，拿不到来源时不能把人挡在门外
  const missing = await post('/api/bridge/authorize', {
    cid: clientId,
    toyOpenId: PLAYER_OPENID,
  });
  assert.equal(missing.status, 200);
  assert.ok(missing.json.code);

  const notNumber = await post('/api/bridge/authorize', {
    cid: clientId,
    fromToyId: 'abc',
    toyOpenId: PLAYER_OPENID,
  });
  assert.equal(notNumber.status, 400);
  assert.equal(notNumber.json.error.code, 'invalid_param');
});

// ─────────────────────────────────────────────────────────────
// 联机数据（/api/kv）：权限矩阵
// ─────────────────────────────────────────────────────────────

/** 从令牌里解出 uid（payload 是 base64url，测试里直接拆） */
function uidOf(token: string): string {
  const payload = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8'));
  return String(payload.sub);
}

/**
 * 换一枚令牌：过桥 → code → token。toyOpenId 不同 = 不同的人。
 *
 * 按人缓存：过桥接口是**按 IP 30 次/分钟**限流的，测试里几十次换令牌会把额度
 * 打爆，后面的用例全拿到 429 —— 表现出来是「令牌无效」的 401，很难往限流上想。
 */
const tokenCache = new Map<string, string>();
async function tokenFor(toyOpenId: string): Promise<string> {
  const cached = tokenCache.get(toyOpenId);
  if (cached) return cached;
  const { json: auth } = await post('/api/bridge/authorize', {
    cid: clientId,
    fromToyId: TOY_ID,
    toyOpenId,
  });
  const { json } = await post('/api/oauth/token', {
    grant_type: 'authorization_code',
    code: auth.code,
    client_id: clientId,
  });
  const token = String(json.access_token);
  tokenCache.set(toyOpenId, token);
  return token;
}

async function kv(
  method: 'GET' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  token: string | null,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const res = await app.inject({
    method,
    url: path,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ...(body === undefined ? {} : { payload: body as object }),
  });
  let json: any = null;
  try {
    json = JSON.parse(res.body);
  } catch {
    json = res.body;
  }
  return { status: res.statusCode, json };
}

test('数据：没有令牌一律 401', async () => {
  assert.equal((await kv('GET', '/api/kv/package', null)).status, 401);
  assert.equal((await kv('PUT', '/api/kv/package', null, { text1: 'x' })).status, 401);
});

test('数据：PUT 建自己那条、GET 读回来，字段语义正确', async () => {
  const token = await tokenFor(PLAYER_OPENID);

  const put = await kv('PUT', '/api/kv/package', token, {
    ttl: 3 * 86400,
    text1: '我的背包',
    tagTinyint: 1,
    tagBigint: '123456789012345',
    extra: { items: ['sword', 'shield'] },
  });
  assert.equal(put.status, 200);
  assert.equal(put.json.created, true);
  assert.equal(put.json.data.scope, 'package');
  assert.equal(put.json.data.isPublic, false, '默认私有');
  assert.deepEqual(put.json.data.openEdit, []);
  assert.equal(put.json.data.tagBigint, '123456789012345', 'bigint 用字符串往返');

  const got = await kv('GET', '/api/kv/package', token);
  assert.equal(got.status, 200);
  assert.equal(got.json.data.text1, '我的背包');
  assert.deepEqual(got.json.data.extra, { items: ['sword', 'shield'] });

  const span =
    (new Date(got.json.data.expiresAt).getTime() - new Date(got.json.data.createdAt).getTime()) /
    86400000;
  assert.ok(Math.abs(span - 3) < 0.01, `有效期应该是 3 天，实际 ${span}`);
});

test('数据：私有数据别人读不到（作者除外）', async () => {
  const player = await tokenFor(PLAYER_OPENID);
  const author = await tokenFor(AUTHOR_OPENID);
  const stranger = await tokenFor(`stranger_${RUN}_openid`);
  const uid = uidOf(await tokenFor(PLAYER_OPENID));

  await kv('PUT', '/api/kv/secret', player, { text1: '只有我看得到' });

  // 作者有最高权限，能读玩家的私有行
  assert.equal((await kv('GET', `/api/kv/secret?uid=${uid}`, author)).status, 200);

  // 别的玩家读不到
  const denied = await kv('GET', `/api/kv/secret?uid=${uid}`, stranger);
  assert.equal(denied.status, 403);
  assert.ok(String(denied.json.error.message).includes('私有'));

  // 陌生人读自己那条数据：不存在，但不是错误
  const own = await kv('GET', '/api/kv/secret', stranger);
  assert.equal(own.status, 200);
  assert.equal(own.json.data, null);

  // 列表里也看不到别人的私有行
  const list = await kv('GET', '/api/kv/secret/list', stranger);
  assert.equal(list.json.total, 0, '非作者只列 is_public 的行');
  assert.equal(list.json.hasNext, false, '空列表没有下一页');
  const asAuthor = await kv('GET', '/api/kv/secret/list', author);
  assert.equal(asAuthor.json.total, 1, '作者看得全');
});

test('数据：open_edit 只放开口子里列的字段，extra 永远改不了', async () => {
  const owner = await tokenFor(PLAYER_OPENID);
  const friend = await tokenFor(`friend_${RUN}_openid`);
  const target = `/api/kv/board?uid=${uidOf(owner)}`;

  await kv('PUT', '/api/kv/board', owner, {
    isPublic: true,
    openEdit: ['tag_int1'],   // 列名写法：存量代码这么写，得继续认
    tagInt1: 10,
    text1: '原标题',
    extra: { by: 'owner' },
  });

  // 别人改开放字段：可以
  const hit = await kv('PATCH', target, friend, { tagInt1: 20 });
  assert.equal(hit.status, 200);
  assert.equal(hit.json.data.tagInt1, 20);

  // 没开放的字段：403，报错要说清是哪个字段
  const denied = await kv('PATCH', target, friend, { text1: '我要改标题' });
  assert.equal(denied.status, 403);
  assert.ok(String(denied.json.error.message).includes('text1'));

  // extra 永远不在白名单里
  assert.equal((await kv('PATCH', target, friend, { extra: { hijack: true } })).status, 403);

  // 也不能整行覆盖
  assert.equal((await kv('PUT', target, friend, { text1: '全清掉' })).status, 403);

  // 属主自己不受限制
  assert.equal((await kv('PUT', '/api/kv/board', owner, { text1: '我说了算' })).status, 200);
});

test('数据：admin* 只有作者能创建，但开放字段谁都能改', async () => {
  const player = await tokenFor(PLAYER_OPENID);
  const author = await tokenFor(AUTHOR_OPENID);

  assert.equal((await kv('PUT', '/api/kv/admin_world', player, { tagInt1: 100 })).status, 403);

  const created = await kv('PUT', '/api/kv/admin_world', author, {
    isPublic: true,
    openEdit: ['tagInt1'],
    tagInt1: 100,
  });
  assert.equal(created.status, 200, '作者可以建 admin scope');

  // 世界 boss：作者开了血量，玩家就能打
  const hit = await kv('PATCH', `/api/kv/admin_world?uid=${uidOf(author)}`, player, {
    tagInt1: 99,
  });
  assert.equal(hit.status, 200);
  assert.equal(hit.json.data.tagInt1, 99);
});

test('数据：改动留日志，权限跟那条走', async () => {
  const player = await tokenFor(PLAYER_OPENID);
  const stranger = await tokenFor(`nosy_${RUN}_openid`);
  const uid = uidOf(player);

  await kv('PUT', '/api/kv/logs', player, { ttl: 86400, isPublic: true, text1: '第一版' });
  await kv('PATCH', '/api/kv/logs', player, { text1: '第二版', tagInt1: 7 });

  const mine = await kv('GET', `/api/kv/logs/${uid}/log`, player);
  assert.equal(mine.status, 200);
  assert.equal(mine.json.total, 2, 'create + update 各一条');
  assert.equal(mine.json.hasNext, false, '只有一页，hasNext 应该是 false');
  {
    const item = mine.json.items[0];
    assert.ok(item.dataId && item.actorUid && item.createdAt, '日志字段是 camelCase');
    assert.equal(item.data_id, undefined, '不该把数据库列名漏出去');
    assert.deepEqual(Object.keys(item.after).sort(), ['tagInt1', 'text1'], 'before/after 的键也是字段名');
    assert.ok(!('tag_int1' in item.after), '不该把数据库列名漏出去');
  }
  const [latest, first] = mine.json.items;
  assert.equal(latest.action, 'update');
  assert.deepEqual([...latest.changed].sort(), ['tagInt1', 'text1']);
  assert.equal(latest.before.text1, '第一版', '日志存的是改动前后的值');
  assert.equal(latest.after.text1, '第二版');
  assert.equal(first.action, 'create');

  // 只回动过某个字段的记录：聊天历史靠它翻页，不会被心跳挤掉
  const onlyText = await kv('GET', `/api/kv/logs/${uid}/log?changed=text1`, player);
  assert.equal(onlyText.status, 200);
  assert.equal(onlyText.json.total, 2, 'create 和 update 都动过 text1');
  assert.ok(onlyText.json.items.every((e: any) => e.changed.includes('text1')));

  const onlyTag = await kv('GET', `/api/kv/logs/${uid}/log?changed=tagInt1`, player);
  assert.equal(onlyTag.status, 200);
  assert.equal(onlyTag.json.total, 1);
  assert.ok(onlyTag.json.items[0].changed.includes('tagInt1'), '筛的是「动过这个字段的记录」');

  const badChanged = await kv('GET', `/api/kv/logs/${uid}/log?changed=nope`, player);
  assert.equal(badChanged.status, 400, 'changed 只收字段名');

  // 公开的数据，别人看得到它的日志
  assert.equal((await kv('GET', `/api/kv/logs/${uid}/log`, stranger)).status, 200);

  // 私有数据的日志，别人看不到
  await kv('PUT', '/api/kv/private_log', player, { text1: '私有' });
  await kv('PATCH', '/api/kv/private_log', player, { text1: '改了' });
  assert.equal((await kv('GET', `/api/kv/private_log/${uid}/log`, stranger)).status, 403);
});

test('数据：列表能按数字标签排序（排行榜），排序字段只收白名单', async () => {
  const a = await tokenFor(`sorta_${RUN}_openid`);
  const b = await tokenFor(`sortb_${RUN}_openid`);
  const c = await tokenFor(`sortc_${RUN}_openid`);

  await kv('PUT', '/api/kv/sortrank', a, { isPublic: true, tagInt2: 30, text1: 'a' });
  await kv('PUT', '/api/kv/sortrank', b, { isPublic: true, tagInt2: 90, text1: 'b' });
  await kv('PUT', '/api/kv/sortrank', c, { isPublic: true, tagInt2: 60, text1: 'c' });

  const desc = await kv('GET', '/api/kv/sortrank/list?page=1&size=10&sort=tagInt2&order=desc', a);
  assert.equal(desc.status, 200);
  assert.deepEqual(desc.json.items.map((r: any) => r.tagInt2), [90, 60, 30]);

  const asc = await kv('GET', '/api/kv/sortrank/list?page=1&size=10&sort=tagInt2&order=asc', a);
  assert.equal(asc.status, 200);
  assert.deepEqual(asc.json.items.map((r: any) => r.tagInt2), [30, 60, 90]);

  // 只给 top N 也不用翻全量：size 就是页大小，排序在 SQL 里做
  const top2 = await kv('GET', '/api/kv/sortrank/list?page=1&size=2&sort=tagInt2&order=desc', a);
  assert.deepEqual(top2.json.items.map((r: any) => r.tagInt2), [90, 60]);
  assert.equal(top2.json.hasNext, true);

  const bad = await kv('GET', '/api/kv/sortrank/list?sort=extra', a);
  assert.equal(bad.status, 400, 'extra / 文本列不在排序白名单里');
});

test('数据：房间池只列展示的；房间号 / 标题能搜到隐藏房间', async () => {
  const a = await tokenFor(`rooma_${RUN}_openid`);
  const b = await tokenFor(`roomb_${RUN}_openid`);

  await kv('PUT', '/api/kv/roompool', a, {
    isPublic: true, tagTinyint: 1, tagBigint: '123456', text2: '热闹大厅',
  });
  await kv('PUT', '/api/kv/roompool', b, {
    isPublic: true, tagTinyint: 0, tagBigint: '654321', text2: '安静小屋',
  });

  // 池子：只展示 tagTinyint=1 的
  const shown = await kv('GET', '/api/kv/roompool/list?tagTinyint=1', a);
  assert.equal(shown.status, 200);
  assert.equal(shown.json.total, 1);
  assert.equal(shown.json.items[0].text2, '热闹大厅');

  // 隐藏房间仍然公开：按房间号能精确找到
  const byNumber = await kv('GET', '/api/kv/roompool/list?tagBigint=654321', a);
  assert.equal(byNumber.status, 200);
  assert.equal(byNumber.json.total, 1);
  assert.equal(byNumber.json.items[0].text2, '安静小屋');
  assert.equal(byNumber.json.items[0].tagBigint, '654321');

  // 按标题也能找到隐藏房间
  const byTitle = await kv('GET', `/api/kv/roompool/list?q=${encodeURIComponent('小屋')}`, a);
  assert.equal(byTitle.status, 200);
  assert.equal(byTitle.json.total, 1);
  assert.equal(byTitle.json.items[0].tagBigint, '654321');

  // 参数校验
  assert.equal((await kv('GET', '/api/kv/roompool/list?tagBigint=abc', a)).status, 400);
  assert.equal((await kv('GET', '/api/kv/roompool/list?q=' + 'x'.repeat(65), a)).status, 400);
});

test(`数据：额度 ${ROW_QUOTA.user} 行，超了报 quota_exceeded`, async () => {
  // 用一个干净的人，别被前面几个用例建的行影响计数
  const fresh = await tokenFor(`quota_${RUN}_openid`);
  const uid = uidOf(fresh);

  // 前置状态直接铺库，不一条条走 HTTP：写入限流是每分钟 120 次，低于这个额度，
  // 用接口填满会先撞限流（那是另一条约束）。这里要验的是额度判定本身。
  await pool.query(
    `insert into toy_data (uid, toy_id, scope, expires_at)
     select $1::bigint, $2::bigint, 'bag' || g, now() + interval '7 days'
     from generate_series(0, $3::int - 1) as g`,
    [uid, TOY_ID, ROW_QUOTA.user],
  );

  const over = await kv('PUT', `/api/kv/bag${ROW_QUOTA.user}`, fresh, { tagInt1: 999 });
  assert.equal(over.status, 409);
  assert.equal(over.json.error.code, 'quota_exceeded');
  assert.ok(String(over.json.error.message).includes(String(ROW_QUOTA.user)));
});

test('数据：删除只有作者能用，且分页有上限', async () => {
  const player = await tokenFor(PLAYER_OPENID);
  const author = await tokenFor(AUTHOR_OPENID);
  const uid = uidOf(player);

  // 玩家能删自己的（清空间），但删不了别人的
  assert.equal((await kv('DELETE', `/api/kv/package/${uid}`, player)).status, 200, '属主能删自己那条');
  await kv('PUT', '/api/kv/package', player, { text1: '再建一次' });
  const other = uidOf(await tokenFor(`victim_${RUN}_openid`));
  await kv('PUT', `/api/kv/package?uid=${other}`, author, { text1: '别人的数据' });
  assert.equal(
    (await kv('DELETE', `/api/kv/package/${other}`, player)).status,
    403,
    '删不了别人的',
  );
  assert.equal(
    (await kv('DELETE', '/api/kv/package', author)).status,
    400,
    '删整个 scope 要显式带 ?all=1',
  );

  const byAuthor = await kv('DELETE', `/api/kv/package?all=1`, author);
  assert.equal(byAuthor.status, 200);
  assert.ok(byAuthor.json.deleted >= 1, '作者能删掉整个 scope');
  assert.equal((await kv('GET', '/api/kv/package', player)).json.data, null, '删干净了');

  assert.equal((await kv('GET', '/api/kv/package/list?size=200', player)).status, 400);
});

test('数据：ttl 是秒，1 秒~30 天；带了就续期，不带就不动', async () => {
  const player = await tokenFor(`ttl_${RUN}_openid`);
  const secs = (r: { json: any }) =>
    (new Date(r.json.data.expiresAt).getTime() - new Date(r.json.data.createdAt).getTime()) / 1000;

  for (const ttl of [1, 3600, 5 * 86400, 30 * 86400]) {
    const res = await kv('PUT', '/api/kv/ttl', player, { ttl, text1: 'x' });
    assert.equal(res.status, 200, `${ttl} 秒应该可以`);
    assert.ok(Math.abs(secs(res) - ttl) < 1, `${ttl} 秒，实际 ${secs(res)}`);
  }

  // 新建时不传 ttl → 回落默认的 7 天
  const fresh = await kv('PUT', '/api/kv/ttl_fresh', player, { text1: 'x' });
  assert.equal(fresh.json.created, true);
  assert.ok(Math.abs(secs(fresh) - 7 * 86400) < 1, `新建不传 ttl 该按 7 天，实际 ${secs(fresh)}`);

  // 已存在的那条不传 ttl → 一动不动。**不是**被重置回 7 天
  const keep = await kv('PUT', '/api/kv/ttl', player, { text1: 'x' });
  const kept = (new Date(keep.json.data.expiresAt).getTime() - Date.now()) / 1000;
  assert.ok(Math.abs(kept - 30 * 86400) < 5, `已存在的行不该被重置，实际还剩 ${kept} 秒`);

  for (const bad of [0, 30 * 86400 + 1, 2.5]) {
    const res = await kv('PUT', '/api/kv/ttl', player, { ttl: bad });
    assert.equal(res.status, 400, `${bad} 应该被拒`);
  }

  // 不带 ttl 的 PATCH：只改字段，有效期一动不动
  const put = await kv('PUT', '/api/kv/ttl', player, { ttl: 3600, text1: 'x' });
  const before = put.json.data.expiresAt;
  const patch = await kv('PATCH', '/api/kv/ttl', player, { text1: 'y' });
  assert.equal(patch.json.data.expiresAt, before, '不带 ttl 不该动有效期');

  // 带 ttl 的 PATCH：从**当前时刻**重算 —— 这就是续期
  const renewed = await kv('PATCH', '/api/kv/ttl', player, { ttl: 30 * 86400 });
  const left = (new Date(renewed.json.data.expiresAt).getTime() - Date.now()) / 1000;
  assert.ok(Math.abs(left - 30 * 86400) < 5, `续期该从当前时刻算，实际还剩 ${left} 秒`);
  assert.ok(
    new Date(renewed.json.data.expiresAt).getTime() >
      new Date(renewed.json.data.createdAt).getTime() + 30 * 86400000,
    '续期必须能越过「创建 + 30 天」那条老约束',
  );
});

test('数据：一个字段都没变 —— 仍然返回 modified: false，但照样留日志', async () => {
  const owner = await tokenFor(PLAYER_OPENID);
  const uid = uidOf(owner);
  const body = { text1: '一模一样的', tagInt1: 3 };

  const first = await kv('PUT', '/api/kv/noop', owner, body);
  assert.equal(first.status, 200);
  assert.equal(first.json.created, true);
  assert.equal(first.json.modified, true, '新建当然算改过');

  // 原样再 PUT 一遍：没有任何字段变化
  const again = await kv('PUT', '/api/kv/noop', owner, body);
  assert.equal(again.status, 200);
  assert.equal(again.json.created, false);
  assert.equal(again.json.modified, false, '一个字都没改，必须说清楚');
  assert.deepEqual(again.json.changed, []);
  assert.equal(again.json.data.expiresAt, first.json.data.expiresAt, '不带 ttl 不该动有效期');

  // PATCH 提交同一个值也一样
  const same = await kv('PATCH', '/api/kv/noop', owner, { text1: '一模一样的' });
  assert.equal(same.json.modified, false);

  // 但两次「没改动」的提交**都要留日志**：同一行可以被很多人写（问卷场景），
  // 两个人填一样的答案也是两票 —— 只按 diff 记会把后一个人吞掉
  let log = await kv('GET', `/api/kv/noop/${uid}/log`, owner);
  assert.equal(log.json.total, 3, 'create + 两次原样提交，一条都不能少');

  const [patchNoop, putNoop] = log.json.items;
  assert.equal(patchNoop.action, 'update');
  assert.deepEqual(patchNoop.changed, ['text1'], '记的是这次提交的字段');
  assert.equal(patchNoop.after.text1, '一模一样的', '值要留下来，否则不知道他填了什么');
  assert.deepEqual(patchNoop.before, patchNoop.after, '没变化时 before 和 after 相同');

  assert.deepEqual([...putNoop.changed].sort(), ['tagInt1', 'text1'], 'PUT 提交了两个字段');
  assert.equal(putNoop.after.text1, '一模一样的');

  // 续期是一次真实的改动：过期时刻动了，既是 modified，也要留痕
  const renewed = await kv('PATCH', '/api/kv/noop', owner, { ttl: 30 * 86400 });
  assert.equal(renewed.json.modified, true);
  assert.deepEqual(renewed.json.changed, ['expiresAt']);
  log = await kv('GET', `/api/kv/noop/${uid}/log`, owner);
  assert.equal(log.json.total, 4, '续期也是一条');
});

test('数据：scope 不合法、extra 过大、text 过长都会被参数校验挡下', async () => {
  const player = await tokenFor(PLAYER_OPENID);

  assert.equal((await kv('PUT', '/api/kv/BadScope', player, {})).status, 400, '大写不行');
  assert.equal(
    (await kv('PUT', '/api/kv/package', player, { extra: { blob: 'x'.repeat(3000) } })).status,
    400,
    'extra 超 2048 字节',
  );
  assert.equal(
    (await kv('PUT', '/api/kv/package', player, { text1: 'x'.repeat(129) })).status,
    400,
    'text1 超 128 字符',
  );
  assert.equal(
    (await kv('PUT', '/api/kv/package', player, { openEdit: ['extra'] })).status,
    400,
    'extra 不许进 open_edit',
  );
});

test('CORS：数据接口的预检要放行方法和 Authorization 头', async () => {
  for (const [method, url] of [
    ['PATCH', '/api/kv/package'],
    ['PUT', '/api/kv/package'],
    ['DELETE', '/api/kv/package'],
    ['GET', '/api/kv/package'],
  ] as const) {
    const res = await app.inject({
      method: 'OPTIONS',
      url,
      headers: {
        origin: 'https://www.bilibilitoy.com',
        'access-control-request-method': method,
        'access-control-request-headers': 'authorization,content-type',
      },
    });

    assert.equal(res.statusCode, 204, `${method} ${url} 的预检`);
    assert.equal(
      res.headers['access-control-allow-origin'],
      'https://www.bilibilitoy.com',
    );
    const allowedMethods = String(res.headers['access-control-allow-methods'] ?? '');
    assert.ok(allowedMethods.includes(method), `${method} 要在 allow-methods 里：${allowedMethods}`);
    const allowedHeaders = String(res.headers['access-control-allow-headers'] ?? '').toLowerCase();
    assert.ok(allowedHeaders.includes('authorization'), `allow-headers 要含 authorization：${allowedHeaders}`);
  }
});

test('数据：单条读走缓存，写完（和删完）立刻失效', async () => {
  const player = await tokenFor(PLAYER_OPENID);
  const uid = uidOf(player);

  await kv('PUT', '/api/kv/cachetest', player, { text1: '第一版' });
  assert.equal((await kv('GET', '/api/kv/cachetest', player)).json.data.text1, '第一版');

  // 直接改库、绕过 API：缓存还在，所以读到的应该**还是旧值** —— 这就证明走了缓存
  await pool.query(
    `update toy_data set text_1 = '偷偷改的' where toy_id = $1 and scope = 'cachetest' and uid = $2`,
    [TOY_ID, uid],
  );
  assert.equal(
    (await kv('GET', '/api/kv/cachetest', player)).json.data.text1,
    '第一版',
    '直改库不该立刻反映出来，否则说明缓存根本没生效',
  );

  // 走 API 写一次：单条缓存被删掉，立刻读到新值
  await kv('PATCH', '/api/kv/cachetest', player, { text1: '第二版' });
  assert.equal((await kv('GET', '/api/kv/cachetest', player)).json.data.text1, '第二版');

  // 删掉同理：立刻读不到
  await kv('DELETE', `/api/kv/cachetest/${uid}`, player);
  assert.equal((await kv('GET', '/api/kv/cachetest', player)).json.data, null);
});

test('缓存：同一个键并发回源只打一次库（防惊群）', async () => {
  const cache = new MemoryCache();
  let fills = 0;
  const fill = async () => {
    fills += 1;
    await new Promise((r) => setTimeout(r, 30));
    return { n: 42 };
  };

  // 八个并发请求扑同一个冷键 —— 只该有一次真的回源
  const results = await Promise.all(
    Array.from({ length: 8 }, () => cache.getOrFill('probe', 30, fill)),
  );
  assert.equal(fills, 1, `并发 8 次只该回源一次，实际 ${fills} 次`);
  assert.deepEqual(results[0], { n: 42 });

  // 之后是缓存命中
  await cache.getOrFill('probe', 30, fill);
  assert.equal(fills, 1);

  // 删掉之后又会回源一次
  await cache.del('probe');
  await cache.getOrFill('probe', 30, fill);
  assert.equal(fills, 2);
});

test('数据：inc 是原子加减 —— 并发写不会丢更新', async () => {
  const player = await tokenFor(PLAYER_OPENID);
  const uid = uidOf(player);

  await kv('PUT', '/api/kv/counter', player, { tagInt1: 0 });
  assert.equal((await kv('GET', '/api/kv/counter', player)).json.data.tagInt1, 0);

  // 20 个人同时 +1。如果是「读出来加一再写回去」，这里必然丢一大半
  await Promise.all(
    Array.from({ length: 20 }, () => kv('PATCH', '/api/kv/counter', player, { inc: { tagInt1: 1 } })),
  );

  const after = await kv('GET', '/api/kv/counter', player);
  assert.equal(after.json.data.tagInt1, 20, '并发 20 次 +1 必须正好是 20');

  // 减也一样
  await kv('PATCH', '/api/kv/counter', player, { inc: { tagInt1: -7 } });
  assert.equal((await kv('GET', '/api/kv/counter', player)).json.data.tagInt1, 13);

  // 日志里记的是**加减后的最终值**，不是增量
  const log = await kv('GET', `/api/kv/counter/${uid}/log?page=1&size=100`, player);
  const last = log.json.items[0];
  assert.equal(last.action, 'update');
  assert.deepEqual(last.changed, ['tagInt1']);
  assert.equal(last.after.tagInt1, 13);
});

test('数据：字段名写错会 400（不会被静默丢掉），openEdit 两种名字都收', async () => {
  const owner = await tokenFor(PLAYER_OPENID);

  // 把 tagInt1 写成数据库列名。以前这个请求会返回 200，而那一列是 null ——
  // 查起来极费劲，所以两个写接口的 schema 都是 strict 的。
  const bad = await kv('PUT', '/api/kv/typo', owner, { tag_int1: 5 });
  assert.equal(bad.status, 400);
  assert.ok(String(bad.json.error.message).includes('不认识的字段'), '报错要点出是哪个字段');
  assert.ok(String(bad.json.error.message).includes('tag_int1'));

  // openEdit 写字段名
  const camel = await kv('PUT', '/api/kv/alias_camel', owner, {
    isPublic: true,
    openEdit: ['tagInt1'],
    tagInt1: 1,
  });
  assert.equal(camel.status, 200);
  assert.deepEqual(camel.json.data.openEdit, ['tagInt1'], '响应里的 openEdit 也是字段名');

  // 老的列名写法照样能用，库里照旧存列名
  const snake = await kv('PUT', '/api/kv/alias_snake', owner, {
    isPublic: true,
    openEdit: ['tag_int1', 'text_1'],
    tagInt1: 1,
  });
  assert.equal(snake.status, 200);
  assert.deepEqual([...snake.json.data.openEdit].sort(), ['tagInt1', 'text1']);

  // extra 永远不开放
  assert.equal((await kv('PUT', '/api/kv/alias_bad', owner, { openEdit: ['extra'] })).status, 400);
});

test('数据：inc 也受 open_edit 限制，且不能和赋值混用', async () => {
  const owner = await tokenFor(PLAYER_OPENID);
  const friend = await tokenFor(`incfriend_${RUN}_openid`);
  const target = `/api/kv/incboard?uid=${uidOf(owner)}`;

  await kv('PUT', '/api/kv/incboard', owner, {
    isPublic: true,
    openEdit: ['tagInt1'],
    tagInt1: 100,
    tagInt2: 5,
  });

  // 开放的字段能加减
  const ok = await kv('PATCH', target, friend, { inc: { tagInt1: -30 } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.data.tagInt1, 70);

  // 没开放的字段：403（不能因为「只是加减」就放行）
  const denied = await kv('PATCH', target, friend, { inc: { tagInt2: 1 } });
  assert.equal(denied.status, 403);
  assert.ok(String(denied.json.error.message).includes('tagInt2'));

  // 同一个字段既赋值又加减：400
  const mixed = await kv('PATCH', target, owner, { tagInt1: 5, inc: { tagInt1: 1 } });
  assert.equal(mixed.status, 400);

  // inc 只认四个数字标签
  assert.equal((await kv('PATCH', target, owner, { inc: { text1: 1 } })).status, 400);

  // 超出列范围：400，而且要说清范围
  const overflow = await kv('PATCH', target, owner, { inc: { tagInt1: 999999 } });
  assert.equal(overflow.status, 400);
  assert.ok(String(overflow.json.error.message).includes('tagInt1'));
});

test('资料：按 uid 批量取昵称头像，只给本 toy 出现过的人', async () => {
  const player = await tokenFor(PLAYER_OPENID);
  const playerUid = uidOf(player);
  const authorUid = uidOf(await tokenFor(AUTHOR_OPENID));

  const res = await kv('POST' as never, '/api/user/profiles', player, {
    uids: [playerUid, authorUid],
  } as never);
  // inject 的 method 只认 GET/PUT/PATCH/DELETE 那条封装，这里直接走 app.inject
  const raw = await app.inject({
    method: 'POST',
    url: '/api/user/profiles',
    headers: { authorization: `Bearer ${player}` },
    payload: { uids: [playerUid, authorUid] },
  });
  assert.equal(raw.statusCode, 200);
  const body = JSON.parse(raw.body) as { profiles: { uid: string; nickname: string | null }[] };
  assert.equal(body.profiles.length, 2, '两个人都该查到');
  assert.equal(body.profiles[0]!.uid, playerUid);

  // 造一个「授权过但没在这个 toy 留下使用记录」的人 —— 不该被查到
  const loner = `loner_${RUN}_openid`;
  await post('/api/bridge/authorize', { cid: clientId, fromToyId: TOY_ID, toyOpenId: loner });
  const lonerRow = await pool.query<{ id: string }>(
    `select id from app_user where toy_open_id = $1`,
    [loner],
  );
  const lonerUid = lonerRow.rows[0]!.id;

  const again = await app.inject({
    method: 'POST',
    url: '/api/user/profiles',
    headers: { authorization: `Bearer ${player}` },
    payload: { uids: [playerUid, lonerUid] },
  });
  const got = JSON.parse(again.body) as { profiles: { uid: string }[] };
  assert.equal(got.profiles.length, 1, '没在这个 toy 出现过的人查不到');
  assert.equal(got.profiles[0]!.uid, playerUid);

  // 没有令牌 → 401；一次超过 100 个 → 400
  const noToken = await app.inject({ method: 'POST', url: '/api/user/profiles', payload: { uids: ['1'] } });
  assert.equal(noToken.statusCode, 401);
  const tooMany = await app.inject({
    method: 'POST',
    url: '/api/user/profiles',
    headers: { authorization: `Bearer ${player}` },
    payload: { uids: Array.from({ length: 101 }, (_, i) => String(i + 1)) },
  });
  assert.equal(tooMany.statusCode, 400);

  // 和列表一页的最大长度对齐：翻满一页能一次问完，不用自己分批
  const fullPage = await app.inject({
    method: 'POST',
    url: '/api/user/profiles',
    headers: { authorization: `Bearer ${player}` },
    payload: { uids: Array.from({ length: 100 }, (_, i) => String(i + 1)) },
  });
  assert.equal(fullPage.statusCode, 200, '100 个（列表的最大页长）应该能一次问完');
  void res;
});
