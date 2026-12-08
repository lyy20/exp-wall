// 站点 Worker 的脚本部分：只接管 /api/llm/*，其余路径全部交给静态资源（assets binding）。
//
// 为什么要有这一段：原来站点的模型接口挂在另一个主机名 llm.agent-lyy.top 上，页面属于「跨站调用」——
// 有的浏览器/隐私插件/网络会直接挡掉第三方 XHR，访客看到的就是「只有回放」。
// 现在页面调自己的域名 /api/llm/*，由这里用 service binding 转给 expwall-llm：同源、无预检、不依赖第二个域名可达。

// 静态资源的缓存策略。
//
// 为什么要自己接手：Workers 静态资源默认给的是 public, max-age=0, must-revalidate，
// 但 HTML 响应**没有 ETag**（只有资产指纹文件有），于是「校验」这一步没有依据可言 ——
// 部署新版之后，边缘和浏览器都可能继续拿旧 HTML，访客必须手动刷新才看到修复，这正是「改完要刷一下」的来源。
// 策略分三档：
//   · HTML → no-store：每次导航都重新取（页面 30 KB 量级，代价可以忽略），部署后第一次访问就是新版；
//   · 带指纹的构建产物（/assets/、/learn/assets/ 下的 xxx-<hash>.js|css）→ 一年 immutable，重复访问零请求；
//   · 其余（/tech/*.jpg、/data/**/*.json、/fig/*.html 等无指纹文件）→ 保持 max-age=0 必须校验，
//     既不会读到旧图，也不会把边缘缓存锁死。
const HASHED_ASSET = /\/(?:learn\/)?assets\//;

function cacheControlFor(url, contentType) {
  if (contentType.includes("text/html")) return "no-store, max-age=0";
  if (HASHED_ASSET.test(url.pathname)) return "public, max-age=31536000, immutable";
  return "public, max-age=0, must-revalidate";
}

function withCacheHeaders(res, url, request) {
  // 304 没有 body，改头也没什么意义；而且重写 304 容易把 ETag 协商弄坏，直接放行。
  if (res.status === 304) return res;
  const headers = new Headers(res.headers);
  headers.set("Cache-Control", cacheControlFor(url, headers.get("content-type") || ""));
  // 有些 CDN 只认这个；边缘不再缓存 HTML，部署即生效。
  if ((headers.get("content-type") || "").includes("text/html")) {
    headers.set("CDN-Cache-Control", "no-store");
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // 统一到 apex：www 只是别名，301 过去，避免同一份内容挂在两个 URL 上（分享出去的链接也不会分叉）。
    if (url.hostname === "www.agent-lyy.top") {
      url.hostname = "agent-lyy.top";
      return Response.redirect(url.toString(), 301);
    }

    if (!url.pathname.startsWith("/api/llm/")) {
      const res = await env.ASSETS.fetch(request);
      return withCacheHeaders(res, url, request);
    }

    // service binding：直接打到 expwall-llm 这个 Worker，不经过公网、不需要 CORS
    const upstream = new URL(url.pathname + url.search, "https://llm.agent-lyy.top");
    const forwarded = new Request(upstream, request);

    // 保留真实访客 IP：限流是按 IP 计数的，service binding 之后要显式带过去，
    // 否则所有访客会共用同一个桶（这一点直接决定「额度还剩多少」是否准确）。
    // 这两个头对浏览器是不可伪造的（Cloudflare 边缘会覆盖），所以转出去是安全的。
    const ip = request.headers.get("CF-Connecting-IP");
    if (ip) {
      forwarded.headers.set("CF-Connecting-IP", ip);
      forwarded.headers.set("x-forwarded-for", ip);
    }

    // 同源 GET 浏览器不发 Origin（只有跨源请求才发），而代理是 fail-closed 的：没有 Origin 直接 403。
    // 于是同一台机器上「跨源直连 llm.agent-lyy.top」能跑、「同源 /api/llm/*」反而 403 —— 页面就把模式判成回放。
    // 这里只在「确实来自本站页面」时补上 Origin：Sec-Fetch-Site 由浏览器自己写（same-origin / same-site），
    // 非浏览器客户端不带这个头，依旧维持 fail-closed（不会给第三方站点开洞）。
    const sameSite = request.headers.get("Sec-Fetch-Site");
    if (!forwarded.headers.get("origin") && (sameSite === "same-origin" || sameSite === "same-site")) {
      forwarded.headers.set("origin", url.origin);
    }
    return env.LLM.fetch(forwarded);
  },
};
