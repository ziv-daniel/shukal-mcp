import { loadConfig } from './config.js';
import { createApp, MCP_PATH } from './http.js';

const config = loadConfig();
if (!process.env.PRODUCT_REF_SECRET)
  console.error('PRODUCT_REF_SECRET is not set: product references are valid for this process only.');
const server = createApp(config);
server.listen(config.port, config.host, () => {
  console.error(`shukal-mcp listening on http://${config.host}:${config.port}${MCP_PATH}`);
});
const stop = () => server.close(() => process.exit(0));
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
