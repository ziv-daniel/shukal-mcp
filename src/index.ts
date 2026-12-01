import { loadConfig } from './config.js';
import { createApp, MCP_PATH, shutdown } from './http.js';

const config = loadConfig();
if (!process.env.PRODUCT_REF_SECRET)
  console.error('PRODUCT_REF_SECRET is not set: product references are valid for this process only.');
const server = createApp(config);
// Slow-client bounds: whole request 30 s, headers 10 s. The 60 s comparison runs after the body has arrived.
server.requestTimeout = 30_000;
server.headersTimeout = 10_000;
server.listen(config.port, config.host, () => {
  console.error(`shukal-mcp listening on http://${config.host}:${config.port}${MCP_PATH}`);
});
const stop = () => void shutdown(server).then(() => process.exit(0));
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
