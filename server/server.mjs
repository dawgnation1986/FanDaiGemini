// FanDaiGemini 本地桥入口： node server.mjs
import { createApp } from './src/app.mjs';

const app = createApp();
const { cfg } = app;

function printBanner() {
  const base = `http://${cfg.host === '0.0.0.0' ? '127.0.0.1' : cfg.host}:${cfg.port}`;
  const st = app.cookies.status();
  console.log('');
  console.log('  FanDaiGemini 本地桥');
  console.log(`  控制台      ${base}/`);
  console.log(`  Base URL    ${base}/v1`);
  console.log(`  生图接口    POST ${base}/v1/images/generations`);
  console.log(`  改图接口    POST ${base}/v1/images/edits`);
  console.log(`  对话生图    POST ${base}/v1/chat/completions（model 填 gemini-image）`);
  console.log(`  模型列表    ${base}/v1/models`);
  console.log(`  引擎        ${app.engine.name}${cfg.mock ? '（离线自检模式，不会访问 Gemini）' : ''}`);
  console.log(`  登录态      ${st.ready ? `已就绪（${st.cookieCount} 个 cookie，${st.savedAtIso} 同步）` : '尚未同步：请在浏览器安装并启用 extension 目录里的扩展，然后打开 gemini.google.com 登录'}`);
  console.log(`  数据目录    ${cfg.paths.dataDir}`);
  console.log(`  输出目录    ${cfg.paths.outputDir}`);
  console.log('');
}

app.start().then(printBanner).catch((e) => {
  if (e && e.code === 'EADDRINUSE') {
    console.error(`端口 ${cfg.port} 已被占用：可能已经有一个 FanDaiGemini 在运行，或可在 server/config.json 里改 port。`);
  } else {
    console.error('启动失败：', e);
  }
  process.exit(1);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    app.stop().finally(() => process.exit(0));
  });
}