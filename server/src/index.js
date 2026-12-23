const config = require('./config');
const { createApp } = require('./app');

const { server, simulator, wsHub } = createApp({ startSimulator: true });

server.listen(config.port, () => {
  console.log(`Krikbuzz Live server listening on http://localhost:${config.port}`);
  console.log(`WebSocket hub ready at ws://localhost:${config.port}/ws?matchId=demo`);
  console.log(`Demo match simulator running every ${config.simulatorIntervalMs}ms`);
});

function shutdown() {
  simulator.stop('demo');
  wsHub.close();
  server.close(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
