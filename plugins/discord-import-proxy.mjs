// Discord 导入代理（Luker 服务端插件）
// 这台服务器直连不上 Discord，“从 URL 导入”贴 cdn.discordapp.com 的链接会超时。
// 这里只让 Discord 的域名走本机代理，其余请求（模型接口等）照旧直连；代理停了也只影响 Discord 导入。
// 停用：删掉 plugins 目录里的这个文件（或把 config.yaml 的 enableServerPlugins 改回 false），再重启 Luker。
import https from 'node:https';

export const info = {
    id: 'discord-import-proxy',
    name: 'Discord import proxy',
    description: 'Routes requests to Discord hosts through the local SOCKS proxy; everything else stays direct.',
};

const PROXY_URL = process.env.LUKER_DISCORD_PROXY || 'socks5h://127.0.0.1:8082';
const HOSTS = /(^|\.)(discordapp\.com|discordapp\.net|discord\.com)$/i;

let direct = null;
let installed = null;

export async function init() {
    try {
        const { Agent } = await import('agent-base');
        const { SocksProxyAgent } = await import('socks-proxy-agent');
        const viaProxy = new SocksProxyAgent(PROXY_URL);
        const before = https.globalAgent;

        class SplitAgent extends Agent {
            async connect(_request, options) {
                const host = String(options?.host || options?.hostname || '');
                return HOSTS.test(host) ? viaProxy : before;
            }
        }

        direct = before;
        installed = new SplitAgent();
        https.globalAgent = installed;
        console.log(`[discord-import-proxy] Discord hosts go through ${PROXY_URL}; all other requests stay direct.`);
    } catch (error) {
        console.error('[discord-import-proxy] not installed, requests are unchanged:', error);
    }
}

export async function exit() {
    if (installed && https.globalAgent === installed) {
        https.globalAgent = direct;
    }
    installed = null;
}
