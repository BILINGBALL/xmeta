import type { FastifyInstance, FastifyRequest } from 'fastify';
import { config, DEFAULT_TOKEN_TTL_HOURS } from '../config.js';
import { Errors } from '../errors.js';
import { bridgeAuthorizeSchema, bridgeProfileSchema, parse } from '../http.js';
import { normalizeIconUrl } from '../lib/bili.js';
import { randomToken } from '../lib/ids.js';
import { rateLimit } from '../lib/ratelimit.js';
import { getClient, getDisplayProfile, getToyById, insertAuthCode, upsertUser } from '../repos.js';

/**
 * Phase 1 —— 用户过桥。
 *
 * 第三方 toy 带着自己的 client_id 把用户送到我的 toy；
 * 用户在这里同意授权后，我发一个一次性 code，用户带着 code 回到原 toy。
 *
 * 关键点：
 *  - 回跳的目标 slug 一律从库里按 client_id 查，绝不取 URL 里的参数（防开放重定向）。
 *  - code 而不是 JWT 进 URL。B站 shell 会把 query 原样转发给内层 iframe，
 *    query 会进日志和浏览器历史，不能放长期凭证。
 *  - **没有 PKCE**：code 60 秒命、一次性、只对签发它的 toy 有效。
 *    这么点体量的玩具不值得让接入方去理解 verifier/challenge。
 */

/**
 * cid → 校验过的 client 和 toy。
 *
 * 三个入口（context / authorize / profile）共用：cid 存在、没被撤销、
 * 对应的 toy 已经完成认领。省得每处抄一遍、漏一处。
 */
async function verifiedClient(cid: string) {
  const client = await getClient(cid);
  if (!client || client.revoked_at) throw Errors.clientNotFound();

  const toy = await getToyById(client.toy_id);
  if (!toy) throw Errors.clientNotFound();
  if (toy.state !== 'verified') throw Errors.toyNotVerified();

  return { client, toy };
}

/**
 * 来源校验。
 *
 * 有来源就必须对上；**没有来源就放行**，只记一条日志。
 *
 * 为什么放行：App 内 `toy.navigate` 偶尔不会把 `from_spmid` 拼到地址上（实测有
 * 玩家遇到），这时整页拒绝会让用户完全用不了。这道检查本来就是防「顺手抄包体」
 * 的加固，不是权限边界 —— client_id 抄走了，回跳目标和凭证也仍然是原 toy 的。
 * 缺来源时退化成「只认 cid」。
 */
function checkSource(
  req: FastifyRequest,
  fromToyId: string | null | undefined,
  toyId: string,
): void {
  if (!fromToyId) {
    req.log.warn({ toyId }, '授权请求没有来源 toy_id，跳过来源校验');
    return;
  }
  if (fromToyId !== toyId) throw Errors.sourceToyMismatch();
}

export async function bridgeRoutes(app: FastifyInstance): Promise<void> {
  /** 过桥页加载时用：确认这个 client_id 有效，拿到要展示的 toy 信息 */
  app.get('/api/bridge/context', async (req: FastifyRequest) => {
    const rl = rateLimit(`bridge:ctx:${req.ip}`, 120, 60_000);
    if (!rl.ok) throw Errors.rateLimited(rl.retryAfter);

    const cid = (req.query as Record<string, unknown> | undefined)?.cid;
    if (typeof cid !== 'string' || !cid) {
      throw Errors.invalidParam('缺少 cid');
    }

    const { client, toy } = await verifiedClient(cid);

    return {
      clientId: client.client_id,
      toyId: toy.toy_id,
      slug: toy.slug,
      title: toy.title,
      // 旧数据里可能存了 http:// 的图标，toy 页面跑在 https 上会被拦。
      // 这里统一升一下级，不用改库。
      iconUrl: normalizeIconUrl(toy.icon_url),
      authorName: toy.author_name,
      authorMid: toy.author_mid,
      ttlSeconds: config.AUTH_CODE_TTL_SECONDS,
    };
  });

  /**
   * 过桥页预填：这个 toyOpenId 以前提交过昵称/头像吗？
   *
   * 只回展示资料，不回 uid、也不区分「没这个人」和「这个人没填」—— 两种情况
   * 都是两个 null，少一个存在性探针。
   *
   * 用 POST 而不是 GET：toyOpenId 是密钥级数据，不能进 query / 日志。
   */
  app.post('/api/bridge/profile', async (req) => {
    // 单独一个桶，免得预填把 authorize 的 30 次/分钟额度吃掉
    const rl = rateLimit(`bridge:prof:${req.ip}`, 30, 60_000);
    if (!rl.ok) throw Errors.rateLimited(rl.retryAfter);

    const body = parse(bridgeProfileSchema, req.body);
    const { toy } = await verifiedClient(body.cid);
    checkSource(req, body.fromToyId, toy.toy_id);

    const saved = await getDisplayProfile(body.toyOpenId);
    return {
      nickname: saved?.nickname ?? null,
      avatar: saved?.avatar ?? null,
    };
  });

  /** 用户在过桥页点了「允许」之后调用 */
  app.post('/api/bridge/authorize', async (req) => {
    const rl = rateLimit(`bridge:auth:${req.ip}`, 30, 60_000);
    if (!rl.ok) throw Errors.rateLimited(rl.retryAfter);

    const body = parse(bridgeAuthorizeSchema, req.body);

    const { client, toy } = await verifiedClient(body.cid);

    // 来源必须是这枚 client_id 自己的 toy（拿不到来源时放行，见 checkSource）。
    checkSource(req, body.fromToyId, toy.toy_id);

    // 昵称/头像不传就是 undefined —— upsertUser 按「不改」处理。
    // 传 null 才是明确清空。三种语义见 src/http.ts 的 profileFields。
    const user = await upsertUser({
      toyOpenId: body.toyOpenId,
      nickname: body.nickname,
      avatar: body.avatar,
    });

    const code = randomToken(32);
    // 用户选的授权时长。没选（比如老版本前端）就按默认值走。
    const ttlHours = body.ttl ?? DEFAULT_TOKEN_TTL_HOURS;

    await insertAuthCode({
      code,
      uid: user.id,
      clientId: client.client_id,
      codeTtlSeconds: config.AUTH_CODE_TTL_SECONDS,
      tokenTtlSeconds: ttlHours * 3600,
    });

    return {
      code,
      /** 回跳目标由服务端决定，前端拿它去 toy.navigate */
      returnSlug: toy.slug,
      returnToyTitle: toy.title,
      expiresIn: config.AUTH_CODE_TTL_SECONDS,
      /** 这枚 code 换出来的 token 能活多久 */
      tokenTtlSeconds: ttlHours * 3600,
    };
  });
}
