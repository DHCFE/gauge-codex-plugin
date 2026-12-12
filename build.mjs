import { build } from 'esbuild';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
const version=JSON.parse(readFileSync('package.json','utf8')).version;
const plugin=JSON.parse(readFileSync('plugin/.codex-plugin/plugin.json','utf8'));
if (version!==plugin.version || !/^\d+\.\d+\.\d+$/.test(version))
  throw new Error('Use the same semantic version in package.json and the plugin manifest.');
mkdirSync('plugin/assets', { recursive:true });
const ui=await build({ entryPoints:['web/app.js'],bundle:true,format:'iife',platform:'browser',target:'es2022',minify:true,write:false });
writeFileSync('plugin/assets/tokenlens.html',readFileSync('web/index.html','utf8').replace('/* TOKENLENS_APP_STYLES */',readFileSync('web/styles.css','utf8')).replace('/* TOKENLENS_APP_SCRIPT */',()=>ui.outputFiles[0].text.replaceAll('</script','<\\/script')));
const side=await build({entryPoints:['web/cloud-side.js'],bundle:true,format:'iife',platform:'browser',target:'es2022',minify:true,write:false});
const template=readFileSync('web/index.html','utf8');
const cloudView=template.slice(template.indexOf('<section id="cloudView"'),template.indexOf('<section id="budgetView"')).replace('role="tabpanel" aria-labelledby="cloudTab" hidden','');
const sideHtml=`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Gauge · Cloud</title>
<meta name="viewport" content="width=device-width, initial-scale=1"><style>${readFileSync('web/styles.css','utf8')}
#cloudView>section:nth-child(2),#cloudRollup,#sideLink,#cloudView label,#cloudPrivacy{display:none}
@media(prefers-color-scheme:dark){:root{color-scheme:dark;--surface:#212121;--soft:#292929;--text:#eee;--muted:#aaa;--line:#414141;--selected:#333;--accent:#50cbb0}}
</style><main class="app"><header><div class="brand"><span class="mark"><i></i><i></i><i></i><i></i></span>Gauge</div><span id="sideStatus" class="muted" role="status">正在读取本机记录…</span><button class="text-button" id="sideRefresh">刷新</button></header>${cloudView}</main>
<script>${side.outputFiles[0].text.replaceAll('</script','<\\/script')}</script></html>`;
await build({define:{GAUGE_CLOUD_SIDE:JSON.stringify(sideHtml)}, entryPoints:['src/server.mjs'],outfile:'plugin/server.mjs',bundle:true,format:'esm',platform:'node',target:'node22',banner:{js:'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);'} });
await build({define:{'process.env.TOKENLENS_HOOK_LIBRARY':'"1"'},entryPoints:['src/integration-hook.mjs'],outfile:'plugin/budget-hook.mjs',bundle:true,format:'esm',platform:'node',target:'node22'});
console.log('Built native MCP App, optional budget hook and bundled plugin.');
